import { isValidSpkiSha256, type NodePublicAccessConfig, type PeerConnectionEndpoint, type PublicAccessRuntimeStatus } from "./public-address.js";
import { SENSITIVE_TEXT_REDACTION } from "./sensitive-text.js";

export interface DeviceSystemInfo {
  hostname: string;
  platform: string;
  arch: string;
  release: string;
  cpu: string;
  memoryBytes: number;
  ips: string[];
  model?: string;
}

export function isDeviceSystemInfo(value: unknown): value is DeviceSystemInfo {
  if (!value || typeof value !== "object") return false;
  const info = value as DeviceSystemInfo;
  return (["hostname", "platform", "arch", "release", "cpu"] as const).every((key) =>
    typeof info[key] === "string" && info[key].length <= 256 && !/[\x00-\x1f]/.test(info[key])) &&
    (info.model === undefined || (typeof info.model === "string" && info.model.length <= 256 && !/[\x00-\x1f]/.test(info.model))) &&
    Number.isSafeInteger(info.memoryBytes) && info.memoryBytes >= 0 && Array.isArray(info.ips) && info.ips.length <= 128 &&
    info.ips.every((ip) => typeof ip === "string" && ip.length <= 100 && !/[\x00-\x20]/.test(ip));
}

export type MobileDevicePlatform = "android" | "ios" | "watchos";
export type DeviceClientKind = "computer" | MobileDevicePlatform;
export type DeviceConnectionMode = "direct-lan" | "direct-public" | "direct-relay" | "companion-relay";

export function isIosPlatform(platform?: string): boolean {
  return platform?.trim().toLowerCase() === "ios";
}

export function isWatchOsPlatform(platform?: string): boolean {
  return platform?.trim().toLowerCase() === "watchos";
}

export function resolveMobileDeviceKind(platform?: string): MobileDevicePlatform {
  if (isWatchOsPlatform(platform)) return "watchos";
  return isIosPlatform(platform) ? "ios" : "android";
}

export function mobileDeviceLabel(platform?: string): string {
  if (isWatchOsPlatform(platform)) return "Apple Watch";
  return isIosPlatform(platform) ? "iOS 设备" : "Android 手机";
}

export function hasAndroidNativeCapability(
  descriptor: { executionKind?: string; platform?: string; capabilities?: readonly string[] } | undefined,
): boolean {
  if (!descriptor || descriptor.executionKind !== "native-device") return false;
  if (resolveMobileDeviceKind(descriptor.platform) !== "android") return false;
  const caps = descriptor.capabilities ?? [];
  return caps.includes("android-native-v1") || caps.includes("android-device");
}

export function canTargetEnvForExecution(
  descriptor: { executionKind?: string; platform?: string; capabilities?: readonly string[] } | undefined,
): boolean {
  if (!descriptor || isWatchOsPlatform(descriptor.platform)) return false;
  if (descriptor.executionKind !== "native-device") return true;
  return hasAndroidNativeCapability(descriptor);
}

export interface InterconnectedDevice {
  id: string;
  name: string;
  kind: "local" | "reverse-ws" | "ssh";
  /** Semantic client category for UI icons and routing; omitted by older hubs. */
  deviceKind?: DeviceClientKind;
  readonly companionDeviceId?: string;
  readonly connectionMode?: DeviceConnectionMode;
  status: "pending" | "online" | "offline";
  rootDir: string;
  info?: DeviceSystemInfo;
  lastSeenAt?: number;
  error?: string;
  sshConnectionId?: string;
  clusterRole?: import("./cluster.js").ClusterRole;
  isPreferredPrimary?: boolean;
  warmStandbyCapable?: boolean;
  syncStatus?: import("./cluster.js").ClusterSyncStatus;
  publicAccess?: NodePublicAccessConfig;
  publicAccessStatus?: PublicAccessRuntimeStatus;
  publicRelayCapable?: boolean;
}

