import * as P from "@kulo/protocol";
import { canonicalFingerprint as digest } from "./capability-helpers.js";
import { executionBindingValid, executionRouteCurrent } from "./execution-wait-guard.js";
import type { KuloDurableState } from "./state.js";
import { executorGrantKey } from "./worker-model.js";
import { workspaceTopic } from "./workspace-topic.js";
import { isSystemSpecialist, isWorkspaceAgentEnabled } from "./workspace-system-agents.js";

type Clients = Readonly<Record<string, P.ExternalClientConnection>> | undefined;
type Ticket = Readonly<P.TicketRecord>;
type State = Readonly<KuloDurableState>;

type ModelSource = Partial<P.PublicModelGatewayConfig>;

export function memberGrantKey(assistant: P.TopicAssistant, clients: Clients, model?: ModelSource) {
  const mb = assistant.mainBrain;
  if (!mb) {
    if (!assistant.defaultModel?.trim()) return;
    const id = assistant.defaultProvider;
    const provider = model?.customProviders?.find(p => p.id === id);
    // Additional OAuth accounts have distinct provider IDs. For API entries
    // also pin the non-secret destination, independently of the display name.
    const target = provider ? [provider.baseUrl, provider.api, provider.vertexProject, provider.vertexLocation]
      : id === "kulo-gateway" ? [model?.baseUrl, model?.apiMode, model?.vertexProject, model?.vertexLocation, !!model?.gatewayDisabled] : undefined;
    return digest([id, assistant.defaultModel, assistant.thinkingLevel, target]);
  }
  const client = mb.clientId && clients?.[mb.clientId];
  if (!client || !P.verifiedChatModel(client, mb) || !P.isStableExternalAgentBinding(client)) return;
  // UI labels and catalog ordering may change without changing the account.
  return digest([mb, client.id, client.kind, client.envId, client.version, client.accountRef ?? client.verifiedAt,
    client.executable, client.agentRef, client.acpArgs, client.executionPlane, client.bridgeTransport, client.endpointUrl,
    client.webhookRef, client.credentialRef, client.bridgeAccountId, client.privacyTier]);
}

export function memberBindingBlock(t: Ticket, clients: Clients, model?: ModelSource) {
  if (!executionBindingValid(t)) return "无法识别成员绑定。";
  const m = t.memberExecution;
  if (!m) return t.executionVersion !== undefined ? "成员绑定丢失，请核对后重新安排。" : undefined;
  if (!m.assistant) return "无法识别成员绑定。";
  const mb = m.assistant.mainBrain, ext = t.externalExecution, d = t.delegation;
  if (m.memberId === "kulo" && mb && !P.isKuloMainBrainProvider(mb.provider)) return "请为 Kulo 重新选择模型后再安排任务。";
  if (m.version !== 1 || !m.memberId || m.memberId !== t.role || m.memberId !== t.agentAssignment?.agentId ||
      !m.grantKey || m.grantKey !== memberGrantKey(m.assistant, clients, model) || !d || d.mode !== "standard" ||
      d.executor.bindingKey !== executorGrantKey(t) || d.executor.role !== m.memberId || !!mb !== !!ext ||
      (ext && (ext.allowSubagents || ext.clientId !== mb?.clientId || ext.modelId !== mb?.modelId ||
        ext.binding.envId !== t.envId || (ext.confirmedModelId && ext.confirmedModelId !== mb?.modelId)))) {
    return "原任务绑定的成员、连接或授权已变化，请核对后继续。";
  }
}

export function memberInScope(st: State, cid: number, authorId: string, id: string) {
  if (isSystemSpecialist(authorId) || isSystemSpecialist(id)) return false;
  const lane = st.workspaceLanes?.[cid];
  if (lane && lane.memberId !== authorId) return false;
  const t = workspaceTopic(st, cid);
  if (!t || t.archived || t.deletedAt || t.archivedFromRoot || t.conversationId !== cid) return false;
  const scope = t.collaboration;
  const present = (key: string) => {
    if (key === "kulo") return true;
    if (!isWorkspaceAgentEnabled(st, key)) return false;
    const agent = st.workspaceAgents?.[key];
    const direct = agent?.id === key && st.topics?.[agent.topicId];
    return !!direct && !direct.deletedAt && !direct.archived;
  };
  if (!present(id) || !present(authorId) || (authorId !== "kulo" && authorId !== id)) return false;
  if (t.id === "root" || !scope) return authorId === "kulo";
  if (scope.kind === "direct") return authorId === id && scope.members[0] === id;
  return scope.members.includes(authorId) && scope.members.includes(id);
}

export function memberTicketInScope(st: State, t: Ticket) {
  return executionRouteCurrent(st, t) && memberScope(st, t);
}

/** Recheck historical inputs for revocation only. This does not authorize
 * another execution, delivery or read from an obsolete assignment. */
export function memberTicketGrantInScope(st: State, t: Ticket) {
  return executionBindingValid(t) && memberScope(st, t);
}

function memberScope(st: State, t: Ticket) {
  const m = t.memberExecution;
  if (!m) return t.executionVersion === undefined;
  const cid = t.originConversationId;
  if (!cid || st.conversationToTopic?.[String(cid)] !== t.originTopicId || !memberInScope(st, cid, m.authorId, m.memberId)) return false;
  const topic = st.topics?.[t.originTopicId!];
  const c = topic?.collaboration;
  return !t.projectId || !c || c.kind === "direct" || topic?.id === "root" ||
    !!topic && P.matchesTopicDirectory(topic, t.projectId, t.grantRevision);
}
