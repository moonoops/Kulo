import { z } from "zod";
import { CLOUD_P2P_CAPABILITY, isPushBase64Url } from "./push.js";
import { isPeerConnectionEndpoint, isValidSpkiSha256, type IpFamily, type MobileConnectionCandidate, type PeerConnectionEndpoint, type PublicFirewallStatus } from "./devices.js";
import { count as nonnegativeInt } from "./zod-common.js";

// --- Cluster Failover, Topology & Standby Sync ---

export const CLUSTER_FAILOVER_CAPABILITY = "cluster-failover-v1" as const;
export const WARM_STANDBY_CAPABILITY = "warm-standby-v1" as const;
export const FAILBACK_COMMIT_PATH = "/api/cluster/sync/failback-commit";
export function failbackClaim(hubId: string, targetId: string, epoch: number, generation: number, decisionId: string) {
  return JSON.stringify([hubId, targetId, epoch, generation, decisionId]);
}
export const BUILTIN_MEMORY_SYNC_CAPABILITY = "builtin-memory-v1" as const;

export type ClusterRole = "primary" | "standby" | "peer";
export type ClusterSyncState = "synced" | "syncing" | "error" | "pending";
export interface AuthorityTuple { epoch: number; isPreferredPrimary: boolean; nodeId: string }

export function compareAuthorityTuples(l: AuthorityTuple, r: AuthorityTuple): number {
  if (l.epoch !== r.epoch) return l.epoch > r.epoch ? 1 : -1;
  if (l.isPreferredPrimary !== r.isPreferredPrimary) return l.isPreferredPrimary ? 1 : -1;
  return l.nodeId === r.nodeId ? 0 : l.nodeId > r.nodeId ? 1 : -1;
}
export const isAuthorityHigher = (candidate: AuthorityTuple, current: AuthorityTuple) => compareAuthorityTuples(candidate, current) > 0;

export interface ClusterSyncStatus {
  state: ClusterSyncState; syncedAt?: number; syncedGeneration?: number; latestGeneration?: number;
  /** The last committed replica can still take over during an incremental sync. */
  canPromote?: boolean;
  pendingUploadFiles?: number; pendingUploadBytes?: number; vaultPending?: boolean; error?: string;
}
export interface ClusterHubEndpoint {
  nodeId: string; name: string; role: "primary" | "standby"; priority: number; urls: string[];
  endpoints?: PeerConnectionEndpoint[]; spkiSHA256?: string; standbyPublicKey?: string; identityPublicKey?: string;
  mobile?: { spkiSHA256: string; candidates: MobileConnectionCandidate[] };
  online: boolean; syncState?: ClusterSyncState; lastSyncedAt?: number; syncedGeneration?: number; syncError?: string;
}
export interface ClusterTopology { version: 1; hubId: string; epoch: number; primaryNodeId: string; preferredPrimaryNodeId: string; updatedAt: number; hubs: ClusterHubEndpoint[] }
export interface ClusterNodeStatus {
  version: 1; hubId: string; nodeId: string; name: string; role: ClusterRole; active: boolean;
  epoch: number; primaryNodeId: string; preferredPrimaryNodeId: string; isPreferredPrimary: boolean;
  syncedAt?: number; syncedGeneration?: number; syncState?: ClusterSyncState;
  canPromote?: boolean; handoverInProgress?: boolean; identityPublicKey?: string;
}
export interface ClusterFailoverCandidate {
  nodeId: string; name: string; urls: string[]; syncedAt?: number; syncedGeneration?: number;
  syncState?: ClusterSyncState; reachable: boolean; isSelf: boolean; canPromote: boolean;
}
export interface ClusterFailoverOffer { offlinePrimaryNodeId: string; offlinePrimaryName: string; offlineSince: number; candidates: ClusterFailoverCandidate[] }
export interface ClusterFailbackOffer { preferredPrimaryNodeId: string; preferredPrimaryName: string; syncedAt?: number; ready: boolean }
export interface ClusterConflictBackupNotice { id: string; createdAt: number; epoch: number }
export interface ClusterLocalStatusView {
  enabled: boolean; hubId?: string; nodeId?: string; role: "primary" | "standby" | "peer" | "standalone";
  epoch: number; primaryNodeId?: string; preferredPrimaryNodeId?: string; primaryOnline: boolean; primaryName?: string;
  failoverOffer?: ClusterFailoverOffer; failbackOffer?: ClusterFailbackOffer; syncStatus?: ClusterSyncStatus; conflictBackupNotice?: ClusterConflictBackupNotice;
}
export interface ClusterClientSummary { hubId: string; epoch: number; primaryNodeId: string; preferredPrimaryNodeId: string; isPreferredPrimary: boolean; standbyCount: number }
export interface ClusterSyncAvailableNotification { epoch: number; generation: number; dbRevision: number; ledgerRevision: number; vaultRevision: number; filesRevision: number; uploadsRevision: number }
export interface ClusterHandoverDirective { hubId: string; epoch: number; newPrimaryNodeId: string; newPrimaryUrls: string[] }
export interface ClusterStandbyPeerConfig { enabled: boolean; syncToken: string; publicKey: string; identityPublicKey?: string }

