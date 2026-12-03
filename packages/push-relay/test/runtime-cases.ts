import { generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import workerDefault, {
  APNS_SHARED_JWT_REFRESH_MARGIN_MS, APNS_SHARED_JWT_TTL_MS, apnsJwtShardName,
  createCloudflareApnsJwtProvider, createCloudflareWorkerHandler, type CfDurableObjectNamespace,
} from "../src/adapters/cloudflare-worker.js";
import { NodeApnsTransport } from "../src/adapters/node-apns.js";
import { createConfiguredNodePushRelayServer, createNodePushRelayServer, loadNodeRelayConfigFromEnv } from "../src/adapters/node-server.js";
import { NodeSqliteRelayStateStore } from "../src/adapters/node-sqlite-store.js";
import { computeApnsKeyFingerprint } from "../src/core/apns-jwt.js";
import { createConfiguredRelayHandler } from "../src/core/config.js";
import { validatePushRelayAttestResponse } from "../src/core/schema.js";
import { createLocalTlsIdentity, NativeTestNetwork } from "./native-network.js";
import { TestDurableNamespace } from "./store-cases.js";
import "./transport-cases.js";

function runtimeCredentials() {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const env = {
    APPLE_TEAM_ID: "TEAM123456", APNS_KEY_ID: "TEST123456",
    APNS_PRIVATE_KEY_P8: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    RELAY_SEAL_KEYS: "current:" + randomBytes(32).toString("base64url"), RELAY_REGISTER_SECRET: randomBytes(32).toString("hex"),
    ATTEST_MODE: "secret", ALLOW_SANDBOX_ATTEST: "true",
  };
  return { env, publicKey: keys.publicKey };
}

interface ExchangeOptions {
  chunks?: string[];
  leaveBodyOpen?: boolean;
  headers?: Record<string, string>;
}

async function exchange(net: NativeTestNetwork, port: number, path: string, options: ExchangeOptions = {}) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1", port, path, method: options.chunks ? "POST" : "GET",
      headers: { "content-type": "application/json", connection: "close", ...options.headers },
      createConnection: () => net.dial("127.0.0.1", port), signal: AbortSignal.timeout(5000),
    }, response => {
      const chunks: Buffer[] = [];
      response.on("error", reject).on("data", chunk => chunks.push(chunk)).once("end", () => {
        try {
          resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        } catch (error) { reject(error); }
        if (options.leaveBodyOpen) request.destroy();
      });
    });
    request.on("error", reject);
    for (const chunk of options.chunks ?? []) request.write(chunk);
    if (!options.leaveBodyOpen) request.end();
  });
}

