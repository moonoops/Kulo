import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { stripTrackingSearchParams, type WebPageResult, type WebSource } from "@kulo/protocol";
import { Readability } from "@mozilla/readability";
import { HttpsProxyAgent } from "https-proxy-agent";
import { parseHTML } from "linkedom";
import { isKuloHttpError } from "./core/errors.js";
import { readBoundedResponseText } from "./core/http-client.js";
import { isCloudMetadataHostOrIp, isFakeIpAddress, isPrivateOrLoopbackHost, isRestrictedPublicAddress } from "./net-policy.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CONTENT_CHARS = 48_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const SKIP_MD_TAGS = new Set(["script", "style", "noscript", "nav", "header", "footer", "aside", "form", "button", "svg", "iframe", "img"]);
const BLOCK_MD_TAGS = new Set(["p", "div", "article", "section", "main", "ul", "ol", "blockquote", "tr"]);
const DECOMPRESS: Record<string, typeof gunzipSync> = { gzip: gunzipSync, br: brotliDecompressSync, deflate: inflateSync };
class WebAddressError extends Error {}

const stripBrackets = (host: string) => host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
const withTimeout = (ms: number, signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
const resolveProxy = (url: URL, errMsg: string): URL | undefined => {
  try { return resolveHttpProxyUrlForTarget(url); } catch { throw new Error(errMsg); }
};
const decompressBody = (bytes: Buffer, enc: string | undefined, maxOutputLength: number): Buffer => {
  if (!enc || enc === "identity") return bytes;
  const fn = DECOMPRESS[enc];
  if (!fn) throw new Error("不支持此网页的压缩格式。");
  return fn(bytes, { maxOutputLength });
};

export function normalizeWebSourceUrl(value: unknown, options?: { allowPrivateNetwork?: boolean }): string | undefined {
  if (typeof value !== "string" || value.length > 8192 || /[\u0000-\u0020\u007f\\]/.test(value)) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return undefined;
  const rawHost = url.hostname.toLowerCase();
  if (!rawHost.startsWith("[") && (rawHost.startsWith(".") || rawHost.includes(".."))) return undefined;
  const host = rawHost.replace(/\.+$/, "");
  if (!host || isCloudMetadataHostOrIp(host)) return undefined;
  if (!options?.allowPrivateNetwork && (host === "localhost" || /\.(?:localhost|local|internal|lan|home)$/.test(host) || (!host.includes(".") && !isIP(stripBrackets(host))) || isRestrictedPublicAddress(host))) {
    return undefined;
  }
  stripTrackingSearchParams(url);
  return url.toString();
}

export function validatePublicWebUrl(value: string, options?: { allowPrivateNetwork?: boolean }): URL {
  const normalized = normalizeWebSourceUrl(value, options);
  if (!normalized) throw new WebAddressError(options?.allowPrivateNetwork ? "只能读取非云元数据地址的 HTTP 或 HTTPS 网页。" : "只能读取公开的 HTTP 或 HTTPS 网页。");
  return new URL(normalized);
}

export const webSourceId = (url: string): string => `source-${createHash("sha256").update(url).digest("hex").slice(0, 16)}`;

export async function readWebResponseText(response: Response, limit = MAX_BODY_BYTES): Promise<string> {
  try { return await readBoundedResponseText(response, limit); }
  catch (err) {
    if (isKuloHttpError(err) && err.code === "upstream_response_too_large") throw new Error("网页响应超过大小限制。");
    throw err;
  }
}

async function pinnedRequest(url: URL, init: RequestInit, signal: AbortSignal, allowPrivateNetwork = false): Promise<Response> {
  signal.throwIfAborted();
  const host = stripBrackets(url.hostname);
  if (isCloudMetadataHostOrIp(host)) throw new WebAddressError("已阻止访问受保护的云元数据地址。");
  const proxy = resolveProxy(url, "HTTP 代理配置无效，请检查代理地址。");
  if (allowPrivateNetwork && proxy && !isPrivateOrLoopbackHost(host)) return bufferedNodeRequest(url, init, signal, undefined);
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true, verbatim: true });
  signal.throwIfAborted();
  if (allowPrivateNetwork) {
    if (!addrs.length || addrs.some((a) => isCloudMetadataHostOrIp(a.address))) throw new WebAddressError("网页域名解析到了受限云元数据地址。");
    return bufferedNodeRequest(url, init, signal, proxy && addrs.every((a) => isFakeIpAddress(a.address)) ? undefined : addrs[0]!);
  }
  if (!addrs.length || addrs.some((a) => isRestrictedPublicAddress(a.address))) {
    if (addrs.length && addrs.every((a) => isFakeIpAddress(a.address))) throw new Error("网页域名使用代理 Fake-IP DNS，请配置 Tavily 正文提取或可解析公网地址的 DNS。");
    throw new WebAddressError("网页域名解析到了受限地址，请检查地址或代理 DNS 设置。");
  }
  return bufferedNodeRequest(url, init, signal, addrs[0]!);
}

