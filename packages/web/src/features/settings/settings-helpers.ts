import type {
  BuiltinThinkingEffort, CustomModelConfig, CustomProviderApi, KuloSettingsView,
  LiveModelAdaptation, ModelModality, ModelProtocolAdapter, ModelPurpose, ProviderCatalogItem,
  ProviderModelItem, RoleThinkingEffort, ThinkingEffort, ThinkingLevelOption,
} from "@kulo/protocol";
import {
  defaultProtocolAdapterForModel, defaultVoicesForAdapter, getLiveModelAdaptation, inferModelPurpose, isConversationModel,
} from "@kulo/protocol";
import type { KuloIconName } from "../../kulo-icons";
import { getLanguage, translate, type KuloLanguage } from "../../kulo-i18n";
import { distinctLabels } from "./option-labels";

/** A delayed HTTP acknowledgement must not replace a newer settings broadcast. */
export function acceptSettingsSnapshot(current: KuloSettingsView | null, next: KuloSettingsView): KuloSettingsView {
  return !current || next.globalRevision >= current.globalRevision ? next : current;
}

export const SETTINGS_MODULES = [
  { id: "appearance", icon: "sliders" as KuloIconName, title: "通用", en: "General" },
  { id: "models", icon: "token" as KuloIconName, title: "模型", en: "Models" },
  { id: "workers", icon: "team" as KuloIconName, title: "智能体", en: "Agents" },
  { id: "capabilities", icon: "tools" as KuloIconName, title: "工具技能", en: "Tools & skills" },
  { id: "identity", icon: "memory" as KuloIconName, title: "记忆", en: "Memory" },
  { id: "connections", icon: "key" as KuloIconName, title: "连接与凭据", en: "Connections & credentials" },
  { id: "permissions", icon: "shield" as KuloIconName, title: "系统权限", en: "System permissions" },
  { id: "machines", icon: "devices" as KuloIconName, title: "设备互联", en: "Devices" },
  { id: "schedules", icon: "schedule" as KuloIconName, title: "定时任务", en: "Scheduled tasks" },
  { id: "archives", icon: "archive" as KuloIconName, title: "已归档会话", en: "Archived conversations" },
] as const;

export type SettingsModuleId = (typeof SETTINGS_MODULES)[number]["id"];

export function settingsModuleTitle(id: SettingsModuleId, language: KuloLanguage = getLanguage()): string {
  const mod = SETTINGS_MODULES.find((m) => m.id === id)!;
  return language === "en" ? mod.en : mod.title;
}

