import { lookup } from "node:dns/promises";
import fs from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import type { ComputerProtectedOriginsConfig, ExecutionTrustMode } from "@kulo/protocol";
import { isSafePort } from "./computer-browser-host.js";
import { getActiveLoopbackMcpPorts } from "./loopback-mcp-server.js";
import { isWithinCanonicalDir } from "./platform-fs.js";

export type HostLookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

const CLOUD_META_HOSTS = new Set([
  "metadata.google.internal", "metadata.goog", "metadata.azure.internal", "instance-data", "instance-data.ec2.internal",
]);
const NON_PUBLIC_SUFFIX_RE = /\.(?:localhost|local|internal|lan|home|home\.arpa|localdomain)$/i;
const DNS_TIMEOUT_MS = 2_000;
const LOCAL_IFACE_CACHE_MS = 10_000;

export const SANDBOXED_SUBRESOURCE_ABORT_PATTERNS: readonly string[] = [
  "*://localhost/*", "*://localhost:*/*",
  "*://*.localhost/*", "*://*.localhost:*/*",
  "*://127.*/*", "*://10.*/*", "*://192.168.*/*",
  "*://169.254.*/*", "*://0.0.0.0/*", "*://0.0.0.0:*/*",
  "*://[::1]/*", "*://[::1]:*/*", "*://[fc*]/*", "*://[fd*]/*", "*://[fe80:*]/*",
  "*://172.16.*/*", "*://172.17.*/*", "*://172.18.*/*", "*://172.19.*/*",
  "*://172.2?.*/*", "*://172.30.*/*", "*://172.31.*/*",
  "*://100.6?.*/*", "*://100.7?.*/*", "*://100.8?.*/*", "*://100.9?.*/*",
  "*://100.10?.*/*", "*://100.11?.*/*", "*://100.12?.*/*",
  "*://metadata.google.internal/*", "*://metadata.goog/*",
];

const stripBrackets = (v: string): string => v.trim().replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
const firstHextet = (ip: string): number => Number.parseInt(ip.split(":")[0] ?? "0", 16);
const isV6Loopback = (ip: string): boolean => ip === "::1" || ip === "0:0:0:0:0:0:0:1";
const isV6Unspecified = (ip: string): boolean => ip === "::" || ip === "0:0:0:0:0:0:0:0";

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  if (isIP(ip) !== 4) return undefined;
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? [p[0]!, p[1]!, p[2]!, p[3]!] : undefined;
}

function unwrapIpv4MappedIpv6(ip: string): string {
  const lower = stripBrackets(ip);
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (!hex) return lower;
  const hi = Number.parseInt(hex[1]!, 16), lo = Number.parseInt(hex[2]!, 16);
  return Number.isFinite(hi) && Number.isFinite(lo)
    ? `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}` : lower;
}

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
        const v = Number.parseInt(tok, 16);
        if (!Number.isFinite(v) || v < 0 || v > 0xffff) return undefined;
        out.push(v);
      }
    }
    return out;
  };
  const left = parse(parts[0]), right = parse(parts[1]);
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

function effectivePort(url: URL): number {
  if (url.port) return Number.parseInt(url.port, 10);
  return url.protocol === "https:" ? 443 : 80;
}

function parseHttpUrl(raw: string): URL | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u : undefined;
  } catch { return undefined; }
}

function isLoopbackOrAnyIp(raw: string): boolean {
  const n = stripBrackets(raw);
  const unwrapped = unwrapIpv4MappedIpv6(n);
  const v4 = parseIpv4Octets(unwrapped);
  if (v4) return v4[0] === 127 || (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 0);
  return isIP(n) === 6 && (isV6Loopback(n) || isV6Unspecified(n));
}

function isLocalHostLiteral(host: string, localIps: ReadonlySet<string>): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isLoopbackOrAnyIp(host)) return true;
  const unwrapped = unwrapIpv4MappedIpv6(host);
  return localIps.has(host) || localIps.has(unwrapped);
}

function normalizeHostEntry(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const asUrl = parseHttpUrl(trimmed);
  const h = stripBrackets(asUrl ? asUrl.hostname : trimmed);
  return h || undefined;
}

export function sanitizeProtectedTabUrl(rawUrl: string): string {
  const u = parseHttpUrl(rawUrl);
  return u ? `${u.origin}${u.pathname}` : "[redacted]";
}

export type NavigationCheckResult =
  | { ok: true }
  | { ok: false; code: "PROTECTED_ORIGIN_BLOCKED" | "PRIVATE_NETWORK_BLOCKED"; message: string };

export class BrowserOriginGuard {
  readonly #lookup: HostLookupFn;
  readonly #ifaces: () => ReturnType<typeof os.networkInterfaces>;
  readonly #dynamicLocalPorts = new Set<number>();
  #originHostPorts = new Map<string, Set<number>>();
  #configLocalPorts = new Set<number>();
  #hubHosts = new Set<string>();
  #hubPorts = new Set<number>();
  #ifaceCache: { ips: Set<string>; at: number } = { ips: new Set(), at: 0 };

