import { z } from "zod";
import type { ChatAttachment, ChatDisplayItem, LiveStreamState, TopicSummary } from "./domain.js";
import { nonempty, timestampMs } from "./zod-common.js";

// --- Main Conversation Archive ---

export type MainArchiveFlushStatus = "scheduled" | "merged_pending" | "already_up_to_date" | "skipped";
export interface MainArchiveFinalizeSteps {
  reconfiguredOld: boolean; watchedNew: boolean; rehomedWorkingMemory: boolean;
  dispatchedFlush: boolean; reboundBuiltinMemory: boolean;
}
export interface MainArchiveFinalizeRecord {
  oldConvId: number; newConvId: number; archivedTopicId: string;
  tailEntryId: number; createdAt: number; steps: MainArchiveFinalizeSteps;
}
export interface ArchiveMainConversationInput { expectedConversationId: number }
export type ArchiveMainConversationResult =
  | { archived: true; archivedTopic: TopicSummary; rootConversationId: number; memoryFlush: MainArchiveFlushStatus; longTermMemoryActive: boolean; finalizePending?: boolean }
  | { archived: false; reason: "empty_conversation"; rootConversationId: number };

// --- Main Check-in Scheduler ---

export const MAIN_CHECKIN_DOMAINS = ["health", "general"] as const;
export const MainCheckinDomainSchema = z.enum(MAIN_CHECKIN_DOMAINS);
export type MainCheckinDomain = z.infer<typeof MainCheckinDomainSchema>;

export const MAIN_CHECKIN_PAUSED_REASONS = ["owner_paused", "topic_archived", "topic_deleted", "root_rotated"] as const;
export const MainCheckinPausedReasonSchema = z.enum(MAIN_CHECKIN_PAUSED_REASONS);
export type MainCheckinPausedReason = z.infer<typeof MainCheckinPausedReasonSchema>;

export const MAIN_CHECKIN_OUTCOMES = ["completed", "silent_ok", "skipped_missed", "skipped_paused", "skipped_quiet", "failed"] as const;
export const MainCheckinOutcomeSchema = z.enum(MAIN_CHECKIN_OUTCOMES);
export type MainCheckinOutcome = z.infer<typeof MainCheckinOutcomeSchema>;

const localTime = {
  hour: z.int().min(0).max(23),
  minute: z.int().min(0).max(59),
  timezone: nonempty.max(128).refine((tz) => {
    try { return !/^[+-]/.test(new Intl.DateTimeFormat("en", { timeZone: tz }).resolvedOptions().timeZone); }
    catch (err) { if (err instanceof RangeError) return false; throw err; }
  }, "Expected an IANA time zone"),
};

export const MainCheckinScheduleSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("daily"), ...localTime }),
  z.strictObject({ kind: z.literal("weekly"), daysOfWeek: z.array(z.int().min(0).max(6)).min(1).max(7), ...localTime }),
  z.strictObject({ kind: z.literal("interval"), everySeconds: z.int().min(1800).max(30 * 86400) }),
]);
export type MainCheckinScheduleSpec = z.infer<typeof MainCheckinScheduleSpecSchema>;

export const MainCheckinSchema = z.strictObject({
  id: nonempty.max(64), version: z.int().min(1), domain: MainCheckinDomainSchema, title: nonempty.max(120),
  topicId: nonempty.max(128), boundConversationId: z.int().positive(), schedule: MainCheckinScheduleSpecSchema,
  instruction: nonempty.max(1000), enabled: z.boolean(), pausedReason: MainCheckinPausedReasonSchema.optional(),
  nextRunAt: timestampMs.optional(), lastRunAt: timestampMs.optional(), lastOutcome: MainCheckinOutcomeSchema.optional(),
  createdAt: timestampMs, updatedAt: timestampMs,
});
export type MainCheckin = z.infer<typeof MainCheckinSchema>;
export type MainCheckinSchedule = MainCheckin;
export const MainCheckinScheduleSchema = MainCheckinSchema;

