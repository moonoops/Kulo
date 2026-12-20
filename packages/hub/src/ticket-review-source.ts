import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { ProjectError } from "./projects.js";
import { workerRelayKey } from "./scheduler-relay.js";
import { validateReviewTargetTicket } from "./ticket-dispatch.js";
import { assertTicketOperationInTx, ticketReviewScope } from "./ticket-review.js";

// Bind review to the authorized version of the upstream report, not just its reusable ticket id.
export function reviewSourceKey(t: Readonly<TicketRecord>) {
  return canonicalFingerprint({ report: workerRelayKey(t), status: t.status, goal: t.goal, scope: t.scope, acceptance: t.acceptance });
}

export async function currentReviewSource(tx: Pick<Tx, "doc">, expected: Readonly<TicketRecord>) {
  await assertTicketOperationInTx(tx, expected);
  const { state, projects, settings } = await ticketReviewScope(tx);
  const cur = state.tickets[expected.id]!;
  if (cur.status !== "running" || !cur.originConversationId || !cur.readOnly || cur.scratchDir !== expected.scratchDir
    || !cur.reviewTicketId || cur.reviewTicketId !== expected.reviewTicketId || !cur.reviewSourceKey || cur.reviewSourceKey !== expected.reviewSourceKey) {
    throw new ProjectError(403, "review_scope_denied", "评审任务已变更，请重新派单。");
  }
  const target = validateReviewTargetTicket(state, projects, settings, cur.originConversationId, cur.reviewTicketId);
  if ((target.projectId && target.projectId !== cur.projectId) || reviewSourceKey(target) !== cur.reviewSourceKey) {
    throw new ProjectError(403, "review_scope_denied", "待评审结果已变更，请重新派单。");
  }
  await assertTicketOperationInTx(tx, target);
  return target;
}
