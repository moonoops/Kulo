import { generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCloudflareWorkerHandler } from "../src/adapters/cloudflare-worker.js";
import { NodeApnsTransport } from "../src/adapters/node-apns.js";
import { createConfiguredNodePushRelayServer, createNodePushRelayServer, loadNodeRelayConfigFromEnv } from "../src/adapters/node-server.js";
import { NodeSqliteRelayStateStore } from "../src/adapters/node-sqlite-store.js";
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
  it("registers through one handler instance and pushes through another without reading an attestation record", async () => {
    const namespace = new TestDurableNamespace();
    const { env } = runtimeCredentials();
    const settings = { ...env, ATTEST_STATE: namespace };
    const send = vi.fn(async () => ({ ok: true, status: 200 }));
    const register = await createCloudflareWorkerHandler(settings, { send });
    const push = await createCloudflareWorkerHandler(settings, { send });
    const origin = "https://relay.test";
    const headers = { "content-type": "application/json", "cf-connecting-ip": "192.0.2.5",
      "X-Kulo-Relay-Register-Secret": env.RELAY_REGISTER_SECRET };
    const challengeReply = await register(new Request(origin + "/v1/challenge", { headers }));
    const { challenge } = await challengeReply.json() as { challenge: string };
    expect(typeof challenge).toBe("string");
    const registration = { kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app",
      apnsToken: randomBytes(32).toString("hex"), keyId: randomBytes(32).toString("base64"), challenge, attestationObject: "AA" };
    const grant = await register(new Request(origin + "/v1/register/attest", { method: "POST", headers, body: JSON.stringify(registration) }));
    expect(grant.status).toBe(200);
    const parsed = validatePushRelayAttestResponse(await grant.json());
    if (!parsed.ok) throw new Error("Worker returned an invalid relay grant");
    const { relayToken } = parsed.value;
    expect(namespace.visits).toContain("challenge:" + challenge);
    expect(namespace.visits).toContain("key:" + registration.keyId);
    namespace.visits.length = 0;
    const result = await push(new Request(origin + "/v1/push", { method: "POST", headers, body: JSON.stringify({
      relayToken, pushType: "e2ee_background", collapseIdHash: "hub.h." + "2".repeat(48), notificationId: randomUUID(),
    }) }));
    expect(await result.json()).toEqual({ ok: true, status: 200 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(namespace.visits.some(shard => shard.startsWith("key:") || shard.startsWith("challenge:"))).toBe(false);
  });
});
