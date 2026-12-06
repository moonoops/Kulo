import type { ChatAttachment, ChatDisplayItem, ChatReplyReference, TicketRecord } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import type { DraftAttachment } from "../../kulo-composer";
import type { ReliableOutboxRecord } from "./reliable-outbox";

export type SubmissionState = "queued" | "sending" | "accepted" | "unconfirmed_disconnect" | "failed";
export interface SubmissionBackupInput {
  topicId: string; draftKey: string; rawUserText: string; draftAttachments: DraftAttachment[]; state: SubmissionState;
  envelope:
    | { type: "chat.send"; topicId: string; expectedConversationId?: number; content: string; attachments?: ChatAttachment[]; replyTo?: ChatReplyReference; requestId: string; whenBusy: "steer"; targetDeviceId?: string }
    | { type: "ticket.steer"; ticketId: string; text: string; attachments?: ChatAttachment[]; replyTo?: ChatReplyReference; decisionOptionId?: string; commandId: string };
}
export interface PendingSubmissionBackup extends SubmissionBackupInput {
  localMessageId: number; createdAt: number; localSequence?: number; outboxScope?: string;
  error?: string; errorCode?: string; submissionId?: number; conversationId?: number;
}
export interface ChatViewItem extends ChatDisplayItem {
  clientSubmission?: { key: string; state: SubmissionState; error?: string; errorCode?: string };
}

export const submissionKey = (sub: Pick<SubmissionBackupInput, "envelope">) =>
  sub.envelope.type === "chat.send" ? sub.envelope.requestId : sub.envelope.commandId;
const validSubId = (v: number | undefined): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const convIdOf = (i: PendingSubmissionBackup) => i.conversationId ?? (i.envelope.type === "chat.send" ? i.envelope.expectedConversationId : undefined);
const sameConv = (a?: number, b?: number) => a === undefined || b === undefined || a === b;
const inScope = (i: PendingSubmissionBackup, topicId: string, convId?: number) => i.topicId === topicId && sameConv(convId, convIdOf(i));

function userMessageSets(messages: ChatDisplayItem[]) {
  const [reqIds, subIds] = [new Set<string>(), new Set<number>()];
  for (const m of messages) {
    if (m.role !== "user") continue;
    if (m.requestId) reqIds.add(m.requestId);
    if (validSubId(m.submissionId)) subIds.add(m.submissionId);
  }
  return {
    reqIds,
    isReceived: (i: PendingSubmissionBackup) => i.state !== "failed" && (reqIds.has(submissionKey(i)) || (validSubId(i.submissionId) && subIds.has(i.submissionId))),
  };
}

export function reconcileSubmissions(current: PendingSubmissionBackup[], messages: ChatDisplayItem[], topicId: string, activeConvId?: number): PendingSubmissionBackup[] {
  const { isReceived } = userMessageSets(messages);
  const next = current.filter((i) => i.envelope.type !== "chat.send" || (inScope(i, topicId, activeConvId) ? !isReceived(i) : i.state !== "accepted"));
  return next.length === current.length ? current : next;
}

export function mergeChatSubmissions(messages: ChatDisplayItem[], submissions: PendingSubmissionBackup[], topicId: string, activeConvId?: number): ChatViewItem[] {
  const { isReceived } = userMessageSets(messages);
  const pending = submissions
    .filter((i) => i.envelope.type === "chat.send" && inScope(i, topicId, activeConvId) && !isReceived(i))
    .sort((a, b) => (a.localSequence !== undefined && b.localSequence !== undefined ? a.localSequence - b.localSequence : a.createdAt - b.createdAt));
  const merged: ChatViewItem[] = [...messages];
  let prevIdx = -1;
  for (const item of pending) {
    const key = submissionKey(item);
    const msg: ChatViewItem = {
      id: item.localMessageId, requestId: key, role: "user", text: item.rawUserText, createdAt: item.createdAt,
      ...(validSubId(item.submissionId) ? { submissionId: item.submissionId } : {}),
      ...(item.envelope.attachments?.length ? { attachments: item.envelope.attachments } : {}),
      ...(item.envelope.replyTo ? { replyTo: item.envelope.replyTo } : {}),
      clientSubmission: { key, state: item.state, ...(item.error ? { error: item.error } : {}), ...(item.errorCode ? { errorCode: item.errorCode } : {}) },
    };
    const nextIdx = merged.findIndex((e, i) => i > prevIdx && !e.clientSubmission && e.createdAt !== undefined && e.createdAt > item.createdAt);
    prevIdx = nextIdx < 0 ? merged.length : nextIdx;
    merged.splice(prevIdx, 0, msg);
  }
  return merged;
}

