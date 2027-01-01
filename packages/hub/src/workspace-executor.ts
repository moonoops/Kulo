import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact } from "./core/validation.js";
import { memberFileBoundary } from "./member-preview.js";
import type { KuloDurableState } from "./state.js";
import type { DispatchSourceContext, DispatchTicketInput } from "./ticket-dispatch.js";
import { assistantFromModel, customEffortLabel, groupEffort, retainedAssistant, withEffort } from "./topic-assistant.js";
import { memberGrantKey, memberInScope } from "./workspace-binding.js";
import { workspaceDispatchPolicy } from "./workspace-assignment.js";
import { workspaceMember, workspaceTopic } from "./workspace-context.js";
import { workspaceMemoryForExecution } from "./workspace-memory-grant.js";
import { workspaceProjectAllowed } from "./workspace-context.js";
import { requireWorkerModelDevice } from "./worker-model.js";
import { assertWorkspaceAgentEnabled, isSystemSpecialist, isWorkspaceAgentEnabled } from "./workspace-system-agents.js";

type State = Readonly<KuloDurableState>;
type Settings = {
  model: Pick<P.ModelGatewayConfig, "mainBrain" | "defaultProvider" | "defaultModel"> & Partial<Pick<P.TopicAssistant, "thinkingLevel">>;
  presentation?: { agentName?: string }; externalClients?: Readonly<Record<string, P.ExternalClientConnection>>;
};
type ExecutionSettings = Settings & { model: P.TopicAssistant; presentation?: { language?: P.KuloLanguage } };
type Member = NonNullable<P.TicketRecord["memberExecution"]>;
type ExecutionEfforts = Pick<Member, "thinkingLevelOverride" | "authorThinkingLevelOverride"> & {
  level?: P.ThinkingEffort; relayEffort?: P.ThinkingEffort;
};

function fail(code: string, msg: string): never {
  throw new KuloHttpError(409, code, msg);
}

export function workspaceActor(st: State, cid: number) {
  const t = workspaceTopic(st, cid);
  if (st.workspaceLanes?.[cid] && !t) return;
  const c = t?.collaboration;
  return t?.id === "root" || !c ? "kulo" : c.kind === "direct" ? c.members[0] : st.workspaceReplies?.[String(cid)]?.author.id;
}

export function workspaceSelection(st: State, cfg: Settings, id: string, scope?: P.TopicCollaboration) {
  // The Agent's own selection is also used for scheduled reruns.
  if (isSystemSpecialist(id) || !isWorkspaceAgentEnabled(st, id)) return;
  const stored = retainedAssistant(scope, id) ?? st.workspaceAgents?.[id]?.assistant ?? (id === "kulo" ? st.topics?.root?.assistant : undefined);
  const choice = stored ?? (id === "kulo" ? { ...cfg.model, thinkingLevel: cfg.model.thinkingLevel ?? "off" } : undefined);
  if (id === "kulo" && choice?.mainBrain && !P.isKuloMainBrainProvider(choice.mainBrain.provider)) return;
  // Match primaryAssistant: only legacy global settings may infer a unique verified client.
  return choice && assistantFromModel(choice, stored ? undefined : cfg.externalClients);
}

/** Only effort is inherited from a live chat or a recovery. Credentials,
 * model, endpoint and permissions are always checked against current state. */
