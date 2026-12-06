// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import type { SignalBundleId, SignalEnv, SignalPlatform } from "./schema.js";

// --- Ed25519 Room Ownership, Vouchers & Signed Proofs ---
export const MAX_VOUCHER_TTL_MS = 10 * 60_000;
export const HUB_PROOF_MAX_SKEW_MS = 5 * 60_000;
const ED25519_SPKI_PREFIX = Uint8Array.of(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00);

function decodeEd25519Key(pub: string | Uint8Array): Uint8Array<ArrayBuffer> {
  const b = typeof pub === "string" ? E.base64UrlDecode(pub) : E.toArrayBufferBytes(pub);
  if (b.length !== 32) throw new TypeError("invalid_ed25519_public_key");
  return b;
}
export const deriveRoomId = async (pub: string | Uint8Array) => E.base64UrlEncode(await E.sha256(decodeEd25519Key(pub)));
export const computePairingJoinSecretHash = async (s: string) => E.hexEncode(await E.sha256(E.utf8Encode(s)));
export const importEd25519PublicKey = (pub: string | Uint8Array) =>
  crypto.subtle.importKey("spki", E.concatBytes(ED25519_SPKI_PREFIX, decodeEd25519Key(pub)), { name: "Ed25519" }, false, ["verify"]);
export async function verifyEd25519Signature(pub: string | Uint8Array, sigB64Url: string, msg: Uint8Array): Promise<boolean> {
  try {
    const sig = E.base64UrlDecode(sigB64Url);
    return sig.length === 64 && await crypto.subtle.verify("Ed25519", await importEd25519PublicKey(pub), sig, E.toArrayBufferBytes(msg));
  } catch { return false; }
}
export const signEd25519Message = async (key: E.WebCryptoKey, msg: Uint8Array) =>
  E.base64UrlEncode(new Uint8Array(await crypto.subtle.sign("Ed25519", key, E.toArrayBufferBytes(msg))));
async function verifyRoomSig(pub: string, roomId: string, sig: string, msg: Uint8Array): Promise<boolean> {
  try {
    return E.constantTimeEqual(E.utf8Encode(await deriveRoomId(pub)), E.utf8Encode(roomId)) && await verifyEd25519Signature(pub, sig, msg);
  } catch { return false; }
}
const verifyTimed = (pub: string, roomId: string, sig: string, ts: number, now: number, msg: Uint8Array) =>
  Math.abs(now - ts) <= HUB_PROOF_MAX_SKEW_MS ? verifyRoomSig(pub, roomId, sig, msg) : Promise.resolve(false);

export interface HubGrantVoucherFields { roomId: string; hubId: string; deviceId: string; spkiSHA256: string; roomEpoch: number; voucherExp: number }
export const buildHubGrantVoucherMessage = (f: HubGrantVoucherFields) =>
  E.nullJoin("kulo-signal-grant-v1", f.roomId, f.hubId, f.deviceId, f.spkiSHA256, f.roomEpoch, f.voucherExp);
export async function verifyHubGrantVoucher(
  i: HubGrantVoucherFields & { roomPublicKey: string; hubGrantVoucher: string; now: number; maxVoucherTtlMs?: number },
): Promise<boolean> {
  const maxTtl = i.maxVoucherTtlMs ?? MAX_VOUCHER_TTL_MS;
  if (!Number.isSafeInteger(i.voucherExp) || i.voucherExp <= i.now || i.voucherExp - i.now > maxTtl) return false;
  return verifyRoomSig(i.roomPublicKey, i.roomId, i.hubGrantVoucher, buildHubGrantVoucherMessage(i));
}
export interface HubWsProofFields { roomId: string; clusterEpoch: number; ts: number; nonce: string }
export const buildHubWsProofMessage = (f: HubWsProofFields) => E.nullJoin("kulo-signal-hub-ws-v1", f.roomId, f.clusterEpoch, f.ts, f.nonce);
export function parseHubWsProofHeader(header: string): { ts: number; nonce: string; signature: string } | undefined {
  const [tsRaw, nonce, signature, ...rest] = header.trim().split(".");
  if (rest.length || !tsRaw || !/^\d{1,16}$/.test(tsRaw)) return undefined;
  const ts = Number(tsRaw);
  if (!Number.isSafeInteger(ts) || ts <= 0 || !nonce || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)
    || !signature || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return undefined;
  return { ts, nonce, signature };
}
export const verifyHubWsProof = (i: HubWsProofFields & { roomPublicKey: string; signature: string; now: number }) =>
  verifyTimed(i.roomPublicKey, i.roomId, i.signature, i.ts, i.now, buildHubWsProofMessage(i));
