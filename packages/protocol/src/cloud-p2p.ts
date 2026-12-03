import { z } from "zod";
import { CLOUD_P2P_CAPABILITY, isPushBase64Url } from "./apns.js";

export { CLOUD_P2P_CAPABILITY };
export const KULO_OFFICIAL_P2P_SIGNAL_ORIGIN = "https://signal.kulo.dev" as const;
export const CLOUD_P2P_SYNTHETIC_ORIGIN = "https://p2p.kulo.internal" as const;
export const CLOUD_P2P_SYNTHETIC_HOST = "p2p.kulo.internal" as const;
export const CLOUD_P2P_INTERNAL_ROUTE_HEADER = "x-kulo-connector-route" as const;
export const CLOUD_P2P_PAIRING_TTL_MS = 10 * 60_000;
export const CLOUD_P2P_VOUCHER_TTL_MS = 5 * 60_000;
export const CLOUD_P2P_MAX_VOUCHER_TTL_MS = 10 * 60_000;

const utf8 = new TextEncoder();
const nonnegativeInt = z.int().nonnegative();
const positiveInt = z.int().positive();
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const base64Url = (minBytes: number, maxBytes: number) => z.string()
  .refine(value => isPushBase64Url(value, minBytes, maxBytes), "Invalid canonical Base64URL encoding");
const joinSecretText = z.string().min(16).max(256).refine(value => !/[\x00-\x1f\x7f]/.test(value), "Invalid pairing join secret");

export const CloudP2pSignalOriginSchema = z.string().refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.origin === value && url.port !== "0";
}, "Expected a canonical HTTPS signaling origin");

function isSealedSignalToken(value: string, prefix: "kps1" | "kpp1"): boolean {
  if (value.length > prefix.length + 1 + 64 + 1 + Math.ceil(4096 * 4 / 3)) return false;
  const parts = value.split(".");
  return parts.length === 3 && parts[0] === prefix && /^[A-Za-z0-9_-]{1,64}$/.test(parts[1]!) &&
    isPushBase64Url(parts[2]!, 29, 4096);
}

export const CloudP2pSignalTokenSchema = z.string().refine(
  value => isSealedSignalToken(value, "kps1"), "Invalid sealed signal token",
);
export const CloudP2pPairingTokenSchema = z.string().refine(
  value => isSealedSignalToken(value, "kpp1"), "Invalid sealed pairing token",
);
export const CloudP2pRoomIdSchema = base64Url(32, 32);
export const CloudP2pRoomPublicKeySchema = base64Url(32, 32);

export const CloudP2pDeviceGrantRecordSchema = z.strictObject({
  deviceHash: sha256Hex,
  grantGeneration: positiveInt,
  expiresAt: nonnegativeInt,
});
export type CloudP2pDeviceGrantRecord = z.infer<typeof CloudP2pDeviceGrantRecordSchema>;

export const CloudP2pConfigSchema = z.strictObject({
  version: z.literal(1),
  enabled: z.boolean(),
  roomId: CloudP2pRoomIdSchema.optional(),
  roomPublicKey: CloudP2pRoomPublicKeySchema.optional(),
  roomEpoch: positiveInt.default(1),
  devices: z.record(identifier, CloudP2pDeviceGrantRecordSchema).default({}),
  updatedAt: nonnegativeInt.optional(),
});
export type CloudP2pConfig = z.infer<typeof CloudP2pConfigSchema>;

export const DEFAULT_CLOUD_P2P_CONFIG: Readonly<CloudP2pConfig> = Object.freeze({
  version: 1,
  enabled: false,
  roomEpoch: 1,
  devices: Object.freeze({}),
});

export const CloudP2pConfigUpdateRequestSchema = z.strictObject({
  enabled: z.boolean(),
});
export type CloudP2pConfigUpdateRequest = z.infer<typeof CloudP2pConfigUpdateRequestSchema>;