export function splitChatTimeline(messages: ChatViewItem[]): { transcript: ChatViewItem[]; pending: ChatViewItem[] } {
  let i = messages.length;
  while (i > 0 && messages[i - 1]!.role === "user" && (messages[i - 1]!.delivery || messages[i - 1]!.clientSubmission)) i--;
  return { transcript: messages.slice(0, i), pending: messages.slice(i) };
}

export function chatDeliveryLabel(item: ChatViewItem): string | undefined {
  const s = item.clientSubmission;
  if (s?.state === "queued") return t("待发送", "Waiting to send");
  if (s?.state === "sending") return t("发送中", "Sending");
  if (s?.state === "unconfirmed_disconnect") return t("待确认", "Awaiting confirmation");
  if (s?.state === "failed") return t(`发送失败${s.error ? `：${s.error}` : ""}`, `Sending failed${s.error ? `: ${s.error}` : ""}`);
  return item.delivery === "paused" ? t("待继续", "Waiting to continue") : undefined;
}

export const mergeChatHistory = (history: ChatDisplayItem[], recent: ChatDisplayItem[]) =>
  [...new Map([...history, ...recent].map((i) => [i.id, i])).values()];

export function outboxSubmissions(records: readonly ReliableOutboxRecord[]): PendingSubmissionBackup[] {
  return records.flatMap((rec): PendingSubmissionBackup[] => {
    const m = rec.envelope;
    if (m.type !== "chat.send" && m.type !== "ticket.steer") return [];
    const topicId = m.type === "chat.send" ? m.topicId : (rec.metadata?.topicId ?? "root");
    const convId = rec.ack?.conversationId ?? (m.type === "chat.send" ? m.expectedConversationId : undefined);
    return [{
      topicId,
      draftKey: rec.metadata?.draftKey ?? (m.type === "chat.send" ? `topic:${topicId}` : `ticket:${m.ticketId}`),
      envelope: m.type === "chat.send" ? { ...m, whenBusy: "steer" } : m,
      rawUserText: rec.metadata?.rawUserText ?? (m.type === "chat.send" ? m.content : m.text),
      draftAttachments: rec.metadata?.draftAttachments ?? (m.attachments ?? []).map((a) => ({
        localId: `restored:${rec.id}:${a.id}`, status: "ready", name: a.name, mimeType: a.mimeType, size: a.size, kind: a.kind, attachment: a,
      })),
      state: rec.state === "queued" ? (rec.attempt ? "unconfirmed_disconnect" : "queued") : rec.state,
      localMessageId: Number.MIN_SAFE_INTEGER + rec.sequence, localSequence: rec.sequence, outboxScope: rec.scope, createdAt: rec.createdAt,
      ...(rec.error ? { error: rec.error } : {}), ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
      ...(rec.ack?.submissionId ? { submissionId: rec.ack.submissionId } : {}), ...(convId !== undefined ? { conversationId: convId } : {}),
    }];
  });
}

export const consumedOutboxReceipts = (records: readonly ReliableOutboxRecord[], messages: ChatDisplayItem[], topicId: string, activeConvId?: number) => {
  const { reqIds } = userMessageSets(messages);
  return records
    .filter((r) => r.state === "accepted" && (r.envelope.type !== "chat.send" || r.envelope.topicId !== topicId || !sameConv(activeConvId, r.ack?.conversationId ?? r.envelope.expectedConversationId) || reqIds.has(r.id)))
    .map((r) => r.id);
};

export function consumePersistedDraft(drafts: Record<string, string>, key: string, original: string): Record<string, string> {
  const cur = drafts[key] ?? "";
  if (cur === original) return { ...drafts, [key]: "" };
  return original && cur.startsWith(original) ? { ...drafts, [key]: cur.slice(original.length) } : drafts;
}

export const blockerDraftKey = (ticket: TicketRecord) => `answer:${ticket.id}:${ticket.latestReport?.at ?? ticket.waiting?.since ?? ticket.createdAt}`;
