import { createHash, timingSafeEqual } from "node:crypto";
import {
  CloudP2pPolicySchema,
  CONNECTION_ROUTE_PRIORITY,
  decodeMobileP2pPairing,
  encodeCompactMobileP2pPairing,
  filterDeviceIps,
  isConnectionRoute,
  isDeviceSystemInfo,
  isPeerConnectionEndpoint,
  isValidSpkiSha256,
  type MobileConnectionCandidate,
  type MobileConnectionMetadata,
  type MobileDevicePlatform,
  type MobileInvitationData,
  type MobileInvitationOptions,
  type MobileP2pPairing,
  type MobilePairingRequest,
  type MobilePublicProfile,
} from "@kulo/protocol";

export const MOBILE_INVITATION_TTL_MS = 10 * 60_000;
export const WATCH_INVITATION_TTL_MS = 5 * 60_000;
export const MOBILE_PAIRING_RECOVERY_TTL_MS = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_ID = /^device-[0-9a-f]{16}$/;
const NODE_ID = /^[a-zA-Z0-9_-]{1,100}$/u;
type MobileSnapshotFields = Pick<MobilePublicProfile, "endpointRevision" | "cluster" | "clusterHubs">;
export type MobileProfileMetadata = MobileConnectionMetadata & MobileSnapshotFields & { version?: 1 | 2 };

export interface StoredMobileIdentity extends Pick<MobileInvitationOptions, "targetPlatform" | "deviceNameHint"> {
  invitationId: string;
  installationHash: string;
  /** Paired platform remains authoritative when an Env later reports fresh system information. */
  readonly platform?: MobileDevicePlatform;
}

export interface StoredMobileInvitation extends MobileInvitationOptions {
  id: string;
  deviceId: string;
  tokenHash: string;
  name: string;
  expiresAt: number;
  metadata: MobileConnectionMetadata;
  p2pPairing?: MobileP2pPairing;
  binding?: {
    installationHash: string;
    attemptHash: string;
    pairedAt: number;
    recoveryExpiresAt: number;
  };
}

export class MobilePairingValidationError extends Error {
  constructor(message: string, readonly status = 400, readonly code = "mobile_invalid_request") {
    super(message);
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MobilePairingValidationError("手机连接请求格式无效。");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, maxLength: number, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength || /[\x00-\x1f\x7f]/.test(value)) {
    throw new MobilePairingValidationError(`${label}无效。`);
  }
  return value.trim();
}

function uuid(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new MobilePairingValidationError(`${label}须为随机 UUID。`);
  return value.toLowerCase();
}

export function mobileSecretHash(kind: "invitation" | "installation" | "attempt", value: string): string {
  return createHash("sha256").update(`kulo.mobile.${kind}\0`).update(value).digest("hex");
}

