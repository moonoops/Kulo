import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, ToolCall, Usage } from "@earendil-works/pi-ai";
import * as RT from "@earendil-works/pi-ai/utils/retry";
import * as D from "@earendil-works/pi-durable";
import type * as AK from "acp-kernel";
import * as BM from "./builtin-memory-entries.js";
import { kset, own, sha256, vals } from "./capability-helpers.js";
import * as CR from "./compaction-redaction.js";
import * as CF from "./config.js";
import { transcriptPagePrivacy } from "./conversation-history.js";
import { redactCredentialData } from "./credential-redaction.js";
import { BILLION_SUMMARY_SYSTEM } from "./prompts.js";
import { CoordinatorEventEntry } from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

type Cid = D.ConversationId;
type Eid = D.EntryId;
type Tid = D.TaskId;
type Sid = D.SubmissionId;
type Rec = D.EntryRecord;
type JObj = D.JsonObject;
type CMsg = AK.CoreMessage;
type CSt = AK.CompressionState;

export interface BillionKernel {
  createCore: (ports?: { countTokens?: (text: string) => number }) => AK.CompressionCore;
  createInitialState: () => CSt;
  defaultConfig: (limit: number, overrides?: Partial<AK.Config>) => AK.Config;
  prune: (messages: CMsg[], state: CSt) => CMsg[];
  assignRefs: (messages: CMsg[], options: { existing: CSt["messageRefs"]; nextIndex: number }) => {
    map: CSt["messageRefs"]; nextIndex: number; newlyAssigned: number;
  };
}
export interface BillionKernelRuntime { version: string; kernel: BillionKernel }

export function validateBillionKernel(v: Record<string, unknown>): BillionKernel {
  for (const k of kset("createCore createInitialState defaultConfig assignRefs prune")) {
    if (typeof v[k] !== "function") throw new Error(`上下文压缩内核缺少 ${k}。`);
  }
  return v as unknown as BillionKernel;
}

type Meta = { epoch: number; firstKept: number; sourceHash: string; kernelVersion: string };
type Phase = "summarize" | "reduce";
type SumIn = Meta & {
  parentTaskId: number; model: { provider: string; modelId: string }; contextWindow: number;
  reserveTokens: number; chunks: { messages: CMsg[]; entryIds: number[] }[];
  instructions: string; sourceChars: number; summaryChars: number;
  cached: { index: number; summary: string }[];
};
type SumOut = { summary: string; blocks: AK.CompressionBlock[]; sourceChunks: { entryIds: number[]; messageIds: string[] }[] };
type Ckpt = { summaries: string[]; levels: string[][]; next: string[]; attempt: number }
  & ({ phase: "summarize" } | { phase: "reduce" } | { phase: "fold" } | { phase: "retry"; until: number; retryPhase: Phase });
type Job = Meta & {
  taskId: number; compactionTaskId: number; status: "pending" | "committed" | "superseded" | "failed";
  checkpointEntryId?: number; archiveEntryId?: number; error?: string;
};
type CDoc = {
  enabled: boolean; epoch: number; kernelVersion: string | null; lastError: string | null;
  jobs: Record<string, Job>;
  active: { epoch: number; checkpointEntryId: number; blockCount: number; kernelVersion: string } | null;
  lastPrunedCompactionHead?: number;
} & JObj;
type CompRes = { entryId?: number; submissionId?: number };
type SumRt = D.TaskRuntime<SumIn, Ckpt, SumOut, object>;

export const ContextCompactionDoc = D.defineDoc<CDoc>({
  kind: "kulo.context-compaction", version: 1, scope: "conversation", history: "latest", fork: "initial",
  checkpointWhen: () => true,
  initial: () => ({ enabled: false, epoch: 0, kernelVersion: null, lastError: null, jobs: {}, active: null }) as never,
});
export const ContextBlocksEntry = D.defineEntry<JObj>("kulo.context-blocks");

export interface ContextCompactionOptions {
  getHarness: () => D.Harness;
  getKernel: () => Promise<BillionKernelRuntime | null>;
  isActive?: () => boolean;
  getReserveTokens?: (conversationId: Cid) => number;
  onCompactionBaseline?: (conversationId: Cid, firstKept: number, context: Context) => Promise<void>;
  redact?: (text: string) => string;
  isKnownSecret?: (text: string) => boolean;
  maxSourceChars?: number;
}