export interface HubRevokeProofFields {
  roomId: string; targetDeviceHash?: string; targetGrantGeneration?: number;
  bumpRoomEpoch?: boolean; minRoomEpoch?: number; ts: number; nonce: string;
}
export const buildHubRevokeProofMessage = (f: HubRevokeProofFields) =>
  E.nullJoin("kulo-signal-revoke-v1", f.roomId, f.targetDeviceHash ?? "", f.targetGrantGeneration ?? "", f.bumpRoomEpoch ? "1" : "0", f.minRoomEpoch ?? "", f.ts, f.nonce);
export const verifyHubRevokeProof = (i: HubRevokeProofFields & { roomPublicKey: string; signature: string; now: number }) =>
  verifyTimed(i.roomPublicKey, i.roomId, i.signature, i.ts, i.now, buildHubRevokeProofMessage(i));

// --- Apple App Attest Client Data & Wrappers ---
export interface SignalAttestClientData { challenge: string; roomId: string; deviceId: string; env: SignalEnv; platform: SignalPlatform; bundleId: SignalBundleId }
export interface PairingAttestClientData { challenge: string; sessionId: string; env: SignalEnv; platform: SignalPlatform; bundleId: SignalBundleId }
export const buildSignalAttestClientData = (i: SignalAttestClientData) =>
  E.nullJoin("kulo.signal-attest.v1", i.challenge, i.roomId, i.deviceId, i.env, i.platform, i.bundleId);
