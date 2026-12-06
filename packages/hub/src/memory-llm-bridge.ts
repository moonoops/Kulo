import fs from "node:fs";
import path from "node:path";
import type http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Api, AssistantMessage, Context, ImageContent, Message, Model, Models, TextContent } from "@earendil-works/pi-ai";
import type {
  HindsightEmbeddingsModel, HindsightEmbeddingsProvider, HindsightModelProvider,
  HindsightRerankerModel, HindsightRerankerProvider, HindsightServiceModel,
} from "@kulo/protocol";
import { writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";
import {
  ZERO_TOOL_THINKING_HEADROOM_TOKENS, isGoogleThinkingApi,
  resolveZeroToolThinkingLevel, suppressGoogleThoughtSummaries,
} from "./zero-tool-thinking.js";

export const MEMORY_LLM_BRIDGE_OWNER = "kulo-memory-llm-bridge-v1";
export const MEMORY_LLM_BRIDGE_FILENAME = "memory-llm-bridge.json";
export const MEMORY_LLM_BRIDGE_PATH = "/api/internal/memory-llm/call";

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ANTHROPIC_STRIP = new Set(["maxItems", "minLength", "maxLength"]);
const SCHEMA_MAPS = new Set(["$defs", "definitions", "properties", "patternProperties"]);
const ALLOWED_KEYS = new Set(["providerId", "modelId", "messages", "responseSchema", "maxCompletionTokens", "temperature", "scope"]);
const NATIVE_APIS = new Set<Api>([
  "google-vertex", "google-generative-ai", "openai-completions",
  "openai-responses", "openai-codex-responses", "azure-openai-responses", "anthropic-messages",
]);
const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
export const CTRL_RE = /[\x00-\x1f\x7f]/;
const DATA_IMG_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/;
const SECRET_KEYS = new Set(["apikey", "api_key", "secret", "token", "key", "password", "authorization"]);

export function parseHttpUrl(
  raw: string, onBad: (kind: "syntax" | "auth" | "https") => never, remoteHttps = false,
): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { onBad("syntax"); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) onBad("auth");
  if (remoteHttps && u.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) onBad("https");
  return u.toString().replace(/\/+$/, "");
}

export type LocalHindsightModel = HindsightServiceModel;
export const MODEL_DEFAULT_URLS: Record<Exclude<HindsightModelProvider, "kulo">, string> = {
  openai: "https://api.openai.com", anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com", groq: "https://api.groq.com", ollama: "http://localhost:11434",
};
export interface RemoteServiceProviderSpec {
  envPrefix: string; defaultModel: string; defaultUrl: string; hasBaseUrl?: boolean; dimsKey?: string;
}
const rs = (envPrefix: string, defaultModel: string, defaultUrl: string, hasBaseUrl?: boolean, dimsKey?: string): RemoteServiceProviderSpec =>
  compact({ envPrefix, defaultModel, defaultUrl, hasBaseUrl, dimsKey });
