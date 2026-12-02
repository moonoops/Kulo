import { z } from "zod";

export const MAIN_CHECKIN_DOMAINS = ["health", "general"] as const;
export const MainCheckinDomainSchema = z.enum(MAIN_CHECKIN_DOMAINS);
export type MainCheckinDomain = z.infer<typeof MainCheckinDomainSchema>;

export const MAIN_CHECKIN_PAUSED_REASONS = ["owner_paused", "topic_archived", "topic_deleted", "root_rotated"] as const;
export const MainCheckinPausedReasonSchema = z.enum(MAIN_CHECKIN_PAUSED_REASONS);
export type MainCheckinPausedReason = z.infer<typeof MainCheckinPausedReasonSchema>;

export const MAIN_CHECKIN_OUTCOMES = [
  "completed", "silent_ok", "skipped_missed", "skipped_paused", "skipped_quiet", "failed",
] as const;
export const MainCheckinOutcomeSchema = z.enum(MAIN_CHECKIN_OUTCOMES);
export type MainCheckinOutcome = z.infer<typeof MainCheckinOutcomeSchema>;

const timestampMs = z.int().nonnegative();
const localTime = {
  hour: z.int().min(0).max(23),
  minute: z.int().min(0).max(59),
  timezone: z.string().min(1).max(128).refine((timezone) => {
    try {
      const zone = new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone;
      return !/^[+-]/.test(zone);
    } catch (error) {
      if (error instanceof RangeError) return false;
      throw error;
    }
  }, "Expected an IANA time zone"),
};

export const MainCheckinScheduleSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("daily"), ...localTime }),
  z.strictObject({
    kind: z.literal("weekly"),
    daysOfWeek: z.array(z.int().min(0).max(6)).min(1).max(7),
    ...localTime,
  }),
  z.strictObject({ kind: z.literal("interval"), everySeconds: z.int().min(1800).max(30 * 86400) }),
]);
export type MainCheckinScheduleSpec = z.infer<typeof MainCheckinScheduleSpecSchema>;

export const MainCheckinSchema = z.strictObject({
  id: z.string().min(1).max(64),
  version: z.int().min(1),
  domain: MainCheckinDomainSchema,
  title: z.string().min(1).max(120),
  topicId: z.string().min(1).max(128),
  boundConversationId: z.int().positive(),
  schedule: MainCheckinScheduleSpecSchema,
  instruction: z.string().min(1).max(1000),
  enabled: z.boolean(),
  pausedReason: MainCheckinPausedReasonSchema.optional(),
  nextRunAt: timestampMs.optional(),
  lastRunAt: timestampMs.optional(),
  lastOutcome: MainCheckinOutcomeSchema.optional(),
  createdAt: timestampMs,
  updatedAt: timestampMs,
});
export type MainCheckin = z.infer<typeof MainCheckinSchema>;
export type MainCheckinSchedule = MainCheckin;
export const MainCheckinScheduleSchema = MainCheckinSchema;

const editableFields = { title: true, schedule: true, instruction: true, enabled: true } as const;
export const MainCheckinCreateInputSchema = MainCheckinSchema.pick({
  ...editableFields, domain: true, topicId: true, boundConversationId: true,
}).extend({ enabled: z.boolean().default(false) });
export type MainCheckinCreateInput = z.input<typeof MainCheckinCreateInputSchema>;

// The original topic and conversation stay bound even after a root rotation.
export const MainCheckinUpdateInputSchema = MainCheckinSchema.pick(editableFields).partial();
export type MainCheckinUpdateInput = z.infer<typeof MainCheckinUpdateInputSchema>;

export const MainCheckinListResponseSchema = z.strictObject({ checkins: z.array(MainCheckinSchema) });
export type MainCheckinListResponse = z.infer<typeof MainCheckinListResponseSchema>;

export function buildMainCheckinOccurrenceKey(params: {
  checkinId: string;
  planVersion: number;
  scheduledAtMs: number;
  boundConversationId: number;
}): string {
  return `checkin:${params.checkinId}:v${params.planVersion}:${params.scheduledAtMs}:${params.boundConversationId}`;
}
