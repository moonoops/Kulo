import {
  canUseExternalChat, EXTERNAL_CLIENT_KIND_LABELS, FALLBACK_EXTERNAL_EFFORTS, isMainBrainProviderId, isPiModelId, MAIN_BRAIN_SUPPORTED_KINDS,
  mainBrainProviderId, parseMainBrainProviderId, resolveExternalModelEffortPolicy,
  type EnvNodeDescriptor, type ExternalAgentKind, type ExternalClientConnection, type MainBrainConfig, type MainBrainProviderId,
  type ProviderModelItem, type PublicModelGatewayConfig, type ThinkingEffort,
} from "@kulo/protocol";
import { translate } from "../../kulo-i18n";
import { distinctLabels } from "./option-labels";
import { clampModelEffort, effortLabel, selectedDefaultProvider, type ProviderModelGroup } from "./settings-helpers";

export const MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID: MainBrainProviderId = "acp:antigravity";
export const MAIN_BRAIN_ANTIGRAVITY_LABEL = "Antigravity";
export { MAIN_BRAIN_SUPPORTED_KINDS };
const MAIN_BRAIN_KIND_SET = new Set<string>(MAIN_BRAIN_SUPPORTED_KINDS);

type ModelSelectionSnapshot = Pick<
  PublicModelGatewayConfig,
  "defaultProvider" | "defaultModel" | "thinkingLevel" | "gatewayDisabled" | "mainBrain"
>;
export interface ActiveMainModelSelection {
  providerId: string; modelId: string; thinkingLevel: ThinkingEffort; isMainBrain: boolean;
}

const clientsForKind = (kind: ExternalAgentKind, clients?: Readonly<Record<string, ExternalClientConnection>>) =>
  Object.values(clients ?? {})
    .filter((c) => c.kind === kind && canUseExternalChat(c))
    .sort((a, b) => (a.envId === "local") !== (b.envId === "local")
      ? (a.envId === "local" ? -1 : 1) : a.id.localeCompare(b.id));

const mainBrainEffortLabel = (effort: string): string => {
  if (effort === "adaptive") return translate("自适应", "Adaptive");
  if (effort === "none" || effort === "disabled") return translate("关闭", "Off");
  return effortLabel(effort);
};

const mainBrainProviderLabel = (kind: ExternalAgentKind): string =>
  kind === "acp" ? translate("自定义 ACP", "Custom ACP") : (EXTERNAL_CLIENT_KIND_LABELS[kind] ?? kind);

