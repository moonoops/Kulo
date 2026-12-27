import * as P from "@kulo/protocol";
import { l2Normalize } from "./builtin-memory-store.js";
import { hubFetch, readBoundedResponseText } from "./core/http-client.js";
import { asRecord } from "./core/validation.js";
import { assertResolvedLocalModelEndpoint } from "./local-model-endpoint.js";
import { parseStrictHttpUrl, providerAuthHeaders } from "./provider-connections.js";
import { formatQwen3EmbedInput } from "./rawrag-local-presets.js";

const QWEN3_EMBED_MODEL_RE = /qwen3[-_]?embed/i;

const MAX_BATCH = 32;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_EMBED_TIMEOUT_MS = 25_000;
const DEFAULT_RERANK_TIMEOUT_MS = 12_000;

export interface ResolvedRawRagProviderModel {
  providerId: string;
  modelId: string;
  baseUrl: string;
  api: P.CustomProviderApi;
  preset?: string;
  authMode?: "api-key" | "none";
  vertexProject?: string;
  vertexLocation?: string;
  model?: P.CustomModelConfig;
  protocolAdapter?: P.ModelProtocolAdapter;
  apiKey?: string;
}

export interface RawRagClientOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RawRagRerankHit {
  index: number;
  score: number;
}

export class RawRagClientError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryable: boolean,
    message: string,
  ) {
    super(message);
    this.name = "RawRagClientError";
  }
}

function fail(code: string, status: number, retryable: boolean, message: string): never {
  throw new RawRagClientError(code, status, retryable, message);
}

const cleanBase = (raw: string) => raw.trim().replace(/\/+$/, "");

async function validateEndpoint(conn: ResolvedRawRagProviderModel): Promise<{ base: string; url: URL; apiKey?: string }> {
  const base = cleanBase(conn.baseUrl);
  const url = parseStrictHttpUrl(base);
  if (!url) fail("rawrag_invalid_endpoint", 400, false, "所选模型的服务地址无效。");
  if (conn.authMode === "none") {
    try {
      await assertResolvedLocalModelEndpoint(base);
    } catch (err) {
      fail("rawrag_invalid_local_endpoint", 400, false, err instanceof Error ? err.message : "免密本地模型地址校验失败。");
    }
    return { base, url, apiKey: undefined };
  }
  const apiKey = conn.apiKey?.trim() || undefined;
  if (!apiKey) {
    fail("rawrag_missing_credential", 401, false, "所选模型的服务密钥缺失或已失效，请在「模型 & 订阅」检查凭据。");
  }
  return { base, url, apiKey };
}

function isAuthErrorStatus(status: number): boolean {
  return status === 401 || status === 403;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function postJson(
  endpoint: string,
  headers: Record<string, string>,
  payload: unknown,
  opts: RawRagClientOptions,
  fallbackTimeoutMs: number,
): Promise<unknown> {
  let res: Response;
  try {
    res = await hubFetch(endpoint, {
      method: "POST",
      headers: { Accept: "application/json", ...headers },
      json: payload,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? fallbackTimeoutMs,
      redirect: "error",
      bypassProxyForPrivate: true,
      baseFetch: opts.fetch,
    });
  } catch (err) {
    if (err instanceof RawRagClientError) throw err;
    const aborted = Boolean(opts.signal?.aborted) || (err instanceof Error && err.name === "AbortError");
    fail(aborted ? "rawrag_timeout" : "rawrag_network", aborted ? 504 : 502, true,
      aborted ? "向量或重排请求超时。" : "无法连接到所选向量或重排服务。");
  }
  const text = await readBoundedResponseText(res, MAX_RESPONSE_BYTES).catch(() => "");
  if (!res.ok) {
    const status = res.status;
    if (isAuthErrorStatus(status)) fail("rawrag_auth_failed", status, false, `模型服务鉴权失败 (HTTP ${status})。`);
    if (status === 429) fail("rawrag_rate_limited", status, true, "模型服务触发频率限制 (HTTP 429)。");
    fail("rawrag_upstream_error", status, isRetryableStatus(status), `模型服务返回错误 (HTTP ${status})。`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail("rawrag_invalid_response", 502, false, "模型服务返回了非 JSON 响应。");
  }
}

function parseVector(raw: unknown): Float32Array {
  if (!Array.isArray(raw) || raw.length < 4 || raw.length > 16_384) {
    fail("rawrag_invalid_vector", 502, false, "向量模型返回的向量维度无效。");
  }
  const arr = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      fail("rawrag_invalid_vector", 502, false, "向量模型返回了非数值分量。");
    }
    arr[i] = v;
  }
  const norm = l2Normalize(arr);
  if (!norm) fail("rawrag_invalid_vector", 502, false, "向量模型返回了零向量。");
  return norm;
}