export const EMBEDDINGS_REMOTE_SPECS: Partial<Record<HindsightEmbeddingsProvider, RemoteServiceProviderSpec>> = {
  openai: rs("OPENAI", "text-embedding-3-small", MODEL_DEFAULT_URLS.openai, true, "HINDSIGHT_API_EMBEDDINGS_OPENAI_DIMENSIONS"),
  google: rs("GEMINI", "gemini-embedding-001", MODEL_DEFAULT_URLS.gemini, false, "HINDSIGHT_API_EMBEDDINGS_GEMINI_OUTPUT_DIMENSIONALITY"),
  cohere: rs("COHERE", "embed-multilingual-v3.0", "https://api.cohere.com", true, "HINDSIGHT_API_EMBEDDINGS_COHERE_OUTPUT_DIMENSIONS"),
};
export const RERANKER_REMOTE_SPECS: Partial<Record<HindsightRerankerProvider, RemoteServiceProviderSpec>> = {
  cohere: rs("COHERE", "rerank-multilingual-v3.0", "https://api.cohere.com", true),
  siliconflow: rs("SILICONFLOW", "BAAI/bge-reranker-v2-m3", "https://api.siliconflow.cn", true),
  alibaba: rs("ALIBABA", "qwen3-rerank", "https://dashscope.aliyuncs.com"),
  zeroentropy: rs("ZEROENTROPY", "zerank-2", "https://api.zeroentropy.dev", true),
};
export const DEFAULT_LOCAL_EMBEDDINGS: HindsightEmbeddingsModel = { provider: "onnx", model: "intfloat/multilingual-e5-small", dimensions: 384 };
export const DEFAULT_LOCAL_RERANKER: HindsightRerankerModel = { provider: "onnx", model: "hindsight-ai/hs-rerank-1" };
export const ONNX_EMBEDDINGS_MODEL_ALIASES: Readonly<Record<string, string>> = { "BAAI/bge-small-zh-v1.5": "Xenova/bge-small-zh-v1.5" };
export const ONNX_RERANKER_MODEL_ALIASES: Readonly<Record<string, string>> = { "BAAI/bge-reranker-v2-m3": "onnx-community/bge-reranker-v2-m3-ONNX" };
export const normalizeOnnxEmbeddingsModel = (m: string) => ONNX_EMBEDDINGS_MODEL_ALIASES[m] ?? m;
export const normalizeOnnxRerankerModel = (m: string) => ONNX_RERANKER_MODEL_ALIASES[m] ?? m;

export const HINDSIGHT_SUB_SPECS = {
  EMBEDDINGS: {
    code: "invalid_memory_embeddings", label: "向量模型（Embedding）", allowDims: true,
    providers: new Set(["onnx", "tei", ...Object.keys(EMBEDDINGS_REMOTE_SPECS)]),
    specs: EMBEDDINGS_REMOTE_SPECS as Partial<Record<string, RemoteServiceProviderSpec>>,
    def: DEFAULT_LOCAL_EMBEDDINGS, norm: normalizeOnnxEmbeddingsModel,
  },
  RERANKER: {
    code: "invalid_memory_reranker", label: "重排模型（Rerank）", allowDims: false,
    providers: new Set(["onnx", "rrf", "tei", ...Object.keys(RERANKER_REMOTE_SPECS)]),
    specs: RERANKER_REMOTE_SPECS as Partial<Record<string, RemoteServiceProviderSpec>>,
    def: DEFAULT_LOCAL_RERANKER, norm: normalizeOnnxRerankerModel,
  },
} as const;
const MODEL_SPEC = { code: "invalid_memory_model", label: "理解模型", providers: new Set(["kulo", ...Object.keys(MODEL_DEFAULT_URLS)]), reqModel: true } as const;

const STARTUP_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:NO_SUCHFILE|NoSuchFile).*\.onnx\b|\.onnx\b.*(?:NO_SUCHFILE|NoSuchFile)/is, "所选本机 ONNX 模型仓库缺少 onnx/model.onnx 文件，请更换模型后重试。"],
  [/Configured ONNX embedding dimension/i, "向量模型维度与所选 ONNX 模型实际输出维度不一致，请留空自动检测或更正后重试。"],
  [/ONNX reranker .* expected 1 or 2/i, "所选本机 ONNX 重排模型输出格式不受支持，请更换其他重排模型。"],
  [/RepositoryNotFoundError|EntryNotFoundError|GatedRepoError|LocalEntryNotFoundError/i, "无法下载所选本机 ONNX 模型，请检查模型名称与网络后重试。"],
  [/Address already in use|Errno (?:48|98)\b/i, "Hindsight 本机服务监听端口已被占用，请重试部署。"],
  [/ModuleNotFoundError|ImportError/i, "Hindsight 运行环境缺少依赖组件，请卸载（可保留数据）后重新部署。"],
  [/Kulo memory bridge|KULO_HINDSIGHT_MODEL_PROVIDER_ID/i, "Hindsight 无法连接 Kulo 模型桥接服务，请检查所选理解模型后重试。"],
];
export function diagnoseHindsightStartupFailure(logSlice: string): string | undefined {
  const n = logSlice ? logSlice.split("Application startup failed. Exiting.").length - 1 : 0;
  return n <= 0 ? undefined
    : STARTUP_RULES.find(([re]) => re.test(logSlice))?.[1]
      ?? (n >= 2 ? "Hindsight 启动失败并提前退出，请检查模型配置与服务日志后重试。" : undefined);
}
export class HindsightServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HindsightServiceError";
  }
}

