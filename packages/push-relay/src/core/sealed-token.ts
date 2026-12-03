import {
  base64Decode, base64UrlDecode, base64UrlEncode, concatBytes, hexEncode, sha256,
  toArrayBufferBytes, utf8Decode, utf8Encode,
} from "./base64.js";
import { RelayError } from "./errors.js";
import { validatePushRelayRevokeRequest, type PushRelayAttestRequest, type PushRelayAttestResponse } from "./schema.js";

export const PUSH_RELAY_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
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
  keys: Readonly<Record<string, SealKeyMaterial>> | ReadonlyMap<string, SealKeyMaterial>, activeKid?: string,
): Promise<SealKeyRing> {
  return importRing(keys instanceof Map ? keys : Object.entries(keys), activeKid);
}

export async function parseSealKeyRing(setting: string, activeKid?: string): Promise<SealKeyRing> {
  const text = setting.trim();
  if (text.startsWith("{")) {
    // Consume flat string pairs in source order, including integer-like key identifiers.
    const pairs: [string, string][] = [];
    const pair = /\s*("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*")\s*([,}])/gy;
    pair.lastIndex = 1;
    for (;;) {
      const match = pair.exec(text);
      if (!match) throw new TypeError("invalid_seal_keys");
      try { pairs.push([JSON.parse(match[1]!), JSON.parse(match[2]!)]); }
      catch { throw new TypeError("invalid_seal_keys"); }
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

type DeviceScope = Pick<PushRelayAttestRequest, "kind" | "apnsToken" | "env" | "bundleId" | "platform">;
export interface SealedRelayTokenPayload extends DeviceScope {
  v: 1;
  deviceHash: string;
  grantGeneration: number;
  iat: number;
  exp: number;
}

const fields = ["v", "kind", "apnsToken", "env", "bundleId", "platform", "deviceHash", "grantGeneration", "iat", "exp"];
function nonnegative(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0; }
function isPayload(value: unknown): value is SealedRelayTokenPayload {
  if (!value || typeof value !== "object" || Object.keys(value).length !== fields.length
    || !fields.every(key => Object.hasOwn(value, key))) return false;
  const p = value as Record<string, unknown>;
  return p.v === 1 && p.kind === "device" && typeof p.apnsToken === "string" && /^(?:[0-9a-f]{2}){32,128}$/.test(p.apnsToken)
    && (p.env === "sandbox" || p.env === "production")
    && ((p.platform === "ios" && p.bundleId === "io.kulo.app") || (p.platform === "watchos" && p.bundleId === "io.kulo.app.watchkitapp"))
    && typeof p.deviceHash === "string" && /^[0-9a-f]{64}$/.test(p.deviceHash)
    && nonnegative(p.grantGeneration) && p.grantGeneration >= 1
    && nonnegative(p.iat) && nonnegative(p.exp) && p.iat <= p.exp;
}

const aad = (kid: string) => utf8Encode("kulo.push-relay.token.v1\0" + kid);
const invalidToken = () => new RelayError(401, "invalid_relay_token");

/** An installation keeps its identity through APNs token and seal-key rotation. */
export async function deriveDeviceHash(attestKeyId: string): Promise<string> {
  const key = base64Decode(attestKeyId);
  if (key.length !== 32) throw new TypeError("invalid_key_id");
  return hexEncode(await sha256(concatBytes(utf8Encode("kulo.push-relay.device.v1\0"), key)));
}

export function deriveGrantRevocationKey(deviceHash: string, grantGeneration: number): string {
  if (!/^[0-9a-f]{64}$/.test(deviceHash) || !nonnegative(grantGeneration) || grantGeneration < 1) throw invalidToken();
  return deviceHash + "." + grantGeneration;
}

export async function sealRelayToken(ring: SealKeyRing, payload: SealedRelayTokenPayload, now = Date.now()): Promise<string> {
  if (!isPayload(payload)) throw invalidToken();
  if (payload.exp <= now) throw new RelayError(401, "relay_token_expired");
  const kid = ring.activeKid;
  const key = ring.getKey(kid);
  if (!key) throw new TypeError("invalid_active_seal_key");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(kid), tagLength: 128 },
    key, utf8Encode(JSON.stringify(payload)));
  return "kpr1." + kid + "." + base64UrlEncode(concatBytes(iv, new Uint8Array(ct)));
}

export async function issueSealedRelayGrant(
  ring: SealKeyRing, registration: DeviceScope & { keyId: string }, grantGeneration: number, now = Date.now(),
): Promise<PushRelayAttestResponse> {
  const { kind, apnsToken, env, bundleId, platform } = registration;
  const deviceHash = await deriveDeviceHash(registration.keyId);
  const expiresAt = now + PUSH_RELAY_TOKEN_TTL_MS;
  const relayToken = await sealRelayToken(ring, {
    v: 1, kind, apnsToken, env, bundleId, platform, deviceHash, grantGeneration, iat: now, exp: expiresAt,
  }, now);
  return { relayToken, expiresAt, grantGeneration };
}

export async function unsealRelayToken(ring: SealKeyRing, token: string, now = Date.now()): Promise<SealedRelayTokenPayload> {
  if (!validatePushRelayRevokeRequest({ relayToken: token }).ok) throw invalidToken();
  const [, kid, body] = token.split(".");
  const key = ring.getKey(kid!);
  if (!key) throw invalidToken();
  let value: unknown;
  try {
    const bytes = base64UrlDecode(body!);
    const clear = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aad(kid!), tagLength: 128,
    }, key, bytes.subarray(12));
    value = JSON.parse(utf8Decode(new Uint8Array(clear)));
  } catch { throw invalidToken(); }
  if (!isPayload(value)) throw invalidToken();
  if (value.exp <= now) throw new RelayError(401, "relay_token_expired");
  return value;
}
