import {
  cleanGoogleImageModelId, getImageModelProfile, isOfficialVertexBaseUrl, normalizeImageGenerationParameters,
  type CustomImageAdapter, type ImageGenerationParameters, type ImageJsonValue, type MediaConnectionView, type MediaJob,
} from "@kulo/protocol";
import { isGoogleImageAdapter, isOfficialGoogleImageHost } from "./capability-helpers.js";
import { isKuloHttpError } from "./core/errors.js";
import { readBoundedResponseBuffer } from "./core/http-client.js";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { MAX_UPLOAD_BYTES } from "./uploads.js";

export class MediaAdapterError extends Error {
  constructor(readonly code: string, message: string, readonly uncertain = false) {
    super(message);
    this.name = "MediaAdapterError";
  }
}
function check(cond: unknown, code: string, message: string, uncertain = false): asserts cond {
  if (!cond) throw new MediaAdapterError(code, message, uncertain);
}

export interface MediaInput { id: string; name: string; mimeType: string; bytes: Buffer }
export type ImageOutput = { name: string; mimeType: string; bytes: Buffer } | { name: string; mimeType: string; url: string };
export type CustomImageResult = { status: "completed"; outputs: ImageOutput[] } | { status: "running"; remoteId: string; nextPollAt: number };

export const MEDIA_OUTPUT_MIMES: Record<string, string> = {
  png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml", mp4: "video/mp4",
};
const RATIOS: Record<string, string> = {
  "1:1": "1024x1024", "3:2": "1536x1024", "2:3": "1024x1536", "16:9": "1536x864", "9:16": "864x1536",
  "4:3": "1536x1152", "3:4": "1152x1536", "4:5": "1024x1280", "5:4": "1280x1024", "21:9": "2016x864",
};
const INPUT_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const combineSignal = (ms: number, signal?: AbortSignal) => AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(ms)]);
type ParameterJob = Pick<MediaJob, "adapter" | "format" | "aspectRatio" | "quality" | "count" | "modelId" | "parameters" | "imageProfile">;

export function imageParameters(job: ParameterJob): ImageGenerationParameters {
  const value: ImageGenerationParameters = {
    ...job.parameters,
    ...compact({ format: job.format, count: job.count, aspectRatio: job.aspectRatio, quality: job.quality }),
  };
  if (isGoogleImageAdapter(job.adapter) && value.quality && ["0.5K", "1K", "2K", "4K"].includes(value.quality)) {
    value.size = value.quality;
    delete value.quality;
  }
  return value;
}

export function validateImageParameters(job: ParameterJob): void {
  if (job.adapter === "flow-browser") return;
  check(MEDIA_OUTPUT_MIMES[job.format] && job.format !== "mp4", "unsupported_format", "该接口不支持此图片格式。");
  const profile = job.imageProfile ?? getImageModelProfile(job.adapter, job.modelId);
  const params = imageParameters(job);
  check(!params.quality || profile?.qualities?.includes(params.quality), "invalid_quality", "此模型不支持所选质量档位。");
  check(profile, "image_profile_required", "请先补充此模型的图像能力声明。");
  check(profile.formats.includes(job.format), "unsupported_format", "此模型不支持所选输出格式。");
  check(!(isGoogleImageAdapter(job.adapter) || job.format === "svg") || job.count === 1, "unsupported_count", "此生成类型每个作业只请求一个结果。");
  try { normalizeImageGenerationParameters(params, profile, job.adapter); }
  catch (cause) { throw new MediaAdapterError("invalid_image_parameters", cause instanceof Error ? cause.message : "图像生成参数无效。"); }
}