export const originForHindsightModel = (m: LocalHindsightModel) =>
  m.provider === "kulo" ? `kulo:${m.connectionId ?? ""}` : new URL(m.baseUrl || MODEL_DEFAULT_URLS[m.provider]).origin;
export const originForHindsightEmbeddings = (m: HindsightEmbeddingsModel) =>
  m.provider === "onnx" ? "onnx" : new URL(m.baseUrl || EMBEDDINGS_REMOTE_SPECS[m.provider]!.defaultUrl).origin;
export const originForHindsightReranker = (m: HindsightRerankerModel) =>
  m.provider === "onnx" || m.provider === "rrf" ? m.provider : new URL(m.baseUrl || RERANKER_REMOTE_SPECS[m.provider]!.defaultUrl).origin;

export function validateHindsightServicePayloads(opts: {
  parseUrl: (raw: string, label: string) => string; parseId?: (raw: unknown, label: string) => string;
  makeError: (code: string, msg: string) => Error; strictKeys?: boolean; applyDefaults?: boolean;
}) {
  const { strictKeys, applyDefaults, parseId, parseUrl, makeError } = opts;
  const maxName = strictKeys ? 240 : 200;
  const parseEntry = <P extends string>(raw: unknown, cfg: {
    code: string; label: string; providers: ReadonlySet<string>; reqModel?: boolean; allowDims?: boolean;
    specs?: Partial<Record<string, RemoteServiceProviderSpec>>;
    def?: { provider: string; model?: string; dimensions?: number }; norm?: (m: string) => string;
  }) => {
    const { label, reqModel, allowDims, def, norm, specs } = cfg;
    function bad(msg: string): never {
      throw makeError(cfg.code, msg);
    }
    const str = (v: unknown, max: number, msg: string) =>
      v === undefined ? undefined : typeof v === "string" && v.length <= max && !CTRL_RE.test(v) ? (v.trim() || undefined) : bad(msg);
    if (raw === undefined && applyDefaults && def) return { ...def };
    if (!isRecord(raw)) bad(`${label}配置无效。`);
    if (strictKeys) {
      const ok = ["provider", "model", "baseUrl", "connectionId", ...(allowDims ? ["dimensions"] : [])];
      if (Object.keys(raw).some((k) => SECRET_KEYS.has(k.toLowerCase()))) bad(`${label}配置不能包含密钥；密钥请使用保密输入。`);
      if (Object.keys(raw).some((k) => !ok.includes(k))) bad(`${label}配置包含不支持的字段。`);
    }
    if (typeof raw.provider !== "string" || !cfg.providers.has(raw.provider)) bad(`不支持的${label}供应商。`);
    const provider = raw.provider as P;
    const rawName = str(raw.model, maxName, reqModel ? "请填写有效的记忆理解模型名称。" : `${label}名称无效。`);
    if (reqModel && !rawName) bad("请填写有效的记忆理解模型名称。");
    if (provider === "kulo") {
      const cid = parseId ? parseId(raw.connectionId, "模型连接") : str(raw.connectionId, 160, "请选择有效的 Kulo 模型连接。");
      if (!cid) bad("使用 Kulo 已配置模型时必须提供 connectionId。");
      return { provider, model: rawName!, connectionId: cid };
    }
    const baseLabel = reqModel ? "模型" : label;
    const baseUrl = typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? parseUrl(raw.baseUrl, `${baseLabel}地址`) : undefined;
    if (provider === "tei" && !baseUrl) bad(`TEI ${label}必须填写服务地址。`);
    let dimensions: number | undefined;
    if (allowDims && raw.dimensions !== undefined) {
      dimensions = typeof raw.dimensions === "number" ? (applyDefaults ? Math.trunc(raw.dimensions) : raw.dimensions) : NaN;
      if (!Number.isSafeInteger(dimensions) || dimensions < 32 || dimensions > 8192) bad("向量维度必须在 32 到 8192 之间。");
    }
    const picked = rawName ?? (applyDefaults && def ? (provider === "onnx" ? def.model : specs?.[provider]?.defaultModel) : undefined);
    const model = provider === "onnx" && picked && norm ? norm(picked) : picked;
    if (allowDims && applyDefaults && dimensions === undefined && provider === "onnx" && model === def?.model) dimensions = def?.dimensions;
    const connectionId = raw.connectionId ? (parseId ? parseId(raw.connectionId, `${baseLabel}连接`) : String(raw.connectionId)) : undefined;
    return compact({ provider, model, baseUrl, connectionId, dimensions });
  };
  return {
    model: (raw: unknown) => parseEntry<HindsightModelProvider>(raw, MODEL_SPEC) as LocalHindsightModel,
    embeddings: (raw: unknown) => parseEntry<HindsightEmbeddingsProvider>(raw, HINDSIGHT_SUB_SPECS.EMBEDDINGS) as HindsightEmbeddingsModel,
    reranker: (raw: unknown) => parseEntry<HindsightRerankerProvider>(raw, HINDSIGHT_SUB_SPECS.RERANKER) as HindsightRerankerModel,
  };
}

