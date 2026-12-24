import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import type { AssistantDurableState } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord } from "./core/validation.js";
import {
  CoordinatorEventEntry, isActiveRootConversation, isLegacyInternalUserEntry,
  MediaRelayEntry, WorkerRecoveryEntry, WorkerRelayEntry, WorkerWatchdogEntry,
  type KuloDurableState,
} from "./state.js";

/** Unforgeable in-process capability branding narrow root `kulo_schedule(plan_*)` calls. */
export const ROOT_SCHEDULE_PLAN_GATE = Symbol("kulo.root.schedule.plan");

export interface ScheduleCaller {
  conversationId: number;
  topicId: string;
  callerId: string;
  isWorker: boolean;
  isManagement: boolean;
  isAutomaticTurn: boolean;
}

export interface ScheduleTargetScope {
  topicId?: string;
  explicitOwnerId?: string;
}

export function scheduleAuthorityDenied(
  message = "当前会话无权读取或修改该目标的定时与关注计划。",
): KuloHttpError {
  return new KuloHttpError(403, "workspace_scope_denied", message);
}

const isFinalAssistantTurnBoundary = (e: EntryRecord): boolean =>
  AssistantEntry.is(e)
  && !e.model?.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "toolCall"));

export function isAutomaticScheduleTurnEntry(e: EntryRecord): boolean {
  if (
    CoordinatorEventEntry.is(e)
    || WorkerRelayEntry.is(e)
    || WorkerRecoveryEntry.is(e)
    || WorkerWatchdogEntry.is(e)
    || MediaRelayEntry.is(e)
    || isLegacyInternalUserEntry(e)
  ) {
    return true;
  }
  const data = asRecord(e.data);
  if (typeof data?.requestId === "string" && data.requestId.startsWith("kulo:")) return true;
  return KuloUserEntry.is(e) && typeof e.data.text === "string" && e.data.text.startsWith('{"type":"kulo.ui.action"');
}

export function detectAutomaticTurnFromDescendingEntries(entries: readonly EntryRecord[]): boolean {
  let sawRealUser = false;
  for (const e of entries) {
    if (isFinalAssistantTurnBoundary(e)) break;
    if (isAutomaticScheduleTurnEntry(e)) return true;
    if (KuloUserEntry.is(e) || UserEntry.is(e)) sawRealUser = true;
  }
  return !sawRealUser;
}

export function resolveScheduleCallerFromState(
  state: Readonly<KuloDurableState> | undefined,
  input: {
    conversationId: number;
    topicId?: string;
    workerId?: string;
    isWorker?: boolean;
    isAutomaticTurn: boolean;
  },
): ScheduleCaller {
  const cidKey = String(input.conversationId);
  const topicId = input.topicId
    ?? state?.conversationToTopic?.[cidKey]
    ?? (isActiveRootConversation(input.conversationId, state) ? "root" : "");
  const topic = topicId ? state?.topics?.[topicId] : undefined;
  const directMember = topic?.collaboration?.kind === "direct" && topic.collaboration.members.length === 1
    ? topic.collaboration.members[0]
    : undefined;
  const isWorker = Boolean(
    input.isWorker
    || input.workerId
    || state?.conversationToTicket?.[cidKey]
    || state?.conversationToSubagent?.[cidKey],
  );
  const callerId = input.workerId
    ?? (topicId === "root" && isActiveRootConversation(input.conversationId, state)
      ? "kulo"
      : directMember ?? "kulo");
  return {
    conversationId: input.conversationId,
    topicId,
    callerId,
    isWorker,
    isManagement: !isWorker && callerId === "orchestrator",
    isAutomaticTurn: input.isAutomaticTurn,
  };
}

/**
 * Five-Power Schedule Read Gate:
 * - Workers cannot inspect schedule lists.
 * - Automatic wake / relay turns can NEVER read plans across topics or into another member's direct chat.
 * - Only explicit `orchestrator` management may inspect globally across direct member chats.
 * - Root `kulo` in a live user turn may inspect root/unscoped topics and collaborative topics where `kulo` is a member,
 *   never another member's private direct chat.
 */
