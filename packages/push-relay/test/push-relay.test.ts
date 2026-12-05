// SPDX-License-Identifier: Apache-2.0
import { createCipheriv, createHash, generateKeyPairSync, randomBytes, verify, X509Certificate } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  appleExtensions, buildAppleAssertion, buildAppleAttestation, checkEdgePackageIsolation,
  createAppleDevice, createAttestAuthority, productionGuid, sandboxGuid, TEST_TEAM,
  type AppleDevice, type AttestAuthority, type BuildAssertionOptions, type BuildAttestationOptions,
  type CertificateOptions,
} from "@kulo/edge-core/test-fixtures";
import {
  APPLE_APP_ATTEST_ROOT_PEM, base64UrlDecode, buildCanonicalClientData, computeApnsKeyFingerprint,
  createApnsJwtProvider, createPushRelayHandler, createSealKeyRing, deriveDeviceHash,
  deriveGrantRevocationKey, DerReader, InMemoryRelayStateStore, parseApnsResponse, parseSealKeyRing,
  PUSH_RELAY_TOKEN_TTL_MS, sealRelayToken, singleDer, unsealRelayToken,
  type ApnsTransportInput, type PushRelayAttestRequest, type PushRelayAttestResponse,
  type PushRelayHandlerDeps, type PushRelaySendResponse, type SealedRelayTokenPayload,
} from "../src/index.js";

const NOW = Date.UTC(2026, 3, 12, 12, 0, 0);
const START = 1_811_111_111_123;
const SECRET_HDR = "X-Kulo-Relay-Register-Secret";
const SECRET = Buffer.alloc(32, 0x63).toString("base64url");
const SEAL_SETTING = "k1:" + Buffer.alloc(32, 0x45).toString("base64url");
const APNS_ID = "7a29bf34-ffbe-4b32-9ad8-39e36c82b70f";
const NOTIF_ID = "c2427d5f-5c64-41c4-a443-53f7a37a74a6";
const WATCH = { platform: "watchos", bundleId: "io.kulo.app.watchkitapp" } as const;
const OTHER_TOKEN = "9e".repeat(32);
const DEV_TOKEN = "aa12".repeat(16);
const APPLE_KEY_ID = Buffer.alloc(32, 91).toString("base64");
const RAW_SEAL = randomBytes(32);
const ENC_SEAL = RAW_SEAL.toString("base64url");
const ORIG_RING = createSealKeyRing({ old: RAW_SEAL });

type Reg = Omit<PushRelayAttestRequest, "attestationObject">;
type Reply = { status: number; body: Record<string, unknown> };
type AttestOpts = Omit<BuildAttestationOptions, "env" | "bundleId" | "clientData"> & { signedAs?: Record<string, string> };
type AssertOpts = Omit<BuildAssertionOptions, "bundleId" | "clientData" | "count"> & { signedAs?: Record<string, string> };

const regOf = (device: AppleDevice, challenge: string, patch: Partial<Reg> = {}): Reg => ({
  challenge, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app",
  apnsToken: "4b".repeat(32), keyId: device.keyId, ...patch,
});
const cdOf = (data: Reg, signedAs?: Record<string, string>) =>
  buildCanonicalClientData({ ...data, ...signedAs } as Reg);

