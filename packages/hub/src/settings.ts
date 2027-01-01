import fs from "node:fs";
import path from "node:path";
import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import * as P from "@kulo/protocol";
import * as C from "./config.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { invalidateClientVerification, sameClientBinding, withoutAccountRef } from "./external-client-evidence.js";
import { supportsKeylessLocalModel } from "./local-model-endpoint.js";
import * as PC from "./provider-connections.js";
import * as SR from "./settings-roles.js";
import { oauthAccountBase } from "./subscription-accounts.js";

export { allowedThinkingWireValuesForApi, clampInt, settingsErr, SettingsUpdateError } from "./provider-connections.js";
export { bindingFromExternalClient, parseMainBrainConfig, syncExternalClientsInSettings, validateMainBrainConfig } from "./settings-roles.js";

const VALID_APIS = new Set<P.CustomProviderApi>(P.CUSTOM_PROVIDER_APIS);
const SUB_PROVIDERS = new Map(builtinProviders().filter((p) => p.auth.oauth).map((p) => [p.id, p]));
const VALID_DISPLAY_HOURS = new Set<unknown>([null, 1, 3, 6]);
const isDisplayHours = (v: unknown): v is P.ExecutorSlotsConfig["completedTaskDisplayHours"] => VALID_DISPLAY_HOURS.has(v);
const isArchiveDays = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 3650;
const trustFlags = (prev: P.ExecutionTrustMode, next: P.ExecutionTrustMode) => ({
  trustModeChanged: prev !== next, relaxedTrustMode: prev === "sandboxed" && next === "trusted",
  tightenedTrustMode: prev === "trusted" && next === "sandboxed",
});
function err(message: string, status: 400 | 403 | 409 = 400): never { PC.settingsErr(message, status); }

export function normalizeExecutorConfig(
  raw: unknown, fallbackMax = C.DEFAULT_MAX_CONCURRENT_WORKERS, fallbackWatchdog = 5, fallbackSub = 4,
  fallbackDisplay: P.ExecutorSlotsConfig["completedTaskDisplayHours"] = 3,
  fallbackTrust: P.ExecutionTrustMode = P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE,
): P.ExecutorSlotsConfig {
  const o = asRecord(raw) ?? {};
  return {
    maxConcurrentWorkers: PC.clampInt(o.maxConcurrentWorkers ?? o.normalSlots ?? fallbackMax, fallbackMax, 1, C.MAX_CONCURRENT_WORKERS),
    maxSubagentsPerTicket: PC.clampInt(o.maxSubagentsPerTicket ?? fallbackSub, fallbackSub, 1, 8),
    paused: Boolean(o.paused),
    watchdogMinutes: PC.clampInt(o.watchdogMinutes ?? fallbackWatchdog, fallbackWatchdog, 0, 60),
    completedTaskDisplayHours: isDisplayHours(o.completedTaskDisplayHours) ? o.completedTaskDisplayHours : fallbackDisplay,
    autoArchiveEnabled: typeof o.autoArchiveEnabled === "boolean" ? o.autoArchiveEnabled : true,
    autoArchiveDays: isArchiveDays(o.autoArchiveDays) ? o.autoArchiveDays : 7,
    executionTrustMode: P.parseExecutionTrustMode(o.executionTrustMode) ?? fallbackTrust,
  };
}

export const createFreshExecutorConfig = (i: {
  maxConcurrentWorkers: number; maxSubagentsPerTicket: number; watchdogMinutes: number;
  completedTaskDisplayHours?: P.ExecutorSlotsConfig["completedTaskDisplayHours"]; executionTrustMode?: P.ExecutionTrustMode;
}): P.ExecutorSlotsConfig => ({
  maxConcurrentWorkers: i.maxConcurrentWorkers, maxSubagentsPerTicket: i.maxSubagentsPerTicket,
  paused: false, watchdogMinutes: i.watchdogMinutes,
  completedTaskDisplayHours: i.completedTaskDisplayHours === undefined ? 3 : i.completedTaskDisplayHours,
  autoArchiveEnabled: true, autoArchiveDays: 7,
  executionTrustMode: i.executionTrustMode ?? P.NEW_INSTALL_EXECUTION_TRUST_MODE,
});

export function resolveRollbackExecutorConfig(snap: unknown, currentExecutor: P.ExecutorSlotsConfig) {
  const cur = normalizeExecutorConfig(currentExecutor);
  const prevMode = cur.executionTrustMode ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
  const resolved = P.parseExecutionTrustMode(asRecord(snap)?.executionTrustMode)
    ?? P.stricterExecutionTrustMode(cur.executionTrustMode, P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE);
  const next = normalizeExecutorConfig(snap, C.DEFAULT_MAX_CONCURRENT_WORKERS, 5, 4, 3, resolved);
  next.executionTrustMode = resolved;
  return { next, ...trustFlags(prevMode, resolved) };
}

