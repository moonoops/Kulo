import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { normalizeProviderBaseUrl } from "./config.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { assertResolvedLocalModelEndpoint, isPrivateLocalModelEndpoint, supportsKeylessLocalModel, type LocalModelDnsLookup } from "./local-model-endpoint.js";
import * as PC from "./provider-connections.js";
import { validateModelImageAndThinking } from "./settings.js";

const cp = PC.clonePlain;
const PROVIDER_FIELDS = new Set(["id", "name", "preset", "api", "baseUrl", "authMode", "models", "vertexProject", "vertexLocation"]);

export interface ModelConfigurationCommit {
  fingerprint: string; clientId: string; draftId: string; draftRevision: number;
  provider: P.CustomProviderConfig; defaultModelId?: string; verifications: P.ModelConfigurationVerification[];
}
interface Cleanup { clientId: string; draftId: string; draftRevision: number; providerId: string; }
interface Baseline { provider: P.CustomProviderConfig | null; defaultProvider?: string; defaultModel?: string; mainBrain?: P.MainBrainConfig }
type ReceiptVal = P.ModelConfigurationSaveResult | { draft: P.ModelConfigurationDraft; verification: P.ModelConfigurationVerification };
interface ConfigState {
  drafts: Record<string, P.ModelConfigurationDraft>; baselines?: Record<string, Baseline>;
  commits: Record<string, ModelConfigurationCommit>;
  receipts: Record<string, { fingerprint: string; result: ReceiptVal; cleanup?: Cleanup }>;
}

export const ModelConfigurationDoc = defineDoc<ConfigState & JsonObject>({
  kind: "kulo.model-configuration", version: 1, scope: "session",
  initial: () => ({ drafts: {}, baselines: {}, commits: {}, receipts: {} }) as ConfigState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});

export class ModelConfigurationError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "ModelConfigurationError"; }
}

