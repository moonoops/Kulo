import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { executionBindingValid, executionRouteCurrent, userStoppedAssignment } from "./execution-wait-guard.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloProjectsDoc } from "./projects.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { currentDelegationOwner, priorAssignmentGrantCurrent } from "./ticket-delegation.js";
import { matchesWorkerProjectGrant, retainsStoppedProjectGrant } from "./worker-project-scope.js";
import { isVerificationAcceptedForCurrentTicket } from "./work-verification.js";
import { workspaceMemoryGrantCurrent } from "./workspace-memory-grant.js";

type ReadTx = Pick<Tx, "doc">;
type Ticket = Readonly<TicketRecord>;

/** Context links belong to the same requester, speaker, and original conversation.
 * A worker may be resumed under a new run epoch without losing its references. */
export async function executionHistoryPolicy(tx: ReadTx, ticket: Ticket, cid: number) {
  const st = await tx.doc(KuloStateDoc);
  const topic = st.topics?.[ticket.originTopicId ?? ""];
  const scope = topic?.collaboration;
  const parent = scope?.parentId ? st.topics?.[scope.parentId] : undefined;
  return canonicalFingerprint([
    await nativeMemoryScopeInTx(tx), ticket.id, ticket.originConversationId,
    ticket.originTopicId, ticket.memberExecution?.memberId, ticket.memberExecution?.sourceEntryId, cid,
    scope?.kind, scope?.members, scope?.enabled, scope?.kind === "direct" ? null : scope?.revision, scope?.parentId,
    parent?.collaboration?.members, parent?.collaboration?.revision, parent?.deletedAt, parent?.archived,
    st.workspaceMemory?.replayRevision?.[cid],
  ]);
}

async function historyCurrent(tx: ReadTx, ticket: Ticket) {
  const member = ticket.memberExecution;
  const dynamic = ticket.executionContextGrant;
  if (dynamic !== undefined) {
    const memory = await tx.doc(BuiltinMemoryDoc);
    if (!dynamic || !member || !memory.enabled || memory.pendingRevokeAll || memory.unverifiedReplica ||
        !workspaceMemoryGrantCurrent(await tx.doc(KuloStateDoc), { memberId: member.memberId, memoryGrant: dynamic }, memory)) return false;
  }
  const refs = [member?.memoryGrant?.history, dynamic?.history].filter(r => r !== undefined);
  if (!refs.length) return true;
  const route = ticket.executionRoute, origin = ticket.originConversationId;
  if (!origin || route?.kind !== "own" || member?.mode !== "self" || member.authorId !== member.memberId ||
      refs.some(r => !Array.isArray(r) || !r.length)) return false;
  const st = await tx.doc(KuloStateDoc);
  const cid = st.workspaceLanes?.[origin]?.groupCid ?? origin;
  const policy = await executionHistoryPolicy(tx, ticket, cid);
  return refs.every(r => r.every(h => h?.cid === cid && h.policy === policy));
}

async function dependencyCurrent(tx: ReadTx, source: Ticket, dependency: Ticket, stopped = false) {
  const member = dependency.memberExecution;
  const projectAllowed = stopped ? retainsStoppedProjectGrant : matchesWorkerProjectGrant;
  if (!member || source.originConversationId !== dependency.originConversationId ||
      source.originTopicId !== dependency.originTopicId ||
      (dependency.projectId !== undefined && !projectAllowed(await tx.doc(KuloProjectsDoc), dependency)) ||
      !await historyCurrent(tx, dependency)) return false;
  if (member.memoryGrant && !workspaceMemoryGrantCurrent(await tx.doc(KuloStateDoc), member, await tx.doc(BuiltinMemoryDoc))) return false;
  if (dependency.externalExecution && dependency.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx)) return false;
  if (source.executionRoute?.kind === "own" && dependency.executionRoute?.kind === "assignment" &&
      (stopped || dependency.executionRoute.revision < source.executionRoute.revision)) return priorAssignmentGrantCurrent(tx, source, dependency);
  return !!await currentDelegationOwner(tx, dependency);
}

export function currentResultInputs(st: Readonly<KuloDurableState>, ticket: Ticket, relayKey: (t: Ticket) => string) {
  const route = ticket.executionRoute;
  if (route?.kind !== "assignment" || !route.inputs) return [];
  const pending = [...route.inputs], checked = new Map<string, Ticket>();
  while (pending.length) {
    const ref = pending.pop()!;
    const producer = st.tickets[ref.taskId], r = producer?.executionRoute;
    if (!producer || producer.id === ticket.id || producer.runEpoch !== ref.runEpoch ||
        r?.kind !== "assignment" || r.parentId !== route.parentId || r.revision !== route.revision ||
        r.receipt?.runEpoch !== ref.runEpoch || r.receipt.key !== ref.key ||
        r.accepted?.runEpoch !== ref.runEpoch || r.accepted.key !== ref.key ||
        (ref.field === "deliverable" ? !producer.latestReport?.deliverable || producer.latestReport.overflowAsset
          : !producer.latestReport?.attachments?.some(a => a.id === ref.assetId))) return;
    if (checked.has(producer.id)) continue;
    if (!executionRouteCurrent(st, producer) || !isVerificationAcceptedForCurrentTicket(producer) || relayKey(producer) !== ref.key) return;
    checked.set(producer.id, producer);
    if (r.inputs) pending.push(...r.inputs);
  }
  return [...checked.values()];
}

/** Check the selected upstream versions without merging private contexts.
 * A later wake changes parentEpoch, not the receipt of an accepted assignment. */
export async function executionInputsCurrent(tx: ReadTx, ticket: Ticket, relayKey: (t: Ticket) => string) {
  if (!await historyCurrent(tx, ticket)) return false;
  const route = ticket.executionRoute;
  if (route === undefined) return executionBindingValid(ticket) && ticket.executionContextGrant === undefined;
  const st = await tx.doc(KuloStateDoc);
  if (!executionRouteCurrent(st, ticket)) return false;
  if (route.kind === "assignment") {
    const dependencies = currentResultInputs(st, ticket, relayKey);
    if (!dependencies) return false;
    for (const producer of dependencies) if (!await dependencyCurrent(tx, ticket, producer)) return false;
    return dependencyCurrent(tx, ticket, st.tickets[route.parentId]!);
  }
  for (const child of Object.values(st.tickets)) {
    const assignment = child.executionRoute;
    if (assignment?.kind !== "assignment" || assignment.parentId !== ticket.id) continue;
    const current = assignment.revision === route.revision;
    // A wake contains ids and status only. Once the owner inspects a result,
    // however, even a later change of intent cannot remove it from that
    // model session. Revalidate those inputs without reviving the old run.
    const consumed = assignment.inspected || assignment.accepted || assignment.history?.length;
    // A stop signal contains no member output. It must not lock the owner
    // out of the user's next amendment. Retain all checks on consumed work.
    const stopped = userStoppedAssignment(st, child);
    if (!consumed && (!current || !assignment.receipt || child.status === "stopped" || stopped)) continue;
    if (assignment.revision > route.revision || (current && !stopped && !executionRouteCurrent(st, child)) ||
        !await dependencyCurrent(tx, ticket, child, stopped)) return false;
  }
  return true;
}
