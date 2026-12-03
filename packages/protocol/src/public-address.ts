export const CONNECTION_ROUTE_PRIORITY = { lan: 0, public: 1, p2p: 2, relay: 3, tailscale: 4 } as const;
export type ConnectionRoute = keyof typeof CONNECTION_ROUTE_PRIORITY;

export function isConnectionRoute(value: unknown): value is ConnectionRoute {
  return typeof value === "string" && Object.hasOwn(CONNECTION_ROUTE_PRIORITY, value);
}

export const DEFAULT_PUBLIC_ACCESS_PORT = 7790;

export interface NodePublicAccessConfig {
  enabled: boolean;
  port: number;
  customHost?: string;
  externalPort?: number;
  allowRelay?: boolean;
}

export type PublicAccessState = "disabled" | "starting" | "verifying" | "ready" | "unverified_local" | "unreachable";

export type PublicFirewallBackend = "ufw" | "firewalld";
export type PublicFirewallState = "managed" | "preexisting" | "noop" | "manual_required" | "unsupported" | "error";

export interface PublicFirewallStatus {
  state: PublicFirewallState;
  backend?: PublicFirewallBackend;
  port?: number;
  error?: string;
}

export interface PublicAccessRuntimeStatus {
  state: PublicAccessState;
  detectedPublicIps?: string[];
  effectiveOrigin?: string;
  verifiedAt?: number;
  error?: string;
  configRevision?: number;
  firewall?: PublicFirewallStatus;
}

export interface PeerConnectionEndpoint {
  route: ConnectionRoute;
  origin: string;
  tlsPinned?: boolean;
  relayNodeId?: string;
  relayNodeName?: string;
  priority?: number;
}

export function isValidSpkiSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function parseUrl(raw: string): URL | undefined {
  try { return new URL(raw); } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

function normalizeIp(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length > 256) return;
  if (IPV4.test(raw)) {
    if (raw.split(".").every((part) => Number(part) <= 255 && String(Number(part)) === part)) return raw;
    return;
  }
  const literal = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const ipv6 = /^([a-f0-9:.]+)(?:%[a-z0-9_.-]+)?$/iu.exec(literal)?.[1];
  if (!ipv6?.includes(":")) return;
  const host = parseUrl(`http://[${ipv6}]`)?.hostname.slice(1, -1);
  if (!host) return;
  // URL canonicalizes both dotted and hexadecimal IPv4-mapped literals to two hextets.
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/u.exec(host);
  if (!mapped) return host;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

type IpAddressClass = "lan" | "public" | "tailscale" | "non-shareable";

export function classifyIpAddress(ip: string, confirmedTailscaleIps?: ReadonlySet<string> | readonly string[]): IpAddressClass {
  const host = normalizeIp(ip);
  if (!host) return "non-shareable";
  if (host.includes(":")) {
    if (host.startsWith("fd7a:115c:a1e0:")) return "tailscale";
    if (/^f[cd][a-f0-9]{2}:/u.test(host)) return "lan";
    // Global unicast is 2000::/3. Link-local, multicast and translation prefixes are outside it.
    return /^[23][a-f0-9]{3}:/u.test(host) && !host.startsWith("2001:db8:") ? "public" : "non-shareable";
  }
  const [first = 0, second = 0] = host.split(".").map(Number);
  if (first === 0 || first === 127 || first >= 224 || (first === 169 && second === 254) ||
      (first === 198 && (second === 18 || second === 19))) return "non-shareable";
  if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) return "lan";
  if (first === 100 && second >= 64 && second <= 127) {
    for (const known of confirmedTailscaleIps ?? []) if (normalizeIp(known) === host) return "tailscale";
    return "non-shareable";
  }
  return "public";
}

// Fetch Standard, port blocking (https://fetch.spec.whatwg.org/#port-blocking).
const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
  109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526,
  530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045,
  4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isDisallowedPublicPort(port: unknown): boolean {
  return typeof port !== "number" || !Number.isInteger(port) || (port < 1024 && port !== 443) ||
    port > 65535 || BAD_PORTS.has(port);
}

