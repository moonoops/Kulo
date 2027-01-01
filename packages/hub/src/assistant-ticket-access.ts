import { AgentDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord, TopicAssistant } from "@kulo/protocol";
import { executionRouteCurrent, isInternalAssignment } from "./execution-wait-guard.js";
import { bindingKey, MainBrainStateDoc } from "./main-brain-state.js";
import { isWorkerRelayCommitted, isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import { KuloSettingsDoc } from "./settings.js";
import { hasPendingWorkspaceApply, type KuloDurableState } from "./state.js";
import { pendingTicketResult, ticketResultReview, ticketReviewScope } from "./ticket-review.js";
import { resolveConversationAssistant } from "./topic-assistant.js";
import type { StoredUploadRecord } from "./uploads.js";
import { resolveTicketControlConversationInTx } from "./work-handoff-mailbox.js";
import { workspaceActor } from "./workspace-topic.js";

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

type ReadTx = Pick<Tx, "doc"> & Partial<Pick<Tx, "submissionByRequest">>;

/** An internal report goes to the owner execution. Only an actual request for
 * consent, paused work or a manual apply needs its own foreground action. */
export function foregroundTicket(st: Readonly<KuloDurableState>, t: Readonly<TicketRecord>) {
  if (!isInternalAssignment(t)) return true;
  if (!executionRouteCurrent(st, t)) return false;
  const w = t.waiting;
  return !!(t.externalExecution?.pendingPermissions?.length || t.externalExecution?.pendingClarifications?.length ||
    t.quotaPause || hasPendingWorkspaceApply(t) || w?.waitToken || w?.requestId || w?.cardId ||
    (w && ["project", "connection", "env", "quota"].includes(w.reason)));
}

export async function isNativeConversationTicketRelayCurrentInTx(
  tx: ReadTx,
  cid: number,
  t: Readonly<TicketRecord>,
  actor: TopicAssistant,
  opts?: { allowUnconfiguredBareHarness?: boolean },
): Promise<boolean> {
  if (t.relayAssistant && bindingKey(cid, actor) !== bindingKey(cid, t.relayAssistant)) return false;
  if (opts?.allowUnconfiguredBareHarness && !t.finalRelay && !t.relayOwnerKey && !t.delegation && !t.relayAssistant && !t.commandId.startsWith("main-brain:")) {
    const [cfg, main, agent] = await Promise.all([
      tx.doc(KuloSettingsDoc), tx.doc(MainBrainStateDoc), tx.doc(AgentDoc, cid as ConversationId),
    ]);
    const relayConfigured = Boolean(
      actor.mainBrain || cfg.model.mainBrain || cfg.revisions.model !== 1
      || main.sessions[String(cid)] || agent.model?.provider,
    );
    if (!relayConfigured) return true;
  }
  return t.finalRelay
    ? isWorkerRelayCommitted(tx, t.id, t.finalRelay.key)
    : isWorkerRelayOriginCurrent(tx, t);
}

/** Assistant access is narrower than the user's task list. A client switch in
 * one conversation does not delegate existing reports to the new client, while
 * an explicit verified `"owner"` transfer moves control to the new owner's
 * active conversation and revokes control from the prior conversation. */
export async function visibleAssistantTickets(
  tx: ReadTx, cid: number, taskId?: string, assistant?: TopicAssistant,
) {
  const scope = await ticketReviewScope(tx);
  const liveActor = await resolveConversationAssistant(tx, cid);
  const actor = assistant ?? liveActor;
  const { tickets } = scope.state;
  const all = taskId === undefined
    ? Object.values(tickets).sort((a, b) => b.updatedAt - a.updatedAt)
    : Object.hasOwn(tickets, taskId) ? [tickets[taskId]!] : [];
  const out: TicketRecord[] = [];
  for (const t of all) {
    if (!foregroundTicket(scope.state, t) || ticketResultReview(scope, t) || pendingTicketResult(t)) continue;
    const ctrl = await resolveTicketControlConversationInTx(tx, scope.state, t);
    if (ctrl.effectiveConversationId !== cid) continue;
    if (!ctrl.transferredOwner) {
      if (t.originConversationId !== cid) continue;
      const actorId = workspaceActor(scope.state, cid);
      if (t.memberExecution && actorId && actorId !== t.memberExecution.authorId) continue;
      if (!await isNativeConversationTicketRelayCurrentInTx(tx, cid, t, actor)) continue;
    } else {
      if (!ctrl.grantValid || bindingKey(cid, actor) !== bindingKey(cid, liveActor)) continue;
      const relayReady = !t.finalRelay
        || (t.finalRelay.runEpoch === t.runEpoch && (t.finalRelay.state === "submitted" || t.finalRelay.state === "inline"));
      if (!relayReady) continue;
    }
    out.push(t);
    if (out.length >= 15) break;
  }
  return out;
}
