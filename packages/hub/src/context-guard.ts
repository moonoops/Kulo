import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import type { AssistantMessage as AMsg, Message as Msg, Models } from "@earendil-works/pi-ai";
import { calculateContextTokens as calcT, estimateMessageTokens as estT } from "@earendil-works/pi-ai/utils/estimate";
import * as D from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { kset, own } from "./capability-helpers.js";
import * as CF from "./config.js";
import { compact } from "./core/validation.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { ProjectError } from "./projects.js";
import { KuloStateDoc } from "./state.js";

const SKIP = kset("aborted error deferred");
export const EARLY_COMPACT_CIRCUIT_WINDOW_MS = 10 * 60 * 1000;
export const EARLY_COMPACT_CIRCUIT_MAX_FAILURES = 2;
const HARD_C = CF.HARD_CONTEXT_GUARD_CEILING_TOKENS;
type CV = D.ConversationView;
type Conv = D.Conversation;
type Cid = D.ConversationId;
type CC = P.CompactionConfig;
export interface EstimatedContextTokens { tokens: number; source: P.LiveContextSource }
export interface CompactablePrefixAnalysis { canCompact: boolean; cutIndex?: number; droppedTokens: number }
type Est = EstimatedContextTokens;

const okM = (m: Msg): m is AMsg => m.role === "assistant" && !SKIP.has(m.stopReason) && calcT(m.usage) > 0;
const sM = (ms: readonly Msg[]) => ms.reduce((a, m) => a + estT(m), 0);
const mkE = (m: AMsg | undefined, n: number | undefined): Est | undefined =>
  n == null ? undefined : m ? { tokens: calcT(m.usage) + n, source: "usage" } : { tokens: n, source: "estimate" };
const liveOf = (v: CV) => v.docs["pi.live"] as D.LiveState | undefined;
function err(s: number, c: string, m: string): never { throw new ProjectError(s, c, m); }
function sE(es: readonly D.EntryRecord[], from: number) {
  const sl = es.slice(from);
  return sl.some((e) => e.edits?.length) ? undefined : sM(sl.flatMap((e) => (e.model ?? []).filter((m) => m.role !== "assistant" || !SKIP.has(m.stopReason))));
}

function eAct(v: D.ContextView): Est {
  const after = v.head?.id ?? -Infinity;
  const idx = v.entries.findLastIndex((e, i) => e.id > after && !!v.contributions[i]?.some(okM));
  const m = idx >= 0 ? v.contributions[idx]!.findLast(okM) : undefined;
  return mkE(m, sM(m ? v.messages.slice(v.messages.lastIndexOf(m) + 1) : v.messages))!;
}
function eW(v: CV): Est | undefined {
  const { entries: es } = v;
  if (!es.length) return v.before == null ? { tokens: 0, source: "estimate" } : undefined;
  const head = es.findLastIndex((e) => e.head != null);
  const idx = es.findLastIndex((e, i) => i > head && D.AssistantEntry.is(e) && !!e.model?.some(okM));
  if (idx >= 0) return mkE(es[idx]!.model!.findLast(okM), sE(es, idx + 1));
  return v.before != null || head !== -1 ? undefined : mkE(undefined, sE(es, 0));
}
export { eAct as estimateActiveContextFromContextView, eW as estimateContextFromWatchView };
function isCut(c: readonly (readonly Msg[])[], idx: number) {
  const role = c[idx]?.[0]?.role;
  if (role !== "user") return role === "assistant";
  const prev = c.slice(0, idx).flat().findLast((m): m is AMsg => m.role === "assistant");
  const calls = new Set(prev?.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])) ?? []);
  return !calls.size || c.slice(idx).flat().slice(1).find((m) => m.role === "assistant" || (m.role === "toolResult" && calls.has(m.toolCallId)))?.role !== "toolResult";
}
export function analyzeCompactablePrefix(v: D.ContextView, keep: number): CompactablePrefixAnalysis {
  const { contributions: c } = v;
  const start = v.head == null ? 0 : 1;
  let cut: number | undefined;
  for (let i = c.length - 1, kept = 0; i >= start; i--) {
    if ((kept += sM(c[i] ?? [])) < keep) continue;
    const cs = c.flatMap((_, k) => (k >= start && isCut(c, k) ? [k] : []));
    cut = cs.find((x) => x >= i) ?? cs.at(-1);
    break;
  }
  const drop = cut == null ? [] : c.slice(start, cut).flat();
  return drop.length ? { canCompact: true, cutIndex: cut, droppedTokens: sM(drop) } : { canCompact: false, droppedTokens: 0 };
}