  constructor(opts: { lookupHost?: HostLookupFn; getNetworkInterfaces?: () => ReturnType<typeof os.networkInterfaces> } = {}) {
    this.#lookup = opts.lookupHost ?? ((host) => lookup(host, { all: true, verbatim: true }));
    this.#ifaces = opts.getNetworkInterfaces ?? os.networkInterfaces;
  }

  #getLocalIps(): Set<string> {
    const now = Date.now();
    if (this.#ifaceCache.at > 0 && now - this.#ifaceCache.at < LOCAL_IFACE_CACHE_MS) return this.#ifaceCache.ips;
    const ips = new Set<string>();
    try {
      const map = this.#ifaces();
      for (const list of Object.values(map)) {
        for (const info of list ?? []) {
          if (!info?.address) continue;
          const bare = stripBrackets(info.address.split("%", 1)[0] ?? "");
          if (!bare) continue;
          ips.add(bare);
          ips.add(unwrapIpv4MappedIpv6(bare));
        }
      }
    } catch { /* ignore network interface lookup failures */ }
    this.#ifaceCache = { ips, at: now };
    return ips;
  }

  setConfig(config: ComputerProtectedOriginsConfig): void {
    const originHostPorts = new Map<string, Set<number>>();
    const configLocalPorts = new Set<number>();
    const hubHosts = new Set<string>();
    const hubPorts = new Set<number>();
    const localIps = this.#getLocalIps();
    for (const p of config.localPorts ?? []) if (isSafePort(p)) configLocalPorts.add(p);
    for (const p of config.hubPorts ?? []) if (isSafePort(p)) hubPorts.add(p);
    for (const rawHost of config.hubHosts ?? []) {
      const h = normalizeHostEntry(rawHost);
      if (!h) continue;
      hubHosts.add(h);
      if (isLocalHostLiteral(h, localIps)) {
        for (const p of hubPorts) configLocalPorts.add(p);
      }
    }
    for (const raw of config.origins) {
      const u = parseHttpUrl(raw);
      if (!u) continue;
      const host = stripBrackets(u.hostname);
      const port = effectivePort(u);
      if (!host || !isSafePort(port)) continue;
      let ports = originHostPorts.get(host);
      if (!ports) originHostPorts.set(host, (ports = new Set()));
      ports.add(port);
      if (isLocalHostLiteral(host, localIps)) configLocalPorts.add(port);
    }
    this.#originHostPorts = originHostPorts;
    this.#configLocalPorts = configLocalPorts;
    this.#hubHosts = hubHosts;
    this.#hubPorts = hubPorts;
  }