const editableCheckin = { title: true, schedule: true, instruction: true, enabled: true } as const;
export const MainCheckinCreateInputSchema = MainCheckinSchema
  .pick({ ...editableCheckin, domain: true, topicId: true, boundConversationId: true })
  .extend({ enabled: z.boolean().default(false) });
export type MainCheckinCreateInput = z.input<typeof MainCheckinCreateInputSchema>;
export const MainCheckinUpdateInputSchema = MainCheckinSchema.pick(editableCheckin).partial();
export type MainCheckinUpdateInput = z.infer<typeof MainCheckinUpdateInputSchema>;
export const MainCheckinListResponseSchema = z.strictObject({ checkins: z.array(MainCheckinSchema) });
export type MainCheckinListResponse = z.infer<typeof MainCheckinListResponseSchema>;

export function buildMainCheckinOccurrenceKey(p: { checkinId: string; planVersion: number; scheduledAtMs: number; boundConversationId: number }): string {
  return `checkin:${p.checkinId}:v${p.planVersion}:${p.scheduledAtMs}:${p.boundConversationId}`;
}

// --- Side Questions (/btw) ---

export const SIDE_QUESTION_MAX_USER_TURNS = 12;
export const SIDE_QUESTION_TTL_MS = 24 * 60 * 60 * 1000;
export const SIDE_QUESTION_TITLE_MAX_CHARS = 120;
export const SIDE_QUESTION_QUOTE_MAX_CHARS = 1_200;
export const SIDE_QUESTION_QUESTION_MAX_CHARS = 8_000;
export type SideQuestionStatus = "active" | "closed" | "interrupted" | "expired";

export interface SideQuestionRecord {
  id: string; parentTopicId: string; parentConversationId: number; conversationId: number;
  forkedAtEntryId?: number; title: string; quoteSnippet?: string; sourceMessageId?: number;
  status: SideQuestionStatus; userTurnCount: number; maxUserTurns: number;
  createdAt: number; updatedAt: number; expiresAt: number; closedAt?: number; closedReason?: string;
}
export interface SideQuestionView { record: SideQuestionRecord; messages: ChatDisplayItem[]; live: LiveStreamState; remainingTurns: number; limitReached: boolean }
export interface SideQuestionCreateRequest { question?: string; quoteSnippet?: string; sourceMessageId?: number; title?: string; expectedParentConversationId?: number; requestId?: string }
export interface SideQuestionMessageRequest { question: string; requestId?: string }
export interface SideQuestionActiveResponse { sideQuestion: SideQuestionView | null }
export interface SideQuestionCreateResponse { sideQuestion: SideQuestionView }
export interface SideQuestionMessageResponse { sideQuestion: SideQuestionView }
export interface SideQuestionCloseResponse { closed: boolean; id: string; status: SideQuestionStatus }

const BTW_COMMAND_RE = /^\/btw(?:[ \t\r\n\u3000]+([\s\S]*))?$/i;
export function parseBtwCommand(raw: string): { matched: true; question: string } | { matched: false } {
  const match = BTW_COMMAND_RE.exec(raw.trimStart());
  return match ? { matched: true, question: (match[1] ?? "").trim() } : { matched: false };
}

export function formatSideQuestionInsertDraft(answerText: string, existingDraft?: string): string {
  const clean = answerText.trim();
  if (!clean) return existingDraft ?? "";
  const quoted = clean.split(/\r?\n/).map((l) => (l.trim().length > 0 ? `> ${l}` : ">")).join("\n");
  const existing = existingDraft?.trimEnd() ?? "";
  return existing ? `${existing}\n\n${quoted}\n\n` : `${quoted}\n\n`;
}

// --- Conversation Search & File Query ---

export interface ConversationSearchInput { query: string; topicId?: string; cursor?: string; limit?: number }
export interface ConversationSearchMatch {
  kind: "topic" | "message"; topicId: string; topicTitle: string; archived?: boolean; projectId?: string;
  messageId?: number; role?: "user" | "assistant" | "dispatch"; createdAt?: number; excerpt: string;
}
export interface ConversationSearchPage { items: ConversationSearchMatch[]; nextCursor?: string }
export interface ConversationMessageWindow { topicId: string; conversationId?: number; messageId: number; messages: ChatDisplayItem[]; beforeEntryId?: number; hasMore: boolean }
export interface ConversationFile { asset: ChatAttachment; messageId: number; role: "user" | "assistant" | "dispatch"; createdAt?: number }
export interface ConversationFilesPage { items: ConversationFile[]; total: number; nextCursor?: string }