export interface MemoryLlmBridgeErrorBody {
  code: "bridge_unauthorized" | "invalid_request" | "model_not_found" | "auth" | "content_policy" | "output_too_long" | "rate_limit" | "upstream_error";
  message: string; retryable: boolean; retryAfterSeconds?: number;
}
export class MemoryLlmBridgeError extends Error {
  constructor(readonly status: number, readonly body: MemoryLlmBridgeErrorBody) {
    super(body.message);
    this.name = "MemoryLlmBridgeError";
  }
}
export interface MemoryLlmBridgeResponse {
  text: string; stopReason: string; provider: string; model: string;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number; thoughtsTokens: number; totalTokens: number };
}
export interface MemoryLlmBridgeOptions { stateDir: string; models: Models; redact?: (value: string) => string }
type BridgePart = TextContent | ImageContent;
interface BridgeMessage { role: "system" | "user" | "assistant"; content: string | BridgePart[] }
interface BridgeSchema { name: string; schema: Record<string, unknown>; strict: boolean }
interface BridgeRequest {
  providerId: string; modelId: string; messages: BridgeMessage[];
  responseSchema?: BridgeSchema; maxCompletionTokens?: number; temperature?: number; scope?: string;
}

function fail(status: number, code: MemoryLlmBridgeErrorBody["code"], message: string, retryable = false): never {
  throw new MemoryLlmBridgeError(status, { code, message, retryable });
}
const stripAnthropicKeywords = (node: unknown): unknown =>
  Array.isArray(node) ? node.map(stripAnthropicKeywords)
    : !isRecord(node) ? node
    : Object.fromEntries(Object.entries(node).flatMap(([k, v]) =>
      ANTHROPIC_STRIP.has(k) || (k === "minItems" && v !== 0 && v !== 1) ? []
        : [[k, SCHEMA_MAPS.has(k) && isRecord(v)
          ? Object.fromEntries(Object.entries(v).map(([ck, cv]) => [ck, stripAnthropicKeywords(cv)]))
          : stripAnthropicKeywords(v)]]));

