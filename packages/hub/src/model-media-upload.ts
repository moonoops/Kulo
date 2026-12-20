import { createHash } from "node:crypto";
import { asRecord } from "./core/validation.js";
import { readBoundedResponseBuffer } from "./core/http-client.js";
import { modelFetch } from "./http-transport.js";

const MAX_JSON_RESPONSE_BYTES = 512 * 1024;
const GEMINI_CACHE_TTL_MS = 46 * 3_600_000;
const OPENAI_CACHE_TTL_MS = 12 * 3_600_000;
const MAX_CACHE_ENTRIES = 128;

export interface UploadedGeminiFile {
  fileUri: string;
  mimeType: string;
  expiresAt: number;
}

export interface UploadedOpenAIFile {
  fileId: string;
  mimeType: string;
  expiresAt: number;
}

export interface MediaFileUploadInput {
  baseUrl: string;
  apiKey: string;
  bytes: Buffer;
  mimeType: string;
  fileName: string;
  sha256: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxPollMs?: number;
}

class TtlCache<T extends { expiresAt: number }> {
  readonly #map = new Map<string, T>();
  get(key: string, now = Date.now()): T | undefined {
    const hit = this.#map.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= now) {
      this.#map.delete(key);
      return undefined;
    }
    this.#map.delete(key);
    this.#map.set(key, hit);
    return hit;
  }
  set(key: string, val: T): void {
    this.#map.delete(key);
    this.#map.set(key, val);
    if (this.#map.size > MAX_CACHE_ENTRIES) {
      const oldest = this.#map.keys().next().value;
      if (oldest !== undefined) this.#map.delete(oldest);
    }
  }
  clear(): void { this.#map.clear(); }
}

const geminiFileCache = new TtlCache<UploadedGeminiFile>();
const openaiFileCache = new TtlCache<UploadedOpenAIFile>();

export function clearModelMediaUploadCachesForTest(): void {
  geminiFileCache.clear();
  openaiFileCache.clear();
}

function cacheKey(kind: string, origin: string, apiKey: string, sha256: string, mimeType: string): string {
  return createHash("sha256").update(`${kind}\0${origin}\0${apiKey}\0${sha256}\0${mimeType}`).digest("hex");
}

function parseBaseUrl(raw: string): URL {
  const url = new URL(raw);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("媒体上传目标接口地址无效。");
  }
  return url;
}

