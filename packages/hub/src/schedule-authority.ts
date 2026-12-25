import { AssistantEntry, UserEntry, type EntryRecord } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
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

export type WorkOwnerSource = "native" | "self" | "topic";

export interface WorkAuthorityGrant {
  targetKey: string; kind: "ticket" | "goal" | "topic"; topicId: string; projectId?: string | null;
  ownerId: string; supervisors: string[]; generation: number; revision?: number; authEpoch: string;
  ownerTransferred?: boolean; ownerSource?: WorkOwnerSource; ownerGrantRevision?: number;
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
  generation?: number; supervisors?: readonly string[];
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
    supervisors: grant?.supervisors ?? target.supervisors, generation: grant?.generation ?? target.generation ?? 0,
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
  if (grant) {
    if (target.expectedAuthEpoch && !grantValid) return deny(false);
  } else if (target.expectedAuthEpoch && target.expectedAuthEpoch !== authEpoch) {
    return deny(false);
  }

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
  if (!grant && !transferredAway && target.kind === "goal" && target.ownerId === caller.callerId
      && (caller.topicId === topicId || Boolean(tp?.collaboration && tp.collaboration.members.includes(caller.callerId)))) {
    return build({ exists: true, summary: true, raw_history: !otherDirect && !target.isPrivateDialogue, follow: true, control: true }, "owner", false);
  }
  if (!grant && !transferredAway && target.kind === "goal" && target.supervisors?.includes(caller.callerId)
      && (!caller.isAutomaticTurn || !target.isPrivateDialogue)) {
    return build({ exists: true, summary: true, raw_history: Boolean(target.allowRawHistory && !caller.isAutomaticTurn), follow: true, control: false }, "supervisor", false);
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

export interface KnownWorkTransferTarget {
  kind: "ticket" | "goal" | "topic"; id: string; topicId: string; ownerId?: string; title?: string; secondaryText?: string;
}

const GENERIC_TITLE_STOPWORDS = new Set([
  "任务", "工单", "目标", "项目", "话题", "会话", "对话", "私聊", "群聊", "测试", "进行", "工作", "事项", "处理", "排查", "调试",
  "检查", "修复", "解决", "优化", "负责", "接手", "接管", "转交", "移交", "跟进", "监督", "帮我", "帮忙", "麻烦", "拜托",
  "这个", "这张", "那个", "那张", "当前", "目前", "手头", "问题", "方案", "计划",
]);

const TRANSFER_BOILERPLATE_WORDS_RE = /(?:全权负责|持续跟进|帮我监督|监督一下|帮我跟进|帮我盯一下|帮我盯着|帮我盯|盯一下|盯着|盯紧|盯好|转交给|移交给|转交|移交|交由|改由|交给|接手|接管|接下来|从现在起|以后|后续|继续|重新|由你来|由你|你来|你们|帮我|帮忙|麻烦|拜托|负责|处理|排查|调试|检查|修复|解决|优化|跟进|监督|管理|推进|执行|完成|看看|一下|整个|全部|所有|上面|刚才|当前|目前|手头|这个|这张|那个|那张|任务|工单|目标|工作|事项|项目|话题|会话|对话|私聊|群聊|测试|进行|问题|方案|计划|进度|情况|状态)/gu;
const MATCHED_TITLE_ACTION_SUFFIX_RE = /(?:设计|开发|实现|构建|编译|部署|发布|上线|联调|评审|验收|评估|配置|调研|制作|排版)/gu;
const TRANSFER_BOILERPLATE_CHARS_RE = /[请让把将给由你我他她它的了着吧呢吗啊呀哦哈和与及或来去在到对向从跟盯管接此该]/gu;
const TRANSFER_BOILERPLATE_EN_RE = /\b(?:please|kindly|can|could|would|will|you|let|have|make|ask|hand\s+over|transfer\s+ownership|transfer|take\s+over|assign|own|keep\s+an\s+eye\s+on|follow\s+up\s+on|follow\s+up|supervise|monitor|manage|handle|from\s+now\s+on|going\s+forward|next|now|to|on|for|of|the|this|that|current|recent|ticket|task|goal|work|progress|status)\b/giu;
const DEICTIC_WORK_RE = /(?:这个|这张|该|此|当前|目前|手头(?:这个|的)?|刚才(?:那个|这个)?|上面(?:那个|这个)?)\s*(?:任务|工单|目标|工作|事项)|\b(?:this|current|the\s+current|that\s+recent)\s+(?:ticket|task|goal)\b/iu;
const QUALIFIED_DEICTIC_RE = /(?:这个|这张|该|此|当前|目前|手头(?:的)?)\s*([\p{Script=Han}A-Za-z0-9_-]{2,20}?)\s*(?:任务|工单|目标|工作|事项)/gu;

function stripTransferBoilerplate(raw: string, agentAliases?: readonly string[]): string {
  let rest = raw;
  const allAliases = [...new Set((agentAliases ?? []).map((a) => a.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (allAliases.length) rest = rest.replace(new RegExp(`@?\\s*(?:${allAliases.map(escRe).join("|")})(?![A-Za-z0-9_-])`, "giu"), " ");
  return rest.replace(/@\s*[A-Za-z][A-Za-z0-9_-]*/gu, " ").replace(/(?:转交给?|移交给?|交由|改由|交给|让|请)\s*@?\s*[A-Za-z][A-Za-z0-9_-]*/giu, " ")
    .replace(TRANSFER_BOILERPLATE_EN_RE, " ").replace(TRANSFER_BOILERPLATE_WORDS_RE, " ").replace(TRANSFER_BOILERPLATE_CHARS_RE, " ");
}

export function hasUnconflictedDeicticTransferRef(
  rawText: string, opts?: { agentAliases?: readonly string[]; namedOwnerAliases?: readonly string[] },
): boolean {
  const clean = rawText.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ")
    .replace(/(?:^|\n)\s*>[^\n]*/g, " ").replace(/[“「『"][^”」』"]*[”」』"]/g, " UNMATCHED_QUOTED_TOPIC ").trim();
  if (!clean || clean.includes("UNMATCHED_QUOTED_TOPIC")) return false;
  const ownerAliases = (opts?.namedOwnerAliases ?? []).map((a) => a.trim()).filter(Boolean);
  const ownerPossessiveRe = ownerAliases.length
    ? new RegExp(`(?:${ownerAliases.map(escRe).join("|")})\\s*(?:的\\s*(?:这个|这张|当前|目前|那个)?\\s*(?:任务|工单|目标|工作|事项)|'s\\s+(?:current\\s+)?(?:ticket|task|goal))`, "iu")
    : null;
  if (!DEICTIC_WORK_RE.test(clean) && !(ownerPossessiveRe && ownerPossessiveRe.test(clean))) return false;
  let rest = ownerPossessiveRe ? clean.replace(new RegExp(ownerPossessiveRe.source, "giu"), " ") : clean;
  rest = rest.replace(new RegExp(DEICTIC_WORK_RE.source, "giu"), " ");
  rest = stripTransferBoilerplate(rest, [...(opts?.agentAliases ?? []), ...ownerAliases]).replace(/[\s\p{P}\p{S}@]+/gu, "");
  return !/[\p{Script=Han}]|[A-Za-z0-9]{2,}/u.test(rest);
}

export function extractTargetPhraseHits(
  cleanText: string,
  targets: readonly KnownWorkTransferTarget[],
  opts?: { agentAliases?: readonly string[] },
): KnownWorkTransferTarget[] {
  const norm = cleanText.toLowerCase();
  const deicticQualifiers = [...cleanText.matchAll(QUALIFIED_DEICTIC_RE)]
    .map((m) => stripTransferBoilerplate(m[1]!, opts?.agentAliases).replace(/[\s\p{P}\p{S}@]+/gu, ""))
    .filter((q) => q.length >= 2 && !GENERIC_TITLE_STOPWORDS.has(q));
  const hasCompetingTopicOutsideMatches = (rawTitle: string, matchedPieces: readonly string[]): boolean => {
    let rem = cleanText.replaceAll(rawTitle, " ");
    for (const p of [...matchedPieces].sort((a, b) => b.length - a.length)) {
      if (p) rem = rem.replace(new RegExp(escRe(p), "giu"), " ");
    }
    rem = stripTransferBoilerplate(rem, opts?.agentAliases).replace(MATCHED_TITLE_ACTION_SUFFIX_RE, " ");
    return /[\p{Script=Han}]|[A-Za-z0-9]{2,}/u.test(rem.replace(/[\s\p{P}\p{S}@]+/gu, ""));
  };
  const scored: Array<{ target: KnownWorkTransferTarget; maxLen: number }> = [];
  for (const t of targets) {
    const rawTitle = t.title?.trim();
    if (!rawTitle || rawTitle.length < 2 || GENERIC_TITLE_STOPWORDS.has(rawTitle)) continue;
    const strippedTitle = stripTransferBoilerplate(rawTitle, opts?.agentAliases);
    if (strippedTitle.replace(/[\s\p{P}\p{S}@]+/gu, "").length < 2) continue;
    let best = 0;
    const matchedPieces: string[] = [];
    if (norm.includes(rawTitle.toLowerCase())) {
      best = Math.max(best, rawTitle.length);
      matchedPieces.push(rawTitle);
    }
    for (const run of strippedTitle.match(/[\p{Script=Han}]{3,}/gu) ?? []) {
      for (let len = run.length; len >= 3; len--) {
        let hit = false;
        for (let i = 0; i + len <= run.length; i++) {
          const sub = run.slice(i, i + len);
          if (!GENERIC_TITLE_STOPWORDS.has(sub) && cleanText.includes(sub)) {
            best = Math.max(best, len);
            matchedPieces.push(sub);
            hit = true;
          }
        }
        if (hit) break;
      }
    }
    for (const tok of strippedTitle.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g) ?? []) {
      if (!GENERIC_TITLE_STOPWORDS.has(tok.toLowerCase()) && norm.includes(tok.toLowerCase())) {
        best = Math.max(best, tok.length);
        matchedPieces.push(tok);
      }
    }
    for (const q of deicticQualifiers) {
      if (rawTitle.toLowerCase().includes(q.toLowerCase())) {
        best = Math.max(best, Math.max(3, q.length));
        matchedPieces.push(q);
      }
    }
    if (best >= 2 && matchedPieces.length > 0 && !hasCompetingTopicOutsideMatches(rawTitle, matchedPieces)) {
      scored.push({ target: t, maxLen: best });
    }
  }
  if (!scored.length) return [];
  const topLen = Math.max(...scored.map((s) => s.maxLen));
  return scored.filter((s) => s.maxLen >= Math.max(2, topLen >= 4 ? 4 : topLen)).map((s) => s.target);
}

function buildKnownTransferCatalog(
  state: Readonly<KuloDurableState> | undefined,
  options?: ValidateWorkTransferOptions,
): KnownWorkTransferTarget[] {
  const map = new Map<string, KnownWorkTransferTarget>();
  for (const kt of options?.knownTargets ?? []) {
    if (kt.id.trim()) map.set(`${kt.kind}:${kt.id.trim()}`, { ...kt, id: kt.id.trim() });
  }
  for (const tk of Object.values(state?.tickets ?? {})) {
    if (!tk || tk.status === "closed") continue;
    const k = `ticket:${tk.id}`;
    if (map.has(k)) continue;
    const origTid = tk.originTopicId
      ?? (tk.originConversationId !== undefined ? state?.conversationToTopic?.[String(tk.originConversationId)] : undefined)
      ?? "root";
    const tp = origTid !== "root" ? state?.topics?.[origTid] : undefined;
    const directMember = tp?.collaboration?.kind === "direct" && tp.collaboration.members.length === 1 ? tp.collaboration.members[0] : undefined;
    map.set(k, {
      kind: "ticket", id: tk.id, topicId: origTid,
      ownerId: tk.memberExecution?.memberId ?? directMember,
      title: tk.title,
    });
  }
  for (const gid of options?.knownTargetIds ?? []) {
    const cleanId = gid.trim();
    if (cleanId && !map.has(`goal:${cleanId}`)) {
      map.set(`goal:${cleanId}`, { kind: "goal", id: cleanId, topicId: options?.topicId ?? "root" });
    }
  }
  for (const tp of Object.values(state?.topics ?? {})) {
    if (!tp || tp.deletedAt !== undefined || tp.archived || tp.archivedFromRoot) continue;
    const k = `topic:${tp.id}`;
    if (map.has(k)) continue;
    const directMember = tp.id === "root"
      ? "kulo"
      : (tp.collaboration?.kind === "direct" && tp.collaboration.members.length === 1 ? tp.collaboration.members[0] : undefined);
    map.set(k, { kind: "topic", id: tp.id, topicId: tp.id, ownerId: directMember, title: tp.title });
  }
  return [...map.values()];
}

function assertExplicitWorkTransferBindings(
  state: Readonly<KuloDurableState> | undefined,
  caller: Readonly<CrossAgentWorkCaller>,
  rawText: string,
  cleanTarget: string,
  requestedKind: "ticket" | "goal" | "topic",
  targetKey: string,
  options?: ValidateWorkTransferOptions,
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
      `(?:@\\s*${p}(?![A-Za-z0-9_-])|(?:转交给?|移交给?|交由|改由|交给|让|请)\\s*@?\\s*(?<![A-Za-z0-9_:-])${p}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_:-])${p}(?![A-Za-z0-9_-])\\s*(?:来|全权|帮忙|接下来)?\\s*(?:接手|接管|全权负责|负责|帮我盯|盯着|盯一下|跟进|监督)|\\b(?:hand\\s+over\\s+to|transfer(?:\\s+ownership)?\\s+to|assign\\s+to)\\s+@?(?<![A-Za-z0-9_:-])${p}(?![A-Za-z0-9_-]))`,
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
  const catalog = buildKnownTransferCatalog(state, options);

  const reqCatalogItem = catalog.find((t) => t.kind === requestedKind && t.id === strippedTarget);
  const matchesReqTitle = Boolean(reqCatalogItem?.title && reqCatalogItem.title.trim().length >= 2 && clean.includes(reqCatalogItem.title.trim()));
  const hasTopicNoun = !matchesReqTitle && (
    /\btopic:[A-Za-z0-9_.-]+/iu.test(noCode)
    || /(?:(?:接手|接管|全权负责|负责|盯(?:一下|着|紧|好)?|跟进|监督)\s*(?:这个|该|整个|此)?\s*(?:话题|会话)|(?:这个|该|整个)\s*(?:话题|会话).{0,12}(?:接手|接管|负责|盯|跟进|监督)|\b(?:take\s+over|supervise|own)\s+(?:this\s+)?(?:topic|conversation)\b)/iu.test(clean)
  );
  const hasGoalNoun = !matchesReqTitle && (/(?:目标|\bgoal\b)/iu.test(clean) || /\bgoal:[A-Za-z0-9_.-]+/iu.test(noCode));
  const hasStrictTicketNoun = !matchesReqTitle && (/(?:工单|\bticket\b)/iu.test(clean) || /\bticket:[A-Za-z0-9_.-]+/iu.test(noCode));
  const hasTaskNoun = hasStrictTicketNoun || (!matchesReqTitle && /(?:任务|\btask\b)/iu.test(clean));
  if (hasTopicNoun && !hasTaskNoun && !hasGoalNoun && requestedKind !== "topic") {
    throw scheduleAuthorityDenied("用户原话指向话题（topic）移交，与请求的非话题目标类型不一致。");
  }
  if (hasGoalNoun && !hasTaskNoun && !hasTopicNoun && requestedKind !== "goal") {
    throw scheduleAuthorityDenied("用户原话指向目标（goal）移交，与请求的目标类型不一致。");
  }
  if (hasStrictTicketNoun && !hasGoalNoun && !hasTopicNoun && requestedKind !== "ticket") {
    throw scheduleAuthorityDenied("用户原话指向工单（ticket）移交，与请求的目标类型不一致。");
  }
  if (hasTaskNoun && !hasTopicNoun && requestedKind === "topic") {
    throw scheduleAuthorityDenied("用户原话指向具体任务或工单，与请求的话题（topic）目标类型不一致。");
  }

  const refMap = new Map<string, { kind?: "ticket" | "goal" | "topic"; id: string }>();
  const addRef = (id: string, kind?: "ticket" | "goal" | "topic") => {
    const cleanId = id.trim();
    if (!cleanId) return;
    if (kind) {
      refMap.delete(`*:${cleanId}`);
      refMap.set(`${kind}:${cleanId}`, { kind, id: cleanId });
    } else if (![...refMap.values()].some((r) => r.id === cleanId)) {
      refMap.set(`*:${cleanId}`, { id: cleanId });
    }
  };

  for (const m of noCode.matchAll(/\b(ticket|goal|topic):([A-Za-z0-9_.-]+)(?![A-Za-z0-9_.-])/giu)) {
    addRef(m[2]!, m[1]!.toLowerCase() as "ticket" | "goal" | "topic");
  }
  const matchedCatalog = catalog.filter((item) =>
    item.id.length >= 2 && item.id !== "root" && !agentAliasLower.has(item.id.toLowerCase())
    && new RegExp(`(?<![A-Za-z0-9_:-])${escRe(item.id)}(?![A-Za-z0-9_-])`, "u").test(noCode));
  const dedupCatalog = matchedCatalog.filter((item) =>
    !matchedCatalog.some((other) => other !== item && other.id.length > item.id.length && other.id.includes(item.id)));
  for (const hit of dedupCatalog) addRef(hit.id, hit.kind);

  const reservedKindWords = new Set(["topic", "ticket", "goal", "task"]);
  for (const m of noCode.matchAll(/(?:话题|会话|\btopic\b)\s*[#：:]?\s*`?([A-Za-z][A-Za-z0-9_.-]{1,120})`?(?![A-Za-z0-9_.:-])/gu)) {
    const tok = m[1]!.trim();
    if (!reservedKindWords.has(tok.toLowerCase()) && !agentAliasLower.has(tok.toLowerCase())) addRef(tok, "topic");
  }
  for (const m of noCode.matchAll(/(?:目标|\bgoal\b)\s*[#：:]?\s*`?([A-Za-z][A-Za-z0-9_.-]*\d[A-Za-z0-9_.-]*|[Gg]-[A-Za-z0-9_.-]+)`?(?![A-Za-z0-9_.:-])/gu)) {
    const tok = m[1]!.trim();
    if (!reservedKindWords.has(tok.toLowerCase()) && !agentAliasLower.has(tok.toLowerCase())) addRef(tok, "goal");
  }
  for (const m of noCode.matchAll(/(?:任务|工单|\btask\b|\bticket\b)\s*[#：:]?\s*`?([A-Za-z][A-Za-z0-9_.-]*\d[A-Za-z0-9_.-]*|[Tt]-[A-Za-z0-9_.-]+)`?(?![A-Za-z0-9_.:-])/gu)) {
    const tok = m[1]!.trim();
    if (!reservedKindWords.has(tok.toLowerCase()) && !agentAliasLower.has(tok.toLowerCase()) && !state?.topics?.[tok]) addRef(tok, "ticket");
  }

  const explicitRefs = [...refMap.values()];
  if (explicitRefs.length > 1) {
    throw scheduleAuthorityDenied("用户原话同时包含多个不同任务或话题标识，存在目标歧义，已拒绝移交。");
  }
  if (explicitRefs.length === 1) {
    const only = explicitRefs[0]!;
    if (only.id !== strippedTarget || (only.kind !== undefined && only.kind !== requestedKind)) {
      throw scheduleAuthorityDenied("用户原话点明的目标类型或标识与请求移交的目标不一致，禁止跨目标串授。");
    }
    return;
  }

  // Fail-Closed positive cross-type contextual binding when no literal ID was written in userText (MF-04 #16):
  if (!catalog.length) return;
  if (!catalog.some((t) => t.kind === requestedKind && t.id === strippedTarget)) {
    throw scheduleAuthorityDenied("移交目标不存在或当前不可移交。");
  }
  const ownerMentions = candidates.filter((c) =>
    c.id !== "kulo" && c.id !== cleanTarget
    && c.aliases.some((a) => new RegExp(`(?<![A-Za-z0-9_:-])${escRe(a)}(?![A-Za-z0-9_-])`, "iu").test(clean)));
  if (ownerMentions.length > 1) {
    throw scheduleAuthorityDenied("用户原话提及了多个归属成员，无法唯一确定移交目标。");
  }

  const filterByNamedOwner = (items: readonly KnownWorkTransferTarget[]): KnownWorkTransferTarget[] => {
    if (ownerMentions.length !== 1) return [...items];
    const namedId = ownerMentions[0]!.id;
    const namedTid = state?.workspaceAgents?.[namedId]?.topicId;
    return items.filter((t) => t.ownerId === namedId || (namedTid !== undefined && t.topicId === namedTid));
  };
  const narrowWorkByNoun = (items: readonly KnownWorkTransferTarget[]): KnownWorkTransferTarget[] => {
    if (hasGoalNoun && !hasTaskNoun) return items.filter((t) => t.kind === "goal");
    if (hasStrictTicketNoun && !hasGoalNoun) return items.filter((t) => t.kind === "ticket");
    return [...items];
  };

  const allAgentAliases = candidates.flatMap((c) => c.aliases);
  const workPool = filterByNamedOwner(catalog.filter((t) => t.kind !== "topic"));
  const topicPool = filterByNamedOwner(catalog.filter((t) => t.kind === "topic" && t.id !== "root"));
  const phraseText = noCode.replace(/`[^`]*`/g, " ").trim();
  const rawWorkPhraseHits = extractTargetPhraseHits(phraseText, workPool, { agentAliases: allAgentAliases });
  const workPhraseHits = rawWorkPhraseHits.length > 1 ? narrowWorkByNoun(rawWorkPhraseHits) : rawWorkPhraseHits;
  if (workPhraseHits.length === 1) {
    const onlyHit = workPhraseHits[0]!;
    if (onlyHit.kind !== requestedKind || onlyHit.id !== strippedTarget) {
      throw scheduleAuthorityDenied("用户原话描述的工作内容与请求移交的目标类型或标识不一致，已拒绝串授。");
    }
    return;
  }
  if (workPhraseHits.length > 1) {
    throw scheduleAuthorityDenied("用户原话匹配到多个候选目标，请指明唯一单号或目标 ID。");
  }

  if (requestedKind === "topic") {
    if (hasTaskNoun || hasGoalNoun) {
      throw scheduleAuthorityDenied("用户原话指向具体任务或目标，严禁整话题（topic）越权移交。");
    }
    const topicPhraseHits = extractTargetPhraseHits(phraseText, topicPool, { agentAliases: allAgentAliases });
    if (topicPhraseHits.length === 1) {
      if (topicPhraseHits[0]!.id !== strippedTarget) {
        throw scheduleAuthorityDenied("用户原话描述的话题与请求移交的话题不一致，已拒绝串授。");
      }
      return;
    }
    if (topicPhraseHits.length > 1) {
      throw scheduleAuthorityDenied("用户原话匹配到多个候选话题，请显式指定 topic:<id>。");
    }
    const expectedImplicitTopic = ownerMentions.length === 1
      ? state?.workspaceAgents?.[ownerMentions[0]!.id]?.topicId
      : caller.topicId;
    if (hasTopicNoun && expectedImplicitTopic && strippedTarget === expectedImplicitTopic) {
      return;
    }
    throw scheduleAuthorityDenied("未显式表达整话题（topic）移交意图，严禁以 topic:root 或话题范围覆盖具体工作项。");
  }

  const hasDeictic = hasUnconflictedDeicticTransferRef(noCode, {
    agentAliases: candidates.flatMap((c) => c.aliases),
    namedOwnerAliases: ownerMentions.length === 1 ? ownerMentions[0]!.aliases : undefined,
  });
  if (!hasDeictic) {
    const ellipsisRest = stripTransferBoilerplate(noCode, allAgentAliases).replace(/[\s\p{P}\p{S}@]+/gu, "");
    const localEllipsisHits = caller.topicId !== "root" && !/[“「『"][^”」』"]*[”」』"]/u.test(noCode) && !/[\p{Script=Han}]|[A-Za-z0-9]{2,}/u.test(ellipsisRest)
      ? narrowWorkByNoun(workPool).filter((t) => t.topicId === caller.topicId)
      : [];
    if (localEllipsisHits.length === 1 && localEllipsisHits[0]!.kind === requestedKind && localEllipsisHits[0]!.id === strippedTarget) return;
    throw new KuloHttpError(409, "unmatched_transfer_target", "用户原话未指定匹配的目标 ID、明确当前任务指代词或正向匹配标题，拒绝盲目移交无关工单。");
  }

  const candidateWork = narrowWorkByNoun(workPool);
  if (ownerMentions.length === 1) {
    if (candidateWork.length === 1 && candidateWork[0]!.kind === requestedKind && candidateWork[0]!.id === strippedTarget) return;
    throw scheduleAuthorityDenied("用户原话提及成员名下无法唯一确定单个目标，请显式指定目标 ID。");
  }
  if (caller.topicId !== "root") {
    const localHits = candidateWork.filter((t) => t.topicId === caller.topicId);
    if (localHits.length === 1 && localHits[0]!.kind === requestedKind && localHits[0]!.id === strippedTarget) return;
    throw scheduleAuthorityDenied("当前会话存在多个或无匹配的移交目标，请显式指明目标 ID。");
  }
  if (candidateWork.length === 1 && candidateWork[0]!.kind === requestedKind && candidateWork[0]!.id === strippedTarget) {
    return;
  }
  throw scheduleAuthorityDenied("跨会话移交存在多个候选目标且原话未指明唯一标识，已按 Fail-Closed 拒绝。");
}

export interface ValidateWorkTransferOptions {
  userText?: string; targetKey?: string; kind?: "ticket" | "goal" | "topic"; topicId?: string;
  projectId?: string | null; ownerId?: string; ownerSource?: WorkOwnerSource; ownerGrantRevision?: number;
  grantedByEntryId?: number; revision?: number; now?: number;
  assistantDoc?: Readonly<Pick<AssistantDurableState, "providerEpochs">>;
  knownTargetIds?: readonly string[];
  knownTargets?: readonly KnownWorkTransferTarget[];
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
  if (mode === "supervisor" && intent !== "supervisor") {
    throw scheduleAuthorityDenied(
      intent === "owner"
        ? "用户原话明确为控制权（owner）接手意图，禁止降级或错配为监督（supervisor）请求消耗。"
        : "普通单句 @提及 不构成持续监督（supervisor）移交。",
    );
  }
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
  assertExplicitWorkTransferBindings(state, caller, userText, cleanTarget, kind, targetKey, options);
  const projectId = currentGrant?.projectId !== undefined ? currentGrant.projectId : options?.projectId;
  if (mode === "supervisor" && currentGrant?.authEpoch) {
    const expectedCurEpoch = computeWorkTargetAuthEpoch(state, options?.assistantDoc, {
      targetKey: currentGrant.targetKey || targetKey,
      topicId: currentGrant.topicId || topicId,
      projectId: currentGrant.projectId !== undefined ? currentGrant.projectId : projectId,
      ownerId: currentGrant.ownerId || baseOwner,
      supervisors: currentGrant.supervisors,
      generation: currentGrant.generation ?? 1,
    });
    if (!currentGrant.authEpoch.startsWith("wa1:") || currentGrant.authEpoch !== expectedCurEpoch) {
      throw new KuloHttpError(
        409,
        "stale_owner_grant",
        "当前负责人或既有工作授权因底座或会话变更已失效，禁止借新增 supervisor 重签或复活失效授权，请先重新确认负责人。",
      );
    }
  }
  const prevSupervisors = (currentGrant?.supervisors ?? []).filter((id) => id && id !== cleanTarget);
  const ownerId = mode === "owner" ? cleanTarget : baseOwner;
  const ownerTransferred = mode === "owner"
    ? true
    : Boolean(currentGrant?.ownerTransferred || (directOwner !== undefined && ownerId !== directOwner) || (topicId === "root" && ownerId !== "kulo"));
  const ownerSource: WorkOwnerSource = mode === "owner"
    ? "self"
    : (options?.ownerSource ?? currentGrant?.ownerSource ?? (ownerTransferred ? "self" : "native"));
  const supervisors = mode === "supervisor" && ownerId !== cleanTarget ? [...prevSupervisors, cleanTarget] : prevSupervisors;
  const generation = mode === "owner" ? (currentGrant?.generation ?? 0) + 1 : Math.max(1, currentGrant?.generation ?? 1);
  const revision = options?.revision ?? (currentGrant?.revision !== undefined ? currentGrant.revision + 1 : 1);
  const ownerGrantRevision = mode === "owner"
    ? revision
    : (options?.ownerGrantRevision ?? currentGrant?.ownerGrantRevision);
  const authEpoch = computeWorkTargetAuthEpoch(state, options?.assistantDoc, { targetKey, topicId, projectId, ownerId, supervisors, generation });
  return compact({
    targetKey, kind, topicId, ...(projectId !== undefined ? { projectId } : {}),
    ownerId, supervisors, generation, revision, authEpoch, ownerTransferred,
    ownerSource, ownerGrantRevision,
    grantedByEntryId: options?.grantedByEntryId ?? currentGrant?.grantedByEntryId,
    updatedAt: options?.now ?? Date.now(),
  }) as WorkAuthorityGrant;
}

// --- Pure Proactive Delivery & Obligation Binding Re-exports (MF-01/09, MF-07/11, MF-08) ---

export {
  assertAttachNextSessionMapping, computeAttachNextReceiverAuthEpoch, findSafeTurnUserInsertionIndex,
  formatShortUtcHm, resolveDeliveryObligationId, resolveValidAttachNextTopic,
  summarizeContentPublicationData, verifyAttributedPublicationPayload,
} from "./proactive-delivery-verify.js";