async function setup(opts: {
  authority?: AttestAuthority; device?: AppleDevice; stateStore?: InMemoryRelayStateStore;
  defaultRoots?: boolean; allowSandbox?: boolean; now?: () => number; mode?: "strict" | "secret";
} = {}) {
  const authority = opts.authority ?? createAttestAuthority();
  const device = opts.device ?? createAppleDevice();
  const stateStore = opts.stateStore ?? new InMemoryRelayStateStore();
  const send = vi.fn(async (_: unknown) => ({ ok: true, status: 200, apnsId: APNS_ID }));
  const handler = createPushRelayHandler({
    teamId: TEST_TEAM, keyId: "RELAYKEY42", sealKeys: await parseSealKeyRing(SEAL_SETTING), stateStore,
    apnsJwt: { getToken: async () => "fixture-provider-token", invalidate: vi.fn() }, apnsTransport: { send },
    now: opts.now ?? (() => NOW), allowSandbox: opts.allowSandbox ?? true,
    ...(opts.defaultRoots ? {} : { trustedRoots: [authority.root] }),
    ...(opts.mode === "secret" ? { attestMode: "secret", registerSecret: SECRET } : {}),
  });
  async function request(path: string, body?: unknown, header?: string): Promise<Reply> {
    const headers = new Headers();
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (header !== undefined) headers.set(SECRET_HDR, header);
    const res = await handler(new Request("http://relay.test" + path, {
      headers, method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }
  async function fresh(patch: Partial<Reg> = {}) {
    const r = await request("/v1/challenge");
    expect(r.status).toBe(200);
    return regOf(device, r.body.challenge as string, patch);
  }
  const makeAttest = (data: Reg, o: AttestOpts = {}) =>
    buildAppleAttestation(authority, device, { env: data.env, bundleId: data.bundleId, clientData: cdOf(data, o.signedAs), ...o });
  const makeAssert = (data: Reg, count: number, o: AssertOpts = {}) =>
    buildAppleAssertion(device, { bundleId: data.bundleId, clientData: cdOf(data, o.signedAs), count, ...o });
  const attest = (data: Reg, o?: AttestOpts) => request("/v1/register/attest", { ...data, attestationObject: makeAttest(data, o) });
  const renew = (data: Reg, count: number, o?: AssertOpts) => request("/v1/register/assert", { ...data, assertion: makeAssert(data, count, o) });
  const push = (relayToken: string) => request("/v1/push", {
    relayToken, pushType: "e2ee_background", notificationId: APNS_ID, collapseIdHash: "hub.h." + "09".repeat(24),
  });
  return { authority, device, stateStore, send, fresh, request, attest, renew, push, makeAttest, makeAssert };
}

function grant({ status, body }: Reply) {
  expect(status).toBe(200);
  expect(body).toEqual({ relayToken: expect.stringMatching(/^kpr1\.k1\.[A-Za-z0-9_-]+$/), expiresAt: NOW + PUSH_RELAY_TOKEN_TTL_MS, grantGeneration: expect.any(Number) });
  return body as unknown as PushRelayAttestResponse;
}
function rejected(reply: Reply, code?: string, status?: number) {
  expect(reply.status).toBeGreaterThanOrEqual(400);
  expect(reply.status).toBeLessThan(500);
  if (status !== undefined) expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject(code ? { ok: false, code } : { ok: false });
  expect(reply.body).not.toHaveProperty("relayToken");
}

const defaultGrant = async (): Promise<SealedRelayTokenPayload> => ({
  v: 1, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app", apnsToken: DEV_TOKEN,
  deviceHash: await deriveDeviceHash(APPLE_KEY_ID), grantGeneration: 1, iat: START, exp: START + PUSH_RELAY_TOKEN_TTL_MS,
});
function rawSeal(payload: unknown, aadKid = "old"): string {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", RAW_SEAL, iv);
  c.setAAD(Buffer.from("kulo.push-relay.token.v1\0" + aadKid));
  return "kpr1.old." + Buffer.concat([iv, c.update(JSON.stringify(payload), "utf8"), c.final(), c.getAuthTag()]).toString("base64url");
}

async function handlerFixture(overrides: Partial<PushRelayHandlerDeps> = {}) {
  const ring = await ORIG_RING;
  let clock = START;
  const payload = await defaultGrant(), relayToken = await sealRelayToken(ring, payload, START);
  const send = vi.fn(async (_: ApnsTransportInput): Promise<PushRelaySendResponse> => ({ ok: true, status: 200 }));
  const jwt = { getToken: vi.fn(async () => "test.jwt"), invalidate: vi.fn() };
  const log = vi.fn(), stateStore = new InMemoryRelayStateStore();
  const handler = createPushRelayHandler({
    sealKeys: ring, stateStore, teamId: "ABCDEFGHIJ", keyId: "1234567890",
    apnsJwt: jwt, apnsTransport: { send }, log, now: () => clock, ...overrides,
  });
  const background = { relayToken, pushType: "e2ee_background", collapseIdHash: "hub.h." + "b".repeat(48), notificationId: NOTIF_ID };
  const post = (path: string, body: unknown, clientKey?: string) =>
    handler(new Request("https://relay.test" + path, { method: "POST", body: JSON.stringify(body) }), { clientKey });
  const push = (body: unknown = background, clientKey?: string) => post("/v1/push", body, clientKey);
  return { handler, payload, relayToken, stateStore, send, jwt, log, background, post, push, setTime: (t: number) => { clock = t; } };
}

describe("Apple App Attest registration, renewal, cert path & dev secret", () => {
  it("pins Apple App Attestation Root CA SHA-256 fingerprint", () => {
    expect(new X509Certificate(APPLE_APP_ATTEST_ROOT_PEM).fingerprint256.replaceAll(":", "").toLowerCase())
      .toBe("1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932");
  });

  it.each([
    ["production iPhone", {}], ["production Watch", WATCH],
    ["sandbox iPhone", { env: "sandbox" }], ["sandbox Watch", { env: "sandbox", ...WATCH }],
  ] as const)("issues and renews %s grant using DER and raw P-256 assertions", async (_n, scope) => {
    const app = await setup();
    const orig = await app.fresh(scope), first = grant(await app.attest(orig));
    const rotated = { ...scope, apnsToken: OTHER_TOKEN };
    const second = grant(await app.renew(await app.fresh(rotated), 1));
    const third = grant(await app.renew(await app.fresh(rotated), 2, { raw: true }));
    expect([first.grantGeneration, second.grantGeneration, third.grantGeneration]).toEqual([1, 2, 3]);
    expect(new Set([first.relayToken, second.relayToken, third.relayToken]).size).toBe(3);
    const rec = await app.stateStore.getAttestRecord(orig.keyId);
    expect(rec).toMatchObject({
      keyId: orig.keyId, lastSignCount: 2, grantGeneration: 3, env: orig.env, bundleId: orig.bundleId, platform: orig.platform,
      rpIdHashHex: createHash("sha256").update(TEST_TEAM + "." + orig.bundleId).digest("hex"),
      spkiB64Url: app.device.leaf.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    });
    expect(rec).not.toHaveProperty("apnsToken");
    expect(await app.push(third.relayToken)).toEqual({ status: 200, body: { ok: true, status: 200, apnsId: APNS_ID } });
    expect(app.send.mock.calls[0]![0]).toMatchObject({ env: orig.env, apnsToken: OTHER_TOKEN, headers: { "apns-topic": orig.bundleId, "apns-push-type": "background" } });
  });

  it("validates Apple extension maps, tampering, invalid attestations, AAGUIDs, clientData bindings, and invalid assertions", async () => {
    const app = await setup();
    for (const [scope, flags] of [[{}, 0x40], [WATCH, 0xc0]] as const) {
      const a = await setup();
      expect(grant(await a.attest(await a.fresh(scope), { flags, appendToAuthData: appleExtensions })).grantGeneration).toBe(1);
    }
    const flipExt = (proof: string) => {
      const wire = Buffer.from(proof, "base64url");
      const i = wire.indexOf(appleExtensions); expect(i).toBeGreaterThanOrEqual(0);
      wire.writeUInt32LE(2, i + appleExtensions.length - 4);
      return wire.toString("base64url");
    };
    const d0 = await app.fresh();
    rejected(await app.request("/v1/register/attest", { ...d0, attestationObject: flipExt(app.makeAttest(d0, { appendToAuthData: appleExtensions })) }), "invalid_attestation", 401);

    const invalidAttests: AttestOpts[] = [
      { fmt: "packed" }, { leaf: { nonce: Buffer.alloc(32) } }, { leaf: { nonce: undefined } }, { rp: Buffer.alloc(32) },
      { flags: 0 }, { count: 1 }, { credentialId: Buffer.alloc(32) }, { credentialId: Buffer.alloc(31) },
      { coseDevice: createAppleDevice() }, { coseAlg: -35 }, { appendToAuthData: Buffer.from([0]) }, { flags: 0xc0 },
      { flags: 0xc0, appendToAuthData: Buffer.from([0x80]) }, { appendToAuthData: appleExtensions.subarray(0, -1) },
      { appendToAuthData: Buffer.from([0xa2, 0x61, 0x78, 1, 0x61, 0x78, 2]) }, { appendToAuthData: Buffer.concat([appleExtensions, Buffer.from([0])]) },
    ];
    for (const opts of invalidAttests) rejected(await app.attest(await app.fresh(), opts), "invalid_attestation", 401);

    const other = createAppleDevice();
    rejected(await app.attest(await app.fresh({ keyId: other.keyId }), { credentialId: other.id }), "invalid_attestation", 401);
    rejected(await app.attest(await app.fresh({ bundleId: "io.kulo.app.watchkitapp" })), undefined, 400);
    for (const [env, aaguid] of [
      ["sandbox", productionGuid], ["production", sandboxGuid], ["production", Buffer.alloc(16)], ["sandbox", Buffer.from("appattestsandbox")],
    ] as const) rejected(await app.attest(await app.fresh({ env }), { aaguid }), "invalid_attestation", 401);
    const noSandbox = await setup({ allowSandbox: false });
    rejected(await noSandbox.attest(await noSandbox.fresh({ env: "sandbox" })));

    const alteredFields = [
      { apnsToken: OTHER_TOKEN }, { env: "sandbox" }, { platform: "watchos" },
      { bundleId: "io.kulo.app.watchkitapp" }, { challenge: Buffer.alloc(32, 4).toString("base64url") }, { kind: "other" },
    ];
    for (const signedAs of alteredFields) rejected(await app.attest(await app.fresh(), { signedAs }), "invalid_attestation", 401);

    // Register valid key, then test assertion tampering, bindings, invalid assertions, trailing CBOR, single-use & scope lock
    const appendZero = (w: string) => Buffer.concat([Buffer.from(w, "base64url"), Buffer.from([0])]).toString("base64url");
    const dTrail = await app.fresh();
    rejected(await app.request("/v1/register/attest", { ...dTrail, attestationObject: appendZero(app.makeAttest(dTrail)) }), "invalid_attestation", 401);
    const firstData = await app.fresh();
    grant(await app.attest(firstData));
    rejected(await app.attest(firstData), "invalid_challenge");
    rejected(await app.renew(firstData, 1), "invalid_challenge");
    const extOpts = { flags: 0x80, appendToAuthData: appleExtensions };
    const rTamper = await app.fresh();
    rejected(await app.request("/v1/register/assert", { ...rTamper, assertion: flipExt(app.makeAssert(rTamper, 1, extOpts)) }), "invalid_assertion", 401);
    const rTrail = await app.fresh();
    rejected(await app.request("/v1/register/assert", { ...rTrail, assertion: appendZero(app.makeAssert(rTrail, 1)) }), "invalid_assertion", 401);
    for (const signedAs of alteredFields) rejected(await app.renew(await app.fresh(), 1, { signedAs }), "invalid_assertion", 401);
    for (const opts of [
      { rp: Buffer.alloc(32) }, { signer: createAppleDevice() }, { signConcatenation: true },
      { flags: 0x80 }, { flags: 0x80, appendToAuthData: Buffer.from([0]) },
    ] satisfies AssertOpts[]) rejected(await app.renew(await app.fresh(), 1, opts), "invalid_assertion", 401);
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

  it("enforces challenge expiry boundary, concurrency races, and high u32 assertion counter", async () => {
    let now = NOW;
    const timed = await setup({ now: () => now });
    const ch = (await timed.request("/v1/challenge")).body as { challenge: string; expiresAt: number };
    now = ch.expiresAt;
    rejected(await timed.attest(regOf(timed.device, ch.challenge)), "invalid_challenge");

    const race1 = await setup();
    const d = await race1.fresh(), body = { ...d, attestationObject: race1.makeAttest(d) };
    const out1 = await Promise.all([race1.request("/v1/register/attest", body), race1.request("/v1/register/attest", body)]);
    expect(out1.filter(r => r.status === 200)).toHaveLength(1);
    rejected(out1.find(r => r.status !== 200)!, "invalid_challenge");

    const race2 = await setup();
    const out2 = await Promise.all([race2.attest(await race2.fresh()), race2.attest(await race2.fresh())]);
    expect(out2.filter(r => r.status === 200)).toHaveLength(1);
    rejected(out2.find(r => r.status !== 200)!, "key_already_attested");

    const out3 = await Promise.all([race2.renew(await race2.fresh(), 12), race2.renew(await race2.fresh(), 12, { raw: true })]);
    expect(out3.filter(r => r.status === 200)).toHaveLength(1);
    rejected(out3.find(r => r.status !== 200)!, "stale_assertion_counter");
    grant(await race2.renew(await race2.fresh(), 0x8000_0001));
    expect((await race2.stateStore.getAttestRecord(race2.device.keyId))?.lastSignCount).toBe(0x8000_0001);
  });

  it("rejects all 20 X.509 path defects, enforces root confinement, and caches built-in Apple Root CA", async () => {
    const defects: [CertificateOptions, CertificateOptions, CertificateOptions][] = [
      [{}, {}, { validity: "expired" }], [{}, { validity: "expired" }, {}], [{ validity: "expired" }, {}, {}],
      [{}, { validity: "future" }, {}], [{}, { basicConstraints: "omit" }, {}], [{}, { basicConstraints: "leaf", pathLen: undefined }, {}],
      [{}, { keyUsage: "digital" }, {}], [{ keyUsage: "digital" }, {}, {}], [{ pathLen: 0 }, {}, {}],
      [{}, {}, { mismatchedAlgorithm: true }], [{}, { mismatchedAlgorithm: true }, {}],
      [{}, {}, { invalidSignature: true }], [{}, { invalidSignature: true }, {}], [{ invalidSignature: true }, {}, {}],
      [{}, {}, { subjectNameDefect: "deepValue" }], [{}, {}, { subjectNameDefect: "childExceedsSet" }],
      [{}, {}, { subjectNameDefect: "nonminimalLength" }], [{}, {}, { subjectNameDefect: "missingSet" }],
      [{}, {}, { basicConstraints: "explicitFalse" }], [{}, { keyUsage: "certificateWithPadding" }, {}],
    ];
    for (const [root, inter, leaf] of defects) {
      const app = await setup({ authority: createAttestAuthority(root, inter) });
      rejected(await app.attest(await app.fresh(), { leaf }), "invalid_attestation", 401);
    }
    const defApp = await setup({ defaultRoots: true });
    rejected(await defApp.attest(await defApp.fresh(), { includeRoot: true }), "invalid_attestation", 401);

    // Built-in Apple Root CA cache: warm cache, then assert 0 P-384 imports and exactly 1 SHA-384 verify
    const rootDer = Buffer.from(APPLE_APP_ATTEST_ROOT_PEM.split("\n").slice(1, -1).join(""), "base64");
    const tbs = new DerReader(new DerReader(singleDer(rootDer, 0x30)).read(0x30).value);
    for (const tag of [0xa0, 0x02, 0x30, 0x30, 0x30]) tbs.read(tag);
    const appleSubj = Buffer.from(tbs.read(0x30).encoded);
    const forgedApp = await setup({ defaultRoots: true, authority: createAttestAuthority({}, { issuerNameDer: appleSubj }) });
    rejected(await forgedApp.attest(await forgedApp.fresh()), "invalid_attestation", 401);
    const importSpy = vi.spyOn(crypto.subtle, "importKey"), verifySpy = vi.spyOn(crypto.subtle, "verify");
    onTestFinished(() => { importSpy.mockRestore(); verifySpy.mockRestore(); });
    rejected(await forgedApp.attest(await forgedApp.fresh()), "invalid_attestation", 401);
    expect(importSpy.mock.calls.filter(([, , a]) => typeof a === "object" && a !== null && "namedCurve" in a && a.namedCurve === "P-384")).toHaveLength(0);
    expect(verifySpy.mock.calls.filter(([a]) => typeof a === "object" && a !== null && "hash" in a && a.hash === "SHA-384")).toHaveLength(1);
  });

  it("enforces development registration secret mode and prevents strict-mode renewal of secret grants", async () => {
    const noSb = await setup({ mode: "secret", allowSandbox: false });
    rejected(await noSb.request("/v1/register/attest", { ...await noSb.fresh({ env: "sandbox" }), attestationObject: "AA" }, SECRET), "sandbox_disabled", 403);
    const strict = await setup();
    rejected(await strict.request("/v1/register/attest", { ...await strict.fresh(), attestationObject: "AA" }, SECRET), "invalid_attestation", 401);
    const dev = await setup({ mode: "secret" });
    for (const h of [undefined, SECRET + "x"]) rejected(await dev.request("/v1/register/attest", { ...await dev.fresh(), attestationObject: "AA" }, h), undefined, 401);
    const first = grant(await dev.request("/v1/register/attest", { ...await dev.fresh(), attestationObject: "AA" }, SECRET));
    for (const h of [undefined, SECRET + "x"]) rejected(await dev.request("/v1/register/assert", { ...await dev.fresh(), assertion: "AA" }, h), undefined, 401);
    const next = grant(await dev.request("/v1/register/assert", { ...await dev.fresh(), assertion: "AA" }, SECRET));
    expect(next.relayToken).not.toBe(first.relayToken);
    expect((await dev.push(next.relayToken)).body).toMatchObject({ ok: true, apnsId: APNS_ID });
    const switched = await setup({ stateStore: dev.stateStore, authority: dev.authority, device: dev.device });
    rejected(await switched.renew(await switched.fresh(), 1));
  });
});

describe("Sealed grants, APNs JWT, receipts, circuit breaker & blind push", () => {
  it("supports seal key rotation, alias AAD binding, strict payload validation, and revocation keys", async () => {
    const [old, payload] = await Promise.all([ORIG_RING, defaultGrant()]);
    const first = await sealRelayToken(old, payload, START);
    expect(await sealRelayToken(old, payload, START)).not.toBe(first);
    const rotated = await parseSealKeyRing("new:" + randomBytes(32).toString("base64url") + ", old:" + ENC_SEAL);
    expect(await unsealRelayToken(rotated, first, START)).toEqual(payload);
    const second = await sealRelayToken(rotated, payload, START);
    expect(second).toMatch(/^kpr1\.new\./);
    await expect(unsealRelayToken(old, second, START)).rejects.toThrow("invalid_relay_token");
    const aliases = await parseSealKeyRing(JSON.stringify({ old: ENC_SEAL, new: ENC_SEAL }), "new");
    const body = Buffer.from(first.split(".")[2]!, "base64url");
    body[body.length - 1]! ^= 1;
    for (const d of [first.replace(".old.", ".new."), "kpr1.old." + body.toString("base64url"), first.replace("kpr1", "kpr2")]) {
      await expect(unsealRelayToken(aliases, d, START)).rejects.toThrow("invalid_relay_token");
    }
    expect((await parseSealKeyRing(`{"9":"${ENC_SEAL}","2":"${ENC_SEAL}"}`)).activeKid).toBe("9");
    for (const bad of ["", "a:AA", `one:${ENC_SEAL},one:${ENC_SEAL}`, `{"same":"${ENC_SEAL}","same":"${ENC_SEAL}"}`]) {
      await expect(parseSealKeyRing(bad)).rejects.toThrow();
    }
    await expect(parseSealKeyRing("old:" + ENC_SEAL, "missing")).rejects.toThrow();

    const rawTok = rawSeal(payload);
    expect(await unsealRelayToken(old, rawTok, payload.exp - 1)).toEqual(payload);
    await expect(unsealRelayToken(old, rawTok, payload.exp)).rejects.toThrow("relay_token_expired");
    for (const patch of [
      { v: 2 }, { kind: "key" }, { env: "dev" }, { platform: "watchos" }, { bundleId: "io.other" }, { apnsToken: "b" },
      { apnsToken: "AB".repeat(32) }, { grantGeneration: 0 }, { deviceHash: "x" }, { iat: -1 }, { iat: payload.exp + 1 },
      { exp: 0.5 }, { grantGeneration: 0.5 }, { title: "extra" }, { iat: undefined },
    ]) await expect(unsealRelayToken(old, rawSeal({ ...payload, ...patch }), payload.exp)).rejects.toThrow("invalid_relay_token");
    expect(deriveGrantRevocationKey(payload.deviceHash, 1)).not.toBe(deriveGrantRevocationKey(payload.deviceHash, 2));
    expect(await deriveDeviceHash(APPLE_KEY_ID)).not.toBe(await deriveDeviceHash(randomBytes(32).toString("base64")));
  });

  it("signs verifiable ES256 APNs JWT, coalesces callers, invalidates targeted tokens, and fingerprints .p8", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const keys = { teamId: "ABCDEFGHIJ", keyId: "1234567890", privateKeyPem: pem };
    const signSpy = vi.spyOn(crypto.subtle, "sign");
    onTestFinished(() => signSpy.mockRestore());
    const p = await createApnsJwtProvider(keys);
    const [one, same] = await Promise.all([p.getToken(START), p.getToken(START)]);
    expect(same).toBe(one);
    const [h, c, s] = one.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "ES256", kid: keys.keyId });
    expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toEqual({ iss: keys.teamId, iat: Math.floor(START / 1000) });
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url"))).toBe(true);
    p.invalidate("OTHER", keys.keyId, one); p.invalidate(keys.teamId, "OTHER", one); p.invalidate(keys.teamId, keys.keyId, "wrong");
    expect(await p.getToken(START + 50 * 60_000 - 1)).toBe(one);
    expect(signSpy).toHaveBeenCalledTimes(1);
    p.invalidate(keys.teamId, keys.keyId, one);
    const signing = p.getToken(START + 1000);
    p.invalidate(keys.teamId, keys.keyId, one);
    const [rep, shared] = await Promise.all([signing, p.getToken(START + 1000)]);
    expect([rep !== one, shared === rep, signSpy.mock.calls.length]).toEqual([true, true, 2]);
    const expired = await p.getToken(START + 51 * 60_000);
    expect(expired).not.toBe(rep);
    await expect(createApnsJwtProvider({ ...keys, privateKeyPem: "wrong" })).rejects.toThrow();

    const fp1 = await computeApnsKeyFingerprint(pem);
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(await computeApnsKeyFingerprint("  " + pem.replaceAll("\n", "\\n") + "  ")).toBe(fp1);
    const pem2 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(await computeApnsKeyFingerprint(pem2)).not.toBe(fp1);
    await expect(computeApnsKeyFingerprint("not-a-key")).rejects.toThrow("invalid_apns_signing_key");
  });

  it("handles APNs receipts, ExpiredProviderToken retry, async invalidation, and 60s circuit breaker", async () => {
    const expired = { ok: false, status: 403, reason: "ExpiredProviderToken" };
    for (const status of [502, 504]) {
      const f = await handlerFixture();
      f.send.mockResolvedValueOnce({ ok: false, status, reason: "ApnsDeliveryUnknown" }).mockResolvedValueOnce({ ok: false, status, reason: "ApnsRejected" });
      expect((await f.push()).status).toBe(502);
      expect((await f.push()).status).toBe(status);
    }
    // Resend once on ExpiredProviderToken with awaited async invalidation
    let invalidated = false;
    const f = await handlerFixture({ rateLimits: { device: 1, client: 1 } });
    f.jwt.getToken.mockImplementation(async () => invalidated ? "jwt2" : "jwt1");
    f.jwt.invalidate.mockImplementation(async () => { await Promise.resolve(); invalidated = true; });
    f.send.mockImplementationOnce(async () => { f.setTime(START + 1234); return expired; });
    expect((await f.push(f.background, "cli")).status).toBe(200);
    expect(f.jwt.invalidate.mock.calls).toEqual([["ABCDEFGHIJ", "1234567890", "jwt1"]]);
    expect(f.send.mock.calls.map(([i]) => i.jwt)).toEqual(["jwt1", "jwt2"]);

    // Second ExpiredProviderToken returns 403 and doesn't trip circuit; retry transport failures return 502
    const f2 = await handlerFixture();
    f2.send.mockResolvedValueOnce(expired).mockResolvedValueOnce(expired);
    expect((await f2.push()).status).toBe(403);
    expect((await f2.push()).status).toBe(200);
    for (const res of [
      { ok: false, status: 504, reason: "ApnsDeliveryUnknown" }, { ok: true, status: 403, reason: "InvalidProviderToken" },
      { ok: false, status: 204 }, new Error("closed"),
    ] as const) {
      const fr = await handlerFixture();
      fr.send.mockResolvedValueOnce(expired);
      if (res instanceof Error) fr.send.mockRejectedValueOnce(res); else fr.send.mockResolvedValueOnce(res);
      expect((await fr.push()).status).toBe(502);
    }

    // Circuit breaker opened before/during retry & on InvalidProviderToken / MissingProviderToken
    for (const phase of ["before", "during"] as const) {
      const fc = await handlerFixture();
      const other = () => fc.push({ ...fc.background, notificationId: "2989daf2-c1d1-4eba-bbaa-09176b233131" });
      if (phase === "before") fc.send.mockImplementationOnce(async () => { await other(); return expired; });
      else { fc.send.mockResolvedValueOnce(expired); fc.jwt.getToken.mockResolvedValueOnce("t1").mockImplementationOnce(async () => { await other(); return "t2"; }); }
      fc.send.mockResolvedValueOnce({ ok: false, status: 403, reason: "InvalidProviderToken" });
      const r = await fc.push();
      expect([r.status, await r.json()]).toEqual([503, { ok: false, code: "apns_circuit_open", retryAfterMs: 60_000 }]);
    }
    for (const reason of ["InvalidProviderToken", "MissingProviderToken"]) {
      const fc = await handlerFixture();
      fc.send.mockResolvedValueOnce(expired).mockResolvedValueOnce({ ok: false, status: 403, reason });
      expect((await fc.push()).status).toBe(403);
      fc.setTime(START + 59_999);
      const blk = await fc.push({ invalid: true });
      expect([blk.status, blk.headers.get("retry-after"), await blk.json()]).toEqual([503, "1", { ok: false, code: "apns_circuit_open", retryAfterMs: 1 }]);
      fc.setTime(START + 60_000);
      expect((await fc.push()).status).toBe(200);
    }
  });

  it("enforces revocation, sandbox kill-switch, rate limits, byte caps, log redaction, and isolation", async () => {
    const f = await handlerFixture();
    expect((await f.push()).status).toBe(200);
    for (let i = 0; i < 2; i++) expect(await (await f.post("/v1/revoke", { relayToken: f.relayToken })).json()).toEqual({ ok: true });
    expect((await f.push()).status).toBe(401);
    const next = await sealRelayToken(await ORIG_RING, { ...f.payload, grantGeneration: 2 }, START);
    expect((await f.push({ ...f.background, relayToken: next })).status).toBe(200);
    f.setTime(START + PUSH_RELAY_TOKEN_TTL_MS);
    expect([await (await f.push({ ...f.background, relayToken: next })).json(), (await f.post("/v1/revoke", { relayToken: next })).status])
      .toEqual([{ ok: false, code: "relay_token_expired" }, 200]);
    for (const bad of ["bad", next.replace(".old.", ".unknown.")]) {
      expect((await f.post("/v1/revoke", { relayToken: bad })).status).toBe(401);
      expect((await f.push({ ...f.background, relayToken: bad })).status).toBe(401);
    }

    // Sandbox kill-switch short-circuits before state/rate/JWT/APNs
    const sbTok = await sealRelayToken(await ORIG_RING, { ...f.payload, env: "sandbox" }, START);
    const sbOff = await handlerFixture({ allowSandbox: false });
    const revSpy = vi.spyOn(sbOff.stateStore, "isGrantRevoked"), rateSpy = vi.spyOn(sbOff.stateStore, "checkRateLimit");
    expect((await sbOff.push({ ...sbOff.background, relayToken: sbTok }, "cli")).status).toBe(403);
    expect([revSpy.mock.calls.length, rateSpy.mock.calls.length, sbOff.send.mock.calls.length]).toEqual([0, 0, 0]);

    // Revoke default 60/min & concurrent device/client rate limiting & revoked short-circuit
    const rl = await handlerFixture();
    for (let i = 0; i < 60; i++) expect((await rl.post("/v1/revoke", { relayToken: rl.relayToken }, "c")).status).toBe(200);
    expect((await rl.post("/v1/revoke", { relayToken: rl.relayToken }, "c")).status).toBe(429);

    const cl = await handlerFixture({ rateLimits: { challenge: 1, device: 1, client: 1, revoke: 1 } });
    let inFlight = 0, maxInFlight = 0;
    const origCheck = cl.stateStore.checkRateLimit.bind(cl.stateStore);
    vi.spyOn(cl.stateStore, "checkRateLimit").mockImplementation(async (b, l, w, t) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await Promise.resolve();
      try { return await origCheck(b, l, w, t); } finally { inFlight--; }
    });
    expect(base64UrlDecode((await (await cl.handler(new Request("https://relay.test/v1/challenge"), { clientKey: "ip1" })).json()).challenge)).toHaveLength(32);
    expect((await cl.handler(new Request("https://relay.test/v1/challenge"), { clientKey: "ip1" })).status).toBe(429);
    expect((await cl.push(cl.background, "ip1")).status).toBe(200);
    expect(maxInFlight).toBe(2);
    cl.setTime(START + 10_000);
    const devLim = await cl.push(cl.background, "ip2");
    expect([devLim.status, await devLim.json()]).toEqual([429, { ok: false, code: "rate_limited", retryAfterMs: 50_000 }]);

    // Byte limits (streaming >6KiB, >4KiB APNs, 96KiB attest vs 6KiB assert/revoke) & log redaction
    const enc = { alg: "A256GCM", kid: "k".repeat(128), kv: Number.MAX_SAFE_INTEGER, iv: randomBytes(12).toString("base64url"), ct: randomBytes(2700).toString("base64url") };
    const fl = await handlerFixture({ attestMode: "secret", registerSecret: "dev" });
    const streamOver = new Request("https://relay.test/v1/push", {
      method: "POST", headers: { "content-length": "1" },
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4096)); c.enqueue(new Uint8Array(2049)); c.close(); } }), duplex: "half",
    } as RequestInit);
    expect((await fl.handler(streamOver)).status).toBe(413);
    expect((await fl.push({ ...fl.background, pushType: "e2ee_alert", locale: "zh", urgent: true, badge: 99, category: "KULO_TICKET_ATTENTION", enc })).status).toBe(413);
    expect((await fl.push({ ...fl.background, body: "nope" })).status).toBe(400);
    const { challenge } = await (await fl.handler(new Request("https://relay.test/v1/challenge"))).json() as { challenge: string };
    expect((await fl.handler(new Request("https://relay.test/v1/register/attest", {
      method: "POST", headers: { "x-kulo-relay-register-secret": "dev" },
      body: JSON.stringify({ challenge, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app", apnsToken: DEV_TOKEN, keyId: APPLE_KEY_ID, attestationObject: Buffer.alloc(65_536).toString("base64url") }),
    }))).status).toBe(200);
    for (const [p, lim] of [["/v1/register/assert", 6144], ["/v1/revoke", 6144], ["/v1/register/attest", 96 * 1024]] as const) {
      expect((await fl.handler(new Request("https://relay.test" + p, { method: "POST", body: " ".repeat(lim + 1) }))).status).toBe(413);
    }
    fl.send.mockRejectedValueOnce(new Error(`${DEV_TOKEN} ${fl.relayToken} ${enc.ct}`));
    expect((await fl.push()).status).toBe(502);
    for (const secret of [DEV_TOKEN, fl.relayToken, enc.ct, "test.jwt"]) expect(JSON.stringify(fl.log.mock.calls)).not.toContain(secret);

    // Upstream response sanitization
    const hdrs = new Headers({ "apns-id": NOTIF_ID, "retry-after": new Date(START + 6123).toUTCString() });
    expect(parseApnsResponse(410, hdrs, JSON.stringify({ reason: "Unregistered", timestamp: START }), START)).toEqual({
      ok: false, status: 410, reason: "Unregistered", timestamp: START, apnsId: NOTIF_ID, retryAfterMs: Date.parse(hdrs.get("retry-after")!) - START,
    });
    expect(parseApnsResponse(403, new Headers({ "apns-id": "invalid", "retry-after": "-5" }), JSON.stringify({ reason: DEV_TOKEN })))
      .toEqual({ ok: false, status: 403, reason: "ApnsRejected" });

    // Static isolation guard
    expect(checkEdgePackageIsolation(join(import.meta.dirname, ".."), { allowEdgeCore: true, minFiles: 8 }).violations).toEqual([]);
  });
});
