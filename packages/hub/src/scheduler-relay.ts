import { AgentDoc, AssistantEntry, ToolResultEntry, type ConversationId, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import type { ProjectRecord, TicketRecord } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { asRecord } from "./core/validation.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { MainBrainStateDoc } from "./main-brain-state.js";
import { hasValidProjectGrant, projectScopeKey } from "./main-brain-scope.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import type { KuloProjectsState } from "./projects.js";
import { isActiveSettingsConversation, parseSettingsTopicConversationId, SettingsAssistantDoc } from "./settings-doc.js";
import { workspaceMemoryGrantCurrent } from "./workspace-memory-grant.js";
import { executionInputsCurrent } from "./execution-context-grant.js";
import { workspaceTopic } from "./workspace-topic.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { KuloSettingsDoc } from "./settings.js";
import { CoordinatorEventEntry, isActiveRootConversation, type KuloDurableState, KuloStateDoc, WorkerRelayEntry } from "./state.js";
import { currentDelegationOwner } from "./ticket-delegation.js";
import { isTicketClosed } from "./ticket-card-view.js";
import { isWorkerProjectGrantCurrent } from "./worker-project-scope.js";
import { isWorkerFallbackRelayCurrentInTx } from "./worker-relay-fallback.js";
import { isWorkerRelayRequest, parseWorkerRelayRequest, relayRequestMatches } from "./worker-relay-request.js";
import {
  applyReviewObservationToVerification, computeDeliverableRevision, containsExactTicketId, detectReviewRejectionGap,
  isDeferredReviewReply, isVerificationAcceptedForCurrentTicket, matchesCurrentDeliverableContent,
  sanitizeBenignZeroFailureTokens, stripHistoricalResolvedClauses, writeTicketDeliveryReceipt,
} from "./work-verification.js";
import { normalizeWrappedMetricNewlines } from "./work-verification-metrics.js";
import { attributeCombinedSubClauses, isCoordinatedOrdinalWithId, matchesFallbackWholeGroupAffirm, stripArtifactGenPhrases } from "./scheduler-relay-attribution.js";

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

export function workerRunIdentity(t: Ticket) {
  const e = t.externalExecution;
  return {
    ...(t.executionRoute?.kind === "assignment" && t.executionRoute.inputs && { inputs: t.executionRoute.inputs }),
    authorityEpoch: t.delegation?.authorityEpoch,
    delegation: t.delegation?.id, grant: t.delegation?.executor.bindingKey, id: t.id, createdAt: t.createdAt, commandId: t.commandId, runEpoch: t.runEpoch, worker: t.workerConversationId,
    role: t.role, assignment: t.agentAssignment, parentTicketId: t.parentTicketId, envId: t.envId, workspaceDir: t.workspaceDir,
    originTopicId: t.originTopicId, originConversationId: t.originConversationId,
    runId: e?.runId, binding: e?.binding, model: e?.modelId, projectId: t.projectId, projectRevision: t.projectRevision,
    grantRevision: t.grantRevision, directoryId: t.directoryId, connections: t.connectionIds, revisions: t.connectionRevisions,
  };
}

// A public result has one request and one speaker, even if several workers
// supplied it. Separate requests can have different subscribers.
export function workerRelayGroup(t: Ticket) {
  const m = t.memberExecution;
  return canonicalFingerprint({
    conversation: t.originConversationId, owner: t.relayOwnerKey, principal: t.senderSource?.deviceId,
    agent: m?.authorId ?? t.agentAssignment?.agentId ?? t.relayOwnerKey, project: t.projectId, grant: t.grantRevision,
    authorityEpoch: t.delegation?.authorityEpoch, memory: t.externalExecution?.memoryScope,
    privacyClass: m?.scope, previewOnly: m?.previewOnly, request: m?.scope === "private" ? undefined : m?.sourceEntryId,
  });
}

const recentAdmissions = (st: KuloDurableState, cid: number, now: number) =>
  (st.workerRelayAdmissions?.[cid] ?? []).filter(at => at > now - 60_000);

export function ordinaryRelayRetryAt(st: KuloDurableState, cid: number, now: number) {
  const recent = recentAdmissions(st, cid, now);
  // Paused drafts reserve capacity until actual admission. A long pause must
  // neither consume the next minute nor allow an unbounded burst on resume.
  const reserved = st.pausedChats?.[cid]?.filter(d => d.entry?.kind === WorkerRelayEntry.kind
    && asRecord(d.entry.data)?.ordinaryRelay).length ?? 0;
  if (recent.length + reserved >= 3) return recent.length ? Math.min(...recent) + 60_000 : now + 1000;
}

export function recordOrdinaryRelay(st: KuloDurableState, cid: number, now: number) {
  st.workerRelayAdmissions ??= {};
  st.workerRelayAdmissions[cid] = [...recentAdmissions(st, cid, now), now].slice(-3);
}

export function matchesWorkerRelayRun(live: Ticket, expected: Ticket) {
  return live === expected || canonicalFingerprint(workerRunIdentity(live)) === canonicalFingerprint(workerRunIdentity(expected));
}

export async function memberInputsCurrent(tx: ReadTx, t: Ticket) {
  if (!await executionInputsCurrent(tx, t, workerRelayKey)) return false;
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
    const topic = workspaceTopic(st, cid);
    if (st.workspaceLanes?.[cid] && (!t.memberExecution || !topic)) return undefined;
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
    run: workerRunIdentity(t), owner: t.relayOwnerKey, report: t.latestReport, title: t.title, boardId: t.boardId,
    reviewTicketId: t.reviewTicketId, diff: t.workspaceStaging?.stagedDiff ?? t.externalExecution?.stagedDiff,
  });
}

export async function isWorkerRelayCommitted(tx: ReadTx, ticketId: string, key: string): Promise<boolean> {
  return validateWorkerRelay(tx, ticketId, key, false);
}

