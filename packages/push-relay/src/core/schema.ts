export const MAX_RELAY_ENC_CT_DECODED_BYTES = 2700;
export const APNS_MAX_PAYLOAD_BYTES = 4096;

const utf8 = new TextEncoder();
/** Check the serialized APNs body after applying the relay's localized template. */
export function fitsApnsPayloadBudget(payload: object | string): boolean {
  const json = typeof payload === "string" ? payload : JSON.stringify(payload);
  return utf8.encode(json).byteLength <= APNS_MAX_PAYLOAD_BYTES;
}

export interface PushRelayEncryptedEnvelope {
  v?: 1;
  alg: "A256GCM";
  kid: string;
  kv: number;
  iv: string;
  ct: string;
}

interface PushRelaySendFields {
  relayToken: string;
  collapseIdHash: string;
  expiration?: number;
  notificationId: string;
  enc?: PushRelayEncryptedEnvelope;
}

export interface PushRelayAlertRequest extends PushRelaySendFields {
  pushType: "e2ee_alert";
  locale: "zh" | "en";
  urgent: boolean;
  badge?: number;
  category: "KULO_HUB_NOTIFICATION" | "KULO_TICKET_ATTENTION" | "KULO_PROACTIVE_PUSH";
}

export interface PushRelayBackgroundRequest extends PushRelaySendFields {
  pushType: "e2ee_background";
}

export type PushRelaySendRequest = PushRelayAlertRequest | PushRelayBackgroundRequest;

export interface PushRelaySendResponse {
  ok: boolean;
  status: number;
  reason?: string;
  apnsId?: string;
  timestamp?: number;
  retryAfterMs?: number;
}

interface PushRelayDeviceRegistration {
  challenge: string;
  kind: "device";
  env: "sandbox" | "production";
  platform: "ios" | "watchos";
  bundleId: "io.kulo.app" | "io.kulo.app.watchkitapp";
  apnsToken: string;
  keyId: string;
}

export interface PushRelayAttestRequest extends PushRelayDeviceRegistration {
  attestationObject: string;
}

export interface PushRelayAssertRequest extends PushRelayDeviceRegistration {
  assertion: string;
}

export interface PushRelayAttestResponse {
  relayToken: string;
  expiresAt: number;
  grantGeneration: number;
}

export type PushRelayAssertResponse = PushRelayAttestResponse;

export interface PushRelayRevokeRequest {
  relayToken: string;
}

export interface PushRelayRevokeResponse {
  ok: true;
}

export interface PushRelayErrorResponse {
  ok: false;
  code: string;
  retryAfterMs?: number;
}

export interface PushRelayValidationError {
  code: "invalid_type" | "invalid_value" | "missing_field" | "unknown_field";
  path: string[];
}

export type PushRelayValidation<T> =
  | { ok: true; value: T }
  | { ok: false; error: PushRelayValidationError };

type Reader<T> = (input: unknown, path: string[]) => PushRelayValidation<T>;
type Optional<T> = { optional: Reader<T> };
type Fields<T> = {
  [K in keyof T]-?: undefined extends T[K] ? Optional<Exclude<T[K], undefined>> : Reader<T[K]>;
};

function rejected(code: PushRelayValidationError["code"], path: string[]) {
  return { ok: false as const, error: { code, path } };
}

function optional<T>(reader: Reader<T>): Optional<T> {
  return { optional: reader };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strictObject<T extends object>(fields: Fields<T>): Reader<T> {
  const entries: [string, Reader<unknown> | Optional<unknown>][] = Object.entries(fields);
  return (input, path) => {
    if (!isRecord(input)) return rejected("invalid_type", path);
    for (const key of Reflect.ownKeys(input)) {
      if (typeof key !== "string" || !Object.hasOwn(fields, key)) {
        return rejected("unknown_field", [...path, String(key)]);
      }
    }

    const parsed: Record<string, unknown> = {};
    for (const [key, field] of entries) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      const fieldPath = [...path, key];
      if (!descriptor) {
        if (typeof field !== "function") continue;
        return rejected("missing_field", fieldPath);
      }
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return rejected("invalid_type", fieldPath);
      if (typeof field !== "function" && descriptor.value === undefined) {
        parsed[key] = undefined;
        continue;
      }
      const read = typeof field === "function" ? field : field.optional;
      const result = read(descriptor.value, fieldPath);
      if (!result.ok) return result;
      parsed[key] = result.value;
    }
    // Fields<T> requires a typed reader for every field. Return only their checked data.
    return { ok: true, value: parsed as T };
  };
}

