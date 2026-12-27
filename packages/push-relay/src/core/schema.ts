// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";

export type RelayErrorCode =
  | "invalid_request" | "not_found" | "method_not_allowed" | "payload_too_large"
  | "invalid_challenge" | "invalid_attestation" | "invalid_assertion" | "sandbox_disabled"
  | "invalid_register_secret" | "key_already_attested" | "unknown_key"
  | "key_scope_mismatch" | "stale_assertion_counter" | "rate_limited"
  | "invalid_relay_token" | "relay_token_expired" | "relay_token_revoked"
  | "apns_circuit_open" | "apns_transport_error" | "internal_error";
export class RelayError extends E.EdgeHttpError<RelayErrorCode> {}

export const PUSH_RELAY_BODY_LIMIT = 6144;
export const PUSH_RELAY_ATTEST_BODY_LIMIT = 96 * 1024;
export const MAX_RELAY_ENC_CT_DECODED_BYTES = 2700;
export const APNS_MAX_PAYLOAD_BYTES = 4096;
export const PUSH_RELAY_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const PUSH_RELAY_SANDBOX_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const pushRelayTokenTtlForEnv = (env: E.EdgeEnv) => (env === "sandbox" ? PUSH_RELAY_SANDBOX_TOKEN_TTL_MS : PUSH_RELAY_TOKEN_TTL_MS);
export const fitsApnsPayloadBudget = (payload: object | string) =>
  E.utf8Encode(typeof payload === "string" ? payload : JSON.stringify(payload)).byteLength <= APNS_MAX_PAYLOAD_BYTES;

export interface PushRelayEncryptedEnvelope { v?: 1; alg: "A256GCM"; kid: string; kv: number; iv: string; ct: string }
interface PushRelaySendFields { relayToken: string; collapseIdHash: string; expiration?: number; notificationId: string; enc?: PushRelayEncryptedEnvelope }
export interface PushRelayAlertRequest extends PushRelaySendFields {
  pushType: "e2ee_alert"; locale: "zh" | "en"; urgent: boolean; badge?: number;
  category: "KULO_HUB_NOTIFICATION" | "KULO_TICKET_ATTENTION" | "KULO_PROACTIVE_PUSH";
}
export interface PushRelayBackgroundRequest extends PushRelaySendFields { pushType: "e2ee_background" }
export type PushRelaySendRequest = PushRelayAlertRequest | PushRelayBackgroundRequest;
export interface PushRelaySendResponse { ok: boolean; status: number; reason?: string; apnsId?: string; timestamp?: number; retryAfterMs?: number }
interface PushRelayDeviceRegistration {
  challenge: string; kind: "device"; env: E.EdgeEnv; platform: E.ApplePlatform; bundleId: E.AppleBundleId; apnsToken: string; keyId: string;
}
export interface PushRelayAttestRequest extends PushRelayDeviceRegistration { attestationObject: string }
export interface PushRelayAssertRequest extends PushRelayDeviceRegistration { assertion: string }
export interface PushRelayAttestResponse { relayToken: string; expiresAt: number; grantGeneration: number }
export interface PushRelayRevokeRequest { relayToken: string }
export interface PushRelayRevokeResponse { ok: true }
export interface PushRelayErrorResponse { ok: false; code: string; retryAfterMs?: number }
export type PushRelayValidation<T> = E.ValidationResult<T>;
export type RelayEnv = E.EdgeEnv;
export type RelayPlatform = E.ApplePlatform;
export type RelayBundleId = E.AppleBundleId;
type DeviceScope = Pick<PushRelayAttestRequest, "kind" | "apnsToken" | "env" | "bundleId" | "platform">;
export interface SealedRelayTokenPayload extends DeviceScope { v: 1; deviceHash: string; grantGeneration: number; iat: number; exp: number }

