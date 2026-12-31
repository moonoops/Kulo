import { createHash } from "node:crypto";
import {
  getSupportedThinkingLevels,
  type Api, type AuthPrompt, type Credential, type Model, type Models,
  type Provider, type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { extractOAuthAccountLabelFromCredential } from "./oauth-account-identity.js";
import { oauthAccountBase } from "./subscription-accounts.js";
import * as P from "@kulo/protocol";
import { DEFAULT_MAX_TOKENS, effectiveContextWindow, tokenLimit, type KuloModelConfig } from "./config.js";
import { compact, isRecord } from "./core/validation.js";
import { isLoopbackBaseUrl } from "./local-model-endpoint.js";

export class SettingsUpdateError extends Error {
  constructor(readonly status: 400 | 403 | 409, message: string) { super(message); this.name = "SettingsUpdateError"; }
}
export function settingsErr(message: string, status: 400 | 403 | 409 = 400): never {
  throw new SettingsUpdateError(status, message);
}
export function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
}

export const clonePlain = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
export function stableJson(value: unknown): string {
  const norm = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(norm) : isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v;
  return JSON.stringify(norm(value));
}
export const sha256Json = (v: unknown): string => createHash("sha256").update(stableJson(v)).digest("hex");
export const isSafeConfigId = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$/.test(v) && !["constructor", "prototype", "__proto__"].includes(v);

export const KULO_PROVIDER_ID = "openai";
export const KULO_GATEWAY_PROVIDER_ID = "kulo-gateway";
export const VALID_MODALITIES = new Set<string>(["text", "image", "audio", "video", "pdf"]);
export const THINKING_MAP_KEYS: readonly P.BuiltinThinkingEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const GOOGLE_APIS = new Set<string>(["google-generative-ai", "google-vertex"]);
export const GOOGLE_VALID_WIRE_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh"]);
export const EFFORT_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
export const MODEL_PATCH_FIELDS = new Set([
  "name", "purpose", "protocolAdapter", "voices", "imageProfile", "imageDefaults", "customImageAdapter",
  "outputModalities", "contextWindow", "maxTokens", "reasoning", "thinkingEnabled", "vision",
  "modalities", "thinkingLevelMap", "thinkingLevels", "nativeTools",
]);
export const MODEL_CONFIG_FIELDS = new Set(["id", "maxInputTokens", ...MODEL_PATCH_FIELDS]);

export function parseStrictHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && !u.search && !u.hash ? u : null;
  } catch { return null; }
}
export function parseLoopbackHttpRoot(raw: string): URL | null {
  const u = parseStrictHttpUrl(raw);
  return u && u.protocol === "http:" && u.pathname === "/" && (u.hostname === "127.0.0.1" || u.hostname === "[::1]") ? u : null;
}
export function checkAcpArgs(raw: unknown, kind: P.ExternalAgentKind, onErr: (code: string, msg: string) => never): string[] | undefined {
  if (kind !== "acp") onErr("invalid_agent_configuration_field", "仅自定义 ACP 客户端支持配置启动参数。");
  const v = P.validateCustomAcpArgs(raw);
  if (!v.ok) onErr("invalid_agent_configuration", v.error);
  return v.value.length > 0 ? v.value : undefined;
}
export function checkGrokCdpUrl(raw: string, kind: P.ExternalAgentKind, onErr: (code: string, msg: string) => never): string {
  try { new URL(raw); } catch { onErr("invalid_agent_debug_endpoint", "请输入已存在的本机调试地址。"); }
  const root = kind === "grok-bot" ? parseLoopbackHttpRoot(raw) : null;
  if (!root) onErr("invalid_agent_debug_endpoint", "实验调试只允许无凭据的本机 HTTP loopback 根地址（127.0.0.1 或 [::1]）。");
  return root.href;
}
export function checkPublicText(v: unknown, limit: number, multi = false, allowEmpty = false): string | null {
  const bad = multi ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (typeof v !== "string" || v.length > limit || bad.test(v)) return null;
  const trimmed = v.trim();
  return !allowEmpty && !trimmed ? null : trimmed;
}
export function hasRedactedSecret(value: unknown, redact?: (t: string) => string): boolean {
  const t = JSON.stringify(value);
  return P.redactSensitiveText(redact?.(t) ?? t) !== t;
}

