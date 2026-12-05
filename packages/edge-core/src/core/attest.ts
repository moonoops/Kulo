// SPDX-License-Identifier: Apache-2.0
import {
  base64Decode, base64UrlDecode, base64UrlEncode, concatBytes, constantTimeEqual,
  decodeCbor, decodeCborPrefix, derEcdsaToP1363, hexDecode, hexEncode, sha256,
  toArrayBufferBytes, utf8Decode, utf8Encode, validP1363,
  type CborKey, type CborValue, type WebCryptoKey,
} from "./codec.js";
import type { BaseAttestKeyRecord, BaseAttestStateStore } from "./state-do.js";
import { verifyCertificateChain, type CertificateChainOptions } from "./x509.js";

// --- Apple App Attest (9-step attestation + assertion counter) ---

const PROD_AAGUID = utf8Encode("appattest" + "\0".repeat(7));
const DEV_AAGUID = utf8Encode("appattestdevelop");

const asCborMap = (v: CborValue | undefined): Map<CborKey, CborValue> => {
  if (!(v instanceof Map)) throw new Error("Expected a CBOR map");
  return v;
};
const asCborBytes = (v: CborValue | undefined): Uint8Array => {
  if (!(v instanceof Uint8Array)) throw new Error("Expected a CBOR byte string");
  return v;
};
const proofNonce = async (authData: Uint8Array, clientData: Uint8Array) =>
  sha256(concatBytes(authData, await sha256(clientData)));
const readSignCount = (authData: Uint8Array) =>
  new DataView(authData.buffer, authData.byteOffset, authData.byteLength).getUint32(33, false);

async function verifyRp(authData: Uint8Array, bundleId: string, teamId: string) {
  const rpIdHash = await sha256(utf8Encode(`${teamId}.${bundleId}`));
  if (!constantTimeEqual(authData.subarray(0, 32), rpIdHash)) throw new Error("Unexpected relying party");
  return rpIdHash;
}

function validateExtensions(authData: Uint8Array, offset: number): void {
  const rest = authData.subarray(offset);
  if (!rest.length) {
    if (authData[32]! & 0x80) throw new Error("Missing authenticator extensions");
    return;
  }
  asCborMap(decodeCbor(rest));
}

export interface CoreAppAttestInput<E extends string, P extends string, B extends string> {
  keyId: string; env: E; platform: P; bundleId: B; attestationObject: string; clientData: Uint8Array;
}
export interface CoreAppAssertInput<E extends string, P extends string, B extends string> {
  keyId: string; env: E; platform: P; bundleId: B; assertion: string; clientData: Uint8Array;
}
export interface CoreAppAttestVerified<E extends string, P extends string, B extends string> {
  keyId: string; spkiB64Url: string; rpIdHashHex: string; env: E; platform: P; bundleId: B; aaguid: string;
}