const HT = BM.HEALTH_PRIVATE_TOOL_NAMES;
const ACTIVE_STATUSES = kset("running pending sleeping");
const U_BASE = ["input", "output", "cacheRead", "cacheWrite"] as const;
const KINDS = { user: D.UserEntry.kind, assistant: D.AssistantEntry.kind, toolResult: D.ToolResultEntry.kind, system: D.SystemEntry.kind };
const mId = (m: { provider: string; modelId: string }) => `${m.provider}/${m.modelId}`;
const ckTag = (e: number, h: string) => `[KULO_CONTEXT_CHECKPOINT ${e} ${h}]`;
const go = (checkpoint: Ckpt) => ({ status: "running" as const, checkpoint });
const term = <O>(outcome: O) => ({ status: "terminal" as const, outcome });
const okOut = <T>(t: { state: D.TaskState<unknown, T> } | undefined) =>
  t?.state.status === "terminal" && t.state.outcome.status === "completed" ? t.state.outcome.result : undefined;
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
    return {
      id: (i + 1) as Eid, conversationId: o?.conversationId ?? D.ROOT_CONVERSATION_ID,
      kind: o?.kind ?? KINDS[m.role], data: o?.data, model: [m],
    };
  }));
  return ms.map((m, i) => (privIdx.has(i + 1) || healthPriv.has(i + 1) ? scrubMsg(m) : m));
}