export type DeviceSshOnboardingStage =
  | "probing"
  | "installing-node"
  | "opening-tunnel"
  | "downloading-peer"
  | "installing-deps"
  | "pairing";

export type DeviceSshJobStatus = "running" | "cancelling" | "succeeded" | "failed" | "cancelled";

export interface DeviceSshOnboardingStatus {
  connectionId: string;
  stage: DeviceSshOnboardingStage;
  startedAt: number;
  updatedAt: number;
  deviceId?: string;
  jobId?: string;
}

export interface DeviceSshJobCreateRequest extends DeviceSshAddRequest {
  /** Optional client-generated idempotency key (1–128 chars, `[a-zA-Z0-9_-]`). */
  commandId?: string;
}

export interface DeviceSshOnboardingJob {
  jobId: string;
  connectionId: string;
  name?: string;
  rootDir?: string;
  status: DeviceSshJobStatus;
  stage: DeviceSshOnboardingStage;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  deviceId?: string;
  /** Populated once `status === "succeeded"`. */
  device?: InterconnectedDevice;
  /** Redacted failure/cancellation summary when `status === "failed" | "cancelled"`. */
  error?: string;
  errorCode?: string;
}

export interface DiscoverableRelayCandidate {
  deviceId: string;
  name: string;
  detectedPublicIps: string[];
  sshHost?: string;
  defaultPort: number;
}

export interface DeviceInterconnectionView {
  enabled: boolean;
  role: "hub" | "joined";
  hubId: string;
  hubName: string;
  currentDeviceId: string;
  currentDeviceKnown?: boolean;
  canSwitchRole?: boolean;
  canManageHub?: boolean;
  canManageStandby?: boolean;
  canManagePublicAccess?: boolean;
  discoverableRelays?: DiscoverableRelayCandidate[];
  sshSupported?: boolean;
  primaryNodeId?: string;
  preferredPrimaryNodeId?: string;
  clusterEpoch?: number;
  hubError?: string;
  hubUrls: string[];
  devices: InterconnectedDevice[];
  sshOnboarding?: DeviceSshOnboardingStatus[];
  failoverOffer?: import("./cluster.js").ClusterFailoverOffer;
  failbackOffer?: import("./cluster.js").ClusterFailbackOffer;
}

/** A local role switch survives the change of the process's HTTP listener. */
export interface DeviceRoleTransition {
  id: string;
  targetRole: "hub" | "joined";
  status: "switching" | "ready" | "failed";
  error?: string;
  code?: string;
}

export interface ParsedDeviceJoinInput {
  hubUrl: string;
  inviteToken: string;
  spkiSHA256?: string;
}

export interface DeviceChatInvitation extends ParsedDeviceJoinInput {
  hubId?: string;
  hubName?: string;
}

export interface DeviceJoinMatch extends ParsedDeviceJoinInput {
  tokenStart: number;
  tokenEnd: number;
}

const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{24,200}$/;
const HUB_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

function isSafeHubName(name: unknown, inviteToken: string): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 100 && name === name.trim() &&
    !name.includes(inviteToken) && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name);
}