function textMatching(accept: (value: string) => boolean): Reader<string> {
  return (input, path) => {
    if (typeof input !== "string") return rejected("invalid_type", path);
    return accept(input) ? { ok: true, value: input } : rejected("invalid_value", path);
  };
}

function integer(min: number, max: number = Number.MAX_SAFE_INTEGER): Reader<number> {
  return (input, path) => {
    if (typeof input !== "number") return rejected("invalid_type", path);
    if (!Number.isSafeInteger(input) || input < min || input > max) return rejected("invalid_value", path);
    return { ok: true, value: input };
  };
}

function oneOf<T extends string | number | boolean>(...allowed: T[]): Reader<T> {
  return (input, path) => {
    for (const value of allowed) {
      if (input === value) return { ok: true, value };
    }
    return rejected(typeof input === typeof allowed[0] ? "invalid_value" : "invalid_type", path);
  };
}

const base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function isBase64Url(text: string, minBytes: number, maxBytes: number): boolean {
  const size = text.length;
  if (size < Math.ceil(minBytes * 4 / 3) || size > Math.ceil(maxBytes * 4 / 3)) return false;
  if (/[^A-Za-z0-9_-]/.test(text)) return false;
  // An unpadded tail of 2 or 3 digits has 4 or 2 unused low bits; both must encode zero.
  const tail = size % 4;
  if (tail === 1) return false;
  const lastDigit = base64UrlAlphabet.indexOf(text.charAt(size - 1));
  if (tail === 2) return (lastDigit & 15) === 0;
  if (tail === 3) return (lastDigit & 3) === 0;
  return true;
}

function base64Url(minBytes: number, maxBytes: number): Reader<string> {
  return textMatching((value) => isBase64Url(value, minBytes, maxBytes));
}

const relayToken = textMatching((value) => {
  const maxLength = "kpr1.".length + 64 + 1 + Math.ceil(4096 * 4 / 3);
  if (value.length > maxLength) return false;
  const [version, sealKid, sealed, ...rest] = value.split(".");
  return version === "kpr1" && sealKid !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(sealKid)
    && sealed !== undefined && isBase64Url(sealed, 29, 4096) && rest.length === 0;
});

const nonnegativeInteger = integer(0);
const positiveInteger = integer(1);
const boolean = oneOf(true, false);
const encryptedEnvelope = strictObject<PushRelayEncryptedEnvelope>({
  v: optional(oneOf(1)),
  alg: oneOf("A256GCM"),
  kid: textMatching((value) => /^[A-Za-z0-9_-]{1,128}$/.test(value)),
  kv: positiveInteger,
  iv: base64Url(12, 12),
  ct: base64Url(16, MAX_RELAY_ENC_CT_DECODED_BYTES),
});

export function validatePushRelayEncryptedEnvelope(input: unknown): PushRelayValidation<PushRelayEncryptedEnvelope> {
  return encryptedEnvelope(input, []);
}

const commonSendFields = {
  relayToken,
  collapseIdHash: textMatching((value) => /^(?:hub|blocked)\.h\.[0-9a-f]{48}$/.test(value)),
  expiration: optional(nonnegativeInteger),
  notificationId: textMatching((value) => /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value)),
  enc: optional(encryptedEnvelope),
};

const alertRequest = strictObject<PushRelayAlertRequest>({
  ...commonSendFields,
  pushType: oneOf("e2ee_alert"),
  locale: oneOf("zh", "en"),
  urgent: boolean,
  badge: optional(integer(0, 99)),
  category: oneOf("KULO_HUB_NOTIFICATION", "KULO_TICKET_ATTENTION", "KULO_PROACTIVE_PUSH"),
});

const backgroundRequest = strictObject<PushRelayBackgroundRequest>({
  ...commonSendFields,
  pushType: oneOf("e2ee_background"),
});

