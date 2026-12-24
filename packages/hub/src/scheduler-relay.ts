import { AgentDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { TicketRecord } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { MainBrainStateDoc } from "./main-brain-state.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { isActiveSettingsConversation, parseSettingsTopicConversationId, SettingsAssistantDoc } from "./settings-doc.js";
import { workspaceMemoryGrantCurrent } from "./workspace-memory-grant.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { KuloSettingsDoc } from "./settings.js";
import { isActiveRootConversation, KuloStateDoc } from "./state.js";
import { currentDelegationOwner } from "./ticket-delegation.js";
import { isTicketClosed } from "./ticket-card-view.js";
import { isWorkerProjectGrantCurrent } from "./worker-project-scope.js";
import {
  applyReviewObservationToVerification, isDeferredReviewReply,
  isVerificationAcceptedForCurrentTicket, writeTicketDeliveryReceipt,
} from "./work-verification.js";

type ReadTx = Pick<Tx, "doc"> & Partial<Pick<Tx, "submissionByRequest">>;
type Ticket = Readonly<TicketRecord>;

/** A first turn may still be assigning its native session when it dispatches a task. */
export async function workerRelayOwnerKey(tx: ReadTx, conversationId: number): Promise<string> {
  const [st, cfg, main] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc), tx.doc(MainBrainStateDoc)]);
  const topicId = st.conversationToTopic?.[String(conversationId)];
  const topic = topicId ? st.topics?.[topicId] : undefined;
  const brain = cfg.model.mainBrain;
  const owner = canonicalFingerprint({
    conversationId, topicId, projectId: topic?.projectId ?? null, targetDeviceId: topic?.targetDeviceId,
    provider: brain?.provider ?? cfg.model.defaultProvider, model: brain?.modelId ?? cfg.model.defaultModel,
    posture: brain?.posture,
  });
  const session = brain && main.sessions[String(conversationId)];
  if (!session) return owner;
  const { clientId, envId, sessionId } = session;
  return owner + "." + canonicalFingerprint({ clientId, envId, sessionId });
}

function runIdentity(t: Ticket) {
  const e = t.externalExecution;
  return {
    delegation: t.delegation?.id, grant: t.delegation?.executor.bindingKey, id: t.id, createdAt: t.createdAt, commandId: t.commandId, runEpoch: t.runEpoch, worker: t.workerConversationId,
    role: t.role, assignment: t.agentAssignment, parentTicketId: t.parentTicketId, envId: t.envId, workspaceDir: t.workspaceDir,
    originTopicId: t.originTopicId, originConversationId: t.originConversationId,
    runId: e?.runId, binding: e?.binding, model: e?.modelId, projectId: t.projectId, projectRevision: t.projectRevision,
    grantRevision: t.grantRevision, directoryId: t.directoryId, connections: t.connectionIds, revisions: t.connectionRevisions,
  };
}

export function matchesWorkerRelayRun(live: Ticket, expected: Ticket) {
  return live === expected || canonicalFingerprint(runIdentity(live)) === canonicalFingerprint(runIdentity(expected));
}

export async function memberInputsCurrent(tx: ReadTx, t: Ticket) {
  if (!t.memberExecution?.prerequisites?.length) return true;
  const st = await tx.doc(KuloStateDoc);
  for (const ref of t.memberExecution?.prerequisites ?? []) {
    const prior = st.tickets[ref.ticketId];
    const priorKeyOk = prior?.finalRelay?.key === ref.key
      && (workerRelayKey(prior) === ref.key || (prior.finalRelay?.viewKey !== undefined && prior.finalRelay.viewKey === workerRelayKey(prior)));
    if (!prior || prior.originConversationId !== t.originConversationId || prior.memberExecution?.sourceEntryId !== t.memberExecution?.sourceEntryId ||
        prior.status !== "ready" || !isVerificationAcceptedForCurrentTicket(prior) || prior.finalRelay?.state === "withheld" || prior.runEpoch !== ref.runEpoch || !priorKeyOk ||
        !await isWorkerProjectGrantCurrent(tx, prior) || !await currentDelegationOwner(tx, prior) ||
        (prior.memberExecution?.memoryGrant && !workspaceMemoryGrantCurrent(st, prior.memberExecution, await tx.doc(BuiltinMemoryDoc)))) return false;
  }
  return true;
}