export function mediaEndpoint(connection: MediaConnectionView, suffix: string): URL {
  check(connection.baseUrl && connection.origin, "missing_endpoint", "生成服务尚未配置接口地址。");
  let effective = connection.baseUrl.replace(/\/+$/, "");
  if (connection.adapter === "gemini-image" && !isOfficialGoogleImageHost(effective) && /\/v1$/i.test(effective)) {
    effective = effective.replace(/\/v1$/i, "/v1beta");
  } else if (connection.adapter === "vertex-image") {
    const parsed = new URL(effective);
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    if (isOfficialVertexBaseUrl(effective) && /\/v1beta$/i.test(cleanPath)) parsed.pathname = cleanPath.replace(/\/v1beta$/i, "/v1");
    else if (!cleanPath.split("/").some((p) => /^v\d+(?:beta\d*)?$/.test(p))) parsed.pathname = `${cleanPath}/v1`;
    effective = parsed.toString().replace(/\/+$/, "");
  }
  const url = new URL(`${effective}/${suffix}`);
  check(url.origin === connection.origin && !url.username && !url.password && !url.search && !url.hash,
    "endpoint_origin_mismatch", "生成接口与保存的凭证来源不一致。");
  return url;
}

async function responseBytes(response: Response, limit: number): Promise<Buffer> {
  check(response.body, "empty_response", "生成服务没有返回结果。", true);
  try { return await readBoundedResponseBuffer(response, limit); }
  catch (cause) {
    if (isKuloHttpError(cause) && cause.code === "upstream_response_too_large") {
      throw new MediaAdapterError("response_too_large", "生成结果超过资源大小限制。", true);
    }
    throw new MediaAdapterError("response_interrupted", "结果读取中断，请先核实原作业，不能重复生成。", true);
  }
}

export function decodeMediaBase64(data: unknown, limit = MAX_UPLOAD_BYTES): Buffer {
  check(typeof data === "string" && data && data.length <= Math.ceil(limit / 3) * 4 + 4 && /^[A-Za-z0-9+/]*={0,2}$/.test(data) && data.length % 4 !== 1,
    "invalid_result", "生成服务返回了无效或过大的媒体数据。", true);
  const bytes = Buffer.from(data, "base64");
  check(bytes.length && bytes.length <= limit, "invalid_result", "生成服务返回了无效或过大的媒体数据。", true);
  return bytes;
}

function safeResultUrl(raw: unknown, origin: string, outputOrigins: readonly string[] = []): string {
  check(typeof raw === "string" && raw.length <= 8192, "invalid_result_url", "生成结果地址无效。", true);
  let url: URL;
  try { url = new URL(raw); } catch { throw new MediaAdapterError("invalid_result_url", "生成结果地址无效。", true); }
  check((url.origin === origin || outputOrigins.includes(url.origin)) && (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password && !url.hash,
    "result_origin_mismatch", "生成结果地址不在已授权的服务来源，未发起下载。", true);
  return url.toString();
}

export async function downloadImageOutput(
  url: string, origin: string, signal?: AbortSignal, fetcher: typeof fetch = fetch, outputOrigins: readonly string[] = [],
): Promise<Buffer> {
  let next = safeResultUrl(url, origin, outputOrigins);
  for (let hop = 0; hop < 4; hop++) {
    let res: Response;
    try { res = await fetcher(next, { redirect: "manual", signal: combineSignal(90_000, signal) }); }
    catch { throw new MediaAdapterError("download_failed", "结果下载中断，可重试取回原结果。", true); }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel();
      check(loc, "download_failed", "结果下载跳转地址无效。", true);
      next = safeResultUrl(new URL(loc, next).toString(), origin, outputOrigins);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new MediaAdapterError("download_failed", `结果下载返回 HTTP ${res.status}，可重试取回原结果。`, true);
    }
    return responseBytes(res, MAX_UPLOAD_BYTES);
  }
  throw new MediaAdapterError("download_failed", "结果下载跳转次数过多。", true);
}

