// SPDX-License-Identifier: Apache-2.0
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAppleAssertion, buildAppleAttestation, checkEdgePackageIsolation, createAppleDevice,
  createAttestAuthority, createTestDurableNamespace, MockDurableStorage, TEST_TEAM,
} from "@kulo/edge-core/test-fixtures";
import workerDefault, {
  createCloudflareSignalWorkerHandler, HubSignalRoomDurableObject, SignalAuthDurableObject,
  type CfDurableObjectNamespace, type CfDurableObjectState, type CfWebSocket, type CfWebSocketPair,
  type CfWebSocketRequestResponsePair, type CloudflareSignalWorkerEnv,
} from "../src/adapters/cloudflare-worker.js";
import { createNodeP2pSignalServer, NodeSignalRoomBroker } from "../src/adapters/node-server.js";
import { NodeSqliteSignalStore } from "../src/adapters/node-sqlite-store.js";
import {
  APPLE_APP_ATTEST_ROOT_PEM, base64UrlEncode, buildHubGrantVoucherMessage, buildHubRevokeProofMessage,
  buildHubWsProofMessage, buildPairingAttestClientData, buildSignalAttestClientData,
  computePairingJoinSecretHash, createConfiguredSignalHandler, deriveRoomId, deriveSignalDeviceHash,
  PAIRING_SESSION_TTL_MS, parseSealKeyRing, PRODUCTION_SIGNAL_TOKEN_TTL_MS, resolveIceConfig,
  SANDBOX_SIGNAL_TOKEN_TTL_MS, SIGNAL_ACTIVE_WINDOW_MS, unsealSignalToken,
  type SignalEnv, type SignalSocketAttachment,
} from "../src/index.js";

const NOW = Date.UTC(2026, 2, 15, 12, 0, 0);
const SEAL_SETTING = "k1:" + Buffer.alloc(32, 0x51).toString("base64url");
const DEV_SECRET = Buffer.alloc(32, 0x67).toString("base64url");
const SAMPLE_SPKI = "ab".repeat(32);

async function createHubRoomIdentity() {
  const pair = generateKeyPairSync("ed25519");
  const spki = pair.publicKey.export({ type: "spki", format: "der" });
  const roomPublicKey = spki.subarray(spki.length - 32).toString("base64url");
  const roomId = await deriveRoomId(roomPublicKey);
  const sig = (data: Uint8Array) => sign(null, Buffer.from(data), pair.privateKey).toString("base64url");
  return {
    roomId, roomPublicKey,
    signVoucher: (f: Parameters<typeof buildHubGrantVoucherMessage>[0]) => sig(buildHubGrantVoucherMessage(f)),
    signWsProof: (f: { clusterEpoch: number; ts: number; nonce: string }) => `${f.ts}.${f.nonce}.${sig(buildHubWsProofMessage({ roomId, ...f }))}`,
    signRevoke: (f: Omit<Parameters<typeof buildHubRevokeProofMessage>[0], "roomId">) => sig(buildHubRevokeProofMessage({ roomId, ...f })),
  };
}

