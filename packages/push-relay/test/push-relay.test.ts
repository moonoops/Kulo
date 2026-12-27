// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as F from "@kulo/edge-core/test-fixtures";
import * as R from "../src/index.js";

const NOW = Date.UTC(2026, 3, 12, 12, 0, 0);
const START = 1_811_111_111_123;
const SECRET_HDR = "X-Kulo-Relay-Register-Secret";
const SECRET = F.fillB64(0x63, true);
const SEAL_SETTING = "k1:" + F.fillB64(0x45, true);
const APNS_ID = "7a29bf34-ffbe-4b32-9ad8-39e36c82b70f";
const NOTIF_ID = "c2427d5f-5c64-41c4-a443-53f7a37a74a6";
const WATCH = { platform: "watchos", bundleId: "io.kulo.app.watchkitapp" } as const;
const OTHER_TOKEN = "9e".repeat(32);
const DEV_TOKEN = "aa12".repeat(16);
const APPLE_KEY_ID = F.fillB64(91);
const RAW_SEAL = randomBytes(32);
const ENC_SEAL = RAW_SEAL.toString("base64url");
const ORIG_RING = R.createSealKeyRing({ old: RAW_SEAL });

type Reg = Omit<R.PushRelayAttestRequest, "attestationObject">;
type Reply = { status: number; body: Record<string, unknown> };
type AttestOpts = Omit<F.BuildAttestationOptions, "env" | "bundleId" | "clientData"> & { signedAs?: Record<string, string> };
type AssertOpts = Omit<F.BuildAssertionOptions, "bundleId" | "clientData" | "count"> & { signedAs?: Record<string, string> };

const regOf = (dev: F.AppleDevice, challenge: string, patch: Partial<Reg> = {}): Reg =>
  ({ challenge, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app",
    apnsToken: "4b".repeat(32),
    keyId: dev.keyId, ...patch });
const cdOf = (d: Reg, as?: Record<string, string>) => R.buildCanonicalClientData({ ...d, ...as } as Reg);

async function setup(o: {
  authority?: F.AttestAuthority; device?: F.AppleDevice; stateStore?: R.InMemoryRelayStateStore;
  defaultRoots?: boolean; allowSandbox?: boolean; now?: () => number; mode?: "strict" | "secret";
} = {}) {
  const authority = o.authority ?? F.createAttestAuthority();
  const device = o.device ?? F.createAppleDevice();
  const stateStore = o.stateStore ?? new R.InMemoryRelayStateStore();
  const send = vi.fn(async (_: unknown) => ({ ok: true, status: 200, apnsId: APNS_ID }));
  const handler = R.createPushRelayHandler({
    teamId: F.TEST_TEAM, keyId: "RELAYKEY42", sealKeys: await R.parseSealKeyRing(SEAL_SETTING), stateStore,
    apnsJwt: { getToken: async () => "fixture-provider-token", invalidate: vi.fn() }, apnsTransport: { send },
    now: o.now ?? (() => NOW), allowSandbox: o.allowSandbox ?? true,
    ...(o.defaultRoots ? {} : { trustedRoots: [authority.root] }),
    ...(o.mode === "secret" ? { attestMode: "secret", registerSecret: SECRET } : {}),
  });
  const req = F.jsonClient("http://relay.test", handler);
  const request = (p: string, body?: unknown, h?: string) => req(p, { body, headers: h !== undefined ? { [SECRET_HDR]: h } : undefined });
  const fresh = async (patch: Partial<Reg> = {}) => {
    const r = await request("/v1/challenge");
    expect(r.status).toBe(200);
    return regOf(device, r.body.challenge as string, patch);
  };
  const makeAttest = (d: Reg, opt: AttestOpts = {}) =>
    F.buildAppleAttestation(authority, device, { env: d.env, bundleId: d.bundleId, clientData: cdOf(d, opt.signedAs), ...opt });
  const makeAssert = (d: Reg, count: number, opt: AssertOpts = {}) =>
    F.buildAppleAssertion(device, { bundleId: d.bundleId, clientData: cdOf(d, opt.signedAs), count, ...opt });
  const attest = (d: Reg, opt?: AttestOpts) => request("/v1/register/attest", { ...d, attestationObject: makeAttest(d, opt) });
  const renew = (d: Reg, count: number, opt?: AssertOpts) =>
    request("/v1/register/assert", { ...d, assertion: makeAssert(d, count, opt) });
  const push = (relayToken: string) =>
    request("/v1/push", { relayToken, pushType: "e2ee_background", notificationId: APNS_ID, collapseIdHash: "hub.h." + "09".repeat(24) });
  return { authority, device, stateStore, send, fresh, request, attest, renew, push, makeAttest, makeAssert };
}