export const buildPairingAttestClientData = (i: PairingAttestClientData) =>
  E.nullJoin("kulo.pairing-attest.v1", i.challenge, i.sessionId, i.env, i.platform, i.bundleId);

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
  publicKeys?: ReadonlyMap<string, E.WebCryptoKey> | readonly PlayIntegrityJwk[];
  decodeToken?: (integrityToken: string) => Promise<PlayIntegrityPayload>;
}
const assertPi = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
export function parseCertSha256Digest(raw: string): Uint8Array<ArrayBuffer> {
  const s = raw.trim();
  const hex = s.replaceAll(":", "");
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return E.hexDecode(hex);
  for (const decode of [E.base64UrlDecode, E.base64Decode]) {
    try {
      const b = decode(s);
      if (b.length === 32) return b;
    } catch { /* next */ }
  }
  throw new TypeError("invalid_cert_sha256_digest");
}
export function parsePlayIntegrityCertDigests(setting?: string): string[] {
  if (!setting?.trim()) return [];
  const list = setting.split(",").map(s => s.trim()).filter(Boolean);
  for (const d of list) parseCertSha256Digest(d);
  return list;
}
export function parsePlayIntegrityPublicKeysJson(setting?: string): PlayIntegrityJwk[] {
  if (!setting?.trim()) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(setting); } catch { throw new TypeError("invalid_play_integrity_public_keys"); }
  const items = Array.isArray(parsed) ? parsed : E.isRecord(parsed) && Array.isArray(parsed.keys) ? parsed.keys : undefined;
  if (!items?.length || items.length > 16) throw new TypeError("invalid_play_integrity_public_keys");
  return items.map(item => {
    if (!E.isRecord(item)) throw new TypeError("invalid_play_integrity_public_keys");
    const kid = typeof item.kid === "string" ? { kid: item.kid } : {};
    if (item.kty === "EC" && item.crv === "P-256" && typeof item.x === "string" && typeof item.y === "string") {
      return { kty: "EC", crv: "P-256", x: item.x, y: item.y, alg: "ES256", ...kid };
    }
    if (item.kty === "RSA" && typeof item.n === "string" && typeof item.e === "string") {
      return { kty: "RSA", n: item.n, e: item.e, alg: "RS256", ...kid };
    }
    throw new TypeError("invalid_play_integrity_public_keys");
  });
}
async function verifyJwsPayload(
  token: string, pubKeys: ReadonlyMap<string, E.WebCryptoKey> | readonly PlayIntegrityJwk[] | undefined,
): Promise<PlayIntegrityPayload> {
  assertPi(pubKeys, "missing_pi_keys");
  const parts = token.split(".");
  assertPi(parts.length === 3 && parts.every(Boolean), "invalid_pi_jws");
  const [hB64, pB64, sB64] = parts as [string, string, string];
  const hdr = JSON.parse(E.utf8Decode(E.base64UrlDecode(hB64))) as { alg?: unknown; kid?: unknown };
  assertPi(hdr.alg === "ES256" || hdr.alg === "RS256", "unsupported_pi_alg");
  const kid = typeof hdr.kid === "string" ? hdr.kid : undefined;
  const sig = E.base64UrlDecode(sB64);
  const input = E.utf8Encode(`${hB64}.${pB64}`);
  const alg = hdr.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  let keys: E.WebCryptoKey[];
  if (Array.isArray(pubKeys)) {
    const list = kid ? pubKeys.filter(k => !k.kid || k.kid === kid) : pubKeys;
    keys = await Promise.all(list.map(j => crypto.subtle.importKey(
      "jwk", j, j.kty === "EC" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    )));
  } else {
    const m = pubKeys as ReadonlyMap<string, E.WebCryptoKey>;
    keys = kid !== undefined ? (m.has(kid) ? [m.get(kid)!] : []) : Array.from(m.values());
  }
  assertPi(keys.length, "unknown_pi_key");
  for (const key of keys) {
    try { if (await crypto.subtle.verify(alg, key, sig, input)) return JSON.parse(E.utf8Decode(E.base64UrlDecode(pB64))); }
    catch { /* next */ }
  }
  throw new Error("invalid_pi_sig");
}
export async function verifyPlayIntegrityToken(token: string, opts: PlayIntegrityVerifyOptions): Promise<PlayIntegrityPayload> {
  assertPi(opts.allowedCertDigests.length, "missing_pi_certs");
  const p = opts.decodeToken ? await opts.decodeToken(token) : await verifyJwsPayload(token, opts.publicKeys);
  assertPi(E.isRecord(p) && p.requestDetails && p.appIntegrity && p.deviceIntegrity, "invalid_pi_payload");
  const { requestDetails: rd, appIntegrity: ai, deviceIntegrity: di } = p;
  assertPi(ai.appRecognitionVerdict === "PLAY_RECOGNIZED", "pi_unrecognized");
  assertPi(ai.packageName === opts.expectedPackageName && rd.requestPackageName === opts.expectedPackageName, "pi_pkg");
  const expectedNonce = E.base64UrlEncode(await E.sha256(opts.clientData));
  assertPi(typeof rd.nonce === "string" && E.constantTimeEqual(E.utf8Encode(rd.nonce), E.utf8Encode(expectedNonce)), "pi_nonce");
  const ts = Number(rd.timestampMillis);
  assertPi(Number.isSafeInteger(ts) && Math.abs(opts.now - ts) <= (opts.maxTimestampSkewMs ?? HUB_PROOF_MAX_SKEW_MS), "pi_ts");
  assertPi(Array.isArray(di.deviceRecognitionVerdict) && di.deviceRecognitionVerdict.includes("MEETS_DEVICE_INTEGRITY"), "pi_device");
  const reported = ai.certificateSha256Digests;
  assertPi(Array.isArray(reported) && reported.length, "pi_certs");
  const allowed = opts.allowedCertDigests.map(parseCertSha256Digest);
  const ok = reported.some(item => {
    if (typeof item !== "string") return false;
    try {
      const c = parseCertSha256Digest(item);
      return allowed.some(a => E.constantTimeEqual(a, c));
    } catch { return false; }
  });
  assertPi(ok, "pi_cert_mismatch");
  return p;
}