/** Call only in the transaction which consumes the result. Never infer a missing conversation. */
export async function resolveWorkerRelayOrigin(tx: ReadTx, expected: Ticket): Promise<string | undefined> {
  const st = await tx.doc(KuloStateDoc);
  const t = st.tickets[expected.id];
  const plan = t?.schedule?.plan;
  if (!t || isTicketClosed(t) || t.schedule?.deletedAt !== undefined || plan?.cancelledAt || plan?.pauseReason || plan?.stopRequestedAt
    || !matchesWorkerRelayRun(t, expected)) return undefined;
  const workerTicket = st.conversationToTicket[String(t.workerConversationId)];
  if (workerTicket && workerTicket !== t.id) return undefined;
  const cid = t.originConversationId;
  if (!cid || !Number.isSafeInteger(cid) || cid < 1 || st.conversationToTicket[String(cid)] || st.conversationToSubagent?.[String(cid)]) return undefined;
  const mapped = st.conversationToTopic?.[String(cid)];
  const topicId = t.originTopicId ?? mapped;
  const settingsId = parseSettingsTopicConversationId(topicId);
  if (settingsId !== null) {
    const doc = await tx.doc(SettingsAssistantDoc);
    if (mapped || settingsId !== cid || !isActiveSettingsConversation(cid, doc) || doc.archivedConversationIds?.includes(cid)) return undefined;
  } else {
    const topic = topicId && st.topics?.[topicId];
    if (!topic) {
      // Pre-topic stores can still identify the original root by its explicit conversation id.
      if (mapped || (topicId && topicId !== "root") || Object.keys(st.topics ?? {}).length || !isActiveRootConversation(cid, st)) return undefined;
    } else if (mapped !== topic.id || topicId !== topic.id || topic.conversationId !== cid || topic.archived
      || topic.archivedFromRoot || topic.deletedAt !== undefined || (topic.projectId && topic.projectId !== t.projectId)) return undefined;
  }
  if (!await isWorkerProjectGrantCurrent(tx, t)) return undefined;
  if (!await memberInputsCurrent(tx, t)) return undefined;
  if (t.memberExecution?.memoryGrant && !workspaceMemoryGrantCurrent(st, t.memberExecution, await tx.doc(BuiltinMemoryDoc))) return undefined;
  // A completed response can still be waiting for delivery when memory consent changes.
  // Keep it on the ticket. Never wake a fresh native session with the old context.
  if (t.externalExecution && t.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx)) return undefined;
  if (t.delegation || t.relayAssistant) return currentDelegationOwner(tx, t);
  const pinned = t.relayOwnerKey;
  if (pinned && !pinned.startsWith("conversation:")) {
    const owner = await workerRelayOwnerKey(tx, cid);
    return pinned === owner || pinned === owner.split(".")[0] ? owner : undefined;
  }

  // A v2 ACP binding identifies today's session, with no link to the dispatch turn.
  // An original direct conversation has its own agent document. Require that model
  // and an unbroken settings history before upgrading the old ticket.
  const [cfg, main] = await Promise.all([tx.doc(KuloSettingsDoc), tx.doc(MainBrainStateDoc)]);
  if (cfg.model.mainBrain || main.sessions[String(cid)] || t.commandId.startsWith("main-brain:")) return undefined;
  if (cfg.revisions.model !== 1) {
    const lastChange = cfg.snapshots.findLast((s) => s.block === "model");
    if (!lastChange || lastChange.savedAt >= t.createdAt) return undefined;
  }
  const agent = (await tx.doc(AgentDoc, cid as ConversationId)).model;
  if (!agent?.provider || !agent.modelId || (cfg.model.defaultProvider && cfg.model.defaultProvider !== agent.provider)
    || (cfg.model.defaultModel && cfg.model.defaultModel !== agent.modelId)) return undefined;
  const topic = mapped ? st.topics?.[mapped] : undefined;
  const actual = "conversation:" + canonicalFingerprint({
    cid, mapped, project: topic?.projectId ?? null, device: topic?.targetDeviceId,
    provider: agent.provider, model: agent.modelId,
  });
  return !pinned || pinned === actual ? actual : undefined;
}

