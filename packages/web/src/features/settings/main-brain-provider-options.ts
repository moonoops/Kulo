import {
  FALLBACK_EXTERNAL_EFFORTS, isMainBrainProviderId, resolveExternalModelEffortPolicy,
  type ExternalClientConnection, type MainBrainConfig, type MainBrainProviderId,
  type ProviderModelItem, type PublicModelGatewayConfig, type ThinkingEffort,
} from "@kulo/protocol";
import { clampModelEffort, effortLabel, selectedDefaultProvider, type ProviderModelGroup } from "./settings-helpers";

export const MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID: MainBrainProviderId = "acp:antigravity";
export const MAIN_BRAIN_ANTIGRAVITY_LABEL = "Antigravity";

type ModelSelectionSnapshot = Pick<
  PublicModelGatewayConfig,
  "defaultProvider" | "defaultModel" | "thinkingLevel" | "gatewayDisabled" | "mainBrain"
>;
export interface ActiveMainModelSelection {
  providerId: string; modelId: string; thinkingLevel: ThinkingEffort; isMainBrain: boolean;
}

const agClients = (clients?: Readonly<Record<string, ExternalClientConnection>>) =>
  Object.values(clients ?? {})
    .filter((c) => c.kind === "antigravity")
    .sort((a, b) => (a.envId === "local") !== (b.envId === "local")
      ? (a.envId === "local" ? -1 : 1) : a.id.localeCompare(b.id));

export function buildAntigravityMainBrainGroup(
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup | undefined {
  const clients = agClients(externalClients);
  if (!clients.length && !(mainBrain && isMainBrainProviderId(mainBrain.provider))) return undefined;

  const byId = new Map<string, { name: string; efforts: Set<string>; caps: Set<string> }>();
  for (const client of clients) {
    const siblings = client.models ?? [];
    for (const m of siblings) {
      const id = m.id?.trim();
      if (!id) continue;
      let acc = byId.get(id);
      if (!acc) { acc = { name: m.name?.trim() || id, efforts: new Set(), caps: new Set() }; byId.set(id, acc); }
      else if (acc.name === id && m.name?.trim()) acc.name = m.name.trim();
      const policy = resolveExternalModelEffortPolicy(m, "antigravity", siblings);
      acc.caps.add(policy.capability);
      if (policy.capability === "supported") for (const e of policy.efforts) acc.efforts.add(e);
    }
  }

  const fallback = FALLBACK_EXTERNAL_EFFORTS.antigravity ?? ["low", "medium", "high", "xhigh"];
  const models: ProviderModelItem[] = [...byId.entries()].map(([id, e]) => {
    const unsupported = !e.caps.has("supported") && !e.caps.has("unknown") && e.caps.has("unsupported");
    const efforts = unsupported ? ["off"] : e.caps.has("supported") ? [...e.efforts] : [...fallback];
    return {
      id, name: e.name, reasoning: !unsupported, vision: true, modalities: ["text", "image"],
      contextWindow: 0, maxTokens: 0, supportedThinkingLevels: [...efforts],
      ...(unsupported
        ? { thinkingEnabled: false }
        : { thinkingLevels: efforts.map((v) => ({ id: v, label: effortLabel(v), value: v })) }),
    };
  });
  return { providerId: MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID, label: MAIN_BRAIN_ANTIGRAVITY_LABEL, models };
}

export function withMainBrainProviderGroup(
  groups: readonly ProviderModelGroup[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup[] {
  const base = groups.filter((g) => !isMainBrainProviderId(g.providerId));
  const ag = buildAntigravityMainBrainGroup(externalClients, mainBrain);
  return ag ? [...base, ag] : base;
}

export function pickDefaultMainBrainModel(
  models: readonly ProviderModelItem[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
): ProviderModelItem | undefined {
  if (!models.length) return undefined;
  const defaults = new Set(
    agClients(externalClients).flatMap((c) => (c.models ?? []).filter((m) => m.isDefault && m.id?.trim()).map((m) => m.id.trim())),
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

export function buildMainProviderChangePatch(
  mv: ModelSelectionSnapshot, nextProviderId: string, groups: readonly ProviderModelGroup[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
): Record<string, unknown> | null {
  const models = groups.find((g) => g.providerId === nextProviderId)?.models ?? [];
  if (isMainBrainProviderId(nextProviderId)) {
    const chosen = pickDefaultMainBrainModel(models, externalClients);
    return chosen
      ? { mainBrain: { provider: nextProviderId, modelId: chosen.id, thinkingLevel: clampModelEffort(mv.mainBrain?.thinkingLevel ?? mv.thinkingLevel, chosen) } }
      : null;
  }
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
    ? { mainBrain: { provider: active.providerId, modelId: meta.id, thinkingLevel } }
    : { defaultProvider: active.providerId, defaultModel: meta.id, thinkingLevel };
}

export const buildMainThinkingChangePatch = (mv: ModelSelectionSnapshot, nextEffort: ThinkingEffort): Record<string, unknown> =>
  mv.mainBrain && isMainBrainProviderId(mv.mainBrain.provider)
    ? { mainBrain: { ...mv.mainBrain, thinkingLevel: nextEffort } }
    : { thinkingLevel: nextEffort };
