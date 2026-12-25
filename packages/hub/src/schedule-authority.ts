import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AssistantDurableState } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact, isRecord, readNonEmptyString } from "./core/validation.js";
import type { ContentPublicationData } from "./ui-cards.js";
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
  ownerTransferred?: boolean; grantedByEntryId?: number; updatedAt: number;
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

function assistantBindingSlice(asst: P.TopicAssistant | undefined) {
  if (!asst) return null;
  return asst.mainBrain
    ? { kind: "mainBrain", provider: asst.mainBrain.provider, clientId: asst.mainBrain.clientId ?? null, modelId: asst.mainBrain.modelId ?? null }
    : { kind: "api", provider: asst.defaultProvider ?? null, modelId: asst.defaultModel || null };
}

function recipientAgentAuthSlice(state: Readonly<KuloDurableState> | undefined, agentId: string) {
  const ag = state?.workspaceAgents?.[agentId];
  const recTopicId = agentId === "kulo" ? "root" : ag?.topicId;
  const recTopic = recTopicId ? state?.topics?.[recTopicId] : undefined;
  return {
    agentId,
    agent: ag ? {
      enabled: ag.enabled !== false, revision: ag.revision ?? 0, bindingRevision: ag.bindingRevision ?? 0,
      topicId: ag.topicId ?? null, assistant: assistantBindingSlice(ag.assistant),
    } : null,
    topic: recTopicId ? { ...topicAuthSlice(state, recTopicId), assistant: assistantBindingSlice(recTopic?.assistant) } : null,
  };
}

