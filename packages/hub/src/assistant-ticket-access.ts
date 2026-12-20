import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord, TopicAssistant } from "@kulo/protocol";
import { bindingKey } from "./main-brain-state.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { pendingTicketResult, ticketResultReview, ticketReviewScope } from "./ticket-review.js";
import { resolveConversationAssistant } from "./topic-assistant.js";

/** Assistant access is narrower than the user's task list. A client switch in
 * one conversation does not delegate existing reports to the new client. */
export async function visibleAssistantTickets(
  tx: Pick<Tx, "doc">, cid: number, taskId?: string, assistant?: TopicAssistant,
) {
  const scope = await ticketReviewScope(tx);
  const actor = assistant ?? await resolveConversationAssistant(tx, cid);
  const { tickets } = scope.state;
  const all = taskId === undefined
    ? Object.values(tickets).filter(t => t.originConversationId === cid).sort((a, b) => b.updatedAt - a.updatedAt)
    : Object.hasOwn(tickets, taskId) ? [tickets[taskId]!] : [];
  const out: TicketRecord[] = [];
  for (const t of all) {
    if (t.originConversationId !== cid || ticketResultReview(scope, t) || pendingTicketResult(t)) continue;
    if (t.relayAssistant && bindingKey(cid, actor) !== bindingKey(cid, t.relayAssistant)) continue;
    if (t.finalRelay ? !await isWorkerRelayCommitted(tx, t.id, t.finalRelay.key) : !await isWorkerRelayOriginCurrent(tx, t)) continue;
    out.push(t);
    if (out.length >= 15) break;
  }
  return out;
}