export async function isWorkerRelayOriginCurrent(tx: ReadTx, expected: Ticket): Promise<boolean> {
  return Boolean(await resolveWorkerRelayOrigin(tx, expected));
}

// Once a run is being settled, a stale permission card can no longer authorize it.
export async function canAnswerWorkerPermission(
  tx: ReadTx, expected: Ticket, permissionId: string, choiceId?: string,
) {
  const t = (await tx.doc(KuloStateDoc)).tickets[expected.id];
  if (!t?.externalExecution?.runId || t.status !== "running" || t.waiting || t.finalRelayPending
    || t.finalRelay?.runEpoch === t.runEpoch || !matchesWorkerRelayRun(t, expected)) return false;
  const pending = t.externalExecution.pendingPermissions?.find((p) => p.id === permissionId);
  if (!pending?.choices.length || (choiceId !== undefined && !pending.choices.some((c) => c.id === choiceId))) return false;
  return isWorkerRelayOriginCurrent(tx, t);
}

// Store only a digest. Bodies, native session ids and credentials stay out of the receipt.
export function workerRelayKey(t: Ticket): string {
  return canonicalFingerprint({
    run: runIdentity(t), owner: t.relayOwnerKey, report: t.latestReport, title: t.title, boardId: t.boardId,
    reviewTicketId: t.reviewTicketId, diff: t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff,
  });
}

export async function isWorkerRelayCommitted(tx: ReadTx, ticketId: string, key: string): Promise<boolean> {
  const st = await tx.doc(KuloStateDoc);
  const t = st.tickets[ticketId];
  const receipt = t?.finalRelay;
  if (!t || !receipt || receipt.runEpoch !== t.runEpoch || t.deliveryClaim === "inline_waiting"
    || receipt.key !== key || (t.activeTaskId !== undefined && t.activeTaskId !== receipt.taskId)
    || workerRelayKey(t) !== key) return false;
  const requestId = `kulo:relay:${t.id}:${t.runEpoch}`;
  const inPaused = Boolean(t.originConversationId && st.pausedChats?.[String(t.originConversationId)]?.some((d) => d.requestId === requestId));
  const drainedFromPaused = receipt.state === "pending" && !t.finalRelayPending && !inPaused
    && Boolean(t.originConversationId && await tx.submissionByRequest?.(t.originConversationId as ConversationId, requestId));
  if (receipt.state !== "inline" && receipt.state !== "submitted" && !drainedFromPaused) return false;
  if ((receipt.state === "inline") !== (t.deliveryClaim === "claimed_inline")) return false;
  for (const ref of receipt.combined ?? []) {
    const peer = st.tickets[ref.ticketId];
    if (!peer || peer.originConversationId !== t.originConversationId ||
        peer.memberExecution?.sourceEntryId !== t.memberExecution?.sourceEntryId || peer.finalRelay?.state !== "submitted" ||
        peer.finalRelay.key !== ref.key || workerRelayKey(peer) !== ref.key || !await isWorkerRelayOriginCurrent(tx, peer)) return false;
  }
  return isWorkerRelayOriginCurrent(tx, t);
}

export const isWorkerDecisionRequest = (id?: string) => /^kulo:(?:host-action-request|task-manual|connection-request|wait-user):/.test(id ?? "");

/** A pending decision belongs to the task's original assistant. Never send a
 * delayed question to the new assistant, even within the same conversation. */
async function decisionTicket(tx: ReadTx, cid: number, requestId: string) {
  const { tickets } = await tx.doc(KuloStateDoc);
  const t = Object.values(tickets).find(x => {
    const w = x.waiting;
    if (!w || x.originConversationId !== cid || x.status !== "waiting") return false;
    if (w.reason === "user") return requestId === `kulo:wait-user:${x.id}:${x.runEpoch}`;
    if (w.reason === "connection") return w.waitToken && requestId === `kulo:connection-request:${w.waitToken}`;
    return w.reason === "coordinator" && w.requestId && w.waitToken === `host-action-req:${w.requestId}`
      && (requestId === `kulo:host-action-request:${w.requestId}` || requestId.startsWith(`kulo:task-manual:${w.requestId}:`));
  });
  if (t && await isWorkerRelayOriginCurrent(tx, t)) return t;
}

