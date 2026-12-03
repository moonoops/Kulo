// SPDX-License-Identifier: Apache-2.0
import {
  base64Decode, base64UrlDecode, base64UrlEncode, constantTimeEqual, hexDecode, sha256,
  utf8Decode, utf8Encode, type WebCryptoKey,
} from "./base64.js";

export interface PlayIntegrityPayload {
  requestDetails: {
    requestPackageName: string;
    nonce: string;
    timestampMillis: string | number;
  };
  appIntegrity: {
    appRecognitionVerdict: string;
    packageName: string;
    certificateSha256Digests: string[];
    versionCode?: string | number;
  };
  deviceIntegrity: {
    deviceRecognitionVerdict?: string[];
  };
}

export interface PlayIntegrityVerifyOptions {
  expectedPackageName: string;
  allowedCertDigests: readonly string[];
  clientData: Uint8Array;
  now: number;
  maxTimestampSkewMs?: number;
  publicKeys?: ReadonlyMap<string, WebCryptoKey> | readonly PlayIntegrityJwk[];
  decodeToken?: (integrityToken: string) => Promise<PlayIntegrityPayload>;
}

export interface PlayIntegrityJwk {
  kid?: string;
  kty: "EC" | "RSA";
  crv?: "P-256";
  x?: string;
  y?: string;
  n?: string;
  e?: string;
  alg?: "ES256" | "RS256";
}

const DEFAULT_MAX_TIMESTAMP_SKEW_MS = 5 * 60_000;

/** Normalize a SHA-256 certificate digest from hex (optional colons), base64url, or base64 into 32 bytes. */
export function parseCertSha256Digest(raw: string): Uint8Array<ArrayBuffer> {
  const trimmed = raw.trim();
  const hexCandidate = trimmed.replaceAll(":", "");
  if (/^[0-9a-fA-F]{64}$/.test(hexCandidate)) return hexDecode(hexCandidate);
  try {
    const b64url = base64UrlDecode(trimmed);
    if (b64url.length === 32) return b64url;
  } catch { /* fall through */ }
  try {
    const b64 = base64Decode(trimmed);
    if (b64.length === 32) return b64;
  } catch { /* fall through */ }
  throw new TypeError("invalid_cert_sha256_digest");
}

export function parsePlayIntegrityCertDigests(setting?: string): string[] {
  if (!setting || !setting.trim()) return [];
  const digests = setting.split(",").map(item => item.trim()).filter(Boolean);
  for (const digest of digests) parseCertSha256Digest(digest);
  return digests;
}

export function parsePlayIntegrityPublicKeysJson(setting?: string): PlayIntegrityJwk[] {
  if (!setting || !setting.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(setting);
  } catch {
    throw new TypeError("invalid_play_integrity_public_keys");
  }
  const items = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as { keys?: unknown }).keys))
      ? (parsed as { keys: unknown[] }).keys
      : undefined;
  if (!items || items.length === 0 || items.length > 16) throw new TypeError("invalid_play_integrity_public_keys");
  const keys: PlayIntegrityJwk[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new TypeError("invalid_play_integrity_public_keys");
    const jwk = item as Record<string, unknown>;
    if (jwk.kty === "EC" && jwk.crv === "P-256" && typeof jwk.x === "string" && typeof jwk.y === "string") {
      keys.push({
        kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, alg: "ES256",
        ...(typeof jwk.kid === "string" ? { kid: jwk.kid } : {}),
      });
    } else if (jwk.kty === "RSA" && typeof jwk.n === "string" && typeof jwk.e === "string") {
      keys.push({
        kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256",
        ...(typeof jwk.kid === "string" ? { kid: jwk.kid } : {}),
      });
    } else {
      throw new TypeError("invalid_play_integrity_public_keys");
    }
  }
  return keys;
}

async function importJwkKey(jwk: PlayIntegrityJwk): Promise<WebCryptoKey> {
  if (jwk.kty === "EC") {
    return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  }
  return crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}