async function bufferedNodeRequest(
  url: URL, init: RequestInit, signal: AbortSignal, selected?: { address: string; family: number }, maxBodyBytes = MAX_BODY_BYTES,
): Promise<Response> {
  const proxy = resolveProxy(url, "HTTP 代理配置无效，请检查代理地址。");
  const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
  if (agent && selected) {
    const connect = agent.connect.bind(agent);
    agent.connect = (req, opts) => connect(req, opts.secureEndpoint ? { ...opts, host: selected.address, servername: stripBrackets(url.hostname) } : { ...opts, host: selected.address });
  }
  const headers = new Headers(init.headers);
  headers.set("accept-encoding", "identity");
  return new Promise<Response>((resolve, reject) => {
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: init.method ?? "GET", headers: Object.fromEntries(headers), signal,
      ...(agent ? { agent } : {}),
      ...(selected ? { lookup: (_h, opts, cb) => opts.all ? cb(null, [selected]) : cb(null, selected.address, selected.family) } : {}),
    }, (incoming) => {
      const chunks: Buffer[] = [];
      let length = 0;
      incoming.on("data", (chunk: Buffer) => {
        if ((length += chunk.length) > maxBodyBytes) incoming.destroy(new Error("服务响应超过大小限制。"));
        else chunks.push(chunk);
      });
      incoming.once("error", (err) => { agent?.destroy(); reject(err); });
      incoming.once("end", () => {
        try {
          const bytes = decompressBody(Buffer.concat(chunks), incoming.headers["content-encoding"]?.toLowerCase(), maxBodyBytes);
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(incoming.headers)) {
            if (v !== undefined && k !== "content-length" && k !== "content-encoding") responseHeaders.set(k, Array.isArray(v) ? v.join(", ") : v);
          }
          const status = incoming.statusCode ?? 502;
          resolve(new Response([204, 205, 304].includes(status) ? null : new Uint8Array(bytes), { status, headers: responseHeaders }));
        } catch { reject(new Error("未能解码网页响应，或响应超过大小限制。")); }
        finally { agent?.destroy(); }
      });
    });
    req.once("error", (err) => { agent?.destroy(); reject(signal.aborted ? signal.reason : err); });
    if (typeof init.body === "string") req.write(init.body);
    req.end();
  });
}

/** Configured service endpoints are user-owned connections; redirects never receive their credentials. */
export async function serviceApiFetch(value: string | URL, init: RequestInit, options: { maxResponseBytes?: number; timeoutMs?: number } = {}): Promise<Response> {
  const url = value instanceof URL ? value : new URL(value);
  if (!resolveProxy(url, "搜索服务的 HTTP 代理配置无效。")) return fetch(url, { ...init, redirect: "error" });
  return bufferedNodeRequest(url, init, withTimeout(options.timeoutMs ?? 30_000, init.signal ?? undefined), undefined, options.maxResponseBytes);
}
export const searchApiFetch = serviceApiFetch;

export async function safeWebRequest(value: string, options: { signal?: AbortSignal; fetch?: typeof fetch; allowPrivateNetwork?: boolean } = {}): Promise<{ response: Response; url: string }> {
  const signal = withTimeout(20_000, options.signal);
  const allowPrivateNetwork = Boolean(options.allowPrivateNetwork);
  let url = validatePublicWebUrl(value, { allowPrivateNetwork });
  for (let redirects = 0; redirects <= 5; redirects++) {
    signal.throwIfAborted();
    const init: RequestInit = { signal, redirect: "manual", headers: { "User-Agent": "Kulo-Agent/0.3", Accept: "text/markdown, text/html, text/plain, application/json;q=0.8" } };
    const response = options.fetch ? await options.fetch(url, init) : await pinnedRequest(url, init, signal, allowPrivateNetwork);
    if (!REDIRECTS.has(response.status)) return { response, url: url.toString() };
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("网页重定向缺少目标地址。");
    if (redirects === 5) throw new Error("网页重定向次数过多。");
    let redirected: URL;
    try { redirected = new URL(location, url); } catch { throw new Error("网页重定向地址无效。"); }
    url = validatePublicWebUrl(redirected.toString(), { allowPrivateNetwork });
  }
  throw new Error("网页重定向次数过多。");
}