export function checkCustomModelConstraints(
  raw: Record<string, unknown>, api: P.CustomProviderApi | undefined,
  onErr: (code: string, msg: string) => never, rejectGoogleSearch = false,
) {
  if (raw.purpose !== undefined && !(P.MODEL_PURPOSES as readonly unknown[]).includes(raw.purpose)) onErr("invalid_model_purpose", "模型类型无效。");
  if (raw.protocolAdapter !== undefined && !(P.MODEL_PROTOCOL_ADAPTERS as readonly unknown[]).includes(raw.protocolAdapter)) {
    onErr("invalid_model_protocol_adapter", "模型接口协议无效。");
  }
  if (raw.voices !== undefined && (!Array.isArray(raw.voices) || raw.voices.length > 64 || raw.voices.some((i) => typeof i !== "string" || !VOICE_ID_RE.test(i.trim())))) {
    onErr("invalid_model_voices", "模型音色列表无效。");
  }
  if (raw.thinkingEnabled !== undefined && typeof raw.thinkingEnabled !== "boolean") {
    onErr("invalid_model_configuration", "思考强度开关必须为布尔值。");
  }
  if (raw.nativeTools !== undefined && (
    !isRecord(raw.nativeTools) || Object.entries(raw.nativeTools).some(([k, v]) => k !== "webSearch" || typeof v !== "boolean")
  )) {
    onErr("invalid_model_native_tools", "原生工具设置无效。");
  }
  const isChat = P.isConversationModel(raw as unknown as P.CustomModelConfig);
  if (raw.maxInputTokens !== undefined && (!isChat || !tokenLimit(raw.maxInputTokens))) {
    onErr("invalid_model_capacity", "对话模型输入上限必须为 1 到 10000000 之间的整数。");
  }
  if (rejectGoogleSearch && isChat && (raw.nativeTools as { webSearch?: boolean } | undefined)?.webSearch === true && api && GOOGLE_APIS.has(api)) {
    onErr("invalid_model_native_tools", "Google API 不支持将原生联网搜索与智能体函数工具同时使用，请保持关闭。");
  }
  return isChat;
}

export function providerAuthHeaders(
  api: P.CustomProviderApi, apiKey?: string, opts: { bearerFallback?: boolean; azureDual?: boolean } = {},
): Record<string, string> {
  const h: Record<string, string> = api === "anthropic-messages" ? { "anthropic-version": "2023-06-01" } : {};
  if (!apiKey) return h;
  if (api === "anthropic-messages" && !opts.bearerFallback) h["x-api-key"] = apiKey;
  else if (GOOGLE_APIS.has(api)) h["x-goog-api-key"] = apiKey;
  else if (api === "azure-openai-responses") { h["api-key"] = apiKey; if (opts.azureDual) h.Authorization = `Bearer ${apiKey}`; }
  else h.Authorization = `Bearer ${apiKey}`;
  return h;
}

export function providerModelsUrl(api: P.CustomProviderApi, baseUrl: string): string {
  if (api === "anthropic-messages" || api === "mistral-conversations") return `${baseUrl.replace(/\/v1$/, "")}/v1/models`;
  if (api === "azure-openai-responses") return `${baseUrl.replace(/\/openai\/v1$/, "")}/openai/v1/models`;
  if (api === "google-vertex") return `${baseUrl.replace(/\/v\d+(?:beta\d*)?(?:\/projects\/[^/]+\/locations\/[^/]+)?$/, "")}/v1beta1/publishers/google/models`;
  return `${baseUrl}/models`;
}

export function sanitizeModalitiesList(raw: unknown, opts?: { mapFileToPdf?: boolean }): P.ModelModality[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: P.ModelModality[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const norm = v.trim().toLowerCase();
    const mapped = opts?.mapFileToPdf && (norm === "file" || norm === "document") ? "pdf" : norm;
    if (VALID_MODALITIES.has(mapped) && !out.includes(mapped as P.ModelModality)) out.push(mapped as P.ModelModality);
  }
  return out.length ? out : undefined;
}
export const getOriginSafe = (u: string): string | null => { try { return new URL(u).origin; } catch { return null; } };
export const isSameOrigin = (a: string, b: string): boolean => { const oa = getOriginSafe(a); return oa !== null && oa === getOriginSafe(b); };

export function allowedThinkingWireValuesForApi(api?: P.CustomProviderApi): readonly string[] | undefined {
  if (api && GOOGLE_APIS.has(api)) return ["off", "minimal", "low", "medium", "high", "xhigh"];
  return api === "anthropic-messages" || api === "bedrock-converse-stream" ? [...THINKING_MAP_KEYS] : undefined;
}

