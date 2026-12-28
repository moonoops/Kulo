// SPDX-License-Identifier: Apache-2.0
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import http from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import * as F from "@kulo/edge-core/test-fixtures";
import workerDefault, * as CF from "../src/adapters/cloudflare-worker.js";
import { createNodeP2pSignalServer, NodeSignalRoomBroker } from "../src/adapters/node-server.js";
import { NodeSqliteSignalStore } from "../src/adapters/node-sqlite-store.js";
import * as S from "../src/index.js";

const NOW = Date.UTC(2026, 2, 15, 12, 0, 0);
const SEAL_SETTING = "k1:" + F.fillB64(0x51, true);
const DEV_SECRET = F.fillB64(0x67, true);
const SPKI = "ab".repeat(32);
const IOS = { attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app" } as const;
const STUN = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] }];
type HubId = Awaited<ReturnType<typeof createHub>>;
type Handler = (r: Request) => Promise<Response>;
const J = (s: string) => JSON.parse(s);
const errOf = (res: unknown, status: number, code: string) => expect(res).toMatchObject({ status, body: { code } });

async function createHub() {
  const pair = generateKeyPairSync("ed25519");
  const spki = pair.publicKey.export({ type: "spki", format: "der" });
  const roomPublicKey = spki.subarray(spki.length - 32).toString("base64url");
  const roomId = await S.deriveRoomId(roomPublicKey);
  const sig = (d: Uint8Array) => sign(null, Buffer.from(d), pair.privateKey).toString("base64url");
  return { roomId, roomPublicKey,
    signVoucher: (f: Parameters<typeof S.buildHubGrantVoucherMessage>[0]) => sig(S.buildHubGrantVoucherMessage(f)),
    signWsProof: (f: { clusterEpoch: number; ts: number; nonce: string }) =>
      `${f.ts}.${f.nonce}.${sig(S.buildHubWsProofMessage({ roomId, ...f }))}`,
    signRevoke: (f: Omit<Parameters<typeof S.buildHubRevokeProofMessage>[0], "roomId">) =>
      sig(S.buildHubRevokeProofMessage({ roomId, ...f })), };
}

