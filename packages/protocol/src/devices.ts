import { z } from "zod";
import { SENSITIVE_TEXT_REDACTION } from "./sensitive-text.js";
import type { CloudP2pPolicy, ClusterFailbackOffer, ClusterFailoverOffer, ClusterRole, ClusterStandbyPeerConfig, ClusterSyncStatus, ClusterTopology, CompactMobileP2pPairing, MobileP2pPairing } from "./cluster.js";
import { count, isRecord } from "./zod-common.js";

// --- Public Address, IP Classification & Peer Endpoints ---

export const CONNECTION_ROUTE_PRIORITY = { lan: 0, public: 1, p2p: 2, relay: 3, tailscale: 4 } as const;
export type ConnectionRoute = keyof typeof CONNECTION_ROUTE_PRIORITY;
export const isConnectionRoute = (v: unknown): v is ConnectionRoute => typeof v === "string" && Object.hasOwn(CONNECTION_ROUTE_PRIORITY, v);
export const DEFAULT_PUBLIC_ACCESS_PORT = 7790;

export interface NodePublicAccessConfig {
  enabled: boolean;
  port: number;
  customHost?: string;
  externalPort?: number;
  allowRelay?: boolean;
  /** Independent Live Voice Edge toggle (default false). Isolated from L4 blind relay (`allowRelay`). */
  allowVoiceEdge?: boolean;
}
export type PublicAccessState = "disabled" | "starting" | "verifying" | "ready" | "unverified_local" | "unreachable";
export type PublicFirewallBackend = "ufw" | "firewalld";
export type PublicFirewallState = "managed" | "preexisting" | "noop" | "manual_required" | "unsupported" | "error";
export interface PublicFirewallStatus { state: PublicFirewallState; backend?: PublicFirewallBackend; port?: number; error?: string }
export interface PublicAccessRuntimeStatus {
  state: PublicAccessState; detectedPublicIps?: string[]; effectiveOrigin?: string;
  verifiedAt?: number; error?: string; configRevision?: number; firewall?: PublicFirewallStatus;
  /** True when the Hub automatically enabled public IPv6 direct access without an explicit localPublicAccess setting. */
  autoIpv6?: boolean;
}
export interface PeerConnectionEndpoint { route: ConnectionRoute; origin: string; tlsPinned?: boolean; relayNodeId?: string; relayNodeName?: string; priority?: number }
export const isValidSpkiSha256 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

function parseUrl(raw: string): URL | undefined {
  try { return new URL(raw); } catch (e) { if (!(e instanceof TypeError)) throw e; }
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const isNonShareableV4 = (a: number, b: number) => a === 0 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 198 && (b === 18 || b === 19));

export function normalizeIp(raw: string): string | undefined {
  if (typeof raw !== "string" || raw.length > 256) return;
  if (IPV4.test(raw)) return raw.split(".").every((p) => Number(p) <= 255 && String(Number(p)) === p) ? raw : undefined;
  const literal = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const ipv6 = /^([a-f0-9:.]+)(?:%[a-z0-9_.-]+)?$/iu.exec(literal)?.[1];
  const host = ipv6?.includes(":") ? parseUrl(`http://[${ipv6}]`)?.hostname.slice(1, -1) : undefined;
  if (!host) return;
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/u.exec(host);
  if (!mapped) return host;
  const hi = Number.parseInt(mapped[1]!, 16), lo = Number.parseInt(mapped[2]!, 16);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
}

export type IpFamily = "ipv4" | "ipv6";
export const isIpFamily = (value: unknown): value is IpFamily => value === "ipv4" || value === "ipv6";

export function ipFamilyOf(raw: unknown): IpFamily | undefined {
  if (typeof raw !== "string") return undefined;
  const host = normalizeIp(raw.trim());
  if (!host) return undefined;
  return host.includes(":") ? "ipv6" : "ipv4";
}

export function classifyIpAddress(ip: string, confirmedTailscaleIps?: ReadonlySet<string> | readonly string[]): "lan" | "public" | "tailscale" | "non-shareable" {
  const host = normalizeIp(ip);
  if (!host) return "non-shareable";
  if (host.includes(":")) {
    if (host.startsWith("fd7a:115c:a1e0:")) return "tailscale";
    if (/^f[cd][a-f0-9]{2}:/u.test(host)) return "lan";
    return /^[23][a-f0-9]{3}:/u.test(host) && !host.startsWith("2001:db8:") ? "public" : "non-shareable";
  }
  const [a = 0, b = 0] = host.split(".").map(Number);
  if (isNonShareableV4(a, b)) return "non-shareable";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "lan";
  if (a === 100 && b >= 64 && b <= 127) {
    for (const known of confirmedTailscaleIps ?? []) if (normalizeIp(known) === host) return "tailscale";
    return "non-shareable";
  }
  return "public";
}

/** Canonical unicast addresses that can be shared without an interface zone. */
export function normalizeDeviceIp(value: string): string | undefined {
  if (IPV4.test(value)) {
    const parts = value.split(".");
    if (!parts.every((p) => Number(p) <= 255 && String(Number(p)) === p)) return undefined;
    const octets = parts.map(Number);
    return isNonShareableV4(octets[0]!, octets[1]!) ? undefined : octets.join(".");
  }
  if (!value.includes(":") || !/^[\da-f:]+$/i.test(value)) return;
  const address = parseUrl(`http://[${value}]/`)?.hostname.slice(1, -1);
  if (!address || address.startsWith("2001:db8:")) return undefined;
  const prefix = Number.parseInt(address.split(":")[0] ?? "", 16);
  return (prefix & 0xe000) === 0x2000 || (prefix & 0xfe00) === 0xfc00 ? address : undefined;
}