const safeNonnegInt = z.number().refine((n) => Number.isSafeInteger(n) && n >= 0);
const syncStateSchema = z.enum(["synced", "syncing", "error", "pending"]);
const nodeIdStr = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const keyStr = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/);

export function isValidClusterOrigin(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 2048 || /[\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const p = new URL(raw);
    return (p.protocol === "http:" || p.protocol === "https:") && !p.username && !p.password && !p.search && !p.hash && (p.pathname === "/" || p.pathname === "") && p.port !== "0" && p.origin === raw;
  } catch { return false; }
}

const ClusterSyncStatusSchema = z.object({
  state: syncStateSchema, canPromote: z.boolean().optional(), syncedAt: safeNonnegInt.optional(), syncedGeneration: safeNonnegInt.optional(), latestGeneration: safeNonnegInt.optional(),
  pendingUploadFiles: safeNonnegInt.optional(), pendingUploadBytes: safeNonnegInt.optional(), vaultPending: z.boolean().optional(), error: z.string().max(1000).optional(),
});
const ClusterHubEndpointSchema = z.object({
  nodeId: nodeIdStr, name: z.string().max(100).refine((s) => s.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(s)),
  role: z.enum(["primary", "standby"]), priority: safeNonnegInt.refine((n) => n <= 1000),
  urls: z.array(z.custom<string>(isValidClusterOrigin)).max(64),
  endpoints: z.array(z.custom<PeerConnectionEndpoint>(isPeerConnectionEndpoint)).max(64).optional(),
  spkiSHA256: z.custom<string>(isValidSpkiSha256).optional(), online: z.boolean(),
  standbyPublicKey: keyStr.optional(), identityPublicKey: keyStr.optional(), syncState: syncStateSchema.optional(),
  lastSyncedAt: safeNonnegInt.optional(), syncedGeneration: safeNonnegInt.optional(), syncError: z.string().max(1000).optional(),
  mobile: z.object({ spkiSHA256: z.custom<string>(isValidSpkiSha256), candidates: z.array(z.custom<PeerConnectionEndpoint>((c) => isPeerConnectionEndpoint(c) && c.origin.startsWith("https://"))).max(32) }).optional(),
});
const ClusterTopologySchema = z.object({
  version: z.literal(1), hubId: nodeIdStr, epoch: safeNonnegInt.refine((n) => n >= 1),
  primaryNodeId: nodeIdStr, preferredPrimaryNodeId: nodeIdStr, updatedAt: safeNonnegInt, hubs: z.array(ClusterHubEndpointSchema).max(32),
});
const ClusterStandbyPeerConfigSchema = z.object({ enabled: z.boolean(), syncToken: z.string().min(16).max(512).regex(/^\S+$/), publicKey: keyStr, identityPublicKey: keyStr.optional() });

export const isClusterSyncStatus = (v: unknown): v is ClusterSyncStatus => ClusterSyncStatusSchema.safeParse(v).success;
export const isClusterHubEndpoint = (v: unknown): v is ClusterHubEndpoint => ClusterHubEndpointSchema.safeParse(v).success;
export const isClusterTopology = (v: unknown): v is ClusterTopology => ClusterTopologySchema.safeParse(v).success;
export const isClusterStandbyPeerConfig = (v: unknown): v is ClusterStandbyPeerConfig => ClusterStandbyPeerConfigSchema.safeParse(v).success;

// --- Cloud P2P Signaling & Pairing ---

export { CLOUD_P2P_CAPABILITY };
export const KULO_OFFICIAL_P2P_SIGNAL_ORIGIN = "https://signal.kulo.dev" as const;
export const CLOUD_P2P_SYNTHETIC_ORIGIN = "https://p2p.kulo.internal" as const;
export const CLOUD_P2P_VOUCHER_TTL_MS = 5 * 60_000, CLOUD_P2P_MAX_VOUCHER_TTL_MS = 10 * 60_000;

