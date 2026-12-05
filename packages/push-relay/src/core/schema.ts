// SPDX-License-Identifier: Apache-2.0
import {
  appleKeyIdReader, base64Url, booleanReader, createSealKeyRing, deriveAppleDeviceHash,
  EdgeHttpError, formatGrantRevocationKey, integer, isRecord, isSealedTokenFormat, nonNegativeInt,
  oneOf, optional, parseSealKeyRing, positiveInt, readBoundedJson, rejected, sealAesGcmToken,
  strictObject, textMatching, unsealAesGcmToken, utf8Encode,
  type Reader, type SealKeyRing, type SealTokenCodec, type ValidationError, type ValidationResult,
} from "@kulo/edge-core";

export { createSealKeyRing, parseSealKeyRing, type SealKeyRing };

export type RelayErrorCode =
  | "invalid_request" | "not_found" | "method_not_allowed" | "payload_too_large"
  | "invalid_challenge" | "invalid_attestation" | "invalid_assertion" | "sandbox_disabled"
  | "invalid_register_secret" | "key_already_attested" | "unknown_key"
  | "key_scope_mismatch" | "stale_assertion_counter" | "rate_limited"
  | "invalid_relay_token" | "relay_token_expired" | "relay_token_revoked"
  | "apns_circuit_open" | "apns_transport_error" | "internal_error";

export class RelayError extends EdgeHttpError<RelayErrorCode> {}

export const PUSH_RELAY_BODY_LIMIT = 6144;
export const PUSH_RELAY_ATTEST_BODY_LIMIT = 96 * 1024;
export const MAX_RELAY_ENC_CT_DECODED_BYTES = 2700;
export const APNS_MAX_PAYLOAD_BYTES = 4096;
export const PUSH_RELAY_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export const readRelayJson = (request: Request, limit: number): Promise<unknown> =>
  readBoundedJson(request, limit, () => new RelayError(413, "payload_too_large"), () => new RelayError(400, "invalid_request"));

export const fitsApnsPayloadBudget = (payload: object | string): boolean =>
  utf8Encode(typeof payload === "string" ? payload : JSON.stringify(payload)).byteLength <= APNS_MAX_PAYLOAD_BYTES;

export interface PushRelayEncryptedEnvelope {
  v?: 1; alg: "A256GCM"; kid: string; kv: number; iv: string; ct: string;
}
interface PushRelaySendFields {
  relayToken: string; collapseIdHash: string; expiration?: number; notificationId: string; enc?: PushRelayEncryptedEnvelope;
}
export interface PushRelayAlertRequest extends PushRelaySendFields {
  pushType: "e2ee_alert"; locale: "zh" | "en"; urgent: boolean; badge?: number;
  category: "KULO_HUB_NOTIFICATION" | "KULO_TICKET_ATTENTION" | "KULO_PROACTIVE_PUSH";
}
export interface PushRelayBackgroundRequest extends PushRelaySendFields { pushType: "e2ee_background" }
export type PushRelaySendRequest = PushRelayAlertRequest | PushRelayBackgroundRequest;
export interface PushRelaySendResponse {
  ok: boolean; status: number; reason?: string; apnsId?: string; timestamp?: number; retryAfterMs?: number;
}
interface PushRelayDeviceRegistration {
  challenge: string; kind: "device"; env: "sandbox" | "production"; platform: "ios" | "watchos";
  bundleId: "io.kulo.app" | "io.kulo.app.watchkitapp"; apnsToken: string; keyId: string;
}
export interface PushRelayAttestRequest extends PushRelayDeviceRegistration { attestationObject: string }
export interface PushRelayAssertRequest extends PushRelayDeviceRegistration { assertion: string }
export interface PushRelayAttestResponse { relayToken: string; expiresAt: number; grantGeneration: number }
export type PushRelayAssertResponse = PushRelayAttestResponse;
export interface PushRelayRevokeRequest { relayToken: string }
export interface PushRelayRevokeResponse { ok: true }
export interface PushRelayErrorResponse { ok: false; code: string; retryAfterMs?: number }
export type PushRelayValidationError = ValidationError;
export type PushRelayValidation<T> = ValidationResult<T>;
export type RelayEnv = PushRelayAttestRequest["env"];
export type RelayPlatform = PushRelayAttestRequest["platform"];
export type RelayBundleId = PushRelayAttestRequest["bundleId"];
type DeviceScope = Pick<PushRelayAttestRequest, "kind" | "apnsToken" | "env" | "bundleId" | "platform">;
export interface SealedRelayTokenPayload extends DeviceScope {
  v: 1; deviceHash: string; grantGeneration: number; iat: number; exp: number;
}