async function fetchAdapterJson(
  url: URL, init: RequestInit, limit: number, fetcher: typeof fetch,
  opts: { isPoll?: boolean; httpPrefix: string; parseCode: string; parseMsg: string },
): Promise<unknown> {
  let res: Response;
  try { res = await fetcher(url, { ...init, redirect: "manual" }); }
  catch {
    throw new MediaAdapterError(
      opts.isPoll ? "custom_poll_failed" : "submission_unknown",
      opts.isPoll ? "暂时无法查询图像作业，保留原作业等待恢复。" : "请求中断，生成可能已提交；请先核实原作业。",
      !opts.isPoll,
    );
  }
  if (!res.ok) {
    await res.body?.cancel();
    const code = opts.isPoll ? (res.status === 401 || res.status === 403 ? "custom_poll_auth" : "custom_poll_failed") : "provider_error";
    throw new MediaAdapterError(code, `${opts.httpPrefix} ${res.status}。`, !opts.isPoll && (res.status >= 500 || res.status < 400));
  }
  let bytes: Buffer;
  try { bytes = await responseBytes(res, limit); }
  catch (cause) {
    if (opts.isPoll && cause instanceof MediaAdapterError && cause.code === "response_interrupted") {
      throw new MediaAdapterError("custom_poll_failed", "查询响应读取中断，保留原作业等待恢复。");
    }
    throw cause;
  }
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { throw new MediaAdapterError(opts.parseCode, opts.parseMsg, true); }
}

function buildProviderRequest(job: MediaJob, conn: MediaConnectionView, apiKey: string, inputs: MediaInput[], p: ImageGenerationParameters) {
  const headers: Record<string, string> = {};
  if (conn.adapter === "openai-image") {
    const url = mediaEndpoint(conn, inputs.length ? "images/edits" : "images/generations");
    headers.Authorization = `Bearer ${apiKey}`;
    const size = p.size && !(p.size === "auto" && p.aspectRatio && p.aspectRatio !== "auto")
      ? p.size
      : p.aspectRatio && p.aspectRatio !== "auto"
        ? (check(RATIOS[p.aspectRatio], "invalid_aspect_ratio", "此比例需要提供符合模型限制的具体尺寸。"), RATIOS[p.aspectRatio])
        : undefined;
    const params: Record<string, unknown> = {
      ...compact({
        model: job.modelId, prompt: job.prompt, n: job.count, output_format: job.format, size,
        quality: p.quality, background: p.background, complexity: p.complexity, output_compression: p.outputCompression,
        frame_count: p.frameCount, frame_duration_ms: p.frameDurationMs,
        svg: p.svgModel ? compact({ model: p.svgModel, reasoning: p.svgReasoning ? { effort: p.svgReasoning } : undefined }) : undefined,
      }),
      ...p.custom,
    };
    if (!inputs.length) {
      headers["Content-Type"] = "application/json";
      return { url, headers, body: JSON.stringify(params) as string | FormData };
    }
    const form = new FormData();
    for (const [k, v] of Object.entries(params)) {
      if (k === "svg") {
        form.set("svg[model]", p.svgModel!);
        if (p.svgReasoning) form.set("svg[reasoning][effort]", p.svgReasoning);
      } else form.set(k, String(v));
    }
    for (const a of inputs) form.append("image[]", new Blob([new Uint8Array(a.bytes)], { type: a.mimeType }), a.name);
    return { url, headers, body: form as string | FormData };
  }
  check(conn.adapter === "gemini-image" || conn.adapter === "vertex-image", "invalid_adapter", "此服务不通过图片 API 调用。");
  const isGemini = conn.adapter === "gemini-image";
  const modelId = cleanGoogleImageModelId(job.modelId);
  const url = mediaEndpoint(conn, isGemini ? "interactions" : `publishers/google/models/${encodeURIComponent(modelId)}:generateContent`);
  headers["x-goog-api-key"] = apiKey;
  headers["Content-Type"] = "application/json";
  if (isGemini ? !isOfficialGoogleImageHost(url.toString()) : !isOfficialVertexBaseUrl(url.origin)) headers.Authorization = `Bearer ${apiKey}`;
  if (isGemini) headers["Api-Revision"] = "2026-05-20";
  const aspect = p.aspectRatio && p.aspectRatio !== "auto" ? p.aspectRatio : undefined;
  const payload = isGemini ? compact({
    ...p.custom, model: modelId, background: false,
    input: [{ type: "text", text: job.prompt }, ...inputs.map((a) => ({ type: "image", mime_type: a.mimeType, data: a.bytes.toString("base64") }))],
    generation_config: p.thinkingLevel ? { thinking_level: p.thinkingLevel } : undefined,
    tools: p.grounding ? [{ type: "google_search" }] : undefined,
    response_format: compact({ type: "image", mime_type: MEDIA_OUTPUT_MIMES[job.format], delivery: "inline", aspect_ratio: aspect, image_size: p.size }),
  }) : compact({
    ...p.custom,
    contents: [{ role: "user", parts: [{ text: job.prompt }, ...inputs.map((a) => ({ inlineData: { mimeType: a.mimeType, data: a.bytes.toString("base64") } }))] }],
    tools: p.grounding ? [{ googleSearch: {} }] : undefined,
    generationConfig: compact({
      responseModalities: ["TEXT", "IMAGE"],
      imageConfig: compact({
        aspectRatio: aspect,
        imageSize: p.size === "0.5K" ? "512" : p.size === "1024px" ? "1K" : p.size,
        imageOutputOptions: compact({ mimeType: MEDIA_OUTPUT_MIMES[job.format]!, compressionQuality: job.format === "jpeg" ? p.outputCompression : undefined }),
      }),
      thinkingConfig: p.thinkingLevel ? { thinkingLevel: p.thinkingLevel.toUpperCase() } : undefined,
    }),
  });
  return { url, headers, body: JSON.stringify(payload) };
}

