import { createCipheriv, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  base64Decode, base64Encode, base64UrlDecode, base64UrlEncode, computeApnsKeyFingerprint, concatBytes, constantTimeEqual,
  createApnsJwtProvider, createPushRelayHandler, createSealKeyRing, decodeCbor, decodeCborPrefix,
  derEcdsaToP1363, deriveDeviceHash, deriveGrantRevocationKey,
  hexDecode, hexEncode, InMemoryRelayStateStore, parseApnsResponse, parseSealKeyRing, PUSH_RELAY_TOKEN_TTL_MS,
  sealRelayToken, unsealRelayToken, utf8Decode, utf8Encode, type ApnsTransportInput,
  type PushRelayHandlerDeps, type PushRelaySendResponse, type SealedRelayTokenPayload,
} from "../src/index.js";

const start = 1_811_111_111_123;
const appleKeyId = Buffer.alloc(32, 91).toString("base64");
const deviceToken = "aa12".repeat(16);
const notificationId = "c2427d5f-5c64-41c4-a443-53f7a37a74a6";
const rawSealKey = randomBytes(32);
const encodedSealKey = rawSealKey.toString("base64url");
const originalRing = createSealKeyRing({ old: rawSealKey });
const defaultGrant = async (): Promise<SealedRelayTokenPayload> => ({
  v: 1, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app", apnsToken: deviceToken,
  deviceHash: await deriveDeviceHash(appleKeyId), grantGeneration: 1, iat: start, exp: start + PUSH_RELAY_TOKEN_TTL_MS,
});