async function validateWorkerRelay(tx: ReadTx, ticketId: string, key: string, resuming: boolean): Promise<boolean> {
  const st = await tx.doc(KuloStateDoc);
  const t = st.tickets[ticketId];
  const receipt = t?.finalRelay;
  if (!t || !receipt || receipt.runEpoch !== t.runEpoch || t.deliveryClaim === "inline_waiting"
    || receipt.key !== key || (t.activeTaskId !== undefined && t.activeTaskId !== receipt.taskId)
    || (workerRelayKey(t) !== key && receipt.viewKey !== workerRelayKey(t))) return false;
  const targetCid = receipt.fallbackConversationId ?? t.originConversationId;
  const requestId = receipt.combinedPrimary?.requestId ?? `kulo:relay:${t.id}:${t.runEpoch}`;
  const inPaused = Boolean(targetCid && st.pausedChats?.[String(targetCid)]?.some((d) => d.requestId === requestId));
  const validDraft = receipt.state === "pending" && !t.finalRelayPending
    && (inPaused ? resuming : Boolean(targetCid && await tx.submissionByRequest?.(targetCid as ConversationId, requestId)));
  if (receipt.state !== "inline" && receipt.state !== "submitted" && !validDraft) return false;
  if ((receipt.state === "inline") !== (t.deliveryClaim === "claimed_inline")) return false;
  if (receipt.fallbackConversationId !== undefined) return isWorkerFallbackRelayCurrentInTx(tx, t, receipt.fallbackConversationId, { matchesRun: matchesWorkerRelayRun, relayKey: workerRelayKey });
  // Only the shared prompt depends on every peer. A later revision of T2
  // cannot undo a previously verified T1 submission.
  if (!resuming) return isWorkerRelayOriginCurrent(tx, t);
  for (const ref of receipt.combined ?? []) {
    const peer = st.tickets[ref.ticketId];
    const peerLiveOk = peer?.finalRelay?.key === ref.key
      && (workerRelayKey(peer) === ref.key || peer.finalRelay?.viewKey === workerRelayKey(peer));
    if (!peer || peer.originConversationId !== t.originConversationId ||
        (ref.runEpoch !== undefined && (peer.runEpoch !== ref.runEpoch || peer.finalRelay?.runEpoch !== ref.runEpoch)) ||
        (receipt.batchUntil !== undefined && peer.finalRelay?.combinedPrimary?.requestId !== requestId) ||
        (receipt.batchUntil !== undefined ? workerRelayGroup(peer) !== workerRelayGroup(t)
          : peer.memberExecution?.sourceEntryId !== t.memberExecution?.sourceEntryId) ||
        (peer.finalRelay?.state !== "submitted" && !(validDraft && peer.finalRelay?.state === "pending" && !peer.finalRelayPending)) ||
        !peerLiveOk || !await isWorkerRelayOriginCurrent(tx, peer)) return false;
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
  if (!requestId || !isWorkerRelayRequest(requestId)) return true;
  const match = parseWorkerRelayRequest(requestId);
  if (!match) return false;
  const t = (await tx.doc(KuloStateDoc)).tickets[match[2]!];
  if (!t || t.runEpoch !== Number(match[3])) return false;
  const targetCid = t.finalRelay?.runEpoch === t.runEpoch ? (t.finalRelay.fallbackConversationId ?? t.originConversationId) : t.originConversationId;
  if (targetCid !== conversationId) return false;
  if (match[1] === "external-permission") {
    const permissionId = match[4];
    if (!permissionId || !t.externalExecution?.notifiedPermissions?.includes(permissionId)) return false;
    // An active turn may have just answered this permission. Never wake or replay it a second time.
    if (!allowResolvedPermission && !t.externalExecution.pendingPermissions?.some((p) => p.id === permissionId)) return false;
    return isWorkerRelayOriginCurrent(tx, t);
  }
  if (!relayRequestMatches(t, match)) return false;
  if (t.finalRelay?.runEpoch === t.runEpoch) {
    if (t.finalRelay.combinedPrimary || t.finalRelay.state === "inline") return false;
    if (t.finalRelay.state === "pending" && t.finalRelay.key !== workerRelayKey(t)) return false;
    return validateWorkerRelay(tx, t.id, t.finalRelay.key, true);
  }
  // Recovery can still deliver a blocked coordinator question without a final report.
  return t.status === "waiting" && t.waiting?.reason === "coordinator" && isWorkerRelayOriginCurrent(tx, t);
}

/** Resolve the originating assistant even while the relay is being claimed in this transaction. */
export async function relayAssistantForRequest(tx: ReadTx, cid: number, requestId?: string) {
  if (!requestId) return;
  const match = parseWorkerRelayRequest(requestId);
  if (!match) return isWorkerDecisionRequest(requestId) ? (await decisionTicket(tx, cid, requestId))?.relayAssistant : undefined;
  const { tickets } = await tx.doc(KuloStateDoc);
  const t = tickets[match[2]!];
  if (!t?.relayAssistant || (t.finalRelay?.runEpoch === t.runEpoch && t.finalRelay.fallbackConversationId !== undefined) || t.originConversationId !== cid || t.runEpoch !== Number(match[3])) return;
  if (match[1] !== "external-permission") {
    if (!relayRequestMatches(t, match)) return;
    if (t.finalRelay?.runEpoch === t.runEpoch) {
      if (!["pending", "submitted"].includes(t.finalRelay.state) || t.finalRelay.key !== workerRelayKey(t)) return;
    } else if (t.waiting?.reason !== "coordinator") return;
  }
  if (match?.[1] === "external-permission"
    && !t.externalExecution?.pendingPermissions?.some(p => p.id === match[4])) return;
  if (await isWorkerRelayOriginCurrent(tx, t)) return t.relayAssistant;
}

export const WITHHELD_OR_DEFERRED_DELIVERY_RE =
  /(?:稍后再看|晚点再看|待会(?:儿)?再看|回头再看|先放着|先收下|暂不(?:交付|处理|发布|通过|合入|采纳|上线|提交|确认|结清|发|看)?|先不(?:交付|处理|发布|通过|合入|采纳|发|看)|暂缓(?:交付|处理|发布|上线|提交)?|暂未(?:交付|处理|发布|复核|核实|核对|确认|通过|完成)|尚未(?:交付|处理|发布|复核|核实|核对|确认|通过|完成|就绪|看)|还(?:没|未)(?:交付|处理|复核|核实|确认|通过|完成|看)|(?<!无|零|没有)(?:未|不|不能|不可|不予|拒绝|撤回|取消)(?:予|能|可)?(?:正式)?(?:交付|发布|采纳|结清|验收通过)|(?<!无|零|没有)待(?:处理|确认|核实|复核|验收|补充|完善|修复|验证|定|观察|跟进|后续|看)|留待|搁置|挂起|\b(?:check|review|look(?:\s+at(?:\s+it)?)?)\s+later\b|\b(?:do\s+not|don't|cannot|can't|not(?:\s+yet)?(?:\s+ready\s+to)?)\s+(?:deliver(?:ed)?|publish(?:ed)?|approve(?:d)?|accept(?:ed)?|release(?:d)?)\b|\b(?:withheld|deferred?|on\s+hold|hold\s+off|pending(?:\s+(?:review|confirmation|verification|delivery))?|skip(?:ped)?\s+for\s+now)\b)/iu;
export const MEMBER_REJECTED_OR_FAILED_RE =
  /(?<!无|零|没有|暂|尚|还)(?:未通过|不通过|未能通过|没有通过|未完成|未就绪|未上线|未合入|未生效|未达标|不合格|有误|有问题|存在问题|存在缺陷|测试失败|构建失败|验证失败|验收失败|复核失败|失败|报错|驳回|退回|打回|需返工|需要返工|待返工|返工)(?!率|比|占比|比例|概率|(?:的)?(?:问题|原因|缺陷|根因|bug))|(?<!\b(?:0|no|zero|without)\s+)\b(?:not\s+(?:pass(?:ed|ing)?|ready|done|completed?|approved|accepted|verified)|did\s+not\s+pass|didn't\s+pass|fail(?:ed|ing|ure)?(?![ \t]*(?:rates?|ratios?)\b)|reject(?:ed)?|needs?\s+rework|rework\s+required)\b/iu;
const MEMBER_DELIVERY_AFFIRM_RE =
  /(?<!(?:未|不|没|没有|尚未|暂未|未能|并未|无法|不能|不可|不予|拒绝|撤回|取消|暂不|先不)[ \t]*(?:予|能|可)?[ \t]*(?:正式)?)(?:(?:已|已经|正式|确认|核对|核验|验证|复核)[ \t]*(?:正式)?(?:交付|发布|上线|完成|通过|合入|采纳|就绪|合规|生效|定稿|结清)|(?:交付|发布|上线|完成|通过|合入|采纳|就绪|合规|正常|生效|定稿|结清|已修复|已解决|已实现|已输出|已生成))|(?<!有|存在)无误|(?<!\b(?:not|never|no|cannot|can't|don't|do\s+not|didn't|did\s+not|hasn't|haven't|isn't|aren't|wasn't|weren't)\s+(?:yet\s+)?)\b(?:deliver(?:ed)?|publish(?:ed)?|shipped|deployed|completed?|pass(?:ed)?|approved|accepted|verified|resolved|fixed|implemented|ready|done|lgtm)\b/iu;
const BARE_RELAY_ACK_ONLY_RE =
  /^(?:已)?收到[^，,。；;\n]{0,28}?(?:回传|汇报|报告|通知|消息)[!！。.,，\s]*$/iu;
const COMBINED_CONTRAST_SPLIT_RE =
  /\s*(?=(?:但(?:是)?|不过|然而|而|却|至于|另外|\b(?:but|however|while|whereas)\b))/iu;
const QUERY_ONLY_TOOL_NAME_RE =
  /^(?:kulo_(?:status|tasks|inspect|inspect_asset|inspect_staged_diff|list_tickets|ticket_status|history_search|memory_recall)|list_tickets|get_status)$/i;

export function resolveCombinedRelayGroup(st: Readonly<{ tickets: Record<string, TicketRecord> }>, t: TicketRecord): TicketRecord[] {
  const rec = t.finalRelay?.runEpoch === t.runEpoch ? t.finalRelay : undefined;
  if (!rec) return [t];
  if (rec.combined?.length) {
    const peers = rec.combined
      .map((ref) => st.tickets[ref.ticketId])
      .filter((p): p is TicketRecord => Boolean(p && p.originConversationId === t.originConversationId));
    return peers.length ? [t, ...peers] : [t];
  }
  const pRef = rec.combinedPrimary;
  let primary = pRef ? st.tickets[pRef.ticketId] : undefined;
  if (!primary || !primary.finalRelay?.combined?.some((c) => c.ticketId === t.id)) {
    primary = Object.values(st.tickets).find((p) =>
      p.id !== t.id && p.originConversationId === t.originConversationId
      && p.finalRelay?.runEpoch === p.runEpoch && p.finalRelay.combined?.some((c) => c.ticketId === t.id),
    );
  }
  if (!primary) return [t];
  const peers = (primary.finalRelay?.combined ?? [])
    .map((ref) => st.tickets[ref.ticketId])
    .filter((p): p is TicketRecord => Boolean(p && p.originConversationId === primary!.originConversationId));
  return peers.length ? [primary, ...peers] : [t];
}

function combinedOrdinalMatcher(idx: number, groupLen: number): RegExp | undefined {
  // Strictly require ticket-referential context so ordinary technical phrases like "首个请求超时" never match (`#109` Row 6b).
  if (idx === 0) {
    return /第\s*(?:1|一)\s*单|(?<!(?:修复|处理|解决|优化|重构|支持|校验|排查|兼容|覆盖|拦截)[了过]?[ \t]*)首单(?=$|[\s,，。；;！!？?：:、)）\]】」』"'`*_]|和|与|及|以及|连同|还有|均|都|也|仍|全部(?:通过|完成|交付|未通过|失败|结清|就绪)|已经|尚未|暂未|还未|还没|最终|目前|当前|暂时|暂不|先不|依然|仍然|同样|一并|同时|分别|各自|双双|正式|(?:已|未|不|没)(?:经|有|能|予)?(?:正式)?(?:通过|完成|交付|验收|整改|修复|解决|合入|上线|结清|复核|核验|就绪|处理|驳回|打回|重做|关闭)|(?:正常|顺利|成功)(?:交付|完成|通过|合入|上线)|(?:通过|失败)(?!率|比|占比|比例)|(?:完成|交付|验收|整改|驳回|打回|重做|暂停|延期|关闭|阻塞|就绪)(?!(?:率|比|流程|接口|服务|模块|系统|逻辑|策略|规则))|(?:在)?(?:(?:接口|系统|模块|服务|集成|回归|单元|端到端|联调|验收)?(?:测试|单测)(?![ \t]*(?:环境|集群|服|服务器|机|库|数据库|账号|用户|数据|包|域名|地址|链接|入口|页面|模块|服务|接口|系统|平台|中心|工具|框架|脚本|桩|网关|渠道))|(?:接口|集成|回归|单元|联调|验收)?(?:联调|验收|复核))(?:中|均|都|未|已|不|通过|失败)|的(?:验收|测试|单测|接口测试|系统测试|集成测试|回归测试|复核|整改|修改|修复|改动|结果|成果|交付|报告|回执|问题|代码|构建))|(?:第\s*(?:1|一)|首)\s*(?:个|项)\s*(?:任务|工单|子任务|委派|事项)|\b(?:first|1st)\s+(?:task|ticket|subtask|assignment)\b/iu;
  }
  if (idx === 1) {
    return groupLen === 2
      ? /第\s*(?:2|二)\s*单|另一单|(?:第\s*(?:2|二)|另一)\s*(?:个|项)\s*(?:任务|工单|子任务|委派|事项)|\b(?:second|2nd|the\s+other)\s+(?:task|ticket|subtask|assignment)\b/iu
      : /第\s*(?:2|二)\s*单|第\s*(?:2|二)\s*(?:个|项)\s*(?:任务|工单|子任务|委派|事项)|\b(?:second|2nd)\s+(?:task|ticket|subtask|assignment)\b/iu;
  }
  if (idx === 2) {
    return /第\s*(?:3|三)\s*单|第\s*(?:3|三)\s*(?:个|项)\s*(?:任务|工单|子任务|委派|事项)|\b(?:third|3rd)\s+(?:task|ticket|subtask|assignment)\b/iu;
  }
  return undefined;
}

export function extractDistinctMemberMarkers(m: TicketRecord, group: readonly TicketRecord[]): string[] {
  const others = group.filter((o) => o.id !== m.id);
  const rawNames = [m.memberExecution?.name, m.agentAssignment?.requestedName, m.role]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s && s.length >= 2));
  const cleanTitle = (t: string) => t.replace(/^[^:：]{1,20}[:：]\s*/, "").replace(/^子任务\s*T-\S+\s*/i, "").trim();
  const ownTitle = cleanTitle(m.title);
  const coreTitle = ownTitle.replace(/^(?:修复|优化|重构|实现|新增|更新|检查|核查|排查|处理|完善|调整|补充|编写|开发|支持|解决)\s*/u, "").trim();
  const domainStem = /^([\p{Script=Han}A-Za-z0-9]{2,6}?)(?:模块|功能|页面|服务|接口|组件|流程|系统|部分|逻辑|账单|令牌|预热|索引)/u.exec(coreTitle)?.[1];
  const subjectPrefix = /^([\p{L}\p{N}_-]{2,12}?(?:模块|功能|页面|服务|接口|组件|流程|账单|认证|计费|权限))/u.exec(coreTitle)?.[1]
    ?? /^([\p{L}\p{N}_-]{2,12}?(?:模块|功能|页面|服务|接口|组件|流程|账单|认证|计费|权限))/u.exec(m.latestReport?.summary ?? "")?.[1];
  const cands = [
    ...rawNames,
    ...(ownTitle.length >= 2 ? [ownTitle] : []),
    ...(coreTitle.length >= 2 ? [coreTitle] : []),
    ...(subjectPrefix ? [subjectPrefix] : []),
    ...(domainStem && domainStem.length >= 2 ? [domainStem] : []),
  ];
  return [...new Set(cands)].filter((token) => {
    const low = token.toLowerCase();
    return !others.some((o) =>
      [o.memberExecution?.name, o.agentAssignment?.requestedName, o.role, cleanTitle(o.title), o.goal, o.latestReport?.summary]
        .some((f) => f?.toLowerCase().includes(low)),
    );
  });
}

export function resolveReplyAttributionGroup(
  st: Readonly<{ tickets: Record<string, TicketRecord> }>,
  t: TicketRecord,
  replyText?: string,
  includeDeliverableMatchedPeers = false,
): TicketRecord[] {
  const base = resolveCombinedRelayGroup(st, t);
  if (!replyText?.trim()) return base;
  const seen = new Set(base.map((m) => m.id));
  const out = [...base];
  for (const o of Object.values(st.tickets)) {
    if (seen.has(o.id) || o.originConversationId !== t.originConversationId) continue;
    if (containsExactTicketId(replyText, o.id) || (includeDeliverableMatchedPeers && o.status === "ready" && matchesCurrentDeliverableContent(replyText, o))) {
      seen.add(o.id);
      out.push(o);
    }
  }
  return out;
}

export function extractCombinedMemberReplySlice(
  replyText: string,
  member: TicketRecord,
  group: readonly TicketRecord[],
  _turnToolTexts: readonly string[] = [],
): { covered: boolean; scopedText?: string; deferred?: boolean; rejected?: boolean; globalAmbiguousRejection?: boolean } {
  const trimmed = replyText.trim();
  if (!trimmed) return { covered: false };
  let effGroup = group;
  if (effGroup.length <= 1) {
    const mentionedIds = [...new Set((trimmed.match(/\bT-(?:[A-Z0-9]+-)*\d+\b/gi) ?? []).map((s) => s.toUpperCase()))];
    if (mentionedIds.length > 0 && !containsExactTicketId(trimmed, member.id)) return { covered: false };
    if (mentionedIds.length >= 2) {
      effGroup = [
        member,
        ...mentionedIds
          .filter((id) => id !== member.id.toUpperCase())
          .map((id) => ({ ...member, id, title: "", goal: "", role: "", memberExecution: undefined, agentAssignment: undefined, latestReport: undefined })),
      ];
    } else {
      const scrubbed = sanitizeBenignZeroFailureTokens(stripHistoricalResolvedClauses(trimmed));
      const deferred = isDeferredReviewReply(trimmed) || WITHHELD_OR_DEFERRED_DELIVERY_RE.test(scrubbed);
      const rejected = Boolean(detectReviewRejectionGap(trimmed)) || MEMBER_REJECTED_OR_FAILED_RE.test(scrubbed);
      const hasPositive = !BARE_RELAY_ACK_ONLY_RE.test(trimmed)
        && (!containsExactTicketId(trimmed, member.id) || matchesCurrentDeliverableContent(trimmed, member) || MEMBER_DELIVERY_AFFIRM_RE.test(scrubbed));
      return { covered: !deferred && !rejected && hasPositive, scopedText: trimmed, deferred, rejected };
    }
  }
  const useOrdinals = effGroup.length === group.length;
  const markersByMember = new Map<string, { idx: number; tokens: string[]; ordRe?: RegExp }>();
  effGroup.forEach((m, idx) => {
    markersByMember.set(m.id, {
      idx,
      tokens: extractDistinctMemberMarkers(m, effGroup),
      ordRe: useOrdinals ? combinedOrdinalMatcher(idx, effGroup.length) : undefined,
    });
  });
  const mentionedIn = (clause: string): Set<string> => {
    const contentHits = new Set<string>(), sharedContentHits = new Set<string>();
    const idNeutralClause = clause.replace(/\bT-(?:[A-Z0-9]+-)*\d+\b/gi, " ");
    for (const m of effGroup) {
      if (matchesCurrentDeliverableContent(clause, m)) contentHits.add(m.id);
      if (matchesCurrentDeliverableContent(idNeutralClause, m)) sharedContentHits.add(m.id);
    }
    const sharedDeliverableClause = sharedContentHits.size > 1;
    // Strip matched shared deliverable fragments (using ID-neutral detection) before testing ordinals (`#122` Row 6b).
    let nonSharedText = clause;
    if (sharedDeliverableClause) {
      const frags: string[] = [];
      for (const mid of sharedContentHits) {
        const m = effGroup.find((x) => x.id === mid);
        for (const raw of [m?.latestReport?.deliverable, m?.latestReport?.summary]) {
          if (!raw?.trim()) continue;
          const cleanWhole = raw.trim().replace(/^[\s，,。；;！!？?：:]+|[\s，,。；;！!？?：:]+$/gu, "");
          if (cleanWhole.length >= 6) frags.push(cleanWhole);
          for (const seg of raw.split(/[\n\r；;。！!？?，,]+/u)) {
            const c = seg.trim().replace(/^[\s：:]+|[\s：:]+$/gu, "");
            if (c.length >= 6) frags.push(c);
          }
        }
      }
      frags.sort((a, b) => b.length - a.length);
      for (const f of frags) nonSharedText = nonSharedText.split(f).join(" ");
      if (nonSharedText === clause) {
        const normC = idNeutralClause.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
        if (frags.some((f) => { const nf = f.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""); return nf.length >= 6 && normC === nf; })) nonSharedText = "";
      }
    }
    // When `nonSharedText` has a colon `:` / `：` and LHS already identifies a ticket subject,
    // keep ordinal matching scoped to LHS so RHS result bodies never pull in another ticket,
    // while preserving coordinated subjects like "第一单与 T-0002 均未通过验收" (`#126` Row 6b).
    let ordTargetText = nonSharedText;
    const colonIdx = nonSharedText.search(/[:：]/);
    if (colonIdx > 0) {
      const lhs = nonSharedText.slice(0, colonIdx), rhs = nonSharedText.slice(colonIdx + 1).trim();
      const lhsLow = lhs.toLowerCase();
      const lhsHasExplicit = effGroup.some((m) => {
        const info = markersByMember.get(m.id)!;
        return containsExactTicketId(lhs, m.id) || info.tokens.some((tok) => lhsLow.includes(tok.toLowerCase())) || Boolean(info.ordRe?.test(lhs));
      });
      if (lhsHasExplicit && !/^(?:和|与|及|以及|还有|并|\band\b)/iu.test(rhs)) ordTargetText = lhs;
    }
    const hasExplicitIdInClause = /\bT-(?:[A-Z0-9]+-)*\d+\b/i.test(clause);
    const explicitHits = new Set<string>(), low = clause.toLowerCase();
    for (const m of effGroup) {
      const info = markersByMember.get(m.id)!;
      const ordMatch = Boolean(info.ordRe && (hasExplicitIdInClause ? isCoordinatedOrdinalWithId(ordTargetText, info.ordRe) : info.ordRe.test(ordTargetText)));
      if (containsExactTicketId(clause, m.id) || info.tokens.some((tok) => low.includes(tok.toLowerCase())) || ordMatch) {
        explicitHits.add(m.id);
      }
    }
    if (explicitHits.size > 0) return explicitHits;
    return contentHits.size === 1 ? contentHits : new Set<string>();
  };
  // Preserve single-newline-wrapped metric counts across digits, test nouns & status words (`#118` Row 7a).
  const metricNormalized = normalizeWrappedMetricNewlines(trimmed);
  const subClauses: Array<{ text: string; sepBefore: string }> = [];
  const rawParts = metricNormalized.split(/([\n\r；;。！!？?，,]+)/u);
  for (let i = 0; i < rawParts.length; i += 2) {
    const p = rawParts[i]?.trim() ?? "";
    const sepBefore = i > 0 ? (rawParts[i - 1] ?? "；") : "";
    if (!p) continue;
    const contrastParts = p.split(COMBINED_CONTRAST_SPLIT_RE).map((x) => x.trim()).filter(Boolean);
    if (contrastParts.length > 1 && contrastParts.slice(1).some((cp) => mentionedIn(cp).size > 0)) {
      contrastParts.forEach((cp, ci) => subClauses.push({ text: cp, sepBefore: ci === 0 ? sepBefore : "，" }));
    } else {
      subClauses.push({ text: p, sepBefore });
    }
  }
  const memberById = new Map(effGroup.map((m) => [m.id, m]));
  const { anyExplicit, perMember, partitiveVeto, partitivePartial } = attributeCombinedSubClauses({
    subClauses,
    groupIds: effGroup.map((m) => m.id),
    mentionedIn,
    classifyClause: (text, explicitHits) => {
      const scrub = sanitizeBenignZeroFailureTokens(stripHistoricalResolvedClauses(text));
      const veto = Boolean(detectReviewRejectionGap(text)) || MEMBER_REJECTED_OR_FAILED_RE.test(scrub)
        || isDeferredReviewReply(text) || WITHHELD_OR_DEFERRED_DELIVERY_RE.test(scrub);
      const verdictText = stripArtifactGenPhrases(text);
      const verdictScrub = sanitizeBenignZeroFailureTokens(stripHistoricalResolvedClauses(verdictText));
      const affirm = MEMBER_DELIVERY_AFFIRM_RE.test(verdictScrub)
        || Boolean(explicitHits?.size && [...explicitHits].some((id) => {
          const m = memberById.get(id);
          return Boolean(m && matchesCurrentDeliverableContent(verdictText, m));
        }));
      return { veto, affirm };
    },
  });
  if (anyExplicit) {
    if (partitiveVeto.has(member.id)) return { covered: false, globalAmbiguousRejection: true };
    if (partitivePartial.has(member.id)) return { covered: false };
    const parts = perMember.get(member.id) ?? [];
    const scopedText = parts
      .map((part, pi) => (pi === 0 ? part.text : `${part.idx === parts[pi - 1]!.idx + 1 ? part.sepBefore : "；"}${part.text}`))
      .join("")
      .trim() || undefined;
    const scrubbedScoped = scopedText ? sanitizeBenignZeroFailureTokens(stripHistoricalResolvedClauses(scopedText)) : "";
    const deferred = Boolean(scopedText && (isDeferredReviewReply(scopedText) || WITHHELD_OR_DEFERRED_DELIVERY_RE.test(scrubbedScoped)));
    const rejected = Boolean(scopedText && (detectReviewRejectionGap(scopedText) || MEMBER_REJECTED_OR_FAILED_RE.test(scrubbedScoped)));
    const hasPositive = Boolean(
      scopedText
      && !BARE_RELAY_ACK_ONLY_RE.test(scopedText)
      && (matchesCurrentDeliverableContent(scopedText, member) || MEMBER_DELIVERY_AFFIRM_RE.test(scrubbedScoped)),
    );
    const covered = Boolean(scopedText) && !deferred && !rejected && hasPositive;
    return { covered, scopedText, deferred, rejected };
  }
  const scrubbedAll = sanitizeBenignZeroFailureTokens(stripHistoricalResolvedClauses(trimmed));
  const hasGap = Boolean(detectReviewRejectionGap(trimmed)) || MEMBER_REJECTED_OR_FAILED_RE.test(scrubbedAll);
  const deferred = isDeferredReviewReply(trimmed) || WITHHELD_OR_DEFERRED_DELIVERY_RE.test(scrubbedAll);
  if (matchesFallbackWholeGroupAffirm(trimmed, effGroup.length)) {
    const hasPositive = !BARE_RELAY_ACK_ONLY_RE.test(trimmed) && MEMBER_DELIVERY_AFFIRM_RE.test(scrubbedAll);
    return { covered: !hasGap && !deferred && hasPositive, scopedText: trimmed, deferred, rejected: hasGap };
  }
  if (deferred) {
    return { covered: false, scopedText: trimmed, deferred: true };
  }
  if (hasGap) {
    return { covered: false, rejected: true, globalAmbiguousRejection: true };
  }
  return { covered: false };
}

/** Records only that the originating assistant viewed the relay (never equates non-empty text with verified delivery). */
export async function recordAssistantReview(tx: ReadTx, cid: number, requestId: string | undefined, text: string) {
  const id = /^kulo:relay:([^:]+):\d+$/.exec(requestId ?? "")?.[1];
  const trimmed = text.trim();
  if (!id || !trimmed || trimmed === "[COORDINATOR_OK]") return;
  const st = await tx.doc(KuloStateDoc);
  const t = st.tickets[id];
  if (!t || !t.delegation || !await isWorkerRelayWakeCurrent(tx, requestId, cid)) return;
  if (t.finalRelay?.runEpoch === t.runEpoch && t.finalRelay.state === "pending" && !t.finalRelayPending) {
    t.finalRelay.state = "submitted";
  }
  const validPeers: TicketRecord[] = [];
  for (const ref of t.finalRelay?.runEpoch === t.runEpoch ? (t.finalRelay.combined ?? []) : []) {
    const peer = st.tickets[ref.ticketId];
    if (!peer || peer.originConversationId !== cid || (ref.runEpoch !== undefined && peer.runEpoch !== ref.runEpoch)) continue;
    if (peer.finalRelay?.runEpoch !== peer.runEpoch || peer.finalRelay.key !== ref.key) continue;
    if (!await isWorkerRelayOriginCurrent(tx, peer)) continue;
    validPeers.push(peer);
  }
  const group = [t, ...validPeers];
  const now = Date.now();
  const applyToMember = (member: TicketRecord) => {
    if (!member.delegation) return;
    if (member.finalRelay?.runEpoch === member.runEpoch && member.finalRelay.state === "pending" && !member.finalRelayPending) {
      member.finalRelay.state = "submitted";
    }
    if (member.delegation.review?.runEpoch !== member.runEpoch) {
      member.delegation.review = { runEpoch: member.runEpoch, at: now };
    }
    const slice = extractCombinedMemberReplySlice(trimmed, member, group);
    if (slice.scopedText) {
      applyReviewObservationToVerification(member, slice.scopedText, now);
    }
    member.updatedAt = Math.max(member.updatedAt, now);
  };
  for (const member of group) applyToMember(member);
}

export async function recordTicketDeliveryInTx(
  tx: ReadTx,
  cid: number,
  ticketId: string,
  publicationRef: string,
  replyText?: string,
  turnToolTexts?: readonly string[],
) {
  const ref = publicationRef.trim();
  if (!ref || (replyText !== undefined && (!replyText.trim() || replyText.trim() === "[COORDINATOR_OK]" || isDeferredReviewReply(replyText)))) {
    return undefined;
  }
  const st = await tx.doc(KuloStateDoc);
  const t = st.tickets[ticketId];
  if (!t || !t.delegation || t.originConversationId !== cid || t.status !== "ready") return undefined;
  const receipt = t.finalRelay?.runEpoch === t.runEpoch ? t.finalRelay : undefined;
  if (!receipt) return undefined;
  if (receipt.state === "pending" && !t.finalRelayPending) {
    const reqId = receipt.combinedPrimary?.requestId ?? `kulo:relay:${t.id}:${t.runEpoch}`;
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
  const group = resolveReplyAttributionGroup(st, t, replyText, true);
  if (replyText !== undefined) {
    const slice = extractCombinedMemberReplySlice(replyText, t, group, turnToolTexts);
    if (slice.scopedText) {
      applyReviewObservationToVerification(t, slice.scopedText, now);
    }
    if (!slice.covered || slice.deferred || slice.rejected) return undefined;
  } else if (group.length >= 2) {
    const matchedInPubCall = Boolean(turnToolTexts?.some((txt) => containsExactTicketId(txt, t.id)));
    if (!matchedInPubCall) return undefined;
  }
  if (!isVerificationAcceptedForCurrentTicket(t)) return undefined;
  return writeTicketDeliveryReceipt(t, ref, now);
}

/** Claim inside the same transaction that enqueues the follow-up. Reassignment
 * keeps the original lineage and never grants another automatic repair. */
export async function claimAutomaticRework(tx: ReadTx, t: TicketRecord, requestId: string, cid: number | undefined) {
  const d = t.delegation;
  const st = await tx.doc(KuloStateDoc), owner = t.finalRelay?.combinedPrimary;
  const primary = owner && st.tickets[owner.ticketId];
  const bound = owner ? primary?.runEpoch === owner.runEpoch && requestId === `kulo:relay:${owner.ticketId}:${owner.runEpoch}`
    && primary.finalRelay?.combined?.some(ref => ref.ticketId === t.id && ref.runEpoch === t.runEpoch && ref.key === t.finalRelay?.key)
    : requestId === `kulo:relay:${t.id}:${t.runEpoch}`;
  if (!cid || !d || !bound || !await isWorkerRelayWakeCurrent(tx, requestId, cid)) {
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
  const lineage = Object.values(st.tickets).filter(other => other.delegation?.rootTicketId === d.rootTicketId);
  if (d.reworkCount >= 1 || lineage.some(other => other.delegation!.reworkCount >= 1)) {
    throw new KuloHttpError(409, "rework_limit", "这项委托已自动返工一次，请说明剩余问题并交由用户决定。");
  }
  for (const other of lineage) other.delegation!.reworkCount = 1;
}

export interface VisibleSettlementPub {
  id: number; kind: "assistant" | "publication"; text?: string;
  relayIds: ReadonlySet<string>; relayTurnTicketIds: ReadonlySet<string>;
  projectScope?: string | null; turnStartId: number; turnToolTexts: string[];
}

function extractPublicationVisibleText(data: Record<string, unknown> | undefined): string | undefined {
  const texts: string[] = [];
  if (Array.isArray(data?.parts)) {
    for (const raw of data.parts) {
      const p = asRecord(raw);
      if (typeof p?.text === "string" && p.text.trim()) texts.push(p.text.trim());
      else if (typeof p?.title === "string" && p.title.trim()) texts.push(p.title.trim());
    }
  }
  if (!texts.length && typeof data?.fallbackText === "string" && data.fallbackText.trim()) {
    texts.push(data.fallbackText.trim());
  }
  const joined = texts.join("\n").trim();
  return joined && joined !== "[COORDINATOR_OK]" ? joined : undefined;
}

function extractVisibleAssistantText(e: EntryRecord): string | undefined {
  if (!AssistantEntry.is(e)) return undefined;
  const d = asRecord(e.data);
  if (d?.detachedReview || d?.memberUpdate) return undefined;
  if (e.model?.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "toolCall"))) return undefined;
  const parts: string[] = [];
  for (const m of e.model ?? []) {
    if (m.role !== "assistant") continue;
    if (typeof m.content === "string") parts.push(m.content);
    else if (Array.isArray(m.content)) for (const p of m.content) if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
  }
  const text = parts.join("\n").trim();
  return text && text !== "[COORDINATOR_OK]" ? text : undefined;
}

export function collectVisibleSettlementPubs(entriesAsc: readonly EntryRecord[], conversationId: number): VisibleSettlementPub[] {
  const visiblePubs: VisibleSettlementPub[] = [];
  let lastFinalAsstId = 0;
  let curTurnToolTexts: string[] = [];
  let curTurnRelayTicketIds = new Set<string>();
  let callTextsByCallId = new Map<string, string[]>();
  let toolNameByCallId = new Map<string, string>();
  const recordCallText = (cid: unknown, payload: string) => {
    if (typeof cid !== "string" || !cid.trim()) return;
    const key = cid.trim(), list = callTextsByCallId.get(key) ?? [];
    list.push(payload);
    callTextsByCallId.set(key, list);
  };
  for (const e of entriesAsc) {
    if (WorkerRelayEntry.is(e)) {
      const d = asRecord(e.data);
      if (typeof d?.ticketId === "string" && d.ticketId) curTurnRelayTicketIds.add(d.ticketId);
      if (Array.isArray(d?.combinedMembers)) {
        for (const m of d.combinedMembers) {
          const mr = asRecord(m);
          if (typeof mr?.ticketId === "string" && mr.ticketId) curTurnRelayTicketIds.add(mr.ticketId);
        }
      }
      continue;
    }
    if (ToolResultEntry.is(e)) {
      const d = asRecord(e.data);
      const rawCid = typeof (d?.toolCallId ?? d?.callId) === "string" ? String(d?.toolCallId ?? d?.callId).trim() : "";
      const tName = (typeof (d?.toolName ?? d?.name) === "string" ? String(d?.toolName ?? d?.name).trim() : "")
        || (rawCid ? (toolNameByCallId.get(rawCid) ?? "") : "");
      if (QUERY_ONLY_TOOL_NAME_RE.test(tName)) continue;
      const serialized = JSON.stringify(e.data ?? "") + " " + JSON.stringify(e.model ?? "");
      const distinctIds = new Set((serialized.match(/\bT-(?:[A-Z0-9]+-)*\d+\b/gi) ?? []).map((s) => s.toUpperCase()));
      if (distinctIds.size <= 1) curTurnToolTexts.push(serialized);
      recordCallText(d?.toolCallId ?? d?.callId, serialized);
      for (const m of e.model ?? []) {
        const mr = asRecord(m);
        recordCallText(mr?.toolCallId, serialized);
      }
      continue;
    }
    if (AssistantEntry.is(e)) {
      for (const m of e.model ?? []) {
        if (m.role === "assistant" && Array.isArray(m.content)) {
          for (const p of m.content) {
            if (p.type === "toolCall" && typeof p.id === "string") {
              const tName = typeof p.name === "string" ? p.name.trim() : "";
              if (tName) toolNameByCallId.set(p.id.trim(), tName);
              if (!QUERY_ONLY_TOOL_NAME_RE.test(tName)) recordCallText(p.id, JSON.stringify(p.arguments ?? ""));
            }
          }
        }
      }
    }
    const text = extractVisibleAssistantText(e);
    if (text !== undefined) {
      const data = asRecord(e.data);
      const rawIds = data?.relayRequestIds;
      const relayIds = new Set<string>(Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === "string") : []);
      const rawProj = data?.projectScope;
      const pScope = rawProj === null ? null : typeof rawProj === "string" ? rawProj : undefined;
      visiblePubs.push({
        id: Number(e.id), kind: "assistant", text, relayIds, relayTurnTicketIds: new Set(curTurnRelayTicketIds),
        projectScope: pScope, turnStartId: lastFinalAsstId, turnToolTexts: curTurnToolTexts,
      });
      lastFinalAsstId = Number(e.id);
      curTurnToolTexts = [];
      curTurnRelayTicketIds = new Set();
      callTextsByCallId = new Map();
      toolNameByCallId = new Map();
    } else if (e.kind === "kulo.content_publication") {
      const data = asRecord(e.data), src = asRecord(data?.source);
      if (Number(src?.conversationId) === conversationId && typeof src?.callId === "string" && src.callId.trim()) {
        const rawProj = data?.projectScope;
        const pScope = rawProj === null ? null : typeof rawProj === "string" ? rawProj : undefined;
        const rawIds = data?.relayRequestIds;
        const relayIds = new Set<string>(Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === "string") : []);
        const pubText = extractPublicationVisibleText(data);
        const ownCallTexts = callTextsByCallId.get(src.callId.trim()) ?? [];
        visiblePubs.push({
          id: Number(e.id), kind: "publication", text: pubText, relayIds, relayTurnTicketIds: new Set(curTurnRelayTicketIds),
          projectScope: pScope, turnStartId: lastFinalAsstId, turnToolTexts: ownCallTexts,
        });
      }
    }
  }
  return visiblePubs;
}