function assertUniformDim(vecs: Float32Array[]): Float32Array[] {
  const dim = vecs[0]?.length ?? 0;
  for (const v of vecs) {
    if (v.length !== dim) fail("rawrag_dim_mismatch", 502, false, "同一批次返回的向量维度不一致。");
  }
  return vecs;
}

function resolveEmbeddingAdapter(conn: ResolvedRawRagProviderModel): "openai-embedding" | "gemini-embedding" | "vertex-embedding" {
  const adapter = conn.protocolAdapter ?? P.defaultProtocolAdapterForModel("embedding", conn.modelId, conn.api, conn.preset);
  if (adapter === "gemini-embedding" || adapter === "vertex-embedding") return adapter;
  return "openai-embedding";
}

function resolveRerankAdapter(conn: ResolvedRawRagProviderModel): "standard-rerank" | "dashscope-rerank" {
  const adapter = conn.protocolAdapter ?? P.defaultProtocolAdapterForModel("rerank", conn.modelId, conn.api, conn.preset);
  return adapter === "dashscope-rerank" ? "dashscope-rerank" : "standard-rerank";
}

async function embedBatch(
  conn: ResolvedRawRagProviderModel,
  texts: readonly string[],
  inputType: "query" | "document",
  opts: RawRagClientOptions,
): Promise<Float32Array[]> {
  const { base, apiKey } = await validateEndpoint(conn);
  const adapter = resolveEmbeddingAdapter(conn);
  const headers = providerAuthHeaders(conn.api, apiKey);

  if (adapter === "gemini-embedding") {
    const cleanId = conn.modelId.trim().replace(/^(?:models\/|google\/)/, "");
    const taskType = inputType === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT";
    const endpoint = `${base}/models/${encodeURIComponent(cleanId)}:batchEmbedContents`;
    const body = {
      requests: texts.map((text) => ({
        model: `models/${cleanId}`,
        content: { parts: [{ text }] },
        taskType,
      })),
    };
    const json = asRecord(await postJson(endpoint, headers, body, opts, DEFAULT_EMBED_TIMEOUT_MS));
    const list = Array.isArray(json?.embeddings) ? json.embeddings : undefined;
    if (!list || list.length !== texts.length) fail("rawrag_invalid_response", 502, false, "Gemini 向量接口返回数量不匹配。");
    return assertUniformDim(list.map((e) => parseVector(asRecord(e)?.values)));
  }

  if (adapter === "vertex-embedding") {
    const cleanId = P.cleanGoogleImageModelId(conn.modelId);
    const root = conn.vertexProject && conn.vertexLocation
      ? P.buildVertexModelBaseUrl(base, { vertexProject: conn.vertexProject, vertexLocation: conn.vertexLocation })
      : base;
    const taskType = inputType === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT";
    const endpoint = `${cleanBase(root)}/publishers/google/models/${encodeURIComponent(cleanId)}:predict`;
    const body = { instances: texts.map((content) => ({ content, task_type: taskType })) };
    const json = asRecord(await postJson(endpoint, headers, body, opts, DEFAULT_EMBED_TIMEOUT_MS));
    const preds = Array.isArray(json?.predictions) ? json.predictions : undefined;
    if (!preds || preds.length !== texts.length) fail("rawrag_invalid_response", 502, false, "Vertex 向量接口返回数量不匹配。");
    return assertUniformDim(preds.map((p) => parseVector(asRecord(asRecord(p)?.embeddings)?.values)));
  }

  const endpoint = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
  const formattedInput = QWEN3_EMBED_MODEL_RE.test(conn.modelId)
    ? texts.map((t) => formatQwen3EmbedInput(t, inputType))
    : texts;
  const json = asRecord(await postJson(endpoint, headers, { model: conn.modelId, input: formattedInput }, opts, DEFAULT_EMBED_TIMEOUT_MS));
  const data = Array.isArray(json?.data) ? json.data : undefined;
  if (!data || data.length !== texts.length) fail("rawrag_invalid_response", 502, false, "Embedding 接口返回数量不匹配。");
  const seen = new Set<number>();
  const ordered = new Array<Float32Array>(texts.length);
  for (let pos = 0; pos < data.length; pos += 1) {
    const rec = asRecord(data[pos]);
    const rawIdx = rec?.index;
    const idx = rawIdx === undefined ? pos : rawIdx;
    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= texts.length || seen.has(idx)) {
      fail("rawrag_invalid_response", 502, false, "Embedding 接口返回索引无效或重复。");
    }
    seen.add(idx);
    ordered[idx] = parseVector(rec?.embedding);
  }
  return assertUniformDim(ordered);
}

