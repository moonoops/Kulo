import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineExtension, defineTask, InboxDoc, LiveDoc,
  type ConversationHandle, type ConversationId, type Cursor, type Harness,
  type RunningTask, type TaskId, type TaskRuntime, type Tx,
} from "@earendil-works/pi-durable";
import {
  buildMainCheckinOccurrenceKey, defaultQuietHours, escapeUntrustedText, isAssistantItemExpired, MainCheckinCreateInputSchema,
  MainCheckinSchema, MainCheckinUpdateInputSchema, safeJsonForXmlTag,
  type MainCheckin, type MainCheckinCreateInput, type MainCheckinDomain, type MainCheckinOutcome,
  type MainCheckinPausedReason, type MainCheckinUpdateInput,
  type OngoingTaskActionInput,
} from "@kulo/protocol";
import { submitWakeOrContextOnly } from "./assistant-proactive.js";
import { AssistantDoc, isAssistantSourceEnabled, isLarkAppId } from "./assistant-state.js";
import type { AcpMainBrainRelayDispatch } from "./chat-control.js";
import type { LarkCheckinObservation } from "./connectors/lark-connector.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { planError, planProblem, planSources, planVersion, reasonText, revisePlan, type PlanAuthority } from "./ongoing-plan.js";
import { OngoingPauseTimer } from "./ongoing-pause.js";
import {
  checkinResumeAt, computeNextMainCheckinRunAt, followingOccurrence, KuloMainCheckinsDoc,
  type Binding, type CheckinsState, type StoredCheckin, type TaskCp, type TaskInput,
} from "./recurring-calendar.js";
import {
  approvedCheckinId, parseApprovedRecurringPlan, requireApproval,
  type ApprovedBindings, type ApprovedRecurringPlan, type RecurringHost,
} from "./recurring-plan.js";
import {
  canControlScheduleTarget, canInspectScheduleTarget, detectAutomaticTurnFromDescendingEntries,
  isAutomaticScheduleTurnEntry, resolveScheduleCallerFromState, scheduleAuthorityDenied, type ScheduleCaller,
} from "./schedule-authority.js";
import { controlApproved, executeApproved } from "./recurring-run.js";
import { alarmSkipOutcome, checkinSlot, confirmScheduleInTx, isTimedReminder, scheduleWarning } from "./schedule-quiet.js";

export { computeNextMainCheckinRunAt, KuloMainCheckinsDoc, type StoredCheckin };
export const MAIN_CHECKIN_TASK_NAME = "kulo.main_checkin";
const OVERDUE_SKIP_MS = 2 * 3_600_000;