export function applyExecutorBlockUpdate(currentExecutor: P.ExecutorSlotsConfig, val: Record<string, unknown>) {
  const prev = normalizeExecutorConfig(currentExecutor);
  const maxConcurrentWorkers = Number(val.maxConcurrentWorkers ?? val.normalSlots);
  const maxSubagentsPerTicket = val.maxSubagentsPerTicket !== undefined ? Number(val.maxSubagentsPerTicket) : prev.maxSubagentsPerTicket;
  const watchdogMinutes = val.watchdogMinutes !== undefined ? Number(val.watchdogMinutes) : prev.watchdogMinutes;
  const completedTaskDisplayHours = val.completedTaskDisplayHours === undefined
    ? (prev.completedTaskDisplayHours !== undefined ? prev.completedTaskDisplayHours : 3)
    : val.completedTaskDisplayHours;
  if (!isDisplayHours(completedTaskDisplayHours)) err("已完成任务显示时长需为 1、3、6 小时或一直显示。");
  const autoArchiveEnabled = val.autoArchiveEnabled === undefined ? prev.autoArchiveEnabled! : val.autoArchiveEnabled;
  const autoArchiveDays = val.autoArchiveDays === undefined ? prev.autoArchiveDays! : val.autoArchiveDays;
  if (typeof autoArchiveEnabled !== "boolean") err("自动归档开关需为开启或关闭。");
  if (!isArchiveDays(autoArchiveDays)) err("自动归档天数需为 1~3650 的整数。");
  if (!Number.isInteger(maxConcurrentWorkers) || maxConcurrentWorkers < 1 || maxConcurrentWorkers > C.MAX_CONCURRENT_WORKERS
    || !Number.isInteger(maxSubagentsPerTicket) || maxSubagentsPerTicket < 1 || maxSubagentsPerTicket > 8
    || !Number.isInteger(watchdogMinutes) || watchdogMinutes < 0 || watchdogMinutes > 60) {
    err(`并发 Worker 上限需为 1~${C.MAX_CONCURRENT_WORKERS} 的整数，单任务子智能体上限需为 1~8 的整数，巡检超时需为 0~60 的整数分钟。`);
  }
  const prevMode = prev.executionTrustMode ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
  let executionTrustMode: P.ExecutionTrustMode = prevMode;
  if (Object.hasOwn(val, "executionTrustMode") && val.executionTrustMode !== undefined) {
    const parsed = P.parseExecutionTrustMode(val.executionTrustMode);
    if (!parsed) err("执行权限模式无效，仅支持本机信任或隔离沙箱。");
    executionTrustMode = parsed;
  }
  const paused = Boolean(val.paused);
  const next: P.ExecutorSlotsConfig = {
    maxConcurrentWorkers, maxSubagentsPerTicket, paused, watchdogMinutes,
    completedTaskDisplayHours, autoArchiveEnabled, autoArchiveDays, executionTrustMode,
  };
  const summary = [
    `执行权限${executionTrustMode === "trusted" ? "本机信任" : "隔离沙箱"}`,
    `并发上限 ${maxConcurrentWorkers}`,
    `子智能体 ${maxSubagentsPerTicket}`,
    `巡检${watchdogMinutes > 0 ? ` ${watchdogMinutes} 分钟` : "关闭"}`,
    `已完成任务${completedTaskDisplayHours === null ? "一直显示" : `显示 ${completedTaskDisplayHours} 小时`}`,
    `自动归档${autoArchiveEnabled ? ` ${autoArchiveDays} 天` : "关闭"}${paused ? "（已暂停新派单）" : ""}`,
  ].join(" · ");
  return { next, summary, ...trustFlags(prevMode, executionTrustMode) };
}

function sanitizeVertex(raw: { vertexProject?: unknown; vertexLocation?: unknown }, api: P.CustomProviderApi, baseUrl: string) {
  if (api !== "google-vertex") return undefined;
  try { const v = P.normalizeVertexConfig(raw); if (v) P.buildVertexModelBaseUrl(baseUrl, v); return v; }
  catch (e) { if (e instanceof P.VertexConfigError) err(e.message); throw e; }
}
const sanitizeMods = (raw: unknown, vision?: boolean): P.ModelModality[] | undefined =>
  Array.isArray(raw) ? (PC.sanitizeModalitiesList(raw) ?? ["text"]) : vision !== undefined ? (vision ? ["text", "image"] : ["text"]) : undefined;
const wrapBad = <T>(fn: () => T, fb: string): T => {
  try { return fn(); } catch (e) { err(e instanceof Error ? e.message : fb); }
};

export function sanitizeThinkingLevels(raw: unknown, api?: P.CustomProviderApi): P.ThinkingLevelOption[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.length) err("思考强度至少需要一个档位。");
  const ids = new Set<string>();
  const labels = new Set<string>();
  return raw.map((item) => {
    const v = asRecord(item) ?? {};
    const id = typeof v.id === "string" ? v.id.trim() : "";
    const label = typeof v.label === "string" ? v.label.trim() : "";
    const wire = typeof v.value === "string" ? v.value.trim() : "";
    if (id === "auto" || !/^[a-zA-Z0-9_.:-]{1,96}$/.test(id)) err("思考强度档位标识无效。");
    if (!label || label.length > 80 || !wire || wire.length > 64) err("请填写有效的思考强度显示名称和映射值。");
    if (ids.has(id) || labels.has(label)) err("思考强度档位标识和显示名称不能重复。");
    if (api && PC.GOOGLE_APIS.has(api) && wire !== "off" && !PC.GOOGLE_VALID_WIRE_LEVELS.has(wire)) {
      err(`Google API 不支持思考强度映射值「${wire}」，仅支持 off、minimal、low、medium、high、xhigh。`);
    }
    if ((api === "anthropic-messages" || api === "bedrock-converse-stream") && !SR.VALID_THINKING_KEYS.includes(wire as P.BuiltinThinkingEffort)) {
      err(`此 API 不支持思考强度映射值「${wire}」，请使用标准思考强度（${SR.VALID_THINKING_KEYS.join("、")}）。`);
    }
    ids.add(id); labels.add(label);
    return { id, label, value: wire };
  });
}

export function sanitizeThinkingLevelMap(raw: unknown, api?: P.CustomProviderApi): P.ThinkingLevelMapConfig | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const trimmed: P.ThinkingLevelMapConfig = {};
  for (const k of SR.VALID_THINKING_KEYS) {
    if (!Object.hasOwn(obj, k)) continue;
    const v = obj[k];
    if (v === null) trimmed[k] = null;
    else if (typeof v === "string" && v.trim()) trimmed[k] = v.trim().slice(0, 64);
  }
  return PC.sanitizeThinkingLevelMapForApi(trimmed, api ?? "") as P.ThinkingLevelMapConfig | undefined;
}

export function validateModelImageAndThinking(
  o: Record<string, unknown>, id: string, api: P.CustomProviderApi | undefined, isChat: boolean,
  onErr: (code: string, msg: string) => never,
) {
  const tryCheck = <T>(code: string, fb: string, fn: () => T): T => {
    try { return fn(); } catch (e) { onErr(code, e instanceof Error ? e.message : fb); }
  };
  const imageProfile = o.imageProfile !== undefined
    ? tryCheck("invalid_model_image_profile", "图像能力声明无效。", () => P.validateImageModelProfile(o.imageProfile as NonNullable<P.CustomModelConfig["imageProfile"]>))
    : undefined;
  const customImageAdapter = o.customImageAdapter !== undefined
    ? tryCheck("invalid_model_custom_image_adapter", "自定义图像接口无效。", () => P.validateCustomImageAdapter(o.customImageAdapter as NonNullable<P.CustomModelConfig["customImageAdapter"]>))
    : undefined;
  const thinkingLevelMap = isChat ? sanitizeThinkingLevelMap(o.thinkingLevelMap, api) : undefined;
  const thinkingLevels = isChat ? tryCheck("invalid_model_thinking", "思考档位无效。", () => sanitizeThinkingLevels(o.thinkingLevels, api)) : undefined;
  if (isChat && o.reasoning !== false && thinkingLevelMap?.off === null && (o.thinkingEnabled === false || thinkingLevels?.some((l) => l.value === "off"))) {
    onErr("invalid_model_thinking", `模型「${id}」不支持关闭思考，请移除关闭档位并保持思考强度开启。`);
  }
  return { imageProfile, customImageAdapter, thinkingLevelMap, thinkingLevels };
}

