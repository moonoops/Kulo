// SPDX-License-Identifier: Apache-2.0
import {
  base64Decode, base64UrlDecode, base64UrlEncode, concatBytes, constantTimeEqual, hexDecode, hexEncode,
  sha256, toArrayBufferBytes, utf8Encode,
} from "./base64.js";
import { decodeCbor, decodeCborPrefix, type CborKey, type CborValue } from "./cbor.js";
import { derEcdsaToP1363, validP1363 } from "./der.js";
import type { SignalBundleId, SignalEnv, SignalPlatform } from "./schema.js";
import type { SignalAttestKeyRecord } from "./state-store.js";
import { verifyCertificateChain, type CertificateChainOptions } from "./x509.js";

export interface SignalAttestClientData {
  challenge: string;
  roomId: string;
  deviceId: string;
  env: SignalEnv;
  platform: SignalPlatform;
  bundleId: SignalBundleId;
}

export interface PairingAttestClientData {
  challenge: string;
  sessionId: string;
  env: SignalEnv;
  platform: SignalPlatform;
  bundleId: SignalBundleId;
}

/** Exact byte-level canonical clientData for /v1/signal/grant. */
export function buildSignalAttestClientData(input: SignalAttestClientData): Uint8Array<ArrayBuffer> {
  return utf8Encode([
    "kulo.signal-attest.v1",
    input.challenge,
    input.roomId,
    input.deviceId,
    input.env,
    input.platform,
    input.bundleId,
  ].join("\0"));
}

/** Exact byte-level canonical clientData for /v1/pairing/join. */
export function buildPairingAttestClientData(input: PairingAttestClientData): Uint8Array<ArrayBuffer> {
  return utf8Encode([
    "kulo.pairing-attest.v1",
    input.challenge,
    input.sessionId,
    input.env,
    input.platform,
    input.bundleId,
  ].join("\0"));
}

function map(value: CborValue | undefined): Map<CborKey, CborValue> {
  if (!(value instanceof Map)) throw new Error("Expected a CBOR map");
  return value;
}

function bytes(value: CborValue | undefined): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Expected a CBOR byte string");
  return value;
}

async function proofNonce(authData: Uint8Array, clientData: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const clientDataHash = await sha256(clientData);
  return sha256(concatBytes(authData, clientDataHash));
}

async function verifyRelyingParty(authData: Uint8Array, bundleId: string, teamId: string): Promise<Uint8Array<ArrayBuffer>> {
  const rpIdHash = await sha256(utf8Encode(teamId + "." + bundleId));
  if (!constantTimeEqual(authData.subarray(0, 32), rpIdHash)) throw new Error("Unexpected relying party");
  return rpIdHash;
}

function signCount(authData: Uint8Array): number {
  return new DataView(authData.buffer, authData.byteOffset, authData.byteLength).getUint32(33, false);
}

function validateExtensions(authData: Uint8Array, offset: number): void {
  const rest = authData.subarray(offset);
  if (rest.length === 0) {
    if (authData[32]! & 0x80) throw new Error("Missing authenticator extensions");
    return;
  }
  map(decodeCbor(rest));
}

const productionAaguid = utf8Encode("appattest" + "\0".repeat(7));
const developmentAaguid = utf8Encode("appattestdevelop");

export interface SignalAppAttestInput {
  keyId: string;
  env: SignalEnv;
  platform: "ios" | "watchos";
  bundleId: "io.kulo.app" | "io.kulo.app.watchkitapp";
  attestationObject: string;
  clientData: Uint8Array;
}

