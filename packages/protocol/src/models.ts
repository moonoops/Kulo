import type {
  CustomModelConfig, CustomProviderApi, CustomProviderConfig,
  KuloSettingsView, ModelProbeRequest, ModelProbeResult, ProviderCatalogItem,
} from "./domain.js";
import type {
  CapabilityConfigurationInput, CapabilityRecord, CustomImageAdapter, ImageGenerationParameters,
  ImageJsonValue, ImageModelProfile, MediaAdapterId, MediaOutputFormat, SetupInputRequest,
} from "./capabilities.js";
import { isRecord } from "./zod-common.js";

// --- Vertex AI Routing ---

export interface VertexProjectConfig { vertexProject: string; vertexLocation: string }
export class VertexConfigError extends Error { readonly status = 400; }

export function isOfficialVertexBaseUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.protocol === "https:" && !u.port && !u.username && !u.password && !u.search && !u.hash && (
      u.hostname === "aiplatform.googleapis.com"
      || /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-aiplatform\.googleapis\.com$/.test(u.hostname)
      || /^aiplatform\.(?:us|eu)\.rep\.googleapis\.com$/.test(u.hostname)
    );
  } catch { return false; }
}

export function normalizeVertexConfig(input: { vertexProject?: unknown; vertexLocation?: unknown }): VertexProjectConfig | undefined {
  const { vertexProject, vertexLocation } = input;
  if (vertexProject === undefined && vertexLocation === undefined) return undefined;
  if (typeof vertexProject === "string" && typeof vertexLocation === "string" && !vertexProject.trim() && !vertexLocation.trim()) return undefined;
  if (typeof vertexProject !== "string" || typeof vertexLocation !== "string" || !vertexProject.trim() || !vertexLocation.trim()) {
    throw new VertexConfigError("请同时填写 Vertex AI 项目 ID 或编号与区域。");
  }
  const project = vertexProject.trim(), location = vertexLocation.trim();
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) && !/^[1-9]\d{0,19}$/.test(project)) {
    throw new VertexConfigError("Vertex AI 项目 ID 应为 6–30 位小写字母、数字或短横线，也可以填写项目编号。");
  }
  if (location.length > 63 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(location)) {
    throw new VertexConfigError("Vertex AI 区域格式无效，请填写 global 或有效区域名称。");
  }
  return { vertexProject: project, vertexLocation: location };
}

function parseVertexUrl(base: string): URL {
  let url: URL;
  try { url = new URL(base); } catch { throw new VertexConfigError("Vertex AI 接口地址格式无效。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new VertexConfigError("Vertex AI 接口地址须为不含账号、查询参数或片段的 HTTP 地址。");
  }
  return url;
}

export function buildVertexModelBaseUrl(baseUrl: string, input: { vertexProject?: unknown; vertexLocation?: unknown }): string {
  const config = normalizeVertexConfig(input), base = baseUrl.trim().replace(/\/+$/, "");
  if (!config) return base;
  const url = parseVertexUrl(base), path = url.pathname.replace(/\/+$/, "");
  const route = path.match(/^(.*)\/v\d+(?:beta\d*)?\/projects\/[^/]+\/locations\/[^/]+$/);
  url.pathname = `${route ? route[1]! : path.replace(/\/v\d+(?:beta\d*)?$/, "")}/v1/projects/${config.vertexProject}/locations/${config.vertexLocation}`;
  return url.toString().replace(/\/+$/, "");
}

export function resolveVertexImageBaseUrl(baseUrl: string, input?: { vertexProject?: unknown; vertexLocation?: unknown }): string {
  const config = input ? normalizeVertexConfig(input) : undefined;
  if (config) return buildVertexModelBaseUrl(baseUrl, config);
  const base = baseUrl.trim().replace(/\/+$/, ""), url = parseVertexUrl(base), path = url.pathname.replace(/\/+$/, "");
  if (isOfficialVertexBaseUrl(base) && /\/v1beta$/i.test(path)) url.pathname = path.replace(/\/v1beta$/i, "/v1");
  else if (!path.split("/").some((part) => /^v\d+(?:beta\d*)?$/.test(part))) url.pathname = `${path}/v1`;
  return url.toString().replace(/\/+$/, "");
}

export const cleanGoogleImageModelId = (modelId: string): string =>
  modelId.trim().replace(/^(?:publishers\/google\/models\/|models\/|google\/)/, "");

// --- Local Self-Hosted Model Endpoint Allowlist ---

export const KEYLESS_LOCAL_MODEL_APIS: ReadonlySet<CustomProviderApi> = new Set<CustomProviderApi>(["openai-completions", "openai-responses"]);
const BLOCKED_LOCAL_HOSTNAMES = new Set(["metadata", "instance-data", "wpad", "isatap", "kubernetes"]);
const SINGLE_LABEL_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SINGLE_LEVEL_LOCAL_SUFFIX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:local|lan|home\.arpa)$/;