function createPlayIntegritySigner(kid = "google-pi-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const digest = randomBytes(32);
  return {
    certDigestHex: digest.toString("hex"),
    certDigestB64Url: digest.toString("base64url"),
    publicJwk: { kid, kty: "EC" as const, crv: "P-256" as const, x: jwk.x!, y: jwk.y!, alg: "ES256" as const },
    buildSignalToken(opts: { challenge: string; roomId: string; deviceId: string; env: SignalEnv; now: number; overrides?: Record<string, unknown> }) {
      const cd = buildSignalAttestClientData({ ...opts, platform: "android", bundleId: "io.kulo.app" });
      const nonce = base64UrlEncode(createHash("sha256").update(cd).digest());
      const h = Buffer.from(JSON.stringify({ alg: "ES256", kid })).toString("base64url");
      const b = Buffer.from(JSON.stringify({
        requestDetails: { requestPackageName: "io.kulo.app", nonce, timestampMillis: String(opts.now) },
        appIntegrity: { appRecognitionVerdict: "PLAY_RECOGNIZED", packageName: "io.kulo.app", certificateSha256Digests: [digest.toString("base64url")] },
        deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_DEVICE_INTEGRITY"] }, ...opts.overrides,
      })).toString("base64url");
      const s = sign("sha256", Buffer.from(`${h}.${b}`), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
      return `${h}.${b}.${s}`;
    },
  };
}

class MockCfWs implements CfWebSocket {
  peer?: MockCfWs;
  accepted = false; closed = false; closeCode?: number; closeReason?: string;
  received: string[] = []; attachment: unknown = null; onClosePeer?: () => void;
  accept() { this.accepted = true; }
  serializeAttachment(v: unknown) { this.attachment = structuredClone(v); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  send(data: string) { if (!this.closed) this.peer?.received.push(data); }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = true; this.closeCode = code; this.closeReason = reason;
    if (this.peer && !this.peer.closed) { this.peer.closed = true; this.peer.closeCode = code; this.peer.closeReason = reason; }
    this.onClosePeer?.();
  }
}

interface RoomShard {
  storage: MockDurableStorage; sockets: Map<MockCfWs, Set<string>>;
  autoResponse?: CfWebSocketRequestResponsePair; actor: HubSignalRoomDurableObject;
  hibernateAndRebuild(): HubSignalRoomDurableObject;
}

const upgradeSockets = new WeakMap<Response, MockCfWs>();
const clientSocket = (res: Response) => {
  const ws = upgradeSockets.get(res);
  if (!ws) throw new Error("Expected mock upgraded WS");
  return ws;
};

function createMockCfEnv(opts: { now: () => number; env?: Partial<CloudflareSignalWorkerEnv> }) {
  const SIGNAL_AUTH = createTestDurableNamespace(ctx => new SignalAuthDurableObject(ctx), { freshActorPerCall: true });
  const roomShards = new Map<string, RoomShard>();
  const roomVisits: string[] = [];
  let env!: CloudflareSignalWorkerEnv;

  function makeActor(shard: RoomShard): HubSignalRoomDurableObject {
    const state: CfDurableObjectState = {
      storage: shard.storage, blockConcurrencyWhile: op => op(),
      acceptWebSocket: (ws, tags = []) => {
        const s = ws as MockCfWs; s.accept(); shard.sockets.set(s, new Set(tags));
        s.onClosePeer = () => { shard.sockets.delete(s); };
      },
      getWebSockets: tag => {
        const out: CfWebSocket[] = [];
        for (const [s, t] of shard.sockets) { if (s.closed) shard.sockets.delete(s); else if (!tag || t.has(tag)) out.push(s); }
        return out;
      },
      setWebSocketAutoResponse: p => { shard.autoResponse = p; },
    };
    return new HubSignalRoomDurableObject(state, env, {
      now: opts.now,
      createWebSocketPair: () => {
        const c = new MockCfWs(), s = new MockCfWs();
        c.peer = s; s.peer = c;
        return { 0: c, 1: s } as CfWebSocketPair;
      },
      createUpgradeResponse: client => {
        const r = new Response(null, { status: 200, headers: { "x-mock-ws-upgrade": "101" } });
        upgradeSockets.set(r, client as MockCfWs);
        return r;
      },
    });
  }

  function getRoomShard(name: string): RoomShard {
    let shard = roomShards.get(name);
    if (!shard) {
      shard = {
        storage: new MockDurableStorage(), sockets: new Map(), actor: undefined as unknown as HubSignalRoomDurableObject,
        hibernateAndRebuild() { this.actor = makeActor(this); return this.actor; },
      };
      shard.actor = makeActor(shard);
      roomShards.set(name, shard);
    }
    return shard;
  }

  const SIGNAL_ROOM: CfDurableObjectNamespace = {
    idFromName: n => n,
    get: id => ({ fetch: req => { roomVisits.push(String(id)); return getRoomShard(String(id)).actor.fetch(req); } }),
  };
  env = {
    APPLE_TEAM_ID: TEST_TEAM, SIGNAL_SEAL_KEYS: SEAL_SETTING, ATTEST_MODE: "strict",
    ALLOW_SANDBOX_ATTEST: "true", SIGNAL_AUTH, SIGNAL_ROOM, ...opts.env,
  };
  return { env, roomVisits, getRoomShard };
}

async function jsonReq(handler: (r: Request) => Promise<Response>, path: string, opts: {
  method?: string; body?: unknown; headers?: Record<string, string>; ip?: string;
} = {}) {
  const headers = new Headers(opts.headers);
  if (opts.ip) headers.set("cf-connecting-ip", opts.ip);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  const resp = await handler(new Request("https://signal.kulo.dev" + path, {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"), headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  }));
  return { status: resp.status, body: await resp.json() as Record<string, unknown> };
}

function wsConnect(handler: (r: Request) => Promise<Response>, path: string, opts: {
  token?: string; clusterEpoch?: number; hubProof?: string;
} = {}) {
  const headers = new Headers({ upgrade: "websocket" });
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.clusterEpoch !== undefined) headers.set("x-kulo-cluster-epoch", String(opts.clusterEpoch));
  if (opts.hubProof) headers.set("x-kulo-hub-proof", opts.hubProof);
  return handler(new Request("https://signal.kulo.dev" + path, { method: "GET", headers }));
}

const sendClient = (shard: RoomShard, ws: MockCfWs, msg: string | ArrayBuffer) => shard.actor.webSocketMessage(ws.peer!, msg);

async function issueSecretGrant(
  handler: (r: Request) => Promise<Response>, hub: Awaited<ReturnType<typeof createHubRoomIdentity>>,
  deviceId: string, keyId: string, clock: number, roomEpoch = 1,
) {
  const ch = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
  const voucherExp = clock + 5 * 60_000;
  const res = await jsonReq(handler, "/v1/signal/grant", {
    headers: { "x-kulo-signal-register-secret": DEV_SECRET },
    body: {
      attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app", keyId, attestationObject: "AA",
      challenge: ch, env: "production", roomId: hub.roomId, roomPublicKey: hub.roomPublicKey,
      hubId: "hub-primary", deviceId, spkiSHA256: SAMPLE_SPKI, roomEpoch, voucherExp,
      hubGrantVoucher: hub.signVoucher({ roomId: hub.roomId, hubId: "hub-primary", deviceId, spkiSHA256: SAMPLE_SPKI, roomEpoch, voucherExp }),
    },
  });
  expect(res.status).toBe(200);
  return res.body as { clientSignalToken: string; hubSignalToken: string; grantGeneration: number; expiresAt: number };
}

describe("Ed25519 room ownership + dual-factor hardware attestation", () => {
  it("pins Apple Root CA and completes Apple App Attest grant, raw assertion renewal, and stale counter 409", async () => {
    expect(new X509Certificate(APPLE_APP_ATTEST_ROOT_PEM).fingerprint256.replaceAll(":", "").toLowerCase())
      .toBe("1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932");
    const clock = NOW, authority = createAttestAuthority(), device = createAppleDevice(), hub = await createHubRoomIdentity();
    const mock = createMockCfEnv({ now: () => clock });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock, trustedRoots: [authority.root] });
    expect(await jsonReq(handler, "/healthz")).toEqual({ status: 200, body: { ok: true, attestMode: "strict", ready: true } });

    const deviceId = "device-0011223344556677", voucherExp = clock + 5 * 60_000;
    const base = {
      attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app", keyId: device.keyId,
      env: "production", roomId: hub.roomId, roomPublicKey: hub.roomPublicKey, hubId: "hub-alpha", deviceId,
      spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
      hubGrantVoucher: hub.signVoucher({ roomId: hub.roomId, hubId: "hub-alpha", deviceId, spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp }),
    } as const;
    const reqGrant = async (proof: (cd: Uint8Array) => Record<string, unknown>) => {
      const ch = (await jsonReq(handler, "/v1/challenge", { ip: "198.51.100.1" })).body.challenge as string;
      const cd = buildSignalAttestClientData({ challenge: ch, roomId: hub.roomId, deviceId, env: "production", platform: "ios", bundleId: "io.kulo.app" });
      return jsonReq(handler, "/v1/signal/grant", { ip: "198.51.100.1", body: { ...base, challenge: ch, ...proof(cd) } });
    };

    const g1 = await reqGrant(cd => ({ attestationObject: buildAppleAttestation(authority, device, { env: "production", bundleId: "io.kulo.app", clientData: cd }) }));
    expect(g1.status).toBe(200);
    expect(g1.body).toMatchObject({ grantGeneration: 1, expiresAt: clock + PRODUCTION_SIGNAL_TOKEN_TTL_MS });
    expect(g1.body.clientSignalToken).toMatch(/^kps1\.k1\./);
    expect(g1.body.hubSignalToken).toMatch(/^kps1\.k1\./);

    const g2 = await reqGrant(cd => ({ assertion: buildAppleAssertion(device, { bundleId: "io.kulo.app", clientData: cd, count: 1, raw: true }), includeHubToken: false }));
    expect(g2.status).toBe(200);
    expect(g2.body.grantGeneration).toBe(2);
    expect(g2.body.hubSignalToken).toBeUndefined();

    const stale = await reqGrant(cd => ({ assertion: buildAppleAssertion(device, { bundleId: "io.kulo.app", clientData: cd, count: 1 }) }));
    expect(stale).toEqual({ status: 409, body: { ok: false, code: "stale_assertion_counter" } });
  });

  it("blocks room hijack, tampered/expired vouchers, enforces <= 24h sandbox TTL, and blocks sandbox at edge with 0 DO wake", async () => {
    const clock = NOW, authority = createAttestAuthority(), dev = createAppleDevice();
    const victim = await createHubRoomIdentity(), attacker = await createHubRoomIdentity();
    const mock = createMockCfEnv({ now: () => clock });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock, trustedRoots: [authority.root] });
    const voucherExp = clock + 5 * 60_000, deviceId = "device-1111111111111111";
    const vFields = { roomId: victim.roomId, hubId: "hub-victim", deviceId, spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp };
    const attempt = async (patch: Record<string, unknown>) => {
      const ch = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
      const env = (patch.env as SignalEnv | undefined) ?? "production";
      const cd = buildSignalAttestClientData({ challenge: ch, roomId: victim.roomId, deviceId, env, platform: "ios", bundleId: "io.kulo.app" });
      return jsonReq(handler, "/v1/signal/grant", {
        body: {
          attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app", keyId: dev.keyId,
          attestationObject: buildAppleAttestation(authority, dev, { env, bundleId: "io.kulo.app", clientData: cd }),
          challenge: ch, env, roomPublicKey: victim.roomPublicKey, ...vFields, hubGrantVoucher: victim.signVoucher(vFields), ...patch,
        },
      });
    };

    for (const bad of [
      { roomPublicKey: attacker.roomPublicKey, hubGrantVoucher: attacker.signVoucher(vFields) },
      { hubGrantVoucher: attacker.signVoucher(vFields) },
      { spkiSHA256: "cd".repeat(32) },
      { voucherExp: clock - 1, hubGrantVoucher: victim.signVoucher({ ...vFields, voucherExp: clock - 1 }) },
    ]) {
      expect(await attempt(bad)).toMatchObject({ status: 401, body: { code: "invalid_voucher" } });
    }

    const sb = await attempt({ env: "sandbox" });
    expect(sb.status).toBe(200);
    expect(sb.body.expiresAt).toBe(clock + SANDBOX_SIGNAL_TOKEN_TTL_MS);
    const unsealed = await unsealSignalToken(await parseSealKeyRing(SEAL_SETTING), sb.body.clientSignalToken as string, clock);
    expect({ env: unsealed.env, ttl: unsealed.exp - unsealed.iat }).toEqual({ env: "sandbox", ttl: SANDBOX_SIGNAL_TOKEN_TTL_MS });

    const prodOnly = await createCloudflareSignalWorkerHandler({ ...mock.env, ALLOW_SANDBOX_ATTEST: "false" }, { now: () => clock, trustedRoots: [authority.root] });
    mock.roomVisits.length = 0;
    const blocked = await wsConnect(prodOnly, "/v1/room/ws", { token: sb.body.clientSignalToken as string });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ ok: false, code: "sandbox_disabled" });
    expect(mock.roomVisits).toEqual([]);
  });

  it("verifies Google Play Integrity 4-factor verdicts", async () => {
    const clock = NOW, pi = createPlayIntegritySigner(), hub = await createHubRoomIdentity();
    const mock = createMockCfEnv({
      now: () => clock,
      env: { PLAY_INTEGRITY_CERT_DIGESTS: pi.certDigestHex, PLAY_INTEGRITY_PUBLIC_KEYS: JSON.stringify({ keys: [pi.publicJwk] }) },
    });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });
    const voucherExp = clock + 5 * 60_000, deviceId = "device-android0001";
    const run = async (overrides?: Record<string, unknown>) => {
      const ch = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
      return jsonReq(handler, "/v1/signal/grant", {
        body: {
          attestPlatform: "google_play_integrity", platform: "android", bundleId: "io.kulo.app",
          keyId: "android-install-key-0123456789abcdef",
          integrityToken: pi.buildSignalToken({ challenge: ch, roomId: hub.roomId, deviceId, env: "production", now: clock, overrides }),
          challenge: ch, env: "production", roomId: hub.roomId, roomPublicKey: hub.roomPublicKey,
          hubId: "hub-alpha", deviceId, spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
          hubGrantVoucher: hub.signVoucher({ roomId: hub.roomId, hubId: "hub-alpha", deviceId, spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp }),
        },
      });
    };
    expect(await run()).toMatchObject({ status: 200, body: { grantGeneration: 1 } });
    for (const overrides of [
      { deviceIntegrity: { deviceRecognitionVerdict: ["MEETS_BASIC_INTEGRITY"] } },
      { appIntegrity: { appRecognitionVerdict: "UNRECOGNIZED_VERSION", packageName: "io.kulo.app", certificateSha256Digests: [pi.certDigestB64Url] } },
      { appIntegrity: { appRecognitionVerdict: "PLAY_RECOGNIZED", packageName: "io.kulo.app", certificateSha256Digests: [Buffer.alloc(32, 0x99).toString("base64url")] } },
    ]) {
      expect(await run(overrides)).toMatchObject({ status: 401, body: { code: "invalid_play_integrity" } });
    }
  });
});

