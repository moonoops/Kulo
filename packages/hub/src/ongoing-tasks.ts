import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId, type Harness, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { OngoingPauseUntilSchema, OngoingTaskActionInputSchema, type MainCheckinPausedReason, type OngoingTaskActionInput, type TicketRecord } from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { KuloMainCheckinsDoc, type MainCheckinScheduler } from "./main-checkin-scheduler.js";
import { planError, planSources, reasonText, revisePlan, revocationReason, watchSources, type PlanRevoke } from "./ongoing-plan.js";
import { taskRows, type RunRef, type TaskListHost, type TaskRow } from "./ongoing-task-list.js";
import { pauseControl, pauseScope, type ResumeInput } from "./ongoing-pause.js";
import { approvedCheckinId, checkApprovedOrigin, KuloRecurringRunsDoc, runEvidence, type ApprovedBindings, type ApprovedRecurringPlan } from "./recurring-plan.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { KuloStateDoc, transitionTicketStatus } from "./state.js";
import { confirmScheduleInTx, ticketSlot } from "./schedule-quiet.js";
import { computeNextRepeatRunAt, spawnWorkerTaskInTx } from "./ticket-dispatch.js";
import { admitTicketStopInTx, finalizeTicketStop, type AdmittedTicketStop, type FinalizeTicketStopDeps } from "./ticket-stop.js";
import { controlCheckBackInTx, notifyCheckBackScheduleChanged, WorkContinuityDoc } from "./work-continuity.js";

interface Host extends TaskListHost {
  harness: Harness; scheduler: MainCheckinScheduler; workerTask: ReturnType<typeof createWorkerTicketTask>;
  now?(): number;
  canMutate(): boolean; changed(): Promise<void>; stopDeps(): FinalizeTicketStopDeps;
  suppressWake(id: string): void;
  abortRelay(cid: number, requestId: string): Promise<boolean>;
}
type Effect = {
  suppress?: string; timer?: TaskId; run?: RunRef; stop?: AdmittedTicketStop & { ticketId: string; repeat: boolean };
};
const missing = () => new KuloHttpError(404, "ongoing_not_found", "持续任务不存在。");

export class OngoingTasks {
  constructor(private readonly host: Host) {
    host.scheduler.pauses.listener = {
      resume: (tx, input, now, denied) => this.#resumeTemporary(tx, input, now, denied),
      changed: async () => {
        await notifyCheckBackScheduleChanged(host.harness, undefined, BG);
        await host.changed();
      },
    };
  }

  #now = () => this.host.now?.() ?? Date.now();

