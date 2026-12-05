import { isIP } from "node:net";
import { KuloHttpError } from "./core/errors.js";

const CLOUD_METADATA_HOSTNAMES = new Set([
  "metadata.google.internal", "metadata.goog", "metadata.azure.internal",
  "instance-data", "instance-data.ec2.internal",
]);
const LOCAL_NETWORK_SUFFIXES = [".local", ".lan", ".home.arpa", ".internal", ".localdomain"] as const;
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

export const SAFE_HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_SAFE_HTTP_REDIRECTS = 3;

export function stripBrackets(value: string): string {
  return value.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

export function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  if (isIP(ip) !== 4) return undefined;
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? [parts[0]!, parts[1]!, parts[2]!, parts[3]!]
    : undefined;
}

function extractMappedIpv4(ip: string): string | undefined {
  const lower = stripBrackets(ip);
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return undefined;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return undefined;
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

export function unwrapIpv4MappedIpv6(ip: string): string {
  const lower = stripBrackets(ip);
  return extractMappedIpv4(lower) ?? lower;
}

function expandIpv6Hextets(ip: string): number[] | undefined {
  const lower = stripBrackets(ip);
  if (isIP(lower) !== 6) return undefined;
  const parts = lower.split("::");
  if (parts.length > 2) return undefined;
  const parse = (tokens: string[]): number[] | undefined => {
    const out: number[] = [];
    for (const tok of tokens) {
      if (tok.includes(".")) {
        const octets = parseIpv4Octets(tok);
        if (!octets) return undefined;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        const val = parseInt(tok, 16);
        if (!Number.isFinite(val) || val < 0 || val > 0xffff) return undefined;
        out.push(val);
      }
    }
    return out;
  };
  const left = parse(parts[0] ? parts[0].split(":").filter(Boolean) : []);
  const right = parse(parts[1] ? parts[1].split(":").filter(Boolean) : []);
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if ((parts.length === 1 && missing !== 0) || (parts.length === 2 && missing < 1)) return undefined;
  return [...left, ...new Array<number>(Math.max(0, missing)).fill(0), ...right];
}

function isAwsIpv6Imds(ip: string): boolean {
  const h = expandIpv6Hextets(ip);
  return Boolean(h && h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0
    && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254);
}

/** Identifies cloud metadata, link-local, or unspecified IP literals (v4, v6, mapped). */
export function isCloudMetadataIp(ip: string): boolean {
  const normalized = stripBrackets(ip);
  const v4 = parseIpv4Octets(unwrapIpv4MappedIpv6(normalized));
  if (v4) {
    const [a, b, c, d] = v4;
    return (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200) || a === 0;
  }
  if (isIP(normalized) === 6) {
    if (normalized === "::" || normalized === "0:0:0:0:0:0:0:0") return true;
    const h = expandIpv6Hextets(normalized);
    if (h && h.every((x) => x === 0)) return true;
    const first = h ? h[0]! : parseInt(normalized.split(":")[0] ?? "0", 16);
    if (Number.isFinite(first) && (first & 0xffc0) === 0xfe80) return true;
    return isAwsIpv6Imds(normalized);
  }
  return false;
}

/** Strictly identifies cloud instance metadata endpoints and unspecified/link-local addresses. */
export function isCloudMetadataHostOrIp(hostOrIp: string): boolean {
  const normalized = stripBrackets(hostOrIp);
  return !normalized || CLOUD_METADATA_HOSTNAMES.has(normalized) || isCloudMetadataIp(normalized);
}

/** Identifies any non-public IP address for strict public SSRF checks. */
export function isRestrictedPublicAddress(address: string): boolean {
  const ip = stripBrackets(address);
  const v4 = parseIpv4Octets(unwrapIpv4MappedIpv6(ip));
  if (v4) {
    const [a, b, c] = v4;
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113);
  }
  if (isIP(ip) === 6) {
    const first = parseInt(ip.split(":")[0] ?? "0", 16);
    return !Number.isFinite(first) || first < 0x2000 || first > 0x3fff
      || /^2001:(?:0:|db8:)/.test(ip) || /^2002:|^3fff:/.test(ip);
  }
  return false;
}

export function isFakeIpAddress(address: string): boolean {
  const v4 = unwrapIpv4MappedIpv6(address);
  return isIP(v4) === 4 && /^198\.(?:18|19)\./.test(v4);
}

export interface PrivateIpOptions {
  includeLoopback?: boolean;
  includeCgnat?: boolean;
  includeLinkLocal?: boolean;
}

export function isPrivateIpv4(ip: string, opts: PrivateIpOptions = {}): boolean {
  const v4 = parseIpv4Octets(ip);
  if (!v4) return false;
  const [a, b] = v4;
  return (opts.includeLoopback !== false && a === 127)
    || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (opts.includeCgnat !== false && a === 100 && b >= 64 && b <= 127)
    || (opts.includeLinkLocal !== false && a === 169 && b === 254);
}

