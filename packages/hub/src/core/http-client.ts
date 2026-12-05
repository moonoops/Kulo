import dns from "node:dns";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { Agent, Dispatcher1Wrapper, ProxyAgent, type Dispatcher } from "undici";
import {
  MAX_SAFE_HTTP_REDIRECTS, SAFE_HTTP_REDIRECT_STATUSES, assertSafeDnsAddress,
  isPrivateOrLoopbackHost, prepareSafeHttpRedirect, validateTargetUrl, type HttpUrlPolicy,
} from "../net-policy.js";
import { KuloHttpError, isKuloHttpError } from "./errors.js";
import { parseWithSchema, type SafeParseSchema } from "./validation.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const processFetch = globalThis.fetch;
const directAgents = new Map<string, Agent>();
const proxyAgents = new Map<string, ProxyAgent>();

export type HubHeadersInit = ConstructorParameters<typeof Headers>[0];
export interface HubFetchOptions {
  method?: string; headers?: HubHeadersInit; body?: RequestInit["body"]; json?: unknown;
  signal?: AbortSignal; timeoutMs?: number; maxBytes?: number;
  redirect?: "error" | "manual" | "safe"; maxRedirects?: number; authHeaderName?: string;
  proxy?: boolean; bypassProxyForPrivate?: boolean; policy?: HttpUrlPolicy;
  baseFetch?: typeof fetch; redact?: (text: string) => string;
}
export interface HubFetchJsonOptions<T> extends HubFetchOptions {
  schema?: SafeParseSchema<T>; allowEmpty?: boolean; errorMessage?: string;
}

