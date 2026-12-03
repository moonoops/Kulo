import type { Api, Model } from "@earendil-works/pi-ai";
import {
  CUSTOM_PROVIDER_APIS,
  inferModelPurpose,
  isPrivateLocalModelEndpoint,
  type CustomProviderApi,
  type ModelModality,
  type ModelPurpose,
} from "@kulo/protocol";
import { lookupModelInCatalog, normalizeModelIdCandidates, type ModelMetadataCatalog } from "./model-metadata-parser.js";
import { loadBundledModelMetadataCatalog, type KuloModelMetadataRegistry } from "./model-metadata-registry.js";

export type FrontierHarnessMode = "auto" | "off";
export type ModelCapabilityTier = "frontier" | "standard";
export type FrontierConfidence = "none" | "tier_a" | "tier_b";
export type CapabilityDowngradeReason = "doom_loop_brake" | "judge_stuck" | "model_escalation";
export type CapabilityResolutionReason =
  | "env_disabled"
  | "missing_model_id"
  | "private_local_endpoint"
  | "non_chat_purpose"
  | "lightweight_model"
  | "unverified_catalog_model"
  | "no_reasoning"
  | "small_context_window"
  | "below_tier_a_threshold"
  | "tier_a_verified"
  | "tier_b_verified";

export const MIN_FRONTIER_HARD_CONTEXT_WINDOW = 128_000;
export const TIER_A_MIN_CONTEXT_WINDOW = 200_000;
export const TIER_A_MIN_MAX_TOKENS = 32_000;
export const LIGHTWEIGHT_MODEL_SUFFIX_RE =
  /(?:^|[-_./:])(mini|nano|flash|flashx|haiku|lite|small|tiny|sol|luna|terra|spark|air|turbo|fast|lightning|highspeed|distill|\d+b(?:-a\d+b)?)(?:$|[-_./:])/i;

const THINKING_MODEL_REF_PREFIX = "kulo-thinking:";

export function resolveFrontierHarnessMode(raw: string | undefined = process.env.KULO_FRONTIER_HARNESS): FrontierHarnessMode {
  const mode = raw?.trim().toLowerCase();
  return mode === "off" || mode === "0" || mode === "false" || mode === "disabled" ? "off" : "auto";
}

export function unwrapThinkingModelId(rawModelId: string): string {
  if (!rawModelId.startsWith(THINKING_MODEL_REF_PREFIX)) return rawModelId.trim();
  try {
    const encoded = rawModelId.slice(THINKING_MODEL_REF_PREFIX.length);
    const decoded: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!Array.isArray(decoded) || decoded.length !== 2) return "";
    const [modelId, wire]: unknown[] = decoded;
    return typeof modelId === "string" && typeof wire === "string" && wire.length > 0 && wire.length <= 64
      ? modelId.trim()
      : "";
  } catch {
    return "";
  }
}

export function isLightweightModelId(rawModelId: string): boolean {
  const id = unwrapThinkingModelId(rawModelId);
  return LIGHTWEIGHT_MODEL_SUFFIX_RE.test(id) ||
    LIGHTWEIGHT_MODEL_SUFFIX_RE.test(id.replace(/@[a-z0-9._-]+$/i, ""));
}

export interface ModelCapabilityInput {
  modelId: string;
  provider?: string;
  preset?: string;
  api?: CustomProviderApi | string;
  baseUrl?: string;
  purpose?: ModelPurpose;
  outputModalities?: readonly ModelModality[];
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  registry?: Pick<KuloModelMetadataRegistry, "lookup">;
  catalog?: ModelMetadataCatalog;
  mode?: FrontierHarnessMode;
  tierBAllowlist?: ReadonlySet<string> | readonly string[];
}