function grant({ status, body }: Reply, env: R.PushRelayEnv = "production") {
  expect(status).toBe(200);
  expect(body).toEqual({
    relayToken: expect.stringMatching(/^kpr1\.k1\.[A-Za-z0-9_-]+$/),
    expiresAt: NOW + R.pushRelayTokenTtlForEnv(env), grantGeneration: expect.any(Number),
  });
  return body as unknown as R.PushRelayAttestResponse;
}
function rejected(r: Reply, code?: string, status?: number) {
  expect(r.status).toBeGreaterThanOrEqual(400);
  expect(r.status).toBeLessThan(500);
  if (status !== undefined) expect(r.status).toBe(status);
  expect(r.body).toMatchObject(code ? { ok: false, code } : { ok: false });
  expect(r.body).not.toHaveProperty("relayToken");
}
const defaultGrant = async (): Promise<R.SealedRelayTokenPayload> => ({
  v: 1, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app", apnsToken: DEV_TOKEN,
  deviceHash: await R.deriveDeviceHash(APPLE_KEY_ID), grantGeneration: 1, iat: START, exp: START + R.PUSH_RELAY_TOKEN_TTL_MS,
});
function rawSeal(payload: unknown, aadKid = "old"): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", RAW_SEAL, iv);
  c.setAAD(Buffer.from("kulo.push-relay.token.v1\0" + aadKid));
  return "kpr1.old." + Buffer.concat([iv, c.update(JSON.stringify(payload), "utf8"), c.final(), c.getAuthTag()]).toString("base64url");
}

async function fixture(overrides: Partial<R.PushRelayHandlerDeps> = {}) {
  const ring = await ORIG_RING;
  let clock = START;
  const payload = await defaultGrant();
  const relayToken = await R.sealRelayToken(ring, payload, START);
  const send = vi.fn(async (_: R.ApnsTransportInput): Promise<R.PushRelaySendResponse> => ({ ok: true, status: 200 }));
  const jwt = { getToken: vi.fn(async () => "test.jwt"), invalidate: vi.fn() };
  const [log, stateStore] = [vi.fn(), new R.InMemoryRelayStateStore()];
  const handler = R.createPushRelayHandler({
    sealKeys: ring, stateStore, teamId: "ABCDEFGHIJ", keyId: "1234567890",
    apnsJwt: jwt, apnsTransport: { send }, log, now: () => clock, ...overrides,
  });
  const bg = { relayToken, pushType: "e2ee_background", collapseIdHash: "hub.h." + "b".repeat(48), notificationId: NOTIF_ID };
  const call = (p: string, init?: RequestInit, cli?: string) =>
    handler(new Request("https://relay.test" + p, init), { clientKey: cli });
  const post = (p: string, body: unknown, cli?: string) => call(p, { method: "POST", body: JSON.stringify(body) }, cli);
  const push = (body: unknown = bg, cli?: string) => post("/v1/push", body, cli);
  const rev = (tok = relayToken, cli?: string) => post("/v1/revoke", { relayToken: tok }, cli);
  return { handler, call, payload, relayToken, stateStore, send, jwt, log, bg, post, push, rev,
    setTime: (t: number) => {
    clock = t; } };
}
const apnsErr = (status: number, reason?: string, ok = false) => ({ ok, status, ...(reason ? { reason } : {}) });

