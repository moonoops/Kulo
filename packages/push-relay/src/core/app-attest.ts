// SPDX-License-Identifier: Apache-2.0
import {
  base64Decode, base64UrlDecode, base64UrlEncode, concatBytes, constantTimeEqual, hexDecode, hexEncode,
  sha256, toArrayBufferBytes, utf8Encode,
} from "./base64.js";
import { decodeCbor, decodeCborPrefix, type CborKey, type CborValue } from "./cbor.js";
import { derEcdsaToP1363, validP1363 } from "./der.js";
import {
  type PushRelayAssertRequest, type PushRelayAttestRequest, validatePushRelayAssertRequest, validatePushRelayAttestRequest,
} from "./schema.js";
import type { AttestKeyRecord } from "./state-store.js";
import { verifyCertificateChain, type CertificateChainOptions } from "./x509.js";

type ClientData = Pick<PushRelayAttestRequest, "challenge" | "kind" | "env" | "platform" | "bundleId" | "apnsToken">;

export function buildCanonicalClientData(req: ClientData): Uint8Array<ArrayBuffer> {
  return utf8Encode(["kulo.app-attest.v1", req.challenge, req.kind, req.env, req.platform, req.bundleId, req.apnsToken].join("\0"));
}

function map(value: CborValue | undefined): Map<CborKey, CborValue> {
  if (!(value instanceof Map)) throw new Error("Expected a CBOR map");
  return value;
}

function bytes(value: CborValue | undefined): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Expected a CBOR byte string");
  return value;
}

async function proofNonce(authData: Uint8Array, req: ClientData) {
  const clientDataHash = await sha256(buildCanonicalClientData(req));
  return sha256(concatBytes(authData, clientDataHash));
}

async function verifyRelyingParty(authData: Uint8Array, req: ClientData, teamId: string) {
  const rpIdHash = await sha256(utf8Encode(teamId + "." + req.bundleId));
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
  // Apple's signed extension map can be present even with the ED flag clear.
  map(decodeCbor(rest));
}

const productionAaguid = utf8Encode("appattest" + "\0".repeat(7));
const developmentAaguid = utf8Encode("appattestdevelop");

export async function verifyAppAttestAttestation(input: PushRelayAttestRequest, options: CertificateChainOptions & {
  teamId: string;
  allowSandbox?: boolean;
}): Promise<Omit<AttestKeyRecord, "lastSignCount" | "grantGeneration" | "aaguid"> & { aaguid: string }> {
  const parsed = validatePushRelayAttestRequest(input);
  if (!parsed.ok) throw new Error("Invalid App Attest registration");
  const req = parsed.value;
  const object = map(decodeCbor(base64UrlDecode(req.attestationObject)));
  if (object.get("fmt") !== "apple-appattest") throw new Error("Unsupported attestation format");
  const statement = map(object.get("attStmt"));
  const certificates = statement.get("x5c");
  if (!Array.isArray(certificates)) throw new Error("Missing App Attest certificate chain");
  if (statement.has("receipt")) bytes(statement.get("receipt"));
  const authData = bytes(object.get("authData"));
  // 37-byte authenticator header, 16-byte AAGUID, two-byte length, 32-byte credential ID, then COSE_Key.
  if (authData.length <= 87 || !(authData[32]! & 0x40)) throw new Error("Missing attested credential data");
  if (authData[53] !== 0 || authData[54] !== 32 || signCount(authData) !== 0) throw new Error("Invalid credential data");
  const keyId = base64Decode(req.keyId);
  if (!constantTimeEqual(authData.subarray(55, 87), keyId)) throw new Error("Unexpected credential ID");
  const aaguid = authData.subarray(37, 53);
  if (req.env === "sandbox" && options.allowSandbox !== true) throw new Error("Development attestation is disabled");
  if (!constantTimeEqual(aaguid, req.env === "sandbox" ? developmentAaguid : productionAaguid)) throw new Error("Unexpected AAGUID");
  const rpIdHash = await verifyRelyingParty(authData, req, options.teamId);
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
  if (!constantTimeEqual(leaf.nonce, await proofNonce(authData, req))) throw new Error("App Attest nonce mismatch");
  return {
    keyId: req.keyId, spkiB64Url: base64UrlEncode(leaf.spki), rpIdHashHex: hexEncode(rpIdHash),
    // Hex preserves the production AAGUID's trailing NULs in text columns.
    env: req.env, platform: req.platform, bundleId: req.bundleId, aaguid: hexEncode(aaguid),
  };
}

export async function verifyAppAttestAssertion(input: PushRelayAssertRequest, record: AttestKeyRecord, { teamId }: {
  teamId: string;
}): Promise<number> {
  const parsed = validatePushRelayAssertRequest(input);
  if (!parsed.ok) throw new Error("Invalid App Attest assertion request");
  const req = parsed.value;
  if (record.keyId !== req.keyId || record.platform !== req.platform || record.bundleId !== req.bundleId || record.env !== req.env) {
    throw new Error("Mismatched assertion scope");
  }
  const object = map(decodeCbor(base64UrlDecode(req.assertion)));
  const signature = bytes(object.get("signature"));
  const authData = bytes(object.get("authenticatorData"));
  if (authData.length < 37) throw new Error("Truncated assertion authenticator data");
  validateExtensions(authData, 37);
  const rpIdHash = await verifyRelyingParty(authData, req, teamId);
  if (!constantTimeEqual(hexDecode(record.rpIdHashHex), rpIdHash)) throw new Error("Mismatched attested relying party");
  const nonce = await proofNonce(authData, req);
  const key = await crypto.subtle.importKey("spki", base64UrlDecode(record.spkiB64Url), {
    name: "ECDSA", namedCurve: "P-256",
  }, false, ["verify"]);
  // Apple signs the 32-byte nonce as the ECDSA/SHA-256 message. Web Crypto hashes this message internally.
  const verify = (sig: Uint8Array<ArrayBuffer>) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, nonce);
  // A DER signature may itself be exactly 64 bytes and a raw signature may start with a SEQUENCE tag.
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
