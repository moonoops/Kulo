import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Tx } from "@earendil-works/pi-durable";
import type { RolePreset, TicketCardView, TicketRecord } from "@kulo/protocol";
import type { KuloActionConfirmations, PendingActionConfirmation } from "./action-confirmations.js";
import { admitTicketStopInTx as admitStop, type AdmittedTicketStop as StopAdmission } from "./ticket-stop-admission.js";
import { compact } from "./core/validation.js";
import { hasUserStop } from "./execution-wait-guard.js";
import { writeDeliveryReceipt, type DeliveryIntent } from "./delivery-receipts.js";
import { onUserStoppedAssignment, receiveMemberReport, type MemberWake } from "./execution-wait.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import * as S from "./state.js";
import { discardStagedMetadataInTx } from "./ticket-dispatch.js";
import type { KuloUiCards } from "./ui-cards.js";
import type { WorkerTicketTaskInput, WorkerTicketTaskState } from "./scheduler.js";

export type DisabledMemberRun = { memberId: string; runEpoch: number };

/** Recheck the exact run in the parking transaction. External clients settle
 * through their own run admission and cancellation protocol. */
export function canParkTicket(t: Readonly<TicketRecord> | undefined, state: Readonly<S.KuloDurableState> | undefined,
  disabled?: DisabledMemberRun): t is Readonly<TicketRecord> {
  if (!t || !S.isTicketUnfinished(t) || t.status === "waiting" || t.status === "blocked") return false;
  return !disabled || (t.memberExecution?.memberId === disabled.memberId && t.runEpoch === disabled.runEpoch &&
    state?.workspaceAgents?.[disabled.memberId]?.enabled === false && !t.externalExecution && !t.waiting &&
    (t.status === "queued" || t.status === "running"));
}

// Parking during the delivery checkpoint would lose the worker's question.
export function isDeliveringTicketReport(task: Awaited<ReturnType<Tx["task"]>>, workerKind: string, t: TicketRecord) {
  if (task?.kind !== workerKind || !["running", "pending", "sleeping"].includes(task.state.status)) return false;
  const input = task.input as WorkerTicketTaskInput;
  if (input.ticketId !== t.id || input.runEpoch !== t.runEpoch) return false;
  const phase = (task.state.checkpoint as WorkerTicketTaskState).phase;
  // An MCP report is durable before the ACP turn ends. The scheduler must
  // still settle the native run and route the block to the correct recipient.
  return phase === "deliver_report" || (!t.waiting && t.latestReport?.state === "blocked"
    && !!t.externalExecution?.explicitReportVersion && (phase === "external_wait" || phase === "run_worker"));
}

export type AdmittedTicketStop = StopAdmission & { stoppedOwnerId?: string };
export interface FinalizeTicketStopDeps {
  memberWake: MemberWake;
  harness: Harness; actionConfirmations: KuloActionConfirmations; uiCards: KuloUiCards;
  getRoles: () => Record<string, RolePreset>;
  cancelConnectionRequests: (id: string) => void; stopChildTicket: (id: string, reason: string, ctx: Context) => Promise<TicketCardView>;
  stopMediaJobs: (id: string) => Promise<void>; releaseTicketExecution: (t: Readonly<TicketRecord>) => Promise<{ cleanupPending: boolean }>;
  untrackWorker: (id: string, prevEpoch: number) => void; resumeIfReady: (pending: boolean, ticket: Readonly<TicketRecord>) => void;
  reconcileStoppedOwner?: (id: string) => void;
  broadcastTickets: (ctx: Context) => Promise<void>;
}

export async function abortTicketConversations(
  harness: Harness, t: Readonly<TicketRecord>, snap: Readonly<S.KuloDurableState> | undefined, activeTaskId: number | undefined, ctx: Context,
) {
  const ids = [t.workerConversationId, ...Object.values(snap?.subagents ?? {}).filter((s) => s.ticketId === t.id).map((s) => s.conversationId)];
  await Promise.all(ids.map(async (id) => {
    const c = await harness.conversation(id as ConversationId, ctx);
    if (c) await c.abort(ctx, { background: true });
  }));
  if (typeof activeTaskId === "number") await harness.abortTask(activeTaskId as never, ctx);
}

export const canDirectStopTicket = (t: Readonly<TicketRecord>) =>
  S.isTicketUnfinished(t) || t.recovery?.state === "recovering" || t.schedule?.nextRunAt != null;

export function resolveDirectStopCardTarget(pending: Readonly<PendingActionConfirmation> | undefined, actionId: string) {
  const logical = pending?.actionMap[actionId];
  if (!pending || !logical || logical === "manual") return undefined;
  if (pending.payload.kind === "ticket_decision") {
    const ch = pending.payload.options.find((o) => o.id === logical);
    return ch?.action === "stop" ? { ticketId: pending.payload.ticketId, reason: ch.value?.trim() || ch.label || "手动停止" } : undefined;
  }
  return undefined;
}

export function resolveSteerDirectStopReason(t: Readonly<TicketRecord>, linked: Readonly<PendingActionConfirmation> | undefined, optId: string, text: string) {
  const active = linked && (linked.status === "pending" || linked.status === "pending_orchestrator");
  const wOpt = t.waiting?.options?.find((o) => o.id === optId);
  const cOpt = active && linked.payload.kind === "ticket_decision" ? linked.payload.options.find((o) => o.id === optId) : undefined;
  const stopOpt = wOpt?.action === "stop" ? wOpt : cOpt?.action === "stop" ? cOpt : undefined;
  return stopOpt ? (text.trim() || stopOpt.value?.trim() || stopOpt.label || "手动停止") : undefined;
}

