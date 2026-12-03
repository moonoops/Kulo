// SPDX-License-Identifier: Apache-2.0

export type SignalEnv = "sandbox" | "production";
export type SignalPlatform = "ios" | "watchos" | "android";
export type SignalBundleId = "io.kulo.app" | "io.kulo.app.watchkitapp";
export type AttestPlatform = "apple_app_attest" | "google_play_integrity";

export interface AppleAppAttestProof {
  attestPlatform: "apple_app_attest";
  platform: "ios" | "watchos";
  bundleId: "io.kulo.app" | "io.kulo.app.watchkitapp";
  keyId: string;
  attestationObject?: string;
  assertion?: string;
}

export interface GooglePlayIntegrityProof {
  attestPlatform: "google_play_integrity";
  platform: "android";
  bundleId: "io.kulo.app";
  keyId: string;
  integrityToken: string;
}

export type HardwareAttestationProof = AppleAppAttestProof | GooglePlayIntegrityProof;

interface SignalGrantBase {
  challenge: string;
  env: SignalEnv;
  roomId: string;
  roomPublicKey: string;
  hubId: string;
  deviceId: string;
  spkiSHA256: string;
  roomEpoch: number;
  voucherExp: number;
  hubGrantVoucher: string;
  includeHubToken?: boolean;
}

export type SignalGrantRequest = SignalGrantBase & HardwareAttestationProof;

export interface SignalGrantResponse {
  clientSignalToken: string;
  hubSignalToken?: string;
  roomId: string;
  roomEpoch: number;
  expiresAt: number;
  grantGeneration: number;
}

export interface ClientSignalRevokeRequest {
  clientSignalToken: string;
}

export interface HubSignalRevokeTarget {
  deviceHash: string;
  grantGeneration: number;
  expiresAt?: number;
}

export interface HubSignalRevokeRequest {
  hubSignalToken: string;
  roomId: string;
  roomPublicKey: string;
  target?: HubSignalRevokeTarget;
  bumpRoomEpoch?: boolean;
  minRoomEpoch?: number;
  ts: number;
  nonce: string;
  signature: string;
}

export type SignalRevokeRequest = ClientSignalRevokeRequest | HubSignalRevokeRequest;

export interface PairingSessionRequest {
  hubId: string;
  spkiSHA256: string;
  joinSecretHash: string;
}

interface PairingJoinBase {
  sessionId: string;
  inviteProof: string;
  challenge: string;
  env: SignalEnv;
}

export type PairingJoinRequest = PairingJoinBase & HardwareAttestationProof;

export interface SignalValidationError {
  code: "invalid_type" | "invalid_value" | "missing_field" | "unknown_field";
  path: string[];
}

export type SignalValidation<T> =
  | { ok: true; value: T }
  | { ok: false; error: SignalValidationError };

type Reader<T> = (input: unknown, path: string[]) => SignalValidation<T>;
type Optional<T> = { optional: Reader<T> };
type Fields<T> = {
  [K in keyof T]-?: undefined extends T[K] ? Optional<Exclude<T[K], undefined>> : Reader<T[K]>;
};

