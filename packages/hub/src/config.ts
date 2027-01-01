import fs from "node:fs";
import path from "node:path";
import type { CompactionSettings } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";

export type OpenAIApiMode = P.OpenAIApiMode;
export const DEFAULT_CONTEXT_WINDOW = 256_000;
export const DEFAULT_MAX_TOKENS = 64_000;
export const DEFAULT_MAX_CONCURRENT_WORKERS = 32;
export const MAX_CONCURRENT_WORKERS = 64;
export const DEFAULT_COMPACTION_CONFIG: P.CompactionConfig = {
  enabled: true, reserveTokens: 16_384, keepRecentTokens: 24_000, backgroundTokens: 32_768,
};
export const DEFAULT_SOFT_BACKGROUND_TRIGGER_TOKENS = 128_000;
export const CANDIDATE_CHAT_SOFT_BACKGROUND_TRIGGER_TOKENS = 72_000;
export const CANDIDATE_CHAT_KEEP_RECENT_TOKENS = 16_000;
export const HARD_CONTEXT_GUARD_CEILING_TOKENS = 200_000;

export function coerceCustomProviderApi(raw: unknown): P.CustomProviderApi | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (t === "completions" || t === "responses") return `openai-${t}`;
  return (P.CUSTOM_PROVIDER_APIS as readonly string[]).includes(t) ? (t as P.CustomProviderApi) : null;
}

export const normalizeCustomProviderApi = (raw: unknown, fallback: P.CustomProviderApi = "openai-completions"): P.CustomProviderApi =>
  coerceCustomProviderApi(raw) ?? fallback;

type ContextModelLimits = { contextWindow?: number; maxInputTokens?: number; contextWindowCap?: number; maxTokens?: number };
type ContextModel = ContextModelLimits & { provider: string; id: string };

export function tokenLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000 ? value : undefined;
}

/** A route's declared limits and the user's working window are independent upper bounds. */
export function effectiveContextWindow(model: ContextModelLimits, fallback = DEFAULT_CONTEXT_WINDOW) {
  const window = tokenLimit(model.contextWindow) ?? tokenLimit(model.maxInputTokens) ?? tokenLimit(fallback) ?? DEFAULT_CONTEXT_WINDOW;
  return Math.min(window, tokenLimit(model.maxInputTokens) ?? window, tokenLimit(model.contextWindowCap) ?? window);
}

function largeWindowPolicy(compaction: P.CompactionConfig, window: number, maxTokens?: number): P.CompactionConfig {
  // Thinking shares the output allowance. An unusually large advertised output
  // maximum need not be spent every turn: pi-ai also fits it to the final request.
  const output = tokenLimit(maxTokens) ?? 0;
  const reserveTokens = Math.max(Math.ceil(window / 10),
    Math.min(Math.floor(window / 4), Math.max(compaction.reserveTokens, output + 4_096)));
  const blocking = window - reserveTokens;
  const keep = compaction.keepRecentTokens === DEFAULT_COMPACTION_CONFIG.keepRecentTokens
    ? Math.min(192_000, Math.max(64_000, Math.round(window / 5))) : compaction.keepRecentTokens;
  const keepRecentTokens = Math.min(keep, Math.floor(blocking * 0.45));
  // Leave space for two bursts of new messages or tool output. Durable expects
  // the distance below its blocking line, not the absolute start threshold.
  const lead = Math.min(32_768, Math.floor(blocking / 10));
  const start = Math.min(Math.round(window * 0.7), blocking - 2 * lead);
  const backgroundTokens = compaction.backgroundTokens === DEFAULT_COMPACTION_CONFIG.backgroundTokens
    ? blocking - start : Math.max(0, Math.min(compaction.backgroundTokens, blocking - keepRecentTokens - 8_192));
  return { enabled: compaction.enabled, reserveTokens, keepRecentTokens, backgroundTokens };
}

