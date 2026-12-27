import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Models, ToolCall } from "@earendil-works/pi-ai";
import { calculateContextTokens as calcT, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import * as BM from "./builtin-memory-entries.js";
import { kset, own } from "./capability-helpers.js";
import * as CF from "./config.js";
import { calibrateNativeKeepRecentTokens, estimateBudgetTokens as sM } from "./context-token-estimate.js";
import { asRecord, compact } from "./core/validation.js";
import type { NativeSearchMessage } from "./model-native-tools.js";
import type { createOrchestratorToolOverflowExtension } from "./orchestrator-tool-overflow.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { ProjectError } from "./projects.js";
import { CoordinatorEventEntry, KuloStateDoc } from "./state.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

type Cid = D.ConversationId;
type Rec = D.EntryRecord;
type JObj = D.JsonObject;
type NativeKeepOverride = { aliasKey: string; baseKeep: number; scaledKeep: number; hadModelEntry?: boolean };
type CDoc = { lastPrunedCompactionHead?: number; nativeKeepOverride?: NativeKeepOverride } & JObj;
export const ContextCompactionDoc = D.defineDoc<CDoc>({
  kind: "kulo.context-compaction", version: 1, scope: "conversation", history: "latest", fork: "initial", checkpointWhen: () => true,
  initial: () => ({}) as never,
});
export interface ContextCompactionOptions {
  getHarness: () => D.Harness;
  getContextGuard?: () => HubContextGuard | undefined;
  authorizeBaseline?: (cid: Cid, head: Rec, ctx: Context) => Promise<boolean>;
  onCompactionBaseline?: (conversationId: Cid, firstKept: number, context: Context) => Promise<void>;
}
const HT = BM.HEALTH_PRIVATE_TOOL_NAMES;
const LEGACY_REMOVED_TASK_KINDS = kset("kulo.context-summary kulo.extension-operation");
const KINDS = { user: D.UserEntry.kind, assistant: D.AssistantEntry.kind, toolResult: D.ToolResultEntry.kind, system: D.SystemEntry.kind };
const entryMsgs = (es: readonly Rec[]) => es.flatMap((e) => (e.model ?? []).map((m) => [e, m] as const));
const scrubCall = (p: ToolCall): ToolCall => ({ type: "toolCall", id: p.id, name: p.name, arguments: BM.scrubHealthToolArguments(p.arguments) as JObj });
function scrubMsg(m: Message): Message {
  if (m.role === "assistant") {
    const { diagnostics: _, errorMessage: _e, ...rest } = m;
    return { ...rest, content: m.content.flatMap((p) => (p.type === "toolCall" && HT.has(p.name) ? [scrubCall(p)] : [])) };
  }
  if (m.role !== "toolResult") return { ...m, content: "" };
  const { details: _, nestedCalls: _n, ...rest } = m;
  return { ...rest, content: [] };
}
function scrubMsgs(ms: readonly Message[], es: readonly Rec[], privIds: ReadonlySet<number>) {
  if (!privIds.size && !ms.some((m) => BM.messageUsesTool(m, HT))) return ms;
  const originMap = new Map<string, Rec>();
  const privIdx = new Set<number>();
  for (const [e, m] of entryMsgs(es)) {
    const k = JSON.stringify(m);
    if (privIds.has(+e.id) || !originMap.has(k)) originMap.set(k, e);
  }
  const healthPriv = BM.privateEntryIds(ms.map((m, i): Rec => {
    const o = originMap.get(JSON.stringify(m));
    if (privIds.size && (!o || privIds.has(+o.id))) privIdx.add(i + 1);
    return { id: (i + 1) as D.EntryId, conversationId: o?.conversationId ?? D.ROOT_CONVERSATION_ID, kind: o?.kind ?? KINDS[m.role], data: o?.data, model: [m] };
  }));
  return ms.map((m, i) => (privIdx.has(i + 1) || healthPriv.has(i + 1) ? scrubMsg(m) : m));
}
const scrubEntries = (es: readonly Rec[], privIds: ReadonlySet<number>) => !privIds.size ? es : es.map((e) => !privIds.has(+e.id) ? e : {
  id: e.id, conversationId: e.conversationId, kind: e.kind, model: e.model?.map(scrubMsg),
  data: (CoordinatorEventEntry.is(e) ? { eventKind: e.data.eventKind, privateContext: true } : VoiceTranscriptEntry.is(e) ? { role: e.data.role } : undefined) as JObj | undefined,
});
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object");
const isRec = (v: unknown) => isObj(v) && "id" in v && typeof v.kind === "string";
const isMsg = (v: unknown) => isObj(v) && "role" in v && Boolean(own(KINDS, `${v.role}`));
export function scrubHealthToolDataForCompaction<T>(v: T, ctx?: { entries: readonly Rec[]; privateIds: ReadonlySet<number> }): T {
  if (!isObj(v)) return v;
  if (Array.isArray(v)) {
    if (v.every(isRec)) return scrubEntries(v, ctx?.privateIds ?? BM.privateEntryIds(v)) as T;
    if (v.every(isMsg)) return scrubMsgs(v, ctx?.entries ?? [], ctx?.privateIds ?? new Set()) as T;
    return v.map((i) => scrubHealthToolDataForCompaction(i)) as T;
  }
  if (isRec(v) || isMsg(v)) return scrubHealthToolDataForCompaction([v], ctx)[0]!;
  return v.type === "toolCall" && HT.has(`${v.name}`) ? (scrubCall(v as unknown as ToolCall) as T) : v;
}

/** Aborts non-terminal tasks left over from removed Billion Context / managed extension releases so `pi-durable` orphans them cleanly on boot. */
export async function retireLegacyCompactionTasks(harness: D.Harness, x: Context = BG): Promise<void> {
  for (const { record } of (await harness.inspect(x)).tasks) {
    if (record.state.status === "terminal" || !LEGACY_REMOVED_TASK_KINDS.has(record.kind)) continue;
    await harness.abortTask(record.id, x);
  }
}

export function createContextCompactionController(o: ContextCompactionOptions) {
  const h = () => o.getHarness();
  const edit = <R>(c: Cid, x: Context, fn: (d: CDoc, tx: D.Tx) => R | Promise<R>) => h().commit(async (tx) => fn(await tx.doc(ContextCompactionDoc, c), tx), x);
  const cleanBaselines = new Map<number, string>();
  const pruning = new Map<number, Promise<boolean>>();
  const estimates = new Map<number, { task: D.TaskId; input: number }>();
  async function prune(cid: Cid, x: Context = BG, inRun = false) {
    const k = +cid;
    const guard = o.getContextGuard?.();
    const revision = guard?.baselineRevision(k) ?? "";
    if (!o.onCompactionBaseline || (guard && cleanBaselines.get(k) === revision)) return false;
    if (pruning.has(k)) return pruning.get(k)!;
    const run = (async () => {
      const conv = await h().conversation(cid, x);
      if (!conv) return false;
      const [v, ds, ls] = await Promise.all([conv.context(x), h().snapshot(ContextCompactionDoc, cid, x), h().snapshot(D.LiveDoc, cid, x)]);
      const idle = ls?.run == null && !ls?.compactions?.length;
      const hid = v.head?.kind === "pi.compaction" && v.head.head != null ? +v.head.id : 0;
      if (!hid || hid <= (ds?.lastPrunedCompactionHead ?? 0)) {
        if (idle) cleanBaselines.set(k, revision);
        return false;
      }
      if (!inRun && ls?.run != null) return false;
      if (o.authorizeBaseline && !await o.authorizeBaseline(cid, v.head!, x)) return false;
      guard?.observeInstalledHead(k, v.head!);
      await o.onCompactionBaseline!(cid, +v.head!.head!, x);
      await edit(cid, x, (d) => void (d.lastPrunedCompactionHead = Math.max(d.lastPrunedCompactionHead ?? 0, hid)));
      if (idle) cleanBaselines.set(k, revision);
      return true;
    })().finally(() => { if (pruning.get(k) === run) pruning.delete(k); });
    pruning.set(k, run);
    return run;
  }
  return {
    extension: D.defineExtension({
      name: "kulo-context-compaction",
      hooks: [
        D.hook(D.GenerationTask, {
          beforeRequest: async (r, a, x) => {
            const guard = o.getContextGuard?.();
            if (guard) {
              const input = sM(r.messages);
              estimates.set(+a.conversationId, { task: a.taskId, input });
              await guard.calibrateBeforeRequest(a.conversationId, r.messages, input, x);
            }
            await prune(a.conversationId, x, false);
            return undefined;
          },
          afterResponse: (message, api) => {
            const cid = +api.conversationId, estimate = estimates.get(cid);
            if (estimate?.task !== api.taskId) return;
            estimates.delete(cid);
            o.getContextGuard?.()?.recordUsage(cid, estimate.input, message);
          },
          afterTools: async (_a, _r, a, x) => { await prune(a.conversationId, x, true); return undefined; },
          afterRun: async (_r, a, x) => {
            await prune(a.conversationId, x, true);
            return undefined;
          },
        }),
      ],
    }),
    pruneCommittedBaseline: prune,
  };
}

const SKIP = kset("aborted error deferred");
export const EARLY_COMPACT_CIRCUIT_WINDOW_MS = 10 * 60 * 1000;
export const EARLY_COMPACT_CIRCUIT_MAX_FAILURES = 2;
const HARD_C = CF.HARD_CONTEXT_GUARD_CEILING_TOKENS;
type CV = D.ConversationView;
export interface EstimatedContextTokens { tokens: number; source: P.LiveContextSource }
export interface CompactablePrefixAnalysis { canCompact: boolean; cutIndex?: number; droppedTokens: number }

export function calibrateWireRatio(estimatedInput: number, measuredInput: number, previous = 1) {
  if (estimatedInput < 8_000 || measuredInput <= 0 || !Number.isFinite(measuredInput / estimatedInput)) return previous;
  return Math.max(1, Math.min(3, measuredInput / estimatedInput));
}

export const calibratedContextTokens = (estimate: number, ratio: number, anchor = 0) =>
  anchor + Math.ceil(estimate * ratio);

export { activeToolResultTextBytes } from "./orchestrator-tool-overflow.js";

/** Compare only the replaced prefix and its installed summary. New suffix traffic is unrelated. */
export class SoftCompactionState {
  phase: "normal" | "verify" | "suspended" = "normal";
  observe(beforeTokens: number, afterTokens: number) {
    const reduced = beforeTokens > 0 && afterTokens <= 0.9 * beforeTokens;
    this.phase = reduced ? "normal" : this.phase === "normal" ? "verify" : "suspended";
    return this.phase;
  }
}

const okM = (m: Message): m is AssistantMessage => m.role === "assistant" && !SKIP.has(m.stopReason)
  && !(m as NativeSearchMessage).kuloAggregatedUsage && calcT(m.usage) > 0;
const mkE = (m: AssistantMessage | undefined, n: number | undefined, ratio: number): EstimatedContextTokens | undefined =>
  n == null ? undefined : { tokens: calibratedContextTokens(n, ratio, m && calcT(m.usage)), source: m ? "usage" : "estimate" };
const liveOf = (v: CV) => v.docs["pi.live"] as D.LiveState | undefined;
function guardErr(s: number, c: string, m: string): never {
  throw new ProjectError(s, c, m);
}
function sE(es: readonly Rec[], from: number) {
  const sl = es.slice(from);
  return sl.some((e) => e.edits?.length) ? undefined : sM(sl.flatMap((e) => (e.model ?? []).filter((m) => m.role !== "assistant" || !SKIP.has(m.stopReason))));
}
function eAct(v: D.ContextView, ratio = 1, route?: string): EstimatedContextTokens {
  const after = v.head?.id ?? -Infinity;
  const idx = v.entries.findLastIndex((e, i) => e.id > after && !!v.contributions[i]?.some(okM));
  const reply = idx >= 0 ? v.contributions[idx]!.findLast(okM) : undefined;
  const m = !route || (reply && reply.provider + "/" + reply.model === route) ? reply : undefined;
  return mkE(m, sM(v.messages, m ? v.messages.lastIndexOf(m) + 1 : 0), ratio)!;
}
function eW(v: CV, ratio = 1, route?: string): EstimatedContextTokens | undefined {
  const { entries: es } = v;
  if (!es.length) return v.before == null ? { tokens: 0, source: "estimate" } : undefined;
  const head = es.findLastIndex((e) => e.head != null);
  const idx = es.findLastIndex((e, i) => i > head && D.AssistantEntry.is(e) && !!e.model?.some(okM));
  const reply = idx >= 0 ? es[idx]!.model!.findLast(okM) : undefined;
  if (reply && (!route || reply.provider + "/" + reply.model === route)) return mkE(reply, sE(es, idx + 1), ratio);
  return v.before != null || head !== -1 ? undefined : mkE(undefined, sE(es, 0), ratio);
}
export { eAct as estimateActiveContextFromContextView, eW as estimateContextFromWatchView };
function isCut(c: readonly (readonly Message[])[], idx: number) {
  const role = c[idx]?.[0]?.role;
  if (role !== "user") return role === "assistant";
  const prev = c.slice(0, idx).flat().findLast((m): m is AssistantMessage => m.role === "assistant");
  const calls = new Set(prev?.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])) ?? []);
  return !calls.size || c.slice(idx).flat().slice(1).find((m) => m.role === "assistant" || (m.role === "toolResult" && calls.has(m.toolCallId)))?.role !== "toolResult";
}
export function analyzeCompactablePrefix(v: D.ContextView, keep: number): CompactablePrefixAnalysis {
  const { contributions: c } = v;
  const start = v.head == null ? 0 : 1;
  let cut: number | undefined;
  let kept = 0;
  for (let i = c.length - 1; i >= start; i--) {
    // Durable's selectCut still uses Pi's native estimate for the retained range.
    for (const message of c[i] ?? []) kept += estimateMessageTokens(message);
    if (kept < keep) continue;
    for (let k = i; k < c.length; k++) if (isCut(c, k)) { cut = k; break; }
    if (cut == null) for (let k = i - 1; k >= start; k--) if (isCut(c, k)) { cut = k; break; }
    break;
  }
  const drop = cut == null ? [] : c.slice(start, cut).flat();
  return drop.length ? { canCompact: true, cutIndex: cut, droppedTokens: sM(drop) } : { canCompact: false, droppedTokens: 0 };
}

