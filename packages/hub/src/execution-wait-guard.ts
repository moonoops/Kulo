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
    && positive(r.parentEpoch) && positive(r.revision) && !t.parentTicketId && m?.version === 1 && m.mode === "delegated"
    && m.memberId === t.role && m.authorId === "kulo" && m.memberId !== "kulo";
}

/** Shape, identity and current intent only. The caller still validates live
 * execution, model, memory and project grants at its transaction boundary. */
export function executionRouteCurrent(st: State, t: Ticket): boolean {
  const r = t.executionRoute;
  if (!executionBindingValid(t)) return false;
  if (r === undefined) return true;
  // Source binding runs before allocating a worker (id zero). Any existing
  // binding must still belong to the same ticket when consuming the route.
  if (t.workerConversationId && st.conversationToTicket[t.workerConversationId] !== t.id) return false;
  if (t.status === "stopped" || t.status === "closed") return false;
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

export const hasCurrentReceipt = (t: Ticket) =>
  t.executionRoute?.kind === "assignment" && t.executionRoute.receipt?.runEpoch === t.runEpoch;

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
    && currentAssignments(st, t).some(c => c.executionRoute?.kind === "assignment"
      && c.executionRoute.receipt?.deliveredAt !== undefined && hasCurrentReceipt(c) && executionRouteCurrent(st, c));
}