export async function embedWithProvider(
  conn: ResolvedRawRagProviderModel,
  texts: readonly string[],
  opts: RawRagClientOptions & { inputType?: "query" | "document" } = {},
): Promise<Float32Array[]> {
  if (!texts.length) return [];
  const inputType = opts.inputType ?? "document";
  const out: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += MAX_BATCH) {
    const slice = texts.slice(i, i + MAX_BATCH);
    out.push(...await embedBatch(conn, slice, inputType, opts));
  }
  return assertUniformDim(out);
}

const QWEN3_RERANK_MODEL_RE = /qwen3[-_]?rerank/i;
const QWEN3_RERANK_INSTRUCT = "Given a query about past conversations, retrieve relevant passages that answer the query";

/**
 * Formats query and documents for instruction-aware provider rerankers (Qwen3-Reranker):
 * - `standard-rerank`: wraps query with `<Instruct>/<Query>` and docs with `<Document>`.
 * - `dashscope-rerank`: keeps raw `input.query`/`documents` (avoiding server-side double-wrapping)
 *   and supplies native `parameters.instruct`.
 * - Non-Qwen3 models: pass-through unchanged.
 */
export function formatProviderRerankInputs(
  modelId: string,
  query: string,
  documents: readonly string[],
  adapter: "standard-rerank" | "dashscope-rerank" = "standard-rerank",
): { query: string; documents: string[]; instruct?: string } {
  if (!QWEN3_RERANK_MODEL_RE.test(modelId)) {
    return { query, documents: [...documents] };
  }
  if (adapter === "dashscope-rerank") {
    return { query, documents: [...documents], instruct: QWEN3_RERANK_INSTRUCT };
  }
  const formattedQuery = query.startsWith("<Instruct>:")
    ? query
    : `<Instruct>: ${QWEN3_RERANK_INSTRUCT}\n<Query>: ${query}`;
  const formattedDocs = documents.map((d) => (d.startsWith("<Document>:") ? d : `<Document>: ${d}`));
  return { query: formattedQuery, documents: formattedDocs };
}

export async function rerankWithProvider(
  conn: ResolvedRawRagProviderModel,
  query: string,
  documents: readonly string[],
  opts: RawRagClientOptions & { topN?: number } = {},
): Promise<RawRagRerankHit[]> {
  if (!documents.length) return [];
  const { base, url, apiKey } = await validateEndpoint(conn);
  const adapter = resolveRerankAdapter(conn);
  const headers = providerAuthHeaders(conn.api, apiKey);
  const topN = Math.min(documents.length, Math.max(1, opts.topN ?? documents.length));
  const formatted = formatProviderRerankInputs(conn.modelId, query, documents, adapter);

  let rawList: unknown[] | undefined;
  if (adapter === "dashscope-rerank") {
    const endpoint = base.includes("/services/rerank")
      ? base
      : new URL("/api/v1/services/rerank/text-rerank/text-rerank", url).toString();
    const body = {
      model: conn.modelId,
      input: { query: formatted.query, documents: formatted.documents },
      parameters: {
        return_documents: false,
        top_n: topN,
        ...(formatted.instruct ? { instruct: formatted.instruct } : {}),
      },
    };
    const json = asRecord(await postJson(endpoint, headers, body, opts, DEFAULT_RERANK_TIMEOUT_MS));
    const output = asRecord(json?.output);
    rawList = Array.isArray(output?.results) ? output.results : Array.isArray(json?.results) ? json.results : undefined;
  } else {
    const endpoint = /\/rerank$/i.test(base) ? base : `${base}/rerank`;
    const isVoyage = conn.preset === "voyage" || url.hostname.toLowerCase().endsWith("voyageai.com");
    const body = isVoyage
      ? { model: conn.modelId, query: formatted.query, documents: formatted.documents, top_k: topN, return_documents: false }
      : { model: conn.modelId, query: formatted.query, documents: formatted.documents, top_n: topN, return_documents: false };
    const json = asRecord(await postJson(endpoint, headers, body, opts, DEFAULT_RERANK_TIMEOUT_MS));
    rawList = Array.isArray(json?.results) ? json.results : Array.isArray(json?.data) ? json.data : undefined;
  }

  if (!rawList) fail("rawrag_invalid_response", 502, false, "Rerank 接口返回格式无效。");
  const seen = new Set<number>();
  const hits: RawRagRerankHit[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    const index = rec?.index;
    const score = typeof rec?.relevance_score === "number" ? rec.relevance_score
      : typeof rec?.score === "number" ? rec.score
      : typeof rec?.logit === "number" ? rec.logit : NaN;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= documents.length || seen.has(index) || !Number.isFinite(score)) {
      continue;
    }
    seen.add(index);
    hits.push({ index, score });
  }
  hits.sort((a, b) => b.score - a.score || a.index - b.index);
  return hits.slice(0, topN);
}
