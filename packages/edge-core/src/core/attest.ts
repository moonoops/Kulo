// SPDX-License-Identifier: Apache-2.0
import * as C from "./codec.js";
import type { BaseAttestKeyRecord, BaseAttestStateStore } from "./state-do.js";
import { verifyCertificateChain, type CertificateChainOptions } from "./x509.js";

const PROD_AAGUID = C.utf8Encode("appattest" + "\0".repeat(7));
const DEV_AAGUID = C.utf8Encode("appattestdevelop");
const asMap = (v: C.CborValue | undefined) => {
  if (!(v instanceof Map)) throw new Error("Expected CBOR map");
  return v as Map<C.CborKey, C.CborValue>;
};
const asBytes = (v: C.CborValue | undefined) => {
  if (!(v instanceof Uint8Array)) throw new Error("Expected CBOR bytes");
  return v;
};
const proofNonce = async (auth: Uint8Array, cd: Uint8Array) => C.sha256(C.concatBytes(auth, await C.sha256(cd)));
const readSignCount = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(33, false);
async function verifyRp(auth: Uint8Array, bundleId: string, teamId: string) {
  const rpIdHash = await C.sha256(C.utf8Encode(`${teamId}.${bundleId}`));
  if (!C.constantTimeEqual(auth.subarray(0, 32), rpIdHash)) throw new Error("Unexpected RP");
  return rpIdHash;
}
function validateExtensions(auth: Uint8Array, off: number): void {
  const rest = auth.subarray(off);
  if (rest.length) asMap(C.decodeCbor(rest));
  else if (auth[32]! & 0x80) throw new Error("Missing extensions");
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
  input: CoreAppAttestInput<E, P, B>, opts: CertificateChainOptions & { teamId: string; allowSandbox?: boolean },
): Promise<CoreAppAttestVerified<E, P, B>> {
  const obj = asMap(C.decodeCbor(C.base64UrlDecode(input.attestationObject)));
  if (obj.get("fmt") !== "apple-appattest") throw new Error("Unsupported fmt");
  const stmt = asMap(obj.get("attStmt"));
  const certs = stmt.get("x5c");
  if (!Array.isArray(certs)) throw new Error("Missing cert chain");
  if (stmt.has("receipt")) asBytes(stmt.get("receipt"));
  const auth = asBytes(obj.get("authData"));
  if (auth.length <= 87 || !(auth[32]! & 0x40) || auth[53] !== 0 || auth[54] !== 32 || readSignCount(auth) !== 0) {
    throw new Error("Invalid credential");
  }
  const keyId = C.base64Decode(input.keyId);
  if (!C.constantTimeEqual(auth.subarray(55, 87), keyId)) throw new Error("Unexpected credential ID");
  const aaguid = auth.subarray(37, 53);
  if ((input.env === "sandbox" && opts.allowSandbox !== true)
    || !C.constantTimeEqual(aaguid, input.env === "sandbox" ? DEV_AAGUID : PROD_AAGUID)) throw new Error("Unexpected AAGUID");
  const rpIdHash = await verifyRp(auth, input.bundleId, opts.teamId);
  const { value, bytesRead } = C.decodeCborPrefix(auth, 87);
  const cose = asMap(value);
  if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) throw new Error("Expected ES256");
  const [x, y] = [asBytes(cose.get(-2)), asBytes(cose.get(-3))];
  if (x.length !== 32 || y.length !== 32) throw new Error("Invalid COSE coords");
  validateExtensions(auth, 87 + bytesRead);
  const leaf = await verifyCertificateChain(certs.map(asBytes), opts);
  if (!C.constantTimeEqual(x, leaf.publicKey65.subarray(1, 33)) || !C.constantTimeEqual(y, leaf.publicKey65.subarray(33))
    || !C.constantTimeEqual(keyId, await C.sha256(leaf.publicKey65))
    || !C.constantTimeEqual(leaf.nonce, await proofNonce(auth, input.clientData))) throw new Error("Attestation mismatch");
  return {
    keyId: input.keyId, spkiB64Url: C.base64UrlEncode(leaf.spki), rpIdHashHex: C.hexEncode(rpIdHash),
    env: input.env, platform: input.platform, bundleId: input.bundleId, aaguid: C.hexEncode(aaguid),
  };
}
export async function verifyCoreAppAttestAssertion<E extends string, P extends string, B extends string>(
  input: CoreAppAssertInput<E, P, B>,
  rec: Pick<BaseAttestKeyRecord, "keyId" | "spkiB64Url" | "rpIdHashHex" | "env" | "platform" | "bundleId" | "lastSignCount">,
  opts: { teamId: string },
): Promise<number> {
  if (rec.keyId !== input.keyId || rec.platform !== input.platform || rec.bundleId !== input.bundleId || rec.env !== input.env) {
    throw new Error("Mismatched scope");
  }
  const obj = asMap(C.decodeCbor(C.base64UrlDecode(input.assertion)));
  const sig = asBytes(obj.get("signature"));
  const auth = asBytes(obj.get("authenticatorData"));
  if (auth.length < 37) throw new Error("Truncated assertion");
  validateExtensions(auth, 37);
  if (!C.constantTimeEqual(C.hexDecode(rec.rpIdHashHex), await verifyRp(auth, input.bundleId, opts.teamId))) throw new Error("Mismatched RP");
  const nonce = await proofNonce(auth, input.clientData);
  const key = await crypto.subtle.importKey("spki", C.base64UrlDecode(rec.spkiB64Url), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const check = (s: Uint8Array<ArrayBuffer>) => crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, s, nonce);
  if (!(C.validP1363(sig, 32) && await check(C.toArrayBufferBytes(sig))) && !await check(C.derEcdsaToP1363(sig))) {
    throw new Error("Invalid signature");
  }
  const count = readSignCount(auth);
  if (!Number.isInteger(rec.lastSignCount) || rec.lastSignCount < 0 || count <= rec.lastSignCount) throw new Error("stale_assertion_counter");
  return count;
}
export type AttestFlowError =
  | "invalid_attestation" | "invalid_assertion" | "key_already_attested"
  | "unknown_key" | "key_scope_mismatch" | "stale_assertion_counter";
