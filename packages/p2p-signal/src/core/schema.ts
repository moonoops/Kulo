// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";

export type SignalErrorCode =
  | "invalid_request" | "not_found" | "method_not_allowed" | "payload_too_large"
  | "upgrade_required" | "invalid_challenge" | "invalid_attestation" | "invalid_assertion"
  | "invalid_play_integrity" | "invalid_voucher" | "invalid_hub_proof" | "invalid_revoke_signature"
  | "sandbox_disabled" | "invalid_register_secret" | "key_already_attested" | "unknown_key"
  | "key_scope_mismatch" | "stale_assertion_counter" | "rate_limited"
  | "invalid_signal_token" | "invalid_pairing_token" | "token_expired" | "grant_revoked"
  | "pairing_session_not_found" | "pairing_session_expired" | "pairing_slot_taken"
  | "invalid_invite_proof" | "turn_unavailable" | "turn_budget_exhausted" | "invalid_turn_ticket"
  | "signal_unavailable" | "internal_error";
export class SignalError extends E.EdgeHttpError<SignalErrorCode> {}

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

export type SignalEnv = E.EdgeEnv;
export type SignalPlatform = "ios" | "watchos" | "android";
export type SignalBundleId = E.AppleBundleId;
export type AttestPlatform = "apple_app_attest" | "google_play_integrity";
export type SignalValidation<T> = E.ValidationResult<T>;
export interface AppleAppAttestProof {
  attestPlatform: "apple_app_attest"; platform: E.ApplePlatform; bundleId: SignalBundleId;
  keyId: string; attestationObject?: string; assertion?: string;
}
export interface GooglePlayIntegrityProof {
  attestPlatform: "google_play_integrity"; platform: "android"; bundleId: "io.kulo.app"; keyId: string; integrityToken: string;
}
export type HardwareAttestationProof = AppleAppAttestProof | GooglePlayIntegrityProof;
interface SignalGrantBase {
  challenge: string; env: SignalEnv; roomId: string; roomPublicKey: string; hubId: string; deviceId: string;
  spkiSHA256: string; roomEpoch: number; voucherExp: number; hubGrantVoucher: string; includeHubToken?: boolean;
}
export type SignalGrantRequest = SignalGrantBase & HardwareAttestationProof;
export interface ClientSignalRevokeRequest { clientSignalToken: string }
export interface HubSignalRevokeTarget { deviceHash: string; grantGeneration: number; expiresAt?: number }
export interface HubSignalRevokeRequest {
  hubSignalToken: string; roomId: string; roomPublicKey: string; target?: HubSignalRevokeTarget;
  bumpRoomEpoch?: boolean; minRoomEpoch?: number; ts: number; nonce: string; signature: string;
}
export type SignalRevokeRequest = ClientSignalRevokeRequest | HubSignalRevokeRequest;
export interface PairingSessionRequest { hubId: string; spkiSHA256: string; joinSecretHash: string }
interface PairingJoinBase { sessionId: string; inviteProof: string; challenge: string; env: SignalEnv }
export type PairingJoinRequest = PairingJoinBase & HardwareAttestationProof;
export type TurnGuardMode = "normal" | "text_only" | "off";
export type ActiveTurnPolicyMode = "normal" | "text_only";
export type TurnDialReason = "symmetric_nat" | "udp_blocked";
export interface TurnMediaPolicy {
  mode: TurnGuardMode; allowVoice: boolean; allowVideo: boolean; allowScreenStream: boolean; maxAttachmentBytes: number;
}
export interface TurnGuardState { mode: TurnGuardMode; usedGb: number; month: string; updatedAt: number }
export interface TurnCredentialsRequest { reason: TurnDialReason; attemptId?: string }
export const TURN_NORMAL_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const TURN_DEGRADE_DEFAULT_GB = 850;
export const TURN_HARD_STOP_DEFAULT_GB = 1800;
export const DEFAULT_TURN_TTL_SECONDS = 900;
export const MIN_TURN_TTL_SECONDS = 60;
export const MAX_TURN_TTL_SECONDS = 3600;
export function turnMediaPolicyForMode(mode: TurnGuardMode): TurnMediaPolicy {
  if (mode === "normal") {
    return { mode, allowVoice: true, allowVideo: false, allowScreenStream: false, maxAttachmentBytes: TURN_NORMAL_MAX_ATTACHMENT_BYTES };
  }
  return { mode, allowVoice: false, allowVideo: false, allowScreenStream: false, maxAttachmentBytes: 0 };
}

