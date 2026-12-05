// SPDX-License-Identifier: Apache-2.0
import {
  appleKeyIdReader, base64Url, booleanReader, createSealKeyRing, deriveAppleDeviceHash,
  EdgeHttpError, formatGrantRevocationKey, hexEncode, identifierReader, isCanonicalBase64Url,
  isRecord, isSealedTokenFormat, nonNegativeInt, oneOf, optional, parseSealKeyRing, positiveInt,
  readBoundedJson, rejected, sealAesGcmToken, sha256, sha256HexReader, strictObject, textMatching,
  unsealAesGcmToken, utf8Encode,
  type SealKeyRing, type SealTokenCodec, type ValidationError, type ValidationResult,
} from "@kulo/edge-core";

export { createSealKeyRing, isCanonicalBase64Url, parseSealKeyRing, type SealKeyRing };

export type SignalErrorCode =
  | "invalid_request" | "not_found" | "method_not_allowed" | "payload_too_large"
  | "upgrade_required" | "invalid_challenge" | "invalid_attestation" | "invalid_assertion"
  | "invalid_play_integrity" | "invalid_voucher" | "invalid_hub_proof" | "invalid_revoke_signature"
  | "sandbox_disabled" | "invalid_register_secret" | "key_already_attested" | "unknown_key"
  | "key_scope_mismatch" | "stale_assertion_counter" | "rate_limited"
  | "invalid_signal_token" | "invalid_pairing_token" | "token_expired" | "grant_revoked"
  | "pairing_session_not_found" | "pairing_session_expired" | "pairing_slot_taken"
  | "invalid_invite_proof" | "signal_unavailable" | "internal_error";

export class SignalError extends EdgeHttpError<SignalErrorCode> {}

export const SIGNAL_BODY_LIMIT = 8192;
export const SIGNAL_ATTEST_BODY_LIMIT = 96 * 1024;
export const WS_CLOSE_BINARY_NOT_ALLOWED = 1003;
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
export const WS_CLOSE_TOKEN_EXPIRED = 4001;
export const WS_CLOSE_RATE_LIMITED = 4002;
export const WS_CLOSE_GRANT_REVOKED = 4003;
export const WS_CLOSE_SESSION_REPLACED = 4004;
export const WS_CLOSE_ROOM_FULL = 4005;
export const WS_CLOSE_PAIRING_EXPIRED = 4006;
export const WS_CLOSE_INVALID_FRAME = 4007;
export const WS_CLOSE_STALE_CLUSTER_EPOCH = 4010;

export const readSignalJson = (request: Request, limit: number): Promise<unknown> =>
  readBoundedJson(request, limit, () => new SignalError(413, "payload_too_large"), () => new SignalError(400, "invalid_request"));

export type SignalEnv = "sandbox" | "production";
export type SignalPlatform = "ios" | "watchos" | "android";
export type SignalBundleId = "io.kulo.app" | "io.kulo.app.watchkitapp";
export type AttestPlatform = "apple_app_attest" | "google_play_integrity";
export type SignalValidationError = ValidationError;
export type SignalValidation<T> = ValidationResult<T>;

export interface AppleAppAttestProof {
  attestPlatform: "apple_app_attest"; platform: "ios" | "watchos";
  bundleId: "io.kulo.app" | "io.kulo.app.watchkitapp"; keyId: string;
  attestationObject?: string; assertion?: string;
}
export interface GooglePlayIntegrityProof {
  attestPlatform: "google_play_integrity"; platform: "android"; bundleId: "io.kulo.app";
  keyId: string; integrityToken: string;
}
export type HardwareAttestationProof = AppleAppAttestProof | GooglePlayIntegrityProof;

interface SignalGrantBase {
  challenge: string; env: SignalEnv; roomId: string; roomPublicKey: string;
  hubId: string; deviceId: string; spkiSHA256: string; roomEpoch: number;
  voucherExp: number; hubGrantVoucher: string; includeHubToken?: boolean;
}
export type SignalGrantRequest = SignalGrantBase & HardwareAttestationProof;
export interface SignalGrantResponse {
  clientSignalToken: string; hubSignalToken?: string;
  roomId: string; roomEpoch: number; expiresAt: number; grantGeneration: number;
}
export interface ClientSignalRevokeRequest { clientSignalToken: string }
export interface HubSignalRevokeTarget { deviceHash: string; grantGeneration: number; expiresAt?: number }
export interface HubSignalRevokeRequest {
  hubSignalToken: string; roomId: string; roomPublicKey: string;
  target?: HubSignalRevokeTarget; bumpRoomEpoch?: boolean; minRoomEpoch?: number;
  ts: number; nonce: string; signature: string;
}
export type SignalRevokeRequest = ClientSignalRevokeRequest | HubSignalRevokeRequest;
export interface PairingSessionRequest { hubId: string; spkiSHA256: string; joinSecretHash: string }
interface PairingJoinBase { sessionId: string; inviteProof: string; challenge: string; env: SignalEnv }
export type PairingJoinRequest = PairingJoinBase & HardwareAttestationProof;

