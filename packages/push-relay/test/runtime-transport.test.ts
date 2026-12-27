// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2, { type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import tls from "node:tls";
import { Worker } from "node:worker_threads";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestDurableNamespace } from "@kulo/edge-core/test-fixtures";
import workerDefault, { APNS_SHARED_JWT_REFRESH_MARGIN_MS, APNS_SHARED_JWT_TTL_MS, apnsJwtShardName,
  AttestKeyDurableObject, CloudflareApnsTransport, CloudflareRelayStateStore,
  createCloudflareApnsJwtProvider, createCloudflareWorkerHandler, REVOCATION_CACHE_TTL_MS,
  revocationShardName, type CfDurableObjectNamespace,
} from "../src/adapters/cloudflare-worker.js";
import { NodeApnsTransport } from "../src/adapters/node-apns.js";
import { createConfiguredNodePushRelayServer, createNodePushRelayServer, loadNodeRelayConfigFromEnv,
} from "../src/adapters/node-server.js";
import { NodeSqliteRelayStateStore } from "../src/adapters/node-sqlite-store.js";
import { computeApnsKeyFingerprint, createConfiguredRelayHandler, InMemoryRelayStateStore,
  validatePushRelayAttestResponse, type AssertionCounterUpdate, type AttestKeyRecord,
  type RelayAttestStateStore, type RelayEnvironment, } from "../src/index.js";
import { createLocalTlsIdentity, NativeTestNetwork } from "./native-network.js";

const NOW = 1_800_000_000_000;
const REC: AttestKeyRecord = {
  keyId: Buffer.alloc(32, 41).toString("base64"), spkiB64Url: Buffer.alloc(91, 43).toString("base64url"),
  rpIdHashHex: "a3".repeat(32), env: "production", platform: "watchos", bundleId: "io.kulo.app.watchkitapp",
  lastSignCount: 0, grantGeneration: 1, aaguid: "appattest",
};
const COUNTER: AssertionCounterUpdate = { keyId: REC.keyId, nextSignCount: 17, expectedRpIdHash: REC.rpIdHashHex,
  expectedEnv: REC.env, expectedBundleId: REC.bundleId, expectedPlatform: REC.platform, now: NOW,
};

const makeNamespace = (env?: RelayEnvironment) => createTestDurableNamespace(ctx => new AttestKeyDurableObject(ctx, env));

function dbFixture() {
  const dir = mkdtempSync(join(tmpdir(), "relay-sqlite-")), path = join(dir, "state.sqlite");
  const open = new Set<NodeSqliteRelayStateStore>();
  const connect = () => {
    const s = new NodeSqliteRelayStateStore(path);
    open.add(s);
    return s; };
  const disconnect = (s: NodeSqliteRelayStateStore) => {
    if (open.delete(s)) s.close(); };
  onTestFinished(() => {
    for (const s of open) disconnect(s);
    rmSync(dir, { recursive: true, force: true }); });
  return { path, connect, disconnect };
}

function runtimeCreds() {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { publicKey: keys.publicKey, env: { APPLE_TEAM_ID: "TEAM123456", APNS_KEY_ID: "TEST123456",
      APNS_PRIVATE_KEY_P8: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      RELAY_SEAL_KEYS: "current:" + randomBytes(32).toString("base64url"),
      RELAY_REGISTER_SECRET: randomBytes(32).toString("hex"), ATTEST_MODE: "secret", ALLOW_SANDBOX_ATTEST: "true", },
  };
}

function exchange(netw: NativeTestNetwork, port: number, path: string,
  opts: { chunks?: string[]; leaveBodyOpen?: boolean; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: opts.chunks ? "POST" : "GET",
      headers: { "content-type": "application/json", connection: "close", ...opts.headers },
      createConnection: () => netw.dial("127.0.0.1", port), signal: AbortSignal.timeout(5000), }, res => {
      const chunks: Buffer[] = [];
      res.on("error", reject).on("data", c => chunks.push(c)).once("end", () => {
        try {
          resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch (e) {
          reject(e); }
        if (opts.leaveBodyOpen) req.destroy();
      });
    });
    req.on("error", reject);
    for (const c of opts.chunks ?? []) req.write(c);
    if (!opts.leaveBodyOpen) req.end();
  });
}