export async function admitTicketStopInTx(
  tx: Tx, p: Omit<Parameters<typeof admitStop>[1], "byUser" | "derivedFromUserStops"> & {
    intent?: DeliveryIntent; userStopWake?: MemberWake;
  },
): Promise<AdmittedTicketStop> {
  const admitted: AdmittedTicketStop = await admitStop(tx, { ...p, byUser: !!p.userStopWake });
  if (p.userStopWake) {
    const st = await tx.doc(S.KuloStateDoc);
    const child = st.tickets[p.ticketId]!;
    if (child.executionRoute?.kind === "assignment") {
      const parent = await onUserStoppedAssignment(tx, st, child, p.userStopWake, child.userStop!.at);
      if (parent) admitted.stoppedOwnerId = parent;
    }
  }
  if (p.intent) {
    const { epoch, previousEpoch, stoppedReason, activeTaskId, stoppedOwnerId, priorWaitingCardId } = admitted;
    await writeDeliveryReceipt(tx, p.intent, { ticketId: p.ticketId }, "admitted", compact({
      mode: "stop", reason: stoppedReason, epoch, previousEpoch, taskId: activeTaskId, stoppedOwnerId, priorWaitingCardId,
    }));
  }
  return admitted;
}

export async function finalizeTicketStop(
  d: FinalizeTicketStopDeps,
  p: {
    ticketId: string; reason: string | undefined; epoch: number; previousEpoch: number; activeTaskId?: number;
    priorWaitingCardId?: string; stoppedOwnerId?: string; snapshot: Readonly<S.KuloDurableState> | undefined; ticket: Readonly<TicketRecord>; intent?: DeliveryIntent;
  },
  ctx: Context,
): Promise<TicketCardView> {
  const { ticketId: id, reason, epoch, previousEpoch, activeTaskId, priorWaitingCardId, snapshot, ticket, intent } = p;
  d.cancelConnectionRequests(id);
  // The pre-admission snapshot may miss a child committed just before stop.
  // Admission sealed the parent's epoch; collect its children only after it.
  const family = ticket.executionRoute?.kind === "own" ? await d.harness.snapshot(S.KuloStateDoc, ctx) : snapshot;
  const childStops = await Promise.allSettled(
    Object.values(family?.tickets ?? {})
      .filter((c) => S.stopsChildTicket(ticket, c))
      .map((c) => d.stopChildTicket(c.id, reason ?? "父任务已停止", ctx)),
  );
  const childCleanup = childStops.some((r) => r.status === "rejected" || r.value.cleanupPending);
  for (const r of childStops) if (r.status === "rejected") console.error(`[KuloChildCleanup:${id}]`, r.reason);
  await d.stopMediaJobs(id);
  await abortTicketConversations(d.harness, ticket, snapshot, activeTaskId, ctx);
  const cleanup = await d.releaseTicketExecution(S.ownRecordValue((await d.harness.snapshot(S.KuloStateDoc, ctx))?.tickets, id) ?? ticket);
  const card = await d.harness.commit(async (tx) => {
    const st = await tx.doc(S.KuloStateDoc);
    const t = S.ownRecordValue(st.tickets, id);
    if (!t) throw new ProjectError(404, "ticket_not_found", "任务不存在。");
    if (t.runEpoch === epoch) {
      for (const sub of Object.values(st.subagents ?? {})) if (sub.ticketId === id) sub.state = "stopped";
      t.waiting = undefined;
      t.cleanupPending = cleanup.cleanupPending || childCleanup;
      if (!t.cleanupPending) discardStagedMetadataInTx(t, Date.now());
      S.releaseSlot(st, id);
      const cancellations = (await tx.doc(KuloProjectsDoc)).cancellations;
      if (cancellations && Object.hasOwn(cancellations, id)) delete cancellations[id];
      if (t.executionRoute?.kind === "assignment" && !hasUserStop(t)) {
        const now = Date.now();
        t.latestReport = { state: "blocked", summary: "成员工作已停止。", at: now };
        await receiveMemberReport(tx, st, t, d.memberWake, now);
      }
    }
    await writeDeliveryReceipt(tx, intent, { ticketId: id }, "complete", priorWaitingCardId ? { priorWaitingCardId } : {});
    return S.toTicketCardView(t, d.getRoles());
  }, ctx);
  let tailErr: unknown;
  const runTail = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { tailErr ??= e; } };
  await runTail(() => d.actionConfirmations.settlePendingForTicket(id, "任务已停止", undefined, ctx));
  if (priorWaitingCardId) await runTail(() => d.uiCards.settle(priorWaitingCardId, { status: "cancelled", resultSummary: "任务已停止" }));
  d.untrackWorker(id, previousEpoch);
  d.resumeIfReady(Boolean(card.cleanupPending), ticket);
  // The owner's cleanup may itself queue child cleanup. Never wait on that
  // queue while holding the last child's delivery lock.
  if (p.stoppedOwnerId) d.reconcileStoppedOwner?.(p.stoppedOwnerId);
  await runTail(() => d.broadcastTickets(ctx));
  if (tailErr !== undefined) throw tailErr;
  return card;
}