describe("Apple App Attest registration, renewal, cert path & dev secret", () => {
  it("pins Apple App Attestation Root CA SHA-256 fingerprint", () => {
    expect(F.certSha256(R.APPLE_APP_ATTEST_ROOT_PEM)).toBe(F.APPLE_ROOT_SHA256);
  });

  it.each([
    ["production iPhone", {}], ["production Watch", WATCH],
    ["sandbox iPhone", { env: "sandbox" }], ["sandbox Watch", { env: "sandbox", ...WATCH }],
  ] as const)("issues and renews %s grant using DER and raw P-256 assertions",
    async (_n, scope) => {
    const app = await setup();
    const orig = await app.fresh(scope);
    const g1 = grant(await app.attest(orig), orig.env);
    const rot = { ...scope, apnsToken: OTHER_TOKEN };
    const [g2, g3] = [grant(await app.renew(await app.fresh(rot), 1), orig.env), grant(await app.renew(await app.fresh(rot), 2, { raw: true }), orig.env)];
    expect([g1.grantGeneration, g2.grantGeneration, g3.grantGeneration]).toEqual([1, 2, 3]);
    expect(new Set([g1.relayToken, g2.relayToken, g3.relayToken]).size).toBe(3);
    const rec = await app.stateStore.getAttestRecord(orig.keyId);
    expect(rec).toMatchObject({
      keyId: orig.keyId, lastSignCount: 2, grantGeneration: 3, env: orig.env, bundleId: orig.bundleId, platform: orig.platform,
      rpIdHashHex: createHash("sha256").update(F.TEST_TEAM + "." + orig.bundleId).digest("hex"),
      spkiB64Url: app.device.leaf.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    });
    expect(rec).not.toHaveProperty("apnsToken");
    expect(await app.push(g3.relayToken)).toEqual({ status: 200, body: { ok: true, status: 200, apnsId: APNS_ID } });
    expect(app.send.mock.calls[0]![0]).toMatchObject({
      env: orig.env, apnsToken: OTHER_TOKEN, headers: { "apns-topic": orig.bundleId, "apns-push-type": "background" },
    });
  });

  it("validates Apple extension maps, tampering, invalid attestations, AAGUIDs, bindings, and assertions",
    async () => {
    const app = await setup();
    for (const [scope, flags] of [[{}, 0x40], [WATCH, 0xc0]] as const) {
      const a = await setup();
      expect(grant(await a.attest(await a.fresh(scope), { flags, appendToAuthData: F.appleExtensions })).grantGeneration).toBe(1);
    }
    const flipExt = (proof: string) => {
      const wire = Buffer.from(proof, "base64url");
      const i = wire.indexOf(F.appleExtensions);
      expect(i).toBeGreaterThanOrEqual(0);
      wire.writeUInt32LE(2, i + F.appleExtensions.length - 4);
      return wire.toString("base64url");
    };
    const addZero = (w: string) => Buffer.concat([Buffer.from(w, "base64url"), Buffer.from([0])]).toString("base64url");
    const badA = async (r: Promise<Reply>) => rejected(await r, "invalid_attestation", 401);
    const badR = async (r: Promise<Reply>) => rejected(await r, "invalid_assertion", 401);

    const d0 = await app.fresh();
    await badA(app.request("/v1/register/attest",
      { ...d0, attestationObject: flipExt(app.makeAttest(d0, { appendToAuthData: F.appleExtensions })) }));
    for (const o of [
      { fmt: "packed" }, { leaf: { nonce: Buffer.alloc(32) } }, { leaf: { nonce: undefined } }, { rp: Buffer.alloc(32) },
      { flags: 0 }, { count: 1 }, { credentialId: Buffer.alloc(32) }, { credentialId: Buffer.alloc(31) },
      { coseDevice: F.createAppleDevice() }, { coseAlg: -35 }, { appendToAuthData: Buffer.from([0]) }, { flags: 0xc0 },
      { flags: 0xc0, appendToAuthData: Buffer.from([0x80]) }, { appendToAuthData: F.appleExtensions.subarray(0, -1) },
      { appendToAuthData: Buffer.from([0xa2, 0x61, 0x78, 1, 0x61, 0x78, 2]) }, { appendToAuthData: Buffer.concat([F.appleExtensions, Buffer.from([0])]) },
    ] satisfies AttestOpts[]) await badA(app.attest(await app.fresh(), o));

    const other = F.createAppleDevice();
    await badA(app.attest(await app.fresh({ keyId: other.keyId }), { credentialId: other.id }));
    rejected(await app.attest(await app.fresh({ bundleId: "io.kulo.app.watchkitapp" })), undefined, 400);
    for (const [env, aaguid] of [
      ["sandbox", F.productionGuid], ["production", F.sandboxGuid], ["production", Buffer.alloc(16)], ["sandbox", Buffer.from("appattestsandbox")],
    ] as const) await badA(app.attest(await app.fresh({ env }), { aaguid }));
    const noSb = await setup({ allowSandbox: false });
    rejected(await noSb.attest(await noSb.fresh({ env: "sandbox" })));

    const altered = [
      { apnsToken: OTHER_TOKEN }, { env: "sandbox" }, { platform: "watchos" },
      { bundleId: "io.kulo.app.watchkitapp" }, { challenge: F.fillB64(4, true) }, { kind: "other" },
    ];
    for (const signedAs of altered) await badA(app.attest(await app.fresh(), { signedAs }));
    const dTrail = await app.fresh();
    await badA(app.request("/v1/register/attest", { ...dTrail, attestationObject: addZero(app.makeAttest(dTrail)) }));

    const first = await app.fresh();
    grant(await app.attest(first));
    rejected(await app.attest(first), "invalid_challenge");
    rejected(await app.renew(first, 1), "invalid_challenge");
    const extOpts = { flags: 0x80, appendToAuthData: F.appleExtensions };
    const [rTamp, rTrail] = [await app.fresh(), await app.fresh()];
    await badR(app.request("/v1/register/assert", { ...rTamp, assertion: flipExt(app.makeAssert(rTamp, 1, extOpts)) }));
    await badR(app.request("/v1/register/assert", { ...rTrail, assertion: addZero(app.makeAssert(rTrail, 1)) }));
    for (const signedAs of altered) await badR(app.renew(await app.fresh(), 1, { signedAs }));
    for (const o of [
      { rp: Buffer.alloc(32) }, { signer: F.createAppleDevice() }, { signConcatenation: true },
      { flags: 0x80 }, { flags: 0x80, appendToAuthData: Buffer.from([0]) },
    ] satisfies AssertOpts[]) await badR(app.renew(await app.fresh(), 1, o));
    for (const scope of [{ env: "sandbox" }, WATCH] as const) rejected(await app.renew(await app.fresh(scope), 1));
    expect((await app.stateStore.getAttestRecord(app.device.keyId))?.lastSignCount).toBe(0);

    rejected(await app.renew(await app.fresh(), 0), "stale_assertion_counter");
    expect(grant(await app.renew(await app.fresh(), 1, extOpts)).grantGeneration).toBe(2);
    const r5 = await app.fresh();
    grant(await app.renew(r5, 5));
    rejected(await app.renew(r5, 5), "invalid_challenge");
    rejected(await app.attest(await app.fresh()), "key_already_attested");
    for (const c of [5, 4]) rejected(await app.renew(await app.fresh(), c), "stale_assertion_counter");
    grant(await app.renew(await app.fresh(), 6));
  });

  it("enforces challenge expiry boundary, concurrency races, and high u32 assertion counter",
    async () => {
    let now = NOW;
    const timed = await setup({ now: () => now });
    const ch = (await timed.request("/v1/challenge")).body as { challenge: string; expiresAt: number };
    now = ch.expiresAt;
    rejected(await timed.attest(regOf(timed.device, ch.challenge)), "invalid_challenge");

    const race = async (reqs: Promise<Reply>[], code: string) => {
      const out = await Promise.all(reqs);
      expect(out.filter(r => r.status === 200)).toHaveLength(1);
      rejected(out.find(r => r.status !== 200)!, code);
    };
    const [r1, r2] = [await setup(), await setup()];
    const d = await r1.fresh();
    const body = { ...d, attestationObject: r1.makeAttest(d) };
    await race([r1.request("/v1/register/attest", body), r1.request("/v1/register/attest", body)], "invalid_challenge");
    await race([r2.attest(await r2.fresh()), r2.attest(await r2.fresh())], "key_already_attested");
    await race([r2.renew(await r2.fresh(), 12), r2.renew(await r2.fresh(), 12, { raw: true })], "stale_assertion_counter");
    grant(await r2.renew(await r2.fresh(), 0x8000_0001));
    expect((await r2.stateStore.getAttestRecord(r2.device.keyId))?.lastSignCount).toBe(0x8000_0001);
  });

  it("rejects all 20 X.509 path defects, enforces root confinement, and caches built-in Apple Root CA",
    async () => {
    const defects: [0 | 1 | 2, F.CertificateOptions][] = [
      [2, { validity: "expired" }], [1, { validity: "expired" }], [0, { validity: "expired" }],
      [1, { validity: "future" }], [1, { basicConstraints: "omit" }], [1, { basicConstraints: "leaf", pathLen: undefined }],
      [1, { keyUsage: "digital" }], [0, { keyUsage: "digital" }], [0, { pathLen: 0 }],
      [2, { mismatchedAlgorithm: true }], [1, { mismatchedAlgorithm: true }],
      [2, { invalidSignature: true }], [1, { invalidSignature: true }], [0, { invalidSignature: true }],
      [2, { subjectNameDefect: "deepValue" }], [2, { subjectNameDefect: "childExceedsSet" }],
      [2, { subjectNameDefect: "nonminimalLength" }], [2, { subjectNameDefect: "missingSet" }],
      [2, { basicConstraints: "explicitFalse" }], [1, { keyUsage: "certificateWithPadding" }],
    ];
    for (const [slot, o] of defects) {
      const app = await setup({ authority: F.createAttestAuthority(slot === 0 ? o : {}, slot === 1 ? o : {}) });
      rejected(await app.attest(await app.fresh(), { leaf: slot === 2 ? o : {} }), "invalid_attestation", 401);
    }
    const defApp = await setup({ defaultRoots: true });
    rejected(await defApp.attest(await defApp.fresh(), { includeRoot: true }), "invalid_attestation", 401);

    const rootDer = Buffer.from(R.APPLE_APP_ATTEST_ROOT_PEM.split("\n").slice(1, -1).join(""), "base64");
    const tbs = new R.DerReader(new R.DerReader(R.singleDer(rootDer, 0x30)).read(0x30).value);
    for (const tag of [0xa0, 0x02, 0x30, 0x30, 0x30]) tbs.read(tag);
    const forged = await setup({ defaultRoots: true,
      authority: F.createAttestAuthority({}, { issuerNameDer: Buffer.from(tbs.read(0x30).encoded) }) });
    rejected(await forged.attest(await forged.fresh()), "invalid_attestation", 401);
    const [impSpy, verSpy] = [vi.spyOn(crypto.subtle, "importKey"), vi.spyOn(crypto.subtle, "verify")];
    onTestFinished(() => {
      impSpy.mockRestore();
      verSpy.mockRestore();
    });
    rejected(await forged.attest(await forged.fresh()), "invalid_attestation", 401);
    expect([
      impSpy.mock.calls.filter(([, , a]) => R.isRecord(a) && a.namedCurve === "P-384").length,
      verSpy.mock.calls.filter(([a]) => R.isRecord(a) && a.hash === "SHA-384").length,
    ]).toEqual([0, 1]);
  });

  it("enforces dev registration secret mode and blocks strict-mode renewal of secret grants",
    async () => {
    const devReq = async (a: Awaited<ReturnType<typeof setup>>, k: "attest" | "assert", h?: string,
      p?: Partial<Reg>) =>
      a.request(`/v1/register/${k}`, { ...await a.fresh(p), [k === "attest" ? "attestationObject" : "assertion"]: "AA" }, h);
    rejected(await devReq(await setup({ mode: "secret", allowSandbox: false }), "attest", SECRET, { env: "sandbox" }),
      "sandbox_disabled", 403);
    rejected(await devReq(await setup(), "attest", SECRET), "invalid_attestation", 401);
    const dev = await setup({ mode: "secret" });
    for (const h of [undefined, SECRET + "x"]) rejected(await devReq(dev, "attest", h), undefined, 401);
    const first = grant(await devReq(dev, "attest", SECRET));
    for (const h of [undefined, SECRET + "x"]) rejected(await devReq(dev, "assert", h), undefined, 401);
    const next = grant(await devReq(dev, "assert", SECRET));
    expect([next.relayToken !== first.relayToken, (await dev.push(next.relayToken)).body]).toEqual([true, expect.objectContaining({ ok: true, apnsId: APNS_ID })]);
    const strict = await setup({ stateStore: dev.stateStore, authority: dev.authority, device: dev.device });
    rejected(await strict.renew(await strict.fresh(), 1));
  });
});