function createPiSigner(kid = "google-pi-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const digest = randomBytes(32);
  const certB64 = digest.toString("base64url");
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return { certHex: digest.toString("hex"), certB64,
    jwk: { kid, kty: "EC" as const, crv: "P-256" as const, x: jwk.x!, y: jwk.y!, alg: "ES256" as const },
    token(o: { challenge: string; roomId: string; deviceId: string; env: S.SignalEnv; now: number; overrides?: Record<string, unknown> }) {
      const cd = S.buildSignalAttestClientData({ ...o, platform: "android", bundleId: "io.kulo.app" });
      const nonce = S.base64UrlEncode(createHash("sha256").update(cd).digest());
      const body = `${enc({ alg: "ES256", kid })}.${enc({
        requestDetails: { requestPackageName: "io.kulo.app", nonce, timestampMillis: String(o.now) },
        appIntegrity: { appRecognitionVerdict: "PLAY_RECOGNIZED", packageName: "io.kulo.app", certificateSha256Digests: [certB64] },
        deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] }, ...o.overrides,
      })}`;
      return `${body}.${sign("sha256", Buffer.from(body), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
    },
  };
}

class MockWs implements CF.CfWebSocket {
  peer?: MockWs;
  accepted = false;
  closed = false;
  closeCode?: number;
  closeReason?: string;
  received: string[] = [];
  attachment: unknown = null;
  onClosePeer?: () => void;
  accept() { this.accepted = true; }
  serializeAttachment(v: unknown) { this.attachment = structuredClone(v); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  send(data: string) { if (!this.closed) this.peer?.received.push(data); } close(code = 1000, reason = "") {
    if (this.closed) return;
    Object.assign(this, { closed: true, closeCode: code, closeReason: reason });
    if (this.peer && !this.peer.closed) Object.assign(this.peer, { closed: true, closeCode: code, closeReason: reason });
    this.onClosePeer?.();
  }
}

const upSocks = new WeakMap<Response, MockWs>();
const wsReq = (handler: Handler, path: string, o: { token?: string; clusterEpoch?: number; hubProof?: string } = {}) => {
  const headers = new Headers({ upgrade: "websocket" });
  if (o.token) headers.set("authorization", `Bearer ${o.token}`);
  if (o.clusterEpoch !== undefined) headers.set("x-kulo-cluster-epoch", String(o.clusterEpoch));
  if (o.hubProof) headers.set("x-kulo-hub-proof", o.hubProof);
  return handler(new Request("https://signal.kulo.dev" + path, { method: "GET", headers }));
};
const vGrant = (hub: HubId, hubId: string, deviceId: string, voucherExp = NOW + 300_000, roomEpoch = 1) => {
  const f = { roomId: hub.roomId, hubId, deviceId, spkiSHA256: SPKI, roomEpoch, voucherExp };
  return { ...f, roomPublicKey: hub.roomPublicKey, hubGrantVoucher: hub.signVoucher(f) };
};

async function setupCf(opts: {
  env?: Partial<CF.CloudflareSignalWorkerEnv>; secret?: boolean; withAuth?: boolean;
  turnProvider?: S.TurnCredentialsProvider; rateLimits?: Partial<Record<S.SignalRateBucket, number>>;
} = {}) {
  let clock = NOW;
  const auth = opts.withAuth ? F.createAttestAuthority() : undefined;
  const SIGNAL_AUTH = F.createTestDurableNamespace(ctx => new CF.SignalAuthDurableObject(ctx), { freshActorPerCall: true });
  type Shard = { storage: F.MockDurableStorage; sockets: Map<MockWs,
    Set<string>>; autoResponse?: CF.CfWebSocketRequestResponsePair; actor: CF.HubSignalRoomDurableObject; hib(): void };
  const shards = new Map<string, Shard>();
  const visits: string[] = [];
  let env!: CF.CloudflareSignalWorkerEnv;
  const makeActor = (sh: Shard) => new CF.HubSignalRoomDurableObject({
    storage: sh.storage, blockConcurrencyWhile: op => op(), acceptWebSocket: (ws, tags = []) => {
      const s = ws as MockWs;
      s.accept();
      sh.sockets.set(s, new Set(tags));
      s.onClosePeer = () => void sh.sockets.delete(s);
    }, getWebSockets: tag =>
      Array.from(sh.sockets).flatMap(([s, t]) => s.closed ? (sh.sockets.delete(s), []) : !tag || t.has(tag) ? [s] : []),
    setWebSocketAutoResponse: p => { sh.autoResponse = p; }, }, env, { now: () => clock, createWebSocketPair: () => {
      const [c, s] = [new MockWs(), new MockWs()];
      return (c.peer = s, s.peer = c, { 0: c, 1: s } as CF.CfWebSocketPair);
    }, createUpgradeResponse: cli => {
      const r = new Response(null, { status: 200, headers: { "x-mock-ws-upgrade": "101" } });
      return (upSocks.set(r, cli as MockWs), r);
    },
  });
  const shard = (name: string): Shard => {
    let sh = shards.get(name);
    if (!sh) {
      sh = { storage: new F.MockDurableStorage(), sockets: new Map(), actor: undefined as never, hib() {
        this.actor = makeActor(this); } };
      sh.actor = makeActor(sh);
      shards.set(name, sh);
    }
    return sh;
  };
  const SIGNAL_ROOM: CF.CfDurableObjectNamespace = { idFromName: n => n,
    get: id => ({ fetch: r => (visits.push(String(id)), shard(String(id)).actor.fetch(r)) }), };
  env = { APPLE_TEAM_ID: F.TEST_TEAM, SIGNAL_SEAL_KEYS: SEAL_SETTING, ATTEST_MODE: opts.secret ? "secret" : "strict",
    ...(opts.secret ? { SIGNAL_REGISTER_SECRET: DEV_SECRET } : {}),
    ALLOW_SANDBOX_ATTEST: "true", SIGNAL_AUTH, SIGNAL_ROOM, ...opts.env,
  };
  const handler = await CF.createCloudflareSignalWorkerHandler(env, {
    now: () => clock, ...(auth ? { trustedRoots: [auth.root] } : {}),
    ...(opts.turnProvider ? { turnProvider: opts.turnProvider } : {}),
    ...(opts.rateLimits ? { rateLimits: opts.rateLimits } : {}),
  });
  const req = F.jsonClient("https://signal.kulo.dev", handler);
  const open = async (o: Parameters<typeof wsReq>[2], path = "/v1/room/ws") => upSocks.get(await wsReq(handler, path, o))!;
  const send = (sh: Shard, ws: MockWs, msg: string | ArrayBuffer | object) =>
    sh.actor.webSocketMessage(ws.peer!, typeof msg === "string" || msg instanceof ArrayBuffer ? msg : JSON.stringify(msg));
  const grant = async (hub: HubId, deviceId: string, keyId: string) => {
    const ch = (await req("/v1/challenge")).body.challenge as string;
    const res = await req("/v1/signal/grant", { headers: { "x-kulo-signal-register-secret": DEV_SECRET },
      body: { ...IOS, keyId, attestationObject: "AA", challenge: ch, env: "production",
        ...vGrant(hub, "hub-primary", deviceId, clock + 300_000) },
    });
    expect(res.status).toBe(200);
    return res.body as { clientSignalToken: string; hubSignalToken: string; grantGeneration: number; expiresAt: number };
  };
  return { env, handler, req, open, send, grant, visits, authVisits: SIGNAL_AUTH.visits, shard, auth: auth!,
    now: () => clock, setNow: (t: number) => { clock = t; }, adv: (ms: number) => {
      clock += ms; },
  };
}

function openNodeWs(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{ socket: Socket; sendText(t: string): void; sendBin(b: Buffer): void; next(): Promise<{ opcode: number; payload: Buffer }> }>((resolve,
    reject) => {
    http.request({ host: "127.0.0.1", port, path,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers }, }).on("error", reject).on("response",
      res => reject(new Error(`HTTP_${res.statusCode}`))).on("upgrade", (_res, socket, head) => {
      let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
      const q: { opcode: number; payload: Buffer }[] = [];
      const wait: ((m: { opcode: number; payload: Buffer }) => void)[] = [];
      const drain = () => {
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const b1 = buf[1]! & 0x7f;
          const off = b1 === 126 ? 4 : 2;
          if (buf.length < off) return;
          const len = b1 === 126 ? buf.readUInt16BE(2) : b1;
          if (buf.length < off + len) return;
          const msg = { opcode, payload: Buffer.from(buf.subarray(off, off + len)) };
          buf = buf.subarray(off + len);
          const w = wait.shift();
          if (w) w(msg); else q.push(msg);
        }
      };
      socket.on("data", (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
        drain();
      });
      drain();
      const send = (op: number, data: Buffer) => {
        const mask = randomBytes(4);
        const hdr = data.length < 126 ? Buffer.from([0x80 | op, 0x80 | data.length]) : Buffer.from([0x80 | op, 0x80 | 126, data.length >> 8, data.length & 0xff]);
        socket.write(Buffer.concat([hdr, mask, Buffer.from(data.map((b, i) => b ^ mask[i & 3]!))]));
      };
      resolve({ socket, sendText: t => send(0x1, Buffer.from(t, "utf8")), sendBin: b => send(0x2, b),
        next: () => q.length ? Promise.resolve(q.shift()!) : new Promise(r => wait.push(r)),
      });
    }).end();
  });
}

describe("Ed25519 room ownership + dual-factor hardware attestation", () => {
  it("pins Apple Root CA and completes Apple App Attest grant, raw renewal, and stale counter 409", async () => {
    expect(F.certSha256(S.APPLE_APP_ATTEST_ROOT_PEM)).toBe(F.APPLE_ROOT_SHA256);
    const cf = await setupCf({ withAuth: true });
    const [dev, hub] = [F.createAppleDevice(), await createHub()];
    expect(await cf.req("/healthz")).toEqual({ status: 200, body: { ok: true, attestMode: "strict", ready: true } });

    const devId = "device-0011223344556677";
    const base = { ...IOS, keyId: dev.keyId, env: "production" as const, ...vGrant(hub, "hub-alpha", devId) };
    const reqGrant = async (proof: (cd: Uint8Array) => object) => {
      const ch = (await cf.req("/v1/challenge", { ip: "198.51.100.1" })).body.challenge as string;
      const cd = S.buildSignalAttestClientData({ challenge: ch, roomId: hub.roomId, deviceId: devId,
        env: "production", platform: "ios", bundleId: "io.kulo.app" });
      return cf.req("/v1/signal/grant", { ip: "198.51.100.1", body: { ...base, challenge: ch, ...proof(cd) } });
    };
    const g1 = await reqGrant(cd =>
      ({ attestationObject: F.buildAppleAttestation(cf.auth, dev, { env: "production", bundleId: "io.kulo.app", clientData: cd }) }));
    expect(g1.status).toBe(200);
    expect(g1.body).toMatchObject({ grantGeneration: 1, expiresAt: NOW + S.PRODUCTION_SIGNAL_TOKEN_TTL_MS });
    expect([g1.body.clientSignalToken, g1.body.hubSignalToken]).toEqual([expect.stringMatching(/^kps1\.k1\./), expect.stringMatching(/^kps1\.k1\./)]);
    const g2 = await reqGrant(cd =>
      ({ assertion: F.buildAppleAssertion(dev, { bundleId: "io.kulo.app", clientData: cd, count: 1, raw: true }), includeHubToken: false }));
    expect([g2.status, g2.body.grantGeneration, g2.body.hubSignalToken]).toEqual([200, 2, undefined]);
    expect(await reqGrant(cd => ({ assertion: F.buildAppleAssertion(dev, { bundleId: "io.kulo.app", clientData: cd, count: 1 }) })))
      .toEqual({ status: 409, body: { ok: false, code: "stale_assertion_counter" } });
  });

  it("blocks room hijack, tampered/expired vouchers, enforces <= 24h sandbox TTL, and blocks sandbox at edge with 0 DO wake",
    async () => {
    const cf = await setupCf({ withAuth: true });
    const [dev, victim, attacker] = [F.createAppleDevice(), await createHub(), await createHub()];
    const devId = "device-1111111111111111";
    const vf = { roomId: victim.roomId, hubId: "hub-victim", deviceId: devId, spkiSHA256: SPKI, roomEpoch: 1, voucherExp: NOW + 300_000 };
    const attempt = async (patch: Record<string, unknown>) => {
      const ch = (await cf.req("/v1/challenge")).body.challenge as string;
      const env = (patch.env as S.SignalEnv | undefined) ?? "production";
      const cd = S.buildSignalAttestClientData({ challenge: ch, roomId: victim.roomId, deviceId: devId, env,
        platform: "ios", bundleId: "io.kulo.app" });
      return cf.req("/v1/signal/grant", { body: {
          ...IOS, keyId: dev.keyId, challenge: ch, env, roomPublicKey: victim.roomPublicKey, ...vf,
          attestationObject: F.buildAppleAttestation(cf.auth, dev, { env, bundleId: "io.kulo.app", clientData: cd }),
          hubGrantVoucher: victim.signVoucher(vf), ...patch, },
      });
    };
    for (const bad of [{ roomPublicKey: attacker.roomPublicKey, hubGrantVoucher: attacker.signVoucher(vf) },
      { hubGrantVoucher: attacker.signVoucher(vf) }, { spkiSHA256: "cd".repeat(32) },
      { voucherExp: NOW - 1, hubGrantVoucher: victim.signVoucher({ ...vf, voucherExp: NOW - 1 }) },
    ]) errOf(await attempt(bad), 401, "invalid_voucher");

    const sb = await attempt({ env: "sandbox" });
    expect([sb.status, sb.body.expiresAt]).toEqual([200, NOW + S.SANDBOX_SIGNAL_TOKEN_TTL_MS]);
    const unsealed = await S.unsealSignalToken(await S.parseSealKeyRing(SEAL_SETTING), sb.body.clientSignalToken as string, NOW);
    expect([unsealed.env, unsealed.exp - unsealed.iat]).toEqual(["sandbox", S.SANDBOX_SIGNAL_TOKEN_TTL_MS]);

    const prodOnly = await CF.createCloudflareSignalWorkerHandler({ ...cf.env, ALLOW_SANDBOX_ATTEST: "false" },
      { now: cf.now, trustedRoots: [cf.auth.root] });
    cf.visits.length = 0;
    const blocked = await wsReq(prodOnly, "/v1/room/ws", { token: sb.body.clientSignalToken as string });
    expect([blocked.status, await blocked.json(), cf.visits]).toEqual([403, { ok: false, code: "sandbox_disabled" }, []]);
  });

  it("verifies Google Play Integrity 4-factor verdicts", async () => {
    const [pi, hub] = [createPiSigner(), await createHub()];
    const cf = await setupCf({ env: { PLAY_INTEGRITY_CERT_DIGESTS: pi.certHex,
      PLAY_INTEGRITY_PUBLIC_KEYS: JSON.stringify({ keys: [pi.jwk] }) } });
    const devId = "device-android0001";
    const vg = vGrant(hub, "hub-alpha", devId);
    const run = async (overrides?: Record<string, unknown>) => {
      const ch = (await cf.req("/v1/challenge")).body.challenge as string;
      return cf.req("/v1/signal/grant", { body: {
          attestPlatform: "google_play_integrity", platform: "android", bundleId: "io.kulo.app",
          keyId: "android-install-key-0123456789abcdef", challenge: ch, env: "production", ...vg,
          integrityToken: pi.token({ challenge: ch, roomId: hub.roomId, deviceId: devId, env: "production", now: NOW, overrides }),
        },
      });
    };
    expect(await run()).toMatchObject({ status: 200, body: { grantGeneration: 1 } });
    // Android Play Integrity keyId must be namespaced separately from Apple App Attest keyIds.
    const appleDev = F.createAppleDevice();
    const cfBoth = await setupCf({ withAuth: true, env: { PLAY_INTEGRITY_CERT_DIGESTS: pi.certHex,
      PLAY_INTEGRITY_PUBLIC_KEYS: JSON.stringify({ keys: [pi.jwk] }) } });
    const chAnd = (await cfBoth.req("/v1/challenge")).body.challenge as string;
    const andColl = await cfBoth.req("/v1/signal/grant", { body: {
      attestPlatform: "google_play_integrity", platform: "android", bundleId: "io.kulo.app",
      keyId: appleDev.keyId, challenge: chAnd, env: "production", ...vg,
      integrityToken: pi.token({ challenge: chAnd, roomId: hub.roomId, deviceId: devId, env: "production", now: NOW }),
    } });
    expect(andColl).toMatchObject({ status: 200, body: { grantGeneration: 1 } });
    const chIos = (await cfBoth.req("/v1/challenge")).body.challenge as string;
    const iosVg = vGrant(hub, "hub-alpha", "device-ios000001");
    const iosCd = S.buildSignalAttestClientData({ challenge: chIos, roomId: hub.roomId, deviceId: "device-ios000001", env: "production",
      platform: "ios", bundleId: "io.kulo.app" });
    const iosColl = await cfBoth.req("/v1/signal/grant", { body: {
      ...IOS, keyId: appleDev.keyId, challenge: chIos, env: "production", ...iosVg,
      attestationObject: F.buildAppleAttestation(cfBoth.auth, appleDev, { env: "production", bundleId: "io.kulo.app", clientData: iosCd }),
    } });
    expect(iosColl).toMatchObject({ status: 200, body: { grantGeneration: 1 } });
    for (const ov of [{ deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_BASIC_INTEGRITY"] } },
      { appIntegrity: { appRecognitionVerdict: "UNRECOGNIZED_VERSION", packageName: "io.kulo.app",
        certificateSha256Digests: [pi.certB64] } },
      { appIntegrity: { appRecognitionVerdict: "PLAY_RECOGNIZED", packageName: "io.kulo.app",
        certificateSha256Digests: [F.fillB64(0x99, true)] } },]) errOf(await run(ov), 401, "invalid_play_integrity");
  });
});

describe("10-minute remote pairing room (anti-squat, IP limits, alarm cleanup)", () => {
  it("enforces joinSecretHash, 1-client slot, IP concurrency/hourly limits, and alarm deleteAll()", async () => {
    const cf = await setupCf({ withAuth: true });
    const [attacker, legit] = [F.createAppleDevice(), F.createAppleDevice()];
    const secret = "secret-qr-preimage-128bit-xyz001";
    const joinSecretHash = await S.computePairingJoinSecretHash(secret);
    const mk = (ip: string) => cf.req("/v1/pairing/session", { ip, body: { hubId: "hub-home", spkiSHA256: SPKI, joinSecretHash } });
    const del = (tok: unknown) =>
      cf.req("/v1/pairing/session", { method: "DELETE", headers: { authorization: `Bearer ${tok as string}` } });

    const s1 = await mk("203.0.113.10");
    expect([s1.status, s1.body.expiresAt, s1.body.iceServers]).toEqual([200, NOW + S.PAIRING_SESSION_TTL_MS, STUN]);
    const [sessionId, hubTok] = [s1.body.sessionId as string, s1.body.hubPairingToken as string];

    const s2 = await mk("203.0.113.10");
    expect(s2.status).toBe(200);
    errOf(await mk("203.0.113.10"), 429, "rate_limited");
    expect((await del(s2.body.hubPairingToken)).status).toBe(200);
    expect(cf.shard(`pair:${s2.body.sessionId as string}`).storage.deleteAllCount).toBe(1);

    const join = async (dev: F.AppleDevice, inviteProof: string, cnt?: number) => {
      const ch = (await cf.req("/v1/challenge")).body.challenge as string;
      const cd = S.buildPairingAttestClientData({ challenge: ch, sessionId, env: "production", platform: "ios", bundleId: "io.kulo.app" });
      return cf.req("/v1/pairing/join", {
        body: {
          ...IOS, sessionId, inviteProof, challenge: ch, env: "production", keyId: dev.keyId,
          ...(cnt === undefined
            ? { attestationObject: F.buildAppleAttestation(cf.auth, dev, { env: "production", bundleId: "io.kulo.app", clientData: cd }) }
            : { assertion: F.buildAppleAssertion(dev, { bundleId: "io.kulo.app", clientData: cd, count: cnt }) }),
        },
      });
    };
    errOf(await join(attacker, "wrong-secret-guess-00000000000000"), 403, "invalid_invite_proof");
    const joined = await join(legit, secret);
    expect(joined.status).toBe(200);
    errOf(await join(attacker, secret, 1), 409, "pairing_slot_taken");

    expect((await wsReq(cf.handler, "/v1/room/ws", { token: hubTok })).status).toBe(401);
    const [hubWs, cliWs] = [await cf.open({ token: hubTok }, "/v1/pairing/ws"),
      await cf.open({ token: joined.body.clientPairingToken as string }, "/v1/pairing/ws")];
    const sh = cf.shard(`pair:${sessionId}`);
    await cf.send(sh, cliWs,
      { type: "dial_request", attemptId: "pair-1", ufrag: "u1", pwd: "p1", candidates: ["candidate:1 1 udp 1 1.2.3.4 4000 typ srflx"] });
    expect(hubWs.received.some(m => J(m).type === "dial_request")).toBe(true);

    cf.adv(S.PAIRING_SESSION_TTL_MS);
    await sh.actor.alarm();
    expect([hubWs.closeCode, cliWs.closeCode, sh.storage.deleteAllCount, sh.storage.entries.size]).toEqual([4006, 4006, 1, 0]);

    for (let i = 0; i < 10; i++) {
      const r = await mk("203.0.113.99");
      expect(r.status).toBe(200);
      await del(r.body.hubPairingToken);
    }
    errOf(await mk("203.0.113.99"), 429, "rate_limited");
  });
});

describe("Hibernation anti-amnesia, revocation, clusterEpoch 4010, and anti-relay hard locks",
  () => {
  it("supports multi-device revocation, epoch bump, clusterEpoch 4010 fencing, and edge pre-auth",
    async () => {
    const cf = await setupCf({ secret: true });
    const hub = await createHub();
    const [keyA, keyB] = [F.fillB64(0x11), F.fillB64(0x22)];
    const [gA, gB] = [await cf.grant(hub, "device-aaaaaaaaaaaaaaaa", keyA), await cf.grant(hub, "device-bbbbbbbbbbbbbbbb", keyB)];

    cf.visits.length = 0;
    expect([(await wsReq(cf.handler, "/v1/room/ws")).status,
      (await wsReq(cf.handler, "/v1/room/ws", { token: "kps1.k1.tampered" })).status]).toEqual([401, 401]);
    const badProof = await wsReq(cf.handler, "/v1/room/ws", {
      token: gA.hubSignalToken, clusterEpoch: 5, hubProof: hub.signWsProof({ clusterEpoch: 4, ts: NOW, nonce: "nonce-1234567890abcdef" }),
    });
    expect([badProof.status, await badProof.json(), cf.visits]).toEqual([401, { ok: false, code: "invalid_hub_proof" }, []]);

    const authVisitsBefore = cf.authVisits.length;
    const hub5Proof = hub.signWsProof({ clusterEpoch: 5, ts: NOW, nonce: "nonce-1234567890abcdef" });
    const hub5 = await cf.open({ token: gA.hubSignalToken, clusterEpoch: 5, hubProof: hub5Proof });
    expect([hub5.closed, J(hub5.received[0]!)]).toEqual([false, expect.objectContaining({ type: "ice_config", roomEpoch: 1 })]);
    // Hub WS proof nonce is checked inside HubSignalRoomDurableObject with ZERO SIGNAL_AUTH DO visits.
    expect(cf.authVisits.length).toBe(authVisitsBefore);
    // Replay is still rejected with 401 even after Room DO Hibernation.
    cf.shard(`room:${hub.roomId}`).hib();
    const replayedProof = await wsReq(cf.handler, "/v1/room/ws", { token: gA.hubSignalToken, clusterEpoch: 5, hubProof: hub5Proof });
    expect([replayedProof.status, await replayedProof.json(), cf.authVisits.length]).toEqual([401, { ok: false, code: "invalid_hub_proof" }, authVisitsBefore]);
    const stale4 = await cf.open({ token: gA.hubSignalToken, clusterEpoch: 4,
      hubProof: hub.signWsProof({ clusterEpoch: 4, ts: NOW, nonce: "nonce-stale-1234567890" }) });
    expect([stale4.closeCode, stale4.closeReason, hub5.closed]).toEqual([4010, "stale_cluster_epoch", false]);

    const [cA, cB] = [await cf.open({ token: gA.clientSignalToken }), await cf.open({ token: gB.clientSignalToken })];
    const hashA = await S.deriveSignalDeviceHash("apple_app_attest", keyA);
    const revBody = {
      hubSignalToken: gA.hubSignalToken, roomId: hub.roomId, roomPublicKey: hub.roomPublicKey,
      target: { deviceHash: hashA, grantGeneration: 1 }, ts: NOW, nonce: "revoke-nonce-0001-abcdef",
      signature: hub.signRevoke({ targetDeviceHash: hashA, targetGrantGeneration: 1, ts: NOW, nonce: "revoke-nonce-0001-abcdef" }),
    };
    expect(await cf.req("/v1/signal/revoke", { body: revBody })).toEqual({ status: 200,
      body: { ok: true, minRoomEpoch: 1, kickedCount: 1 } });
    expect([cA.closeCode, cA.closeReason, cB.closed, hub5.closed]).toEqual([4003, "grant_revoked", false, false]);
    expect((await cf.open({ token: gA.clientSignalToken })).closeCode).toBe(4003);
    expect((await cf.req("/v1/signal/revoke", { body: revBody })).status).toBe(401);

    expect((await cf.req("/v1/signal/revoke", { body: { clientSignalToken: gB.clientSignalToken } })).status).toBe(200);
    expect([cB.closeCode, hub5.closed]).toEqual([4003, false]);
    const bump = await cf.req("/v1/signal/revoke", {
      body: {
        hubSignalToken: gA.hubSignalToken, roomId: hub.roomId, roomPublicKey: hub.roomPublicKey, bumpRoomEpoch: true,
        ts: NOW, nonce: "bump-nonce-0002-abcdef01", signature: hub.signRevoke({ bumpRoomEpoch: true,
          ts: NOW,
          nonce: "bump-nonce-0002-abcdef01" }),
      },
    });
    expect([bump, hub5.closeCode]).toEqual([{ status: 200, body: { ok: true, minRoomEpoch: 2, kickedCount: 1 } }, 4003]);
  });

  it("preserves rate limits, trickle caps, and expiry across Hibernation with ZERO hot-path SQLite writes",
    async () => {
    const ice = [{ urls: ["stun:stun.kulo.example:3478", "turns:turn.kulo.example:5349?transport=tcp"],
      username: "u-temp", credential: "c-temp", expiresAt: NOW + 3600_000 }];
    const cf = await setupCf({ secret: true, env: { SIGNAL_ICE_SERVERS_JSON: JSON.stringify(ice) } });
    const hub = await createHub();
    const g = await cf.grant(hub, "device-hib0001", F.fillB64(0x33));
    const missingDefaultProof = await wsReq(cf.handler, "/v1/room/ws", { token: g.hubSignalToken, clusterEpoch: 1 });
    expect([missingDefaultProof.status, await missingDefaultProof.json()]).toEqual([401, { ok: false, code: "invalid_hub_proof" }]);
    const [hubWs, cliWs] = [
      await cf.open({ token: g.hubSignalToken, clusterEpoch: 1,
        hubProof: hub.signWsProof({ clusterEpoch: 1, ts: NOW, nonce: "hib-proof-nonce-0001-ab" }) }),
      await cf.open({ token: g.clientSignalToken }),
    ];
    const sh = cf.shard(`room:${hub.roomId}`);

    expect(sh.autoResponse).toEqual({ request: "ping", response: "pong" });
    expect(J(cliWs.received[0]!)).toMatchObject({ type: "ice_config", iceServers: ice, expiresAt: NOW + 3600_000 });
    expect(Buffer.byteLength(JSON.stringify(cliWs.peer!.attachment))).toBeLessThan(512);
    const puts0 = sh.storage.putCount;

    await cf.send(sh, cliWs, "ping");
    expect([cliWs.received.at(-1), (cliWs.peer!.attachment as S.SignalSocketAttachment).msgCount]).toEqual(["pong", 0]);
    await cf.send(sh, cliWs, { type: "dial_request", attemptId: "att-1", ufrag: "u", pwd: "p" });
    const trickle = (i: number) =>
      cf.send(sh, cliWs,
        { type: "trickle_candidate", attemptId: "att-1", candidate: `candidate:${i} 1 udp 1 1.2.3.4 ${5000 + i} typ srflx` });
    for (let i = 0; i < 10; i++) await trickle(i);
    expect(sh.storage.putCount).toBe(puts0);

    sh.hib();
    for (let i = 10; i < 18; i++) await trickle(i);
    expect(hubWs.received.map(J).filter(f => f.type === "trickle_candidate")).toHaveLength(16);

    sh.hib();
    for (let i = 0; i < 11; i++) await cf.send(sh, cliWs, { type: "peer_status" });
    expect(cliWs.closed).toBe(false);
    await cf.send(sh, cliWs, { type: "peer_status" });
    expect([cliWs.closeCode, sh.storage.putCount]).toEqual([4002, puts0]);

    for (const [payload, code] of [
      [new Uint8Array([1, 2, 3, 4]).buffer, 1003],
      [{ type: "trickle_candidate", attemptId: "a", candidate: "中".repeat(1400) }, 1009],
      [{ type: "relay_blob", data: "nope" }, 4007],
    ] as const) {
      const s = await cf.open({ token: g.clientSignalToken });
      await cf.send(sh, s, payload);
      expect(s.closeCode).toBe(code);
    }
    const expWs = await cf.open({ token: g.clientSignalToken });
    sh.hib();
    cf.setNow(g.expiresAt);
    await cf.send(sh, expWs, { type: "peer_status" });
    expect(expWs.closeCode).toBe(4001);
  });

  it("enforces 8-client cap (4005), replace (4004), 30s dial alarm, requireHubWsProof, seal rotation, TURN fallback, and Worker default",
    async () => {
    const rotated = `k1:${F.fillB64(0x51, true)},k2:${F.fillB64(0x88, true)}`;
    const cf = await setupCf({ secret: true,
      env: { REQUIRE_HUB_WS_PROOF: "true", SIGNAL_SEAL_KEYS: rotated, SIGNAL_ACTIVE_SEAL_KID: "k2" } });
    const hub = await createHub();
    const g0 = await cf.grant(hub, "device-cap-0", F.fillB64(0xa0));
    expect(g0.clientSignalToken).toMatch(/^kps1\.k2\./);
    await expect(S.unsealSignalToken(await S.parseSealKeyRing(rotated, "k2"), g0.clientSignalToken.replace(".k2.", ".k1."), NOW))
      .rejects.toThrow("invalid_signal_token");

    cf.visits.length = 0;
    const noProof = await wsReq(cf.handler, "/v1/room/ws", { token: g0.hubSignalToken, clusterEpoch: 1 });
    expect([noProof.status, await noProof.json(), cf.visits]).toEqual([401, { ok: false, code: "invalid_hub_proof" }, []]);

    const clients: MockWs[] = [];
    for (let i = 0; i < 8; i++) {
      const g = i === 0 ? g0 : await cf.grant(hub, `device-cap-${i}`, F.fillB64(0xa0 + i));
      const ws = await cf.open({ token: g.clientSignalToken });
      expect(ws.closed).toBe(false);
      clients.push(ws);
    }
    const g9 = await cf.grant(hub, "device-cap-8", F.fillB64(0xa8));
    expect((await cf.open({ token: g9.clientSignalToken })).closeCode).toBe(4005);
    const rep0 = await cf.open({ token: g0.clientSignalToken });
    expect([clients[0]!.closeCode, rep0.closed]).toEqual([4004, false]);

    const sh = cf.shard(`room:${hub.roomId}`);
    const hubWs = await cf.open({ token: g0.hubSignalToken, clusterEpoch: 1,
      hubProof: hub.signWsProof({ clusterEpoch: 1, ts: NOW, nonce: "proof-nonce-0001-abcdef" }) });
    expect(hubWs.closed).toBe(false);
    await cf.send(sh, rep0, { type: "dial_request", attemptId: "win-1", ufrag: "u", pwd: "p" });
    expect(sh.storage.alarmAt).toBe(NOW + S.SIGNAL_ACTIVE_WINDOW_MS);
    sh.hib();
    cf.adv(S.SIGNAL_ACTIVE_WINDOW_MS);
    await sh.actor.alarm();
    expect(rep0.received.map(J)).toContainEqual({ type: "dial_cancel", attemptId: "win-1", reason: "signal_window_timeout" });

    expect(S.resolveIceConfig([{ urls: ["turn:turn.example:3478"], username: "u", credential: "c", expiresAt: cf.now() - 1 }], cf.now()).iceServers).toEqual(STUN);
    expect([
      (await workerDefault.fetch(new Request("https://signal.kulo.dev/healthz"), cf.env)).status,
      (await workerDefault.fetch(new Request("https://signal.kulo.dev/healthz"),
        {} as never)).status,
    ]).toEqual([200, 503]);
  });
});

describe("Node 22 SQLite + RFC 6455 WebSocket adapter & static isolation guard", () => {
  it("runs E2E HTTP + real RFC 6455 WS signaling on Node 22 with SQLite persistence across restart",
    async () => {
    const dbPath = join(F.tempDir("p2p-signal-node-", onTestFinished), "signal.sqlite");
    const store = new NodeSqliteSignalStore(dbPath);
    const broker = new NodeSignalRoomBroker({ authStore: store, sqliteStore: store });
    const { handler } = await S.createConfiguredSignalHandler({
      APPLE_TEAM_ID: F.TEST_TEAM, SIGNAL_SEAL_KEYS: SEAL_SETTING, ATTEST_MODE: "secret", SIGNAL_REGISTER_SECRET: DEV_SECRET, ALLOW_SANDBOX_ATTEST: "true",
    }, store, broker);
    const server = createNodeP2pSignalServer({ handler, roomBroker: broker });
    let roomId = "";
    try {
      await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;
      const req = F.jsonClient(`http://127.0.0.1:${port}`, r => fetch(r));
      const hub = await createHub();
      roomId = hub.roomId;
      const challenge = (await req("/v1/challenge")).body.challenge as string;
      const g = (await req("/v1/signal/grant", {
        headers: { "x-kulo-signal-register-secret": DEV_SECRET },
        body: { ...IOS, keyId: F.fillB64(0x77), attestationObject: "AA", challenge,
          env: "production",
          ...vGrant(hub, "hub-node", "device-node001", Date.now() + 300_000) },
      })).body as { clientSignalToken: string; hubSignalToken: string };

      await expect(openNodeWs(port, "/v1/room/ws", {})).rejects.toThrow("HTTP_401");
      await expect(openNodeWs(port, "/v1/room/ws", { Authorization: `Bearer ${g.hubSignalToken}`, "X-Kulo-Cluster-Epoch": "2" }))
        .rejects.toThrow("HTTP_401");
      const nextJ = async (c: Awaited<ReturnType<typeof openNodeWs>>) => J((await c.next()).payload.toString());
      const nodeProof2 = hub.signWsProof({ clusterEpoch: 2, ts: Date.now(), nonce: "node-hub-proof-0001-abcd" });
      const hubC = await openNodeWs(port, "/v1/room/ws", {
        Authorization: `Bearer ${g.hubSignalToken}`, "X-Kulo-Cluster-Epoch": "2", "X-Kulo-Hub-Proof": nodeProof2,
      });
      expect((await nextJ(hubC)).type).toBe("ice_config");
      await expect(openNodeWs(port, "/v1/room/ws", {
        Authorization: `Bearer ${g.hubSignalToken}`, "X-Kulo-Cluster-Epoch": "2", "X-Kulo-Hub-Proof": nodeProof2,
      })).rejects.toThrow("HTTP_401");
      hubC.sendText("ping");
      expect((await hubC.next()).payload.toString()).toBe("pong");

      const staleC = await openNodeWs(port, "/v1/room/ws", {
        Authorization: `Bearer ${g.hubSignalToken}`, "X-Kulo-Cluster-Epoch": "1",
        "X-Kulo-Hub-Proof": hub.signWsProof({ clusterEpoch: 1, ts: Date.now(), nonce: "node-hub-proof-0002-abcd" }),
      });
      const sc = await staleC.next();
      expect([sc.opcode, sc.payload.readUInt16BE(0)]).toEqual([0x8, 4010]);

      const cliC = await openNodeWs(port, "/v1/room/ws", { Authorization: `Bearer ${g.clientSignalToken}` });
      expect((await nextJ(cliC)).type).toBe("ice_config");
      expect(await nextJ(hubC)).toMatchObject({ type: "peer_status", role: "client", online: true });
      cliC.sendText(JSON.stringify({ type: "dial_request", attemptId: "node-1", ufrag: "uu", pwd: "pp" }));
      expect(await nextJ(hubC)).toMatchObject({ type: "dial_request", attemptId: "node-1", fromDeviceId: "device-node001" });
      cliC.sendBin(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      expect((await cliC.next()).payload.readUInt16BE(0)).toBe(1003);

      const bigC = await openNodeWs(port, "/v1/room/ws", { Authorization: `Bearer ${g.clientSignalToken}` });
      await bigC.next();
      bigC.sendText(JSON.stringify({ type: "trickle_candidate", attemptId: "big-1", candidate: "x".repeat(4200) }));
      expect((await bigC.next()).payload.readUInt16BE(0)).toBe(1009);
      for (const c of [hubC, staleC, cliC, bigC]) c.socket.destroy();
    } finally {
      broker.stop();
      await new Promise<void>(r => server.close(() => r()));
      store.close();
    }

    const reopened = new NodeSqliteSignalStore(dbPath);
    onTestFinished(() => reopened.close());
    expect(await reopened.createRoomStorage(`room:${roomId}`).get("room_meta")).toMatchObject({ maxClusterEpoch: 2 });
    expect(await reopened.getAttestRecord(F.fillB64(0x77))).toMatchObject({ platform: "ios", grantGeneration: 1 });
  });

  it("enforces Apache-2.0, zero runtime deps, @kulo/edge-core-only imports, and Worker purity",
    () => {
    expect(F.checkEdgePackageIsolation(join(import.meta.dirname, ".."), { allowEdgeCore: true, minFiles: 10 }).violations).toEqual([]);
  });
});

