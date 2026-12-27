import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import { parseMainCheckinCronExpr, type MainCheckin, type OngoingPlanControl } from "@kulo/protocol";
import type { LarkCheckinObservation } from "./connectors/lark-connector.js";
import type { ApprovedWork, ApprovedRecurringPlan } from "./recurring-plan.js";

const DAY_MS = 86_400_000;
export type StoredCheckin = Omit<MainCheckin, "schedule"> & {
  schedule: ApprovedRecurringPlan["schedule"]; work?: ApprovedWork;
  activeTaskId?: number; lastDeliveredOccurrenceKey?: string;
  lastLarkCheck?: Pick<LarkCheckinObservation, "through" | "revision">;
  plan?: OngoingPlanControl; independent?: boolean; onceFor?: number; lastOccurrenceAt?: number;
};
export type CheckinsState = { revision: number; checkins: Record<string, StoredCheckin> };
export type TaskInput = { checkinId: string; planVersion: number; scheduledAtMs: number };
export type TaskCp = TaskInput & { phase: "wait" };
export type Binding = Pick<MainCheckin, "topicId" | "boundConversationId"> & { independent?: boolean };

export const KuloMainCheckinsDoc = defineDoc<CheckinsState & JsonObject>({
  kind: "kulo.main_checkins", version: 1, scope: "session", initial: () => ({ revision: 1, checkins: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

const wallStamp = (fmt: Intl.DateTimeFormat, ms: number) => {
  const p = Object.fromEntries(fmt.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
};
function firstWallInstant(fmt: Intl.DateTimeFormat, wall: number): number {
  let [lo, hi] = [wall - 36 * 3_600_000, wall + 36 * 3_600_000].map((p) => wall - (wallStamp(fmt, p) - p)).sort((a, b) => a - b) as [number, number];
  if (wallStamp(fmt, lo) === wall) return lo;
  if (wallStamp(fmt, hi) === wall) return hi;
  while (hi - lo > 1000) { const mid = lo + Math.floor((hi - lo) / 2000) * 1000; if (wallStamp(fmt, mid) < wall) lo = mid; else hi = mid; }
  return hi;
}
export function computeNextMainCheckinRunAt(schedule: StoredCheckin["schedule"], afterMs: number): number {
  if (schedule.kind === "once") return schedule.at;
  if (schedule.kind === "interval") return afterMs + schedule.everySeconds * 1000;
  const next = calendarOccurrences(schedule, afterMs, schedule.kind === "cron" ? 1466 : 7).next();
  if (!next.done) return next.value;
  throw new RangeError(schedule.kind === "cron" ? "The cron check-in schedule has no upcoming run." : "The check-in schedule has no upcoming day.");
}

/** Use the exact same wall-clock resolution at admission and when arming a
 * timer. A nonexistent time moves to the first real instant after the gap.
 * A repeated time runs only once. */
export function* calendarOccurrences(
  schedule: Exclude<StoredCheckin["schedule"], { kind: "interval" | "once" }>, afterMs: number, days: number,
): Generator<number> {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: schedule.timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const today = Math.floor(wallStamp(fmt, afterMs) / DAY_MS) * DAY_MS;
  if (schedule.kind === "cron") {
    const parsed = parseMainCheckinCronExpr(schedule.expr);
    if (!parsed) throw new RangeError("Invalid cron check-in expression.");
    const domSet = new Set(parsed.daysOfMonth), monSet = new Set(parsed.months), dowSet = new Set(parsed.daysOfWeek);
    let last = afterMs;
    for (let offset = 0; offset <= days; offset++) {
      const day = today + offset * DAY_MS;
      const dt = new Date(day);
      if (!monSet.has(dt.getUTCMonth() + 1)) continue;
      const domOk = domSet.has(dt.getUTCDate()), dowOk = dowSet.has(dt.getUTCDay());
      const dayOk = parsed.domWildcard && parsed.dowWildcard ? true : parsed.domWildcard ? dowOk : parsed.dowWildcard ? domOk : domOk || dowOk;
      if (!dayOk) continue;
      for (const hour of parsed.hours) {
        for (const minute of parsed.minutes) {
          const ms = firstWallInstant(fmt, day + (hour * 60 + minute) * 60_000);
          if (ms > last) { last = ms; yield ms; }
        }
      }
    }
    return;
  }
  for (let day = today; day <= today + days * DAY_MS; day += DAY_MS) {
    if (schedule.kind === "weekly" && !schedule.daysOfWeek.includes(new Date(day).getUTCDay())) continue;
    const ms = firstWallInstant(fmt, day + (schedule.hour * 60 + schedule.minute) * 60_000);
    if (ms > afterMs) yield ms;
  }
}


// Preserve the calendar slot even if the user brought this occurrence
// forward, postponed it or execution lasted longer than one period.
export function followingOccurrence(schedule: StoredCheckin["schedule"], originalAt: number, now: number) {
  if (schedule.kind === "once") return;
  const next = computeNextMainCheckinRunAt(schedule, originalAt);
  if (next > now) return next;
  if (schedule.kind !== "interval") return computeNextMainCheckinRunAt(schedule, now);
  const period = schedule.everySeconds * 1000;
  return next + (1 + Math.floor((now - next) / period)) * period;
}

/** A pause must neither forget a pending exception nor resurrect a nominal
 * slot that already ran early. Missed slots are never made up on resume. */
export function approvedResumeAt(r: StoredCheckin, now: number) {
  const pending = r.work?.resumeAt;
  if (pending && pending > now) return pending;
  if (r.onceFor !== undefined) return followingOccurrence(r.schedule, r.onceFor, now);
  if (pending && r.schedule.kind === "interval") return followingOccurrence(r.schedule, pending, now);
  const at = computeNextMainCheckinRunAt(r.schedule, now);
  return at > now ? at : undefined;
}

export function checkinResumeAt(r: StoredCheckin, now: number) {
  const slot = r.plan?.pausedSlot;
  if (slot && slot.at > now) return slot.at;
  if (slot) return followingOccurrence(r.schedule, slot.originalAt, now);
  return computeNextMainCheckinRunAt(r.schedule, now);
}