export async function verifyCoreAppAttestAttestation<E extends "sandbox" | "production", P extends string, B extends string>(
  input: CoreAppAttestInput<E, P, B>,
  options: CertificateChainOptions & { teamId: string; allowSandbox?: boolean },
): Promise<CoreAppAttestVerified<E, P, B>> {
  const obj = asCborMap(decodeCbor(base64UrlDecode(input.attestationObject)));
  if (obj.get("fmt") !== "apple-appattest") throw new Error("Unsupported attestation format");
  const stmt = asCborMap(obj.get("attStmt"));
  const certs = stmt.get("x5c");
  if (!Array.isArray(certs)) throw new Error("Missing App Attest certificate chain");
  if (stmt.has("receipt")) asCborBytes(stmt.get("receipt"));
  const authData = asCborBytes(obj.get("authData"));
  if (authData.length <= 87 || !(authData[32]! & 0x40)) throw new Error("Missing attested credential data");
  if (authData[53] !== 0 || authData[54] !== 32 || readSignCount(authData) !== 0) throw new Error("Invalid credential data");
  const keyId = base64Decode(input.keyId);
  if (!constantTimeEqual(authData.subarray(55, 87), keyId)) throw new Error("Unexpected credential ID");
  const aaguid = authData.subarray(37, 53);
  if (input.env === "sandbox" && options.allowSandbox !== true) throw new Error("Development attestation is disabled");
  if (!constantTimeEqual(aaguid, input.env === "sandbox" ? DEV_AAGUID : PROD_AAGUID)) throw new Error("Unexpected AAGUID");
  const rpIdHash = await verifyRp(authData, input.bundleId, options.teamId);
  const { value, bytesRead } = decodeCborPrefix(authData, 87);
  const cose = asCborMap(value);
  if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) throw new Error("Expected an ES256 credential key");
  const x = asCborBytes(cose.get(-2));
  const y = asCborBytes(cose.get(-3));
  if (x.length !== 32 || y.length !== 32) throw new Error("Invalid COSE coordinates");
  validateExtensions(authData, 87 + bytesRead);
  const leaf = await verifyCertificateChain(certs.map(asCborBytes), options);
  if (!constantTimeEqual(x, leaf.publicKey65.subarray(1, 33)) || !constantTimeEqual(y, leaf.publicKey65.subarray(33))) {
    throw new Error("Credential key does not match certificate");
  }
  if (!constantTimeEqual(keyId, await sha256(leaf.publicKey65))) throw new Error("Unexpected attested key identifier");
  if (!constantTimeEqual(leaf.nonce, await proofNonce(authData, input.clientData))) {
    throw new Error("App Attest nonce mismatch");
  }
  return {
    keyId: input.keyId, spkiB64Url: base64UrlEncode(leaf.spki), rpIdHashHex: hexEncode(rpIdHash),
    env: input.env, platform: input.platform, bundleId: input.bundleId, aaguid: hexEncode(aaguid),
  };
}

export async function verifyCoreAppAttestAssertion<E extends string, P extends string, B extends string>(
  input: CoreAppAssertInput<E, P, B>,
  record: Pick<BaseAttestKeyRecord, "keyId" | "spkiB64Url" | "rpIdHashHex" | "env" | "platform" | "bundleId" | "lastSignCount">,
  options: { teamId: string },
): Promise<number> {
  if (record.keyId !== input.keyId || record.platform !== input.platform
    || record.bundleId !== input.bundleId || record.env !== input.env) {
    throw new Error("Mismatched assertion scope");
  }
  const obj = asCborMap(decodeCbor(base64UrlDecode(input.assertion)));
  const sig = asCborBytes(obj.get("signature"));
  const authData = asCborBytes(obj.get("authenticatorData"));
  if (authData.length < 37) throw new Error("Truncated assertion authenticator data");
  validateExtensions(authData, 37);
  const rpIdHash = await verifyRp(authData, input.bundleId, options.teamId);
  if (!constantTimeEqual(hexDecode(record.rpIdHashHex), rpIdHash)) throw new Error("Mismatched attested relying party");
  const nonce = await proofNonce(authData, input.clientData);
  const key = await crypto.subtle.importKey(
    "spki", base64UrlDecode(record.spkiB64Url), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"],
  );
  const verify = (s: Uint8Array<ArrayBuffer>) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, s, nonce);
  const okRaw = validP1363(sig, 32) && await verify(toArrayBufferBytes(sig));
  if (!okRaw && !await verify(derEcdsaToP1363(sig))) throw new Error("Invalid assertion signature");
  const counter = readSignCount(authData);
  if (!Number.isInteger(record.lastSignCount) || record.lastSignCount < 0 || counter <= record.lastSignCount) {
    throw new Error("stale_assertion_counter");
  }
  return counter;
}