export interface ModelCapabilityProfile {
  tier: ModelCapabilityTier;
  confidence: FrontierConfidence;
  reason: CapabilityResolutionReason;
  modelId: string;
  catalogMatched: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

function standardProfile(modelId: string, reason: CapabilityResolutionReason, catalogMatched = false): ModelCapabilityProfile {
  return { tier: "standard", confidence: "none", reason, modelId, catalogMatched };
}

function pickConservativePositive(runtimeVal?: number, catalogVal?: number): number | undefined {
  if (catalogVal === undefined || !Number.isInteger(catalogVal) || catalogVal <= 0) return undefined;
  return runtimeVal !== undefined && Number.isInteger(runtimeVal) && runtimeVal > 0
    ? Math.min(runtimeVal, catalogVal)
    : catalogVal;
}

export function resolveModelCapabilityProfile(input: ModelCapabilityInput): ModelCapabilityProfile {
  const modelId = unwrapThinkingModelId(input.modelId);
  if (!modelId) return standardProfile(modelId, "missing_model_id");
  const mode = input.mode ?? resolveFrontierHarnessMode();
  if (mode === "off") return standardProfile(modelId, "env_disabled");
  if (input.baseUrl && isPrivateLocalModelEndpoint(input.baseUrl)) {
    return standardProfile(modelId, "private_local_endpoint");
  }

  const api = input.api !== undefined && (CUSTOM_PROVIDER_APIS as readonly string[]).includes(input.api)
    ? input.api as CustomProviderApi
    : undefined;
  const preset = input.preset ?? input.provider;
  const lookupOpts = { ...(preset !== undefined ? { preset } : {}), ...(api !== undefined ? { api } : {}) };
  const catalogEntry = input.registry
    ? input.registry.lookup(modelId, lookupOpts)
    : lookupModelInCatalog(input.catalog ?? loadBundledModelMetadataCatalog(), modelId, lookupOpts);
  const catalogMatched = Boolean(catalogEntry);

  const outputModalities = input.outputModalities ?? catalogEntry?.outputModalities;
  const effectivePurpose = input.purpose ?? catalogEntry?.purpose ?? inferModelPurpose({
    id: modelId,
    ...(outputModalities ? { outputModalities } : {}),
  });
  if (effectivePurpose !== "chat") return standardProfile(modelId, "non_chat_purpose", catalogMatched);
  if (isLightweightModelId(modelId)) return standardProfile(modelId, "lightweight_model", catalogMatched);
  if (!catalogEntry) return standardProfile(modelId, "unverified_catalog_model");
  if (input.reasoning === false || catalogEntry.reasoning !== true) {
    return standardProfile(modelId, "no_reasoning", true);
  }

  const contextWindow = pickConservativePositive(input.contextWindow, catalogEntry.contextWindow);
  if (contextWindow === undefined || contextWindow < MIN_FRONTIER_HARD_CONTEXT_WINDOW) {
    return {
      ...standardProfile(modelId, "small_context_window", true),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  }
  const maxTokens = pickConservativePositive(input.maxTokens, catalogEntry.maxTokens);
  if (contextWindow < TIER_A_MIN_CONTEXT_WINDOW || maxTokens === undefined || maxTokens < TIER_A_MIN_MAX_TOKENS) {
    return {
      ...standardProfile(modelId, "below_tier_a_threshold", true),
      contextWindow,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    };
  }

  const candidates = new Set(normalizeModelIdCandidates(modelId));
  const tierB = input.tierBAllowlist !== undefined &&
    [...input.tierBAllowlist].some((id) => candidates.has(id.toLowerCase()));
  return {
    tier: "frontier",
    confidence: tierB ? "tier_b" : "tier_a",
    reason: tierB ? "tier_b_verified" : "tier_a_verified",
    modelId,
    catalogMatched: true,
    contextWindow,
    maxTokens,
  };
}

type RuntimeModel = Pick<Model<Api>, "id" | "provider" | "api" | "baseUrl" | "reasoning" | "contextWindow" | "maxTokens">;

export function resolveCapabilityProfileFromModel(
  model: RuntimeModel | undefined,
  options?: Omit<ModelCapabilityInput, "modelId" | "provider" | "api" | "baseUrl" | "reasoning" | "contextWindow" | "maxTokens">,
): ModelCapabilityProfile {
  if (!model) return standardProfile("", "missing_model_id");
  return resolveModelCapabilityProfile({
    ...options,
    modelId: model.id,
    provider: model.provider,
    api: model.api,
    baseUrl: model.baseUrl,
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  });
}

export interface RuntimeCapabilityState {
  readonly baseProfile: ModelCapabilityProfile;
  readonly effectiveTier: ModelCapabilityTier;
  readonly downgraded: boolean;
  readonly downgradeReason?: CapabilityDowngradeReason;
  readonly downgradedAtTurn?: number;
}

export function createRuntimeCapabilityState(profile: ModelCapabilityProfile): RuntimeCapabilityState {
  return { baseProfile: profile, effectiveTier: profile.tier, downgraded: false };
}

export function downgradeRuntimeCapability(
  state: RuntimeCapabilityState,
  reason: CapabilityDowngradeReason,
  turn?: number,
): RuntimeCapabilityState {
  if (state.downgraded || state.baseProfile.tier === "standard") return state;
  return {
    baseProfile: state.baseProfile,
    effectiveTier: "standard",
    downgraded: true,
    downgradeReason: reason,
    ...(turn !== undefined ? { downgradedAtTurn: turn } : {}),
  };
}

export function resolveHealthDowngradeReason(
  signal: { forceWrapUpSource?: string; escalated?: boolean },
): CapabilityDowngradeReason | undefined {
  if (signal.forceWrapUpSource === "doom_loop") return "doom_loop_brake";
  if (signal.forceWrapUpSource === "judge_stuck") return "judge_stuck";
  if (signal.escalated === true) return "model_escalation";
  return undefined;
}

export function latchEpochCapabilityTier(latchedTier: ModelCapabilityTier | undefined, currentTier: ModelCapabilityTier): ModelCapabilityTier {
  return latchedTier ?? currentTier;
}