export function sameMobileHash(actual: string, expected: string): boolean {
  const left = Buffer.from(actual), right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function parseMobileCandidates(value: unknown, source?: "hub-snapshot", allowEmpty = false): MobileConnectionCandidate[] {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || (source !== "hub-snapshot" && value.length > 32)) {
    throw new MobilePairingValidationError("请提供有效的主脑连接入口。", 400, "mobile_invalid_metadata");
  }
  const candidates: MobileConnectionCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const { route, origin, tlsPinned, relayNodeId, relayNodeName, priority } = object(raw);
    if (!isConnectionRoute(route)) {
      throw new MobilePairingValidationError("主脑连接类型无效。", 400, "mobile_invalid_metadata");
    }
    if (tlsPinned !== undefined && typeof tlsPinned !== "boolean") {
      throw new MobilePairingValidationError("连接入口的证书固定配置无效。", 400, "mobile_invalid_metadata");
    }
    if (relayNodeId !== undefined && (typeof relayNodeId !== "string" || !NODE_ID.test(relayNodeId))) {
      throw new MobilePairingValidationError("中继节点标识无效。", 400, "mobile_invalid_metadata");
    }
    if (relayNodeName !== undefined && (typeof relayNodeName !== "string" || !relayNodeName.trim() || relayNodeName.length > 100 ||
        /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(relayNodeName))) {
      throw new MobilePairingValidationError("中继节点名称无效。", 400, "mobile_invalid_metadata");
    }
    if (priority !== undefined && (typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0)) {
      throw new MobilePairingValidationError("连接优先级无效。", 400, "mobile_invalid_metadata");
    }
    let url: URL;
    try { url = new URL(text(origin, 2048, "主脑地址")); }
    catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof MobilePairingValidationError)) throw error;
      throw new MobilePairingValidationError("主脑地址无效。", 400, "mobile_invalid_metadata");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/" || url.port === "0") {
      throw new MobilePairingValidationError("手机连接入口必须是没有凭证和路径的 HTTPS 地址。", 400, "mobile_invalid_metadata");
    }
    const key = `${route}\0${url.origin}\0${relayNodeId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({
      route, origin: url.origin,
      ...(tlsPinned !== undefined ? { tlsPinned } : {}),
      ...(relayNodeId !== undefined ? { relayNodeId } : {}),
      ...(relayNodeName !== undefined ? { relayNodeName } : {}),
      ...(priority !== undefined ? { priority } : {}),
    });
  }
  return candidates;
}

function parseSnapshotFields(input: Record<string, unknown>): MobileSnapshotFields & { version?: 2 } {
  if (input.endpointRevision === undefined && input.cluster === undefined && input.clusterHubs === undefined) return {};
  const invalid = () => new MobilePairingValidationError("主脑集群连接快照无效。", 400, "mobile_invalid_metadata");
  const { endpointRevision, clusterHubs } = input;
  const { epoch, primaryNodeId, preferredPrimaryNodeId } = object(input.cluster);
  const nodeId = (id: unknown): id is string => typeof id === "string" && NODE_ID.test(id);
  if (input.version !== 2 || typeof endpointRevision !== "number" || !Number.isSafeInteger(endpointRevision) || endpointRevision < 0 ||
      typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1 ||
      !nodeId(primaryNodeId) || !nodeId(preferredPrimaryNodeId) || !Array.isArray(clusterHubs)) throw invalid();
  return { version: 2, endpointRevision, cluster: { epoch, primaryNodeId, preferredPrimaryNodeId },
    clusterHubs: clusterHubs.map(value => {
      const hub = object(value);
      const { role, priority, spkiSHA256, candidates } = hub;
      if (!nodeId(hub.nodeId) || (role !== "primary" && role !== "standby") ||
          typeof priority !== "number" || !Number.isSafeInteger(priority) || priority < 0 || !isValidSpkiSha256(spkiSHA256) ||
          !Array.isArray(candidates) || !candidates.every(isPeerConnectionEndpoint)) throw invalid();
      return { nodeId: hub.nodeId, name: text(hub.name, 256, "节点名称"), role, priority, spkiSHA256,
        candidates: parseMobileCandidates(candidates, "hub-snapshot", true) };
    }),
  };
}

export function parseMobileMetadata(value: unknown, source?: "hub-snapshot", allowEmptyCandidates = false): MobileProfileMetadata {
  const input = object(value);
  const hubName = text(input.hubName, 256, "主脑名称");
  if (!isValidSpkiSha256(input.spkiSHA256)) {
    throw new MobilePairingValidationError("主脑身份指纹须为小写 SHA-256。", 400, "mobile_invalid_metadata");
  }
  const snapshot = source === "hub-snapshot" ? parseSnapshotFields(input) : {};
  const policy = input.cloudP2PPolicy === undefined ? undefined : CloudP2pPolicySchema.safeParse(input.cloudP2PPolicy);
  if (policy && !policy.success) {
    throw new MobilePairingValidationError("P2P 远程直连策略无效。", 400, "mobile_invalid_metadata");
  }
  return {
    ...(input.hubId !== undefined ? { hubId: text(input.hubId, 256, "主脑标识") } : {}),
    hubName, spkiSHA256: input.spkiSHA256, candidates: parseMobileCandidates(input.candidates, source, allowEmptyCandidates || !!snapshot.cluster),
    ...(policy?.success ? { cloudP2PPolicy: policy.data } : {}),
    ...snapshot,
  };
}

export function buildMobileProfile(
  hubId: string, device: { id: string; name: string; pairedAt?: number; mobile?: StoredMobileIdentity; companionDeviceId?: string },
  metadata: MobileProfileMetadata,
): MobilePublicProfile {
  return {
    version: metadata.version ?? 1, hubId, hubName: metadata.hubName, spkiSHA256: metadata.spkiSHA256,
    deviceId: device.id, name: device.name, pairedAt: device.pairedAt!, candidates: metadata.candidates.map(c => ({ ...c })),
    ...(metadata.endpointRevision !== undefined && { endpointRevision: metadata.endpointRevision }),
    ...(metadata.cluster && { cluster: { ...metadata.cluster } }),
    ...(metadata.clusterHubs && { clusterHubs: structuredClone(metadata.clusterHubs) }),
    ...(metadata.cloudP2PPolicy && { cloudP2PPolicy: { ...metadata.cloudP2PPolicy } }),
    ...(device.mobile?.targetPlatform && { targetPlatform: device.mobile.targetPlatform }),
    ...(device.mobile?.deviceNameHint && { deviceNameHint: device.mobile.deviceNameHint }),
    ...(device.companionDeviceId && { companionDeviceId: device.companionDeviceId }),
  };
}

function isMobilePlatform(value: unknown): value is MobileDevicePlatform {
  return value === "watchos" || value === "ios" || value === "android";
}

function invitationOptions(input: Record<string, unknown>): MobileInvitationOptions {
  const { targetPlatform, companionDeviceId } = input;
  if (targetPlatform !== undefined && !isMobilePlatform(targetPlatform)) {
    throw new MobilePairingValidationError("邀请的目标平台无效。");
  }
  if (companionDeviceId !== undefined && (targetPlatform !== "watchos" || typeof companionDeviceId !== "string" || !NODE_ID.test(companionDeviceId))) {
    throw new MobilePairingValidationError("邀请的伴侣设备无效。");
  }
  return {
    ...(targetPlatform !== undefined && { targetPlatform }),
    ...(input.deviceNameHint !== undefined && { deviceNameHint: text(input.deviceNameHint, 100, "设备名称") }),
    ...(companionDeviceId !== undefined && { companionDeviceId }),
  };
}

export function parseMobileInvitationInput(value: unknown, source?: "hub-snapshot") {
  const input = object(value);
  const options = invitationOptions(input);
  const { hubId, hubName, spkiSHA256, candidates, p2pPairing: rawP2p } = input;
  let p2pPairing: MobileP2pPairing | undefined;
  if (rawP2p !== undefined) {
    p2pPairing = decodeMobileP2pPairing(rawP2p);
    if (!p2pPairing) throw new MobilePairingValidationError("P2P 配对信息无效。", 400, "mobile_invalid_metadata");
  }
  return {
    name: input.name === undefined ? "新手机" : text(input.name, 100, "设备名称"),
    options, metadata: parseMobileMetadata({ hubId, hubName, spkiSHA256, candidates }, source, !!p2pPairing),
    ...(p2pPairing ? { p2pPairing } : {}),
  };
}

export function parseMobilePairingRequest(value: unknown): MobilePairingRequest {
  const input = object(value);
  if (typeof input.invitationToken !== "string" || !TOKEN.test(input.invitationToken)) {
    throw new MobilePairingValidationError("手机配对凭证无效。", 401, "mobile_invitation_invalid");
  }
  if (!isDeviceSystemInfo(input.info)) throw new MobilePairingValidationError("手机设备信息无效。");
  if (input.companionDeviceId !== undefined && (typeof input.companionDeviceId !== "string" || !NODE_ID.test(input.companionDeviceId))) {
    throw new MobilePairingValidationError("配对的伴侣设备无效。");
  }
  return {
    invitationId: uuid(input.invitationId, "邀请标识"), invitationToken: input.invitationToken,
    attemptId: uuid(input.attemptId, "配对尝试标识"), installationId: uuid(input.installationId, "安装身份"),
    deviceName: text(input.deviceName, 100, "设备名称"),
    ...(input.companionDeviceId !== undefined && { companionDeviceId: input.companionDeviceId }),
    info: {
      hostname: input.info.hostname, platform: input.info.platform, arch: input.info.arch,
      release: input.info.release, cpu: input.info.cpu, memoryBytes: input.info.memoryBytes,
      ips: filterDeviceIps(input.info.ips),
      ...(input.info.model ? { model: input.info.model } : {}),
    },
  };
}

const QR_BUDGET_BYTES = 2100;

function invitationUri(value: MobileInvitationData): string {
  return `kulo://pair?data=${Buffer.from(JSON.stringify(value)).toString("base64url")}`;
}