function assertSameOriginUrl(raw: string, expectedOrigin: string): URL {
  const url = new URL(raw);
  if (url.origin !== expectedOrigin || (url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.hash) {
    throw new Error("媒体上传接口来源与已授权地址不一致。");
  }
  return url;
}

function isOfficialGeminiHost(url: URL): boolean {
  return url.hostname === "generativelanguage.googleapis.com";
}

function geminiUploadEndpoint(base: URL): URL {
  const cleanPath = base.pathname.replace(/\/+$/, "");
  const nextPath = /\/v\d+(?:beta\d*)?$/i.test(cleanPath)
    ? cleanPath.replace(/(\/v\d+(?:beta\d*)?)$/i, "/upload$1/files")
    : `${cleanPath}/upload/v1beta/files`;
  const url = new URL(base.origin + nextPath);
  return assertSameOriginUrl(url.toString(), base.origin);
}

function geminiStatusEndpoint(base: URL, nameOrUri: string): URL {
  if (/^https?:\/\//i.test(nameOrUri)) {
    return assertSameOriginUrl(nameOrUri, base.origin);
  }
  const cleanName = nameOrUri.replace(/^\/+/, "");
  const cleanBase = base.pathname.replace(/\/+$/, "");
  const prefix = /\/v\d+(?:beta\d*)?$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1beta`;
  return assertSameOriginUrl(`${base.origin}${prefix}/${cleanName}`, base.origin);
}

function combineSignal(ms: number, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readJsonResponse(res: Response): Promise<Record<string, unknown>> {
  const buf = await readBoundedResponseBuffer(res, MAX_JSON_RESPONSE_BYTES);
  const parsed = asRecord(JSON.parse(buf.toString("utf8")));
  if (!parsed) throw new Error("媒体上传响应格式无效。");
  return parsed;
}

function extractGeminiFileRecord(json: Record<string, unknown>): { name?: string; uri?: string; state?: string; mimeType?: string; expirationTime?: string } {
  const file = asRecord(json.file) ?? json;
  return {
    name: typeof file.name === "string" ? file.name : undefined,
    uri: typeof file.uri === "string" ? file.uri : undefined,
    state: typeof file.state === "string" ? file.state : undefined,
    mimeType: typeof file.mimeType === "string" ? file.mimeType : undefined,
    expirationTime: typeof file.expirationTime === "string" ? file.expirationTime : undefined,
  };
}

export async function uploadGeminiFile(input: MediaFileUploadInput): Promise<UploadedGeminiFile> {
  if (!input.apiKey.trim() || /[\r\n]/.test(input.apiKey)) {
    throw new Error("缺少有效的 Gemini API Key，无法上传媒体文件。");
  }
  const base = parseBaseUrl(input.baseUrl);
  const key = cacheKey("gemini", base.origin, input.apiKey, input.sha256, input.mimeType);
  const cached = geminiFileCache.get(key);
  if (cached) return cached;

  const fetcher = input.fetch ?? modelFetch;
  const authHeaders: Record<string, string> = {
    "x-goog-api-key": input.apiKey,
    ...(!isOfficialGeminiHost(base) ? { Authorization: `Bearer ${input.apiKey}` } : {}),
  };
  const startUrl = geminiUploadEndpoint(base);
  const startRes = await fetcher(startUrl, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...authHeaders,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(input.bytes.byteLength),
      "X-Goog-Upload-Header-Content-Type": input.mimeType,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: input.fileName.slice(0, 120) || "media" } }),
    signal: combineSignal(30_000, input.signal),
  });
  if (!startRes.ok) {
    await startRes.body?.cancel().catch(() => {});
    throw new Error(`Gemini Files API 初始化上传失败（HTTP ${startRes.status}）。`);
  }
  const rawUploadUrl = startRes.headers.get("x-goog-upload-url");
  await startRes.body?.cancel().catch(() => {});
  if (!rawUploadUrl) throw new Error("Gemini Files API 未返回上传地址。");
  const uploadUrl = assertSameOriginUrl(rawUploadUrl, base.origin);

  const uploadRes = await fetcher(uploadUrl, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...authHeaders,
      "Content-Length": String(input.bytes.byteLength),
      "X-Goog-Upload-Offset": "0",
      "X-Goog-Upload-Command": "upload, finalize",
    },
    body: new Uint8Array(input.bytes),
    signal: combineSignal(input.timeoutMs ?? 120_000, input.signal),
  });
  if (!uploadRes.ok) {
    await uploadRes.body?.cancel().catch(() => {});
    throw new Error(`Gemini Files API 文件上传失败（HTTP ${uploadRes.status}）。`);
  }
  let meta = extractGeminiFileRecord(await readJsonResponse(uploadRes));
  if (!meta.uri) throw new Error("Gemini Files API 未返回文件 URI。");

  if (meta.state === "PROCESSING") {
    const deadline = Date.now() + (input.maxPollMs ?? 90_000);
    let interval = input.pollIntervalMs ?? 1_000;
    const statusTarget = meta.name || meta.uri;
    while (meta.state === "PROCESSING") {
      if (Date.now() >= deadline) throw new Error("Gemini 媒体文件处理超时。");
      await sleepAbortable(interval, input.signal);
      interval = Math.min(3_000, Math.round(interval * 1.5));
      const statusUrl = geminiStatusEndpoint(base, statusTarget);
      const pollRes = await fetcher(statusUrl, {
        method: "GET",
        redirect: "manual",
        headers: authHeaders,
        signal: combineSignal(15_000, input.signal),
      });
      if (!pollRes.ok) {
        await pollRes.body?.cancel().catch(() => {});
        throw new Error(`Gemini 媒体状态查询失败（HTTP ${pollRes.status}）。`);
      }
      meta = extractGeminiFileRecord(await readJsonResponse(pollRes));
      if (!meta.uri) throw new Error("Gemini 媒体状态缺少文件 URI。");
    }
  }
  if (meta.state && meta.state !== "ACTIVE") {
    throw new Error(`Gemini 媒体文件处理失败（state=${meta.state}）。`);
  }
  const parsedExpiry = meta.expirationTime ? Date.parse(meta.expirationTime) : NaN;
  const expiresAt = Number.isFinite(parsedExpiry) && parsedExpiry > Date.now() + 60_000
    ? Math.min(parsedExpiry - 60_000, Date.now() + GEMINI_CACHE_TTL_MS)
    : Date.now() + GEMINI_CACHE_TTL_MS;
  const out: UploadedGeminiFile = {
    fileUri: meta.uri,
    mimeType: meta.mimeType || input.mimeType,
    expiresAt,
  };
  geminiFileCache.set(key, out);
  return out;
}

export async function uploadOpenAIFile(input: MediaFileUploadInput): Promise<UploadedOpenAIFile> {
  if (!input.apiKey.trim() || /[\r\n]/.test(input.apiKey)) {
    throw new Error("缺少有效的 OpenAI API Key，无法上传媒体文件。");
  }
  const base = parseBaseUrl(input.baseUrl);
  const key = cacheKey("openai", base.origin, input.apiKey, input.sha256, input.mimeType);
  const cached = openaiFileCache.get(key);
  if (cached) return cached;

  const fetcher = input.fetch ?? modelFetch;
  const endpoint = assertSameOriginUrl(`${base.toString().replace(/\/+$/, "")}/files`, base.origin);
  const form = new FormData();
  form.set("purpose", "user_data");
  form.append("file", new Blob([new Uint8Array(input.bytes)], { type: input.mimeType }), input.fileName.slice(0, 120) || "media");

  const res = await fetcher(endpoint, {
    method: "POST",
    redirect: "manual",
    headers: { Authorization: `Bearer ${input.apiKey}` },
    body: form,
    signal: combineSignal(input.timeoutMs ?? 120_000, input.signal),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`OpenAI Files API 上传失败（HTTP ${res.status}）。`);
  }
  const json = await readJsonResponse(res);
  const fileId = typeof json.id === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(json.id) ? json.id : undefined;
  if (!fileId) throw new Error("OpenAI Files API 未返回有效 file_id。");
  const out: UploadedOpenAIFile = {
    fileId,
    mimeType: input.mimeType,
    expiresAt: Date.now() + OPENAI_CACHE_TTL_MS,
  };
  openaiFileCache.set(key, out);
  return out;
}
