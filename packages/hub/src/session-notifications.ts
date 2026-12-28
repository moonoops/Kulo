import { randomUUID } from "node:crypto";
import * as P from "@kulo/protocol";
import { compact } from "./core/validation.js";

export interface TopicNotificationBaseline {
  lastVisibleAssistantId: number; lastFailureKey: string | null; pendingCardIds: Set<string>;
}
const MAX_W = 64;
const FILLER_RE = /^(?:(?:好的|好哒|明白|收到|嗯|行|没问题|ok|okay|sure|got it|alright)[，,。！!：:\s]*)+/i;
const isWide = (c: number) => c >= 0x1100 && (
  c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
  (c >= 0xfe10 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || c >= 0x20000
);

function sanitize(raw: string | undefined, redact?: (t: string) => string, max = MAX_W): string | undefined {
  if (!raw) return undefined;
  const cleaned = (redact ? redact(raw) : raw).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  let units = 0;
  let out = "";
  for (const ch of cleaned) {
    const w = isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
    if (units + w > max) return `${out.trimEnd()}…`;
    out += ch;
    units += w;
  }
  return out;
}
function conciseReply(raw: string, redact?: (t: string) => string): string | undefined {
  const lines = (redact ? redact(raw) : raw)
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, "\n").split(/\r?\n/)
    .map((l) => l.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/<[^>]+>/g, " ")
      .replace(/`([^`]+)`/g, "$1").replace(/^\s*(?:#{1,6}\s+|>\s+|(?:[-*•·+]|\d+[.)、])\s+)+/, "")
      .replace(/(\*\*|__|~~|\*)/g, "").replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0 && !/^[-_=|:：—·\s]+$/.test(l));
  if (!lines.length) return undefined;
  const chosen = lines.map((l) => l.replace(FILLER_RE, "").trim()).find(Boolean) || lines[0]!;
  const sents = chosen.split(/(?<=[。！？!?])(?:\s+|$)|(?<=\.)\s+/).map((p) => p.trim()).filter(Boolean);
  let head = sents[0] ?? chosen;
  if (head.length < 6 && sents[1]) head = `${head} ${sents[1]}`.trim();
  head = head.replace(/[：:]\s*$/, "").trim();
  return head ? sanitize(head, undefined, MAX_W) : undefined;
}
function replySummary(newVis: readonly P.ChatDisplayItem[], all: readonly P.ChatDisplayItem[], redact?: (t: string) => string) {
  for (let i = newVis.length - 1; i >= 0; i--) {
    const item = newVis[i]!;
    const raw = item.text.trim() || P.getMessageParts(item).flatMap((p) => (p.type === "markdown" && p.text.trim() ? [p.text] : [])).join("\n");
    const s = raw ? conciseReply(raw, redact) : undefined;
    if (s) return s;
    if (item.attachments?.length) {
      const first = sanitize(item.attachments[0]!.name, redact, 40);
      if (first) return item.attachments.length === 1 ? `已发送 ${first}` : `已发送 ${first} 等 ${item.attachments.length} 个文件`;
    }
  }
  for (let i = all.length - 1; i >= 0; i--) {
    const e = all[i]!;
    const t = e.role === "dispatch" && e.dispatch?.title ? sanitize(e.dispatch.title, redact, 48) : undefined;
    if (t) return `已完成：${t}`;
  }
  return undefined;
}
export function isUserFacingAssistantMessage(item: P.ChatDisplayItem): boolean {
  if (item.role !== "assistant") return false;
  if (item.text.trim() || item.attachments?.length) return true;
  return P.getMessageParts(item).some((p) => p.type === "markdown" ? p.text.trim().length > 0 : p.type === "code" ? p.code.trim().length > 0 : true);
}
/** Do not turn suppressed small talk into a wake-up digest. */
export function isWorkReply(rows: readonly P.ChatDisplayItem[], id: number): boolean {
  const index = rows.findLastIndex(r => r.id === id);
  if (index < 0 || rows[index]?.speech?.kind === "reply") return false;
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (row.role === "user") break;
    if (row.role === "dispatch" || row.role === "relay" || row.speech?.kind === "progress" || row.speech?.kind === "result" ||
        row.attachments?.length || row.sources?.length || row.toolCalls?.some(c => c.result && !c.result.isError)) return true;
  }
  return false;
}

const pendingCardsOf = (msgs: readonly P.ChatDisplayItem[]): P.UiCardSnapshot[] =>
  msgs.flatMap((m) => m.role !== "assistant" ? []
    : P.getMessageParts(m).flatMap((p) => p.type === "ui" && p.card?.status === "ready" && p.card.actions.length > 0 ? [p.card] : []));
function failureKey(live: P.LiveStreamState) {
  const f = live.runFailure;
  if (!f || P.describeKuloError({ reason: f.reason, detail: f.detail }).isUserAbort) return null;
  return `${f.taskId ?? "none"}:${f.reason}:${(f.detail ?? "").slice(0, 120)}`;
}
export const createTopicNotificationBaseline = (msgs: readonly P.ChatDisplayItem[], live: P.LiveStreamState): TopicNotificationBaseline => ({
  lastVisibleAssistantId: msgs.reduce((m, x) => (isUserFacingAssistantMessage(x) && x.id > m ? x.id : m), 0),
  lastFailureKey: failureKey(live),
  pendingCardIds: new Set(pendingCardsOf(msgs).map((c) => c.cardId)),
});
export function detectMainSessionNotification(input: {
  topicId: string; topicTitle?: string; previous: TopicNotificationBaseline;
  messages: readonly P.ChatDisplayItem[]; live: P.LiveStreamState; deferReplyNotification?: boolean;
  now?: number; createId?: () => string; redact?: (text: string) => string;
}): { next: TopicNotificationBaseline; event: P.MainSessionNotificationEvent | null; replyEntryId?: number; decisionCardId?: string } {
  const { topicId, topicTitle, previous: prev, messages: msgs, live, redact } = input;
  if (live.busy && !live.workspaceTurns?.length) return { next: prev, event: null };
  const visible = msgs.filter((m) => isUserFacingAssistantMessage(m) && m.id > prev.lastVisibleAssistantId);
  // Advance over every visible item. Only a reply/result head can complete a reply.
  const newVis = visible.filter(m => !m.speech || (m.speech.index === 0
    && m.speech.kind !== "progress" && m.speech.kind !== "followup")).sort((a, b) => a.id - b.id);
  const head = newVis.at(-1);
  const cards = pendingCardsOf(msgs);
  const newCards = cards.filter((c) => !prev.pendingCardIds.has(c.cardId));
  const failure = live.workspaceTurns?.find(t => t.runFailure) ?? live;
  const nextFail = failureKey(failure);
  const next: TopicNotificationBaseline = {
    lastVisibleAssistantId: visible.reduce((m, x) => Math.max(m, x.id), prev.lastVisibleAssistantId),
    lastFailureKey: nextFail, pendingCardIds: new Set(cards.map((c) => c.cardId)),
  };
  const make = (kind: P.MainSessionNotificationEvent["kind"], summary?: string): P.MainSessionNotificationEvent => compact({
    id: (input.createId ?? randomUUID)(), kind, topicId, topicTitle: sanitize(topicTitle, redact, 120), summary, createdAt: input.now ?? Date.now(),
    messageAt: kind === "reply_completed" ? head?.createdAt : undefined,
  });
  if (newCards.length) return { next, decisionCardId: newCards.at(-1)!.cardId, event: make("attention_required", sanitize(newCards.at(-1)!.title, redact)) };
  if (nextFail !== null && nextFail !== prev.lastFailureKey) {
    const desc = failure.runFailure ? P.describeKuloError({ reason: failure.runFailure.reason, detail: failure.runFailure.detail }) : undefined;
    return { next, event: make("run_failed", sanitize(desc?.title, redact)) };
  }
  const dispIds = new Set(msgs.flatMap((m) => (m.role === "dispatch" && m.responseId !== undefined ? [m.responseId] : [])));
  const pureDisp = dispIds.size > 0 && newVis.every((m) => m.responseId !== undefined && dispIds.has(m.responseId));
  if (newVis.length && !pureDisp) {
    if (input.deferReplyNotification) return { next: { ...next, lastVisibleAssistantId: prev.lastVisibleAssistantId }, event: null };
    return { next, event: make("reply_completed", replySummary(newVis, msgs, redact)), replyEntryId: head?.id };
  }
  return { next, event: null };
}