type AgentDoc = { model?: { provider?: string; modelId?: string }; compaction?: CC & { modelOverrides?: Record<string, CC> } };
export interface HubContextGuardDeps {
  harness: D.Harness; models: Models; settingsStore: LiveSettingsStore;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isHandoverBarrierActive"> & { isRecovering?: () => boolean };
  onContextUpdated?: (conversationId: number) => void; isArchivingRoot?: () => boolean;
  softTriggerCeiling?: () => number; hardCeilingTokens?: () => number; now?: () => number;
}
export class HubContextGuard {
  #c = new Map<number, { k: string; est: Est }>();
  #f = new Map<number, { k: string; p: Promise<void> }>();
  #p = new Map<number, Promise<P.TopicCompactResult>>();
  #r = new Map<number, { tl: number; n: number; at: number; k?: string }>();
  #tl = new Map<number, number>();
  #hd = new Map<number, number>();
  constructor(private d: HubContextGuardDeps) {}
  get #g() { return this.d.runtimeGates; }
  get #h() { return this.d.harness; }
  get #s() { return this.d.settingsStore; }
  #now() { return this.d.now ? this.d.now() : Date.now(); }
  recordCompactionDeclined(id: number, _r: P.CompactionDeclineReason) { this.#fail(id, this.#tl.get(id) ?? 0); }
  isEarlyCompactionCircuitOpen(id: number, tl: number, now = this.#now()) {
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
  invalidateConversation(id: number) { this.#c.delete(id); }
  invalidateAll() { this.#c.clear(); }
  isCompacting(id: number) { return this.#p.has(id); }
  #ok() {
    const g = this.#g;
    if (g.isClosed()) err(503, "hub_closed", "服务正在关闭，暂无法整理上下文。");
    if (g.isHandoverBarrierActive()) err(503, "cluster_handover_in_progress", "正在进行主备交接，请稍后再试。");
  }
  projectLiveContext(v: CV, cid: number, cv?: Conv): P.LiveContextState {
    const lv = liveOf(v);
    const { key: mk, th } = this.#th(v.docs["pi.agent"] as AgentDoc | undefined);
    const hd = +(v.entries.findLast((e) => D.CompactionEntry.is(e) || e.head != null)?.id ?? 0);
    if (hd > (this.#hd.get(cid) ?? 0)) {
      this.#hd.set(cid, hd);
      this.#r.delete(cid);
    }
    const tl = +(v.entries.at(-1)?.id ?? 0);
    this.#tl.set(cid, tl);
    if (lv?.compactionFailure?.error) this.#fail(cid, tl, `${tl}|${lv.compactionFailure.error}`);
    const k = `${cid}|${mk}|${hd}|${tl}|${v.before != null ? 1 : 0}`;
    let est = this.#c.get(cid)?.k === k ? this.#c.get(cid)!.est : undefined;
    if (!est) {
      const f = eW(v);
      if (f) {
        est = f;
        this.#c.set(cid, { k, est });
      } else if (cv && !this.#g.isClosed()) this.#sched(cid, cv, k);
    }
    return compact({
      tokens: est?.tokens, source: est?.source, window: th.window, softLimit: th.softLimit, warnLimit: th.warnLimit,
      compacting: lv?.compactions?.length ? true : undefined, compactionError: lv?.compactionFailure?.error,
    });
  }
  async maybeTriggerEarlyCompaction(tid: string, cid: number, lc: P.LiveContextState | undefined, v: CV, x: Ctx = BG) {
    const g = this.#g;
    if (g.isClosed() || g.isHandoverBarrierActive() || g.isRecovering?.() || !this.#s.getCompactionConfig().enabled) return;
    const ceil = this.d.hardCeilingTokens?.() ?? (lc && lc.softLimit >= HARD_C ? Math.max(HARD_C, lc.warnLimit) : HARD_C);
    const lv = liveOf(v);
    const tl = +(v.entries.at(-1)?.id ?? 0);
    if (lc?.tokens == null || lc.tokens < ceil || lv?.run != null || lv?.compactions?.length || this.#p.has(cid) || this.isEarlyCompactionCircuitOpen(cid, tl)) return;
    try {
      const res = await this.compactTopic(tid, x);
      if (!res.compacted) this.#fail(cid, tl);
      return res;
    } catch (e) {
      const st = (e as { status?: number } | null)?.status;
      if (st !== 409 && st !== 503 && st !== 404) this.#fail(cid, tl);
      return;
    }
  }
  async compactConversationAtomic(cid: number, x: Ctx = BG) {
    this.#ok();
    const cur = this.#p.get(cid);
    if (cur) return cur;
    const run = this.#compact(cid as Cid, x).finally(() => { if (this.#p.get(cid) === run) this.#p.delete(cid); });
    this.#p.set(cid, run);
    return run;
  }
  async compactTopic(tid: string, x: Ctx = BG) {
    this.#ok();
    const t = own((await this.#h.snapshot(KuloStateDoc, x))?.topics, tid);
    if (t?.deletedAt) err(404, "topic_deleted", "会话已删除。");
    if (!t) err(404, "topic_not_found", "会话不存在。");
    if (t.archived) err(409, "topic_archived", "会话已归档，请还原后再整理上下文。");
    if (tid === "root" && this.d.isArchivingRoot?.()) err(409, "main_archive_in_progress", "主对话正在归档中，请稍候。");
    return this.compactConversationAtomic(t.conversationId, x);
  }
  async #compact(cid: Cid, x: Ctx): Promise<P.TopicCompactResult> {
    const cv = await this.#h.conversation(cid, x);
    if (!cv) err(404, "conversation_missing", "会话引用的对话记录不存在。");
    const lv = await this.#h.snapshot(D.LiveDoc, cid, x);
    if (lv?.run != null) err(409, "topic_busy", "当前会话正在生成回复，请等待本轮结束后再整理。");
    if (lv?.compactions?.length) err(409, "compaction_in_progress", "上下文正在整理中，请稍候。");
    const [ag, cx] = await Promise.all([cv.agent(x), cv.context(x)]);
    const { th } = this.#th({ model: ag.model, compaction: ag.compaction as AgentDoc["compaction"] });
    if (!analyzeCompactablePrefix(cx, th.keepRecentTokens).canCompact) return { compacted: false, reason: "nothing_to_compact" };
    const taskId = await cv.compact(undefined, x);
    this.#c.delete(+cid);
    return { compacted: true, taskId: +taskId };
  }
  #th(doc?: AgentDoc) {
    const lm = this.#s.getModel();
    const b = this.#s.getCompactionConfig();
    const p = doc?.model?.provider || lm.defaultProvider || "";
    const m = doc?.model?.modelId || lm.defaultModel || "";
    const key = `${p}/${m}`;
    const cw = p && m ? this.d.models.getModel(p, m)?.contextWindow : undefined;
    const ov = doc?.compaction?.modelOverrides?.[key] ?? doc?.compaction;
    const c: CC = {
      enabled: ov?.enabled ?? b.enabled, reserveTokens: ov?.reserveTokens ?? b.reserveTokens,
      keepRecentTokens: ov?.keepRecentTokens ?? b.keepRecentTokens, backgroundTokens: ov?.backgroundTokens ?? b.backgroundTokens,
    };
    return { key, th: CF.computeContextThresholds(c, cw && cw > 0 ? cw : lm.contextWindow || CF.DEFAULT_CONTEXT_WINDOW, this.d.softTriggerCeiling?.()) };
  }
  #sched(cid: number, cv: Conv, k: string) {
    if (this.#f.get(cid)?.k === k) return;
    const p = cv.context(BG).then((v) => {
      if (this.#g.isClosed()) return;
      this.#c.set(cid, { k, est: eAct(v) });
      this.d.onContextUpdated?.(cid);
    }, () => {}).finally(() => { if (this.#f.get(cid)?.p === p) this.#f.delete(cid); });
    this.#f.set(cid, { k, p });
  }
}