export async function isWorkerRelayWakeCurrent(
  tx: ReadTx, requestId: string | undefined, conversationId: number, allowResolvedPermission = false,
): Promise<boolean> {
  if (requestId && isWorkerDecisionRequest(requestId)) return Boolean(await decisionTicket(tx, conversationId, requestId));
  if (!requestId?.startsWith("kulo:relay:") && !requestId?.startsWith("kulo:external-permission:")) return true;
  const match = /^kulo:(relay|external-permission):([^:]+):(\d+)(?::(.+))?$/.exec(requestId);
  if (!match) return false;
  const t = (await tx.doc(KuloStateDoc)).tickets[match[2]!];
  if (!t || t.originConversationId !== conversationId || t.runEpoch !== Number(match[3])) return false;
  if (match[1] === "external-permission") {
    const permissionId = match[4];
    if (!permissionId || !t.externalExecution?.notifiedPermissions?.includes(permissionId)) return false;
    // An active turn may have just answered this permission. Never wake or replay it a second time.
    if (!allowResolvedPermission && !t.externalExecution.pendingPermissions?.some((p) => p.id === permissionId)) return false;
    return isWorkerRelayOriginCurrent(tx, t);
  }
  if (match[4]) return false;
  if (t.finalRelay?.runEpoch === t.runEpoch) {
    const st = await tx.doc(KuloStateDoc);
    const inPaused = Boolean(st.pausedChats?.[String(conversationId)]?.some((d) => d.requestId === requestId));
    if (t.finalRelay.state === "pending" && !t.finalRelayPending && t.finalRelay.key === workerRelayKey(t)) {
      if (inPaused || Boolean(await tx.submissionByRequest?.(conversationId as ConversationId, requestId))) {
        return isWorkerRelayOriginCurrent(tx, t);
      }
      return false;
    }
    return t.finalRelay.state === "submitted" && isWorkerRelayCommitted(tx, t.id, t.finalRelay.key);
  }
  // Recovery can still deliver a blocked coordinator question without a final report.
  return t.status === "waiting" && t.waiting?.reason === "coordinator" && isWorkerRelayOriginCurrent(tx, t);
}

/** Resolve the originating assistant even while the relay is being claimed in this transaction. */
export async function relayAssistantForRequest(tx: ReadTx, cid: number, requestId?: string) {
  if (!requestId) return;
  const match = /^kulo:(relay|external-permission):([^:]+):(\d+)(?::(.+))?$/.exec(requestId);
  if (!match) return isWorkerDecisionRequest(requestId) ? (await decisionTicket(tx, cid, requestId))?.relayAssistant : undefined;
  const { tickets } = await tx.doc(KuloStateDoc);
  const t = tickets[match[2]!];
  if (!t?.relayAssistant || t.originConversationId !== cid || t.runEpoch !== Number(match[3])) return;
  if (match?.[1] === "relay") {
    if (match[4]) return;
    if (t.finalRelay?.runEpoch === t.runEpoch) {
      if (!["pending", "submitted"].includes(t.finalRelay.state) || t.finalRelay.key !== workerRelayKey(t)) return;
    } else if (t.waiting?.reason !== "coordinator") return;
  }
  if (match?.[1] === "external-permission"
    && !t.externalExecution?.pendingPermissions?.some(p => p.id === match[4])) return;
  if (await isWorkerRelayOriginCurrent(tx, t)) return t.relayAssistant;
}