const scrubEntries = (es: readonly Rec[], privIds: ReadonlySet<number>) => !privIds.size ? es : es.map((e) => !privIds.has(+e.id) ? e : {
  id: e.id, conversationId: e.conversationId, kind: e.kind, model: e.model?.map(scrubMsg),
  data: (CoordinatorEventEntry.is(e)
    ? { eventKind: e.data.eventKind, privateContext: true }
    : VoiceTranscriptEntry.is(e) ? { role: e.data.role } : undefined) as JObj | undefined,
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

const textOf = (m: Message): string => m.role === "toolResult" && HT.has(m.toolName)
  ? ""
  : typeof m.content === "string" ? m.content : m.content.flatMap((p) =>
    p.type === "text" ? [p.text]
      : p.type === "toolCall" ? [`[tool call ${p.name} ${p.id}] ${JSON.stringify(scrubHealthToolDataForCompaction(p).arguments)}`]
        : p.type === "image" ? ["[image attachment; original retained in conversation]"] : [],
  ).join("\n");

function packGroups<T>(xs: readonly T[], lim: number, weight: (x: T) => number) {
  const out: T[][] = [];
  let sum = lim + 1;
  for (const x of xs) {
    const w = weight(x);
    if (sum + w > lim) {
      out.push([]);
      sum = 0;
    }
    out.at(-1)!.push(x);
    sum += w;
  }
  return out;
}

const reduceGroups = (s: string[], lim: number) => packGroups(s, lim, (x) => x.length + 32);

function buildChunks(es: readonly Rec[], ms: readonly Message[], maxChars: number) {
  const origins = new Map<string, { ids: number[]; i: number }>();
  const allIds = es.map((e) => +e.id);
  const items: { core: CMsg; ids: number[] }[] = [];
  for (const [e, m] of entryMsgs(es)) {
    const k = JSON.stringify(m);
    const cur = origins.get(k);
    if (cur) cur.ids.push(+e.id);
    else origins.set(k, { ids: [+e.id], i: 0 });
  }
  for (const [idx, m] of ms.entries()) {
    if (m.role === "system") continue;
    const t = `[${m.role}] ${textOf(m)}`;
    const o = origins.get(JSON.stringify(m));
    const oid = o ? o.ids[o.i++] : undefined;
    const ids = oid == null ? allIds : [oid];
    let part = 0;
    for (let off = 0; off < t.length; off += maxChars) {
      items.push({
        ids,
        core: {
          id: `entry-${ids[0]}.message-${idx}.part-${part}`,
          role: m.role === "assistant" ? "assistant" : "user",
          contentType: "text", text: t.slice(off, off + maxChars),
        },
      });
      part += 1;
    }
  }
  return packGroups(items, maxChars, (c) => c.core.text?.length ?? 0).map((g) => ({
    messages: g.map((x) => x.core), entryIds: [...new Set(g.flatMap((x) => x.ids))],
  }));
}

function buildPrompt(i: SumIn, ph: Phase, pt: Ckpt) {
  const src = ph === "reduce"
    ? reduceGroups(pt.levels.at(-1) ?? pt.summaries, i.sourceChars)[pt.next.length]!.map((s, k) => `[Block ${k + 1}]\n${s}`).join("\n\n")
    : i.chunks[pt.summaries.length]!.messages.map((m) => `[${m.id}]\n${m.text}`).join("\n\n");
  const hint = (ph === "reduce" || i.chunks.length === 1) && i.summaryChars >= 240 && !i.instructions
    ? "Keep active/waiting ticket IDs and published vs. pending-review asset_ids verbatim when present." : i.instructions;
  const kind = ph === "reduce" ? "set of block summaries into one layered checkpoint" : "historical block";
  return `Summarize this ${kind}. Preserve earlier summary information and newer corrections.`
    + ` Use at most ${i.summaryChars} characters.${hint ? `\n${hint}` : ""}\n<records>\n${src}\n</records>`;
}

function foldSummary(kn: BillionKernel, i: SumIn, sums: string[], reduced?: string): SumOut {
  const ms = i.chunks.flatMap((c) => c.messages);
  let st = kn.createInitialState();
  st.messageRefs = kn.assignRefs(ms, { existing: st.messageRefs, nextIndex: 1 }).map;
  const cfg = kn.defaultConfig(i.contextWindow, { compress: { minCompressRange: 0, minSummaryLength: 1, maxSummaryLength: 0 } });
  const core = kn.createCore();
  const apply = (ranges: { startRef: string; endRef: string; summary: string; topic: string }[], messages: CMsg[], pre: string, fb = "") => {
    const r = core.applyCompression({ ranges, messages, state: st, config: cfg, protectedMessageIds: new Set() });
    if (r.result.errors.length || r.result.blocksCreated !== ranges.length) throw new Error(`${pre}：${r.result.errors.join("；") || fb}`);
    st = r.state;
  };
  const byRaw = st.messageRefs.byRaw;
  const activeBlocks = () => st.blocks.filter((b) => b.active);
  const chunkRanges = i.chunks.map((c, k) => ({
    startRef: byRaw[c.messages[0]!.id]!, endRef: byRaw[c.messages.at(-1)!.id]!,
    summary: sums[k]!, topic: `Durable entries ${c.entryIds[0]}–${c.entryIds.at(-1)}`,
  }));
  apply(chunkRanges, ms, "上下文分块压缩失败", "内核未生成预期块");
  if (reduced) {
    apply([{ startRef: activeBlocks()[0]!.blockId, endRef: activeBlocks().at(-1)!.blockId, summary: reduced, topic: "Durable continuation checkpoint" }],
      kn.prune(ms, st), "上下文分层压缩失败");
  }
  const summary = `${ckTag(i.epoch, i.sourceHash)}\n` + activeBlocks().map((b) => `[历史块 ${i.epoch}:${b.blockId}]\n${b.summary}`).join("\n\n");
  return { summary, blocks: clone(st.blocks), sourceChunks: i.chunks.map((c) => ({ entryIds: c.entryIds, messageIds: c.messages.map((m) => m.id) })) };
}

async function addUsage(tx: D.Tx, cid: Cid, key: string, u: Usage) {
  const d = await tx.doc(D.UsageDoc, cid);
  const tot = own(d.models, key);
  if (!tot) {
    d.models[key] = clone(u);
    return;
  }
  for (const f of U_BASE) tot[f] += u[f];
  for (const f of U_BASE) tot.cost[f] += u.cost[f];
  tot.totalTokens += u.totalTokens;
  tot.cost.total += u.cost.total;
  for (const f of ["cacheWrite1h", "reasoning"] as const) if (u[f] != null) tot[f] = (tot[f] ?? 0) + u[f]!;
}

const summaryText = (m: AssistantMessage) => m.stopReason === "stop" && !m.content.some((p) => p.type === "toolCall")
  ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n").trim() || undefined : undefined;

async function runSummaryStep(i: SumIn, p: Ckpt, r: SumRt, x: Context, ph: Phase, redact: (t: string) => string) {
  const nxSum = (s: string[]) => go({
    phase: i.chunks.length === 1 ? "fold" : s.length < i.chunks.length ? "summarize" : "reduce",
    summaries: s, levels: p.levels, next: [], attempt: 1,
  });
  const cached = ph === "summarize" ? i.cached.find((c) => c.index === p.summaries.length) : undefined;
  if (cached) {
    await r.commit(() => nxSum([...p.summaries, cached.summary]), x);
    return;
  }
  const m = r.models.getModel(i.model.provider, i.model.modelId);
  if (!m) throw new Error("上下文摘要模型不可用。");
  const { deferred: _, ...streamOpts } = r.settings.stream;
  const now = r.now();
  const maxTokens = Math.max(1, Math.min(m.maxTokens || Infinity, Math.floor(i.reserveTokens * 0.6), i.summaryChars));
  const msg = await r.models.completeSimple(m, {
    messages: [{ role: "system", content: BILLION_SUMMARY_SYSTEM, timestamp: now }, { role: "user", content: buildPrompt(i, ph, p), timestamp: now }],
  }, { ...streamOpts, signal: r.signal, maxTokens, cacheRetention: "none", telemetry: x.telemetry });
  r.signal.throwIfAborted();
  const raw = summaryText(msg);
  const safe = raw ? redact(raw) : "";
  const text = safe && safe.length <= i.summaryChars ? safe : undefined;
  const retry = r.settings.retry;
  await r.commit(async (tx) => {
    await addUsage(tx, r.conversationId, mId(i.model), msg.usage);
    if (!text) {
      if (msg.stopReason === "error" && RT.isRetryableAssistantError(msg) && retry.enabled && p.attempt <= retry.maxRetries) {
        const until = r.now() + RT.retryDelayMs(retry, p.attempt);
        return { status: "sleeping", until, checkpoint: { ...p, phase: "retry", retryPhase: ph, until } };
      }
      const message = raw && raw.length > i.summaryChars ? "上下文摘要超出交接预算。" : msg.errorMessage || `上下文摘要未完成（${msg.stopReason}）。`;
      return term({ status: "failed", error: { message } });
    }
    if (ph === "summarize") return nxSum([...p.summaries, text]);
    const next = [...p.next, text];
    const done = next.length === reduceGroups(p.levels.at(-1) ?? p.summaries, i.sourceChars).length;
    return go({ phase: done && next.length === 1 ? "fold" : "reduce", summaries: p.summaries, levels: done ? [...p.levels, next] : p.levels, next: done ? [] : next, attempt: 1 });
  }, x);
}

export function createContextCompactionController(o: ContextCompactionOptions) {
  const h = () => o.getHarness();
  const redact = o.redact ?? ((t: string) => t);
  const edit = <R>(c: Cid, x: Context, fn: (d: CDoc, tx: D.Tx) => R | Promise<R>) =>
    h().commit(async (tx) => fn(await tx.doc(ContextCompactionDoc, c), tx), x);
  const snapDoc = (c: Cid, x: Context) => h().snapshot(ContextCompactionDoc, c, x);
  const snapLive = (c: Cid, x: Context) => h().snapshot(D.LiveDoc, c, x);
  const getConv = (c: Cid, x: Context) => h().conversation(c, x);
  const getSub = (id: number, x: Context) => h().submission(id as Sid, x);
  const rSum = CR.createRedactedCompactionController({ getHarness: o.getHarness, getReserveTokens: o.getReserveTokens, redact });
  const redactMsgs = <T>(ms: T): T => o.redact
    ? redactCredentialData(CR.stripImageDataForCompaction(ms as never), o.redact, { nativeContent: "messages", isKnownSecret: o.isKnownSecret }) as T : ms;

  const sTask = D.defineTask<SumIn, Ckpt, SumOut>({
    name: "kulo.context-summary", version: 1,
    initial: () => ({ phase: "summarize", summaries: [], levels: [], next: [], attempt: 1 }),
    phases: {
      retry: async ({ state: { checkpoint: p } }, rt, x) => {
        if (p.until > rt.now()) await rt.sleepUntil(p.until, p, x);
        else await rt.commit(() => go({ ...p, phase: p.retryPhase, attempt: p.attempt + 1 }), x);
      },
      summarize: (t, rt, x) => runSummaryStep(t.input, t.state.checkpoint, rt, x, "summarize", redact),
      reduce: (t, rt, x) => runSummaryStep(t.input, t.state.checkpoint, rt, x, "reduce", redact),
      fold: async ({ input: i, state: { checkpoint: p } }, rt, x) => {
        const ld = await o.getKernel();
        if (!ld || ld.version !== i.kernelVersion) throw new Error("上下文压缩内核版本已改变。");
        await rt.commit(() => term({ status: "completed", result: foldSummary(ld.kernel, i, p.summaries, p.levels.at(-1)?.[0]) }), x);
      },
    },
    abort: async (_t, rt, x) => { await rt.commit(() => term({ status: "aborted" }), x); },
  });

  const cleanBaselines = new Set<number>();
  const cleanJobs = new Set<number>();
  const pruning = new Map<number, Promise<boolean>>();
  const markDirty = (id: Cid) => {
    cleanBaselines.delete(+id);
    cleanJobs.delete(+id);
  };

  async function onCompact(ip: CR.CompactionHookInput, api: D.HookApi, x: Context) {
    const cid = api.conversationId;
    markDirty(cid);
    const pv = await transcriptPagePrivacy(api, ip.entries, x);
    if (pv.openFrom != null && (await api.snapshot(D.LiveDoc, cid, x))?.run != null) {
      for (const e of ip.entries) if (+e.id >= pv.openFrom) pv.privateIds.add(+e.id);
    }
    const ctx = { entries: ip.entries, privateIds: pv.privateIds };
    const ms = scrubHealthToolDataForCompaction(ip.messages, ctx);
    if (ms === ip.messages && !pv.privateIds.size) return runKernel(ip, api, x);
    const nx = { ...ip, messages: ms, entries: scrubHealthToolDataForCompaction(ip.entries, ctx) };
    const res = await runKernel(nx, api, x);
    if (res) return res;
    const ag = await (await getConv(cid, x))?.agent(x);
    const hasRedacted = ag?.extensions.some((e) => e.tasks?.some((t) => t.definition.name === rSum.task.definition.name));
    return hasRedacted ? rSum.summarize({ ...nx, messages: redactMsgs(ms) }, api, x) : { decline: true as const };
  }

  async function runKernel(ip: CR.CompactionHookInput, api: D.HookApi, x: Context) {
    const cid = api.conversationId;
    if (!(await api.snapshot(ContextCompactionDoc, cid, x))?.enabled || o.isActive?.() === false) return;
    const ld = await o.getKernel();
    const ag = ld ? await (await getConv(cid, x))?.agent(x) : undefined;
    const am = ag?.model;
    const ac = ag?.compaction;
    const m = ld && am ? api.models.getModel(am.provider, am.modelId) : undefined;
    if (!ld || !ag || !am || !m) return;
    const reserveInput = ac?.modelOverrides?.[mId(am)]?.reserveTokens ?? ac?.reserveTokens ?? o.getReserveTokens?.(cid) ?? 16_384;
    const res = CF.clampCompactionConfigForWindow({ ...CF.DEFAULT_COMPACTION_CONFIG, enabled: true, reserveTokens: reserveInput }, m.contextWindow).reserveTokens;
    const mc = Math.max(256, Math.min(o.maxSourceChars ?? 48_000, Math.floor(Math.max(256, m.contextWindow - res - 768))));
    const scrubbedEntries = o.redact ? ip.entries.map((e) => (e.model ? { ...e, model: redactMsgs(e.model) } : e)) : ip.entries;
    const ch = buildChunks(scrubbedEntries, redactMsgs(ip.messages), mc);
    if (!ch.length) return;
    const hash = sha256(JSON.stringify([ip.firstKept, ch]));
    const key = `${api.taskId}:${hash}`;
    const sumChars = Math.max(48, Math.min(Math.floor(mc / 4), Math.floor(res * 0.8)));
    const inst = (ip.instructions ? redact(ip.instructions) : "").slice(0, 2000);
    const pt = +api.taskId;
    const fk = +ip.firstKept;
    const sel = await edit(cid, x, async (d, tx) => {
      if (!d.enabled || o.isActive?.() === false) return;
      const jb = d.jobs;
      if (jb[key]) return { tid: jb[key]!.taskId as D.TaskId<SumOut>, obs: [] as number[] };
      const old = vals(jb).filter((j) => j.compactionTaskId === pt && j.status === "pending");
      const reused = new Map<string, string>();
      for (const j of old) {
        const tk = await tx.task(j.taskId as Tid);
        if (!ACTIVE_STATUSES.has(tk?.state.status ?? "")) continue;
        const oi = tk!.input as unknown as SumIn;
        if (mId(oi.model) !== mId(am) || oi.summaryChars !== sumChars || oi.instructions !== inst) continue;
        for (const [i, s] of (tk!.state.checkpoint as Ckpt).summaries.entries()) reused.set(JSON.stringify(oi.chunks[i]), s);
      }
      const mt = { epoch: ++d.epoch, firstKept: fk, sourceHash: hash, kernelVersion: ld.version };
      const cached = ch.flatMap((c, index) => (reused.has(JSON.stringify(c)) ? [{ index, summary: reused.get(JSON.stringify(c))! }] : []));
      const tid = await tx.createTask(sTask, {
        ...mt, parentTaskId: pt, model: am, contextWindow: m.contextWindow, reserveTokens: res,
        chunks: ch, sourceChars: mc, summaryChars: sumChars, instructions: inst, cached,
      }, { ownership: { kind: "task", taskId: api.taskId }, conversationId: cid });
      for (const j of old) j.status = "superseded";
      jb[key] = { ...mt, taskId: +tid, compactionTaskId: pt, status: "pending" };
      d.kernelVersion = ld.version;
      for (const id of Object.keys(jb).filter((k) => jb[k]!.status !== "pending").slice(0, -16)) delete jb[id];
      return { tid, obs: old.map((j) => j.taskId) };
    });
    if (!sel) return;
    markDirty(cid);
    for (const id of sel.obs) await h().abortTask(id as Tid, x);
    const out = (await h().waitForTask(sel.tid, x)).state.outcome;
    if (out.status === "completed") return { summary: out.result.summary };
    const err = ("error" in out ? out.error?.message : "上下文摘要已中断。") || "上下文摘要失败。";
    await edit(cid, x, (d) => {
      if (d.jobs[key]) Object.assign(d.jobs[key]!, { status: "failed", error: err });
      d.lastError = err;
    });
  }

  async function prune(cid: Cid, x: Context = BG, inRun = false) {
    const k = +cid;
    if (!o.onCompactionBaseline || cleanBaselines.has(k)) return false;
    if (pruning.has(k)) return pruning.get(k)!;
    const run = (async () => {
      const conv = await getConv(cid, x);
      if (!conv) return false;
      const [v, ds, ls] = await Promise.all([conv.context(x), snapDoc(cid, x), snapLive(cid, x)]);
      const idle = ls?.run == null && !ls?.compactions?.length;
      const hid = v.head?.kind === "pi.compaction" && v.head.head != null ? +v.head.id : 0;
      if (!hid || hid <= (ds?.lastPrunedCompactionHead ?? 0)) {
        if (idle) cleanBaselines.add(k);
        return false;
      }
      if (!inRun && ls?.run != null) return false;
      await o.onCompactionBaseline!(cid, +v.head!.head!, x);
      await edit(cid, x, (d) => { d.lastPrunedCompactionHead = Math.max(d.lastPrunedCompactionHead ?? 0, hid); });
      if (idle) cleanBaselines.add(k);
      return true;
    })().finally(() => { if (pruning.get(k) === run) pruning.delete(k); });
    pruning.set(k, run);
    return run;
  }

  async function reconcile(cid: Cid, x: Context = BG) {
    await prune(cid, x, false);
    if (cleanJobs.has(+cid)) return;
    const [sn, ls] = await Promise.all([snapDoc(cid, x), snapLive(cid, x)]);
    const pd = Object.entries(sn?.jobs ?? {}).filter(([, j]) => j.status === "pending");
    if (!pd.length) {
      if (!ls?.compactions?.length) cleanJobs.add(+cid);
      return;
    }
    if (!(await getConv(cid, x))) return;
    for (const [jk, j] of pd) {
      const [p, c] = await Promise.all([h().getTask(j.compactionTaskId as Tid, x), h().getTask(j.taskId as D.TaskId<SumOut>, x)]);
      if (p?.state.status !== "terminal") continue;
      const pr0 = okOut(p) as CompRes | undefined;
      let cp = pr0?.entryId;
      if (pr0?.submissionId != null) {
        const st = await (await getSub(pr0.submissionId, x))?.status(x);
        if (st?.status === "queued") continue;
        if (st?.status === "done" && st.type === "write") cp = +st.entry;
      }
      await edit(cid, x, async (d, tx) => {
        const head = await tx.latestHeadMarker(cid);
        const pl = cp == null ? undefined : await tx.entry(cp as Eid);
        const cur = d.jobs[jk];
        const res = okOut(c);
        if (!cur || cur.status !== "pending" || cur.sourceHash !== j.sourceHash) return;
        const body = pl?.model?.map(textOf).join("\n") ?? "";
        if (cp == null || !res || pl?.kind !== "pi.compaction" || +pl.head! !== cur.firstKept || !body.includes(ckTag(j.epoch, j.sourceHash))) {
          cur.status = "superseded";
          return;
        }
        const payload = clone({
          epoch: j.epoch, kernelVersion: j.kernelVersion, sourceHash: j.sourceHash,
          compactionTaskId: j.compactionTaskId, checkpointEntryId: cp, firstKept: j.firstKept,
          blocks: res.blocks, sourceChunks: res.sourceChunks,
        });
        const arc = await tx.appendEntry(ContextBlocksEntry, cid, { data: payload as never });
        const st = head?.id === cp ? "committed" : "superseded";
        Object.assign(cur, { checkpointEntryId: cp, archiveEntryId: +arc.id, status: st });
        if (st === "committed" && (d.active?.epoch ?? 0) <= cur.epoch) {
          d.active = { epoch: cur.epoch, checkpointEntryId: cp, blockCount: res.blocks.length, kernelVersion: j.kernelVersion };
          d.lastError = null;
        }
      });
    }
  }

  return {
    extension: D.defineExtension({
      name: "kulo-context-compaction", tasks: [sTask],
      hooks: [
        D.hook(D.CompactionTask, { beforeCompact: onCompact }),
        D.hook(D.GenerationTask, {
          beforeRequest: async (_r, a, x) => {
            await reconcile(a.conversationId, x);
            return undefined;
          },
          afterTools: async (_a, _r, a, x) => { await prune(a.conversationId, x, true); },
          afterRun: async (_r, a, x) => {
            await prune(a.conversationId, x, true);
            return undefined;
          },
        }),
      ],
    }),
    reconcile, pruneCommittedBaseline: prune, tryCompact: onCompact,
    async setEnabled(cid: Cid, en: boolean, x: Context = BG) {
      const ld = en ? await o.getKernel() : null;
      if (en && !ld) throw new Error("请先安装 Billion Context 上下文压缩。");
      const pd = await edit(cid, x, (d) => {
        d.enabled = en;
        d.kernelVersion = ld?.version ?? d.kernelVersion;
        return [...new Set(vals(d.jobs).filter((j) => j.status === "pending").map((j) => j.compactionTaskId))];
      });
      if (!en) {
        for (const tid of pd) {
          const sid = (okOut(await h().waitForTask(tid as Tid, x)) as CompRes | undefined)?.submissionId;
          if (sid != null) await (await getSub(sid, x))?.wait(x);
        }
      }
      markDirty(cid);
      await reconcile(cid, x);
    },
    async snapshot(cid: Cid, x: Context = BG) {
      cleanJobs.delete(+cid);
      await reconcile(cid, x);
      return snapDoc(cid, x);
    },
  };
}