describe.each(["SQLite", "Durable Object", "memory"] as const)("%s relay state parity", adapter => {
  const makePair = (): [RelayAttestStateStore, RelayAttestStateStore] => {
    if (adapter === "SQLite") {
      const { connect } = dbFixture();
      return [connect(), connect()]; }
    if (adapter === "Durable Object") {
      const ns = makeNamespace();
      return [new CloudflareRelayStateStore(ns), new CloudflareRelayStateStore(ns)]; }
    const mem = new InMemoryRelayStateStore();
      return [mem, mem];
  };

  it("enforces challenge single-use, attestation scope/counter monotonicity, fixed rate windows, and longest revocation",
    async () => {
    const [a, b] = makePair();
    expect(await a.consumeChallenge("absent", NOW)).toBe(false);
    await a.issueChallenge({ challenge: "fresh", now: NOW, expiresAt: NOW + 200 });
    expect((await Promise.all([a, b].map(s => s.consumeChallenge("fresh", NOW + 199)))).sort()).toEqual([false, true]);
    await expect(b.issueChallenge({ challenge: "fresh", now: NOW + 199, expiresAt: NOW + 500 })).rejects.toThrow();
    await b.issueChallenge({ challenge: "exp", now: NOW, expiresAt: NOW + 200 });
    expect(await a.consumeChallenge("exp", NOW + 200)).toBe(false);

    expect(await a.advanceAssertionCounter(COUNTER)).toEqual({ ok: false, code: "unknown_key" });
    const saved = await Promise.all([a.saveAttestRecord(REC), b.saveAttestRecord(REC)]);
    expect(saved.filter(r => r.ok)).toHaveLength(1);
    expect(await b.saveAttestRecord({ ...REC, spkiB64Url: "diff" })).toEqual({ ok: false, code: "key_already_attested" });
    for (const patch of [{ expectedRpIdHash: "b7".repeat(32) }, { expectedEnv: "sandbox" as const },
      { expectedBundleId: "io.kulo.app" }, { expectedPlatform: "ios" as const }]) {
      expect(await a.advanceAssertionCounter({ ...COUNTER, ...patch })).toEqual({ ok: false, code: "key_scope_mismatch" });
    }
    const adv = await Promise.all([a.advanceAssertionCounter(COUNTER), b.advanceAssertionCounter(COUNTER)]);
    expect(adv).toContainEqual({ ok: true, grantGeneration: 2 });
    expect(adv).toContainEqual({ ok: false, code: "stale_assertion_counter" });
    for (const c of [0, 16, 17, 0x1_0000_0000]) expect(await b.advanceAssertionCounter({ ...COUNTER, nextSignCount: c })).toMatchObject({ ok: false });
    expect(await b.advanceAssertionCounter({ ...COUNTER, nextSignCount: 18 })).toEqual({ ok: true, grantGeneration: 3 });

    const rls = await Promise.all([a, b, a].map(s => s.checkRateLimit("a", 2, 50, NOW)));
    expect(rls.filter(r => r.allowed).map(r => r.remaining).sort()).toEqual([0, 1]);
    expect(await a.checkRateLimit("a", 2, 50, NOW + 49)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 1 });
    expect(await b.checkRateLimit("a", 2, 50, NOW + 50)).toEqual({ allowed: true, remaining: 1 });
    await a.revokeGrant("d.7", NOW + 250, NOW);
      await b.revokeGrant("d.7", NOW + 1, NOW);
    expect([await a.isGrantRevoked("d.7", NOW + 249), await b.isGrantRevoked("d.7", NOW + 250)]).toEqual([true, false]);
  });
});