export function canInspectScheduleTarget(
  state: Readonly<KuloDurableState> | undefined,
  caller: Readonly<ScheduleCaller>,
  target: Readonly<ScheduleTargetScope>,
): boolean {
  if (caller.isWorker || !caller.topicId) return false;
  const targetTopicId = target.topicId || "root";
  if (caller.isAutomaticTurn) {
    return targetTopicId === caller.topicId;
  }
  if (caller.isManagement) return true;
  if (targetTopicId === caller.topicId) {
    return targetTopicId === "root" || state?.topics?.[targetTopicId]?.deletedAt === undefined;
  }
  if (caller.callerId !== "kulo" || caller.topicId !== "root") return false;
  if (targetTopicId === "root") return true;
  const tp = state?.topics?.[targetTopicId];
  if (!tp || tp.deletedAt !== undefined) return false;
  if (!tp.collaboration) return true;
  if (tp.collaboration.kind === "direct") {
    return tp.collaboration.members.length === 1 && tp.collaboration.members[0] === "kulo";
  }
  return tp.collaboration.members.includes("kulo");
}

/**
 * Five-Power Schedule Control Gate:
 * - Automatic wake / worker relay turns and workers can NEVER mutate schedules or quiet hours.
 * - Explicit owner binding (`explicitOwnerId`) always wins; group `adminId` NEVER substitutes for explicit owner transfer.
 * - Direct member topics are controllable only by their bound direct member (or `orchestrator` management).
 * - Multi-member group/item topics require explicit owner transfer (`explicitOwnerId === caller.callerId`) or `orchestrator`.
 */
export function canControlScheduleTarget(
  state: Readonly<KuloDurableState> | undefined,
  caller: Readonly<ScheduleCaller>,
  target: Readonly<ScheduleTargetScope>,
): boolean {
  if (caller.isAutomaticTurn || caller.isWorker || !caller.topicId) return false;
  if (caller.isManagement) return true;
  if (target.explicitOwnerId && target.explicitOwnerId !== caller.callerId) return false;
  const targetTopicId = target.topicId || "root";
  if (targetTopicId === "root") {
    return caller.topicId === "root" && caller.callerId === "kulo";
  }
  const tp = state?.topics?.[targetTopicId];
  if (!tp || tp.deletedAt !== undefined) return false;
  if (!tp.collaboration) {
    return targetTopicId === caller.topicId || (caller.topicId === "root" && caller.callerId === "kulo");
  }
  if (tp.collaboration.kind === "direct") {
    return tp.collaboration.members.length === 1
      && tp.collaboration.members[0] === caller.callerId
      && targetTopicId === caller.topicId;
  }
  return Boolean(
    target.explicitOwnerId
    && target.explicitOwnerId === caller.callerId
    && tp.collaboration.members.includes(caller.callerId),
  );
}

export function canControlQuietHours(caller: Readonly<ScheduleCaller>): boolean {
  return !caller.isAutomaticTurn
    && !caller.isWorker
    && (caller.isManagement || (caller.callerId === "kulo" && caller.topicId === "root"));
}

function topicAuthSlice(state: Readonly<KuloDurableState> | undefined, topicId: string) {
  const tp = state?.topics?.[topicId];
  if (!tp) return { topicId, missing: true };
  return {
    topicId,
    conversationId: tp.conversationId,
    assistantRevision: tp.assistantRevision ?? 0,
    deletedAt: tp.deletedAt ?? null,
    archived: Boolean(tp.archived),
    archivedFromRoot: Boolean(tp.archivedFromRoot),
    collaboration: tp.collaboration
      ? {
          kind: tp.collaboration.kind,
          revision: tp.collaboration.revision ?? 0,
          adminId: tp.collaboration.adminId ?? null,
          members: [...tp.collaboration.members],
        }
      : null,
  };
}

export function computeScheduleTargetAuthEpoch(
  state: Readonly<KuloDurableState> | undefined,
  assistantDoc: Readonly<Pick<AssistantDurableState, "providerEpochs">> | undefined,
  caller: Pick<ScheduleCaller, "topicId" | "callerId">,
  targetTopicIds: readonly (string | undefined)[],
): string {
  const agent = state?.workspaceAgents?.[caller.callerId];
  const uniqueTopics = [...new Set([caller.topicId, ...targetTopicIds.map((t) => t || "root")])].sort();
  return canonicalFingerprint({
    callerId: caller.callerId,
    callerTopicId: caller.topicId,
    agent: agent
      ? {
          enabled: agent.enabled !== false,
          revision: agent.revision ?? 0,
          bindingRevision: agent.bindingRevision ?? 0,
          topicId: agent.topicId ?? null,
        }
      : null,
    topics: uniqueTopics.map((tid) => topicAuthSlice(state, tid)),
    providerEpochs: assistantDoc?.providerEpochs ?? null,
  });
}

export function attachScheduleDecisionAuthEpoch<T extends object>(decision: T, authEpoch: string): T {
  return { ...decision, authEpoch };
}

export function readScheduleDecisionAuthEpoch(decision: object): string | undefined {
  const raw = (decision as { authEpoch?: unknown }).authEpoch;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}
