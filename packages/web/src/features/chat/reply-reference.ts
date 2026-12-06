import { redactDeviceInvitationText, type ChatDisplayItem, type ChatReplyReference } from "@kulo/protocol";

export type ReplyDrafts = Partial<Record<string, ChatReplyReference>>;

export function messageReply(item: ChatDisplayItem, text: string, options?: { excerpt?: boolean }): ChatReplyReference | undefined {
  if (item.role !== "user" && item.role !== "assistant" && item.role !== "dispatch") return undefined;
  const snapshot = text.trim().slice(0, 8000);
  return snapshot ? { messageId: item.id, role: item.role, text: snapshot, ...(options?.excerpt ? { excerpt: true } : {}) } : undefined;
}

export function replyPreview(reply: ChatReplyReference): string {
  const text = redactDeviceInvitationText(reply.text).replace(/\s+/g, " ").trim();
  return text.length > 180 ? `${text.slice(0, 180)}…` : text;
}

export function consumeReplyDraft(drafts: ReplyDrafts, key: string, sent: ChatReplyReference | undefined): ReplyDrafts {
  if (!sent || drafts[key] !== sent) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
}

export const restoreReplyDraft = (drafts: ReplyDrafts, key: string, reply: ChatReplyReference | undefined): ReplyDrafts =>
  reply && !drafts[key] ? { ...drafts, [key]: reply } : drafts;