function truncateInvitationName(name: string): string {
  let result = "", bytes = 0;
  for (const char of name) {
    bytes += Buffer.byteLength(char);
    if (bytes > 64) break;
    result += char;
  }
  return result;
}

export function buildInvitationPayloadWithQrBudget(value: MobileInvitationData): MobileInvitationData {
  const normalizedP2p = value.p2pPairing ? decodeMobileP2pPairing(value.p2pPairing, value.expiresAt) : undefined;
  const baseValue: MobileInvitationData = normalizedP2p
    ? { ...value, p2pPairing: encodeCompactMobileP2pPairing(normalizedP2p) }
    : value;
  if (Buffer.byteLength(invitationUri(baseValue)) <= QR_BUDGET_BYTES) return baseValue;
  const payload = { ...baseValue, candidates: baseValue.candidates.map(({ relayNodeName, ...rest }) => rest) };
  const fits = (items: MobileConnectionCandidate[]) =>
    Buffer.byteLength(invitationUri({ ...payload, candidates: items })) <= QR_BUDGET_BYTES;
  if (fits(payload.candidates)) return payload;
  payload.hubName = truncateInvitationName(payload.hubName);
  if (fits(payload.candidates)) return payload;

  const seen = new Set<string>();
  const candidates: MobileConnectionCandidate[] = [];
  for (const { route, origin, tlsPinned, relayNodeId, priority } of payload.candidates) {
    const key = `${route}\0${origin}`;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ route, origin, ...(tlsPinned !== undefined && { tlsPinned }), ...(relayNodeId && { relayNodeId }),
      ...(priority !== undefined && priority !== 100 && { priority }) });
  }
  const compare = (a: MobileConnectionCandidate, b: MobileConnectionCandidate) =>
    CONNECTION_ROUTE_PRIORITY[a.route] - CONNECTION_ROUTE_PRIORITY[b.route] ||
    (a.priority ?? 0) - (b.priority ?? 0) || Number(a.origin.includes("[")) - Number(b.origin.includes("["));
  candidates.sort(compare);
  if (fits(candidates)) return { ...payload, candidates };

  const external = candidates.find(c => (c.route === "public" || c.route === "relay") && fits([c]))?.route;
  const routes = [...new Set([...(external ? [external] : []), "lan", "public", "p2p", "relay", "tailscale"])];
  const groups = routes
    .map(route => candidates.filter(c => c.route === route)).filter(group => group.length);
  let kept = groups.map(group => group[0]!);
  if (!fits(kept)) {
    // Reserve the cheapest representative of each route before spending space on alternatives.
    kept = [];
    for (const group of groups) {
      const smallest = group.reduce((a, b) => Buffer.byteLength(JSON.stringify(a)) <= Buffer.byteLength(JSON.stringify(b)) ? a : b);
      if (fits([...kept, smallest])) kept.push(smallest);
    }
  }
  // Prefer reaching another relay node before adding a second address for an existing relay.
  const relays = new Set(kept.map(c => c.relayNodeId).filter(Boolean));
  const alternatives = candidates.filter(c => !kept.includes(c));
  const secondary: MobileConnectionCandidate[] = [];
  const first = alternatives.filter(c => {
    if (!c.relayNodeId) return true;
    if (relays.has(c.relayNodeId)) { secondary.push(c); return false; }
    relays.add(c.relayNodeId);
    return true;
  });
  for (const candidate of [...first, ...secondary]) {
    if (fits([...kept, candidate])) kept.push(candidate);
  }
  if (!kept.length && (!payload.p2pPairing || !fits([]))) {
    throw new MobilePairingValidationError("连接入口过多，无法生成可扫描的手机邀请。", 400, "mobile_invitation_too_large");
  }
  return { ...payload, candidates: kept.sort(compare) };
}