export function clampCompactionConfigForWindow(compaction: P.CompactionConfig, model: number | ContextModelLimits, softTriggerCeiling?: number): P.CompactionConfig {
  if (typeof model === "number" && !tokenLimit(model)) return { ...compaction };
  const contextWindow = typeof model === "number" ? model : effectiveContextWindow(model);
  const hasExplicit = softTriggerCeiling !== undefined;
  if (!hasExplicit && contextWindow > DEFAULT_CONTEXT_WINDOW) {
    return largeWindowPolicy(compaction, contextWindow, typeof model === "number" ? undefined : model.maxTokens);
  }
  const softCeiling = softTriggerCeiling ?? DEFAULT_SOFT_BACKGROUND_TRIGGER_TOKENS;
  const reserveTokens = Math.min(compaction.reserveTokens, Math.max(512, Math.floor(contextWindow * 0.25)));
  const blocking = Math.max(512, contextWindow - reserveTokens);
  const keepRecentTokens = Math.min(compaction.keepRecentTokens, Math.max(512, Math.floor(blocking * 0.45)));
  const baseBg = compaction.backgroundTokens <= 0 ? 0 : Math.min(compaction.backgroundTokens, Math.max(0, Math.floor((blocking - keepRecentTokens) * 0.5)));
  const softTrigger = Math.max(softCeiling, keepRecentTokens + 8_192);
  const adaptive = (hasExplicit || compaction.backgroundTokens === DEFAULT_COMPACTION_CONFIG.backgroundTokens) && baseBg > 0 && blocking > softTrigger
    ? Math.max(baseBg, blocking - softTrigger) : baseBg;
  // Durable expects headroom below the blocking threshold, not the trigger itself.
  const start = Math.max(keepRecentTokens + 8_192, Math.floor(0.60 * blocking));
  const backgroundTokens = compaction.enabled && !hasExplicit && compaction.backgroundTokens === DEFAULT_COMPACTION_CONFIG.backgroundTokens && baseBg > 0
    ? Math.max(adaptive, blocking - start) : adaptive;
  return { enabled: compaction.enabled, reserveTokens, keepRecentTokens, backgroundTokens };
}

export interface ComputedContextThresholds {
  enabled: boolean; window: number; blocking: number; softLimit: number; warnLimit: number;
  reserveTokens: number; keepRecentTokens: number; backgroundTokens: number;
}

function thresholds(window: number, policy: P.CompactionConfig, softTriggerCeiling?: number): ComputedContextThresholds {
  const blocking = Math.max(1, window - policy.reserveTokens);
  const softLimit = policy.backgroundTokens > 0 ? Math.max(policy.keepRecentTokens, blocking - policy.backgroundTokens) : blocking;
  const warn = window > DEFAULT_CONTEXT_WINDOW && softTriggerCeiling === undefined
    ? Math.min(Math.round(window * 0.8), blocking - Math.min(32_768, Math.floor(blocking / 10)))
    : Math.min(Math.floor(blocking * 0.9), Math.max(softLimit + 8_192, Math.floor(softLimit * 1.5)));
  const warnLimit = Math.min(blocking - 1, policy.backgroundTokens ? Math.max(softLimit, warn) : warn);
  return { window, blocking, softLimit, warnLimit, ...policy };
}

export function computeContextThresholds(compaction: P.CompactionConfig, model: number | ContextModelLimits, softTriggerCeiling?: number): ComputedContextThresholds {
  const limits = typeof model === "number" ? { contextWindow: model } : model;
  return thresholds(effectiveContextWindow(limits), clampCompactionConfigForWindow(compaction, limits, softTriggerCeiling), softTriggerCeiling);
}

function adaptiveOverride(global: P.CompactionConfig, model: ContextModel, softTriggerCeiling?: number) {
  const nominal = tokenLimit(model.contextWindow);
  if (!nominal) return;
  const c = clampCompactionConfigForWindow(global, model, softTriggerCeiling);
  // Durable subtracts reserve from the SDK's nominal window, even if a
  // separate user or input ceiling further constrains this route.
  c.reserveTokens += nominal - effectiveContextWindow(model);
  if (c.reserveTokens !== global.reserveTokens || c.keepRecentTokens !== global.keepRecentTokens || c.backgroundTokens !== global.backgroundTokens) return c;
}