function buildMainBrainGroupForKind(
  kind: ExternalAgentKind,
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup | undefined {
  const selectedKind = mainBrain ? parseMainBrainProviderId(mainBrain.provider) : undefined;
  const binding = selectedKind === kind ? mainBrain?.clientId : undefined;
  const clients = clientsForKind(kind, externalClients).filter((c) => !binding || c.id === binding);
  if (!clients.length && selectedKind !== kind) return undefined;

  const byId = new Map<string, { name: string; efforts: Set<string>; caps: Set<string> }>();
  for (const client of clients) {
    const siblings = client.models ?? [];
    for (const m of siblings) {
      const id = m.id?.trim();
      if (!id || (kind === "pi" && !isPiModelId(m.id))) continue;
      let acc = byId.get(id);
      if (!acc) { acc = { name: m.name?.trim() || id, efforts: new Set(), caps: new Set() }; byId.set(id, acc); }
      else if (acc.name === id && m.name?.trim()) acc.name = m.name.trim();
      const policy = resolveExternalModelEffortPolicy(m, kind, siblings);
      acc.caps.add(policy.capability);
      if (policy.capability === "supported") for (const e of policy.efforts) acc.efforts.add(e);
    }
  }

  const fallback = FALLBACK_EXTERNAL_EFFORTS[kind] ?? ["low", "medium", "high"];
  const models: ProviderModelItem[] = [...byId.entries()].map(([id, e]) => {
    const unsupported = !e.caps.has("supported") && !e.caps.has("unknown") && e.caps.has("unsupported");
    const efforts = unsupported ? ["off"] : e.caps.has("supported") ? [...e.efforts] : [...fallback];
    return {
      id, name: e.name, reasoning: !unsupported, vision: true, modalities: ["text", "image"],
      contextWindow: 0, maxTokens: 0, supportedThinkingLevels: [...efforts],
      ...(unsupported
        ? { thinkingEnabled: false }
        : { thinkingLevels: efforts.map((v) => ({ id: v, label: mainBrainEffortLabel(v), value: v })) }),
    };
  });
  return { providerId: mainBrainProviderId(kind), label: mainBrainProviderLabel(kind), models };
}

export function buildAntigravityMainBrainGroup(
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup | undefined {
  return buildMainBrainGroupForKind("antigravity", externalClients, mainBrain);
}

export function buildMainBrainProviderGroups(
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup[] {
  const selectedKind = mainBrain ? parseMainBrainProviderId(mainBrain.provider) : undefined;
  const kinds: ExternalAgentKind[] = [...MAIN_BRAIN_SUPPORTED_KINDS];
  if (selectedKind && !MAIN_BRAIN_KIND_SET.has(selectedKind)) kinds.push(selectedKind);
  return kinds
    .map((kind) => buildMainBrainGroupForKind(kind, externalClients, mainBrain))
    .filter((group): group is ProviderModelGroup => group !== undefined);
}

export function withMainBrainProviderGroup(
  groups: readonly ProviderModelGroup[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup[] {
  const base = groups.filter((g) => !isMainBrainProviderId(g.providerId));
  const mbGroups = buildMainBrainProviderGroups(externalClients, mainBrain);
  return [...base, ...mbGroups];
}

export function pickDefaultMainBrainModel(
  models: readonly ProviderModelItem[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  providerId?: string,
): ProviderModelItem | undefined {
  if (!models.length) return undefined;
  const kind = parseMainBrainProviderId(providerId);
  const targetClients = kind
    ? clientsForKind(kind, externalClients)
    : MAIN_BRAIN_SUPPORTED_KINDS.flatMap((k) => clientsForKind(k, externalClients));
  const defaults = new Set(
    targetClients.flatMap((c) => (c.models ?? []).filter((m) => m.isDefault && m.id?.trim()).map((m) => m.id.trim())),
  );
  return models.find((m) => defaults.has(m.id))
    ?? models.find((m) => m.id.toLowerCase() === "gemini-4-neon")
    ?? models.find((m) => /neon/i.test(m.id))
    ?? models[0];
}

export function resolveActiveMainModelSelection(mv: ModelSelectionSnapshot): ActiveMainModelSelection {
  if (mv.mainBrain && isMainBrainProviderId(mv.mainBrain.provider)) {
    return { providerId: mv.mainBrain.provider, modelId: mv.mainBrain.modelId, thinkingLevel: mv.mainBrain.thinkingLevel, isMainBrain: true };
  }
  return {
    providerId: selectedDefaultProvider(mv as PublicModelGatewayConfig),
    modelId: mv.defaultModel, thinkingLevel: mv.thinkingLevel, isMainBrain: false,
  };
}

function mainBrainSelection(
  mv: ModelSelectionSnapshot, provider: MainBrainProviderId, models: readonly ProviderModelItem[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  clientId = mv.mainBrain?.provider === provider ? mv.mainBrain.clientId : undefined,
): { mainBrain: MainBrainConfig } | null {
  if (!clientId && provider === "acp:codex") {
    const clients = clientsForKind("codex", externalClients);
    if (clients.length !== 1) return null;
    clientId = clients[0]!.id;
  }
  const client = clientId ? externalClients?.[clientId] : undefined;
  if (clientId && (!client || mainBrainProviderId(client.kind) !== provider)) return null;
  const chosen = pickDefaultMainBrainModel(models, client ? { [client.id]: client } : externalClients, provider);
  if (!chosen) return null;
  const thinkingLevel = clampModelEffort(mv.mainBrain?.thinkingLevel ?? mv.thinkingLevel, chosen);
  return { mainBrain: { provider, modelId: chosen.id, thinkingLevel, ...(clientId ? { clientId } : {}) } };
}

export function firstChatModelPatch(mv: ModelSelectionSnapshot, client: ExternalClientConnection) {
  if (!canUseExternalChat(client)) return null;
  const clients = { [client.id]: client };
  const group = buildMainBrainGroupForKind(client.kind, clients);
  return group ? mainBrainSelection(mv, mainBrainProviderId(client.kind), group.models, clients, client.id) : null;
}

export function buildMainProviderChangePatch(
  mv: ModelSelectionSnapshot, nextProviderId: string, groups: readonly ProviderModelGroup[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
): Record<string, unknown> | null {
  const models = groups.find((g) => g.providerId === nextProviderId)?.models ?? [];
  if (isMainBrainProviderId(nextProviderId)) return mainBrainSelection(mv, nextProviderId, models, externalClients);
  if (!nextProviderId) return { mainBrain: null, defaultProvider: "", defaultModel: "" };
  const keep = nextProviderId === selectedDefaultProvider(mv as PublicModelGatewayConfig) && mv.defaultModel
    ? models.find((m) => m.id === mv.defaultModel) : undefined;
  const chosen = keep ?? models[0];
  return chosen
    ? { mainBrain: null, defaultProvider: nextProviderId, defaultModel: chosen.id, thinkingLevel: clampModelEffort(mv.thinkingLevel, chosen) }
    : { mainBrain: null, defaultProvider: nextProviderId, defaultModel: "" };
}

export function buildMainModelChangePatch(
  mv: ModelSelectionSnapshot, nextModelId: string, groups: readonly ProviderModelGroup[],
): Record<string, unknown> | null {
  const active = resolveActiveMainModelSelection(mv);
  const meta = groups.find((g) => g.providerId === active.providerId)?.models.find((m) => m.id === nextModelId);
  if (!meta) return null;
  const thinkingLevel = clampModelEffort(active.thinkingLevel, meta);
  return active.isMainBrain && isMainBrainProviderId(active.providerId)
    ? {
        mainBrain: {
          ...mv.mainBrain, provider: active.providerId, modelId: meta.id, thinkingLevel,
        },
      }
    : { defaultProvider: active.providerId, defaultModel: meta.id, thinkingLevel };
}

export const buildMainThinkingChangePatch = (mv: ModelSelectionSnapshot, nextEffort: ThinkingEffort): Record<string, unknown> =>
  mv.mainBrain && isMainBrainProviderId(mv.mainBrain.provider)
    ? { mainBrain: { ...mv.mainBrain, thinkingLevel: nextEffort } }
    : { thinkingLevel: nextEffort };

/** A picker key identifies one connection. Only canonical provider and client IDs go on the wire. */
export function chatModelPicker(
  model: ModelSelectionSnapshot, providers: readonly ProviderModelGroup[],
  clients?: Readonly<Record<string, ExternalClientConnection>>,
  envs?: readonly Pick<EnvNodeDescriptor, "id" | "name">[],
) {
  const active = resolveActiveMainModelSelection(model);
  const brain = model.mainBrain;
  const groups = providers.filter(g => !isMainBrainProviderId(g.providerId));
  const apps = new Map<string, ExternalClientConnection>();
  const devices = new Map(envs?.map(e => [e.id, e.name.trim()]));
  for (const [id, app] of Object.entries(clients ?? {})) {
    const key = `client:${id}`;
    if (!id || id !== app.id || !app.envId?.trim() || !Number.isFinite(app.verifiedAt) || (app.verifiedAt ?? 0) <= 0
        || !canUseExternalChat(app) || groups.some(g => g.providerId === key)) continue;
    const group = buildMainBrainGroupForKind(app.kind, { [id]: app });
    if (!group?.models.length) continue;
    const name = app.label?.trim() || (app.kind === "acp" ? app.agentRef?.trim() : undefined) || group.label;
    const device = devices.get(app.envId) || app.envId;
    groups.push({ ...group, providerId: key, label: `${name} · ${device}` });
    apps.set(key, app);
  }
  const labels = distinctLabels(groups, g => g.label, g => g.providerId);
  const choices = groups.map(g => ({ ...g, label: labels.get(g.providerId)! }));
  // Legacy settings sometimes omit the device. An ambiguous model must be
  // selected explicitly instead of silently routing to the first online app.
  const matches = brain ? choices.filter(g => {
    const client = apps.get(g.providerId);
    return client && mainBrainProviderId(client.kind) === brain.provider &&
      (brain.clientId ? client.id === brain.clientId : g.models.some(m => m.id === brain.modelId));
  }) : [];
  const matched = matches.length === 1 ? matches[0] : undefined;
  const providerId = brain ? matched?.providerId ?? "" : active.providerId;
  const selected = choices.find(g => g.providerId === providerId);
  const missing = !brain || matched ? undefined : matches.length
    ? translate("请选择设备", "Choose a device") : translate("连接已失效", "Disconnected AI");
  const bound = brain && matched
    ? { ...model, mainBrain: { ...brain, clientId: apps.get(matched.providerId)!.id } } : model;
  return {
    active, providerId, groups: choices, selected, missing,
    changeProvider(key: string) {
      const app = apps.get(key);
      if (app) return firstChatModelPatch(model, app);
      if (key && !groups.some(g => g.providerId === key)) return null;
      return buildMainProviderChangePatch(model, key, groups);
    },
    changeModel(id: string) {
      if (!selected || missing) return null;
      return buildMainModelChangePatch(bound, id, [{ ...selected, providerId: active.providerId }]);
    },
    changeThinking(effort: ThinkingEffort) {
      if (!selected || missing || !selected.models.some(m => m.id === active.modelId)) return null;
      return buildMainThinkingChangePatch(bound, effort);
    },
  };
}
