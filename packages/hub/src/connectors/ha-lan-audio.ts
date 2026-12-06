import crypto from "node:crypto";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { KuloHttpError } from "../core/errors.js";
import { asRecord, compact } from "../core/validation.js";
import { parseMediaRange } from "../media-http.js";
import { isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6, stripBrackets, unwrapIpv4MappedIpv6 } from "../net-policy.js";

const MAX_BYTES = 2 * 1024 * 1024;
const CLIP_ID_RE = /^[a-f0-9]{64}$/;
const VIRTUAL_IFACES = [
  "lo", "utun", "tun", "tap", "bridge", "docker", "veth", "awdl",
  "llw", "anpi", "ap", "stf", "gif", "vmnet", "vboxnet", "tailscale", "wg",
];
const PRE_DISPATCH_CODES = new Set([
  "ha_physical_security_blocked", "ha_dns_rebinding_blocked", "ha_camera_not_authorized",
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH",
]);
const PRE_DISPATCH_STATUSES = new Set([400, 401, 403, 404, 405, 422]);

interface StoredClip { id: string; bytes: Buffer; mimeType: "audio/mpeg" | "audio/wav"; expiresAt: number }

export interface HaLanRequestOptions {
  method?: "GET" | "POST" | "DELETE"; token?: string; body?: unknown; accept?: string;
  timeoutMs?: number; maxBytes?: number; signal?: AbortSignal;
  dnsLookup?: (hostname: string) => Promise<{ address: string; family: number }>;
}

export const isRfc1918Ipv4 = (ip: string): boolean =>
  isPrivateIpv4(ip, { includeLoopback: false, includeCgnat: false, includeLinkLocal: false });

export function isDirectLanRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const clean = unwrapIpv4MappedIpv6(remoteAddress);
  if (clean === "127.0.0.1" || clean === "::1") return true;
  const ver = net.isIP(clean);
  return ver === 4 ? isRfc1918Ipv4(clean) : ver === 6 ? isPrivateIpv6(clean) : false;
}

export const isDirectLanHttpRequest = (req: http.IncomingMessage): boolean =>
  !req.headers.forwarded && !req.headers["x-forwarded-for"] && !req.headers["x-real-ip"]
  && isDirectLanRemoteAddress(req.socket.remoteAddress);

export function validateLanHaUrl(rawUrl: string): URL {
  let parsed: URL;
  try { parsed = new URL(rawUrl.trim().replace(/\/+$/, "")); }
  catch { throw new KuloHttpError(400, "ha_invalid_url", "Home Assistant 地址格式无效，示例：http://127.0.0.1:8123"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new KuloHttpError(400, "ha_invalid_protocol", "Home Assistant 地址必须使用 http 或 https 协议");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new KuloHttpError(400, "ha_invalid_url", "Home Assistant 地址不能包含内嵌凭据或查询参数");
  }
  const host = stripBrackets(parsed.hostname), ver = net.isIP(host);
  const allowed = host === "localhost" || host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".ts.net")
    || (ver === 4 && isPrivateIpv4(host)) || (ver === 6 && isPrivateIpv6(host));
  if (!allowed) {
    throw new KuloHttpError(400, "ha_non_lan_url_blocked", "出于家庭安全限制，Home Assistant 仅允许连接本机、局域网（RFC1918 / .local）或 Tailscale 私有地址。");
  }
  return parsed;
}

export async function resolveAndVerifyLanHost(
  hostname: string, customLookup?: (host: string) => Promise<{ address: string; family: number }>,
): Promise<{ address: string; family: number }> {
  const clean = stripBrackets(hostname), ver = net.isIP(clean);
  if (ver === 4 || ver === 6) {
    if (!isPrivateIpAddress(clean)) {
      throw new KuloHttpError(403, "ha_dns_rebinding_blocked", "出于家庭安全限制，Home Assistant 目标 IP 不属于私有局域网范围。");
    }
    return { address: clean, family: ver };
  }
  const resolved = customLookup ? await customLookup(clean) : await dns.promises.lookup(clean, { verbatim: true });
  if (!isPrivateIpAddress(resolved.address)) {
    throw new KuloHttpError(403, "ha_dns_rebinding_blocked", `DNS 安全拦截：域名「${clean}」解析到了公网地址，已阻止向其发送 Home Assistant 令牌。`);
  }
  return resolved;
}

