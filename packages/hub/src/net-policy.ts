import { isIP } from "node:net";
import { KuloHttpError } from "./core/errors.js";

const CLOUD_META_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata.azure.internal", "instance-data", "instance-data.ec2.internal"]);
const LOCAL_NET_SUFFIX_RE = /\.(?:local|lan|home\.arpa|internal|localdomain)$/;
const NON_PUBLIC_HOST_RE = /\.(?:local|internal|lan|home|home\.arpa|localdomain)$/;
const CROSS_ORIGIN_STRIPPED = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);
export const SAFE_HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const MAX_SAFE_HTTP_REDIRECTS = 3;

function httpErr(status: number, code: string, msg: string): never {
  throw new KuloHttpError(status, code, msg);
}
const firstHextet = (ip: string) => parseInt(ip.split(":")[0] ?? "0", 16);
const isV6Loopback = (ip: string) => ip === "::1" || ip === "0:0:0:0:0:0:0:1";
function parseUrl(raw: string | URL, base?: URL): URL | undefined {
  try {
    return raw instanceof URL ? new URL(raw.href) : new URL(raw, base);
  } catch {
    return undefined;
  }
}
export const stripBrackets = (v: string): string => v.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
export function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  if (isIP(ip) !== 4) return undefined;
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? [p[0]!, p[1]!, p[2]!, p[3]!] : undefined;
}
function extractMappedIpv4(ip: string): string | undefined {
  const lower = stripBrackets(ip);
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return undefined;
  const hi = parseInt(hex[1]!, 16);
  const lo = parseInt(hex[2]!, 16);
  return Number.isFinite(hi) && Number.isFinite(lo) ? `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}` : undefined;
}
export const unwrapIpv4MappedIpv6 = (ip: string): string => {
  const lower = stripBrackets(ip);
  return extractMappedIpv4(lower) ?? lower;
};
function expandIpv6Hextets(ip: string): number[] | undefined {
  const lower = stripBrackets(ip);
  const parts = isIP(lower) === 6 ? lower.split("::") : [];
  if (!parts.length || parts.length > 2) return undefined;
  const parse = (raw?: string) => {
    const out: number[] = [];
    for (const tok of raw ? raw.split(":").filter(Boolean) : []) {
      const o = tok.includes(".") ? parseIpv4Octets(tok) : undefined;
      if (tok.includes(".")) {
        if (!o) return undefined;
        out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else {
        const v = parseInt(tok, 16);
        if (!Number.isFinite(v) || v < 0 || v > 0xffff) return undefined;
        out.push(v);
      }
    }
    return out;
  };
  const left = parse(parts[0]);
  const right = parse(parts[1]);
  const miss = left && right ? 8 - left.length - right.length : -1;
  if (!left || !right || (parts.length === 1 ? miss !== 0 : miss < 1)) return undefined;
  return [...left, ...new Array<number>(miss).fill(0), ...right];
}
export function isCloudMetadataIp(ip: string): boolean {
  const n = stripBrackets(ip);
  const v4 = parseIpv4Octets(unwrapIpv4MappedIpv6(n));
  if (v4) return (v4[0] === 169 && v4[1] === 254) || (v4[0] === 100 && v4[1] === 100 && v4[2] === 100 && v4[3] === 200) || v4[0] === 0;
  if (isIP(n) !== 6) return false;
  const h = expandIpv6Hextets(n);
  const first = h ? h[0]! : firstHextet(n);
  if (h?.every((x) => x === 0) || (Number.isFinite(first) && (first & 0xffc0) === 0xfe80)) return true;
  return Boolean(h && h[0] === 0xfd00 && h[1] === 0x0ec2 && h[7] === 0x0254 && h.slice(2, 7).every((x) => x === 0));
}
export const isCloudMetadataHostOrIp = (hostOrIp: string): boolean => {
  const n = stripBrackets(hostOrIp);
  return !n || CLOUD_META_HOSTS.has(n) || isCloudMetadataIp(n);
};
export function isRestrictedPublicAddress(address: string): boolean {
  const ip = stripBrackets(address);
  const v4 = parseIpv4Octets(unwrapIpv4MappedIpv6(ip));
  if (v4) {
    const [a, b, c] = v4;
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113);
  }
  if (isIP(ip) !== 6) return false;
  const first = firstHextet(ip);
  return !Number.isFinite(first) || first < 0x2000 || first > 0x3fff || /^2001:(?:0:|db8:)|^2002:|^3fff:/.test(ip);
}
export const isFakeIpAddress = (address: string): boolean => {
  const v4 = unwrapIpv4MappedIpv6(address);
  return isIP(v4) === 4 && /^198\.(?:18|19)\./.test(v4);
};
export interface PrivateIpOptions { includeLoopback?: boolean; includeCgnat?: boolean; includeLinkLocal?: boolean }
export function isPrivateIpv4(ip: string, o: PrivateIpOptions = {}): boolean {
  const v4 = parseIpv4Octets(ip);
  if (!v4) return false;
  const [a, b] = v4;
  return (o.includeLoopback !== false && a === 127) || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (o.includeCgnat !== false && a === 100 && b >= 64 && b <= 127) || (o.includeLinkLocal !== false && a === 169 && b === 254);
}
export function isPrivateIpv6(ip: string, o: PrivateIpOptions = {}): boolean {
  const lower = stripBrackets(ip);
  if (isIP(lower) !== 6) return false;
  const mapped = extractMappedIpv4(lower);
  if (mapped) return isPrivateIpv4(mapped, o);
  if (o.includeLoopback !== false && isV6Loopback(lower)) return true;
  const first = firstHextet(lower);
  return Number.isFinite(first) && ((first & 0xfe00) === 0xfc00 || (o.includeLinkLocal !== false && (first & 0xffc0) === 0xfe80));
}
export function isPrivateIpAddress(ip: string, o: PrivateIpOptions = {}): boolean {
  const c = stripBrackets(ip);
  const v = isIP(c);
  return v === 4 ? isPrivateIpv4(c, o) : v === 6 ? isPrivateIpv6(c, o) : false;
}
export function isPrivateOrReservedIp(ip: string): boolean {
  const bare = unwrapIpv4MappedIpv6(ip);
  if (isCloudMetadataIp(bare)) return true;
  const v4 = parseIpv4Octets(bare);
  if (v4) return v4[0] >= 224 || isPrivateIpv4(bare);
  return isIP(bare) === 6 && (isPrivateIpv6(bare) || (Number.isFinite(firstHextet(bare)) && (firstHextet(bare) & 0xff00) === 0xff00));
}
export function isPrivateOrLoopbackHost(hostOrIp: string): boolean {
  const host = stripBrackets(hostOrIp);
  if (!host || isCloudMetadataHostOrIp(host)) return false;
  if (host === "localhost" || /\.(?:localhost|local|internal|lan|home|ts\.net)$/.test(host) || (!host.includes(".") && !isIP(host))) return true;
  return isPrivateIpAddress(host, { includeLinkLocal: false });
}
export function isLoopbackHost(hostOrIp: string): boolean {
  const host = stripBrackets(hostOrIp);
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const v4 = unwrapIpv4MappedIpv6(host);
  return isIP(v4) === 4 ? v4.startsWith("127.") : isIP(host) === 6 && isV6Loopback(host);
}
export function isLocalNetworkHost(host: string): boolean {
  const t = stripBrackets(host);
  if (!t || t === "localhost") return false;
  if (LOCAL_NET_SUFFIX_RE.test(t)) return true;
  return isIP(t) ? isPrivateIpAddress(t, { includeLoopback: false, includeCgnat: false }) : !t.includes(".") && /^[a-z0-9][a-z0-9_-]*$/.test(t);
}
const isNonPublicHost = (host: string) =>
  !host || host.startsWith(".") || host.includes("..") || isLoopbackHost(host) || (isIP(host) ? isPrivateOrReservedIp(host) : NON_PUBLIC_HOST_RE.test(host) || !host.includes("."));
