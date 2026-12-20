import {
  defaultRolePresets, externalClientConnectionId, externalClientDisplayName, HUB_REMOTE_ENV_ID,
  isHubRemoteAgentBinding, isStableExternalAgentBinding, type EnvNodeDescriptor, type ExternalAgentBinding,
  type ExternalAgentModelInfo, type ExternalClientConnection, type KuloLanguage,
  type KuloSettingsView, type RolePreset,
} from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import { distinctLabels } from "./option-labels";

export type RoleMutation =
  | { kind: "enabled"; id: string; enabled: boolean }
  | { kind: "create"; role: RolePreset }
  | { kind: "delete"; id: string }
  | { kind: "restore"; language?: KuloLanguage };

export const roleExternalClientId = (role: RolePreset): string | undefined =>
  role.externalClientId?.trim() || (role.external ? externalClientConnectionId(role.external) : undefined);

export const findExternalModel = (models: readonly ExternalAgentModelInfo[] | undefined, modelId?: string) => {
  const id = modelId?.trim();
  return models?.find((m) => (id ? m.id === id : Boolean(m.isDefault)));
};

export function externalClientFlags(
  target: {
    kind?: string; envId?: string; experimental?: boolean; verifiedAt?: number;
    executionPlane?: ExternalAgentBinding["executionPlane"]; bridgeTransport?: ExternalAgentBinding["bridgeTransport"];
  } | undefined,
  envs?: readonly EnvNodeDescriptor[],
) {
  const kind = target?.kind;
  const binding = kind ? {
    kind: kind as ExternalAgentBinding["kind"],
    envId: target?.envId ?? "",
    executionPlane: target?.executionPlane,
    bridgeTransport: target?.bridgeTransport,
  } : undefined;
  const supported = Boolean(binding && isStableExternalAgentBinding(binding));
  const reserved = !supported && (kind === "dots" || kind === "muse");
  const experimental = !supported && Boolean(target?.experimental || kind === "grok-bot");
  const verified = Boolean(target?.verifiedAt);
  const isHubRemote = Boolean(binding && isHubRemoteAgentBinding(binding));
  const offline = !isHubRemote && Boolean(target?.envId && envs?.find((e) => e.id === target.envId)?.online === false);
  return { reserved, experimental, verified, supported, offline, ready: Boolean(verified && supported && !reserved && !experimental) };
}

export type ExternalClientFlags = ReturnType<typeof externalClientFlags>;

export const externalClientStatusLabel = (
  f: ExternalClientFlags, tr: (zh: string, en: string) => string, kind: "chip" | "suffix" = "chip",
): string => {
  if (kind === "suffix") {
    if (f.reserved) return tr("（待支持）", " (Reserved)");
    if (f.experimental) return tr("（实验）", " (Experimental)");
    if (!f.verified) return tr("（待验证）", " (Unverified)");
    return f.offline ? tr("（离线）", " (Offline)") : "";
  }
  if (f.reserved) return tr("待支持", "Reserved");
  if (f.offline) return tr("设备离线", "Device offline");
  return f.verified ? tr("已连接", "Connected") : tr("待验证", "Unverified");
};

export const formatExternalClientTarget = (
  client: Pick<ExternalClientConnection, "kind" | "label" | "agentRef" | "envId">,
  envs?: readonly EnvNodeDescriptor[],
): string => `${externalClientDisplayName(client)} @ ${client.envId === HUB_REMOTE_ENV_ID ? "Hub Cloud" : (envs?.find((e) => e.id === client.envId)?.name.trim() || client.envId)}`;

export const externalClientTargets = (clients: readonly ExternalClientConnection[], envs: readonly EnvNodeDescriptor[]) =>
  distinctLabels(clients, (client) => formatExternalClientTarget(client, envs), (client) => client.id);