export async function completeAppleAttestFlow<E extends "sandbox" | "production", P extends string, B extends string>(opts: {
  mode: "strict" | "secret"; teamId: string; now: number; allowSandbox?: boolean;
  trustedRoots?: readonly Uint8Array[]; store: BaseAttestStateStore<E, P, B>;
  keyId: string; env: E; platform: P; bundleId: B; clientData: Uint8Array;
  attestationObject?: string; assertion?: string; fail: (status: number, code: AttestFlowError) => Error;
}): Promise<number> {
  const { keyId, env, platform, bundleId, clientData, teamId, mode, now, store, fail } = opts;
  const rpIdHashHex = C.hexEncode(await C.sha256(C.utf8Encode(`${teamId}.${bundleId}`)));
  if (opts.attestationObject !== undefined) {
    let rec: BaseAttestKeyRecord<E, P, B> = { keyId, spkiB64Url: "", rpIdHashHex, env, platform, bundleId, lastSignCount: 0, grantGeneration: 1 };
    if (mode === "strict") {
      try {
        const v = await verifyCoreAppAttestAttestation(
          { keyId, env, platform, bundleId, attestationObject: opts.attestationObject, clientData },
          { teamId, now, allowSandbox: opts.allowSandbox, trustedRoots: opts.trustedRoots },
        );
        rec = { ...v, lastSignCount: 0, grantGeneration: 1 };
      } catch { throw fail(401, "invalid_attestation"); }
    }
    const saved = await store.saveAttestRecord(rec);
    if (!saved.ok) throw fail(409, saved.code);
    return 1;
  }
  const existing = await store.getAttestRecord(keyId);
  if (!existing) throw fail(401, "unknown_key");
  let nextSignCount = existing.lastSignCount + 1;
  if (mode === "strict") {
    if (!existing.spkiB64Url) throw fail(401, "invalid_assertion");
    try {
      nextSignCount = await verifyCoreAppAttestAssertion({ keyId, env, platform, bundleId, assertion: opts.assertion!, clientData }, existing, { teamId });
    } catch (err) {
      if (err instanceof Error && err.message === "stale_assertion_counter") throw fail(409, "stale_assertion_counter");
      throw fail(401, "invalid_assertion");
    }
  }
  const adv = await store.advanceAssertionCounter({
    keyId, nextSignCount, expectedRpIdHash: rpIdHashHex,
    expectedEnv: env, expectedBundleId: bundleId, expectedPlatform: platform, now,
  });
  if (!adv.ok) throw fail(adv.code === "stale_assertion_counter" ? 409 : 401, adv.code);
  return adv.grantGeneration;
}

