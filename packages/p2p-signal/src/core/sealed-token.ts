// SPDX-License-Identifier: Apache-2.0
import {
  base64Decode, base64UrlDecode, base64UrlEncode, concatBytes, hexEncode, sha256,
  toArrayBufferBytes, utf8Decode, utf8Encode,
} from "./base64.js";
import { SignalError } from "./errors.js";
import {
  isCanonicalBase64Url, isKpp1TokenFormat, isKps1TokenFormat,
  type AttestPlatform, type SignalEnv, type SignalPlatform,
} from "./schema.js";

export const PRODUCTION_SIGNAL_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const SANDBOX_SIGNAL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const PAIRING_SESSION_TTL_MS = 10 * 60 * 1000;

type ImportedKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type SealKeyMaterial = string | Uint8Array;

export interface SealKeyRing {
  readonly activeKid: string;
  getKey(kid: string): ImportedKey | undefined;
}

const maxCachedSealKeys = 32;
// Cache only resolved non-extractable AES-GCM CryptoKeys keyed by SHA-256 digest of raw bytes.
const cachedSealKeys = new Map<string, ImportedKey>();

async function importSealKey(bytes: Uint8Array<ArrayBuffer>): Promise<ImportedKey> {
  const digest = hexEncode(await sha256(bytes));
  const existing = cachedSealKeys.get(digest);
  if (existing) return existing;
  const imported = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  if (!cachedSealKeys.has(digest)) {
    if (cachedSealKeys.size >= maxCachedSealKeys) {
      const oldest = cachedSealKeys.keys().next().value;
      if (oldest !== undefined) cachedSealKeys.delete(oldest);
    }
    cachedSealKeys.set(digest, imported);
  }
  return cachedSealKeys.get(digest) ?? imported;
}

async function importRing(entries: Iterable<[string, SealKeyMaterial]>, activeKid?: string): Promise<SealKeyRing> {
  const keys = new Map<string, ImportedKey>();
  let first: string | undefined;
  for (const [kid, material] of entries) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(kid) || keys.has(kid)) throw new TypeError("invalid_seal_keys");
    const bytes = typeof material === "string" ? base64UrlDecode(material) : toArrayBufferBytes(material);
    if (bytes.length !== 32) throw new TypeError("invalid_seal_keys");
    keys.set(kid, await importSealKey(bytes));
    first ??= kid;
  }
  const active = activeKid ?? first;
  if (!active || !keys.has(active)) throw new TypeError("invalid_active_seal_key");
  return Object.freeze({ activeKid: active, getKey: (kid: string) => keys.get(kid) });
}

export function createSealKeyRing(
  keys: Readonly<Record<string, SealKeyMaterial>> | ReadonlyMap<string, SealKeyMaterial>,
  activeKid?: string,
): Promise<SealKeyRing> {
  return importRing(keys instanceof Map ? keys : Object.entries(keys), activeKid);
}

export async function parseSealKeyRing(setting: string, activeKid?: string): Promise<SealKeyRing> {
  const text = setting.trim();
  if (text.startsWith("{")) {
    const pairs: [string, string][] = [];
    const pair = /\s*("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*")\s*([,}])/gy;
    pair.lastIndex = 1;
    for (;;) {
      const match = pair.exec(text);
      if (!match) throw new TypeError("invalid_seal_keys");
      try {
        pairs.push([JSON.parse(match[1]!), JSON.parse(match[2]!)]);
      } catch {
        throw new TypeError("invalid_seal_keys");
      }
      if (match[3] === "}") {
        if (pair.lastIndex !== text.length) throw new TypeError("invalid_seal_keys");
        break;
      }
    }
    return importRing(pairs, activeKid);
  }
  const entries = text.split(",").map((pair): [string, string] => {
    const [kid, value, extra] = pair.split(":");
    if (!kid || !value || extra !== undefined) throw new TypeError("invalid_seal_keys");
    return [kid.trim(), value.trim()];
  });
  return importRing(entries, activeKid);
}

export interface SealedSignalTokenPayload {
  v: 1;
  scope: "hub" | "client";
  roomId: string;
  roomPublicKey?: string;
  hubId: string;
  deviceId?: string;
  deviceHash: string;
  spkiSHA256: string;
  roomEpoch: number;
  grantGeneration: number;
  env: SignalEnv;
  platform: SignalPlatform;
  iat: number;
  exp: number;
}

