import type { ThreadProjectionFields } from "./thread-ledger.js";
import { z } from "zod";
import { CheckinSourcesSchema, PlanPreferenceIdsSchema } from "./ongoing-tasks.js";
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

export const MAIN_CHECKIN_PAUSED_REASONS = ["owner_paused", "topic_archived", "topic_deleted", "root_rotated", "source_revoked", "owner_unavailable", "preference_changed"] as const;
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

export interface ParsedCronSchedule {
  minutes: number[]; hours: number[]; daysOfMonth: number[]; months: number[]; daysOfWeek: number[];
  domWildcard: boolean; dowWildcard: boolean;
}
const CRON_MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const CRON_DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};
function parseCronAtom(raw: string, names?: Record<string, number>): number | null {
  if (/^\d+$/.test(raw)) return Number(raw);
  const mapped = names?.[raw.toLowerCase()];
  return mapped !== undefined ? mapped : null;
}
function parseCronField(raw: string, min: number, max: number, normalize?: (n: number) => number, names?: Record<string, number>): number[] | null {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const seg = part.trim();
    if (!seg) return null;
    const slash = seg.split("/");
    if (slash.length > 2) return null;
    const step = slash[1] === undefined ? 1 : /^\d+$/.test(slash[1]) ? Number(slash[1]) : 0;
    if (!Number.isSafeInteger(step) || step <= 0 || step > max - min + 1) return null;
    const base = slash[0]!;
    let start: number, end: number;
    if (base === "*") { start = min; end = max; }
    else if (base.includes("-")) {
      const bounds = base.split("-");
      const s = bounds.length === 2 ? parseCronAtom(bounds[0]!, names) : null;
      const e = bounds.length === 2 ? parseCronAtom(bounds[1]!, names) : null;
      if (s === null || e === null) return null;
      start = s; end = e;
      if (start < min || end > max || start > end) return null;
    } else {
      const v = parseCronAtom(base, names);
      if (v === null || v < min || v > max) return null;
      start = v;
      end = slash[1] !== undefined ? max : start;
    }
    for (let v = start; v <= end; v += step) out.add(normalize ? normalize(v) : v);
  }
  return out.size ? [...out].sort((a, b) => a - b) : null;
}
export function parseMainCheckinCronExpr(raw: string): ParsedCronSchedule | null {
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const daysOfMonth = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12, undefined, CRON_MONTH_NAMES);
  const daysOfWeek = parseCronField(fields[4]!, 0, 7, (n) => (n === 7 ? 0 : n), CRON_DOW_NAMES);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  const domWildcard = fields[2] === "*", dowWildcard = fields[4] === "*";
  // Enforce >= 15 min spacing between scheduled occurrences to prevent runaway per-minute loops.
  const slots = hours.flatMap((h) => minutes.map((m) => h * 60 + m));
  for (let i = 1; i < slots.length; i++) if (slots[i]! - slots[i - 1]! < 15) return null;
  if (slots.length > 0 && 1440 - slots.at(-1)! + slots[0]! < 15) return null;
  return { minutes, hours, daysOfMonth, months, daysOfWeek, domWildcard, dowWildcard };
}
const cronExprSchema = nonempty.max(120).refine((v) => parseMainCheckinCronExpr(v) !== null, "Expected a valid 5-field cron expression (minimum 15-minute interval)");

export const MainCheckinScheduleSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("daily"), ...localTime }),
  z.strictObject({ kind: z.literal("weekly"), daysOfWeek: z.array(z.int().min(0).max(6)).min(1).max(7), ...localTime }),
  z.strictObject({ kind: z.literal("interval"), everySeconds: z.int().min(1800).max(30 * 86400) }),
  z.strictObject({ kind: z.literal("cron"), expr: cronExprSchema, timezone: localTime.timezone }),
]);
export type MainCheckinScheduleSpec = z.infer<typeof MainCheckinScheduleSpecSchema>;

