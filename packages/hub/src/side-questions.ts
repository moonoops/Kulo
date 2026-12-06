import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { kset, own, safeInt, vals } from "./capability-helpers.js";
import { queuedChatEntries } from "./chat-submissions.js";
import { abortConversationSafely } from "./conversation-abort.js";
import { compact } from "./core/validation.js";
import { redactCredentialData } from "./credential-redaction.js";
import { KeyedSerialQueue } from "./hub-delivery-coordinator.js";
import { extractDisplayMessages, extractLiveState } from "./hub-display-projection.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { KuloUserEntry } from "./ui-cards.js";

type Rec = P.SideQuestionRecord;
type View = P.SideQuestionView;
type Conv = D.Conversation;
type ConvId = D.ConversationId;
type Doc = SideQuestionsDocState;
const BAD_STOPS = kset("error aborted deferred");
const PROMPT = [
  "You are answering an ephemeral, read-only side question (/btw) branched from the parent conversation.",
  "Rules:",
  "- Answer directly and concisely based on the inherited conversation context and any quoted snippet.",
  "- Zero tools are available in this side question. Never claim to execute commands, edit files, call tools, or mutate external state.",
  "- This side thread is isolated and never writes to the main conversation, working memory, or private identity files.",
].join("\n");

export interface SideQuestionsDocState { activeByTopic: Record<string, string>; records: Record<string, Rec> }
export const SideQuestionsDoc = D.defineDoc<Doc & D.JsonObject>({
  kind: "kulo.side_questions", version: 1, scope: "session",
  initial: () => ({ activeByTopic: {}, records: {} }) as Doc & D.JsonObject,
  checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= 16,
});
export class SideQuestionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "SideQuestionError";
  }
}
function fail(s: number, c: string, m: string): never { throw new SideQuestionError(s, c, m); }
const checkInt = (v: number | undefined, c: string, m: string) => { if (v != null && !safeInt(v, 1)) fail(400, c, m); };
const reqTrim = (raw: string, c: string, m: string) => raw.trim() || fail(400, c, m);
const isParentUsable = (st: Readonly<KuloDurableState> | undefined, tid: string, cid: number) => {
  const t = st?.topics?.[tid];
  return Boolean(t && t.deletedAt == null && (!t.archived || t.master) && t.conversationId === cid);
};