describe("10-minute remote pairing room (anti-squat, IP limits, alarm cleanup)", () => {
  it("enforces joinSecretHash, 1-client slot, IP concurrency/hourly limits, and alarm deleteAll()", async () => {
    let clock = NOW;
    const authority = createAttestAuthority(), attacker = createAppleDevice(), legit = createAppleDevice();
    const mock = createMockCfEnv({ now: () => clock });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock, trustedRoots: [authority.root] });
    const secret = "secret-qr-preimage-128bit-xyz001", joinSecretHash = await computePairingJoinSecretHash(secret);
    const createSess = (ip: string) => jsonReq(handler, "/v1/pairing/session", { ip, body: { hubId: "hub-home", spkiSHA256: SAMPLE_SPKI, joinSecretHash } });

    const s1 = await createSess("203.0.113.10");
    expect(s1.status).toBe(200);
    expect(s1.body.expiresAt).toBe(clock + PAIRING_SESSION_TTL_MS);
    expect(s1.body.iceServers).toEqual([{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] }]);
    const sessionId = s1.body.sessionId as string, hubTok = s1.body.hubPairingToken as string;

    const s2 = await createSess("203.0.113.10");
    expect(s2.status).toBe(200);
    expect(await createSess("203.0.113.10")).toMatchObject({ status: 429, body: { code: "rate_limited" } });
    expect((await jsonReq(handler, "/v1/pairing/session", { method: "DELETE", headers: { authorization: `Bearer ${s2.body.hubPairingToken as string}` } })).status).toBe(200);
    expect(mock.getRoomShard(`pair:${s2.body.sessionId as string}`).storage.deleteAllCount).toBe(1);

    const join = async (dev: ReturnType<typeof createAppleDevice>, inviteProof: string, assertCount?: number) => {
      const ch = (await jsonReq(handler, "/v1/challenge")).body.challenge as string;
      const cd = buildPairingAttestClientData({ challenge: ch, sessionId, env: "production", platform: "ios", bundleId: "io.kulo.app" });
      return jsonReq(handler, "/v1/pairing/join", {
        body: {
          sessionId, inviteProof, challenge: ch, env: "production",
          attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app", keyId: dev.keyId,
          ...(assertCount === undefined
            ? { attestationObject: buildAppleAttestation(authority, dev, { env: "production", bundleId: "io.kulo.app", clientData: cd }) }
            : { assertion: buildAppleAssertion(dev, { bundleId: "io.kulo.app", clientData: cd, count: assertCount }) }),
        },
      });
    };

    expect(await join(attacker, "wrong-secret-guess-00000000000000")).toMatchObject({ status: 403, body: { code: "invalid_invite_proof" } });
    const joined = await join(legit, secret);
    expect(joined.status).toBe(200);
    expect(await join(attacker, secret, 1)).toMatchObject({ status: 409, body: { code: "pairing_slot_taken" } });

    expect((await wsConnect(handler, "/v1/room/ws", { token: hubTok })).status).toBe(401);
    const hubWs = clientSocket(await wsConnect(handler, "/v1/pairing/ws", { token: hubTok }));
    const cliWs = clientSocket(await wsConnect(handler, "/v1/pairing/ws", { token: joined.body.clientPairingToken as string }));
    const shard = mock.getRoomShard(`pair:${sessionId}`);
    await sendClient(shard, cliWs, JSON.stringify({ type: "dial_request", attemptId: "pair-1", ufrag: "u1", pwd: "p1", candidates: ["candidate:1 1 udp 1 1.2.3.4 4000 typ srflx"] }));
    expect(hubWs.received.some(m => JSON.parse(m).type === "dial_request")).toBe(true);

    clock += PAIRING_SESSION_TTL_MS;
    await shard.actor.alarm();
    expect([hubWs.closeCode, cliWs.closeCode, shard.storage.deleteAllCount, shard.storage.entries.size]).toEqual([4006, 4006, 1, 0]);

    for (let i = 0; i < 10; i++) {
      const r = await createSess("203.0.113.99");
      expect(r.status).toBe(200);
      await jsonReq(handler, "/v1/pairing/session", { method: "DELETE", headers: { authorization: `Bearer ${r.body.hubPairingToken as string}` } });
    }
    expect(await createSess("203.0.113.99")).toMatchObject({ status: 429, body: { code: "rate_limited" } });
  });
});