function normalizeCandidateHubOrigin(raw: string): string | null {
  try {
    if (typeof raw !== "string" || raw.length > 2048 || /[\p{Cc}\p{Bidi_Control}]/u.test(raw)) return null;
    const url = new URL(raw.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.port === "0") {
      return null;
    }
    if (url.pathname !== "/" && url.pathname !== "") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The chat invitation is plain text. Only the Hub origin is a link, and the quoted name has an explicit end. */
export function formatDeviceChatInvitation(input: ParsedDeviceJoinInput & Required<Pick<DeviceChatInvitation, "hubId" | "hubName">>): string {
  const hubUrl = normalizeCandidateHubOrigin(input.hubUrl);
  if (!hubUrl || typeof input.inviteToken !== "string" || !INVITE_TOKEN_RE.test(input.inviteToken) ||
    typeof input.hubId !== "string" || !HUB_ID_RE.test(input.hubId) ||
    hubUrl.includes(input.inviteToken) || input.hubId.includes(input.inviteToken) ||
    (input.spkiSHA256 !== undefined && !validInvitationPin(hubUrl, input.spkiSHA256))) {
    throw new Error("设备接入邀请无效。");
  }
  const hostname = new URL(hubUrl).hostname;
  const name = isSafeHubName(input.hubName, input.inviteToken) ? input.hubName : hostname.length <= 100 ? hostname : "Kulo";
  const pinned = input.spkiSHA256 !== undefined;
  return `KULO-JOIN/${pinned ? 2 : 1} ${hubUrl} ${input.inviteToken} ${input.hubId}${pinned ? " " + input.spkiSHA256 : ""} ${JSON.stringify(name)}`;
}

function validInvitationPin(hubUrl: string | null, pin: unknown): pin is string {
  return Boolean(hubUrl?.startsWith("https://")) && isValidSpkiSha256(pin);
}

// This program runs before Kulo or its npm dependencies exist on the joining machine.
// Keep its string literals single-quoted for Windows PowerShell's native argument passing.
const PINNED_PEER_BOOTSTRAP = String.raw`
const fs = require('node:fs'), path = require('node:path'), https = require('node:https');
const crypto = require('node:crypto'), { once } = require('node:events'), { pipeline } = require('node:stream/promises');
async function install() {
  const [hubArg, pinArg] = process.argv.slice(1);
  const hub = hubArg || process.env.KULO_PEER_HUB_URL, pin = pinArg || process.env.KULO_PEER_SPKI;
  const invite = hubArg ? fs.readFileSync(0, 'utf8').trim() : process.env.KULO_PEER_INVITE;
  delete process.env.KULO_PEER_INVITE;
  const url = new URL(hub);
  if (url.protocol !== 'https:' || url.origin !== hub || !/^[a-f0-9]{64}$/.test(pin) || !/^[A-Za-z0-9_-]{24,200}$/.test(invite || '')) throw new Error('Invalid pinned invitation.');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('Kulo requires Node.js 22.19 or newer.');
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
      const agent = new https.Agent({ keepAlive: false });
      agent.createConnection = () => socket;
      const response = await new Promise((resolve, reject) => https.get(new URL(resource, url), { agent, signal }, resolve).once('error', reject));
      if (response.statusCode !== 200) throw new Error('Download failed: HTTP ' + response.statusCode);
      await pipeline(response, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
      if (!response.complete || !fs.statSync(file).size) throw new Error('Incomplete download.');
    } finally { socket.destroy(); }
  }
  function run(args, env = process.env) {
    const child = require('node:child_process').spawnSync(process.execPath, args, { stdio: 'inherit', env });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error('Kulo installation failed.');
  }
  const runtime = path.join(require('node:os').homedir(), '.kulo', 'runtime');
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(runtime, '.install-'));
  try {
    const bundle = path.join(stage, 'peer.mjs'), installer = path.join(stage, 'install.sh');
    await download('/api/connect/peer.mjs', bundle);
    await download('/api/connect/install.sh', installer);
    const deps = /^KULO_DEPS_JS=\$\(cat <<'KULO_DEPS_EOF'\n([\s\S]+?)\nKULO_DEPS_EOF\n\)$/m.exec(fs.readFileSync(installer, 'utf8'));
    if (!deps) throw new Error('Unrecognized Kulo dependency installer.');
    run(['-e', deps[1], runtime]);
    const entry = path.join(runtime, 'peer.mjs');
    fs.renameSync(bundle, entry);
    run([entry, 'install', '--hub', hub, '--spki', pin], { ...process.env, KULO_PEER_INVITE: invite });
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}
install().catch(error => { console.error(error.message); process.exitCode = 1; });
`.trim().split("\n").map((line) => line.trim()).join(" ");

export function formatDeviceInstallerInstructions(
  { hubUrl, inviteToken, spkiSHA256 }: ParsedDeviceJoinInput,
): Pick<DeviceInvitation, "command" | "windowsCommand" | "agentInstructions"> {
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  const ps = (text: string) => `'${text.replaceAll("'", "''")}'`;
  let command: string, windowsCommand: string;
  if (spkiSHA256 === undefined) {
    command = `curl -fsSL ${quote(`${hubUrl}/connect/install.sh`)} | sh -s -- ${quote(hubUrl)} ${quote(inviteToken)}`;
    windowsCommand = `& ([scriptblock]::Create((Invoke-WebRequest -UseBasicParsing ${ps(`${hubUrl}/connect/install.ps1`)}).Content)) ${ps(hubUrl)} ${ps(inviteToken)}`;
  } else {
    const origin = normalizeCandidateHubOrigin(hubUrl);
    if (!origin || !validInvitationPin(origin, spkiSHA256) || typeof inviteToken !== "string" ||
      !INVITE_TOKEN_RE.test(inviteToken) || origin.includes(inviteToken)) {
      throw new Error("设备接入邀请无效。");
    }
    hubUrl = origin;
    command = `KULO_PEER_HUB_URL=${quote(hubUrl)} KULO_PEER_SPKI=${quote(spkiSHA256)} KULO_PEER_INVITE=${quote(inviteToken)} node -e ${quote(PINNED_PEER_BOOTSTRAP)}`;
    windowsCommand = `& { $KULO_PEER_HUB_URL=${ps(hubUrl)}; $KULO_PEER_SPKI=${ps(spkiSHA256)}; $KULO_PEER_INVITE=${ps(inviteToken)}; $KULO_PEER_INVITE | node -e ${ps(PINNED_PEER_BOOTSTRAP)} -- $KULO_PEER_HUB_URL $KULO_PEER_SPKI }`;
  }
  const agentInstructions = `请将这台设备接入现有 Kulo 主脑 ${hubUrl}。确保 Node.js 22.19 或更新版本和 npm 可用，按系统运行下面的接入命令，验证设备在线，并打开安装程序输出的本机 Kulo 地址，确认能看到主脑的对话和任务。以后运行安装生成的 kulo 命令，默认连接这个主脑。\n\nmacOS / Linux：\n${command}\n\nWindows PowerShell：\n${windowsCommand}\n\n配对命令在十分钟内有效且只能使用一次。`;
  return { command, windowsCommand, agentInstructions };
}

function unquoteShellArg(raw: string): { value: string; innerOffset: number; innerLength: number } {
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return {
      value: raw.slice(1, -1).replaceAll("'\\''", "'").replaceAll("''", "'"),
      innerOffset: 1,
      innerLength: raw.length - 2,
    };
  }
  if (raw.length >= 2 && raw.startsWith("\"") && raw.endsWith("\"")) {
    return {
      value: raw.slice(1, -1),
      innerOffset: 1,
      innerLength: raw.length - 2,
    };
  }
  return { value: raw, innerOffset: 0, innerLength: raw.length };
}

// A copied credential still needs to be hidden if its invitation's address or version was edited.
type InvitationTokenMatch = Omit<DeviceJoinMatch, "hubUrl"> & { hubUrl: string | null };

const DEVICE_COMMAND_MARKER = /KULO-JOIN\/|\/connect\/install\.|peer\.mjs|KULO_PEER_INVITE\s*=/u;

/** Cheap prefilter for stored JSON as well as decoded text, before traversing chat history records. */
export function mayContainDeviceInvitation(text: string): boolean {
  return typeof text === "string" && (DEVICE_COMMAND_MARKER.test(text) ||
    /https?:\/\/\S{1,2048}(?:[ \t]|\\t)+(?:\\?['"])?[A-Za-z0-9_-]{24}/iu.test(text));
}

function scanDeviceInvitationTokens(text: string, includeBarePairs = false): InvitationTokenMatch[] {
  if (typeof text !== "string") return [];
  const scanCommands = DEVICE_COMMAND_MARKER.test(text);
  const scanBarePairs = includeBarePairs && /^[\t ]*https?:\/\//imu.test(text);
  if (!scanCommands && !scanBarePairs) return [];
  const matches: InvitationTokenMatch[] = [];
  const seen = new Set<number>();
  const chatPattern = /KULO-JOIN\/(?<version>\d+)[ \t]+(?<url>\S+)[ \t]+(?<token>[A-Za-z0-9_-]{24,200})(?![A-Za-z0-9_-])(?=(?:[ \t]+[A-Za-z0-9_-]{1,100}[ \t]+(?<pin>\S+))?)/dgu;
  const barePairPattern = /^[\t ]*(?<url>https?:\/\/\S+)[\t ]+(?<token>['"]?[A-Za-z0-9_-]{24,200}['"]?)(?:[\t ]+(?<pin>['"]?[a-f0-9]{64}['"]?))?(?=[\t ]*\r?$)/dgimu;
  const arg = `(?:'(?:''|'\\\\''|[^'\\r\\n])*'|"(?:[^"\\\\\\r\\n])*"|[^\\s'"\\r\\n]+)`;
  const url = `(?<url>${arg})`, token = `(?<token>${arg})`, pin = `(?<pin>${arg})`;
  const envToken = `(?<token>['"]?[A-Za-z0-9_-]{24,200}['"]?)`;
  const peerEntry = `(?:'[^'\\r\\n]*peer\\.mjs'|"[^"\\r\\n]*peer\\.mjs"|[^\\s'"\\r\\n]*peer\\.mjs)`;
  const pinnedCommand = new RegExp(`\\bKULO_PEER_HUB_URL=${url}[; \\t]+\\$?KULO_PEER_SPKI=${pin}[; \\t]+\\$?KULO_PEER_INVITE=${token}`, "dg");
  const patterns = scanCommands ? [
    chatPattern,
    new RegExp(`\\/connect\\/install\\.sh['"]?\\s*\\|\\s*(?:ba)?sh\\s+-s\\s+--\\s+${url}\\s+${token}`, "dg"),
    new RegExp(`\\/connect\\/install\\.ps1['"]?\\)\\.Content\\)\\)\\s+${url}\\s+${token}`, "dg"),
    new RegExp(`peer\\.mjs['"]?\\)?\\s+install\\s+--hub(?:\\s+|=)${url}\\s+(?:--spki(?:\\s+|=)(?<priorPin>${arg})\\s+)?--invite(?:\\s+|=)${token}(?:(?<pinFlag>[ \\t]+--spki\\b)(?:(?:[ \\t]+|=)${pin})?)?`, "dg"),
    pinnedCommand,
    new RegExp(`\\bKULO_PEER_INVITE=${envToken};?[ \\t]+(?:&[ \\t]+)?node(?:\\.exe)?[ \\t]+${peerEntry}[ \\t]+install[ \\t]+--hub(?:[ \\t]+|=)${url}[ \\t]+--spki(?:[ \\t]+|=)${pin}`, "dg"),
    // Even an incomplete command can contain a credential worth redacting.
    /\bKULO_PEER_INVITE\s*=\s*['"]?(?<token>[A-Za-z0-9_-]{24,200})(?![A-Za-z0-9_-])/dgu,
    /peer\.mjs['"]?\)?[ \t]+install\b[^\r\n]{0,4096}?[ \t]+--invite(?:[ \t]+|=)['"]?(?<token>[A-Za-z0-9_-]{24,200})(?![A-Za-z0-9_-])/dgu,
  ] : [];
  if (scanBarePairs) patterns.push(barePairPattern);
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const fields = match.groups!;
      const tokenInfo = unquoteShellArg(fields.token!);
      if (!INVITE_TOKEN_RE.test(tokenInfo.value)) continue;
      let hubUrl = fields.url ? normalizeCandidateHubOrigin(unquoteShellArg(fields.url).value) : null;
      const rawPin = fields.version === "1" ? undefined : fields.priorPin ?? fields.pin;
      const spkiSHA256 = rawPin ? unquoteShellArg(rawPin).value : undefined;
      const pinned = fields.version === "2" || rawPin !== undefined || fields.pinFlag !== undefined;
      const invalidVersion = fields.version === "1" ? isValidSpkiSha256(fields.pin) : fields.version !== undefined && fields.version !== "2";
      if (invalidVersion || (fields.priorPin && fields.pinFlag) ||
        (pinned && !validInvitationPin(hubUrl, spkiSHA256)) || hubUrl?.includes(tokenInfo.value)) hubUrl = null;
      if (pattern === barePairPattern && !hubUrl) continue;
      const tokenStart = match.indices!.groups!.token![0] + tokenInfo.innerOffset;
      const tokenEnd = tokenStart + tokenInfo.innerLength;
      if (!seen.has(tokenStart)) {
        seen.add(tokenStart);
        matches.push({ hubUrl, inviteToken: tokenInfo.value, ...(spkiSHA256 && { spkiSHA256 }), tokenStart, tokenEnd });
      }
    }
  }
  return matches.sort((a, b) => a.tokenStart - b.tokenStart);
}

/** Locate usable credentials inside explanations and quotes for the Hub's credential sealer. */
export function extractDeviceJoinMatches(text: string): DeviceJoinMatch[] {
  return scanDeviceInvitationTokens(text).filter((match): match is DeviceJoinMatch => match.hubUrl !== null);
}

function joinCredentials(hubUrl: string, inviteToken: string, spkiSHA256?: string): ParsedDeviceJoinInput {
  return spkiSHA256 === undefined ? { hubUrl, inviteToken } : { hubUrl, inviteToken, spkiSHA256 };
}

/** Require an entire official clipboard payload before treating a chat submission as a local action. */
export function parseStandaloneDeviceInvitation(text: string): DeviceChatInvitation | undefined {
  if (typeof text !== "string" || text.length > 32_768) return undefined;
  const content = text.replaceAll("\r\n", "\n").replace(/^\n+/u, "").trimEnd();
  if (content.startsWith("KULO-JOIN/")) {
    const fields = /^KULO-JOIN\/(1|2) (\S+) (\S+) (\S+)(?: (\S+))? (".*")$/u.exec(content);
    if (!fields) return undefined;
    const [, version, hubUrl, inviteToken, hubId, spkiSHA256, encodedName] = fields;
    if (!hubUrl || normalizeCandidateHubOrigin(hubUrl) !== hubUrl ||
      !inviteToken || !INVITE_TOKEN_RE.test(inviteToken) || !hubId || !HUB_ID_RE.test(hubId) ||
      hubUrl.includes(inviteToken) || hubId.includes(inviteToken) ||
      (version === "2" ? !validInvitationPin(hubUrl, spkiSHA256) : spkiSHA256 !== undefined)) {
      return undefined;
    }
    let hubName: unknown;
    try { hubName = JSON.parse(encodedName!); } catch { return undefined; }
    if (!isSafeHubName(hubName, inviteToken) || JSON.stringify(hubName) !== encodedName) return undefined;
    return { ...joinCredentials(hubUrl, inviteToken, spkiSHA256), hubId, hubName };
  }
  if (!content.startsWith("curl -fsSL ") && !content.startsWith("& ([scriptblock]::Create(") &&
    !content.startsWith("KULO_PEER_HUB_URL=") && !content.startsWith("& { $KULO_PEER_HUB_URL=") &&
    !content.startsWith("请将这台设备接入现有 Kulo 主脑 ")) return undefined;
  const first = extractDeviceJoinMatches(content)[0];
  if (!first) return undefined;
  const input = joinCredentials(first.hubUrl, first.inviteToken, first.spkiSHA256);
  const { command, windowsCommand, agentInstructions } = formatDeviceInstallerInstructions(input);
  if (content === command || content === windowsCommand || content === agentInstructions) return input;
  return undefined;
}

export function redactDeviceInvitationText(text: string, remember?: (tokens: readonly string[]) => void): string {
  const tokens = [...new Set(scanDeviceInvitationTokens(text, true).map((match) => match.inviteToken))].sort((a, b) => b.length - a.length);
  if (!tokens.length) return text;
  remember?.(tokens);
  // Redact bare echoes too. Tokens contain only base64url characters; bound the size of each regex.
  let result = text;
  for (let i = 0; i < tokens.length; i += 256) {
    const pattern = new RegExp(tokens.slice(i, i + 256).join("|"), "g");
    result = result.replace(pattern, SENSITIVE_TEXT_REDACTION);
  }
  return result;
}

/**
 * Parse a device connection command, `agentInstructions` block, `<hubUrl> <token>` pair,
 * or explicit credential fields. Throws a user-facing Error if ambiguous or invalid.
 */
export function parseDeviceJoinInput(rawInput: string, explicitToken?: string, explicitSpkiSHA256?: string): DeviceChatInvitation {
  if (typeof rawInput !== "string" || !rawInput.trim()) {
    throw new Error("请粘贴完整的设备接入命令或输入主机地址与配对凭证。");
  }
  if (explicitToken !== undefined && explicitToken.trim() !== "") {
    const hubUrl = normalizeCandidateHubOrigin(rawInput);
    const token = explicitToken.trim();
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
    if (extracted.some((item) => item.hubUrl !== first.hubUrl || item.inviteToken !== first.inviteToken || item.spkiSHA256 !== first.spkiSHA256)) {
      throw new Error("检测到多组不同的设备配对命令，请只粘贴单次生成的接入命令。");
    }
    return joinCredentials(first.hubUrl, first.inviteToken, first.spkiSHA256);
  }
  const parts = rawInput.trim().split(/\s+/);
  if (parts.length === 2 || parts.length === 3) {
    const hubUrl = normalizeCandidateHubOrigin(parts[0]!);
    const token = unquoteShellArg(parts[1]!).value.trim();
    const pin = parts[2] === undefined ? undefined : unquoteShellArg(parts[2]).value;
    if (hubUrl && INVITE_TOKEN_RE.test(token) && (pin === undefined || validInvitationPin(hubUrl, pin))) {
      return joinCredentials(hubUrl, token, pin);
    }
  }
  throw new Error("未能识别有效的设备接入命令，请粘贴主机生成的接入命令或给 Agent 的指令。");
}

export interface DeviceInvitation {
  id: string;
  deviceId: string;
  expiresAt: number;
  command: string;
  windowsCommand: string;
  agentInstructions: string;
  /** Pinned join instruction for a computer that already has Kulo installed. */
  joinInstruction?: string;
}

export interface DeviceSshAddRequest {
  connectionId: string;
  name?: string;
  rootDir?: string;
}

/** Stored on the joined device, readable only by its owner. Never sent in a device-list response. */
export interface DevicePeerConfig {
  version: 1;
  deviceId: string;
  name: string;
  hubUrl: string;
  hubId?: string;
  hubSpkiSHA256?: string;
  hubEndpoints?: PeerConnectionEndpoint[];
  publicAccess?: NodePublicAccessConfig;
  envToken: string;
  clientToken: string;
  rootDir: string;
  localPort?: number;
  cluster?: import("./cluster.js").ClusterTopology;
  standby?: import("./cluster.js").ClusterStandbyPeerConfig;
}