  addLocalProtectedPort(port: number): void { if (isSafePort(port)) this.#dynamicLocalPorts.add(port); }
  removeLocalProtectedPort(port: number): void { this.#dynamicLocalPorts.delete(port); }

  allLocalProtectedPorts(): Set<number> {
    const out = new Set<number>([...this.#configLocalPorts, ...this.#dynamicLocalPorts]);
    for (const p of getActiveLoopbackMcpPorts()) if (isSafePort(p)) out.add(p);
    return out;
  }

  async #resolveHost(host: string, signal?: AbortSignal): Promise<string[] | undefined> {
    if (signal?.aborted) return undefined;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), DNS_TIMEOUT_MS).unref();
    const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    try {
      const addrs = await Promise.race([
        this.#lookup(host),
        new Promise<never>((_res, rej) => combined.addEventListener("abort", () => rej(new Error("DNS_ABORT")), { once: true })),
      ]);
      return addrs.map((a) => stripBrackets(a.address)).filter(Boolean);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }

  #matchesOriginOrHub(host: string, port: number): boolean {
    if (this.#originHostPorts.get(host)?.has(port)) return true;
    const unwrapped = unwrapIpv4MappedIpv6(host);
    if (unwrapped !== host && this.#originHostPorts.get(unwrapped)?.has(port)) return true;
    if ((this.#hubHosts.has(host) || this.#hubHosts.has(unwrapped)) && (this.#hubPorts.size === 0 || this.#hubPorts.has(port))) return true;
    return false;
  }

  async isProtectedUrl(rawUrl: string, signal?: AbortSignal): Promise<boolean> {
    const unwrappedUrl = rawUrl.startsWith("view-source:") ? rawUrl.slice("view-source:".length) : rawUrl;
    const u = parseHttpUrl(unwrappedUrl);
    if (!u) return false;
    const host = stripBrackets(u.hostname);
    const port = effectivePort(u);
    if (!host || !isSafePort(port)) return false;
    if (this.#matchesOriginOrHub(host, port)) return true;
    const localIps = this.#getLocalIps();
    const localPorts = this.allLocalProtectedPorts();
    if (localPorts.has(port) && isLocalHostLiteral(host, localIps)) return true;

    // DNS anti-bypass (e.g. lvh.me:<kuloPort>) only when port matches any protected port.
    let portCouldBeProtected = localPorts.has(port) || this.#hubPorts.has(port);
    if (!portCouldBeProtected) {
      for (const ports of this.#originHostPorts.values()) if (ports.has(port)) { portCouldBeProtected = true; break; }
    }
    if (!portCouldBeProtected || isIP(host) !== 0) return false;
    const resolved = await this.#resolveHost(host, signal);
    if (!resolved?.length) return false;
    return resolved.some((addr) =>
      (localPorts.has(port) && isLocalHostLiteral(addr, localIps))
      || this.#matchesOriginOrHub(addr, port),
    );
  }

  async checkNavigationUrl(rawUrl: string, mode: ExecutionTrustMode, signal?: AbortSignal, opts?: { allowBlank?: boolean }): Promise<NavigationCheckResult> {
    if (opts?.allowBlank && rawUrl === "about:blank") return { ok: true };
    if (await this.isProtectedUrl(rawUrl, signal)) {
      return { ok: false, code: "PROTECTED_ORIGIN_BLOCKED", message: "Access to Kulo control surfaces and protected local endpoints is blocked." };
    }
    if (mode !== "sandboxed") return { ok: true };
    const u = parseHttpUrl(rawUrl);
    if (!u || u.username || u.password) {
      return { ok: false, code: "PRIVATE_NETWORK_BLOCKED", message: "Sandboxed browser only permits public HTTP(S) URLs without embedded credentials." };
    }
    const rawHost = u.hostname.toLowerCase();
    if (!rawHost.startsWith("[") && (rawHost.startsWith(".") || rawHost.includes(".."))) {
      return { ok: false, code: "PRIVATE_NETWORK_BLOCKED", message: "Invalid hostname for sandboxed browser." };
    }
    const host = stripBrackets(rawHost);
    if (!host || CLOUD_META_HOSTS.has(host) || isCloudMetadataIp(host)
      || host === "localhost" || NON_PUBLIC_SUFFIX_RE.test(host)
      || (isIP(host) === 0 && !host.includes("."))
      || (isIP(host) !== 0 && isRestrictedPublicAddress(host))) {
      return { ok: false, code: "PRIVATE_NETWORK_BLOCKED", message: "Sandboxed browser cannot access localhost, private network, or metadata addresses. Switch to trusted mode for local development." };
    }
    if (isIP(host) === 0) {
      const resolved = await this.#resolveHost(host, signal);
      if (resolved?.some((addr) => isRestrictedPublicAddress(addr) || isCloudMetadataIp(addr))) {
        return { ok: false, code: "PRIVATE_NETWORK_BLOCKED", message: "Target hostname resolved to a private or restricted IP address in sandboxed mode." };
      }
    }
    return { ok: true };
  }
}

export function validateUploadFiles(
  files: readonly string[], downloadsDir: string, extraAllowedDirs: readonly string[] = [],
): { ok: true; paths: string[] } | { ok: false; code: "UPLOAD_PATH_DENIED"; message: string } {
  const allowedRoots: string[] = [];
  for (const dir of [downloadsDir, ...extraAllowedDirs]) {
    try {
      const real = fs.realpathSync(path.resolve(dir));
      if (fs.statSync(real).isDirectory()) allowedRoots.push(real);
    } catch { /* directory may not exist yet */ }
  }
  if (!allowedRoots.length) {
    return { ok: false, code: "UPLOAD_PATH_DENIED", message: "No browser downloads or staged attachment directory is available for upload." };
  }
  const resolved: string[] = [];
  for (const raw of files) {
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
      return { ok: false, code: "UPLOAD_PATH_DENIED", message: "Invalid upload file path." };
    }
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(downloadsDir, raw);
    let realFile: string;
    try {
      const lst = fs.lstatSync(candidate);
      realFile = fs.realpathSync(candidate);
      const st = lst.isSymbolicLink() ? fs.statSync(realFile) : lst;
      if (!st.isFile()) {
        return { ok: false, code: "UPLOAD_PATH_DENIED", message: "Upload target must be a regular file." };
      }
    } catch {
      return { ok: false, code: "UPLOAD_PATH_DENIED", message: "Upload file does not exist or cannot be accessed." };
    }
    if (!allowedRoots.some((root) => isWithinCanonicalDir(realFile, root))) {
      return { ok: false, code: "UPLOAD_PATH_DENIED", message: "Upload files must reside inside the browser downloads directory or Kulo staged attachment directory." };
    }
    resolved.push(realFile);
  }
  return { ok: true, paths: resolved };
}