export async function verifySignalAppAttestAttestation(
  input: SignalAppAttestInput,
  options: CertificateChainOptions & { teamId: string; allowSandbox?: boolean },
): Promise<Omit<SignalAttestKeyRecord, "lastSignCount" | "grantGeneration" | "aaguid"> & { aaguid: string }> {
  const object = map(decodeCbor(base64UrlDecode(input.attestationObject)));
  if (object.get("fmt") !== "apple-appattest") throw new Error("Unsupported attestation format");
  const statement = map(object.get("attStmt"));
  const certificates = statement.get("x5c");
  if (!Array.isArray(certificates)) throw new Error("Missing App Attest certificate chain");
  if (statement.has("receipt")) bytes(statement.get("receipt"));
  const authData = bytes(object.get("authData"));
  // 37-byte header, 16-byte AAGUID, 2-byte credId length, 32-byte credId, then COSE_Key.
  if (authData.length <= 87 || !(authData[32]! & 0x40)) throw new Error("Missing attested credential data");
  if (authData[53] !== 0 || authData[54] !== 32 || signCount(authData) !== 0) throw new Error("Invalid credential data");
  const keyId = base64Decode(input.keyId);
  if (!constantTimeEqual(authData.subarray(55, 87), keyId)) throw new Error("Unexpected credential ID");
  const aaguid = authData.subarray(37, 53);
  if (input.env === "sandbox" && options.allowSandbox !== true) throw new Error("Development attestation is disabled");
  if (!constantTimeEqual(aaguid, input.env === "sandbox" ? developmentAaguid : productionAaguid)) {
    throw new Error("Unexpected AAGUID");
  }
  const rpIdHash = await verifyRelyingParty(authData, input.bundleId, options.teamId);
  const { value, bytesRead } = decodeCborPrefix(authData, 87);
  const cose = map(value);
  if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) throw new Error("Expected an ES256 credential key");
  const x = bytes(cose.get(-2));
  const y = bytes(cose.get(-3));
  if (x.length !== 32 || y.length !== 32) throw new Error("Invalid COSE coordinates");
  validateExtensions(authData, 87 + bytesRead);
  const leaf = await verifyCertificateChain(certificates.map(bytes), options);
  if (!constantTimeEqual(x, leaf.publicKey65.subarray(1, 33)) || !constantTimeEqual(y, leaf.publicKey65.subarray(33))) {
    throw new Error("Credential key does not match certificate");
  }
  if (!constantTimeEqual(keyId, await sha256(leaf.publicKey65))) throw new Error("Unexpected attested key identifier");
  if (!constantTimeEqual(leaf.nonce, await proofNonce(authData, input.clientData))) {
    throw new Error("App Attest nonce mismatch");
  }
  return {
    keyId: input.keyId,
    spkiB64Url: base64UrlEncode(leaf.spki),
    rpIdHashHex: hexEncode(rpIdHash),
    env: input.env,
    platform: input.platform,
    bundleId: input.bundleId,
    aaguid: hexEncode(aaguid),
  };
}

export interface SignalAppAssertInput {
  keyId: string;
  env: SignalEnv;
  platform: "ios" | "watchos";
  bundleId: "io.kulo.app" | "io.kulo.app.watchkitapp";
  assertion: string;
  clientData: Uint8Array;
}

export async function verifySignalAppAttestAssertion(
  input: SignalAppAssertInput,
  record: SignalAttestKeyRecord,
  options: { teamId: string },
): Promise<number> {
  if (record.keyId !== input.keyId || record.platform !== input.platform
    || record.bundleId !== input.bundleId || record.env !== input.env) {
    throw new Error("Mismatched assertion scope");
  }
  const object = map(decodeCbor(base64UrlDecode(input.assertion)));
  const signature = bytes(object.get("signature"));
  const authData = bytes(object.get("authenticatorData"));
  if (authData.length < 37) throw new Error("Truncated assertion authenticator data");
  validateExtensions(authData, 37);
  const rpIdHash = await verifyRelyingParty(authData, input.bundleId, options.teamId);
  if (!constantTimeEqual(hexDecode(record.rpIdHashHex), rpIdHash)) throw new Error("Mismatched attested relying party");
  const nonce = await proofNonce(authData, input.clientData);
  const key = await crypto.subtle.importKey(
    "spki",
    base64UrlDecode(record.spkiB64Url),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const verify = (sig: Uint8Array<ArrayBuffer>) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, nonce);
  const verifiedRaw = validP1363(signature, 32) && await verify(toArrayBufferBytes(signature));
  if (!verifiedRaw && !await verify(derEcdsaToP1363(signature))) {
    throw new Error("Invalid assertion signature");
  }
  const counter = signCount(authData);
  if (!Number.isInteger(record.lastSignCount) || record.lastSignCount < 0 || counter <= record.lastSignCount) {
    throw new Error("stale_assertion_counter");
  }
  return counter;
}