function createCheckedLookup(policy: HttpUrlPolicy) {
  const verify = (addr: string): NodeJS.ErrnoException | null => {
    try { assertSafeDnsAddress(addr, policy); return null; } catch (err) { return err as NodeJS.ErrnoException; }
  };
  return (hostname: string, options: dns.LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => {
    dns.lookup(hostname, options, (err, address, family) => {
      if (err) return cb(err, address as string, family);
      if (Array.isArray(address)) {
        for (const item of address) { const f = verify(item.address); if (f) return cb(f, []); }
        return cb(null, address);
      }
      const fail = verify(address);
      return fail ? cb(fail, "", 0) : cb(null, address, family);
    });
  };
}

function resolveDispatcher(url: URL, opts: HubFetchOptions): Dispatcher {
  const bypass = Boolean(opts.bypassProxyForPrivate) && isPrivateOrLoopbackHost(url.hostname);
  if (opts.proxy !== false && !bypass) {
    let proxy: URL | undefined;
    try { proxy = resolveHttpProxyUrlForTarget(url.href); }
    catch (cause) { throw new KuloHttpError(500, "http_proxy_invalid", "HTTP 代理配置无效。", { cause }); }
    if (proxy) {
      let agent = proxyAgents.get(proxy.href);
      if (!agent) { agent = new ProxyAgent({ uri: proxy.href, proxyTunnel: true }); proxyAgents.set(proxy.href, agent); }
      return new Dispatcher1Wrapper(agent);
    }
  }
  const p = opts.policy;
  const key = !p || p.dnsCheck === false ? "plain"
    : `${p.allowPrivateNetwork ?? "any"}:${p.requirePrivateNetwork ?? false}:${p.blockCloudMetadata ?? true}`;
  let agent = directAgents.get(key);
  if (!agent) {
    agent = key === "plain" ? new Agent() : new Agent({ connect: { lookup: createCheckedLookup(p!) as never } });
    directAgents.set(key, agent);
  }
  return new Dispatcher1Wrapper(agent);
}

export async function readBoundedResponseBuffer(response: Response, maxBytes = DEFAULT_MAX_BYTES): Promise<Buffer> {
  const len = maxBytes > 0 ? Number(response.headers.get("content-length")) : NaN;
  if (Number.isFinite(len) && len > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new KuloHttpError(502, "upstream_response_too_large", "上游响应体积超过限制。");
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (maxBytes > 0 && (total += value.byteLength) > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new KuloHttpError(502, "upstream_response_too_large", "上游响应体积超过限制。");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

export const readBoundedResponseText = async (response: Response, maxBytes = DEFAULT_MAX_BYTES): Promise<string> =>
  (await readBoundedResponseBuffer(response, maxBytes)).toString("utf8");

export async function hubFetch(target: string | URL, options: HubFetchOptions = {}): Promise<Response> {
  const policy: HttpUrlPolicy = { allowHttp: true, ...options.policy };
  let currentUrl = validateTargetUrl(target, policy);
  const initialOrigin = currentUrl.origin;
  let method = (options.method ?? (options.json !== undefined ? "POST" : "GET")).toUpperCase();
  let headers = new Headers(options.headers);
  let body: RequestInit["body"] = options.body;
  if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const signal = options.signal && timer ? AbortSignal.any([options.signal, timer]) : (options.signal ?? timer);
  const redirectMode = options.redirect ?? "error";
  const maxRedirects = options.maxRedirects ?? MAX_SAFE_HTTP_REDIRECTS;
  const fetchFn = options.baseFetch ?? processFetch;
  const redact = options.redact ?? ((s: string) => s);

  for (let hop = 0; ; hop++) {
    const init = {
      method, headers, redirect: redirectMode === "safe" ? "manual" : redirectMode,
      ...(body !== undefined ? { body } : {}), ...(signal ? { signal } : {}),
      ...(!options.baseFetch ? { dispatcher: resolveDispatcher(currentUrl, options) } : {}),
    } as RequestInit;
    let response: Response;
    try { response = await fetchFn(currentUrl, init); }
    catch (cause) {
      if (isKuloHttpError(cause)) throw cause;
      if (cause instanceof Error && isKuloHttpError(cause.cause)) throw cause.cause;
      if ((cause instanceof Error && cause.name === "TimeoutError") || (signal?.aborted && !options.signal?.aborted)) {
        throw new KuloHttpError(504, "upstream_timeout", "上游 HTTP 请求超时。", { cause });
      }
      if (options.signal?.aborted) throw new KuloHttpError(499, "upstream_aborted", "上游 HTTP 请求已取消。", { cause });
      throw new KuloHttpError(502, "upstream_network_error", cause instanceof Error ? redact(cause.message) : "上游网络请求失败。", { cause });
    }
    if (redirectMode !== "safe" || !SAFE_HTTP_REDIRECT_STATUSES.has(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    if (hop >= maxRedirects) throw new KuloHttpError(502, "connection_redirect_limit", "HTTP 重定向次数过多。");
    const next = prepareSafeHttpRedirect({
      status: response.status, location: response.headers.get("location"),
      currentUrl, initialOrigin, method, headers, body, authHeaderName: options.authHeaderName,
    });
    currentUrl = validateTargetUrl(next.url, policy);
    method = next.method; headers = next.headers; body = next.body;
  }
}

export async function hubFetchJson<T = unknown>(target: string | URL, options: HubFetchJsonOptions<T> = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  const response = await hubFetch(target, { ...options, headers });
  const text = await readBoundedResponseText(response, options.maxBytes ?? DEFAULT_MAX_BYTES);
  if (!response.ok) {
    const snippet = (options.redact ?? ((s: string) => s))(text.trim().slice(0, 300));
    throw new KuloHttpError(response.status, "upstream_http_error", options.errorMessage ?? `上游服务返回 HTTP ${response.status}`, {
      details: { upstreamStatus: response.status, ...(snippet ? { snippet } : {}) },
    });
  }
  if (!text.trim()) {
    if (options.allowEmpty) return undefined as T;
    throw new KuloHttpError(502, "upstream_invalid_json", "上游返回空响应。");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (cause) { throw new KuloHttpError(502, "upstream_invalid_json", "上游响应不是有效的 JSON。", { cause }); }
  return options.schema ? parseWithSchema(options.schema, parsed, { status: 502, code: "upstream_invalid_json" }) : (parsed as T);
}