/** Shared strict/secret App Attest registration & assertion counter flow for edge handlers. */
export async function completeAppleAttestFlow<E extends "sandbox" | "production", P extends string, B extends string>(opts: {
  mode: "strict" | "secret";
  teamId: string;
  now: number;
  allowSandbox?: boolean;
  trustedRoots?: readonly Uint8Array[];
  store: BaseAttestStateStore<E, P, B>;
  keyId: string; env: E; platform: P; bundleId: B;
  clientData: Uint8Array;
  attestationObject?: string;
  assertion?: string;
  verifyAttest?: () => Promise<CoreAppAttestVerified<E, P, B>>;
  verifyAssert?: (record: BaseAttestKeyRecord<E, P, B>) => Promise<number>;
  fail: (status: number, code: "invalid_attestation" | "invalid_assertion" | "key_already_attested" | "unknown_key" | "key_scope_mismatch" | "stale_assertion_counter") => Error;
}): Promise<number> {
  const rpIdHashHex = hexEncode(await sha256(utf8Encode(`${opts.teamId}.${opts.bundleId}`)));
  if (opts.attestationObject !== undefined) {
    let record: BaseAttestKeyRecord<E, P, B>;
    if (opts.mode === "secret") {
      record = {
        keyId: opts.keyId, spkiB64Url: "", rpIdHashHex, env: opts.env,
        platform: opts.platform, bundleId: opts.bundleId, lastSignCount: 0, grantGeneration: 1,
      };
    } else {
      try {
        const verified = opts.verifyAttest
          ? await opts.verifyAttest()
          : await verifyCoreAppAttestAttestation({
              keyId: opts.keyId, env: opts.env, platform: opts.platform, bundleId: opts.bundleId,
              attestationObject: opts.attestationObject, clientData: opts.clientData,
            }, { teamId: opts.teamId, now: opts.now, allowSandbox: opts.allowSandbox, trustedRoots: opts.trustedRoots });
        record = { ...verified, lastSignCount: 0, grantGeneration: 1 };
      } catch { throw opts.fail(401, "invalid_attestation"); }
    }
    const saved = await opts.store.saveAttestRecord(record);
    if (!saved.ok) throw opts.fail(409, saved.code);
    return 1;
  }

  const existing = await opts.store.getAttestRecord(opts.keyId);
  if (!existing) throw opts.fail(401, "unknown_key");
  let nextSignCount = existing.lastSignCount + 1;
  if (opts.mode === "strict") {
    if (!existing.spkiB64Url) throw opts.fail(401, "invalid_assertion");
    try {
      nextSignCount = opts.verifyAssert
        ? await opts.verifyAssert(existing)
        : await verifyCoreAppAttestAssertion({
            keyId: opts.keyId, env: opts.env, platform: opts.platform, bundleId: opts.bundleId,
            assertion: opts.assertion!, clientData: opts.clientData,
          }, existing, { teamId: opts.teamId });
    } catch (err) {
      if (err instanceof Error && err.message === "stale_assertion_counter") throw opts.fail(409, "stale_assertion_counter");
      throw opts.fail(401, "invalid_assertion");
    }
  }
  const advanced = await opts.store.advanceAssertionCounter({
    keyId: opts.keyId, nextSignCount, expectedRpIdHash: rpIdHashHex,
    expectedEnv: opts.env, expectedBundleId: opts.bundleId, expectedPlatform: opts.platform, now: opts.now,
  });
  if (!advanced.ok) throw opts.fail(advanced.code === "stale_assertion_counter" ? 409 : 401, advanced.code);
  return advanced.grantGeneration;
}

// --- AES-256-GCM Seal Key Ring & Sealed Token Codec ---

export type SealKeyMaterial = string | Uint8Array;
export interface SealKeyRing { readonly activeKid: string; getKey(kid: string): WebCryptoKey | undefined }

const cachedSealKeys = new Map<string, WebCryptoKey>();
async function importSealKey(bytes: Uint8Array<ArrayBuffer>): Promise<WebCryptoKey> {
  const digest = hexEncode(await sha256(bytes));
  const hit = cachedSealKeys.get(digest);
  if (hit) return hit;
  const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  if (!cachedSealKeys.has(digest)) {
    if (cachedSealKeys.size >= 32) {
      const oldest = cachedSealKeys.keys().next().value;
      if (oldest !== undefined) cachedSealKeys.delete(oldest);
    }
    cachedSealKeys.set(digest, key);
  }
  return cachedSealKeys.get(digest) ?? key;
}

async function importRing(entries: Iterable<[string, SealKeyMaterial]>, activeKid?: string): Promise<SealKeyRing> {
  const keys = new Map<string, WebCryptoKey>();
  let first: string | undefined;
  for (const [kid, mat] of entries) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(kid) || keys.has(kid)) throw new TypeError("invalid_seal_keys");
    const bytes = typeof mat === "string" ? base64UrlDecode(mat) : toArrayBufferBytes(mat);
    if (bytes.length !== 32) throw new TypeError("invalid_seal_keys");
    keys.set(kid, await importSealKey(bytes));
    first ??= kid;
  }
  const active = activeKid ?? first;
  if (!active || !keys.has(active)) throw new TypeError("invalid_active_seal_key");
  return Object.freeze({ activeKid: active, getKey: (k: string) => keys.get(k) });
}

