import { compact } from "./core/validation.js";
import type { TicketRecord } from "@kulo/protocol";
import type { KuloDurableState } from "./state.js";

type Ticket = Readonly<TicketRecord>;
type State = Readonly<KuloDurableState>;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const memberIds = (ids: string[]) => Array.isArray(ids) && ids.every(id => typeof id === "string" && id.trim());

/** The caller checks the live origin and grants. Never parse corrections from
 * resumePrompt: it also carries system wakes, member results and tool output. */
export function currentAmendment(t: Ticket): string | undefined {
  const r = t.executionRoute;
  if (t.executionVersion !== "member-v2" || r?.kind !== "own" || r.version !== 1 ||
      !r.amendment || r.revision <= 1 || r.amendment.revision !== r.revision ||
      !t.originConversationId || r.amendment.conversationId !== t.originConversationId ||
      typeof r.amendment.text !== "string" || t.schedule) return;
  return r.amendment.text || undefined;
}

function validOwner(t: Ticket) {
  const r = t.executionRoute, m = t.memberExecution;
  return t.executionVersion === "member-v2" && r?.kind === "own" && r.version === 1 && positive(r.revision)
    && Array.isArray(r.sourceEntryIds) && r.sourceEntryIds.every(positive)
    && memberIds(r.requiredMemberIds) && (r.excludedMemberIds === undefined || memberIds(r.excludedMemberIds))
    && m?.version === 1 && m.mode === "self" && m.authorId === m.memberId && m.memberId === t.role
    && !t.parentTicketId && !!t.originConversationId && !!t.originTopicId;
}

/** member-v1 readers already reject unknown execution versions. Keep the
 * independent marker so losing a route cannot restore legacy public delivery. */
export const isLegacyExecution = (t: Ticket) => t.executionRoute === undefined &&
  (t.executionVersion === undefined || t.executionVersion === "member-v1");

export function executionBindingValid(t: Ticket) {
  const r = t.executionRoute;
  if (r === undefined) return isLegacyExecution(t);
  if (t.executionVersion !== "member-v2" || r?.version !== 1) return false;
  if (r.kind === "own") return validOwner(t);
  const m = t.memberExecution;
  return r.kind === "assignment" && typeof r.parentId === "string" && !!r.parentId && t.id !== r.parentId
    && (r.inputs === undefined || (Array.isArray(r.inputs) && r.inputs.length > 0 && r.inputs.length <= 16 &&
      r.inputs.every(i => i && typeof i.ref === "string" && /^result_[0-9a-f]{64}$/.test(i.ref) &&
        typeof i.taskId === "string" && i.taskId !== t.id && (i.field === "deliverable" ? i.assetId === undefined : i.field === undefined && typeof i.assetId === "string")
        && typeof i.key === "string" && positive(i.runEpoch))))
    && positive(r.parentEpoch) && positive(r.revision) && !t.parentTicketId && m?.version === 1 && m.mode === "delegated"
    && m.memberId === t.role && m.authorId === "kulo" && m.memberId !== "kulo";
}

/** Shape, identity and current intent only. The caller still validates live
 * execution, model, memory and project grants at its transaction boundary. */
export function executionRouteCurrent(st: State, t: Ticket): boolean {
  return routeMatches(st, t, false);
}

function routeMatches(st: State, t: Ticket, allowStopped: boolean): boolean {
  const r = t.executionRoute;
  if (!executionBindingValid(t)) return false;
  if (r === undefined) return true;
  // Source binding runs before allocating a worker (id zero). Any existing
  // binding must still belong to the same ticket when consuming the route.
  if (t.workerConversationId && st.conversationToTicket[t.workerConversationId] !== t.id) return false;
  if (!allowStopped && (t.status === "stopped" || t.status === "closed")) return false;
  if (r.kind === "own") return true;
  if (!Object.hasOwn(st.tickets, r.parentId)) return false;
  const p = st.tickets[r.parentId], owner = p?.executionRoute;
  return !!p && p.id !== t.id && p.id === r.parentId && owner?.kind === "own" && validOwner(p)
    && st.conversationToTicket[p.workerConversationId] === p.id && !p.schedule && !p.memberExecution?.previewOnly
    && !!owner.sourceEntryIds.length && (!owner.requiredMemberIds.length || owner.requiredMemberIds.includes(t.role))
    && p.memberExecution?.memberId === "kulo" && p.runEpoch === r.parentEpoch && owner.revision === r.revision
    && p.status !== "stopped" && p.status !== "closed" && !owner.selfOnly && !owner.excludedMemberIds?.includes(t.role)
    && t.originConversationId === p.originConversationId && t.originTopicId === p.originTopicId
    && t.workerConversationId !== p.workerConversationId;
}

/** Closing an already stopped ticket preserves the decision. The stop sealed
 * the run by advancing the epoch exactly once. No text is authoritative. */
export function hasUserStop(t: Ticket): boolean {
  const stop = t.userStop;
  return (t.status === "stopped" || t.status === "closed")
    && stop?.actor === "user" && stop.reason === "user_requested" && positive(stop.at)
    && positive(stop.runEpoch) && stop.runEpoch + 1 === t.runEpoch;
}

export function hasMemberDerivedStop(t: Ticket): boolean {
  const stop = t.ownerStoppedByMembers;
  return (t.status === "stopped" || t.status === "closed") && t.executionRoute?.kind === "own"
    && !!stop && positive(stop.at) && positive(stop.runEpoch) && stop.runEpoch + 1 === t.runEpoch;
}

