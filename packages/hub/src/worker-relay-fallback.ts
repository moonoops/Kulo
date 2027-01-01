import type { Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { executionInputsCurrent } from "./execution-context-grant.js";
import { isInternalAssignment } from "./execution-wait-guard.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloProjectsDoc, type KuloProjectsState } from "./projects.js";
import { KuloSettingsDoc } from "./settings.js";
import { isActiveSettingsConversation, parseSettingsTopicConversationId, SettingsAssistantDoc, type SettingsAssistantState } from "./settings-doc.js";
import { KuloStateDoc, ownRecordValue, type KuloDurableState } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { isTicketClosed } from "./ticket-card-view.js";
import { executorGrantKey } from "./worker-model.js";
import { matchesWorkerProjectGrant } from "./worker-project-scope.js";
import { memberBindingBlock } from "./workspace-binding.js";
import { workspaceMemoryGrantCurrent } from "./workspace-memory-grant.js";
import { workspaceSpeakerEnabled } from "./workspace-system-agents.js";
import { workspaceTopic } from "./workspace-topic.js";

type Ticket = Readonly<P.TicketRecord>;
type ReadTx = Pick<Tx, "doc">;

export interface FallbackRelayScope {
  state: Readonly<KuloDurableState>;
  projects?: Readonly<KuloProjectsState>;
  settings?: Readonly<SettingsAssistantState>;
}

export interface KuloFallbackRelayTarget {
  rootConvId: number;
  originLabel?: string;
}

export interface FallbackRelayChecks {
  matchesRun: (live: Ticket, expected: Ticket) => boolean;
  relayKey: (t: Ticket) => string;
}

/**
 * Pure synchronous check for whether a ticket's result may be relayed to the
 * active Kulo main conversation (`root`) when its original conversation is
 * archived or switched sessions/models. Directory/project grants, non-deleted
 * origin identity, and ticket integrity remain strictly enforced.
 */
export function kuloFallbackOriginState(
  scope: FallbackRelayScope, t: Ticket, opts?: { allowClosed?: boolean },
): KuloFallbackRelayTarget | undefined {
  const { state: st, projects, settings } = scope;
  if (t.status === "stopped" || (!opts?.allowClosed && isTicketClosed(t))) return;
  const plan = t.schedule?.plan;
  if (t.schedule?.deletedAt !== undefined || plan?.cancelledAt || plan?.pauseReason || plan?.stopRequestedAt) return;
  if (isInternalAssignment(t)) return;
  const workerTicket = ownRecordValue(st.conversationToTicket, String(t.workerConversationId));
  if (workerTicket && workerTicket !== t.id) return;

  const cid = t.originConversationId;
  if (!cid || !Number.isSafeInteger(cid) || cid < 1
    || ownRecordValue(st.conversationToTicket, String(cid))
    || ownRecordValue(st.conversationToSubagent, String(cid))) return;
  // Never infer unbound legacy tickets without an explicit recorded owner binding.
  if (!t.relayOwnerKey && !t.delegation && !t.relayAssistant) return;
  if (t.delegation && t.delegation.executor.bindingKey !== executorGrantKey(t)) return;

  const mapped = ownRecordValue(st.conversationToTopic, String(cid));
  const topicId = t.originTopicId ?? mapped;
  const sid = parseSettingsTopicConversationId(topicId);
  let originLabel: string | undefined;

  if (sid !== null) {
    if (mapped || sid !== cid || !isActiveSettingsConversation(cid, settings)) return;
    originLabel = "设置助手";
  } else {
    const lane = st.workspaceLanes?.[cid];
    if (lane && (!t.memberExecution || t.memberExecution.authorId !== lane.memberId)) return;
    const topic = lane ? workspaceTopic(st, cid) : ownRecordValue(st.topics, topicId);
    if (!topic || topic.deletedAt !== undefined || topic.id !== topicId || mapped !== topic.id || topic.conversationId !== cid) return;
    if (topic.projectId && topic.projectId !== t.projectId) return;
    if (t.originProjectId !== undefined && t.originProjectId !== (topic.projectId ?? null)) return;
    if (t.projectId !== undefined) {
      const collab = topic.collaboration;
      if (collab && collab.kind !== "direct" && topic.id !== "root") {
        if (!P.matchesTopicDirectory(topic, t.projectId, t.grantRevision)) return;
      } else if (!collab && topic.id !== "root") {
        if (topic.projectId !== t.projectId) return;
      }
    }
    originLabel = topic.id === "root" || topic.master || topic.archivedFromRoot ? undefined : topic.title?.trim() || undefined;
  }

  if (!matchesWorkerProjectGrant(projects, t)) return;

  const root = ownRecordValue(st.topics, "root");
  if (!root || root.deletedAt != null || root.archived || root.archivedFromRoot) return;
  if (!Number.isSafeInteger(root.conversationId) || root.conversationId < 1) return;
  if (!workspaceSpeakerEnabled(st, root)) return;

  return { rootConvId: root.conversationId, originLabel };
}

/**
 * Full transactional eligibility check for routing an undeliverable worker
 * result to Kulo's active main conversation (`root`).
 */
export async function resolveKuloFallbackRelayInTx(
  tx: ReadTx,
  expected: Ticket,
  checks: FallbackRelayChecks,
): Promise<KuloFallbackRelayTarget | undefined> {
  const [state, projects, settings, cfg] = await Promise.all([
    tx.doc(KuloStateDoc),
    tx.doc(KuloProjectsDoc),
    tx.doc(SettingsAssistantDoc),
    tx.doc(KuloSettingsDoc),
  ]);
  const t = ownRecordValue(state.tickets, expected.id);
  if (!t || !checks.matchesRun(t, expected)) return;
  const target = kuloFallbackOriginState({ state, projects, settings }, t);
  if (!target) return;
  if (t.delegation?.executor.accountRef
    && (!t.delegation.executor.clientId || t.delegation.executor.accountRef !== cfg.externalClients?.[t.delegation.executor.clientId]?.accountRef)) return;
  if ((t.executionVersion !== undefined || t.memberExecution) && memberBindingBlock(t, cfg.externalClients, cfg.model)) return;
  if (t.externalExecution && t.externalExecution.memoryScope !== await nativeMemoryScopeInTx(tx)) return;
  const memory = t.memberExecution?.memoryGrant || t.memberExecution?.prerequisites?.some(p => ownRecordValue(state.tickets, p.ticketId)?.memberExecution?.memoryGrant)
    ? await tx.doc(BuiltinMemoryDoc) : undefined;
  if (t.memberExecution?.memoryGrant && !workspaceMemoryGrantCurrent(state, t.memberExecution, memory!)) return;
  if (!await executionInputsCurrent(tx, t, checks.relayKey)) return;
  for (const ref of t.memberExecution?.prerequisites ?? []) {
    const prior = ownRecordValue(state.tickets, ref.ticketId);
    const priorKeyOk = prior?.finalRelay?.key === ref.key
      && (checks.relayKey(prior) === ref.key || (prior.finalRelay?.viewKey !== undefined && prior.finalRelay.viewKey === checks.relayKey(prior)));
    if (!prior || prior.originConversationId !== t.originConversationId
      || prior.memberExecution?.sourceEntryId !== t.memberExecution?.sourceEntryId
      || prior.status !== "ready" || prior.finalRelay?.state === "withheld" || prior.runEpoch !== ref.runEpoch || !priorKeyOk
      || !matchesWorkerProjectGrant(projects, prior)
      || (prior.memberExecution?.memoryGrant && !workspaceMemoryGrantCurrent(state, prior.memberExecution, memory!))) {
      return;
    }
  }
  return target;
}

export async function isWorkerFallbackRelayCurrentInTx(
  tx: ReadTx,
  expected: Ticket,
  fallbackConvId: number,
  checks: FallbackRelayChecks,
): Promise<boolean> {
  const target = await resolveKuloFallbackRelayInTx(tx, expected, checks);
  return Boolean(target && target.rootConvId === fallbackConvId);
}

/**
 * Pure synchronous check confirming that a ticket's committed fallback relay
 * still belongs to the currently active Kulo main conversation with valid
 * directory grants and intact receipt fingerprint.
 */
export function isActiveFallbackRelay(
  scope: FallbackRelayScope,
  t: Ticket,
  relayKey: (ticket: Ticket) => string,
): boolean {
  const receipt = t.finalRelay;
  if (!receipt || receipt.state !== "submitted" || receipt.fallbackConversationId === undefined) return false;
  if (receipt.runEpoch !== t.runEpoch || !t.latestReport) return false;
  if (t.activeTaskId !== undefined && t.activeTaskId !== receipt.taskId) return false;
  const topic = ownRecordValue(scope.state.topics, t.originTopicId);
  const fingerprint = receipt.viewKey ?? receipt.key;
  if (relayKey(t) !== fingerprint && !(topic && topic.archivedFromRoot && relayKey({ ...t, originTopicId: "root" }) === fingerprint)) {
    return false;
  }
  const target = kuloFallbackOriginState(scope, t, { allowClosed: true });
  return Boolean(target && target.rootConvId === receipt.fallbackConversationId);
}

/** Check whether a previously fallback-relayed root conversation has since been archived. */
export function isArchivedFallbackRoot(state: Readonly<KuloDurableState>, fallbackConvId: number): boolean {
  const mapped = ownRecordValue(state.conversationToTopic, String(fallbackConvId));
  const topic = mapped ? ownRecordValue(state.topics, mapped) : undefined;
  return Boolean(topic && topic.deletedAt === undefined && topic.conversationId === fallbackConvId && topic.archivedFromRoot);
}
