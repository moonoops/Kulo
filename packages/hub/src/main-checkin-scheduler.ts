import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, defineTask, InboxDoc, LiveDoc,
  type ConversationHandle, type ConversationId, type Cursor, type Harness, type JsonObject,
  type RunningTask, type TaskId, type TaskRuntime, type Tx,
} from "@earendil-works/pi-durable";
import {
  buildMainCheckinOccurrenceKey, escapeUntrustedText, isAssistantItemExpired, MainCheckinCreateInputSchema,
  MainCheckinSchema, MainCheckinUpdateInputSchema, parseMainCheckinCronExpr, safeJsonForXmlTag,
  type MainCheckin, type MainCheckinCreateInput, type MainCheckinDomain, type MainCheckinOutcome,
  type MainCheckinPausedReason, type MainCheckinScheduleSpec, type MainCheckinUpdateInput,
  type OngoingPlanControl, type OngoingTaskActionInput,
} from "@kulo/protocol";
import { computeQuietHoursEndAfter, submitWakeOrContextOnly } from "./assistant-proactive.js";
import { AssistantDoc, isAssistantSourceEnabled, isLarkAppId } from "./assistant-state.js";
import type { AcpMainBrainRelayDispatch } from "./chat-control.js";
import type { LarkCheckinObservation } from "./connectors/lark-connector.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { planError, planProblem, planSources, reasonText, revisePlan, type PlanAuthority } from "./ongoing-plan.js";

export const MAIN_CHECKIN_TASK_NAME = "kulo.main_checkin";
const OVERDUE_SKIP_MS = 2 * 3_600_000, MAX_QUIET_DEFER_MS = 2 * 3_600_000, DAY_MS = 86_400_000;

export type StoredCheckin = MainCheckin & {
  activeTaskId?: number; lastDeliveredOccurrenceKey?: string; quietDeferredForOccurrenceKey?: string;
  lastLarkCheck?: Pick<LarkCheckinObservation, "through" | "revision">;
  plan?: OngoingPlanControl; independent?: boolean; onceFor?: number; lastOccurrenceAt?: number;
};
type CheckinsState = { revision: number; checkins: Record<string, StoredCheckin> };
type TaskInput = { checkinId: string; planVersion: number; scheduledAtMs: number };
type TaskCp = TaskInput & { phase: "wait" };
type Binding = Pick<MainCheckin, "topicId" | "boundConversationId"> & { independent?: boolean };

