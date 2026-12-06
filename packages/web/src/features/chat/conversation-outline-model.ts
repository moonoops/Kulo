import { getMessageParts, isLegacyRelayDisplayText, type ChatDisplayItem } from "@kulo/protocol";
import { translate as tr } from "../../kulo-i18n";

export interface ConversationTurn { id: number; label: string; preview: string }
export const TURN_SCROLL_PADDING = 24;
export const isConversationTurn = (item: ChatDisplayItem) => item.role === "user" && !(!item.requestId && isLegacyRelayDisplayText(item.text));
export const conversationTurnId = (topicId: string, messageId: number) => `kulo-chat-turn-${encodeURIComponent(topicId)}-${messageId}`;

const plainText = (text: string) => text
  .replace(/```[^\n]*\n?/g, "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, "").replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim();
const FALLBACK_LABELS: Record<string, readonly [string, string]> = { image: ["图片", "Image"], audio: ["语音", "Voice"], video: ["视频", "Video"], file: ["文件", "File"] };

function messagePreview(item: ChatDisplayItem): string {
  const parts = getMessageParts(item);
  const text = parts.flatMap((p) => (
    p.type === "markdown" ? [p.text] : p.type === "code" ? [p.code] : p.type === "ui" || p.type === "mcp-app" ? [p.fallbackText]
      : p.type === "device-invitation" ? [tr(`邀请设备加入 ${p.hubName}`, `Invite a device to ${p.hubName}`)] : p.caption ? [p.caption] : []
  )).join("\n");
  if (text.trim()) return plainText(text);
  return parts.flatMap((p) => (FALLBACK_LABELS[p.type] ? [("asset" in p && p.asset?.name) || tr(...FALLBACK_LABELS[p.type]!)] : [])).join(" · ");
}

const truncate = (s: string, len: number) => (s.length > len ? `${s.slice(0, len).trimEnd()}…` : s);

export function buildConversationTurns(messages: ChatDisplayItem[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const item of messages) {
    if (isConversationTurn(item)) turns.push({ id: item.id, label: truncate(messagePreview(item), 64) || tr("消息", "Message"), preview: "" });
    else if (item.role === "assistant" && turns.length && !turns.at(-1)!.preview) turns.at(-1)!.preview = truncate(messagePreview(item), 180);
  }
  return turns;
}

export function activeConversationTurn(anchors: Array<{ id: number; top: number }>, scrollTop: number, viewportHeight: number, scrollHeight: number): number | undefined {
  if (!anchors.length) return undefined;
  if (scrollHeight - scrollTop - viewportHeight <= 2) return anchors.at(-1)!.id;
  const readingLine = scrollTop + TURN_SCROLL_PADDING + 1;
  let active = anchors[0]!.id;
  for (const anchor of anchors) {
    if (anchor.top > readingLine) break;
    active = anchor.id;
  }
  return active;
}
