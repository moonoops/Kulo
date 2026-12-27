import type { Tx } from "@earendil-works/pi-durable";
import { defaultQuietHours, isQuietAt, type AssistantQuietHours, type TicketSchedule } from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { calendarOccurrences, KuloMainCheckinsDoc, type StoredCheckin } from "./recurring-calendar.js";
import { KuloStateDoc } from "./state.js";
import { WorkContinuityDoc } from "./work-continuity-doc.js";
import type { CheckBackRecord, WorkContinuityDurableState } from "./work-continuity-helpers.js";

// Scheduling work and promising to interrupt its owner are separate things.
// Derive a reminder from the original request as well as the task description.
// This flag can add a warning, never authorize a notification.
export function requestsReminder(...fields: (string | undefined)[]) {
  return fields.some(text => text && /提醒|叫(?:醒|我)|喊我|闹钟|通知我|拍我|给我发消息|到时(?:间)?告诉我|\b(?:remind|alert|notify|wake|ping|nudge)\s+me\b|\b(?:alarm|reminder)\b/iu.test(text));
}

// A notification promised after a real job is not an alarm: the job still
// runs. Only skip the action itself when it is a direct alarm instruction.
export function isAlarmRequest(text: string) {
  return /^(?:(?:请|帮我|麻烦|记得|每天|明[天早]|早上|上午|下午|晚上|凌晨|在|到|[0-9:：点时分半零一二两三四五六七八九十，,、\s])+)?(?:叫醒?我|喊我|提醒我|闹钟|拍我)|^(?:please\s+)?(?:remind|alert|wake|ping|nudge)\s+me\b/iu.test(text.trim());
}

export function alarmSkipOutcome(rule: AssistantQuietHours | undefined, due: number, now: number) {
  if (now - due >= 60_000) return "skipped_missed" as const;
  if (rule?.mode === "strict" && (isQuietAt(rule, now) || isQuietAt(rule, due))) return "skipped_quiet" as const;
}
export const alarmSkipMessage = {
  skipped_missed: "已错过提醒时间，本次未提醒。",
  skipped_quiet: "提醒时间处于绝不打扰时段，本次未提醒。",
};

type Slot = {
  at: number;
  schedule?: StoredCheckin["schedule"];
  originalAt?: number;
  expiresAt?: number;
};
export function isTimedReminder(r: Readonly<StoredCheckin>) {
  return r.domain === "general" && !r.work && isAlarmRequest(r.instruction);
}
export function checkinSlot(r: Readonly<StoredCheckin>): Slot | undefined {
  if (!r.enabled || !r.nextRunAt || r.plan?.cancelledAt || r.work?.completed || r.work?.revoked
    || !(requestsReminder(r.title, r.instruction) || r.delivery === "always" || r.work?.request.notify === "always")) return;
  return { at: r.nextRunAt, schedule: r.schedule, originalAt: r.onceFor, expiresAt: r.work?.request.expiresAt };
}

export function ticketSlot(s: Readonly<TicketSchedule> | undefined, at = s?.nextRunAt): Slot | undefined {
  if (!at || !s?.reminder || s.deletedAt || s.plan?.cancelledAt) return;
  return { at, originalAt: s.onceFor, schedule: s.repeatEverySeconds ? { kind: "interval", everySeconds: s.repeatEverySeconds } : undefined };
}

export function checkBackSlot(cb: Readonly<CheckBackRecord>, userWords?: string): Slot | undefined {
  if (cb.status === "pending" && requestsReminder(cb.title, cb.stopCondition, cb.deliveryTarget, userWords)) return { at: cb.dueAt };
}

export function confirmCheckBack(cb: CheckBackRecord, work: WorkContinuityDurableState, rule?: AssistantQuietHours, action?: string) {
  if (action && action !== "resume" && action !== "reschedule") return cb;
  const quietWarning = scheduleWarning(rule, checkBackSlot(cb, work.goals?.[cb.goalId]?.userWords), true);
  return quietWarning ? { ...cb, quietWarning } : cb;
}