// A service approval specifies the exact operators and destinations. The
// public check-in CRUD schema deliberately cannot create or alter these.
export const ApprovedRecurringPlanSchema = z.strictObject({
  requestId: nonempty.max(256), version: z.int().positive(),
  topicId: nonempty.max(128), boundConversationId: z.int().positive(), sourceEntryId: z.int().positive(),
  title: nonempty.max(120), notify: z.enum(["always", "failure"]),
  schedule: z.union([MainCheckinScheduleSpecSchema, z.strictObject({ kind: z.literal("once"), at: timestampMs })]),
  steps: z.array(z.strictObject({
    memberId: nonempty.max(128), instruction: nonempty.max(8_000),
    once: z.boolean().optional(), optional: z.boolean().optional(),
  })).min(1).max(12),
  profile: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/).optional(),
  source: z.strictObject({ kind: z.literal("lark"), chatId: z.string().regex(/^oc_[a-zA-Z0-9_-]{1,120}$/) }).optional(),
  target: z.strictObject({ kind: z.literal("lark"), documentId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/) }).optional(),
  expiresAt: timestampMs.optional(), evolverId: nonempty.max(256).optional(),
}).refine(p => !p.steps[0]?.optional && (!p.steps[0]?.once || p.schedule.kind === "once"))
  .refine(p => !p.evolverId || p.steps.length === 1 && !p.target && !p.source);
export type ApprovedRecurringPlan = z.infer<typeof ApprovedRecurringPlanSchema>;

export const MainCheckinSchema = z.strictObject({
  quietWarning: nonempty.max(512).optional(),
  id: nonempty.max(64), version: z.int().min(1), domain: MainCheckinDomainSchema, title: nonempty.max(120),
  delivery: z.enum(["always", "lark_changes"]).optional(),
  sources: CheckinSourcesSchema.optional(), preferenceIds: PlanPreferenceIdsSchema.optional(),
  topicId: nonempty.max(128), boundConversationId: z.int().positive(), schedule: MainCheckinScheduleSpecSchema,
  instruction: nonempty.max(1000), enabled: z.boolean(), pausedReason: MainCheckinPausedReasonSchema.optional(),
  nextRunAt: timestampMs.optional(), lastRunAt: timestampMs.optional(), lastOutcome: MainCheckinOutcomeSchema.optional(),
  createdAt: timestampMs, updatedAt: timestampMs,
});
export type MainCheckin = z.infer<typeof MainCheckinSchema>;

const editableCheckin = { title: true, schedule: true, instruction: true, enabled: true, delivery: true, sources: true, preferenceIds: true } as const;
export const MainCheckinCreateInputSchema = MainCheckinSchema
  .pick({ ...editableCheckin, domain: true, topicId: true, boundConversationId: true })
  .extend({ enabled: z.boolean().default(false) });
export type MainCheckinCreateInput = z.input<typeof MainCheckinCreateInputSchema>;
export const MainCheckinUpdateInputSchema = MainCheckinSchema.pick(editableCheckin).partial();
export type MainCheckinUpdateInput = z.infer<typeof MainCheckinUpdateInputSchema>;
export const MainCheckinListResponseSchema = z.strictObject({ checkins: z.array(MainCheckinSchema) });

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

export interface ConversationSearchInput {
  query: string; topicId?: string; cursor?: string; limit?: number;
  /** A scoped history view can browse messages without a search term. */
  view?: "messages" | "files" | "media" | "links";
  scope?: "family";
  /** User or stable captured agent id. Date bounds are [after, before) in milliseconds. */
  sender?: string; after?: number; before?: number;
}
export type ConversationSearchFile = Pick<ChatAttachment, "id" | "name" | "size" | "kind">;
export interface ConversationSearchMatch {
  kind: "topic" | "message"; topicId: string; topicTitle: string; archived?: boolean; projectId?: string;
  messageId?: number; role?: "user" | "assistant" | "dispatch"; createdAt?: number; excerpt: string;
  author?: ChatDisplayItem["author"]; files?: ConversationSearchFile[];
}
export interface ConversationSearchPage {
  items: ConversationSearchMatch[]; nextCursor?: string;
  senders?: Pick<NonNullable<ChatDisplayItem["author"]>, "id" | "name">[];
  partialFileText?: boolean;
}
export interface ConversationMessageWindow extends ThreadProjectionFields { topicId: string; conversationId?: number; messageId: number; messages: ChatDisplayItem[]; beforeEntryId?: number; hasMore: boolean }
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
