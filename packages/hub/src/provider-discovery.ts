import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { HttpsProxyAgent } from "https-proxy-agent";
import * as P from "@kulo/protocol";
import { tokenLimit } from "./config.js";
import { asRecord, compact, readNonEmptyString } from "./core/validation.js";
import { fetchFishAudioModels, isFishAudioBaseUrl } from "./fish-audio-catalog.js";
import { getDirectDispatcher } from "./http-transport.js";
import { isPrivateLocalModelEndpoint } from "./local-model-endpoint.js";
import { providerAuthHeaders, providerModelsUrl, sanitizeModalitiesList } from "./provider-connections.js";
import { fetchVertexPublicModels } from "./vertex-public-catalog.js";

export interface RawDiscoveredModel {
  id: string; purpose?: P.ModelPurpose; protocolAdapter?: P.ModelProtocolAdapter; voices?: string[];
  inputModalities?: P.ModelModality[]; outputModalities?: P.ModelModality[];
  reasoning?: boolean; name?: string; contextWindow?: number; maxInputTokens?: number; maxTokens?: number;
}

const MAX_PAGES = 100;
const MAX_MODELS = 50_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const GOOGLE_GEN_METHODS = new Set(["generateContent", "streamGenerateContent", "generateImages", "generateImage", "bidiGenerateContent", "embedContent", "batchEmbedContents"]);
const DECOMPRESS: Record<string, (b: Buffer, o: { maxOutputLength: number }) => Buffer> = {
  gzip: gunzipSync, br: brotliDecompressSync, deflate: inflateSync,
};

const MANUAL_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function toHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) v.forEach((e) => headers.append(k, e));
    else if (v !== undefined) headers.set(k, v);
  }
  return headers;
}

function formatDirectFetchError(err: unknown, signal: AbortSignal): Error {
  if (signal.aborted) return new Error("获取模型列表已取消或超时。");
  const cause = err instanceof Error ? err.cause : undefined;
  const causeMsg = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  if (/unexpected redirect/i.test(causeMsg)) return new Error("模型列表接口发生重定向，已停止请求。");
  const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? (err as NodeJS.ErrnoException | undefined)?.code;
  if (code && /^[A-Z_\d]+$/.test(code)) return new Error(`获取模型列表网络请求失败 (${code})，请检查网络连接。`);
  if (err instanceof Error && err.message === "fetch failed" && causeMsg) return new Error(`获取模型列表失败：${causeMsg}`);
  return err instanceof Error ? err : new Error(String(err));
}