export function sanitizeCustomModelList(rawModels: unknown, api?: P.CustomProviderApi): P.CustomModelConfig[] {
  if (!Array.isArray(rawModels)) return [];
  const seen = new Set<string>();
  const out: P.CustomModelConfig[] = [];
  for (const m of rawModels) {
    const o = asRecord(m);
    const id = String(o?.id ?? "").trim();
    if (!o || !id || seen.has(id)) continue;
    seen.add(id);
    PC.checkCustomModelConstraints(o, api, (_c, msg) => err(msg));
    const purpose = o.purpose as P.ModelPurpose | undefined;
    const protocolAdapter = (api === "google-vertex" && o.protocolAdapter === "gemini-image"
      ? "vertex-image" : o.protocolAdapter) as P.ModelProtocolAdapter | undefined;
    const voices = Array.isArray(o.voices) ? [...new Set(o.voices.map((v) => String(v).trim()).filter(Boolean))] : undefined;
    if (o.outputModalities !== undefined && (!Array.isArray(o.outputModalities) || !o.outputModalities.length
      || o.outputModalities.some((v) => typeof v !== "string" || !PC.VALID_MODALITIES.has(v)))) err("模型输出类型无效。");
    const outputModalities = o.outputModalities === undefined ? undefined : [...new Set(o.outputModalities as P.ModelModality[])];
    const isChat = P.isConversationModel(compact({ id, purpose, outputModalities }));
    const { imageProfile, customImageAdapter, thinkingLevelMap, thinkingLevels } = validateModelImageAndThinking(o, id, api, isChat, (_c, msg) => err(msg));
    let imageDefaults: P.CustomModelConfig["imageDefaults"];
    if (o.imageDefaults !== undefined) {
      if (!imageProfile) err("配置默认图像参数前需提供图像能力声明。");
      const ma = protocolAdapter === "vertex-image" || protocolAdapter === "gemini-image" || protocolAdapter === "custom-image"
        ? protocolAdapter : "openai-image";
      imageDefaults = wrapBad(
        () => P.normalizeImageGenerationParameters(o.imageDefaults as NonNullable<P.CustomModelConfig["imageDefaults"]>, imageProfile, ma),
        "默认图像参数无效。",
      );
    }
    const fbVision = o.vision !== undefined ? Boolean(o.vision) : undefined;
    const modalities = sanitizeMods(o.modalities, fbVision);
    const nt = o.nativeTools !== undefined ? asRecord(o.nativeTools) : undefined;
    const nativeTools = isChat && nt ? (Object.hasOwn(nt, "webSearch") ? { webSearch: nt.webSearch as boolean } : {}) : undefined;
    out.push(compact({
      id, purpose, protocolAdapter, voices: voices?.length ? voices : undefined, imageProfile, imageDefaults, customImageAdapter, outputModalities,
      name: typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 120) : undefined,
      contextWindow: isChat && typeof o.contextWindow === "number" && Number.isFinite(o.contextWindow)
        ? PC.clampInt(o.contextWindow, C.DEFAULT_CONTEXT_WINDOW, 4096, 10_000_000) : undefined,
      maxInputTokens: C.tokenLimit(o.maxInputTokens),
      maxTokens: isChat && typeof o.maxTokens === "number" && Number.isFinite(o.maxTokens)
        ? PC.clampInt(o.maxTokens, C.DEFAULT_MAX_TOKENS, 256, 1_000_000) : undefined,
      reasoning: o.reasoning !== undefined ? Boolean(o.reasoning) : undefined,
      thinkingEnabled: o.thinkingEnabled as boolean | undefined,
      vision: modalities ? modalities.includes("image") : fbVision,
      modalities, thinkingLevelMap, thinkingLevels, nativeTools,
    }));
  }
  return out;
}

function sanitizeSubscriptionModels(raw: unknown): Record<string, P.CustomModelConfig[]> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) err("订阅模型配置必须按供应商分组。");
  const groups: Record<string, P.CustomModelConfig[]> = {};
  for (const [pid, entries] of Object.entries(raw)) {
    const provider = SUB_PROVIDERS.get(oauthAccountBase(pid) ?? pid);
    if (!provider) err(`不支持的订阅供应商「${pid}」。`);
    if (!Array.isArray(entries) || entries.length > 1000) err("订阅模型列表无效或超过数量上限。");
    const seen = new Set<string>();
    for (const e of entries) {
      const r = asRecord(e);
      const id = typeof r?.id === "string" ? r.id.trim() : "";
      if (!r || !/^[a-zA-Z0-9~][a-zA-Z0-9_.:/@+~-]{0,511}$/.test(id) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(id) || ["__proto__", "constructor", "prototype"].includes(id)) {
        err("请填写有效的订阅模型 ID。");
      }
      if (seen.has(id)) err(`订阅模型「${id}」不能重复。`);
      seen.add(id);
    }
    groups[pid] = entries.flatMap((entry) => {
      const id = entry.id.trim();
      if (P.isImageGenerationModel(entry)) return sanitizeCustomModelList([entry]);
      const tpl: Model<Api> = wrapBad(() => PC.subscriptionModelTemplate(pid, id, provider.getModels()), "订阅模型配置无效。");
      const api = VALID_APIS.has(tpl.api as P.CustomProviderApi) ? (tpl.api as P.CustomProviderApi) : undefined;
      const tlm: P.ThinkingLevelMapConfig = { ...tpl.thinkingLevelMap, ...sanitizeThinkingLevelMap(entry.thinkingLevelMap, api) };
      for (const k of SR.VALID_THINKING_KEYS) if (tpl.thinkingLevelMap?.[k] === null) tlm[k] = null;
      if (tpl.reasoning && tpl.thinkingLevelMap?.off === null && (entry.thinkingEnabled === false || entry.reasoning === false)) {
        err(`模型「${id}」不支持关闭思考，请移除关闭档位并保持思考强度开启。`);
      }
      let levels = sanitizeThinkingLevels(entry.thinkingLevels, api)?.filter((l) => tlm[l.id as P.BuiltinThinkingEffort] !== null && tlm[l.value as P.BuiltinThinkingEffort] !== null);
      if (levels?.length === 0) {
        const sup = getSupportedThinkingLevels({ ...tpl, thinkingLevelMap: tlm });
        const fb = sup.includes("medium") ? "medium" : sup[0];
        if (!fb) err("思考强度至少需要一个档位。");
        levels = [{ id: fb, label: fb, value: fb }];
      }
      return sanitizeCustomModelList([{ ...entry, thinkingLevelMap: tlm, ...(levels ? { thinkingLevels: levels } : {}) }], api);
    });
  }
  return groups;
}