export const EFFORT_OPTIONS: Array<{ value: ThinkingEffort; label: string }> = [
  { value: "off", label: "关闭" }, { value: "minimal", label: "极低" }, { value: "low", label: "低" },
  { value: "medium", label: "中" }, { value: "high", label: "高" }, { value: "xhigh", label: "超高" }, { value: "max", label: "极限" },
];
const BUILTIN_LABEL_EN: Record<string, string> = {
  "关闭": "Off", "极低": "Minimal", "低": "Low", "中": "Medium", "高": "High",
  "超高": "Extra high", "极限": "Maximum", "自动": "Auto", "文本": "Text", "图片": "Image", "音频": "Audio", "视频": "Video",
};
/** Only use for labels from the built-in option lists, never user-authored labels. */
export function settingsBuiltinLabel(label: string): string {
  return translate(label, Object.hasOwn(BUILTIN_LABEL_EN, label) ? BUILTIN_LABEL_EN[label]! : label);
}
const DEFAULT_THINKING_IDS = ["off", "low", "medium", "high", "xhigh"] as const;
const LEGACY_THINKING_IDS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const WIRE_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
const GOOGLE_WIRE_EFFORTS = new Set<string>(["minimal", "low", "medium", "high", "xhigh"]);
const isGoogleApi = (api: CustomProviderApi) => api === "google-generative-ai" || api === "google-vertex";
export function defaultModelThinkingLevels(_api: CustomProviderApi): ThinkingLevelOption[] {
  return DEFAULT_THINKING_IDS.map((id) => ({ id, label: id, value: id }));
}
export function getModelThinkingLevels(
  model: Pick<CustomModelConfig, "thinkingLevels" | "thinkingLevelMap">, api: CustomProviderApi,
): ThinkingLevelOption[] {
  if (model.thinkingLevels) return model.thinkingLevels;
  const legacy = LEGACY_THINKING_IDS.flatMap((id) => {
    const wire = model.thinkingLevelMap?.[id];
    return typeof wire === "string" && wire.trim() ? [{ id, label: id, value: wire }] : [];
  });
  if (legacy.length > 0) {
    if (model.thinkingLevelMap?.off !== null && !legacy.some((lvl) => lvl.id === "off")) legacy.unshift({ id: "off", label: "off", value: "off" });
    return legacy;
  }
  return defaultModelThinkingLevels(api).filter((lvl) => model.thinkingLevelMap?.[lvl.id as BuiltinThinkingEffort] !== null);
}
export function modelEffortOptions(model: ProviderModelItem | undefined): Array<{ value: ThinkingEffort; label: string }> {
  if (model?.reasoning === false || model?.thinkingEnabled === false) return [{ value: "off", label: translate("关闭", "Off") }];
  if (model?.thinkingLevels?.length) return model.thinkingLevels.map((lvl) => ({ value: lvl.id, label: lvl.label }));
  return EFFORT_OPTIONS.filter((opt) => !model || (model.supportedThinkingLevels.includes(opt.value)
    && model.thinkingLevelMap?.[opt.value as BuiltinThinkingEffort] !== null))
    .map((opt) => ({ ...opt, label: settingsBuiltinLabel(opt.label) }));
}
export function clampModelEffort(effort: ThinkingEffort, model: ProviderModelItem): ThinkingEffort {
  const options = modelEffortOptions(model);
  if (options.some((opt) => opt.value === effort)) return effort;
  return options.find((opt) => opt.value === "medium")?.value ?? options[0]?.value ?? "off";
}
export function selectedDefaultProvider(model: KuloSettingsView["blocks"]["model"]["value"]): string {
  return model.defaultProvider ?? (model.defaultModel && !model.gatewayDisabled ? "kulo-gateway" : "");
}

const API_ROWS: ReadonlyArray<readonly [CustomProviderApi, string, string]> = [
  ["openai-completions", "OpenAI Completions", "OpenAI Chat"],
  ["openai-responses", "OpenAI Responses", "OpenAI Responses"],
  ["anthropic-messages", "Anthropic Messages", "Claude"],
  ["google-generative-ai", "Google Gemini API", "Gemini"],
  ["google-vertex", "Google Vertex AI", "Vertex AI"],
  ["mistral-conversations", "Mistral Conversations", "Mistral"],
  ["azure-openai-responses", "Azure OpenAI Responses", "Azure OpenAI"],
  ["openai-codex-responses", "OpenAI Codex Responses", "Codex Responses"],
  ["bedrock-converse-stream", "AWS Bedrock Converse", "Bedrock"],
  ["pi-messages", "Pi Messages", "Pi"],
];
export const CUSTOM_API_OPTIONS: Array<{ value: CustomProviderApi; label: string }> = API_ROWS.map(([value, label]) => ({ value, label }));
const SHORT_API_LABELS = Object.fromEntries(API_ROWS.map(([api, , short]) => [api, short]));

export interface MainstreamPresetMeta {
  id: string; name: string; api: CustomProviderApi; baseUrl: string; builtinId: string;
}

const PRESET_ROWS: ReadonlyArray<readonly [string, string, CustomProviderApi, string]> = [
  ["openai", "OpenAI / Codex", "openai-responses", "https://api.openai.com/v1"],
  ["google", "Gemini · AI Studio", "google-generative-ai", "https://generativelanguage.googleapis.com/v1beta"],
  ["google-vertex", "Google Vertex AI", "google-vertex", "https://aiplatform.googleapis.com"],
  ["anthropic", "Claude", "anthropic-messages", "https://api.anthropic.com"],
  ["deepseek", "DeepSeek", "openai-completions", "https://api.deepseek.com"],
  ["openrouter", "OpenRouter", "openai-completions", "https://openrouter.ai/api/v1"],
  ["xai", "xAI Grok", "openai-responses", "https://api.x.ai/v1"],
  ["moonshotai-cn", "Kimi", "openai-completions", "https://api.moonshot.cn/v1"],
  ["minimax-cn", "MiniMax · 国内", "anthropic-messages", "https://api.minimaxi.com/anthropic"],
  ["minimax", "MiniMax · 国际", "anthropic-messages", "https://api.minimax.io/anthropic"],
  ["zai-coding-cn", "智谱 GLM", "openai-completions", "https://open.bigmodel.cn/api/coding/paas/v4"],
  ["qwen-token-plan-cn", "通义千问", "openai-completions", "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1"],
  ["groq", "Groq", "openai-completions", "https://api.groq.com/openai/v1"],
  ["mistral", "Mistral", "mistral-conversations", "https://api.mistral.ai"],
  ["fish-audio", "Fish Audio", "openai-completions", "https://api.fish.audio/v1"],
  ["modelbest-cn", "ModelBest · 国内", "openai-completions", "https://api.modelbest.cn/v1"],
  ["modelbest", "ModelBest · 国际", "openai-completions", "https://api.modelbest.ai/v1"],
];