const kps1 = E.sealedTokenReader("kps1");
const b16 = E.base64Url(16, 16);
const b32 = E.base64Url(32, 32);
const b64 = E.base64Url(64, 64);
const bCh = E.base64Url(16, 128);
const androidKeyId = E.textMatching(v => /^[A-Za-z0-9_-]{22,128}$/.test(v) || (/^[A-Za-z0-9+/]{43}=$/.test(v) && btoa(atob(v)) === v));
const appleFields = {
  attestPlatform: E.oneOf<"apple_app_attest">("apple_app_attest"), platform: E.applePlatformReader, bundleId: E.appleBundleReader,
  keyId: E.appleKeyIdReader, attestationObject: E.optional(E.base64Url(1, 65_536)), assertion: E.optional(E.base64Url(1, 65_536)),
};
const androidFields = {
  attestPlatform: E.oneOf<"google_play_integrity">("google_play_integrity"), platform: E.oneOf<"android">("android"),
  bundleId: E.oneOf<"io.kulo.app">("io.kulo.app"), keyId: androidKeyId, integrityToken: E.textMatching(/^[A-Za-z0-9._-]{16,16384}$/),
};
const grantBase: E.Fields<SignalGrantBase> = {
  challenge: bCh, env: E.envReader, roomId: b32, roomPublicKey: b32, hubId: E.identifierReader, deviceId: E.identifierReader,
  spkiSHA256: E.sha256HexReader, roomEpoch: E.positiveInt, voucherExp: E.nonNegativeInt,
  hubGrantVoucher: b64, includeHubToken: E.optional(E.booleanReader),
};
const joinBase: E.Fields<PairingJoinBase> = {
  sessionId: b16, inviteProof: E.textMatching(/^[^\x00-\x1f\x7f]{16,256}$/), challenge: bCh, env: E.envReader,
};
function checkAppleProof<T extends AppleAppAttestProof>(reader: E.Reader<T>): E.Reader<T> {
  return (input, path) => {
    const res = E.checkAppleScope(reader(input, path));
    if (!res.ok) return res;
    const hasAttest = res.value.attestationObject !== undefined;
    return hasAttest === (res.value.assertion !== undefined)
      ? E.rejected(hasAttest ? "invalid_value" : "missing_field", ["attestationObject"]) : res;
  };
}
export const validateSignalGrantRequest = E.validator(E.taggedUnion<SignalGrantRequest>("attestPlatform", {
  apple_app_attest: checkAppleProof(E.strictObject<SignalGrantBase & AppleAppAttestProof>({ ...grantBase, ...appleFields })),
  google_play_integrity: E.strictObject<SignalGrantBase & GooglePlayIntegrityProof>({ ...grantBase, ...androidFields }),
}));
export const validatePairingJoinRequest = E.validator(E.taggedUnion<PairingJoinRequest>("attestPlatform", {
  apple_app_attest: checkAppleProof(E.strictObject<PairingJoinBase & AppleAppAttestProof>({ ...joinBase, ...appleFields })),
  google_play_integrity: E.strictObject<PairingJoinBase & GooglePlayIntegrityProof>({ ...joinBase, ...androidFields }),
}));

const clientRevoke = E.strictObject<ClientSignalRevokeRequest>({ clientSignalToken: kps1 });
const hubRevoke = E.strictObject<HubSignalRevokeRequest>({
  hubSignalToken: kps1, roomId: b32, roomPublicKey: b32,
  target: E.optional(E.strictObject<HubSignalRevokeTarget>({ deviceHash: E.sha256HexReader, grantGeneration: E.positiveInt, expiresAt: E.optional(E.nonNegativeInt) })),
  bumpRoomEpoch: E.optional(E.booleanReader), minRoomEpoch: E.optional(E.positiveInt),
  ts: E.positiveInt, nonce: E.textMatching(/^[A-Za-z0-9_-]{16,64}$/), signature: b64,
});
export function validateSignalRevokeRequest(input: unknown): SignalValidation<SignalRevokeRequest> {
  if (!E.isRecord(input)) return E.rejected("invalid_type", []);
  if (Object.hasOwn(input, "clientSignalToken")) return clientRevoke(input, []);
  if (!Object.hasOwn(input, "hubSignalToken")) return E.rejected("missing_field", ["clientSignalToken"]);
  const p = hubRevoke(input, []);
  return p.ok && !p.value.target && p.value.bumpRoomEpoch !== true && p.value.minRoomEpoch === undefined ? E.rejected("missing_field", ["target"]) : p;
}
export const validatePairingSessionRequest = E.validator(E.strictObject<PairingSessionRequest>({
  hubId: E.identifierReader, spkiSHA256: E.sha256HexReader, joinSecretHash: E.sha256HexReader,
}));
export const validateTurnCredentialsRequest = E.validator(E.strictObject<TurnCredentialsRequest>({
  reason: E.oneOf<TurnDialReason>("symmetric_nat", "udp_blocked"),
  attemptId: E.optional(E.textMatching(/^[A-Za-z0-9._-]{1,64}$/)),
}));