export async function fetchModelListPage(
  url: URL, headers: Record<string, string>, signal: AbortSignal, opts?: { allowManualRedirect?: boolean },
): Promise<Response> {
  signal.throwIfAborted();
  const localDirect = isPrivateLocalModelEndpoint(url.href);
  let proxy: URL | undefined;
  try { proxy = localDirect ? undefined : resolveHttpProxyUrlForTarget(url); }
  catch { throw new Error("HTTP 代理配置无效或不支持，请检查代理地址。"); }
  const manualRedirect = opts?.allowManualRedirect === true;
  const init = {
    method: "GET", headers, cache: "no-store" as const,
    redirect: manualRedirect ? ("manual" as const) : ("error" as const), signal,
  };
  if (!proxy) {
    try {
      return await globalThis.fetch(url, localDirect ? ({ ...init, dispatcher: getDirectDispatcher() } as unknown as RequestInit) : init);
    } catch (err) {
      throw formatDirectFetchError(err, signal);
    }
  }
  let agent: HttpsProxyAgent<string>;
  try { agent = new HttpsProxyAgent(proxy); }
  catch { throw new Error("HTTP 代理配置无效，请检查代理地址。"); }
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finish = (res: Response | Error) => {
      if (settled) return;
      settled = true;
      agent.destroy();
      res instanceof Error ? reject(res) : resolve(res);
    };
    const onError = (err: Error) => {
      if (signal.aborted) return finish(new Error("获取模型列表已取消或超时。"));
      const code = (err as NodeJS.ErrnoException).code;
      finish(new Error(`通过 HTTP 代理获取模型列表失败${code && /^[A-Z_\d]+$/.test(code) ? ` (${code})` : ""}，请检查网络连接。`));
    };
    try {
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
        method: "GET", headers: { ...headers, "Accept-Encoding": "identity" }, signal, agent,
      }, (inc) => {
        inc.once("error", onError);
        inc.once("aborted", () => onError(new Error("模型列表响应中断。")));
        const status = inc.statusCode ?? 500;
        if (status >= 300 && status < 400) {
          inc.resume();
          if (manualRedirect && MANUAL_REDIRECT_STATUSES.has(status)) {
            return finish(new Response(null, { status, headers: toHeaders(inc.headers) }));
          }
          return finish(new Error(`模型列表接口发生重定向 (HTTP ${status})，已停止请求。`));
        }
        const chunks: Buffer[] = [];
        let length = 0;
        inc.on("data", (c: Buffer) => {
          if ((length += c.length) > MAX_RESPONSE_BYTES) { finish(new Error("模型列表响应超过大小限制，未返回不完整结果。")); inc.destroy(); }
          else chunks.push(c);
        });
        inc.once("end", () => {
          if (settled) return;
          try {
            let bytes: Buffer = Buffer.concat(chunks);
            const enc = inc.headers["content-encoding"]?.toLowerCase();
            if (enc && enc !== "identity") {
              if (!DECOMPRESS[enc]) throw new Error("不支持的响应压缩格式。");
              bytes = DECOMPRESS[enc]!(bytes, { maxOutputLength: MAX_RESPONSE_BYTES });
            }
            finish(new Response(status === 204 || status === 205 ? null : new Uint8Array(bytes), { status, headers: toHeaders(inc.headers) }));
          } catch { finish(new Error("模型列表响应无法读取或超过大小限制。")); }
        });
      });
      req.once("error", onError);
      req.end();
    } catch { finish(new Error("通过 HTTP 代理发送模型列表请求失败，请检查网络与接口配置。")); }
  });
}

export const supportsApiModelDiscovery = (api: P.CustomProviderApi): boolean =>
  api !== "bedrock-converse-stream" && api !== "pi-messages" && api !== "openai-codex-responses";

function discoveryRequest(baseUrl: string, api: P.CustomProviderApi, apiKey?: string, bearerFallback = false) {
  if (!supportsApiModelDiscovery(api)) throw new Error("此协议不支持通过 API Key 获取实时模型列表，请手动添加模型。");
  const headers: Record<string, string> = {
    Accept: "application/json", "Cache-Control": "no-cache, no-store",
    ...providerAuthHeaders(api, apiKey, { bearerFallback }),
  };
  const url = new URL(providerModelsUrl(api, baseUrl));
  if (api === "google-vertex") {
    url.searchParams.set("listAllVersions", "true");
    url.searchParams.set("view", "PUBLISHER_MODEL_VIEW_FULL");
    url.searchParams.set("pageSize", "100");
  }
  return { url, headers };
}

