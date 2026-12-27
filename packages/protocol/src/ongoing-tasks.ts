import { z } from "zod";

export const OngoingTaskActionSchema = z.enum(["pause", "resume", "stop", "cancel", "skip", "reschedule", "archive", "restore"]);
export type OngoingTaskAction = z.infer<typeof OngoingTaskActionSchema>;
export const OngoingTaskActionInputSchema = z.strictObject({
  id: z.string().min(1).max(256),
  version: z.string().min(1).max(128),
  action: OngoingTaskActionSchema,
  at: z.int().positive().max(8_640_000_000_000_000).optional(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
}).refine((v) => v.action === "reschedule"
  ? (v.at === undefined) !== (v.time === undefined)
  : v.at === undefined && v.time === undefined);
export type OngoingTaskActionInput = z.infer<typeof OngoingTaskActionInputSchema>;

export const OngoingPauseUntilSchema = z.strictObject({
  changes: z.array(z.strictObject({ id: z.string().min(1).max(256), version: z.string().min(1).max(128) })).min(1).max(100),
  until: z.int().positive().max(8_640_000_000_000_000),
}).refine(v => new Set(v.changes.map(item => item.id)).size === v.changes.length);

export interface OngoingTask {
  quietWarning?: string;
  id: string; version: string; source: "checkin" | "ticket" | "watch"; sourceId: string; title: string;
  status: "active" | "paused" | "running" | "stopping" | "completed" | "cancelled" | "expired";
  enabled: boolean; archived: boolean; independent: boolean; topicId?: string;
  nextRunAt?: number; resumeAt?: number; trigger: string; timezone?: string; owner: string;
  authorization: string[]; delivery: string; lastRunAt?: number; lastOutcome?: string; lastResult?: string;
  pauseReason?: string; pausedUntil?: number; actions: OngoingTaskAction[]; rescheduleTime?: boolean;
}
export interface OngoingTaskListResponse { tasks: OngoingTask[] }

// These fields augment the original source. There is no second scheduler.
export interface OngoingPlanControl {
  revision: number; archived?: boolean; cancelledAt?: number; pauseReason?: string;
  pausedUntil?: number;
  pausedSlot?: { at: number; originalAt: number };
  preferenceIds?: string[]; assistantRevision?: number; stopRequestedAt?: number;
  lastSituationId?: string; lastWake?: { topicId: string; conversationId: number; requestId: string };
}
export const PlanPreferenceIdsSchema = z.array(z.string().trim().min(1).max(128)).min(1).max(16);
export const CheckinSourcesSchema = z.array(z.enum(["lark", "spark", "home-assistant", "macos-notifications"])).min(1).max(4);