describe("SQLite deployment, bounded memory, and DO alarm expiry", () => {
  it("rolls back failed updates, configures WAL/NORMAL/busy_timeout, persists across restart, and serializes native worker threads",
    async () => {
    const f = dbFixture();
    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec");
    let store!: NodeSqliteRelayStateStore;
    try {
      store = f.connect();
      const db = execSpy.mock.contexts[0] as DatabaseSync;
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      expect(db.prepare("PRAGMA synchronous").get()).toMatchObject({ synchronous: 1 });
      expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 });
    } finally { execSpy.mockRestore(); }
    await store.saveAttestRecord(REC);
    const admin = new DatabaseSync(f.path);
    try {
      admin.exec("CREATE TRIGGER test_abort BEFORE UPDATE ON attest_keys BEGIN SELECT RAISE(ABORT,'injected'); END");
      await expect(store.advanceAssertionCounter(COUNTER)).rejects.toThrow("injected");
      admin.exec("DROP TRIGGER test_abort");
    } finally { admin.close(); }
    await store.advanceAssertionCounter(COUNTER);
    await store.issueChallenge({ challenge: "used", expiresAt: NOW + 100, now: NOW });
    await store.issueChallenge({ challenge: "open", expiresAt: NOW + 100, now: NOW });
    await store.consumeChallenge("used", NOW);
    await store.checkRateLimit("cli", 1, 100, NOW);
    await store.revokeGrant("d.1", NOW + 100, NOW);
    f.disconnect(store);
    const reopened = f.connect();
    expect([await reopened.consumeChallenge("used", NOW + 1), await reopened.consumeChallenge("open", NOW + 1),
      await reopened.isGrantRevoked("d.1", NOW + 1)]).toEqual([false, true, true]);
    expect(await reopened.getAttestRecord(REC.keyId)).toEqual({ ...REC, lastSignCount: 17, grantGeneration: 2 });

    // Competing native worker threads against same SQLite file
    const wf = dbFixture(), ws = wf.connect();
    await ws.issueChallenge({ challenge: "conc", expiresAt: NOW + 100, now: NOW });
    await ws.saveAttestRecord(REC);
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const src = `
      const { parentPort, workerData: d } = require("node:worker_threads");
      const { tsImport } = require("tsx/esm/api");
      (async () => {
        const { NodeSqliteRelayStateStore } = await tsImport(d.entry, d.base);
        const s = new NodeSqliteRelayStateStore(d.path);
        try {
          parentPort.postMessage("ready");
          Atomics.wait(d.gate, 0, 0, 10_000);
          parentPort.postMessage({ c: await s.consumeChallenge("conc", d.now),
            s: await s.saveAttestRecord(d.nk),
            a: await s.advanceAssertionCounter(d.counter) });
        } finally { s.close(); }
      })();
    `;
    const wd = { entry: new URL("../src/adapters/node-sqlite-store.ts", import.meta.url).href, base: import.meta.url,
      gate, path: wf.path, nk: { ...REC, keyId: Buffer.alloc(32, 77).toString("base64") }, counter: COUNTER, now: NOW };
    const workers = [0, 1].map(() => new Worker(src, { eval: true, workerData: wd }));
    try {
      expect(await Promise.all(workers.map(w => once(w, "message")))).toEqual([["ready"], ["ready"]]);
      const p = workers.map(w => once(w, "message").then(([r]) => r));
      Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
      const rows = await Promise.all(p);
      expect([rows.filter(r => r.c).length, rows.filter(r => r.s.ok).length, rows.filter(r => r.a.ok).length]).toEqual([1, 1, 1]);
    } finally { await Promise.all(workers.map(w => w.terminate())); }
  });

  it("enforces bounded memory capacity and reschedules/cleans DO alarms", async () => {
    const mem = new InMemoryRelayStateStore(1);
    await mem.issueChallenge({ challenge: "A", now: NOW, expiresAt: NOW + 20 });
    await expect(mem.issueChallenge({ challenge: "B", now: NOW, expiresAt: NOW + 20 })).rejects.toThrow();
    await mem.issueChallenge({ challenge: "B", now: NOW + 20, expiresAt: NOW + 40 });
    await mem.saveAttestRecord(REC);
    await expect(mem.saveAttestRecord({ ...REC, keyId: "other" })).rejects.toThrow();
    await mem.revokeGrant("a.1", NOW + 20, NOW);
    await expect(mem.revokeGrant("b.1", NOW + 10, NOW)).rejects.toThrow();
    await mem.revokeGrant("b.1", NOW + 40, NOW + 20);
    expect((await mem.checkRateLimit("A", 1, 20, NOW)).allowed).toBe(true);
    expect((await mem.checkRateLimit("B", 1, 20, NOW + 1)).allowed).toBe(false);
    expect((await mem.checkRateLimit("B", 1, 20, NOW + 20)).allowed).toBe(true);

    const ns = makeNamespace(), store = new CloudflareRelayStateStore(ns, { revocationCacheTtlMs: 0 });
    await store.revokeGrant("d.1", NOW + 20, NOW);
    await store.revokeGrant("d.1", NOW + 50, NOW + 5);
    const storage = ns.shards.get(revocationShardName("d.1"))!, actor = new AttestKeyDurableObject({ storage, blockConcurrencyWhile: op => op() });
    const spy = vi.spyOn(Date, "now").mockReturnValue(NOW + 20);
    try {
      await actor.alarm();
      expect([storage.alarmAt, await store.isGrantRevoked("d.1", NOW + 49)]).toEqual([NOW + 50, true]);
      spy.mockReturnValue(NOW + 50);
      await actor.alarm();
      expect([storage.alarmAt, storage.entries.size]).toEqual([null, 0]);
    } finally { spy.mockRestore(); }
  });

  it("achieves zero DO visits on warm /v1/push hot path with edge rate limiters and 60s sharded revocation cache", async () => {
    const { env } = runtimeCreds(), ns = makeNamespace(env);
    let clock = 1_820_000_000_000;
    const rlCalls: { name: string; key: string }[] = [];
    let allowDevice = true;
    const mkRl = (name: string) => ({
      limit: async ({ key }: { key: string }) => {
        rlCalls.push({ name, key });
        return { success: name === "device" ? allowDevice : true };
      },
    });
    const send = vi.fn(async () => ({ ok: true, status: 200 }));
    const cfEnv = {
      ...env, ATTEST_STATE: ns,
      RL_PUSH_DEVICE: mkRl("device"), RL_PUSH_IP: mkRl("ip"), RL_AUTH_IP: mkRl("auth"),
    };
    const [isoA, isoB] = await Promise.all([
      createCloudflareWorkerHandler(cfEnv, { send }, { now: () => clock }),
      createCloudflareWorkerHandler(cfEnv, { send }, { now: () => clock }),
    ]);
    const headers = { "content-type": "application/json", "cf-connecting-ip": "192.0.2.9",
      "X-Kulo-Relay-Register-Secret": env.RELAY_REGISTER_SECRET };
    const { challenge } = await (await isoA(new Request("https://relay.test/v1/challenge", { headers }))).json() as { challenge: string };
    const reg = await isoA(new Request("https://relay.test/v1/register/attest", {
      method: "POST", headers, body: JSON.stringify({ kind: "device", env: "production", platform: "ios",
        bundleId: "io.kulo.app", apnsToken: randomBytes(32).toString("hex"), keyId: randomBytes(32).toString("base64"), challenge, attestationObject: "AA" }),
    }));
    const parsed = validatePushRelayAttestResponse(await reg.json());
    if (!parsed.ok) throw new Error("bad grant");
    const pushReq = () => new Request("https://relay.test/v1/push", {
      method: "POST", headers, body: JSON.stringify({ relayToken: parsed.value.relayToken, pushType: "e2ee_background",
        collapseIdHash: "hub.h." + "4".repeat(48), notificationId: randomUUID() }),
    });

    // Warm push populates L1 revocation shard + L1 APNs JWT; zero rate:* DO shards created.
    expect((await isoA(pushReq())).status).toBe(200);
    expect([...ns.shards.keys()].filter(k => k.startsWith("rate:"))).toEqual([]);

    // Second push within 60s hits ZERO Durable Objects (0 DO RPC, 0 SQLite writes).
    ns.visits.length = 0;
    expect((await isoA(pushReq())).status).toBe(200);
    expect(ns.visits).toEqual([]);

    // Edge rate limit rejection returns 429 with zero DO visits.
    allowDevice = false;
    ns.visits.length = 0;
    const limited = await isoA(pushReq());
    expect([limited.status, ns.visits]).toEqual([429, []]);
    allowDevice = true;

    // Revoke immediately blocks on same isolate with zero DO visits on subsequent push, and propagates to isoB after TTL.
    expect((await isoA(new Request("https://relay.test/v1/revoke", {
      method: "POST", headers, body: JSON.stringify({ relayToken: parsed.value.relayToken }),
    }))).status).toBe(200);
    ns.visits.length = 0;
    expect([(await isoA(pushReq())).status, ns.visits]).toEqual([401, []]);
    clock += REVOCATION_CACHE_TTL_MS + 1;
    expect((await isoB(pushReq())).status).toBe(401);
  });
});