const utf8 = new TextEncoder(), positiveInt = z.int().positive(), sha256Hex = z.string().regex(/^[0-9a-f]{64}$/), identifier = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const base64Url = (min: number, max: number) => z.string().refine((v) => isPushBase64Url(v, min, max), "Invalid canonical Base64URL encoding");
const joinSecretText = z.string().min(16).max(256).refine((v) => !/[\x00-\x1f\x7f]/.test(v), "Invalid pairing join secret");

export const CloudP2pSignalOriginSchema = z.string().refine((v) => URL.canParse(v) && new URL(v).protocol === "https:" && new URL(v).origin === v && new URL(v).port !== "0", "Expected a canonical HTTPS signaling origin");
function isSealedSignalToken(value: string, prefix: "kps1" | "kpp1"): boolean {
  if (value.length > prefix.length + 1 + 64 + 1 + Math.ceil(4096 * 4 / 3)) return false;
  const parts = value.split(".");
  return parts.length === 3 && parts[0] === prefix && /^[A-Za-z0-9_-]{1,64}$/.test(parts[1]!) && isPushBase64Url(parts[2]!, 29, 4096);
}
export const CloudP2pSignalTokenSchema = z.string().refine((v) => isSealedSignalToken(v, "kps1"), "Invalid sealed signal token");
export const CloudP2pPairingTokenSchema = z.string().refine((v) => isSealedSignalToken(v, "kpp1"), "Invalid sealed pairing token");
export const CloudP2pRoomIdSchema = base64Url(32, 32);
export const CloudP2pRoomPublicKeySchema = base64Url(32, 32);

export const CloudP2pDeviceGrantRecordSchema = z.strictObject({ deviceHash: sha256Hex, grantGeneration: positiveInt, expiresAt: nonnegativeInt });
export type CloudP2pDeviceGrantRecord = z.infer<typeof CloudP2pDeviceGrantRecordSchema>;
export const CloudP2pConfigSchema = z.strictObject({
  version: z.literal(1), enabled: z.boolean(), roomId: CloudP2pRoomIdSchema.optional(),
  roomPublicKey: CloudP2pRoomPublicKeySchema.optional(), roomEpoch: positiveInt.default(1),
  devices: z.record(identifier, CloudP2pDeviceGrantRecordSchema).default({}), updatedAt: nonnegativeInt.optional(),
});
export type CloudP2pConfig = z.infer<typeof CloudP2pConfigSchema>;
export const DEFAULT_CLOUD_P2P_CONFIG: Readonly<CloudP2pConfig> = Object.freeze({ version: 1, enabled: true, roomEpoch: 1, devices: Object.freeze({}) });
export const CloudP2pConfigUpdateRequestSchema = z.strictObject({ enabled: z.boolean() });
export type CloudP2pConfigUpdateRequest = z.infer<typeof CloudP2pConfigUpdateRequestSchema>;
export const CloudP2pPolicySchema = z.strictObject({
  enabled: z.boolean(), signalOrigin: CloudP2pSignalOriginSchema.optional(), hubGrantReady: z.boolean(),
  roomId: CloudP2pRoomIdSchema.optional(), roomPublicKey: CloudP2pRoomPublicKeySchema.optional(), roomEpoch: positiveInt.optional(),
});
export type CloudP2pPolicy = z.infer<typeof CloudP2pPolicySchema>;
export const CloudP2pViewSchema = z.strictObject({
  enabled: z.boolean(), signalOrigin: CloudP2pSignalOriginSchema, canManageCloudP2p: z.boolean(),
  hubGrantReady: z.boolean(), vaultAvailable: z.boolean(), vaultError: z.string().optional(),
  roomId: CloudP2pRoomIdSchema.optional(), roomPublicKey: CloudP2pRoomPublicKeySchema.optional(),
  roomEpoch: positiveInt, pairedGrantCount: nonnegativeInt, connectorState: z.string().optional(),
  staleClusterEpoch: z.boolean().optional(), updatedAt: nonnegativeInt.optional(),
});
export type CloudP2pView = z.infer<typeof CloudP2pViewSchema>;