// --- Sealed AES-256-GCM Token Codecs (kps1 / kpp1) ---
export const PRODUCTION_SIGNAL_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const SANDBOX_SIGNAL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const PAIRING_SESSION_TTL_MS = 10 * 60 * 1000;
export const signalTokenTtlForEnv = (env: SignalEnv): number => env === "sandbox" ? SANDBOX_SIGNAL_TOKEN_TTL_MS : PRODUCTION_SIGNAL_TOKEN_TTL_MS;
export interface SealedSignalTokenPayload {
  v: 1; scope: "hub" | "client"; roomId: string; roomPublicKey?: string; hubId: string; deviceId?: string;
  deviceHash: string; spkiSHA256: string; roomEpoch: number; grantGeneration: number; env: SignalEnv; platform: SignalPlatform; iat: number; exp: number;
}
export interface SealedPairingTokenPayload {
  v: 1; scope: "pairing_hub" | "pairing_client"; sessionId: string; hubId: string; spkiSHA256: string;
  deviceHash?: string; env?: SignalEnv; iat: number; exp: number;
}
const signalPayload = E.strictObject<SealedSignalTokenPayload>({
  v: E.oneOf<1>(1), scope: E.oneOf<"hub" | "client">("hub", "client"), roomId: b32, roomPublicKey: E.optional(b32),
  hubId: E.identifierReader, deviceId: E.optional(E.identifierReader), deviceHash: E.sha256HexReader, spkiSHA256: E.sha256HexReader,
  roomEpoch: E.positiveInt, grantGeneration: E.positiveInt, env: E.envReader,
  platform: E.oneOf<SignalPlatform>("ios", "watchos", "android"), iat: E.nonNegativeInt, exp: E.nonNegativeInt,
});
const pairingPayload = E.strictObject<SealedPairingTokenPayload>({
  v: E.oneOf<1>(1), scope: E.oneOf<"pairing_hub" | "pairing_client">("pairing_hub", "pairing_client"), sessionId: b16,
  hubId: E.identifierReader, spkiSHA256: E.sha256HexReader, deviceHash: E.optional(E.sha256HexReader), env: E.optional(E.envReader),
  iat: E.nonNegativeInt, exp: E.nonNegativeInt,
});
const makeSealer = <T extends { iat: number; exp: number }>(
  prefix: string, aadPrefix: string, reader: E.Reader<T>, invalidCode: SignalErrorCode, check: (p: T) => boolean,
) => E.createTokenSealer<T>({
  prefix, aadPrefix, isFormat: v => E.isSealedTokenFormat(v, prefix),
  isPayload(v): v is T {
    const r = reader(v, []);
    return r.ok && r.value.iat < r.value.exp && check(r.value);
  },
  invalidError: () => new SignalError(401, invalidCode), expiredError: () => new SignalError(401, "token_expired"),
});
export const { seal: sealSignalToken, unseal: unsealSignalToken } = makeSealer(
  "kps1", "kulo.p2p-signal.token.v1", signalPayload, "invalid_signal_token",
  p => (p.scope === "hub" ? !p.deviceId && !!p.roomPublicKey : !!p.deviceId && !p.roomPublicKey) && p.exp - p.iat <= signalTokenTtlForEnv(p.env),
);
export const { seal: sealPairingToken, unseal: unsealPairingToken } = makeSealer(
  "kpp1", "kulo.p2p-signal.pairing.v1", pairingPayload, "invalid_pairing_token",
  p => (p.scope === "pairing_client" ? !!p.deviceHash && !!p.env : !p.deviceHash && !p.env) && p.exp - p.iat <= PAIRING_SESSION_TTL_MS,
);
export const deriveSignalDeviceHash = async (plat: AttestPlatform, keyId: string): Promise<string> =>
  plat === "apple_app_attest" ? E.deriveAppleDeviceHash("kulo.p2p-signal.apple-device.v1", keyId)
    : E.hexEncode(await E.sha256(E.utf8Encode(`kulo.p2p-signal.android-device.v1\0${keyId}`)));