type ValidationError = { ok: false; error: string };
type PublicHostResult = { ok: true; host: string; kind: "ipv4" | "ipv6" | "domain" } | ValidationError;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const LOCAL_SUFFIX = /(?:^|\.)(?:local|internal|lan|home\.arpa|localhost)$/u;

export function validatePublicHost(value: unknown): PublicHostResult {
  const invalid = { ok: false, error: "请输入公网 IP 地址或完整域名。" } as const;
  if (typeof value !== "string" || value.length > 2048 || /[\s\p{Cc}\p{Bidi_Control}/\\?#@%]/u.test(value)) return invalid;
  const ip = normalizeIp(value);
  if (ip) {
    if (classifyIpAddress(ip) !== "public") return invalid;
    return { ok: true, host: ip, kind: ip.includes(":") ? "ipv6" : "ipv4" };
  }
  if (/[:\[\]]/u.test(value)) return invalid;
  // IDNA conversion can produce a numeric IP from a nonstandard spelling. Only the literal branch may accept IPs.
  const host = parseUrl(`https://${value}`)?.hostname.replace(/\.$/u, "");
  if (!host || host.length > 253 || !host.includes(".") || IPV4.test(host) || LOCAL_SUFFIX.test(host) ||
      !host.split(".").every((label) => DOMAIN_LABEL.test(label))) return invalid;
  return { ok: true, host, kind: "domain" };
}

type PublicConfigResult = { ok: true; config: NodePublicAccessConfig } | ValidationError;

export function validateNodePublicAccessConfig(value: unknown): PublicConfigResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "公网连接配置无效。" };
  const { enabled = false, port = DEFAULT_PUBLIC_ACCESS_PORT, customHost, externalPort, allowRelay } = value as Record<string, unknown>;
  if (typeof enabled !== "boolean" || (allowRelay !== undefined && typeof allowRelay !== "boolean")) {
    return { ok: false, error: "公网连接和中继开关必须为布尔值。" };
  }
  if (typeof port !== "number" || isDisallowedPublicPort(port)) return { ok: false, error: "公网监听端口无效。" };
  if (externalPort !== undefined && (typeof externalPort !== "number" || isDisallowedPublicPort(externalPort))) {
    return { ok: false, error: "公网映射端口无效。" };
  }
  const config: NodePublicAccessConfig = { enabled, port };
  if (customHost !== undefined) {
    const result = validatePublicHost(customHost);
    if (!result.ok) return result;
    config.customHost = result.host;
  }
  if (externalPort !== undefined) config.externalPort = externalPort;
  if (allowRelay !== undefined) config.allowRelay = allowRelay;
  return { ok: true, config };
}

export function normalizeNodePublicAccessConfig(value: unknown = {}): NodePublicAccessConfig {
  const result = validateNodePublicAccessConfig(value);
  if (!result.ok) throw new Error(result.error);
  return result.config;
}

export function isPeerConnectionEndpoint(value: unknown): value is PeerConnectionEndpoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { route, origin, tlsPinned, relayNodeId, relayNodeName, priority } = value as Record<string, unknown>;
  if (!isConnectionRoute(route) || typeof origin !== "string" || origin.length > 2048) return false;
  const url = parseUrl(origin);
  if (!url || url.origin !== origin || url.port === "0" || (url.protocol !== "http:" && url.protocol !== "https:")) return false;
  if (tlsPinned !== undefined && typeof tlsPinned !== "boolean") return false;
  if ((route === "public" || route === "relay") && (url.protocol !== "https:" ||
      !validatePublicHost(url.hostname).ok || isDisallowedPublicPort(Number(url.port || "443")))) return false;
  if (route === "p2p" && url.protocol !== "https:") return false;
  if (priority !== undefined && (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0)) return false;
  if (route !== "relay") return relayNodeId === undefined && relayNodeName === undefined;
  return typeof relayNodeId === "string" && /^[a-zA-Z0-9_-]{1,100}$/u.test(relayNodeId) &&
    (relayNodeName === undefined || (typeof relayNodeName === "string" && !!relayNodeName.trim() &&
      relayNodeName.length <= 100 && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(relayNodeName)));
}
