import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord, TopicAssistant } from "@kulo/protocol";
import { isNativeConversationTicketRelayCurrentInTx } from "./assistant-ticket-access.js";
import { compact } from "./core/validation.js";
import type { ExecutionHistoryQuestion as Question } from "./execution-history-question.js";
import { currentAssignments } from "./execution-wait-guard.js";
import { workerRelayKey } from "./scheduler-relay.js";
import { pendingTicketResult, ticketResultReview, type TicketReviewScope } from "./ticket-review.js";
import { resolveTicketControlConversationInTx } from "./work-handoff-mailbox.js";

type Ticket = Readonly<TicketRecord>;
type Clean = (ticket: Ticket, value: string, max: number) => string | undefined;

function details(ticket: Ticket, question: Question, clean: Clean) {
  if (question.kind === "duration") {
    const end = ticket.completedAt ?? ticket.stoppedAt ?? (["ready", "failed"].includes(ticket.status) ? ticket.updatedAt : Date.now());
    return { durationSeconds: Math.max(0, Math.floor((end - ticket.createdAt) / 1000)) };
  }
  const r = ticket.executionRoute;
  if (r?.kind !== "assignment" || !Array.isArray(r.history) || !r.history.length ||
      (r.accepted && (r.accepted.runEpoch !== ticket.runEpoch || r.accepted.key !== r.receipt?.key ||
        workerRelayKey(ticket) !== r.accepted.key))) return { review: { unavailable: true } };
  const reviews = r.history.filter(h => h.outcome === "revise");
  const reworks = reviews.length;
  if (question.kind === "count") return { review: { reworks } };
  const start = question.round === undefined ? Math.max(0, reworks - 6) : question.round - 1;
  const selected = start < 0 ? [] : reviews.slice(start, question.round ?? reworks);
  const rounds = selected.map((h, i) => {
    const feedback = clean(ticket, h.feedback, 480);
    return compact({ round: start + i + 1, at: h.at, feedback, unavailable: !feedback || undefined });
  });
  // These are the owner's revision requests. Never present them as evidence
  // that the requested fixes actually happened or return a worker transcript.
  return { review: compact({
    source: "revision_requests", reworks, rounds, unavailable: !rounds.length || undefined,
    earlierThrough: !question.round && start > 0 ? start : undefined,
  }) };
}

/** Return evidence for the latest matching job (or its explicit owner id).
 * Neither grants from other chats nor a child id confer review access. */
export async function executionHistoryInTx(
  tx: Tx, scope: TicketReviewScope, actor: TopicAssistant, cid: number, taskId: string | undefined,
  names: Set<string>, question: Question, clean: Clean,
) {
  const st = scope.state;
  const readable = async (t: Ticket) => {
    if (t.originConversationId !== cid || ticketResultReview(scope, t) || pendingTicketResult(t)) return false;
    const ctrl = await resolveTicketControlConversationInTx(tx, st, t);
    return !ctrl.transferredOwner && ctrl.effectiveConversationId === cid && (!ctrl.grant || ctrl.grantValid)
      && isNativeConversationTicketRelayCurrentInTx(tx, cid, t, actor);
  };
  const parents = Object.values(st.tickets).filter(t => t.executionRoute?.kind === "own" &&
    t.role === "kulo" && t.originConversationId === cid && (!taskId || taskId === t.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  for (const parent of parents) {
    const jobs = !names.size && question.kind === "duration" ? [parent] : currentAssignments(st, parent)
      .filter(t => !names.size || names.has(t.role));
    if (!jobs.length) continue;
    if (!await readable(parent)) return [];
    const title = clean(parent, parent.title, 70);
    if (!title) return [];
    const results = [];
    for (const ticket of jobs) {
      if (ticket !== parent && !await readable(ticket)) continue;
      const member = clean(ticket, st.workspaceAgents?.[ticket.role]?.name ?? ticket.memberExecution!.name, 80);
      if (!member) continue;
      results.push({ member, title, updatedAt: ticket.updatedAt, status: ticket.status, ...details(ticket, question, clean) });
      if (results.length === 8) break;
    }
    return results;
  }
  return [];
}