export const CloudP2pPolicySchema = z.strictObject({
  enabled: z.boolean(),
  signalOrigin: CloudP2pSignalOriginSchema.optional(),
  hubGrantReady: z.boolean(),
  roomId: CloudP2pRoomIdSchema.optional(),
  roomPublicKey: CloudP2pRoomPublicKeySchema.optional(),
  roomEpoch: positiveInt.optional(),
});
export type CloudP2pPolicy = z.infer<typeof CloudP2pPolicySchema>;

export const CloudP2pViewSchema = z.strictObject({
  enabled: z.boolean(),
  signalOrigin: CloudP2pSignalOriginSchema,
  canManageCloudP2p: z.boolean(),
  hubGrantReady: z.boolean(),
  vaultAvailable: z.boolean(),
  vaultError: z.string().optional(),
  roomId: CloudP2pRoomIdSchema.optional(),
  roomPublicKey: CloudP2pRoomPublicKeySchema.optional(),
  roomEpoch: positiveInt,
  pairedGrantCount: nonnegativeInt,
  connectorState: z.string().optional(),
  staleClusterEpoch: z.boolean().optional(),
  updatedAt: nonnegativeInt.optional(),
});
export type CloudP2pView = z.infer<typeof CloudP2pViewSchema>;

export const MobileP2pPairingSchema = z.strictObject({
  sessionId: base64Url(16, 16),
  joinSecret: joinSecretText,
  expiresAt: nonnegativeInt,
  signalOrigin: CloudP2pSignalOriginSchema.optional(),
});
export type MobileP2pPairing = z.infer<typeof MobileP2pPairingSchema>;

export const CompactMobileP2pPairingSchema = z.strictObject({
  s: base64Url(16, 16),
  k: joinSecretText,
  e: nonnegativeInt.optional(),
  o: CloudP2pSignalOriginSchema.optional(),
});
export type CompactMobileP2pPairing = z.infer<typeof CompactMobileP2pPairingSchema>;

/** Compact QR representation omitting the default official signaling origin to fit QR budget. */
export function encodeCompactMobileP2pPairing(pairing: MobileP2pPairing): CompactMobileP2pPairing {
  const parsed = MobileP2pPairingSchema.parse(pairing);
  const customOrigin = parsed.signalOrigin && parsed.signalOrigin !== KULO_OFFICIAL_P2P_SIGNAL_ORIGIN
    ? parsed.signalOrigin : undefined;
  return {
    s: parsed.sessionId,
    k: parsed.joinSecret,
    e: parsed.expiresAt,
    ...(customOrigin ? { o: customOrigin } : {}),
  };
}

/** Accepts either canonical or compact QR P2P pairing payloads. */
export function decodeMobileP2pPairing(input: unknown, fallbackExpiresAt?: number): MobileP2pPairing | undefined {
  const full = MobileP2pPairingSchema.safeParse(input);
  if (full.success) {
    const { signalOrigin, ...rest } = full.data;
    return signalOrigin && signalOrigin !== KULO_OFFICIAL_P2P_SIGNAL_ORIGIN ? { ...rest, signalOrigin } : rest;
  }
  const compact = CompactMobileP2pPairingSchema.safeParse(input);
  if (!compact.success) return undefined;
  const expiresAt = compact.data.e ?? fallbackExpiresAt;
  if (expiresAt === undefined || !Number.isSafeInteger(expiresAt) || expiresAt < 0) return undefined;
  const customOrigin = compact.data.o && compact.data.o !== KULO_OFFICIAL_P2P_SIGNAL_ORIGIN ? compact.data.o : undefined;
  return {
    sessionId: compact.data.s,
    joinSecret: compact.data.k,
    expiresAt,
    ...(customOrigin ? { signalOrigin: customOrigin } : {}),
  };
}