type AgentDoc = { model?: { provider?: string; modelId?: string }; compaction?: D.CompactionSettings };
type ContextRoute = { key: string; aliasKey: string; model?: ReturnType<Models["getModel"]>; th: CF.ComputedContextThresholds };
export interface HubContextGuardDeps {
  harness: D.Harness; models: Models; settingsStore: LiveSettingsStore;
  projectTools?: ReturnType<typeof createOrchestratorToolOverflowExtension>["projectTools"];
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isHandoverBarrierActive"> & { isRecovering?: () => boolean };
  onContextUpdated?: (conversationId: number) => void; isArchivingRoot?: () => boolean;
  softTriggerCeiling?: () => number; hardCeilingTokens?: () => number; now?: () => number;
}
export class HubContextGuard {
  #c = new Map<number, { k: string; est: EstimatedContextTokens }>();
  #f = new Map<number, { k: string; p: Promise<void> }>();
  #p = new Map<number, Promise<P.TopicCompactResult>>();
  #r = new Map<number, { tl: number; n: number; at: number; k?: string }>();
  #tl = new Map<number, number>();
  #hd = new Map<number, number>();
  #ratios = new Map<number, { model: string; value: number }>();
  #keepOverrides = new Map<number, NativeKeepOverride>();
  #topicMb = new Map<number, boolean>();
  #topicMbInFlight = new Set<number>();
  #selected = new Map<number, { task: number; first?: D.EntryId; kept: D.EntryId; tokens: number }>();
  #soft = new Map<number, { state: SoftCompactionState; at: number }>();
  constructor(private d: HubContextGuardDeps) {}
  #now = () => (this.d.now ? this.d.now() : Date.now());
  #ratio(cid: number, model: string) {
    const sample = this.#ratios.get(cid);
    return sample?.model === model ? sample.value : 1;
  }
  wireRatio(cid: number, model: { provider: string; id: string }) {
    return this.#ratio(cid, model.provider + "/" + model.id);
  }
  recordUsage(cid: number, estimate: number, message: AssistantMessage) {
    if (!okM(message)) return;
    const model = `${message.provider}/${message.model}`;
    const { input, cacheRead, cacheWrite } = message.usage;
    const value = calibrateWireRatio(estimate, input + cacheRead + cacheWrite, this.#ratio(cid, model));
    this.#ratios.set(cid, { model, value });
  }
  baselineRevision(cid: number) { return `${this.#selected.get(cid)?.task ?? 0}/${this.#hd.get(cid) ?? 0}`; }
  #repeats(cid: number, first?: D.EntryId, kept?: D.EntryId) {
    const last = this.#selected.get(cid);
    return !!last && last.first === first && last.kept === kept;
  }
  async #afterReclaim(cid: number, active: D.ContextView, route: ContextRoute, x: Context, api?: D.HookApi) {
    if (!this.d.projectTools) return;
    const messages = await this.d.projectTools(cid as Cid, active, route.model, x, api);
    // Usage on earlier replies may already include a previous fold. Reprice the
    // projected request once rather than subtracting the same savings twice.
    if (messages !== active.messages) return calibratedContextTokens(sM(messages), this.#ratio(cid, route.key));
  }
  /** A selected range is not a committed baseline. Background submissions can also settle stale. */
  async admitCompaction(input: Parameters<D.CompactionHooks["beforeCompact"]>[0], api: D.HookApi, x: Context,
    current?: { view: D.ContextView; agent: D.Agent }) {
    const cid = +api.conversationId, first = input.entries[0];
    if (first) this.observeInstalledHead(cid, first);
    if (input.reason === "threshold") {
      const live = await api.snapshot(D.LiveDoc, api.conversationId, x);
      const task = live?.compactions?.find(c => c.taskId === api.taskId);
      if (!task?.blocking && (this.#repeats(cid, first?.id, input.firstKept)
        || this.isEarlyCompactionCircuitOpen(cid, this.#tl.get(cid) ?? 0))) return false;
      // Durable checks its stored messages before any request-only tool folds.
      // Decline an early summary if the actual projection fits the same limit.
      if (current && this.d.projectTools) {
        const route = this.#th(current.agent, cid);
        const after = await this.#afterReclaim(cid, current.view, route, x, api);
        if (after != null && after <= (task?.blocking ? route.th.blocking : route.th.softLimit)) return false;
      }
    }
    this.#selected.set(cid, compact({
      task: +api.taskId, first: first?.id, kept: input.firstKept, tokens: sM(input.messages),
    }));
    return true;
  }
  observeInstalledHead(cid: number, entry: Rec) {
    if (!D.CompactionEntry.is(entry) || entry.head == null || +entry.id <= (this.#hd.get(cid) ?? 0)) return;
    this.#hd.set(cid, +entry.id);
    this.#r.delete(cid);
    const selection = this.#selected.get(cid);
    if (selection?.kept !== entry.head) return;
    const last = this.#soft.get(cid), at = this.#now();
    const state = last && at - last.at < EARLY_COMPACT_CIRCUIT_WINDOW_MS ? last.state : new SoftCompactionState();
    state.observe(selection.tokens, sM(entry.model ?? []));
    this.#soft.set(cid, { state, at });
  }
  recordCompactionDeclined(id: number, _r: P.CompactionDeclineReason) { this.#fail(id, this.#tl.get(id) ?? 0); }
  isEarlyCompactionCircuitOpen(id: number, tl: number, now = this.#now()) {
    const soft = this.#soft.get(id);
    if (soft?.state.phase === "suspended" && now - soft.at < EARLY_COMPACT_CIRCUIT_WINDOW_MS) return true;
    const e = this.#r.get(id);
    return !!(e && e.tl === tl && now - e.at < EARLY_COMPACT_CIRCUIT_WINDOW_MS && e.n >= EARLY_COMPACT_CIRCUIT_MAX_FAILURES);
  }
  #fail(id: number, tl: number, k?: string) {
    const now = this.#now();
    const p = this.#r.get(id);
    if (!p || p.tl !== tl || now - p.at >= EARLY_COMPACT_CIRCUIT_WINDOW_MS) {
      this.#r.set(id, compact({ tl, n: 1, at: now, k }));
      return;
    }
    if (k && p.k === k) return;
    p.n++;
    if (k) p.k = k;
  }
  invalidateAll() { this.#c.clear(); this.#ratios.clear(); this.#topicMb.clear(); }
  isCompacting(id: number) { return this.#p.has(id); }
  #ok() {
    if (this.d.runtimeGates.isClosed()) guardErr(503, "hub_closed", "服务正在关闭，暂无法整理上下文。");
    if (this.d.runtimeGates.isHandoverBarrierActive()) guardErr(503, "cluster_handover_in_progress", "正在进行主备交接，请稍后再试。");
  }
  #unwrapCompaction(cid: number, compaction?: D.CompactionSettings, stored?: NativeKeepOverride): D.CompactionSettings | undefined {
    const ov = stored ?? this.#keepOverrides.get(cid);
    if (!ov || !compaction?.modelOverrides?.[ov.aliasKey]) return compaction;
    const cur = compaction.modelOverrides[ov.aliasKey]!;
    if (cur.keepRecentTokens !== ov.scaledKeep) return compaction;
    const nextOverrides = { ...compaction.modelOverrides };
    if (ov.hadModelEntry) nextOverrides[ov.aliasKey] = { ...cur, keepRecentTokens: ov.baseKeep };
    else {
      const { keepRecentTokens: _k, ...rest } = cur;
      if (Object.keys(rest).length) nextOverrides[ov.aliasKey] = rest;
      else delete nextOverrides[ov.aliasKey];
    }
    const { modelOverrides: _m, ...top } = compaction;
    return Object.keys(nextOverrides).length ? { ...top, modelOverrides: nextOverrides } : Object.keys(top).length ? top : undefined;
  }
  async #syncNativeKeep(cid: Cid, ag: AgentDoc | undefined, messages: readonly Message[], x: Context): Promise<number> {
    const num = +cid;
    const ds = typeof this.d.harness.snapshot === "function"
      ? await this.d.harness.snapshot(ContextCompactionDoc, cid, x).catch(() => undefined)
      : undefined;
    if (ds?.nativeKeepOverride) this.#keepOverrides.set(num, ds.nativeKeepOverride);
    const route = this.#th(ag, num, ds?.nativeKeepOverride);
    if (!route.aliasKey || route.aliasKey === "/") return route.th.keepRecentTokens;
    const ratio = this.#ratio(num, route.key);
    const baseKeep = route.th.keepRecentTokens;
    const scaledKeep = calibrateNativeKeepRecentTokens(messages, baseKeep, ratio);
    const prev = ds?.nativeKeepOverride?.aliasKey === route.aliasKey ? ds.nativeKeepOverride : undefined;
    const durableKeep = prev ? prev.scaledKeep : baseKeep;
    const needsScale = scaledKeep <= Math.floor(durableKeep * 0.85);
    const needsRestore = Boolean(prev && scaledKeep >= Math.min(baseKeep, Math.ceil(durableKeep * 1.15)));
    if (!needsScale && !needsRestore) return durableKeep;
    const targetKeep = scaledKeep >= Math.floor(baseKeep * 0.92) ? baseKeep : scaledKeep;
    const baseComp = this.#unwrapCompaction(num, ag?.compaction, ds?.nativeKeepOverride);
    const hadModelEntry = Boolean(baseComp?.modelOverrides?.[route.aliasKey]?.keepRecentTokens !== undefined);
    const nextOv: NativeKeepOverride | undefined = targetKeep < baseKeep
      ? { aliasKey: route.aliasKey, baseKeep, scaledKeep: targetKeep, ...(hadModelEntry ? { hadModelEntry: true } : {}) }
      : undefined;
    const nextComp: D.CompactionSettings = nextOv
      ? { ...(baseComp ?? {}), modelOverrides: { ...(baseComp?.modelOverrides ?? {}), [route.aliasKey]: { ...(baseComp?.modelOverrides?.[route.aliasKey] ?? {}), keepRecentTokens: targetKeep } } }
      : (baseComp ?? {});
    if (typeof this.d.harness.commit === "function") {
      await this.d.harness.commit(async (tx) => {
        const doc = await tx.doc(ContextCompactionDoc, cid);
        if (nextOv) doc.nativeKeepOverride = nextOv;
        else delete doc.nativeKeepOverride;
        await D.configure(tx, cid, { compaction: Object.keys(nextComp).length ? nextComp : null });
      }, x);
    }
    if (nextOv) this.#keepOverrides.set(num, nextOv);
    else this.#keepOverrides.delete(num);
    return targetKeep;
  }
  async calibrateBeforeRequest(cid: Cid, messages: readonly Message[], rawBudgetInput: number, x: Context = BG): Promise<void> {
    if (this.d.runtimeGates.isClosed() || this.d.runtimeGates.isHandoverBarrierActive()) return;
    const num = +cid;
    const ag = await this.d.harness.snapshot(D.AgentDoc, cid, x).catch(() => undefined);
    const route = this.#th(ag, num);
    if (!route.th.enabled) return;
    const ratio = this.#ratio(num, route.key);
    if (calibratedContextTokens(rawBudgetInput, ratio) <= route.th.softLimit && !this.#keepOverrides.has(num)) return;
    await this.#syncNativeKeep(cid, ag, messages, x).catch(() => {});
  }
  #probeTopicMb(cid: number) {
    if (this.#topicMbInFlight.has(cid) || this.d.runtimeGates.isClosed() || typeof this.d.harness?.snapshot !== "function") return;
    this.#topicMbInFlight.add(cid);
    void this.d.harness.snapshot(KuloStateDoc, BG).then((st) => {
      const tid = st?.conversationToTopic?.[String(cid)];
      const topic = tid ? own(st?.topics, tid) : undefined;
      if (!topic) return;
      const mb = P.isMainBrainProviderId((topic.assistant ?? this.d.settingsStore.peek()?.model)?.mainBrain?.provider);
      const prev = this.#topicMb.get(cid);
      this.#topicMb.set(cid, mb);
      if (prev !== mb && !this.d.runtimeGates.isClosed()) this.d.onContextUpdated?.(cid);
    }, () => {}).finally(() => this.#topicMbInFlight.delete(cid));
  }
  projectLiveContext(v: CV, cid: number, cv?: D.Conversation): P.LiveContextState {
    const lv = liveOf(v);
    const headIdx = v.entries.findLastIndex(e => e.head != null);
    const head = headIdx >= 0 ? v.entries[headIdx] : undefined;
    if (head) this.observeInstalledHead(cid, head);
    const tailEntries = v.entries.slice(headIdx + 1);
    const lastAsst = tailEntries.findLast(D.AssistantEntry.is);
    const asstProvider = (lastAsst?.model?.[0] as { provider?: unknown } | undefined)?.provider;
    const globalMb = P.isMainBrainProviderId(this.d.settingsStore.peek()?.model?.mainBrain?.provider);
    this.#probeTopicMb(cid);
    const isAcpActive = this.#topicMb.get(cid) ?? (lastAsst ? P.isMainBrainProviderId(asstProvider) : globalMb);
    if (isAcpActive) {
      const acpAsst = tailEntries.findLast(e => D.AssistantEntry.is(e) && P.isMainBrainProviderId((e.model?.[0] as { provider?: unknown } | undefined)?.provider));
      const cuRaw = asRecord(asRecord(acpAsst?.data)?.contextUsage);
      const cu = cuRaw ? P.normalizeExternalContextUsage(cuRaw) : undefined;
      return cu
        ? { tokens: cu.usedTokens, source: "usage", window: cu.contextWindow ?? 0, softLimit: 0, warnLimit: 0 }
        : { window: 0, softLimit: 0, warnLimit: 0 };
    }
    const { key: mk, th } = this.#th(v.docs["pi.agent"] as AgentDoc | undefined, cid);
    const hd = +(head?.id ?? 0), ratio = this.#ratio(cid, mk);
    const tl = +(v.entries.at(-1)?.id ?? 0);
    this.#tl.set(cid, tl);
    if (lv?.compactionFailure?.error) this.#fail(cid, tl, `${tl}|${lv.compactionFailure.error}`);
    const k = `${cid}|${mk}|${hd}|${tl}|${ratio}|${v.before != null ? 1 : 0}`;
    let est = this.#c.get(cid)?.k === k ? this.#c.get(cid)!.est : undefined;
    if (!est) {
      const f = eW(v, ratio, mk);
      if (f) {
        est = f;
        this.#c.set(cid, { k, est });
      } else if (cv && !this.d.runtimeGates.isClosed()) this.#sched(cid, cv, k, ratio, mk);
    }
    return compact({
      tokens: est?.tokens, source: est?.source, window: th.window, softLimit: th.softLimit, warnLimit: th.warnLimit,
      compacting: lv?.compactions?.length ? true : undefined, compactionError: lv?.compactionFailure?.error,
    });
  }
  async maybeTriggerEarlyCompaction(tid: string, cid: number, lc: P.LiveContextState | undefined, v: CV, x: Context = BG) {
    const g = this.d.runtimeGates;
    if (g.isClosed() || g.isHandoverBarrierActive() || g.isRecovering?.() || !this.d.settingsStore.getCompactionConfig().enabled) return;
    const lv = liveOf(v);
    const tl = +(v.entries.at(-1)?.id ?? 0);
    if (lv?.run != null || lv?.compactions?.length || this.#p.has(cid) || this.isEarlyCompactionCircuitOpen(cid, tl)) return;
    const route = this.#th(v.docs["pi.agent"] as AgentDoc | undefined, cid);
    const { key, th } = route;
    const ceil = this.d.hardCeilingTokens?.() ?? (th.window > CF.DEFAULT_CONTEXT_WINDOW ? th.warnLimit : HARD_C);
    const hard = lc?.tokens != null && lc.tokens > ceil;
    if (!th.enabled || th.backgroundTokens <= 0) return;
    // Tool bytes alone never justify a summary. The request hook separately
    // folds old results with verified references, even well below the soft line.
    try {
      const ratio = this.#ratio(cid, key);
      if (!hard && ratio === 1 && (lc?.tokens == null || lc.tokens <= th.softLimit)) return;
      if (!hard || this.d.projectTools) {
        const cv = await this.d.harness.conversation(cid as Cid, x);
        const active = await cv?.context(x);
        if (!active) return;
        const after = await this.#afterReclaim(cid, active, route, x);
        if (after != null ? after <= th.softLimit : !hard && eAct(active, ratio, key).tokens <= th.softLimit) return;
      }
      return await this.compactTopic(tid, x, cid);
    } catch (e) {
      const st = (e as { status?: number } | null)?.status;
      if (st === 409 || st === 503 || st === 404) return;
      this.#fail(cid, tl);
      throw e;
    }
  }
  async compactConversationAtomic(cid: number, x: Context = BG, idle = false) {
    this.#ok();
    const cur = this.#p.get(cid);
    if (cur) return cur;
    const run = this.#compact(cid as Cid, x, idle).finally(() => {
      if (this.#p.get(cid) === run) this.#p.delete(cid);
    });
    this.#p.set(cid, run);
    return run;
  }
  async compactTopic(tid: string, x: Context = BG, idleCid?: number) {
    this.#ok();
    const t = own((await this.d.harness.snapshot(KuloStateDoc, x))?.topics, tid);
    if (t?.deletedAt) guardErr(404, "topic_deleted", "会话已删除。");
    if (!t || (idleCid != null && t.conversationId !== idleCid)) guardErr(404, "topic_not_found", "会话不存在。");
    if (t.archived) guardErr(409, "topic_archived", "会话已归档，请还原后再整理上下文。");
    if (tid === "root" && this.d.isArchivingRoot?.()) guardErr(409, "main_archive_in_progress", "主对话正在归档中，请稍候。");
    return this.compactConversationAtomic(t.conversationId, x, idleCid != null);
  }
  async #compact(cid: Cid, x: Context, idle: boolean): Promise<P.TopicCompactResult> {
    const state = await this.d.harness.snapshot(KuloStateDoc, x);
    const topic = own(state?.topics, state?.conversationToTopic?.[String(cid)] ?? "");
    if ((topic?.assistant ?? this.d.settingsStore.peek()?.model)?.mainBrain) {
      guardErr(409, "topic_assistant_native", "当前 AI 会自行管理上下文。");
    }
    const cv = await this.d.harness.conversation(cid, x);
    if (!cv) guardErr(404, "conversation_missing", "会话引用的对话记录不存在。");
    const lv = await this.d.harness.snapshot(D.LiveDoc, cid, x);
    if (lv?.run != null) guardErr(409, "topic_busy", "当前会话正在生成回复，请等待本轮结束后再整理。");
    if (lv?.compactions?.length) guardErr(409, "compaction_in_progress", "上下文正在整理中，请稍候。");
    const [ag, cx] = await Promise.all([cv.agent(x), cv.context(x)]);
    const { th } = this.#th(ag, +cid);
    const nothing = { compacted: false, reason: "nothing_to_compact" } as const;
    if (idle && !th.enabled) return nothing;
    const effectiveKeep = await this.#syncNativeKeep(cid, ag, cx.messages ?? cx.contributions.flat(), x);
    const { cutIndex } = analyzeCompactablePrefix(cx, effectiveKeep);
    if (cutIndex == null || (idle && this.#repeats(+cid, cx.entries[0]?.id, cx.entries[cutIndex]?.id))) return nothing;
    const taskId = await cv.compact(undefined, x);
    return { compacted: true, taskId: +taskId };
  }
  #th(doc?: AgentDoc, cid?: number, storedOv?: NativeKeepOverride): ContextRoute {
    const lm = this.d.settingsStore.getModel();
    const b = this.d.settingsStore.getCompactionConfig();
    const p = doc?.model?.provider || lm.defaultProvider || "";
    const m = doc?.model?.modelId || lm.defaultModel || "";
    const model = p && m ? this.d.models.getModel(p, m) : undefined;
    // Usage is reported for the physical model. Policy overrides use the stored alias.
    const key = `${model?.provider ?? p}/${model?.id ?? m}`;
    const aliasKey = `${p}/${m}`;
    const compaction = cid !== undefined ? this.#unwrapCompaction(cid, doc?.compaction, storedOv) : doc?.compaction;
    const limits = { ...model, provider: p, id: m, contextWindow: CF.tokenLimit(model?.contextWindow) ?? (lm.contextWindow || CF.DEFAULT_CONTEXT_WINDOW) };
    return { key, aliasKey, model, th: CF.computeAgentContextThresholds(b, limits, compaction, this.d.softTriggerCeiling?.()) };
  }
  #sched(cid: number, cv: D.Conversation, k: string, ratio: number, route: string) {
    if (this.#f.get(cid)?.k === k) return;
    const p = cv.context(BG).then((v) => {
      if (this.d.runtimeGates.isClosed()) return;
      this.#c.set(cid, { k, est: eAct(v, ratio, route) });
      this.d.onContextUpdated?.(cid);
    }, () => {}).finally(() => {
      if (this.#f.get(cid)?.p === p) this.#f.delete(cid);
    });
    this.#f.set(cid, { k, p });
  }
}