export function validatePushRelaySendRequest(input: unknown): PushRelayValidation<PushRelaySendRequest> {
  if (!isRecord(input)) return rejected("invalid_type", []);
  const pushType = Object.getOwnPropertyDescriptor(input, "pushType");
  if (!pushType) return rejected("missing_field", ["pushType"]);
  if (pushType.value === "e2ee_alert") return alertRequest(input, []);
  if (pushType.value === "e2ee_background") return backgroundRequest(input, []);
  return rejected(typeof pushType.value === "string" ? "invalid_value" : "invalid_type", ["pushType"]);
}

const sendResponse = strictObject<PushRelaySendResponse>({
  ok: boolean,
  status: integer(100, 599),
  reason: optional(textMatching((value) => /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(value))),
  apnsId: optional(textMatching((value) => /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value))),
  timestamp: optional(nonnegativeInteger),
  retryAfterMs: optional(nonnegativeInteger),
});

export function validatePushRelaySendResponse(input: unknown): PushRelayValidation<PushRelaySendResponse> {
  const result = sendResponse(input, []);
  if (result.ok && result.value.ok !== (result.value.status === 200)) return rejected("invalid_value", ["ok"]);
  return result;
}

const registrationFields = {
  challenge: base64Url(16, 128),
  kind: oneOf("device"),
  env: oneOf("sandbox", "production"),
  platform: oneOf("ios", "watchos"),
  bundleId: oneOf("io.kulo.app", "io.kulo.app.watchkitapp"),
  apnsToken: textMatching((value) => /^(?:[0-9a-f]{2}){32,128}$/.test(value)),
  // Apple encodes the 32-byte key identifier with the standard alphabet and one padding character.
  keyId: textMatching((value) => /^[A-Za-z0-9+/]{43}=$/.test(value) && btoa(atob(value)) === value),
};

const attestRequest = strictObject<PushRelayAttestRequest>({ ...registrationFields, attestationObject: base64Url(1, 65_536) });
const assertRequest = strictObject<PushRelayAssertRequest>({ ...registrationFields, assertion: base64Url(1, 65_536) });

function validateRegistration<T extends PushRelayDeviceRegistration>(input: unknown, read: Reader<T>): PushRelayValidation<T> {
  const result = read(input, []);
  if (!result.ok) return result;
  const expectedBundle = result.value.platform === "ios" ? "io.kulo.app" : "io.kulo.app.watchkitapp";
  if (result.value.bundleId !== expectedBundle) return rejected("invalid_value", ["bundleId"]);
  return result;
}

export function validatePushRelayAttestRequest(input: unknown): PushRelayValidation<PushRelayAttestRequest> {
  return validateRegistration(input, attestRequest);
}

export function validatePushRelayAssertRequest(input: unknown): PushRelayValidation<PushRelayAssertRequest> {
  return validateRegistration(input, assertRequest);
}

const grant = strictObject<PushRelayAttestResponse>({ relayToken, expiresAt: nonnegativeInteger, grantGeneration: positiveInteger });

export function validatePushRelayAttestResponse(input: unknown): PushRelayValidation<PushRelayAttestResponse> {
  return grant(input, []);
}

export function validatePushRelayAssertResponse(input: unknown): PushRelayValidation<PushRelayAssertResponse> {
  return grant(input, []);
}

const revokeRequest = strictObject<PushRelayRevokeRequest>({ relayToken });
const revokeResponse = strictObject<PushRelayRevokeResponse>({ ok: oneOf(true) });
const errorResponse = strictObject<PushRelayErrorResponse>({
  ok: oneOf(false),
  code: textMatching((value) => /^[a-z][a-z0-9_]{0,63}$/.test(value)),
  retryAfterMs: optional(nonnegativeInteger),
});

export function validatePushRelayRevokeRequest(input: unknown): PushRelayValidation<PushRelayRevokeRequest> {
  return revokeRequest(input, []);
}

export function validatePushRelayRevokeResponse(input: unknown): PushRelayValidation<PushRelayRevokeResponse> {
  return revokeResponse(input, []);
}

export function validatePushRelayErrorResponse(input: unknown): PushRelayValidation<PushRelayErrorResponse> {
  return errorResponse(input, []);
}