  async list() {
    return this.host.harness.commit(async (tx) => ({ tasks: (await taskRows(tx, this.host, this.#now())).map((r) => r.view) }), BG);
  }

  async createApproved(input: ApprovedRecurringPlan, expected?: ApprovedBindings, verifyInTx?: (tx: Tx) => Promise<void>) {
    if (!this.host.canMutate()) throw planError("请在当前主机恢复运行后重试。");
    const id = await this.host.scheduler.createApproved(input, expected, BG, verifyInTx);
    const row = await this.host.harness.commit(async tx => (await taskRows(tx, this.host, this.#now(), "checkin:" + id))[0]?.view, BG);
    if (!row) throw missing();
    await this.host.changed();
    return row;
  }

  // Trusted service revocation also runs during startup reconciliation.
  // It can only withdraw a grant. User changes go through act() below.
  async pauseApproved(requestId: string) {
    const effect = await this.host.harness.commit(async tx => {
      const doc = await tx.doc(KuloMainCheckinsDoc);
      const r = doc.checkins[approvedCheckinId(requestId)];
      if (!r?.work || r.work.request.requestId !== requestId || r.work.revoked || r.work.completed || r.plan?.cancelledAt) return;
      const timer = await this.host.scheduler.controlInTx(tx, r, { action: "pause" }, this.#now());
      r.work.revoked = true;
      if (!r.work.uncertain) r.plan!.pauseReason = "计划授权已失效，请重新确认。";
      doc.revision++;
      return { timer };
    }, BG);
    if (effect) {
      await this.#finish(effect);
      if (this.host.canMutate()) await this.host.changed();
    }
  }

  async approvedHistory(id: string, topicId: string, limit = 10) {
    return this.host.harness.commit(async tx => {
      const rec = (await tx.doc(KuloMainCheckinsDoc)).checkins[id.replace(/^checkin:/, "")];
      if (!rec?.work || rec.topicId !== topicId || !await checkApprovedOrigin(tx, rec.work.request)) throw missing();
      const runs = (await tx.doc(KuloRecurringRunsDoc)).runs;
      return Object.values(runs).filter(run => run.checkinId === rec.id)
        .sort((a, b) => b.startedAt - a.startedAt).slice(0, Math.min(100, Math.max(0, limit))).map(runEvidence);
    }, BG);
  }

  async act(raw: unknown, verifyInTx?: (tx: Tx) => Promise<void>) {
    const parsed = OngoingTaskActionInputSchema.safeParse(raw);
    if (!parsed.success) throw new KuloHttpError(400, "invalid_plan_action", "请选择有效的操作、版本和时间。");
    const input = parsed.data;
    const effect = await this.host.harness.commit(async (tx) => {
      if (!this.host.canMutate()) throw planError("请在当前主机恢复运行后重试。");
      if (verifyInTx) await verifyInTx(tx);
      const now = this.#now();
      const [row] = await taskRows(tx, this.host, now, input.id);
      if (!row) throw missing();
      if (row.view.version !== input.version) throw planError("计划已变更，请刷新后核对。");
      if (!row.view.actions.includes(input.action) || (input.time && !row.view.rescheduleTime)) throw planError("当前计划不能执行此操作。");
      return this.#change(tx, row, input, now);
    }, BG);
    await this.#finish(effect);
    await notifyCheckBackScheduleChanged(this.host.harness, undefined, BG);
    await this.host.changed();
    return this.list();
  }

  /** Approve exactly the selected versions together. A stale selection
   * cannot leave a partially paused set of plans. */
  async pauseUntil(changes: readonly { id: string; version: string }[], until: number, verifyInTx?: (tx: Tx) => Promise<void>) {
    const parsed = OngoingPauseUntilSchema.safeParse({ changes, until });
    if (!parsed.success) throw planError("请选择要暂停的计划及期限。");
    const effects = await this.host.harness.commit(async tx => {
      if (!this.host.canMutate()) throw planError("请在当前主机恢复运行后重试。");
      if (verifyInTx) await verifyInTx(tx);
      const now = this.#now();
      if (until <= now) throw planError("请选择未来的恢复时间。");
      const rows = new Map((await taskRows(tx, this.host, now)).map(r => [r.view.id, r]));
      const pending: Effect[] = [];
      for (const { id, version } of parsed.data.changes) {
        const row = rows.get(id);
        if (!row || row.view.version !== version || row.view.status !== "active" || !row.view.actions.includes("pause")) {
          throw planError("计划已变化或正在执行，请重新核对要暂停的名单。");
        }
        const expiry = row.watch?.expiresAt ?? row.checkin?.work?.request.expiresAt;
        const single = row.checkin?.schedule.kind === "once" || Boolean(row.checkBack) || row.ticket && !row.ticket.schedule?.repeatEverySeconds;
        if (expiry !== undefined && expiry <= until || single && (!row.view.nextRunAt || row.view.nextRunAt <= until)) {
          throw planError("暂停期间有计划将到期，请先核对时间。");
        }
        pending.push(await this.#change(tx, row, { id, version, action: "pause" }, now));
        if (row.checkBack) {
          const liveCb = (await tx.doc(WorkContinuityDoc)).checkBacks[row.checkBack.id];
          if (liveCb) liveCb.pausedUntil = until;
        } else {
          pauseControl(row)!.pausedUntil = until;
        }
      }
      const paused = new Map((await taskRows(tx, this.host, now)).map(r => [r.view.id, r]));
      for (const { id } of parsed.data.changes) {
        const pausedRow = paused.get(id)!;
        if (pausedRow.checkBack) {
          const dest = await pauseScope(tx, pausedRow);
          if (!dest || pausedRow.checkBack.pausedUntil !== until || pausedRow.view.status !== "paused" || !pausedRow.view.actions.includes("resume")) {
            throw planError("无法核对暂停期限或恢复条件，请检查计划及其原会话。");
          }
          await tx.createTask(this.host.scheduler.pauses.task, {
            id: pausedRow.view.id, version: pausedRow.view.version, until, revision: pausedRow.checkBack.revision, scope: dest.scope,
          }, { ownership: { kind: "conversation" }, conversationId: dest.cid as ConversationId, background: true });
        } else {
          await this.host.scheduler.pauses.schedule(tx, pausedRow, until);
        }
      }
      return pending;
    }, BG);
    await Promise.all(effects.map(e => this.#finish(e)));
    await notifyCheckBackScheduleChanged(this.host.harness, undefined, BG);
    await this.host.changed();
    return this.list();
  }

  async #resumeTemporary(tx: Tx, input: ResumeInput, now: number, denied: boolean) {
    const [row] = await taskRows(tx, this.host, now, input.id);
    if (!row) return false;
    const liveCb = row.checkBack ? (await tx.doc(WorkContinuityDoc)).checkBacks[row.checkBack.id] : undefined;
    const plan = liveCb ?? pauseControl(row);
    if (!plan || plan.pausedUntil !== input.until || plan.revision !== input.revision) return false;
    const { id, version, actions, status } = row.view;
    if (denied || !this.host.canMutate() || version !== input.version || status !== "paused" ||
        !actions.includes("resume") || (await pauseScope(tx, row))?.scope !== input.scope) {
      delete plan.pausedUntil;
      plan.revision++;
      if (status === "paused") plan.pauseReason = "计划或授权已变化，请核对后恢复。";
      if (row.checkin) (await tx.doc(KuloMainCheckinsDoc)).revision++;
      if (row.watch) (await tx.doc(AssistantDoc)).revision++;
      if (liveCb) (await tx.doc(WorkContinuityDoc)).revision++;
      return true;
    }
    await this.#change(tx, row, { id, version, action: "resume" }, now);
    return true;
  }

  async revoke(target: PlanRevoke) {
    const effects = await this.host.harness.commit(async (tx) => {
      const now = Date.now(), pending: Effect[] = [];
      for (const row of await taskRows(tx, this.host, now)) {
        const { checkin: c, watch: w, ticket: t, view } = row;
        if (target.changedOwner && t) continue;
        const deps = c?.preferenceIds ?? w?.plan?.preferenceIds ?? t?.schedule?.plan?.preferenceIds;
        const reason = revocationReason(target, view.topicId, c ? planSources(c) : w ? watchSources(w) : [], deps, w?.apps, c?.work?.account?.profile);
        if (!reason || view.status === "cancelled" || view.status === "expired" || view.status === "completed") continue;
        pending.push(await this.#change(tx, row, { id: view.id, version: view.version, action: "pause" }, now, reason));
      }
      return pending;
    }, BG);
    if (effects.length) {
      await Promise.all(effects.map((e) => this.#finish(e)));
      await notifyCheckBackScheduleChanged(this.host.harness, undefined, BG);
      await this.host.changed();
    }
    return effects.length;
  }

  async #change(tx: Tx, row: TaskRow, input: OngoingTaskActionInput, now: number, revoked?: MainCheckinPausedReason): Promise<Effect> {
    const { action } = input, { watch, checkin, ticket, view } = row;
    const stop = Boolean(revoked || action === "stop" || action === "cancel");
    const suppress = stop || action === "pause" ? checkin?.lastDeliveredOccurrenceKey ?
      `checkin:${checkin.lastDeliveredOccurrenceKey}` : watch?.plan?.lastWake?.requestId.replace(/^kulo:assistant-wake:/, "") : undefined;
    if (checkin) {
      (await tx.doc(KuloMainCheckinsDoc)).revision++;
      const timer = await this.host.scheduler.controlInTx(tx, checkin, input, now, revoked);
      if (stop && checkin.lastDeliveredOccurrenceKey) revisePlan(checkin).stopRequestedAt = now;
      return { timer, suppress, run: stop ? row.run : undefined };
    }
    if (watch) {
      const plan = revisePlan(watch);
      if (action === "archive" || action === "restore") plan.archived = action === "archive";
      else if (action !== "stop") {
        if (action === "cancel") plan.cancelledAt = now;
        watch.status = action === "resume" ? "active" : "paused";
        if (watch.status === "paused") plan.pauseReason = reasonText[revoked ?? "owner_paused"];
        else {
          delete plan.pauseReason;
          plan.assistantRevision = (await tx.doc(KuloStateDoc)).topics?.[watch.targetTopicId ?? "root"]?.assistantRevision ?? 0;
        }
      }
      if (stop && row.run) plan.stopRequestedAt = now;
      watch.updatedAt = now;
      (await tx.doc(AssistantDoc)).revision++;
      return { suppress, run: stop ? row.run : undefined };
    }
    if (row.checkBack) {
      if (action === "stop" || action === "skip") throw planError("当前计划不能执行此操作。");
      await controlCheckBackInTx(tx, {
        id: row.checkBack.id,
        action,
        at: input.at ?? view.resumeAt,
        pauseReason: revoked ? reasonText[revoked] : undefined,
        now,
      });
      return {};
    }
    if (!ticket?.schedule) throw missing();
    const s = ticket.schedule, plan = revisePlan(s);
    if (action === "archive" || action === "restore") { plan.archived = action === "archive"; return {}; }
    if (action === "cancel") plan.cancelledAt = now;
    if (action === "pause") plan.pauseReason = reasonText[revoked ?? "owner_paused"];
    if (stop && (view.status === "running" || action === "cancel")) {
      const res = await admitTicketStopInTx(tx, {
        ticketId: ticket.id, reason: revoked ? reasonText[revoked] : action === "cancel" ? "已取消计划" : "已停止本次执行",
        deleteSchedule: action === "cancel",
      });
      const repeat = action === "stop" && Boolean(s.repeatEverySeconds && !plan.pauseReason);
      if (repeat) plan.stopRequestedAt = now;
      return { stop: { ...res, ticketId: ticket.id, repeat } };
    }
    if (action === "pause" && ticket.waiting?.reason !== "time") return {};
    const timer = ticket.activeTaskId as TaskId | undefined;
    const base = s.onceFor ?? s.nextRunAt ?? now;
    const until = action === "skip" ? computeNextRepeatRunAt({ ...s, nextRunAt: null }, Math.max(base, now)) : input.at ?? view.resumeAt;
    if (action === "pause") {
      ticket.runEpoch++;
      ticket.activeTaskId = ticket.wakePending = undefined;
      ticket.waiting = { reason: "time", since: now, detail: plan.pauseReason };
      ticket.updatedAt = now;
      if (s.onceFor && s.nextRunAt) plan.pausedSlot = { at: s.nextRunAt, originalAt: s.onceFor };
      s.nextRunAt = null;
      delete s.onceFor;
    } else {
      if (!until || until <= now) throw planError("请选择未来的执行时间。");
      if (input.at && s.repeatEverySeconds && input.at >= computeNextRepeatRunAt({ ...s, nextRunAt: null }, base)) {
        throw planError("请将本次执行安排在下一周期前。");
      }
      if (input.at && s.repeatEverySeconds) s.onceFor = base;
      else if (action === "resume" && plan.pausedSlot?.at === until) s.onceFor = plan.pausedSlot.originalAt;
      else delete s.onceFor;
      delete plan.pausedSlot;
      if (!s.repeatEverySeconds) s.executeAt = until;
      if (action === "resume" || action === "reschedule") await confirmScheduleInTx(tx, ticketSlot(s, until));
      delete plan.pauseReason;
      await this.#scheduleTicket(tx, ticket, until, now);
    }
    return { timer };
  }

  async #scheduleTicket(tx: Tx, ticket: TicketRecord, at: number, now: number) {
    ticket.schedule!.nextRunAt = at;
    ticket.runEpoch++;
    ticket.wakePending = undefined;
    ticket.updatedAt = now;
    ticket.waiting = { reason: "time", since: now, until: at, detail: "等待定时执行" };
    transitionTicketStatus(ticket, "waiting", now);
    ticket.activeTaskId = await spawnWorkerTaskInTx(tx, this.host.workerTask, ticket, { runEpoch: ticket.runEpoch, promptOverride: null });
  }

  async #finish(effect: Effect) {
    const { harness } = this.host;
    if (effect.suppress) this.host.suppressWake(effect.suppress);
    if (effect.timer !== undefined) await harness.abortTask(effect.timer, BG);
    const r = effect.run;
    if (r) {
      const submission = await harness.submission(r.submissionId, BG);
      if (await submission?.abort(BG) === "already_placed") {
        const run = (await harness.snapshot(LiveDoc, r.cid, BG))?.run;
        if (run?.inputs.length === 1 && run.inputs[0] === r.submissionId) await harness.abortTask(run.taskId, BG);
      }
      await this.host.abortRelay(r.cid, r.requestId);
    }
    const stop = effect.stop;
    if (stop) {
      const snapshot = await harness.snapshot(KuloStateDoc, BG), ticket = snapshot?.tickets[stop.ticketId];
      if (!ticket || ticket.runEpoch !== stop.epoch) return;
      const result = await finalizeTicketStop(this.host.stopDeps(), { ...stop, snapshot, ticket, reason: stop.stoppedReason }, BG);
      if (stop.repeat && !result.cleanupPending) await this.rescheduleStopped(stop.ticketId, stop.epoch);
    }
  }

  async rescheduleStopped(id: string, epoch: number) {
    return this.host.harness.commit(async (tx) => {
      const t = (await tx.doc(KuloStateDoc)).tickets[id], s = t?.schedule;
      if (!t || t.runEpoch !== epoch || t.cleanupPending || t.status !== "stopped" || !s?.repeatEverySeconds ||
        s.deletedAt || !s.plan?.stopRequestedAt || s.plan.pauseReason) return false;
      delete s.plan.stopRequestedAt;
      const now = this.#now();
      await this.#scheduleTicket(tx, t, computeNextRepeatRunAt(s, now), now);
      return true;
    }, BG);
  }
}
