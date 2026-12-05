import {
  FALLBACK_EXTERNAL_EFFORTS,
  isMainBrainProviderId,
  resolveExternalModelEffortPolicy,
  type ExternalClientConnection,
  type MainBrainConfig,
  type MainBrainProviderId,
  type ProviderModelItem,
  type PublicModelGatewayConfig,
  type ThinkingEffort,
} from "@kulo/protocol";
import {
  clampModelEffort,
  effortLabel,
  selectedDefaultProvider,
  type ProviderModelGroup,
} from "./settings-helpers";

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

function sortedAntigravityClients(
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
): ExternalClientConnection[] {
  return Object.values(externalClients ?? {})
    .filter((client) => client.kind === "antigravity")
    .sort((a, b) => {
      if (a.envId === "local" && b.envId !== "local") return -1;
      if (b.envId === "local" && a.envId !== "local") return 1;
      return a.id.localeCompare(b.id);
    });
}

interface AggregatedExternalModel {
  id: string;
  name: string;
  explicitEfforts: string[];
  hasSupported: boolean;
  hasUnknown: boolean;
  hasUnsupported: boolean;
}

export function buildAntigravityMainBrainGroup(
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup | undefined {
  const clients = sortedAntigravityClients(externalClients);
  const hasActiveMainBrain = Boolean(mainBrain && isMainBrainProviderId(mainBrain.provider));
  if (clients.length === 0 && !hasActiveMainBrain) return undefined;

  const byId = new Map<string, AggregatedExternalModel>();
  for (const client of clients) {
    const siblingModels = client.models ?? [];
    for (const entry of siblingModels) {
      const id = entry.id?.trim();
      if (!id) continue;
      let acc = byId.get(id);
      if (!acc) {
        acc = {
          id,
          name: entry.name?.trim() || id,
          explicitEfforts: [],
          hasSupported: false,
          hasUnknown: false,
          hasUnsupported: false,
        };
        byId.set(id, acc);
      } else if (acc.name === acc.id && entry.name?.trim()) {
        acc.name = entry.name.trim();
      }
      const policy = resolveExternalModelEffortPolicy(entry, "antigravity", siblingModels);
      if (policy.capability === "supported") {
        acc.hasSupported = true;
        for (const effort of policy.efforts) {
          if (!acc.explicitEfforts.includes(effort)) acc.explicitEfforts.push(effort);
        }
      } else if (policy.capability === "unknown") {
        acc.hasUnknown = true;
      } else {
        acc.hasUnsupported = true;
      }
    }
  }

  const fallbackEfforts = [...(FALLBACK_EXTERNAL_EFFORTS.antigravity ?? ["low", "medium", "high", "xhigh"])];
  const models: ProviderModelItem[] = [];
  for (const entry of byId.values()) {
    const unsupported = !entry.hasSupported && !entry.hasUnknown && entry.hasUnsupported;
    const efforts = unsupported
      ? ["off"]
      : entry.hasSupported
        ? entry.explicitEfforts
        : fallbackEfforts;
    models.push({
      id: entry.id,
      name: entry.name,
      reasoning: !unsupported,
      ...(unsupported ? { thinkingEnabled: false } : {}),
      vision: true,
      modalities: ["text", "image"],
      contextWindow: 0,
      maxTokens: 0,
      supportedThinkingLevels: [...efforts],
      ...(!unsupported
        ? {
            thinkingLevels: efforts.map((effort) => ({
              id: effort,
              label: effortLabel(effort),
              value: effort,
            })),
          }
        : {}),
    });
  }

  return {
    providerId: MAIN_BRAIN_ANTIGRAVITY_PROVIDER_ID,
    label: MAIN_BRAIN_ANTIGRAVITY_LABEL,
    models,
  };
}

export function withMainBrainProviderGroup(
  groups: readonly ProviderModelGroup[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
  mainBrain?: MainBrainConfig,
): ProviderModelGroup[] {
  const base = groups.filter((group) => !isMainBrainProviderId(group.providerId));
  const agGroup = buildAntigravityMainBrainGroup(externalClients, mainBrain);
  return agGroup ? [...base, agGroup] : base;
}

export function pickDefaultMainBrainModel(
  models: readonly ProviderModelItem[],
  externalClients?: Readonly<Record<string, ExternalClientConnection>>,
): ProviderModelItem | undefined {
  if (models.length === 0) return undefined;
  const defaultIds = new Set<string>();
  for (const client of sortedAntigravityClients(externalClients)) {
    for (const model of client.models ?? []) {
      if (model.isDefault && model.id?.trim()) defaultIds.add(model.id.trim());
    }
  }
  return (
    models.find((model) => defaultIds.has(model.id)) ??
    models.find((model) => model.id.toLowerCase() === "gemini-4-neon") ??
    models.find((model) => /neon/i.test(model.id)) ??
    models[0]
  );
}

export function resolveActiveMainModelSelection(
  modelValue: ModelSelectionSnapshot,
): ActiveMainModelSelection {
  if (modelValue.mainBrain && isMainBrainProviderId(modelValue.mainBrain.provider)) {
    return {
      providerId: modelValue.mainBrain.provider,
      modelId: modelValue.mainBrain.modelId,
      thinkingLevel: modelValue.mainBrain.thinkingLevel,
      isMainBrain: true,
    };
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
  if (isMainBrainProviderId(nextProviderId)) {
    const group = groups.find((item) => item.providerId === nextProviderId);
    const chosen = pickDefaultMainBrainModel(group?.models ?? [], externalClients);
    if (!chosen) return null;
    const baseEffort = modelValue.mainBrain?.thinkingLevel ?? modelValue.thinkingLevel;
    return {
      mainBrain: {
        provider: nextProviderId,
        modelId: chosen.id,
        thinkingLevel: clampModelEffort(baseEffort, chosen),
      },
    };
  }

  if (!nextProviderId) {
    return { mainBrain: null, defaultProvider: "", defaultModel: "" };
  }

  const group = groups.find((item) => item.providerId === nextProviderId);
  const currentApiProvider = selectedDefaultProvider(modelValue as PublicModelGatewayConfig);
  const preservedModel =
    nextProviderId === currentApiProvider && modelValue.defaultModel
      ? group?.models.find((item) => item.id === modelValue.defaultModel)
      : undefined;
  const chosenModel = preservedModel ?? group?.models[0];
  return chosenModel
    ? {
        mainBrain: null,
        defaultProvider: nextProviderId,
        defaultModel: chosenModel.id,
        thinkingLevel: clampModelEffort(modelValue.thinkingLevel, chosenModel),
      }
    : {
        mainBrain: null,
        defaultProvider: nextProviderId,
        defaultModel: "",
      };
}

export function buildMainModelChangePatch(
  modelValue: ModelSelectionSnapshot,
  nextModelId: string,
  groups: readonly ProviderModelGroup[],
): Record<string, unknown> | null {
  const active = resolveActiveMainModelSelection(modelValue);
  const meta = groups
    .find((group) => group.providerId === active.providerId)
    ?.models.find((model) => model.id === nextModelId);
  if (!meta) return null;
  if (active.isMainBrain && isMainBrainProviderId(active.providerId)) {
    return {
      mainBrain: {
        provider: active.providerId,
        modelId: meta.id,
        thinkingLevel: clampModelEffort(active.thinkingLevel, meta),
      },
    };
  }
  return {
    defaultProvider: active.providerId,
    defaultModel: meta.id,
    thinkingLevel: clampModelEffort(active.thinkingLevel, meta),
  };
}

export function buildMainThinkingChangePatch(
  modelValue: ModelSelectionSnapshot,
  nextEffort: ThinkingEffort,
): Record<string, unknown> {
  if (modelValue.mainBrain && isMainBrainProviderId(modelValue.mainBrain.provider)) {
    return {
      mainBrain: {
        provider: modelValue.mainBrain.provider,
        modelId: modelValue.mainBrain.modelId,
        thinkingLevel: nextEffort,
      },
    };
  }
  return { thinkingLevel: nextEffort };
}