describe("Hibernation anti-amnesia, revocation, clusterEpoch 4010, and anti-relay hard locks", () => {
  it("supports multi-device revocation, epoch bump, clusterEpoch 4010 fencing, and edge pre-auth", async () => {
    const clock = NOW, hub = await createHubRoomIdentity();
    const mock = createMockCfEnv({ now: () => clock, env: { ATTEST_MODE: "secret", SIGNAL_REGISTER_SECRET: DEV_SECRET } });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });
    const keyA = Buffer.alloc(32, 0x11).toString("base64"), keyB = Buffer.alloc(32, 0x22).toString("base64");
    const gA = await issueSecretGrant(handler, hub, "device-aaaaaaaaaaaaaaaa", keyA, clock);
    const gB = await issueSecretGrant(handler, hub, "device-bbbbbbbbbbbbbbbb", keyB, clock);

    mock.roomVisits.length = 0;
    expect((await wsConnect(handler, "/v1/room/ws")).status).toBe(401);
    expect((await wsConnect(handler, "/v1/room/ws", { token: "kps1.k1.tampered" })).status).toBe(401);
    const badProof = await wsConnect(handler, "/v1/room/ws", {
      token: gA.hubSignalToken, clusterEpoch: 5, hubProof: hub.signWsProof({ clusterEpoch: 4, ts: clock, nonce: "nonce-1234567890abcdef" }),
    });
    expect(badProof.status).toBe(401);
    expect(await badProof.json()).toEqual({ ok: false, code: "invalid_hub_proof" });
    expect(mock.roomVisits).toEqual([]);

    const hub5 = clientSocket(await wsConnect(handler, "/v1/room/ws", {
      token: gA.hubSignalToken, clusterEpoch: 5, hubProof: hub.signWsProof({ clusterEpoch: 5, ts: clock, nonce: "nonce-1234567890abcdef" }),
    }));
    expect(hub5.closed).toBe(false);
    expect(JSON.parse(hub5.received[0]!)).toMatchObject({ type: "ice_config", roomEpoch: 1 });

    const stale4 = clientSocket(await wsConnect(handler, "/v1/room/ws", {
      token: gA.hubSignalToken, clusterEpoch: 4, hubProof: hub.signWsProof({ clusterEpoch: 4, ts: clock, nonce: "nonce-stale-1234567890" }),
    }));
    expect([stale4.closeCode, stale4.closeReason, hub5.closed]).toEqual([4010, "stale_cluster_epoch", false]);

    const cA = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: gA.clientSignalToken }));
    const cB = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: gB.clientSignalToken }));
    const hashA = await deriveSignalDeviceHash("apple_app_attest", keyA), revokeNonce = "revoke-nonce-0001-abcdef";
    const revokeBody = {
      hubSignalToken: gA.hubSignalToken, roomId: hub.roomId, roomPublicKey: hub.roomPublicKey,
      target: { deviceHash: hashA, grantGeneration: 1 }, ts: clock, nonce: revokeNonce,
      signature: hub.signRevoke({ targetDeviceHash: hashA, targetGrantGeneration: 1, ts: clock, nonce: revokeNonce }),
    };
    expect(await jsonReq(handler, "/v1/signal/revoke", { body: revokeBody })).toEqual({ status: 200, body: { ok: true, minRoomEpoch: 1, kickedCount: 1 } });
    expect([cA.closeCode, cA.closeReason, cB.closed, hub5.closed]).toEqual([4003, "grant_revoked", false, false]);
    expect(clientSocket(await wsConnect(handler, "/v1/room/ws", { token: gA.clientSignalToken })).closeCode).toBe(4003);
    expect((await jsonReq(handler, "/v1/signal/revoke", { body: revokeBody })).status).toBe(401);

    expect((await jsonReq(handler, "/v1/signal/revoke", { body: { clientSignalToken: gB.clientSignalToken } })).status).toBe(200);
    expect([cB.closeCode, hub5.closed]).toEqual([4003, false]);

    const bumpNonce = "bump-nonce-0002-abcdef01";
    const bump = await jsonReq(handler, "/v1/signal/revoke", {
      body: {
        hubSignalToken: gA.hubSignalToken, roomId: hub.roomId, roomPublicKey: hub.roomPublicKey, bumpRoomEpoch: true,
        ts: clock, nonce: bumpNonce, signature: hub.signRevoke({ bumpRoomEpoch: true, ts: clock, nonce: bumpNonce }),
      },
    });
    expect(bump).toEqual({ status: 200, body: { ok: true, minRoomEpoch: 2, kickedCount: 1 } });
    expect(hub5.closeCode).toBe(4003);
  });

  it("preserves rate limits, trickle caps, and expiry across Hibernation rebuild with ZERO hot-path SQLite writes", async () => {
    let clock = NOW;
    const hub = await createHubRoomIdentity();
    const customIce = [{ urls: ["stun:stun.kulo.example:3478", "turns:turn.kulo.example:5349?transport=tcp"], username: "u-temp", credential: "c-temp", expiresAt: clock + 3600_000 }];
    const mock = createMockCfEnv({
      now: () => clock,
      env: { ATTEST_MODE: "secret", SIGNAL_REGISTER_SECRET: DEV_SECRET, SIGNAL_ICE_SERVERS_JSON: JSON.stringify(customIce) },
    });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });
    const g = await issueSecretGrant(handler, hub, "device-hib0001", Buffer.alloc(32, 0x33).toString("base64"), clock);
    const hubWs = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: g.hubSignalToken }));
    const cliWs = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: g.clientSignalToken }));
    const shard = mock.getRoomShard(`room:${hub.roomId}`);

    expect(shard.autoResponse).toEqual({ request: "ping", response: "pong" });
    expect(JSON.parse(cliWs.received[0]!)).toMatchObject({ type: "ice_config", iceServers: customIce, expiresAt: clock + 3600_000 });
    expect(Buffer.byteLength(JSON.stringify(cliWs.peer!.attachment))).toBeLessThan(512);
    const puts0 = shard.storage.putCount;

    await sendClient(shard, cliWs, "ping");
    expect(cliWs.received.at(-1)).toBe("pong");
    expect((cliWs.peer!.attachment as SignalSocketAttachment).msgCount).toBe(0);

    await sendClient(shard, cliWs, JSON.stringify({ type: "dial_request", attemptId: "att-1", ufrag: "u", pwd: "p" }));
    for (let i = 0; i < 10; i++) await sendClient(shard, cliWs, JSON.stringify({ type: "trickle_candidate", attemptId: "att-1", candidate: `candidate:${i} 1 udp 1 1.2.3.4 ${5000 + i} typ srflx` }));
    expect(shard.storage.putCount).toBe(puts0);

    shard.hibernateAndRebuild();
    for (let i = 10; i < 18; i++) await sendClient(shard, cliWs, JSON.stringify({ type: "trickle_candidate", attemptId: "att-1", candidate: `candidate:${i} 1 udp 1 1.2.3.4 ${5000 + i} typ srflx` }));
    expect(hubWs.received.map(r => JSON.parse(r)).filter(f => f.type === "trickle_candidate")).toHaveLength(16);

    shard.hibernateAndRebuild();
    for (let i = 0; i < 11; i++) await sendClient(shard, cliWs, JSON.stringify({ type: "peer_status" }));
    expect(cliWs.closed).toBe(false);
    await sendClient(shard, cliWs, JSON.stringify({ type: "peer_status" }));
    expect([cliWs.closeCode, shard.storage.putCount]).toEqual([4002, puts0]);

    for (const [payload, code] of [
      [new Uint8Array([1, 2, 3, 4]).buffer, 1003],
      [JSON.stringify({ type: "trickle_candidate", attemptId: "a", candidate: "中".repeat(1400) }), 1009],
      [JSON.stringify({ type: "relay_blob", data: "nope" }), 4007],
    ] as const) {
      const s = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: g.clientSignalToken }));
      await sendClient(shard, s, payload);
      expect(s.closeCode).toBe(code);
    }

    const expWs = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: g.clientSignalToken }));
    shard.hibernateAndRebuild();
    clock = g.expiresAt;
    await sendClient(shard, expWs, JSON.stringify({ type: "peer_status" }));
    expect(expWs.closeCode).toBe(4001);
  });

  it("enforces 8-client cap (4005), replace (4004), 30s dial alarm, requireHubWsProof, seal rotation, TURN fallback, and Worker default", async () => {
    let clock = NOW;
    const hub = await createHubRoomIdentity();
    const rotated = `k1:${Buffer.alloc(32, 0x51).toString("base64url")},k2:${Buffer.alloc(32, 0x88).toString("base64url")}`;
    const mock = createMockCfEnv({
      now: () => clock,
      env: { ATTEST_MODE: "secret", SIGNAL_REGISTER_SECRET: DEV_SECRET, REQUIRE_HUB_WS_PROOF: "true", SIGNAL_SEAL_KEYS: rotated, SIGNAL_ACTIVE_SEAL_KID: "k2" },
    });
    const handler = await createCloudflareSignalWorkerHandler(mock.env, { now: () => clock });
    const g0 = await issueSecretGrant(handler, hub, "device-cap-0", Buffer.alloc(32, 0xa0).toString("base64"), clock);
    expect(g0.clientSignalToken).toMatch(/^kps1\.k2\./);
    await expect(unsealSignalToken(await parseSealKeyRing(rotated, "k2"), g0.clientSignalToken.replace(".k2.", ".k1."), clock)).rejects.toThrow("invalid_signal_token");

    mock.roomVisits.length = 0;
    const noProof = await wsConnect(handler, "/v1/room/ws", { token: g0.hubSignalToken, clusterEpoch: 1 });
    expect([noProof.status, await noProof.json(), mock.roomVisits]).toEqual([401, { ok: false, code: "invalid_hub_proof" }, []]);

    const clients: MockCfWs[] = [];
    for (let i = 0; i < 8; i++) {
      const g = i === 0 ? g0 : await issueSecretGrant(handler, hub, `device-cap-${i}`, Buffer.alloc(32, 0xa0 + i).toString("base64"), clock);
      const ws = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: g.clientSignalToken }));
      expect(ws.closed).toBe(false);
      clients.push(ws);
    }
    const g9 = await issueSecretGrant(handler, hub, "device-cap-8", Buffer.alloc(32, 0xa8).toString("base64"), clock);
    expect(clientSocket(await wsConnect(handler, "/v1/room/ws", { token: g9.clientSignalToken })).closeCode).toBe(4005);

    const replaced0 = clientSocket(await wsConnect(handler, "/v1/room/ws", { token: g0.clientSignalToken }));
    expect([clients[0]!.closeCode, replaced0.closed]).toEqual([4004, false]);

    const shard = mock.getRoomShard(`room:${hub.roomId}`);
    const hubWs = clientSocket(await wsConnect(handler, "/v1/room/ws", {
      token: g0.hubSignalToken, clusterEpoch: 1, hubProof: hub.signWsProof({ clusterEpoch: 1, ts: clock, nonce: "proof-nonce-0001-abcdef" }),
    }));
    expect(hubWs.closed).toBe(false);
    await sendClient(shard, replaced0, JSON.stringify({ type: "dial_request", attemptId: "win-1", ufrag: "u", pwd: "p" }));
    expect(shard.storage.alarmAt).toBe(clock + SIGNAL_ACTIVE_WINDOW_MS);
    shard.hibernateAndRebuild();
    clock += SIGNAL_ACTIVE_WINDOW_MS;
    await shard.actor.alarm();
    expect(replaced0.received.map(m => JSON.parse(m))).toContainEqual({ type: "dial_cancel", attemptId: "win-1", reason: "signal_window_timeout" });

    expect(resolveIceConfig([{ urls: ["turn:turn.example:3478"], username: "u", credential: "c", expiresAt: clock - 1 }], clock).iceServers)
      .toEqual([{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:53"] }]);
    expect((await workerDefault.fetch(new Request("https://signal.kulo.dev/healthz"), mock.env)).status).toBe(200);
    expect((await workerDefault.fetch(new Request("https://signal.kulo.dev/healthz"), {} as never)).status).toBe(503);
  });
});