export function sanitizeSideQuestionText(raw: string | undefined, red: (t: string) => string, max: number, opts: { preserveNewlines?: boolean } = {}): string {
  const apply = (v: string) => redactCredentialData({ text: P.redactSensitiveText(P.redactDeviceInvitationText(P.redactSecrets(red(P.redactSecrets(v))))) }, red).text;
  const s = apply(raw ?? "");
  const clean = opts.preserveNewlines ? s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim() : s.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
  const ver = apply(clean.slice(0, max).trimEnd());
  return ver.length <= max ? ver : apply(ver.slice(0, max)).slice(0, max);
}
export function buildSideQuestionSystemPrompt(q?: string): string {
  return q ? `${PROMPT}\n\nQuoted snippet from the parent conversation:\n${q}` : PROMPT;
}
export interface SafeForkScanState { pendingToolResultIds: Set<string>; trailingToolResultBoundaryId?: D.EntryId }
export function selectSafeForkBoundaryFromDescending(es: readonly D.EntryRecord[], st: SafeForkScanState = { pendingToolResultIds: new Set() }): D.EntryId | undefined {
  const reset = () => {
    st.pendingToolResultIds.clear();
    st.trailingToolResultBoundaryId = undefined;
  };
  for (const e of es) {
    if (!safeInt(Number(e.id), 1)) continue;
    if (D.ToolResultEntry.is(e)) {
      const m = e.model?.[0] as { role?: string; toolCallId?: unknown } | undefined;
      if (m?.role === "toolResult" && typeof m.toolCallId === "string" && m.toolCallId.trim()) {
        st.trailingToolResultBoundaryId ??= e.id;
        st.pendingToolResultIds.add(m.toolCallId);
      }
    } else if (D.AssistantEntry.is(e)) {
      const m = e.model?.[0] as { role?: string; stopReason?: string; content?: Array<{ type?: string; id?: string }> } | undefined;
      if (!m || m.role !== "assistant" || (m.stopReason && BAD_STOPS.has(m.stopReason))) {
        reset();
        continue;
      }
      const calls = Array.isArray(m.content) ? m.content.filter((b): b is { type: "toolCall"; id: string } => Boolean(b?.type === "toolCall" && typeof b.id === "string" && b.id)) : [];
      if (m.stopReason === "toolUse" || calls.length) {
        if (calls.length && st.trailingToolResultBoundaryId != null && calls.every((c) => st.pendingToolResultIds.has(c.id))) return st.trailingToolResultBoundaryId;
        reset();
      } else {
        reset();
        return e.id;
      }
    } else if (D.UserEntry.is(e) || KuloUserEntry.is(e) || D.CompactionEntry.is(e) || D.ResetEntry.is(e)) {
      reset();
      return e.id;
    }
  }
}
export async function findSafeForkBoundary(parent: Pick<Conv, "entries">, ctx: Ctx = BG): Promise<D.EntryId | undefined> {
  const st: SafeForkScanState = { pendingToolResultIds: new Set() };
  let cursor: D.Cursor | undefined;
  for (let i = 0; i < 32; i++) {
    const page = await parent.entries({ order: "descending" }, 64, cursor, ctx);
    if (!page.items.length) return;
    const found = selectSafeForkBoundaryFromDescending(page.items, st);
    if (found != null) return found;
    if (!page.next) return;
    cursor = page.next;
  }
}
async function ensureDoc(tx: D.Tx): Promise<Doc> {
  const doc = await tx.doc(SideQuestionsDoc);
  doc.activeByTopic ??= {};
  doc.records ??= {};
  return doc;
}
function closeRec(doc: Doc, r: Rec, now: number, reason: string, status: Extract<P.SideQuestionStatus, "closed" | "interrupted"> = "closed") {
  Object.assign(r, { status, closedAt: now, updatedAt: now, closedReason: reason });
  if (doc.activeByTopic[r.parentTopicId] === r.id) delete doc.activeByTopic[r.parentTopicId];
}
function dropRec(doc: Doc, id: string, r?: Rec) {
  if (r && doc.activeByTopic[r.parentTopicId] === id) delete doc.activeByTopic[r.parentTopicId];
  delete doc.records[id];
}
function pruneClosed(doc: Doc) {
  const closed = vals(doc.records).filter((r) => r.status !== "active").sort((a, b) => (a.closedAt ?? a.updatedAt) - (b.closedAt ?? b.updatedAt));
  for (let i = 0; i < closed.length - 64; i++) dropRec(doc, closed[i]!.id, closed[i]!);
}
function pruneExpiredDoc(doc: Doc, now: number) {
  doc.activeByTopic ??= {};
  doc.records ??= {};
  const expired: number[] = [];
  for (const [id, r] of Object.entries(doc.records)) {
    if (!r || now >= r.expiresAt) {
      if (r?.status === "active") expired.push(r.conversationId);
      dropRec(doc, id, r);
    }
  }
  for (const [tid, aid] of Object.entries(doc.activeByTopic)) if (doc.records[aid]?.status !== "active") delete doc.activeByTopic[tid];
  return expired;
}
export async function offlineSideQuestionsInTx(
  tx: D.Tx,
  p: { topicId?: string; conversationId?: number; status?: Extract<P.SideQuestionStatus, "closed" | "interrupted">; reason: string; now: number; redact: (t: string) => string },
): Promise<number[]> {
  const doc = await ensureDoc(tx);
  const reason = sanitizeSideQuestionText(p.reason, p.redact, 120);
  const toAbort: number[] = [];
  for (const r of vals(doc.records)) {
    if (r.status !== "active" || (r.parentTopicId !== p.topicId && r.parentConversationId !== p.conversationId)) continue;
    closeRec(doc, r, p.now, reason, p.status ?? "closed");
    toAbort.push(r.conversationId);
  }
  if (p.topicId != null && doc.activeByTopic[p.topicId] && doc.records[doc.activeByTopic[p.topicId]!]?.status !== "active") delete doc.activeByTopic[p.topicId];
  pruneClosed(doc);
  return toAbort;
}
export async function abortSideQuestionConversations(h: D.Harness, ids: readonly number[], ctx: Ctx = BG) {
  for (const cid of new Set(ids.filter((id) => safeInt(id, 1)))) {
    try {
      const conv = await h.conversation(cid as ConvId, ctx);
      if (conv) await abortConversationSafely(h, conv, ctx);
    } catch (e) {
      console.warn("[KuloSideQuestions] Failed to abort side-question conversation", cid, e);
    }
  }
}
export interface SideQuestionServiceDeps {
  harness: D.Harness; redactionExt: D.Extension; isArchivingRoot: () => boolean;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive" | "resumeIfNotRecovering">;
  resolveOrchestratorAgent: () => { model?: D.ModelRef; thinkingLevel?: ModelThinkingLevel };
  redact: (t: string) => string; now?: () => number; cleanupIntervalMs?: number;
}
function assertParent(st: Readonly<KuloDurableState> | undefined, tid: string, arch: boolean, expCid?: number) {
  const t = own(st?.topics, tid);
  if (!t || t.deletedAt != null) fail(404, "topic_not_found", "父话题不存在或已删除。");
  if (t.archived && !t.master) fail(409, "topic_archived", "父话题已归档，请还原后再发起支线提问。");
  if (tid === "root" && (arch || st?.pendingMainArchiveFinalize)) fail(409, "main_archive_in_progress", "主对话正在归档，请稍后再发起支线提问。");
  if (expCid != null && t.conversationId !== expCid) fail(409, "parent_conversation_changed", "父会话已更新，请刷新后重试。");
  return t;
}