function assertHttpUrl(u: string, msg: string) {
  try { const p = new URL(u); if (p.protocol !== "http:" && p.protocol !== "https:") throw 0; } catch { err(msg); }
}

function sanitizeCustomProviders(raw: unknown): P.CustomProviderConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.map((item) => {
    const o = asRecord(item);
    if (!o) err("自定义模型提供商配置项格式无效。");
    const id = String(o.id ?? "").trim();
    const name = String(o.name ?? "").trim() || id;
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id) || id === PC.KULO_GATEWAY_PROVIDER_ID) {
      err(`自定义提供商 ID "${id}" 格式非法（仅限小写字母、数字、-、_，且不可为 kulo-gateway）。`);
    }
    if (PC.isReservedBuiltinProviderId(id)) err(`自定义提供商不能使用内置保留 ID "${id}"。`);
    if (oauthAccountBase(id)) err("自定义提供商不能使用订阅连接的 ID。");
    if (seen.has(id)) err(`自定义提供商 ID "${id}" 重复。`);
    seen.add(id);
    const api = String(o.api ?? "openai-completions").trim() as P.CustomProviderApi;
    if (!VALID_APIS.has(api)) err(`不支持的协议类型 "${api}"。`);
    const baseUrl = C.normalizeProviderBaseUrl(String(o.baseUrl ?? "").trim(), api);
    assertHttpUrl(baseUrl, `自定义提供商 "${name}" 的接口地址格式无效。`);
    const preset = typeof o.preset === "string" && /^[a-z0-9_-]{1,48}$/i.test(o.preset.trim()) ? o.preset.trim().toLowerCase() : undefined;
    if (o.authMode !== undefined && o.authMode !== "api-key" && o.authMode !== "none") {
      err(`自定义提供商 "${name}" 的认证模式无效。`);
    }
    if (o.authMode === "none" && !supportsKeylessLocalModel(baseUrl, api)) {
      err(`自定义提供商 "${name}" 仅本机或私有局域网 OpenAI 兼容服务支持免密模式。`);
    }
    return {
      ...compact({
        id, name, preset, api, baseUrl,
        authMode: o.authMode === "none" ? ("none" as const) : undefined,
        models: sanitizeCustomModelList(o.models, api),
      }),
      ...sanitizeVertex(o, api, baseUrl),
    };
  });
}

function normalizeModelConfig(raw: unknown): P.ModelGatewayConfig {
  const o = asRecord(raw) ?? {};
  const apiMode = C.normalizeCustomProviderApi(o.apiMode);
  const customProviders = (Array.isArray(o.customProviders) ? (PC.clonePlain(o.customProviders) as P.CustomProviderConfig[]) : [])
    .map(({ vertexProject, vertexLocation, ...p }) => ({ ...p, ...sanitizeVertex({ vertexProject, vertexLocation }, p.api, p.baseUrl) }));
  const defaultProvider = typeof o.defaultProvider === "string" ? o.defaultProvider.trim() : undefined;
  const baseUrl = String(o.baseUrl ?? "https://api.openai.com/v1");
  return {
    ...compact({
      baseUrl, apiMode, defaultProvider, defaultModel: String(o.defaultModel ?? ""),
      thinkingLevel: C.parseThinking(typeof o.thinkingLevel === "string" ? o.thinkingLevel : undefined, "medium"),
      mainBrain: SR.parseMainBrainConfig(o.mainBrain, { preserveStoredPosture: true }),
      contextWindow: PC.clampInt(o.contextWindow ?? C.DEFAULT_CONTEXT_WINDOW, C.DEFAULT_CONTEXT_WINDOW, 4096, 10_000_000),
      compaction: SR.normalizeCompactionConfig(o.compaction, C.DEFAULT_COMPACTION_CONFIG),
      customProviders, subscriptionModels: sanitizeSubscriptionModels(o.subscriptionModels),
      gatewayName: typeof o.gatewayName === "string" && o.gatewayName.trim() ? o.gatewayName.trim().slice(0, 80) : undefined,
      gatewayModels: Array.isArray(o.gatewayModels) ? sanitizeCustomModelList(o.gatewayModels, apiMode) : undefined,
      gatewayDisabled: Boolean(o.gatewayDisabled) && defaultProvider !== PC.KULO_GATEWAY_PROVIDER_ID ? true : undefined,
      apiKey: typeof o.apiKey === "string" && o.apiKey ? o.apiKey : undefined,
    }),
    ...sanitizeVertex(o, apiMode, baseUrl),
  };
}

interface SettingsSnapshotRecord extends P.SettingsHistoryItem {
  previousState: {
    presentation: P.PresentationConfig; executor: P.ExecutorSlotsConfig; roles: Record<string, P.RolePreset>;
    externalClients?: Record<string, P.ExternalClientConnection>; model: P.ModelGatewayConfig;
    identityDirectory: string;
  };
}
export type KuloDurableSettings = {
  initialized: boolean; rolesMigratedV2?: boolean; rolesMigratedV3?: boolean; rolesMigratedV4?: boolean; rolesMigratedV5?: boolean;
  gatewayMigratedV2?: boolean; googleXhighMigratedV1?: boolean; executorDefaultWorkersMigratedV1?: boolean; executionTrustModeRevision?: number; globalRevision: number;
  revisions: Record<P.SettingsBlockName, number>; presentation: P.PresentationConfig; executor: P.ExecutorSlotsConfig;
  roles: Record<string, P.RolePreset>; externalClients?: Record<string, P.ExternalClientConnection>; model: P.ModelGatewayConfig;
  identity: { directory: string; directoryRevision: number };
  expression: P.AgentExpressionState | null; snapshots: SettingsSnapshotRecord[];
};

