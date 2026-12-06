import {
  deriveConnectedExternalClients, externalClientConnectionId, externalClientDisplayName,
  isSupportedExternalAgentKind, type EnvNodeDescriptor, type ExternalAgentBinding,
  type ExternalClientConnection, type RolePreset,
} from "@kulo/protocol";

const isExternalRole = (role: RolePreset) => Boolean(role.external || role.externalClientId);

export function externalClientFlags(
  target: { kind?: string; envId?: string; experimental?: boolean; verifiedAt?: number } | undefined,
  envs?: readonly EnvNodeDescriptor[],
) {
  const kind = target?.kind;
  const reserved = kind === "dots" || kind === "muse";
  const experimental = Boolean(target?.experimental || kind === "grok-bot");
  const verified = Boolean(target?.verifiedAt);
  const supported = Boolean(kind && isSupportedExternalAgentKind(kind));
  const offline = Boolean(target?.envId && envs?.find((e) => e.id === target.envId)?.online === false);
  return { reserved, experimental, verified, supported, offline, ready: Boolean(verified && supported && !reserved && !experimental) };
}

export function internalAgentPresets(roles: Record<string, RolePreset>): Record<string, RolePreset> {
  return Object.fromEntries(Object.entries(roles).filter(([, r]) => !isExternalRole(r)));
}

export function externalAgentPresets(roles: Record<string, RolePreset>): Record<string, RolePreset> {
  return Object.fromEntries(Object.entries(roles).filter(([, r]) => isExternalRole(r)));
}

export function withExternalAgentPresets(internal: Record<string, RolePreset>, latest: Record<string, RolePreset>): Record<string, RolePreset> {
  return { ...internalAgentPresets(internal), ...externalAgentPresets(latest) };
}

export function roleExternalClientId(role: RolePreset): string | undefined {
  return role.externalClientId?.trim() || (role.external ? externalClientConnectionId(role.external) : undefined);
}

export function externalClientBindingFromConnection(c: ExternalClientConnection): ExternalAgentBinding {
  return {
    kind: c.kind, envId: c.envId,
    ...(c.executable ? { executable: c.executable } : {}),
    ...(c.kind === "acp" && c.acpArgs?.length ? { acpArgs: [...c.acpArgs] } : {}),
    ...(c.agentRef ? { agentRef: c.agentRef } : {}),
    ...(c.cdpUrl ? { cdpUrl: c.cdpUrl } : {}),
    ...(c.experimental !== undefined ? { experimental: c.experimental } : {}),
    ...(c.version ? { version: c.version } : {}),
    ...(c.verifiedAt !== undefined ? { verifiedAt: c.verifiedAt } : {}),
    ...(c.capabilities ? { capabilities: { ...c.capabilities } } : {}),
  };
}

export function formatExternalClientTarget(
  client: Pick<ExternalClientConnection, "kind" | "label" | "agentRef" | "envId">,
  envs?: readonly EnvNodeDescriptor[],
): string {
  return `${externalClientDisplayName(client)} @ ${envs?.find((e) => e.id === client.envId)?.name ?? client.envId}`;
}

export function switchRoleEngine(role: RolePreset, client: ExternalClientConnection | undefined): RolePreset {
  const { provider: _p, escalationModel: _e, ...rest } = role;
  if (!client) {
    const { modelId: _m, serviceTier: _s, externalClientId: _c, external: _x, dispatchPolicy: _d, ...builtin } = rest;
    return { ...builtin, thinkingLevel: "auto" };
  }
  const sameClient = roleExternalClientId(role) === client.id;
  const base = sameClient ? rest : (({ modelId: _m, serviceTier: _s, dispatchPolicy: _d, ...kept }) => kept)(rest);
  return {
    ...base, externalClientId: client.id, external: externalClientBindingFromConnection(client),
    thinkingLevel: sameClient ? (role.thinkingLevel ?? "auto") : "auto",
  };
}

export function deriveExternalClients(
  roles: Record<string, RolePreset>,
  savedClients?: Record<string, ExternalClientConnection>,
): ExternalClientConnection[] {
  return deriveConnectedExternalClients(roles, savedClients);
}
