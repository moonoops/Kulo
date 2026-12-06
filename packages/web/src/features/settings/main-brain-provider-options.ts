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
  providerId: string;
  modelId: string;
  thinkingLevel: ThinkingEffort;
  isMainBrain: boolean;
}

function sortedAntigravityClients(clients?: Readonly<Record<string, ExternalClientConnection>>): ExternalClientConnection[] {
  return Object.values(clients ?? {})
    .filter((c) => c.kind === "antigravity")
    .sort((a, b) => (a.envId === "local") !== (b.envId === "local") ? (a.envId === "local" ? -1 : 1) : a.id.localeCompare(b.id));
}

export function buildAntigravityMainBrainGroup(
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup | undefined {
  const clients = sortedAntigravityClients(externalClients);
  if (clients.length === 0 && !(mainBrain && isMainBrainProviderId(mainBrain.provider))) return undefined;

  const byId = new Map<string, { id: string; name: string; efforts: string[]; supported: boolean; unknown: boolean; unsupported: boolean }>();
  for (const client of clients) {
    const siblings = client.models ?? [];
    for (const entry of siblings) {
      const id = entry.id?.trim();
      if (!id) continue;
      let acc = byId.get(id);
      if (!acc) {
        acc = { id, name: entry.name?.trim() || id, efforts: [], supported: false, unknown: false, unsupported: false };
        byId.set(id, acc);
      } else if (acc.name === acc.id && entry.name?.trim()) {
        acc.name = entry.name.trim();
      }
      const policy = resolveExternalModelEffortPolicy(entry, "antigravity", siblings);
      if (policy.capability === "supported") {
        acc.supported = true;
        for (const effort of policy.efforts) if (!acc.efforts.includes(effort)) acc.efforts.push(effort);
      } else if (policy.capability === "unknown") acc.unknown = true;
      else acc.unsupported = true;
    }
  }

  const fallback = [...(FALLBACK_EXTERNAL_EFFORTS.antigravity ?? ["low", "medium", "high", "xhigh"])];
  const models: ProviderModelItem[] = [...byId.values()].map((entry) => {
    const unsupported = !entry.supported && !entry.unknown && entry.unsupported;
    const efforts = unsupported ? ["off"] : entry.supported ? entry.efforts : fallback;
    return {
      id: entry.id, name: entry.name, reasoning: !unsupported, vision: true, modalities: ["text", "image"],
      contextWindow: 0, maxTokens: 0, supportedThinkingLevels: [...efforts],
      ...(unsupported
        ? { thinkingEnabled: false }
        : { thinkingLevels: efforts.map((effort) => ({ id: effort, label: effortLabel(effort), value: effort })) }),
    };
  });

  return { providerId: MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID, label: MAIN_BRAIN_ANTIGRAVITY_LABEL, models };
}

export function withMainBrainProviderGroup(
  groups: readonly ProviderModelGroup[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup[] {
  const base = groups.filter((group) => !isMainBrainProviderId(group.providerId));
  const ag = buildAntigravityMainBrainGroup(externalClients, mainBrain);
  return ag ? [...base, ag] : base;
}

export function pickDefaultMainBrainModel(
  models: readonly ProviderModelItem[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
): ProviderModelItem | undefined {
  if (!models.length) return undefined;
  const defaults = new Set<string>();
  for (const client of sortedAntigravityClients(externalClients)) {
    for (const model of client.models ?? []) if (model.isDefault && model.id?.trim()) defaults.add(model.id.trim());
  }
  return models.find((m) => defaults.has(m.id))
    ?? models.find((m) => m.id.toLowerCase() === "gemini-4-neon")
    ?? models.find((m) => /neon/i.test(m.id))
    ?? models[0];
}

export function resolveActiveMainModelSelection(modelValue: ModelSelectionSnapshot): ActiveMainModelSelection {
  if (modelValue.mainBrain && isMainBrainProviderId(modelValue.mainBrain.provider)) {
    const { provider, modelId, thinkingLevel } = modelValue.mainBrain;
    return { providerId: provider, modelId, thinkingLevel, isMainBrain: true };
  }
  return {
    providerId: selectedDefaultProvider(modelValue as PublicModelGatewayConfig),
    modelId: modelValue.defaultModel,
    thinkingLevel: modelValue.thinkingLevel,
    isMainBrain: false,
  };
}

export function buildMainProviderChangePatch(
  modelValue: ModelSelectionSnapshot,
  nextProviderId: string,
  groups: readonly ProviderModelGroup[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
): Record<string, unknown> | null {
  const group = groups.find((item) => item.providerId === nextProviderId);
  if (isMainBrainProviderId(nextProviderId)) {
    const chosen = pickDefaultMainBrainModel(group?.models ?? [], externalClients);
    if (!chosen) return null;
    const baseEffort = modelValue.mainBrain?.thinkingLevel ?? modelValue.thinkingLevel;
    return { mainBrain: { provider: nextProviderId, modelId: chosen.id, thinkingLevel: clampModelEffort(baseEffort, chosen) } };
  }
  if (!nextProviderId) return { mainBrain: null, defaultProvider: "", defaultModel: "" };
  const currentApi = selectedDefaultProvider(modelValue as PublicModelGatewayConfig);
  const preserved = nextProviderId === currentApi && modelValue.defaultModel
    ? group?.models.find((item) => item.id === modelValue.defaultModel)
    : undefined;
  const chosen = preserved ?? group?.models[0];
  return chosen
    ? { mainBrain: null, defaultProvider: nextProviderId, defaultModel: chosen.id, thinkingLevel: clampModelEffort(modelValue.thinkingLevel, chosen) }
    : { mainBrain: null, defaultProvider: nextProviderId, defaultModel: "" };
}

export function buildMainModelChangePatch(
  modelValue: ModelSelectionSnapshot,
  nextModelId: string,
  groups: readonly ProviderModelGroup[],
): Record<string, unknown> | null {
  const active = resolveActiveMainModelSelection(modelValue);
  const meta = groups.find((g) => g.providerId === active.providerId)?.models.find((m) => m.id === nextModelId);
  if (!meta) return null;
  const thinkingLevel = clampModelEffort(active.thinkingLevel, meta);
  return active.isMainBrain && isMainBrainProviderId(active.providerId)
    ? { mainBrain: { provider: active.providerId, modelId: meta.id, thinkingLevel } }
    : { defaultProvider: active.providerId, defaultModel: meta.id, thinkingLevel };
}

export function buildMainThinkingChangePatch(
  modelValue: ModelSelectionSnapshot,
  nextEffort: ThinkingEffort,
): Record<string, unknown> {
  if (modelValue.mainBrain && isMainBrainProviderId(modelValue.mainBrain.provider)) {
    return { mainBrain: { ...modelValue.mainBrain, thinkingLevel: nextEffort } };
  }
  return { thinkingLevel: nextEffort };
}