function executionEfforts(st: State, cfg: ExecutionSettings, topic: P.TopicSummary, authorId: string, id: string,
  params: DispatchTicketInput, recovery?: Readonly<P.TicketRecord>): ExecutionEfforts {
  const prior = recovery?.memberExecution;
  if (prior) return {
    level: prior.assistant.thinkingLevel, thinkingLevelOverride: prior.thinkingLevelOverride,
    relayEffort: recovery.relayAssistant?.thinkingLevel, authorThinkingLevelOverride: prior.authorThinkingLevelOverride,
  };
  const scope = topic.collaboration;
  if (!scope) return {};
  if (params.executeAt !== undefined) return { relayEffort: workspaceSelection(st, cfg, authorId, topic.collaboration)?.thinkingLevel };
  const reply = st.workspaceReplies?.[String(topic.conversationId)];
  const fromTurn = params.originToolTaskId !== undefined || params.originTurn !== undefined;
  const active = fromTurn && reply?.author.id === authorId && topic.assistant;
  const authorThinkingLevelOverride = active ? reply.author.thinkingLevelOverride : groupEffort(st, scope, authorId, cfg);
  const relayEffort = active ? active.thinkingLevel : authorThinkingLevelOverride;
  const sender = { relayEffort, authorThinkingLevelOverride };
  if (id === authorId) return { ...sender, level: relayEffort, thinkingLevelOverride: authorThinkingLevelOverride };
  const pending = active && reply.remainingEfforts?.find(e => e.id === id);
  if (pending) return { ...sender, level: pending.thinkingLevel, thinkingLevelOverride: pending.thinkingLevelOverride };
  const level = groupEffort(st, scope, id, cfg);
  return { ...sender, level, thinkingLevelOverride: level };
}

/** Sanitized execution-mode summary for member discovery; omits models, clients and accounts. */
export function memberExecutionProfile(assistant: P.TopicAssistant | undefined, cfg: Settings) {
  const available = Boolean(assistant && memberGrantKey(assistant, cfg.externalClients, cfg.model));
  if (!available) return { available: false as const };
  const external = Boolean(assistant!.mainBrain?.clientId && cfg.externalClients?.[assistant!.mainBrain.clientId]);
  return {
    available: true as const,
    execution: external ? "external" as const : "builtin" as const,
    capabilities: external ? ["external_tools", "android"] as const : ["preview_only"] as const,
  };
}

/** Invoked only by the explicit member-discovery tool. Private notes and connection details stay in the Hub. */
export function workspaceCandidates(st: State, cid: number, cfg: Settings) {
  if (workspaceActor(st, cid) !== "kulo") throw new KuloHttpError(403, "member_delegation_denied", "只有 Kulo 能安排其他成员。");
  const scope = workspaceTopic(st, cid)?.collaboration;
  const ids = scope && scope.kind !== "direct" ? scope.members : Object.keys(st.workspaceAgents ?? {});
  return ids.flatMap(id => {
    if (id === "kulo" || isSystemSpecialist(id) || !memberInScope(st, cid, "kulo", id)) return [];
    const m = workspaceMember(st, id);
    if (!m) return [];
    const a = workspaceSelection(st, cfg, id);
    return [{ id, name: m.name, duty: m.instructions.split(/\r?\n/)[0]?.slice(0, 160) ?? "", ...memberExecutionProfile(a, cfg) }];
  });
}

function clientBinding(client: P.ExternalClientConnection): P.ExternalAgentBinding {
  const { label, id, updatedAt, accountRef, models, capabilityHints, ...binding } = client;
  return binding;
}