export function isPrivateIpv6(ip: string, opts: PrivateIpOptions = {}): boolean {
  const lower = stripBrackets(ip);
  if (isIP(lower) !== 6) return false;
  const mapped = extractMappedIpv4(lower);
  if (mapped) return isPrivateIpv4(mapped, opts);
  if (opts.includeLoopback !== false && (lower === "::1" || lower === "0:0:0:0:0:0:0:1")) return true;
  const first = parseInt(lower.split(":")[0] ?? "0", 16);
  if (!Number.isFinite(first)) return false;
  return (first & 0xfe00) === 0xfc00 || (opts.includeLinkLocal !== false && (first & 0xffc0) === 0xfe80);
}

export function isPrivateIpAddress(ip: string, opts: PrivateIpOptions = {}): boolean {
  const clean = stripBrackets(ip);
  const ver = isIP(clean);
  return ver === 4 ? isPrivateIpv4(clean, opts) : ver === 6 ? isPrivateIpv6(clean, opts) : false;
}

/** Matches loopback, RFC1918, CGNAT/Tailscale, cloud metadata, multicast, and reserved IPs. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const bare = unwrapIpv4MappedIpv6(ip);
  if (isCloudMetadataIp(bare)) return true;
  const v4 = parseIpv4Octets(bare);
  if (v4) return v4[0] >= 224 || isPrivateIpv4(bare);
  if (isIP(bare) === 6) {
    const first = parseInt(bare.split(":")[0] ?? "0", 16);
    return isPrivateIpv6(bare) || (Number.isFinite(first) && (first & 0xff00) === 0xff00);
  }
  return false;
}

/** Identifies loopback, LAN, Tailscale (excluding metadata), or local-domain hosts. */
export function isPrivateOrLoopbackHost(hostOrIp: string): boolean {
  const host = stripBrackets(hostOrIp);
  if (!host || isCloudMetadataHostOrIp(host)) return false;
  if (host === "localhost" || /\.(?:localhost|local|internal|lan|home|ts\.net)$/.test(host)) return true;
  if (!host.includes(".") && !isIP(host)) return true;
  return isPrivateIpAddress(host, { includeLinkLocal: false });
}

export function isLoopbackHost(hostOrIp: string): boolean {
  const host = stripBrackets(hostOrIp);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = unwrapIpv4MappedIpv6(host);
  if (isIP(v4) === 4) return v4.startsWith("127.");
  return isIP(host) === 6 && (host === "::1" || host === "0:0:0:0:0:0:0:1");
}

/** Detects private LAN IPs (excluding localhost), mDNS/LAN suffixes, and single-label hosts. */
export function isLocalNetworkHost(host: string): boolean {
  const trimmed = stripBrackets(host);
  if (!trimmed || trimmed === "localhost") return false;
  if (LOCAL_NETWORK_SUFFIXES.some((s) => trimmed.endsWith(s))) return true;
  if (isIP(trimmed)) return isPrivateIpAddress(trimmed, { includeLoopback: false, includeCgnat: false });
  return !trimmed.includes(".") && /^[a-z0-9][a-z0-9_-]*$/.test(trimmed);
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try { return isLoopbackHost(new URL(rawUrl).hostname); } catch { return false; }
}

/** True if URL targets loopback, a private/reserved IP, or a local-only hostname. */
export function isNonPublicUrl(rawUrl: string): boolean {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return true; }
  const host = stripBrackets(parsed.hostname);
  if (!host || isLoopbackHost(host)) return true;
  if (isIP(host)) return isPrivateOrReservedIp(host);
  return host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || !host.includes(".");
}

export const isNonPublicMcpUrl = isNonPublicUrl;

export interface HttpUrlPolicy {
  allowHttp?: boolean;
  allowPrivateNetwork?: boolean;
  allowPrivateHttp?: boolean;
  requirePrivateNetwork?: boolean;
  blockCloudMetadata?: boolean;
  allowCredentials?: boolean;
  dnsCheck?: boolean;
  codePrefix?: string;
}

export function validateTargetUrl(rawUrl: string | URL, policy: HttpUrlPolicy = {}): URL {
  const prefix = policy.codePrefix ?? "http";
  let url: URL;
  try { url = rawUrl instanceof URL ? new URL(rawUrl.href) : new URL(rawUrl); }
  catch { throw new KuloHttpError(400, `${prefix}_invalid_url`, "目标地址格式无效。"); }
  if (!policy.allowCredentials && (url.username || url.password)) {
    throw new KuloHttpError(400, `${prefix}_invalid_url`, "目标地址不能包含内嵌账号或密码。");
  }
  const host = stripBrackets(url.hostname);
  if (!host) throw new KuloHttpError(400, `${prefix}_invalid_url`, "目标主机名无效。");
  if (policy.blockCloudMetadata !== false && isCloudMetadataHostOrIp(host)) {
    throw new KuloHttpError(403, `${prefix}_ssrf_blocked`, "已阻止访问受保护的元数据地址。");
  }
  const loopback = isLoopbackHost(host);
  if (url.protocol === "http:") {
    const ok = Boolean(policy.allowHttp)
      || (Boolean(policy.allowPrivateNetwork) && loopback)
      || (Boolean(policy.allowPrivateHttp) && isPrivateOrLoopbackHost(host));
    if (!ok) throw new KuloHttpError(400, `${prefix}_insecure_url`, "远程目标地址必须使用 HTTPS。");
  } else if (url.protocol !== "https:") {
    throw new KuloHttpError(400, `${prefix}_insecure_url`, "仅支持 HTTP/HTTPS 协议。");
  }
  const isIp = isIP(host) !== 0;
  if (policy.requirePrivateNetwork) {
    if (!(isIp ? isPrivateIpAddress(host) : isPrivateOrLoopbackHost(host))) {
      throw new KuloHttpError(403, `${prefix}_ssrf_blocked`, "仅允许访问本机或私有局域网地址。");
    }
  } else if (policy.allowPrivateNetwork === false) {
    const blocked = isIp ? isPrivateOrReservedIp(host)
      : loopback || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || !host.includes(".");
    if (blocked) throw new KuloHttpError(403, `${prefix}_ssrf_blocked`, "禁止访问本机或内网地址。");
  }
  return url;
}