function rejected(code: SignalValidationError["code"], path: string[]) {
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

export function isCanonicalBase64Url(text: string, minBytes: number, maxBytes: number): boolean {
  const size = text.length;
  if (size < Math.ceil(minBytes * 4 / 3) || size > Math.ceil(maxBytes * 4 / 3)) return false;
  if (/[^A-Za-z0-9_-]/.test(text)) return false;
  const tail = size % 4;
  if (tail === 1) return false;
  const lastDigit = base64UrlAlphabet.indexOf(text.charAt(size - 1));
  if (tail === 2) return (lastDigit & 15) === 0;
  if (tail === 3) return (lastDigit & 3) === 0;
  return true;
}

function base64Url(minBytes: number, maxBytes: number): Reader<string> {
  return textMatching(value => isCanonicalBase64Url(value, minBytes, maxBytes));
}

function isSealedTokenFormat(value: string, expectedPrefix: "kps1" | "kpp1"): boolean {
  const maxLength = expectedPrefix.length + 1 + 64 + 1 + Math.ceil(4096 * 4 / 3);
  if (value.length > maxLength) return false;
  const [prefix, kid, body, ...rest] = value.split(".");
  return prefix === expectedPrefix && kid !== undefined && /^[A-Za-z0-9_-]{1,64}$/.test(kid)
    && body !== undefined && isCanonicalBase64Url(body, 29, 4096) && rest.length === 0;
}

export function isKps1TokenFormat(value: string): boolean {
  return isSealedTokenFormat(value, "kps1");
}

export function isKpp1TokenFormat(value: string): boolean {
  return isSealedTokenFormat(value, "kpp1");
}

const kps1Token = textMatching(isKps1TokenFormat);
const sha256Hex = textMatching(value => /^[0-9a-f]{64}$/.test(value));
const identifier = textMatching(value => /^[A-Za-z0-9._-]{1,128}$/.test(value));
const appleKeyId = textMatching(value => /^[A-Za-z0-9+/]{43}=$/.test(value) && btoa(atob(value)) === value);
const androidKeyId = textMatching(value => /^[A-Za-z0-9_-]{22,128}$/.test(value) || (/^[A-Za-z0-9+/]{43}=$/.test(value) && btoa(atob(value)) === value));
const playIntegrityToken = textMatching(value => value.length >= 16 && value.length <= 16_384 && /^[A-Za-z0-9._-]+$/.test(value));
const signalEnv = oneOf<SignalEnv>("sandbox", "production");
const boolean = oneOf(true, false);
const positiveInt = integer(1);
const nonNegativeInt = integer(0);

const appleProofFields = {
  attestPlatform: oneOf<"apple_app_attest">("apple_app_attest"),
  platform: oneOf<"ios" | "watchos">("ios", "watchos"),
  bundleId: oneOf<"io.kulo.app" | "io.kulo.app.watchkitapp">("io.kulo.app", "io.kulo.app.watchkitapp"),
  keyId: appleKeyId,
  attestationObject: optional(base64Url(1, 65_536)),
  assertion: optional(base64Url(1, 65_536)),
};

const androidProofFields = {
  attestPlatform: oneOf<"google_play_integrity">("google_play_integrity"),
  platform: oneOf<"android">("android"),
  bundleId: oneOf<"io.kulo.app">("io.kulo.app"),
  keyId: androidKeyId,
  integrityToken: playIntegrityToken,
};

const grantBaseFields = {
  challenge: base64Url(16, 128),
  env: signalEnv,
  roomId: base64Url(32, 32),
  roomPublicKey: base64Url(32, 32),
  hubId: identifier,
  deviceId: identifier,
  spkiSHA256: sha256Hex,
  roomEpoch: positiveInt,
  voucherExp: nonNegativeInt,
  hubGrantVoucher: base64Url(64, 64),
  includeHubToken: optional(boolean),
};

const appleGrantReader = strictObject<SignalGrantBase & AppleAppAttestProof>({
  ...grantBaseFields,
  ...appleProofFields,
});

const androidGrantReader = strictObject<SignalGrantBase & GooglePlayIntegrityProof>({
  ...grantBaseFields,
  ...androidProofFields,
});

function checkAppleProof<T extends AppleAppAttestProof>(result: SignalValidation<T>): SignalValidation<T> {
  if (!result.ok) return result;
  const expectedBundle = result.value.platform === "ios" ? "io.kulo.app" : "io.kulo.app.watchkitapp";
  if (result.value.bundleId !== expectedBundle) return rejected("invalid_value", ["bundleId"]);
  const hasAttest = result.value.attestationObject !== undefined;
  const hasAssert = result.value.assertion !== undefined;
  if (hasAttest === hasAssert) return rejected(hasAttest ? "invalid_value" : "missing_field", ["attestationObject"]);
  return result;
}

export function validateSignalGrantRequest(input: unknown): SignalValidation<SignalGrantRequest> {
  if (!isRecord(input)) return rejected("invalid_type", []);
  const platform = Object.getOwnPropertyDescriptor(input, "attestPlatform")?.value;
  if (platform === undefined) return rejected("missing_field", ["attestPlatform"]);
  if (platform === "apple_app_attest") return checkAppleProof(appleGrantReader(input, []));
  if (platform === "google_play_integrity") return androidGrantReader(input, []);
  return rejected(typeof platform === "string" ? "invalid_value" : "invalid_type", ["attestPlatform"]);
}

const clientRevokeReader = strictObject<ClientSignalRevokeRequest>({
  clientSignalToken: kps1Token,
});

const revokeTargetReader = strictObject<HubSignalRevokeTarget>({
  deviceHash: sha256Hex,
  grantGeneration: positiveInt,
  expiresAt: optional(nonNegativeInt),
});

const hubRevokeReader = strictObject<HubSignalRevokeRequest>({
  hubSignalToken: kps1Token,
  roomId: base64Url(32, 32),
  roomPublicKey: base64Url(32, 32),
  target: optional(revokeTargetReader),
  bumpRoomEpoch: optional(boolean),
  minRoomEpoch: optional(positiveInt),
  ts: positiveInt,
  nonce: textMatching(value => /^[A-Za-z0-9_-]{16,64}$/.test(value)),
  signature: base64Url(64, 64),
});

export function validateSignalRevokeRequest(input: unknown): SignalValidation<SignalRevokeRequest> {
  if (!isRecord(input)) return rejected("invalid_type", []);
  if (Object.hasOwn(input, "clientSignalToken")) return clientRevokeReader(input, []);
  if (Object.hasOwn(input, "hubSignalToken")) {
    const parsed = hubRevokeReader(input, []);
    if (!parsed.ok) return parsed;
    if (!parsed.value.target && parsed.value.bumpRoomEpoch !== true && parsed.value.minRoomEpoch === undefined) {
      return rejected("missing_field", ["target"]);
    }
    return parsed;
  }
  return rejected("missing_field", ["clientSignalToken"]);
}

const pairingSessionReader = strictObject<PairingSessionRequest>({
  hubId: identifier,
  spkiSHA256: sha256Hex,
  joinSecretHash: sha256Hex,
});

export function validatePairingSessionRequest(input: unknown): SignalValidation<PairingSessionRequest> {
  return pairingSessionReader(input, []);
}

const pairingJoinBaseFields = {
  sessionId: base64Url(16, 16),
  inviteProof: textMatching(value => value.length >= 16 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)),
  challenge: base64Url(16, 128),
  env: signalEnv,
};

const applePairingJoinReader = strictObject<PairingJoinBase & AppleAppAttestProof>({
  ...pairingJoinBaseFields,
  ...appleProofFields,
});

const androidPairingJoinReader = strictObject<PairingJoinBase & GooglePlayIntegrityProof>({
  ...pairingJoinBaseFields,
  ...androidProofFields,
});

export function validatePairingJoinRequest(input: unknown): SignalValidation<PairingJoinRequest> {
  if (!isRecord(input)) return rejected("invalid_type", []);
  const platform = Object.getOwnPropertyDescriptor(input, "attestPlatform")?.value;
  if (platform === undefined) return rejected("missing_field", ["attestPlatform"]);
  if (platform === "apple_app_attest") return checkAppleProof(applePairingJoinReader(input, []));
  if (platform === "google_play_integrity") return androidPairingJoinReader(input, []);
  return rejected(typeof platform === "string" ? "invalid_value" : "invalid_type", ["attestPlatform"]);
}