export interface SealedPairingTokenPayload {
  v: 1;
  scope: "pairing_hub" | "pairing_client";
  sessionId: string;
  hubId: string;
  spkiSHA256: string;
  deviceHash?: string;
  env?: SignalEnv;
  iat: number;
  exp: number;
}

const signalAad = (kid: string) => utf8Encode("kulo.p2p-signal.token.v1\0" + kid);
const pairingAad = (kid: string) => utf8Encode("kulo.p2p-signal.pairing.v1\0" + kid);

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSignalPayload(value: unknown): value is SealedSignalTokenPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const allowedKeys = new Set([
    "v", "scope", "roomId", "roomPublicKey", "hubId", "deviceId", "deviceHash",
    "spkiSHA256", "roomEpoch", "grantGeneration", "env", "platform", "iat", "exp",
  ]);
  for (const key of Object.keys(p)) {
    if (!allowedKeys.has(key)) return false;
  }
  if (p.v !== 1 || (p.scope !== "hub" && p.scope !== "client")) return false;
  if (typeof p.roomId !== "string" || !isCanonicalBase64Url(p.roomId, 32, 32)) return false;
  if (p.scope === "hub") {
    if (p.deviceId !== undefined) return false;
    if (typeof p.roomPublicKey !== "string" || !isCanonicalBase64Url(p.roomPublicKey, 32, 32)) return false;
  } else {
    if (typeof p.deviceId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(p.deviceId)) return false;
    if (p.roomPublicKey !== undefined) return false;
  }
  if (typeof p.hubId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(p.hubId)) return false;
  if (typeof p.deviceHash !== "string" || !/^[0-9a-f]{64}$/.test(p.deviceHash)) return false;
  if (typeof p.spkiSHA256 !== "string" || !/^[0-9a-f]{64}$/.test(p.spkiSHA256)) return false;
  if (!isNonNegativeInt(p.roomEpoch) || p.roomEpoch < 1) return false;
  if (!isNonNegativeInt(p.grantGeneration) || p.grantGeneration < 1) return false;
  if (p.env !== "production" && p.env !== "sandbox") return false;
  if (p.platform !== "ios" && p.platform !== "watchos" && p.platform !== "android") return false;
  if (!isNonNegativeInt(p.iat) || !isNonNegativeInt(p.exp) || p.iat >= p.exp) return false;
  if (p.env === "sandbox" && p.exp - p.iat > SANDBOX_SIGNAL_TOKEN_TTL_MS) return false;
  if (p.env === "production" && p.exp - p.iat > PRODUCTION_SIGNAL_TOKEN_TTL_MS) return false;
  return true;
}

function isPairingPayload(value: unknown): value is SealedPairingTokenPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const allowedKeys = new Set(["v", "scope", "sessionId", "hubId", "spkiSHA256", "deviceHash", "env", "iat", "exp"]);
  for (const key of Object.keys(p)) {
    if (!allowedKeys.has(key)) return false;
  }
  if (p.v !== 1 || (p.scope !== "pairing_hub" && p.scope !== "pairing_client")) return false;
  if (typeof p.sessionId !== "string" || !isCanonicalBase64Url(p.sessionId, 16, 16)) return false;
  if (typeof p.hubId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(p.hubId)) return false;
  if (typeof p.spkiSHA256 !== "string" || !/^[0-9a-f]{64}$/.test(p.spkiSHA256)) return false;
  if (p.scope === "pairing_client") {
    if (typeof p.deviceHash !== "string" || !/^[0-9a-f]{64}$/.test(p.deviceHash)) return false;
    if (p.env !== "production" && p.env !== "sandbox") return false;
  } else {
    if (p.deviceHash !== undefined || p.env !== undefined) return false;
  }
  if (!isNonNegativeInt(p.iat) || !isNonNegativeInt(p.exp) || p.iat >= p.exp) return false;
  if (p.exp - p.iat > PAIRING_SESSION_TTL_MS) return false;
  return true;
}