describe("Sealed grants, APNs JWT, receipts, circuit breaker & blind push", () => {
  it("supports seal key rotation, alias AAD binding, strict payload validation, and revocation keys",
    async () => {
    const [old, payload] = await Promise.all([ORIG_RING, defaultGrant()]);
    const unseal = (ring: R.SealKeyRing, tok: string, t = START) => R.unsealRelayToken(ring, tok, t);
    const first = await R.sealRelayToken(old, payload, START);
    expect(await R.sealRelayToken(old, payload, START)).not.toBe(first);
    const rotated = await R.parseSealKeyRing("new:" + randomBytes(32).toString("base64url") + ", old:" + ENC_SEAL);
    expect(await unseal(rotated, first)).toEqual(payload);
    const second = await R.sealRelayToken(rotated, payload, START);
    expect(second).toMatch(/^kpr1\.new\./);
    await expect(unseal(old, second)).rejects.toThrow("invalid_relay_token");
    const aliases = await R.parseSealKeyRing(JSON.stringify({ old: ENC_SEAL, new: ENC_SEAL }), "new");
    const body = Buffer.from(first.split(".")[2]!, "base64url");
    body[body.length - 1]! ^= 1;
    for (const d of [first.replace(".old.", ".new."), "kpr1.old." + body.toString("base64url"), first.replace("kpr1", "kpr2")]) {
      await expect(unseal(aliases, d)).rejects.toThrow("invalid_relay_token");
    }
    expect((await R.parseSealKeyRing(`{"9":"${ENC_SEAL}","2":"${ENC_SEAL}"}`)).activeKid).toBe("9");
    for (const bad of ["", "a:AA", `one:${ENC_SEAL},one:${ENC_SEAL}`, `{"same":"${ENC_SEAL}","same":"${ENC_SEAL}"}`]) {
      await expect(R.parseSealKeyRing(bad)).rejects.toThrow();
    }
    await expect(R.parseSealKeyRing("old:" + ENC_SEAL, "missing")).rejects.toThrow();

    const rawTok = rawSeal(payload);
    expect(await unseal(old, rawTok, payload.exp - 1)).toEqual(payload);
    await expect(unseal(old, rawTok, payload.exp)).rejects.toThrow("relay_token_expired");
    for (const patch of [
      { v: 2 }, { kind: "key" }, { env: "dev" }, { platform: "watchos" }, { bundleId: "io.other" }, { apnsToken: "b" },
      { apnsToken: "AB".repeat(32) }, { grantGeneration: 0 }, { deviceHash: "x" }, { iat: -1 }, { iat: payload.exp + 1 },
      { exp: 0.5 }, { grantGeneration: 0.5 }, { title: "extra" }, { iat: undefined },
    ]) await expect(unseal(old, rawSeal({ ...payload, ...patch }), payload.exp)).rejects.toThrow("invalid_relay_token");
    expect(R.deriveGrantRevocationKey(payload.deviceHash, 1)).not.toBe(R.deriveGrantRevocationKey(payload.deviceHash, 2));
    expect(await R.deriveDeviceHash(APPLE_KEY_ID)).not.toBe(await R.deriveDeviceHash(randomBytes(32).toString("base64")));
  });

  it("signs verifiable ES256 APNs JWT, coalesces callers, invalidates targeted tokens, and fingerprints .p8",
    async () => {
    const { publicKey, pem } = F.createP256Key();
    const keys = { teamId: "ABCDEFGHIJ", keyId: "1234567890", privateKeyPem: pem };
    const signSpy = vi.spyOn(crypto.subtle, "sign");
    onTestFinished(() => signSpy.mockRestore());
    const p = await R.createApnsJwtProvider(keys);
    const [one, same] = await Promise.all([p.getToken(START), p.getToken(START)]);
    expect(same).toBe(one);
    const [h, c] = one.split(".");
    expect([JSON.parse(Buffer.from(h!, "base64url").toString()),
      JSON.parse(Buffer.from(c!, "base64url").toString()),
      F.verifyEs256Jwt(one, publicKey)])
      .toEqual([{ alg: "ES256", kid: keys.keyId },
        { iss: keys.teamId, iat: Math.floor(START / 1000) },
        true]);
    for (const args of [["OTHER", keys.keyId, one], [keys.teamId, "OTHER", one], [keys.teamId, keys.keyId, "wrong"]] as const) p.invalidate(...args);
    expect([await p.getToken(START + 50 * 60_000 - 1),
      signSpy.mock.calls.length]).toEqual([one, 1]);
    p.invalidate(keys.teamId, keys.keyId, one);
    const signing = p.getToken(START + 1000);
    p.invalidate(keys.teamId, keys.keyId, one);
    const [rep, shared] = await Promise.all([signing, p.getToken(START + 1000)]);
    expect([rep !== one, shared === rep, signSpy.mock.calls.length]).toEqual([true, true, 2]);
    expect(await p.getToken(START + 51 * 60_000)).not.toBe(rep);
    await expect(R.createApnsJwtProvider({ ...keys, privateKeyPem: "wrong" })).rejects.toThrow();

    const fp1 = await R.computeApnsKeyFingerprint(pem);
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(await R.computeApnsKeyFingerprint("  " + pem.replaceAll("\n", "\\n") + "  ")).toBe(fp1);
    expect(await R.computeApnsKeyFingerprint(F.createP256Key().pem)).not.toBe(fp1);
    await expect(R.computeApnsKeyFingerprint("not-a-key")).rejects.toThrow("invalid_apns_signing_key");
  });

  it("forwards the absolute APNs expiration and stops at the deadline, including JWT retries", async () => {
    const f = await fixture();
    const expiration = Math.floor(START / 1000) + 40;
    const alert = { ...f.bg, pushType: "e2ee_alert", locale: "zh", category: "KULO_HUB_NOTIFICATION", urgent: true };
    expect((await f.push(alert)).status).toBe(200);
    expect(f.send.mock.calls[0]![0].headers["apns-expiration"]).toBe("0");
    expect((await f.push({ ...alert, expiration })).status).toBe(200);
    expect(f.send.mock.calls[1]![0].headers["apns-expiration"]).toBe(String(expiration));
    f.send.mockImplementationOnce(async () => {
      f.setTime(expiration * 1000);
      return apnsErr(403, "ExpiredProviderToken");
    });
    expect((await f.push({ ...alert, expiration })).status).toBe(409);
    expect((await f.push({ ...alert, expiration })).status).toBe(409);
    expect(f.send).toHaveBeenCalledTimes(3);
    expect(f.send.mock.calls[1]![0].canSend?.()).toBe(false);
  });

  it("handles APNs receipts, ExpiredProviderToken retry, async invalidation, and 60s circuit breaker",
    async () => {
    const expired = apnsErr(403, "ExpiredProviderToken");
    for (const st of [502, 504]) {
      const f = await fixture();
      f.send.mockResolvedValueOnce(apnsErr(st,
        "ApnsDeliveryUnknown")).mockResolvedValueOnce(apnsErr(st,
        "ApnsRejected"));
      expect([(await f.push()).status, (await f.push()).status]).toEqual([502, st]);
    }
    let invalidated = false;
    const f = await fixture({ rateLimits: { device: 1, client: 1 } });
    f.jwt.getToken.mockImplementation(async () => invalidated ? "jwt2" : "jwt1");
    f.jwt.invalidate.mockImplementation(async () => {
      await Promise.resolve();
      invalidated = true;
    });
    f.send.mockImplementationOnce(async () => (f.setTime(START + 1234), expired));
    expect((await f.push(f.bg, "cli")).status).toBe(200);
    expect([f.jwt.invalidate.mock.calls,
      f.send.mock.calls.map(([i]) =>
        i.jwt)]).toEqual([[["ABCDEFGHIJ", "1234567890", "jwt1"]], ["jwt1", "jwt2"]]);

    const f2 = await fixture();
    f2.send.mockResolvedValueOnce(expired).mockResolvedValueOnce(expired);
    expect([(await f2.push()).status, (await f2.push()).status]).toEqual([403, 200]);
    for (const res of [apnsErr(504, "ApnsDeliveryUnknown"),
      apnsErr(403, "InvalidProviderToken", true),
      apnsErr(204), new Error("closed")]) {
      const fr = await fixture();
      fr.send.mockResolvedValueOnce(expired);
      if (res instanceof Error) fr.send.mockRejectedValueOnce(res);
      else fr.send.mockResolvedValueOnce(res);
      expect((await fr.push()).status).toBe(502);
    }
    for (const phase of ["before", "during"] as const) {
      const fc = await fixture();
      const trip = () =>
        fc.push({ ...fc.bg, notificationId: "2989daf2-c1d1-4eba-bbaa-09176b233131" });
      if (phase === "before") fc.send.mockImplementationOnce(async () => (await trip(), expired));
      else {
        fc.send.mockResolvedValueOnce(expired);
        fc.jwt.getToken.mockResolvedValueOnce("t1").mockImplementationOnce(async () =>
          (await trip(), "t2"));
      }
      fc.send.mockResolvedValueOnce(apnsErr(403, "InvalidProviderToken"));
      const r = await fc.push();
      expect([r.status, await r.json()]).toEqual([503,
        { ok: false, code: "apns_circuit_open", retryAfterMs: 60_000 }]);
    }
    for (const reason of ["InvalidProviderToken", "MissingProviderToken"]) {
      const fc = await fixture();
      fc.send.mockResolvedValueOnce(expired).mockResolvedValueOnce(apnsErr(403, reason));
      expect((await fc.push()).status).toBe(403);
      fc.setTime(START + 59_999);
      const blk = await fc.push({ invalid: true });
      expect([blk.status, blk.headers.get("retry-after"), await blk.json()]).toEqual([503, "1",
        { ok: false, code: "apns_circuit_open", retryAfterMs: 1 }]);
      fc.setTime(START + 60_000);
      expect((await fc.push()).status).toBe(200);
    }
  });

  it("enforces revocation, sandbox kill-switch, rate limits, byte caps, log redaction, and isolation",
    async () => {
    const f = await fixture();
    expect((await f.push()).status).toBe(200);
    for (let i = 0; i < 2; i++) expect(await (await f.rev()).json()).toEqual({ ok: true });
    expect((await f.push()).status).toBe(401);
    const next = await R.sealRelayToken(await ORIG_RING, { ...f.payload, grantGeneration: 2 },
      START);
    expect((await f.push({ ...f.bg, relayToken: next })).status).toBe(200);
    f.setTime(START + R.PUSH_RELAY_TOKEN_TTL_MS);
    expect([await (await f.push({ ...f.bg, relayToken: next })).json(), (await f.rev(next)).status])
      .toEqual([{ ok: false, code: "relay_token_expired" }, 200]);
    for (const bad of ["bad", next.replace(".old.", ".unknown.")]) {
      expect([(await f.rev(bad)).status,
        (await f.push({ ...f.bg, relayToken: bad })).status]).toEqual([401, 401]);
    }

    const sbTok = await R.sealRelayToken(await ORIG_RING, { ...f.payload, env: "sandbox" }, START);
    const sbOff = await fixture({ allowSandbox: false });
    const [revSpy, rateSpy] = [vi.spyOn(sbOff.stateStore, "isGrantRevoked"),
      vi.spyOn(sbOff.stateStore, "checkRateLimit")];
    expect((await sbOff.push({ ...sbOff.bg, relayToken: sbTok }, "cli")).status).toBe(403);
    expect([revSpy.mock.calls.length, rateSpy.mock.calls.length,
      sbOff.send.mock.calls.length]).toEqual([0,
      0, 0]);

    const rl = await fixture();
    for (let i = 0; i < 60; i++) expect((await rl.rev(rl.relayToken, "c")).status).toBe(200);
    expect((await rl.rev(rl.relayToken, "c")).status).toBe(429);

    const cl = await fixture({ rateLimits: { challenge: 1, device: 1, client: 1, revoke: 1 } });
    let [inFlight, maxInFlight] = [0, 0];
    const origCheck = cl.stateStore.checkRateLimit.bind(cl.stateStore);
    vi.spyOn(cl.stateStore, "checkRateLimit").mockImplementation(async (b, l, w, t) => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await Promise.resolve();
      try {
        return await origCheck(b, l, w, t); } finally {
        inFlight--; }
    });
    const ch1 = await (await cl.call("/v1/challenge", undefined,
      "ip1")).json() as { challenge: string };
    expect([R.base64UrlDecode(ch1.challenge).length,
      (await cl.call("/v1/challenge", undefined, "ip1")).status]).toEqual([32, 429]);
    expect([(await cl.push(cl.bg, "ip1")).status, maxInFlight]).toEqual([200, 2]);
    cl.setTime(START + 10_000);
    const devLim = await cl.push(cl.bg, "ip2");
    expect([devLim.status, await devLim.json()]).toEqual([429,
      { ok: false, code: "rate_limited", retryAfterMs: 50_000 }]);

    const enc = { alg: "A256GCM", kid: "k".repeat(128), kv: Number.MAX_SAFE_INTEGER,
      iv: randomBytes(12).toString("base64url"), ct: randomBytes(2700).toString("base64url") };
    const fl = await fixture({ attestMode: "secret", registerSecret: "dev" });
    const streamOver = fl.call("/v1/push", {
      method: "POST", headers: { "content-length": "1" }, duplex: "half",
      body: new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(4096));
          c.enqueue(new Uint8Array(2049));
          c.close();
        },
      }),
    } as RequestInit);
    expect((await streamOver).status).toBe(413);
    expect((await fl.push({ ...fl.bg, pushType: "e2ee_alert", locale: "zh", urgent: true, badge: 99,
      category: "KULO_TICKET_ATTENTION", enc })).status).toBe(413);
    expect((await fl.push({ ...fl.bg, body: "nope" })).status).toBe(400);
    const { challenge } = await (await fl.call("/v1/challenge")).json() as { challenge: string };
    expect((await fl.call("/v1/register/attest", {
      method: "POST", headers: { "x-kulo-relay-register-secret": "dev" },
      body: JSON.stringify({ challenge, kind: "device", env: "production", platform: "ios",
        bundleId: "io.kulo.app",
        apnsToken: DEV_TOKEN, keyId: APPLE_KEY_ID, attestationObject: Buffer.alloc(65_536).toString("base64url") }),
    })).status).toBe(200);
    for (const [p, lim] of [["/v1/register/assert", 6144], ["/v1/revoke", 6144],
      ["/v1/register/attest", 96 * 1024]] as const) {
      expect((await fl.call(p, { method: "POST", body: " ".repeat(lim + 1) })).status).toBe(413);
    }
    fl.send.mockRejectedValueOnce(new Error(`${DEV_TOKEN} ${fl.relayToken} ${enc.ct}`));
    expect((await fl.push()).status).toBe(502);
    for (const secret of [DEV_TOKEN, fl.relayToken, enc.ct,
      "test.jwt"]) expect(JSON.stringify(fl.log.mock.calls)).not.toContain(secret);

    const hdrs = new Headers({ "apns-id": NOTIF_ID,
      "retry-after": new Date(START + 6123).toUTCString() });
    expect(R.parseApnsResponse(410, hdrs,
      JSON.stringify({ reason: "Unregistered", timestamp: START }),
      START)).toEqual({
      ok: false, status: 410, reason: "Unregistered", timestamp: START, apnsId: NOTIF_ID, retryAfterMs: Date.parse(hdrs.get("retry-after")!) - START,
    });
    expect(R.parseApnsResponse(403, new Headers({ "apns-id": "invalid", "retry-after": "-5" }),
      JSON.stringify({ reason: DEV_TOKEN })))
      .toEqual({ ok: false, status: 403, reason: "ApnsRejected" });
    expect(F.checkEdgePackageIsolation(join(import.meta.dirname, ".."),
      { allowEdgeCore: true, minFiles: 8 }).violations).toEqual([]);
  });
});
