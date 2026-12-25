import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import type { AssistantDurableState } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact } from "./core/validation.js";
import {
  CoordinatorEventEntry, isActiveRootConversation, isLegacyInternalUserEntry,
  MediaRelayEntry, WorkerRecoveryEntry, WorkerRelayEntry, WorkerWatchdogEntry,
  type KuloDurableState,
} from "./state.js";

export type WorkPower = "exists" | "summary" | "raw_history" | "follow" | "control";
export const WORK_POWERS: readonly WorkPower[] = ["exists", "summary", "raw_history", "follow", "control"];
export type WorkTransferMode = "supervisor" | "owner";

export interface WorkAuthorityGrant {
  targetKey: string; kind: "ticket" | "goal" | "topic"; topicId: string; projectId?: string | null;
  ownerId: string; supervisors: string[]; generation: number; authEpoch: string;
  grantedByEntryId?: number; updatedAt: number;
}

/** Unforgeable in-process capability branding narrow root `kulo_schedule(plan_*)` calls. */
export const ROOT_SCHEDULE_PLAN_GATE = Symbol("kulo.root.schedule.plan");

export interface ScheduleCaller {
  conversationId: number; topicId: string; callerId: string;
  isWorker: boolean; isManagement: boolean; isAutomaticTurn: boolean;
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

export function extractUserEntryPlainText(e: EntryRecord): string {
  if (KuloUserEntry.is(e)) return typeof e.data.text === "string" ? e.data.text : "";
  const d = asRecord(e.data);
  if (typeof d?.text === "string") return d.text;
  if (UserEntry.is(e)) {
    const content = (e.model?.[0] as { content?: unknown } | undefined)?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((p) => (asRecord(p)?.type === "text" && typeof asRecord(p)?.text === "string" ? String(asRecord(p)!.text) : ""))
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

export function isAutomaticScheduleTurnEntry(e: EntryRecord): boolean {
  if (
    CoordinatorEventEntry.is(e) || WorkerRelayEntry.is(e) || WorkerRecoveryEntry.is(e)
    || WorkerWatchdogEntry.is(e) || MediaRelayEntry.is(e) || isLegacyInternalUserEntry(e)
    || e.kind === "kulo.ui.action"
  ) {
    return true;
  }
  const data = asRecord(e.data);
  if (typeof data?.requestId === "string" && data.requestId.startsWith("kulo:")) return true;
  return (KuloUserEntry.is(e) || UserEntry.is(e))
    && extractUserEntryPlainText(e).trimStart().startsWith('{"type":"kulo.ui.action"');
}

export function isNaturalForegroundUserTurnEntries(entries: readonly EntryRecord[]): boolean {
  if (!entries.length) return false;
  let sawNaturalUser = false;
  for (const e of entries) {
    if (isAutomaticScheduleTurnEntry(e)) return false;
    if (KuloUserEntry.is(e) || UserEntry.is(e) || e.kind === "kulo.voice.delegation") sawNaturalUser = true;
  }
  return sawNaturalUser;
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
  input: { conversationId: number; topicId?: string; workerId?: string; isWorker?: boolean; isAutomaticTurn: boolean },
): ScheduleCaller {
  const cidKey = String(input.conversationId);
  const topicId = input.topicId
    ?? state?.conversationToTopic?.[cidKey]
    ?? (isActiveRootConversation(input.conversationId, state) ? "root" : "");
  const topic = topicId ? state?.topics?.[topicId] : undefined;
  const directMember = topic?.collaboration?.kind === "direct" && topic.collaboration.members.length === 1
    ? topic.collaboration.members[0] : undefined;
  const isWorker = Boolean(
    input.isWorker || input.workerId || state?.conversationToTicket?.[cidKey] || state?.conversationToSubagent?.[cidKey],
  );
  const callerId = input.workerId
    ?? (topicId === "root" && isActiveRootConversation(input.conversationId, state) ? "kulo" : directMember ?? "kulo");
  return {
    conversationId: input.conversationId, topicId, callerId, isWorker,
    isManagement: !isWorker && callerId === "orchestrator", isAutomaticTurn: input.isAutomaticTurn,
  };
}

/**
 * Five-Power Schedule Read Gate:
 * - Workers cannot inspect schedule lists; automatic turns never read across topics or into direct member chats.
 * - Root `kulo` in a live user turn may inspect root/unscoped and collaborative topics with `kulo`, never another's direct chat.
 */
export function canInspectScheduleTarget(
  state: Readonly<KuloDurableState> | undefined,
  caller: Readonly<ScheduleCaller>,
  target: Readonly<ScheduleTargetScope>,
): boolean {
  if (caller.isWorker || !caller.topicId) return false;
  const targetTopicId = target.topicId || "root";
  if (caller.isAutomaticTurn) return targetTopicId === caller.topicId;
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
  if (targetTopicId === "root") return caller.topicId === "root" && caller.callerId === "kulo";
  const tp = state?.topics?.[targetTopicId];
  if (!tp || tp.deletedAt !== undefined) return false;
  if (!tp.collaboration) {
    return targetTopicId === caller.topicId || (caller.topicId === "root" && caller.callerId === "kulo");
  }
  if (tp.collaboration.kind === "direct") {
    return tp.collaboration.members.length === 1
      && tp.collaboration.members[0] === caller.callerId && targetTopicId === caller.topicId;
  }
  return Boolean(
    target.explicitOwnerId && target.explicitOwnerId === caller.callerId && tp.collaboration.members.includes(caller.callerId),
  );
}

export function canControlQuietHours(caller: Readonly<ScheduleCaller>): boolean {
  return !caller.isAutomaticTurn && !caller.isWorker
    && (caller.isManagement || (caller.callerId === "kulo" && caller.topicId === "root"));
}

function topicAuthSlice(state: Readonly<KuloDurableState> | undefined, topicId: string) {
  const tp = state?.topics?.[topicId];
  if (!tp) return { topicId, missing: true };
  return {
    topicId, conversationId: tp.conversationId, assistantRevision: tp.assistantRevision ?? 0,
    deletedAt: tp.deletedAt ?? null, archived: Boolean(tp.archived), archivedFromRoot: Boolean(tp.archivedFromRoot),
    collaboration: tp.collaboration
      ? { kind: tp.collaboration.kind, revision: tp.collaboration.revision ?? 0, adminId: tp.collaboration.adminId ?? null, members: [...tp.collaboration.members] }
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
    callerId: caller.callerId, callerTopicId: caller.topicId,
    agent: agent ? { enabled: agent.enabled !== false, revision: agent.revision ?? 0, bindingRevision: agent.bindingRevision ?? 0, topicId: agent.topicId ?? null } : null,
    topics: uniqueTopics.map((tid) => topicAuthSlice(state, tid)),
    providerEpochs: assistantDoc?.providerEpochs ?? null,
  });
}

export const attachScheduleDecisionAuthEpoch = <T extends object>(decision: T, authEpoch: string): T => ({ ...decision, authEpoch });

export function readScheduleDecisionAuthEpoch(decision: object): string | undefined {
  const raw = (decision as { authEpoch?: unknown }).authEpoch;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export interface CrossAgentWorkCaller extends ScheduleCaller {
  activeProjectId?: string | null; sharedProjectIds?: readonly string[]; userText?: string; mentionOnly?: boolean;
}

export interface CrossAgentWorkTarget {
  targetKey?: string; kind?: "ticket" | "goal" | "topic"; topicId?: string; projectId?: string | null;
  ownerId?: string; delegatedById?: string; directMemberId?: string;
  allowRawHistory?: boolean; allowDelegatedControl?: boolean; isPrivateDialogue?: boolean; expectedAuthEpoch?: string;
}

export interface CrossAgentWorkAuthority extends Record<WorkPower, boolean> {
  powers: WorkPower[]; role: "owner" | "delegator" | "supervisor" | "project_peer" | "none";
  grantValid: boolean; authEpoch: string;
}

export function computeWorkTargetAuthEpoch(
  state: Readonly<KuloDurableState> | undefined,
  assistantDoc: Readonly<Pick<AssistantDurableState, "providerEpochs">> | undefined,
  input: { targetKey: string; topicId: string; projectId?: string | null; ownerId: string; generation: number },
): string {
  const owner = state?.workspaceAgents?.[input.ownerId];
  return `wa1:${canonicalFingerprint({
    targetKey: input.targetKey, topic: topicAuthSlice(state, input.topicId || "root"),
    projectId: input.projectId ?? null, ownerId: input.ownerId,
    ownerAgent: owner ? { enabled: owner.enabled !== false, revision: owner.revision ?? 0, bindingRevision: owner.bindingRevision ?? 0 } : null,
    generation: input.generation, providerEpochs: assistantDoc?.providerEpochs ?? null,
  })}`;
}

function collectCallerSharedProjects(state: Readonly<KuloDurableState> | undefined, caller: Readonly<CrossAgentWorkCaller>): Set<string> {
  if (caller.sharedProjectIds !== undefined) {
    const prevalidated = new Set<string>(caller.sharedProjectIds.filter(Boolean));
    if (caller.activeProjectId) prevalidated.add(caller.activeProjectId);
    return prevalidated;
  }
  const shared = new Set<string>();
  const activeProj = caller.activeProjectId ?? state?.topics?.[caller.topicId]?.projectId;
  if (activeProj) shared.add(activeProj);
  if (caller.callerId === "kulo" && caller.topicId === "root") {
    for (const tp of Object.values(state?.topics ?? {})) {
      if (!tp?.projectId || tp.deletedAt !== undefined || tp.archived) continue;
      const inTopic = tp.id === "root" || !tp.collaboration
        || (tp.collaboration.kind === "direct" ? tp.collaboration.members.length === 1 && tp.collaboration.members[0] === "kulo" : tp.collaboration.members.includes("kulo"));
      if (inTopic) shared.add(tp.projectId);
    }
  }
  return shared;
}

export function evaluateCrossAgentWorkAuthority(
  state: Readonly<KuloDurableState> | undefined,
  assistantDoc: Readonly<Pick<AssistantDurableState, "providerEpochs">> | undefined,
  caller: Readonly<CrossAgentWorkCaller>,
  target: Readonly<CrossAgentWorkTarget>,
  grant?: Readonly<WorkAuthorityGrant>,
): CrossAgentWorkAuthority {
  const topicId = target.topicId || grant?.topicId || "root";
  const projectId = target.projectId !== undefined ? target.projectId : (grant?.projectId ?? null);
  const targetKey = target.targetKey ?? grant?.targetKey ?? topicId;
  const authEpoch = computeWorkTargetAuthEpoch(state, assistantDoc, {
    targetKey, topicId, projectId, ownerId: grant?.ownerId ?? target.ownerId ?? "kulo", generation: grant?.generation ?? 0,
  });
  const deny = (grantValid = false): CrossAgentWorkAuthority => ({
    exists: false, summary: false, raw_history: false, follow: false, control: false, powers: [], role: "none", grantValid, authEpoch,
  });
  const build = (m: Record<WorkPower, boolean>, role: CrossAgentWorkAuthority["role"], grantValid: boolean, epoch = authEpoch): CrossAgentWorkAuthority =>
    ({ ...m, powers: WORK_POWERS.filter((p) => m[p]), role, grantValid, authEpoch: epoch });

  if (caller.isWorker || !caller.topicId || state?.workspaceAgents?.[caller.callerId]?.enabled === false) return deny();
  const tp = topicId !== "root" ? state?.topics?.[topicId] : state?.topics?.root;
  if (topicId !== "root" && tp?.deletedAt !== undefined) return deny();

  if (target.expectedAuthEpoch !== undefined && !target.expectedAuthEpoch.startsWith("wa1:")) return deny(false);
  const grantValid = Boolean(
    grant && grant.authEpoch.startsWith("wa1:")
    && (!target.targetKey || grant.targetKey === target.targetKey)
    && (!target.expectedAuthEpoch || grant.authEpoch === target.expectedAuthEpoch)
    && grant.authEpoch === computeWorkTargetAuthEpoch(state, assistantDoc, grant),
  );
  if (target.expectedAuthEpoch && !grantValid) return deny(false);

  const directMember = target.directMemberId
    ?? (tp?.collaboration?.kind === "direct" && tp.collaboration.members.length === 1 ? tp.collaboration.members[0] : undefined);
  const otherDirect = Boolean(directMember && directMember !== caller.callerId);

  if (grantValid && grant) {
    if (grant.ownerId === caller.callerId) {
      const raw = !caller.isAutomaticTurn && (Boolean(target.allowRawHistory) || (!otherDirect && !target.isPrivateDialogue));
      return build({ exists: true, summary: true, raw_history: raw, follow: true, control: true }, "owner", true, grant.authEpoch);
    }
    if (grant.supervisors.includes(caller.callerId)) {
      if (caller.isAutomaticTurn && target.isPrivateDialogue) return deny(true);
      return build({ exists: true, summary: true, raw_history: Boolean(target.allowRawHistory && !caller.isAutomaticTurn), follow: true, control: false }, "supervisor", true, grant.authEpoch);
    }
  }

  const transferredAway = Boolean(grantValid && grant && grant.ownerId !== caller.callerId);
  const isOwnDelegation = !transferredAway && (
    target.delegatedById === caller.callerId
    || (!otherDirect && caller.callerId === "kulo" && topicId === "root" && (!target.ownerId || target.ownerId === "kulo"))
  );
  if (isOwnDelegation) {
    const raw = (target.allowRawHistory ?? !otherDirect) && !target.isPrivateDialogue;
    return build({ exists: true, summary: true, raw_history: raw, follow: true, control: target.allowDelegatedControl ?? true }, "delegator", grantValid);
  }
  if (!transferredAway && !otherDirect && directMember === caller.callerId && caller.topicId === topicId) {
    return build({ exists: true, summary: true, raw_history: true, follow: true, control: true }, "owner", grantValid);
  }

  if (caller.isAutomaticTurn || target.isPrivateDialogue || target.kind === "topic") return deny(grantValid);
  if (projectId && collectCallerSharedProjects(state, caller).has(projectId)) {
    return build({ exists: true, summary: true, raw_history: false, follow: false, control: false }, "project_peer", grantValid);
  }
  return deny(grantValid);
}

export function classifyExplicitWorkTransferText(rawText: string): WorkTransferMode | null {
  const clean = rawText.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ")
    .replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/[“「『"][^”」』"]*[”」』"]/g, " ").trim();
  if (!clean || /(?:不要|别|不用|无需|不必|不是|是否|要不要|\b(?:do not|don't|never|should)\b).{0,12}(?:接手|接管|转交|移交|盯|跟进|监督|\b(?:take over|supervise|follow up)\b)/iu.test(clean)) {
    return null;
  }
  if (/(?:接手|接管|全权负责|(?:转交给?|移交给?|交由|改由).{0,16}(?:负责|处理|管|接)|\b(?:take\s+over|hand\s+over|transfer\s+ownership|you\s+own)\b)/iu.test(clean)) return "owner";
  if (/(?:帮我盯|盯着|盯一下|盯紧|盯好|帮我跟进|持续跟进|帮我监督|监督一下|\b(?:keep\s+an\s+eye\s+on|follow\s+up\s+on|supervise|monitor\s+this)\b)/iu.test(clean)) return "supervisor";
  return null;
}

export interface ValidateWorkTransferOptions {
  userText?: string; targetKey?: string; kind?: "ticket" | "goal" | "topic"; topicId?: string;
  projectId?: string | null; ownerId?: string; grantedByEntryId?: number; now?: number;
  assistantDoc?: Readonly<Pick<AssistantDurableState, "providerEpochs">>;
}

export function validateExplicitWorkTransfer(
  state: Readonly<KuloDurableState> | undefined,
  caller: Readonly<CrossAgentWorkCaller>,
  currentGrant: Readonly<Partial<WorkAuthorityGrant>> | undefined,
  mode: WorkTransferMode,
  targetAgentId: string,
  options?: ValidateWorkTransferOptions,
): WorkAuthorityGrant {
  if (caller.isAutomaticTurn || caller.isWorker || !caller.topicId || caller.mentionOnly) {
    throw scheduleAuthorityDenied("仅允许真实用户回合显式发起工作监督或控制权移交。");
  }
  const cleanTarget = targetAgentId.trim();
  if (!cleanTarget || (cleanTarget !== "kulo" && !state?.workspaceAgents?.[cleanTarget]) || state?.workspaceAgents?.[cleanTarget]?.enabled === false) {
    throw scheduleAuthorityDenied("移交目标成员不存在或已停用。");
  }
  const userText = options?.userText ?? caller.userText;
  if (typeof userText !== "string" || !userText.trim()) {
    throw scheduleAuthorityDenied("显式工作移交必须附带真实前台用户消息原话。");
  }
  const intent = classifyExplicitWorkTransferText(userText);
  if (mode === "owner" && intent !== "owner") throw scheduleAuthorityDenied("普通 @提及 或“帮我盯”不构成控制权（owner）移交。");
  if (mode === "supervisor" && intent !== "supervisor" && intent !== "owner") throw scheduleAuthorityDenied("普通单句 @提及 不构成持续监督（supervisor）移交。");
  const topicId = currentGrant?.topicId || options?.topicId || caller.topicId;
  const hasTopics = Boolean(state?.topics && Object.keys(state.topics).length > 0);
  const tp = topicId !== "root" ? state?.topics?.[topicId] : state?.topics?.root;
  if (topicId !== "root" && ((hasTopics && !tp) || tp?.deletedAt !== undefined || tp?.archived || tp?.archivedFromRoot)) {
    throw scheduleAuthorityDenied("目标会话不存在、已删除或已归档，无法移交。");
  }
  if (topicId === "root" && (tp?.deletedAt !== undefined || tp?.archived)) {
    throw scheduleAuthorityDenied("主会话已归档，无法移交。");
  }
  const directOwner = tp?.collaboration?.kind === "direct" && tp.collaboration.members.length === 1 ? tp.collaboration.members[0] : undefined;
  const baseOwner = currentGrant?.ownerId || options?.ownerId || directOwner || "kulo";
  const isRootKulo = caller.topicId === "root" && caller.callerId === "kulo";
  const isSameTopicMember = caller.topicId === topicId && (!tp?.collaboration || (tp.collaboration.kind === "direct"
    ? tp.collaboration.members.length === 1 && tp.collaboration.members[0] === caller.callerId
    : tp.collaboration.members.includes(caller.callerId)));
  const isBaseOwnerInOwnTopic = caller.callerId === baseOwner && (caller.topicId === topicId || (baseOwner === "kulo" && caller.topicId === "root"));
  if (!caller.isManagement && !isRootKulo && !isSameTopicMember && !isBaseOwnerInOwnTopic) {
    throw scheduleAuthorityDenied("禁止跨私聊或无归属会话越权移交其他成员的工作权限。");
  }
  const targetKey = currentGrant?.targetKey || options?.targetKey || topicId;
  const kind = currentGrant?.kind ?? options?.kind ?? "topic";
  const projectId = currentGrant?.projectId !== undefined ? currentGrant.projectId : options?.projectId;
  const prevSupervisors = (currentGrant?.supervisors ?? []).filter((id) => id && id !== cleanTarget);
  const ownerId = mode === "owner" ? cleanTarget : baseOwner;
  const supervisors = mode === "supervisor" && ownerId !== cleanTarget ? [...prevSupervisors, cleanTarget] : prevSupervisors;
  const generation = mode === "owner" ? (currentGrant?.generation ?? 0) + 1 : Math.max(1, currentGrant?.generation ?? 1);
  const authEpoch = computeWorkTargetAuthEpoch(state, options?.assistantDoc, { targetKey, topicId, projectId, ownerId, generation });
  return compact({
    targetKey, kind, topicId, ...(projectId !== undefined ? { projectId } : {}),
    ownerId, supervisors, generation, authEpoch,
    grantedByEntryId: options?.grantedByEntryId ?? currentGrant?.grantedByEntryId,
    updatedAt: options?.now ?? Date.now(),
  }) as WorkAuthorityGrant;
}