export async function directLanRequestRaw(
  baseUrl: URL, reqPath: string, opts: HaLanRequestOptions = {},
): Promise<{ status: number; buffer: Buffer }> {
  const resolved = await resolveAndVerifyLanHost(baseUrl.hostname, opts.dnsLookup);
  return new Promise((resolve, reject) => {
    const isHttps = baseUrl.protocol === "https:";
    const payload = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), "utf8") : undefined;
    const maxBytes = opts.maxBytes ?? MAX_BYTES;
    const lookup: http.RequestOptions["lookup"] = ((_h: string, _o: unknown, cb: (e: NodeJS.ErrnoException | null, a: string, f: number) => void) => {
      cb(null, resolved.address, resolved.family);
    }) as http.RequestOptions["lookup"];
    const req = (isHttps ? https : http).request({
      hostname: baseUrl.hostname, port: baseUrl.port ? Number(baseUrl.port) : isHttps ? 443 : 80,
      path: `${baseUrl.pathname.replace(/\/$/, "")}${reqPath}`, method: opts.method ?? "GET", lookup,
      headers: compact({
        accept: opts.accept ?? "application/json",
        authorization: opts.token ? `Bearer ${opts.token}` : undefined,
        "content-type": payload ? "application/json" : undefined,
        "content-length": payload ? String(payload.byteLength) : undefined,
      }),
      timeout: opts.timeoutMs ?? 10_000,
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        reject(new KuloHttpError(502, "ha_redirect_blocked", "Home Assistant 接口禁止重定向以防止跨网段跳转。"));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer) => { if ((total += c.length) > maxBytes) req.destroy(new Error("ha_response_too_large")); else chunks.push(c); });
      res.on("end", () => resolve({ status, buffer: Buffer.concat(chunks) }));
    });
    const onAbort = () => req.destroy(new Error("ha_request_aborted"));
    const cleanup = () => opts.signal?.removeEventListener("abort", onAbort);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => req.destroy(new Error("Home Assistant 连接超时")));
    req.on("error", (err) => { cleanup(); reject(err); });
    req.on("close", cleanup);
    req.end(payload);
  });
}

export function isHomeAssistantPreDispatchError(error: unknown): boolean {
  const obj = asRecord(error);
  if (!obj) return false;
  if (typeof obj.preDispatch === "boolean") return obj.preDispatch;
  if (typeof obj.code === "string" && PRE_DISPATCH_CODES.has(obj.code)) return true;
  if (typeof obj.status === "number" && PRE_DISPATCH_STATUSES.has(obj.status)) return true;
  const causeCode = asRecord(obj.cause)?.code;
  return typeof causeCode === "string" && PRE_DISPATCH_CODES.has(causeCode);
}

export function selectPhysicalLanIpv4(
  haBaseUrl?: string, interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | undefined {
  let targetOctets: string[] | undefined;
  try {
    const host = haBaseUrl ? stripBrackets(new URL(haBaseUrl).hostname) : "";
    if (net.isIP(host) === 4 && isRfc1918Ipv4(host)) targetOctets = host.split(".");
  } catch { /* ignore invalid URL */ }
  const candidates: Array<{ iface: string; address: string; score: number }> = [];
  for (const [iface, list] of Object.entries(interfaces)) {
    const lower = iface.toLowerCase();
    if (!list || VIRTUAL_IFACES.some((p) => lower.startsWith(p))) continue;
    for (const e of list) {
      if (e.internal || e.family !== "IPv4" || !isRfc1918Ipv4(e.address)) continue;
      let score = lower === "en0" || lower === "eth0" || lower.startsWith("wl") ? 10 : 0;
      if (targetOctets) {
        const oct = e.address.split(".");
        if (oct[0] === targetOctets[0] && oct[1] === targetOctets[1]) score += oct[2] === targetOctets[2] ? 100 : 50;
      }
      candidates.push({ iface, address: e.address, score });
    }
  }
  return candidates.sort((a, b) => b.score - a.score || a.iface.localeCompare(b.iface))[0]?.address;
}

export class HaLanAudioRelay {
  readonly #clips = new Map<string, StoredClip>();
  readonly #now: () => number;
  readonly #ttlMs: number;

  constructor(options: { now?: () => number; ttlMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? 60_000;
  }

  #prune() { const now = this.#now(); for (const [id, c] of this.#clips) if (c.expiresAt <= now) this.#clips.delete(id); }

  store(bytes: Buffer, mimeType: "audio/mpeg" | "audio/wav"): string {
    if (!Buffer.isBuffer(bytes) || !bytes.byteLength || bytes.byteLength > MAX_BYTES) throw new Error("播报音频大小超出限制。");
    this.#prune();
    while (this.#clips.size >= 8) this.#clips.delete(this.#clips.keys().next().value!);
    const id = crypto.randomBytes(32).toString("hex");
    this.#clips.set(id, { id, bytes, mimeType, expiresAt: this.#now() + this.#ttlMs });
    return id;
  }

  get(clipId: string): StoredClip | undefined {
    if (!CLIP_ID_RE.test(clipId)) return undefined;
    this.#prune();
    return this.#clips.get(clipId);
  }

  handleRequest(req: http.IncomingMessage, res: http.ServerResponse, clipId: string): void {
    const reject = (code: number) => res.writeHead(code, { "cache-control": "no-store" }).end();
    if (req.method !== "GET" && req.method !== "HEAD") { reject(405); return; }
    if (!isDirectLanHttpRequest(req)) { reject(403); return; }
    const clip = this.get(clipId);
    if (!clip) { reject(404); return; }
    const size = clip.bytes.byteLength;
    const base = { "content-type": clip.mimeType, "accept-ranges": "bytes", "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
    if (typeof req.headers.range === "string") {
      const range = parseMediaRange(req.headers.range, size);
      if (!range) { res.writeHead(416, { ...base, "content-range": `bytes */${size}`, "content-length": "0" }).end(); return; }
      const slice = clip.bytes.subarray(range.start, range.end + 1);
      res.writeHead(206, { ...base, "content-range": `bytes ${range.start}-${range.end}/${size}`, "content-length": String(slice.byteLength) });
      res.end(req.method === "HEAD" ? undefined : slice);
      return;
    }
    res.writeHead(200, { ...base, "content-length": String(size) });
    res.end(req.method === "HEAD" ? undefined : clip.bytes);
  }

  clear(): void { this.#clips.clear(); }
}