function normalizeContent(raw: unknown): string | BridgePart[] {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return String(raw ?? "");
  const parts = raw.flatMap((it): BridgePart[] => {
    if (!isRecord(it)) return [{ type: "text", text: String(it ?? "") }];
    if (it.type === "text" && typeof it.text === "string") return [{ type: "text", text: it.text }];
    if (it.type === "image" && typeof it.mimeType === "string" && typeof it.data === "string") return [{ type: "image", mimeType: it.mimeType, data: it.data }];
    if (it.type === "image_url") {
      const url = typeof it.image_url === "string" ? it.image_url : isRecord(it.image_url) && typeof it.image_url.url === "string" ? it.image_url.url : "";
      const m = DATA_IMG_RE.exec(url.trim());
      if (m) return [{ type: "image", mimeType: m[1]!, data: m[2]! }];
    }
    return [];
  });
  return parts.length ? parts : "";
}
const asPlain = (c: string | BridgePart[]): string =>
  typeof c === "string" ? c : c.filter((p): p is TextContent => p.type === "text").map((p) => p.text).join("\n");
function optNum(v: unknown, min: number, max: number, label: string, trunc = false): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) fail(400, "invalid_request", `${label} 无效。`);
  return trunc ? Math.trunc(v) : v;
}
function validateRequest(raw: unknown): BridgeRequest {
  if (!isRecord(raw) || Object.keys(raw).some((k) => !ALLOWED_KEYS.has(k))) fail(400, "invalid_request", "请求体格式无效或包含不支持的字段。");
  const providerId = readNonEmptyString(raw.providerId, 160), modelId = readNonEmptyString(raw.modelId, 240);
  if (!providerId || CTRL_RE.test(providerId) || !modelId || CTRL_RE.test(modelId)) fail(400, "invalid_request", "模型标识无效。");
  if (!Array.isArray(raw.messages) || !raw.messages.length || raw.messages.length > 200) fail(400, "invalid_request", "消息列表无效。");
  const messages: BridgeMessage[] = raw.messages.map((e) => {
    if (!isRecord(e)) fail(400, "invalid_request", "消息条目无效。");
    return { role: e.role === "system" || e.role === "developer" ? "system" : e.role === "assistant" ? "assistant" : "user", content: normalizeContent(e.content) };
  });
  let responseSchema: BridgeSchema | undefined;
  if (raw.responseSchema !== undefined && raw.responseSchema !== null) {
    if (!isRecord(raw.responseSchema) || !isRecord(raw.responseSchema.schema)) fail(400, "invalid_request", "responseSchema 无效。");
    const name = (readNonEmptyString(raw.responseSchema.name) ?? "response").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "response";
    responseSchema = { name, schema: raw.responseSchema.schema, strict: Boolean(raw.responseSchema.strict) };
  }
  return compact({
    providerId, modelId, messages, responseSchema,
    maxCompletionTokens: optNum(raw.maxCompletionTokens, 1, 131_072, "maxCompletionTokens", true),
    temperature: optNum(raw.temperature, 0, 2, "temperature"),
    scope: typeof raw.scope === "string" ? raw.scope.slice(0, 64) : undefined,
  });
}
function buildContext(model: Model<Api>, msgs: BridgeMessage[], suffix?: string): Context {
  const now = Date.now();
  const sys = [...msgs.filter((m) => m.role === "system").map((m) => asPlain(m.content).trim()).filter(Boolean), ...(suffix ? [suffix] : [])];
  const conv: Message[] = msgs.filter((m) => m.role !== "system").map((m) => m.role === "assistant"
    ? { role: "assistant", content: [{ type: "text", text: asPlain(m.content) }], api: model.api, provider: model.provider, model: model.id, usage: ZERO_USAGE, stopReason: "stop", timestamp: now }
    : { role: "user", content: m.content, timestamp: now });
  if (!conv.length) conv.push({ role: "user", content: "Respond according to the instructions.", timestamp: now });
  return compact({ systemPrompt: sys.join("\n\n").trim() || undefined, messages: conv });
}
function injectNativeSchema(api: Api, payload: unknown, schema: BridgeSchema): unknown {
  if (!isRecord(payload)) return payload;
  const merge = (k: string, extra: Record<string, unknown>) => ({ ...payload, [k]: { ...(isRecord(payload[k]) ? payload[k] : {}), ...extra } });
  if (api === "google-vertex" || api === "google-generative-ai") return merge("config", { responseMimeType: "application/json", responseJsonSchema: schema.schema });
  if (api === "openai-completions") return { ...payload, response_format: { type: "json_schema", json_schema: schema } };
  if (api === "anthropic-messages") return merge("output_config", { format: { type: "json_schema", schema: stripAnthropicKeywords(schema.schema) } });
  return merge("text", { format: { type: "json_schema", ...schema } });
}

