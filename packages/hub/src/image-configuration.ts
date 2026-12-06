import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import {
  cleanGoogleImageModelId, getImageModelPreset, isImageGenerationModel, isOfficialVertexBaseUrl,
  normalizeVertexConfig, redactSensitiveText, resolveVertexImageBaseUrl, validateCustomImageAdapter,
  validateImageModelProfile,
  type CapabilitySnapshot, type CustomImageAdapter, type DiscoverModelsRequest, type DiscoverModelsResponse,
  type ImageCapabilityConfiguration, type ImageCapabilityDraft, type ImageConfigurationWorkspace,
  type ImageDraftSaveResult, type ImageDraftUpdateRequest, type ImageGenerationParameters,
  type ImageJsonValue, type ImageModelCandidate, type ImageModelDiscovery, type ImageModelImportResult,
  type ImageModelProfile, type ImageParameterDefinition, type ImageProviderConnection,
  type MediaOutputFormat, type ProviderCatalogItem, type ProviderModelItem,
} from "@kulo/protocol";
import { CapabilityError, type KuloCapabilities } from "./capabilities.js";
import { cloneJson } from "./core/json-store.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { readWebResponseText, serviceApiFetch } from "./web-content.js";

export interface ImageProviderAdapterModel {
  model: ProviderModelItem; adapter: "openai-image" | "gemini-image" | "vertex-image" | "custom-image";
  imageProfile: ImageModelProfile; defaults?: ImageGenerationParameters; customAdapter?: CustomImageAdapter;
  maxOutputs?: number; needsConfiguration?: boolean; configurationReason?: string;
}
export interface ImageProviderAdapterDiscovery {
  models: ImageProviderAdapterModel[];
  source: "openrouter-image-api" | "native-image-api" | "configuration-required";
  error?: string;
}
export interface ImageProviderAdapterOptions { fetch?: typeof fetch; signal?: AbortSignal }

interface ImageConfigurationState {
  draftSequence?: number;
  drafts: Record<string, ImageCapabilityDraft>;
  discoveries: Record<string, ImageModelDiscovery>;
  receipts: Record<string, { fingerprint: string; result: ImageDraftSaveResult | ImageModelImportResult }>;
}

export const ImageConfigurationDoc = defineDoc<ImageConfigurationState & JsonObject>({
  kind: "kulo.image-configuration", version: 1, scope: "session",
  initial: () => ({ draftSequence: 0, drafts: {}, discoveries: {}, receipts: {} }) as ImageConfigurationState & JsonObject,
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});

interface ImageConfigurationOptions {
  harness: Harness; capabilities: KuloCapabilities; providers: () => Promise<ProviderCatalogItem[]>;
  discover: (request: DiscoverModelsRequest) => Promise<DiscoverModelsResponse>; onChanged: () => void | Promise<void>;
}

const OPENROUTER_IMAGE_MODELS = "https://openrouter.ai/api/v1/images/models";
const MAX_DIR_BYTES = 2 * 1024 * 1024;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const FORMATS = new Set<MediaOutputFormat>(["png", "jpeg", "webp", "gif", "svg"]);
const MAPPED_PARAMS = new Set(["resolution", "aspect_ratio", "output_format", "quality", "background", "complexity", "n", "input_references", "size", "output_compression", "frame_count", "frame_duration_ms"]);
const CONFIG_FIELDS = new Set(["id", "expectedRevision", "name", "adapter", "baseUrl", "modelId", "credentialProviderId", "enabled", "isDefault", "allowTaskGeneration", "maxOutputs", "imageProfile", "defaults", "routing", "customAdapter"]);
const SECRET_FIELDS = new Set(["apikey", "authorization", "cookie", "password", "secret", "accesstoken", "refreshtoken", "token"]);
const IMAGE_PROTOCOLS = ["openai-completions", "openai-responses", "google-generative-ai", "google-vertex"] as const;
const DEFAULT_STR_KEYS = ["format", "aspectRatio", "size", "quality", "background", "complexity", "thinkingLevel", "svgModel", "svgReasoning"];
const DEFAULT_NUM_KEYS = ["count", "outputCompression", "frameCount", "frameDurationMs"];
const WIRE_PARAMS: ReadonlyArray<[string, string]> = [
  ["n", "count"], ["aspect_ratio", "aspectRatio"], ["quality", "quality"],
  ["background", "background"], ["complexity", "complexity"], ["output_compression", "outputCompression"],
];

