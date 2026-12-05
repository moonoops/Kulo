// SPDX-License-Identifier: Apache-2.0
import {
  base64Decode, base64UrlDecode, base64UrlEncode, concatBytes, constantTimeEqual, hexDecode,
  hexEncode, sha256, toArrayBufferBytes, utf8Decode, utf8Encode, verifyCoreAppAttestAssertion,
  verifyCoreAppAttestAttestation,
  type BaseAttestKeyRecord, type CertificateChainOptions, type CoreAppAssertInput,
  type CoreAppAttestInput, type WebCryptoKey,
} from "@kulo/edge-core";
import type { SignalBundleId, SignalEnv, SignalPlatform } from "./schema.js";

// --- Ed25519 Room Ownership, Vouchers & Signed Proofs ---

export const MAX_VOUCHER_TTL_MS = 10 * 60_000;
export const HUB_PROOF_MAX_SKEW_MS = 5 * 60_000;
const ED25519_SPKI_PREFIX = Uint8Array.of(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00);

function decodeEd25519Key(publicKey: string | Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = typeof publicKey === "string" ? base64UrlDecode(publicKey) : toArrayBufferBytes(publicKey);
  if (bytes.length !== 32) throw new TypeError("invalid_ed25519_public_key");
  return bytes;
}

export async function deriveRoomId(roomPublicKey: string | Uint8Array): Promise<string> {
  return base64UrlEncode(await sha256(decodeEd25519Key(roomPublicKey)));
}
export async function computePairingJoinSecretHash(pairingJoinSecret: string): Promise<string> {
  return hexEncode(await sha256(utf8Encode(pairingJoinSecret)));
}
export function importEd25519PublicKey(roomPublicKey: string | Uint8Array) {
  return crypto.subtle.importKey("spki", concatBytes(ED25519_SPKI_PREFIX, decodeEd25519Key(roomPublicKey)), { name: "Ed25519" }, false, ["verify"]);
}
export async function verifyEd25519Signature(roomPublicKey: string | Uint8Array, signatureB64Url: string, message: Uint8Array): Promise<boolean> {
  try {
    const sig = base64UrlDecode(signatureB64Url);
    if (sig.length !== 64) return false;
    return await crypto.subtle.verify("Ed25519", await importEd25519PublicKey(roomPublicKey), sig, toArrayBufferBytes(message));
  } catch { return false; }
}
export async function signEd25519Message(privateKey: WebCryptoKey, message: Uint8Array): Promise<string> {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, toArrayBufferBytes(message))));
}

async function verifyRoomSignature(roomPublicKey: string, roomId: string, signature: string, message: Uint8Array): Promise<boolean> {
  try {
    const derived = await deriveRoomId(roomPublicKey);
    return constantTimeEqual(utf8Encode(derived), utf8Encode(roomId)) && await verifyEd25519Signature(roomPublicKey, signature, message);
  } catch { return false; }
}

export interface HubGrantVoucherFields {
  roomId: string; hubId: string; deviceId: string; spkiSHA256: string; roomEpoch: number; voucherExp: number;
}
export const buildHubGrantVoucherMessage = (f: HubGrantVoucherFields): Uint8Array<ArrayBuffer> =>
  utf8Encode(["kulo-signal-grant-v1", f.roomId, f.hubId, f.deviceId, f.spkiSHA256, String(f.roomEpoch), String(f.voucherExp)].join("\0"));

export async function verifyHubGrantVoucher(
  input: HubGrantVoucherFields & { roomPublicKey: string; hubGrantVoucher: string; now: number; maxVoucherTtlMs?: number },
): Promise<boolean> {
  const maxTtl = input.maxVoucherTtlMs ?? MAX_VOUCHER_TTL_MS;
  if (!Number.isSafeInteger(input.voucherExp) || input.voucherExp <= input.now || input.voucherExp - input.now > maxTtl) return false;
  return verifyRoomSignature(input.roomPublicKey, input.roomId, input.hubGrantVoucher, buildHubGrantVoucherMessage(input));
}

export interface HubWsProofFields { roomId: string; clusterEpoch: number; ts: number; nonce: string }
export const buildHubWsProofMessage = (f: HubWsProofFields): Uint8Array<ArrayBuffer> =>
  utf8Encode(["kulo-signal-hub-ws-v1", f.roomId, String(f.clusterEpoch), String(f.ts), f.nonce].join("\0"));