async function verifyJwsPayload(
  token: string,
  publicKeys: ReadonlyMap<string, WebCryptoKey> | readonly PlayIntegrityJwk[] | undefined,
): Promise<PlayIntegrityPayload> {
  if (!publicKeys) throw new Error("missing_play_integrity_keys");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid_play_integrity_jws");
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) throw new Error("invalid_play_integrity_jws");
  const header = JSON.parse(utf8Decode(base64UrlDecode(headerB64))) as { alg?: unknown; kid?: unknown };
  if (header.alg !== "ES256" && header.alg !== "RS256") throw new Error("unsupported_play_integrity_alg");
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const sigBytes = base64UrlDecode(sigB64);
  const signingInput = utf8Encode(`${headerB64}.${payloadB64}`);
  const verifyAlg = header.alg === "ES256"
    ? { name: "ECDSA", hash: "SHA-256" }
    : { name: "RSASSA-PKCS1-v1_5" };

  let candidates: WebCryptoKey[] = [];
  if (Array.isArray(publicKeys)) {
    const jwks: readonly PlayIntegrityJwk[] = publicKeys;
    const matching = kid !== undefined
      ? jwks.filter(k => k.kid === undefined || k.kid === kid)
      : [...jwks];
    candidates = await Promise.all(matching.map(importJwkKey));
  } else {
    const keyMap = publicKeys as ReadonlyMap<string, WebCryptoKey>;
    if (kid !== undefined) {
      const exact = keyMap.get(kid);
      if (exact) candidates = [exact];
    } else {
      candidates = Array.from(keyMap.values());
    }
  }
  if (candidates.length === 0) throw new Error("unknown_play_integrity_key");

  let verified = false;
  for (const key of candidates) {
    try {
      if (await crypto.subtle.verify(verifyAlg, key, sigBytes, signingInput)) {
        verified = true;
        break;
      }
    } catch { /* try next key */ }
  }
  if (!verified) throw new Error("invalid_play_integrity_signature");
  return JSON.parse(utf8Decode(base64UrlDecode(payloadB64))) as PlayIntegrityPayload;
}

/** Verify a Google Play Integrity token against all four mandatory Kulo security verdicts. */
export async function verifyPlayIntegrityToken(
  integrityToken: string,
  options: PlayIntegrityVerifyOptions,
): Promise<PlayIntegrityPayload> {
  if (options.allowedCertDigests.length === 0) throw new Error("missing_play_integrity_cert_digests");
  const payload = options.decodeToken
    ? await options.decodeToken(integrityToken)
    : await verifyJwsPayload(integrityToken, options.publicKeys);

  if (!payload || typeof payload !== "object"
    || !payload.requestDetails || !payload.appIntegrity || !payload.deviceIntegrity) {
    throw new Error("invalid_play_integrity_payload");
  }

  // 1. Official Google Play distribution check.
  if (payload.appIntegrity.appRecognitionVerdict !== "PLAY_RECOGNIZED") {
    throw new Error("play_integrity_app_not_recognized");
  }

  // 2. Exact official package name binding.
  if (payload.appIntegrity.packageName !== options.expectedPackageName
    || payload.requestDetails.requestPackageName !== options.expectedPackageName) {
    throw new Error("play_integrity_package_mismatch");
  }

  // 3. Exact nonce binding to canonicalClientData + fresh timestamp.
  const expectedNonce = base64UrlEncode(await sha256(options.clientData));
  if (typeof payload.requestDetails.nonce !== "string"
    || !constantTimeEqual(utf8Encode(payload.requestDetails.nonce), utf8Encode(expectedNonce))) {
    throw new Error("play_integrity_nonce_mismatch");
  }
  const ts = typeof payload.requestDetails.timestampMillis === "string"
    ? Number(payload.requestDetails.timestampMillis)
    : payload.requestDetails.timestampMillis;
  const maxSkew = options.maxTimestampSkewMs ?? DEFAULT_MAX_TIMESTAMP_SKEW_MS;
  if (!Number.isSafeInteger(ts) || Math.abs(options.now - ts) > maxSkew) {
    throw new Error("play_integrity_stale_timestamp");
  }

  // 4. Signing certificate SHA-256 allowlist AND MEETS_DEVICE_INTEGRITY.
  const verdicts = payload.deviceIntegrity.deviceRecognitionVerdict;
  if (!Array.isArray(verdicts) || !verdicts.includes("MEETS_DEVICE_INTEGRITY")) {
    throw new Error("play_integrity_device_not_trusted");
  }
  const reportedDigests = payload.appIntegrity.certificateSha256Digests;
  if (!Array.isArray(reportedDigests) || reportedDigests.length === 0) {
    throw new Error("play_integrity_missing_cert_digest");
  }
  const allowedBytes = options.allowedCertDigests.map(parseCertSha256Digest);
  let certMatched = false;
  for (const reported of reportedDigests) {
    if (typeof reported !== "string") continue;
    try {
      const candidate = parseCertSha256Digest(reported);
      if (allowedBytes.some(allowed => constantTimeEqual(allowed, candidate))) {
        certMatched = true;
        break;
      }
    } catch { /* ignore malformed entry */ }
  }
  if (!certMatched) throw new Error("play_integrity_cert_digest_mismatch");

  return payload;
}