function independentlySeal(payload: unknown, aadKid = "old"): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", rawSealKey, iv);
  cipher.setAAD(Buffer.from("kulo.push-relay.token.v1\0" + aadKid));
  const body = Buffer.concat([iv, cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return "kpr1.old." + body.toString("base64url");
}

describe("binary encodings used by both runtimes", () => {
  it("accepts canonical base64 only, including its unused low bits", () => {
    for (const [encoded, text] of [["", ""], ["Zg==", "f"], ["Zm8=", "fo"], ["Zm9v", "foo"]]) {
      expect(base64Encode(utf8Encode(text!))).toBe(encoded);
      expect(utf8Decode(base64Decode(encoded!))).toBe(text);
    }
    for (const bad of ["A", "AA", "AA=", "AA==\n", "A=A=", "AB==", "AAB=", "____", " A==", "A==="]) {
      expect(() => base64Decode(bad)).toThrow();
    }
    for (const bad of ["A", "AR", "AAB", "+w", "_w=", "--\n", "A/A"]) expect(() => base64UrlDecode(bad)).toThrow();
    const bytes = randomBytes(300_001);
    expect(base64Encode(bytes)).toBe(bytes.toString("base64"));
    expect(Buffer.from(base64UrlDecode(base64UrlEncode(bytes)))).toEqual(bytes);
  });

  it("preserves sliced views, full UTF-8, exact hex pairs and unequal lengths", () => {
    expect(hexEncode(hexDecode("cAbA00"))).toBe("caba00");
    expect(() => hexDecode("ffc")).toThrow();
    expect(() => hexDecode("g0")).toThrow();
    expect(utf8Decode(utf8Encode("\uFEFF🧭字"))).toBe("\uFEFF🧭字");
    expect(() => utf8Decode(Uint8Array.of(0xc3, 0x28))).toThrow();
    const bytes = Uint8Array.of(1, 2, 3);
    expect(concatBytes(bytes.subarray(1), bytes.subarray(0, 1))).toEqual(Uint8Array.of(2, 3, 1));
    expect(constantTimeEqual(bytes, bytes.slice())).toBe(true);
    expect(constantTimeEqual(bytes, Uint8Array.of(1, 2, 4))).toBe(false);
    expect(constantTimeEqual(bytes, Uint8Array.of(1, 2, 3, 0))).toBe(false);
    expect(constantTimeEqual(new Uint8Array(), Uint8Array.of(0))).toBe(false);
  });

  it("decodes a bounded CBOR prefix, preserving integer keys, simple values and arbitrary text keys", () => {
    const map = Uint8Array.of(0xa2, 1, 0x82, 0xf4, 0xf5, 0x21, 0x42, 0xff, 0x80);
    const framed = concatBytes(Uint8Array.of(0), map, Uint8Array.of(0xf6));
    const item = decodeCborPrefix(framed, 1, { maxBytes: map.length, maxCollectionLength: 2 });
    expect(item.bytesRead).toBe(map.length);
    expect(item.value).toEqual(new Map<unknown, unknown>([[1, [false, true]], [-2, Uint8Array.of(255, 128)]]));
    expect(decodeCborPrefix(framed, 1 + item.bytesRead).value).toBeNull();
    expect(() => decodeCborPrefix(framed, 1, { maxBytes: map.length - 1 })).toThrow();
    expect(() => decodeCbor(map, { maxCollectionLength: 1 })).toThrow();
    const textKey = concatBytes(Uint8Array.of(0xa1, 0x69), utf8Encode("__proto__"), Uint8Array.of(0x61, 0x78));
    expect(decodeCbor(textKey)).toEqual(new Map([["__proto__", "x"]]));
    expect(() => decodeCbor(Uint8Array.of(0x61, 0xff))).toThrow();
  });

  it.each([
    [32, "ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"],
    [48, "ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973"],
  ] as const)("converts only positive, minimal ECDSA scalars below the order at %i bytes", (size, order) => {
    const signature = (r: Uint8Array) => Uint8Array.of(0x30, r.length + 5, 2, r.length, ...r, 2, 1, 1);
    const largest = hexDecode((BigInt("0x" + order) - 1n).toString(16));
    const result = derEcdsaToP1363(signature(Uint8Array.of(0, ...largest)), size);
    expect(result.subarray(0, size)).toEqual(largest);
    expect(result.subarray(size)).toEqual(Uint8Array.of(...new Uint8Array(size - 1), 1));
    for (const bad of [[], [0], [0x80], [0, 1], [0, ...hexDecode(order)], [1, ...new Uint8Array(size)]]) {
      expect(() => derEcdsaToP1363(signature(Uint8Array.from(bad)), size)).toThrow();
    }
  });
});

describe("authenticated relay grants", () => {
  it("opens prior generations of the seal key and binds even aliases for the very same AES key", async () => {
    const [old, payload] = await Promise.all([originalRing, defaultGrant()]);
    const first = await sealRelayToken(old, payload, start);
    expect(await sealRelayToken(old, payload, start)).not.toBe(first);
    const rotated = await parseSealKeyRing("new:" + randomBytes(32).toString("base64url") + ", old:" + encodedSealKey);
    expect(await unsealRelayToken(rotated, first, start)).toEqual(payload);
    const second = await sealRelayToken(rotated, payload, start);
    expect(second).toMatch(/^kpr1\.new\./);
    await expect(unsealRelayToken(old, second, start)).rejects.toThrow("invalid_relay_token");
    const aliases = await parseSealKeyRing(JSON.stringify({ old: encodedSealKey, new: encodedSealKey }), "new");
    expect(aliases.activeKid).toBe("new");
    const body = Buffer.from(first.split(".")[2]!, "base64url");
    body[body.length - 1] = body[body.length - 1]! ^ 1;
    for (const damaged of [first.replace(".old.", ".new."), "kpr1.old." + body.toString("base64url"), first.replace("kpr1", "kpr2")]) {
      await expect(unsealRelayToken(aliases, damaged, start)).rejects.toThrow("invalid_relay_token");
    }
    expect((await parseSealKeyRing('{"9":"' + encodedSealKey + '","2":"' + encodedSealKey + '"}')).activeKid).toBe("9");
    for (const bad of ["", "a:AA", "one:" + encodedSealKey + ",one:" + encodedSealKey,
      '{"same":"' + encodedSealKey + '","same":"' + encodedSealKey + '"}']) {
      await expect(parseSealKeyRing(bad)).rejects.toThrow();
    }
    await expect(parseSealKeyRing("old:" + encodedSealKey, "missing")).rejects.toThrow();
  });

  it("authenticates independently sealed fields before classifying expiry in Unix milliseconds", async () => {
    const [ring, payload] = await Promise.all([originalRing, defaultGrant()]);
    const token = independentlySeal(payload);
    expect(await unsealRelayToken(ring, token, payload.exp - 1)).toEqual(payload);
    await expect(unsealRelayToken(ring, token, payload.exp)).rejects.toThrow("relay_token_expired");
    const invalidFields = [
      { v: 2 }, { kind: "key" }, { env: "dev" }, { platform: "watchos" }, { bundleId: "io.other" },
      { apnsToken: "b" }, { apnsToken: "AB".repeat(32) }, { grantGeneration: 0 }, { deviceHash: "x" },
      { iat: -1 }, { iat: payload.exp + 1 }, { exp: 0.5 }, { grantGeneration: 0.5 }, { title: "extra" }, { iat: undefined },
    ];
    for (const changes of invalidFields) {
      await expect(unsealRelayToken(ring, independentlySeal({ ...payload, ...changes }), payload.exp)).rejects.toThrow("invalid_relay_token");
    }
    expect(deriveGrantRevocationKey(payload.deviceHash, 1)).not.toBe(deriveGrantRevocationKey(payload.deviceHash, 2));
    expect(await deriveDeviceHash(appleKeyId)).not.toBe(await deriveDeviceHash(randomBytes(32).toString("base64")));
  });

  it("pre-imports and caches AES-GCM CryptoKeys during parseSealKeyRing so sealing and unsealing never call importKey", async () => {
    const freshKey = randomBytes(32).toString("base64url");
    const setting = "v1:" + freshKey;
    const importSpy = vi.spyOn(crypto.subtle, "importKey");
    onTestFinished(() => { importSpy.mockRestore(); });
    const ring1 = await parseSealKeyRing(setting);
    const ring2 = await parseSealKeyRing(setting);
    expect(importSpy).toHaveBeenCalledTimes(1);
    const payload = await defaultGrant();
    const token = await sealRelayToken(ring1, payload, start);
    expect(await unsealRelayToken(ring2, token, start)).toEqual(payload);
    expect(importSpy).toHaveBeenCalledTimes(1);
  });
});

describe("APNs provider token", () => {
  it("signs an independently verifiable ES256 JWT, coalesces callers and expires the matching key's cache", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keys = { teamId: "ABCDEFGHIJ", keyId: "1234567890", privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
    const provider = await createApnsJwtProvider(keys);
    const [one, concurrent] = await Promise.all([provider.getToken(start), provider.getToken(start)]);
    expect(concurrent).toBe(one);
    const [header, claims, sig] = one.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "ES256", kid: keys.keyId });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iss: keys.teamId, iat: Math.floor(start / 1000) });
    const signature = Buffer.from(sig!, "base64url");
    expect(signature).toHaveLength(64);
    expect(verify("sha256", Buffer.from(header + "." + claims), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
    provider.invalidate("OTHER", keys.keyId);
    expect(await provider.getToken(start + 50 * 60_000 - 1)).toBe(one);
    const fresh = await provider.getToken(start + 50 * 60_000);
    expect(fresh).not.toBe(one);
    provider.invalidate(keys.teamId, keys.keyId);
    expect(await provider.getToken(start + 51 * 60_000)).not.toBe(fresh);
    await expect(createApnsJwtProvider({ ...keys, privateKeyPem: "wrong" })).rejects.toThrow();
  });

  it("invalidates only the signed token that expired, including while its replacement is being signed", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const teamId = "ABCDEFGHIJ", keyId = "1234567890";
    const provider = await createApnsJwtProvider({
      teamId, keyId, privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const sign = vi.spyOn(crypto.subtle, "sign");
    onTestFinished(() => { sign.mockRestore(); });
    const [first, held] = await Promise.all([provider.getToken(start), provider.getToken(start)]);
    expect(held).toBe(first);
    provider.invalidate("OTHER", keyId, first);
    provider.invalidate(teamId, "OTHER", first);
    provider.invalidate(teamId, keyId, "wrong-token");
    const refreshTime = start + 1000;
    expect(await provider.getToken(refreshTime)).toBe(first);
    expect(sign).toHaveBeenCalledTimes(1);

    provider.invalidate(teamId, keyId, first);
    const signing = provider.getToken(refreshTime);
    provider.invalidate(teamId, keyId, held);
    const [replacement, shared] = await Promise.all([signing, provider.getToken(refreshTime)]);
    expect(replacement).not.toBe(first);
    expect(shared).toBe(replacement);
    provider.invalidate(teamId, keyId, held);
    expect(await provider.getToken(refreshTime)).toBe(replacement);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it("computes an 8-byte SHA-256 key fingerprint independent of newline escaping without leaking key bytes", async () => {
    const firstPem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const secondPem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const fp1 = await computeApnsKeyFingerprint(firstPem);
    const fpEscaped = await computeApnsKeyFingerprint("  " + firstPem.replaceAll("\n", "\\n") + "  ");
    const fp2 = await computeApnsKeyFingerprint(secondPem);
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(fpEscaped).toBe(fp1);
    expect(fp2).not.toBe(fp1);
    expect(firstPem.includes(fp1)).toBe(false);
    await expect(computeApnsKeyFingerprint("not-a-key")).rejects.toThrow("invalid_apns_signing_key");
  });
});

async function handlerFixture(overrides: Partial<PushRelayHandlerDeps> = {}) {
  const ring = await originalRing;
  let clock = start;
  const payload = await defaultGrant();
  const relayToken = await sealRelayToken(ring, payload, start);
  const send = vi.fn(async (_: ApnsTransportInput): Promise<PushRelaySendResponse> => ({ ok: true, status: 200 }));
  const jwt = { getToken: vi.fn(async () => "test.jwt"), invalidate: vi.fn() };
  const log = vi.fn();
  const stateStore = new InMemoryRelayStateStore();
  const handler = createPushRelayHandler({
    sealKeys: ring, stateStore, teamId: "ABCDEFGHIJ", keyId: "1234567890",
    apnsJwt: jwt, apnsTransport: { send }, log, now: () => clock, ...overrides,
  });
  const background = { relayToken, pushType: "e2ee_background", collapseIdHash: "hub.h." + "b".repeat(48), notificationId };
  const post = (path: string, body: unknown, clientKey?: string) => handler(
    new Request("https://relay.test" + path, { method: "POST", body: JSON.stringify(body) }), { clientKey },
  );
  const push = (body: unknown = background, clientKey?: string) => post("/v1/push", body, clientKey);
  return { handler, payload, relayToken, stateStore, send, jwt, log, background, post, push, setTime: (time: number) => { clock = time; } };
}

describe("APNs receipt handling and provider token refresh", () => {
  const expired = { ok: false, status: 403, reason: "ExpiredProviderToken" };

  it.each([502, 504])("reports a missing %i receipt as a transport error and preserves known rejections", async status => {
    const f = await handlerFixture();
    const known = { ok: false, status, reason: "ApnsRejected" };
    f.send.mockResolvedValueOnce({ ok: false, status, reason: "ApnsDeliveryUnknown" }).mockResolvedValueOnce(known);
    const missing = await f.push();
    expect(missing.status).toBe(502);
    expect(await missing.json()).toEqual({ ok: false, code: "apns_transport_error" });
    expect(f.log.mock.calls).toEqual([[{ event: "push", status: 502, code: "apns_transport_error" }]]);
    expect(f.send).toHaveBeenCalledTimes(1);
    const rejection = await f.push();
    expect(rejection.status).toBe(status);
    expect(await rejection.json()).toEqual(known);
  });

  it("resends the same notification once with a fresh JWT after an expired-token rejection", async () => {
    const f = await handlerFixture({ rateLimits: { device: 1, client: 1 } });
    f.jwt.getToken.mockImplementation(async () => f.jwt.invalidate.mock.calls.length ? "jwt2" : "jwt1");
    f.send.mockImplementationOnce(async () => { f.setTime(start + 1234); return expired; });
    const response = await f.push(f.background, "client");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, status: 200 });
    expect(f.jwt.invalidate.mock.calls).toEqual([["ABCDEFGHIJ", "1234567890", "jwt1"]]);
    expect(f.jwt.getToken.mock.calls).toEqual([[start], [start + 1234]]);
    expect(f.send).toHaveBeenCalledTimes(2);
    const first = f.send.mock.calls[0]![0];
    expect(first.jwt).toBe("jwt1");
    expect(f.send.mock.calls[1]![0]).toEqual({ ...first, jwt: "jwt2" });
  });

  it("awaits async provider invalidation before retrying ExpiredProviderToken or returning InvalidProviderToken", async () => {
    let invalidated = false;
    const f = await handlerFixture();
    f.jwt.getToken.mockImplementation(async () => (invalidated ? "fresh.jwt" : "stale.jwt"));
    f.jwt.invalidate.mockImplementation(async () => {
      await Promise.resolve();
      invalidated = true;
    });
    f.send.mockResolvedValueOnce(expired).mockResolvedValueOnce({ ok: true, status: 200 });
    const retried = await f.push();
    expect(retried.status).toBe(200);
    expect(f.send.mock.calls[0]![0].jwt).toBe("stale.jwt");
    expect(f.send.mock.calls[1]![0].jwt).toBe("fresh.jwt");

    let circuitInvalidated = false;
    f.jwt.invalidate.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      circuitInvalidated = true;
    });
    f.send.mockResolvedValueOnce({ ok: false, status: 403, reason: "InvalidProviderToken" });
    const rejected = await f.push();
    expect(rejected.status).toBe(403);
    expect(circuitInvalidated).toBe(true);
  });

  it("returns the second expired-token receipt and allows the next push", async () => {
    const f = await handlerFixture();
    f.send.mockResolvedValueOnce(expired).mockResolvedValueOnce(expired);
    const response = await f.push();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(expired);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect((await f.push()).status).toBe(200);
  });

  it.each(["before", "during"] as const)("honors a circuit opened %s retry signing", async phase => {
    const f = await handlerFixture();
    const otherId = "2989daf2-c1d1-4eba-bbaa-09176b233131";
    const competingPush = () => f.push({ ...f.background, notificationId: otherId });
    if (phase === "before") {
      f.send.mockImplementationOnce(async () => { await competingPush(); return expired; });
    } else {
      f.send.mockResolvedValueOnce(expired);
      f.jwt.getToken.mockResolvedValueOnce("test.jwt").mockImplementationOnce(async () => {
        await competingPush();
        return "refreshed.jwt";
      });
    }
    f.send.mockResolvedValueOnce({ ok: false, status: 403, reason: "InvalidProviderToken" });
    const response = await f.push();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, code: "apns_circuit_open", retryAfterMs: 60_000 });
    expect(f.jwt.invalidate).toHaveBeenCalledWith("ABCDEFGHIJ", "1234567890", "test.jwt");
    expect(f.jwt.getToken).toHaveBeenCalledTimes(phase === "before" ? 2 : 3);
    expect(f.send.mock.calls.map(([input]) => input.headers["apns-id"])).toEqual([notificationId, otherId]);
  });

  it.each(["InvalidProviderToken", "MissingProviderToken"])("opens the circuit for 60 seconds after a retry gets %s", async reason => {
    const f = await handlerFixture();
    const rejection = { ok: false, status: 403, reason };
    f.send.mockResolvedValueOnce(expired).mockResolvedValueOnce(rejection);
    const response = await f.push();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(rejection);
    expect(f.jwt.invalidate).toHaveBeenLastCalledWith("ABCDEFGHIJ", "1234567890");
    f.setTime(start + 59_999);
    const blocked = await f.push();
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toEqual({ ok: false, code: "apns_circuit_open", retryAfterMs: 1 });
    expect(f.send).toHaveBeenCalledTimes(2);
    f.setTime(start + 60_000);
    expect((await f.push()).status).toBe(200);
  });

  it.each([
    ["a lost receipt", { ok: false, status: 504, reason: "ApnsDeliveryUnknown" }],
    ["an inconsistent receipt", { ok: true, status: 403, reason: "InvalidProviderToken" }],
    ["a bodyless HTTP status", { ok: false, status: 204 }],
    ["a transport exception", new Error("connection closed")],
  ] as const)("returns a transport error after a retry with %s", async (_name, result) => {
    const f = await handlerFixture();
    f.send.mockResolvedValueOnce(expired);
    if (result instanceof Error) f.send.mockRejectedValueOnce(result);
    else f.send.mockResolvedValueOnce(result);
    const response = await f.push();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, code: "apns_transport_error" });
    expect(f.log.mock.calls).toEqual([[{ event: "push", status: 502, code: "apns_transport_error" }]]);
    expect(f.send).toHaveBeenCalledTimes(2);
  });
});

