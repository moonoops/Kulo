import type { Tx } from "@earendil-works/pi-durable";
import type { TicketCardView, TicketRecord } from "@kulo/protocol";
import { hasMemberDerivedStop, hasUserStop } from "./execution-wait-guard.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloProjectsDoc } from "./projects.js";
import { matchesWorkerRelayRun, memberInputsCurrent, workerRelayGroup } from "./scheduler-relay.js";
import { KuloStateDoc } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { currentDelegationOwner } from "./ticket-delegation.js";
import { retainsStoppedProjectGrant } from "./worker-project-scope.js";
import { workspaceMemoryGrantCurrent } from "./workspace-memory-grant.js";

type Ticket = Readonly<TicketRecord>;

/** An inline dispatch can still be waiting when the user's stop seals the
 * run. Recheck the original caller's grants for a stop notice only. Never
 * give the retired ticket relay authority or expose any of its output. */
export async function inlineStopNotice(
  tx: Tx, start: Ticket, current: Ticket, origin: number,
): Promise<TicketCardView | undefined> {
  const before = start.executionRoute, route = current.executionRoute;
  const derived = hasMemberDerivedStop(current);
  if ((!derived && !hasUserStop(current)) || start.deliveryClaim !== "inline_waiting" ||
      current.originConversationId !== origin || current.runEpoch !== start.runEpoch + 1 ||
      before?.kind !== "own" || route?.kind !== "own" || before.revision !== route.revision ||
      current.schedule || current.finalRelay || current.inlineResult || workerRelayGroup(current) !== workerRelayGroup(start) ||
      !matchesWorkerRelayRun(current, { ...start, runEpoch: current.runEpoch }) ||
      !retainsStoppedProjectGrant(await tx.doc(KuloProjectsDoc), current) ||
      !await currentDelegationOwner(tx, start) || !await memberInputsCurrent(tx, start)) return;
  const member = current.memberExecution;
  if (!member || (member.memoryGrant && !workspaceMemoryGrantCurrent(await tx.doc(KuloStateDoc), member, await tx.doc(BuiltinMemoryDoc))) ||
      (current.externalExecution && current.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx))) return;
  const reason = derived ? "用户已停止本轮全部成员工作，无需等待或重派。" : "用户已停止本次工作，无需等待或重试。";
  return {
    id: start.id, title: reason, role: start.role, roleLabel: start.role, status: "stopped", stoppedReason: reason,
    envId: "", workspaceDir: "", createdAt: start.createdAt, updatedAt: current.updatedAt,
  };
}