// --- AES-256-GCM Seal Key Ring & Sealed Token Codec ---
export type SealKeyMaterial = string | Uint8Array;
export interface SealKeyRing { readonly activeKid: string; getKey(kid: string): C.WebCryptoKey | undefined }
const cachedSealKeys = new Map<string, C.WebCryptoKey>();
async function importSealKey(bytes: Uint8Array<ArrayBuffer>): Promise<C.WebCryptoKey> {
  const digest = C.hexEncode(await C.sha256(bytes));
  let key = cachedSealKeys.get(digest);
  if (key) return key;
  key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  if (cachedSealKeys.size >= 32) cachedSealKeys.delete(cachedSealKeys.keys().next().value!);
  cachedSealKeys.set(digest, key);
  return key;
}
async function importRing(entries: Iterable<[string, SealKeyMaterial]>, activeKid?: string): Promise<SealKeyRing> {
  const keys = new Map<string, C.WebCryptoKey>();
  let first: string | undefined;
  for (const [kid, mat] of entries) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(kid) || keys.has(kid)) throw new TypeError("invalid_seal_keys");
    const b = typeof mat === "string" ? C.base64UrlDecode(mat) : C.toArrayBufferBytes(mat);
    if (b.length !== 32) throw new TypeError("invalid_seal_keys");
    keys.set(kid, await importSealKey(b));
    first ??= kid;
  }
  const active = activeKid ?? first;
  if (!active || !keys.has(active)) throw new TypeError("invalid_active_seal_key");
  return Object.freeze({ activeKid: active, getKey: (k: string) => keys.get(k) });
}
export const createSealKeyRing = (
  keys: Readonly<Record<string, SealKeyMaterial>> | ReadonlyMap<string, SealKeyMaterial>, activeKid?: string,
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
      if (m[3] === "}") {
        if (re.lastIndex !== text.length) throw new TypeError("invalid_seal_keys");
        break;
      }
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
  const b = C.base64Decode(keyId);
  if (b.length !== 32) throw new TypeError("invalid_key_id");
  return C.hexEncode(await C.sha256(C.concatBytes(C.utf8Encode(`${domainPrefix}\0`), b)));
}
export function formatGrantRevocationKey(deviceHash: string, grantGen: number, onInvalid: () => Error): string {
  if (!/^[0-9a-f]{64}$/.test(deviceHash) || !Number.isSafeInteger(grantGen) || grantGen < 1) throw onInvalid();
  return `${deviceHash}.${grantGen}`;
}
export interface SealTokenCodec<T extends { exp: number }> {
  prefix: string; aadPrefix: string; isFormat(token: string): boolean;
  isPayload(value: unknown): value is T; invalidError(): Error; expiredError(): Error;
}
const gcm = (aadPrefix: string, kid: string, iv: Uint8Array<ArrayBuffer>) =>
  ({ name: "AES-GCM", iv, additionalData: C.nullJoin(aadPrefix, kid), tagLength: 128 });
export async function sealAesGcmToken<T extends { exp: number }>(
  ring: SealKeyRing, payload: T, codec: SealTokenCodec<T>, now = Date.now(),
): Promise<string> {
  if (!codec.isPayload(payload)) throw codec.invalidError();
  if (payload.exp <= now) throw codec.expiredError();
  const key = ring.getKey(ring.activeKid);
  if (!key) throw new TypeError("invalid_active_seal_key");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(gcm(codec.aadPrefix, ring.activeKid, iv), key, C.utf8Encode(JSON.stringify(payload)));
  return `${codec.prefix}.${ring.activeKid}.${C.base64UrlEncode(C.concatBytes(iv, new Uint8Array(ct)))}`;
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
    const b = C.base64UrlDecode(body!);
    const clear = await crypto.subtle.decrypt(gcm(codec.aadPrefix, kid!, b.subarray(0, 12)), key, b.subarray(12));
    value = JSON.parse(C.utf8Decode(new Uint8Array(clear)));
  } catch { throw codec.invalidError(); }
  if (!codec.isPayload(value)) throw codec.invalidError();
  if (value.exp <= now) throw codec.expiredError();
  return value;
}
export const createTokenSealer = <T extends { exp: number }>(codec: SealTokenCodec<T>) => ({
  seal: (ring: SealKeyRing, payload: T, now = Date.now()) => sealAesGcmToken(ring, payload, codec, now),
  unseal: (ring: SealKeyRing, token: string, now = Date.now()) => unsealAesGcmToken(ring, token, codec, now),
});