export function assertSafeDnsAddress(
  address: string,
  opts: { allowPrivateNetwork?: boolean; requirePrivateNetwork?: boolean; blockCloudMetadata?: boolean; code?: string } = {},
): void {
  const code = opts.code ?? "http_ssrf_blocked";
  if (opts.blockCloudMetadata !== false && isCloudMetadataHostOrIp(address)) {
    throw new KuloHttpError(403, code, "已阻止解析到受保护的元数据地址。");
  }
  if (opts.requirePrivateNetwork && !isPrivateIpAddress(address)) {
    throw new KuloHttpError(403, code, "DNS 解析结果不属于允许的私有局域网范围。");
  }
  if (opts.allowPrivateNetwork === false && isPrivateOrReservedIp(address)) {
    throw new KuloHttpError(403, code, "禁止解析到本机或内网地址。");
  }
}

export function isReplayableHttpBody(body: RequestInit["body"]): boolean {
  return body === undefined || body === null || typeof body === "string"
    || body instanceof Uint8Array || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
    || body instanceof URLSearchParams || (typeof Blob !== "undefined" && body instanceof Blob);
}

export interface PreparedHttpRedirect {
  url: URL;
  method: string;
  headers: Headers;
  body: RequestInit["body"];
}

function stripCrossOriginHeaders(headers: Headers, authHeaderName?: string): void {
  const custom = authHeaderName?.trim().toLowerCase();
  for (const key of [...headers.keys()]) {
    const lower = key.toLowerCase();
    if (CROSS_ORIGIN_STRIPPED_HEADERS.has(lower) || (custom && lower === custom)) headers.delete(key);
  }
}

/** Strict RFC 9110 redirect evaluator for API & MCP HTTP clients. */
export function prepareSafeHttpRedirect(input: {
  status: number;
  location: string | null;
  currentUrl: URL;
  initialOrigin: string;
  method: string;
  headers: Headers;
  body: RequestInit["body"];
  authHeaderName?: string;
}): PreparedHttpRedirect {
  if (!input.location) throw new KuloHttpError(502, "connection_redirect_invalid", "HTTP 重定向缺少目标地址。");
  let nextUrl: URL;
  try { nextUrl = new URL(input.location, input.currentUrl); }
  catch { throw new KuloHttpError(502, "connection_redirect_invalid", "HTTP 重定向目标地址无效。"); }
  if (nextUrl.username || nextUrl.password) {
    throw new KuloHttpError(400, "connection_redirect_blocked", "HTTP 重定向目标不能包含内嵌凭据。");
  }
  if (isCloudMetadataHostOrIp(nextUrl.hostname)) {
    throw new KuloHttpError(403, "connection_redirect_blocked", "已阻止重定向到受保护的云元数据地址。");
  }
  const currentMethod = input.method.toUpperCase();
  const nextHeaders = new Headers(input.headers);
  if (nextUrl.origin !== input.currentUrl.origin) {
    const hasBody = input.body !== undefined && input.body !== null;
    if ((currentMethod !== "GET" && currentMethod !== "HEAD") || hasBody) {
      throw new KuloHttpError(403, "connection_cross_origin_redirect_blocked", "禁止将携带正文或写方法的 HTTP 请求跨站重定向。");
    }
    stripCrossOriginHeaders(nextHeaders, input.authHeaderName);
    return { url: nextUrl, method: currentMethod, headers: nextHeaders, body: undefined };
  }
  let nextMethod = currentMethod;
  let nextBody = input.body;
  if (input.status === 303 || ((input.status === 301 || input.status === 302) && currentMethod === "POST")) {
    nextMethod = "GET";
    nextBody = undefined;
    nextHeaders.delete("content-type");
    nextHeaders.delete("content-length");
  } else if (nextBody !== undefined && nextBody !== null && !isReplayableHttpBody(nextBody)) {
    throw new KuloHttpError(400, "connection_redirect_non_replayable_body", "不支持对流式请求体执行重定向重放。");
  }
  if (nextUrl.origin !== input.initialOrigin) stripCrossOriginHeaders(nextHeaders, input.authHeaderName);
  return { url: nextUrl, method: nextMethod, headers: nextHeaders, body: nextBody };
}