/** A user decision can retire one assignment, never authorize another read or execution. */
export function userStoppedAssignment(st: State, t: Ticket): boolean {
  return t.executionRoute?.kind === "assignment" && positive(t.workerConversationId)
    && hasUserStop(t) && routeMatches(st, t, true);
}

export function isInternalAssignment(t: Ticket) {
  // A corrupt route can never opt back into the legacy public delivery path.
  return t.executionRoute?.kind === "assignment" || !executionBindingValid(t);
}

/** Only this generation may acquire the owner's next wake. */
export function currentAssignments(st: State, parent: Ticket) {
  const owner = parent.executionRoute;
  if (owner?.kind !== "own") return [];
  return Object.values(st.tickets).filter(t => {
    const r = t.executionRoute;
    return r?.kind === "assignment" && r.parentId === parent.id && r.revision === owner.revision
      && r.parentEpoch === parent.runEpoch;
  });
}

/** Keep the original allowlist intact. A cancelled task counts neither as
 * an outstanding review nor as acceptance of another job by the same member. */
export function assignmentWork(st: State, parent: Ticket) {
  const route = parent.executionRoute;
  const all = currentAssignments(st, parent);
  const stopped: TicketRecord[] = [], remaining: TicketRecord[] = [];
  for (const child of all) (userStoppedAssignment(st, child) ? stopped : remaining).push(child);
  const stoppedRoles = new Set(stopped.map(t => t.role));
  const required = route?.kind === "own" ? route.requiredMemberIds.filter(id =>
    !stoppedRoles.has(id) || remaining.some(t => t.role === id)) : [];
  return { all, stopped, remaining, stoppedRoles, required };
}

export const hasCurrentReceipt = (t: Ticket) =>
  t.executionRoute?.kind === "assignment" && t.executionRoute.receipt?.runEpoch === t.runEpoch;

export function describeAssignment(t: Ticket, userStopped = false) {
  const r = t.executionRoute;
  if (r?.kind !== "assignment") throw new Error("Invalid assignment scope");
  if (userStopped) return {
    task_id: t.id, member_id: t.role, status: "stopped", run_epoch: t.userStop!.runEpoch,
    stopped_by: "user", reason: "user_requested", received: false, accepted: false,
  };
  return compact({ task_id: t.id, member_id: t.role, status: t.status, run_epoch: t.runEpoch,
    state: t.latestReport?.state, delivery: r.delivery ?? "internal", created_at: t.createdAt, first_started_at: t.firstStartedAt,
    submitted_at: hasCurrentReceipt(t) ? t.latestReport?.at : undefined, received_at: r.receipt?.receivedAt,
    verified_at: hasCurrentReceipt(t) ? t.verification?.verifiedAt : undefined, accepted_at: r.accepted?.at,
    published_at: r.publication?.key === r.receipt?.key ? r.publication?.publishedAt : undefined,
    delivery_error: r.deliveryError,
    received: hasCurrentReceipt(t), accepted: !!r.accepted && r.accepted.key === r.receipt?.key,
    reworks: r.history?.filter(h => h.outcome === "revise").length ?? 0 });
}

/** Only unconsumed, actionable receipts interrupt the normal all-members barrier. */
export function memberDecision(remaining: readonly TicketRecord[], reviewIds?: readonly string[]) {
  const pending = remaining.filter(c => !hasCurrentReceipt(c));
  const arrivals = remaining.filter(c => {
    const r = c.executionRoute;
    return r?.kind === "assignment" && hasCurrentReceipt(c) && r.receipt?.deliveredAt === undefined && !r.accepted;
  });
  const actionable = !pending.length || arrivals.some(c => reviewIds?.includes(c.id)
    || c.latestReport?.state === "failed" || c.latestReport?.state === "blocked"
    || c.executionRoute?.kind === "assignment" && c.executionRoute.delivery === "on_ready"
      && c.executionRoute.publication?.key !== c.executionRoute.receipt?.key);
  return { pending, arrivals, actionable };
}

export function acknowledgeMembers(arrivals: TicketRecord[], stopped: TicketRecord[], now: number) {
  for (const t of stopped) t.userStop!.ownerNotifiedAt ??= now;
  for (const t of arrivals) {
    const r = t.executionRoute;
    if (r?.kind === "assignment" && r.receipt) r.receipt.deliveredAt ??= now;
  }
}

/** A waiter may observe the next run before receiving the park notification.
 * Only the same background execution can return progress across that edge.
 * The caller still checks live access to the origin and its inputs. */
export function resumedDuringInlineWait(st: State, start: Ticket | undefined, t: Ticket) {
  const before = start?.executionRoute, after = t.executionRoute;
  return !!start && start.id === t.id && start.runEpoch < t.runEpoch
    && start.deliveryClaim === "inline_waiting" && t.deliveryClaim === "escalated"
    && start.workerConversationId === t.workerConversationId && start.originConversationId === t.originConversationId
    && start.originTopicId === t.originTopicId && start.memberExecution?.sourceEntryId === t.memberExecution?.sourceEntryId
    && before?.kind === "own" && after?.kind === "own" && before.revision === after.revision
    && executionRouteCurrent(st, start) && executionRouteCurrent(st, t)
    && currentAssignments(st, t).some(c => (c.executionRoute?.kind === "assignment"
      && c.executionRoute.receipt?.deliveredAt !== undefined && hasCurrentReceipt(c) && executionRouteCurrent(st, c))
      || (userStoppedAssignment(st, c) && c.userStop?.ownerNotifiedAt !== undefined));
}