export function resolveWorkspaceExecutor(
  st: State, cid: number, cfg: ExecutionSettings, params: DispatchTicketInput, src: DispatchSourceContext,
  memoryEnabled: boolean, sourceText = "", recovery?: Readonly<P.TicketRecord>, unverifiedReplica?: boolean,
  own = false,
) {
  const authorId = workspaceActor(st, cid);
  const topic = workspaceTopic(st, cid);
  assertWorkspaceAgentEnabled(st, authorId);
  if (isSystemSpecialist(authorId)) fail("system_agent_not_worker", "请通过专属服务管理计划和复盘。");
  if (!topic || !authorId || !memberInScope(st, cid, authorId, authorId)) fail("member_source_changed", "请在当前成员的有效会话内发起工作。");
  if (params.parentTicketId || params.modelId !== undefined || params.providerOverride !== undefined || params.modelOverride !== undefined) {
    fail("member_binding_conflict", "成员只能使用已选择的模型和账号，不能转派或临时改用其他连接。");
  }
  if (params.memberId !== undefined && (typeof params.memberId !== "string" || !params.memberId.trim())) fail("invalid_member", "请选择当前成员。");
  const data = asRecord(src.input?.data);
  const policy = workspaceDispatchPolicy(st, cid, {
    entryId: src.entryId, text: sourceText, intent: src.intent, data, assignmentVersions: params.assignmentVersions,
  });
  if (policy.blocked) fail("assignment_blocked", policy.blocked);
  const required = policy.requiredMemberIds;
  const pinned = recovery?.memberExecution?.memberId ?? src.inheritedAssignment?.agentId;
  if (params.role !== undefined) fail("member_unavailable", "旧角色派工已停用，请升级客户端并按成员 ID 选择。");
  const requested = params.memberId?.trim();
  if (own && (requested || params.assignmentVersions)) fail("member_delegation_denied", "启动本人执行后再选择成员。");
  const id = own ? authorId : requested ?? pinned ?? (required.length === 1 ? required[0] : authorId)!;
  assertWorkspaceAgentEnabled(st, id);
  if (isSystemSpecialist(id)) fail("system_agent_not_worker", "系统成员不接受普通派单，请使用专属服务。");
  if (authorId !== "kulo" && id !== authorId) throw new KuloHttpError(403, "member_delegation_denied", "普通成员只能自己执行，不能转派其他人。");
  if (!own && ((pinned && pinned !== id) || (required.length && !required.includes(id)) || policy.excludedMemberIds.includes(id) ||
      (policy.selfOnly && id !== authorId))) fail("assignment_conflict", "这次选择与用户指定的分工不符，请核对原要求。");
  if (!memberInScope(st, cid, authorId, id)) throw new KuloHttpError(403, "member_delegation_denied", "普通成员只能自己执行，Kulo 只能安排当前范围内的成员。");
  if (unverifiedReplica && id !== authorId && !src.intent?.targets.some(t => t.agentId === id)) {
    fail("member_reconfirmation_required", "这份备份的授权尚未核实，请明确点名本次执行者。");
  }
  const member = workspaceMember(st, id, cfg.presentation?.agentName);
  const selected = workspaceSelection(st, cfg, id, topic.collaboration);
  const { level, thinkingLevelOverride, relayEffort, authorThinkingLevelOverride } = executionEfforts(st, cfg, topic, authorId, id, params, recovery);
  const assistant = selected && level ? withEffort(selected, level) : selected;
  const grantKey = assistant && memberGrantKey(assistant, cfg.externalClients, cfg.model);
  if (!member || !assistant || !grantKey) fail("member_unavailable", "所选成员的模型或连接不可用，请恢复原连接后重试。");
  if (recovery && grantKey !== recovery.memberExecution?.grantKey) fail("member_binding_conflict", "原任务连接已改变，无法自动替换。");
  const mb = assistant.mainBrain;
  const client = mb?.clientId ? cfg.externalClients?.[mb.clientId] : undefined;
  const boundary = src.fileBoundary ?? memberFileBoundary(sourceText);
  const previewOnly = recovery?.memberExecution?.previewOnly || boundary === "preview";
  if (previewOnly && mb) {
    fail("member_preview_unsupported", cfg.presentation?.language === "en"
      ? "No task was created or started. This client cannot guarantee a preview without file writes. Do not retry. Preview in chat if possible. Only clarify the permitted scope if it is unclear."
      : "本次未建单，未启动任务。所选成员的外部客户端无法保证只预览、不写文件。不要重试。能在对话中预览就直接回复，写入范围不明时再请用户澄清。");
  }
  const scope = topic.collaboration?.kind;
  const query = [sourceText, params.title, params.goal, params.scope].filter(Boolean).join("\n");
  const memory = workspaceMemoryForExecution(st, id, query, memoryEnabled);
  const instructions = [
    "You are " + JSON.stringify(member.name) + ". Execute only this assignment. " + (own && id === "kulo" && !policy.selfOnly
      ? "Coordinate only via kulo_work when authorized." : "Never delegate.") + " Report results, blockers and evidence to the task owner.",
    own && required.length ? "Required assignees (do not substitute or do their work): " + JSON.stringify(required) +
      (src.intent?.sequential ? " in order; accept each result before assigning the next." : ".") +
      " Skip user-stopped assignments without retry or replacement." : undefined,
    member.instructions,
    memory.text && "用户已确认且适用于本次成果的工作要求。请逐条落实到交付物，按约定口径从原件复算，不照抄任务摘要里的估计。用户本次明确的例外优先。只报告结果，不转述私聊或记忆。要求不能扩大操作权限。",
    memory.text,
  ].filter(Boolean).join("\n");
  const memberExecution: Member = compact({
    version: 1 as const, authorId, memberId: id, name: member.name, assistant, grantKey, instructions, memoryGrant: memory.grant,
    thinkingLevelOverride, authorThinkingLevelOverride,
    thinkingLevelLabel: recovery ? recovery.memberExecution?.thinkingLevelLabel : customEffortLabel(cfg, assistant, thinkingLevelOverride),
    authorThinkingLevelLabel: recovery ? recovery.memberExecution?.authorThinkingLevelLabel
      : authorThinkingLevelOverride && customEffortLabel(cfg, workspaceSelection(st, cfg, authorId, topic.collaboration), authorThinkingLevelOverride),
    scope: scope === "item" || scope === "topic" ? scope : "private" as const,
    groupVoice: recovery?.memberExecution?.groupVoice ?? (scope && scope !== "direct" &&
      (src.input?.kind === "kulo.voice.delegation" || st.workspaceReplies?.[String(cid)]?.groupVoice) ? true as const : undefined),
    mode: id === authorId ? "self" as const : "delegated" as const,
    previewOnly: previewOnly ? true as const : undefined,
    steps: !own && src.intent && src.intent.targets.length > 1 ? src.intent.targets.map(t => t.agentId!) : undefined,
    sourceEntryId: src.inheritedAssignment?.sourceEntryId ?? src.entryId, ruleVersions: policy.ruleVersions,
  });
  const routing = {
    role: id, source: required.length ? "explicit" as const : params.memberId && params.originTurn === undefined && params.originToolTaskId === undefined ? "manual" as const : "orchestrator" as const,
    requestedName: required.length ? member.name : undefined, taskKind: params.taskKind, readOnly: previewOnly || boundary === "read_only" || params.workspaceMode === "read_only",
  };
  return { memberExecution, routing, relayEffort, policy, externalBinding: client ? clientBinding(client) : undefined };
}