export async function generateImage(input: {
  job: MediaJob; connection: MediaConnectionView; apiKey: string; inputs: MediaInput[]; signal?: AbortSignal; fetcher?: typeof fetch;
}): Promise<ImageOutput[]> {
  const { job, connection, apiKey, inputs, signal } = input;
  validateImageParameters(job);
  check(apiKey && !/[\r\n]/.test(apiKey), "missing_credential", "生成服务需要有效凭证。");
  check(!inputs.some((a) => !INPUT_MIMES.has(a.mimeType) || a.bytes.length > MAX_UPLOAD_BYTES), "unsupported_reference", "图片参考素材需要 PNG、JPEG 或 WebP，且在资源大小限制内。");
  const { url, headers, body } = buildProviderRequest(job, connection, apiKey, inputs, imageParameters(job));
  const record = asRecord(await fetchAdapterJson(
    url, { method: "POST", headers, body, signal: combineSignal(180_000, signal) },
    Math.ceil(MAX_UPLOAD_BYTES * Math.max(1, job.count) * 1.4) + 1024 * 1024, input.fetcher ?? fetch,
    { httpPrefix: "生成服务返回 HTTP", parseCode: "invalid_response", parseMsg: "生成服务返回格式无效，需要核实原结果。" },
  ));
  check(record, "invalid_response", "生成服务返回格式无效。", true);

  const mime = MEDIA_OUTPUT_MIMES[job.format]!;
  if (connection.adapter === "openai-image") {
    check(Array.isArray(record.data) && record.data.length >= 1 && record.data.length <= job.count, "invalid_response", "生成服务返回的图片数量无效。", true);
    return record.data.map((item, idx): ImageOutput => {
      const rec = asRecord(item);
      check(rec, "invalid_response", "生成服务返回格式无效。", true);
      const meta = { name: `generated-${idx + 1}.${job.format}`, mimeType: mime };
      return typeof rec.b64_json === "string" ? { ...meta, bytes: decodeMediaBase64(rec.b64_json) } : { ...meta, url: safeResultUrl(rec.url, connection.origin!) };
    });
  }

  const outputs: ImageOutput[] = [];
  const push = (foundMime: unknown, data: unknown, label: string) => {
    check(foundMime === mime, "unsupported_result", `${label} 返回了未请求的媒体格式。`, true);
    outputs.push({ name: `generated-${outputs.length + 1}.${job.format}`, mimeType: mime, bytes: decodeMediaBase64(data) });
    check(outputs.length <= job.count, "invalid_response", "生成服务返回的图片数量超出请求。", true);
  };

  if (connection.adapter === "vertex-image") {
    check(Array.isArray(record.candidates) && record.candidates.length, "invalid_response", "Vertex AI 未返回已完成的图片结果，需要核实原结果。", true);
    for (const cand of record.candidates) {
      const parts = asRecord(asRecord(cand)?.content)?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        const entry = asRecord(part);
        const inline = entry && entry.thought !== true ? asRecord(entry.inlineData) : undefined;
        if (inline) push(inline.mimeType, inline.data, "Vertex AI");
      }
    }
  } else {
    check(typeof record.id === "string" && record.id && record.status === "completed" && Array.isArray(record.steps),
      "invalid_response", "Gemini 未返回已完成的图片作业，需要核实原结果。", true);
    for (const step of record.steps) {
      const s = asRecord(step);
      if (!s || s.type !== "model_output") continue;
      check(Array.isArray(s.content), "invalid_response", "Gemini 返回了无效的图片内容。", true);
      for (const part of s.content) {
        const p = asRecord(part);
        if (p?.type === "image") push(p.mime_type, p.data, "Gemini");
      }
    }
  }
  check(outputs.length, "no_image", "生成服务未返回图片，请检查模型或安全反馈。", true);
  return outputs;
}