/** Records only that the originating assistant viewed the relay (never equates non-empty text with verified delivery). */
/** Records only that the originating assistant viewed the relay (never equates non-empty text with verified delivery). */
export async function recordAssistantReview(tx: ReadTx, cid: number, requestId: string | undefined, text: string) {
  const id = /^kulo:relay:([^:]+):\d+$/.exec(requestId ?? "")?.[1];
  const trimmed = text.trim();
  if (!id || !trimmed || trimmed === "[COORDINATOR_OK]") return;
  const t = (await tx.doc(KuloStateDoc)).tickets[id];
  if (!t || !t.delegation || !await isWorkerRelayWakeCurrent(tx, requestId, cid)) return;
  if (t.finalRelay?.runEpoch === t.runEpoch && t.finalRelay.state === "pending" && !t.finalRelayPending) {
    t.finalRelay.state = "submitted";
  }
  const now = Date.now();
  if (t.delegation.review?.runEpoch !== t.runEpoch) {
    t.delegation.review = { runEpoch: t.runEpoch, at: now };
  }
  applyReviewObservationToVerification(t, trimmed, now);
  t.updatedAt = Math.max(t.updatedAt, now);
}

export async function recordTicketDeliveryInTx(
  tx: ReadTx,
  cid: number,
  ticketId: string,
  publicationRef: string,
  replyText?: string,
) {
  const ref = publicationRef.trim();
  if (!ref || (replyText !== undefined && (!replyText.trim() || replyText.trim() === "[COORDINATOR_OK]" || isDeferredReviewReply(replyText)))) {
    return undefined;
  }
  const t = (await tx.doc(KuloStateDoc)).tickets[ticketId];
  if (!t || !t.delegation || t.originConversationId !== cid || t.status !== "ready") return undefined;
  const receipt = t.finalRelay?.runEpoch === t.runEpoch ? t.finalRelay : undefined;
  if (!receipt) return undefined;
  if (receipt.state === "pending" && !t.finalRelayPending) {
    const reqId = `kulo:relay:${t.id}:${t.runEpoch}`;
    const st = await tx.doc(KuloStateDoc);
    const inPaused = Boolean(st.pausedChats?.[String(cid)]?.some((d) => d.requestId === reqId));
    if (!inPaused && Boolean(await tx.submissionByRequest?.(cid as ConversationId, reqId))) {
      receipt.state = "submitted";
    }
  }
  if (receipt.state !== "submitted" && !(receipt.state === "inline" && t.deliveryClaim === "claimed_inline")) {
    return undefined;
  }
  const keyCurrent = workerRelayKey(t) === receipt.key || (receipt.viewKey !== undefined && workerRelayKey(t) === receipt.viewKey);
  if (!keyCurrent || !await isWorkerRelayOriginCurrent(tx, t)) return undefined;
  const now = Date.now();
  if (t.delegation.review?.runEpoch !== t.runEpoch) {
    t.delegation.review = { runEpoch: t.runEpoch, at: now };
  }
  if (replyText) applyReviewObservationToVerification(t, replyText, now);
  if (!isVerificationAcceptedForCurrentTicket(t)) return undefined;
  return writeTicketDeliveryReceipt(t, ref, now);
}

/** Claim inside the same transaction that enqueues the follow-up. Reassignment
 * keeps the original lineage and never grants another automatic repair. */
export async function claimAutomaticRework(tx: ReadTx, t: TicketRecord, requestId: string, cid: number | undefined) {
  const d = t.delegation;
  if (!cid || !d || requestId !== `kulo:relay:${t.id}:${t.runEpoch}` || !await isWorkerRelayWakeCurrent(tx, requestId, cid)) {
    throw new KuloHttpError(409, "review_expired", "原任务或验收权限已改变，请用户核对。");
  }
  // An in-scope clarification from a blocked worker is not a revision of a
  // completed result. A user decision or an authorization cannot be answered here.
  const w = t.waiting;
  if (t.status === "waiting" && t.latestReport?.state === "blocked" && w?.reason === "coordinator"
    && !w.cardId && !w.requestId && !w.waitToken) return;
  if (t.status !== "ready" || t.latestReport?.state !== "ready") {
    throw new KuloHttpError(409, "review_expired", "原任务或验收权限已改变，请用户核对。");
  }
  const st = await tx.doc(KuloStateDoc);
  const lineage = Object.values(st.tickets).filter(other => other.delegation?.rootTicketId === d.rootTicketId);
  if (d.reworkCount >= 1 || lineage.some(other => other.delegation!.reworkCount >= 1)) {
    throw new KuloHttpError(409, "rework_limit", "这项委托已自动返工一次，请说明剩余问题并交由用户决定。");
  }
  for (const other of lineage) other.delegation!.reworkCount = 1;
}