export function sanitizeThinkingLevelMapForApi(map: P.ThinkingLevelMapConfig | undefined, api: P.CustomProviderApi | string): ThinkingLevelMap | undefined {
  if (!isRecord(map)) return undefined;
  const out: ThinkingLevelMap = {};
  for (const key of THINKING_MAP_KEYS) {
    if (!Object.hasOwn(map, key)) continue;
    const raw = map[key];
    if (raw === null) out[key] = null;
    else if (typeof raw === "string" && raw.trim()) {
      const wire = raw.trim().toLowerCase();
      out[key] = GOOGLE_APIS.has(api) && !GOOGLE_VALID_WIRE_LEVELS.has(wire) ? "high" : wire;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

export function openAIResponsesCompat(): NonNullable<Model<"openai-responses">["compat"]> {
  // Pi sends strict:false for ordinary functions only when this field is supported.
  // Responses can otherwise normalize optional arguments into required ones.
  return { supportsDeveloperRole: false, supportsStrictMode: true };
}

export const QWEN_CHAT_TEMPLATE_THINKING_RE = /(?:^|[/._-])qwen[34](?:\.\d+)?(?:[._:-]|$)/i;

/** Keep the user's selected window and the route's input ceiling separate. */
export function resolveModelLimits(
  configured: Pick<P.CustomModelConfig, "contextWindow" | "maxTokens" | "maxInputTokens">,
  reported?: { contextWindow?: number; maxTokens?: number; maxInputTokens?: number },
) {
  const input = tokenLimit(reported?.maxInputTokens) ?? tokenLimit(configured.maxInputTokens) ?? tokenLimit(reported?.contextWindow);
  const maxInputTokens = input && Math.min(input, tokenLimit(reported?.contextWindow) ?? input);
  const output = tokenLimit(reported?.maxTokens) ?? tokenLimit(configured.maxTokens);
  return compact({
    contextWindow: tokenLimit(configured.contextWindow) ?? maxInputTokens,
    maxInputTokens, maxTokens: output && Math.min(output, tokenLimit(configured.maxTokens) ?? output),
  });
}

export function createCustomModelEntry(
  providerId: string, baseUrl: string, api: P.CustomProviderApi, model: P.CustomModelConfig, fallbackContextWindow: number,
): Model<Api> & { maxInputTokens?: number } {
  const reasoning = model.reasoning ?? true;
  const hasImage = model.modalities ? model.modalities.includes("image") : model.vision !== false;
  const base = compact({
    id: model.id, name: model.name?.trim() || model.id, provider: providerId, baseUrl, reasoning,
    thinkingLevelMap: sanitizeThinkingLevelMapForApi(model.thinkingLevelMap, api),
    input: (hasImage ? ["text", "image"] : ["text"]) as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: effectiveContextWindow(model, fallbackContextWindow), maxInputTokens: tokenLimit(model.maxInputTokens),
    maxTokens: model.maxTokens ?? DEFAULT_MAX_TOKENS,
  });
  if (api === "openai-completions") {
    const useQwenTemplate = reasoning && isLoopbackBaseUrl(baseUrl) && QWEN_CHAT_TEMPLATE_THINKING_RE.test(model.id);
    return {
      ...base,
      api,
      compat: {
        supportsDeveloperRole: false,
        supportsStore: false,
        maxTokensField: "max_tokens",
        supportsReasoningEffort: reasoning,
        ...(useQwenTemplate ? { thinkingFormat: "qwen-chat-template" as const } : {}),
      },
    };
  }
  return api === "openai-responses" ? { ...base, api, compat: openAIResponsesCompat() } : { ...base, api };
}

export interface MainstreamProviderPreset {
  id: string; name: string; api: P.CustomProviderApi; supportedApis?: readonly P.CustomProviderApi[]; baseUrl: string; builtinId?: string;
}

const CURATED_PRESETS: ReadonlyArray<readonly [string, string, P.CustomProviderApi?, string?, boolean?]> = [
  ["openai", "OpenAI / Codex"], ["google", "Gemini · AI Studio"],
  ["google-vertex", "Google Vertex AI", undefined, "https://aiplatform.googleapis.com"],
  ["anthropic", "Claude"], ["deepseek", "DeepSeek"], ["openrouter", "OpenRouter", "openai-completions"],
  ["xai", "xAI Grok"], ["moonshotai-cn", "Kimi"], ["minimax-cn", "MiniMax · 国内"], ["minimax", "MiniMax · 国际"],
  ["zai-coding-cn", "智谱 GLM"], ["qwen-token-plan-cn", "通义千问"], ["groq", "Groq"], ["mistral", "Mistral"],
  ["fish-audio", "Fish Audio", "openai-completions", "https://api.fish.audio/v1", true],
  ["modelbest-cn", "ModelBest · 国内", "openai-completions", "https://api.modelbest.cn/v1", true],
  ["modelbest", "ModelBest · 国际", "openai-completions", "https://api.modelbest.ai/v1", true],
];

const BUILTIN_PROVIDERS = new Map(builtinProviders().map((p) => [p.id, p]));
export const isReservedBuiltinProviderId = (id: string): boolean => BUILTIN_PROVIDERS.has(id);

export const MAINSTREAM_PROVIDER_PRESETS: readonly MainstreamProviderPreset[] = (() => {
  const validApis = new Set<string>(P.CUSTOM_PROVIDER_APIS);
  return CURATED_PRESETS.map(([id, name, fbApi, fbUrl, standalone]) => {
    if (standalone) return { id, name, api: fbApi ?? "openai-completions", baseUrl: fbUrl ?? "" };
    const b = BUILTIN_PROVIDERS.get(id);
    if (!b) throw new Error(`Missing @earendil-works/pi-ai builtin provider '${id}'`);
    const apis = [...new Set(b.getModels().map((m) => m.api).filter((a): a is P.CustomProviderApi => validApis.has(a)))];
    return compact({
      id, name, api: (apis.length === 1 ? apis[0] : fbApi ?? apis[0]) ?? "openai-completions",
      supportedApis: apis.length > 1 ? apis : undefined, baseUrl: b.baseUrl ?? fbUrl ?? "", builtinId: id,
    });
  });
})();

export const PRESET_BY_ID = new Map<string, MainstreamProviderPreset>(MAINSTREAM_PROVIDER_PRESETS.map((p) => [p.id, p]));

type ModelConfigSlice = Pick<
  KuloModelConfig | P.ModelGatewayConfig,
  "baseUrl" | "apiMode" | "vertexProject" | "vertexLocation" | "defaultProvider" | "defaultModel"
  | "customProviders" | "subscriptionModels" | "gatewayName" | "gatewayModels" | "gatewayDisabled"
>;

interface ProviderConnection {
  kind: "gateway" | "custom" | "subscription"; providerId: string; name: string; api: P.CustomProviderApi;
  baseUrl: string; preset?: string; authMode?: "api-key" | "none"; vertexProject?: string; vertexLocation?: string;
  models: P.CustomModelConfig[]; settingsKey: "gatewayModels" | "customProviders" | "subscriptionModels";
}

export const effectiveDefaultProvider = (c: Pick<ModelConfigSlice, "defaultProvider" | "gatewayDisabled"> | null | undefined): string =>
  c?.defaultProvider?.trim() || (!c?.gatewayDisabled ? KULO_GATEWAY_PROVIDER_ID : "");
export const subscriptionModelsFor = (subs: Record<string, P.CustomModelConfig[]> | undefined, id: string) =>
  subs && Object.hasOwn(subs, id) ? subs[id] : undefined;

export function findProviderConnection(
  config: Partial<ModelConfigSlice>, providerId: string, catalog?: readonly P.ProviderCatalogItem[],
  opts: { allowDisabledGateway?: boolean; allowEmptySubscription?: boolean } = {},
): ProviderConnection | undefined {
  if (providerId === KULO_GATEWAY_PROVIDER_ID) {
    if (config.gatewayDisabled && !opts.allowDisabledGateway) return undefined;
    return compact({
      kind: "gateway" as const, providerId, name: config.gatewayName?.trim() || "默认兼容网关",
      api: config.apiMode ?? "openai-completions", baseUrl: config.baseUrl ?? "",
      vertexProject: config.vertexProject, vertexLocation: config.vertexLocation,
      models: config.gatewayModels ?? [], settingsKey: "gatewayModels" as const,
    });
  }
  const cp = !BUILTIN_PROVIDERS.has(providerId) && !oauthAccountBase(providerId)
    ? config.customProviders?.find((e) => e.id === providerId) : undefined;
  if (cp) {
    return compact({
      kind: "custom" as const, providerId: cp.id, name: cp.name, api: cp.api, baseUrl: cp.baseUrl,
      preset: cp.preset, authMode: cp.authMode, vertexProject: cp.vertexProject, vertexLocation: cp.vertexLocation,
      models: cp.models, settingsKey: "customProviders" as const,
    });
  }
  const subModels = subscriptionModelsFor(config.subscriptionModels, providerId);
  const sub = catalog?.find((e) => e.id === providerId);
  if (!subModels && !(opts.allowEmptySubscription && sub)) return undefined;
  return {
    kind: "subscription", providerId, name: sub?.name ?? providerId,
    api: (sub?.models[0]?.api ?? "openai-responses") as P.CustomProviderApi,
    preset: oauthAccountBase(providerId) ?? providerId, baseUrl: sub?.baseUrl ?? "", models: subModels ?? [], settingsKey: "subscriptionModels",
  };
}

export function listConfiguredProviderConnections(
  config: ModelConfigSlice, catalog?: readonly P.ProviderCatalogItem[], opts: { includeEmptyGateway?: boolean } = {},
): ProviderConnection[] {
  const ids = [
    ...(config.customProviders ?? []).filter((cp) => !BUILTIN_PROVIDERS.has(cp.id) && !oauthAccountBase(cp.id) && cp.id !== KULO_GATEWAY_PROVIDER_ID).map((cp) => cp.id),
    ...(!config.gatewayDisabled && (opts.includeEmptyGateway || (config.gatewayModels?.length ?? 0) > 0) ? [KULO_GATEWAY_PROVIDER_ID] : []),
    ...Object.entries(config.subscriptionModels ?? {}).filter(([, m]) => m.length > 0).map(([pid]) => pid),
  ];
  return ids.map((id) => findProviderConnection(config, id, catalog)).filter((c): c is ProviderConnection => Boolean(c));
}

export function findConfiguredModel(
  config: Partial<ModelConfigSlice>, provider: string | undefined, modelId: string,
): P.CustomModelConfig | undefined {
  const pid = provider || effectiveDefaultProvider(config);
  return pid ? findProviderConnection(config, pid)?.models.find((m) => m.id === modelId) : undefined;
}

export function collectConfiguredModelIds(
  config: Partial<ModelConfigSlice> | null | undefined,
  roles: Readonly<Record<string, P.RolePreset>>, providerId: string, baseModels?: readonly P.CustomModelConfig[],
): Set<string> {
  const list = baseModels ?? (config ? findProviderConnection(config, providerId, undefined, { allowDisabledGateway: true })?.models : undefined);
  const ids = new Set<string>(list?.map((m) => m.id) ?? []);
  const fb = config?.gatewayDisabled ? "" : KULO_GATEWAY_PROVIDER_ID;
  if ((config?.defaultProvider?.trim() || fb) === providerId && config?.defaultModel?.trim()) ids.add(config.defaultModel.trim());
  for (const r of Object.values(roles)) if (!r.external && (r.provider?.trim() || fb) === providerId && r.modelId?.trim()) ids.add(r.modelId.trim());
  return ids;
}

const prefixLen = (a: string, b: string) => { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; };

export function subscriptionModelTemplate(providerId: string, id: string, models: readonly Model<Api>[]): Model<Api> {
  if (P.isImageGenerationModel({ id })) throw new Error(`模型「${id}」是图像生成模型，请在工具技能的图像能力中配置。`);
  const exact = models.find((m) => m.id === id);
  if (exact) return exact;
  if ((oauthAccountBase(providerId) ?? providerId) === "openrouter") {
    const compatible = models.find(m => m.api === "openai-completions");
    if (compatible) return compatible;
  }
  if (models.length && new Set(models.map((m) => m.api)).size === 1) return models[0]!;
  const family = id.split(/[/-]/, 1)[0];
  const matching = models.filter((m) => m.id.split(/[/-]/, 1)[0] === family);
  const bestLen = Math.max(0, ...matching.map((m) => prefixLen(m.id, id)));
  const best = matching.filter((m) => prefixLen(m.id, id) === bestLen);
  if (best.length && new Set(best.map((m) => m.api)).size === 1) return best[0]!;
  throw new Error(`无法确定订阅 ${providerId} 中模型 ${id} 的协议，请使用该订阅已支持的模型系列。`);
}

export function validateSubscriptionModelTemplates(subscriptions: Record<string, P.CustomModelConfig[]> | undefined): void {
  if (!subscriptions) return;
  const providers = new Map(builtinProviders().filter((p) => p.auth.oauth).map((p) => [p.id, p]));
  for (const [pid, models] of Object.entries(subscriptions)) {
    const p = providers.get(oauthAccountBase(pid) ?? pid);
    if (!p) throw new Error(`供应商 ${pid} 不支持订阅模型配置。`);
    for (const m of models.filter(P.isConversationModel)) subscriptionModelTemplate(pid, m.id, p.getModels());
  }
}

const matchRule = (text: string, rules: ReadonlyArray<readonly [RegExp, string]>) => rules.find(([re]) => re.test(text))?.[1];
const hasCjk = (t: string) => /[\u4e00-\u9fa5]/.test(t);

export const localizeOAuthInfo = (raw: string): string => {
  const t = raw.trim();
  return matchRule(t, [
    [/gcloud auth application-default login/i, "请先执行 gcloud auth application-default login，再填写项目 ID 与区域。"],
    [/Provide a service account credentials file/i, "请填写服务账号凭据文件路径、项目 ID 与区域。"],
  ]) ?? t;
};

export function localizeOAuthProgress(raw: string): string {
  const t = raw.trim();
  if (!t) return "等待授权…";
  return matchRule(t, [
    [/^Listening for .*OAuth callback/i, "等待浏览器完成授权…"],
    [/^Exchanging authorization code/i, "正在获取访问凭据…"],
    [/^Enabling models/i, "正在同步可用模型…"],
    [/^Enabling .*API access/i, "正在开通接口权限…"],
  ]) ?? (hasCjk(t) ? t : "正在处理授权…");
}

export function localizeOAuthError(raw: string): string {
  const t = raw.trim();
  if (!t) return "授权登录失败";
  return matchRule(t, [
    [/^(Login cancelled|OAuth login cancelled|Prompt cancelled)$/i, "已取消登录"],
    [/state mismatch/i, "授权状态校验不匹配，请重新发起登录"],
    [/Missing authorization code/i, "未检测到有效授权码"],
    [/Invalid GitHub Enterprise URL/i, "GitHub 企业域名格式无效"],
    [/sign-in timed out|timed out/i, "授权等待超时，请重试"],
    [/device authorization expired|expired_token/i, "设备码已过期，请重新获取"],
    [/login was denied|access_denied/i, "授权请求已被拒绝"],
    [/authorization failed/i, "浏览器授权未通过，请重试"],
    [/Token exchange request failed|Token exchange returned invalid JSON/i, "获取访问令牌失败，请检查网络或回调链接"],
    [/OAuth callback did not complete|OAuth callback server closed/i, "未完成浏览器授权回调"],
    [/did not bind to TCP|EADDRINUSE/i, "本地回调端口被占用，请粘贴回调链接完成验证"],
  ]) ?? (hasCjk(t) ? t : `授权失败：${t}`);
}

export function localizeOAuthPrompt(prompt: AuthPrompt, promptId: string): P.OAuthPromptView {
  if (prompt.type === "select") {
    const labelOf = (id: string, label: string) => matchRule(`${id}\n${label}`, [
      [/browser/i, "浏览器授权"], [/device/i, "设备码授权"], [/copy/i, "粘贴授权码"],
      [/^(?:api-key\n)|API key/i, "API 密钥"], [/^(?:adc\n)|Application Default Credentials/i, "默认应用凭据"],
      [/^(?:service-account\n)|Service account/i, "服务账号密钥文件"],
    ]) ?? (label.replace(/\s*\([^)]*\)\s*/g, "").trim() || label);
    return {
      id: promptId, type: "select",
      message: /login method|Sign in to|authentication method/i.test(prompt.message) ? "授权方式" : prompt.message,
      options: prompt.options.map((o) => ({ id: o.id, label: labelOf(o.id, o.label) })),
    };
  }
  let message = prompt.message.trim();
  let placeholder = "placeholder" in prompt && prompt.placeholder ? prompt.placeholder : undefined;
  if (prompt.type === "manual_code") {
    message = matchRule(message, [
      [/Paste the code .* shows/i, "授权码"], [/authorization code\s*\/\s*redirect URL/i, "授权码或回调链接"], [/redirect URL/i, "回调链接"],
    ]) ?? (hasCjk(message) ? message : "授权码或回调链接");
  } else if (/GitHub Enterprise URL\/domain/i.test(message)) { message = "企业域名"; placeholder = "留空默认使用 github.com"; }
  else {
    message = matchRule(message, [
      [/Google Cloud API key/i, "API 密钥"], [/Google Cloud project ID/i, "项目 ID"],
      [/Google Cloud location/i, "区域"], [/service account credentials file path/i, "凭据文件路径"],
    ]) ?? message;
  }
  return compact({ id: promptId, type: prompt.type, message, placeholder });
}

const commonModelFields = (cfg: P.CustomModelConfig | undefined, modalities: P.ModelModality[], imgProfile = cfg?.imageProfile, imgDefaults = cfg?.imageDefaults) => ({
  imageProfile: imgProfile ? clonePlain(imgProfile) : undefined,
  imageDefaults: imgDefaults ? clonePlain(imgDefaults) : undefined,
  customImageAdapter: cfg?.customImageAdapter ? clonePlain(cfg.customImageAdapter) : undefined,
  vision: modalities.includes("image"), modalities,
});

export function toProviderModelItem(
  m: Model<Api> & { maxInputTokens?: number }, customCfg?: P.CustomModelConfig, preset?: string,
  lookupMetadata?: (modelId: string, hints?: { preset?: string; api?: P.CustomProviderApi }) => { inputModalities?: P.ModelModality[] } | undefined,
): P.ProviderModelItem {
  const regModalities = !customCfg?.modalities?.length
    ? lookupMetadata?.(m.id, compact({ preset: preset ?? m.provider, api: m.api as P.CustomProviderApi }))?.inputModalities
    : undefined;
  const modalities: P.ModelModality[] = customCfg?.modalities?.length
    ? [...customCfg.modalities]
    : regModalities?.length ? [...regModalities]
    : Array.isArray(m.input) && m.input.includes("image") ? ["text", "image"] : ["text"];
  const supportedThinkingLevels: P.ThinkingEffort[] = !m.reasoning || customCfg?.thinkingEnabled === false
    ? ["off"] : customCfg?.thinkingLevels?.map((o) => o.id) ?? getSupportedThinkingLevels(m);
  const inferred = P.inferModelPurpose(customCfg ?? m);
  const purpose = customCfg?.purpose ?? (inferred !== "chat" ? inferred : undefined);
  const protocolAdapter = customCfg?.protocolAdapter ?? (purpose && purpose !== "chat" ? P.defaultProtocolAdapterForModel(purpose, m.id, m.api, preset) : undefined);
  const defVoices = protocolAdapter ? P.defaultVoicesForAdapter(protocolAdapter, m.id) : [];
  const voices = purpose === "live" && P.isAdaptedLiveModel(protocolAdapter, m.id)
    ? [...new Set([...defVoices, ...(customCfg?.voices ?? [])])]
    : customCfg?.voices?.length ? [...customCfg.voices] : defVoices;
  return compact({
    id: m.id, purpose, protocolAdapter, voices: voices?.length ? voices : undefined,
    ...commonModelFields(customCfg, modalities),
    outputModalities: customCfg?.outputModalities ? [...customCfg.outputModalities] : undefined,
    name: customCfg?.name?.trim() || m.name || m.id, api: m.api, reasoning: Boolean(m.reasoning),
    thinkingEnabled: customCfg?.thinkingEnabled, contextWindow: m.contextWindow, maxTokens: m.maxTokens, supportedThinkingLevels,
    maxInputTokens: tokenLimit(m.maxInputTokens) ?? customCfg?.maxInputTokens,
    thinkingLevelMap: (m.thinkingLevelMap as P.ThinkingLevelMapConfig | undefined) ?? sanitizeThinkingLevelMapForApi(customCfg?.thinkingLevelMap, m.api),
    thinkingLevels: customCfg?.thinkingLevels?.map((o) => ({ ...o })),
    nativeTools: customCfg?.nativeTools ? { ...customCfg.nativeTools } : undefined,
  });
}

export function nonChatConfigToProviderModelItem(cfg: P.CustomModelConfig, providerApi?: P.CustomProviderApi, preset?: string): P.ProviderModelItem {
  const purpose = P.inferModelPurpose(cfg);
  const raw = cfg.protocolAdapter ?? P.defaultProtocolAdapterForModel(purpose, cfg.id, providerApi, preset);
  const protocolAdapter = purpose === "image" && providerApi === "google-vertex" && raw === "gemini-image" ? "vertex-image"
    : purpose === "live" && providerApi === "google-vertex" && raw === "gemini-live" ? "vertex-live"
    : raw;
  const defVoices = P.defaultVoicesForAdapter(protocolAdapter, cfg.id);
  const liveMergedVoices = purpose === "live" && P.isAdaptedLiveModel(protocolAdapter, cfg.id)
    ? [...new Set([...defVoices, ...(cfg.voices ?? [])])]
    : cfg.voices?.length ? [...cfg.voices] : defVoices;
  const imagePreset = purpose === "image" && ["openai-image", "gemini-image", "vertex-image"].includes(protocolAdapter ?? "")
    ? P.getImageModelPreset(protocolAdapter as "openai-image" | "gemini-image" | "vertex-image", cfg.id) : undefined;
  const modalities: P.ModelModality[] = cfg.modalities?.length ? [...cfg.modalities] : ["text"];
  return compact({
    id: cfg.id, purpose, protocolAdapter, voices: liveMergedVoices.length ? liveMergedVoices : undefined,
    ...commonModelFields(cfg, modalities, cfg.imageProfile ?? imagePreset?.profile, cfg.imageDefaults ?? imagePreset?.defaults),
    outputModalities: cfg.outputModalities ? [...cfg.outputModalities] : purpose === "image" ? (["image"] as P.ModelModality[]) : undefined,
    name: cfg.name?.trim() || imagePreset?.name || cfg.id, api: providerApi, reasoning: false, thinkingEnabled: false,
    contextWindow: cfg.contextWindow ?? 0, maxTokens: cfg.maxTokens ?? 0, supportedThinkingLevels: ["off"] as P.ThinkingEffort[],
  });
}

export function serializeProviderCatalogItem(
  p: Provider<Api>, models: Models,
  opts: {
    builtin: boolean; preset?: string; isGateway?: boolean; api?: P.CustomProviderApi;
    vertexProject?: string; vertexLocation?: string; customModels?: P.CustomModelConfig[];
    authenticated: boolean; authType?: "api_key" | "oauth"; authSource?: string; credential?: Credential;
    modelIds?: ReadonlySet<string>; configuredModelIds?: ReadonlySet<string>;
    supportsModelDiscovery?: boolean; modelCatalogSource?: P.ProviderCatalogItem["modelCatalogSource"];
    lookupMetadata?: (modelId: string, hints?: { preset?: string; api?: P.CustomProviderApi }) => { inputModalities?: P.ModelModality[] } | undefined;
  },
): P.ProviderCatalogItem {
  const customById = new Map((opts.customModels ?? []).map((cm) => [cm.id, cm]));
  const known = models.getModels(p.id);
  const chatItems = (p.filterModels?.(known, opts.credential) ?? known).map((m) => toProviderModelItem(m, customById.get(m.id), opts.preset, opts.lookupMetadata));
  const chatIds = new Set(chatItems.map((i) => i.id));
  const nonChatItems = opts.builtin ? [] : (opts.customModels ?? [])
    .filter((cm) => cm.id && !chatIds.has(cm.id) && !P.isConversationModel(cm))
    .map((cm) => nonChatConfigToProviderModelItem(cm, opts.api, opts.preset));
  const allItems = [...chatItems, ...nonChatItems];
  return compact({
    id: p.id, name: p.name || p.id, builtin: opts.builtin, preset: opts.preset,
    isGateway: opts.isGateway ? true : undefined, baseUrl: p.baseUrl || undefined, api: opts.api,
    vertexProject: opts.vertexProject, vertexLocation: opts.vertexLocation,
    supportsApiKey: Boolean(p.auth.apiKey), supportsOAuth: Boolean(p.auth.oauth),
    supportsModelDiscovery: opts.supportsModelDiscovery ?? Boolean(p.refreshModels),
    modelCatalogSource: opts.modelCatalogSource ?? (opts.builtin ? "preset" : "configured"),
    oauthProviderId: p.auth.oauth ? oauthAccountBase(p.id) : undefined,
    oauthName: p.auth.oauth?.name, oauthLoginLabel: p.auth.oauth?.loginLabel,
    oauthAccountLabel: opts.authType === "oauth" ? extractOAuthAccountLabelFromCredential(opts.credential) : undefined,
    authenticated: opts.authenticated, authType: opts.authType, authSource: opts.authSource,
    models: allItems.filter((m) => !opts.modelIds || opts.modelIds.has(m.id)),
    configuredModels: opts.configuredModelIds ? allItems.filter((m) => opts.configuredModelIds!.has(m.id)) : undefined,
  });
}