function readPath(value: unknown, dotPath: string): unknown {
  if (!dotPath || dotPath === "$") return value;
  let cur = value;
  for (const seg of dotPath.split(".")) {
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function template(value: ImageJsonValue, vars: Record<string, unknown>): unknown {
  if (typeof value === "string") {
    const exact = /^\{\{\s*([^}]+?)\s*\}\}$/.exec(value);
    if (exact) return readPath(vars, exact[1]!.trim());
    return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_m, key: string) => {
      const res = readPath(vars, key.trim());
      check(typeof res === "string" || typeof res === "number" || typeof res === "boolean", "invalid_custom_template", "请求模板中的嵌入变量需要文本或数字。");
      return String(res);
    });
  }
  if (Array.isArray(value)) return value.map((i) => template(i, vars));
  return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, template(v as ImageJsonValue, vars)])) : value;
}

export async function customImageRequest(input: {
  job: MediaJob; connection: MediaConnectionView; apiKey: string; inputs?: MediaInput[];
  remoteId?: string; signal?: AbortSignal; fetcher?: typeof fetch;
}): Promise<CustomImageResult> {
  const { job, connection, apiKey, signal, remoteId } = input;
  const adapter = connection.customAdapter;
  check(connection.adapter === "custom-image" && adapter, "invalid_adapter", "自定义图像接口尚未配置。");
  check(!remoteId || adapter.poll, "invalid_adapter", "此自定义接口未配置异步查询。");
  validateImageParameters(job);
  const authHeaders: Record<string, string> = adapter.auth.type === "none" ? {} : (
    check(apiKey && !/[\r\n]/.test(apiKey), "missing_credential", "生成服务需要有效凭证。"),
    adapter.auth.type === "bearer" ? { Authorization: `Bearer ${apiKey}` } : { [adapter.auth.header!]: `${adapter.auth.prefix ?? ""}${apiKey}` }
  );
  const request = job.inputAssetIds.length ? adapter.edit : adapter.generate;
  check(request, "unsupported_reference", "此自定义接口尚未配置参考图请求。");
  const vars = {
    model: job.modelId, prompt: job.prompt, parameters: imageParameters(job),
    references: (input.inputs ?? []).map((a) => {
      check(INPUT_MIMES.has(a.mimeType) && a.bytes.length <= MAX_UPLOAD_BYTES, "unsupported_reference", "参考图片格式或大小不受支持。");
      const base64 = a.bytes.toString("base64");
      return adapter.referenceTemplate !== undefined
        ? template(adapter.referenceTemplate, { reference: { name: a.name, mimeType: a.mimeType, base64, dataUrl: `data:${a.mimeType};base64,${base64}` } })
        : { name: a.name, mime_type: a.mimeType, data: base64 };
    }),
  };
  const expandedPath = (remoteId ? adapter.poll!.path : request.path)
    .replaceAll("{{model}}", encodeURIComponent(job.modelId))
    .replaceAll("{{jobId}}", encodeURIComponent(remoteId ?? ""));
  check(!/\{\{|\}\}/.test(expandedPath), "invalid_custom_path", "接口路径包含不支持的变量。");
  const value = await fetchAdapterJson(
    mediaEndpoint(connection, expandedPath.replace(/^\/+/, "")),
    {
      method: remoteId ? "GET" : "POST",
      headers: { ...(!remoteId ? request.headers : {}), ...authHeaders, ...(!remoteId ? { "Content-Type": "application/json" } : {}) },
      ...(!remoteId ? { body: JSON.stringify(template(request.body, vars)) } : {}),
      signal: combineSignal(remoteId ? 30_000 : 180_000, signal),
    },
    Math.ceil(MAX_UPLOAD_BYTES * job.count * 1.4) + 1024 * 1024, input.fetcher ?? fetch,
    { isPoll: Boolean(remoteId), httpPrefix: "图像接口返回HTTP", parseCode: "invalid_custom_response", parseMsg: "图像接口返回格式无效，请核对原作业。" },
  );
  if (adapter.poll) {
    const status = readPath(value, adapter.poll.statusPath);
    check(!(typeof status === "string" && adapter.poll.failedValues.includes(status)), "custom_job_failed", "服务报告图像生成失败。");
    if (!(typeof status === "string" && adapter.poll.completeValues.includes(status))) {
      const id = remoteId ?? readPath(value, adapter.poll.idPath);
      check(typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id), "invalid_custom_job", "异步接口未返回有效作业标识，请核对原请求。", true);
      return { status: "running", remoteId: id, nextPollAt: Date.now() + (adapter.poll.intervalMs ?? 5000) };
    }
  }
  const raw = readPath(value, adapter.response.imagesPath);
  const items = Array.isArray(raw) ? raw : raw == null ? [] : [raw];
  check(items.length && items.length <= job.count, "invalid_custom_response", "接口未返回符合请求数量的图片。", true);
  const mime = MEDIA_OUTPUT_MIMES[job.format]!;
  return {
    status: "completed",
    outputs: items.map((item, idx): ImageOutput => {
      const supplied = adapter.response.mimeTypePath ? readPath(item, adapter.response.mimeTypePath) : undefined;
      check(supplied === undefined || supplied === mime, "unsupported_result", "返回图片格式与请求不一致。", true);
      const meta = { name: `generated-${idx + 1}.${job.format}`, mimeType: mime };
      const encoded = adapter.response.base64Path !== undefined ? readPath(item, adapter.response.base64Path) : undefined;
      if (typeof encoded === "string") {
        const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(encoded);
        check(!dataUrl || dataUrl[1] === mime, "unsupported_result", "返回图片格式与请求不一致。", true);
        return { ...meta, bytes: decodeMediaBase64(dataUrl?.[2] ?? encoded) };
      }
      const urlVal = adapter.response.urlPath !== undefined ? readPath(item, adapter.response.urlPath) : undefined;
      return { ...meta, url: safeResultUrl(urlVal, connection.origin!, adapter.outputOrigins) };
    }),
  };
}