export const isKps1TokenFormat = (v: string) => isSealedTokenFormat(v, "kps1");
export const isKpp1TokenFormat = (v: string) => isSealedTokenFormat(v, "kpp1");

const kps1Token = textMatching(isKps1TokenFormat);
const signalEnv = oneOf<SignalEnv>("sandbox", "production");
const androidKeyId = textMatching(v =>
  /^[A-Za-z0-9_-]{22,128}$/.test(v) || (/^[A-Za-z0-9+/]{43}=$/.test(v) && btoa(atob(v)) === v),
);
const playIntegrityToken = textMatching(v => v.length >= 16 && v.length <= 16_384 && /^[A-Za-z0-9._-]+$/.test(v));

const appleFields = {
  attestPlatform: oneOf<"apple_app_attest">("apple_app_attest"),
  platform: oneOf<"ios" | "watchos">("ios", "watchos"),
  bundleId: oneOf<"io.kulo.app" | "io.kulo.app.watchkitapp">("io.kulo.app", "io.kulo.app.watchkitapp"),
  keyId: appleKeyIdReader, attestationObject: optional(base64Url(1, 65_536)), assertion: optional(base64Url(1, 65_536)),
};
const androidFields = {
  attestPlatform: oneOf<"google_play_integrity">("google_play_integrity"),
  platform: oneOf<"android">("android"), bundleId: oneOf<"io.kulo.app">("io.kulo.app"),
  keyId: androidKeyId, integrityToken: playIntegrityToken,
};
const grantBase = {
  challenge: base64Url(16, 128), env: signalEnv, roomId: base64Url(32, 32), roomPublicKey: base64Url(32, 32),
  hubId: identifierReader, deviceId: identifierReader, spkiSHA256: sha256HexReader,
  roomEpoch: positiveInt, voucherExp: nonNegativeInt, hubGrantVoucher: base64Url(64, 64),
  includeHubToken: optional(booleanReader),
};
const joinBase = {
  sessionId: base64Url(16, 16),
  inviteProof: textMatching(v => v.length >= 16 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v)),
  challenge: base64Url(16, 128), env: signalEnv,
};

const appleGrant = strictObject<SignalGrantBase & AppleAppAttestProof>({ ...grantBase, ...appleFields });
const androidGrant = strictObject<SignalGrantBase & GooglePlayIntegrityProof>({ ...grantBase, ...androidFields });
const appleJoin = strictObject<PairingJoinBase & AppleAppAttestProof>({ ...joinBase, ...appleFields });
const androidJoin = strictObject<PairingJoinBase & GooglePlayIntegrityProof>({ ...joinBase, ...androidFields });

function validateAttested<A extends AppleAppAttestProof, G extends GooglePlayIntegrityProof>(
  input: unknown,
  readApple: (i: unknown, p: string[]) => SignalValidation<A>,
  readAndroid: (i: unknown, p: string[]) => SignalValidation<G>,
): SignalValidation<A | G> {
  if (!isRecord(input)) return rejected("invalid_type", []);
  const plat = Object.getOwnPropertyDescriptor(input, "attestPlatform")?.value;
  if (plat === undefined) return rejected("missing_field", ["attestPlatform"]);
  if (plat === "google_play_integrity") return readAndroid(input, []);
  if (plat !== "apple_app_attest") return rejected(typeof plat === "string" ? "invalid_value" : "invalid_type", ["attestPlatform"]);
  const res = readApple(input, []);
  if (!res.ok) return res;
  if (res.value.bundleId !== (res.value.platform === "ios" ? "io.kulo.app" : "io.kulo.app.watchkitapp")) {
    return rejected("invalid_value", ["bundleId"]);
  }
  const hasAttest = res.value.attestationObject !== undefined;
  if (hasAttest === (res.value.assertion !== undefined)) {
    return rejected(hasAttest ? "invalid_value" : "missing_field", ["attestationObject"]);
  }
  return res;
}

export const validateSignalGrantRequest = (input: unknown): SignalValidation<SignalGrantRequest> =>
  validateAttested(input, appleGrant, androidGrant);
export const validatePairingJoinRequest = (input: unknown): SignalValidation<PairingJoinRequest> =>
  validateAttested(input, appleJoin, androidJoin);