export const MAINSTREAM_PRESETS: readonly MainstreamPresetMeta[] = PRESET_ROWS.map(
  ([id, name, api, baseUrl]) => ({ id, name, api, baseUrl, builtinId: id }),
);

export const SUBSCRIPTION_PROVIDERS = [
  { id: "openai-codex", label: "OpenAI Codex" }, { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Claude Code" }, { id: "openrouter", label: "OpenRouter" },
  { id: "github-copilot", label: "GitHub Copilot" }, { id: "kimi-coding", label: "Kimi Code" },
  { id: "xai", label: "SuperGrok" }, { id: "meta", label: "Meta Muse" },
  { id: "radius", label: "Radius" },
] as const;

export function suggestConnectionName(base: string, names: readonly string[]) {
  const taken = new Set(names.map((name) => name.trim().toLowerCase()));
  let name = base, index = 1;
  while (taken.has(name.toLowerCase())) name = `${base} ${++index}`;
  return name;
}

export function subscriptionLabel(p: ProviderCatalogItem) {
  return p.name?.trim() || SUBSCRIPTION_PROVIDERS.find((s) => s.id === (p.oauthProviderId ?? p.id))?.label || p.id;
}

export function subscriptionSubtitle(p: ProviderCatalogItem, displayName = subscriptionLabel(p)): string {
  const vendorId = p.oauthProviderId ?? p.id;
  const vendorLabel = SUBSCRIPTION_PROVIDERS.find((s) => s.id === vendorId)?.label ?? vendorId;
  const account = p.oauthAccountLabel?.trim();
  if (!account) return vendorLabel;
  return displayName.trim().toLowerCase() === vendorLabel.trim().toLowerCase()
    ? account
    : `${vendorLabel} · ${account}`;
}

export const MODALITIES: Array<{ value: ModelModality; label: string }> = [
  { value: "text", label: "文本" }, { value: "image", label: "图片" },
  { value: "audio", label: "音频" }, { value: "video", label: "视频" }, { value: "pdf", label: "PDF" },
];
export function getModelModalities(
  model: Pick<CustomModelConfig, "modalities" | "vision">,
  catalog?: Pick<ProviderModelItem, "modalities" | "vision">,
): ModelModality[] {
  if (model.modalities) return model.modalities.length ? [...model.modalities] : ["text"];
  if (model.vision !== undefined) return model.vision ? ["text", "image"] : ["text"];
  if (catalog?.modalities?.length) return [...catalog.modalities];
  return catalog?.vision ? ["text", "image"] : ["text"];
}
export function shortApiLabel(api: CustomProviderApi | string, preset?: string): string {
  return preset === "fish-audio" ? "Fish Audio TTS" : (Object.hasOwn(SHORT_API_LABELS, api) ? SHORT_API_LABELS[api]! : api);
}
export function allowedWireEfforts(api: CustomProviderApi) {
  const list = isGoogleApi(api) ? WIRE_EFFORTS.filter((v) => GOOGLE_WIRE_EFFORTS.has(v)) : WIRE_EFFORTS;
  return list.map((value) => ({ value, label: value }));
}
export function normalizeWireForApi(wire: string, api: CustomProviderApi): string {
  const lower = wire.trim().toLowerCase();
  if (isGoogleApi(api) && !GOOGLE_WIRE_EFFORTS.has(lower)) return "high";
  return lower || "medium";
}
export interface ProviderModelGroup {
  providerId: string;
  label: string;
  accountLabel?: string;
  models: ProviderModelItem[];
}
export function isOfficialPresetOrigin(
  presetId: string | undefined, baseUrl: string | undefined,
  presets: readonly Pick<MainstreamPresetMeta, "id" | "baseUrl">[] = MAINSTREAM_PRESETS,
): boolean {
  const preset = presetId && baseUrl?.trim() ? presets.find((item) => item.id === presetId) : undefined;
  if (!preset || !baseUrl) return false;
  try { return new URL(baseUrl).origin === new URL(preset.baseUrl).origin; }
  catch { return false; }
}

export function toProviderModelItem(m: CustomModelConfig, fallbackWindow = 256_000, catalog?: ProviderModelItem): ProviderModelItem {
  const pick = <K extends keyof CustomModelConfig & keyof ProviderModelItem>(k: K) => m[k] ?? catalog?.[k];
  const inferred = inferModelPurpose({ ...catalog, ...m });
  const purpose = pick("purpose") ?? (inferred !== "chat" ? inferred : undefined);
  const nonChat = Boolean(purpose && purpose !== "chat");
  const reasoning = nonChat ? false : pick("reasoning") ?? true;
  const thinkingEnabled = nonChat ? false : pick("thinkingEnabled");
  const thinkingLevels = nonChat ? undefined : pick("thinkingLevels");
  const modalities = getModelModalities(m, catalog);
  const voices = pick("voices"), outputModalities = pick("outputModalities");
  const nativeTools = !nonChat ? pick("nativeTools") : undefined, thinkingLevelMap = !nonChat ? pick("thinkingLevelMap") : undefined;
  const protocolAdapter = pick("protocolAdapter"), imageProfile = pick("imageProfile");
  const imageDefaults = pick("imageDefaults"), customImageAdapter = pick("customImageAdapter");
  return {
    id: m.id, name: m.name || catalog?.name || m.id, reasoning, vision: modalities.includes("image"), modalities,
    contextWindow: pick("contextWindow") ?? (nonChat ? 0 : fallbackWindow),
    ...(!nonChat && pick("maxInputTokens") !== undefined && { maxInputTokens: pick("maxInputTokens") }),
    maxTokens: pick("maxTokens") ?? (nonChat ? 0 : 64_000),
    supportedThinkingLevels: nonChat || !reasoning || thinkingEnabled === false
      ? ["off"] : thinkingLevels?.map((lvl) => lvl.id) ?? catalog?.supportedThinkingLevels ?? ["off", "low", "medium", "high"],
    ...(purpose ? { purpose } : {}),
    ...(protocolAdapter ? { protocolAdapter } : {}),
    ...(voices?.length ? { voices: [...voices] } : {}),
    ...(imageProfile ? { imageProfile } : {}),
    ...(imageDefaults ? { imageDefaults } : {}),
    ...(customImageAdapter ? { customImageAdapter } : {}),
    ...(outputModalities ? { outputModalities: [...outputModalities] } : {}),
    ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
    ...(thinkingLevels ? { thinkingLevels } : {}),
    ...(nativeTools ? { nativeTools: { ...nativeTools } } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
  };
}

export interface ConfiguredPurposeModelOption {
  selectionKey: string; providerId: string; providerName: string; modelId: string; modelName: string;
  label: string; api: CustomProviderApi; baseUrl: string; preset?: string;
  protocolAdapter?: ModelProtocolAdapter; voices: string[]; authenticated: boolean;
  liveAdaptation?: LiveModelAdaptation;
}

const gatewayLabel = (v: KuloSettingsView["blocks"]["model"]["value"]) => v.gatewayName?.trim() || translate("兼容网关", "Compatible gateway");

export function buildConfiguredModelsForPurpose(
  modelValue: KuloSettingsView["blocks"]["model"]["value"], providers: ProviderCatalogItem[],
  purpose: Exclude<ModelPurpose, "chat">, hasGatewayKey = false,
): ConfiguredPurposeModelOption[] {
  const byId = new Map(providers.map((p) => [p.id, p]));
  const sources = [
    ...(!modelValue.gatewayDisabled && modelValue.gatewayModels?.length ? [{
      providerId: "kulo-gateway", providerName: gatewayLabel(modelValue), api: modelValue.apiMode, baseUrl: modelValue.baseUrl,
      preset: undefined as string | undefined, authenticated: Boolean(hasGatewayKey || byId.get("kulo-gateway")?.authenticated), models: modelValue.gatewayModels,
    }] : []),
    ...(modelValue.customProviders ?? []).map((cp) => ({
      providerId: cp.id, providerName: cp.name || cp.id, api: cp.api, baseUrl: cp.baseUrl,
      preset: cp.preset, authenticated: Boolean(byId.get(cp.id)?.authenticated), models: cp.models,
    })),
  ];
  const options: ConfiguredPurposeModelOption[] = [];
  const providerLabels = distinctLabels(sources, s => s.providerName, s => s.providerId);
  for (const src of sources) {
    const seen = new Set<string>();
    const matching = src.models.filter(cm => cm.id?.trim() && inferModelPurpose(cm) === purpose);
    const names = distinctLabels(matching, cm => cm.name || cm.id, cm => cm.id.trim());
    for (const cm of matching) {
      const cleanId = cm.id?.trim();
      if (!cleanId || seen.has(cleanId)) continue;
      seen.add(cleanId);
      const protocolAdapter = cm.protocolAdapter ?? defaultProtocolAdapterForModel(purpose, cleanId, src.api, src.preset);
      const modelName = cm.name?.trim() || cleanId;
      const liveAdaptation = purpose === "live" ? getLiveModelAdaptation(protocolAdapter, cleanId) : undefined;
      const defVoices = defaultVoicesForAdapter(protocolAdapter, cleanId);
      const voices = liveAdaptation?.adapted || protocolAdapter === "gemini-tts"
        ? [...new Set([...defVoices, ...(cm.voices ?? [])])]
        : cm.voices?.length ? [...cm.voices] : defVoices;
      options.push({
        selectionKey: `${src.providerId}::${cleanId}`, providerId: src.providerId, providerName: src.providerName,
        modelId: cleanId, modelName, label: `${names.get(cleanId)} · ${providerLabels.get(src.providerId)}`, api: src.api, baseUrl: src.baseUrl,
        ...(src.preset ? { preset: src.preset } : {}), ...(protocolAdapter ? { protocolAdapter } : {}),
        ...(liveAdaptation ? { liveAdaptation } : {}),
        voices, authenticated: src.authenticated,
      });
    }
  }
  if (purpose === "live") {
    options.sort((a, b) => Number(Boolean(b.liveAdaptation?.adapted)) - Number(Boolean(a.liveAdaptation?.adapted)));
  }
  return options;
}

export function countConfiguredModelsForProvider(
  modelValue: KuloSettingsView["blocks"]["model"]["value"], providerId: string, providers: ProviderCatalogItem[],
): number {
  const list = providerId === "kulo-gateway" ? modelValue.gatewayModels : (modelValue.customProviders ?? []).find((cp) => cp.id === providerId)?.models;
  return list ? new Set(list.map((m) => m.id).filter(Boolean)).size : (buildProviderModelGroups(modelValue, providers).find((g) => g.providerId === providerId)?.models.length ?? 0);
}

export function hasSubscriptionPresets(p: ProviderCatalogItem): boolean {
  return p.builtin && p.authenticated && p.authType === "oauth"
    && p.modelCatalogSource === "preset" && p.supportsModelDiscovery === false;
}

export function buildProviderModelGroups(
  modelValue: KuloSettingsView["blocks"]["model"]["value"], providers: ProviderCatalogItem[],
): ProviderModelGroup[] {
  const byId = new Map(providers.map((p) => [p.id, p])), fallbackWindow = modelValue.contextWindow ?? 256_000;
  const groups: ProviderModelGroup[] = [], seenProviders = new Set<string>();
  const collect = (providerId: string, list: CustomModelConfig[] = []): ProviderModelItem[] => {
    const seen = new Set<string>();
    return list.flatMap((cm) => {
      if (!cm.id || seen.has(cm.id)) return [];
      seen.add(cm.id);
      const item = toProviderModelItem(cm, fallbackWindow, byId.get(providerId)?.models.find((m) => m.id === cm.id));
      return isConversationModel(item) ? [item] : [];
    });
  };
  const pushSub = (p: ProviderCatalogItem) => {
    if (!p.authenticated || p.authType !== "oauth" || seenProviders.has(p.id)) return;
    seenProviders.add(p.id);
    const configured = p.configuredModels ?? collect(p.id, modelValue.subscriptionModels?.[p.id]);
    const configuredIds = new Set(configured.map((m) => m.id));
    const catalog = p.modelCatalogSource !== "preset" || hasSubscriptionPresets(p) ? p.models : [];
    const models = [...configured, ...catalog.filter((m) => !configuredIds.has(m.id))].filter(isConversationModel);
    const accountLabel = p.oauthAccountLabel?.trim() || undefined;
    if (models.length > 0) groups.push({ providerId: p.id, label: subscriptionLabel(p), ...(accountLabel ? { accountLabel } : {}), models });
  };
  if (!modelValue.gatewayDisabled) {
    seenProviders.add("kulo-gateway");
    if (modelValue.gatewayModels !== undefined) groups.push({ providerId: "kulo-gateway", label: gatewayLabel(modelValue), models: collect("kulo-gateway", modelValue.gatewayModels) });
  }
  for (const cp of modelValue.customProviders ?? []) {
    if (seenProviders.has(cp.id)) continue;
    seenProviders.add(cp.id);
    groups.push({ providerId: cp.id, label: cp.name || cp.id, models: collect(cp.id, cp.models) });
  }
  for (const sub of SUBSCRIPTION_PROVIDERS) {
    const cat = byId.get(sub.id);
    if (cat) pushSub(cat);
  }
  for (const p of providers) if (p.builtin && !p.isGateway) pushSub(p);
  const labels = distinctLabels(groups, g => g.label, g => g.providerId);
  return groups.map(g => ({ ...g, label: labels.get(g.providerId)! }));
}

const OAUTH_PROGRESS_RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^Listening for .*OAuth callback/i, "等待浏览器完成授权…", "Waiting for browser authorization…"],
  [/^Exchanging authorization code/i, "正在获取访问凭据…", "Getting access credentials…"],
  [/^Enabling models/i, "正在同步可用模型…", "Syncing available models…"],
  [/^Enabling .*API access/i, "正在开通接口权限…", "Enabling API access…"],
];
const OAUTH_PROMPT_RULES: ReadonlyArray<readonly [RegExp, string, string, string?]> = [
  [/login method|Sign in to|authentication method/i, "授权方式", "Authorization method", "select"],
  [/Paste the code .* shows/i, "授权码", "Authorization code", "manual_code"],
  [/authorization code\s*\/\s*redirect URL/i, "授权码或回调链接", "Authorization code or redirect URL", "manual_code"],
  [/redirect URL/i, "回调链接", "Redirect URL", "manual_code"],
  [/GitHub Enterprise URL\/domain/i, "企业域名", "Enterprise domain"],
];
const OAUTH_OPTION_RULES: ReadonlyArray<readonly [string, RegExp, string, string]> = [
  ["browser", /browser/i, "浏览器授权", "Browser authorization"],
  ["device", /device code/i, "设备码授权", "Device code"],
  ["copy", /copy code/i, "粘贴授权码", "Paste authorization code"],
];
export function normalizeClientOAuthProgress(raw?: string): string {
  const text = (raw ?? "").trim();
  if (!text) return translate("等待浏览器完成授权…", "Waiting for browser authorization…");
  const matched = OAUTH_PROGRESS_RULES.find(([pattern]) => pattern.test(text));
  return matched ? translate(matched[1], matched[2]) : text;
}
export function normalizeClientOAuthPromptLabel(message: string, type: string): string {
  const text = message.trim();
  const matched = OAUTH_PROMPT_RULES.find(([re, , , needType]) => (!needType || needType === type) && re.test(text));
  return matched ? translate(matched[1], matched[2]) : text;
}
export function normalizeClientOAuthOptionLabel(id: string, label: string): string {
  const lower = id.toLowerCase();
  const matched = OAUTH_OPTION_RULES.find(([key, re]) => lower.includes(key) || re.test(label));
  return matched ? translate(matched[2], matched[3]) : label.replace(/\s*\([^)]*\)\s*/g, "").trim() || label;
}
export function effortLabel(effort: RoleThinkingEffort | undefined, model?: ProviderModelItem): string {
  if (!effort || effort === "auto") return translate("自动", "Auto");
  const custom = model?.thinkingLevels?.find((lvl) => lvl.id === effort);
  return custom ? custom.label : settingsBuiltinLabel(EFFORT_OPTIONS.find((item) => item.value === effort)?.label ?? effort);
}
export function externalEffortLabel(effort: string) {
  if (effort === "adaptive") return translate("自适应", "Adaptive");
  if (effort === "none" || effort === "disabled") return translate("关闭", "Off");
  return effortLabel(effort);
}