export const isNonPublicUrl = (rawUrl: string): boolean => {
  const u = parseUrl(rawUrl);
  return !u || isNonPublicHost(stripBrackets(u.hostname));
};
export const isNonPublicMcpUrl = isNonPublicUrl;
export interface HttpUrlPolicy {
  allowHttp?: boolean; allowPrivateNetwork?: boolean; allowPrivateHttp?: boolean; requirePrivateNetwork?: boolean;
  blockCloudMetadata?: boolean; allowCredentials?: boolean; dnsCheck?: boolean; codePrefix?: string;
}
export function validateTargetUrl(rawUrl: string | URL, policy: HttpUrlPolicy = {}): URL {
  const px = policy.codePrefix ?? "http";
  const url = parseUrl(rawUrl);
  if (!url) httpErr(400, `${px}_invalid_url`, "目标地址格式无效。");
  if (!policy.allowCredentials && (url.username || url.password)) httpErr(400, `${px}_invalid_url`, "目标地址不能包含内嵌账号或密码。");
  const host = stripBrackets(url.hostname);
  if (!host) httpErr(400, `${px}_invalid_url`, "目标主机名无效。");
  if (policy.blockCloudMetadata !== false && isCloudMetadataHostOrIp(host)) httpErr(403, `${px}_ssrf_blocked`, "已阻止访问受保护的元数据地址。");
  if (url.protocol === "http:") {
    const ok = policy.allowHttp || (policy.allowPrivateNetwork && isLoopbackHost(host)) || (policy.allowPrivateHttp && isPrivateOrLoopbackHost(host));
    if (!ok) httpErr(400, `${px}_insecure_url`, "远程目标地址必须使用 HTTPS。");
  } else if (url.protocol !== "https:") httpErr(400, `${px}_insecure_url`, "仅支持 HTTP/HTTPS 协议。");
  if (policy.requirePrivateNetwork) {
    if (!(isIP(host) ? isPrivateIpAddress(host) : isPrivateOrLoopbackHost(host))) httpErr(403, `${px}_ssrf_blocked`, "仅允许访问本机或私有局域网地址。");
  } else if (policy.allowPrivateNetwork === false && isNonPublicHost(host)) {
    httpErr(403, `${px}_ssrf_blocked`, "禁止访问本机或内网地址。");
  }
  if (!url.hostname.startsWith("[") && (url.hostname.startsWith(".") || url.hostname.includes(".."))) {
    httpErr(400, `${px}_invalid_url`, "目标主机名无效。");
  }
  return url;
}
export function assertSafeDnsAddress(
  address: string,
  o: { allowPrivateNetwork?: boolean; requirePrivateNetwork?: boolean; blockCloudMetadata?: boolean; code?: string } = {},
): void {
  const code = o.code ?? "http_ssrf_blocked";
  if (o.blockCloudMetadata !== false && isCloudMetadataHostOrIp(address)) httpErr(403, code, "已阻止解析到受保护的元数据地址。");
  if (o.requirePrivateNetwork && !isPrivateIpAddress(address)) httpErr(403, code, "DNS 解析结果不属于允许的私有局域网范围。");
  if (o.allowPrivateNetwork === false && isPrivateOrReservedIp(address)) httpErr(403, code, "禁止解析到本机或内网地址。");
}
export const isReplayableHttpBody = (b: RequestInit["body"]): boolean =>
  b == null || typeof b === "string" || b instanceof Uint8Array || b instanceof ArrayBuffer
  || ArrayBuffer.isView(b) || b instanceof URLSearchParams || (typeof Blob !== "undefined" && b instanceof Blob);