export const deriveSignalGrantRevocationKey = (deviceHash: string, grantGen: number): string =>
  E.formatGrantRevocationKey(deviceHash, grantGen, () => new SignalError(401, "invalid_signal_token"));

// --- ICE Server Config ---
export interface SignalIceServer { urls: string[]; username?: string; credential?: string; expiresAt?: number }
export interface SignalIceConfig { iceServers: SignalIceServer[]; expiresAt?: number }
export const DEFAULT_CLOUDFLARE_STUN_URLS = ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] as const;
export const DEFAULT_ICE_SERVERS: readonly SignalIceServer[] = Object.freeze([Object.freeze({ urls: [...DEFAULT_CLOUDFLARE_STUN_URLS] })]);
const ICE_URL_RE = /^(?:stuns?|turns?):[A-Za-z0-9._:[\]-]+(?:\?transport=(?:udp|tcp))?$/i;
const iceCred = E.textMatching(/^[^\x00-\x1f\x7f]{1,256}$/);
const iceServerReader = E.strictObject<SignalIceServer>({
  urls: (input, path) => {
    const arr = typeof input === "string" ? [input] : input;
    return Array.isArray(arr) && arr.length > 0 && arr.length <= 8
      && arr.every(v => typeof v === "string" && v.length >= 6 && v.length <= 256 && ICE_URL_RE.test(v))
      ? { ok: true, value: [...arr] } : E.rejected("invalid_value", path);
  },
  username: E.optional(iceCred), credential: E.optional(iceCred), expiresAt: E.optional(E.nonNegativeInt),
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
  const active = servers.filter(s => s.expiresAt === undefined || s.expiresAt > now).map(s => ({ ...s, urls: [...s.urls] }));
  if (!active.length) return { iceServers: cloneDefaults() };
  const minExp = active.reduce((m, s) => s.expiresAt !== undefined ? Math.min(m, s.expiresAt) : m, Infinity);
  return Number.isFinite(minExp) ? { iceServers: active, expiresAt: minExp } : { iceServers: active };
}
export const isTurnIceUrl = (raw: string): boolean => /^turns?:/i.test(raw) && ICE_URL_RE.test(raw);
export function normalizeTurnIceServers(rawServers: readonly unknown[], expiresAt?: number): SignalIceServer[] {
  const out: SignalIceServer[] = [];
  for (const entry of rawServers) {
    const parsed = iceServerReader(entry, []);
    if (!parsed.ok) continue;
    const turnUrls = parsed.value.urls.filter(isTurnIceUrl);
    if (!turnUrls.length) continue;
    out.push({
      urls: turnUrls,
      ...(parsed.value.username !== undefined ? { username: parsed.value.username } : {}),
      ...(parsed.value.credential !== undefined ? { credential: parsed.value.credential } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : parsed.value.expiresAt !== undefined ? { expiresAt: parsed.value.expiresAt } : {}),
    });
    if (out.length >= 8) break;
  }
  return out;
}

// --- Sealed On-Demand TURN Ticket Codec (kpt1) ---
export interface SealedTurnTicketPayload {
  v: 1; roomId: string; deviceId: string; deviceHash: string;
  iceServers: SignalIceServer[]; policyMode: ActiveTurnPolicyMode; iat: number; exp: number;
}
const turnServersReader: E.Reader<SignalIceServer[]> = (input, path) => {
  if (!Array.isArray(input) || !input.length || input.length > 8) return E.rejected("invalid_value", path);
  const out: SignalIceServer[] = [];
  for (let i = 0; i < input.length; i++) {
    const res = iceServerReader(input[i], [...path, String(i)]);
    if (!res.ok || !res.value.urls.every(isTurnIceUrl)) return E.rejected("invalid_value", [...path, String(i)]);
    out.push(res.value);
  }
  return { ok: true, value: out };
};
const turnTicketPayload = E.strictObject<SealedTurnTicketPayload>({
  v: E.oneOf<1>(1), roomId: b32, deviceId: E.identifierReader, deviceHash: E.sha256HexReader,
  iceServers: turnServersReader, policyMode: E.oneOf<ActiveTurnPolicyMode>("normal", "text_only"),
  iat: E.nonNegativeInt, exp: E.nonNegativeInt,
});
export const { seal: sealTurnTicket, unseal: unsealTurnTicket } = makeSealer(
  "kpt1", "kulo.p2p-signal.turn-ticket.v1", turnTicketPayload, "invalid_turn_ticket",
  p => p.exp - p.iat <= MAX_TURN_TTL_SECONDS * 1000,
);