export const createSealKeyRing = (
  keys: Readonly<Record<string, SealKeyMaterial>> | ReadonlyMap<string, SealKeyMaterial>,
  activeKid?: string,
) => importRing(keys instanceof Map ? keys : Object.entries(keys), activeKid);

export async function parseSealKeyRing(setting: string, activeKid?: string): Promise<SealKeyRing> {
  const text = setting.trim();
  if (text.startsWith("{")) {
    const pairs: [string, string][] = [];
    const re = /\s*("(?:\\.|[^"\\])*")\s*:\s*("(?:\\.|[^"\\])*")\s*([,}])/gy;
    re.lastIndex = 1;
    for (;;) {
      const m = re.exec(text);
      if (!m) throw new TypeError("invalid_seal_keys");
      try { pairs.push([JSON.parse(m[1]!), JSON.parse(m[2]!)]); } catch { throw new TypeError("invalid_seal_keys"); }
      if (m[3] === "}") { if (re.lastIndex !== text.length) throw new TypeError("invalid_seal_keys"); break; }
    }
    return importRing(pairs, activeKid);
  }
  return importRing(text.split(",").map((pair): [string, string] => {
    const [kid, val, extra] = pair.split(":");
    if (!kid || !val || extra !== undefined) throw new TypeError("invalid_seal_keys");
    return [kid.trim(), val.trim()];
  }), activeKid);
}

export async function deriveAppleDeviceHash(domainPrefix: string, keyId: string): Promise<string> {
  const keyBytes = base64Decode(keyId);
  if (keyBytes.length !== 32) throw new TypeError("invalid_key_id");
  return hexEncode(await sha256(concatBytes(utf8Encode(`${domainPrefix}\0`), keyBytes)));
}

export function formatGrantRevocationKey(deviceHash: string, grantGeneration: number, onInvalid: () => Error): string {
  if (!/^[0-9a-f]{64}$/.test(deviceHash) || !Number.isSafeInteger(grantGeneration) || grantGeneration < 1) throw onInvalid();
  return `${deviceHash}.${grantGeneration}`;
}

export interface SealTokenCodec<T extends { exp: number }> {
  prefix: string;
  aadPrefix: string;
  isFormat(token: string): boolean;
  isPayload(value: unknown): value is T;
  invalidError(): Error;
  expiredError(): Error;
}

export async function sealAesGcmToken<T extends { exp: number }>(
  ring: SealKeyRing, payload: T, codec: SealTokenCodec<T>, now = Date.now(),
): Promise<string> {
  if (!codec.isPayload(payload)) throw codec.invalidError();
  if (payload.exp <= now) throw codec.expiredError();
  const kid = ring.activeKid;
  const key = ring.getKey(kid);
  if (!key) throw new TypeError("invalid_active_seal_key");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8Encode(`${codec.aadPrefix}\0${kid}`), tagLength: 128 },
    key, utf8Encode(JSON.stringify(payload)),
  );
  return `${codec.prefix}.${kid}.${base64UrlEncode(concatBytes(iv, new Uint8Array(ct)))}`;
}

export async function unsealAesGcmToken<T extends { exp: number }>(
  ring: SealKeyRing, token: string, codec: SealTokenCodec<T>, now = Date.now(),
): Promise<T> {
  if (!codec.isFormat(token)) throw codec.invalidError();
  const [, kid, body] = token.split(".");
  const key = ring.getKey(kid!);
  if (!key) throw codec.invalidError();
  let value: unknown;
  try {
    const bytes = base64UrlDecode(body!);
    const clear = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: utf8Encode(`${codec.aadPrefix}\0${kid!}`), tagLength: 128 },
      key, bytes.subarray(12),
    );
    value = JSON.parse(utf8Decode(new Uint8Array(clear)));
  } catch { throw codec.invalidError(); }
  if (!codec.isPayload(value)) throw codec.invalidError();
  if (value.exp <= now) throw codec.expiredError();
  return value;
}