export function computeWorkTargetAuthEpoch(
  state: Readonly<KuloDurableState> | undefined,
  assistantDoc: Readonly<Pick<AssistantDurableState, "providerEpochs">> | undefined,
  input: { targetKey: string; topicId: string; projectId?: string | null; ownerId: string; supervisors?: readonly string[]; generation: number },
): string {
  const owner = state?.workspaceAgents?.[input.ownerId];
  const sortedSupervisors = [...new Set((input.supervisors ?? []).filter(Boolean))].sort();
  return `wa1:${canonicalFingerprint({
    targetKey: input.targetKey, topic: topicAuthSlice(state, input.topicId || "root"),
    projectId: input.projectId ?? null, ownerId: input.ownerId,
    ownerAgent: owner ? { enabled: owner.enabled !== false, revision: owner.revision ?? 0, bindingRevision: owner.bindingRevision ?? 0 } : null,
    ownerRecipient: recipientAgentAuthSlice(state, input.ownerId),
    ...(sortedSupervisors.length ? { supervisorRecipients: sortedSupervisors.map((id) => recipientAgentAuthSlice(state, id)) } : {}),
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
    targetKey, topicId, projectId, ownerId: grant?.ownerId ?? target.ownerId ?? "kulo",
    supervisors: grant?.supervisors, generation: grant?.generation ?? 0,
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
  const isOwnerTransferredGrant = Boolean(
    grant && (grant.ownerTransferred === true
      || (grant.ownerTransferred === undefined && (grant.generation > 1
        || (directMember !== undefined && grant.ownerId !== directMember)
        || (topicId === "root" && grant.ownerId !== "kulo")))),
  );
  // Fail-Closed (MF-05): an invalidated `"owner"` transfer NEVER restores control to the previous conversation or owner.
  if (grant && !grantValid && isOwnerTransferredGrant) return deny(false);

  if (grantValid && grant) {
    if (grant.ownerId === caller.callerId && (isOwnerTransferredGrant || caller.topicId === topicId || (topicId === "root" && caller.callerId === "kulo"))) {
      const raw = !caller.isAutomaticTurn && (Boolean(target.allowRawHistory) || (!otherDirect && !target.isPrivateDialogue));
      return build({ exists: true, summary: true, raw_history: raw, follow: true, control: true }, "owner", true, grant.authEpoch);
    }
    if (grant.supervisors.includes(caller.callerId)) {
      if (caller.isAutomaticTurn && target.isPrivateDialogue) return deny(true);
      return build({ exists: true, summary: true, raw_history: Boolean(target.allowRawHistory && !caller.isAutomaticTurn), follow: true, control: false }, "supervisor", true, grant.authEpoch);
    }
  }

  const ownerRecTopicId = grant ? (grant.ownerId === "kulo" ? "root" : state?.workspaceAgents?.[grant.ownerId]?.topicId) : undefined;
  const transferredAway = Boolean(
    grant && isOwnerTransferredGrant
    && (grant.ownerId !== caller.callerId || (ownerRecTopicId !== undefined && caller.topicId !== ownerRecTopicId)),
  );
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

export function hasExplicitProactivePreferenceWriteIntent(rawText: string): boolean {
  const clean = rawText.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ")
    .replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/[“「『"][^”」』"]*[”」』"]/g, " TOPIC ").trim();
  if (!clean) return false;
  if (/(?:不要|别|不用|无需|禁止|\b(?:do not|don't|never)\b)\s*(?:改|修改|更新|动|调整|写入|回滚|\b(?:change|update|modify|edit|write|touch)\b).{0,12}(?:偏好|免打扰|静默|勿扰|提醒设置|preferences?|quiet\s+hours?|\bdnd\b)/iu.test(clean)) {
    return false;
  }
  return /(?:免打扰|勿扰|静默(?:时段|期|偏好|设置|时间)?|安静时段|主动提醒偏好|提醒偏好|通知偏好|打扰偏好|proactive[- ]preferences(?:\.md)?|(?:proactive|reminder|notification)\s+preferences?|quiet\s+hours?|do\s+not\s+disturb|\bdnd\b)/iu.test(clean)
    || /(?:以后|之后|今后|再也|从现在起)?\s*(?:别(?:再)?|不要(?:再)?|不再|暂停|关闭|取消|停止|开启|打开|恢复|退订|屏蔽).{0,18}(?:主动|自发)?(?:提醒|打扰|推送|通知|早报|晨报)/iu.test(clean)
    || /(?:\d{1,2}\s*(?:[:：]\d{2}|点|时)).{0,20}(?:别打扰|不要打扰|别提醒|不要提醒|免打扰|静默|勿扰|留到早)/iu.test(clean)
    || /(?:早报|晨报|morning\s+brief(?:ing)?s?).{0,12}(?:关闭|取消|不要|停止|别发|暂停|开启|恢复|disable|enable|turn\s+off|turn\s+on|stop|pause)/iu.test(clean)
    || /(?:回滚|恢复|撤回|还原).{0,16}(?:偏好|免打扰|静默|提醒|设置)|(?:roll\s*back|restore|revert).{0,24}(?:preferences?|quiet\s+hours?|reminders?)/iu.test(clean)
    || /\b(?:mute|unsubscribe|stop\s+reminding|don't\s+remind|do\s+not\s+remind|no\s+(?:more\s+)?(?:proactive\s+)?reminders?|disable\s+(?:all\s+)?(?:proactive|unrequested|morning))\b/iu.test(clean);
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function assertExplicitWorkTransferBindings(
  state: Readonly<KuloDurableState> | undefined,
  caller: Readonly<CrossAgentWorkCaller>,
  rawText: string,
  cleanTarget: string,
  targetKey: string,
  knownTargetIds?: readonly string[],
): void {
  const noCode = rawText.replace(/```[\s\S]*?```/g, " ").replace(/(?:^|\n)\s*>[^\n]*/g, " ");
  const clean = noCode.replace(/`[^`]*`/g, " ").replace(/[“「『"][^”」』"]*[”」』"]/g, " ").trim();
  const candidates: Array<{ id: string; aliases: string[] }> = [
    { id: "kulo", aliases: [...new Set(["kulo", state?.workspaceAgents?.kulo?.name ?? "Kulo"].filter(Boolean))] },
    ...Object.values(state?.workspaceAgents ?? {})
      .filter((a): a is NonNullable<typeof a> => Boolean(a && a.id !== "kulo" && a.enabled !== false))
      .map((a) => ({ id: a.id, aliases: [...new Set([a.id, a.name].filter(Boolean))] })),
  ];
  const explicitRecipients = candidates.filter(({ aliases }) => aliases.some((alias) => {
    const p = escRe(alias);
    return new RegExp(
      `(?:@\\s*${p}(?![A-Za-z0-9_-])|(?:转交给?|移交给?|交由|改由|交给|让|请)\\s*@?\\s*${p}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_-])${p}(?![A-Za-z0-9_-])\\s*(?:来|全权|帮忙|接下来)?\\s*(?:接手|接管|全权负责|负责|帮我盯|盯着|盯一下|跟进|监督)|\\b(?:hand\\s+over\\s+to|transfer(?:\\s+ownership)?\\s+to|assign\\s+to)\\s+@?${p}(?![A-Za-z0-9_-]))`,
      "iu",
    ).test(clean);
  })).map((c) => c.id);
  if (explicitRecipients.length > 1) {
    throw scheduleAuthorityDenied("工作移交消息同时点名了多个冲突的接收成员，已拒绝歧义授权。");
  }
  if (explicitRecipients.length === 1) {
    if (explicitRecipients[0] !== cleanTarget) {
      throw scheduleAuthorityDenied("用户原话指定的接收成员与请求移交的目标成员不一致。");
    }
  } else {
    const callerTp = caller.topicId === "root" ? state?.topics?.root : state?.topics?.[caller.topicId];
    if (callerTp?.collaboration?.kind === "topic" && callerTp.collaboration.members.length > 1) {
      throw scheduleAuthorityDenied("多人协作话题移交必须显式点名目标接收成员，禁止歧义移交。");
    }
    const implicitAddressee = caller.topicId === "root"
      ? "kulo"
      : (callerTp?.collaboration?.kind === "direct" && callerTp.collaboration.members.length === 1
        ? callerTp.collaboration.members[0] : caller.callerId);
    if (implicitAddressee && cleanTarget !== implicitAddressee) {
      throw scheduleAuthorityDenied("当前会话未点名其他成员，“你/帮我”仅能授权当前会话成员，禁止串授他人。");
    }
  }

  const strippedTarget = targetKey.trim().replace(/^(?:ticket|goal|topic):/, "");
  const agentAliasLower = new Set(candidates.flatMap((c) => c.aliases.map((a) => a.toLowerCase())));
  const allKnownIds = [...new Set([...Object.keys(state?.tickets ?? {}), ...(knownTargetIds ?? [])].map((s) => s.trim()).filter((s) => s.length >= 2))];
  const matchedKnown = allKnownIds.filter((id) => new RegExp(`(?<![A-Za-z0-9_-])${escRe(id)}(?![A-Za-z0-9_-])`, "u").test(noCode));
  const dedupKnown = matchedKnown.filter((id) => !matchedKnown.some((other) => other !== id && other.length > id.length && other.includes(id)));
  const labeledIds: string[] = [];
  const labelRe = /(?:任务|工单|目标|\btask\b|\bticket\b|\bgoal\b)\s*[#：:]?\s*`?([A-Za-z][A-Za-z0-9_:-]*\d[A-Za-z0-9_:-]*|[TGtg]-[A-Za-z0-9_:-]+)`?(?![A-Za-z0-9_-])/gu;
  for (const m of noCode.matchAll(labelRe)) {
    const tok = m[1]?.trim().replace(/^(?:ticket|goal|topic):/, "");
    if (tok && !agentAliasLower.has(tok.toLowerCase())) labeledIds.push(tok);
  }
  const mentionedTargets = [...new Set([...dedupKnown, ...labeledIds])];
  if (mentionedTargets.length > 1) {
    throw scheduleAuthorityDenied("用户原话同时包含多个不同任务标识，存在目标歧义，已拒绝移交。");
  }
  if (mentionedTargets.length === 1 && mentionedTargets[0] !== strippedTarget && mentionedTargets[0] !== targetKey.trim()) {
    throw scheduleAuthorityDenied("用户原话点明的任务标识与请求移交的目标不一致，禁止同条消息串授他单。");
  }
}

export interface ValidateWorkTransferOptions {
  userText?: string; targetKey?: string; kind?: "ticket" | "goal" | "topic"; topicId?: string;
  projectId?: string | null; ownerId?: string; grantedByEntryId?: number; now?: number;
  assistantDoc?: Readonly<Pick<AssistantDurableState, "providerEpochs">>;
  knownTargetIds?: readonly string[];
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
  assertExplicitWorkTransferBindings(state, caller, userText, cleanTarget, targetKey, options?.knownTargetIds);
  const kind = currentGrant?.kind ?? options?.kind ?? "topic";
  const projectId = currentGrant?.projectId !== undefined ? currentGrant.projectId : options?.projectId;
  const prevSupervisors = (currentGrant?.supervisors ?? []).filter((id) => id && id !== cleanTarget);
  const ownerId = mode === "owner" ? cleanTarget : baseOwner;
  const ownerTransferred = mode === "owner" ? true : Boolean(currentGrant?.ownerTransferred);
  const supervisors = mode === "supervisor" && ownerId !== cleanTarget ? [...prevSupervisors, cleanTarget] : prevSupervisors;
  const generation = mode === "owner" ? (currentGrant?.generation ?? 0) + 1 : Math.max(1, currentGrant?.generation ?? 1);
  const authEpoch = computeWorkTargetAuthEpoch(state, options?.assistantDoc, { targetKey, topicId, projectId, ownerId, supervisors, generation });
  return compact({
    targetKey, kind, topicId, ...(projectId !== undefined ? { projectId } : {}),
    ownerId, supervisors, generation, authEpoch, ownerTransferred,
    grantedByEntryId: options?.grantedByEntryId ?? currentGrant?.grantedByEntryId,
    updatedAt: options?.now ?? Date.now(),
  }) as WorkAuthorityGrant;
}

// --- Pure Proactive Delivery & Obligation Binding Helpers (MF-01/09, MF-07/11, MF-08) ---

export function resolveDeliveryObligationId(input: {
  obligationId?: string; target: string; wakeId: string; sourceEventIds?: readonly string[];
}): string {
  const explicit = input.obligationId?.trim();
  if (explicit) return explicit;
  const evs = input.sourceEventIds?.filter((id): id is string => typeof id === "string" && id.length > 0);
  if (evs?.length) return `obl:ev:${input.target}:${[...new Set(evs)].sort().join(",")}`;
  return `obl:wake:${input.target}:${input.wakeId}`;
}

export function assertAttachNextSessionMapping(
  stateDoc: Readonly<KuloDurableState> | undefined, topicId: string, conversationId: number,
): void {
  if (!stateDoc?.topics || !Object.keys(stateDoc.topics).length) return;
  const tp = stateDoc.topics[topicId];
  const mappedTid = stateDoc.conversationToTopic?.[String(conversationId)];
  if (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot
      || Number(tp.conversationId) !== Number(conversationId)
      || (mappedTid !== undefined && mappedTid !== topicId)) {
    throw scheduleAuthorityDenied("attach_next 目标 topicId 与 conversationId 会话映射不匹配或会话不可用。");
  }
}

export function resolveValidAttachNextTopic(
  state: Readonly<KuloDurableState> | undefined, conversationId: number,
): { hasTopics: boolean; expectedTid?: string; valid: boolean } {
  const hasTopics = Boolean(state?.topics && Object.keys(state.topics).length > 0);
  if (!hasTopics) return { hasTopics: false, valid: true };
  const expectedTid = state!.conversationToTopic?.[String(conversationId)]
    ?? (isActiveRootConversation(conversationId, state) ? "root" : undefined);
  const tp = expectedTid ? state!.topics?.[expectedTid] : undefined;
  const valid = Boolean(expectedTid && tp && tp.deletedAt === undefined && !tp.archived && !tp.archivedFromRoot && Number(tp.conversationId) === Number(conversationId));
  return { hasTopics: true, expectedTid, valid };
}

export function verifyAttributedPublicationPayload(opts: {
  data: Readonly<ContentPublicationData>; conversationId: number; entryId: number; wakeEntryId?: number; baselineEntryId?: number;
  expKey?: string; expObl?: string; expWake?: string; expReq?: string; commitmentId?: string; floorAt: number;
}): boolean {
  const meta = asRecord(opts.data);
  if (opts.data.source?.conversationId !== undefined && Number(opts.data.source.conversationId) !== opts.conversationId) return false;
  if ((typeof meta?.deliveryKey === "string" && opts.expKey && meta.deliveryKey !== opts.expKey)
      || (typeof meta?.obligationId === "string" && opts.expObl && meta.obligationId !== opts.expObl)
      || (typeof meta?.wakeId === "string" && opts.expWake && meta.wakeId !== opts.expWake)
      || (typeof meta?.wakeRequestId === "string" && opts.expReq && meta.wakeRequestId !== opts.expReq)
      || (typeof meta?.requestId === "string" && opts.expReq && meta.requestId !== opts.expReq)
      || (typeof meta?.commitmentId === "string" && opts.commitmentId && meta.commitmentId !== opts.commitmentId)) {
    return false;
  }
  const explicitMatch = Boolean(
    (opts.expKey && meta?.deliveryKey === opts.expKey) || (opts.expObl && meta?.obligationId === opts.expObl)
    || (opts.expWake && meta?.wakeId === opts.expWake) || (opts.expReq && (meta?.wakeRequestId === opts.expReq || meta?.requestId === opts.expReq))
    || (opts.commitmentId && meta?.commitmentId === opts.commitmentId),
  );
  if (!explicitMatch) {
    if (opts.wakeEntryId !== undefined && opts.entryId <= opts.wakeEntryId) return false;
    if (opts.baselineEntryId !== undefined && opts.entryId <= opts.baselineEntryId) return false;
    const pubAt = typeof opts.data.createdAt === "number" && Number.isFinite(opts.data.createdAt) ? opts.data.createdAt : undefined;
    if (opts.floorAt > 0 && (pubAt !== undefined ? pubAt < opts.floorAt : opts.baselineEntryId === undefined)) return false;
  }
  return true;
}

export function formatShortUtcHm(ts?: number): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "已记录";
  const d = new Date(ts);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

export function summarizeContentPublicationData(
  data: Readonly<ContentPublicationData> | undefined,
  opts: { conversationId?: number; entryId?: number; redact?: (t: string) => string; maxChars?: number } = {},
): string | undefined {
  if (!data || !isRecord(data)) return undefined;
  const redact = opts.redact ?? ((t: string) => t), parts = Array.isArray(data.parts) ? data.parts : [];
  const md = parts.filter((p): p is Extract<P.MessagePart, { type: "markdown" }> => isRecord(p) && p.type === "markdown" && typeof p.text === "string")
    .map((p) => p.text.trim()).filter(Boolean).join("\n");
  const fallback = typeof data.fallbackText === "string" ? data.fallbackText.trim() : "";
  const mediaNotes: string[] = [];
  for (const p of parts) {
    if (!isRecord(p)) continue;
    if (p.type === "file" || p.type === "image" || p.type === "video" || p.type === "audio") {
      const asset = isRecord(p.asset) ? p.asset : undefined, name = readNonEmptyString(asset?.name, 120) ?? p.type;
      const aid = readNonEmptyString(p.assetId, 120), caption = readNonEmptyString(p.caption, 160);
      if (p.type === "audio" && !md && !fallback && !caption && typeof p.partId === "string" && p.partId.startsWith("speech:")) continue;
      mediaNotes.push(`附件 ${name}${aid ? ` (id=${aid})` : ""}${caption ? `：${caption}` : ""}`);
    } else if (p.type === "ui") {
      const cid = readNonEmptyString(p.cardId, 120), fb = readNonEmptyString(p.fallbackText, 240);
      if (!md && !fallback && fb) mediaNotes.push(`交互卡片${cid ? ` (${cid})` : ""}：${fb}`);
    }
  }
  const coreText = md || fallback;
  if (!coreText && !mediaNotes.length) return undefined;
  const maxChars = opts.maxChars ?? 1_600;
  const safeCore = coreText ? P.redactSensitiveText(redact(coreText)).trim() : "";
  const clippedCore = safeCore.length <= maxChars ? safeCore : `${safeCore.slice(0, maxChars)}…`;
  const safeMedia = mediaNotes.length ? P.redactSensitiveText(redact(mediaNotes.join("；"))).trim() : "";
  const body = [clippedCore, safeMedia ? `[${safeMedia}]` : ""].filter(Boolean).join(" ");
  if (!body) return undefined;
  const ref = opts.conversationId !== undefined && opts.entryId !== undefined
    ? ` | ref=pub:${opts.conversationId}:${opts.entryId}`
    : opts.entryId !== undefined ? ` | ref=entry:${opts.entryId}` : "";
  return `[已交付 ${formatShortUtcHm(data.createdAt)}${ref}] ${body}`;
}

export function findSafeTurnUserInsertionIndex(messages: readonly { role: string; content?: unknown }[]): number | null {
  const lastUserIdx = messages.findLastIndex((m) => m.role === "user");
  if (lastUserIdx < 0) return null;
  let insertAt = lastUserIdx;
  while (insertAt > 0 && messages[insertAt - 1]?.role === "user") insertAt--;
  if (messages[insertAt]?.role === "toolResult") return null;
  const prev = insertAt > 0 ? messages[insertAt - 1] : undefined;
  if (prev?.role === "assistant" && Array.isArray(prev.content) && prev.content.some((b) => isRecord(b) && b.type === "toolCall")) return null;
  return insertAt;
}