// --- Provenance & Untrusted XML Envelope Escaping ---

const UNTRUSTED_XML_TAG_RE = /<(\/?\s*(?:untrusted_[a-z0-9_-]*|user_watch_rules|active_cards))/gi;
const HARNESS_ENVELOPE_MARKER_RE =
  /\[(KULO_(?:WORKER_RELAY|WORKER_RECOVERY|WORKER_WATCHDOG|MEDIA_RELAY|ASSISTANT_WAKE|MAIN_CHECKIN|EXTERNAL_PERMISSION|HOST_ACTION_REQUEST|HOST_ACTION_RESULT|CONNECTION_REQUEST|USER_TASK_INSTRUCTION|AGENT_ASSIGNMENT|MESSAGE_SOURCE|VOICE_CONTEXT|MEMORY_CONTEXT|RECENT_WORK_UPDATE|TOOL_OVERFLOW_DEGRADED|TOOL_OVERFLOW|CONTEXT_CHECKPOINT)[^\]]*|COORDINATOR_OK|RECOVERY_OK|WATCHDOG_OK|READ-ONLY VIOLATION WARNING|HIGH-SENSITIVITY PATHS)\]/gi;

export const INTERNAL_COORDINATOR_PROMPT_PREFIXES = [
  "[KULO_WORKER_RELAY]", "[KULO_WORKER_WATCHDOG]", "[KULO_WORKER_RECOVERY]", "[KULO_MEDIA_RELAY]",
  "[KULO_ASSISTANT_WAKE]", "[KULO_MAIN_CHECKIN]", "[KULO_EXTERNAL_PERMISSION]",
  "[KULO_HOST_ACTION_REQUEST]", "[KULO_HOST_ACTION_RESULT]", "[KULO_CONNECTION_REQUEST]", "[KULO_USER_TASK_INSTRUCTION]",
] as const;
export const LEGACY_RELAY_DISPLAY_PREFIXES = ["[KULO_WORKER_RELAY]", "[KULO_WORKER_WATCHDOG]", "[KULO_MEDIA_RELAY]"] as const;
export const SILENT_COORDINATOR_REPLY_TOKENS = ["[COORDINATOR_OK]", "[WATCHDOG_OK]", "[RECOVERY_OK]"] as const;

export const isInternalCoordinatorPromptText = (text: string) =>
  INTERNAL_COORDINATOR_PROMPT_PREFIXES.some((p) => text.trimStart().startsWith(p));
export const isAutonomousCoordinatorPromptText = (text: string) => {
  const t = text.trimStart();
  return !t.startsWith("[KULO_USER_TASK_INSTRUCTION]") && INTERNAL_COORDINATOR_PROMPT_PREFIXES.some((p) => t.startsWith(p));
};
export const isLegacyRelayDisplayText = (text: string) =>
  LEGACY_RELAY_DISPLAY_PREFIXES.some((p) => text.trimStart().startsWith(p));
export const isSilentCoordinatorReplyText = (text: string) =>
  (SILENT_COORDINATOR_REPLY_TOKENS as readonly string[]).includes(text.trim());
export const safeJsonForXmlTag = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
export const escapeUntrustedText = (text: string) =>
  text ? text.replace(UNTRUSTED_XML_TAG_RE, "‹$1").replace(HARNESS_ENVELOPE_MARKER_RE, "($1)") : "";
export function wrapUntrustedXmlBlock(tagName: `untrusted_${string}`, body: string, attributes?: Record<string, string | number | boolean>): string {
  const attrPart = attributes ? Object.entries(attributes).map(([k, v]) => ` ${k}="${escapeUntrustedText(String(v)).replace(/"/g, "&quot;")}"`).join("") : "";
  return `<${tagName}${attrPart}>\n${escapeUntrustedText(body)}\n</${tagName}>`;
}
