import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { currentAssignments } from "./execution-wait-guard.js";
import { hasPendingWorkspaceApply, isTicketUnfinished, type KuloDurableState } from "./state.js";
import { cloneDurable } from "./ticket-card-view.js";
import { admitTicketStopInTx, type AdmittedTicketStop } from "./ticket-stop.js";

export type RetiredAssignment = AdmittedTicketStop & { ticket: TicketRecord };

/** Seal the old intent and its worker leases in the same commit as the new
 * instructions. Out-of-process cancellation uses the durable stop machinery. */
export async function amendExecution(tx: Tx, st: KuloDurableState, owner: TicketRecord, correction?: string, sourceEntryId?: number): Promise<RetiredAssignment[]> {
  const route = owner.executionRoute;
  const stops: RetiredAssignment[] = [];
  if (route?.kind !== "own" || owner.schedule) return stops;
  const children = currentAssignments(st, owner);
  for (const child of children) {
    if (hasPendingWorkspaceApply(child) || child.externalExecution?.uncertainReason || child.cleanupPending ||
        child.waiting?.requestId || child.waiting?.cardId || child.waiting?.waitToken) {
      throw new KuloHttpError(409, "assignment_unresolved", "成员仍有未决操作，请先核对原工作或待确认事项，再更新要求。");
    }
    if (!isTicketUnfinished(child)) continue;
    const ticket = cloneDurable(child);
    const stop = await admitTicketStopInTx(tx, { ticketId: ticket.id, reason: "用户已修改原任务要求。" });
    stops.push({ ticket, ...stop });
  }
  route.revision++;
  delete route.amendment;
  if (owner.originConversationId && correction) {
    route.amendment = { revision: route.revision, conversationId: owner.originConversationId, text: correction };
    if (sourceEntryId) route.amendment.sourceEntryId = sourceEntryId;
  }
  delete route.waitForMembers;
  delete route.reviewIds;
  delete route.notices;
  // Keep historical references for review. No previously accepted files
  // should be automatically collected by the new report.
  if (st.workerArtifacts?.[owner.id]) delete st.workerArtifacts[owner.id];
  return stops;
}