export function parseModelListPage(json: unknown, api: P.CustomProviderApi): { models: RawDiscoveredModel[]; body: Record<string, unknown> } {
  const body = asRecord(json);
  if (!body) throw new Error("模型列表响应格式无效。");
  if (body.error) throw new Error("供应商返回了模型列表错误。");
  const list = Array.isArray(body.data) ? body.data : Array.isArray(body.models) ? body.models : Array.isArray(body.publisherModels) ? body.publisherModels : undefined;
  if (!list) throw new Error("模型列表响应缺少 data、models 或 publisherModels 数组。");
  if (list.length > MAX_MODELS) throw new Error("模型列表超过获取上限，请缩小供应商返回范围。");
  const models = list.flatMap((entry): RawDiscoveredModel[] => {
    const item = asRecord(entry);
    if (!item) throw new Error("模型列表响应包含无效的模型条目。");
    const resName = readNonEmptyString(item.name) ?? "";
    const id = readNonEmptyString(item.id) ?? resName.replace(/^(?:publishers\/[^/]+\/)?models\//, "");
    if (!id) throw new Error("模型列表响应包含无效的模型 ID。");
    const methods = Array.isArray(item.supportedGenerationMethods) ? item.supportedGenerationMethods : undefined;
    if (api === "google-generative-ai" && methods && P.inferModelPurpose({ id }) === "chat" && !methods.some((m) => GOOGLE_GEN_METHODS.has(String(m)))) return [];
    const name = readNonEmptyString(item.display_name) ?? readNonEmptyString(item.displayName)
      ?? (resName && !/^(?:publishers\/[^/]+\/)?models\//.test(resName) ? resName : undefined);
    const top = asRecord(item.top_provider);
    const arch = asRecord(item.architecture);
    const inputModalities = sanitizeModalitiesList(item.input_modalities ?? item.inputModalities ?? arch?.input_modalities, { mapFileToPdf: true });
    const outputModalities = sanitizeModalitiesList(item.output_modalities ?? item.outputModalities ?? arch?.output_modalities);
    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters.filter((v): v is string => typeof v === "string") : undefined;
    const reasoning = typeof item.reasoning === "boolean" ? item.reasoning
      : params ? params.includes("reasoning") || params.includes("include_reasoning") : undefined;
    const explicit = typeof item.purpose === "string" && (P.MODEL_PURPOSES as readonly string[]).includes(item.purpose) ? (item.purpose as P.ModelPurpose) : undefined;
    const inferred = P.inferModelPurpose(compact({ id, purpose: explicit, outputModalities }));
    const purpose: P.ModelPurpose | undefined =
      (methods?.some((m) => m === "generateImages" || m === "generateImage") || P.isImageGenerationModel(compact({ id, outputModalities }))) ? "image"
      : methods?.includes("bidiGenerateContent") && inferred === "chat" ? "live"
      : methods?.some((m) => m === "embedContent" || m === "batchEmbedContents") && inferred === "chat" ? "embedding"
      : inferred !== "chat" ? inferred : undefined;
    // Some APIs publish a model-wide window and a smaller limit for the route.
    // Do not infer the available input from the maximum completion length.
    const contextWindow = tokenLimit(item.context_window) ?? tokenLimit(item.context_length) ?? tokenLimit(item.contextWindow);
    const limits = [item.max_input_tokens, item.inputTokenLimit, item.input_token_limit,
      item.maxInputTokens, top?.context_length, top?.max_input_tokens].map(tokenLimit).filter((v): v is number => v !== undefined);
    const maxInputTokens = limits.length ? Math.min(...limits, contextWindow ?? Infinity) : undefined;
    const maxTokens = tokenLimit(item.max_output_tokens) ?? tokenLimit(item.outputTokenLimit)
      ?? tokenLimit(top?.max_completion_tokens) ?? tokenLimit(item.max_tokens);
    return [compact({
      id, purpose, inputModalities, outputModalities, reasoning, name,
      contextWindow: contextWindow ?? maxInputTokens, maxInputTokens, maxTokens,
    })];
  });
  return { models, body };
}

function nextPageUrl(current: URL, body: Record<string, unknown>, models: RawDiscoveredModel[], api: P.CustomProviderApi): URL | undefined {
  if (body.nextPageToken !== undefined && typeof body.nextPageToken !== "string") throw new Error("模型列表分页标记无效。");
  if (typeof body.nextPageToken === "string" && body.nextPageToken) {
    const next = new URL(current);
    next.searchParams.set("pageToken", body.nextPageToken);
    return next;
  }
  if (body.has_more !== undefined && typeof body.has_more !== "boolean") throw new Error("模型列表分页标记无效。");
  if (body.has_more === true) {
    const lastId = readNonEmptyString(body.last_id) ?? models.at(-1)?.id;
    if (!lastId) throw new Error("模型列表缺少下一页游标。");
    const next = new URL(current);
    next.searchParams.set(api === "anthropic-messages" ? "after_id" : "after", lastId);
    return next;
  }
  if (typeof body.nextLink === "string" && body.nextLink) return new URL(body.nextLink, current);
  if (body.nextLink != null && typeof body.nextLink !== "string") throw new Error("模型列表下一页地址无效。");
  return undefined;
}

const isModelBestBaseUrl = (raw: string): boolean => {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "api.modelbest.cn" || host === "api.modelbest.ai";
  } catch { return false; }
};

export async function fetchLiveProviderModels(options: {
  baseUrl: string; api: P.CustomProviderApi; apiKey?: string; preset?: string; signal: AbortSignal;
}): Promise<RawDiscoveredModel[]> {
  try {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]);
    if (options.preset === "fish-audio" || isFishAudioBaseUrl(options.baseUrl)) {
      return await fetchFishAudioModels({ baseUrl: options.baseUrl, apiKey: options.apiKey, fetchPage: fetchModelListPage, signal });
    }
    if (options.api === "google-vertex" && P.isOfficialVertexBaseUrl(options.baseUrl)) {
      return await fetchVertexPublicModels(
        (url, s) => fetchModelListPage(url, { Accept: "text/html", "Cache-Control": "no-cache, no-store" }, s, { allowManualRedirect: true }),
        signal,
      );
    }
    const primary = discoveryRequest(options.baseUrl, options.api, options.apiKey);
    if (primary.url.username || primary.url.password) throw new Error("BaseURL 不能包含用户名或密码。");
    const origin = primary.url.origin;
    let current: URL | undefined = primary.url;
    let headers = primary.headers;
    const visited = new Set<string>();
    const models = new Map<string, RawDiscoveredModel>();
    while (current) {
      if (visited.size >= MAX_PAGES) throw new Error("模型列表页数超过获取上限，未返回不完整结果。");
      if (current.origin !== origin || current.username || current.password) throw new Error("模型列表分页地址更换了服务来源，已停止请求。");
      if (visited.has(current.href)) throw new Error("模型列表分页游标重复，未返回不完整结果。");
      visited.add(current.href);
      let res = await fetchModelListPage(current, headers, signal);
      if (res.status === 401 && options.api === "anthropic-messages" && options.apiKey && primary.url.hostname !== "api.anthropic.com" && !headers.Authorization) {
        headers = discoveryRequest(options.baseUrl, options.api, options.apiKey, true).headers;
        res = await fetchModelListPage(current, headers, signal);
      }
      if (!res.ok) {
        if (options.api === "google-vertex" && options.apiKey && (res.status === 401 || res.status === 403)) {
          const errBody = await res.json().catch(() => undefined) as { error?: { message?: unknown; details?: Array<{ reason?: unknown }> } } | undefined;
          if ((typeof errBody?.error?.message === "string" && /API keys are not supported/i.test(errBody.error.message))
            || (Array.isArray(errBody?.error?.details) && errBody.error.details.some((d) => d?.reason === "CREDENTIALS_MISSING"))) {
            throw new Error(`当前 API Key 不支持 Vertex AI 模型列表接口 (HTTP ${res.status})，可手动添加模型后测试调用。`);
          }
        }
        const detail = res.status === 401 || res.status === 403 ? "认证失败" : "获取模型列表失败";
        const suffix = options.api === "google-vertex" ? "。当前凭据可能不支持 Vertex AI 模型列表接口，可手动添加模型。" : "";
        throw new Error(`${detail} (HTTP ${res.status})${suffix}`);
      }
      const page = parseModelListPage(await res.json(), options.api);
      for (const m of page.models) models.set(m.id, m);
      if (models.size > MAX_MODELS) throw new Error("模型列表超过获取上限，未返回不完整结果。");
      current = nextPageUrl(current, page.body, page.models, options.api);
    }
    if (options.preset === "modelbest-cn" || options.preset === "modelbest" || isModelBestBaseUrl(options.baseUrl)) {
      const hasO55 = [...models.keys()].some((id) => /^minicpm-o[-_]?5[._-]5$/i.test(id));
      if (!hasO55) {
        models.set("MiniCPM-o-5.5", {
          id: "MiniCPM-o-5.5",
          name: "MiniCPM-o 5.5",
          purpose: "live",
          protocolAdapter: "minicpmo-realtime",
          voices: ["zh", "en"],
          inputModalities: ["text", "audio", "image", "video"],
          outputModalities: ["audio", "text"],
          reasoning: false,
          contextWindow: 32_768,
        });
      }
    }
    return [...models.values()];
  } catch (error) {
    throw new Error(P.redactSensitiveText(error instanceof Error ? error.message : String(error), options.apiKey ? [options.apiKey] : []));
  }
}
