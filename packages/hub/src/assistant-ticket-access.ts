import type { Tx } from "@earendil-works/pi-durable";
import type { TicketRecord, TopicAssistant } from "@kulo/protocol";
import { bindingKey } from "./main-brain-state.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { pendingTicketResult, ticketResultReview, ticketReviewScope } from "./ticket-review.js";
import { resolveConversationAssistant } from "./topic-assistant.js";
import type { StoredUploadRecord } from "./uploads.js";

/** A report page is readable only by the verified assistant reviewing this
 * exact delivery. A conversation reference alone cannot grant that access. */
export async function submittedReportForReview(
  tx: Pick<Tx, "doc">, cid: number, topicId: string, review: { requestId: string; assistant: TopicAssistant }, assetId: string,
) {
  const match = /^kulo:relay:([^:]+):(\d+)$/.exec(review.requestId);
  if (!match || !review.assistant.mainBrain?.clientId) return;
  const [t] = await visibleAssistantTickets(tx, cid, match[1]!, review.assistant);
  if (!t?.delegation || !t.relayAssistant?.mainBrain?.clientId || t.originTopicId !== topicId
    || t.finalRelay?.state !== "submitted" || String(t.runEpoch) !== match[2] || t.status !== "ready"
    || t.latestReport?.state !== "ready" || t.latestReport.overflowAsset?.id !== assetId) return;
  return t;
}

export function matchesReportUpload(t: Readonly<TicketRecord>, r: StoredUploadRecord): boolean {
  const asset = t.latestReport?.overflowAsset;
  const refs = r.referenceScopes ?? [];
  return Boolean(asset && asset.id === r.id && asset.size === r.size && r.version === 2 && r.internalOnly && r.internalKind === undefined
    && r.mimeType === "text/markdown" && r.ownerId === `agent:${t.workerConversationId}`
    && refs.includes(`ticket:${t.id}`) && refs.includes(`conversation:${t.workerConversationId}`)
    && refs.includes(`conversation:${t.originConversationId}`));
}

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