// Preview a complete seasonal cycle in both time zones. At delivery the
// current rule is always applied, including to dates outside this preview.
const DAYS = 400, DAY = 86_400_000;
function* occurrences({ at, originalAt, schedule }: Slot) {
  yield at;
  if (!schedule || schedule.kind === "once") return;
  const base = originalAt ?? at;
  if (schedule.kind !== "interval") {
    yield* calendarOccurrences(schedule, Math.max(base, at), DAYS);
    return;
  }
  const step = schedule.everySeconds * 1000;
  if (!Number.isSafeInteger(step) || step < 1_000) return;
  for (let next = base + step; next <= at + DAYS * DAY;) {
    if (next > at) yield next;
    // The predicate has minute precision. Keep the phase of sub-minute repeats.
    next += step * Math.ceil((60_000 - next % 60_000) / step);
  }
}

type Conflict = { first: number; partial: boolean };
const previews = new Map<string, Conflict | null>();
export function quietConflict(rule: AssistantQuietHours, slot?: Slot): Conflict | null {
  if (!slot || !rule.enabled || slot.expiresAt !== undefined && slot.expiresAt <= slot.at) return null;
  const key = JSON.stringify([rule.start, rule.end, rule.timezone, slot]);
  if (previews.has(key)) return previews.get(key)!;
  let first: number | undefined, outside = false;
  for (const at of occurrences(slot)) {
    if (slot.expiresAt !== undefined && at >= slot.expiresAt || !Number.isSafeInteger(at) || at > 8_640_000_000_000_000) break;
    if (isQuietAt(rule, at)) first ??= at;
    else outside = true;
    if (outside && first !== undefined) break;
  }
  const result = first === undefined ? null : { first, partial: outside };
  if (previews.size >= 128) previews.delete(previews.keys().next().value!);
  previews.set(key, result);
  return result;
}

/** Preview for read views. A confirmation conflict rejects only an explicit
 * create/edit/resume in the caller's transaction. Changing the global policy
 * itself must always remain possible. */
export function scheduleWarning(rule: AssistantQuietHours | undefined, slot?: Slot, confirm = false) {
  if (!slot) return;
  const q = rule ?? defaultQuietHours(), conflict = quietConflict(q, slot);
  if (!conflict) return;
  const local = new Intl.DateTimeFormat("en-GB", {
    timeZone: q.timezone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  }).format(conflict.first);
  const when = (conflict.partial ? "部分提醒会落在免打扰时段，首次是 " : "提醒时间 ") + local;
  const hours = q.start + "–" + q.end + (q.timezone ? "，" + q.timezone : "");
  if (q.mode === "strict") {
    const message = when + "，处于绝不打扰时段（" + hours + "），届时不会发出通知。";
    if (confirm) throw new KuloHttpError(409, "schedule_quiet_conflict",
      message + "本次设置未生效。要调整提醒时间、修改免打扰时段、仅保留静默记录，还是取消？");
    return message;
  }
  return when + "，处于智能免打扰时段（" + hours + "），届时可能静默，不能保证响铃。";
}
export async function confirmScheduleInTx(tx: Pick<Tx, "doc">, slot?: Slot) {
  if (slot) return scheduleWarning((await tx.doc(AssistantDoc)).quietHours, slot, true);
}

export async function affectedScheduleCount(tx: Pick<Tx, "doc">, saved: AssistantQuietHours, now = Date.now()) {
  if (!saved.enabled) return 0;
  const [checkins, state, work] = await Promise.all([tx.doc(KuloMainCheckinsDoc), tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc)]);
  const slots = [
    ...Object.values(checkins.checkins).map(checkinSlot),
    ...Object.values(state.tickets).map(t => ticketSlot(t.schedule)),
    ...Object.values(work.checkBacks ?? {}).map(cb => checkBackSlot(cb, work.goals?.[cb.goalId]?.userWords)),
  ];
  return slots.filter(slot => slot && (slot.at >= now || (slot.schedule && slot.schedule.kind !== "once")) && quietConflict(saved, slot)).length;
}