const relayToken = E.sealedTokenReader("kpr1");
const encryptedEnvelope = E.strictObject<PushRelayEncryptedEnvelope>({
  v: E.optional(E.oneOf(1)), alg: E.oneOf("A256GCM"), kid: E.textMatching(/^[A-Za-z0-9_-]{1,128}$/),
  kv: E.positiveInt, iv: E.base64Url(12, 12), ct: E.base64Url(16, MAX_RELAY_ENC_CT_DECODED_BYTES),
});
const commonSendFields = {
  relayToken, collapseIdHash: E.textMatching(/^(?:hub|blocked)\.h\.[0-9a-f]{48}$/), expiration: E.optional(E.nonNegativeInt),
  notificationId: E.textMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i),
  enc: E.optional(encryptedEnvelope),
};
const sendReq = E.taggedUnion<PushRelaySendRequest>("pushType", {
  e2ee_alert: E.strictObject<PushRelayAlertRequest>({
    ...commonSendFields, pushType: E.oneOf("e2ee_alert"), locale: E.oneOf("zh", "en"), urgent: E.booleanReader,
    badge: E.optional(E.integer(0, 99)), category: E.oneOf("KULO_HUB_NOTIFICATION", "KULO_TICKET_ATTENTION", "KULO_PROACTIVE_PUSH"),
  }),
  e2ee_background: E.strictObject<PushRelayBackgroundRequest>({ ...commonSendFields, pushType: E.oneOf("e2ee_background") }),
});
const sendResp = E.strictObject<PushRelaySendResponse>({
  ok: E.booleanReader, status: E.integer(100, 599), reason: E.optional(E.textMatching(/^[A-Za-z][A-Za-z0-9_]{0,127}$/)),
  apnsId: E.optional(E.textMatching(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i)),
  timestamp: E.optional(E.nonNegativeInt), retryAfterMs: E.optional(E.nonNegativeInt),
});
const scopeFields = {
  kind: E.oneOf<"device">("device"), env: E.envReader, platform: E.applePlatformReader,
  bundleId: E.appleBundleReader, apnsToken: E.textMatching(/^(?:[0-9a-f]{2}){32,128}$/),
};
const regFields = { challenge: E.base64Url(16, 128), ...scopeFields, keyId: E.appleKeyIdReader };
const attestReq = E.strictObject<PushRelayAttestRequest>({ ...regFields, attestationObject: E.base64Url(1, 65_536) });
const assertReq = E.strictObject<PushRelayAssertRequest>({ ...regFields, assertion: E.base64Url(1, 65_536) });
const grantResp = E.strictObject<PushRelayAttestResponse>({ relayToken, expiresAt: E.nonNegativeInt, grantGeneration: E.positiveInt });
const sealedPayloadReader = E.strictObject<SealedRelayTokenPayload>({
  v: E.oneOf(1), ...scopeFields, deviceHash: E.sha256HexReader, grantGeneration: E.positiveInt, iat: E.nonNegativeInt, exp: E.nonNegativeInt,
});

export const validatePushRelayEncryptedEnvelope = E.validator(encryptedEnvelope);
export const validatePushRelaySendRequest = E.validator(sendReq);
export function validatePushRelaySendResponse(input: unknown): PushRelayValidation<PushRelaySendResponse> {
  const res = sendResp(input, []);
  return res.ok && res.value.ok !== (res.value.status === 200) ? E.rejected("invalid_value", ["ok"]) : res;
}
export const validatePushRelayAttestRequest = (input: unknown) => E.checkAppleScope(attestReq(input, []));
export const validatePushRelayAssertRequest = (input: unknown) => E.checkAppleScope(assertReq(input, []));
export const validatePushRelayAttestResponse = E.validator(grantResp);
export const validatePushRelayAssertResponse = validatePushRelayAttestResponse;
export const validatePushRelayRevokeRequest = E.validator(E.strictObject<PushRelayRevokeRequest>({ relayToken }));
export const validatePushRelayRevokeResponse = E.validator(E.strictObject<PushRelayRevokeResponse>({ ok: E.oneOf(true) }));
export const validatePushRelayErrorResponse = E.validator(E.strictObject<PushRelayErrorResponse>({
  ok: E.oneOf(false), code: E.textMatching(/^[a-z][a-z0-9_]{0,63}$/), retryAfterMs: E.optional(E.nonNegativeInt),
}));