const ERROR_RULES: ReadonlyArray<readonly [RegExp, number, MemoryLlmBridgeErrorBody["code"], boolean]> = [
  [/(?:\b401\b|\b403\b|unauthorized|invalid[_\s-]*api[_\s-]*key|authentication|permission[_\s-]*denied|api key not valid|unauthenticated)/i, 403, "auth", false],
  [/(?:content[_\s-]*filter|content[_\s-]*policy|safety|blocked|refusal|prohibited)/i, 400, "content_policy", false],
  [/(?:\b429\b|rate[_\s-]*limit|quota|resource[_\s-]*exhausted|too many requests)/i, 429, "rate_limit", true],
];
function classifyProviderError(message: string): MemoryLlmBridgeError {
  const hit = ERROR_RULES.find(([re]) => re.test(message));
  if (hit) {
    const [, status, code, retryable] = hit;
    const raw = code === "rate_limit" ? /retry[^\d]{0,16}(\d+(?:\.\d+)?)\s*s/i.exec(message)?.[1] : undefined;
    return new MemoryLlmBridgeError(status, compact({ code, message, retryable, retryAfterSeconds: raw && Number.isFinite(Number(raw)) ? Number(raw) : undefined }));
  }
  const retryable = /(?:\b5\d\d\b|timeout|timed out|overloaded|temporar|unavailable|econnreset|socket|fetch failed|network)/i.test(message);
  return new MemoryLlmBridgeError(retryable ? 502 : 400, { code: "upstream_error", message, retryable });
}
const looksLikeSchemaRejection = (msg: string): boolean =>
  !/(?:\b401\b|\b403\b|\b429\b|unauthorized|authentication|rate[_\s-]*limit|quota|content[_\s-]*policy)/i.test(msg)
  && /(?:\b400\b|bad request|schema|response_format|responsejsonschema|response_json_schema|output_config|text\.format|structured|additionalproperties|unsupported|invalid argument|invalid_request_error)/i.test(msg);

export class MemoryLlmBridge {
  readonly descriptorPath: string;
  readonly #models: Models;
  readonly #redact: (value: string) => string;
  #token = randomBytes(32).toString("hex");
  #published = false;

