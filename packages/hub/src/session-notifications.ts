import { randomUUID } from "node:crypto";
import {
  describeKuloError, getMessageParts,
  type ChatDisplayItem, type LiveStreamState, type MainSessionNotificationEvent, type UiCardSnapshot,
} from "@kulo/protocol";
import { compact } from "./core/validation.js";

export interface TopicNotificationBaseline {
  lastVisibleAssistantId: number;
  lastFailureKey: string | null;
  pendingCardIds: Set<string>;
}

const MAX_WIDTH = 64;

function isWideCodePoint(code: number): boolean {
  return code >= 0x1100 && (
    code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || code >= 0x20000
  );
}

function truncateWidth(text: string, maxUnits = MAX_WIDTH): string {
  let units = 0, result = "";
  for (const ch of text) {
    const w = isWideCodePoint(ch.codePointAt(0) ?? 0) ? 2 : 1;
    if (units + w > maxUnits) return `${result.trimEnd()}…`;
    result += ch; units += w;
  }
  return result;
}

function sanitizeSummary(raw: string | undefined, redact?: (t: string) => string, maxUnits = MAX_WIDTH): string | undefined {
  if (!raw) return undefined;
  const cleaned = (redact ? redact(raw) : raw).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? truncateWidth(cleaned, maxUnits) : undefined;
}