export function resolveExpectedTicketProjectScope(t: Ticket, projectsDoc: Readonly<KuloProjectsState>): string | null | undefined {
  const pid = t.originProjectId !== undefined ? t.originProjectId : (t.projectId ?? null);
  if (pid == null) return null;
  const proj = projectsDoc.projects?.[pid];
  if (!proj) return pid;
  if (!hasValidProjectGrant(proj) || projectsDoc.needsAuthorization?.[pid] || projectsDoc.errors?.[pid] || projectsDoc.cleanup?.[`${proj.deviceId}:${pid}`]) {
    return undefined;
  }
  const bound: ProjectRecord = t.projectId === pid && t.directoryId && typeof t.grantRevision === "number"
    ? { ...proj, directoryId: t.directoryId, workspaceDir: t.workspaceDir || proj.workspaceDir, grantRevision: t.grantRevision }
    : proj;
  return projectScopeKey(bound);
}

function readDispatchedOwnTicketIdFromObj(raw: unknown): string | undefined {
  const o = asRecord(raw), d = asRecord(o?.details);
  const direct = o?.ticket_id ?? o?.ticketId ?? asRecord(o?.ticket)?.id ?? d?.ticket_id ?? d?.ticketId ?? asRecord(d?.ticket)?.id;
  return typeof direct === "string" && direct.trim() ? direct.trim() : undefined;
}