describe("Node HTTP service & Cloudflare Worker DO JWT caching", () => {
  it("loads inline/file .p8 precedence, rejects chunked >6KiB 413, respects trustProxy, and runs full HTTP/2+SQLite flow",
    async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-node-")), netw = new NativeTestNetwork();
    const store = new NodeSqliteRelayStateStore(join(dir, "flow.sqlite"));
    let transport: NodeApnsTransport | undefined;
    try {
      const first = runtimeCreds(), second = runtimeCreds(), keyPath = join(dir, "k.p8");
      writeFileSync(keyPath, second.env.APNS_PRIVATE_KEY_P8, { mode: 0o600 });
      const { APNS_PRIVATE_KEY_P8, ...rest } = first.env;
      expect(loadNodeRelayConfigFromEnv({ ...rest, APNS_PRIVATE_KEY_PATH: keyPath }).relayEnv.APNS_PRIVATE_KEY_P8).toBe(second.env.APNS_PRIVATE_KEY_P8);
      expect(loadNodeRelayConfigFromEnv({ ...rest, APNS_PRIVATE_KEY_P8, APNS_PRIVATE_KEY_PATH: keyPath }).relayEnv.APNS_PRIVATE_KEY_P8).toBe(first.env.APNS_PRIVATE_KEY_P8);

      // Chunked >6KiB 413 + /healthz + trustProxy
      const srv = await createConfiguredNodePushRelayServer(loadNodeRelayConfigFromEnv({ ...first.env,
        RELAY_SQLITE_PATH: join(dir, "sz.sqlite") }));
      const p1 = await netw.listen(srv);
      expect((await exchange(netw, p1, "/v1/push", { chunks: [" ".repeat(6144), "x"], leaveBodyOpen: true })).status).toBe(413);
      expect(await exchange(netw, p1, "/healthz")).toEqual({ status: 200, body: { ok: true, attestMode: "secret", ready: true } });
      for (const trustProxy of [false, true]) {
        const tp = await netw.listen(createNodePushRelayServer({ trustProxy,
          handler: (_r, ctx) => Response.json({ client: ctx.clientKey }) }));
        expect((await exchange(netw, tp, "/healthz", { headers: { "x-forwarded-for": "198.51.100.1, 192.0.2.47" } })).body.client)
          .toBe(trustProxy ? "192.0.2.47" : "127.0.0.1");
      }

      // End-to-end HTTP/2 + SQLite + ES256 JWT + revocation
      const tlsId = createLocalTlsIdentity(), apns = http2.createSecureServer(tlsId);
      const receipts: { headers: IncomingHttpHeaders; body: string }[] = [];
      apns.on("stream", (st, headers) => {
        const ch: Buffer[] = [];
        st.on("data", c => ch.push(Buffer.from(c))).once("end", () => {
          receipts.push({ headers, body: Buffer.concat(ch).toString() });
          st.respond({ ":status": 200, "apns-id": "9952cbe9-db82-4413-bb42-815df35ce865" });
            st.end();
        });
      });
      transport = new NodeApnsTransport({ endpoints: { sandbox: "https://127.0.0.1:" + await netw.listen(apns) },
        proxyUrl: null, tlsOptions: { ca: tlsId.cert }, dialTcp: netw.dial });
      const port = await netw.listen(createNodePushRelayServer({ handler: await createConfiguredRelayHandler(first.env, store, transport) }));
      const post = (p: string, b: object, h?: Record<string, string>) =>
        exchange(netw, port, p, { headers: h, chunks: [JSON.stringify(b)] });
      const ch = async () => (await exchange(netw, port, "/v1/challenge")).body.challenge;
      const reg = { keyId: randomBytes(32).toString("base64"), kind: "device", env: "sandbox", platform: "watchos",
        bundleId: "io.kulo.app.watchkitapp", apnsToken: randomBytes(32).toString("hex") };
      const hdr = { "X-Kulo-Relay-Register-Secret": first.env.RELAY_REGISTER_SECRET };
      expect((await post("/v1/register/attest", { ...reg, challenge: await ch(), attestationObject: "AA" })).status).toBe(401);
      expect((await post("/v1/register/attest", { ...reg, challenge: await ch(), attestationObject: "AA" }, hdr)).body.grantGeneration).toBe(1);
      const ren = await post("/v1/register/assert", { ...reg, challenge: await ch(), assertion: "AA" }, hdr);
      const pushBody = { pushType: "e2ee_background", relayToken: ren.body.relayToken,
        collapseIdHash: "hub.h." + "0".repeat(48), notificationId: randomUUID() };
      const spy = vi.spyOn(store, "getAttestRecord");
      expect((await post("/v1/push", pushBody)).status).toBe(200);
      expect(spy).not.toHaveBeenCalled();
      const [h, c, s] = (receipts[0]!.headers.authorization ?? "").slice(7).split(".");
      expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: first.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url"))).toBe(true);
      expect((await post("/v1/revoke", { relayToken: ren.body.relayToken })).status).toBe(200);
      expect((await post("/v1/push", pushBody)).status).toBe(401);
    } finally { transport?.close();
      await netw.close();
      store.close();
      rmSync(dir, { recursive: true, force: true }); }
  });

  it("shares singleton DO JWT across isolates with L1 cache, eviction restore, key rotation, and zero shared in-flight promises",
    async () => {
    const { env, publicKey } = runtimeCreds(), ns = makeNamespace(env), settings = { ...env, ATTEST_STATE: ns };
    const fp = await computeApnsKeyFingerprint(env.APNS_PRIVATE_KEY_P8), jwtShard = apnsJwtShardName(env.APPLE_TEAM_ID,
      env.APNS_KEY_ID, fp);
    let clock = 1_820_000_000_000;
    const signSpy = vi.spyOn(crypto.subtle, "sign");
    onTestFinished(() => signSpy.mockRestore());
    const sent: string[] = [], send = vi.fn(async (i: { jwt: string }) => {
      sent.push(i.jwt);
      return { ok: true, status: 200 }; });
    const [isoA, isoB,
      isoC] = await Promise.all([0, 1, 2].map(() => createCloudflareWorkerHandler(settings, { send }, { now: () => clock })));

    const headers = { "content-type": "application/json", "cf-connecting-ip": "192.0.2.5",
      "X-Kulo-Relay-Register-Secret": env.RELAY_REGISTER_SECRET };
    const { challenge } = await (await isoA!(new Request("https://relay.test/v1/challenge",
      { headers }))).json() as { challenge: string };
    const g = await isoA!(new Request("https://relay.test/v1/register/attest", {
      method: "POST", headers, body: JSON.stringify({ kind: "device", env: "production", platform: "ios",
        bundleId: "io.kulo.app", apnsToken: randomBytes(32).toString("hex"), keyId: randomBytes(32).toString("base64"), challenge, attestationObject: "AA" }),
    }));
    const parsed = validatePushRelayAttestResponse(await g.json());
      if (!parsed.ok) throw new Error("bad grant");
    const relayToken = parsed.value.relayToken;
    const pushReq = () => new Request("https://relay.test/v1/push", {
      method: "POST", headers, body: JSON.stringify({ relayToken, pushType: "e2ee_background",
        collapseIdHash: "hub.h." + "2".repeat(48), notificationId: randomUUID() }),
    });

    ns.visits.length = 0;
    await Promise.all([isoA!(pushReq()), isoB!(pushReq())]);
    expect([sent[0] === sent[1], signSpy.mock.calls.length, ns.shards.get(jwtShard)?.transactions]).toEqual([true, 1, 0]);
    expect(ns.rpcBodies.every(r => !r.body.includes("PRIVATE KEY"))).toBe(true);
    const jwt1 = sent[0]!;

    clock += APNS_SHARED_JWT_TTL_MS - APNS_SHARED_JWT_REFRESH_MARGIN_MS - 1;
    ns.visits.length = 0;
    expect((await isoA!(pushReq())).status).toBe(200);
    expect([ns.visits.filter(s => s === jwtShard).length, sent.at(-1)]).toEqual([0, jwt1]);

    ns.evictActor(jwtShard);
    expect((await isoC!(pushReq())).status).toBe(200);
    expect([sent.at(-1), signSpy.mock.calls.length]).toEqual([jwt1, 1]);

    clock += 1;
    await isoA!(pushReq());
    const jwt2 = sent.at(-1)!;
      expect([jwt2 !== jwt1, signSpy.mock.calls.length]).toEqual([true, 2]);

    send.mockImplementationOnce(async (i: { jwt: string }) => {
      sent.push(i.jwt);
      clock += 2000;
      return { ok: false, status: 403, reason: "ExpiredProviderToken" }; });
    expect((await isoA!(pushReq())).status).toBe(200);
    const jwt3 = sent.at(-1)!;
      expect([jwt3 !== jwt2, signSpy.mock.calls.length]).toEqual([true, 3]);

    const direct = createCloudflareApnsJwtProvider({ objects: ns, teamId: env.APPLE_TEAM_ID, keyId: env.APNS_KEY_ID, keyFingerprint: fp });
    expect(await direct.refreshToken(clock + 1000, jwt2)).toBe(jwt3);
    const jwt4 = await direct.refreshToken(clock + 2000, jwt3);
    expect(jwt4).not.toBe(jwt3);
    const [h, c, s] = jwt4.split(".");
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url"))).toBe(true);

    // Key rotation + non-shared in-flight DO promises + persistent SealKeyRing & circuitUntil on workerDefault
    const key2 = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const env2 = { ...env, APNS_PRIVATE_KEY_P8: key2.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
    const ns2 = makeNamespace(env2), captured: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      captured.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({}, { status: 200 }); });
    onTestFinished(() => fetchSpy.mockRestore());
    const gate = Promise.withResolvers<Response>(), started = Promise.withResolvers<void>();
    const nsBlocked: CfDurableObjectNamespace = { idFromName: n => ns.idFromName(n),
      get: id => String(id).startsWith("apns-jwt:") ? { fetch: () => { started.resolve();
        return gate.promise; } } : ns.get(id),
    };
    onTestFinished(() => gate.resolve(new Response(null, { status: 500 })));
    const reqA = workerDefault.fetch(pushReq(), { ...env, ATTEST_STATE: nsBlocked });
    await started.promise;
    expect((await workerDefault.fetch(pushReq(), { ...env, ATTEST_STATE: ns })).status).toBe(200);
    gate.resolve(new Response(null, { status: 503 }));
    expect((await reqA).status).toBe(500);

    expect((await workerDefault.fetch(pushReq(), { ...env2, ATTEST_STATE: ns2 })).status).toBe(200);
    const rotJwt = captured.at(-1)!.replace(/^bearer /, "");
    const [rh, rc, rs] = rotJwt.split(".");
    expect(verify("sha256", Buffer.from(`${rh}.${rc}`), { key: key2.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(rs!, "base64url"))).toBe(true);

    fetchSpy.mockResolvedValueOnce(Response.json({ reason: "InvalidProviderToken" }, { status: 403 }));
    expect((await workerDefault.fetch(pushReq(), { ...env, ATTEST_STATE: ns })).status).toBe(403);
    expect(ns.shards.get(jwtShard)?.entries.has("apnsJwt")).toBe(false);
    const impSpy = vi.spyOn(crypto.subtle, "importKey");
      onTestFinished(() => impSpy.mockRestore());
    const cb = await workerDefault.fetch(pushReq(), { ...env, ATTEST_STATE: ns });
    expect([cb.status, await cb.json(), impSpy.mock.calls.length]).toEqual([503,
      expect.objectContaining({ code: "apns_circuit_open" }), 0]);
  });
});