const relayToken = textMatching(v => isSealedTokenFormat(v, "kpr1"));
const apnsTokenReader = textMatching(v => /^(?:[0-9a-f]{2}){32,128}$/.test(v));
const encryptedEnvelope = strictObject<PushRelayEncryptedEnvelope>({
  v: optional(oneOf(1)), alg: oneOf("A256GCM"),
  kid: textMatching(v => /^[A-Za-z0-9_-]{1,128}$/.test(v)),
  kv: positiveInt, iv: base64Url(12, 12), ct: base64Url(16, MAX_RELAY_ENC_CT_DECODED_BYTES),
});
const commonSendFields = {
  relayToken,
  collapseIdHash: textMatching(v => /^(?:hub|blocked)\.h\.[0-9a-f]{48}$/.test(v)),
  expiration: optional(nonNegativeInt),
  notificationId: textMatching(v => /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(v)),
  enc: optional(encryptedEnvelope),
};
const alertReq = strictObject<PushRelayAlertRequest>({
  ...commonSendFields, pushType: oneOf("e2ee_alert"), locale: oneOf("zh", "en"), urgent: booleanReader,
  badge: optional(integer(0, 99)),
  category: oneOf("KULO_HUB_NOTIFICATION", "KULO_TICKET_ATTENTION", "KULO_PROACTIVE_PUSH"),
});
const bgReq = strictObject<PushRelayBackgroundRequest>({ ...commonSendFields, pushType: oneOf("e2ee_background") });
const sendResp = strictObject<PushRelaySendResponse>({
  ok: booleanReader, status: integer(100, 599),
  reason: optional(textMatching(v => /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(v))),
  apnsId: optional(textMatching(v => /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(v))),
  timestamp: optional(nonNegativeInt), retryAfterMs: optional(nonNegativeInt),
});
const scopeFields = {
  kind: oneOf("device"), env: oneOf<RelayEnv>("sandbox", "production"),
  platform: oneOf<RelayPlatform>("ios", "watchos"),
  bundleId: oneOf<RelayBundleId>("io.kulo.app", "io.kulo.app.watchkitapp"),
  apnsToken: apnsTokenReader,
};
const regFields = { challenge: base64Url(16, 128), ...scopeFields, keyId: appleKeyIdReader };
const attestReq = strictObject<PushRelayAttestRequest>({ ...regFields, attestationObject: base64Url(1, 65_536) });
const assertReq = strictObject<PushRelayAssertRequest>({ ...regFields, assertion: base64Url(1, 65_536) });
const grantResp = strictObject<PushRelayAttestResponse>({ relayToken, expiresAt: nonNegativeInt, grantGeneration: positiveInt });
const revokeReq = strictObject<PushRelayRevokeRequest>({ relayToken });
const revokeResp = strictObject<PushRelayRevokeResponse>({ ok: oneOf(true) });
const errorResp = strictObject<PushRelayErrorResponse>({
  ok: oneOf(false), code: textMatching(v => /^[a-z][a-z0-9_]{0,63}$/.test(v)), retryAfterMs: optional(nonNegativeInt),
});
const sealedPayloadReader = strictObject<SealedRelayTokenPayload>({
  v: oneOf(1), ...scopeFields,
  deviceHash: textMatching(v => /^[0-9a-f]{64}$/.test(v)),
  grantGeneration: positiveInt, iat: nonNegativeInt, exp: nonNegativeInt,
});