export const KuloSettingsDoc = defineDoc<KuloDurableSettings & JsonObject>({
  kind: "kulo.settings", version: 1, scope: "session",
  initial: () => ({
    initialized: false,
    rolesMigratedV2: true,
    rolesMigratedV3: true,
    rolesMigratedV4: true,
    rolesMigratedV5: true,
    gatewayMigratedV2: true,
    googleXhighMigratedV1: true,
    executorDefaultWorkersMigratedV1: true,
    executionTrustModeRevision: 1,
    globalRevision: 1,
    revisions: { presentation: 1, executor: 1, roles: 1, model: 1, identity: 1 },
    presentation: { agentName: "Kulo", workbenchName: "Kulo's table" },
    executor: createFreshExecutorConfig({
      maxConcurrentWorkers: C.DEFAULT_MAX_CONCURRENT_WORKERS, maxSubagentsPerTicket: 4, watchdogMinutes: 5, executionTrustMode: "trusted",
    }),
    roles: {},
    model: {
      baseUrl: "https://api.openai.com/v1", apiMode: "openai-completions", defaultModel: "",
      thinkingLevel: "medium", contextWindow: C.DEFAULT_CONTEXT_WINDOW,
      compaction: { ...C.DEFAULT_COMPACTION_CONFIG }, customProviders: [], gatewayDisabled: true,
    },
    identity: { directory: "", directoryRevision: 1 },
    expression: null,
    snapshots: [],
  }) as unknown as KuloDurableSettings & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 16,
});

const captureState = (d: KuloDurableSettings): SettingsSnapshotRecord["previousState"] => PC.clonePlain(compact({
  presentation: d.presentation, executor: d.executor, roles: d.roles, externalClients: d.externalClients,
  model: d.model, identityDirectory: d.identity.directory,
}));

function rememberSnapshot(doc: KuloDurableSettings, snap: SettingsSnapshotRecord) {
  doc.snapshots.push(snap);
  if (doc.snapshots.length > 40) doc.snapshots = doc.snapshots.slice(-40);
}

export function hydrateSettingsFromConfig(doc: KuloDurableSettings, cfg: C.KuloHubConfig, opts?: { hasGatewayCredential?: boolean }) {
  const defId = path.join(cfg.stateDir, "identity");
  if (!doc.initialized) {
    doc.initialized = doc.rolesMigratedV2 = doc.rolesMigratedV3 = doc.rolesMigratedV4 = doc.rolesMigratedV5 = doc.gatewayMigratedV2 = doc.executorDefaultWorkersMigratedV1 = true;
    doc.presentation = PC.clonePlain(cfg.presentation);
    doc.executionTrustModeRevision = 1;
    doc.executor = createFreshExecutorConfig(cfg);
    doc.roles = PC.clonePlain(cfg.roles);
    SR.syncExternalClientsInSettings(doc);
    doc.model = PC.clonePlain(normalizeModelConfig(cfg.model));
    doc.identity = { directory: cfg.identityDir === defId ? "" : cfg.identityDir, directoryRevision: 1 };
    return;
  }
  doc.identity ??= { directory: cfg.identityDir === defId ? "" : cfg.identityDir, directoryRevision: 1 };
  doc.revisions.identity ??= 1; doc.executionTrustModeRevision ??= 1;
  delete (doc as Record<string, unknown>).memory;
  delete (doc.revisions as Record<string, unknown>).memory;
  doc.executor = normalizeExecutorConfig(doc.executor, cfg.maxConcurrentWorkers, cfg.watchdogMinutes, cfg.maxSubagentsPerTicket, cfg.completedTaskDisplayHours);
  if (!doc.executorDefaultWorkersMigratedV1) {
    const maxWorkersEdited = Array.isArray(doc.snapshots) && doc.snapshots.some((s) => {
      if (s.block !== "executor") return false;
      const ex = s.previousState?.executor as (P.ExecutorSlotsConfig & { normalSlots?: number }) | undefined;
      return (ex?.maxConcurrentWorkers ?? ex?.normalSlots ?? 3) !== 3;
    });
    if (doc.executor.maxConcurrentWorkers === 3 && !maxWorkersEdited) {
      doc.executor.maxConcurrentWorkers = cfg.maxConcurrentWorkers;
    }
    doc.executorDefaultWorkersMigratedV1 = true;
  }
  doc.model = normalizeModelConfig(doc.model);
  SR.migrateSettingsRolesOnHydrate(doc);
  SR.syncExternalClientsInSettings(doc);
  if (!doc.model.apiKey && cfg.model.apiKey && PC.isSameOrigin(doc.model.baseUrl, cfg.model.baseUrl)) doc.model.apiKey = cfg.model.apiKey;
  if (!doc.gatewayMigratedV2) {
    const unused = !doc.model.gatewayDisabled && !doc.model.apiKey && !opts?.hasGatewayCredential && !cfg.model.apiKey
      && !doc.model.gatewayModels?.length && !doc.model.gatewayName
      && C.normalizeProviderBaseUrl(doc.model.baseUrl, doc.model.apiMode) === "https://api.openai.com/v1"
      && doc.model.apiMode === "openai-completions" && doc.model.defaultProvider !== PC.KULO_GATEWAY_PROVIDER_ID
      && !(doc.model.defaultModel.trim() && !doc.model.defaultProvider)
      && !Object.values(doc.roles ?? {}).some((r) => !r.external && (r.provider === PC.KULO_GATEWAY_PROVIDER_ID || (!r.provider && Boolean(r.modelId?.trim()))));
    if (unused) doc.model.gatewayDisabled = true;
    doc.gatewayMigratedV2 = true;
  }
  if (Array.isArray(doc.snapshots)) {
    doc.snapshots = doc.snapshots.filter((s) => (s.block as string) !== "memory");
    for (const s of doc.snapshots) delete (s.previousState as Record<string, unknown>).memory;
  }
}

