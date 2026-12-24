import { isHubRemoteAgentBinding, type KuloSettingsView, type TopicSummary, type WorkspaceAgent } from "@kulo/protocol";

export function specialistRole(agent?: WorkspaceAgent) {
  const role = agent?.systemRole;
  return role === "orchestrator" || role === "evolver" ? role : undefined;
}

export function specialistClients(settings: KuloSettingsView) {
  return Object.fromEntries(Object.entries(settings.externalClients ?? {})
    .filter(([, client]) => client.kind === "pi" && !isHubRemoteAgentBinding(client)));
}

// A direct topic can be updated before the roster broadcast reaches this client.
export function disabledDirect(topic?: TopicSummary, agents: readonly Pick<WorkspaceAgent, "id" | "enabled">[] = []) {
  const scope = topic?.collaboration;
  return scope?.kind === "direct" && (scope.enabled === false ||
    agents.some(agent => agent.enabled === false && scope.members.includes(agent.id)));
}

// An external Kulo client can coexist with an independently configured direct
// default. Never inherit the external client or substitute for an explicit binding.
export function followedModel(agents: readonly WorkspaceAgent[], settings?: KuloSettingsView | null) {
  const primary = agents.find(agent => agent.id === "kulo")?.assistant;
  const source = primary && !primary.mainBrain ? primary : settings?.blocks.model.value;
  if (!source?.defaultModel.trim()) return;
  return { defaultProvider: source.defaultProvider, defaultModel: source.defaultModel, thinkingLevel: source.thinkingLevel };
}