function checkScope<T extends { platform: RelayPlatform; bundleId: RelayBundleId }>(res: PushRelayValidation<T>) {
  if (!res.ok) return res;
  return res.value.bundleId === (res.value.platform === "ios" ? "io.kulo.app" : "io.kulo.app.watchkitapp")
    ? res : rejected("invalid_value", ["bundleId"]);
}

export const validatePushRelayEncryptedEnvelope = (input: unknown) => encryptedEnvelope(input, []);
export function validatePushRelaySendRequest(input: unknown): PushRelayValidation<PushRelaySendRequest> {
  if (!isRecord(input)) return rejected("invalid_type", []);
  const pt = Object.getOwnPropertyDescriptor(input, "pushType");
  if (!pt) return rejected("missing_field", ["pushType"]);
  if (pt.value === "e2ee_alert") return alertReq(input, []);
  if (pt.value === "e2ee_background") return bgReq(input, []);
  return rejected(typeof pt.value === "string" ? "invalid_value" : "invalid_type", ["pushType"]);
}
export function validatePushRelaySendResponse(input: unknown): PushRelayValidation<PushRelaySendResponse> {
  const res = sendResp(input, []);
  return res.ok && res.value.ok !== (res.value.status === 200) ? rejected("invalid_value", ["ok"]) : res;
}
export const validatePushRelayAttestRequest = (input: unknown) => checkScope(attestReq(input, []));
export const validatePushRelayAssertRequest = (input: unknown) => checkScope(assertReq(input, []));
export const validatePushRelayAttestResponse = (input: unknown) => grantResp(input, []);
export const validatePushRelayAssertResponse = (input: unknown) => grantResp(input, []);
export const validatePushRelayRevokeRequest = (input: unknown) => revokeReq(input, []);
export const validatePushRelayRevokeResponse = (input: unknown) => revokeResp(input, []);
export const validatePushRelayErrorResponse = (input: unknown) => errorResp(input, []);

// --- Sealed Relay Token & APNs Payload Templates ---

const relayCodec: SealTokenCodec<SealedRelayTokenPayload> = {
  prefix: "kpr1",
  aadPrefix: "kulo.push-relay.token.v1",
  isFormat: token => revokeReq({ relayToken: token }, []).ok,
  isPayload(value): value is SealedRelayTokenPayload {
    const res = checkScope(sealedPayloadReader(value, []));
    return res.ok && res.value.iat <= res.value.exp;
  },
  invalidError: () => new RelayError(401, "invalid_relay_token"),
  expiredError: () => new RelayError(401, "relay_token_expired"),
};

export const deriveDeviceHash = (attestKeyId: string) => deriveAppleDeviceHash("kulo.push-relay.device.v1", attestKeyId);
export const deriveGrantRevocationKey = (deviceHash: string, grantGeneration: number) =>
  formatGrantRevocationKey(deviceHash, grantGeneration, () => new RelayError(401, "invalid_relay_token"));
export const sealRelayToken = (ring: SealKeyRing, payload: SealedRelayTokenPayload, now = Date.now()) =>
  sealAesGcmToken(ring, payload, relayCodec, now);
export const unsealRelayToken = (ring: SealKeyRing, token: string, now = Date.now()) =>
  unsealAesGcmToken(ring, token, relayCodec, now);

export async function issueSealedRelayGrant(
  ring: SealKeyRing, reg: DeviceScope & { keyId: string }, grantGeneration: number, now = Date.now(),
): Promise<PushRelayAttestResponse> {
  const { kind, apnsToken, env, bundleId, platform } = reg;
  const deviceHash = await deriveDeviceHash(reg.keyId);
  const expiresAt = now + PUSH_RELAY_TOKEN_TTL_MS;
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
    category: req.category,
    ...(req.badge === undefined ? {} : { badge: req.badge }),
    sound: "default",
    "interruption-level": req.urgent ? "time-sensitive" : "active",
    "mutable-content": enc ? 1 : 0,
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
    ...(req.expiration === undefined ? {} : { "apns-expiration": String(req.expiration) }),
  };
}