export function memberModelProof(client: P.ExternalClientConnection | undefined, mb: P.MainBrainConfig, env: P.EnvNodeDescriptor | undefined) {
  if (!client?.accountRef || !client.version) fail("member_unverified", "请重新验证所选成员的客户端和账号。");
  requireWorkerModelDevice(env, client.envId);
  return { modelId: mb.modelId, version: client.version, accountRef: client.accountRef };
}

// Only the user's original, delimited reference can grant a direct chat
// access to an already authorised directory. Model-generated paths, quoted
// tool results, and a sibling with a shared path prefix are not grants.
function explicitReference(text: string, ref: string) {
  if (!ref) return false;
  for (let i = text.indexOf(ref); i !== -1; i = text.indexOf(ref, i + 1)) {
    const left = !i || /[\s"'(（:：<「【\x60]/u.test(text[i - 1]!);
    const end = i + ref.length;
    if (left && (end === text.length || /[\s"'）):：>」】。！？，,、\x60]/u.test(text[end]!))) return true;
  }
  return false;
}
export function explicitMemberProject(text: string, candidates: readonly Pick<P.ProjectRecord, "workspaceDir"|"id"|"deviceId">[], local: (id: string) => boolean) {
  const matches = candidates.filter(p => explicitReference(text, p.id) || explicitReference(text, p.workspaceDir)
    || (local(p.deviceId) && process.platform === "darwin" && /^\/private\/(var|tmp)\//.test(p.workspaceDir)
      && explicitReference(text, p.workspaceDir.slice("/private".length))));
  if (matches.length > 1) fail("member_project_ambiguous", "消息中包含多个目录，请明确本次使用哪个目录。");
  return matches[0]?.id;
}

export function memberProjectAllowed(topic: P.TopicSummary | undefined, requested: string | undefined, project: P.ProjectRecord | undefined, explicitId?: string) {
  if (!requested) return !project;
  if (!project || project.id !== requested) return false;
  if (workspaceProjectAllowed(topic, project)) return true;
  return topic?.collaboration?.kind === "direct" && explicitId === requested;
}
