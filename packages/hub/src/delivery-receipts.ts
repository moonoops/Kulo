import { createHash } from "node:crypto";
import { defineDocFamily, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { isAssistantItemAction, type ChatReplyReference, type ClientToHubMessage } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { isRecord } from "./core/validation.js";
import type { ChatMessageSource } from "./chat-submissions.js";

export type ReliableClientMessage = Extract<ClientToHubMessage, {
  type: "chat.send" | "chat.abort" | "chat.retry" | "ticket.steer" | "ticket.retry" | "ticket.stop" | "ticket.close" | "schedule.stop" | "schedule.delete" | "assistant.item_action";
}>;
export interface DeliveryAck {
  topicId?: string; conversationId?: number; ticketId?: string; itemId?: string; submissionId?: number; delivery?: "queued" | "accepted";
}
export interface DeliveryIntent {
  id: string; key: string; fingerprint: string; action: ReliableClientMessage["type"] | "ticket.resume_override";
  topicId?: string; legacyKey: string; legacyFingerprint: string; replayed?: boolean;
  expectedWorkspaceTurnId?: string;
  retryOf?: Extract<ReliableClientMessage, { type: "chat.retry" }>["retryOf"];
}
export type DeliveryReceiptIdentity = Pick<DeliveryIntent, "key" | "fingerprint" | "action">;
export type DeliveryReceipt = JsonObject & {
  fingerprint: string; action: string; phase: "empty" | "admitted" | "complete"; ack: JsonObject; continuation: JsonObject;
};

export const DeliveryReceiptDoc = defineDocFamily<DeliveryReceipt, JsonObject>({
  kind: "kulo.delivery.receipt", version: 1, scope: "session", family: true,
  initial: (seed) => ({ fingerprint: String(seed.fingerprint), action: String(seed.action), phase: "empty", ack: {}, continuation: {} }),
  checkpointWhen: () => true,
});

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const validId = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0 && v.length <= 256 && !/[\u0000-\u001f]/.test(v);
function bad(msg: string): never { throw new KuloHttpError(400, "invalid_message", msg); }

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const parts = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`);
  return `{${parts.join(",")}}`;
}

export const deliveryReceiptKey = (id: string) => sha(JSON.stringify(["kulo.delivery", 2, id]));

export function clientDeliveryIntent(m: ReliableClientMessage, principalId = "local", source?: ChatMessageSource): DeliveryIntent | undefined {
  const raw = "commandId" in m ? m.commandId : "requestId" in m ? m.requestId : undefined;
  if (raw !== undefined && typeof raw !== "string") bad("消息标识无效。");
  const id = raw?.trim();
  if (!id) return undefined;
  if (!validId(id)) bad("消息标识无效。");
  const { requestId: _r, commandId: _c, ...pay } = m as unknown as Record<string, unknown>;
  // The transport still owns uploads and authorization. Only the receipt follows a verified paired Watch.
  if ((m.type === "chat.send" || m.type === "chat.abort" || m.type === "ticket.steer" || m.type === "ticket.stop") &&
      source?.kind === "watchos" && m.originDeviceId === source.deviceId) {
    principalId = source.deviceId;
    delete pay.originDeviceId;
  }
  const isChat = m.type === "chat.send" || m.type === "chat.abort" || m.type === "chat.retry";
  if (isChat) pay.topicId = m.topicId || "root";
  if (m.type === "chat.send") {
    pay.whenBusy = m.whenBusy ?? "steer";
    pay.attachments = m.attachments ?? [];
  } else if (m.type === "ticket.steer") pay.attachments = m.attachments ?? [];
  return {
    id, key: deliveryReceiptKey(id), fingerprint: sha(canonical({ principalId, payload: pay })), action: m.type,
    ...(isChat ? { topicId: m.topicId || "root" } : {}),
    ...((m.type === "chat.abort" || m.type === "chat.retry") && m.expectedWorkspaceTurnId ? { expectedWorkspaceTurnId: m.expectedWorkspaceTurnId } : {}),
    ...(m.type === "chat.retry" && m.retryOf ? { retryOf: { ...m.retryOf } } : {}),
    legacyKey: sha(JSON.stringify([principalId, id])), legacyFingerprint: sha(canonical(pay)),
  };
}

export const sameDeliveryValue = (a: unknown, b: unknown) => (a === undefined || b === undefined ? a === b : canonical(a) === canonical(b));
export function legacyDeliveryConflict(): never {
  throw new KuloHttpError(409, "request_intent_conflict", "旧请求与本次内容不一致或缺少可核验信息，请核对记录后重新操作。");
}

export function assertValidReplyReference(v: unknown): asserts v is ChatReplyReference | undefined {
  if (v === undefined) return;
  if (
    !isRecord(v) || !Number.isSafeInteger(v.messageId) || typeof v.role !== "string" || !["user", "assistant", "dispatch"].includes(v.role)
    || typeof v.text !== "string" || !v.text.trim() || v.text.length > 8000 || (v.excerpt !== undefined && typeof v.excerpt !== "boolean")
  ) bad("回复引用无效。");
}

export function validateReliableClientMessage(m: ReliableClientMessage): void {
  const inv = () => bad("消息内容或操作参数无效。");
  if ("topicId" in m && m.topicId !== undefined && !validId(m.topicId)) inv();
  if ("originDeviceId" in m && m.originDeviceId !== undefined && !validId(m.originDeviceId)) inv();
  if ("expectedConversationId" in m && m.expectedConversationId !== undefined && (!Number.isSafeInteger(m.expectedConversationId) || m.expectedConversationId < 1)) inv();
  if (m.type === "chat.send" && m.expectedAssistantRevision !== undefined && (!Number.isSafeInteger(m.expectedAssistantRevision) || m.expectedAssistantRevision < 0)) inv();
  if (m.type === "chat.send") {
    if (m.seenSpeechIds !== undefined && (!Array.isArray(m.seenSpeechIds) || m.seenSpeechIds.length > 3 ||
        m.seenSpeechIds.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(m.seenSpeechIds).size !== m.seenSpeechIds.length)) inv();
    if (m.expectedWorkspaceRevision !== undefined && (!Number.isSafeInteger(m.expectedWorkspaceRevision) || m.expectedWorkspaceRevision < 0)) inv();
    if (m.workspaceMentions !== undefined && (!Array.isArray(m.workspaceMentions) || m.workspaceMentions.length > 64 ||
        !m.workspaceMentions.every(x => isRecord(x) && validId(x.id) && typeof x.name === "string" && x.name.length <= 128 &&
          Number.isSafeInteger(x.start) && Number.isSafeInteger(x.end) && x.start >= 0 && x.end > x.start && x.end <= m.content?.length))) inv();
  }
  if ("expectedWorkspaceTurnId" in m && m.expectedWorkspaceTurnId !== undefined && (!validId(m.expectedWorkspaceTurnId) || !validId(m.requestId))) inv();
  if (m.type === "chat.retry" && m.retryOf !== undefined) {
    const target = m.retryOf;
    if (!isRecord(target) || !validId(m.requestId) || !m.expectedConversationId || m.expectedWorkspaceTurnId !== undefined
      || !Number.isSafeInteger(target.sourceMessageId) || target.sourceMessageId < 1
      || !Number.isSafeInteger(target.failureTaskId) || target.failureTaskId < 1
      || Object.keys(target).some(key => key !== "sourceMessageId" && key !== "failureTaskId")) inv();
  }
  if ("ticketId" in m && !validId(m.ticketId)) inv();
  if ("attachments" in m && m.attachments !== undefined && (!Array.isArray(m.attachments) || m.attachments.length > 16)) inv();
  if (m.type === "chat.send" || m.type === "ticket.steer") assertValidReplyReference(m.replyTo);
  if (m.type === "chat.send" && (typeof m.content !== "string" || (m.whenBusy !== undefined && m.whenBusy !== "steer" && m.whenBusy !== "followUp"))) inv();
  if (m.type === "ticket.steer" && (typeof m.text !== "string" || (m.decisionOptionId !== undefined && !validId(m.decisionOptionId)))) inv();
  if (m.type === "ticket.stop" && m.reason !== undefined && typeof m.reason !== "string") inv();
  if (m.type === "ticket.stop" && m.chatWork !== undefined) {
    const work = m.chatWork;
    if (!validId(m.commandId) || !isRecord(work) || !validId(work.topicId) || !validId(work.memberId)
        || ![work.conversationId, work.runEpoch, work.startedAt].every(n => Number.isSafeInteger(n) && n > 0)
        || Object.keys(work).length !== 5) inv();
  }
  if (m.type === "ticket.close" && ((m.kind !== "obsolete" && m.kind !== "superseded") || typeof m.reason !== "string" || (m.replacementTicketId !== undefined && !validId(m.replacementTicketId)))) inv();
  if (m.type === "assistant.item_action" && (!validId(m.itemId) || !Number.isSafeInteger(m.expectedRevision) || m.expectedRevision < 1 || !isAssistantItemAction(m.action))) inv();
  if (m.type === "assistant.item_action" && m.expected !== undefined && (
    m.action !== "confirm_action" || !isRecord(m.expected) || !Number.isSafeInteger(m.expected.actionRevision) || m.expected.actionRevision < 1
    || typeof m.expected.payloadHash !== "string" || !/^[0-9a-f]{64}$/.test(m.expected.payloadHash)
    || Object.keys(m.expected).some(k => k !== "actionRevision" && k !== "payloadHash")
  )) inv();
}

export function assertDeliveryIntent(r: Readonly<DeliveryReceipt> | undefined, intent: DeliveryReceiptIdentity) {
  if (r && (r.fingerprint !== intent.fingerprint || r.action !== intent.action)) {
    throw new KuloHttpError(409, "request_intent_conflict", "同一消息标识不能用于不同的发送身份、内容、附件、目标或操作。");
  }
}

export async function writeDeliveryReceipt(
  tx: Tx, intent: DeliveryReceiptIdentity | undefined, ack: DeliveryAck,
  phase: "empty" | "admitted" | "complete" = "complete", continuation: JsonObject = {},
) {
  if (!intent) return;
  const r = await tx.doc(DeliveryReceiptDoc, intent.key, { fingerprint: intent.fingerprint, action: intent.action });
  assertDeliveryIntent(r, intent);
  r.phase = phase;
  r.ack = phase === "empty" ? {} : ({ ...ack } as JsonObject);
  r.continuation = continuation;
}