export const MobileCloudP2pVoucherResponseSchema = z.strictObject({
  signalOrigin: CloudP2pSignalOriginSchema,
  roomId: CloudP2pRoomIdSchema,
  roomPublicKey: CloudP2pRoomPublicKeySchema,
  hubId: identifier,
  deviceId: identifier,
  spkiSHA256: sha256Hex,
  roomEpoch: positiveInt,
  voucherExp: nonnegativeInt,
  hubGrantVoucher: base64Url(64, 64),
});
export type MobileCloudP2pVoucherResponse = z.infer<typeof MobileCloudP2pVoucherResponseSchema>;

export const MobileCloudP2pGrantRequestSchema = z.strictObject({
  roomId: CloudP2pRoomIdSchema,
  roomEpoch: positiveInt,
  deviceHash: sha256Hex,
  grantGeneration: positiveInt,
  expiresAt: nonnegativeInt,
  hubSignalToken: CloudP2pSignalTokenSchema.optional(),
});
export type MobileCloudP2pGrantRequest = z.infer<typeof MobileCloudP2pGrantRequestSchema>;

export const MobileCloudP2pGrantResponseSchema = z.strictObject({
  ok: z.literal(true),
  roomId: CloudP2pRoomIdSchema,
  roomEpoch: positiveInt,
  hubGrantReady: z.boolean(),
});
export type MobileCloudP2pGrantResponse = z.infer<typeof MobileCloudP2pGrantResponseSchema>;

export const CloudP2pIceServerSchema = z.strictObject({
  urls: z.array(z.string().min(6).max(256)).min(1).max(8),
  username: z.string().min(1).max(256).optional(),
  credential: z.string().min(1).max(256).optional(),
  expiresAt: nonnegativeInt.optional(),
});
export type CloudP2pIceServer = z.infer<typeof CloudP2pIceServerSchema>;

export interface CloudP2pGrantVoucherMessageFields {
  roomId: string;
  hubId: string;
  deviceId: string;
  spkiSHA256: string;
  roomEpoch: number;
  voucherExp: number;
}

/** Exact UTF-8 bytes verified by `packages/p2p-signal` (`buildHubGrantVoucherMessage`). */
export function buildCloudP2pGrantVoucherMessage(fields: CloudP2pGrantVoucherMessageFields): Uint8Array<ArrayBuffer> {
  return utf8.encode([
    "kulo-signal-grant-v1",
    fields.roomId,
    fields.hubId,
    fields.deviceId,
    fields.spkiSHA256,
    String(fields.roomEpoch),
    String(fields.voucherExp),
  ].join("\0"));
}

export interface CloudP2pHubWsProofMessageFields {
  roomId: string;
  clusterEpoch: number;
  ts: number;
  nonce: string;
}

/** Exact UTF-8 bytes verified by `packages/p2p-signal` (`buildHubWsProofMessage`). */
export function buildCloudP2pHubWsProofMessage(fields: CloudP2pHubWsProofMessageFields): Uint8Array<ArrayBuffer> {
  return utf8.encode([
    "kulo-signal-hub-ws-v1",
    fields.roomId,
    String(fields.clusterEpoch),
    String(fields.ts),
    fields.nonce,
  ].join("\0"));
}

export interface CloudP2pHubRevokeProofMessageFields {
  roomId: string;
  targetDeviceHash?: string;
  targetGrantGeneration?: number;
  bumpRoomEpoch?: boolean;
  minRoomEpoch?: number;
  ts: number;
  nonce: string;
}

/** Exact UTF-8 bytes verified by `packages/p2p-signal` (`buildHubRevokeProofMessage`). */
export function buildCloudP2pHubRevokeProofMessage(fields: CloudP2pHubRevokeProofMessageFields): Uint8Array<ArrayBuffer> {
  return utf8.encode([
    "kulo-signal-revoke-v1",
    fields.roomId,
    fields.targetDeviceHash ?? "",
    fields.targetGrantGeneration === undefined ? "" : String(fields.targetGrantGeneration),
    fields.bumpRoomEpoch ? "1" : "0",
    fields.minRoomEpoch === undefined ? "" : String(fields.minRoomEpoch),
    String(fields.ts),
    fields.nonce,
  ].join("\0"));
}