export const filterDeviceIps = (addresses: readonly string[]): string[] =>
  [...new Set(addresses.flatMap((a) => { const n = normalizeDeviceIp(a); return n ? [n] : []; }))];

const BAD_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104,
  109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526,
  530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045,
  4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);
export const isDisallowedPublicPort = (port: unknown): boolean =>
  typeof port !== "number" || !Number.isInteger(port) || (port < 1024 && port !== 443) || port > 65535 || BAD_PORTS.has(port);

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u, LOCAL_SUFFIX = /(?:^|\.)(?:local|internal|lan|home\.arpa|localhost)$/u;

export function validatePublicHost(value: unknown): { ok: true; host: string; kind: "ipv4" | "ipv6" | "domain" } | { ok: false; error: string } {
  const invalid = { ok: false, error: "请输入公网 IP 地址或完整域名。" } as const;
  if (typeof value !== "string" || value.length > 2048 || /[\s\p{Cc}\p{Bidi_Control}/\\?#@%]/u.test(value)) return invalid;
  const ip = normalizeIp(value);
  if (ip) return classifyIpAddress(ip) === "public" ? { ok: true, host: ip, kind: ip.includes(":") ? "ipv6" : "ipv4" } : invalid;
  if (/[:\[\]]/u.test(value)) return invalid;
  const host = parseUrl(`https://${value}`)?.hostname.replace(/\.$/u, "");
  return host && host.length <= 253 && host.includes(".") && !IPV4.test(host) && !LOCAL_SUFFIX.test(host) && host.split(".").every((l) => DOMAIN_LABEL.test(l))
    ? { ok: true, host, kind: "domain" } : invalid;
}

export function validateNodePublicAccessConfig(value: unknown): { ok: true; config: NodePublicAccessConfig } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "公网连接配置无效。" };
  const { enabled = false, port = DEFAULT_PUBLIC_ACCESS_PORT, customHost, externalPort, allowRelay, allowVoiceEdge } = value;
  if (typeof enabled !== "boolean" || (allowRelay !== undefined && typeof allowRelay !== "boolean") || (allowVoiceEdge !== undefined && typeof allowVoiceEdge !== "boolean")) {
    return { ok: false, error: "公网连接和中继开关必须为布尔值。" };
  }
  if (typeof port !== "number" || isDisallowedPublicPort(port)) return { ok: false, error: "公网监听端口无效。" };
  if (externalPort !== undefined && (typeof externalPort !== "number" || isDisallowedPublicPort(externalPort))) return { ok: false, error: "公网映射端口无效。" };
  const config: NodePublicAccessConfig = { enabled, port };
  if (customHost !== undefined) {
    const res = validatePublicHost(customHost);
    if (!res.ok) return res;
    config.customHost = res.host;
  }
  if (externalPort !== undefined) config.externalPort = externalPort;
  if (allowRelay !== undefined) config.allowRelay = allowRelay;
  if (allowVoiceEdge !== undefined) config.allowVoiceEdge = allowVoiceEdge;
  return { ok: true, config };
}

export function normalizeNodePublicAccessConfig(value: unknown = {}): NodePublicAccessConfig {
  const result = validateNodePublicAccessConfig(value);
  if (!result.ok) throw new Error(result.error);
  return result.config;
}

export function isPeerConnectionEndpoint(value: unknown): value is PeerConnectionEndpoint {
  if (!isRecord(value)) return false;
  const { route, origin, tlsPinned, relayNodeId, relayNodeName, priority } = value;
  if (!isConnectionRoute(route) || typeof origin !== "string" || origin.length > 2048) return false;
  const url = parseUrl(origin);
  if (!url || url.origin !== origin || url.port === "0" || (url.protocol !== "http:" && url.protocol !== "https:")) return false;
  if ((tlsPinned !== undefined && typeof tlsPinned !== "boolean") || (route === "p2p" && url.protocol !== "https:")) return false;
  if ((route === "public" || route === "relay") && (url.protocol !== "https:" || !validatePublicHost(url.hostname).ok || isDisallowedPublicPort(Number(url.port || "443")))) return false;
  if (priority !== undefined && (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0)) return false;
  if (route !== "relay") return relayNodeId === undefined && relayNodeName === undefined;
  return typeof relayNodeId === "string" && /^[a-zA-Z0-9_-]{1,100}$/u.test(relayNodeId)
    && (relayNodeName === undefined || (typeof relayNodeName === "string" && !!relayNodeName.trim() && relayNodeName.length <= 100 && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(relayNodeName)));
}

// --- Devices & Interconnection ---

const safeInfoStr = z.string().max(256).regex(/^[^\x00-\x1f]*$/);
const formFactor = z.enum(["laptop", "desktop", "mini", "server", "phone", "tablet"]);
const displayInfo = safeInfoStr.min(1).regex(/^[^\p{Cc}\p{Bidi_Control}\u2028\u2029]+$/u);
const DeviceSystemInfoSchema = z.object({
  hostname: safeInfoStr, platform: safeInfoStr, arch: safeInfoStr, release: safeInfoStr, cpu: safeInfoStr,
  memoryBytes: z.number().refine((n) => Number.isSafeInteger(n) && n >= 0),
  ips: z.array(z.string().max(100).regex(/^[^\x00-\x20]*$/)).max(128), model: safeInfoStr.optional(),
  osVersion: displayInfo.optional(), formFactor: formFactor.optional(),
});
export type DeviceSystemInfo = z.infer<typeof DeviceSystemInfoSchema>;
export const isDeviceSystemInfo = (value: unknown): value is DeviceSystemInfo => DeviceSystemInfoSchema.safeParse(value).success;