function check(cond: unknown, status: number, code: string, message: string): asserts cond {
  if (!cond) throw new CapabilityError(status, code, message);
}
function checkDraft(cond: unknown, message: string): asserts cond { check(cond, 400, "invalid_image_draft", message); }

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const hashOf = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const desc = (params: Record<string, unknown>, key: string) => (Object.hasOwn(params, key) ? asRecord(params[key]) : undefined);
const pick = (values: string[] | undefined, choices: string[]) => choices.find((c) => values?.includes(c));
const clientIdOf = (id: unknown) => imageSetupIdentifier(id, "窗口标识");
const nativePreset = (id: string) => {
  const n = id.replace(/^models\//, "").replace(/^(?:openai|google)\//, "");
  return getImageModelPreset("openai-image", n) ?? getImageModelPreset("gemini-image", n);
};

function enumStrings(params: Record<string, unknown>, key: string): string[] | undefined {
  const item = desc(params, key);
  if (item?.type !== "enum" || !Array.isArray(item.values) || !item.values.length || item.values.length > 50 ||
    item.values.some((v) => typeof v !== "string" || !v || v.length > 100)) return undefined;
  return [...new Set(item.values as string[])];
}
const rangeMax = (params: Record<string, unknown>, key: string) => {
  const item = desc(params, key);
  return item?.type === "range" && Number.isSafeInteger(item.max) && Number(item.max) >= 0 ? Number(item.max) : undefined;
};
function httpsBaseUrl(provider: ProviderCatalogItem): URL | undefined {
  try {
    const u = new URL(provider.baseUrl ?? "");
    return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash ? u : undefined;
  } catch { return undefined; }
}

function unconfiguredModel(model: ProviderModelItem, reason = "请提供此供应商的图像接口文档，确认请求方式与返回字段"): ImageProviderAdapterModel {
  const preset = nativePreset(model.id);
  return compact({
    model: cloneJson(model), adapter: "custom-image" as const,
    imageProfile: preset?.profile ?? { formats: ["png" as const], supportsEdit: false, maxReferences: 0 },
    defaults: preset?.defaults, needsConfiguration: true as const, configurationReason: reason,
  });
}

function customParameters(params: Record<string, unknown>): ImageParameterDefinition[] {
  return Object.entries(params).flatMap(([key, value]): ImageParameterDefinition[] => {
    if (MAPPED_PARAMS.has(key) || !/^[a-z][a-z0-9_]{0,79}$/.test(key) ||
      /(?:key|token|secret|authorization|password|cookie|header|url|model|prompt|stream|svg|input|tools|provider)/i.test(key)) return [];
    const item = asRecord(value);
    if (item?.type === "range" && typeof item.min === "number" && typeof item.max === "number" && Number.isFinite(item.min) && Number.isFinite(item.max) && item.min <= item.max) {
      return [{ key, label: key, type: "number", minimum: item.min, maximum: item.max }];
    }
    if (item?.type === "enum" && Array.isArray(item.values) && item.values.length && item.values.length <= 50) {
      const t = typeof item.values[0];
      if (["string", "number", "boolean"].includes(t) && item.values.every((e) => typeof e === t && (typeof e !== "string" || e.length <= 100) && (typeof e !== "number" || Number.isFinite(e)))) {
        return [{ key, label: key, type: t as "string" | "number" | "boolean", enum: item.values as Array<string | number | boolean> }];
      }
    }
    return key === "seed" && item?.type === "boolean" ? [{ key, label: "Seed", type: "number" }] : [];
  }).slice(0, 30);
}

function openRouterModel(raw: unknown): ImageProviderAdapterModel | undefined {
  const item = asRecord(raw);
  const arch = asRecord(item?.architecture);
  if (!item || typeof item.id !== "string" || !MODEL_ID_RE.test(item.id) || !Array.isArray(arch?.output_modalities) || !arch.output_modalities.includes("image")) return undefined;
  const { id } = item;
  const name = redactSensitiveText(typeof item.name === "string" && item.name.trim() ? item.name.slice(0, 120) : id);
  const vision = Array.isArray(arch.input_modalities) && arch.input_modalities.includes("image");
  const model: ProviderModelItem = { id, name, purpose: "image", outputModalities: ["image"], modalities: vision ? ["text", "image"] : ["text"], vision, reasoning: false, supportedThinkingLevels: ["off"], contextWindow: 0, maxTokens: 0 };
  const params = asRecord(item.supported_parameters) ?? {};
  const preset = nativePreset(id);
  const es = (k: string) => enumStrings(params, k);
  const declared = es("output_format")?.filter((v): v is MediaOutputFormat => FORMATS.has(v as MediaOutputFormat));
  const formats: MediaOutputFormat[] = declared?.length ? declared : preset?.defaults.format ? [preset.defaults.format] : ["png"];
  const refMax = rangeMax(params, "input_references");
  const maxReferences = vision && refMax !== undefined ? Math.min(16, refMax, preset?.profile.maxReferences ?? 16) : 0;
  const aspectRatios = es("aspect_ratio");
  const resolutions = es("resolution");
  const sizes = resolutions ?? es("size");
  const qualities = es("quality");
  const backgrounds = es("background");
  const complexities = es("complexity");
  const extra = customParameters(params);
  const profile = validateImageModelProfile(compact({
    id, name, formats, supportsEdit: maxReferences > 0, maxReferences, aspectRatios, sizes, qualities,
    supportsTransparency: Boolean(backgrounds?.includes("transparent") && formats.some((f) => f === "png" || f === "webp")),
    supportsComplexity: ["low", "medium", "high"].every((v) => complexities?.includes(v)), parameters: extra.length ? extra : undefined,
  }));
  const defaults: ImageGenerationParameters = compact({
    format: pick(formats, ["png", "jpeg", "webp", "svg", "gif"]) as MediaOutputFormat, count: 1,
    aspectRatio: pick(aspectRatios, ["auto"]), size: pick(sizes, ["1K", "auto"]), quality: pick(qualities, ["auto"]),
    background: backgrounds?.includes("auto") ? ("auto" as const) : undefined,
  });
  const body: Record<string, ImageJsonValue> = { model: "{{model}}", prompt: "{{prompt}}", provider: { allow_fallbacks: false } };
  for (const [wire, common] of WIRE_PARAMS) if (desc(params, wire)) body[wire] = `{{parameters.${common}}}`;
  if (declared?.length) body.output_format = "{{parameters.format}}";
  if (sizes) body[resolutions ? "resolution" : "size"] = "{{parameters.size}}";
  if (formats.includes("gif")) {
    body.frame_count = "{{parameters.frameCount}}";
    body.frame_duration_ms = "{{parameters.frameDurationMs}}";
  }
  for (const p of extra) body[p.key] = `{{parameters.custom.${p.key}}}`;
  const adapter: CustomImageAdapter = compact({
    auth: { type: "bearer" as const }, generate: { path: "images", body },
    response: { imagesPath: "data", base64Path: "b64_json", mimeTypePath: "media_type" },
    edit: maxReferences > 0 ? { path: "images", body: { ...body, input_references: "{{references}}" } } : undefined,
    referenceTemplate: maxReferences > 0 ? { type: "image_url", image_url: { url: "{{reference.dataUrl}}" } } : undefined,
  });
  const missingFmt = !declared?.length;
  const minRef = desc(params, "input_references")?.min;
  const requiresRef = typeof minRef === "number" && minRef > 0;
  return compact({
    model, adapter: "custom-image" as const, imageProfile: profile, defaults, customAdapter: validateCustomImageAdapter(adapter),
    maxOutputs: Math.max(1, Math.min(8, rangeMax(params, "n") ?? 1)),
    needsConfiguration: missingFmt || requiresRef ? (true as const) : undefined,
    configurationReason: missingFmt ? "目录未声明默认输出格式，请核对模型文档后配置" : requiresRef ? "此模型要求参考图，请配置仅用于编辑的调用规则" : undefined,
  });
}

/** Only known service origins select a transport; a chat wire protocol is not image API evidence. */
export async function discoverImageProviderAdapters(
  provider: ProviderCatalogItem, models: readonly ProviderModelItem[], options: ImageProviderAdapterOptions = {},
): Promise<ImageProviderAdapterDiscovery> {
  const endpoint = httpsBaseUrl(provider);
  const eligible = models.filter(isImageGenerationModel);
  if (!provider.authenticated || provider.authType !== "api_key") {
    return { source: "configuration-required", models: eligible.map((m) => unconfiguredModel(m, "请先连接支持图像接口的 API Key 授权")) };
  }
  const pathname = endpoint?.pathname.replace(/\/+$/, "") ?? "";
  if (endpoint?.origin === "https://openrouter.ai" && pathname === "/api/v1") {
    try {
      const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
      const transport = options.fetch ?? ((u, init) => serviceApiFetch(u as string | URL, init ?? {}, { maxResponseBytes: MAX_DIR_BYTES, timeoutMs: 20_000 }));
      const res = await transport(OPENROUTER_IMAGE_MODELS, { method: "GET", redirect: "error", signal, headers: { Accept: "application/json" } });
      if (!res.ok) { await res.body?.cancel(); throw new Error("图像目录请求失败"); }
      const body = asRecord(JSON.parse(await readWebResponseText(res, MAX_DIR_BYTES)));
      if (!Array.isArray(body?.data) || body.data.length > 2000) throw new Error("图像目录格式无效");
      const found = new Map<string, ImageProviderAdapterModel>();
      for (const raw of body.data) {
        const c = openRouterModel(raw);
        if (c) found.set(c.model.id, c);
      }
      return { source: "openrouter-image-api", models: [...found.values()] };
    } catch {
      return { source: "configuration-required", models: eligible.map((m) => unconfiguredModel(m, "未能读取供应商的图像接口目录，请稍后重试或补充接口配置")), error: "未能读取 OpenRouter 图像模型目录" };
    }
  }
  const native = endpoint?.origin === "https://api.openai.com" && pathname === "/v1" ? ("openai-image" as const)
    : endpoint?.origin === "https://generativelanguage.googleapis.com" && (pathname === "/v1beta" || pathname === "/v1") ? ("gemini-image" as const)
    : endpoint && isOfficialVertexBaseUrl(endpoint.toString()) && /^(?:\/v\d+(?:beta\d*)?(?:\/projects\/[^/]+\/locations\/[^/]+)?)?$/.test(pathname) ? ("vertex-image" as const)
    : undefined;
  if (!native) return { source: "configuration-required", models: eligible.map((m) => unconfiguredModel(m)) };
  const fallbackFmt = native === "openai-image" ? ("png" as const) : ("jpeg" as const);
  return {
    source: "native-image-api",
    models: eligible.map((model) => {
      const preset = getImageModelPreset(native, model.id);
      return { model: cloneJson(model), adapter: native, imageProfile: preset?.profile ?? { formats: [fallbackFmt], supportsEdit: false, maxReferences: 0 }, defaults: preset?.defaults ?? { format: fallbackFmt, count: 1 } };
    }),
  };
}

export function imageSetupIdentifier(value: unknown, label = "配置标识"): string {
  check(typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$/.test(value) && !["constructor", "prototype", "__proto__"].includes(value), 400, "invalid_image_setup", `${label}无效。`);
  return value;
}

function assertRevision(current: ImageCapabilityDraft | undefined, expected: unknown): void {
  check(expected === undefined || (Number.isSafeInteger(expected) && Number(expected) >= 0), 400, "invalid_image_draft_revision", "草稿版本无效。");
  check(current ? expected === current.revision : expected === undefined || expected === 0, 409, "image_draft_conflict", "图像配置草稿已更新，请载入最新草稿后继续。");
}

/** Drafts may contain incomplete fields, but never credentials or executable objects. */
export function validateImageDraft(config: unknown): asserts config is ImageCapabilityConfiguration {
  const v = asRecord(config);
  checkDraft(v && Object.keys(v).every((k) => CONFIG_FIELDS.has(k)), "图像草稿字段无效；密钥请通过保密输入填写。");
  checkDraft(["openai-image", "gemini-image", "vertex-image", "custom-image"].includes(String(v.adapter)) && typeof v.name === "string" && v.name.length <= 100 && typeof v.modelId === "string" && v.modelId.length <= 200, "图像草稿的接口、名称或模型无效。");
  check(JSON.stringify(config).length <= 48_000, 400, "image_draft_too_large", "图像配置草稿过大。");
  checkDraft((["id", "baseUrl", "modelId", "name"] as const).every((k) => v[k] === undefined || (typeof v[k] === "string" && v[k].length <= 2048)), "图像草稿文本字段无效。");
  if (typeof v.baseUrl === "string") {
    try {
      const ep = new URL(v.baseUrl);
      check(!ep.username && !ep.password && !ep.search && !ep.hash, 400, "image_draft_contains_secret", "接口地址不能包含凭据、查询参数或片段。");
    } catch (err) { if (err instanceof CapabilityError) throw err; }
  }
  checkDraft(v.credentialProviderId === undefined || v.credentialProviderId === null || typeof v.credentialProviderId === "string", "图像连接引用无效。");
  checkDraft((["enabled", "isDefault", "allowTaskGeneration"] as const).every((k) => v[k] === undefined || typeof v[k] === "boolean"), "图像草稿开关无效。");
  checkDraft((["expectedRevision", "maxOutputs"] as const).every((k) => v[k] === undefined || (Number.isSafeInteger(v[k]) && Number(v[k]) >= 0)), "图像草稿数值无效。");
  if (v.defaults !== undefined) {
    const d = asRecord(v.defaults);
    checkDraft(d && DEFAULT_STR_KEYS.every((k) => d[k] === undefined || typeof d[k] === "string") &&
      DEFAULT_NUM_KEYS.every((k) => d[k] === undefined || (typeof d[k] === "number" && Number.isFinite(d[k]))) &&
      (d.grounding === undefined || typeof d.grounding === "boolean") && (d.custom === undefined || isRecord(d.custom)), "默认图像参数的字段类型无效。");
  }
  if (v.routing !== undefined) {
    const r = asRecord(v.routing);
    checkDraft(r && (r.instructions === undefined || typeof r.instructions === "string") &&
      (r.useCases === undefined || (Array.isArray(r.useCases) && r.useCases.every((i) => typeof i === "string"))) &&
      (r.priority === undefined || (typeof r.priority === "number" && Number.isFinite(r.priority))), "图像调用偏好结构无效。");
  }
  try {
    if (v.imageProfile !== undefined) validateImageModelProfile(v.imageProfile as Parameters<typeof validateImageModelProfile>[0]);
    if (v.customAdapter !== undefined) validateCustomImageAdapter(v.customAdapter as Parameters<typeof validateCustomImageAdapter>[0]);
  } catch { throw new CapabilityError(400, "invalid_image_draft", "图像能力或自定义接口声明无效，请检查字段结构。"); }
  const inspect = (node: unknown, depth: number): void => {
    checkDraft(depth <= 14, "图像配置嵌套过深。");
    checkDraft(typeof node !== "number" || Number.isFinite(node), "图像配置包含无效数字。");
    if (!node || typeof node !== "object") return;
    for (const [k, item] of Object.entries(node)) {
      check(!["__proto__", "constructor", "prototype"].includes(k) && !SECRET_FIELDS.has(k.replace(/[-_\s]/g, "").toLowerCase()), 400, "image_draft_contains_secret", "配置不接收密钥、Cookie 或授权头；请使用保密输入。");
      inspect(item, depth + 1);
    }
  };
  inspect(config, 0);
}

function effectiveImageProvider(provider: ProviderCatalogItem): ProviderCatalogItem {
  const api = provider.api ?? [...provider.models, ...(provider.configuredModels ?? [])].map((m) => m.api).find((v): v is typeof IMAGE_PROTOCOLS[number] => IMAGE_PROTOCOLS.some((p) => p === v));
  let baseUrl = provider.baseUrl?.replace(/\/+$/, "");
  if (api === "google-vertex" && baseUrl) { try { baseUrl = resolveVertexImageBaseUrl(baseUrl, provider); } catch {} }
  return compact({ ...provider, api, baseUrl }) as ProviderCatalogItem;
}

function providerConnection(raw: ProviderCatalogItem): ImageProviderConnection {
  const p = effectiveImageProvider(raw);
  let vertexError: string | undefined;
  if (p.api === "google-vertex" && p.baseUrl) {
    try {
      normalizeVertexConfig(p);
      resolveVertexImageBaseUrl(p.baseUrl, p);
    } catch (cause) { vertexError = cause instanceof Error ? cause.message : "Vertex AI 配置无效"; }
  }
  const imageSupported = p.authenticated && p.authType === "api_key" && !!p.baseUrl && (IMAGE_PROTOCOLS as readonly string[]).includes(p.api ?? "") && !vertexError;
  const reason = imageSupported ? undefined : p.authType === "oauth" ? "此订阅授权暂未提供可用的图像接口" : !p.authenticated ? "请先连接此供应商" : !p.baseUrl ? "此连接尚未提供图像接口地址" : vertexError ?? "请通过自定义图像接口接入此协议";
  return compact({ id: p.id, name: p.name, baseUrl: p.baseUrl, api: p.api, authType: p.authType, authenticated: p.authenticated, imageSupported, reason });
}

const findExistingCap = (snap: CapabilitySnapshot, providerId: string, baseUrl: string | undefined, modelId: string) =>
  snap.capabilities.find((c) => c.kind === "image" && c.modelId === modelId && snap.connections.some((conn) => conn.id === c.connectionId && conn.credentialProviderId === providerId && conn.baseUrl === baseUrl));

export class KuloImageConfiguration {
  #o: ImageConfigurationOptions;
  #queues = new Map<string, Promise<unknown>>();
  constructor(options: ImageConfigurationOptions) { this.#o = options; }

  #snap() { return this.#o.harness.snapshot(ImageConfigurationDoc, BACKGROUND_CONTEXT); }
  async #commit<T>(fn: (doc: ImageConfigurationState) => T | Promise<T>, notify = false): Promise<T> {
    const out = await this.#o.harness.commit(async (tx) => fn(await tx.doc(ImageConfigurationDoc)), BACKGROUND_CONTEXT);
    if (notify) await this.#o.onChanged();
    return out;
  }
  async #serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.#queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.#queues.set(key, next);
    try { return await next; } finally { if (this.#queues.get(key) === next) this.#queues.delete(key); }
  }

  async workspace(clientId?: string): Promise<ImageConfigurationWorkspace> {
    const providers = (await this.#o.providers()).map(effectiveImageProvider).filter((p) => !p.builtin || p.authenticated || p.isGateway).map(providerConnection);
    if (!clientId) return { providers };
    clientIdOf(clientId);
    const state = await this.#snap();
    const discovery = state?.discoveries[clientId] ? clone(state.discoveries[clientId]) : undefined;
    if (discovery) {
      const snap = await this.#o.capabilities.snapshot();
      for (const c of discovery.candidates) c.alreadyAdded = Boolean(findExistingCap(snap, c.providerId, c.baseUrl, c.modelId));
    }
    return clone(compact({ providers, draft: state?.drafts[clientId], discovery }));
  }

  async updateDraft(input: ImageDraftUpdateRequest): Promise<ImageCapabilityDraft> {
    const clientId = clientIdOf(input.clientId);
    validateImageDraft(input.config);
    return this.#serial(clientId, () => this.#commit((doc) => {
      const current = doc.drafts[clientId];
      assertRevision(current, input.expectedRevision);
      check(Object.keys(doc.drafts).length < 128 || current, 409, "image_draft_limit", "图像草稿数量已达上限，请先关闭其它配置草稿。");
      const revision = Math.max(doc.draftSequence ?? 0, ...Object.values(doc.drafts).map((d) => d.revision)) + 1;
      check(Number.isSafeInteger(revision), 409, "image_draft_revision_limit", "草稿版本已达上限。");
      doc.draftSequence = revision;
      const result: ImageCapabilityDraft = { id: current?.id ?? `image-draft-${randomUUID()}`, clientId, revision, config: clone(input.config), updatedAt: Date.now() };
      doc.drafts[clientId] = result;
      return clone(result);
    }, true));
  }

  async discardDraft(clientId: string, expectedRevision?: number): Promise<void> {
    clientIdOf(clientId);
    await this.#serial(clientId, () => this.#commit((doc) => {
      if (!doc.drafts[clientId]) return;
      assertRevision(doc.drafts[clientId], expectedRevision);
      delete doc.drafts[clientId];
    }, true));
  }

  async #idempotent<T extends ImageDraftSaveResult | ImageModelImportResult>(key: string, hash: string, run: () => Promise<{ result: T; persist: boolean }>): Promise<T> {
    const receipt = (await this.#snap())?.receipts[key];
    check(!receipt || receipt.fingerprint === hash, 409, "image_setup_command_conflict", "此操作标识已用于另一份配置。");
    if (receipt) return clone(receipt.result) as T;
    const { result, persist } = await run();
    if (persist) {
      await this.#commit((doc) => {
        doc.receipts[key] = { fingerprint: hash, result: clone(result) };
        while (Object.keys(doc.receipts).length > 256) delete doc.receipts[Object.keys(doc.receipts)[0]!];
      });
    }
    return result;
  }

  async saveDraft(input: { clientId: string; expectedRevision: number; commandId: string }): Promise<ImageDraftSaveResult> {
    const clientId = clientIdOf(input.clientId);
    imageSetupIdentifier(input.commandId, "操作标识");
    return this.#serial(clientId, () => {
      const key = `save:${hashOf([clientId, input.commandId])}`;
      return this.#idempotent<ImageDraftSaveResult>(key, hashOf(input), async () => {
        const current = (await this.#snap())?.drafts[clientId];
        assertRevision(current, input.expectedRevision);
        check(current, 404, "image_draft_missing", "图像配置草稿不存在。");
        const capability = await this.#o.capabilities.configure({ ...current.config, commandId: key });
        const conn = await this.#o.capabilities.connection(capability.connectionId);
        const needsSecret = !conn.hasCredential && !(conn.adapter === "custom-image" && conn.customAdapter?.auth.type === "none");
        const result: ImageDraftSaveResult = compact({ capability, input: needsSecret ? await this.#o.capabilities.requestInput(capability.id, "secret", clientId) : undefined });
        await this.#commit((doc) => { if (doc.drafts[clientId]?.revision === current.revision) delete doc.drafts[clientId]; }, true);
        return { result: clone(result), persist: true };
      });
    });
  }

  async discover(clientId: string, providerIds?: string[]): Promise<ImageModelDiscovery> {
    clientIdOf(clientId);
    check(providerIds === undefined || (Array.isArray(providerIds) && providerIds.length <= 64 && providerIds.every((id) => typeof id === "string")), 400, "invalid_image_provider_selection", "供应商选择无效。");
    return this.#serial(clientId, async () => {
      const eligible = (await this.#o.providers()).map(effectiveImageProvider).filter((p) => (!providerIds || providerIds.includes(p.id)) && providerConnection(p).imageSupported);
      check(!providerIds?.some((id) => !eligible.some((p) => p.id === id)), 400, "image_provider_unavailable", "所选供应商未提供可用的图像 API 连接。");
      const snap = await this.#o.capabilities.snapshot();
      const discovery: ImageModelDiscovery = { id: `image-discovery-${randomUUID()}`, clientId, status: "ready", candidates: [], errors: [], createdAt: Date.now() };
      for (let off = 0; off < eligible.length; off += 4) {
        const batch = await Promise.all(eligible.slice(off, off + 4).map(async (provider) => {
          let models = [...provider.models, ...(provider.configuredModels ?? [])];
          let error: string | undefined;
          try {
            const res = await this.#o.discover({ providerId: provider.id, api: provider.api! });
            if (res.ok) models = [...res.models, ...models];
            else error = "无法读取实时模型目录，已保留供应商现有目录";
          } catch { error = "无法读取实时模型目录，已保留供应商现有目录"; }
          const adapted = await discoverImageProviderAdapters(provider, models);
          if (adapted.error) error = adapted.error;
          const candidates = new Map<string, ImageModelCandidate>();
          for (const e of adapted.models) {
            const modelId = e.adapter === "gemini-image" || e.adapter === "vertex-image" ? cleanGoogleImageModelId(e.model.id) : e.model.id;
            if (!MODEL_ID_RE.test(modelId)) continue;
            const id = `image-candidate-${hashOf([provider.id, provider.baseUrl, modelId]).slice(0, 24)}`;
            candidates.set(id, compact({
              id, providerId: provider.id, providerName: redactSensitiveText(provider.name), baseUrl: provider.baseUrl!,
              adapter: e.adapter, modelId, name: redactSensitiveText(e.model.name || modelId),
              alreadyAdded: Boolean(findExistingCap(snap, provider.id, provider.baseUrl, modelId)),
              imageProfile: e.imageProfile, defaults: e.defaults, customAdapter: e.customAdapter, maxOutputs: e.maxOutputs || undefined,
              needsConfiguration: e.needsConfiguration ? true : undefined, configurationReason: e.needsConfiguration ? e.configurationReason : undefined,
              evidence: provider.modelCatalogSource === "preset" ? ("preset" as const) : ("catalog" as const),
            }));
          }
          return { candidates: [...candidates.values()], error, provider };
        }));
        for (const e of batch) {
          discovery.candidates.push(...e.candidates);
          if (e.error) discovery.errors.push({ providerId: e.provider.id, providerName: redactSensitiveText(e.provider.name), error: e.error });
        }
      }
      if (discovery.candidates.length > 512) discovery.candidates.length = 512;
      discovery.status = discovery.errors.length ? "partial" : "ready";
      await this.#commit((doc) => {
        if (Object.keys(doc.discoveries).length >= 128 && !doc.discoveries[clientId]) delete doc.discoveries[Object.keys(doc.discoveries)[0]!];
        doc.discoveries[clientId] = clone(discovery);
      }, true);
      return discovery;
    });
  }

  async importModels(input: { clientId: string; discoveryId: string; candidateIds: string[]; commandId: string; allowTaskGeneration?: boolean }): Promise<ImageModelImportResult> {
    const clientId = clientIdOf(input.clientId);
    imageSetupIdentifier(input.discoveryId);
    imageSetupIdentifier(input.commandId, "操作标识");
    check(input.allowTaskGeneration === undefined || typeof input.allowTaskGeneration === "boolean", 400, "invalid_image_generation_permission", "图像调用许可无效。");
    check(Array.isArray(input.candidateIds) && input.candidateIds.length && input.candidateIds.length <= 128 && new Set(input.candidateIds).size === input.candidateIds.length && input.candidateIds.every((id) => typeof id === "string"), 400, "invalid_image_model_selection", "请选择需要添加的图像模型。");
    return this.#serial("__image-import__", () => {
      const key = `import:${hashOf([clientId, input.commandId])}`;
      return this.#idempotent<ImageModelImportResult>(key, hashOf(input), async () => {
        const discovery = (await this.#snap())?.discoveries[clientId];
        check(discovery && discovery.id === input.discoveryId, 409, "image_discovery_changed", "候选模型已更新，请重新选择。");
        check(input.candidateIds.every((id) => discovery.candidates.some((c) => c.id === id)), 400, "image_candidate_unavailable", "所选模型不在当前供应商目录中。");
        const providers = (await this.#o.providers()).map(effectiveImageProvider);
        const result: ImageModelImportResult = { added: [], errors: [] };
        for (const id of input.candidateIds) {
          const c = discovery.candidates.find((item) => item.id === id)!;
          try {
            check(!c.needsConfiguration, 409, "image_interface_configuration_required", c.configurationReason ?? "请先配置此模型的图像接口。");
            const p = providers.find((item) => item.id === c.providerId);
            check(p && providerConnection(p).imageSupported && p.baseUrl === c.baseUrl, 409, "image_provider_changed", "供应商连接已变化，请重新发现模型。");
            const existing = findExistingCap(await this.#o.capabilities.snapshot(), c.providerId, c.baseUrl, c.modelId);
            result.added.push(existing ?? await this.#o.capabilities.configure(compact({
              commandId: `${key}:${id.slice(-24)}`, name: c.name.slice(0, 100), adapter: c.adapter, modelId: c.modelId, baseUrl: c.baseUrl,
              credentialProviderId: c.providerId, imageProfile: c.imageProfile, defaults: c.defaults, customAdapter: c.customAdapter,
              maxOutputs: c.maxOutputs || undefined, allowTaskGeneration: input.allowTaskGeneration ?? true,
            })));
          } catch (cause) {
            result.errors.push({ candidateId: id, error: cause instanceof CapabilityError ? cause.message : "此模型未能添加，请检查连接后重试。" });
          }
        }
        await this.#o.onChanged();
        return { result, persist: !result.errors.length };
      });
    });
  }
}
