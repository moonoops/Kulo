import fs from "node:fs";
import path from "node:path";
import * as P from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";

export type OpenAIApiMode = P.OpenAIApiMode;
export const DEFAULT_CONTEXT_WINDOW = 256_000;
export const DEFAULT_MAX_TOKENS = 64_000;
export const DEFAULT_COMPACTION_CONFIG: P.CompactionConfig = {
  enabled: true, reserveTokens: 16_384, keepRecentTokens: 24_000, backgroundTokens: 32_768,
};
export const DEFAULT_MEMORY_CONFIG: P.HindsightMemoryConfig = {
  accessMode: "kulo", enabled: false, endpoint: "http://127.0.0.1:8888", endpoints: [], caCertPem: "",
  routerApiKeyEnv: "KULO_HINDSIGHT_ROUTER_API_KEY", workerApiKeyEnv: "KULO_HINDSIGHT_WORKER_API_KEY",
  sharedReadApiKeyEnv: "KULO_HINDSIGHT_SHARED_READ_API_KEY", authFile: "", autoAttachTopLevelRouters: true,
  banks: { private: "kulo-core", shared: "kulo-shared" },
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

export function clampCompactionConfigForWindow(compaction: P.CompactionConfig, contextWindow: number, softTriggerCeiling?: number): P.CompactionConfig {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return { ...compaction };
  const hasExplicit = softTriggerCeiling !== undefined;
  const softCeiling = softTriggerCeiling ?? (contextWindow <= 256_000
    ? DEFAULT_SOFT_BACKGROUND_TRIGGER_TOKENS
    : Math.min(160_000, Math.max(DEFAULT_SOFT_BACKGROUND_TRIGGER_TOKENS, Math.floor(contextWindow * 0.3))));
  const reserveTokens = Math.min(compaction.reserveTokens, Math.max(512, Math.floor(contextWindow * 0.25)));
  const blocking = Math.max(512, contextWindow - reserveTokens);
  const scaledKeep = !hasExplicit && contextWindow >= 500_000 && compaction.keepRecentTokens === DEFAULT_COMPACTION_CONFIG.keepRecentTokens
    ? 32_000 : compaction.keepRecentTokens;
  const keepRecentTokens = Math.min(scaledKeep, Math.max(512, Math.floor(blocking * 0.45)));
  const baseBg = compaction.backgroundTokens <= 0 ? 0 : Math.min(compaction.backgroundTokens, Math.max(0, Math.floor((blocking - keepRecentTokens) * 0.5)));
  const softTrigger = Math.max(softCeiling, keepRecentTokens + 8_192);
  const backgroundTokens = (hasExplicit || compaction.backgroundTokens === DEFAULT_COMPACTION_CONFIG.backgroundTokens) && baseBg > 0 && blocking > softTrigger
    ? Math.max(baseBg, blocking - softTrigger) : baseBg;
  return { enabled: compaction.enabled, reserveTokens, keepRecentTokens, backgroundTokens };
}

export interface ComputedContextThresholds {
  window: number; blocking: number; softLimit: number; warnLimit: number;
  reserveTokens: number; keepRecentTokens: number; backgroundTokens: number;
}

export function computeContextThresholds(compaction: P.CompactionConfig, contextWindow: number, softTriggerCeiling?: number): ComputedContextThresholds {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : DEFAULT_CONTEXT_WINDOW;
  const clamped = clampCompactionConfigForWindow(compaction, window, softTriggerCeiling);
  const blocking = Math.max(512, window - clamped.reserveTokens);
  const softLimit = clamped.backgroundTokens > 0 ? Math.max(clamped.keepRecentTokens, blocking - clamped.backgroundTokens) : blocking;
  const cap = Math.max(1, Math.min(blocking - 1, Math.floor(blocking * 0.9)));
  const rawWarn = clamped.backgroundTokens > 0 ? Math.min(cap, Math.max(softLimit + 8_192, Math.floor(softLimit * 1.5))) : cap;
  const warnLimit = softTriggerCeiling === undefined && window > 256_000 && softLimit < HARD_CONTEXT_GUARD_CEILING_TOKENS
    ? Math.min(rawWarn, HARD_CONTEXT_GUARD_CEILING_TOKENS) : rawWarn;
  return { window, blocking, softLimit, warnLimit, ...clamped };
}

export function buildAdaptiveCompactionPolicy(
  compaction: P.CompactionConfig, models: Iterable<{ provider: string; id: string; contextWindow?: number }>, softTriggerCeiling?: number,
): P.CompactionConfig & { modelOverrides?: Record<string, P.CompactionConfig> } {
  const overrides: Record<string, P.CompactionConfig> = {};
  for (const m of models) {
    if (typeof m.contextWindow !== "number" || !Number.isFinite(m.contextWindow) || m.contextWindow <= 0) continue;
    const c = clampCompactionConfigForWindow(compaction, m.contextWindow, softTriggerCeiling);
    if (c.reserveTokens !== compaction.reserveTokens || c.keepRecentTokens !== compaction.keepRecentTokens || c.backgroundTokens !== compaction.backgroundTokens) {
      overrides[`${m.provider}/${m.id}`] = c;
    }
  }
  return compact({ ...compaction, modelOverrides: Object.keys(overrides).length ? overrides : undefined });
}

export const buildChatCompactionPolicy = (
  compaction: P.CompactionConfig, models: Iterable<{ provider: string; id: string; contextWindow?: number }>,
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
export interface KuloCustomizationConfig { dataDir: string; appRoot: string; trustedRoot?: string; nodePath: string; shellVersion?: string; sourceRoot?: string; }
export interface KuloHubConfig {
  stateDir: string; identityDir: string; host: string; port: number; authToken?: string;
  envTokens: Record<string, string>; workerEnvIds: string[]; enableLocalEnv: boolean;
  localEnvId?: string; localEnvRoot?: string; localEnvName?: string; extraProtectedPaths?: string[];
  customization?: KuloCustomizationConfig; maxConcurrentWorkers: number; maxSubagentsPerTicket: number;
  watchdogMinutes: number; inlineDispatchWaitMs?: number; completedTaskDisplayHours?: P.CompletedTaskDisplayHours;
  model: KuloModelConfig; roles: Record<string, P.RolePreset>; memory: P.HindsightMemoryConfig; presentation: P.PresentationConfig;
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

const parseBool = (raw: string | undefined, fb: boolean) => {
  const lo = raw?.trim().toLowerCase();
  return lo && ["1", "true", "yes", "on"].includes(lo) ? true : lo && ["0", "false", "no", "off"].includes(lo) ? false : fb;
};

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
  const roles = P.defaultRolePresets();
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

  const mem = overrides.memory;
  const memory: P.HindsightMemoryConfig = {
    ...DEFAULT_MEMORY_CONFIG, ...mem,
    enabled: mem?.enabled ?? parseBool(env.KULO_HINDSIGHT_ENABLED, false),
    endpoint: mem?.endpoint ?? (env.KULO_HINDSIGHT_URL?.trim() || DEFAULT_MEMORY_CONFIG.endpoint),
    endpoints: mem?.endpoints ?? (env.KULO_HINDSIGHT_ENDPOINTS?.trim() ?? "").split(/[,\n]/).map((s) => s.trim()).filter(Boolean),
    banks: {
      private: mem?.banks?.private ?? (env.KULO_HINDSIGHT_PRIVATE_BANK?.trim() || "kulo-core"),
      shared: mem?.banks?.shared ?? (env.KULO_HINDSIGHT_SHARED_BANK?.trim() || "kulo-shared"),
    },
  };

  const completedTaskDisplayHours = overrides.completedTaskDisplayHours === undefined ? 3 : overrides.completedTaskDisplayHours;
  if (completedTaskDisplayHours !== null && ![1, 3, 6].includes(completedTaskDisplayHours)) {
    throw new Error("已完成任务显示时长需为 1、3、6 小时或一直显示。");
  }
  return compact({
    stateDir, identityDir: rawIdDir ? path.resolve(rawIdDir) : path.join(stateDir, "identity"),
    host: overrides.host ?? (env.KULO_HUB_HOST?.trim() || "127.0.0.1"),
    port: overrides.port ?? parseIntEnv(env.KULO_HUB_PORT, 7788, 1),
    authToken: overrides.authToken ?? (env.KULO_AUTH_TOKEN?.trim() || undefined),
    envTokens: overrides.envTokens ?? parseEnvTokens(env.KULO_ENV_TOKENS),
    workerEnvIds: overrides.workerEnvIds ?? (env.KULO_WORKER_ENV_IDS ?? "").split(",").map((id) => id.trim()).filter(Boolean),
    enableLocalEnv: overrides.enableLocalEnv ?? true, localEnvId: overrides.localEnvId || undefined,
    localEnvRoot: overrides.localEnvRoot, localEnvName: overrides.localEnvName,
    extraProtectedPaths: overrides.extraProtectedPaths?.length ? [...overrides.extraProtectedPaths] : undefined,
    customization: overrides.customization ? { ...overrides.customization } : undefined,
    maxConcurrentWorkers: overrides.maxConcurrentWorkers ?? overrides.normalSlots ?? parseIntEnv(env.KULO_MAX_WORKERS ?? env.KULO_NORMAL_SLOTS, 3, 1),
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
    roles, memory,
    presentation: compact({
      agentName: overrides.presentation?.agentName ?? "Kulo",
      workbenchName: overrides.presentation?.workbenchName ?? "Kulo's table",
      language: P.normalizeKuloLanguage(overrides.presentation?.language),
    }),
  });
}