/** Match Durable's per-field precedence, including its conversation-level opt-out. */
export function computeAgentContextThresholds(global: P.CompactionConfig, model: ContextModel, agent?: CompactionSettings, softTriggerCeiling?: number) {
  const specific = agent?.modelOverrides?.[model.provider + "/" + model.id];
  const adaptive = adaptiveOverride(global, model, softTriggerCeiling);
  const window = effectiveContextWindow(model);
  const reserve = specific?.reserveTokens ?? adaptive?.reserveTokens ?? agent?.reserveTokens ?? global.reserveTokens;
  return thresholds(window, {
    enabled: specific?.enabled ?? (agent?.enabled === false ? false : adaptive?.enabled ?? agent?.enabled ?? global.enabled),
    reserveTokens: Math.max(0, reserve - ((tokenLimit(model.contextWindow) ?? window) - window)),
    keepRecentTokens: specific?.keepRecentTokens ?? adaptive?.keepRecentTokens ?? agent?.keepRecentTokens ?? global.keepRecentTokens,
    backgroundTokens: specific?.backgroundTokens ?? adaptive?.backgroundTokens ?? agent?.backgroundTokens ?? global.backgroundTokens,
  }, softTriggerCeiling);
}

export function buildAdaptiveCompactionPolicy(
  compaction: P.CompactionConfig, models: Iterable<ContextModel>, softTriggerCeiling?: number,
): P.CompactionConfig & { modelOverrides?: Record<string, P.CompactionConfig> } {
  const overrides: Record<string, P.CompactionConfig> = {};
  for (const m of models) {
    const c = adaptiveOverride(compaction, m, softTriggerCeiling);
    if (c) overrides[m.provider + "/" + m.id] = c;
  }
  return compact({ ...compaction, modelOverrides: Object.keys(overrides).length ? overrides : undefined });
}

export const buildChatCompactionPolicy = (
  compaction: P.CompactionConfig, models: Iterable<ContextModel>,
  options: { softTriggerCeiling?: number; keepRecentTokens?: number } = {},
) => buildAdaptiveCompactionPolicy(
  options.keepRecentTokens !== undefined ? { ...compaction, keepRecentTokens: options.keepRecentTokens } : compaction,
  models, options.softTriggerCeiling ?? CANDIDATE_CHAT_SOFT_BACKGROUND_TRIGGER_TOKENS,
);

export interface KuloModelConfig {
  baseUrl: string; apiKey?: string; apiMode: P.CustomProviderApi; vertexProject?: string; vertexLocation?: string;
  defaultProvider?: string; defaultModel: string; thinkingLevel: P.ThinkingEffort; contextWindow: number;
  compaction: P.CompactionConfig; customProviders: P.CustomProviderConfig[];
  subscriptionModels?: Record<string, P.CustomModelConfig[]>; gatewayName?: string; gatewayModels?: P.CustomModelConfig[]; gatewayDisabled?: boolean;
}
export interface KuloCustomizationConfig {
  dataDir: string; appRoot: string; trustedRoot?: string; nodePath: string; shellVersion?: string; sourceRoot?: string;
  /** Short label from this desktop launch. For observation only, never authorization. */
  runtimeArtifact?: string;
  macInventoryHash?: string;
}
export interface KuloHubConfig {
  stateDir: string; identityDir: string; webDistDir?: string; host: string; port: number; authToken?: string;
  envTokens: Record<string, string>; workerEnvIds: string[]; enableLocalEnv: boolean;
  localEnvId?: string; localEnvRoot?: string; localEnvName?: string; extraProtectedPaths?: string[];
  /** Executable resources and registered source. Trusted tools may inspect these under OS write protection. */
  managedProgramPaths?: string[];
  customization?: KuloCustomizationConfig; maxConcurrentWorkers: number; maxSubagentsPerTicket: number;
  watchdogMinutes: number; inlineDispatchWaitMs?: number; completedTaskDisplayHours?: P.CompletedTaskDisplayHours;
  model: KuloModelConfig; roles: Record<string, P.RolePreset>; presentation: P.PresentationConfig;
}
export type KuloHubConfigOverrides = Omit<Partial<KuloHubConfig>, "model"> & { model?: Partial<KuloModelConfig>; normalSlots?: number };

export function normalizeOpenAIBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "https://api.openai.com/v1";
  try { const p = new URL(trimmed); return p.pathname === "" || p.pathname === "/" ? `${p.origin}/v1` : trimmed; } catch { return trimmed; }
}

export const normalizeProviderBaseUrl = (raw: string, api: P.CustomProviderApi): string =>
  api === "openai-completions" || api === "openai-responses" ? normalizeOpenAIBaseUrl(raw) : raw.trim().replace(/\/+$/, "");