  constructor(options: MemoryLlmBridgeOptions) {
    this.descriptorPath = path.join(path.resolve(options.stateDir), MEMORY_LLM_BRIDGE_FILENAME);
    this.#models = options.models;
    this.#redact = options.redact ?? ((v) => v);
  }
  get published(): boolean { return this.#published; }
  publish(port: number): () => void {
    const token = randomBytes(32).toString("hex");
    this.#token = token;
    if (fs.lstatSync(this.descriptorPath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Memory LLM bridge descriptor cannot be a symlink.");
    writeJsonFileAtomic(this.descriptorPath, {
      owner: MEMORY_LLM_BRIDGE_OWNER, url: `http://127.0.0.1:${port}${MEMORY_LLM_BRIDGE_PATH}`, token, pid: process.pid,
    }, { mode: 0o600, fsync: false });
    fs.chmodSync(this.descriptorPath, 0o600);
    this.#published = true;
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.#token === token) this.#published = false;
      try {
        const st = fs.lstatSync(this.descriptorPath);
        if (st.isFile() && !st.isSymbolicLink() && (JSON.parse(fs.readFileSync(this.descriptorPath, "utf8")) as { token?: string }).token === token) fs.unlinkSync(this.descriptorPath);
      } catch { /* already removed */ }
    };
  }
  authenticate(req: http.IncomingMessage): boolean {
    if (!this.#published || !LOOPBACK.has(req.socket.remoteAddress ?? "") || req.headers["x-kulo-connector"] !== undefined || req.headers["x-moco-connector"] !== undefined) return false;
    const tok = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!tok || tok.length > 512) return false;
    const a = Buffer.from(tok), b = Buffer.from(this.#token);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  async handleCall(rawBody: unknown, signal?: AbortSignal): Promise<MemoryLlmBridgeResponse> {
    const req = validateRequest(rawBody);
    const model = this.#models.getModel(req.providerId, req.modelId);
    if (!model) fail(404, "model_not_found", `模型 ${req.providerId}/${req.modelId} 未在 Kulo 中配置或不可用。`);
    const minThinking = resolveZeroToolThinkingLevel(model, this.#models);
    const headroom = minThinking !== "off" ? ZERO_TOOL_THINKING_HEADROOM_TOKENS : 0;
    const isGoogle = isGoogleThinkingApi(model.api);
    const maxTokens = req.maxCompletionTokens !== undefined
      ? Math.min(req.maxCompletionTokens + headroom, model.maxTokens || (req.maxCompletionTokens + headroom)) : undefined;

    const invoke = (useNative: boolean): Promise<AssistantMessage> => {
      const suffix = req.responseSchema && !useNative
        ? `You must respond ONLY with valid JSON matching this schema (no markdown code fences or extra text):\n${JSON.stringify(req.responseSchema.schema, null, 2)}`
        : undefined;
      const onPayload = (req.responseSchema && useNative) || isGoogle
        ? (p: unknown) => {
            const next = req.responseSchema && useNative ? injectNativeSchema(model.api, p, req.responseSchema) : p;
            return isGoogle ? suppressGoogleThoughtSummaries(model.api, next) : next;
          }
        : undefined;
      return this.#models.completeSimple(model, buildContext(model, req.messages, suffix), compact({
        maxTokens, temperature: req.temperature, reasoning: minThinking !== "off" ? minThinking : undefined,
        signal, cacheRetention: "none" as const, onPayload,
      }));
    };
    const tryNative = Boolean(req.responseSchema && NATIVE_APIS.has(model.api));
    const run = async (native: boolean): Promise<AssistantMessage> => {
      try {
        return await invoke(native);
      } catch (err) {
        const msg = this.#redact(err instanceof Error ? err.message : String(err));
        if (native && looksLikeSchemaRejection(msg)) return run(false);
        throw classifyProviderError(msg);
      }
    };
    let assistant = await run(tryNative);
    if (assistant.stopReason === "error" && tryNative && looksLikeSchemaRejection(assistant.errorMessage ?? "")) assistant = await run(false);
    if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
      throw classifyProviderError(this.#redact(assistant.errorMessage || `Model call failed (${assistant.stopReason})`));
    }
    const u = assistant.usage, inputTokens = u?.input ?? 0, outputTokens = u?.output ?? 0;
    return {
      text: assistant.content.filter((b): b is TextContent => b.type === "text").map((b) => b.text).join(""),
      stopReason: assistant.stopReason,
      usage: { inputTokens, outputTokens, cachedTokens: u?.cacheRead ?? 0, thoughtsTokens: u?.reasoning ?? 0, totalTokens: u?.totalTokens ?? (inputTokens + outputTokens) },
      provider: req.providerId, model: req.modelId,
    };
  }
}