describe("Node HTTP/2 APNs transport & Cloudflare fetch transport", () => {
  const token = "c9".repeat(32), id = "ad75e39e-0166-4f85-9ef6-77fd42ce38ef", collapse = "hub.h." + "9".repeat(48), ts = 1_751_234_567_891;
  const delivery = { env: "sandbox" as const, apnsToken: token, jwt: "fixture.provider.authentication",
    headers: { "apns-topic": "io.kulo.app", "apns-push-type": "background", "apns-priority": "5",
      "apns-expiration": "0", "apns-collapse-id": collapse, "apns-id": id },
    payload: { aps: { "content-available": 1 }, kulo: { v: 2, id, cid: collapse } }, };
  const reply = (st: ServerHttp2Stream, status = 200, data?: object) => {
    st.respond({ ":status": status, "apns-id": id });
    st.end(data && JSON.stringify(data)); };
  const isClientTls = (s: unknown): s is tls.TLSSocket => s instanceof tls.TLSSocket && s.authorized;

  let network: NativeTestNetwork, identity: ReturnType<typeof createLocalTlsIdentity>, untrusted: ReturnType<typeof createLocalTlsIdentity>, clients: NodeApnsTransport[];
  beforeAll(() => {
    identity = createLocalTlsIdentity();
    untrusted = createLocalTlsIdentity(); });
  beforeEach(() => {
    network = new NativeTestNetwork();
    clients = []; });
  afterEach(async () => {
    for (const c of clients) c.close();
    await network.close(); });

  async function upstream(onReq: (s: ServerHttp2Stream, i: number) => void = s => reply(s), keys = identity) {
    const srv = http2.createSecureServer(keys), sessions: http2.ServerHttp2Session[] = [];
    const requests: { headers: IncomingHttpHeaders; body: string; stream: ServerHttp2Stream }[] = [];
    srv.on("session", s => sessions.push(s));
    srv.on("stream", (st, headers) => {
      const ch: Buffer[] = [];
      st.on("data", c => ch.push(Buffer.from(c))).on("end", () => {
        requests.push({ headers, body: Buffer.concat(ch).toString(), stream: st });
        onReq(st, requests.length); });
    });
    const port = await network.listen(srv);
    return { sessions, requests, port, url: "https://127.0.0.1:" + port };
  }
  async function tunnelProxy(scheme: string, upPort: number) {
    const proxy = scheme === "http" ? http.createServer() : https.createServer(identity);
    const connects: { url?: string; headers: http.IncomingHttpHeaders; cleartext: number }[] = [];
    proxy.on("connect", (req, cli, head) => {
      connects.push({ url: req.url, headers: req.headers, cleartext: head.length });
      const rem = network.dial("127.0.0.1", upPort);
      rem.once("error", () => cli.destroy());
        cli.once("error", () => rem.destroy());
        cli.once("close", () => rem.destroy());
      cli.write("HTTP/1.1 200 Connection established\r\n\r\n");
        if (head.length) rem.write(head);
      cli.pipe(rem).pipe(cli);
    });
    return { port: await network.listen(proxy), connects };
  }
  const sender = (endpoints: string | string[], extra: ConstructorParameters<typeof NodeApnsTransport>[0] = {}) => {
    const c = new NodeApnsTransport({ endpoints: { sandbox: endpoints }, tlsOptions: { ca: identity.cert },
      proxyUrl: null, dialTcp: network.dial, connectTimeoutMs: 3000, requestTimeoutMs: 3000, ...extra });
    clients.push(c);
      return c;
  };

  it("supports port fallback, multiplexing, idle close, stalled 504 destroy, session replacement, and 1-retry cap",
    async () => {
    const peer = await upstream(s => reply(s, 410, { reason: "Unregistered", timestamp: ts }));
    const refused = await network.listen(net.createServer());
      await network.closePort(refused);
    const ports: number[] = [];
    const fb = sender(["https://127.0.0.1:" + refused, peer.url], { dialTcp: (h, p) => {
      ports.push(p);
      return network.dial(h, p); } });
    expect(await fb.send(delivery)).toEqual({ ok: false, status: 410, reason: "Unregistered", apnsId: id, timestamp: ts });
    expect([ports, (peer.sessions[0]!.socket as tls.TLSSocket).alpnProtocol]).toEqual([[refused, peer.port], "h2"]);

    // Mixed-case APNs-* headers are preserved and normalized to lowercase HTTP/2 headers
    const mixedPeer = await upstream();
    const mixedClient = sender(mixedPeer.url);
    expect((await mixedClient.send({
      ...delivery,
      headers: {
        "apns-id": id,
        "APNS-Topic": "io.kulo.app",
        "Apns-Push-Type": "alert",
        "APNS-Expiration": "1700000000",
        "X-Ignored": "drop-me",
      },
    })).ok).toBe(true);
    expect(mixedPeer.requests[0]!.headers).toMatchObject({
      "apns-id": id,
      "apns-topic": "io.kulo.app",
      "apns-push-type": "alert",
      "apns-expiration": "1700000000",
    });
    expect(mixedPeer.requests[0]!.headers["x-ignored"]).toBeUndefined();
    mixedClient.close();

    // Multiplexing + shutdown
    const pend: ServerHttp2Stream[] = [];
    const mp = await upstream((s, i) => {
      if (i > 2) return reply(s);
      pend.push(s);
      if (pend.length === 2) for (const o of pend) reply(o); });
    const mc = sender(mp.url);
    expect((await Promise.all([mc.send(delivery), mc.send(delivery)])).map(r => r.status)).toEqual([200, 200]);
    expect((await mc.send(delivery)).ok).toBe(true);
    expect([mp.sessions.length, new Set(mp.requests.map(r => r.stream.id)).size]).toEqual([1, 3]);
    const closed = once(mp.sessions[0]!, "close", { signal: AbortSignal.timeout(3000) });
    mc.close();
      await closed;
    expect(await mc.send(delivery)).toMatchObject({ ok: false, status: 503, reason: "TransportClosed" });

    // Idle close + stalled 504 destroy
    const ip = await upstream(), ic = sender(ip.url, { idleTimeoutMs: 25 });
    expect((await ic.send(delivery)).ok).toBe(true);
    await once(ip.sessions[0]!, "close", { signal: AbortSignal.timeout(3000) });
    expect((await ic.send(delivery)).ok).toBe(true);
    expect(ip.sessions).toHaveLength(2);

    const arrived = Promise.withResolvers<void>();
    const sp = await upstream((s, i) => i === 1 ? arrived.resolve() : reply(s));
    const sc = sender(sp.url, { requestTimeoutMs: 50 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const p = sc.send(delivery);
        await arrived.promise;
      const scClosed = once(sp.sessions[0]!, "close", { signal: AbortSignal.timeout(3000) });
      await vi.advanceTimersByTimeAsync(50);
      expect(await p).toEqual({ ok: false, status: 504, reason: "ApnsDeliveryUnknown" });
      await scClosed;
      expect((await sc.send(delivery)).ok).toBe(true);
    } finally { vi.useRealTimers(); }

    // Session close replacement & 1-retry cap
    const connectSpy = vi.spyOn(http2, "connect");
      syncBuiltinESMExports();
    onTestFinished(() => {
      connectSpy.mockRestore();
      syncBuiltinESMExports(); });
    for (const { failures, status, delivered } of [{ failures: 0, status: 200, delivered: 1 },
      { failures: 1, status: 200, delivered: 1 }, { failures: 2, status: 502, delivered: 0 }]) {
      const rp = await upstream(), rc = sender(rp.url);
      connectSpy.mockClear();
      expect((await rc.send(delivery)).ok).toBe(true);
      const old = connectSpy.mock.results[0]!.value as http2.ClientHttp2Session;
      if (failures === 0) {
        const p = rc.send(delivery);
        old.close();
        expect((await p).status).toBe(200);
        continue; }
      const proto = Object.getPrototypeOf(old) as http2.ClientHttp2Session, origReq = proto.request;
      const reqSpy = vi.spyOn(proto, "request");
      for (let i = 0; i < failures; i++) reqSpy.mockImplementationOnce(function (this: http2.ClientHttp2Session,
        ...args) {
        this.close();
        return origReq.apply(this, args); });
      try {
        expect((await rc.send({ ...delivery, apnsToken: "d1".repeat(32) })).status).toBe(status);
        expect([reqSpy.mock.calls.length, rp.requests.length]).toEqual([2, 1 + delivered]);
      } finally { reqSpy.mockRestore(); }
    }
  });

  it("enforces TLS trust, ALPN h2 teardown order, lost-receipt safety, CONNECT tunnels, carrier resets, and proxy errors",
    async () => {
    const inv = await upstream(undefined, untrusted), alt = await upstream(), dial = vi.fn(network.dial);
    const badRes = await Promise.all([sender([inv.url, alt.url], { dialTcp: dial }).send(delivery)]);
    expect([badRes[0]!.status, dial.mock.calls.length, alt.requests.length]).toEqual([502, 1, 0]);

    const lost = await upstream((s, i) => i === 1 ? reply(s) : s.close(http2.constants.NGHTTP2_CANCEL));
    const lc = sender([lost.url, alt.url]);
    expect((await lc.send(delivery)).ok).toBe(true);
    expect(await lc.send(delivery)).toEqual({ ok: false, status: 502, reason: "ApnsDeliveryUnknown" });

    // Non-h2 TLS peer + teardown order + late error safety
    const tlsOnly = tls.createServer(identity, s => s.resume());
    const destroyTls = vi.spyOn(tls.TLSSocket.prototype, "destroy");
      onTestFinished(() => destroyTls.mockRestore());
    let wire!: Duplex;
    const alpnRes = await sender(["https://127.0.0.1:" + await network.listen(tlsOnly), alt.url], {
      dialTcp: (h, p) => { wire = network.dial(h, p);
        vi.spyOn(wire, "destroy");
        return wire; }, }).send(delivery);
    expect(alpnRes).toEqual({ ok: false, status: 502, reason: "Http2Required" });
    const wIdx = destroyTls.mock.contexts.findIndex(isClientTls);
    expect(destroyTls.mock.invocationCallOrder[wIdx]).toBeLessThan(vi.mocked(wire.destroy).mock.invocationCallOrder[0]!);
    await nextTurn();
    expect(wire.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);

    // HTTP & HTTPS CONNECT tunnel auth + carrier reset recovery
    for (const scheme of ["http", "https"]) {
      const tp = await upstream(), { port, connects } = await tunnelProxy(scheme, tp.port);
      const c = sender(tp.url,
        { proxyUrl: `${scheme}://relay:${encodeURIComponent("fixture:relay")}@127.0.0.1:${port}` });
      expect((await c.send(delivery)).ok).toBe(true);
      expect(connects[0]!.headers["proxy-authorization"]).toBe("Basic " + Buffer.from("relay:fixture:relay").toString("base64"));
      expect([connects[0]!.headers.authorization, tp.requests[0]!.headers["proxy-authorization"]]).toEqual([undefined, undefined]);
    }
    const rp = await upstream(), { port: hp, connects: hc } = await tunnelProxy("https", rp.port), wires: Duplex[] = [];
    destroyTls.mockClear();
    const rc = sender(rp.url, { proxyUrl: "https://127.0.0.1:" + hp, dialTcp: (h, p) => {
      const w = network.dial(h, p);
      wires.push(w);
      return w; } });
    expect((await rc.send(delivery)).ok).toBe(true);
    const closed = new Promise<void>(resolve => wires[0]!.once("close", () => resolve()));
      await nextTurn();
    expect(wires[0]!.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    await closed;
    const wrappers = new Set(destroyTls.mock.contexts.filter(isClientTls));
    expect(wrappers.size).toBe(2);
    for (const layer of [wires[0]!, ...wrappers]) expect(layer.emit("error", new Error("late"))).toBe(true);
    expect([(await rc.send(delivery)).ok, hc.length]).toEqual([true, 2]);

    // Untrusted HTTPS proxy sends zero credentials; 407 stops fallback & hides diagnostic text
    const badProxy = https.createServer(untrusted);
    let badConnects = 0;
      badProxy.on("connect", (_r, c) => {
      badConnects++;
      c.end(); });
    const rawWire: Buffer[] = [], obs = net.createServer(c => {
      const r = network.dial("127.0.0.1", badPort);
        c.on("data", b => rawWire.push(Buffer.from(b)));
      c.once("close", () => r.destroy());
        r.once("error", () => c.destroy());
        c.pipe(r).pipe(c);
    });
    const badPort = await network.listen(badProxy), obsPort = await network.listen(obs);
    expect((await sender(alt.url,
      { proxyUrl: `https://relay:secretpass@127.0.0.1:${obsPort}` }).send(delivery)).status).toBe(502);
    expect([Buffer.concat(rawWire).toString("latin1").toLowerCase().includes("proxy-authorization"), badConnects]).toEqual([false, 0]);

    let authAttempts = 0;
    const p407 = http.createServer();
      p407.on("connect", (_r, c) => {
      authAttempts++;
      c.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\nprivate-diag"); });
    const r407 = await sender([alt.url, rp.url],
      { proxyUrl: "http://127.0.0.1:" + await network.listen(p407) }).send(delivery);
    expect([r407.status, authAttempts, JSON.stringify(r407).includes("private-diag")]).toEqual([502, 1, false]);
  });

  it("handles Cloudflare fetch APNs streaming cancellation, fixed endpoints, and diagnostic redaction", async () => {
    let canceled = false;
    const over = new CloudflareApnsTransport(async () => new Response(new ReadableStream({ start(c) {
      c.enqueue(new Uint8Array(8193)); }, cancel() {
      canceled = true; } }), { status: 400 }));
    expect([(await over.send(delivery)).status, canceled]).toEqual([502, true]);

    const reqs: Request[] = [];
    const cf = new CloudflareApnsTransport(async (i, init) => {
      const r = new Request(i, init);
        reqs.push(r);
      return reqs.length === 1 ? Response.json({ reason: "Unregistered", timestamp: ts }, { status: 410, headers: { "apns-id": id } })
        : Response.json({ reason: "TooManyRequests" }, { status: 429, headers: { "retry-after": "3", "apns-id": id } });
    });
    expect(await cf.send(delivery)).toEqual({ ok: false, status: 410, reason: "Unregistered", timestamp: ts, apnsId: id });
    expect(await cf.send({ ...delivery, env: "production" })).toEqual({ ok: false, status: 429,
      reason: "TooManyRequests", retryAfterMs: 3000, apnsId: id });
    expect(reqs.map(r => new URL(r.url).origin)).toEqual(["https://api.sandbox.push.apple.com",
      "https://api.push.apple.com"]);

    let n = 0;
    const red = new CloudflareApnsTransport(async () => {
      if (n++ > 0) throw new Error("priv/" + token);
      return Response.json({ reason: "priv", extra: token }, { status: 400, headers: { "apns-id": "priv" } });
    });
    for (const r of [await red.send(delivery), await red.send(delivery)]) {
      expect(JSON.stringify(r)).not.toMatch(new RegExp(`priv|${token}`));
    }
  });
});
