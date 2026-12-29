import type * as P from "@kulo/protocol";
import { canonicalFingerprint, own, vals } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import type { KuloDurableSettings as Settings } from "./settings.js";
import type { KuloDurableState as State } from "./state.js";
import { assistantEfforts, defaultMemberAssistant, groupEffort, withEffort } from "./topic-assistant.js";
import { invalid } from "./workspace-rules.js";
import { isGroupParticipant, isWorkspaceAgentEnabled } from "./workspace-system-agents.js";

type Supported = (choice: P.TopicAssistant) => boolean;
const missing = () => new KuloHttpError(404, "topic_not_found", "该会话已不可用。");

function activeTopic(st: State, id?: string) {
  const topic = id && own(st.topics, id);
  if (!topic || topic.deletedAt != null || topic.archived || st.conversationToTopic?.[String(topic.conversationId)] !== id) throw missing();
  return topic;
}

export function effortView(st: State, cfg: Settings, topicId: string, supported: Supported): P.WorkspaceEffortView {
  const topic = activeTopic(st, topicId);
  const scope = topic.collaboration;
  const group = scope?.kind === "item" ? activeTopic(st, scope.parentId) : scope?.kind === "topic" ? topic : undefined;
  if (group && group.collaboration?.kind !== "topic") throw missing();
  const ids = scope?.members ?? (topicId === "root" ? ["kulo"] : []);
  if (!group && (ids.length !== 1 || own(st.workspaceAgents, ids[0]!)?.topicId !== topicId)) throw missing();
  const members: P.WorkspaceEffortMember[] = [];
  // Several members often share one model. Resolve live capabilities just once per view.
  const modelOptions = new Map<string, P.WorkspaceEffortMember["options"]>();
  for (const id of ids) {
    const agent = own(st.workspaceAgents, id);
    if (!agent || !(group ? isGroupParticipant(st, id) && group.collaboration!.members.includes(id) : isWorkspaceAgentEnabled(st, id))) continue;
    const choice = defaultMemberAssistant(st, id, cfg, scope);
    const mb = choice.mainBrain;
    const key = JSON.stringify(mb ? [mb.provider, mb.clientId, mb.modelId] : [choice.defaultProvider, choice.defaultModel]);
    let options = modelOptions.get(key);
    if (!options) {
      options = assistantEfforts(cfg, choice).filter(o => mb || supported(withEffort(choice, o.id)));
      modelOptions.set(key, options);
    }
    const pin = own(group?.collaboration?.thinkingLevels, id);
    members.push(compact({
      id, name: id === "kulo" ? cfg.presentation.agentName : agent.name, defaultLevel: choice.thinkingLevel, options,
      effort: pin && options.some(o => o.id === pin) ? pin : undefined,
    }));
  }
  const revision = canonicalFingerprint([
    topic.id, topic.conversationId, topic.effortRevision, scope?.revision, group?.id, group?.collaboration?.revision, group?.effortRevision,
    cfg.revisions.model, cfg.revisions.roles, members, members.map(m => st.workspaceAgents![m.id]!.revision),
  ]);
  return compact({ topicId, groupId: group?.id, revision, members });
}

export function setGroupEffort(st: State, groupId: string, agentId: string, level: P.ThinkingEffort | null) {
  const group = activeTopic(st, groupId).collaboration;
  if (group?.kind !== "topic" || !group.members.includes(agentId)) invalid();
  if (level !== null) {
    group.thinkingLevels = { ...group.thinkingLevels, [agentId]: level };
  } else if (group.thinkingLevels) {
    delete group.thinkingLevels[agentId];
    if (!Object.keys(group.thinkingLevels).length) delete group.thinkingLevels;
  }
  for (const topic of vals(st.topics)) {
    if (topic.deletedAt != null || (topic.id !== groupId && topic.collaboration?.parentId !== groupId)) continue;
    topic.effortRevision = (topic.effortRevision ?? 0) + 1;
  }
}

/** Notify all views that depend on these Agents. Never change a turn, a draft, or the sidebar order. */
export function refreshEffortViews(st: State, cfg: Settings, supported: Supported, changed?: readonly string[]) {
  for (const topic of vals(st.topics)) {
    if (topic.deletedAt != null) continue;
    const scope = topic.collaboration;
    let notify = changed && (scope?.members.some(id => changed.includes(id)) || (topic.id === "root" && changed.includes("kulo")));
    if (scope?.kind === "topic" && scope.thinkingLevels) {
      for (const [id, level] of Object.entries(scope.thinkingLevels)) {
        if (changed && !changed.includes(id)) continue;
        const choice = defaultMemberAssistant(st, id, cfg, scope);
        if (groupEffort(st, scope, id, cfg, choice) && (choice.mainBrain || supported(withEffort(choice, level)))) continue;
        delete scope.thinkingLevels[id];
        notify = true;
      }
      if (!Object.keys(scope.thinkingLevels).length) delete scope.thinkingLevels;
    }
    if (notify) topic.effortRevision = (topic.effortRevision ?? 0) + 1;
  }
}
