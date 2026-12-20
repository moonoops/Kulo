import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { LiveDoc, type Harness, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { OngoingTaskActionInputSchema, type MainCheckinPausedReason, type OngoingTaskActionInput, type TicketRecord } from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { KuloMainCheckinsDoc, type MainCheckinScheduler } from "./main-checkin-scheduler.js";
import { planError, planSources, reasonText, revisePlan, revocationReason, watchSources, type PlanRevoke } from "./ongoing-plan.js";
import { taskRows, type RunRef, type TaskListHost, type TaskRow } from "./ongoing-task-list.js";
import type { createWorkerTicketTask } from "./scheduler.js";
import { KuloStateDoc, transitionTicketStatus } from "./state.js";
import { computeNextRepeatRunAt, spawnWorkerTaskInTx } from "./ticket-dispatch.js";
import { admitTicketStopInTx, finalizeTicketStop, type AdmittedTicketStop, type FinalizeTicketStopDeps } from "./ticket-stop.js";

interface Host extends TaskListHost {
  harness: Harness; scheduler: MainCheckinScheduler; workerTask: ReturnType<typeof createWorkerTicketTask>;
  canMutate(): boolean; changed(): Promise<void>; stopDeps(): FinalizeTicketStopDeps;
  suppressWake(id: string): void;
  abortRelay(cid: number, requestId: string): Promise<boolean>;
}
type Effect = {
  suppress?: string; timer?: TaskId; run?: RunRef; stop?: AdmittedTicketStop & { ticketId: string; repeat: boolean };
};
const missing = () => new KuloHttpError(404, "ongoing_not_found", "持续任务不存在。");

export class OngoingTasks {
  constructor(private readonly host: Host) {}

  async list() {
    return this.host.harness.commit(async (tx) => ({ tasks: (await taskRows(tx, this.host, Date.now())).map((r) => r.view) }), BG);
  }

  async act(raw: unknown) {
    const parsed = OngoingTaskActionInputSchema.safeParse(raw);
    if (!parsed.success) throw new KuloHttpError(400, "invalid_plan_action", "请选择有效的操作、版本和时间。");
    const input = parsed.data;
    const effect = await this.host.harness.commit(async (tx) => {
      if (!this.host.canMutate()) throw planError("请在当前主机恢复运行后重试。");
      const now = Date.now();
      const [row] = await taskRows(tx, this.host, now, input.id);
      if (!row) throw missing();
      if (row.view.version !== input.version) throw planError("计划已变更，请刷新后核对。");
      if (!row.view.actions.includes(input.action) || (input.time && !row.view.rescheduleTime)) throw planError("当前计划不能执行此操作。");
      return this.#change(tx, row, input, now);
    }, BG);
    await this.#finish(effect);
    await this.host.changed();
    return this.list();
  }

  async revoke(target: PlanRevoke) {
    const effects = await this.host.harness.commit(async (tx) => {
      const now = Date.now(), pending: Effect[] = [];
      for (const row of await taskRows(tx, this.host, now)) {
        const { checkin: c, watch: w, ticket: t, view } = row;
        if (target.changedOwner && t) continue;
        const deps = c?.preferenceIds ?? w?.plan?.preferenceIds ?? t?.schedule?.plan?.preferenceIds;
        const reason = revocationReason(target, view.topicId, c ? planSources(c) : w ? watchSources(w) : [], deps, w?.apps);
        if (!reason || view.status === "cancelled" || view.status === "expired" || view.status === "completed") continue;
        pending.push(await this.#change(tx, row, { id: view.id, version: view.version, action: "pause" }, now, reason));
      }
      return pending;
    }, BG);
    if (effects.length) {
      await Promise.all(effects.map((e) => this.#finish(e)));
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
    const until = action === "skip" ? computeNextRepeatRunAt(s, Math.max(s.nextRunAt ?? 0, now)) : input.at ?? view.resumeAt;
    if (action === "pause") {
      ticket.runEpoch++;
      ticket.activeTaskId = ticket.wakePending = undefined;
      ticket.waiting = { reason: "time", since: now, detail: plan.pauseReason };
      ticket.updatedAt = now;
      s.nextRunAt = null;
    } else {
      if (!until || until <= now) throw planError("请选择未来的执行时间。");
      if (input.at && s.repeatEverySeconds && input.at >= computeNextRepeatRunAt(s, s.nextRunAt ?? now)) {
        throw planError("请将本次执行安排在下一周期前。");
      }
      if (!s.repeatEverySeconds) s.executeAt = until;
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
      const now = Date.now();
      await this.#scheduleTicket(tx, t, computeNextRepeatRunAt(s, now), now);
      return true;
    }, BG);
  }
}