export function resolveEffectiveIdentityDir(doc: Readonly<KuloDurableSettings>, defDir: string): string {
  const custom = doc.identity.directory?.trim();
  if (!custom) return defDir;
  const resolved = path.resolve(custom);
  try { if (fs.existsSync(resolved)) return resolved; } catch {}
  try { if (fs.existsSync(defDir)) return defDir; } catch {}
  return resolved;
}

export function toPublicSettingsView(doc: Readonly<KuloDurableSettings>, defIdDir: string): P.KuloSettingsView {
  const { apiKey: modelKey, ...rawPubModel } = normalizeModelConfig(doc.model);
  const pubModel = rawPubModel.mainBrain
    ? { ...rawPubModel, mainBrain: (({ postureExplicit: _pe, ...mb }) => mb)(rawPubModel.mainBrain) }
    : rawPubModel;
  return compact({
    globalRevision: doc.globalRevision,
    externalClients: doc.externalClients && Object.keys(doc.externalClients).length
      ? Object.fromEntries(Object.entries(PC.clonePlain(doc.externalClients)).map(([id, c]) => [id, withoutAccountRef(c)])) : undefined,
    blocks: {
      presentation: { revision: doc.revisions.presentation, value: PC.clonePlain(doc.presentation) },
      executor: { revision: doc.revisions.executor, value: normalizeExecutorConfig(doc.executor) },
      roles: { revision: doc.revisions.roles, value: PC.clonePlain(doc.roles) },
      model: { revision: doc.revisions.model, value: PC.clonePlain(pubModel), hasApiKey: Boolean(modelKey || process.env.KULO_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim()) },
      identity: { revision: doc.revisions.identity, value: { directory: doc.identity.directory }, effectiveDirectory: resolveEffectiveIdentityDir(doc, defIdDir), directoryRevision: doc.identity.directoryRevision },
    },
    history: doc.snapshots.filter((s) => (s.block as string) !== "memory").slice(-20).reverse().map(({ revision, block, summary, savedAt }) => ({ revision, block, summary, savedAt })),
  });
}

function updateModelBlock(doc: KuloDurableSettings, val: Record<string, unknown>): string {
  const prev = normalizeModelConfig(doc.model);
  const apiMode = val.apiMode !== undefined ? C.coerceCustomProviderApi(val.apiMode) : prev.apiMode;
  if (!apiMode) err(`不支持的协议类型 "${String(val.apiMode ?? "").trim()}"。`);
  const customProviders = val.customProviders !== undefined ? sanitizeCustomProviders(val.customProviders) : prev.customProviders ?? [];
  const subscriptionModels = val.subscriptionModels !== undefined ? sanitizeSubscriptionModels(val.subscriptionModels) : prev.subscriptionModels;
  const prevIds = new Set((prev.customProviders ?? []).map((p) => p.id));
  const nextIds = new Set(customProviders.map((p) => p.id));
  let defaultModel = String(val.defaultModel ?? prev.defaultModel).trim();
  let defaultProvider = typeof val.defaultProvider === "string" ? val.defaultProvider.trim() : prev.defaultProvider;
  if ((defaultProvider && prevIds.has(defaultProvider) && !nextIds.has(defaultProvider))
    || (val.gatewayDisabled === true && val.defaultProvider !== PC.KULO_GATEWAY_PROVIDER_ID
      && (defaultProvider === PC.KULO_GATEWAY_PROVIDER_ID || (!defaultProvider && Boolean(defaultModel))))) {
    defaultProvider = ""; defaultModel = "";
  }
  const gatewayDisabled = (val.gatewayDisabled !== undefined ? Boolean(val.gatewayDisabled) : Boolean(prev.gatewayDisabled))
    && (defaultProvider || (defaultModel ? PC.KULO_GATEWAY_PROVIDER_ID : undefined)) !== PC.KULO_GATEWAY_PROVIDER_ID;
  const baseUrl = C.normalizeProviderBaseUrl(val.baseUrl !== undefined ? String(val.baseUrl) : prev.baseUrl || "https://api.openai.com/v1", apiMode);
  if (!gatewayDisabled || val.baseUrl !== undefined) assertHttpUrl(baseUrl, "默认兼容网关的接口地址格式无效。");
  const nextApiKey = val.clearApiKey === true ? undefined
    : typeof val.apiKey === "string" && val.apiKey.trim() ? val.apiKey.trim()
    : PC.isSameOrigin(baseUrl, prev.baseUrl) ? doc.model.apiKey : undefined;
  const mainBrain = SR.resolveMainBrainBlockUpdate(val, prev.mainBrain, doc.externalClients);
  const nextModel: P.ModelGatewayConfig = {
    ...compact({
      baseUrl, apiMode, defaultProvider, defaultModel,
      thinkingLevel: C.parseThinking(typeof val.thinkingLevel === "string" ? val.thinkingLevel : undefined, prev.thinkingLevel),
      mainBrain, contextWindow: PC.clampInt(val.contextWindow ?? prev.contextWindow, prev.contextWindow ?? C.DEFAULT_CONTEXT_WINDOW, 4096, 10_000_000),
      compaction: SR.normalizeCompactionConfig(val.compaction ?? prev.compaction, prev.compaction ?? C.DEFAULT_COMPACTION_CONFIG),
      customProviders, subscriptionModels,
      gatewayName: val.gatewayName !== undefined ? (typeof val.gatewayName === "string" && val.gatewayName.trim() ? val.gatewayName.trim().slice(0, 80) : undefined) : prev.gatewayName,
      gatewayModels: val.gatewayModels !== undefined ? sanitizeCustomModelList(val.gatewayModels, apiMode) : prev.gatewayModels,
      gatewayDisabled: gatewayDisabled ? true : undefined, apiKey: nextApiKey,
    }),
    ...sanitizeVertex({ vertexProject: val.vertexProject ?? prev.vertexProject, vertexLocation: val.vertexLocation ?? prev.vertexLocation }, apiMode, baseUrl),
  };
  SR.assertConversationModelSelection(nextModel, nextModel.defaultProvider, nextModel.defaultModel);
  for (const r of Object.values(doc.roles)) {
    if (r.external) continue;
    SR.assertConversationModelSelection(nextModel, r.provider, r.modelId || nextModel.defaultModel);
    if (r.escalationModel) SR.assertConversationModelSelection(nextModel, r.escalationModel.provider, r.escalationModel.modelId);
  }
  doc.model = nextModel;
  const sel = SR.configuredModel(doc.model, doc.model.defaultProvider, doc.model.defaultModel);
  if (sel?.reasoning === false || sel?.thinkingEnabled === false) doc.model.thinkingLevel = "off";
  else if (!SR.isValidThinkingSelection(sel, doc.model.thinkingLevel)) {
    doc.model.thinkingLevel = sel?.thinkingLevels?.find((o) => o.value === "off")?.id ?? sel?.thinkingLevels?.[0]?.id ?? "off";
  }
  if (SR.cleanupRemovedRoleModels(doc.roles, prev, doc.model) || SR.normalizeRoleThinkingSelections(doc.roles, doc.model)) doc.revisions.roles += 1;
  const mainBrainKind = mainBrain ? P.parseMainBrainProviderId(mainBrain.provider) : undefined;
  const mainBrainLabel = (mainBrainKind && P.EXTERNAL_CLIENT_KIND_LABELS[mainBrainKind]) || mainBrain?.provider || "MainBrain";
  return mainBrain ? `更新主对话模型（${mainBrainLabel}/${mainBrain.modelId}）` : `更新模型配置（${defaultProvider ? `${defaultProvider}/` : ""}${defaultModel || "未选择模型"}）`;
}