describe("On-demand TURN credentials, anti-SSRF turnTicket, and monthly budget guard", () => {
  it("mints Cloudflare Realtime TURN credentials, caches Set-Cookie, and binds kpt1 turnTicket inside Room DO", async () => {
    const turnCalls: Array<{ url: string; cookie: string | null; body: Record<string, unknown> }> = [];
    const provider = S.createCloudflareTurnProvider({
      keyId: "turn-key-123",
      apiToken: "turn-secret-token",
      fetchFn: async (input, init) => {
        const headers = new Headers(init?.headers);
        turnCalls.push({
          url: String(input),
          cookie: headers.get("cookie"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({
          iceServers: {
            urls: [
              "stun:stun.cloudflare.com:3478",
              "turn:turn.cloudflare.com:3478?transport=udp",
              "turns:turn.cloudflare.com:443?transport=tcp",
            ],
            username: "cf-user-1",
            credential: "cf-pass-1",
          },
        }), { status: 200, headers: { "content-type": "application/json", "set-cookie": "__cf_turn=sticky-1; Path=/; HttpOnly" } });
      },
    });
    const cf = await setupCf({ secret: true, turnProvider: provider, rateLimits: { turn_dev: 20, turn_dev_hour: 20 } });
    const [hubA, hubB] = [await createHub(), await createHub()];
    const gA = await cf.grant(hubA, "device-turn-a", F.fillB64(0x41));
    const gA2 = await cf.grant(hubA, "device-turn-a2", F.fillB64(0x42));
    const gB = await cf.grant(hubB, "device-turn-b", F.fillB64(0x43));

    // Reject missing auth, Hub token (must be client token), and invalid reason.
    errOf(await cf.req("/v1/signal/turn-credentials", { body: { reason: "symmetric_nat" } }), 401, "invalid_signal_token");
    errOf(await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${gA.hubSignalToken}` },
      body: { reason: "symmetric_nat" },
    }), 401, "invalid_signal_token");
    errOf(await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${gA.clientSignalToken}` },
      body: { reason: "arbitrary_reason" },
    }), 400, "invalid_request");

    // Valid on-demand minting strips stun: URLs, stamps expiresAt, returns policy + kpt1 turnTicket.
    const r1 = await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${gA.clientSignalToken}` },
      body: { reason: "symmetric_nat", attemptId: "att-turn-1" },
    });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({
      expiresAt: NOW + S.DEFAULT_TURN_TTL_SECONDS * 1000,
      turnTicket: expect.stringMatching(/^kpt1\.k1\./),
      policy: {
        mode: "normal",
        allowVoice: true,
        allowVideo: false,
        allowScreenStream: false,
        maxAttachmentBytes: S.TURN_NORMAL_MAX_ATTACHMENT_BYTES,
      },
      iceServers: [{
        urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"],
        username: "cf-user-1",
        credential: "cf-pass-1",
        expiresAt: NOW + S.DEFAULT_TURN_TTL_SECONDS * 1000,
      }],
    });
    expect(turnCalls[0]!.url).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/turn-key-123/credentials/generate-ice-servers");
    expect(turnCalls[0]!.cookie).toBeNull();
    expect(turnCalls[0]!.body).toMatchObject({ ttl: S.DEFAULT_TURN_TTL_SECONDS, customIdentifier: expect.stringMatching(/^d:[a-f0-9]{16}$/) });

    // Second request reuses sticky Set-Cookie from Cloudflare.
    const r2 = await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${gA2.clientSignalToken}` },
      body: { reason: "udp_blocked" },
    });
    expect(r2.status).toBe(200);
    expect(turnCalls[1]!.cookie).toBe("__cf_turn=sticky-1");

    // Open Room WS for Hub A + Clients A & A2 + Client B in Hub B.
    const hubWs = await cf.open({
      token: gA.hubSignalToken, clusterEpoch: 1,
      hubProof: hubA.signWsProof({ clusterEpoch: 1, ts: NOW, nonce: "turn-room-nonce-0001-ab" }),
    });
    const cliA = await cf.open({ token: gA.clientSignalToken });
    const cliA2 = await cf.open({ token: gA2.clientSignalToken });
    const shA = cf.shard(`room:${hubA.roomId}`);
    const puts0 = shA.storage.putCount;

    // Anti-SSRF: raw client-supplied turnServers must be rejected immediately with 4007.
    const evilClient = await cf.open({ token: gA.clientSignalToken });
    await cf.send(shA, evilClient, {
      type: "dial_request", attemptId: "ssrf-1", ufrag: "u", pwd: "p",
      mode: "turn_relay", turnTicket: r1.body.turnTicket,
      turnServers: [{ urls: ["turn:169.254.169.254:3478"] }],
    });
    expect(evilClient.closeCode).toBe(4007);

    // Cross-device ticket theft must be rejected with 4007 invalid_turn_ticket.
    await cf.send(shA, cliA2, {
      type: "dial_request", attemptId: "stolen-1", ufrag: "u", pwd: "p",
      mode: "turn_relay", turnTicket: r1.body.turnTicket,
    });
    expect([cliA2.closeCode, cliA2.closeReason]).toEqual([4007, "invalid_turn_ticket"]);

    // Cross-room ticket theft must also be rejected with 4007.
    const rB = await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${gB.clientSignalToken}` },
      body: { reason: "symmetric_nat" },
    });
    const cliAForB = await cf.open({ token: gA.clientSignalToken });
    await cf.send(shA, cliAForB, {
      type: "dial_request", attemptId: "cross-room-1", ufrag: "u", pwd: "p",
      mode: "turn_relay", turnTicket: rB.body.turnTicket,
    });
    expect([cliAForB.closeCode, cliAForB.closeReason]).toEqual([4007, "invalid_turn_ticket"]);

    // Legitimate client dial_request with valid turnTicket: Room DO unseals, strips turnTicket, injects turnServers + turnPolicyMode with ZERO SQLite writes.
    const cliGood = await cf.open({ token: gA.clientSignalToken });
    hubWs.received.length = 0;
    await cf.send(shA, cliGood, {
      type: "dial_request", attemptId: "turn-ok-1", ufrag: "u-turn", pwd: "p-turn",
      mode: "turn_relay", turnTicket: r1.body.turnTicket,
      candidates: ["candidate:1 1 udp 1 198.51.100.5 50000 typ relay"],
    });
    expect(shA.storage.putCount).toBe(puts0);
    const forwarded = hubWs.received.map(J).find(f => f.type === "dial_request" && f.attemptId === "turn-ok-1");
    expect(forwarded).toMatchObject({
      type: "dial_request",
      attemptId: "turn-ok-1",
      fromDeviceId: "device-turn-a",
      mode: "turn_relay",
      turnPolicyMode: "normal",
      turnServers: r1.body.iceServers,
    });
    expect(forwarded).not.toHaveProperty("turnTicket");

    // Expired turnTicket returns dial_cancel without closing the room socket or forwarding to Hub.
    cf.adv(S.DEFAULT_TURN_TTL_SECONDS * 1000 + 1);
    hubWs.received.length = 0;
    await cf.send(shA, cliGood, {
      type: "dial_request", attemptId: "turn-exp-1", ufrag: "u-exp", pwd: "p-exp",
      mode: "turn_relay", turnTicket: r1.body.turnTicket,
    });
    expect(cliGood.closed).toBe(false);
    expect(cliGood.received.map(J)).toContainEqual({ type: "dial_cancel", attemptId: "turn-exp-1", reason: "turn_ticket_expired" });
    expect(hubWs.received).toEqual([]);
    void cliA;
  });

  it("enforces monthly TURN budget guard transitions (normal -> text_only -> off -> next-month reset) and hourly caps", async () => {
    const provider: S.TurnCredentialsProvider = {
      generate: async ({ now, ttlSeconds }) => [{
        urls: ["turns:turn.cloudflare.com:443?transport=tcp"],
        username: "u", credential: "c", expiresAt: now + ttlSeconds * 1000,
      }],
    };
    const cf = await setupCf({
      secret: true,
      turnProvider: provider,
      env: { CF_ACCOUNT_ID: "acct-1", CF_ANALYTICS_API_TOKEN: "analytics-tok" },
      rateLimits: { turn_dev: 20, turn_dev_hour: 20 },
    });
    const hub = await createHub();
    const g = await cf.grant(hub, "device-budget-1", F.fillB64(0x55));

    const runCronWithGb = (gb: number) => CF.syncTurnBudgetGuard(cf.env, {
      now: cf.now,
      fetchFn: async () => new Response(JSON.stringify({
        data: { viewer: { accounts: [{ callsTurnUsageAdaptiveGroups: [{ sum: { egressBytes: Math.round(gb * 1e9) } }] }] } },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });

    // 1. 900 GB (>= 850 GB soft cap) -> text_only mode (voice & attachments disabled over TURN).
    const stText = await runCronWithGb(900);
    expect(stText).toMatchObject({ mode: "text_only", usedGb: 900, month: "2026-03" });
    const resText = await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${g.clientSignalToken}` },
      body: { reason: "symmetric_nat" },
    });
    expect(resText.status).toBe(200);
    expect(resText.body.policy).toEqual({
      mode: "text_only", allowVoice: false, allowVideo: false, allowScreenStream: false, maxAttachmentBytes: 0,
    });

    // 2. 1850 GB (>= 1800 GB hard cap) -> off -> 503 turn_budget_exhausted.
    const stOff = await runCronWithGb(1850);
    expect(stOff).toMatchObject({ mode: "off", usedGb: 1850, month: "2026-03" });
    errOf(await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${g.clientSignalToken}` },
      body: { reason: "symmetric_nat" },
    }), 503, "turn_budget_exhausted");

    // 3. Next UTC month (2026-04) automatically resets guard to normal even before next Cron tick!
    cf.setNow(Date.UTC(2026, 3, 1, 0, 0, 5));
    const resReset = await cf.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${g.clientSignalToken}` },
      body: { reason: "symmetric_nat" },
    });
    expect(resReset.status).toBe(200);
    expect(resReset.body.policy).toMatchObject({ mode: "normal", allowVoice: true, maxAttachmentBytes: S.TURN_NORMAL_MAX_ATTACHMENT_BYTES });

    // 4. Manual TURN_GUARD_OVERRIDE_MODE="off" kill switch blocks immediately.
    const overrideHandler = await CF.createCloudflareSignalWorkerHandler(
      { ...cf.env, TURN_GUARD_OVERRIDE_MODE: "off" },
      { now: cf.now, turnProvider: provider },
    );
    const overrideReq = F.jsonClient("https://signal.kulo.dev", overrideHandler);
    errOf(await overrideReq("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${g.clientSignalToken}` },
      body: { reason: "symmetric_nat" },
    }), 503, "turn_budget_exhausted");

    // 5. Per-device hourly cap (default 6/hr) stops runaway TURN credential minting.
    const cfCap = await setupCf({ secret: true, turnProvider: provider, rateLimits: { turn_dev: 20, turn_dev_hour: 2 } });
    const gCap = await cfCap.grant(hub, "device-cap-turn", F.fillB64(0x56));
    for (let i = 0; i < 2; i++) {
      expect((await cfCap.req("/v1/signal/turn-credentials", {
        headers: { authorization: `Bearer ${gCap.clientSignalToken}` },
        body: { reason: "symmetric_nat" },
      })).status).toBe(200);
    }
    errOf(await cfCap.req("/v1/signal/turn-credentials", {
      headers: { authorization: `Bearer ${gCap.clientSignalToken}` },
      body: { reason: "symmetric_nat" },
    }), 429, "rate_limited");
  });
});
