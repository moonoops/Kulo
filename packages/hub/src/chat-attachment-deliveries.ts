import type { Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { sha256 } from "./capability-helpers.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import * as DR from "./delivery-receipts.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { ProjectError } from "./projects.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { ticketReviewScope, type TicketReviewScope } from "./ticket-review.js";
import { canUseUploadSource, conversationUploadScope } from "./upload-access.js";
import { injectEventToolsInTx } from "./tool-surface.js";
import { KuloUserEntry } from "./ui-cards.js";
import { UploadError, type KuloUploadStore, type StoredUploadRecord } from "./uploads.js";

export interface ChatVoiceTarget {
  topicId?: string; projectId?: string; principalId: string;
  expectedProjectScope?: string | null; expectedConversationId?: number;
}

export interface ChatDeliveryDraft {
  clientInput?: true;
  seenSpeechIds?: number[];
  assistant?: P.TopicAssistant; assistantRevision?: number;
  topicId: string; conversationId: number; targetDeviceId: string; content: string; attachmentIds: string[];
  projectScope?: string | null; sourceProjectScopes?: Record<string, string>;
  sourceScopes?: Record<string, string[]>; principalId: string; source?: ChatMessageSource; requestId?: string;
  receivedAt: number; whenBusy: "steer" | "followUp"; replyTo?: P.ChatReplyReference;
  agentDispatchIntent?: P.AgentDispatchIntent; voiceDelegation?: boolean; receipt?: DR.DeliveryReceiptIdentity;
}
const sessionDoc = <T extends D.JsonObject>(kind: string, initial: () => T, n: number) =>
  D.defineDoc<T>({ kind, version: 1, scope: "session", initial, checkpointWhen: (_v, _o, i) => i.deltasSinceBase >= n });
export const PendingChatAttachmentsDoc = sessionDoc<{ messages: Record<string, ChatDeliveryDraft> } & D.JsonObject>(
  "kulo.pending-chat-attachments", () => ({ messages: {} }), 32,
);
export const ChatAttachmentGrantsDoc = sessionDoc<{ byAsset: Record<string, string[]> } & D.JsonObject>(
  "kulo.chat-attachment-grants", () => ({ byAsset: {} }), 64,
);
function fail(s: number, c: string, m: string): never { throw new ProjectError(s, c, m); }
const forbidden = (): never => fail(403, "attachment_forbidden", "无权引用此附件。");

export async function observeChatAttachmentGrants(h: D.Harness, up: KuloUploadStore, ctx: Ctx) {
  await h.commit(async (tx) => { await tx.doc(ChatAttachmentGrantsDoc); }, ctx);
  let seen = false;
  const set = (v: Record<string, string[]>) => {
    seen = true;
    up.setCommittedChatScopes(v);
  };
  const obs = await h.observeDoc(ChatAttachmentGrantsDoc, { advance: (c) => { if (c.kind === "value") set(c.value.byAsset); }, end: () => set({}) }, ctx);
  if (!obs) throw new Error("Chat attachment grants are unavailable");
  if (!seen) up.setCommittedChatScopes(obs.value.byAsset);
}
export function assertChatDestination(st: Readonly<KuloDurableState>, d: Pick<ChatDeliveryDraft, "topicId" | "conversationId">, o?: { allowArchived?: boolean }) {
  const t = st.topics?.[d.topicId];
  if (!t || t.deletedAt != null || t.conversationId !== d.conversationId) fail(404, "topic_deleted", "会话已删除。");
  if (!o?.allowArchived && t.archived) fail(409, "topic_archived", "会话已归档，请还原后再继续发送。");
  return t;
}

export async function assertChatDraft(tx: D.Tx, d: ChatDeliveryDraft) {
  const t = assertChatDestination(await tx.doc(KuloStateDoc), d);
  if ((d.assistantRevision ?? 0) !== (t.assistantRevision ?? 0)) fail(409, "topic_assistant_changed", "本话题使用的 AI 已变更。请确认当前选择后再试。");
  await chatProjectScope(tx, t, d.targetDeviceId, d.projectScope ?? null);
  if ((t.targetDeviceId ?? "") !== d.targetDeviceId) fail(409, "target_device_busy", "目标设备已变更，请重试发送。");
}

export const chatRequestTargetKey = (cid: number, reqKey: string) => sha256(`${cid}:${reqKey}`);
const assertSource = (scope: TicketReviewScope) => (r: StoredUploadRecord) => {
  if (canUseUploadSource(scope, r) === false) forbidden();
};

// Pin accessible source conversations before async redaction or transcription can race a rebind.
export async function captureChatAttachmentSources(tx: D.Tx, up: KuloUploadStore, atts: P.ChatAttachment[], principalId: string) {
  const sourceScopes: Record<string, string[]> = {}, sourceProjectScopes: Record<string, string> = {};
  const scope = await ticketReviewScope(tx);
  const canRead = conversationUploadScope(scope, { capture: sourceProjectScopes });
  for (const a of atts) {
    const r = a?.id ? up.getUpload(a.id, assertSource(scope))?.record : undefined;
    if (!r) fail(400, "attachment_not_found", `附件 '${a?.name || a?.id || "unknown"}' 不存在或已失效，请重新上传后再发送。`);
    if (r.internalOnly) fail(403, "attachment_forbidden", "内部资源不可作为普通附件发送。");
    if (up.isUploadOwner(r, principalId)) continue;
    const srcs = r.referenceScopes?.filter(canRead);
    if (!srcs?.length) forbidden();
    sourceScopes[a.id] = srcs!;
  }
  return { sourceScopes, sourceProjectScopes };
}

type ChatSources = Pick<ChatDeliveryDraft, "sourceScopes" | "sourceProjectScopes">;
const transferGrants = (d: ChatSources) => d.sourceScopes ? { pinned: d.sourceProjectScopes ?? {} } : undefined;

export async function assertChatAttachmentSources(tx: D.Tx, up: KuloUploadStore, d: ChatDeliveryDraft) {
  await assertChatDraft(tx, d);
  const scope = await ticketReviewScope(tx);
  const canRead = conversationUploadScope(scope, transferGrants(d));
  for (const id of d.attachmentIds) {
    const orig = d.sourceScopes?.[id];
    // A temporarily missing file must leave the admitted request recoverable.
    if (!up.getUpload(id, assertSource(scope))) throw new UploadError("附件不存在", 404);
    if (!up.canReadUpload(id, d.principalId, (s) => (!orig || orig.includes(s)) && canRead(s))) forbidden();
  }
}
export async function bindChatAttachments(
  tx: D.Tx, up: KuloUploadStore, dest: Pick<ChatDeliveryDraft, "topicId" | "conversationId">,
  atts: Array<string | Pick<P.ChatAttachment, "id">>, pr: string,
  o: ChatSources & { allowArchived?: boolean } = {},
) {
  const st = await tx.doc(KuloStateDoc);
  const topic = assertChatDestination(st, dest, o);
  await chatProjectScope(tx, topic);
  const scope = await ticketReviewScope(tx);
  const canRead = conversationUploadScope(scope, transferGrants(o));
  for (const a of atts) up.getUpload(typeof a === "string" ? a : a.id, assertSource(scope));
  for (const [id, orig] of Object.entries(o.sourceScopes ?? {})) {
    if (!up.canReadUpload(id, pr, (s) => orig.includes(s) && canRead(s))) forbidden();
  }
  const elig = up.attachmentsForBinding(atts, pr, canRead);
  const sc = `conversation:${dest.conversationId}`;
  const grants = await tx.doc(ChatAttachmentGrantsDoc);
  for (const { record: r } of elig) {
    if (r.referenceScopes?.includes(sc)) continue;
    const cur = grants.byAsset[r.id] ?? [];
    if (!cur.includes(sc)) grants.byAsset[r.id] = [...cur, sc];
  }
  if (elig.length) await injectEventToolsInTx(tx, dest.conversationId, ["kulo_inspect_asset", "kulo_publish_asset"]);
}
export async function stageChatAttachments(h: D.Harness, up: KuloUploadStore, k: string, d: ChatDeliveryDraft, ctx: Ctx): Promise<ChatDeliveryDraft> {
  return h.commit(async (tx) => {
    await assertChatAttachmentSources(tx, up, d);
    (await tx.doc(PendingChatAttachmentsDoc)).messages[k] = clone(d);
    await DR.writeDeliveryReceipt(tx, d.receipt, { topicId: d.topicId }, "admitted");
    return d;
  }, ctx);
}
export async function removePendingChatAttachments(tx: D.Tx, k: string) {
  delete (await tx.doc(PendingChatAttachmentsDoc)).messages[k];
}
function originalSender(
  msg: { topicId: string; requestId: string; content: string; attachments: P.ChatAttachment[]; replyTo?: P.ChatReplyReference },
  owners: ReadonlySet<string>, td: string | undefined, fp: string,
) {
  for (const o of owners) {
    for (const t of new Set([undefined, td])) {
      for (const wb of ["steer", "followUp"] as const) {
        if (DR.clientDeliveryIntent({ type: "chat.send", ...msg, targetDeviceId: t, whenBusy: wb }, o)?.fingerprint === fp) return o;
      }
    }
  }
}
export async function repairHistoricalChatAttachments(h: D.Harness, up: KuloUploadStore, es: readonly D.EntryRecord[], cid: number, ctx: Ctx) {
  const sc = `conversation:${cid}`;
  for (const e of es) {
    if (!KuloUserEntry.is(e) || Number(e.conversationId) !== cid || e.data?.kuloContentVersion !== 1) continue;
    const { attachments: atts, requestId: reqId, text, replyTo } = e.data;
    if (typeof reqId !== "string" || !reqId || reqId.length > 256 || /[\u0000-\u001f]/.test(reqId)) continue;
    if (typeof text !== "string" || !Array.isArray(atts) || !atts.length || atts.length > 16 || atts.some((a) => !a || typeof a.id !== "string")) continue;
    const recs = atts.map((a) => up.getUpload(a.id)?.record);
    if (recs.some((r) => !r) || !recs.some((r) => r?.ownerId && !r.referenceScopes?.includes(sc))) continue;
    const k = DR.deliveryReceiptKey(reqId);
    const r = await h.snapshot(DR.DeliveryReceiptDoc, k, ctx);
    if (r?.action !== "chat.send" || r.phase !== "complete" || r.continuation.attachmentsBound || typeof r.ack.topicId !== "string") continue;
    const tid = r.ack.topicId;
    await h.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const t = st.topics?.[tid];
      if (!t || t.deletedAt != null || t.conversationId !== cid) return;
      const sub = await tx.submissionByRequest(e.conversationId, reqId);
      if (!sub || sub.type !== "input" || sub.id !== r.ack.submissionId) return;
      if ((sub.entry ?? (sub.status === "queued" ? -Number(sub.id) : undefined)) !== e.id) return;
      const tk = chatRequestTargetKey(cid, `req:${tid}:${reqId}`);
      const owners = new Set(["local", ...recs.flatMap((x) => (x?.ownerId ? [x.ownerId] : []))]);
      const owner = originalSender({ topicId: tid, requestId: reqId, content: text, attachments: atts, replyTo }, owners, st.chatRequestTargets?.[tk], r.fingerprint);
      if (!owner) return;
      const scope = await ticketReviewScope(tx);
      if (recs.some((r) => r && canUseUploadSource(scope, r) === false)) return;
      const canRead = conversationUploadScope(scope);
      if (!canRead(sc)) return;
      if (atts.some((a) => !up.canReadUpload(a.id, owner, canRead))) return;
      await bindChatAttachments(tx, up, { topicId: tid, conversationId: cid }, atts, owner);
      (await tx.doc(DR.DeliveryReceiptDoc, k, {})).continuation.attachmentsBound = true;
    }, ctx);
  }
}