export type MobileDevicePlatform = "android" | "ios" | "watchos";
// ExecutionEnv.id identifies the backend, not the chat client or a project.
// Hub guards and Env constructors must agree on the exact same identity.
export const commandEnvironmentId = (deviceId: string, localId: string) =>
  deviceId === localId ? "node:local" : `pi-env:${deviceId}`;
export const commandEnvironmentDeviceId = (id: string, localId: string) =>
  id === "node:local" ? localId : id.startsWith("pi-env:") ? id.slice(7) || undefined : undefined;
export const workerEnvironmentId = (deviceId: string, cwd: string) => `kulo-worker:${deviceId}:${cwd}`;

export type DeviceClientKind = "computer" | MobileDevicePlatform;
export type DeviceConnectionMode = "direct-lan" | "direct-public" | "direct-relay" | "companion-relay";
export const isIosPlatform = (platform?: string) => platform?.trim().toLowerCase() === "ios";
export const isWatchOsPlatform = (platform?: string) => platform?.trim().toLowerCase() === "watchos";
export const resolveMobileDeviceKind = (platform?: string): MobileDevicePlatform => isWatchOsPlatform(platform) ? "watchos" : isIosPlatform(platform) ? "ios" : "android";
export const mobileDeviceLabel = (platform?: string): string => isWatchOsPlatform(platform) ? "Apple Watch" : isIosPlatform(platform) ? "iOS 设备" : "Android 手机";
export const hasAndroidNativeCapability = (d: { executionKind?: string; platform?: string; capabilities?: readonly string[] } | undefined): boolean =>
  Boolean(d && d.executionKind === "native-device" && resolveMobileDeviceKind(d.platform) === "android" && (d.capabilities?.includes("android-native-v1") || d.capabilities?.includes("android-device")));
export const canTargetEnvForExecution = (d: { executionKind?: string; platform?: string; capabilities?: readonly string[] } | undefined): boolean =>
  Boolean(d && !isWatchOsPlatform(d.platform) && (d.executionKind !== "native-device" || hasAndroidNativeCapability(d)));

export type TurnPolicyMode = "normal" | "text_only";
export const OFFICIAL_TURN_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

/** Observed on the live transport. Never populated from the list of advertised endpoints. */
export interface DeviceTransport {
  transportRoute?: ConnectionRoute;
  relayNodeId?: string;
  p2pPath?: "direct" | "turn";
  turnPolicyMode?: TurnPolicyMode;
  /** Observed IP family on the primary hop directly attached to this device (client->hub for direct/LAN/Tailscale/P2P/Env, or client->relay when transportRoute === "relay"). */
  ipFamily?: IpFamily;
  /** When transportRoute === "relay", observed IP family on hop 2 (relay -> hub backhaul). */
  relayIpFamily?: IpFamily;
}
export interface StandbyUpgradeStatus {
  operationId: string;
  phase: "preparing" | "downloading" | "verifying" | "probing" | "waiting" | "switching" | "failed" | "cancelled";
  error?: string;
}
export interface InterconnectedDevice extends DeviceTransport {
  id: string; name: string; kind: "local" | "reverse-ws" | "ssh"; deviceKind?: DeviceClientKind;
  readonly companionDeviceId?: string; readonly connectionMode?: DeviceConnectionMode;
  /** A confirmed transfer through the bound companion, distinct from companion reachability. */
  viaCompanion?: boolean;
  status: "pending" | "online" | "offline"; rootDir: string; info?: DeviceSystemInfo;
  lastSeenAt?: number; error?: string; sshConnectionId?: string; sshConfigHost?: string; sshSourceDeviceId?: string; clusterRole?: ClusterRole;
  isPreferredPrimary?: boolean; warmStandbyCapable?: boolean; syncStatus?: ClusterSyncStatus;
  standbyUpgradeCapable?: boolean; standbyUpgrade?: StandbyUpgradeStatus;
  publicAccess?: NodePublicAccessConfig; publicAccessStatus?: PublicAccessRuntimeStatus; publicRelayCapable?: boolean; voiceEdgeCapable?: boolean;
  kuloVersion?: string; updateMode?: import("./release-updates.js").DeviceUpdateMode;
  remoteUpdateCapable?: boolean; updateStatus?: import("./release-updates.js").DeviceRemoteUpdateStatus;
}
export interface LocalSshConfigHost {
  alias: string; hostname: string; user?: string; port: number; source?: string;
  hasIdentityAgent?: boolean; hasIdentityFile?: boolean; hasProxy?: boolean;
  alreadyDeviceId?: string; alreadyDeviceName?: string; matchedConnectionId?: string;
}
export const LOCAL_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,252}$/;
export const isValidLocalSshAlias = (value: unknown): value is string =>
  typeof value === "string" && LOCAL_SSH_ALIAS_RE.test(value);
/** Explicit sources are paired node IDs. An omitted source denotes the Hub. */
export const isValidSshSourceDeviceId = (value: unknown): value is string =>
  typeof value === "string" && value !== "local" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