export function encodeMobileInvitation(value: MobileInvitationData): string {
  return invitationUri(buildInvitationPayloadWithQrBudget(value));
}

export function isStoredMobileInvitation(value: unknown): value is StoredMobileInvitation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as StoredMobileInvitation;
  if (typeof row.id !== "string" || !UUID.test(row.id) || row.id !== row.id.toLowerCase() ||
      typeof row.deviceId !== "string" || !DEVICE_ID.test(row.deviceId) ||
      typeof row.tokenHash !== "string" || !SHA256.test(row.tokenHash) ||
      !Number.isSafeInteger(row.expiresAt) || row.expiresAt < 0) return false;
  try {
    text(row.name, 100, "设备名称");
    invitationOptions(object(row));
    const hasP2p = row.p2pPairing !== undefined;
    if (hasP2p && !decodeMobileP2pPairing(row.p2pPairing, row.expiresAt)) return false;
    parseMobileMetadata(row.metadata, "hub-snapshot", hasP2p);
  } catch (error) {
    if (error instanceof MobilePairingValidationError) return false;
    throw error;
  }
  const binding = row.binding;
  return binding === undefined || !!binding && typeof binding === "object" && !Array.isArray(binding) &&
    SHA256.test(binding.installationHash) && SHA256.test(binding.attemptHash) &&
    Number.isSafeInteger(binding.pairedAt) && binding.pairedAt >= 0 &&
    Number.isSafeInteger(binding.recoveryExpiresAt) && binding.recoveryExpiresAt > binding.pairedAt;
}

export function isStoredMobileIdentity(value: unknown): value is StoredMobileIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as StoredMobileIdentity;
  return typeof row.invitationId === "string" && UUID.test(row.invitationId) &&
    row.invitationId === row.invitationId.toLowerCase() && typeof row.installationHash === "string" && SHA256.test(row.installationHash) &&
    (row.platform === undefined || isMobilePlatform(row.platform)) &&
    (row.targetPlatform === undefined || row.targetPlatform === row.platform) &&
    (row.deviceNameHint === undefined || typeof row.deviceNameHint === "string" && row.deviceNameHint.length <= 100 && !!row.deviceNameHint.trim() && !/[\x00-\x1f\x7f]/.test(row.deviceNameHint));
}