const stripMarkdownLine = (line: string) => line
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/<[^>]+>/g, " ")
  .replace(/`([^`]+)`/g, "$1")
  .replace(/^\s*(?:#{1,6}\s+|>\s+|(?:[-*•·+]|\d+[.)、])\s+)+/, "")
  .replace(/(\*\*|__|~~|\*)/g, "")
  .replace(/\s+/g, " ")
  .trim();

function extractConciseReplyText(raw: string, redact?: (t: string) => string): string | undefined {
  const withoutFences = (redact ? redact(raw) : raw).replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, "\n");
  const lines = withoutFences.split(/\r?\n/).map(stripMarkdownLine).filter((l) => l.length > 0 && !/^[-_=|:：—·\s]+$/.test(l));
  if (!lines.length) return undefined;
  let chosen = "";
  for (const line of lines) {
    const trimmed = line.replace(/^(?:(?:好的|好哒|明白|收到|嗯|行|没问题|ok|okay|sure|got it|alright)[，,。！!：:\s]*)+/i, "").trim();
    if (trimmed) { chosen = trimmed; break; }
  }
  const sentences = (chosen || lines[0]!).split(/(?<=[。！？!?])(?:\s+|$)|(?<=\.)\s+/).map((p) => p.trim()).filter(Boolean);
  let headline = sentences[0] ?? (chosen || lines[0]!);
  if (headline.length < 6 && sentences[1]) headline = `${headline} ${sentences[1]}`.trim();
  headline = headline.replace(/[：:]\s*$/, "").trim();
  return headline ? sanitizeSummary(headline, undefined, MAX_WIDTH) : undefined;
}

function extractReplySummary(
  newVisible: readonly ChatDisplayItem[], allMessages: readonly ChatDisplayItem[], redact?: (t: string) => string,
): string | undefined {
  for (let i = newVisible.length - 1; i >= 0; i--) {
    const item = newVisible[i]!;
    const rawText = item.text.trim() || getMessageParts(item)
      .filter((p): p is Extract<typeof p, { type: "markdown" }> => p.type === "markdown")
      .map((p) => p.text).filter((t) => t.trim().length > 0).join("\n");
    if (rawText) { const s = extractConciseReplyText(rawText, redact); if (s) return s; }
    if (item.attachments?.length) {
      const first = sanitizeSummary(item.attachments[0]!.name, redact, 40);
      if (first) return item.attachments.length === 1 ? `已发送 ${first}` : `已发送 ${first} 等 ${item.attachments.length} 个文件`;
    }
  }
  for (let i = allMessages.length - 1; i >= 0; i--) {
    const entry = allMessages[i]!;
    if (entry.role === "dispatch" && entry.dispatch?.title) {
      const title = sanitizeSummary(entry.dispatch.title, redact, 48);
      if (title) return `已完成：${title}`;
    }
  }
  return undefined;
}

export function isUserFacingAssistantMessage(item: ChatDisplayItem): boolean {
  if (item.role !== "assistant") return false;
  if (item.text.trim().length > 0 || item.attachments?.length) return true;
  return getMessageParts(item).some((p) => p.type === "markdown" ? p.text.trim().length > 0 : p.type === "code" ? p.code.trim().length > 0 : true);
}

const collectPendingUiCards = (messages: readonly ChatDisplayItem[]): UiCardSnapshot[] =>
  messages.flatMap((m) => m.role !== "assistant" ? [] : getMessageParts(m)
    .flatMap((p) => p.type === "ui" && p.card?.status === "ready" && p.card.actions.length > 0 ? [p.card] : []));

function resolveFailureKey(live: LiveStreamState): string | null {
  if (!live.runFailure) return null;
  if (describeKuloError({ reason: live.runFailure.reason, detail: live.runFailure.detail }).isUserAbort) return null;
  return `${live.runFailure.taskId ?? "none"}:${live.runFailure.reason}:${(live.runFailure.detail ?? "").slice(0, 120)}`;
}

function isPureDispatchTurn(messages: readonly ChatDisplayItem[], newVisible: readonly ChatDisplayItem[]): boolean {
  if (!newVisible.length) return false;
  const ids = new Set(messages.flatMap((m) => m.role === "dispatch" && m.responseId !== undefined ? [m.responseId] : []));
  return ids.size > 0 && newVisible.every((m) => m.responseId !== undefined && ids.has(m.responseId));
}

export function createTopicNotificationBaseline(messages: readonly ChatDisplayItem[], live: LiveStreamState): TopicNotificationBaseline {
  let lastVisibleAssistantId = 0;
  for (const item of messages) if (isUserFacingAssistantMessage(item) && item.id > lastVisibleAssistantId) lastVisibleAssistantId = item.id;
  return {
    lastVisibleAssistantId,
    lastFailureKey: resolveFailureKey(live),
    pendingCardIds: new Set(collectPendingUiCards(messages).map((c) => c.cardId)),
  };
}

export function detectMainSessionNotification(input: {
  topicId: string; topicTitle?: string; previous: TopicNotificationBaseline;
  messages: readonly ChatDisplayItem[]; live: LiveStreamState; deferReplyNotification?: boolean;
  now?: number; createId?: () => string; redact?: (text: string) => string;
}): { next: TopicNotificationBaseline; event: MainSessionNotificationEvent | null } {
  const { topicId, topicTitle, previous, messages, live, redact } = input;
  if (live.busy) return { next: previous, event: null };
  const newVisible = messages.filter((m) => isUserFacingAssistantMessage(m) && m.id > previous.lastVisibleAssistantId);
  const maxId = newVisible.reduce((max, m) => Math.max(max, m.id), previous.lastVisibleAssistantId);
  const pendingCards = collectPendingUiCards(messages);
  const newPendingCards = pendingCards.filter((c) => !previous.pendingCardIds.has(c.cardId));
  const nextFailureKey = resolveFailureKey(live);
  const next: TopicNotificationBaseline = {
    lastVisibleAssistantId: maxId, lastFailureKey: nextFailureKey, pendingCardIds: new Set(pendingCards.map((c) => c.cardId)),
  };
  const makeEvent = (kind: MainSessionNotificationEvent["kind"], summary?: string): MainSessionNotificationEvent => compact({
    id: (input.createId ?? randomUUID)(), kind, topicId,
    topicTitle: sanitizeSummary(topicTitle, redact, 120), summary, createdAt: input.now ?? Date.now(),
  });
  if (newPendingCards.length) {
    return { next, event: makeEvent("attention_required", sanitizeSummary(newPendingCards.at(-1)!.title, redact)) };
  }
  if (nextFailureKey !== null && nextFailureKey !== previous.lastFailureKey) {
    const described = live.runFailure ? describeKuloError({ reason: live.runFailure.reason, detail: live.runFailure.detail }) : undefined;
    return { next, event: makeEvent("run_failed", sanitizeSummary(described?.title, redact)) };
  }
  if (newVisible.length && !isPureDispatchTurn(messages, newVisible)) {
    if (input.deferReplyNotification) return { next: { ...next, lastVisibleAssistantId: previous.lastVisibleAssistantId }, event: null };
    return { next, event: makeEvent("reply_completed", extractReplySummary(newVisible, messages, redact)) };
  }
  return { next, event: null };
}