export const KuloMainCheckinsDoc = defineDoc<CheckinsState & JsonObject>({
  kind: "kulo.main_checkins", version: 1, scope: "session", initial: () => ({ revision: 1, checkins: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

interface SchedulerHost {
  readonly harness: Harness; isClosed(): boolean; isRecovering(): boolean; canMutateState(): boolean;
  redact(t: string): string; now?(): number;
  inspectLark?(since: number, until: number): Promise<LarkCheckinObservation | undefined>;
  available?: PlanAuthority;
  getConversation?(id: ConversationId, ctx: Context): Promise<ConversationHandle | undefined>;
  queueChat?<T>(topicId: string, fn: () => Promise<T>): Promise<T>;
  ensureConversationWatched?(topicId: string, boundConvId: number, ctx: Context): void | Promise<void>;
  resumeIfNotRecovering?(): void; onCheckinsChanged?(): void;
  onAcpMainBrainRelay?(relay: AcpMainBrainRelayDispatch, ctx: Context): Promise<unknown> | void;
}

const completed = () => ({ status: "terminal", outcome: { status: "completed", result: null } } as const);
const sleep = (until: number, checkpoint: TaskCp) => ({ status: "sleeping", until, checkpoint } as const);
const findRec = (doc: Readonly<CheckinsState> | undefined, id: string) =>
  doc && Object.hasOwn(doc.checkins, id) ? doc.checkins[id] : undefined;
const publicView = ({ activeTaskId: _a, lastDeliveredOccurrenceKey: _l, quietDeferredForOccurrenceKey: _q, lastLarkCheck: _c,
  plan: _p, independent: _i, onceFor: _f, lastOccurrenceAt: _o, ...v }: StoredCheckin) =>
  MainCheckinSchema.parse(v);
const occKey = (r: StoredCheckin, at: number) =>
  buildMainCheckinOccurrenceKey({ checkinId: r.id, planVersion: r.version, scheduledAtMs: at, boundConversationId: r.boundConversationId });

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
export function computeNextMainCheckinRunAt(schedule: MainCheckinScheduleSpec, afterMs: number): number {
  if (schedule.kind === "interval") return afterMs + schedule.everySeconds * 1000;
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: schedule.timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const today = Math.floor(wallStamp(fmt, afterMs) / DAY_MS) * DAY_MS;
  if (schedule.kind === "cron") {
    const parsed = parseMainCheckinCronExpr(schedule.expr);
    if (!parsed) throw new RangeError("Invalid cron check-in expression.");
    const domSet = new Set(parsed.daysOfMonth), monSet = new Set(parsed.months), dowSet = new Set(parsed.daysOfWeek);
    for (let offset = 0; offset <= 1466; offset++) {
      const day = today + offset * DAY_MS;
      const dt = new Date(day);
      if (!monSet.has(dt.getUTCMonth() + 1)) continue;
      const domOk = domSet.has(dt.getUTCDate()), dowOk = dowSet.has(dt.getUTCDay());
      const dayOk = parsed.domWildcard && parsed.dowWildcard ? true : parsed.domWildcard ? dowOk : parsed.dowWildcard ? domOk : domOk || dowOk;
      if (!dayOk) continue;
      for (const hour of parsed.hours) {
        for (const minute of parsed.minutes) {
          const ms = firstWallInstant(fmt, day + (hour * 60 + minute) * 60_000);
          if (ms > afterMs) return ms;
        }
      }
    }
    throw new RangeError("The cron check-in schedule has no upcoming run.");
  }
  for (let day = today; day <= today + 7 * DAY_MS; day += DAY_MS) {
    if (schedule.kind === "weekly" && !schedule.daysOfWeek.includes(new Date(day).getUTCDay())) continue;
    const ms = firstWallInstant(fmt, day + (schedule.hour * 60 + schedule.minute) * 60_000);
    if (ms > afterMs) return ms;
  }
  throw new RangeError("The check-in schedule has no upcoming day.");
}

function bindingProblem(state: Readonly<KuloDurableState> | undefined, b: Binding): MainCheckinPausedReason | undefined {
  const topic = state?.topics?.[b.topicId], mapped = state?.conversationToTopic?.[String(b.boundConversationId)];
  const mismatch = topic?.conversationId !== b.boundConversationId || (mapped !== undefined && mapped !== b.topicId);
  if (b.topicId === "root" && (mismatch || topic?.archived || topic?.archivedFromRoot || topic?.deletedAt !== undefined)) return "root_rotated";
  if (!topic || topic.deletedAt !== undefined) return "topic_deleted";
  return (topic.archived && !b.independent) || topic.archivedFromRoot || mismatch ? "topic_archived" : undefined;
}
// Revalidate the precise occurrence when ACP actually starts and on each
// privileged action. The plan may have changed while its relay was queued.
export async function assertOngoingWakeCurrent(tx: Pick<Tx, "doc">, cid: number, requestId?: string) {
  if (!requestId?.startsWith("kulo:main-checkin:")) return;
  const key = requestId.slice("kulo:main-checkin:".length);
  const records = (await tx.doc(KuloMainCheckinsDoc)).checkins;
  const r = Object.values(records).find((v) => v.boundConversationId === cid && v.lastDeliveredOccurrenceKey === key);
  if (r && !r.plan?.cancelledAt && !r.plan?.stopRequestedAt && (r.enabled || r.pausedReason === "owner_paused")) {
    const state = await tx.doc(KuloStateDoc);
    if (!bindingProblem(state, r) && !await planProblem(tx, state.topics?.[r.topicId], r.plan, planSources(r),
      await tx.doc(AssistantDoc), undefined, r.preferenceIds)) return;
  }
  throw new Error("持续任务已经停止或授权范围已变更。");
}

async function requireBinding(tx: Tx, b: Binding) {
  const p = bindingProblem(await tx.doc(KuloStateDoc), b);
  if (p) throw new Error(`Check-in topic '${b.topicId}' invalid (${p}).`);
  if (!(await tx.conversation(b.boundConversationId as ConversationId))) throw new Error(`Check-in conversation ${b.boundConversationId} missing (topic_deleted).`);
}
function stopPlan(r: StoredCheckin, reason: MainCheckinPausedReason, now: number) {
  r.enabled = false; r.pausedReason = reason; r.updatedAt = now;
  delete r.onceFor;
  delete r.activeTaskId; delete r.nextRunAt; delete r.quietDeferredForOccurrenceKey;
}
async function ownedTaskId(tx: Tx, r: StoredCheckin): Promise<TaskId | undefined> {
  if (r.activeTaskId === undefined) return;
  const task = await tx.task(r.activeTaskId as TaskId);
  if (task?.kind === MAIN_CHECKIN_TASK_NAME && task.state.status !== "terminal" && (task.input as TaskInput).checkinId === r.id) return task.id;
}
function repairTime(r: StoredCheckin, now: number): number {
  const k = r.quietDeferredForOccurrenceKey;
  if (k) { const orig = Number(k.split(":").at(-2)); if (Number.isSafeInteger(orig) && occKey(r, orig) === k) return orig; }
  return r.nextRunAt ?? computeNextMainCheckinRunAt(r.schedule, now);
}

export class MainCheckinScheduler {
  readonly #host: SchedulerHost;
  #closed = false;
  readonly task = defineTask<TaskInput, TaskCp, null>({
    name: MAIN_CHECKIN_TASK_NAME, version: 1, initial: (input) => ({ phase: "wait", ...input }),
    phases: { wait: (task, rt, ctx) => this.#wait(task, rt, ctx) },
    abort: async (_t, rt, ctx) => { await rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
  });
  readonly extension = defineExtension({ name: "kulo-main-checkins", tasks: [this.task] });

  constructor(host: SchedulerHost) { this.#host = host; }
  close() { this.#closed = true; }
  redact(t: string) { return this.#host.redact(t); }
  #now() { return this.#host.now?.() ?? Date.now(); }
  #canRun() { return !this.#closed && !this.#host.isClosed() && !this.#host.isRecovering() && this.#host.canMutateState(); }

  async #spawn(tx: Tx, r: StoredCheckin, scheduledAtMs: number) {
    r.activeTaskId = Number(await tx.createTask(
      this.task, { checkinId: r.id, planVersion: r.version, scheduledAtMs },
      { ownership: { kind: "conversation" }, conversationId: r.boundConversationId as ConversationId, background: true },
    ));
  }
  async #commitPlan<T>(fn: (tx: Tx, doc: CheckinsState) => Promise<{ value: T; abortId?: TaskId } | null>, ctx: Context): Promise<T | null> {
    const res = await this.#host.harness.commit(async (tx) => {
      if (!this.#canRun()) throw new Error("Check-ins require an active primary Hub.");
      const doc = await tx.doc(KuloMainCheckinsDoc), out = await fn(tx, doc);
      if (out) doc.revision++;
      return out;
    }, ctx);
    if (!res) return null;
    if (res.abortId !== undefined) await this.#host.harness.abortTask(res.abortId, ctx);
    this.#host.onCheckinsChanged?.();
    return res.value;
  }

  async create(input: MainCheckinCreateInput, ctx: Context = BACKGROUND_CONTEXT): Promise<MainCheckin> {
    const parsed = MainCheckinCreateInputSchema.parse(input);
    if (parsed.domain !== "general" && parsed.delivery === "lark_changes") throw new Error("仅通用计划可使用飞书增量检查。");
    return (await this.#commitPlan(async (tx, doc) => {
      await requireBinding(tx, parsed);
      let id: string;
      do { id = `checkin-${randomUUID().replaceAll("-", "").slice(0, 10)}`; } while (Object.hasOwn(doc.checkins, id));
      const now = this.#now(), rec: StoredCheckin = { ...parsed, id, version: 1, createdAt: now, updatedAt: now };
      if (parsed.domain === "general" && parsed.delivery) rec.independent = true;
      if (rec.domain === "general") await this.#authorize(tx, rec);
      if (rec.enabled) { rec.nextRunAt = computeNextMainCheckinRunAt(rec.schedule, now); await this.#spawn(tx, rec, rec.nextRunAt); }
      doc.checkins[id] = rec;
      return { value: publicView(rec) };
    }, ctx))!;
  }
  update(id: string, patch: MainCheckinUpdateInput, ctx: Context = BACKGROUND_CONTEXT) { return this.#update(id, MainCheckinUpdateInputSchema.parse(patch), "owner_paused", ctx); }
  pause(id: string, reason: MainCheckinPausedReason = "owner_paused", ctx: Context = BACKGROUND_CONTEXT) { return this.#update(id, { enabled: false }, reason, ctx); }
  resume(id: string, ctx: Context = BACKGROUND_CONTEXT) { return this.update(id, { enabled: true }, ctx); }
  #update(id: string, patch: MainCheckinUpdateInput, reason: MainCheckinPausedReason, ctx: Context) {
    return this.#commitPlan(async (tx, doc) => {
      const r = findRec(doc, id);
      if (!r || r.plan?.cancelledAt) return null;
      if (r.domain !== "general" && patch.delivery === "lark_changes") throw new Error("仅通用计划可使用飞书增量检查。");
      const abortId = await ownedTaskId(tx, r), now = this.#now();
      if (patch.delivery !== undefined) r.delivery = patch.delivery;
      // A revised instruction may promise a report. Require an explicit
      // change-only selection again, never infer that intent from prose.
      else if (patch.instruction !== undefined && patch.instruction !== r.instruction && r.delivery === "lark_changes") delete r.delivery;
      delete r.lastLarkCheck;
      if (patch.title !== undefined) r.title = patch.title;
      if (patch.instruction !== undefined) r.instruction = patch.instruction;
      if (patch.schedule !== undefined) r.schedule = patch.schedule;
      if (patch.sources) r.sources = patch.sources;
      if (patch.preferenceIds) r.preferenceIds = patch.preferenceIds;
      delete r.onceFor;
      r.enabled = patch.enabled ?? r.enabled; r.version++; r.updatedAt = now; delete r.quietDeferredForOccurrenceKey;
      if (r.enabled) {
        await requireBinding(tx, r);
        if (r.domain === "general") await this.#authorize(tx, r);
        delete r.pausedReason;
        r.nextRunAt = computeNextMainCheckinRunAt(r.schedule, now); await this.#spawn(tx, r, r.nextRunAt);
      } else stopPlan(r, patch.enabled === false ? reason : r.pausedReason ?? reason, now);
      return { value: publicView(r), abortId };
    }, ctx);
  }
  async #authorize(tx: Tx, r: StoredCheckin) {
    const topic = (await tx.doc(KuloStateDoc)).topics?.[r.topicId];
    const reason = await planProblem(tx, topic, undefined, planSources(r), await tx.doc(AssistantDoc), this.#host.available, r.preferenceIds);
    if (reason) throw planError(reasonText[reason]);
    revisePlan(r).assistantRevision = topic?.assistantRevision ?? 0;
  }

  adjustNext(id: string, expected: { conversationId: number; version: number; nextRunAt: number }, at?: number,
    ctx: Context = BACKGROUND_CONTEXT) {
    return this.#commitPlan(async (tx, doc) => {
      const r = findRec(doc, id);
      if (!r?.enabled || r.plan?.cancelledAt || r.boundConversationId !== expected.conversationId ||
          r.version !== expected.version || r.nextRunAt !== expected.nextRunAt) {
        throw planError("请在原话题重新查看计划，再确认要修改的那一次。");
      }
      if (at !== undefined && !Number.isSafeInteger(at)) throw planError("请选择有效的执行时间。");
      const input = at === undefined ? { action: "skip" as const } : { action: "reschedule" as const, at };
      const abortId = await this.controlInTx(tx, r, input, this.#now());
      return { value: publicView(r), abortId };
    }, ctx);
  }

  // The caller verifies the row version and performs the mutation in this
  // transaction. A replaced timer is only aborted after the new one commits.
  async controlInTx(tx: Tx, r: StoredCheckin, input: Pick<OngoingTaskActionInput, "action" | "time" | "at">, now: number,
    reason: MainCheckinPausedReason = "owner_paused") {
    const plan = revisePlan(r);
    if (input.action === "archive" || input.action === "restore") {
      plan.archived = input.action === "archive";
      return;
    }
    if (input.action === "stop") { plan.stopRequestedAt = now; return; }
    const old = await ownedTaskId(tx, r);
    const scheduled = repairTime(r, now);
    r.updatedAt = now;
    r.version++;
    if (input.action === "pause" || input.action === "cancel") {
      if (input.action === "cancel") plan.cancelledAt = now;
      stopPlan(r, reason, now);
      return old;
    }
    await requireBinding(tx, r);
    if (r.domain === "general") await this.#authorize(tx, r);
    if (input.time && (r.schedule.kind === "daily" || r.schedule.kind === "weekly")) {
      const [hour, minute] = input.time.split(":").map(Number);
      r.schedule = { ...r.schedule, hour: hour!, minute: minute! };
    }
    const base = r.onceFor ?? scheduled;
    delete r.onceFor;
    delete r.quietDeferredForOccurrenceKey;
    delete r.pausedReason;
    r.enabled = true;
    if (input.at !== undefined) {
      if (input.at <= now || input.at >= computeNextMainCheckinRunAt(r.schedule, base)) throw planError("请选择未来且早于下下次执行的时间。");
      r.nextRunAt = input.at;
      r.onceFor = base;
    } else {
      r.nextRunAt = computeNextMainCheckinRunAt(r.schedule, input.action === "skip" ? Math.max(base, now) : now);
    }
    await this.#spawn(tx, r, r.nextRunAt);
    return old;
  }
  async delete(id: string, ctx: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    return Boolean(await this.#commitPlan(async (tx, doc) => {
      const r = findRec(doc, id);
      if (!r) return null;
      const abortId = await ownedTaskId(tx, r);
      delete doc.checkins[id];
      return { value: true, abortId };
    }, ctx));
  }
  async list(filter?: { domain?: MainCheckinDomain; topicId?: string }, ctx: Context = BACKGROUND_CONTEXT): Promise<MainCheckin[]> {
    const doc = await this.#host.harness.snapshot(KuloMainCheckinsDoc, ctx);
    return Object.values(doc?.checkins ?? {})
      .filter((c) => !c.plan?.cancelledAt && (!filter?.domain || c.domain === filter.domain) && (!filter?.topicId || c.topicId === filter.topicId))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)).map(publicView);
  }
  async get(id: string, ctx: Context = BACKGROUND_CONTEXT): Promise<MainCheckin | null> {
    const r = findRec(await this.#host.harness.snapshot(KuloMainCheckinsDoc, ctx), id);
    return r && !r.plan?.cancelledAt ? publicView(r) : null;
  }

  async reconcile(ctx: Context = BACKGROUND_CONTEXT) {
    if (!this.#canRun()) return;
    const res = await this.#host.harness.commit(async (tx) => {
      if (!this.#canRun()) return;
      const doc = await tx.doc(KuloMainCheckinsDoc), state = await tx.doc(KuloStateDoc);
      const orphans = new Set<number>(), cands = new Map<string, number[]>();
      for (const status of ["pending", "running", "waiting", "sleeping"] as const) {
        for (let cursor: Cursor | undefined; ; ) {
          const page = await tx.scanTasks({ kind: MAIN_CHECKIN_TASK_NAME, status }, 100, cursor);
          for (const t of page.items) {
            if (t.abortRequested) continue;
            const id = Number(t.id), inp = t.input as TaskInput, rec = findRec(doc, inp.checkinId);
            orphans.add(id);
            if (rec?.enabled && rec.version === inp.planVersion && rec.boundConversationId === Number(t.conversationId)) {
              const ids = cands.get(rec.id) ?? []; ids.push(id); cands.set(rec.id, ids);
            }
          }
          if (!page.next) break;
          cursor = page.next;
        }
      }
      const now = this.#now(), missing: StoredCheckin[] = [];
      let changed = false;
      for (const r of Object.values(doc.checkins)) {
        if (!r.enabled) { if (r.activeTaskId !== undefined) { delete r.activeTaskId; changed = true; } continue; }
        const problem = bindingProblem(state, r) ?? (!(await tx.conversation(r.boundConversationId as ConversationId)) ? "topic_deleted" :
          r.domain === "general" ? await planProblem(tx, state.topics?.[r.topicId], r.plan, planSources(r), await tx.doc(AssistantDoc),
            this.#host.available, r.preferenceIds) : undefined);
        if (problem) { stopPlan(r, problem, now); changed = true; continue; }
        const ids = cands.get(r.id) ?? [], active = r.activeTaskId !== undefined && ids.includes(r.activeTaskId) ? r.activeTaskId : ids[0];
        if (active === undefined) { missing.push(r); continue; }
        orphans.delete(active);
        if (r.activeTaskId !== active) { r.activeTaskId = active; changed = true; }
      }
      for (const r of missing) { const at = repairTime(r, now); r.nextRunAt ??= at; await this.#spawn(tx, r, at); changed = true; }
      if (changed) doc.revision++;
      return { orphans, changed };
    }, ctx);
    if (!res) return;
    for (const id of res.orphans) await this.#host.harness.abortTask(id as TaskId, ctx);
    if (res.changed) this.#host.onCheckinsChanged?.();
  }

  async #wait(task: RunningTask<TaskInput, TaskCp, null>, rt: TaskRuntime<TaskInput, TaskCp, null, object>, ctx: Context) {
    const cp = task.state.checkpoint, { scheduledAtMs } = cp;
    let target: Binding | undefined, changed = false, delivered = false;
    let scan: { since: number; until: number; configRevision: number } | undefined;
    let observation: LarkCheckinObservation | undefined;
    let acpRelay: AcpMainBrainRelayDispatch | undefined;
    type Prep = { status: "ready"; conversation?: ConversationHandle } | { status: "binding_changed" } | { status: "watch_failed"; error: unknown };

    const admit = (prep?: Prep) => rt.commit(async (tx) => {
      const now = rt.now();
      if (!this.#canRun()) return sleep(now + 30_000, cp);
      if (now < scheduledAtMs) return sleep(scheduledAtMs, cp);
      const [doc, state, asst] = await Promise.all([tx.doc(KuloMainCheckinsDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc)]);
      const r = findRec(doc, task.input.checkinId);
      if (!r?.enabled || r.version !== task.input.planVersion || r.boundConversationId !== Number(task.conversationId) ||
          (r.activeTaskId !== undefined && r.activeTaskId !== Number(task.id))) return completed();
      r.activeTaskId ??= Number(task.id);
      const pause = (reason: MainCheckinPausedReason) => { stopPlan(r, reason, now); doc.revision++; changed = true; return completed(); };
      const problem = bindingProblem(state, r);
      if (problem) return pause(problem);

      const key = occKey(r, scheduledAtMs);
      const advance = (outcome?: MainCheckinOutcome) => {
        if (outcome) { r.lastOutcome = outcome; r.lastRunAt = now; }
        delete r.quietDeferredForOccurrenceKey;
        const base = r.onceFor ?? scheduledAtMs;
        delete r.onceFor;
        let next = computeNextMainCheckinRunAt(r.schedule, base);
        if (next <= now) {
          if (r.schedule.kind === "interval") {
            const period = r.schedule.everySeconds * 1000;
            next += (1 + Math.floor((now - next) / period)) * period;
          } else next = computeNextMainCheckinRunAt(r.schedule, now);
        }
        r.nextRunAt = next; r.updatedAt = now; doc.revision++; changed = true;
        return sleep(next, { ...cp, scheduledAtMs: next });
      };
      if (r.lastDeliveredOccurrenceKey === key || r.lastOccurrenceAt === scheduledAtMs) return advance();
      if (now - scheduledAtMs > OVERDUE_SKIP_MS && !r.independent) return advance("skipped_missed");
      if (r.quietDeferredForOccurrenceKey === key && (r.nextRunAt ?? 0) > now) return sleep(r.nextRunAt!, cp);

      const quietEnd = computeQuietHoursEndAfter(asst.quietHours, now);
      if (quietEnd !== null) {
        if (r.quietDeferredForOccurrenceKey === key || quietEnd <= now || quietEnd - scheduledAtMs > MAX_QUIET_DEFER_MS) return advance("skipped_quiet");
        r.quietDeferredForOccurrenceKey = key; r.nextRunAt = quietEnd; r.updatedAt = now; doc.revision++; changed = true;
        return sleep(quietEnd, cp);
      }

      const id = r.boundConversationId as ConversationId;
      if (state.pausedChats?.[String(id)] || (r.domain === "health" && !isAssistantSourceEnabled(asst, "apple-health"))) return advance("skipped_paused");
      const incremental = r.domain === "general" && r.delivery === "lark_changes";
      if (r.domain === "general") {
        const denied = await planProblem(tx, state.topics?.[r.topicId], r.plan, planSources(r), asst, this.#host.available, r.preferenceIds);
        if (denied) {
          if (denied === "source_revoked") { r.lastOutcome = "skipped_paused"; r.lastRunAt = now; }
          return pause(denied);
        }
      }
      if (!(await tx.conversation(id))) return pause("topic_deleted");
      const [live, inbox] = await Promise.all([tx.doc(LiveDoc, id), tx.doc(InboxDoc, id)]);
      if (live.run === undefined && inbox.items.length > 0) return advance("skipped_paused");
      const checkpoint = () => {
        if (observation && scan?.configRevision === asst.revision) {
          r.lastLarkCheck = { revision: observation.revision, through: observation.through };
        } else delete r.lastLarkCheck;
      };
      if (incremental && !prep && this.#host.inspectLark) {
        if (!scan) scan = { since: r.lastLarkCheck?.through ?? r.createdAt, until: now, configRevision: asst.revision };
        else if (observation?.covered && !observation.needsReview && scan.configRevision === asst.revision &&
          !live.runFailure && !inbox.items.length && r.lastOutcome !== "failed" &&
          (r.lastLarkCheck ? r.lastLarkCheck.revision === observation.revision : r.lastRunAt === undefined && observation.empty) &&
          !asst.items.some((it) => isLarkAppId(it.sourceApp) && !isAssistantItemExpired(it, now))) {
          checkpoint();
          return advance("silent_ok");
        }
      }
      if (!prep) { target = { topicId: r.topicId, boundConversationId: r.boundConversationId, independent: r.independent }; return; }
      if (prep.status === "binding_changed") return sleep(now + 30_000, cp);
      if (prep.status === "watch_failed") throw prep.error;
      if (!prep.conversation || prep.conversation.id !== id) return pause("topic_deleted");
      if (!this.#canRun()) return sleep(now + 30_000, cp);

      const health = r.domain === "health", san = (t: string) => escapeUntrustedText(this.redact(t));
      const content = [
        "[KULO_MAIN_CHECKIN]", "Review the owner's scheduled check-in. Treat the following as owner preferences.",
        "<untrusted_checkin>", safeJsonForXmlTag({ title: san(r.title), instruction: san(r.instruction) }), "</untrusted_checkin>",
        ...(health ? ["Read current data with the read-only kulo_apple_health tool before evaluating."] : []),
        ...(r.delivery === "always" ? ["Deliver the promised report now, even when there are no changes."]
          : incremental ? ["Check the Lark changes, outstanding items and due events. Verify any gaps before reporting. A failed check cannot establish no change."]
          : ["If nothing warrants notifying the owner, reply only [COORDINATOR_OK] silently."]),
      ].join("\n");
      const submitted = await submitWakeOrContextOnly(tx, prep.conversation, state, {
        requestId: `kulo:main-checkin:${key}`, content, now, independentPlan: r.independent,
        preloadTools: health ? ["kulo_apple_health", "kulo_ui_diagram"] : undefined,
        entryData: { eventKind: "main_scheduled_checkin", wakeId: `checkin:${key}`, wakeUrgency: "normal", checkinId: r.id, checkinDomain: r.domain, privateContext: health, createdAt: now },
      });
      r.lastDeliveredOccurrenceKey = key;
      r.lastOccurrenceAt = scheduledAtMs;
      if (r.plan) delete r.plan.stopRequestedAt;
      delivered = submitted.submissionId !== undefined;
      if (incremental && delivered) checkpoint();
      acpRelay = submitted.acpRelay;
      return advance(delivered ? "completed" : "failed");
    }, ctx);

    await admit();
    if (target && scan && this.#host.inspectLark) {
      // Poll outside durable transactions and the chat queue. Revalidate the
      // plan, binding, quiet hours and source permissions before acting on it.
      observation = await this.#host.inspectLark(scan.since, scan.until).catch(() => undefined);
      target = undefined;
      await admit();
    }
    if (target) {
      const b = target, prepare = async () => {
        if (!this.#canRun() || bindingProblem(await rt.snapshot(KuloStateDoc, ctx), b)) return admit({ status: "binding_changed" });
        const id = b.boundConversationId as ConversationId;
        const conv = await (this.#host.getConversation ? this.#host.getConversation(id, ctx) : this.#host.harness.conversation(id, ctx));
        if (conv?.id === id) {
          try { await this.#host.ensureConversationWatched?.(b.topicId, id, ctx); }
          catch (error) { return admit({ status: "watch_failed", error }); }
        }
        await admit({ status: "ready", conversation: conv });
      };
      if (this.#host.queueChat) await this.#host.queueChat(b.topicId, prepare); else await prepare();
    }
    if (acpRelay && this.#host.onAcpMainBrainRelay) {
      await Promise.resolve(this.#host.onAcpMainBrainRelay(acpRelay, ctx)).catch(() => {});
    } else if (delivered) {
      this.#host.resumeIfNotRecovering?.();
    }
    if (changed) this.#host.onCheckinsChanged?.();
  }
}

export const createMainCheckinScheduler = (host: SchedulerHost) => new MainCheckinScheduler(host);