const clientRevoke = strictObject<ClientSignalRevokeRequest>({ clientSignalToken: kps1Token });
const hubRevoke = strictObject<HubSignalRevokeRequest>({
  hubSignalToken: kps1Token, roomId: base64Url(32, 32), roomPublicKey: base64Url(32, 32),
  target: optional(strictObject<HubSignalRevokeTarget>({
    deviceHash: sha256HexReader, grantGeneration: positiveInt, expiresAt: optional(nonNegativeInt),
  })),
  bumpRoomEpoch: optional(booleanReader), minRoomEpoch: optional(positiveInt),
  ts: positiveInt, nonce: textMatching(v => /^[A-Za-z0-9_-]{16,64}$/.test(v)), signature: base64Url(64, 64),
});
export function validateSignalRevokeRequest(input: unknown): SignalValidation<SignalRevokeRequest> {
  if (!isRecord(input)) return rejected("invalid_type", []);
  if (Object.hasOwn(input, "clientSignalToken")) return clientRevoke(input, []);
  if (!Object.hasOwn(input, "hubSignalToken")) return rejected("missing_field", ["clientSignalToken"]);
  const parsed = hubRevoke(input, []);
  if (parsed.ok && !parsed.value.target && parsed.value.bumpRoomEpoch !== true && parsed.value.minRoomEpoch === undefined) {
    return rejected("missing_field", ["target"]);
  }
  return parsed;
}

const pairingSession = strictObject<PairingSessionRequest>({
  hubId: identifierReader, spkiSHA256: sha256HexReader, joinSecretHash: sha256HexReader,
});
export const validatePairingSessionRequest = (input: unknown): SignalValidation<PairingSessionRequest> =>
  pairingSession(input, []);

// --- Sealed AES-256-GCM Token Codecs (kps1 / kpp1) ---

export const PRODUCTION_SIGNAL_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const SANDBOX_SIGNAL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const PAIRING_SESSION_TTL_MS = 10 * 60 * 1000;
export const signalTokenTtlForEnv = (env: SignalEnv): number =>
  env === "sandbox" ? SANDBOX_SIGNAL_TOKEN_TTL_MS : PRODUCTION_SIGNAL_TOKEN_TTL_MS;

export interface SealedSignalTokenPayload {
  v: 1; scope: "hub" | "client"; roomId: string; roomPublicKey?: string; hubId: string; deviceId?: string;
  deviceHash: string; spkiSHA256: string; roomEpoch: number; grantGeneration: number;
  env: SignalEnv; platform: SignalPlatform; iat: number; exp: number;
}
export interface SealedPairingTokenPayload {
  v: 1; scope: "pairing_hub" | "pairing_client"; sessionId: string; hubId: string; spkiSHA256: string;
  deviceHash?: string; env?: SignalEnv; iat: number; exp: number;
}

const signalPayloadReader = strictObject<SealedSignalTokenPayload>({
  v: oneOf<1>(1), scope: oneOf<"hub" | "client">("hub", "client"), roomId: base64Url(32, 32),
  roomPublicKey: optional(base64Url(32, 32)), hubId: identifierReader, deviceId: optional(identifierReader),
  deviceHash: sha256HexReader, spkiSHA256: sha256HexReader, roomEpoch: positiveInt, grantGeneration: positiveInt,
  env: signalEnv, platform: oneOf<SignalPlatform>("ios", "watchos", "android"), iat: nonNegativeInt, exp: nonNegativeInt,
});
const pairingPayloadReader = strictObject<SealedPairingTokenPayload>({
  v: oneOf<1>(1), scope: oneOf<"pairing_hub" | "pairing_client">("pairing_hub", "pairing_client"),
  sessionId: base64Url(16, 16), hubId: identifierReader, spkiSHA256: sha256HexReader,
  deviceHash: optional(sha256HexReader), env: optional(signalEnv), iat: nonNegativeInt, exp: nonNegativeInt,
});

function isSignalPayload(value: unknown): value is SealedSignalTokenPayload {
  const res = signalPayloadReader(value, []);
  if (!res.ok) return false;
  const p = res.value;
  const scopeOk = p.scope === "hub"
    ? p.deviceId === undefined && p.roomPublicKey !== undefined
    : p.deviceId !== undefined && p.roomPublicKey === undefined;
  return scopeOk && p.iat < p.exp && p.exp - p.iat <= signalTokenTtlForEnv(p.env);
}

function isPairingPayload(value: unknown): value is SealedPairingTokenPayload {
  const res = pairingPayloadReader(value, []);
  if (!res.ok) return false;
  const p = res.value;
  const scopeOk = p.scope === "pairing_client"
    ? p.deviceHash !== undefined && p.env !== undefined
    : p.deviceHash === undefined && p.env === undefined;
  return scopeOk && p.iat < p.exp && p.exp - p.iat <= PAIRING_SESSION_TTL_MS;
}