export async function deriveSignalDeviceHash(attestPlatform: AttestPlatform, keyId: string): Promise<string> {
  if (attestPlatform === "apple_app_attest") {
    const keyBytes = base64Decode(keyId);
    if (keyBytes.length !== 32) throw new TypeError("invalid_key_id");
    return hexEncode(await sha256(concatBytes(utf8Encode("kulo.p2p-signal.apple-device.v1\0"), keyBytes)));
  }
  return hexEncode(await sha256(utf8Encode("kulo.p2p-signal.android-device.v1\0" + keyId)));
}

export function deriveSignalGrantRevocationKey(deviceHash: string, grantGeneration: number): string {
  if (!/^[0-9a-f]{64}$/.test(deviceHash) || !isNonNegativeInt(grantGeneration) || grantGeneration < 1) {
    throw new SignalError(401, "invalid_signal_token");
  }
  return `${deviceHash}.${grantGeneration}`;
}

export function signalTokenTtlForEnv(env: SignalEnv): number {
  return env === "sandbox" ? SANDBOX_SIGNAL_TOKEN_TTL_MS : PRODUCTION_SIGNAL_TOKEN_TTL_MS;
}

export async function sealSignalToken(
  ring: SealKeyRing,
  payload: SealedSignalTokenPayload,
  now = Date.now(),
): Promise<string> {
  if (!isSignalPayload(payload)) throw new SignalError(401, "invalid_signal_token");
  if (payload.exp <= now) throw new SignalError(401, "token_expired");
  const kid = ring.activeKid;
  const key = ring.getKey(kid);
  if (!key) throw new TypeError("invalid_active_seal_key");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: signalAad(kid), tagLength: 128 },
    key,
    utf8Encode(JSON.stringify(payload)),
  );
  return `kps1.${kid}.${base64UrlEncode(concatBytes(iv, new Uint8Array(ct)))}`;
}

export async function unsealSignalToken(
  ring: SealKeyRing,
  token: string,
  now = Date.now(),
): Promise<SealedSignalTokenPayload> {
  if (!isKps1TokenFormat(token)) throw new SignalError(401, "invalid_signal_token");
  const [, kid, body] = token.split(".");
  const key = ring.getKey(kid!);
  if (!key) throw new SignalError(401, "invalid_signal_token");
  let value: unknown;
  try {
    const bytes = base64UrlDecode(body!);
    const clear = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: signalAad(kid!), tagLength: 128 },
      key,
      bytes.subarray(12),
    );
    value = JSON.parse(utf8Decode(new Uint8Array(clear)));
  } catch {
    throw new SignalError(401, "invalid_signal_token");
  }
  if (!isSignalPayload(value)) throw new SignalError(401, "invalid_signal_token");
  if (value.exp <= now) throw new SignalError(401, "token_expired");
  return value;
}

export async function sealPairingToken(
  ring: SealKeyRing,
  payload: SealedPairingTokenPayload,
  now = Date.now(),
): Promise<string> {
  if (!isPairingPayload(payload)) throw new SignalError(401, "invalid_pairing_token");
  if (payload.exp <= now) throw new SignalError(401, "token_expired");
  const kid = ring.activeKid;
  const key = ring.getKey(kid);
  if (!key) throw new TypeError("invalid_active_seal_key");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: pairingAad(kid), tagLength: 128 },
    key,
    utf8Encode(JSON.stringify(payload)),
  );
  return `kpp1.${kid}.${base64UrlEncode(concatBytes(iv, new Uint8Array(ct)))}`;
}

export async function unsealPairingToken(
  ring: SealKeyRing,
  token: string,
  now = Date.now(),
): Promise<SealedPairingTokenPayload> {
  if (!isKpp1TokenFormat(token)) throw new SignalError(401, "invalid_pairing_token");
  const [, kid, body] = token.split(".");
  const key = ring.getKey(kid!);
  if (!key) throw new SignalError(401, "invalid_pairing_token");
  let value: unknown;
  try {
    const bytes = base64UrlDecode(body!);
    const clear = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: pairingAad(kid!), tagLength: 128 },
      key,
      bytes.subarray(12),
    );
    value = JSON.parse(utf8Decode(new Uint8Array(clear)));
  } catch {
    throw new SignalError(401, "invalid_pairing_token");
  }
  if (!isPairingPayload(value)) throw new SignalError(401, "invalid_pairing_token");
  if (value.exp <= now) throw new SignalError(401, "token_expired");
  return value;
}