export type DeviceSshOnboardingStage = "probing" | "installing-node" | "opening-tunnel" | "downloading-peer" | "installing-deps" | "pairing";
export type DeviceSshJobStatus = "running" | "cancelling" | "succeeded" | "failed" | "cancelled";
export interface DeviceSshOnboardingStatus { connectionId?: string; sshConfigHost?: string; sshSourceDeviceId?: string; stage: DeviceSshOnboardingStage; startedAt: number; updatedAt: number; deviceId?: string; jobId?: string }
export interface DeviceSshAddRequest { connectionId?: string; sshConfigHost?: string; sshSourceDeviceId?: string; name?: string; rootDir?: string }
export interface DeviceSshJobCreateRequest extends DeviceSshAddRequest { commandId?: string }
export interface DeviceSshOnboardingJob extends DeviceSshAddRequest {
  jobId: string; status: DeviceSshJobStatus;
  stage: DeviceSshOnboardingStage; startedAt: number; updatedAt: number; finishedAt?: number;
  deviceId?: string; device?: InterconnectedDevice; error?: string; errorCode?: string;
}
export interface DiscoverableRelayCandidate { deviceId: string; name: string; detectedPublicIps: string[]; sshHost?: string; defaultPort: number }
export interface DeviceInterconnectionView {
  enabled: boolean; role: "hub" | "joined"; hubId: string; hubName: string; currentDeviceId: string;
  currentDeviceKnown?: boolean; canSwitchRole?: boolean; canManageHub?: boolean; canManageStandby?: boolean;
  canManagePublicAccess?: boolean; discoverableRelays?: DiscoverableRelayCandidate[]; sshSupported?: boolean;
  primaryNodeId?: string; preferredPrimaryNodeId?: string; clusterEpoch?: number; hubError?: string;
  hubUrls: string[]; devices: InterconnectedDevice[]; sshOnboarding?: DeviceSshOnboardingStatus[];
  failoverOffer?: ClusterFailoverOffer; failbackOffer?: ClusterFailbackOffer;
  hubVersion?: string; latestRelease?: import("./release-updates.js").HubLatestReleaseInfo;
}
export interface DeviceRoleTransition { id: string; targetRole: "hub" | "joined"; status: "switching" | "ready" | "failed"; error?: string; code?: string }
export interface ParsedDeviceJoinInput { hubUrl: string; inviteToken: string; spkiSHA256?: string }
export interface DeviceChatInvitation extends ParsedDeviceJoinInput { hubId?: string; hubName?: string }
export interface DeviceJoinMatch extends ParsedDeviceJoinInput { tokenStart: number; tokenEnd: number }
export interface DeviceInvitation { id: string; deviceId: string; expiresAt: number; command: string; windowsCommand: string; agentInstructions: string; joinInstruction?: string }
export interface DevicePeerConfig {
  version: 1; deviceId: string; name: string; hubUrl: string; hubId?: string; hubSpkiSHA256?: string;
  hubEndpoints?: PeerConnectionEndpoint[]; publicAccess?: NodePublicAccessConfig; envToken: string;
  clientToken: string; rootDir: string; localPort?: number; cluster?: ClusterTopology; standby?: ClusterStandbyPeerConfig;
}

const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{24,200}$/, HUB_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const isSafeHubName = (name: unknown, inviteToken: string): name is string =>
  typeof name === "string" && name.length > 0 && name.length <= 100 && name === name.trim() && !name.includes(inviteToken) && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name);
const validInvitationPin = (hubUrl: string | null, pin: unknown): pin is string => Boolean(hubUrl?.startsWith("https://")) && isValidSpkiSha256(pin);
const joinCredentials = (hubUrl: string, inviteToken: string, spkiSHA256?: string): ParsedDeviceJoinInput =>
  spkiSHA256 === undefined ? { hubUrl, inviteToken } : { hubUrl, inviteToken, spkiSHA256 };

function normalizeCandidateHubOrigin(raw: string): string | null {
  if (typeof raw !== "string" || raw.length > 2048 || /[\p{Cc}\p{Bidi_Control}]/u.test(raw)) return null;
  const url = parseUrl(raw.trim());
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.port === "0") return null;
  return url.pathname === "/" || url.pathname === "" ? url.origin : null;
}

export function formatDeviceChatInvitation(input: ParsedDeviceJoinInput & Required<Pick<DeviceChatInvitation, "hubId" | "hubName">>): string {
  const hubUrl = normalizeCandidateHubOrigin(input.hubUrl);
  if (!hubUrl || typeof input.inviteToken !== "string" || !INVITE_TOKEN_RE.test(input.inviteToken) || typeof input.hubId !== "string" || !HUB_ID_RE.test(input.hubId)
    || hubUrl.includes(input.inviteToken) || input.hubId.includes(input.inviteToken) || (input.spkiSHA256 !== undefined && !validInvitationPin(hubUrl, input.spkiSHA256))) {
    throw new Error("设备接入邀请无效。");
  }
  const hostname = new URL(hubUrl).hostname, name = isSafeHubName(input.hubName, input.inviteToken) ? input.hubName : hostname.length <= 100 ? hostname : "Kulo";
  const pinned = input.spkiSHA256 !== undefined;
  return `KULO-JOIN/${pinned ? 2 : 1} ${hubUrl} ${input.inviteToken} ${input.hubId}${pinned ? ` ${input.spkiSHA256}` : ""} ${JSON.stringify(name)}`;
}

