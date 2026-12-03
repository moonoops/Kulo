import { createHash, X509Certificate } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createPushRelayHandler, InMemoryRelayStateStore, parseSealKeyRing, type PushRelayAttestResponse,
} from "../src/index.js";
import { decodeCbor } from "../src/core/cbor.js";
import { DerReader, singleDer } from "../src/core/der.js";
import { APPLE_APP_ATTEST_ROOT_PEM } from "../src/core/x509.js";
import {
  appleExtensions, assertion, attestation, createAuthority, createDevice, NOW, productionGuid, registration, sandboxGuid, TEAM,
  type AssertionOptions, type AttestationOptions, type Authority, type CertificateOptions, type Device, type Registration,
} from "./attest-fixtures.js";
import "./runtime-cases.js";
import "./core-cases.js";

const secretHeader = "X-Kulo-Relay-Register-Secret";
const secret = Buffer.alloc(32, 0x63).toString("base64url");
const sealSetting = "k1:" + Buffer.alloc(32, 0x45).toString("base64url");
const fakeApnsId = "7a29bf34-ffbe-4b32-9ad8-39e36c82b70f";
const watch = { platform: "watchos", bundleId: "io.kulo.app.watchkitapp" } as const;
const otherToken = "9e".repeat(32);

interface Setup {
  authority?: Authority;
  device?: Device;
  stateStore?: InMemoryRelayStateStore;
  defaultRoots?: boolean;
  allowSandbox?: boolean;
  now?: () => number;
  mode?: "strict" | "secret";
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

async function setup(options: Setup = {}) {
  const authority = options.authority ?? createAuthority();
  const device = options.device ?? createDevice();
  const stateStore = options.stateStore ?? new InMemoryRelayStateStore();
  const send = vi.fn(async (_input: unknown) => ({ ok: true, status: 200, apnsId: fakeApnsId }));
  const handler = createPushRelayHandler({
    teamId: TEAM, keyId: "RELAYKEY42", sealKeys: await parseSealKeyRing(sealSetting), stateStore,
    apnsJwt: { getToken: async () => "fixture-provider-token", invalidate: vi.fn() }, apnsTransport: { send },
    now: options.now ?? (() => NOW), allowSandbox: options.allowSandbox ?? true,
    ...(options.defaultRoots ? {} : { trustedRoots: [authority.root] }),
    ...(options.mode === "secret" ? { attestMode: "secret", registerSecret: secret } : {}),
  });
  async function request(path: string, body?: unknown, header?: string): Promise<Reply> {
    const headers = new Headers();
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (header !== undefined) headers.set(secretHeader, header);
    const response = await handler(new Request("http://relay.test" + path, {
      headers, method: body === undefined ? "GET" : "POST", body: JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  async function fresh(patch: Partial<Registration> = {}) {
    const reply = await request("/v1/challenge");
    expect(reply.status).toBe(200);
    const { challenge } = reply.body;
    if (typeof challenge !== "string") throw new Error("Expected a challenge");
    return registration(device, challenge, patch);
  }
  const attest = (data: Registration, opts?: AttestationOptions) => request("/v1/register/attest", {
    ...data, attestationObject: attestation(authority, device, data, opts),
  });
  const renew = (data: Registration, count: number, opts?: AssertionOptions) => request("/v1/register/assert", {
    ...data, assertion: assertion(device, data, count, opts),
  });
  const push = (relayToken: string) => request("/v1/push", {
    relayToken, pushType: "e2ee_background", notificationId: fakeApnsId, collapseIdHash: "hub.h." + "09".repeat(24),
  });
  return { authority, device, stateStore, send, fresh, request, attest, renew, push };
}

function grant({ status, body }: Reply) {
  expect(status).toBe(200);
  expect(body).toEqual({
    relayToken: expect.stringMatching(/^kpr1\.k1\.[A-Za-z0-9_-]+$/),
    expiresAt: NOW + 90 * 86_400_000, grantGeneration: expect.any(Number),
  });
  return body as unknown as PushRelayAttestResponse;
}

function rejected(reply: Reply, code?: string, status?: number) {
  expect(reply.status).toBeGreaterThanOrEqual(400);
  expect(reply.status).toBeLessThan(500);
  if (status !== undefined) expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject(code ? { ok: false, code } : { ok: false });
  expect(reply.body).not.toHaveProperty("relayToken");
}

describe("Apple App Attest registration and renewal", () => {
  it("pins the SHA-256 fingerprint of the Apple App Attestation Root CA from Apple Private PKI", () => {
    const cert = new X509Certificate(APPLE_APP_ATTEST_ROOT_PEM);
    expect(cert.fingerprint256.replaceAll(":", "").toLowerCase()).toBe("1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932");
  });

  it.each([
    ["production iPhone", {}],
    ["production Watch", watch],
    ["sandbox iPhone", { env: "sandbox" }],
    ["sandbox Watch", { env: "sandbox", ...watch }],
  ] as const)("issues and renews a %s grant using DER and raw P-256 assertions", async (_name, scope) => {
    const app = await setup();
    const original = await app.fresh(scope);
    const first = grant(await app.attest(original));
    expect(first.grantGeneration).toBe(1);
    const rotated = { ...scope, apnsToken: otherToken };
    const second = grant(await app.renew(await app.fresh(rotated), 1));
    const third = grant(await app.renew(await app.fresh(rotated), 2, { raw: true }));
    expect([second.grantGeneration, third.grantGeneration]).toEqual([2, 3]);
    expect(new Set([first.relayToken, second.relayToken, third.relayToken]).size).toBe(3);
    const record = await app.stateStore.getAttestRecord(original.keyId);
    expect(record).toMatchObject({
      keyId: original.keyId, lastSignCount: 2, grantGeneration: 3, env: original.env, bundleId: original.bundleId,
      platform: original.platform, rpIdHashHex: createHash("sha256").update(TEAM + "." + original.bundleId).digest("hex"),
      spkiB64Url: app.device.leaf.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    });
    expect(record).not.toHaveProperty("apnsToken");
    const sent = await app.push(third.relayToken);
    expect(sent).toEqual({ status: 200, body: { ok: true, status: 200, apnsId: fakeApnsId } });
    expect(app.send).toHaveBeenCalledOnce();
    expect(app.send.mock.calls[0]![0]).toMatchObject({
      env: original.env, apnsToken: otherToken, headers: { "apns-topic": original.bundleId, "apns-push-type": "background" },
    });
  });

  it.each([
    ["iPhone with ED clear", {}, 0x40],
    ["Watch with ED set", watch, 0xc0],
  ] as const)("accepts the signed Apple extension map on %s", async (_name, scope, flags) => {
    const app = await setup();
    const response = await app.attest(await app.fresh(scope), { flags, appendToAuthData: appleExtensions });
    expect(grant(response).grantGeneration).toBe(1);
  });

  it.each([
    ["format", { fmt: "packed" }],
    ["nonce extension", { leaf: { nonce: Buffer.alloc(32) } }],
    ["missing nonce extension", { leaf: { nonce: undefined } }],
    ["RP ID", { rp: Buffer.alloc(32) }],
    ["attested credential data flag", { flags: 0 }],
    ["initial counter", { count: 1 }],
    ["credential ID", { credentialId: Buffer.alloc(32) }],
    ["credential ID length", { credentialId: Buffer.alloc(31) }],
    ["COSE key coordinates", { coseDevice: createDevice() }],
    ["COSE algorithm", { coseAlg: -35 }],
    ["integer after the COSE key", { appendToAuthData: Buffer.from([0]) }],
    ["ED flag without extension bytes", { flags: 0xc0 }],
    ["array in place of the extension map", { flags: 0xc0, appendToAuthData: Buffer.from([0x80]) }],
    ["truncated extension map", { appendToAuthData: appleExtensions.subarray(0, -1) }],
    ["duplicate extension keys", { appendToAuthData: Buffer.from([0xa2, 0x61, 0x78, 1, 0x61, 0x78, 2]) }],
    ["extra item after the extension map", { appendToAuthData: Buffer.concat([appleExtensions, Buffer.from([0])]) }],
  ] satisfies [string, AttestationOptions][])("rejects an attestation with invalid %s", async (_name, options) => {
    const app = await setup();
    rejected(await app.attest(await app.fresh(), options), "invalid_attestation", 401);
  });

  it("binds the key identifier to the certificate's uncompressed P-256 key", async () => {
    const app = await setup();
    const other = createDevice();
    const data = await app.fresh({ keyId: other.keyId });
    rejected(await app.attest(data, { credentialId: other.id }), "invalid_attestation", 401);
  });

  it("covers the complete extension map in the certificate nonce and the assertion signature", async () => {
    function changeValidationCategory(proof: string): string {
      const wire = Buffer.from(proof, "base64url");
      const start = wire.indexOf(appleExtensions);
      expect(start).toBeGreaterThanOrEqual(0);
      wire.writeUInt32LE(2, start + appleExtensions.length - 4);
      return wire.toString("base64url");
    }
    const app = await setup();
    const data = await app.fresh();
    const proof = attestation(app.authority, app.device, data, { appendToAuthData: appleExtensions });
    rejected(await app.request("/v1/register/attest", { ...data, attestationObject: changeValidationCategory(proof) }),
      "invalid_attestation", 401);

    grant(await app.attest(await app.fresh()));
    const renewal = await app.fresh();
    const options = { flags: 0x80, appendToAuthData: appleExtensions };
    const signed = assertion(app.device, renewal, 1, options);
    rejected(await app.request("/v1/register/assert", { ...renewal, assertion: changeValidationCategory(signed) }),
      "invalid_assertion", 401);
    expect(grant(await app.renew(await app.fresh(), 1, options)).grantGeneration).toBe(2);
  });

  it.each([
    ["sandbox", productionGuid], ["production", sandboxGuid],
    ["production", Buffer.alloc(16)], ["sandbox", Buffer.from("appattestsandbox")],
  ] as const)("checks the AAGUID against %s even when sandbox support is enabled", async (env, aaguid) => {
    const app = await setup();
    rejected(await app.attest(await app.fresh({ env }), { aaguid }), "invalid_attestation", 401);
  });

  it("rejects a correctly signed development attestation when sandbox support is disabled", async () => {
    const app = await setup({ allowSandbox: false });
    rejected(await app.attest(await app.fresh({ env: "sandbox" })));
  });

  const alteredFields: [string, NonNullable<AttestationOptions["signedAs"]>][] = [
    ["APNs token", { apnsToken: otherToken }],
    ["environment", { env: "sandbox" }],
    ["platform", { platform: "watchos" }],
    ["bundle identifier", { bundleId: "io.kulo.app.watchkitapp" }],
    ["challenge", { challenge: Buffer.alloc(32, 4).toString("base64url") }],
    ["kind", { kind: "other" }],
  ];
  it.each(alteredFields)("binds the %s into the attestation nonce and assertion signature", async (_name, signedAs) => {
    const app = await setup();
    // Only the client-data bytes change. The request, RP ID, AAGUID and stored key stay valid.
    rejected(await app.attest(await app.fresh(), { signedAs }), "invalid_attestation", 401);
    grant(await app.attest(await app.fresh()));
    rejected(await app.renew(await app.fresh(), 1, { signedAs }), "invalid_assertion", 401);
    expect((await app.stateStore.getAttestRecord(app.device.keyId))?.lastSignCount).toBe(0);
  });

  it("rejects an iOS request carrying the Watch bundle before issuing a grant", async () => {
    const app = await setup();
    const mismatch = await app.fresh({ bundleId: "io.kulo.app.watchkitapp" });
    rejected(await app.attest(mismatch), undefined, 400);
  });

  it.each([
    ["RP ID", { rp: Buffer.alloc(32) }],
    ["signing key", { signer: createDevice() }],
    ["message in place of the 32-byte nonce", { signConcatenation: true }],
    ["ED flag without extension bytes", { flags: 0x80 }],
    ["non-map extension", { flags: 0x80, appendToAuthData: Buffer.from([0]) }],
  ] satisfies [string, AssertionOptions][])("rejects an assertion with an incorrect %s", async (_name, opts) => {
    const app = await setup();
    grant(await app.attest(await app.fresh()));
    rejected(await app.renew(await app.fresh(), 1, opts), "invalid_assertion", 401);
  });

  it("spends challenges once and preserves the stored counter on duplicate registration", async () => {
    const app = await setup();
    const data = await app.fresh();
    grant(await app.attest(data));
    rejected(await app.attest(data), "invalid_challenge");
    rejected(await app.renew(data, 1), "invalid_challenge");
    rejected(await app.renew(await app.fresh(), 0), "stale_assertion_counter");
    const renewal = await app.fresh();
    grant(await app.renew(renewal, 5));
    rejected(await app.renew(renewal, 5), "invalid_challenge");
    rejected(await app.attest(await app.fresh()), "key_already_attested");
    for (const count of [5, 4]) rejected(await app.renew(await app.fresh(), count), "stale_assertion_counter");
    grant(await app.renew(await app.fresh(), 6));
  });

  it("rejects a correctly certified nonce at the challenge expiration boundary", async () => {
    let now = NOW;
    const app = await setup({ now: () => now });
    const { body } = await app.request("/v1/challenge");
    if (typeof body.challenge !== "string" || typeof body.expiresAt !== "number") throw new Error("Invalid challenge");
    const data = registration(app.device, body.challenge);
    now = body.expiresAt;
    rejected(await app.attest(data), "invalid_challenge");
  });

  it.each([{ env: "sandbox" }, watch] as const)("preserves the registered identity scope on renewal with %o", async scope => {
    const app = await setup();
    grant(await app.attest(await app.fresh()));
    rejected(await app.renew(await app.fresh(scope), 1));
  });

  it("issues a single grant for competing registrations using one challenge", async () => {
    const app = await setup();
    const data = await app.fresh();
    const body = { ...data, attestationObject: attestation(app.authority, app.device, data) };
    const outcomes = await Promise.all([app.request("/v1/register/attest", body), app.request("/v1/register/attest", body)]);
    expect(outcomes.filter(reply => reply.status === 200)).toHaveLength(1);
    rejected(outcomes.find(reply => reply.status !== 200)!, "invalid_challenge");
  });

  it("admits one first registration when two challenges attest the same key", async () => {
    const app = await setup();
    const first = await app.fresh(), second = await app.fresh();
    const outcomes = await Promise.all([app.attest(first), app.attest(second)]);
    expect(outcomes.filter(reply => reply.status === 200)).toHaveLength(1);
    rejected(outcomes.find(reply => reply.status !== 200)!, "key_already_attested");
  });

  it("atomically accepts just one of two independently challenged assertions at the same counter", async () => {
    const app = await setup();
    grant(await app.attest(await app.fresh()));
    const first = await app.fresh(), second = await app.fresh();
    const outcomes = await Promise.all([app.renew(first, 12), app.renew(second, 12, { raw: true })]);
    expect(outcomes.filter(reply => reply.status === 200)).toHaveLength(1);
    rejected(outcomes.find(reply => reply.status !== 200)!, "stale_assertion_counter");
    grant(await app.renew(await app.fresh(), 0x8000_0001));
    expect((await app.stateStore.getAttestRecord(app.device.keyId))?.lastSignCount).toBe(0x8000_0001);
  });
});

describe("App Attest certificate path", () => {
  const paths: [string, CertificateOptions, CertificateOptions, CertificateOptions][] = [
    ["expired leaf", {}, {}, { validity: "expired" }],
    ["expired intermediate", {}, { validity: "expired" }, {}],
    ["expired root", { validity: "expired" }, {}, {}],
    ["intermediate not yet valid", {}, { validity: "future" }, {}],
    ["absent CA basic constraints", {}, { basicConstraints: "omit" }, {}],
    ["intermediate with cA false", {}, { basicConstraints: "leaf", pathLen: undefined }, {}],
    ["intermediate without keyCertSign in its KeyUsage", {}, { keyUsage: "digital" }, {}],
    ["root without keyCertSign in its KeyUsage", { keyUsage: "digital" }, {}, {}],
    ["root path length zero with an intermediate", { pathLen: 0 }, {}, {}],
    ["mismatched leaf inner and outer signature algorithms", {}, {}, { mismatchedAlgorithm: true }],
    ["mismatched intermediate signature algorithms", {}, { mismatchedAlgorithm: true }, {}],
    ["corrupted leaf signature", {}, {}, { invalidSignature: true }],
    ["corrupted intermediate signature", {}, { invalidSignature: true }, {}],
    ["corrupted custom root self-signature", { invalidSignature: true }, {}, {}],
    ["signed leaf subject with excessive DER nesting", {}, {}, { subjectNameDefect: "deepValue" }],
    ["signed leaf subject with a child longer than its RDN SET", {}, {}, { subjectNameDefect: "childExceedsSet" }],
    ["signed leaf subject with a nonminimal short string length", {}, {}, { subjectNameDefect: "nonminimalLength" }],
    ["signed leaf subject with a missing RDN SET", {}, {}, { subjectNameDefect: "missingSet" }],
    ["explicit default false in leaf BasicConstraints", {}, {}, { basicConstraints: "explicitFalse" }],
    ["issuer KeyUsage with trailing zero bits after keyCertSign", {}, { keyUsage: "certificateWithPadding" }, {}],
  ];
  it.each(paths)("rejects %s", async (_name, root, intermediate, leaf) => {
    const app = await setup({ authority: createAuthority(root, intermediate) });
    rejected(await app.attest(await app.fresh(), { leaf }), "invalid_attestation", 401);
  });

  it("confines trust to the configured roots even when x5c supplies its own root", async () => {
    const app = await setup({ defaultRoots: true });
    rejected(await app.attest(await app.fresh(), { includeRoot: true }), "invalid_attestation", 401);
  });

  it("caches the built-in Apple Root CA without per-request P-384 self-signature checks while rejecting forged chains", async () => {
    const appleRootDer = Buffer.from(APPLE_APP_ATTEST_ROOT_PEM.split("\n").slice(1, -1).join(""), "base64");
    const cert = new DerReader(singleDer(appleRootDer, 0x30));
    const tbs = new DerReader(cert.read(0x30).value);
    tbs.read(0xa0); // version
    tbs.read(0x02); // serial
    tbs.read(0x30); // algorithm
    tbs.read(0x30); // issuer
    tbs.read(0x30); // validity
    const appleRootSubjectDer = Buffer.from(tbs.read(0x30).encoded);

    const forgedAuthority = createAuthority({}, { issuerNameDer: appleRootSubjectDer });
    const app = await setup({ defaultRoots: true, authority: forgedAuthority });
    // Warm the lazy module-level built-in Apple Root CA cache.
    rejected(await app.attest(await app.fresh()), "invalid_attestation", 401);

    const importSpy = vi.spyOn(crypto.subtle, "importKey");
    const verifySpy = vi.spyOn(crypto.subtle, "verify");
    onTestFinished(() => {
      importSpy.mockRestore();
      verifySpy.mockRestore();
    });
    rejected(await app.attest(await app.fresh()), "invalid_attestation", 401);
    const p384Imports = importSpy.mock.calls.filter(([, , alg]) =>
      typeof alg === "object" && alg !== null && "namedCurve" in alg && alg.namedCurve === "P-384");
    const sha384Verifies = verifySpy.mock.calls.filter(([alg]) =>
      typeof alg === "object" && alg !== null && "hash" in alg && alg.hash === "SHA-384");
    expect(p384Imports).toHaveLength(0);
    // Exactly one SHA-384 verify for tip -> built-in Apple Root CA, never a redundant self-verify of root -> root.
    expect(sha384Verifies).toHaveLength(1);
  });
});

describe("CBOR proof framing", () => {
  it.each([
    ["trailing item", [0x01, 0x00]],
    ["truncated bytes", [0x42, 0x01]],
    ["indefinite array", [0x9f, 0x01, 0xff]],
    ["duplicate map keys", [0xa2, 0x01, 0x02, 0x01, 0x03]],
    ["non-minimal integer", [0x18, 0x01]],
    ["excessive nesting", [...Array<number>(18).fill(0x81), 0x00]],
  ] as const)("rejects %s during decoding", (_name, bytes) => {
    expect(() => decodeCbor(Buffer.from(bytes))).toThrow();
  });

  it("rejects trailing CBOR after a complete, valid attestation or assertion", async () => {
    const app = await setup();
    const data = await app.fresh();
    const append = (wire: string) => Buffer.concat([Buffer.from(wire, "base64url"), Buffer.from([0])]).toString("base64url");
    rejected(await app.request("/v1/register/attest", { ...data,
      attestationObject: append(attestation(app.authority, app.device, data)) }), "invalid_attestation", 401);
    grant(await app.attest(await app.fresh()));
    const renewal = await app.fresh();
    rejected(await app.request("/v1/register/assert", { ...renewal, assertion: append(assertion(app.device, renewal, 1)) }),
      "invalid_assertion", 401);
  });
});

describe("development registration secret", () => {
  it("requires the sandbox switch for development credentials even with the correct secret", async () => {
    const app = await setup({ mode: "secret", allowSandbox: false });
    rejected(await app.request("/v1/register/attest", { ...await app.fresh({ env: "sandbox" }), attestationObject: "AA" }, secret),
      "sandbox_disabled", 403);
  });

  it("still verifies attestation in default strict mode when a secret header is supplied", async () => {
    const app = await setup();
    rejected(await app.request("/v1/register/attest", { ...await app.fresh(), attestationObject: "AA" }, secret),
      "invalid_attestation", 401);
  });

  it("requires the configured header for attestation and renewal", async () => {
    const app = await setup({ mode: "secret" });
    const opaque = "AA";
    for (const header of [undefined, secret + "x"]) {
      rejected(await app.request("/v1/register/attest", { ...await app.fresh(), attestationObject: opaque }, header), undefined, 401);
    }
    const first = grant(await app.request("/v1/register/attest", { ...await app.fresh(), attestationObject: opaque }, secret));
    for (const header of [undefined, secret + "x"]) {
      rejected(await app.request("/v1/register/assert", { ...await app.fresh(), assertion: opaque }, header), undefined, 401);
    }
    const next = grant(await app.request("/v1/register/assert", { ...await app.fresh(), assertion: opaque }, secret));
    expect(next.relayToken).not.toBe(first.relayToken);
    expect((await app.push(next.relayToken)).body).toMatchObject({ ok: true, apnsId: fakeApnsId });
  });

  it("cannot renew a secret-issued registration after switching back to strict mode", async () => {
    const dev = await setup({ mode: "secret" });
    grant(await dev.request("/v1/register/attest", { ...await dev.fresh(), attestationObject: "AA" }, secret));
    const strict = await setup({ stateStore: dev.stateStore, authority: dev.authority, device: dev.device });
    rejected(await strict.renew(await strict.fresh(), 1));
  });
});
