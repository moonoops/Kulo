// SPDX-License-Identifier: Apache-2.0
import {
  base64UrlDecode, base64UrlEncode, concatBytes, constantTimeEqual, hexEncode, sha256,
  toArrayBufferBytes, utf8Encode, type WebCryptoKey,
} from "./base64.js";

export const MAX_VOUCHER_TTL_MS = 10 * 60_000;
export const HUB_PROOF_MAX_SKEW_MS = 5 * 60_000;

// RFC 8410 Ed25519 SubjectPublicKeyInfo prefix for a 32-byte raw public key.
const ED25519_SPKI_PREFIX = Uint8Array.of(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00);

function decodeRawEd25519PublicKey(publicKey: string | Uint8Array): Uint8Array<ArrayBuffer> {
  const bytes = typeof publicKey === "string" ? base64UrlDecode(publicKey) : toArrayBufferBytes(publicKey);
  if (bytes.length !== 32) throw new TypeError("invalid_ed25519_public_key");
  return bytes;
}

/** Room routing key derived cryptographically from the Hub's persistent 32-byte Ed25519 public key. */
export async function deriveRoomId(roomPublicKey: string | Uint8Array): Promise<string> {
  const raw = decodeRawEd25519PublicKey(roomPublicKey);
  return base64UrlEncode(await sha256(raw));
}

/** Hash a 128-bit pairing join secret for /v1/pairing/session so DO storage never holds plaintext secrets. */
export async function computePairingJoinSecretHash(pairingJoinSecret: string): Promise<string> {
  return hexEncode(await sha256(utf8Encode(pairingJoinSecret)));
}

export async function importEd25519PublicKey(roomPublicKey: string | Uint8Array) {
  const raw = decodeRawEd25519PublicKey(roomPublicKey);
  const spki = concatBytes(ED25519_SPKI_PREFIX, raw);
  return crypto.subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
}

export async function verifyEd25519Signature(
  roomPublicKey: string | Uint8Array,
  signatureB64Url: string,
  message: Uint8Array,
): Promise<boolean> {
  try {
    const signature = base64UrlDecode(signatureB64Url);
    if (signature.length !== 64) return false;
    const key = await importEd25519PublicKey(roomPublicKey);
    return await crypto.subtle.verify("Ed25519", key, signature, toArrayBufferBytes(message));
  } catch {
    return false;
  }
}

export async function signEd25519Message(
  privateKey: WebCryptoKey,
  message: Uint8Array,
): Promise<string> {
  const signature = await crypto.subtle.sign("Ed25519", privateKey, toArrayBufferBytes(message));
  return base64UrlEncode(new Uint8Array(signature));
}

export interface HubGrantVoucherFields {
  roomId: string;
  hubId: string;
  deviceId: string;
  spkiSHA256: string;
  roomEpoch: number;
  voucherExp: number;
}

export function buildHubGrantVoucherMessage(fields: HubGrantVoucherFields): Uint8Array<ArrayBuffer> {
  return utf8Encode([
    "kulo-signal-grant-v1",
    fields.roomId,
    fields.hubId,
    fields.deviceId,
    fields.spkiSHA256,
    String(fields.roomEpoch),
    String(fields.voucherExp),
  ].join("\0"));
}

export async function verifyHubGrantVoucher(input: HubGrantVoucherFields & {
  roomPublicKey: string;
  hubGrantVoucher: string;
  now: number;
  maxVoucherTtlMs?: number;
}): Promise<boolean> {
  const maxTtl = input.maxVoucherTtlMs ?? MAX_VOUCHER_TTL_MS;
  if (!Number.isSafeInteger(input.voucherExp) || input.voucherExp <= input.now || input.voucherExp - input.now > maxTtl) {
    return false;
  }
  let derivedRoomId: string;
  try {
    derivedRoomId = await deriveRoomId(input.roomPublicKey);
  } catch {
    return false;
  }
  if (!constantTimeEqual(utf8Encode(derivedRoomId), utf8Encode(input.roomId))) {
    return false;
  }
  return verifyEd25519Signature(input.roomPublicKey, input.hubGrantVoucher, buildHubGrantVoucherMessage(input));
}

export interface HubWsProofFields {
  roomId: string;
  clusterEpoch: number;
  ts: number;
  nonce: string;
}

export function buildHubWsProofMessage(fields: HubWsProofFields): Uint8Array<ArrayBuffer> {
  return utf8Encode([
    "kulo-signal-hub-ws-v1",
    fields.roomId,
    String(fields.clusterEpoch),
    String(fields.ts),
    fields.nonce,
  ].join("\0"));
}

export function parseHubWsProofHeader(header: string): { ts: number; nonce: string; signature: string } | undefined {
  const parts = header.trim().split(".");
  if (parts.length !== 3) return undefined;
  const [tsRaw, nonce, signature] = parts;
  if (!tsRaw || !/^\d{1,16}$/.test(tsRaw)) return undefined;
  const ts = Number(tsRaw);
  if (!Number.isSafeInteger(ts) || ts <= 0) return undefined;
  if (!nonce || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return undefined;
  if (!signature || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return undefined;
  return { ts, nonce, signature };
}

export async function verifyHubWsProof(input: HubWsProofFields & {
  roomPublicKey: string;
  signature: string;
  now: number;
}): Promise<boolean> {
  if (Math.abs(input.now - input.ts) > HUB_PROOF_MAX_SKEW_MS) return false;
  let derivedRoomId: string;
  try {
    derivedRoomId = await deriveRoomId(input.roomPublicKey);
  } catch {
    return false;
  }
  if (!constantTimeEqual(utf8Encode(derivedRoomId), utf8Encode(input.roomId))) return false;
  return verifyEd25519Signature(input.roomPublicKey, input.signature, buildHubWsProofMessage(input));
}

export interface HubRevokeProofFields {
  roomId: string;
  targetDeviceHash?: string;
  targetGrantGeneration?: number;
  bumpRoomEpoch?: boolean;
  minRoomEpoch?: number;
  ts: number;
  nonce: string;
}

export function buildHubRevokeProofMessage(fields: HubRevokeProofFields): Uint8Array<ArrayBuffer> {
  return utf8Encode([
    "kulo-signal-revoke-v1",
    fields.roomId,
    fields.targetDeviceHash ?? "",
    fields.targetGrantGeneration === undefined ? "" : String(fields.targetGrantGeneration),
    fields.bumpRoomEpoch ? "1" : "0",
    fields.minRoomEpoch === undefined ? "" : String(fields.minRoomEpoch),
    String(fields.ts),
    fields.nonce,
  ].join("\0"));
}

export async function verifyHubRevokeProof(input: HubRevokeProofFields & {
  roomPublicKey: string;
  signature: string;
  now: number;
}): Promise<boolean> {
  if (Math.abs(input.now - input.ts) > HUB_PROOF_MAX_SKEW_MS) return false;
  let derivedRoomId: string;
  try {
    derivedRoomId = await deriveRoomId(input.roomPublicKey);
  } catch {
    return false;
  }
  if (!constantTimeEqual(utf8Encode(derivedRoomId), utf8Encode(input.roomId))) return false;
  return verifyEd25519Signature(input.roomPublicKey, input.signature, buildHubRevokeProofMessage(input));
}