export function parseHubWsProofHeader(header: string): { ts: number; nonce: string; signature: string } | undefined {
  const [tsRaw, nonce, signature, ...rest] = header.trim().split(".");
  if (rest.length || !tsRaw || !/^\d{1,16}$/.test(tsRaw)) return undefined;
  const ts = Number(tsRaw);
  if (!Number.isSafeInteger(ts) || ts <= 0) return undefined;
  if (!nonce || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !signature || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return undefined;
  return { ts, nonce, signature };
}

export async function verifyHubWsProof(input: HubWsProofFields & { roomPublicKey: string; signature: string; now: number }): Promise<boolean> {
  return Math.abs(input.now - input.ts) <= HUB_PROOF_MAX_SKEW_MS
    && verifyRoomSignature(input.roomPublicKey, input.roomId, input.signature, buildHubWsProofMessage(input));
}

export interface HubRevokeProofFields {
  roomId: string; targetDeviceHash?: string; targetGrantGeneration?: number;
  bumpRoomEpoch?: boolean; minRoomEpoch?: number; ts: number; nonce: string;
}
export const buildHubRevokeProofMessage = (f: HubRevokeProofFields): Uint8Array<ArrayBuffer> =>
  utf8Encode([
    "kulo-signal-revoke-v1", f.roomId, f.targetDeviceHash ?? "",
    f.targetGrantGeneration === undefined ? "" : String(f.targetGrantGeneration),
    f.bumpRoomEpoch ? "1" : "0",
    f.minRoomEpoch === undefined ? "" : String(f.minRoomEpoch),
    String(f.ts), f.nonce,
  ].join("\0"));

export async function verifyHubRevokeProof(
  input: HubRevokeProofFields & { roomPublicKey: string; signature: string; now: number },
): Promise<boolean> {
  return Math.abs(input.now - input.ts) <= HUB_PROOF_MAX_SKEW_MS
    && verifyRoomSignature(input.roomPublicKey, input.roomId, input.signature, buildHubRevokeProofMessage(input));
}

// --- Apple App Attest Client Data & Wrappers ---

export interface SignalAttestClientData {
  challenge: string; roomId: string; deviceId: string; env: SignalEnv; platform: SignalPlatform; bundleId: SignalBundleId;
}
export interface PairingAttestClientData {
  challenge: string; sessionId: string; env: SignalEnv; platform: SignalPlatform; bundleId: SignalBundleId;
}
export const buildSignalAttestClientData = (i: SignalAttestClientData): Uint8Array<ArrayBuffer> =>
  utf8Encode(["kulo.signal-attest.v1", i.challenge, i.roomId, i.deviceId, i.env, i.platform, i.bundleId].join("\0"));
export const buildPairingAttestClientData = (i: PairingAttestClientData): Uint8Array<ArrayBuffer> =>
  utf8Encode(["kulo.pairing-attest.v1", i.challenge, i.sessionId, i.env, i.platform, i.bundleId].join("\0"));

export type SignalAppAttestInput = CoreAppAttestInput<SignalEnv, "ios" | "watchos", "io.kulo.app" | "io.kulo.app.watchkitapp">;
export type SignalAppAssertInput = CoreAppAssertInput<SignalEnv, "ios" | "watchos", "io.kulo.app" | "io.kulo.app.watchkitapp">;

export const verifySignalAppAttestAttestation = (
  input: SignalAppAttestInput,
  options: CertificateChainOptions & { teamId: string; allowSandbox?: boolean },
) => verifyCoreAppAttestAttestation(input, options);

export const verifySignalAppAttestAssertion = (
  input: SignalAppAssertInput,
  record: BaseAttestKeyRecord<SignalEnv, SignalPlatform, SignalBundleId>,
  options: { teamId: string },
) => verifyCoreAppAttestAssertion(input, record, options);

// --- Google Play Integrity 4-Factor Verification ---

export interface PlayIntegrityPayload {
  requestDetails: { requestPackageName: string; nonce: string; timestampMillis: string | number };
  appIntegrity: { appRecognitionVerdict: string; packageName: string; certificateSha256Digests: string[]; versionCode?: string | number };
  deviceIntegrity: { deviceRecognitionVerdict?: string[] };
}
export interface PlayIntegrityJwk {
  kid?: string; kty: "EC" | "RSA"; crv?: "P-256"; x?: string; y?: string; n?: string; e?: string; alg?: "ES256" | "RS256";
}
export interface PlayIntegrityVerifyOptions {
  expectedPackageName: string; allowedCertDigests: readonly string[]; clientData: Uint8Array;
  now: number; maxTimestampSkewMs?: number;
  publicKeys?: ReadonlyMap<string, WebCryptoKey> | readonly PlayIntegrityJwk[];
  decodeToken?: (integrityToken: string) => Promise<PlayIntegrityPayload>;
}

const DEFAULT_MAX_SKEW_MS = 5 * 60_000;

export function parseCertSha256Digest(raw: string): Uint8Array<ArrayBuffer> {
  const trimmed = raw.trim();
  const hex = trimmed.replaceAll(":", "");
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return hexDecode(hex);
  for (const decode of [base64UrlDecode, base64Decode]) {
    try { const bytes = decode(trimmed); if (bytes.length === 32) return bytes; } catch { /* next */ }
  }
  throw new TypeError("invalid_cert_sha256_digest");
}

export function parsePlayIntegrityCertDigests(setting?: string): string[] {
  if (!setting?.trim()) return [];
  const digests = setting.split(",").map(s => s.trim()).filter(Boolean);
  for (const d of digests) parseCertSha256Digest(d);
  return digests;
}

export function parsePlayIntegrityPublicKeysJson(setting?: string): PlayIntegrityJwk[] {
  if (!setting?.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(setting); } catch { throw new TypeError("invalid_play_integrity_public_keys"); }
  const items = Array.isArray(parsed) ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { keys?: unknown }).keys)
      ? (parsed as { keys: unknown[] }).keys : undefined;
  if (!items?.length || items.length > 16) throw new TypeError("invalid_play_integrity_public_keys");
  return items.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new TypeError("invalid_play_integrity_public_keys");
    const j = item as Record<string, unknown>;
    const kid = typeof j.kid === "string" ? { kid: j.kid } : {};
    if (j.kty === "EC" && j.crv === "P-256" && typeof j.x === "string" && typeof j.y === "string") {
      return { kty: "EC", crv: "P-256", x: j.x, y: j.y, alg: "ES256", ...kid };
    }
    if (j.kty === "RSA" && typeof j.n === "string" && typeof j.e === "string") {
      return { kty: "RSA", n: j.n, e: j.e, alg: "RS256", ...kid };
    }
    throw new TypeError("invalid_play_integrity_public_keys");
  });
}