function stripBracketsAndTrailingDot(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  return (lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower).replace(/\.+$/, "");
}

function parseIpv4(host: string): [number, number, number, number] | undefined {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return undefined;
  const parts = host.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? [parts[0]!, parts[1]!, parts[2]!, parts[3]!] : undefined;
}

export function unwrapIpv4MappedIpv6(raw: string): string {
  const bare = stripBracketsAndTrailingDot(raw);
  const dotted = /^(?:0{0,4}:){0,5}:ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(bare);
  if (dotted && parseIpv4(dotted[1]!)) return dotted[1]!;
  const hex = /^(?:0{0,4}:){0,5}:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(bare);
  if (hex) {
    const hi = parseInt(hex[1]!, 16), lo = parseInt(hex[2]!, 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return bare;
}

const isIpv6Literal = (host: string): boolean => host.includes(":") && /^[0-9a-f:]+$/i.test(host);

export function isAllowedPrivateModelIp(rawIp: string): boolean {
  const bare = unwrapIpv4MappedIpv6(rawIp), v4 = parseIpv4(bare);
  if (v4) {
    const [a, b, c, d] = v4;
    if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return true;
    return a === 100 && b >= 64 && b <= 127 && !(b === 100 && c === 100 && d === 200);
  }
  if (!isIpv6Literal(bare)) return false;
  if (bare === "::1" || /^(?:0{1,4}:){7}0{0,3}1$/.test(bare)) return true;
  const word = parseInt(bare.split(":")[0] ?? "", 16);
  return !Number.isNaN(word) && (word & 0xfe00) === 0xfc00;
}

export function isIpLiteralHost(rawHost: string): boolean {
  const bare = unwrapIpv4MappedIpv6(rawHost);
  return parseIpv4(bare) !== undefined || isIpv6Literal(bare);
}

export function isPrivateLocalModelEndpoint(rawUrl: string): boolean {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  const host = stripBracketsAndTrailingDot(parsed.hostname);
  if (!host) return false;
  if (isIpLiteralHost(host)) return isAllowedPrivateModelIp(host);
  const labels = host.split(".");
  if (labels.some((label) => BLOCKED_LOCAL_HOSTNAMES.has(label))) return false;
  if (host === "localhost" || (host.endsWith(".localhost") && labels.every((l) => SINGLE_LABEL_HOST.test(l)))) return true;
  return SINGLE_LEVEL_LOCAL_SUFFIX.test(host) || SINGLE_LABEL_HOST.test(host);
}

export const supportsKeylessLocalModel = (baseUrl: string, api: CustomProviderApi): boolean =>
  KEYLESS_LOCAL_MODEL_APIS.has(api) && isPrivateLocalModelEndpoint(baseUrl);

// --- Model Configuration, Calibration & Image Setup ---

export interface ModelConfigurationVerification { modelId: string; kind: "text-call"; ok: boolean; checkedAt: number; latencyMs: number; error?: string }
export interface ModelConfigurationCandidate { model: CustomModelConfig; catalogModel?: CustomModelConfig; evidence: "catalog" | "configured" | "manual" }
export interface ModelConfigurationDraft {
  id: string; clientId: string; revision: number; settingsRevision: number; provider: CustomProviderConfig;
  existingProvider: boolean; selectedModelIds: string[]; defaultModelId?: string;
  candidates: ModelConfigurationCandidate[]; verifications: ModelConfigurationVerification[];
  hasCredential: boolean; updatedAt: number;
}
export interface ModelConfigurationWorkspace {
  draft?: ModelConfigurationDraft; drafts?: ModelConfigurationDraft[];
  presets?: Array<{ id: string; name: string; api: CustomProviderApi; baseUrl: string }>;
  providers: Array<Pick<ProviderCatalogItem, "id" | "name" | "authenticated" | "builtin" | "isGateway" | "authType" | "api" | "baseUrl">>;
}
export interface ModelConfigurationPrepareRequest { clientId: string; providerId?: string; name?: string; api?: CustomProviderApi; baseUrl?: string; preset?: string }
export interface ModelConfigurationUpdateRequest {
  clientId: string; draftId?: string; expectedRevision: number; provider: CustomProviderConfig;
  selectedModelIds: string[]; defaultModelId?: string;
}
export interface ModelConfigurationSaveResult {
  providerId: string; modelIds: string[]; defaultModelId?: string; settings: KuloSettingsView; verifications: ModelConfigurationVerification[];
}
export type ModelCalibrationFieldPatch = Partial<Omit<CustomModelConfig, "id">>;
export interface ModelCalibrationModelUpdate { id: string; patch: ModelCalibrationFieldPatch }
export interface ModelCalibrationProviderUpdate { providerId: string; models: ModelCalibrationModelUpdate[] }
export interface ModelConfigurationApi {
  workspace(clientId: string, signal?: AbortSignal): Promise<ModelConfigurationWorkspace>;
  prepare(input: ModelConfigurationPrepareRequest): Promise<ModelConfigurationDraft>;
  update(input: ModelConfigurationUpdateRequest): Promise<ModelConfigurationDraft>;
  credential(input: { clientId: string; draftId?: string; expectedRevision: number; apiKey: string }): Promise<ModelConfigurationDraft>;
  discover(input: { clientId: string; draftId?: string; expectedRevision: number }): Promise<ModelConfigurationDraft>;
  test(input: { clientId: string; draftId?: string; expectedRevision: number; modelId: string; commandId: string }, signal?: AbortSignal): Promise<{ draft: ModelConfigurationDraft; verification: ModelConfigurationVerification }>;
  save(input: { clientId: string; draftId?: string; expectedRevision: number; commandId: string }): Promise<ModelConfigurationSaveResult>;
  discard(input: { clientId: string; draftId?: string; expectedRevision: number }): Promise<void>;
}
export type ModelConfigurationProbe = (request: ModelProbeRequest, signal?: AbortSignal) => Promise<ModelProbeResult>;

export const DEFAULT_IMAGE_TEST_PROMPT = "画一只正在吃甜筒的猫";
export type ImageCapabilityConfiguration = Omit<CapabilityConfigurationInput, "commandId">;
export interface ImageCapabilityDraft { id: string; clientId: string; revision: number; config: ImageCapabilityConfiguration; updatedAt: number }
export interface ImageProviderConnection {
  id: string; name: string; baseUrl?: string; api?: CustomProviderApi; authType?: "api_key" | "oauth";
  authenticated: boolean; imageSupported: boolean; reason?: string;
}
export interface ImageModelCandidate {
  id: string; providerId: string; providerName: string; baseUrl: string; adapter: Exclude<MediaAdapterId, "flow-browser">;
  modelId: string; name: string; alreadyAdded: boolean; imageProfile?: ImageModelProfile;
  defaults?: ImageGenerationParameters; customAdapter?: CustomImageAdapter; maxOutputs?: number;
  needsConfiguration?: boolean; configurationReason?: string; evidence: "catalog" | "preset";
}
export interface ImageModelDiscovery {
  id: string; clientId: string; status: "ready" | "partial"; candidates: ImageModelCandidate[];
  errors: Array<{ providerId: string; providerName: string; error: string }>; createdAt: number;
}
export interface ImageConfigurationWorkspace { draft?: ImageCapabilityDraft; discovery?: ImageModelDiscovery; providers: ImageProviderConnection[] }
export interface ImageDraftUpdateRequest { clientId: string; config: ImageCapabilityConfiguration; expectedRevision?: number }
export interface ImageModelImportResult { added: CapabilityRecord[]; errors: Array<{ candidateId: string; error: string }> }
export interface ImageDraftSaveResult { capability: CapabilityRecord; input?: SetupInputRequest }

// --- Image Model Presets & Parameter Validation ---

export interface ImageModelPreset {
  id: string; name: string; adapter: "openai-image" | "gemini-image" | "vertex-image";
  baseUrl: string; modelId: string; profile: ImageModelProfile; defaults: ImageGenerationParameters;
}

const RATIOS = ["auto", "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const problem = (message: string): never => { throw new Error(message); };
const googlePreset = (modelId: string, name: string, extra: Partial<ImageModelProfile> = {}): ImageModelPreset => ({
  id: modelId, modelId, name, adapter: "gemini-image", baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  profile: { id: modelId, name, formats: ["jpeg", "png"], supportsEdit: true, maxReferences: 14, aspectRatios: RATIOS, sizes: ["1K", "2K", "4K"], thinkingLevels: ["minimal", "high"], supportsGrounding: true, speed: 3, quality: 4, cost: 3, ...extra },
  defaults: { format: "jpeg", count: 1, aspectRatio: "auto", ...(extra.sizes?.length === 0 ? {} : { size: extra.sizes && !extra.sizes.includes("1K") ? extra.sizes[0] : "1K" }) },
});
const openaiPreset = (modelId: string, name: string, gen: number, fast = false): ImageModelPreset => ({
  id: modelId, modelId, name, adapter: "openai-image", baseUrl: "https://api.openai.com/v1",
  profile: {
    id: modelId, name, formats: gen >= 26 ? ["png", "jpeg", "webp", "gif", "svg"] : ["png", "jpeg", "webp"],
    supportsEdit: true, maxReferences: 16, aspectRatios: gen >= 20 ? RATIOS : ["auto", "1:1", "3:2", "2:3"],
    sizes: ["auto", "1024x1024", "1536x1024", "1024x1536"],
    qualities: gen >= 25 ? ["auto", "low", "medium", "high", "xhigh", "max"] : ["auto", "low", "medium", "high"],
    supportsTransparency: true, supportsComplexity: gen >= 26, supportsCustomSize: gen >= 20,
    speed: fast ? 5 : 2, quality: fast ? 4 : 5, cost: fast ? 4 : 2,
  },
  defaults: { format: "png", count: 1, size: "auto", quality: "auto", background: "auto" },
});

export const IMAGE_MODEL_PRESETS: readonly ImageModelPreset[] = [
  googlePreset("gemini-nano-banana-2.1", "Nano Banana 2.1", { aspectRatios: [...RATIOS, "1:4", "4:1", "1:8", "8:1"], thinkingLevels: ["minimal", "medium", "high"], speed: 4 }),
  googlePreset("gemini-3.1-flash-image", "Nano Banana 2", { aspectRatios: [...RATIOS, "1:4", "4:1", "1:8", "8:1"], sizes: ["0.5K", "1K", "2K", "4K"], speed: 4 }),
  googlePreset("gemini-3.1-flash-lite-image", "Nano Banana 2 Lite", { maxReferences: 1, sizes: ["1024px"], supportsGrounding: false, speed: 5, cost: 5, quality: 3 }),
  googlePreset("gemini-3-pro-image", "Nano Banana Pro", { thinkingLevels: [], speed: 2, quality: 5, cost: 2 }),
  googlePreset("gemini-2.5-flash-image", "Nano Banana", { maxReferences: 3, sizes: [], thinkingLevels: [], supportsGrounding: false, speed: 4, quality: 3, cost: 4 }),
  openaiPreset("gpt-image-2.6-sunburst", "GPT Image 2.6 Sunburst", 26),
  openaiPreset("gpt-image-2.6-flare", "GPT Image 2.6 Flare", 26, true),
  openaiPreset("gpt-image-2.5-sunburst", "GPT Image 2.5 Sunburst", 25),
  openaiPreset("gpt-image-2.5-flare", "GPT Image 2.5 Flare", 25, true),
  openaiPreset("gpt-image-2", "GPT Image 2", 20),
  openaiPreset("gpt-image-1.5", "GPT Image 1.5", 15),
  openaiPreset("gpt-image-1-mini", "GPT Image 1 Mini", 15, true),
];

export function getImageModelPreset(adapter: MediaAdapterId, modelId: string): ImageModelPreset | undefined {
  const id = adapter === "gemini-image" || adapter === "vertex-image" ? cleanGoogleImageModelId(modelId) : modelId.replace(/^models\//, "");
  const lookup = adapter === "vertex-image" ? "gemini-image" : adapter;
  const variant = IMAGE_MODEL_PRESETS.find((p) => p.adapter === lookup && p.modelId === id)
    ?? IMAGE_MODEL_PRESETS.find((p) => p.adapter === lookup && id.startsWith(`${p.modelId}-`) && /^(?:\d{4}-\d{2}-\d{2}|preview(?:-\d{4}-\d{2}-\d{2})?)$/.test(id.slice(p.modelId.length + 1)));
  if (!variant) return undefined;
  return copy({ ...variant, ...(adapter === "vertex-image" ? { adapter: "vertex-image" as const, baseUrl: "https://aiplatform.googleapis.com/v1" } : {}), modelId: id });
}

export const getImageModelProfile = (adapter: MediaAdapterId, modelId: string): ImageModelProfile | undefined => getImageModelPreset(adapter, modelId)?.profile;

const PROTO_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const OUTPUT_FORMATS = new Set<MediaOutputFormat>(["png", "jpeg", "webp", "gif", "svg"]);
const PROFILE_KEYS = new Set("id name formats supportsEdit maxReferences aspectRatios sizes qualities supportsTransparency supportsComplexity supportsCustomSize thinkingLevels supportsGrounding parameters speed quality cost".split(" "));
const PARAM_DEF_KEYS = new Set("key label type enum minimum maximum required default".split(" "));
const RESERVED_PARAM_KEYS = new Set("model prompt n output_format size quality background complexity output_compression frame_count frame_duration_ms svg input contents response_format generation_config generationConfig tools stream api_key apiKey token secret authorization".split(" "));
const GENERATION_PARAM_KEYS = new Set("format count aspectRatio size quality background complexity outputCompression frameCount frameDurationMs thinkingLevel grounding svgModel svgReasoning custom".split(" "));
const safeKey = (key: string): boolean => key.length > 0 && key.length <= 100 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) && !key.split(".").some((p) => PROTO_KEYS.has(p));

export function validateImageModelProfile(profile: ImageModelProfile): ImageModelProfile {
  if (!isRecord(profile) || Object.keys(profile).some((k) => !PROFILE_KEYS.has(k)) || !Array.isArray(profile.formats) || !profile.formats.length || profile.formats.length > 5
    || profile.formats.some((f) => !OUTPUT_FORMATS.has(f)) || new Set(profile.formats).size !== profile.formats.length
    || typeof profile.supportsEdit !== "boolean" || !Number.isInteger(profile.maxReferences) || profile.maxReferences < 0 || profile.maxReferences > 16) problem("图像能力声明无效。");
  for (const key of ["aspectRatios", "sizes", "qualities", "thinkingLevels"] as const) {
    const vals = profile[key];
    if (vals !== undefined && (!Array.isArray(vals) || vals.length > 50 || vals.some((v) => typeof v !== "string" || !v || v.length > 100))) problem("图像参数选项无效。");
  }
  for (const key of ["supportsTransparency", "supportsComplexity", "supportsCustomSize", "supportsGrounding"] as const) if (profile[key] !== undefined && typeof profile[key] !== "boolean") problem("图像能力开关无效。");
  for (const key of ["speed", "quality", "cost"] as const) if (profile[key] !== undefined && (!Number.isFinite(profile[key]) || profile[key]! < 0 || profile[key]! > 5)) problem("图像路由评分必须为0到5。");
  if (profile.parameters !== undefined) {
    if (!Array.isArray(profile.parameters) || profile.parameters.length > 30) problem("自定义图像参数过多。");
    const seen = new Set<string>();
    for (const f of profile.parameters) {
      if (!isRecord(f) || Object.keys(f).some((k) => !PARAM_DEF_KEYS.has(k)) || !safeKey(f.key) || RESERVED_PARAM_KEYS.has(f.key) || seen.has(f.key)
        || typeof f.label !== "string" || !f.label.trim() || f.label.length > 100 || !["string", "number", "boolean"].includes(f.type)) problem("自定义图像参数声明无效。");
      seen.add(f.key);
      if (f.enum && (!Array.isArray(f.enum) || f.enum.length > 50 || f.enum.some((v) => typeof v !== f.type))) problem("自定义参数选项类型无效。");
      if ((f.minimum !== undefined && !Number.isFinite(f.minimum)) || (f.maximum !== undefined && !Number.isFinite(f.maximum)) || (f.minimum !== undefined && f.maximum !== undefined && f.minimum > f.maximum)) problem("自定义参数范围无效。");
      if (f.default !== undefined && (typeof f.default !== f.type || (f.enum && !f.enum.includes(f.default)) || (typeof f.default === "number" && (!Number.isFinite(f.default) || (f.minimum !== undefined && f.default < f.minimum) || (f.maximum !== undefined && f.default > f.maximum))))) problem("自定义参数默认值无效。");
    }
  }
  return copy(profile);
}

export function mergeImageGenerationParameters(defaults: ImageGenerationParameters = {}, overrides: ImageGenerationParameters = {}): ImageGenerationParameters {
  if (overrides.custom !== undefined && !isRecord(overrides.custom)) problem("自定义参数需要对象。");
  const value = { ...copy(defaults), ...copy(overrides) };
  if (defaults.custom || overrides.custom) value.custom = { ...copy(defaults.custom ?? {}), ...copy(overrides.custom ?? {}) };
  if (overrides.format !== undefined && defaults.format !== undefined && overrides.format !== defaults.format) {
    for (const f of ["frameCount", "frameDurationMs", "svgModel", "svgReasoning", "outputCompression"] as const) if (overrides[f] === undefined) delete value[f];
  }
  return value;
}

export function normalizeImageGenerationParameters(input: ImageGenerationParameters, profile: ImageModelProfile, adapter: MediaAdapterId): ImageGenerationParameters {
  if (!isRecord(input) || Object.keys(input).some((k) => !GENERATION_PARAM_KEYS.has(k))) problem("图像生成参数包含不支持的字段。");
  const v = copy(input);
  if (v.format !== undefined && !profile.formats.includes(v.format)) problem("此模型不支持所选输出格式。");
  if (v.count !== undefined && (!Number.isInteger(v.count) || v.count < 1 || v.count > 8)) problem("图片数量必须为1到8。");
  if (v.aspectRatio !== undefined && !profile.aspectRatios?.includes(v.aspectRatio)) problem("此模型不支持所选画面比例。");
  if (v.quality !== undefined && !profile.qualities?.includes(v.quality)) problem("此模型不支持所选质量档位。");
  if (v.size !== undefined && !profile.sizes?.includes(v.size)) {
    const dim = /^(\d{2,4})x(\d{2,4})$/.exec(v.size), w = Number(dim?.[1]), h = Number(dim?.[2]);
    if (adapter !== "openai-image" || !profile.supportsCustomSize || !dim || w < 16 || h < 16 || w % 16 || h % 16 || Math.max(w, h) > 3840 || w * h > 3840 * 2160 || w / h > 3 || h / w > 3) problem("此模型不支持所选图片尺寸。");
  }
  if (v.background !== undefined && (!["auto", "opaque", "transparent"].includes(v.background) || (v.background === "transparent" && !profile.supportsTransparency))) problem("此模型不支持所选背景。");
  if (v.background === "transparent" && v.format !== undefined && !["png", "webp"].includes(v.format)) problem("透明背景需要PNG或WebP格式。");
  if (v.complexity !== undefined && (!profile.supportsComplexity || !["low", "medium", "high"].includes(v.complexity))) problem("此模型不支持所选复杂度。");
  if (v.outputCompression !== undefined && (!Number.isInteger(v.outputCompression) || v.outputCompression < 0 || v.outputCompression > 100 || (v.format !== undefined && !["jpeg", "webp"].includes(v.format)))) problem("压缩质量仅支持JPEG/WebP，范围为0到100。");
  if (v.frameCount !== undefined && (v.format !== "gif" || !Number.isInteger(v.frameCount) || v.frameCount < 2 || v.frameCount > 16)) problem("GIF帧数必须为2到16。");
  if (v.frameDurationMs !== undefined && (v.format !== "gif" || !Number.isInteger(v.frameDurationMs) || v.frameDurationMs < 20 || v.frameDurationMs > 655350)) problem("GIF帧间隔必须为20到655350毫秒。");
  if (v.format === "svg" && v.count !== undefined && v.count !== 1) problem("SVG每次只能生成一个结果。");
  if (v.thinkingLevel !== undefined && !profile.thinkingLevels?.includes(v.thinkingLevel)) problem("此模型不支持所选思考档位。");
  if (v.grounding !== undefined && (typeof v.grounding !== "boolean" || (v.grounding && !profile.supportsGrounding))) problem("此模型不支持搜索增强。");
  if (v.svgModel !== undefined && (v.format !== "svg" || typeof v.svgModel !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(v.svgModel))) problem("SVG创作模型无效。");
  if (v.svgReasoning !== undefined && (v.format !== "svg" || !v.svgModel || !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(v.svgReasoning))) problem("SVG思考设置无效。");
  if ((adapter === "gemini-image" || adapter === "vertex-image") && v.count !== undefined && v.count !== 1) problem("Gemini每个作业只请求一张图片。");
  if (v.custom !== undefined && !isRecord(v.custom)) problem("自定义参数需要对象。");
  for (const [key, fieldValue] of Object.entries(v.custom ?? {})) {
    const field = profile.parameters?.find((item) => item.key === key);
    if (!field || typeof fieldValue !== field.type || (field.enum && !field.enum.includes(fieldValue as string | number | boolean))
      || (typeof fieldValue === "string" && fieldValue.length > 8000)
      || (typeof fieldValue === "number" && (!Number.isFinite(fieldValue) || (field.minimum !== undefined && fieldValue < field.minimum) || (field.maximum !== undefined && fieldValue > field.maximum)))) {
      problem("自定义参数不符合模型声明。");
    }
  }
  for (const field of profile.parameters ?? []) {
    if (v.custom?.[field.key] === undefined && field.default !== undefined) (v.custom ??= {})[field.key] = field.default;
    if (field.required && v.custom?.[field.key] === undefined) problem(`请填写${field.label}。`);
  }
  return v;
}

export function validateCustomImageAdapter(adapter: CustomImageAdapter): CustomImageAdapter {
  if (!isRecord(adapter) || JSON.stringify(adapter).length > 24_000) problem("自定义图像接口声明无效或过长。");
  const relativePath = (value: unknown, poll = false) => {
    if (typeof value !== "string" || !value || value.length > 1000 || /[\x00-\x20\\?#]/.test(value) || value.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(value)
      || value.split("/").some((part) => part === ".." || /%(?:2e|2f|5c)/i.test(part)) || (!poll && value.includes("{{jobId}}"))) problem("自定义接口必须使用同来源的相对路径。");
  };
  const jsonPath = (value: unknown) => {
    if (typeof value !== "string" || value.length > 500 || (value !== "" && value !== "$" && value.split(".").some((p) => !/^(?:[A-Za-z_][A-Za-z0-9_-]*|\d+)$/.test(p) || PROTO_KEYS.has(p)))) problem("返回字段路径无效。");
  };
  if (!adapter.auth || !["bearer", "api-key", "none"].includes(adapter.auth.type)) problem("自定义接口认证方式无效。");
  if (adapter.auth.type === "api-key" && (!adapter.auth.header || !/^[A-Za-z][A-Za-z0-9-]{0,79}$/.test(adapter.auth.header) || /^(?:cookie|host|origin|referer|proxy-authorization)$/i.test(adapter.auth.header))) problem("API Key请求头无效。");
  if (adapter.auth.prefix !== undefined && (typeof adapter.auth.prefix !== "string" || adapter.auth.prefix.length > 40 || /[\r\n]/.test(adapter.auth.prefix))) problem("认证前缀无效。");
  const visitTemplate = (value: ImageJsonValue, referenceOnly = false, depth = 0): void => {
    if (depth > 12) problem("请求模板嵌套过深。");
    if (typeof value === "string") {
      const invalid = referenceOnly ? /\{\{(?!\s*reference\.(?:name|mimeType|base64|dataUrl)\s*\}\})/ : /\{\{(?!\s*(?:prompt|model|references(?:\.\d+\.(?:name|mime_type|data))?|parameters(?:\.[A-Za-z_][A-Za-z0-9_.-]*)?)\s*\}\})/;
      if (value.length > 12_000 || invalid.test(value)) problem("请求模板包含不支持的变量。");
    } else if (Array.isArray(value)) {
      if (value.length > 50) problem("请求模板数组过长。");
      for (const item of value) visitTemplate(item, referenceOnly, depth + 1);
    } else if (value && typeof value === "object") {
      if (Object.keys(value).length > 50) problem("请求模板字段过多。");
      for (const [key, item] of Object.entries(value)) {
        if (!safeKey(key) || /^(?:api[-_]?key|authorization|password|cookie|token|secret)$/i.test(key)) problem("请求模板不能包含凭据字段。");
        visitTemplate(item, referenceOnly, depth + 1);
      }
    } else if (typeof value === "number" && !Number.isFinite(value)) problem("请求模板包含无效数字。");
  };
  for (const req of [adapter.generate, ...(adapter.edit ? [adapter.edit] : [])]) {
    if (!req || typeof req !== "object") problem("缺少图像请求定义。");
    relativePath(req.path);
    for (const [key, value] of Object.entries(req.headers ?? {})) {
      if (!/^[A-Za-z][A-Za-z0-9-]{0,79}$/.test(key) || /(?:authorization|cookie|api[-_]?key|token|secret|host|origin|referer)/i.test(key) || typeof value !== "string" || value.length > 500 || /[\r\n]/.test(value)) problem("自定义请求头不能包含凭据或来源设置。");
    }
    visitTemplate(req.body);
  }
  if (adapter.referenceTemplate !== undefined) visitTemplate(adapter.referenceTemplate, true);
  if (!adapter.response || (adapter.response.base64Path === undefined && adapter.response.urlPath === undefined)) problem("请配置图片数据或地址的返回字段。");
  for (const val of [adapter.response.imagesPath, adapter.response.base64Path, adapter.response.urlPath, adapter.response.mimeTypePath]) if (val !== undefined) jsonPath(val);
  if (adapter.poll) {
    relativePath(adapter.poll.path, true); jsonPath(adapter.poll.idPath); jsonPath(adapter.poll.statusPath);
    if (!adapter.poll.path.includes("{{jobId}}") || !Array.isArray(adapter.poll.completeValues) || !adapter.poll.completeValues.length || adapter.poll.completeValues.length > 10
      || !Array.isArray(adapter.poll.failedValues) || adapter.poll.failedValues.length > 10 || [...adapter.poll.completeValues, ...adapter.poll.failedValues].some((v) => typeof v !== "string" || !v || v.length > 100)
      || (adapter.poll.intervalMs !== undefined && (!Number.isInteger(adapter.poll.intervalMs) || adapter.poll.intervalMs < 1000 || adapter.poll.intervalMs > 300_000))) problem("异步作业查询定义无效。");
  }
  if (adapter.outputOrigins !== undefined && (!Array.isArray(adapter.outputOrigins) || adapter.outputOrigins.length > 10 || adapter.outputOrigins.some((origin) => {
    try { const url = new URL(origin); return url.protocol !== "https:" || url.origin !== origin || Boolean(url.username || url.password); } catch { return true; }
  }))) problem("产物来源需要明确的HTTPS origin。");
  return copy(adapter);
}