// Connections still share the roles revision with older clients. Saving a
// connection never requires a preset, validates an unrelated preset or wakes it.
export function applyExternalClientUpdate(
  doc: KuloDurableSettings, expectedRev: number, id: string, client: P.ExternalClientConnection | undefined, summary: string,
) {
  if (doc.revisions.roles !== expectedRev) err("连接配置已变动，请刷新后重试。", 409);
  if (client && (client.id !== id || !id || (client.accountRef !== undefined &&
      (client.kind !== "codex" || !P.isExternalAccountRef(client.accountRef) || !client.version?.trim())))) err("客户端验证信息无效。");
  const previousState = captureState(doc);
  const clients = { ...doc.externalClients };
  if (client) clients[id] = PC.clonePlain(client);
  else delete clients[id];
  if (Object.keys(clients).length) doc.externalClients = clients;
  else delete doc.externalClients;
  // Old unfinished tickets retain their pinned executor. Mirror revocation
  // and detachment so a later migration cannot restore an obsolete binding.
  for (const r of Object.values(doc.roles)) {
    if (!r.external || (r.externalClientId?.trim() || P.externalClientConnectionId(r.external)) !== id) continue;
    if (!client) {
      for (const k of ["external", "externalClientId", "dispatchPolicy", "modelId", "provider", "serviceTier"] as const) delete r[k];
      r.thinkingLevel = "auto";
      r.enabled = false;
    } else {
      r.externalClientId = id;
      r.external = SR.bindingFromExternalClient(client);
      if (!client.verifiedAt || !P.isStableExternalAgentBinding(client)) r.enabled = false;
    }
  }
  doc.revisions.roles += 1;
  rememberSnapshot(doc, { revision: ++doc.globalRevision, block: "roles", summary, savedAt: Date.now(), previousState });
}