export const MobileP2pPairingSchema = z.strictObject({ sessionId: base64Url(16, 16), joinSecret: joinSecretText, expiresAt: nonnegativeInt, signalOrigin: CloudP2pSignalOriginSchema.optional() });
export type MobileP2pPairing = z.infer<typeof MobileP2pPairingSchema>;
export const CompactMobileP2pPairingSchema = z.strictObject({ s: base64Url(16, 16), k: joinSecretText, e: nonnegativeInt.optional(), o: CloudP2pSignalOriginSchema.optional() });
export type CompactMobileP2pPairing = z.infer<typeof CompactMobileP2pPairingSchema>;

const nonOfficialOrigin = (o?: string) => (o && o !== KULO_OFFICIAL_P2P_SIGNAL_ORIGIN ? o : undefined);
export function encodeCompactMobileP2pPairing(pairing: MobileP2pPairing): CompactMobileP2pPairing {
  const p = MobileP2pPairingSchema.parse(pairing), o = nonOfficialOrigin(p.signalOrigin);
  return { s: p.sessionId, k: p.joinSecret, e: p.expiresAt, ...(o ? { o } : {}) };
}
export function decodeMobileP2pPairing(input: unknown, fallbackExpiresAt?: number): MobileP2pPairing | undefined {
  const full = MobileP2pPairingSchema.safeParse(input);
  if (full.success) { const { signalOrigin, ...rest } = full.data; const o = nonOfficialOrigin(signalOrigin); return o ? { ...rest, signalOrigin: o } : rest; }
  const c = CompactMobileP2pPairingSchema.safeParse(input);
  if (!c.success) return undefined;
  const expiresAt = c.data.e ?? fallbackExpiresAt, o = nonOfficialOrigin(c.data.o);
  return expiresAt !== undefined && Number.isSafeInteger(expiresAt) && expiresAt >= 0 ? { sessionId: c.data.s, joinSecret: c.data.k, expiresAt, ...(o ? { signalOrigin: o } : {}) } : undefined;
}

export const MobileCloudP2pVoucherResponseSchema = z.strictObject({
  signalOrigin: CloudP2pSignalOriginSchema, roomId: CloudP2pRoomIdSchema, roomPublicKey: CloudP2pRoomPublicKeySchema,
  hubId: identifier, deviceId: identifier, spkiSHA256: sha256Hex, roomEpoch: positiveInt, voucherExp: nonnegativeInt, hubGrantVoucher: base64Url(64, 64),
});
export type MobileCloudP2pVoucherResponse = z.infer<typeof MobileCloudP2pVoucherResponseSchema>;
export const MobileCloudP2pGrantRequestSchema = z.strictObject({
  roomId: CloudP2pRoomIdSchema, roomEpoch: positiveInt, deviceHash: sha256Hex, grantGeneration: positiveInt, expiresAt: nonnegativeInt, hubSignalToken: CloudP2pSignalTokenSchema.optional(),
});
export type MobileCloudP2pGrantRequest = z.infer<typeof MobileCloudP2pGrantRequestSchema>;
export const MobileCloudP2pGrantResponseSchema = z.strictObject({ ok: z.literal(true), roomId: CloudP2pRoomIdSchema, roomEpoch: positiveInt, hubGrantReady: z.boolean() });
export type MobileCloudP2pGrantResponse = z.infer<typeof MobileCloudP2pGrantResponseSchema>;

export interface CloudP2pGrantVoucherMessageFields { roomId: string; hubId: string; deviceId: string; spkiSHA256: string; roomEpoch: number; voucherExp: number }
export const buildCloudP2pGrantVoucherMessage = (f: CloudP2pGrantVoucherMessageFields): Uint8Array<ArrayBuffer> =>
  utf8.encode(["kulo-signal-grant-v1", f.roomId, f.hubId, f.deviceId, f.spkiSHA256, String(f.roomEpoch), String(f.voucherExp)].join("\0"));
export interface CloudP2pHubWsProofMessageFields { roomId: string; clusterEpoch: number; ts: number; nonce: string }
export const buildCloudP2pHubWsProofMessage = (f: CloudP2pHubWsProofMessageFields): Uint8Array<ArrayBuffer> =>
  utf8.encode(["kulo-signal-hub-ws-v1", f.roomId, String(f.clusterEpoch), String(f.ts), f.nonce].join("\0"));
export interface CloudP2pHubRevokeProofMessageFields { roomId: string; targetDeviceHash?: string; targetGrantGeneration?: number; bumpRoomEpoch?: boolean; minRoomEpoch?: number; ts: number; nonce: string }
export const buildCloudP2pHubRevokeProofMessage = (f: CloudP2pHubRevokeProofMessageFields): Uint8Array<ArrayBuffer> =>
  utf8.encode(["kulo-signal-revoke-v1", f.roomId, f.targetDeviceHash ?? "", f.targetGrantGeneration === undefined ? "" : String(f.targetGrantGeneration), f.bumpRoomEpoch ? "1" : "0", f.minRoomEpoch === undefined ? "" : String(f.minRoomEpoch), String(f.ts), f.nonce].join("\0"));