export class SideQuestionService {
  readonly #d: SideQuestionServiceDeps;
  readonly #q = new KeyedSerialQueue();
  #tm: ReturnType<typeof setInterval> | null = null;
  constructor(deps: SideQuestionServiceDeps) { this.#d = deps; }
  #now = () => (this.#d.now ? this.#d.now() : Date.now());
  #clean = (s: string | undefined, max: number, nl = false) => sanitizeSideQuestionText(s, this.#d.redact, max, nl ? { preserveNewlines: true } : {});
  #tx = <T>(fn: (tx: D.Tx) => Promise<T>, ctx: Ctx) => this.#d.harness.commit(fn, ctx);
  #snap = (ctx: Ctx) => this.#d.harness.snapshot(SideQuestionsDoc, ctx);
  #conv = (cid: number, ctx: Ctx) => this.#d.harness.conversation(cid as ConvId, ctx);
  #abort = (ids: readonly number[], ctx: Ctx) => ids.length ? abortSideQuestionConversations(this.#d.harness, ids, ctx) : Promise.resolve();
  async #reqRec(raw: string, ctx: Ctx) {
    const id = reqTrim(raw, "invalid_side_question_id", "支线标识无效。");
    const rec = (await this.#snap(ctx))?.records?.[id];
    if (!rec) fail(404, "side_question_not_found", "支线提问不存在或已过期下线。");
    return { id, rec };
  }
  async #reqConv(cid: number, ctx: Ctx) {
    const c = await this.#conv(cid, ctx);
    if (!c) fail(404, "side_question_conversation_missing", "支线对话记录不存在。");
    return c;
  }
  #assertReady() {
    const g = this.#d.runtimeGates;
    if (g.isClosed() || g.isRecovering() || g.isHandoverBarrierActive()) fail(503, "hub_unavailable", "中枢当前不可操作支线提问，请稍后重试。");
  }
  async start(ctx: Ctx = BG) {
    await this.pruneExpired(ctx);
    if (this.#tm || this.#d.runtimeGates.isClosed()) return;
    this.#tm = setInterval(() => {
      if (!this.#d.runtimeGates.isClosed() && !this.#d.runtimeGates.isHandoverBarrierActive()) {
        void this.pruneExpired(BG).catch((e) => console.warn("[KuloSideQuestions] Periodic TTL cleanup failed", e));
      }
    }, this.#d.cleanupIntervalMs ?? 900_000);
    this.#tm.unref?.();
  }
  async close() {
    if (this.#tm) clearInterval(this.#tm);
    this.#tm = null;
    await this.#q.drain();
  }
  async interruptActiveOnFailover(ctx: Ctx = BG) {
    const now = this.#now();
    const reason = this.#clean("主备切换或异常重启，支线已中止", 120);
    const ids = await this.#tx(async (tx) => {
      const doc = await ensureDoc(tx);
      const act = vals(doc.records).filter((r) => r.status === "active");
      for (const r of act) closeRec(doc, r, now, reason, "interrupted");
      doc.activeByTopic = {};
      pruneClosed(doc);
      return act.map((r) => r.conversationId);
    }, ctx);
    await this.#abort(ids, ctx);
    return ids.length;
  }
  async pruneExpired(ctx: Ctx = BG) {
    const now = this.#now();
    const snap = await this.#snap(ctx);
    if (!snap) return { expiredCount: 0, abortedConversationIds: [] as number[] };
    const stale = (id: string) => {
      const r = snap.records?.[id];
      return !r || r.status !== "active" || now >= r.expiresAt;
    };
    if (!vals(snap.records).some((r) => r && now >= r.expiresAt) && !vals(snap.activeByTopic).some(stale)) {
      return { expiredCount: 0, abortedConversationIds: [] as number[] };
    }
    const ids = await this.#tx(async (tx) => pruneExpiredDoc(await tx.doc(SideQuestionsDoc), now), ctx);
    await this.#abort(ids, ctx);
    return { expiredCount: ids.length, abortedConversationIds: ids };
  }
  async createSideQuestion(tidRaw: string, i: P.SideQuestionCreateRequest = {}, ctx: Ctx = BG): Promise<View> {
    this.#assertReady();
    const tid = reqTrim(tidRaw, "invalid_topic_id", "请提供有效的父话题 ID。");
    if (tid === "root" && this.#d.isArchivingRoot()) fail(409, "main_archive_in_progress", "主对话正在归档，请稍后再发起支线提问。");
    const q = typeof i.question === "string" ? i.question.trim() : "";
    if (q.length > P.SIDE_QUESTION_QUESTION_MAX_CHARS) fail(400, "question_too_long", "支线提问内容过长，请精简后再试。");
    checkInt(i.sourceMessageId, "invalid_source_message", "引用的消息编号无效。");
    checkInt(i.expectedParentConversationId, "invalid_parent_conversation", "父会话编号无效。");
    return this.#q.enqueue(tid, async () => {
      this.#assertReady();
      const topic = assertParent(await this.#d.harness.snapshot(KuloStateDoc, ctx), tid, this.#d.isArchivingRoot(), i.expectedParentConversationId);
      const parent = await this.#conv(topic.conversationId, ctx);
      if (!parent) fail(404, "parent_conversation_missing", "父会话记录不存在。");
      const pa = await parent.agent(ctx);
      const fb = this.#d.resolveOrchestratorAgent();
      const model = pa.model ?? fb.model;
      if (!model?.modelId?.trim()) fail(400, "model_not_selected", "请先选择供应商和模型，再发起支线提问。");
      const forkId = await findSafeForkBoundary(parent, ctx);
      const quote = typeof i.quoteSnippet === "string" && i.quoteSnippet.trim() ? this.#clean(i.quoteSnippet, P.SIDE_QUESTION_QUOTE_MAX_CHARS, true) : undefined;
      const title = this.#clean((typeof i.title === "string" && i.title.trim()) || q || quote || "支线提问", P.SIDE_QUESTION_TITLE_MAX_CHARS) || "支线提问";
      const agent: D.AgentChange = compact({
        model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: pa.model ? pa.thinkingLevel : fb.thinkingLevel,
        extensions: [this.#d.redactionExt], tools: [], modelTools: [], instructions: buildSideQuestionSystemPrompt(quote), cwd: null, maxTurns: 1, compaction: { enabled: false },
      });
      const id = `sq-${randomUUID()}`;
      const now = this.#now();
      let created: Rec | undefined;
      let toAbort: number[] = [];
      const init = async (tx: D.Tx, newCid: ConvId) => {
        assertParent(await tx.doc(KuloStateDoc), tid, this.#d.isArchivingRoot(), topic.conversationId);
        const doc = await ensureDoc(tx);
        toAbort = pruneExpiredDoc(doc, now);
        const prev = doc.activeByTopic[tid] ? doc.records[doc.activeByTopic[tid]!] : undefined;
        if (prev?.status === "active") {
          closeRec(doc, prev, now, this.#clean("已开启新支线", 120));
          toAbort.push(prev.conversationId);
        }
        const rec: Rec = compact({
          id, parentTopicId: tid, parentConversationId: topic.conversationId, conversationId: Number(newCid),
          forkedAtEntryId: forkId != null ? Number(forkId) : undefined, title, quoteSnippet: quote, sourceMessageId: i.sourceMessageId,
          status: "active" as const, userTurnCount: 0, maxUserTurns: P.SIDE_QUESTION_MAX_USER_TURNS, createdAt: now, updatedAt: now, expiresAt: now + P.SIDE_QUESTION_TTL_MS,
        });
        doc.records[id] = rec;
        doc.activeByTopic[tid] = id;
        pruneClosed(doc);
        created = clone(rec);
      };
      const opts = { ownership: { kind: "ownerless" as const }, agent, init };
      const conv = forkId != null ? await parent.fork(forkId, opts, ctx) : await this.#d.harness.createConversation(opts, ctx);
      await this.#abort(toAbort, ctx);
      return q ? this.#submitLocked(id, conv, q, i.requestId, ctx) : this.#buildView(created!, conv, ctx);
    });
  }
  async getActiveSideQuestion(tidRaw: string, ctx: Ctx = BG): Promise<View | null> {
    const tid = reqTrim(tidRaw, "invalid_topic_id", "请提供有效的父话题 ID。");
    await this.pruneExpired(ctx);
    const [doc, st] = await Promise.all([this.#snap(ctx), this.#d.harness.snapshot(KuloStateDoc, ctx)]);
    const rec = doc?.activeByTopic?.[tid] ? doc.records?.[doc.activeByTopic[tid]!] : undefined;
    if (!rec || rec.status !== "active") return null;
    if (!isParentUsable(st, tid, rec.parentConversationId)) {
      const p = { topicId: tid, conversationId: rec.parentConversationId, reason: "父话题不可用", now: this.#now(), redact: this.#d.redact };
      await this.#abort(await this.#tx((tx) => offlineSideQuestionsInTx(tx, p), ctx), ctx);
      return null;
    }
    const conv = await this.#conv(rec.conversationId, ctx);
    return conv ? this.#buildView(clone(rec), conv, ctx) : null;
  }
  async getSideQuestion(idRaw: string, ctx: Ctx = BG): Promise<View> {
    await this.pruneExpired(ctx);
    const { rec } = await this.#reqRec(idRaw, ctx);
    return this.#buildView(clone(rec), await this.#reqConv(rec.conversationId, ctx), ctx);
  }
  async sendMessage(idRaw: string, i: P.SideQuestionMessageRequest, ctx: Ctx = BG): Promise<View> {
    this.#assertReady();
    const q = typeof i?.question === "string" ? i.question.trim() : "";
    if (!q) fail(400, "empty_question", "请输入支线提问内容。");
    if (q.length > P.SIDE_QUESTION_QUESTION_MAX_CHARS) fail(400, "question_too_long", "支线提问内容过长，请精简后再试。");
    const { id, rec } = await this.#reqRec(idRaw, ctx);
    return this.#q.enqueue(rec.parentTopicId, async () => {
      this.#assertReady();
      return this.#submitLocked(id, await this.#reqConv(rec.conversationId, ctx), q, i.requestId, ctx);
    });
  }
  async closeSideQuestion(idRaw: string, ctx: Ctx = BG, reason = "用户关闭支线"): Promise<P.SideQuestionCloseResponse> {
    const id = reqTrim(idRaw, "invalid_side_question_id", "支线标识无效。");
    const rec = (await this.#snap(ctx))?.records?.[id];
    if (!rec) return { closed: true, id, status: "expired" };
    return this.#q.enqueue(rec.parentTopicId, async () => {
      const { status, cid } = await this.#tx(async (tx) => {
        const doc = await ensureDoc(tx);
        const cur = doc.records[id];
        if (!cur) return { status: "expired" as P.SideQuestionStatus, cid: undefined };
        if (doc.activeByTopic[cur.parentTopicId] === id) delete doc.activeByTopic[cur.parentTopicId];
        if (cur.status !== "active") return { status: cur.status, cid: cur.conversationId };
        closeRec(doc, cur, this.#now(), this.#clean(reason, 120));
        pruneClosed(doc);
        return { status: "closed" as P.SideQuestionStatus, cid: cur.conversationId };
      }, ctx);
      if (cid != null) await this.#abort([cid], ctx);
      return { closed: true, id, status };
    });
  }
  async #submitLocked(id: string, conv: Conv, rawQ: string, reqId: string | undefined, ctx: Ctx): Promise<View> {
    const cleanReq = reqId?.trim() || undefined;
    const now = this.#now();
    const safeQ = P.redactDeviceInvitationText(rawQ);
    const entry = { kind: KuloUserEntry.kind, data: compact({ kuloContentVersion: 1, text: safeQ, attachments: [], requestId: cleanReq, createdAt: now }) as unknown as D.JsonObject };
    let toAbort: number[] = [];
    let err: SideQuestionError | undefined;
    const stop = (s: number, c: string, m: string) => {
      err = new SideQuestionError(s, c, m);
      return undefined;
    };
    const committed = await this.#tx(async (tx) => {
      const existing = cleanReq ? await tx.submissionByRequest(conv.id, cleanReq) : undefined;
      const doc = await ensureDoc(tx);
      const st = await tx.doc(KuloStateDoc);
      const rec = doc.records[id];
      if (!rec) return stop(404, "side_question_not_found", "支线提问不存在或已过期下线。");
      if (now >= rec.expiresAt) {
        toAbort = pruneExpiredDoc(doc, now);
        return stop(410, "side_question_expired", "支线提问已超过 24 小时并自动下线，请发起新的支线提问。");
      }
      if (rec.status !== "active") return stop(409, "side_question_closed", "该支线提问已结束，请发起新的支线提问。");
      if (!isParentUsable(st, rec.parentTopicId, rec.parentConversationId)) {
        closeRec(doc, rec, now, this.#clean("父话题已归档或删除", 120));
        toAbort = [rec.conversationId];
        return stop(409, "parent_topic_unavailable", "父话题已归档或删除，关联支线已自动下线。");
      }
      if (existing) return clone(rec);
      if (rec.userTurnCount >= rec.maxUserTurns) {
        return stop(409, "side_question_turn_limit_reached", `当前支线已达到 ${rec.maxUserTurns} 轮追问上限，请关闭后发起新的支线提问，或将结论插入主输入框继续讨论。`);
      }
      await conv.submit(tx, compact({ type: "input" as const, content: safeQ, whenBusy: "followUp" as const, entry, requestId: cleanReq }));
      Object.assign(rec, { userTurnCount: rec.userTurnCount + 1, updatedAt: now, expiresAt: now + P.SIDE_QUESTION_TTL_MS });
      return clone(rec);
    }, ctx);
    await this.#abort(toAbort, ctx);
    if (err) throw err;
    this.#d.runtimeGates.resumeIfNotRecovering();
    return this.#buildView(committed!, conv, ctx);
  }
  async #readOwn(rec: Readonly<Rec>, conv: Conv, ctx: Ctx) {
    const out: D.EntryRecord[] = [];
    let cursor: D.Cursor | undefined;
    for (let i = 0; i < 16; i++) {
      const page = await conv.entries({ order: "descending" }, 64, cursor, ctx);
      if (!page.items.length) break;
      const idx = page.items.findIndex((e) => Number(e.conversationId) !== rec.conversationId);
      out.push(...(idx < 0 ? page.items : page.items.slice(0, idx)));
      if (idx >= 0 || !page.next) break;
      cursor = page.next;
    }
    return out.reverse();
  }
  async #buildView(rec: Rec, conv: Conv, ctx: Ctx): Promise<View> {
    const [liveDoc, inboxDoc, own] = await Promise.all([
      this.#d.harness.snapshot(D.LiveDoc, conv.id, ctx), this.#d.harness.snapshot(D.InboxDoc, conv.id, ctx), this.#readOwn(rec, conv, ctx),
    ]);
    const syn = { conversation: { id: conv.id }, conversationId: conv.id, entries: own, docs: compact({ "pi.live": liveDoc, "pi.inbox": inboxDoc }) } as unknown as D.ConversationView;
    const q = queuedChatEntries(syn);
    const opts = { redactToolText: this.#d.redact };
    const remainingTurns = Math.max(0, rec.maxUserTurns - rec.userTurnCount);
    return redactCredentialData({
      record: clone(rec),
      messages: [...extractDisplayMessages(own, opts), ...extractDisplayMessages(q.entries, opts).map((it) => ({ ...it, ...q.deliveries.get(it.id) }))],
      live: extractLiveState(syn, own), remainingTurns, limitReached: remainingTurns === 0,
    }, this.#d.redact);
  }
}