export function loadDotEnv(envFilePath = path.resolve(process.cwd(), ".env")): void {
  if (!fs.existsSync(envFilePath)) return;
  for (const rawLine of fs.readFileSync(envFilePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    const eq = !line || line.startsWith("#") ? -1 : line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

const parseIntEnv = (raw: string | undefined, fallback: number, min: number) => {
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n >= min ? n : fallback;
};

function parseEnvTokens(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  let value: unknown;
  try { value = JSON.parse(raw); } catch { value = null; }
  if (!isRecord(value)) throw new Error("KULO_ENV_TOKENS 必须是节点 ID 到独立密钥的 JSON 对象。");
  const result: Record<string, string> = {};
  const tokens = new Set<string>();
  for (const [id, token] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || id === "local" || typeof token !== "string" || !token.trim() || /\s/.test(token)) {
      throw new Error("KULO_ENV_TOKENS 包含无效的节点身份或密钥。");
    }
    if (tokens.has(token)) throw new Error("每个执行节点必须使用不同的密钥。");
    tokens.add(token);
    result[id] = token;
  }
  return result;
}

export const parseThinking = (raw: string | undefined, fb: P.ThinkingEffort): P.ThinkingEffort => {
  const v = raw?.trim();
  return v && v !== "auto" && /^[a-zA-Z0-9_.:-]{1,96}$/.test(v) ? v : fb;
};

export const resolveHubStateDir = (override?: string): string =>
  path.resolve(override ?? process.env.KULO_STATE_DIR ?? path.join(process.cwd(), ".kulo-state"));

const ROLE_MODEL_ENVS: readonly [string, readonly string[]][] = [
  ["scout", ["KULO_SCOUT_MODEL"]], ["architect", ["KULO_ARCHITECT_MODEL"]],
  ["coder", ["KULO_CODER_MODEL", "KULO_ENGINEER_MODEL"]], ["checker", ["KULO_CHECKER_MODEL", "KULO_REVIEWER_MODEL"]],
  ["designer", ["KULO_DESIGNER_MODEL"]], ["writer", ["KULO_WRITER_MODEL"]],
];

export function resolveHubConfig(overrides: KuloHubConfigOverrides = {}): KuloHubConfig {
  loadDotEnv();
  const env = process.env;
  const stateDir = resolveHubStateDir(overrides.stateDir);
  const rawIdDir = overrides.identityDir ?? env.KULO_IDENTITY_DIR?.trim();
  // An explicit empty catalog is a valid member-only installation.
  const roles: Record<string, P.RolePreset> = overrides.roles && !Object.keys(overrides.roles).length ? {} : P.defaultRolePresets();
  for (const r of Object.values(roles)) r.enabled ??= true;
  for (const [id, keys] of ROLE_MODEL_ENVS) {
    const mid = keys.map((k) => env[k]?.trim()).find(Boolean);
    if (mid && roles[id]) roles[id].modelId = mid;
  }
  for (const [k, v] of Object.entries(overrides.roles ?? {})) roles[k] = { enabled: true, ...v };

  const m = overrides.model;
  const apiMode = normalizeCustomProviderApi(m?.apiMode ?? env.KULO_API_MODE?.trim());
  const baseUrl = normalizeProviderBaseUrl(m?.baseUrl ?? env.KULO_BASE_URL ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1", apiMode);
  const apiKey = m?.apiKey ?? (env.KULO_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || undefined);
  const defaultProvider = m?.defaultProvider?.trim() ?? env.KULO_DEFAULT_PROVIDER?.trim();
  const defaultModel = m?.defaultModel?.trim() ?? env.KULO_MODEL?.trim() ?? "";
  const hasExplicitGw = Boolean(
    m?.gatewayDisabled === false || m?.baseUrl?.trim() || m?.gatewayName?.trim() || m?.gatewayModels?.length
    || apiKey?.trim() || env.KULO_BASE_URL?.trim() || env.OPENAI_BASE_URL?.trim()
    || defaultProvider === "kulo-gateway" || (defaultModel && !defaultProvider),
  );
  const gatewayDisabled = m?.gatewayDisabled !== undefined ? Boolean(m.gatewayDisabled) && defaultProvider !== "kulo-gateway" : !hasExplicitGw;
  const customProviders = (Array.isArray(m?.customProviders) ? m.customProviders : []).map(({ vertexProject, vertexLocation, ...p }) => ({
    ...p, ...(p.api === "google-vertex" ? P.normalizeVertexConfig({ vertexProject, vertexLocation }) : undefined),
  }));

  const completedTaskDisplayHours = overrides.completedTaskDisplayHours === undefined ? 3 : overrides.completedTaskDisplayHours;
  if (completedTaskDisplayHours !== null && ![1, 3, 6].includes(completedTaskDisplayHours)) {
    throw new Error("已完成任务显示时长需为 1、3、6 小时或一直显示。");
  }
  return compact({
    stateDir, identityDir: rawIdDir ? path.resolve(rawIdDir) : path.join(stateDir, "identity"),
    webDistDir: overrides.webDistDir,
    host: overrides.host ?? (env.KULO_HUB_HOST?.trim() || "127.0.0.1"),
    port: overrides.port ?? parseIntEnv(env.KULO_HUB_PORT, 7788, 1),
    authToken: overrides.authToken ?? (env.KULO_AUTH_TOKEN?.trim() || undefined),
    envTokens: overrides.envTokens ?? parseEnvTokens(env.KULO_ENV_TOKENS),
    workerEnvIds: overrides.workerEnvIds ?? (env.KULO_WORKER_ENV_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean),
    enableLocalEnv: overrides.enableLocalEnv ?? true, localEnvId: overrides.localEnvId || undefined,
    localEnvRoot: overrides.localEnvRoot, localEnvName: overrides.localEnvName,
    extraProtectedPaths: overrides.extraProtectedPaths?.length ? [...overrides.extraProtectedPaths] : undefined,
    managedProgramPaths: overrides.managedProgramPaths?.slice(),
    customization: overrides.customization ? { ...overrides.customization } : undefined,
    maxConcurrentWorkers: Math.min(
      MAX_CONCURRENT_WORKERS,
      Math.max(1, overrides.maxConcurrentWorkers ?? overrides.normalSlots ?? parseIntEnv(env.KULO_MAX_WORKERS ?? env.KULO_NORMAL_SLOTS, DEFAULT_MAX_CONCURRENT_WORKERS, 1)),
    ),
    maxSubagentsPerTicket: Math.min(8, Math.max(1, overrides.maxSubagentsPerTicket ?? parseIntEnv(env.KULO_MAX_SUBAGENTS_PER_TICKET, 4, 1))),
    watchdogMinutes: overrides.watchdogMinutes ?? parseIntEnv(env.KULO_WATCHDOG_MINUTES, 5, 0),
    inlineDispatchWaitMs: Math.min(15_000, Math.max(0, overrides.inlineDispatchWaitMs ?? parseIntEnv(env.KULO_INLINE_DISPATCH_WAIT_MS, 10_000, 0))),
    completedTaskDisplayHours,
    model: {
      ...compact({
        baseUrl, apiKey, apiMode, defaultProvider, defaultModel,
        thinkingLevel: m?.thinkingLevel ?? parseThinking(env.KULO_THINKING_LEVEL?.trim(), "medium"),
        contextWindow: m?.contextWindow ?? parseIntEnv(env.KULO_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW, 1),
        compaction: { ...DEFAULT_COMPACTION_CONFIG, ...m?.compaction },
        customProviders, subscriptionModels: m?.subscriptionModels, gatewayName: m?.gatewayName,
        gatewayModels: m?.gatewayModels, gatewayDisabled: gatewayDisabled ? true : undefined,
      }),
      ...(apiMode === "google-vertex" ? P.normalizeVertexConfig(m ?? {}) : undefined),
    },
    roles,
    presentation: compact({
      agentName: overrides.presentation?.agentName ?? "Kulo",
      workbenchName: overrides.presentation?.workbenchName ?? "Kulo's table",
      language: P.normalizeKuloLanguage(overrides.presentation?.language),
      avatar: overrides.presentation?.avatar,
      customAvatars: overrides.presentation?.customAvatars,
      userName: overrides.presentation?.userName,
      userAvatar: overrides.presentation?.userAvatar,
      userCustomAvatars: overrides.presentation?.userCustomAvatars,
    }),
  });
}