describe("Node 22 SQLite + RFC 6455 WebSocket adapter & static isolation guard", () => {
  it("runs E2E HTTP + real RFC 6455 WS signaling on Node 22 with SQLite persistence across restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p2p-signal-node-")), dbPath = join(dir, "signal.sqlite");
    const store = new NodeSqliteSignalStore(dbPath), roomBroker = new NodeSignalRoomBroker({ authStore: store, sqliteStore: store });
    const { handler } = await createConfiguredSignalHandler({
      APPLE_TEAM_ID: TEST_TEAM, SIGNAL_SEAL_KEYS: SEAL_SETTING, ATTEST_MODE: "secret",
      SIGNAL_REGISTER_SECRET: DEV_SECRET, ALLOW_SANDBOX_ATTEST: "true",
    }, store, roomBroker);
    const server = createNodeP2pSignalServer({ handler, roomBroker });
    let roomId = "";
    try {
      await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
      const hub = await createHubRoomIdentity(); roomId = hub.roomId;
      const { challenge } = await (await fetch(`${base}/v1/challenge`)).json() as { challenge: string };
      const voucherExp = Date.now() + 5 * 60_000;
      const gResp = await fetch(`${base}/v1/signal/grant`, {
        method: "POST", headers: { "content-type": "application/json", "x-kulo-signal-register-secret": DEV_SECRET },
        body: JSON.stringify({
          attestPlatform: "apple_app_attest", platform: "ios", bundleId: "io.kulo.app",
          keyId: Buffer.alloc(32, 0x77).toString("base64"), attestationObject: "AA", challenge, env: "production",
          roomId, roomPublicKey: hub.roomPublicKey, hubId: "hub-node", deviceId: "device-node001",
          spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp,
          hubGrantVoucher: hub.signVoucher({ roomId, hubId: "hub-node", deviceId: "device-node001", spkiSHA256: SAMPLE_SPKI, roomEpoch: 1, voucherExp }),
        }),
      });
      const { clientSignalToken, hubSignalToken } = await gResp.json() as { clientSignalToken: string; hubSignalToken: string };

      const openWs = (path: string, headers: Record<string, string>) => new Promise<{
        socket: Socket; sendText(t: string): void; sendBin(b: Buffer): void; next(): Promise<{ opcode: number; payload: Buffer }>;
      }>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1", port, path,
          headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), ...headers },
        });
        req.on("error", reject).on("response", res => reject(new Error(`HTTP_${res.statusCode}`)));
        req.on("upgrade", (_res, socket, head) => {
          let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
          const q: { opcode: number; payload: Buffer }[] = [], wait: ((m: { opcode: number; payload: Buffer }) => void)[] = [];
          const drain = () => {
            while (buf.length >= 2) {
              const opcode = buf[0]! & 0x0f; let len = buf[1]! & 0x7f, off = 2;
              if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
              if (buf.length < off + len) return;
              const msg = { opcode, payload: Buffer.from(buf.subarray(off, off + len)) };
              buf = buf.subarray(off + len);
              const w = wait.shift(); if (w) w(msg); else q.push(msg);
            }
          };
          socket.on("data", (c: Buffer) => { buf = Buffer.concat([buf, c]); drain(); });
          drain();
          const send = (op: number, data: Buffer) => {
            const mask = randomBytes(4), out = Buffer.alloc(data.length);
            for (let i = 0; i < data.length; i++) out[i] = data[i]! ^ mask[i & 3]!;
            const hdr = data.length < 126 ? Buffer.from([0x80 | op, 0x80 | data.length]) : Buffer.from([0x80 | op, 0x80 | 126, data.length >> 8, data.length & 0xff]);
            socket.write(Buffer.concat([hdr, mask, out]));
          };
          resolve({
            socket, sendText: t => send(0x1, Buffer.from(t, "utf8")), sendBin: b => send(0x2, b),
            next: () => q.length ? Promise.resolve(q.shift()!) : new Promise(r => wait.push(r)),
          });
        });
        req.end();
      });

      await expect(openWs("/v1/room/ws", {})).rejects.toThrow("HTTP_401");
      const hubConn = await openWs("/v1/room/ws", { Authorization: `Bearer ${hubSignalToken}`, "X-Kulo-Cluster-Epoch": "2" });
      expect(JSON.parse((await hubConn.next()).payload.toString()).type).toBe("ice_config");
      hubConn.sendText("ping");
      expect((await hubConn.next()).payload.toString()).toBe("pong");

      const staleConn = await openWs("/v1/room/ws", { Authorization: `Bearer ${hubSignalToken}`, "X-Kulo-Cluster-Epoch": "1" });
      const sc = await staleConn.next();
      expect([sc.opcode, sc.payload.readUInt16BE(0)]).toEqual([0x8, 4010]);

      const cliConn = await openWs("/v1/room/ws", { Authorization: `Bearer ${clientSignalToken}` });
      expect(JSON.parse((await cliConn.next()).payload.toString()).type).toBe("ice_config");
      expect(JSON.parse((await hubConn.next()).payload.toString())).toMatchObject({ type: "peer_status", role: "client", online: true });
      cliConn.sendText(JSON.stringify({ type: "dial_request", attemptId: "node-1", ufrag: "uu", pwd: "pp" }));
      expect(JSON.parse((await hubConn.next()).payload.toString())).toMatchObject({ type: "dial_request", attemptId: "node-1", fromDeviceId: "device-node001" });
      cliConn.sendBin(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      expect((await cliConn.next()).payload.readUInt16BE(0)).toBe(1003);

      const bigConn = await openWs("/v1/room/ws", { Authorization: `Bearer ${clientSignalToken}` });
      await bigConn.next();
      bigConn.sendText(JSON.stringify({ type: "trickle_candidate", attemptId: "big-1", candidate: "x".repeat(4200) }));
      expect((await bigConn.next()).payload.readUInt16BE(0)).toBe(1009);
      for (const c of [hubConn, staleConn, cliConn, bigConn]) c.socket.destroy();
    } finally {
      roomBroker.stop(); await new Promise<void>(r => server.close(() => r())); store.close();
    }

    const reopened = new NodeSqliteSignalStore(dbPath);
    try {
      expect(await reopened.createRoomStorage(`room:${roomId}`).get("room_meta")).toMatchObject({ maxClusterEpoch: 2 });
      expect(await reopened.getAttestRecord(Buffer.alloc(32, 0x77).toString("base64"))).toMatchObject({ platform: "ios", grantGeneration: 1 });
    } finally { reopened.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("enforces Apache-2.0, zero runtime deps, @kulo/edge-core-only imports, zero node:/Buffer/process in Worker/core, and <= 900 LOC", () => {
    const check = checkEdgePackageIsolation(join(import.meta.dirname, ".."), { allowEdgeCore: true, minFiles: 9 });
    expect(check.violations).toEqual([]);
  });
});