export interface LocalModelRegisterRequest {
  name: string; baseUrl: string; api?: P.CustomProviderApi; providerId?: string;
  modelIds?: string[]; setDefaultModelId?: string; verifyModelId?: string; commandId: string;
}
export interface LocalModelRegisterResult {
  providerId: string; name: string; baseUrl: string; api: P.CustomProviderApi; authMode: "api-key" | "none";
  modelIds: string[]; defaultModelId?: string; discoveredCount: number;
  verification?: P.ModelConfigurationVerification; settingsRevision: number;
}
export interface ModelConfigurationOptions {
  harness: Harness; settings: () => P.KuloSettingsView; providers: () => Promise<P.ProviderCatalogItem[]>;
  discover: (req: P.DiscoverModelsRequest) => Promise<P.DiscoverModelsResponse>; probe: P.ModelConfigurationProbe;
  resolveMetadata?: (req: P.ResolveModelMetadataRequest) => Promise<P.ResolveModelMetadataResponse>;
  hasSavedProviderKey?: (providerId: string, baseUrl: string) => Promise<boolean>; lookupDns?: LocalModelDnsLookup;
  saveProvider: (input: {
    provider: P.CustomProviderConfig; expectedSettingsRevision: number; defaultModelId?: string;
    apiKey?: string; operationKey: string; fingerprint: string; commit: ModelConfigurationCommit;
  }) => Promise<P.KuloSettingsView>;
  redact?: (text: string) => string; rememberSecrets?: (values: readonly string[]) => void; onChanged?: () => void | Promise<void>;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const firstDefault = (current: P.PublicModelGatewayConfig, provider: P.CustomProviderConfig) =>
  current.mainBrain || current.defaultModel.trim() ? undefined : provider.models.find(P.isConversationModel)?.id;
function fail(status: number, code: string, msg: string): never { throw new ModelConfigurationError(status, code, msg); }
const validMods = (v: unknown) =>
  Array.isArray(v) && v.length > 0 && v.length <= 5
  && v.every((i) => typeof i === "string" && PC.VALID_MODALITIES.has(i)) && new Set(v).size === v.length;

function modelIdCheck(v: unknown): string {
  if (!PC.isSafeConfigId(v)) fail(400, "invalid_model_configuration_id", "模型配置标识无效。");
  return v;
}
function assertRev(d: P.ModelConfigurationDraft | undefined, exp: unknown): asserts d is P.ModelConfigurationDraft {
  if (!Number.isSafeInteger(exp) || Number(exp) < 1) fail(400, "invalid_model_configuration_revision", "模型草稿版本无效。");
  if (!d || d.revision !== exp) fail(409, "model_configuration_conflict", "模型草稿已更新，请载入最新草稿后继续。");
}
function publicText(v: unknown, label: string, max = 200): string {
  const s = PC.checkPublicText(v, max);
  if (s === null) fail(400, "invalid_model_configuration", `${label}无效。`);
  return s;
}
function endpoint(raw: unknown, api: P.CustomProviderConfig["api"], allowEmpty = false): string {
  if (allowEmpty && raw === "") return "";
  const v = publicText(raw, "接口地址", 2048);
  try { new URL(v); } catch { fail(400, "invalid_model_endpoint", "请输入有效的 HTTP 或 HTTPS 接口地址。"); }
  if (!PC.parseStrictHttpUrl(v)) fail(400, "invalid_model_endpoint", "接口地址不能包含凭据、查询参数或片段。");
  return normalizeProviderBaseUrl(v, api);
}
export function validateConfigurationModel(raw: unknown, api?: P.CustomProviderApi): asserts raw is P.CustomModelConfig {
  if (!isRecord(raw)) fail(400, "invalid_model_configuration", "模型配置无效。");
  if (Object.keys(raw).some((k) => !PC.MODEL_CONFIG_FIELDS.has(k))) fail(400, "invalid_model_configuration_field", "模型包含不支持的字段。");
  const id = publicText(raw.id, "模型 ID");
  if (raw.name !== undefined) publicText(raw.name, "模型名称");
  const isChat = PC.checkCustomModelConstraints(raw, api, (code, msg) => fail(400, code, msg), true);
  if (isChat) {
    for (const k of ["contextWindow", "maxTokens"] as const) {
      if (raw[k] !== undefined && (!Number.isSafeInteger(raw[k]) || Number(raw[k]) < 1 || Number(raw[k]) > 10_000_000)) {
        fail(400, "invalid_model_capacity", "上下文或最大输出必须为 1 到 10000000 之间的整数。");
      }
    }
    if (typeof raw.contextWindow === "number" && typeof raw.maxTokens === "number" && raw.maxTokens > raw.contextWindow) {
      fail(400, "invalid_model_capacity", "最大输出不能超过上下文长度。");
    }
  }
  if ((raw.modalities !== undefined && !validMods(raw.modalities)) || (raw.outputModalities !== undefined && !validMods(raw.outputModalities))) {
    fail(400, "invalid_model_modalities", "模型输入或输出类型无效。");
  }
  if ((raw.reasoning !== undefined && typeof raw.reasoning !== "boolean") || (raw.vision !== undefined && typeof raw.vision !== "boolean")) {
    fail(400, "invalid_model_configuration", "模型能力字段无效。");
  }
  if (raw.thinkingLevels !== undefined && (!Array.isArray(raw.thinkingLevels) || raw.thinkingLevels.length > 12
    || raw.thinkingLevels.some((l) => !isRecord(l) || Object.keys(l).some((k) => k !== "id" && k !== "label" && k !== "value")))) {
    fail(400, "invalid_model_thinking", "思考档位无效。");
  }
  if (raw.thinkingLevelMap !== undefined && (!isRecord(raw.thinkingLevelMap)
    || Object.entries(raw.thinkingLevelMap).some(([k, v]) => !(PC.THINKING_MAP_KEYS as readonly string[]).includes(k) || (v !== null && (typeof v !== "string" || v.length > 100))))) {
    fail(400, "invalid_model_thinking", "思考参数映射无效。");
  }
  validateModelImageAndThinking(raw, id, api, isChat, (code, msg) => fail(400, code, msg));
}

function validateProvider(raw: unknown, allowEmptyEndpoint = false): asserts raw is P.CustomProviderConfig {
  if (!isRecord(raw)) fail(400, "invalid_model_provider", "供应商配置无效。");
  if (Object.keys(raw).some((k) => !PROVIDER_FIELDS.has(k))) fail(400, "invalid_model_provider_field", "供应商只接收公开配置；密钥请通过保密输入填写。");
  modelIdCheck(raw.id);
  publicText(raw.name, "供应商名称", 80);
  if (!(P.CUSTOM_PROVIDER_APIS as readonly unknown[]).includes(raw.api)) fail(400, "invalid_model_protocol", "请选择支持的接口协议。");
  const api = raw.api as P.CustomProviderApi;
  const resolved = endpoint(raw.baseUrl, api, allowEmptyEndpoint);
  if (raw.authMode !== undefined && raw.authMode !== "api-key" && raw.authMode !== "none") fail(400, "invalid_model_auth_mode", "认证模式无效。");
  if (raw.authMode === "none" && resolved && !supportsKeylessLocalModel(resolved, api)) fail(400, "invalid_model_auth_mode", "仅本机或私有局域网 OpenAI 兼容服务支持免密模式。");
  for (const k of ["preset", "vertexProject", "vertexLocation"]) if (raw[k] !== undefined) publicText(raw[k], k, 200);
  if (!Array.isArray(raw.models) || raw.models.length > 256) fail(400, "invalid_model_selection", "模型数量无效。");
  const ids = new Set<string>();
  for (const m of raw.models as unknown[]) {
    validateConfigurationModel(m, api);
    if (ids.has(m.id)) fail(400, "duplicate_model_selection", "模型 ID 不能重复。");
    ids.add(m.id);
  }
  if (JSON.stringify(raw).length > 128_000) fail(400, "model_configuration_too_large", "模型配置过大。");
}

function toDiscoveredModel(item: P.DiscoverModelsResponse["models"][number], api: P.CustomProviderApi, noWebSearch = false): P.CustomModelConfig {
  const m: P.CustomModelConfig = P.isConversationModel(item)
    ? compact({
        id: item.id, name: item.name, contextWindow: item.contextWindow, maxTokens: Math.min(item.maxTokens, item.contextWindow),
        maxInputTokens: item.maxInputTokens,
        reasoning: item.reasoning, thinkingEnabled: item.thinkingEnabled, modalities: [...item.modalities], vision: item.modalities.includes("image"),
        thinkingLevelMap: item.thinkingLevelMap, thinkingLevels: item.thinkingLevels,
        nativeTools: noWebSearch && item.nativeTools?.webSearch ? { webSearch: false } : item.nativeTools ? { ...item.nativeTools } : undefined,
      })
    : compact({
        id: item.id, name: item.name, purpose: item.purpose, protocolAdapter: item.protocolAdapter,
        voices: item.voices?.length ? [...item.voices] : undefined,
        imageProfile: item.imageProfile ? cp(item.imageProfile) : undefined,
        imageDefaults: item.imageDefaults ? cp(item.imageDefaults) : undefined,
      });
  validateConfigurationModel(m, api);
  return m;
}

const draftsForClient = (doc: Readonly<ConfigState> | undefined, cid: string) =>
  Object.entries(doc?.drafts ?? {}).filter(([, d]) => d?.clientId === cid).map(([key, draft]) => ({ key, draft }))
    .sort((a, b) => b.draft.updatedAt - a.draft.updatedAt || a.draft.id.localeCompare(b.draft.id));
const findDraft = (doc: Readonly<ConfigState> | undefined, cid: string, did?: string) => {
  const list = draftsForClient(doc, cid);
  return did !== undefined ? list.find((e) => e.draft.id === modelIdCheck(did)) : list[0];
};

// Preview and execution use identical normalization. No discovery or probes
// happen while a request is waiting for the user.
export function localModelRegistration(input: LocalModelRegisterRequest) {
  modelIdCheck(input.commandId);
  const name = publicText(input.name, "供应商名称", 80);
  const api: P.CustomProviderApi = input.api ?? "openai-completions";
  if (api !== "openai-completions" && api !== "openai-responses") {
    fail(400, "invalid_model_protocol", "本地免密模型直连仅支持 openai-completions 或 openai-responses 协议。");
  }
  const baseUrl = endpoint(input.baseUrl, api);
  if (!supportsKeylessLocalModel(baseUrl, api)) {
    fail(400, "local_model_endpoint_required", "免密模型直连仅支持本机或私有局域网 OpenAI 兼容地址；公网或需要 API Key 的云端接口请使用模型设置页添加。");
  }
  const explicitId = input.providerId?.trim() ? modelIdCheck(input.providerId.trim()) : undefined;
  if (explicitId === "kulo-gateway") {
    fail(400, "model_provider_not_custom", "不能修改默认网关连接；请使用自定义供应商 ID。");
  }
  const reqIds = input.modelIds !== undefined ? [...new Set(input.modelIds.map((id) => publicText(id, "模型 ID")))] : undefined;
  if (reqIds && reqIds.length > 64) fail(400, "invalid_model_selection", "单次最多注册 64 个模型。");
  if (reqIds?.some((id) => !P.isConversationModel({ id }))) {
    fail(400, "invalid_model_purpose", "本地对话模型注册仅支持对话类模型（图像或语音模型请在对应能力页配置）。");
  }
  const setDefaultId = input.setDefaultModelId?.trim() ? publicText(input.setDefaultModelId.trim(), "默认模型 ID") : undefined;
  const verifyId = input.verifyModelId?.trim() ? publicText(input.verifyModelId.trim(), "测试模型 ID") : undefined;
  return compact({ commandId: input.commandId, name, api, baseUrl, providerId: explicitId,
    modelIds: reqIds, setDefaultModelId: setDefaultId, verifyModelId: verifyId });
}

export class KuloModelConfiguration {
  readonly #o: ModelConfigurationOptions;
  readonly #q = new SerialQueue();
  readonly #secrets = new Map<string, { draftId: string; revision: number; origin: string; value: string }>();
  constructor(options: ModelConfigurationOptions) { this.#o = options; }

  #snap() { return this.#o.harness.snapshot(ModelConfigurationDoc, BACKGROUND_CONTEXT); }
  #commitDoc<T>(fn: (doc: ConfigState) => T | Promise<T>) {
    return this.#o.harness.commit(async (tx) => fn(await tx.doc(ModelConfigurationDoc)), BACKGROUND_CONTEXT);
  }
  async #draft(cid: string, did?: string) { return findDraft(await this.#snap(), cid, did)?.draft; }
  async #clientDrafts(cid: string) { return draftsForClient(await this.#snap(), cid).map((e) => e.draft); }
  #redact(t: string) { return P.redactSensitiveText(this.#o.redact?.(t) ?? t); }
  #assertPublic(v: unknown) {
    if (PC.hasRedactedSecret(v, this.#o.redact)) {
      fail(400, "model_catalog_contains_secret", "模型资料包含受保护内容，已拒绝保存；请检查服务返回的公开目录。");
    }
  }
  #secret(d: P.ModelConfigurationDraft) {
    const s = this.#secrets.get(d.id);
    return s?.draftId === d.id && d.provider.baseUrl && s.origin === PC.getOriginSafe(d.provider.baseUrl) ? s.value : undefined;
  }
  async #public(d: P.ModelConfigurationDraft, all?: P.ProviderCatalogItem[]): Promise<P.ModelConfigurationDraft> {
    const ex = (all ?? await this.#o.providers()).find((i) => i.id === d.provider.id);
    const sameOrigin = Boolean(ex?.baseUrl && d.provider.baseUrl && PC.isSameOrigin(ex.baseUrl, d.provider.baseUrl));
    return cp({ ...d, hasCredential: Boolean(this.#secret(d) || (ex?.authenticated && sameOrigin)) });
  }
  #safeError(cause: unknown, secret?: string) {
    const m = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "模型操作失败，请重试。";
    return this.#redact(secret ? m.split(secret).join("[已隐藏]") : m).slice(0, 1000);
  }

  async #runProbe(req: Parameters<P.ModelConfigurationProbe>[0], modelId: string, secret?: string, signal?: AbortSignal): Promise<P.ModelConfigurationVerification> {
    const t0 = Date.now();
    try {
      const r = await this.#o.probe(req, signal);
      return compact({
        modelId, kind: "text-call" as const, ok: r.ok, checkedAt: Date.now(), latencyMs: r.latencyMs,
        error: !r.ok ? this.#safeError(r.error || r.title || "文本调用未通过。", secret) : undefined,
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      return { modelId, kind: "text-call", ok: false, checkedAt: Date.now(), latencyMs: Date.now() - t0, error: this.#safeError(cause, secret) };
    }
  }

  async workspace(clientId: string): Promise<P.ModelConfigurationWorkspace> {
    modelIdCheck(clientId);
    const all = await this.#o.providers();
    const providers = all.filter((i) => !i.builtin && !i.isGateway && i.authType !== "oauth")
      .map(({ id, name, authenticated, builtin, isGateway, authType, api, baseUrl }) => ({
        id, name: this.#redact(name), authenticated, builtin, isGateway, authType, api, baseUrl: baseUrl ? this.#redact(baseUrl) : undefined,
      }));
    this.#assertPublic(providers);
    const drafts = await Promise.all((await this.#clientDrafts(clientId)).map((d) => this.#public(d, all)));
    return compact({
      providers, presets: PC.MAINSTREAM_PROVIDER_PRESETS.map(({ id, name, api, baseUrl }) => ({ id, name, api, baseUrl })),
      draft: drafts[0], drafts: drafts.length ? drafts : undefined,
    });
  }

  async #store(draft: P.ModelConfigurationDraft, baseline?: Baseline) {
    draft.hasCredential = false;
    this.#assertPublic(draft);
    await this.#commitDoc((doc) => {
      const legacy = Object.entries(doc.drafts).find(([k, e]) => k !== draft.id && e?.id === draft.id)?.[0];
      if (legacy) delete doc.drafts[legacy];
      if (Object.keys(doc.drafts).length >= 128 && !doc.drafts[draft.id]) fail(409, "model_configuration_limit", "模型草稿数量已达上限，请关闭其它草稿。");
      doc.drafts[draft.id] = cp(draft);
      if (baseline !== undefined) { doc.baselines ??= {}; doc.baselines[draft.id] = cp(baseline); }
    });
    await this.#o.onChanged?.();
    return this.#public(draft);
  }

  async prepare(input: P.ModelConfigurationPrepareRequest): Promise<P.ModelConfigurationDraft> {
    const cid = modelIdCheck(input.clientId);
    return this.#q.run(async () => {
      const cur = await this.#clientDrafts(cid);
      if (cur.length >= 8) fail(409, "model_configuration_limit", "当前窗口模型草稿数量已达上限，请先保存或取消部分草稿。");
      if (input.providerId && cur.some((i) => i.provider.id === input.providerId)) fail(409, "model_draft_exists", "此连接已有配置草稿，请继续编辑或取消当前草稿。");
      const settings = this.#o.settings().blocks.model;
      const preset = input.preset ? PC.PRESET_BY_ID.get(input.preset) : undefined;
      if (input.preset && !preset) fail(400, "unknown_model_provider_preset", "此供应商预设不存在，请提供公开接口地址和协议。");
      const ex = input.providerId ? settings.value.customProviders?.find((i) => i.id === input.providerId) : undefined;
      if (input.providerId && !ex) fail(400, "model_provider_not_custom", "请选择已有自定义 API 供应商；订阅登录使用原有授权流程。");
      const provider: P.CustomProviderConfig = ex ? cp(ex) : compact({
        id: `api-${randomUUID()}`, name: input.name?.trim() || preset?.name || "自定义供应商",
        api: input.api ?? preset?.api ?? "openai-completions", baseUrl: input.baseUrl?.trim() ?? preset?.baseUrl ?? "",
        models: [], preset: preset?.id,
      });
      if (input.api) provider.api = input.api;
      if (input.baseUrl !== undefined) provider.baseUrl = input.baseUrl.trim();
      if (input.name !== undefined) provider.name = input.name.trim();
      validateProvider(provider, true);
      if (provider.baseUrl) provider.baseUrl = endpoint(provider.baseUrl, provider.api);
      return this.#store(compact({
        id: `model-draft-${randomUUID()}`, clientId: cid, revision: 1, settingsRevision: settings.revision, provider,
        existingProvider: Boolean(ex), selectedModelIds: provider.models.map((m) => m.id),
        defaultModelId: !settings.value.mainBrain && settings.value.defaultProvider === provider.id && provider.models.some((m) => m.id === settings.value.defaultModel)
          ? settings.value.defaultModel : undefined,
        candidates: provider.models.map((model) => ({ model, evidence: "configured" as const })),
        verifications: [], hasCredential: false, updatedAt: Date.now(),
      }), compact({
        provider: ex ? cp(ex) : null, defaultProvider: settings.value.defaultProvider,
        defaultModel: settings.value.defaultModel, mainBrain: settings.value.mainBrain,
      }));
    });
  }

  async updateDraft(input: P.ModelConfigurationUpdateRequest): Promise<P.ModelConfigurationDraft> {
    const cid = modelIdCheck(input.clientId);
    validateProvider(input.provider, true);
    const sel = input.selectedModelIds;
    if (!Array.isArray(sel) || sel.length > 256 || sel.some((i) => typeof i !== "string") || new Set(sel).size !== sel.length) {
      fail(400, "invalid_model_selection", "模型选择无效。");
    }
    return this.#q.run(async () => {
      const cur = await this.#draft(cid, input.draftId);
      assertRev(cur, input.expectedRevision);
      if (cur.provider.id !== input.provider.id) fail(400, "model_provider_identity_changed", "不能更换草稿所属供应商。");
      const provider = cp(input.provider);
      if (provider.baseUrl) provider.baseUrl = endpoint(provider.baseUrl, provider.api);
      if (sel.some((id) => !provider.models.some((i) => i.id === id))) fail(400, "invalid_model_selection", "所选模型不在草稿中。");
      if (input.defaultModelId) {
        if (!sel.includes(input.defaultModelId)) fail(400, "invalid_default_model", "默认模型必须包含在所选模型中。");
        const def = provider.models.find((i) => i.id === input.defaultModelId);
        if (def && !P.isConversationModel(def)) fail(400, "invalid_default_model", "默认对话模型只能选择 Chat 类型模型。");
      }
      const epChanged = cur.provider.api !== provider.api || cur.provider.baseUrl !== provider.baseUrl;
      if (cur.provider.baseUrl && (!provider.baseUrl || !PC.isSameOrigin(cur.provider.baseUrl, provider.baseUrl))) this.#secrets.delete(cur.id);
      const candidates: P.ModelConfigurationCandidate[] = provider.models.map((model) => {
        const prev = cur.candidates.find((e) => e.model.id === model.id);
        return compact({
          model, evidence: epChanged || !same(model, prev?.model) ? ("manual" as const) : (prev?.evidence ?? ("manual" as const)),
          catalogModel: !epChanged ? prev?.catalogModel : undefined,
        });
      });
      return this.#store({
        ...cur, provider, selectedModelIds: [...sel], defaultModelId: input.defaultModelId || undefined, candidates,
        verifications: epChanged || !same(cur.provider.models, provider.models) ? [] : cur.verifications,
        revision: cur.revision + 1, updatedAt: Date.now(),
      });
    });
  }

  async supplyCredential(input: { clientId: string; draftId?: string; expectedRevision: number; apiKey: string }) {
    const cid = modelIdCheck(input.clientId);
    const trimmed = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (!trimmed || input.apiKey.length > 16_384 || /[\x00-\x20\x7f]/.test(trimmed)) fail(400, "invalid_model_credential", "请输入有效的 API Key。");
    return this.#q.run(async () => {
      const cur = await this.#draft(cid, input.draftId);
      assertRev(cur, input.expectedRevision);
      endpoint(cur.provider.baseUrl, cur.provider.api);
      this.#o.rememberSecrets?.([trimmed]);
      this.#secrets.set(cur.id, { draftId: cur.id, revision: cur.revision + 1, origin: new URL(cur.provider.baseUrl).origin, value: trimmed });
      return this.#store({ ...cur, revision: cur.revision + 1, verifications: [], updatedAt: Date.now() });
    });
  }

  async discover(clientId: string, expectedRevision: number, draftId?: string) {
    modelIdCheck(clientId);
    return this.#q.run(async () => {
      const cur = await this.#draft(clientId, draftId);
      assertRev(cur, expectedRevision);
      const baseUrl = endpoint(cur.provider.baseUrl, cur.provider.api);
      const secret = this.#secret(cur);
      let res: P.DiscoverModelsResponse;
      try {
        res = await this.#o.discover(compact({
          providerId: cur.existingProvider ? cur.provider.id : undefined, api: cur.provider.api, baseUrl, apiKey: secret,
          preset: cur.provider.preset, vertexProject: cur.provider.vertexProject, vertexLocation: cur.provider.vertexLocation, refreshMetadata: true,
        }));
      } catch (cause) { fail(400, "model_discovery_failed", this.#safeError(cause, secret)); }
      if (!res.ok) fail(400, "model_discovery_failed", this.#safeError(res.error || "未能读取供应商模型目录。", secret));
      const cands = new Map(cur.candidates.map((e) => [e.model.id, e]));
      for (const item of res.models.slice(0, 256)) {
        this.#assertPublic(item);
        const model = toDiscoveredModel(item, cur.provider.api);
        const cfg = cur.provider.models.find((e) => e.id === item.id);
        cands.set(item.id, { model: cfg ?? model, catalogModel: model, evidence: cfg ? (cur.candidates.find((e) => e.model.id === item.id)?.evidence ?? "configured") : "catalog" });
      }
      const entries = [...cands.values()].slice(0, 256);
      return this.#store({
        ...cur, candidates: entries, provider: { ...cur.provider, models: entries.map((e) => e.model) },
        revision: cur.revision + 1, updatedAt: Date.now(),
      });
    });
  }

  async #runIdempotent<T extends ReceiptVal>(
    prefix: string, cid: string, cmdId: string, input: unknown,
    work: (ctx: { key: string; fp: string; snap: Readonly<ConfigState> | undefined }) => Promise<{ result: T; stored?: ReceiptVal; cleanup?: Cleanup }>,
  ): Promise<T> {
    return this.#q.run(async () => {
      const key = `${prefix}:${PC.sha256Json([cid, cmdId])}`;
      const fp = PC.sha256Json(input);
      const snap = await this.#snap();
      const prev = snap?.receipts[key];
      if (prev && prev.fingerprint !== fp) fail(409, "model_configuration_command_conflict", "此操作标识已用于另一份配置。");
      if (prev) {
        if (prev.cleanup) await this.#finishSavedDraft(prev.cleanup);
        return cp(prev.result) as T;
      }
      const { result, stored, cleanup } = await work({ key, fp, snap });
      await this.#commitDoc((doc) => {
        doc.receipts[key] = compact({ fingerprint: fp, result: cp(stored ?? result), cleanup });
        if (doc.commits) delete doc.commits[key];
        while (Object.keys(doc.receipts).length > 256) delete doc.receipts[Object.keys(doc.receipts)[0]!];
      });
      if (cleanup) await this.#finishSavedDraft(cleanup);
      return cp(result);
    });
  }

  async #finishSavedDraft(c: Cleanup) {
    const matches = (d: P.ModelConfigurationDraft | undefined) => d?.id === c.draftId && d.revision === c.draftRevision && d.provider.id === c.providerId;
    if (matches(await this.#draft(c.clientId, c.draftId))) {
      await this.#commitDoc((doc) => {
        const found = findDraft(doc, c.clientId, c.draftId);
        if (found && matches(found.draft)) { delete doc.drafts[found.key]; if (doc.baselines) delete doc.baselines[c.draftId]; }
      });
    }
    const staged = this.#secrets.get(c.draftId);
    if (staged?.draftId === c.draftId && staged.revision <= c.draftRevision) this.#secrets.delete(c.draftId);
    await this.#o.onChanged?.();
  }

  async test(input: { clientId: string; draftId?: string; expectedRevision: number; modelId: string; commandId: string }, signal?: AbortSignal) {
    const cid = modelIdCheck(input.clientId);
    modelIdCheck(input.commandId);
    publicText(input.modelId, "模型 ID");
    return this.#runIdempotent<{ draft: P.ModelConfigurationDraft; verification: P.ModelConfigurationVerification }>("test", cid, input.commandId, input, async ({ snap }) => {
      const cur = findDraft(snap, cid, input.draftId)?.draft;
      assertRev(cur, input.expectedRevision);
      if (!cur.selectedModelIds.includes(input.modelId)) fail(400, "model_not_selected", "请先选择需要测试的模型。");
      const baseUrl = endpoint(cur.provider.baseUrl, cur.provider.api);
      const secret = this.#secret(cur);
      const hasExisting = cur.existingProvider && (await this.#public(cur)).hasCredential;
      if (!secret && !hasExisting && !supportsKeylessLocalModel(baseUrl, cur.provider.api)) {
        fail(400, "model_test_credential_required", "请先通过保密输入提供此连接的 API Key，再执行文本测试。");
      }
      const probeReq = compact({
        providerId: cur.existingProvider ? cur.provider.id : undefined,
        api: cur.provider.api,
        apiMode: cur.provider.api,
        baseUrl,
        model: input.modelId,
        apiKey: secret,
        vertexProject: cur.provider.vertexProject,
        vertexLocation: cur.provider.vertexLocation,
      });
      const verification = await this.#runProbe(probeReq, input.modelId, secret, signal);
      const draft = await this.#store({
        ...cur, revision: cur.revision + 1,
        verifications: [...cur.verifications.filter((i) => i.modelId !== input.modelId), verification], updatedAt: Date.now(),
      });
      return { result: { draft, verification }, stored: { draft: { ...draft, hasCredential: false }, verification } };
    });
  }

  async save(input: { clientId: string; draftId?: string; expectedRevision: number; commandId: string }): Promise<P.ModelConfigurationSaveResult> {
    const cid = modelIdCheck(input.clientId);
    modelIdCheck(input.commandId);
    return this.#runIdempotent<P.ModelConfigurationSaveResult>("save", cid, input.commandId, input, async ({ key, fp, snap }) => {
      const rem = snap?.commits?.[key];
      if (rem && rem.fingerprint !== fp) fail(409, "model_configuration_command_conflict", "此操作标识已用于另一份配置。");
      const cur = findDraft(snap, cid, input.draftId)?.draft;
      let expectedRev = cur?.settingsRevision ?? 0;
      if (!rem) {
        assertRev(cur, input.expectedRevision);
        validateProvider(cur.provider);
        if (!cur.selectedModelIds.length) fail(400, "empty_model_selection", "请至少选择一个模型。");
        const live = this.#o.settings().blocks.model;
        if (live.revision !== cur.settingsRevision) {
          const bl = snap?.baselines?.[cur.id];
          const liveP = live.value.customProviders?.find((i) => i.id === cur.provider.id) ?? null;
          const pOk = Boolean(bl) && same(liveP, bl!.provider);
          const dOk = !cur.defaultModelId || (bl !== undefined && live.value.defaultProvider === bl.defaultProvider
            && live.value.defaultModel === bl.defaultModel && same(live.value.mainBrain, bl.mainBrain));
          if (!pOk || !dOk) fail(409, "model_settings_changed", "模型设置已被其他操作修改，请重新创建草稿。");
          expectedRev = live.revision;
        }
      }
      const secret = !rem && cur ? this.#secret(cur) : undefined;
      let provider: P.CustomProviderConfig;
      if (rem) provider = rem.provider;
      else {
        provider = { ...cp(cur!.provider), models: cur!.provider.models.filter((m) => cur!.selectedModelIds.includes(m.id)) };
        if (secret || (provider.authMode === "none" && !supportsKeylessLocalModel(provider.baseUrl, provider.api))) delete provider.authMode;
        if (!secret && provider.authMode !== "none" && supportsKeylessLocalModel(provider.baseUrl, provider.api)) {
          const hasKey = cur!.existingProvider
            ? (this.#o.hasSavedProviderKey ? await this.#o.hasSavedProviderKey(provider.id, provider.baseUrl) : (await this.#public(cur!)).hasCredential)
            : false;
          if (!hasKey) provider.authMode = "none";
        }
      }
      const commit: ModelConfigurationCommit = rem ?? compact({
        fingerprint: fp, clientId: cid, draftId: cur!.id, draftRevision: cur!.revision, provider,
        defaultModelId: cur!.defaultModelId ?? firstDefault(this.#o.settings().blocks.model.value, provider), verifications: cp(cur!.verifications),
      });
      let settings: P.KuloSettingsView;
      try {
        settings = await this.#o.saveProvider(compact({
          provider, expectedSettingsRevision: expectedRev, defaultModelId: commit.defaultModelId,
          operationKey: key, fingerprint: fp, commit, apiKey: secret,
        }));
      } catch (cause) {
        fail(400, (await this.#snap())?.commits?.[key] ? "model_configuration_save_failed" : "model_configuration_not_saved", this.#safeError(cause, secret));
      }
      const result: P.ModelConfigurationSaveResult = {
        providerId: provider.id, modelIds: provider.models.map((m) => m.id),
        defaultModelId: commit.defaultModelId, settings, verifications: cp(commit.verifications),
      };
      return { result, cleanup: { clientId: cid, draftId: commit.draftId, draftRevision: commit.draftRevision, providerId: provider.id } };
    });
  }

  async discard(cid: string, expectedRevision: number, draftId?: string) {
    modelIdCheck(cid);
    await this.#q.run(async () => {
      const cur = await this.#draft(cid, draftId);
      assertRev(cur, expectedRevision);
      await this.#commitDoc((doc) => { const f = findDraft(doc, cid, cur.id); if (f) delete doc.drafts[f.key]; if (doc.baselines) delete doc.baselines[cur.id]; });
      this.#secrets.delete(cur.id);
      await this.#o.onChanged?.();
    });
  }

  #resolveLocal(providers: readonly P.CustomProviderConfig[] | undefined, explicitId: string | undefined, api: P.CustomProviderApi, origin: string, afterLock: boolean) {
    const ex = explicitId
      ? providers?.find((i) => i.id === explicitId)
      : providers?.find((i) => !i.preset && i.api === api && PC.getOriginSafe(i.baseUrl) === origin);
    if (explicitId && !ex) fail(400, "model_provider_not_custom", afterLock ? "指定的自定义供应商已不存在。" : "指定的自定义供应商不存在；请省略 provider_id 以新建连接。");
    if (explicitId && ex && (ex.preset || !isPrivateLocalModelEndpoint(ex.baseUrl))) {
      fail(400, "model_provider_not_local", afterLock ? "不能使用本地模型注册接口覆盖云端或预设供应商。" : "不能使用本地模型注册接口覆盖云端或预设供应商；请省略 provider_id 以新建本地连接。");
    }
    return ex;
  }

  async registerLocalProvider(input: LocalModelRegisterRequest, signal?: AbortSignal, expectedRevision?: number): Promise<LocalModelRegisterResult> {
    const { name, api, baseUrl, providerId: explicitId, modelIds: reqIds, setDefaultModelId: setDefaultId, verifyModelId: verifyId } = localModelRegistration(input);
    const requireRevision = (revision: number) => {
      if (expectedRevision !== undefined && revision !== expectedRevision)
        fail(409, "settings_changed", "模型设置已发生变化，请重新发起注册。");
    };
    requireRevision(this.#o.settings().blocks.model.revision);
    await assertResolvedLocalModelEndpoint(baseUrl, this.#o.lookupDns);
    signal?.throwIfAborted();

    const origin = new URL(baseUrl).origin;
    const preEx = this.#resolveLocal(this.#o.settings().blocks.model.value.customProviders, explicitId, api, origin, false);
    let discErr: string | undefined;
    const disc = new Map<string, P.CustomModelConfig>();
    try {
      const res = await this.#o.discover(compact({ providerId: preEx?.id, api, baseUrl, refreshMetadata: false }));
      if (res.ok) {
        for (const item of res.models.slice(0, 256)) {
          if (!P.isConversationModel(item)) continue;
          this.#assertPublic(item);
          disc.set(item.id, toDiscoveredModel(item, api, true));
        }
      } else discErr = this.#safeError(res.error || "未能从 /models 读取模型列表。");
    } catch (cause) { discErr = this.#safeError(cause); }

    const targets: P.CustomModelConfig[] = [];
    if (reqIds?.length) {
      for (const id of reqIds) {
        const hit = disc.get(id);
        if (hit) { targets.push(hit); continue; }
        let enriched: P.CustomModelConfig = { id, name: id };
        if (this.#o.resolveMetadata) {
          try { const meta = await this.#o.resolveMetadata({ api, baseUrl, modelId: id }); if (P.isConversationModel(meta.model)) enriched = toDiscoveredModel(meta.model, api, true); } catch {}
        }
        validateConfigurationModel(enriched, api);
        targets.push(enriched);
      }
    } else targets.push(...disc.values());
    if (!targets.length) {
      fail(400, "local_model_discovery_empty", discErr
        ? `未能从 ${baseUrl} 发现可用对话模型：${discErr}`
        : `目标地址 ${baseUrl} 未返回任何可用对话模型，请确认推理服务已加载模型或显式传入 model_ids。`);
    }
    const targetIds = new Set(targets.map((m) => m.id));
    const hasModel = (id: string) => targetIds.has(id) || Boolean(preEx?.models.some((m) => m.id === id && P.isConversationModel(m)));
    if (setDefaultId && !hasModel(setDefaultId)) fail(400, "invalid_default_model", `默认模型「${setDefaultId}」不在本次注册的对话模型列表中。`);

    const mustProbe = disc.size === 0;
    const probeTarget = verifyId ?? (mustProbe ? targets[0]!.id : undefined);
    let verification: P.ModelConfigurationVerification | undefined;
    if (probeTarget) {
      if (!hasModel(probeTarget)) fail(400, "model_not_selected", `待测试模型「${probeTarget}」不在本次注册的对话模型列表中。`);
      const probe = compact({
        providerId: preEx?.id, api, apiMode: api, baseUrl, model: probeTarget,
      });
      verification = await this.#runProbe(probe, probeTarget, undefined, signal);
      if (mustProbe && !verification.ok) {
        fail(400, "local_model_unreachable", `无法连通本地模型服务 ${baseUrl}（${verification.error ?? "连通测试未通过"}），未写入模型配置。`);
      }
    }

    return this.#q.run(async () => {
      const liveBlock = this.#o.settings().blocks.model;
      requireRevision(liveBlock.revision);
      const liveEx = this.#resolveLocal(liveBlock.value.customProviders, explicitId, api, origin, true);
      const providerId = liveEx?.id ?? `api-${randomUUID()}`;
      const hasKey = liveEx ? Boolean(await this.#o.hasSavedProviderKey?.(providerId, baseUrl)) : false;
      const merged = new Map<string, P.CustomModelConfig>((liveEx?.models ?? []).map((m) => [m.id, cp(m)]));
      for (const c of targets) merged.set(c.id, merged.has(c.id) ? { ...c, ...merged.get(c.id)! } : c);
      const provider: P.CustomProviderConfig = compact({
        id: providerId, name, api, baseUrl, authMode: hasKey ? undefined : ("none" as const), models: [...merged.values()].slice(0, 256),
      });
      validateProvider(provider);
      const effectiveDefault = setDefaultId ?? firstDefault(liveBlock.value, provider);
      const key = `local-register:${PC.sha256Json([input.commandId])}`;
      const fp = PC.sha256Json({ providerId, name, api, baseUrl, models: provider.models.map((m) => m.id), defaultModelId: effectiveDefault });
      const commit: ModelConfigurationCommit = compact({
        fingerprint: fp, clientId: "local-register", draftId: `local-register-${providerId}`, draftRevision: 1,
        provider, defaultModelId: effectiveDefault, verifications: verification ? [verification] : [],
      });
      const saved = await this.#o.saveProvider({
        provider, expectedSettingsRevision: liveBlock.revision, defaultModelId: effectiveDefault, operationKey: key, fingerprint: fp, commit,
      });
      return compact({
        providerId, name: provider.name, baseUrl: provider.baseUrl, api: provider.api, authMode: provider.authMode ?? "api-key",
        modelIds: provider.models.map((m) => m.id), defaultModelId: effectiveDefault, discoveredCount: disc.size,
        verification, settingsRevision: saved.blocks.model.revision,
      });
    });
  }
}