async function verifyJwsPayload(
  token: string,
  publicKeys: ReadonlyMap<string, WebCryptoKey> | readonly PlayIntegrityJwk[] | undefined,
): Promise<PlayIntegrityPayload> {
  if (!publicKeys) throw new Error("missing_play_integrity_keys");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some(p => !p)) throw new Error("invalid_play_integrity_jws");
  const [hB64, pB64, sB64] = parts as [string, string, string];
  const header = JSON.parse(utf8Decode(base64UrlDecode(hB64))) as { alg?: unknown; kid?: unknown };
  if (header.alg !== "ES256" && header.alg !== "RS256") throw new Error("unsupported_play_integrity_alg");
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const sig = base64UrlDecode(sB64);
  const input = utf8Encode(`${hB64}.${pB64}`);
  const alg = header.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  const candidates = Array.isArray(publicKeys)
    ? await Promise.all((kid ? publicKeys.filter(k => !k.kid || k.kid === kid) : publicKeys).map(j =>
        crypto.subtle.importKey("jwk", j, j.kty === "EC" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]),
      ))
    : kid !== undefined ? ((publicKeys as ReadonlyMap<string, WebCryptoKey>).has(kid) ? [(publicKeys as ReadonlyMap<string, WebCryptoKey>).get(kid)!] : [])
      : Array.from((publicKeys as ReadonlyMap<string, WebCryptoKey>).values());
  if (!candidates.length) throw new Error("unknown_play_integrity_key");
  for (const key of candidates) {
    try {
      if (await crypto.subtle.verify(alg, key, sig, input)) return JSON.parse(utf8Decode(base64UrlDecode(pB64))) as PlayIntegrityPayload;
    } catch { /* try next key */ }
  }
  throw new Error("invalid_play_integrity_signature");
}

export async function verifyPlayIntegrityToken(integrityToken: string, options: PlayIntegrityVerifyOptions): Promise<PlayIntegrityPayload> {
  if (!options.allowedCertDigests.length) throw new Error("missing_play_integrity_cert_digests");
  const payload = options.decodeToken ? await options.decodeToken(integrityToken) : await verifyJwsPayload(integrityToken, options.publicKeys);
  if (!payload || typeof payload !== "object" || !payload.requestDetails || !payload.appIntegrity || !payload.deviceIntegrity) {
    throw new Error("invalid_play_integrity_payload");
  }
  if (payload.appIntegrity.appRecognitionVerdict !== "PLAY_RECOGNIZED") throw new Error("play_integrity_app_not_recognized");
  if (payload.appIntegrity.packageName !== options.expectedPackageName
    || payload.requestDetails.requestPackageName !== options.expectedPackageName) {
    throw new Error("play_integrity_package_mismatch");
  }
  const expectedNonce = base64UrlEncode(await sha256(options.clientData));
  if (typeof payload.requestDetails.nonce !== "string"
    || !constantTimeEqual(utf8Encode(payload.requestDetails.nonce), utf8Encode(expectedNonce))) {
    throw new Error("play_integrity_nonce_mismatch");
  }
  const ts = Number(payload.requestDetails.timestampMillis);
  if (!Number.isSafeInteger(ts) || Math.abs(options.now - ts) > (options.maxTimestampSkewMs ?? DEFAULT_MAX_SKEW_MS)) {
    throw new Error("play_integrity_stale_timestamp");
  }
  if (!Array.isArray(payload.deviceIntegrity.deviceRecognitionVerdict)
    || !payload.deviceIntegrity.deviceRecognitionVerdict.includes("MEETS_DEVICE_INTEGRITY")) {
    throw new Error("play_integrity_device_not_trusted");
  }
  const reported = payload.appIntegrity.certificateSha256Digests;
  if (!Array.isArray(reported) || !reported.length) throw new Error("play_integrity_missing_cert_digest");
  const allowed = options.allowedCertDigests.map(parseCertSha256Digest);
  const matched = reported.some(item => {
    if (typeof item !== "string") return false;
    try { const cand = parseCertSha256Digest(item); return allowed.some(a => constantTimeEqual(a, cand)); }
    catch { return false; }
  });
  if (!matched) throw new Error("play_integrity_cert_digest_mismatch");
  return payload;
}