describe("Node HTTP service", () => {
  it("uses the configured database path and allows inline or mounted-file signing keys with inline precedence", () => {
    const directory = mkdtempSync(join(tmpdir(), "relay-env-"));
    try {
      const first = runtimeCredentials().env;
      const second = runtimeCredentials().env;
      const keyPath = join(directory, "provider.p8");
      writeFileSync(keyPath, second.APNS_PRIVATE_KEY_P8, { mode: 0o600 });
      const path = join(directory, "test.sqlite");
      const { APNS_PRIVATE_KEY_P8, ...env } = first;
      const fileConfig = loadNodeRelayConfigFromEnv({ ...env, APNS_PRIVATE_KEY_PATH: keyPath, RELAY_SQLITE_PATH: path });
      expect(fileConfig.databasePath).toBe(path);
      expect(fileConfig.relayEnv.APNS_PRIVATE_KEY_P8 === second.APNS_PRIVATE_KEY_P8).toBe(true);
      const inline = loadNodeRelayConfigFromEnv({ ...env, APNS_PRIVATE_KEY_P8, APNS_PRIVATE_KEY_PATH: keyPath });
      expect(inline.relayEnv.APNS_PRIVATE_KEY_P8 === first.APNS_PRIVATE_KEY_P8).toBe(true);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("responds 413 on a chunked push over 6 KiB before the client finishes uploading, then serves health", async () => {
    const directory = mkdtempSync(join(tmpdir(), "relay-http-size-"));
    const net = new NativeTestNetwork();
    try {
      const { env } = runtimeCredentials();
      const path = join(directory, "state.sqlite");
      const config = loadNodeRelayConfigFromEnv({ ...env, RELAY_SQLITE_PATH: path });
      expect(config.databasePath).toBe(path);
      const server = await createConfiguredNodePushRelayServer(config);
      let observed: http.IncomingHttpHeaders | undefined;
      server.prependListener("request", message => { if (message.url === "/v1/push") observed = message.headers; });
      const port = await net.listen(server);
      const oversized = await exchange(net, port, "/v1/push", { chunks: [" ".repeat(6144), "x"], leaveBodyOpen: true });
      expect(observed?.["content-length"]).toBeUndefined();
      expect(observed?.["transfer-encoding"]).toBe("chunked");
      expect(oversized.status).toBe(413);
      expect(oversized.body.ok).toBe(false);
      expect(await exchange(net, port, "/healthz")).toEqual({ status: 200, body: { ok: true, attestMode: "secret", ready: true } });
    } finally {
      await net.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("registers, renews and pushes through SQLite to an authenticated HTTP/2 peer, then enforces revocation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-http-flow-"));
    const net = new NativeTestNetwork();
    const store = new NodeSqliteRelayStateStore(join(dir, "state.sqlite"));
    let transport: NodeApnsTransport | undefined;
    try {
      const tls = createLocalTlsIdentity();
      const apns = http2.createSecureServer(tls);
      const receipts: { headers: http2.IncomingHttpHeaders; body: string }[] = [];
      apns.on("stream", (stream, headers) => {
        const chunks: Buffer[] = [];
        stream.on("data", chunk => chunks.push(Buffer.from(chunk))).once("end", () => {
          receipts.push({ headers, body: Buffer.concat(chunks).toString("utf8") });
          stream.respond({ ":status": 200, "apns-id": "9952cbe9-db82-4413-bb42-815df35ce865" });
          stream.end();
        });
      });
      const upstream = await net.listen(apns);
      transport = new NodeApnsTransport({ endpoints: { sandbox: "https://127.0.0.1:" + upstream },
        proxyUrl: null, tlsOptions: { ca: tls.cert }, dialTcp: net.dial });
      const { env, publicKey } = runtimeCredentials();
      const handler = await createConfiguredRelayHandler(env, store, transport);
      const port = await net.listen(createNodePushRelayServer({ handler }));
      const post = (path: string, body: object, headers?: Record<string, string>) =>
        exchange(net, port, path, { headers, chunks: [JSON.stringify(body)] });
      const challenge = async () => {
        const response = await exchange(net, port, "/v1/challenge");
        expect(response.status).toBe(200);
        return response.body.challenge;
      };
      const registration = { keyId: randomBytes(32).toString("base64"), kind: "device", env: "sandbox",
        platform: "watchos", bundleId: "io.kulo.app.watchkitapp", apnsToken: randomBytes(32).toString("hex") };
      const proofHeader = { "X-Kulo-Relay-Register-Secret": env.RELAY_REGISTER_SECRET };
      const proof = { ...registration, challenge: await challenge(), attestationObject: "AA" };
      expect((await post("/v1/register/attest", proof)).status).toBe(401);
      const grant = await post("/v1/register/attest", proof, proofHeader);
      expect(grant.status).toBe(200);
      expect(grant.body.grantGeneration).toBe(1);
      const renewal = await post("/v1/register/assert", { ...registration, challenge: await challenge(), assertion: "AA" }, proofHeader);
      expect(renewal.status).toBe(200);
      expect(renewal.body.grantGeneration).toBe(2);
      const push = { pushType: "e2ee_background", relayToken: renewal.body.relayToken,
        collapseIdHash: "hub.h." + "0".repeat(48), notificationId: randomUUID() };
      const lookup = vi.spyOn(store, "getAttestRecord");
      const pushed = await post("/v1/push", push);
      expect(pushed).toEqual({ status: 200, body: { ok: true, status: 200, apnsId: "9952cbe9-db82-4413-bb42-815df35ce865" } });
      expect(lookup).not.toHaveBeenCalled();
      expect(receipts).toHaveLength(1);
      const { headers, body } = receipts[0]!;
      expect(headers[":path"] === "/3/device/" + registration.apnsToken).toBe(true);
      expect(headers["apns-topic"]).toBe(registration.bundleId);
      expect(headers["apns-priority"]).toBe("5");
      expect(headers["apns-push-type"]).toBe("background");
      expect(JSON.parse(body)).toEqual({ aps: { "content-available": 1 }, kulo: { v: 2, id: push.notificationId, cid: push.collapseIdHash } });
      const authorization = headers.authorization ?? "";
      expect(authorization.startsWith("bearer ")).toBe(true);
      const [head, claims, signature] = authorization.slice(7).split(".");
      expect(JSON.parse(Buffer.from(head!, "base64url").toString())).toEqual({ alg: "ES256", kid: env.APNS_KEY_ID });
      expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toMatchObject({ iss: env.APPLE_TEAM_ID, iat: expect.any(Number) });
      expect(verify("sha256", Buffer.from(head + "." + claims), { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"))).toBe(true);
      expect(await post("/v1/revoke", { relayToken: renewal.body.relayToken })).toEqual({ status: 200, body: { ok: true } });
      expect(await post("/v1/push", push)).toEqual({ status: 401, body: { ok: false, code: "relay_token_revoked" } });
      expect(receipts).toHaveLength(1);
    } finally {
      transport?.close();
      await net.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])("uses the peer IP unless its ingress proxy is trusted (%s)", async trustProxy => {
    const net = new NativeTestNetwork();
    try {
      const server = createNodePushRelayServer({ trustProxy, handler: (_request, ctx) => Response.json({ client: ctx.clientKey }) });
      const port = await net.listen(server);
      const result = await exchange(net, port, "/healthz", { headers: { "x-forwarded-for": "198.51.100.1, 192.0.2.47" } });
      expect(result.body.client).toBe(trustProxy ? "192.0.2.47" : "127.0.0.1");
    } finally { await net.close(); }
  });
});

describe("Worker service and Durable Object binding", () => {
  async function issueWorkerGrant(
    handler: (request: Request) => Promise<Response>,
    secret: string,
    origin = "https://relay.test",
  ) {
    const headers = {
      "content-type": "application/json",
      "cf-connecting-ip": "192.0.2.5",
      "X-Kulo-Relay-Register-Secret": secret,
    };
    const challengeReply = await handler(new Request(origin + "/v1/challenge", { headers }));
    const { challenge } = await challengeReply.json() as { challenge: string };
    expect(typeof challenge).toBe("string");
    const registration = {
      kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app",
      apnsToken: randomBytes(32).toString("hex"), keyId: randomBytes(32).toString("base64"),
      challenge, attestationObject: "AA",
    };
    const grant = await handler(new Request(origin + "/v1/register/attest", {
      method: "POST", headers, body: JSON.stringify(registration),
    }));
    expect(grant.status).toBe(200);
    const parsed = validatePushRelayAttestResponse(await grant.json());
    if (!parsed.ok) throw new Error("Worker returned an invalid relay grant");
    return { challenge, registration, relayToken: parsed.value.relayToken, headers };
  }

  function pushRequest(relayToken: string, headers: Record<string, string>, origin = "https://relay.test") {
    return new Request(origin + "/v1/push", {
      method: "POST",
      headers,
      body: JSON.stringify({
        relayToken, pushType: "e2ee_background", collapseIdHash: "hub.h." + "2".repeat(48), notificationId: randomUUID(),
      }),
    });
  }

  it("registers through one handler instance and pushes through another without reading an attestation record", async () => {
    const { env, publicKey } = runtimeCredentials();
    const namespace = new TestDurableNamespace(env);
    const settings = { ...env, ATTEST_STATE: namespace };
    const sentJwts: string[] = [];
    const send = vi.fn(async (input: { jwt: string }) => {
      sentJwts.push(input.jwt);
      return { ok: true, status: 200 };
    });
    const register = await createCloudflareWorkerHandler(settings, { send });
    const push = await createCloudflareWorkerHandler(settings, { send });
    const { challenge, registration, relayToken, headers } = await issueWorkerGrant(register, env.RELAY_REGISTER_SECRET);
    expect(namespace.visits).toContain("challenge:" + challenge);
    expect(namespace.visits).toContain("key:" + registration.keyId);
    namespace.visits.length = 0;
    const result = await push(pushRequest(relayToken, headers));
    expect(await result.json()).toEqual({ ok: true, status: 200 });
    expect(send).toHaveBeenCalledTimes(1);
    const fingerprint = await computeApnsKeyFingerprint(env.APNS_PRIVATE_KEY_P8);
    const jwtShard = apnsJwtShardName(env.APPLE_TEAM_ID, env.APNS_KEY_ID, fingerprint);
    expect(namespace.visits).toContain(jwtShard);
    expect(namespace.visits.some(shard => shard.startsWith("key:") || shard.startsWith("challenge:"))).toBe(false);
    // WebCrypto JWT signing must stay outside storage.transaction and never transmit private keys over RPC.
    expect(namespace.shards.get(jwtShard)?.transactions).toBe(0);
    expect(namespace.rpcBodies.every(({ body }) => !body.includes("PRIVATE KEY"))).toBe(true);
    const [head, claims, sig] = sentJwts[0]!.split(".");
    expect(verify("sha256", Buffer.from(head + "." + claims), { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig!, "base64url"))).toBe(true);
  });

  it("shares singleton DO APNs JWT across isolates, caches in L1 with 0 DO calls, and atomically refreshes on ExpiredProviderToken", async () => {
    const { env, publicKey } = runtimeCredentials();
    const namespace = new TestDurableNamespace(env);
    const settings = { ...env, ATTEST_STATE: namespace };
    const fingerprint = await computeApnsKeyFingerprint(env.APNS_PRIVATE_KEY_P8);
    const jwtShard = apnsJwtShardName(env.APPLE_TEAM_ID, env.APNS_KEY_ID, fingerprint);
    let clock = 1_820_000_000_000;
    const signSpy = vi.spyOn(crypto.subtle, "sign");
    onTestFinished(() => { signSpy.mockRestore(); });

    const sentJwts: string[] = [];
    const send = vi.fn(async (input: { jwt: string }) => {
      sentJwts.push(input.jwt);
      return { ok: true, status: 200 };
    });
    const isolateA = await createCloudflareWorkerHandler(settings, { send }, { now: () => clock });
    const isolateB = await createCloudflareWorkerHandler(settings, { send }, { now: () => clock });
    const isolateC = await createCloudflareWorkerHandler(settings, { send }, { now: () => clock });
    const { relayToken, headers } = await issueWorkerGrant(isolateA, env.RELAY_REGISTER_SECRET);

    // Cold concurrent mint from two isolates serializes in DO and signs only once.
    namespace.visits.length = 0;
    const [resA, resB] = await Promise.all([isolateA(pushRequest(relayToken, headers)), isolateB(pushRequest(relayToken, headers))]);
    expect([resA.status, resB.status]).toEqual([200, 200]);
    expect(sentJwts).toHaveLength(2);
    expect(sentJwts[1]).toBe(sentJwts[0]);
    expect(signSpy).toHaveBeenCalledTimes(1);
    const jwt1 = sentJwts[0]!;

    // L1 cache hit inside isolateA within 45m - 60s margin makes 0 DO calls to apns-jwt shard.
    clock += APNS_SHARED_JWT_TTL_MS - APNS_SHARED_JWT_REFRESH_MARGIN_MS - 1;
    namespace.visits.length = 0;
    expect((await isolateA(pushRequest(relayToken, headers))).status).toBe(200);
    expect(namespace.visits.filter(s => s === jwtShard)).toHaveLength(0);
    expect(sentJwts.at(-1)).toBe(jwt1);
    expect(signSpy).toHaveBeenCalledTimes(1);

    // Even after DO restart (evicted memory), isolateC restores { token, issuedAt } from DO storage with 0 re-signs.
    namespace.evictActor(jwtShard);
    expect((await isolateC(pushRequest(relayToken, headers))).status).toBe(200);
    expect(sentJwts.at(-1)).toBe(jwt1);
    expect(signSpy).toHaveBeenCalledTimes(1);

    // At exactly 60s remaining (not > 60s), isolateA refreshes via DO and mints a fresh JWT.
    clock += 1;
    expect((await isolateA(pushRequest(relayToken, headers))).status).toBe(200);
    const jwt2 = sentJwts.at(-1)!;
    expect(jwt2).not.toBe(jwt1);
    expect(signSpy).toHaveBeenCalledTimes(2);

    // ExpiredProviderToken awaits DO invalidation and retries once with a newly minted JWT.
    send.mockImplementationOnce(async (input: { jwt: string }) => {
      sentJwts.push(input.jwt);
      clock += 2_000;
      return { ok: false, status: 403, reason: "ExpiredProviderToken" };
    });
    const retried = await isolateA(pushRequest(relayToken, headers));
    expect(retried.status).toBe(200);
    const jwt3 = sentJwts.at(-1)!;
    expect(jwt3).not.toBe(jwt2);
    expect(signSpy).toHaveBeenCalledTimes(3);

    // Stale invalidation / atomic getOrMintApnsJwt({ invalidateToken }) with an older token preserves jwt3.
    const directProvider = createCloudflareApnsJwtProvider({
      objects: namespace, teamId: env.APPLE_TEAM_ID, keyId: env.APNS_KEY_ID, keyFingerprint: fingerprint,
    });
    expect(await directProvider.refreshToken(clock + 1_000, jwt2)).toBe(jwt3);
    expect(signSpy).toHaveBeenCalledTimes(3);
    // Atomic getOrMintApnsJwt({ invalidateToken: jwt3 }) replaces jwt3 in a single DO RPC.
    const jwt4 = await directProvider.refreshToken(clock + 2_000, jwt3);
    expect(jwt4).not.toBe(jwt3);
    expect(signSpy).toHaveBeenCalledTimes(4);
    const [head, claims, sig] = jwt4.split(".");
    expect(verify("sha256", Buffer.from(head + "." + claims), { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(sig!, "base64url"))).toBe(true);
  });

  it("does not reuse an old JWT when the .p8 private key changes under the same teamId and keyId", async () => {
    const first = runtimeCredentials();
    const secondKeys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const secondEnv = {
      ...first.env,
      APNS_PRIVATE_KEY_P8: secondKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    };
    const fp1 = await computeApnsKeyFingerprint(first.env.APNS_PRIVATE_KEY_P8);
    const fp2 = await computeApnsKeyFingerprint(secondEnv.APNS_PRIVATE_KEY_P8);
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(fp2).toMatch(/^[0-9a-f]{16}$/);
    expect(fp2).not.toBe(fp1);

    const ns1 = new TestDurableNamespace(first.env);
    const ns2 = new TestDurableNamespace(secondEnv);
    const capturedAuth: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedAuth.push(headers.get("authorization") ?? "");
      return Response.json({}, { status: 200 });
    });
    onTestFinished(() => { fetchSpy.mockRestore(); });

    const { relayToken, headers } = await issueWorkerGrant(
      req => workerDefault.fetch(req, { ...first.env, ATTEST_STATE: ns1 }),
      first.env.RELAY_REGISTER_SECRET,
    );
    const r1 = await workerDefault.fetch(pushRequest(relayToken, headers), { ...first.env, ATTEST_STATE: ns1 });
    expect(r1.status).toBe(200);
    const r2 = await workerDefault.fetch(pushRequest(relayToken, headers), { ...secondEnv, ATTEST_STATE: ns2 });
    expect(r2.status).toBe(200);

    expect(capturedAuth).toHaveLength(2);
    const jwt1 = capturedAuth[0]!.replace(/^bearer /, "");
    const jwt2 = capturedAuth[1]!.replace(/^bearer /, "");
    expect(jwt2).not.toBe(jwt1);
    expect(ns1.visits).toContain(apnsJwtShardName(first.env.APPLE_TEAM_ID, first.env.APNS_KEY_ID, fp1));
    expect(ns2.visits).toContain(apnsJwtShardName(secondEnv.APPLE_TEAM_ID, secondEnv.APNS_KEY_ID, fp2));
    const [h2, c2, s2] = jwt2.split(".");
    expect(verify("sha256", Buffer.from(h2 + "." + c2), { key: secondKeys.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(s2!, "base64url"))).toBe(true);
    expect(verify("sha256", Buffer.from(h2 + "." + c2), { key: first.publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(s2!, "base64url"))).toBe(false);
  });

  it("never shares in-flight DO fetch Promises across requests and preserves SealKeyRing and circuitUntil across distinct env objects", async () => {
    const { env } = runtimeCredentials();
    const nsGood = new TestDurableNamespace(env);
    const blockedGate = Promise.withResolvers<Response>();
    const blockedStarted = Promise.withResolvers<void>();
    const nsBlocked: CfDurableObjectNamespace = {
      idFromName: name => nsGood.idFromName(name),
      get(id) {
        const shard = String(id);
        if (shard.startsWith("apns-jwt:")) {
          return {
            fetch() {
              blockedStarted.resolve();
              return blockedGate.promise;
            },
          };
        }
        return nsGood.get(id);
      },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status: 200 }));
    onTestFinished(() => {
      blockedGate.resolve(new Response(null, { status: 500 }));
      fetchSpy.mockRestore();
    });

    const { relayToken, headers } = await issueWorkerGrant(
      req => workerDefault.fetch(req, { ...env, ATTEST_STATE: nsGood }),
      env.RELAY_REGISTER_SECRET,
    );

    // Request A stalls inside its own DO stub.fetch(); concurrent Request B must use its own env.ATTEST_STATE
    // and succeed immediately without awaiting Request A's in-flight Promise.
    const reqA = workerDefault.fetch(pushRequest(relayToken, headers), { ...env, ATTEST_STATE: nsBlocked });
    await blockedStarted.promise;
    const reqB = await workerDefault.fetch(pushRequest(relayToken, headers), { ...env, ATTEST_STATE: nsGood });
    expect(reqB.status).toBe(200);
    blockedGate.resolve(new Response(null, { status: 503 }));
    expect((await reqA).status).toBe(500);

    // Trigger InvalidProviderToken using a new env wrapper; verify circuitUntil and SealKeyRing persist across a fresh env object.
    const fp = await computeApnsKeyFingerprint(env.APNS_PRIVATE_KEY_P8);
    const jwtShard = apnsJwtShardName(env.APPLE_TEAM_ID, env.APNS_KEY_ID, fp);
    fetchSpy.mockResolvedValueOnce(Response.json({ reason: "InvalidProviderToken" }, { status: 403 }));
    const rejected = await workerDefault.fetch(pushRequest(relayToken, headers), { ...env, ATTEST_STATE: nsGood });
    expect(rejected.status).toBe(403);
    // Awaited invalidate cleared the cached JWT inside the DO storage.
    expect(nsGood.shards.get(jwtShard)?.entries.has("apnsJwt")).toBe(false);

    const importKeySpy = vi.spyOn(crypto.subtle, "importKey");
    onTestFinished(() => { importKeySpy.mockRestore(); });
    // Distinct env wrapper object with identical config values must reuse cached SealKeyRing & open circuit breaker.
    const circuitBlocked = await workerDefault.fetch(pushRequest(relayToken, headers), { ...env, ATTEST_STATE: nsGood });
    expect(circuitBlocked.status).toBe(503);
    expect(await circuitBlocked.json()).toMatchObject({ ok: false, code: "apns_circuit_open" });
    expect(importKeySpy).not.toHaveBeenCalled();
  });
});