export function switchRoleEngine(role: RolePreset, client: ExternalClientConnection | undefined): RolePreset {
  const { provider: _p, escalationModel: _e, ...rest } = role;
  if (!client) {
    const { modelId: _m, serviceTier: _s, externalClientId: _c, external: _x, dispatchPolicy: _d, ...builtin } = rest;
    return { ...builtin, thinkingLevel: "auto" };
  }
  const same = roleExternalClientId(role) === client.id;
  const { modelId: _m, serviceTier: _s, dispatchPolicy: _d, ...cleared } = rest;
  const external: ExternalAgentBinding = {
    kind: client.kind, envId: client.envId,
    ...(client.executable ? { executable: client.executable } : {}),
    ...(client.kind === "acp" && client.acpArgs?.length ? { acpArgs: [...client.acpArgs] } : {}),
    ...(client.agentRef ? { agentRef: client.agentRef } : {}),
    ...(client.cdpUrl ? { cdpUrl: client.cdpUrl } : {}),
    ...(client.experimental !== undefined ? { experimental: client.experimental } : {}),
    ...(client.executionPlane ? { executionPlane: client.executionPlane } : {}),
    ...(client.bridgeTransport ? { bridgeTransport: client.bridgeTransport } : {}),
    ...(client.endpointUrl ? { endpointUrl: client.endpointUrl } : {}),
    ...(client.webhookRef ? { webhookRef: client.webhookRef } : {}),
    ...(client.credentialRef ? { credentialRef: client.credentialRef } : {}),
    ...(client.bridgeAccountId ? { bridgeAccountId: client.bridgeAccountId } : {}),
    ...(client.privacyTier ? { privacyTier: client.privacyTier } : {}),
    ...(client.version ? { version: client.version } : {}),
    ...(client.verifiedAt !== undefined ? { verifiedAt: client.verifiedAt } : {}),
    ...(client.capabilities ? { capabilities: { ...client.capabilities } } : {}),
  };
  return { ...(same ? rest : cleared), externalClientId: client.id, external, thinkingLevel: same ? (role.thinkingLevel ?? "auto") : "auto" };
}

export function roleMutationValue(saved: Record<string, RolePreset>, mutation: RoleMutation): Record<string, RolePreset> {
  let next: Record<string, RolePreset>;
  if (mutation.kind === "restore") {
    const defaults = defaultRolePresets(mutation.language ?? "en");
    const customExt = Object.fromEntries(
      Object.entries(saved).filter(([id, r]) => (r.external || r.externalClientId) && !Object.hasOwn(defaults, id)),
    );
    next = { ...defaults, ...customExt };
  } else if (mutation.kind === "create") {
    if (saved[mutation.role.id]) throw new Error(t("智能体标识已存在，请使用其他标识。", "This agent ID already exists. Use another ID."));
    next = { ...saved, [mutation.role.id]: mutation.role };
  } else {
    const role = saved[mutation.id];
    if (!role) throw new Error(t("智能体已变更，请加载最新配置。", "The agent changed. Load the latest settings."));
    if (mutation.kind === "enabled") next = { ...saved, [mutation.id]: { ...role, enabled: mutation.enabled } };
    else { next = { ...saved }; delete next[mutation.id]; }
  }
  if (!Object.values(next).some((r) => r.enabled !== false)) {
    throw new Error(t("至少需保留 1 个启用状态的智能体。", "Keep at least one agent enabled."));
  }
  return next;
}

export async function commitRoleMutation(
  block: KuloSettingsView["blocks"]["roles"],
  mutation: RoleMutation,
  save: (expectedRevision: number, value: Record<string, RolePreset>) => Promise<KuloSettingsView>,
): Promise<KuloSettingsView> {
  return save(block.revision, roleMutationValue(block.value, mutation));
}

/** Rebase manual field edits after a live mutation; enabled always reflects the saved state. */
export function rebaseRoleDrafts(
  previous: Record<string, RolePreset>,
  draft: Record<string, RolePreset>,
  next: Record<string, RolePreset>,
): Record<string, RolePreset> {
  return Object.fromEntries(Object.entries(next).map(([id, saved]) => {
    const before = previous[id], edited = draft[id];
    if (!before || !edited) return [id, saved];
    const keys = new Set([...Object.keys(before), ...Object.keys(edited)] as (keyof RolePreset)[]);
    const diff = Object.fromEntries(
      [...keys].filter((k) => k !== "enabled" && JSON.stringify(before[k]) !== JSON.stringify(edited[k])).map((k) => [k, edited[k]]),
    );
    return [id, { ...saved, ...diff }];
  }));
}