// --- Sealed Relay Token & APNs Payload Templates ---
export const { seal: sealRelayToken, unseal: unsealRelayToken } = E.createTokenSealer<SealedRelayTokenPayload>({
  prefix: "kpr1", aadPrefix: "kulo.push-relay.token.v1", isFormat: v => E.isSealedTokenFormat(v, "kpr1"),
  isPayload(v): v is SealedRelayTokenPayload {
    const res = E.checkAppleScope(sealedPayloadReader(v, []));
    return res.ok && res.value.iat <= res.value.exp;
  },
  invalidError: () => new RelayError(401, "invalid_relay_token"),
  expiredError: () => new RelayError(401, "relay_token_expired"),
});
export const deriveDeviceHash = (attestKeyId: string) => E.deriveAppleDeviceHash("kulo.push-relay.device.v1", attestKeyId);
export const deriveGrantRevocationKey = (deviceHash: string, grantGen: number) =>
  E.formatGrantRevocationKey(deviceHash, grantGen, () => new RelayError(401, "invalid_relay_token"));
export async function issueSealedRelayGrant(
  ring: E.SealKeyRing, reg: DeviceScope & { keyId: string }, grantGeneration: number, now = Date.now(),
): Promise<PushRelayAttestResponse> {
  const { kind, apnsToken, env, bundleId, platform } = reg;
  const deviceHash = await deriveDeviceHash(reg.keyId);
  const expiresAt = now + pushRelayTokenTtlForEnv(env);
  const relayToken = await sealRelayToken(ring, {
    v: 1, kind, apnsToken, env, bundleId, platform, deviceHash, grantGeneration, iat: now, exp: expiresAt,
  }, now);
  return { relayToken, expiresAt, grantGeneration };
}
/** Keep the wire order stable for clients that measure the serialized template. */
export function buildApnsPushPayload(input: PushRelaySendRequest) {
  const checked = validatePushRelaySendRequest(input);
  if (!checked.ok) throw new RelayError(400, "invalid_request");
  const req = checked.value;
  const enc = req.enc;
  const aps = req.pushType === "e2ee_background" ? { "content-available": 1 } : {
    alert: { title: "Kulo", body: req.locale === "zh" ? "你有一条新通知。" : "You have a new notification." },
    category: req.category, ...(req.badge === undefined ? {} : { badge: req.badge }),
    sound: "default", "interruption-level": req.urgent ? "time-sensitive" : "active", "mutable-content": enc ? 1 : 0,
  };
  const payload = {
    aps,
    kulo: {
      v: 2, id: req.notificationId, cid: req.collapseIdHash,
      ...(enc ? { enc: { v: 1, alg: enc.alg, kid: enc.kid, kv: enc.kv, iv: enc.iv, ct: enc.ct } } : {}),
    },
  };
  if (!fitsApnsPayloadBudget(payload)) throw new RelayError(413, "payload_too_large");
  return payload;
}
export function buildApnsPushHeaders(req: PushRelaySendRequest, sealed: SealedRelayTokenPayload): Record<string, string> {
  const alert = req.pushType === "e2ee_alert";
  return {
    "apns-topic": sealed.bundleId, "apns-push-type": alert ? "alert" : "background",
    "apns-priority": alert ? "10" : "5", "apns-collapse-id": req.collapseIdHash, "apns-id": req.notificationId,
    // Never let Apple choose a retention window for a visible alert.
    ...(req.expiration === undefined && !alert ? {} : { "apns-expiration": String(req.expiration ?? 0) }),
  };
}