export interface PreparedHttpRedirect { url: URL; method: string; headers: Headers; body: RequestInit["body"] }
function stripCrossOriginHeaders(headers: Headers, authHeaderName?: string): void {
  const custom = authHeaderName?.trim().toLowerCase();
  for (const k of [...headers.keys()]) if (CROSS_ORIGIN_STRIPPED.has(k.toLowerCase()) || (custom && k.toLowerCase() === custom)) headers.delete(k);
}
export function prepareSafeHttpRedirect(i: {
  status: number; location: string | null; currentUrl: URL; initialOrigin: string;
  method: string; headers: Headers; body: RequestInit["body"]; authHeaderName?: string;
}): PreparedHttpRedirect {
  if (!i.location) httpErr(502, "connection_redirect_invalid", "HTTP 重定向缺少目标地址。");
  const nextUrl = parseUrl(i.location, i.currentUrl);
  if (!nextUrl) httpErr(502, "connection_redirect_invalid", "HTTP 重定向目标地址无效。");
  if (nextUrl.username || nextUrl.password) httpErr(400, "connection_redirect_blocked", "HTTP 重定向目标不能包含内嵌凭据。");
  if (isCloudMetadataHostOrIp(nextUrl.hostname)) httpErr(403, "connection_redirect_blocked", "已阻止重定向到受保护的云元数据地址。");
  const method = i.method.toUpperCase();
  const headers = new Headers(i.headers);
  if (nextUrl.origin !== i.currentUrl.origin) {
    if ((method !== "GET" && method !== "HEAD") || i.body != null) {
      httpErr(403, "connection_cross_origin_redirect_blocked", "禁止将携带正文或写方法的 HTTP 请求跨站重定向。");
    }
    stripCrossOriginHeaders(headers, i.authHeaderName);
    return { url: nextUrl, method, headers, body: undefined };
  }
  let nextMethod = method;
  let body = i.body;
  if (i.status === 303 || ((i.status === 301 || i.status === 302) && method === "POST")) {
    nextMethod = "GET";
    body = undefined;
    headers.delete("content-type");
    headers.delete("content-length");
  } else if (body != null && !isReplayableHttpBody(body)) {
    httpErr(400, "connection_redirect_non_replayable_body", "不支持对流式请求体执行重定向重放。");
  }
  if (nextUrl.origin !== i.initialOrigin) stripCrossOriginHeaders(headers, i.authHeaderName);
  return { url: nextUrl, method: nextMethod, headers, body };
}