// Keep string literals single-quoted for Windows PowerShell's native argument passing.
const PINNED_PEER_BOOTSTRAP = String.raw`
const fs = require('node:fs'), path = require('node:path'), https = require('node:https'), crypto = require('node:crypto');
const { once } = require('node:events'), { pipeline } = require('node:stream/promises');
async function install() {
  const [hubArg, pinArg] = process.argv.slice(1);
  const hub = hubArg || process.env.KULO_PEER_HUB_URL, pin = pinArg || process.env.KULO_PEER_SPKI;
  const invite = hubArg ? fs.readFileSync(0, 'utf8').trim() : process.env.KULO_PEER_INVITE;
  delete process.env.KULO_PEER_INVITE;
  const url = new URL(hub);
  if (url.protocol !== 'https:' || url.origin !== hub || !/^[a-f0-9]{64}$/.test(pin) || !/^[A-Za-z0-9_-]{24,200}$/.test(invite || '')) throw new Error('Invalid pinned invitation.');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 24)) throw new Error('Kulo requires Node.js 22.24 or newer.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  async function download(resource, file) {
    const signal = AbortSignal.timeout(60000);
    const socket = require('node:tls').connect({ host, port: Number(url.port) || 443, servername: require('node:net').isIP(host) ? undefined : host, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'], signal });
    try {
      await once(socket, 'secureConnect');
      const cert = socket.getPeerX509Certificate(), now = Date.now();
      if (!cert || !(Date.parse(cert.validFrom) <= now && now <= Date.parse(cert.validTo))) throw new Error('Invalid TLS certificate validity.');
      if (cert.keyUsage?.length && !cert.keyUsage.includes('1.3.6.1.5.5.7.3.1')) throw new Error('TLS certificate lacks serverAuth.');
      const digest = crypto.createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest();
      if (!crypto.timingSafeEqual(digest, Buffer.from(pin, 'hex'))) throw new Error('TLS SPKI fingerprint mismatch.');
      const agent = new https.Agent({ keepAlive: false }); agent.createConnection = () => socket;
      const response = await new Promise((resolve, reject) => https.get(new URL(resource, url), { agent, signal }, resolve).once('error', reject));
      if (response.statusCode !== 200) throw new Error('Download failed: HTTP ' + response.statusCode);
      await pipeline(response, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
      if (!response.complete || !fs.statSync(file).size) throw new Error('Incomplete download.');
    } finally { socket.destroy(); }
  }
  function run(args, env = process.env) {
    const child = require('node:child_process').spawnSync(process.execPath, args, { stdio: 'inherit', env });
    if (child.error) throw child.error; if (child.status !== 0) throw new Error('Kulo installation failed.');
  }
  const runtime = path.join(require('node:os').homedir(), '.kulo', 'runtime');
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(runtime, '.install-'));
  try {
    const bundle = path.join(stage, 'peer.mjs'), installer = path.join(stage, 'install.sh');
    await download('/api/connect/peer.mjs', bundle); await download('/api/connect/install.sh', installer);
    const deps = /^KULO_DEPS_JS=\$\(cat <<'KULO_DEPS_EOF'\n([\s\S]+?)\nKULO_DEPS_EOF\n\)$/m.exec(fs.readFileSync(installer, 'utf8'));
    if (!deps) throw new Error('Unrecognized Kulo dependency installer.');
    run(['-e', deps[1], runtime]);
    const entry = path.join(runtime, 'peer.mjs'); fs.renameSync(bundle, entry);
    run([entry, 'install', '--hub', hub, '--spki', pin], { ...process.env, KULO_PEER_INVITE: invite });
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
install().catch(error => { console.error(error.message); process.exitCode = 1; });
`.trim().split("\n").map((line) => line.trim()).join(" ");

export function formatDeviceInstallerInstructions({ hubUrl, inviteToken, spkiSHA256 }: ParsedDeviceJoinInput): Pick<DeviceInvitation, "command" | "windowsCommand" | "agentInstructions"> {
  const quote = (t: string) => `'${t.replaceAll("'", "'\\''")}'`, ps = (t: string) => `'${t.replaceAll("'", "''")}'`;
  let command: string, windowsCommand: string;
  if (spkiSHA256 === undefined) {
    command = `curl -fsSL ${quote(`${hubUrl}/connect/install.sh`)} | sh -s -- ${quote(hubUrl)} ${quote(inviteToken)}`;
    windowsCommand = `& ([scriptblock]::Create((Invoke-WebRequest -UseBasicParsing ${ps(`${hubUrl}/connect/install.ps1`)}).Content)) ${ps(hubUrl)} ${ps(inviteToken)}`;
  } else {
    const origin = normalizeCandidateHubOrigin(hubUrl);
    if (!origin || !validInvitationPin(origin, spkiSHA256) || typeof inviteToken !== "string" || !INVITE_TOKEN_RE.test(inviteToken) || origin.includes(inviteToken)) throw new Error("设备接入邀请无效。");
    hubUrl = origin;
    command = `KULO_PEER_HUB_URL=${quote(hubUrl)} KULO_PEER_SPKI=${quote(spkiSHA256)} KULO_PEER_INVITE=${quote(inviteToken)} node -e ${quote(PINNED_PEER_BOOTSTRAP)}`;
    windowsCommand = `& { $KULO_PEER_HUB_URL=${ps(hubUrl)}; $KULO_PEER_SPKI=${ps(spkiSHA256)}; $KULO_PEER_INVITE=${ps(inviteToken)}; $KULO_PEER_INVITE | node -e ${ps(PINNED_PEER_BOOTSTRAP)} -- $KULO_PEER_HUB_URL $KULO_PEER_SPKI }`;
  }
  return { command, windowsCommand, agentInstructions: `请将这台设备接入现有 Kulo 主脑 ${hubUrl}。确保 Node.js 22.24 或更新版本和 npm 可用，按系统运行下面的接入命令，验证设备在线，并打开安装程序输出的本机 Kulo 地址，确认能看到主脑的对话和任务。以后运行安装生成的 kulo 命令，默认连接这个主脑。\n\nmacOS / Linux：\n${command}\n\nWindows PowerShell：\n${windowsCommand}\n\n配对命令在十分钟内有效且只能使用一次。` };
}