// --- Relay Framing & Probe Protocol ---

export const KULO_RELAY_SUBPROTOCOL = "kulo-relay-mux-v1" as const;
export const RELAY_MAX_FRAME_PAYLOAD_BYTES = 16 * 1024;
const HEADER_BYTES = 5;

export enum RelayFrameType { OPEN = 1, OPEN_OK = 2, DATA = 3, WINDOW_UPDATE = 4, FIN = 5, RST = 6, PING = 7, PONG = 8 }
export interface RelayFrame { type: RelayFrameType; connId: number; payload: Uint8Array }

function assertFrameType(v: number): asserts v is RelayFrameType { if (!Number.isInteger(v) || v < RelayFrameType.OPEN || v > RelayFrameType.PONG) throw new RangeError("Invalid relay frame type"); }
const assertUint32 = (v: number) => { if (!Number.isInteger(v) || v < 0 || v > 0xffff_ffff) throw new RangeError("Invalid relay uint32"); };
const assertPayloadSize = (n: number) => { if (n > RELAY_MAX_FRAME_PAYLOAD_BYTES) throw new RangeError("Relay frame payload exceeds 16 KiB"); };

export function encodeRelayFrame({ type, connId, payload }: RelayFrame): Uint8Array {
  assertFrameType(type); assertUint32(connId);
  if (!(payload instanceof Uint8Array)) throw new TypeError("Invalid relay frame payload");
  assertPayloadSize(payload.byteLength);
  const bytes = new Uint8Array(HEADER_BYTES + payload.byteLength);
  bytes[0] = type;
  new DataView(bytes.buffer).setUint32(1, connId);
  bytes.set(payload, HEADER_BYTES);
  return bytes;
}
export function decodeRelayFrame(bytes: Uint8Array): RelayFrame {
  if (bytes.byteLength < HEADER_BYTES) throw new RangeError("Truncated relay frame header");
  assertPayloadSize(bytes.byteLength - HEADER_BYTES);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), type = view.getUint8(0);
  assertFrameType(type);
  return { type, connId: view.getUint32(1), payload: bytes.subarray(HEADER_BYTES) };
}
export function encodeRelayUint32(value: number): Uint8Array {
  assertUint32(value);
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}
export function decodeRelayUint32(bytes: Uint8Array): number {
  if (bytes.byteLength !== 4) throw new RangeError("Relay uint32 payload must be four bytes");
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
}

export interface RelayDirectTarget { host: string; port: number; transport: "tailscale" | "lan" }
export const RELAY_MAX_DIRECT_FORWARDS = 64;
export interface RelayDirectForward { address: string; port: number; clientIpFamily?: IpFamily; backhaulIpFamily?: IpFamily }
export interface HubRelayConfigDirective {
  configRevision: number; enabled: boolean; listenPort: number; hubId: string; expectedSpkiSHA256: string;
  leaseExpiresAt: number; directTargets: RelayDirectTarget[]; wsRelayPath: "/ws/relay"; maxConnections: number; maxPerIpConnections: number;
  allowRelay?: boolean;
  allowVoiceEdge?: boolean;
}
export interface EnvRelayStatusReport {
  configRevision: number; state: "stopped" | "listening" | "error"; listenPort?: number; backhaulMode?: "direct-tcp" | "ws-relay";
  /** Current source endpoints of open relay-to-Hub sockets. For display only, never authorization. */
  directForwards?: RelayDirectForward[];
  activeConnections: number; firewall?: PublicFirewallStatus; error?: string; errorCode?: "public_port_in_use" | "backhaul_unavailable" | "relay_error";
  voiceEdgeSpkiSHA256?: string;
  voiceEdgeReady?: boolean;
}
export interface HubPublicProbeRequest { requestId: string; configRevision: number; origin: string; expectedSpkiSHA256: string; hubId: string; probeNonce: string; timeoutMs: number }
export interface EnvPublicProbeResult { requestId: string; configRevision: number; ok: boolean; origin: string; resolvedIp?: string; addressFamily?: "ipv4" | "ipv6"; rttMs?: number; error?: string; proofHmac?: string }