const signalCodec: SealTokenCodec<SealedSignalTokenPayload> = {
  prefix: "kps1", aadPrefix: "kulo.p2p-signal.token.v1",
  isFormat: isKps1TokenFormat, isPayload: isSignalPayload,
  invalidError: () => new SignalError(401, "invalid_signal_token"),
  expiredError: () => new SignalError(401, "token_expired"),
};
const pairingCodec: SealTokenCodec<SealedPairingTokenPayload> = {
  prefix: "kpp1", aadPrefix: "kulo.p2p-signal.pairing.v1",
  isFormat: isKpp1TokenFormat, isPayload: isPairingPayload,
  invalidError: () => new SignalError(401, "invalid_pairing_token"),
  expiredError: () => new SignalError(401, "token_expired"),
};

export async function deriveSignalDeviceHash(attestPlatform: AttestPlatform, keyId: string): Promise<string> {
  return attestPlatform === "apple_app_attest"
    ? deriveAppleDeviceHash("kulo.p2p-signal.apple-device.v1", keyId)
    : hexEncode(await sha256(utf8Encode(`kulo.p2p-signal.android-device.v1\0${keyId}`)));
}
export const deriveSignalGrantRevocationKey = (deviceHash: string, grantGeneration: number): string =>
  formatGrantRevocationKey(deviceHash, grantGeneration, () => new SignalError(401, "invalid_signal_token"));
export const sealSignalToken = (ring: SealKeyRing, payload: SealedSignalTokenPayload, now = Date.now()) =>
  sealAesGcmToken(ring, payload, signalCodec, now);
export const unsealSignalToken = (ring: SealKeyRing, token: string, now = Date.now()) =>
  unsealAesGcmToken(ring, token, signalCodec, now);
export const sealPairingToken = (ring: SealKeyRing, payload: SealedPairingTokenPayload, now = Date.now()) =>
  sealAesGcmToken(ring, payload, pairingCodec, now);
export const unsealPairingToken = (ring: SealKeyRing, token: string, now = Date.now()) =>
  unsealAesGcmToken(ring, token, pairingCodec, now);

// --- ICE Server Config ---

export interface SignalIceServer { urls: string[]; username?: string; credential?: string; expiresAt?: number }
export interface SignalIceConfig { iceServers: SignalIceServer[]; expiresAt?: number }
export const DEFAULT_CLOUDFLARE_STUN_URLS = ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] as const;
export const DEFAULT_ICE_SERVERS: readonly SignalIceServer[] = Object.freeze([
  Object.freeze({ urls: [...DEFAULT_CLOUDFLARE_STUN_URLS] }),
]);

const ICE_URL_RE = /^(?:stuns?|turns?):[A-Za-z0-9._:[\]-]+(?:\?transport=(?:udp|tcp))?$/i;
const iceCred = textMatching(v => v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/.test(v));
const iceUrls = (input: unknown, path: string[]): ValidationResult<string[]> => {
  const arr = typeof input === "string" ? [input] : input;
  return Array.isArray(arr) && arr.length > 0 && arr.length <= 8
    && arr.every(v => typeof v === "string" && v.length >= 6 && v.length <= 256 && ICE_URL_RE.test(v))
    ? { ok: true, value: [...arr] }
    : rejected("invalid_value", path);
};
const iceServerReader = strictObject<SignalIceServer>({
  urls: iceUrls, username: optional(iceCred), credential: optional(iceCred), expiresAt: optional(nonNegativeInt),
});
const cloneDefaults = () => DEFAULT_ICE_SERVERS.map(s => ({ urls: [...s.urls] }));

export function parseIceServersJson(raw?: string): SignalIceServer[] {
  if (!raw?.trim()) return cloneDefaults();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new TypeError("invalid_ice_servers_config"); }
  if (!Array.isArray(parsed) || !parsed.length || parsed.length > 16) throw new TypeError("invalid_ice_servers_config");
  return parsed.map(entry => {
    const res = iceServerReader(entry, []);
    if (!res.ok) throw new TypeError("invalid_ice_servers_config");
    return res.value;
  });
}

export function resolveIceConfig(servers: readonly SignalIceServer[], now: number): SignalIceConfig {
  const active: SignalIceServer[] = [];
  let minExpiry: number | undefined;
  for (const s of servers) {
    if (s.expiresAt !== undefined && s.expiresAt <= now) continue;
    active.push({ ...s, urls: [...s.urls] });
    if (s.expiresAt !== undefined) minExpiry = minExpiry === undefined ? s.expiresAt : Math.min(minExpiry, s.expiresAt);
  }
  if (!active.length) return { iceServers: cloneDefaults() };
  return minExpiry === undefined ? { iceServers: active } : { iceServers: active, expiresAt: minExpiry };
}
