import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { compact } from "./core/validation.js";
import { isInternalAssignment } from "./execution-wait-guard.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import * as S from "./state.js";
import { collectSupersededAncestors, suppressTicketRecoveryLineage } from "./ticket-dispatch.js";
import { publishStoppedMemberTask } from "./workspace-delivery.js";

export interface AdmittedTicketStop {
  epoch: number; previousEpoch: number; activeTaskId?: number; stoppedReason: string; priorWaitingCardId?: string;
}

export async function admitTicketStopInTx(
  tx: Tx,
  p: {
    ticketId: string; reason: string | undefined; commandId?: string; deleteSchedule?: boolean;
    byUser?: boolean; derivedFromUserStops?: boolean;
    authorizeInTx?: (tx: Tx, ticket: Readonly<TicketRecord>) => Promise<void>;
  },
): Promise<AdmittedTicketStop> {
  const st = await tx.doc(S.KuloStateDoc);
  const t = S.ownRecordValue(st.tickets, p.ticketId);
  if (!t) throw new ProjectError(404, "ticket_not_found", "任务不存在。");
  if (p.authorizeInTx) await p.authorizeInTx(tx, t);
  // Resolve a group subscription against the original live route. After the
  // transition a stopped execution has no authority to publish a report.
  const openSource = S.isTicketUnfinished(t) && !isInternalAssignment(t) && t.memberExecution && t.memberExecution.scope !== "private"
    ? { ...t } : undefined;
  const previousEpoch = t.runEpoch;
  const prevTaskId = t.activeTaskId;
  const priorWaitingCardId = t.waiting?.cardId;
  if (p.commandId) S.recordProcessedCommand(st, p.commandId, p.ticketId, "stop");
  t.runEpoch += 1;
  if (t.externalExecution) {
    delete t.externalExecution.pendingPermissions;
    delete t.externalExecution.pendingClarifications;
    delete t.externalExecution.userPromptedPermissions;
  }
  const now = Date.now();
  if (p.byUser) {
    t.userStop = compact({ actor: "user" as const, reason: "user_requested" as const, at: now, runEpoch: previousEpoch, commandId: p.commandId });
    if (openSource) openSource.userStop = t.userStop;
    if (t.executionRoute?.kind === "assignment" && t.latestReport?.state === "progress") delete t.latestReport;
  } else if (p.derivedFromUserStops) {
    t.ownerStoppedByMembers = { runEpoch: previousEpoch, at: now };
    if (openSource) openSource.ownerStoppedByMembers = t.ownerStoppedByMembers;
  }
  S.transitionTicketStatus(t, "stopped", now);
  if (t.executionRoute?.kind === "own") delete t.executionRoute.waitForMembers;
  if (openSource) await publishStoppedMemberTask(tx, st, openSource);
  for (const target of [t, ...collectSupersededAncestors(st, t)]) {
    if (!target.recovery) continue;
    const pr = target.recovery;
    target.recovery = undefined;
    target.autoRecoverySuppressed = true;
    target.updatedAt = now;
    suppressTicketRecoveryLineage(st, target, pr, now);
  }
  t.stoppedReason = p.reason?.trim() || "Stopped by user";
  t.activeTaskId = t.waiting = t.resumePrompt = t.resumeAttachmentIds = t.wakePending = undefined;
  delete t.quotaPause;
  delete t.runHealthStuck;
  delete t.modelEscalation;
  if (t.schedule) t.schedule.nextRunAt = null;
  if (p.deleteSchedule) {
    if (!t.schedule) throw new ProjectError(404, "schedule_not_found", "定时任务不存在。");
    t.schedule.deletedAt ??= Date.now();
    t.schedule.nextRunAt = null;
  }
  t.cleanupPending = true;
  t.updatedAt = Date.now();
  const projs = await tx.doc(KuloProjectsDoc);
  projs.cancellations ??= {};
  projs.cancellations[p.ticketId] = compact({ projectId: t.projectId, reason: t.stoppedReason, requestedAt: t.updatedAt });
  return compact({ epoch: t.runEpoch, previousEpoch, stoppedReason: t.stoppedReason, activeTaskId: prevTaskId, priorWaitingCardId });
}