export function applySettingsBlockUpdate(
  doc: KuloDurableSettings, block: P.SettingsBlockName, expectedRev: number, rawValue: unknown,
  opts: SR.RolesBlockUpdateOptions = {},
): string {
  if (doc.revisions[block] !== expectedRev) {
    err(`配置项 "${block}" 已被其他操作更新（期望版本 v${expectedRev}，当前 v${doc.revisions[block]}），请刷新后重试。`, 409);
  }
  const val = asRecord(rawValue);
  if (!val) err("无效的配置载荷。");
  const prevSnapshot = captureState(doc);
  let summary = "";
  if (block === "presentation") {
    const agentName = String(val.agentName ?? "").trim();
    const workbenchName = String(val.workbenchName ?? "").trim();
    const hasLang = Object.hasOwn(val, "language") && val.language !== undefined;
    const language = hasLang ? P.normalizeKuloLanguage(val.language) : doc.presentation.language;
    if (hasLang && !language) err("界面语言设置无效。");
    if (!agentName || agentName.length > 80 || !workbenchName || workbenchName.length > 120) {
      err("显示名称不能为空且长度需在限制范围内。");
    }
    const parseAvatarValue = (raw: unknown, label: string): string | undefined => {
      if (raw === undefined || raw === null || raw === "") return undefined;
      if (typeof raw !== "string") err(`${label}配置无效。`);
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      if (P.KULO_AVATAR_PRESET_RE.test(trimmed) || P.KULO_AVATAR_UPLOAD_RE.test(trimmed)) return trimmed;
      err(`${label}标识无效，请选择内置形象或上传图片。`);
    };
    const parseCustomAvatarList = (raw: unknown, label: string): string[] | undefined => {
      if (raw === undefined || raw === null) return undefined;
      if (!Array.isArray(raw)) err(`${label}列表格式无效。`);
      const seen = new Set<string>();
      const list: string[] = [];
      for (const item of raw) {
        if (typeof item !== "string") err(`${label}地址无效。`);
        const trimmed = item.trim();
        if (!P.isKuloUploadedAvatarUrl(trimmed)) err(`${label}必须是已上传的图片地址。`);
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        list.push(trimmed);
      }
      if (list.length > P.MAX_KULO_CUSTOM_AVATARS) err(`${label}最多保留 ${P.MAX_KULO_CUSTOM_AVATARS} 个。`);
      return list.length ? list : undefined;
    };
    const hasAvatar = Object.hasOwn(val, "avatar");
    const avatar = hasAvatar ? parseAvatarValue(val.avatar, "头像") : doc.presentation.avatar;
    const hasCustomAvatars = Object.hasOwn(val, "customAvatars");
    let customAvatars = hasCustomAvatars ? parseCustomAvatarList(val.customAvatars, "自定义头像") : doc.presentation.customAvatars;
    if (avatar && P.isKuloUploadedAvatarUrl(avatar) && !(customAvatars ?? []).includes(avatar) && !hasCustomAvatars) {
      customAvatars = [avatar, ...(customAvatars ?? [])].slice(0, P.MAX_KULO_CUSTOM_AVATARS);
    }
    const hasUserName = Object.hasOwn(val, "userName");
    let userName = doc.presentation.userName;
    if (hasUserName) {
      if (val.userName === undefined || val.userName === null || val.userName === "") userName = undefined;
      else if (typeof val.userName !== "string") err("用户称呼格式无效。");
      else {
        const trimmed = val.userName.trim();
        if (!trimmed) userName = undefined;
        else if (trimmed.length > 80 || /[\r\n\0]/.test(trimmed)) err("用户称呼不能超过 80 个字符且不能包含换行。");
        else userName = trimmed;
      }
    }
    const hasUserAvatar = Object.hasOwn(val, "userAvatar");
    const userAvatar = hasUserAvatar ? parseAvatarValue(val.userAvatar, "用户头像") : doc.presentation.userAvatar;
    const hasUserCustomAvatars = Object.hasOwn(val, "userCustomAvatars");
    let userCustomAvatars = hasUserCustomAvatars
      ? parseCustomAvatarList(val.userCustomAvatars, "自定义用户头像")
      : doc.presentation.userCustomAvatars;
    if (userAvatar && P.isKuloUploadedAvatarUrl(userAvatar) && !(userCustomAvatars ?? []).includes(userAvatar) && !hasUserCustomAvatars) {
      userCustomAvatars = [userAvatar, ...(userCustomAvatars ?? [])].slice(0, P.MAX_KULO_CUSTOM_AVATARS);
    }
    const prevName = doc.presentation.agentName;
    const prevLang = doc.presentation.language;
    const prevWorkbench = doc.presentation.workbenchName;
    const prevUserName = doc.presentation.userName;
    const avatarChanged = avatar !== doc.presentation.avatar
      || JSON.stringify(customAvatars ?? []) !== JSON.stringify(doc.presentation.customAvatars ?? []);
    const userAvatarChanged = userAvatar !== doc.presentation.userAvatar
      || JSON.stringify(userCustomAvatars ?? []) !== JSON.stringify(doc.presentation.userCustomAvatars ?? []);
    const userNameChanged = userName !== prevUserName;
    doc.presentation = compact({
      agentName, workbenchName, language, avatar, customAvatars, userName, userAvatar, userCustomAvatars,
    });
    const baseSame = agentName === prevName && workbenchName === prevWorkbench && language === prevLang;
    summary = hasLang && language !== prevLang && agentName === prevName
      ? `更新界面语言为「${language === "en" ? "English" : "中文"}」`
      : baseSame && userNameChanged && !avatarChanged
        ? (userName ? `更新用户称呼为「${userName}」` : "清除用户称呼")
        : baseSame && userAvatarChanged && !avatarChanged
          ? "更新我的头像"
          : avatarChanged && baseSame
            ? "更新 Kulo 形象"
            : `更新智能体名称为「${agentName}」`;
  } else if (block === "executor") {
    const res = applyExecutorBlockUpdate(doc.executor, val);
    doc.executor = res.next;
    if (res.trustModeChanged) doc.executionTrustModeRevision = (doc.executionTrustModeRevision ?? 1) + 1;
    summary = res.summary;
  } else if (block === "roles") summary = SR.applyRolesBlockUpdate(doc, val, opts);
  else if (block === "model") summary = updateModelBlock(doc, val);
  else if (block === "identity") {
    const dir = String(val.directory ?? "").trim();
    if (dir && (!path.isAbsolute(dir) || dir.includes("\0"))) err("身份自定义目录必须为绝对路径（留空则使用默认目录）。");
    if (dir !== doc.identity.directory) { doc.identity.directory = dir; doc.identity.directoryRevision += 1; }
    summary = dir ? "切换自定义身份目录" : "恢复默认身份目录";
  }
  doc.globalRevision += 1;
  doc.revisions[block] += 1;
  rememberSnapshot(doc, { revision: doc.globalRevision, block, summary, savedAt: Date.now(), previousState: prevSnapshot });
  return summary;
}

export function rollbackSettingsToSnapshot(
  doc: KuloDurableSettings, targetRev: number, expectedGlobalRev: number,
  opts?: { allowTrustModeChange?: boolean },
): string {
  if (doc.globalRevision !== expectedGlobalRev) err("配置在撤销前已发生变动，请刷新后重试。", 409);
  const snap = doc.snapshots.find((s) => s.revision === targetRev);
  if (!snap) err(`未找到版本 v${targetRev} 的历史快照。`);
  const rolled = resolveRollbackExecutorConfig(PC.clonePlain(snap.previousState.executor), doc.executor);
  if (opts?.allowTrustModeChange === false && rolled.trustModeChanged) err("仅主人设备控制台可执行变更执行权限的历史回滚。", 403);
  const prevSnapshot = captureState(doc);
  doc.presentation = PC.clonePlain(snap.previousState.presentation);
  doc.executor = rolled.next;
  if (rolled.trustModeChanged) doc.executionTrustModeRevision = (doc.executionTrustModeRevision ?? 1) + 1;
  doc.roles = PC.clonePlain(snap.previousState.roles);
  doc.externalClients = snap.previousState.externalClients ? PC.clonePlain(snap.previousState.externalClients) : undefined;
  // Undo may restore configuration, but never a prior account's authority.
  for (const c of Object.values(doc.externalClients ?? {})) {
    const current = prevSnapshot.externalClients?.[c.id];
    if (c.kind !== "codex" || (!c.accountRef && !current?.accountRef)) continue;
    if (!current || !sameClientBinding(current, c) || current.accountRef !== c.accountRef
      || c.verifiedAt !== current.verifiedAt || c.version !== current.version) invalidateClientVerification(c, doc.roles);
  }
  doc.model = normalizeModelConfig(PC.clonePlain(snap.previousState.model));
  const nextDir = snap.previousState.identityDirectory ?? "";
  if (doc.identity.directory !== nextDir) { doc.identity.directory = nextDir; doc.identity.directoryRevision += 1; }
  doc.globalRevision += 1;
  for (const k of Object.keys(doc.revisions) as P.SettingsBlockName[]) doc.revisions[k] += 1;
  const summary = `撤销配置变更至 v${targetRev} 之前的状态`;
  rememberSnapshot(doc, { revision: doc.globalRevision, block: snap.block, summary, savedAt: Date.now(), previousState: prevSnapshot });
  return summary;
}