export interface SchedulerHost {
  recurring?: RecurringHost;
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
const publicView = ({ activeTaskId: _a, lastDeliveredOccurrenceKey: _l, lastLarkCheck: _c,
  plan: _p, independent: _i, onceFor: _f, lastOccurrenceAt: _o, work: _w, ...v }: StoredCheckin, quietWarning?: string) =>
  MainCheckinSchema.parse(quietWarning ? { ...v, quietWarning } : v);
const occKey = (r: StoredCheckin, at: number) =>
  buildMainCheckinOccurrenceKey({ checkinId: r.id, planVersion: r.version, scheduledAtMs: at, boundConversationId: r.boundConversationId });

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
  delete r.activeTaskId; delete r.nextRunAt;
}
async function ownedTaskId(tx: Tx, r: StoredCheckin): Promise<TaskId | undefined> {
  if (r.activeTaskId === undefined) return;
  const task = await tx.task(r.activeTaskId as TaskId);
  if (task?.kind === MAIN_CHECKIN_TASK_NAME && task.state.status !== "terminal" && (task.input as TaskInput).checkinId === r.id) return task.id;
}
function repairTime(r: StoredCheckin, now: number): number {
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
  readonly pauses = new OngoingPauseTimer(() => this.#canRun(), () => this.#host.recurring?.lark);
  readonly extension = defineExtension({ name: "kulo-main-checkins", tasks: [this.task, this.pauses.task] });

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

  async resolveScheduleTurn(
    turn: { conversationId: number; topicId?: string; inputEntryIds?: readonly number[]; relayRequestId?: string },
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<{ caller: ScheduleCaller; state: Readonly<KuloDurableState> | undefined }> {
    const caller = await this.#host.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc);
      let isAuto = Boolean(turn.relayRequestId);
      if (!isAuto) {
        const cid = turn.conversationId as ConversationId;
        const conv = await tx.conversation(cid);
        if (!conv) {
          isAuto = true;
        } else if (turn.inputEntryIds?.length) {
          const minEntryId = Math.min(...turn.inputEntryIds) as never;
          const maxEntryId = Math.max(...turn.inputEntryIds) as never;
          const page = await tx.scanEntries({ conversationId: cid, minEntryId, maxEntryId }, 64);
          const wanted = new Set(turn.inputEntryIds);
          const matched = page.items.filter((e) => wanted.has(Number(e.id)));
          isAuto = matched.length === 0 || matched.some(isAutomaticScheduleTurnEntry);
        } else {
          const page = await tx.scanEntries({ conversationId: cid, order: "descending" }, 80);
          isAuto = detectAutomaticTurnFromDescendingEntries(page.items);
        }
      }
      return resolveScheduleCallerFromState(state, {
        conversationId: turn.conversationId,
        topicId: turn.topicId,
        isAutomaticTurn: isAuto,
      });
    }, ctx);
    const state = await this.#host.harness.snapshot(KuloStateDoc, ctx);
    return { state, caller };
  }

  async runWhenActive(fn: (harness: Harness, ctx: Context) => Promise<void>, ctx: Context = BACKGROUND_CONTEXT): Promise<void> {
    if (!this.#canRun()) return;
    await fn(this.#host.harness, ctx);
  }

  async create(input: MainCheckinCreateInput, ctx: Context = BACKGROUND_CONTEXT, caller?: Readonly<ScheduleCaller>): Promise<MainCheckin> {
    const parsed = MainCheckinCreateInputSchema.parse(input);
    if (parsed.domain !== "general" && parsed.delivery === "lark_changes") throw new Error("仅通用计划可使用飞书增量检查。");
    return (await this.#commitPlan(async (tx, doc) => {
      if (caller) {
        const st = await tx.doc(KuloStateDoc);
        if (!canControlScheduleTarget(st, caller, { topicId: parsed.topicId })) throw scheduleAuthorityDenied();
      }
      await requireBinding(tx, parsed);
      let id: string;
      do { id = `checkin-${randomUUID().replaceAll("-", "").slice(0, 10)}`; } while (Object.hasOwn(doc.checkins, id));
      const now = this.#now(), rec: StoredCheckin = { ...parsed, id, version: 1, createdAt: now, updatedAt: now };
      if (parsed.domain === "general" && parsed.delivery) rec.independent = true;
      if (rec.domain === "general") await this.#authorize(tx, rec);
      if (rec.enabled) rec.nextRunAt = computeNextMainCheckinRunAt(rec.schedule, now);
      const warning = await confirmScheduleInTx(tx, checkinSlot(rec));
      if (rec.nextRunAt) await this.#spawn(tx, rec, rec.nextRunAt);
      doc.checkins[id] = rec;
      return { value: publicView(rec, warning) };
    }, ctx))!;
  }

  async createApproved(
    input: ApprovedRecurringPlan, expected?: ApprovedBindings,
    ctx: Context = BACKGROUND_CONTEXT, verifyInTx?: (tx: Tx) => Promise<void>,
  ) {
    const p = parseApprovedRecurringPlan(input), id = approvedCheckinId(p.requestId);
    const host = this.#host.recurring;
    const duplicate = (doc: Readonly<CheckinsState>) => {
      const existing = findRec(doc, id);
      if (!existing) return false;
      if (!existing.work || planVersion(existing.work.request) !== planVersion(p)) throw planError("原申请已使用，请重新确认变更。");
      return true;
    };
    // Account lookup may run a CLI. Keep it outside the transaction, then
    // re-check both the origin and the exact grants at admission.
    const grants = await this.#host.harness.commit(async tx => {
      if (!this.#canRun()) throw planError("当前主机暂时不能创建计划。");
      if (duplicate(await tx.doc(KuloMainCheckinsDoc))) return;
      if (verifyInTx) await verifyInTx(tx);
      await requireBinding(tx, p);
      return requireApproval(tx, host, p, this.#now());
    }, ctx);
    if (!grants) return id;
    if (expected && (expected.grants.length !== grants.length || grants.some((grant, i) => grant !== expected.grants[i]))) {
      throw planError("批准的成员或连接已改变，请重新核对计划。");
    }
    const account = p.source || p.target ? await host!.lark!.recurringAccount(p.profile) : undefined;
    if (expected && expected.account !== account?.fingerprint) throw planError("批准的飞书账号或权限已改变。");
    await this.#commitPlan(async (tx, doc) => {
      if (duplicate(doc)) return null;
      if (verifyInTx) await verifyInTx(tx);
      const now = this.#now(), firstAt = computeNextMainCheckinRunAt(p.schedule, now);
      if (firstAt <= now || p.expiresAt !== undefined && p.expiresAt <= firstAt) throw planError("请选择授权期内的未来执行时间。");
      const handoffGrant = p.source ? await host?.handoffGrant?.(tx) : undefined;
      if (expected && expected.handoffGrant !== handoffGrant) throw planError("Kulo 的材料交接授权已改变。");
      const work = { request: p, grants, firstAt, ...(account ? { account } : {}), ...(handoffGrant ? { handoffGrant } : {}) };
      await requireBinding(tx, p);
      const current = await requireApproval(tx, host, p, now, { work, originalAt: firstAt });
      if (grants.some((grant, i) => current[i] !== grant)) {
        throw planError("计划成员的授权已改变。");
      }
      const rec: StoredCheckin = {
        id, domain: "general", version: 1, enabled: true, title: p.title, instruction: p.title,
        boundConversationId: p.boundConversationId, topicId: p.topicId,
        schedule: { ...p.schedule }, createdAt: now, updatedAt: now, nextRunAt: firstAt,
        plan: { revision: 1 }, work,
      };
      if (account) rec.sources = ["lark"];
      await confirmScheduleInTx(tx, checkinSlot(rec));
      await this.#spawn(tx, rec, firstAt);
      doc.checkins[id] = rec;
      return { value: id };
    }, ctx);
    return id;
  }
  update(id: string, patch: MainCheckinUpdateInput, ctx: Context = BACKGROUND_CONTEXT, caller?: Readonly<ScheduleCaller>) {
    return this.#update(id, MainCheckinUpdateInputSchema.parse(patch), "owner_paused", ctx, caller);
  }
  pause(id: string, reason: MainCheckinPausedReason = "owner_paused", ctx: Context = BACKGROUND_CONTEXT, caller?: Readonly<ScheduleCaller>) {
    return this.#update(id, { enabled: false }, reason, ctx, caller);
  }
  resume(id: string, ctx: Context = BACKGROUND_CONTEXT, caller?: Readonly<ScheduleCaller>) {
    return this.update(id, { enabled: true }, ctx, caller);
  }
  #update(id: string, patch: MainCheckinUpdateInput, reason: MainCheckinPausedReason, ctx: Context, caller?: Readonly<ScheduleCaller>) {
    return this.#commitPlan(async (tx, doc) => {
      const r = findRec(doc, id);
      if (!r || r.work || r.plan?.cancelledAt) return null;
      if (caller && !canControlScheduleTarget(await tx.doc(KuloStateDoc), caller, { topicId: r.topicId })) {
        throw scheduleAuthorityDenied();
      }
      if (r.plan?.pausedUntil) revisePlan(r);
      if (r.plan && patch.schedule) delete r.plan.pausedSlot;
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
      r.enabled = patch.enabled ?? r.enabled; r.version++; r.updatedAt = now;
      if (r.enabled) {
        await requireBinding(tx, r);
        if (r.domain === "general") await this.#authorize(tx, r);
        delete r.pausedReason;
        r.nextRunAt = checkinResumeAt(r, now)!;
        if (r.plan?.pausedSlot) {
          if (r.plan.pausedSlot.at === r.nextRunAt) r.onceFor = r.plan.pausedSlot.originalAt;
          delete r.plan.pausedSlot;
        }
        const warning = await confirmScheduleInTx(tx, checkinSlot(r));
        await this.#spawn(tx, r, r.nextRunAt);
        return { value: publicView(r, warning), abortId };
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
    ctx: Context = BACKGROUND_CONTEXT, caller?: Readonly<ScheduleCaller>) {
    return this.#commitPlan(async (tx, doc) => {
      const r = findRec(doc, id);
      if (r && caller && !canControlScheduleTarget(await tx.doc(KuloStateDoc), caller, { topicId: r.topicId })) {
        throw scheduleAuthorityDenied();
      }
      if (!r?.enabled || r.work || r.plan?.cancelledAt || r.boundConversationId !== expected.conversationId ||
          r.version !== expected.version || r.nextRunAt !== expected.nextRunAt) {
        throw planError("请在原话题重新查看计划，再确认要修改的那一次。");
      }
      if (at !== undefined && !Number.isSafeInteger(at)) throw planError("请选择有效的执行时间。");
      const input = at === undefined ? { action: "skip" as const } : { action: "reschedule" as const, at };
      const qh = (await tx.doc(AssistantDoc)).quietHours;
      const abortId = await this.controlInTx(tx, r, input, this.#now());
      return { value: publicView(r, scheduleWarning(qh, checkinSlot(r))), abortId };
    }, ctx);
  }

  // The caller verifies the row version and performs the mutation in this
  // transaction. A replaced timer is only aborted after the new one commits.
  async controlInTx(tx: Tx, r: StoredCheckin, input: Pick<OngoingTaskActionInput, "action" | "time" | "at">, now: number,
    reason: MainCheckinPausedReason = "owner_paused") {
    if (r.work) {
      const old = await ownedTaskId(tx, r);
      const changed = await controlApproved(tx, this.#host.recurring, r, input, now, reason);
      if (!changed) return;
      if (r.enabled && r.nextRunAt) {
        if (input.action === "resume" || input.action === "reschedule") await confirmScheduleInTx(tx, checkinSlot(r));
        await this.#spawn(tx, r, r.nextRunAt);
      }
      return old;
    }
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
      else if (r.nextRunAt && r.onceFor) plan.pausedSlot = { at: r.nextRunAt, originalAt: r.onceFor };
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
    delete r.pausedReason;
    r.enabled = true;
    if (input.at !== undefined) {
      if (input.at <= now || input.at >= computeNextMainCheckinRunAt(r.schedule, base)) throw planError("请选择未来且早于下下次执行的时间。");
      r.nextRunAt = input.at;
      r.onceFor = base;
    } else if (input.action === "resume" && plan.pausedSlot) {
      r.nextRunAt = checkinResumeAt(r, now)!;
      if (r.nextRunAt === plan.pausedSlot.at) r.onceFor = plan.pausedSlot.originalAt;
    } else {
      r.nextRunAt = computeNextMainCheckinRunAt(r.schedule, input.action === "skip" ? Math.max(base, now) : now);
    }
    delete plan.pausedSlot;
    if (input.action === "resume" || input.action === "reschedule") await confirmScheduleInTx(tx, checkinSlot(r));
    await this.#spawn(tx, r, r.nextRunAt);
    return old;
  }
  async delete(id: string, ctx: Context = BACKGROUND_CONTEXT, caller?: Readonly<ScheduleCaller>): Promise<boolean> {
    return Boolean(await this.#commitPlan(async (tx, doc) => {
      const r = findRec(doc, id);
      if (!r || r.work) return null;
      if (caller && !canControlScheduleTarget(await tx.doc(KuloStateDoc), caller, { topicId: r.topicId })) {
        throw scheduleAuthorityDenied();
      }
      const abortId = await ownedTaskId(tx, r);
      delete doc.checkins[id];
      return { value: true, abortId };
    }, ctx));
  }
  async list(
    filter?: { domain?: MainCheckinDomain; topicId?: string },
    ctx: Context = BACKGROUND_CONTEXT,
    caller?: Readonly<ScheduleCaller>,
  ): Promise<MainCheckin[]> {
    const [doc, state, assistant] = await Promise.all([
      this.#host.harness.snapshot(KuloMainCheckinsDoc, ctx),
      caller ? this.#host.harness.snapshot(KuloStateDoc, ctx) : Promise.resolve(undefined),
      this.#host.harness.snapshot(AssistantDoc, ctx),
    ]);
    return Object.values(doc?.checkins ?? {})
      .filter((c) => !c.work && !c.plan?.cancelledAt
        && (!filter?.domain || c.domain === filter.domain)
        && (!filter?.topicId || c.topicId === filter.topicId)
        && (!caller || canInspectScheduleTarget(state, caller, { topicId: c.topicId })))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .map((c) => {
        const view = publicView(c, scheduleWarning(assistant?.quietHours, checkinSlot(c)));
        return caller && !caller.isManagement && c.topicId !== caller.topicId ? { ...view, instruction: "" } : view;
      });
  }
  async get(id: string, ctx: Context = BACKGROUND_CONTEXT): Promise<MainCheckin | null> {
    const r = findRec(await this.#host.harness.snapshot(KuloMainCheckinsDoc, ctx), id);
    if (!r || r.work || r.plan?.cancelledAt) return null;
    return publicView(r, scheduleWarning((await this.#host.harness.snapshot(AssistantDoc, ctx))?.quietHours, checkinSlot(r)));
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
          r.domain === "general" && !r.work ? await planProblem(tx, state.topics?.[r.topicId], r.plan, planSources(r), await tx.doc(AssistantDoc),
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
    let target: Binding | undefined, changed = false, delivered = false, approved = false;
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
      if (r.work) { approved = true; return; }
      const pause = (reason: MainCheckinPausedReason) => { stopPlan(r, reason, now); doc.revision++; changed = true; return completed(); };
      const problem = bindingProblem(state, r);
      if (problem) return pause(problem);

      const key = occKey(r, scheduledAtMs);
      const advance = (outcome?: MainCheckinOutcome) => {
        if (outcome) { r.lastOutcome = outcome; r.lastRunAt = now; }
        const base = r.onceFor ?? scheduledAtMs;
        delete r.onceFor;
        const next = followingOccurrence(r.schedule, base, now)!;
        r.nextRunAt = next; r.updatedAt = now; doc.revision++; changed = true;
        return sleep(next, { ...cp, scheduledAtMs: next });
      };
      if (r.lastDeliveredOccurrenceKey === key || r.lastOccurrenceAt === scheduledAtMs) return advance();
      if (now - scheduledAtMs > OVERDUE_SKIP_MS && !r.independent) return advance("skipped_missed");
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

      const timed = isTimedReminder(r), qh = asst.quietHours ?? defaultQuietHours();
      // A missed alarm is no longer a timely reminder. Never re-arm it at
      // quiet end. Smart requests still pass through the notification gate.
      const skip = timed && alarmSkipOutcome(qh, scheduledAtMs, now);
      if (skip) return advance(skip);
      // Background checks continue on schedule. Gate their user-facing delivery separately.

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
    if (approved) return executeApproved(task, rt, ctx, this.#host, () => this.#canRun());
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
