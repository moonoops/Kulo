import type { ChatWork, TicketRecord } from "@kulo/protocol";
import { safeInt } from "./capability-helpers.js";
import { hasCurrentReceipt } from "./execution-wait-guard.js";
import { isTicketUnfinished, stopsChildTicket, type KuloDurableState } from "./state.js";
import { memberTicketInScope } from "./workspace-binding.js";

/** Shared by the live board and stop admission. The caller also checks project
 * and ticket access. Never expose a worker or private member lane conversation. */
export function chatWorkForTicket(st: Readonly<KuloDurableState>, t: Readonly<TicketRecord>): ChatWork | undefined {
  const m = t.memberExecution, ext = t.externalExecution, r = t.executionRoute;
  if (t.status !== "running" || !safeInt(t.runEpoch, 1) || !safeInt(t.startedRunningAt, 1) ||
      !safeInt(t.activeTaskId, 1) || !st.slots.holders?.includes(t.id) || t.waiting || t.cleanupPending ||
      t.schedule || t.quotaPause || t.runHealthStuck || t.finalRelay || t.finalRelayPending ||
      (t.latestReport && t.latestReport.state !== "progress") || hasCurrentReceipt(t) ||
      ext?.pendingPermissions?.length || ext?.pendingClarifications?.length || ext?.uncertainReason ||
      t.deliveryClaim === "inline_waiting" || t.deliveryClaim === "claimed_inline") return;

  if (m?.version !== 1 || !m.memberId || m.memberId !== t.role || t.agentAssignment?.agentId !== m.memberId ||
      !safeInt(t.workerConversationId, 1) || st.conversationToTicket[t.workerConversationId] !== t.id ||
      !t.originTopicId || !safeInt(t.originConversationId, 1) || !memberTicketInScope(st, t)) return;
  // Only user-backed handoffs are chat activity. An assignment inherits its
  // owner's source and generation, checked by memberTicketInScope.
  if (!r) {
    if (t.executionVersion !== "member-v1" || !safeInt(m.sourceEntryId, 1)) return;
  } else if (r.kind === "own") {
    if (!r.sourceEntryIds.length) return;
  } else {
    const owner = st.tickets[r.parentId];
    if (!owner || !isTicketUnfinished(owner) || owner.cleanupPending || owner.memberExecution?.scope !== m.scope) return;
  }

  const topic = st.topics?.[t.originTopicId], c = topic?.collaboration;
  if (!topic || topic.id !== t.originTopicId || topic.deletedAt != null || topic.draft || c?.enabled === false ||
      !safeInt(topic.conversationId, 1) || st.conversationToTopic?.[topic.conversationId] !== topic.id) return;
  const group = c?.kind === "topic" || c?.kind === "item";
  if (m.scope !== (group ? c.kind : "private")) return;
  if (c?.kind === "direct" && (c.members.length !== 1 || c.members[0] !== m.authorId ||
      (m.authorId !== "kulo" && st.workspaceAgents?.[m.authorId]?.topicId !== topic.id))) return;

  // Delegation in a private conversation must never light a different DM.
  const work: ChatWork = { topicId: topic.id, conversationId: topic.conversationId, memberId: group ? m.memberId : m.authorId,
    runEpoch: t.runEpoch, startedAt: t.startedRunningAt };
  // A per-person stop must never cascade into another member's run.
  if (group && Object.values(st.tickets).some(child => stopsChildTicket(t, child))) work.stopBlocked = "delegating";
  return work;
}