function extractDispatchedOwnTicketId(e: EntryRecord): string | undefined {
  const fromData = readDispatchedOwnTicketIdFromObj(e.data);
  if (fromData) return fromData;
  for (const m of e.model ?? []) {
    const mr = asRecord(m), fromMsg = readDispatchedOwnTicketIdFromObj(mr) ?? readDispatchedOwnTicketIdFromObj(mr?.details);
    if (fromMsg) return fromMsg;
    const c = mr?.content;
    const text = typeof c === "string" ? c.trim()
      : Array.isArray(c) ? c.map((p) => (asRecord(p)?.type === "text" && typeof asRecord(p)?.text === "string" ? String(asRecord(p)!.text) : "")).join("\n").trim() : "";
    if (!text) continue;
    if (text.startsWith("{")) {
      try { const parsed = readDispatchedOwnTicketIdFromObj(JSON.parse(text)); if (parsed) return parsed; } catch { /* ignore */ }
    } else if (/^T-(?:[A-Z0-9]+-)*\d+$/i.test(text)) return text;
  }
  return undefined;
}

export function resolveTicketSettlementAnchor(
  t: Ticket, entriesAsc: readonly EntryRecord[], isInline: boolean, ownReqId: string, effReqId: string,
): { anchorId?: number; followUpMinId?: number; boundReqIds: Set<string> } {
  const boundReqIds = new Set<string>([ownReqId, effReqId]);
  let anchorId: number | undefined;
  if (isInline) {
    // Strictly bind `claimed_inline` anchor to the ORIGINAL `kulo_dispatch` result whose OWN created `ticket_id`/`ticket.id`
    // equals `t.id` (never matching `reviewTicketId` / `parentTicketId` references or falling back to `sourceEntryId`, `#109` Row 6a).
    const toolNameByCallId = new Map<string, string>();
    for (const e of entriesAsc) {
      if (AssistantEntry.is(e)) {
        for (const m of e.model ?? []) {
          if (m.role === "assistant" && Array.isArray(m.content)) {
            for (const p of m.content) {
              if (p.type === "toolCall" && typeof p.id === "string" && typeof p.name === "string" && p.name.trim()) {
                toolNameByCallId.set(p.id.trim(), p.name.trim());
              }
            }
          }
        }
        continue;
      }
      if (!ToolResultEntry.is(e)) continue;
      const d = asRecord(e.data);
      const rawCid = typeof (d?.toolCallId ?? d?.callId) === "string" ? String(d?.toolCallId ?? d?.callId).trim() : "";
      let tName = typeof (d?.toolName ?? d?.name) === "string" ? String(d?.toolName ?? d?.name).trim() : "";
      if (!tName) {
        for (const m of e.model ?? []) {
          const mr = asRecord(m);
          if (typeof mr?.toolName === "string" && mr.toolName.trim()) { tName = mr.toolName.trim(); break; }
          if (!rawCid && typeof mr?.toolCallId === "string" && toolNameByCallId.has(mr.toolCallId.trim())) {
            tName = toolNameByCallId.get(mr.toolCallId.trim())!;
            break;
          }
        }
      }
      if (!tName && rawCid) tName = toolNameByCallId.get(rawCid) ?? "";
      if (tName ? tName !== "kulo_dispatch" : Boolean(Array.isArray(d?.tickets) || d?.action === "inspect" || d?.action === "status")) continue;
      const ownId = extractDispatchedOwnTicketId(e);
      if (ownId && ownId.toUpperCase() === t.id.toUpperCase()) { anchorId = Number(e.id); break; }
    }
    return { anchorId, followUpMinId: anchorId ?? t.agentAssignment?.sourceEntryId ?? t.memberExecution?.sourceEntryId ?? 0, boundReqIds };
  }
  const receipt = t.finalRelay!;
  const curDelivRev = computeDeliverableRevision(t);
  for (const e of entriesAsc) {
    if (!WorkerRelayEntry.is(e) && !CoordinatorEventEntry.is(e)) continue;
    const d = asRecord(e.data);
    const directMatch = d?.requestId === ownReqId || d?.requestId === effReqId || (d?.ticketId === t.id && !d?.requestId);
    const memberMatch = (Array.isArray(d?.combinedMembers) ? d.combinedMembers : undefined)?.map(asRecord).find((m) =>
      m?.ticketId === t.id && (m.runEpoch === undefined || Number(m.runEpoch) === t.runEpoch)
      && (typeof m.relayKey !== "string" || m.relayKey === receipt.key)
      && (typeof m.deliverableRevision !== "string" || m.deliverableRevision === curDelivRev || receipt.viewKey !== undefined),
    );
    if (directMatch || memberMatch) {
      if (directMatch && typeof d?.relayKey === "string" && d.ticketId === t.id && d.relayKey !== receipt.key) continue;
      anchorId = Number(e.id);
      if (typeof d?.requestId === "string" && d.requestId) boundReqIds.add(d.requestId);
    }
  }
  return { anchorId, followUpMinId: anchorId ?? t.agentAssignment?.sourceEntryId ?? t.memberExecution?.sourceEntryId, boundReqIds };
}