describe("blind push, expiry and control-plane errors", () => {
  it("preserves a live revocation at the in-memory capacity limit and reclaims it once expired", async () => {
    const store = new InMemoryRelayStateStore(1);
    await store.revokeGrant("one", start + 1, start);
    await expect(store.revokeGrant("two", start + 10, start)).rejects.toThrow();
    expect(await store.isGrantRevoked("one", start)).toBe(true);
    await store.revokeGrant("two", start + 10, start + 1);
    expect(await store.isGrantRevoked("two", start + 1)).toBe(true);
    expect(await store.isGrantRevoked("one", start + 1)).toBe(false);
  });

  it("revokes immediately, retains independent grants and acknowledges authenticated expired revocations", async () => {
    const f = await handlerFixture();
    expect((await f.push()).status).toBe(200);
    for (let i = 0; i < 2; i++) expect(await (await f.post("/v1/revoke", { relayToken: f.relayToken })).json()).toEqual({ ok: true });
    const revoked = await f.push();
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ ok: false, code: "relay_token_revoked" });
    const next = await sealRelayToken(await originalRing, { ...f.payload, grantGeneration: 2 }, start);
    expect((await f.push({ ...f.background, relayToken: next })).status).toBe(200);
    f.setTime(start + 90 * 24 * 60 * 60_000);
    const expired = await f.push({ ...f.background, relayToken: next });
    expect(expired.status).toBe(401);
    expect(await expired.json()).toEqual({ ok: false, code: "relay_token_expired" });
    expect((await f.post("/v1/revoke", { relayToken: next })).status).toBe(200);
    for (const bad of ["bad", next.replace(".old.", ".unknown.")]) {
      for (const response of [await f.post("/v1/revoke", { relayToken: bad }), await f.push({ ...f.background, relayToken: bad })]) {
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ ok: false, code: "invalid_relay_token" });
      }
    }
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it("rejects an issued sandbox grant before revocation lookup, rate limiting or delivery once sandbox is disabled", async () => {
    const enabled = await handlerFixture({ allowSandbox: true });
    const relayToken = await sealRelayToken(await originalRing, { ...enabled.payload, env: "sandbox" }, start);
    const request = { ...enabled.background, relayToken };
    expect((await enabled.push(request)).status).toBe(200);
    expect(enabled.send.mock.calls[0]![0].env).toBe("sandbox");
    for (const settings of [{}, { allowSandbox: false }]) {
      const f = await handlerFixture(settings);
      const lookup = vi.spyOn(f.stateStore, "isGrantRevoked");
      const rate = vi.spyOn(f.stateStore, "checkRateLimit");
      const response = await f.push(request, "client");
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ ok: false, code: "sandbox_disabled" });
      expect(lookup).not.toHaveBeenCalled();
      expect(rate).not.toHaveBeenCalled();
      expect(f.jwt.getToken).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    }
  });

  it("allows 60 revocations per minute by default", async () => {
    const f = await handlerFixture();
    const revoke = () => f.post("/v1/revoke", { relayToken: f.relayToken }, "client");
    for (let i = 0; i < 60; i++) expect((await revoke()).status).toBe(200);
    const limited = await revoke();
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ ok: false, code: "rate_limited", retryAfterMs: 60_000 });
  });

  it("limits valid revocation requests by client before unsealing and writing, independently of registration", async () => {
    const ring = await originalRing;
    const getKey = vi.fn(ring.getKey);
    const f = await handlerFixture({ sealKeys: { ...ring, getKey }, rateLimits: { revoke: 1, register: 1 } });
    const write = vi.spyOn(f.stateStore, "revokeGrant");
    const rate = vi.spyOn(f.stateStore, "checkRateLimit");
    const revoke = (client: string) => f.post("/v1/revoke", { relayToken: f.relayToken }, client);
    expect((await f.post("/v1/revoke", {}, "client-a")).status).toBe(400);
    expect(rate).not.toHaveBeenCalled();
    expect((await revoke("client-a")).status).toBe(200);
    f.setTime(start + 58_499);
    const limited = await revoke("client-a");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("2");
    expect(await limited.json()).toEqual({ ok: false, code: "rate_limited", retryAfterMs: 1501 });
    expect(getKey).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);

    const registration = await f.post("/v1/register/assert", {
      challenge: Buffer.alloc(32).toString("base64url"), kind: "device", env: "production", platform: "ios",
      bundleId: "io.kulo.app", apnsToken: deviceToken, keyId: appleKeyId, assertion: "AQ",
    }, "client-a");
    expect(registration.status).toBe(401);
    expect(await registration.json()).toEqual({ ok: false, code: "invalid_challenge" });
    expect((await revoke("client-b")).status).toBe(200);
    f.setTime(start + 60_000);
    expect((await revoke("client-a")).status).toBe(200);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it.each(["InvalidProviderToken", "MissingProviderToken"])("breaks for 60 seconds after %s", async reason => {
    const f = await handlerFixture();
    f.send.mockResolvedValueOnce({ ok: false, status: 403, reason });
    const first = await f.push();
    expect(first.status).toBe(403);
    expect(await first.json()).toEqual({ ok: false, status: 403, reason });
    expect(f.jwt.invalidate).toHaveBeenCalledWith("ABCDEFGHIJ", "1234567890");
    f.setTime(start + 59_999);
    const blocked = await f.push({ invalid: true });
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get("retry-after")).toBe("1");
    expect(await blocked.json()).toEqual({ ok: false, code: "apns_circuit_open", retryAfterMs: 1 });
    expect(f.send).toHaveBeenCalledTimes(1);
    f.setTime(start + 60_000);
    expect((await f.push()).status).toBe(200);
  });

  it("returns the APNs receipt, preserves milliseconds, and logs only the fixed route, status and relay code", async () => {
    const f = await handlerFixture();
    const enc = { alg: "A256GCM", kid: "encryption-key", kv: 1, iv: randomBytes(12).toString("base64url"), ct: randomBytes(32).toString("base64url") };
    const receipt = { ok: false, status: 410, reason: "Unregistered", apnsId: notificationId, timestamp: start + 13, retryAfterMs: 1250 };
    f.send.mockResolvedValueOnce(receipt);
    const reply = await f.push({ ...f.background, enc, expiration: 0 });
    expect(reply.status).toBe(410);
    expect(reply.headers.get("retry-after")).toBe("2");
    expect(await reply.json()).toEqual(receipt);
    expect(f.send.mock.calls[0]![0].headers).toEqual({
      "apns-id": notificationId, "apns-topic": "io.kulo.app", "apns-priority": "5", "apns-push-type": "background",
      "apns-expiration": "0", "apns-collapse-id": f.background.collapseIdHash,
    });
    f.send.mockRejectedValueOnce(new Error([deviceToken, f.relayToken, enc.ct].join(" ")));
    expect(await (await f.push()).json()).toEqual({ ok: false, code: "apns_transport_error" });
    await f.handler(new Request("https://relay.test/" + deviceToken));
    expect(f.log.mock.calls.flat()).toEqual([
      { event: "push", status: 410 }, { event: "push", status: 502, code: "apns_transport_error" },
      { event: "unknown", status: 404, code: "not_found" },
    ]);
    for (const sensitive of [deviceToken, f.relayToken, enc.ct, "test.jwt"]) expect(JSON.stringify(f.log.mock.calls)).not.toContain(sensitive);
  });

  it("rejects both byte limits and unknown plaintext before signing or calling Apple", async () => {
    const f = await handlerFixture();
    const oversized = new Request("https://relay.test/v1/push", {
      method: "POST", headers: { "content-length": "1" },
      body: new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(4096)); controller.enqueue(new Uint8Array(2049)); controller.close();
      } }), duplex: "half",
    } as RequestInit);
    const response = await f.handler(oversized);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ ok: false, code: "payload_too_large" });
    const enc = { alg: "A256GCM", kid: "k".repeat(128), kv: Number.MAX_SAFE_INTEGER,
      iv: randomBytes(12).toString("base64url"), ct: randomBytes(2700).toString("base64url") };
    const overApns = await f.push({ ...f.background, pushType: "e2ee_alert", locale: "zh", urgent: true, badge: 99, category: "KULO_TICKET_ATTENTION", enc });
    expect(overApns.status).toBe(413);
    expect(await overApns.json()).toEqual({ ok: false, code: "payload_too_large" });
    expect((await f.push({ ...f.background, body: "not permitted" })).status).toBe(400);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.jwt.getToken).not.toHaveBeenCalled();
  });

  it("allows a full-size attestation proof while keeping renewals and revocations within 6 KiB", async () => {
    const secret = "dev-only";
    const f = await handlerFixture({ attestMode: "secret", registerSecret: secret });
    const issued = await f.handler(new Request("https://relay.test/v1/challenge"));
    const { challenge } = await issued.json() as { challenge: string };
    const proof = {
      challenge, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app",
      apnsToken: deviceToken, keyId: appleKeyId, attestationObject: Buffer.alloc(65_536).toString("base64url"),
    };
    const response = await f.handler(new Request("https://relay.test/v1/register/attest", {
      method: "POST", headers: { "x-kulo-relay-register-secret": secret }, body: JSON.stringify(proof),
    }));
    expect(response.status).toBe(200);
    for (const [path, limit] of [["/v1/register/assert", 6144], ["/v1/revoke", 6144], ["/v1/register/attest", 96 * 1024]] as const) {
      const oversized = await f.handler(new Request("https://relay.test" + path, { method: "POST", body: " ".repeat(limit + 1) }));
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toEqual({ ok: false, code: "payload_too_large" });
    }
  });

  it("limits challenges and pushes by their separate subjects, recovers at the next window, never queries device records on push", async () => {
    const f = await handlerFixture({ rateLimits: { challenge: 1, device: 2, client: 1 } });
    const lookup = vi.spyOn(f.stateStore, "getAttestRecord");
    const get = (path: string, clientKey: string) => f.handler(new Request("https://relay.test" + path), { clientKey });
    expect(await (await get("/healthz", "ip1")).json()).toEqual({ ok: true, ready: true, attestMode: "strict" });
    const first = await get("/v1/challenge", "ip1");
    expect(first.headers.get("cache-control")).toBe("no-store");
    const challenge = await first.json() as { challenge: string; expiresAt: number };
    expect(base64UrlDecode(challenge.challenge)).toHaveLength(32);
    expect(challenge.expiresAt).toBe(start + 300_000);
    const limited = await get("/v1/challenge", "ip1");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await get("/v1/challenge", "ip2")).status).toBe(200);
    expect((await f.push(f.background, "ip1")).status).toBe(200);
    expect((await f.push(f.background, "ip1")).status).toBe(429);
    expect((await f.push(f.background, "ip2")).status).toBe(429);
    f.setTime(start + 60_000);
    expect((await f.push(f.background, "ip1")).status).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("short-circuits revoked relay tokens before consuming device or client rate-limit quotas", async () => {
    const f = await handlerFixture({ rateLimits: { device: 1, client: 1 } });
    expect((await f.post("/v1/revoke", { relayToken: f.relayToken })).status).toBe(200);
    const rateSpy = vi.spyOn(f.stateStore, "checkRateLimit");
    for (let i = 0; i < 3; i++) {
      const reply = await f.push(f.background, "same-client-ip");
      expect(reply.status).toBe(401);
      expect(await reply.json()).toEqual({ ok: false, code: "relay_token_revoked" });
    }
    expect(rateSpy).not.toHaveBeenCalled();
    const nextGen = await sealRelayToken(await originalRing, { ...f.payload, grantGeneration: 2 }, start);
    const validReply = await f.push({ ...f.background, relayToken: nextGen }, "same-client-ip");
    expect(validReply.status).toBe(200);
    expect(rateSpy).toHaveBeenCalledTimes(2);
  });

  it("evaluates device and client rate limits concurrently while preserving device-first rejection semantics", async () => {
    const f = await handlerFixture({ rateLimits: { device: 1, client: 1 } });
    let inFlight = 0;
    let maxInFlight = 0;
    const orig = f.stateStore.checkRateLimit.bind(f.stateStore);
    vi.spyOn(f.stateStore, "checkRateLimit").mockImplementation(async (bucket, limit, windowMs, now) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      try { return await orig(bucket, limit, windowMs, now); }
      finally { inFlight--; }
    });
    expect((await f.push(f.background, "ip-a")).status).toBe(200);
    expect(maxInFlight).toBe(2);
    // Advance clock so device (created at start) has shorter retryAfterMs than a fresh client bucket.
    f.setTime(start + 10_000);
    const limited = await f.push(f.background, "ip-b");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ ok: false, code: "rate_limited", retryAfterMs: 50_000 });
  });

  it("sanitizes upstream errors, timestamps, request identifiers and retry headers", () => {
    const headers = new Headers({ "apns-id": notificationId, "retry-after": new Date(start + 6123).toUTCString() });
    const value = parseApnsResponse(410, headers, JSON.stringify({ reason: "Unregistered", timestamp: start }), start);
    expect(value).toEqual({ ok: false, status: 410, reason: "Unregistered", timestamp: start, apnsId: notificationId,
      retryAfterMs: Date.parse(headers.get("retry-after")!) - start });
    expect(parseApnsResponse(403, new Headers({ "apns-id": "invalid", "retry-after": "-5" }),
      JSON.stringify({ reason: deviceToken, timestamp: start }))).toEqual({ ok: false, status: 403, reason: "ApnsRejected" });
  });
});

it("keeps the standalone source and the Web Standards core isolated", () => {
  const root = join(import.meta.dirname, "../src");
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? walk(path) : entry.name.endsWith(".ts") ? [path] : [];
    });
  }
  const files = walk(root);
  expect(files.length).toBeGreaterThan(10);
  for (const path of files) {
    const source = readFileSync(path, "utf8");
    expect(source, path).not.toMatch(/@kulo\//);
    if (path.startsWith(join(root, "core") + "/") || path === join(root, "adapters", "cloudflare-worker.ts")) {
      expect(source, path).not.toMatch(/node:|\bBuffer\b|\bprocess\b/);
    }
  }
});