function unquoteShellArg(raw: string): { value: string; innerOffset: number; innerLength: number } {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) return { value: raw.slice(1, -1).replaceAll("'\\''", "'").replaceAll("''", "'"), innerOffset: 1, innerLength: raw.length - 2 };
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) return { value: raw.slice(1, -1), innerOffset: 1, innerLength: raw.length - 2 };
  return { value: raw, innerOffset: 0, innerLength: raw.length };
}

type InvitationTokenMatch = Omit<DeviceJoinMatch, "hubUrl"> & { hubUrl: string | null };
const DEVICE_COMMAND_MARKER = /KULO-JOIN\/|\/connect\/install\.|peer\.mjs|KULO_PEER_INVITE\s*=/u;
const BARE_INVITE_PAIR_RE =
  /(?:^|(?<!\\)"|\\n)(?:[ \t]|\\t)*https?:\/\/[^/?#\s"'\\]{1,2048}\/?(?:[ \t]|\\t)+(?:\\?['"])?[A-Za-z0-9_-]{24,200}(?:\\?['"])?(?:(?:[ \t]|\\t)+(?:\\?['"])?[a-f0-9]{64}(?:\\?['"])?)?(?:[ \t]|\\t)*(?:(?:\\r)?\\n|"|\r?$)/imu;
export const mayContainDeviceInvitation = (text: string): boolean =>
  typeof text === "string" && (DEVICE_COMMAND_MARKER.test(text) || BARE_INVITE_PAIR_RE.test(text));

function scanDeviceInvitationTokens(text: string, includeBarePairs = false): InvitationTokenMatch[] {
  if (typeof text !== "string") return [];
  const scanCommands = DEVICE_COMMAND_MARKER.test(text), scanBarePairs = includeBarePairs && /^[\t ]*https?:\/\//imu.test(text);
  if (!scanCommands && !scanBarePairs) return [];
  const matches: InvitationTokenMatch[] = [], seen = new Set<number>();
  const arg = `(?:'(?:''|'\\\\''|[^'\\r\\n])*'|"(?:[^"\\\\\\r\\n])*"|[^\\s'"\\r\\n]+)`, url = `(?<url>${arg})`, token = `(?<token>${arg})`, pin = `(?<pin>${arg})`;
  const envToken = `(?<token>['"]?[A-Za-z0-9_-]{24,200}['"]?)`, peerEntry = `(?:'[^'\\r\\n]*peer\\.mjs'|"[^"\\r\\n]*peer\\.mjs"|[^\\s'"\\r\\n]*peer\\.mjs)`;
  const barePairPattern = /^[\t ]*(?<url>https?:\/\/\S+)[\t ]+(?<token>['"]?[A-Za-z0-9_-]{24,200}['"]?)(?:[\t ]+(?<pin>['"]?[a-f0-9]{64}['"]?))?(?=[\t ]*\r?$)/dgimu;
  const patterns: RegExp[] = scanCommands ? [
    /KULO-JOIN\/(?<version>\d+)[ \t]+(?<url>\S+)[ \t]+(?<token>[A-Za-z0-9_-]{24,200})(?![A-Za-z0-9_-])(?=(?:[ \t]+[A-Za-z0-9_-]{1,100}[ \t]+(?<pin>\S+))?)/dgu,
    new RegExp(`\\/connect\\/install\\.sh['"]?\\s*\\|\\s*(?:ba)?sh\\s+-s\\s+--\\s+${url}\\s+${token}`, "dg"),
    new RegExp(`\\/connect\\/install\\.ps1['"]?\\)\\.Content\\)\\)\\s+${url}\\s+${token}`, "dg"),
    new RegExp(`peer\\.mjs['"]?\\)?\\s+install\\s+--hub(?:\\s+|=)${url}\\s+(?:--spki(?:\\s+|=)(?<priorPin>${arg})\\s+)?--invite(?:\\s+|=)${token}(?:(?<pinFlag>[ \\t]+--spki\\b)(?:(?:[ \\t]+|=)${pin})?)?`, "dg"),
    new RegExp(`\\bKULO_PEER_HUB_URL=${url}[; \\t]+\\$?KULO_PEER_SPKI=${pin}[; \\t]+\\$?KULO_PEER_INVITE=${token}`, "dg"),
    new RegExp(`\\bKULO_PEER_INVITE=${envToken};?[ \\t]+(?:&[ \\t]+)?node(?:\\.exe)?[ \\t]+${peerEntry}[ \\t]+install[ \\t]+--hub(?:[ \\t]+|=)${url}[ \\t]+--spki(?:[ \\t]+|=)${pin}`, "dg"),
    /\bKULO_PEER_INVITE\s*=\s*['"]?(?<token>[A-Za-z0-9_-]{24,200})(?![A-Za-z0-9_-])/dgu,
    /peer\.mjs['"]?\)?[ \t]+install\b[^\r\n]{0,4096}?[ \t]+--invite(?:[ \t]+|=)['"]?(?<token>[A-Za-z0-9_-]{24,200})(?![A-Za-z0-9_-])/dgu,
  ] : [];
  if (scanBarePairs) patterns.push(barePairPattern);
  for (const pattern of patterns) {
    for (let match: RegExpExecArray | null; (match = pattern.exec(text)) !== null;) {
      const f = match.groups!, tokenInfo = unquoteShellArg(f.token!);
      if (!INVITE_TOKEN_RE.test(tokenInfo.value)) continue;
      let hubUrl = f.url ? normalizeCandidateHubOrigin(unquoteShellArg(f.url).value) : null;
      const rawPin = f.version === "1" ? undefined : f.priorPin ?? f.pin, spkiSHA256 = rawPin ? unquoteShellArg(rawPin).value : undefined;
      const pinned = f.version === "2" || rawPin !== undefined || f.pinFlag !== undefined;
      const badVer = f.version === "1" ? isValidSpkiSha256(f.pin) : f.version !== undefined && f.version !== "2";
      if (badVer || (f.priorPin && f.pinFlag) || (pinned && !validInvitationPin(hubUrl, spkiSHA256)) || hubUrl?.includes(tokenInfo.value)) hubUrl = null;
      if (pattern === barePairPattern && !hubUrl) continue;
      const tokenStart = match.indices!.groups!.token![0] + tokenInfo.innerOffset;
      if (!seen.has(tokenStart)) {
        seen.add(tokenStart);
        matches.push({ hubUrl, inviteToken: tokenInfo.value, ...(spkiSHA256 && { spkiSHA256 }), tokenStart, tokenEnd: tokenStart + tokenInfo.innerLength });
      }
    }
  }
  return matches.sort((a, b) => a.tokenStart - b.tokenStart);
}

export const extractDeviceJoinMatches = (text: string): DeviceJoinMatch[] => scanDeviceInvitationTokens(text).filter((m): m is DeviceJoinMatch => m.hubUrl !== null);

export function parseStandaloneDeviceInvitation(text: string): DeviceChatInvitation | undefined {
  if (typeof text !== "string" || text.length > 32_768) return undefined;
  const content = text.replaceAll("\r\n", "\n").replace(/^\n+/u, "").trimEnd();
  if (content.startsWith("KULO-JOIN/")) {
    const fields = /^KULO-JOIN\/(1|2) (\S+) (\S+) (\S+)(?: (\S+))? (".*")$/u.exec(content);
    if (!fields) return undefined;
    const [, version, hubUrl, inviteToken, hubId, spkiSHA256, encodedName] = fields;
    if (!hubUrl || normalizeCandidateHubOrigin(hubUrl) !== hubUrl || !inviteToken || !INVITE_TOKEN_RE.test(inviteToken) || !hubId || !HUB_ID_RE.test(hubId)
      || hubUrl.includes(inviteToken) || hubId.includes(inviteToken) || (version === "2" ? !validInvitationPin(hubUrl, spkiSHA256) : spkiSHA256 !== undefined)) return undefined;
    let hubName: unknown;
    try { hubName = JSON.parse(encodedName!); } catch { return undefined; }
    return isSafeHubName(hubName, inviteToken) && JSON.stringify(hubName) === encodedName ? { ...joinCredentials(hubUrl, inviteToken, spkiSHA256), hubId, hubName } : undefined;
  }
  if (!["curl -fsSL ", "& ([scriptblock]::Create(", "KULO_PEER_HUB_URL=", "& { $KULO_PEER_HUB_URL=", "请将这台设备接入现有 Kulo 主脑 "].some((p) => content.startsWith(p))) return undefined;
  const first = extractDeviceJoinMatches(content)[0];
  if (!first) return undefined;
  const input = joinCredentials(first.hubUrl, first.inviteToken, first.spkiSHA256);
  const { command, windowsCommand, agentInstructions } = formatDeviceInstallerInstructions(input);
  return content === command || content === windowsCommand || content === agentInstructions ? input : undefined;
}

export function redactDeviceInvitationText(text: string, remember?: (tokens: readonly string[]) => void): string {
  const tokens = [...new Set(scanDeviceInvitationTokens(text, true).map((m) => m.inviteToken))].sort((a, b) => b.length - a.length);
  if (!tokens.length) return text;
  remember?.(tokens);
  let result = text;
  for (let i = 0; i < tokens.length; i += 256) result = result.replace(new RegExp(tokens.slice(i, i + 256).join("|"), "g"), SENSITIVE_TEXT_REDACTION);
  return result;
}

export function parseDeviceJoinInput(rawInput: string, explicitToken?: string, explicitSpkiSHA256?: string): DeviceChatInvitation {
  if (typeof rawInput !== "string" || !rawInput.trim()) throw new Error("请粘贴完整的设备接入命令或输入主机地址与配对凭证。");
  if (explicitToken !== undefined && explicitToken.trim() !== "") {
    const hubUrl = normalizeCandidateHubOrigin(rawInput), token = explicitToken.trim();
    if (!hubUrl) throw new Error("请输入完整有效的主机地址（http:// 或 https://）。");
    if (!INVITE_TOKEN_RE.test(token)) throw new Error("配对凭证格式无效。");
    if (explicitSpkiSHA256 !== undefined && !validInvitationPin(hubUrl, explicitSpkiSHA256)) throw new Error("设备接入邀请无效。");
    return joinCredentials(hubUrl, token, explicitSpkiSHA256);
  }
  if (explicitSpkiSHA256 !== undefined) throw new Error("配对凭证格式无效。");
  if (rawInput.trimStart().startsWith("KULO-JOIN/")) {
    const parsed = parseStandaloneDeviceInvitation(rawInput.trim());
    if (!parsed) throw new Error("设备接入邀请无效。");
    return parsed;
  }
  const extracted = extractDeviceJoinMatches(rawInput);
  if (extracted.length > 0) {
    const first = extracted[0]!;
    if (extracted.some((item) => item.hubUrl !== first.hubUrl || item.inviteToken !== first.inviteToken || item.spkiSHA256 !== first.spkiSHA256)) throw new Error("检测到多组不同的设备配对命令，请只粘贴单次生成的接入命令。");
    return joinCredentials(first.hubUrl, first.inviteToken, first.spkiSHA256);
  }
  const parts = rawInput.trim().split(/\s+/);
  if (parts.length === 2 || parts.length === 3) {
    const hubUrl = normalizeCandidateHubOrigin(parts[0]!), token = unquoteShellArg(parts[1]!).value.trim();
    const pin = parts[2] === undefined ? undefined : unquoteShellArg(parts[2]).value;
    if (hubUrl && INVITE_TOKEN_RE.test(token) && (pin === undefined || validInvitationPin(hubUrl, pin))) return joinCredentials(hubUrl, token, pin);
  }
  throw new Error("未能识别有效的设备接入命令，请粘贴主机生成的接入命令或给 Agent 的指令。");
}

// --- Mobile Pairing & Presence ---

export type MobileConnectionCandidate = PeerConnectionEndpoint;
export interface MobileConnectionMetadata { hubId?: string; hubName: string; supportsPresence?: boolean; capabilities?: string[]; spkiSHA256: string; candidates: MobileConnectionCandidate[]; cloudP2PPolicy?: CloudP2pPolicy }
export interface MobileInvitationOptions { readonly targetPlatform?: MobileDevicePlatform; readonly deviceNameHint?: string; readonly companionDeviceId?: string }
export interface MobileInvitationData extends MobileInvitationOptions {
  kind: "kulo.mobile.invite"; version: 1 | 2; hubId: string; hubName: string; invitationId: string; invitationToken: string;
  deviceId: string; expiresAt: number; spkiSHA256: string; candidates: MobileConnectionCandidate[]; p2pPairing?: MobileP2pPairing | CompactMobileP2pPairing;
}
export interface MobileInvitation extends MobileInvitationOptions { id: string; deviceId: string; expiresAt: number; qrValue: string; invitation?: MobileInvitationData }
export interface MobilePairingRequest { invitationId: string; invitationToken: string; attemptId: string; installationId: string; deviceName: string; companionDeviceId?: string; info: DeviceSystemInfo }
export interface MobileClusterHubInfo { nodeId: string; name: string; role: "primary" | "standby"; priority: number; spkiSHA256: string; candidates: MobileConnectionCandidate[] }
export interface MobilePublicProfile extends MobileInvitationOptions {
  version: 1 | 2; hubId: string; hubName: string; spkiSHA256: string; deviceId: string; name: string; candidates: MobileConnectionCandidate[]; pairedAt: number;
  endpointRevision?: number; cluster?: { epoch: number; primaryNodeId: string; preferredPrimaryNodeId: string }; clusterHubs?: MobileClusterHubInfo[]; cloudP2PPolicy?: CloudP2pPolicy;
}
export interface MobilePairingProfile extends MobilePublicProfile { clientToken: string; envToken: string }
const watchInfo = z.strictObject({ model: displayInfo.optional(), release: displayInfo.optional() });
export type WatchDeviceInfo = z.infer<typeof watchInfo>;
export interface MobileWatchLinkState {
  watchDeviceId: string; reachable: boolean; paired?: boolean; appInstalled?: boolean; updatedAt?: number;
  relayActive?: boolean; deviceInfo?: WatchDeviceInfo;
}
export interface MobilePresenceReport {
  deviceInfo?: WatchDeviceInfo;
  presence?: "foreground" | "background"; visibleTopicId?: string | null; transportRoute?: ConnectionRoute; detachedDirect?: boolean;
  companionLink?: { phoneReachable: boolean }; watchLinkState?: MobileWatchLinkState; topicReadAt?: Record<string, number>;
}
export interface MobilePresenceResponse { ok: true; topicReadAt: Record<string, number> }

export const MOBILE_TOPIC_READ_LIMIT = 500;
const topicId = z.string().min(1).max(256).regex(/^[^\x00-\x20\x7f/\\]+$/u);
export const MobilePresenceReportSchema = z.strictObject({
  deviceInfo: watchInfo.optional(),
  presence: z.enum(["foreground", "background"]).optional(), visibleTopicId: topicId.nullish(), detachedDirect: z.boolean().optional(),
  transportRoute: z.custom<ConnectionRoute>(isConnectionRoute).optional(), companionLink: z.strictObject({ phoneReachable: z.boolean() }).optional(),
  watchLinkState: z.strictObject({
    watchDeviceId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/u), reachable: z.boolean(), paired: z.boolean().optional(),
    appInstalled: z.boolean().optional(), updatedAt: count.optional(), relayActive: z.boolean().optional(), deviceInfo: watchInfo.optional(),
  }).optional(),
  topicReadAt: z.record(topicId, z.number().int().positive()).refine((c) => Object.keys(c).length <= MOBILE_TOPIC_READ_LIMIT).optional(),
}).refine((r) => !(r.detachedDirect && r.companionLink?.phoneReachable)) satisfies z.ZodType<MobilePresenceReport>;