const cleanText = (v: string) => v.replace(/\r\n?/g, "\n").replace(/[\t ]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
type DomNode = { nodeType: number; nodeName: string; textContent: string | null; childNodes: unknown; getAttribute?: (n: string) => string | null };

function elementMarkdown(node: DomNode, base: string, allowPrivateNetwork = false): string {
  if (node.nodeType === 3) return (node.textContent ?? "").replace(/\s+/g, " ");
  if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return "";
  const tag = node.nodeName.toLowerCase();
  if (SKIP_MD_TAGS.has(tag)) return "";
  if (tag === "pre") return `\n\n\`\`\`\n${node.textContent?.trim() ?? ""}\n\`\`\`\n\n`;
  if (tag === "br") return "\n";
  const children = Array.from(node.childNodes as ArrayLike<DomNode>).map((c) => elementMarkdown(c, base, allowPrivateNetwork)).join("");
  if (tag === "a") {
    const href = node.getAttribute?.("href");
    let url: string | undefined;
    try { url = href ? normalizeWebSourceUrl(new URL(href, base).toString(), { allowPrivateNetwork }) : undefined; } catch {}
    const label = children.trim().replace(/[\[\]]/g, "");
    return url && label ? `[${label}](${url.replace(/\(/g, "%28").replace(/\)/g, "%29")})` : children;
  }
  if (/^h[1-6]$/.test(tag)) return `\n\n${"#".repeat(Number(tag[1]))} ${children.trim()}\n\n`;
  if (tag === "li") return `\n- ${children.trim()}`;
  if (tag === "td" || tag === "th") return `${children.trim()} | `;
  return BLOCK_MD_TAGS.has(tag) ? `\n\n${children.trim()}\n\n` : children;
}

export function extractReadablePage(raw: string, value: string, mimeType = "text/html", options?: { allowPrivateNetwork?: boolean }): WebPageResult {
  const allowPrivateNetwork = Boolean(options?.allowPrivateNetwork);
  const url = validatePublicWebUrl(value, { allowPrivateNetwork }).toString();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new Error("网页响应超过大小限制。");
  let title = new URL(url).hostname;
  let content: string;
  if (/html|xhtml/i.test(mimeType)) {
    const { document } = parseHTML(raw);
    title = document.title?.trim() || document.querySelector("h1")?.textContent?.trim() || title;
    for (const el of document.querySelectorAll("script,style,noscript,nav,header,footer,aside,form,iframe,object,embed")) el.remove();
    const article = new Readability(document.cloneNode(true) as unknown as ConstructorParameters<typeof Readability>[0], { charThreshold: 100, keepClasses: false }).parse();
    const selected = article?.content
      ? parseHTML(`<html><body>${article.content}</body></html>`).document.body
      : document.querySelector("article,main,[role=main]") ?? document.body ?? document.documentElement;
    if (article?.title?.trim()) title = article.title.trim();
    content = cleanText(elementMarkdown(selected, url, allowPrivateNetwork)) || cleanText(article?.textContent ?? selected.textContent ?? "");
  } else if (/^text\/|(?:json|xml)/i.test(mimeType)) {
    content = cleanText(raw);
    title = /^#\s+(.+)$/m.exec(content)?.[1]?.trim() || title;
  } else throw new Error("此地址不是可读取的文本网页。");
  if (!content) throw new Error("未能提取网页正文，页面可能需要浏览器渲染。");
  const truncated = content.length > MAX_CONTENT_CHARS;
  content = content.slice(0, MAX_CONTENT_CHARS);
  const source: WebSource = { id: webSourceId(url), title: title.slice(0, 500), url, snippet: content.slice(0, 600), fetchedAt: Date.now() };
  return { url, title: source.title, content, truncated, sources: [source] };
}

export function sanitizeSearchSuggestions(html: string): string {
  if (!html.trim() || html.length > 24_000) return "";
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  for (const el of document.querySelectorAll("script,iframe,object,embed,link,base,form,input,textarea,button,video,audio,meta,svg,math")) el.remove();
  const unsafeCss = (v: string) => /\\|@import|@font-face|url\s*\(|image(?:-set)?\s*\(/i.test(v.replace(/\/\*[\s\S]*?\*\//g, ""));
  for (const el of document.querySelectorAll("*")) {
    if (el.localName === "style" && unsafeCss(el.textContent ?? "")) { el.remove(); continue; }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (/^on/i.test(name) || ["srcdoc", "formaction", "action"].includes(name) || (name === "style" && unsafeCss(attr.value))) el.removeAttribute(attr.name);
    }
    if (el.localName === "a") {
      const href = normalizeWebSourceUrl(el.getAttribute("href"));
      if (href) {
        el.setAttribute("href", href);
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      } else el.removeAttribute("href");
    }
    for (const a of ["src", "srcset", "poster"]) el.removeAttribute(a);
  }
  return document.body.innerHTML.slice(0, 24_000);
}

export async function fetchWebPage(options: {
  url: string; signal?: AbortSignal; fetch?: typeof fetch; tavily?: { baseUrl: string; apiKey: string }; allowPrivateNetwork?: boolean;
}): Promise<WebPageResult> {
  const allowPrivateNetwork = Boolean(options.allowPrivateNetwork);
  const parsed = validatePublicWebUrl(options.url, { allowPrivateNetwork });
  const url = parsed.toString();
  const signal = withTimeout(25_000, options.signal);
  let directError: unknown;
  try {
    const result = await safeWebRequest(url, { signal, fetch: options.fetch, allowPrivateNetwork });
    if (!result.response.ok) { await result.response.body?.cancel(); throw new Error(`网页读取失败（HTTP ${result.response.status}）。`); }
    const type = result.response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "text/html";
    return extractReadablePage(await readWebResponseText(result.response), result.url, type, { allowPrivateNetwork });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof WebAddressError) throw error;
    directError = error;
  }
  // Private/loopback URLs must NEVER fall back to cloud extractors (Exa/Tavily).
  if (!options.tavily || isPrivateOrLoopbackHost(parsed.hostname)) throw directError;
  const response = await (options.fetch ?? searchApiFetch)(`${options.tavily.baseUrl.replace(/\/$/, "")}/extract`, {
    method: "POST", redirect: "error", signal,
    headers: { Authorization: `Bearer ${options.tavily.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ urls: [url], format: "markdown", extract_depth: "advanced", include_images: false }),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`网页提取失败（HTTP ${response.status}）。`); }
  let data: unknown;
  try { data = JSON.parse(await readWebResponseText(response)); } catch { signal.throwIfAborted(); throw new Error("网页提取服务返回了无效响应。"); }
  const results = data && typeof data === "object" && "results" in data ? (data as { results?: unknown }).results : undefined;
  const match = Array.isArray(results)
    ? results.find((item): item is { raw_content: string; url?: unknown } =>
        Boolean(item && typeof item === "object" && typeof (item as { raw_content?: unknown }).raw_content === "string" && normalizeWebSourceUrl((item as { url?: unknown }).url) === url))
    : undefined;
  if (!match?.raw_content.trim()) throw new Error("网页提取服务未能读取此页面。");
  return extractReadablePage(match.raw_content, url, "text/markdown");
}

const REMOTE_FETCH_NODE_SCRIPT = `
const http = require("node:http"), https = require("node:https"), net = require("node:net"), dns = require("node:dns/promises"), zlib = require("node:zlib");
const MAX = 2 * 1024 * 1024, META = new Set(["metadata.google.internal", "metadata.goog", "metadata.azure.internal", "instance-data", "instance-data.ec2.internal"]);
function isMeta(raw) {
  const s = String(raw || "").trim().replace(/^\\[|\\]$/g, "").replace(/\\.$/, "").toLowerCase();
  if (!s || META.has(s)) return true;
  const m = /^::ffff:(\\d+\\.\\d+\\.\\d+\\.\\d+)$/.exec(s), h = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  const v4 = net.isIP(s) === 4 ? s : (m && net.isIP(m[1]) === 4 ? m[1] : h ? ((a, b) => [a>>8, a&255, b>>8, b&255].join("."))(parseInt(h[1], 16), parseInt(h[2], 16)) : null);
  if (v4) { const [a, b, c, d] = v4.split(".").map(Number); return (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200) || a === 0; }
  if (net.isIP(s) === 6) {
    if (s === "::" || s === "0:0:0:0:0:0:0:0" || /^fd00:0?ec2:(?:0:){0,5}:?0?254$/i.test(s)) return true;
    const f = parseInt(s.split(":")[0] || "0", 16);
    if (Number.isFinite(f) && (f & 0xffc0) === 0xfe80) return true;
  }
  return false;
}
async function fetchOnce(targetUrl) {
  const u = new URL(targetUrl), host = u.hostname.replace(/^\\[|\\]$/g, "");
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) throw new Error("无效的 HTTP/HTTPS 地址");
  if (isMeta(host)) throw new Error("已阻止访问受保护的云元数据地址。");
  const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await dns.lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => isMeta(a.address))) throw new Error("目标地址解析到了受保护的云元数据地址。");
  const sel = addrs[0];
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? https.request : http.request)(u, {
      method: "GET", timeout: 18000,
      headers: { "User-Agent": "Kulo-Agent/0.3", Accept: "text/markdown, text/html, text/plain, application/json;q=0.8", "Accept-Encoding": "identity" },
      lookup: (_h, o, cb) => o.all ? cb(null, [sel]) : cb(null, sel.address, sel.family),
    }, (res) => {
      const chunks = []; let len = 0;
      res.on("data", (c) => { if ((len += c.length) > MAX) res.destroy(new Error("网页响应超过大小限制。")); else chunks.push(c); });
      res.once("error", reject);
      res.once("end", () => {
        try {
          let buf = Buffer.concat(chunks); const enc = String(res.headers["content-encoding"] || "").toLowerCase();
          if (enc === "gzip") buf = zlib.gunzipSync(buf, { maxOutputLength: MAX });
          else if (enc === "br") buf = zlib.brotliDecompressSync(buf, { maxOutputLength: MAX });
          else if (enc === "deflate") buf = zlib.inflateSync(buf, { maxOutputLength: MAX });
          resolve({ status: res.statusCode || 502, headers: res.headers, body: buf.toString("utf8") });
        } catch (err) { reject(err); }
      });
    });
    req.once("timeout", () => req.destroy(new Error("远端设备网页读取超时。")));
    req.once("error", reject); req.end();
  });
}
(async () => {
  let cur = process.argv[1];
  for (let i = 0; i <= 5; i++) {
    const res = await fetchOnce(cur);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (!res.headers.location || i === 5) throw new Error("网页重定向失败或次数过多。");
      cur = new URL(res.headers.location, cur).toString(); continue;
    }
    process.stdout.write(JSON.stringify({ status: res.status, finalUrl: cur, contentType: String(res.headers["content-type"] || "text/html").split(";")[0].trim().toLowerCase(), body: res.body }));
    return;
  }
})().catch((err) => { process.stderr.write(String(err?.message ?? err)); process.exit(1); });
`;

/** Fetches a private/loopback URL directly from a remote execution environment. */
export async function fetchWebPageViaEnv(options: {
  exec: (command: readonly string[], opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  url: string; signal?: AbortSignal;
}): Promise<WebPageResult> {
  const parsed = validatePublicWebUrl(options.url, { allowPrivateNetwork: true });
  const res = await options.exec(["node", "-e", REMOTE_FETCH_NODE_SCRIPT, parsed.toString()], { timeoutMs: 22_000, signal: options.signal });
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || `远端设备网页读取失败（退出码 ${res.exitCode}）。`);
  let payload: { status?: number; finalUrl?: string; contentType?: string; body?: string };
  try { payload = JSON.parse(res.stdout) as typeof payload; } catch { throw new Error("远端设备返回了无效的网页响应。"); }
  if (typeof payload.status !== "number" || payload.status < 200 || payload.status >= 300) throw new Error(`远端设备网页读取失败（HTTP ${payload.status ?? "unknown"}）。`);
  return extractReadablePage(payload.body ?? "", payload.finalUrl ?? parsed.toString(), payload.contentType ?? "text/html", { allowPrivateNetwork: true });
}
