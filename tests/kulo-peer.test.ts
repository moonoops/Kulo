import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { buildPeer } from "../packages/env/scripts/build-peer.mjs";
import {
  collectDeviceSystemInfo, DevicePeerInUseError, DeviceRoleTransitions, installDevicePeer,
  localPeerProxyToken, readPeerConfig, savePeerConfig, startDevicePeer, type DevicePeerRuntime,
} from "@kulo/env";
import {
  decodeStreamChunk, encodeStreamChunk, formatDeviceChatInvitation, KULO_VERSION,
  type ClusterLocalStatusView, type ClusterTopology, type DevicePeerConfig,
  type DeviceRoleTransition, type EnvToHubControlMessage, type PeerConnectionEndpoint,
} from "@kulo/protocol";
import { findRunningDevicePeer } from "../packages/cli/src/device-launch.js";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { discoverLocalInstance, LocalInstanceOwner } from "../packages/env/src/local-instance.js";
import {
  activateStagedPeer, localPeerProof, pairingFingerprint,
  stageDevicePeer, stagedPeerForAction, updatePeerConfig,
} from "../packages/env/src/peer-config.js";
import { claimDevicePeer, discoverDevicePeer } from "../packages/env/src/peer-runtime-owner.js";
import type { StandbyHostBridge } from "../packages/env/src/peer.js";
import { createMediaHttpHandler } from "../packages/hub/src/media-http.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { createHubApiClient } from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const tmp = () => useTempDir("kulo-peer-");
const sendJson = (res: http.ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  return true;
};
const peerCfg = (hubUrl: string, deviceId = "peer-one", over: Partial<DevicePeerConfig> = {}): DevicePeerConfig =>
  makePeerConfig({ deviceId, name: "My laptop", hubUrl, clientToken: `client-only-${deviceId}`, envToken: `env-only-${deviceId}`, rootDir: tmp(), localPort: 0, ...over });

const mkStandby = (over: Partial<StandbyHostBridge> = {}): StandbyHostBridge => ({
  getStandbyPublicKey: () => undefined, getIdentityPublicKey: () => undefined,
  ensureSyncKeys: async () => ({ standbyPublicKey: "", identityPublicKey: "" }),
  configureStandby: () => {}, notifySyncAvailable: () => {}, syncForHandover: async () => {},
  getSyncStatus: () => ({ state: "synced", syncedGeneration: 1 }), canPromote: () => true,
  resolveClusterClientSecret: () => undefined, resolveClusterSyncSecret: () => undefined, isRevokedDevice: () => false,
  preparePromotion: async () => {}, readConflictNotice: () => null, clearConflictNotice: () => {},
  wipeStandby: async () => {}, close: async () => {}, ...over,
});

const mkCluster = (hubUrl: string): ClusterTopology => ({
  version: 1, hubId: "hub-real-uuid", epoch: 3, primaryNodeId: "local", preferredPrimaryNodeId: "local", updatedAt: Date.now(),
  hubs: [
    { nodeId: "local", name: "MacMini", role: "primary", priority: 0, online: true, urls: [hubUrl] },
    { nodeId: "peer-clustered", name: "MacBook", role: "standby", priority: 10, online: true, urls: [] },
  ],
});

async function startHttpWs(onHttp: http.RequestListener, onWs?: (ws: WebSocket, req: http.IncomingMessage) => void, wsPath?: string) {
  const srv = http.createServer(onHttp);
  const wss = onWs ? new WebSocketServer({ noServer: true }) : undefined;
  if (wss && onWs) {
    srv.on("upgrade", (req, sock, head) => {
      if (wsPath && req.url !== wsPath) {
        sock.destroy();
        return;
      }
      wss.handleUpgrade(req, sock, head, (ws) => onWs(ws, req));
    });
  }
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (wss) {
      for (const s of wss.clients) s.terminate();
      wss.close();
    }
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  };
  registerCleanup(close);
  return { srv, url: `http://127.0.0.1:${port}`, port, close };
}

async function freePort() {
  const s = await createMockHttpServer({});
  const p = s.port;
  await s.close();
  return p;
}

async function fakeHub(opts: { clientHttpStatus?: number; onRequest?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean | void } = {}) {
  const clients = new Set<WebSocket>();
  const envs = new Set<WebSocket>();
  const registrations: Record<string, unknown>[] = [];
  const requests: Array<{ authorization: string | undefined; cookie: string | undefined; url: string }> = [];
  const convos: string[] = [];
  const { url } = await startHttpWs(
    (req, res) => {
      requests.push({ authorization: req.headers.authorization, cookie: req.headers.cookie, url: req.url! });
      if (opts.onRequest?.(req, res)) return;
      sendJson(res, { items: [], conversations: convos }, opts.clientHttpStatus ?? 200);
    },
    (ws, req) => {
      if (req.url === "/ws/env") {
        envs.add(ws);
        ws.on("close", () => envs.delete(ws));
        ws.on("message", (raw) => {
          const data = JSON.parse(raw.toString("utf8"));
          registrations.push(data);
          ws.send(JSON.stringify({ type: "hub.registered", envId: data.envId }));
        });
      } else if (!req.headers.authorization?.startsWith("Bearer client-only-")) {
        ws.close(4001);
      } else {
        clients.add(ws);
        ws.on("close", () => clients.delete(ws));
        ws.on("message", (raw) => {
          convos.push(raw.toString("utf8"));
          for (const c of clients) c.send(JSON.stringify({ conversations: convos }));
        });
      }
    },
  );
  return { url, registrations, requests, envSockets: envs };
}

beforeEach(() => stubEnv({ KULO_PEER_CONFIG: path.join(tmp(), "connection.json") }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("joined device config & local access", () => {
  it("enforces file permissions, symlink refusal, system info, and single-origin pairing", async () => {
    const dir = tmp();
    const file = path.join(dir, "private", "connection.json");
    const cfg = peerCfg("http://127.0.0.1:7788");
    savePeerConfig(cfg, file);
    expect(readPeerConfig(file)).toEqual(cfg);
    if (process.platform !== "win32") {
      expect([fs.statSync(file).mode & 0o777, fs.statSync(path.dirname(file)).mode & 0o777]).toEqual([0o600, 0o700]);
      fs.chmodSync(file, 0o644);
      expect(() => readPeerConfig(file)).toThrow("0600");
    }
    const [target, link] = [path.join(dir, "target"), path.join(dir, "link.json")];
    fs.writeFileSync(target, "unchanged");
    fs.symlinkSync(target, link);
    expect(() => savePeerConfig(cfg, link)).toThrow("符号链接");
    expect(fs.readFileSync(target, "utf8")).toBe("unchanged");

    const info = collectDeviceSystemInfo();
    expect([info.hostname, info.platform, info.memoryBytes > 0, info.ips.some((ip) => ip.startsWith("127.") || ip === "::1"), new Set(info.ips).size])
      .toEqual([os.hostname(), process.platform, true, false, info.ips.length]);

    let retUrl = "";
    let pairBody: Record<string, unknown> | undefined;
    const srv = await createMockHttpServer((req) => {
      pairBody = req.json();
      return { version: 1, deviceId: "paired", name: "Paired laptop", hubUrl: retUrl, envToken: "paired-env-only", clientToken: "paired-client-only", rootDir: "~/Kulo" };
    });
    retUrl = srv.url;
    const f2 = path.join(dir, "paired.json");
    const paired = await installDevicePeer({ hubUrl: srv.url, inviteToken: "single-use-invitation", configPath: f2 });
    expect([paired.hubUrl, paired.rootDir, pairBody?.inviteToken]).toEqual([srv.url, path.join(os.homedir(), "Kulo"), "single-use-invitation"]);
    expect(pairBody?.info).toMatchObject({ hostname: os.hostname() });
    fs.rmSync(f2);
    retUrl = "https://different-host.invalid";
    await expect(installDevicePeer({ hubUrl: srv.url, inviteToken: "second", configPath: f2 })).rejects.toThrow("不同的服务地址");
    expect(fs.existsSync(f2)).toBe(false);
  });

  it("releases bad workspace listener, enforces single registration/proxy auth/streams, and blocks hostile requests", async () => {
    const port = await freePort();
    const bad = path.join(tmp(), "file");
    fs.writeFileSync(bad, "not a workspace");
    await expect(startDevicePeer({ ...peerCfg("http://127.0.0.1:9"), rootDir: bad }, { port })).rejects.toThrow();
    const rep = http.createServer();
    await new Promise<void>((r, j) => {
      rep.once("error", j);
      rep.listen(port, "127.0.0.1", r);
    });
    await new Promise<void>((r) => rep.close(() => r()));

    const hub = await fakeHub();
    const cfg = peerCfg(hub.url);
    savePeerConfig(cfg);
    const tok = "peer-test-local-auth";
    const launching = startDevicePeer(cfg, { port: 0, authToken: tok });
    await expect(startDevicePeer(cfg, { port: 0, authToken: tok })).rejects.toBeInstanceOf(DevicePeerInUseError);
    const finding = findRunningDevicePeer(cfg, 0, tok);
    const peer = await launching;
    registerCleanup(() => peer.close());
    await peer.ready;
    expect([await finding, await findRunningDevicePeer(cfg, 1, tok), hub.registrations.length])
      .toEqual([{ url: peer.url, authToken: tok }, { url: peer.url, authToken: tok }, 1]);
    await expect(findRunningDevicePeer(cfg, 0, "different-local-auth")).rejects.toThrow("管理密钥");
    await expect(findRunningDevicePeer(cfg, 0)).rejects.toThrow("管理密钥");
    await peer.close();

    const p2 = await startDevicePeer(cfg, { port: 0 });
    registerCleanup(() => p2.close());
    await p2.ready;
    const api = createHubApiClient(p2.url, p2.authToken);
    expect([await findRunningDevicePeer(cfg, 0, tok), await findRunningDevicePeer(cfg, 0)])
      .toEqual([{ url: p2.url, authToken: p2.authToken, omitLocalToken: true }, { url: p2.url, authToken: p2.authToken }]);
    expect(hub.registrations[0]).toMatchObject({ envId: cfg.deviceId, token: cfg.envToken, info: { hostname: os.hostname() } });

    const [r1, r2, r3, st] = await Promise.all([
      api.get("/api/topics", { token: null }),
      api.get("/api/topics?token=wrong", { token: "incoming-untrusted" }),
      api.get("/api/topics?token=ignored", { headers: { cookie: "untrusted=1" } }),
      api.get("/_kulo/peer-status"),
    ]);
    expect([r1.status, r2.status, r3.status, st.text.includes(cfg.envToken), st.text.includes(cfg.clientToken)])
      .toEqual([401, 401, 200, false, false]);
    expect(hub.requests.at(-1)).toEqual({ authorization: `Bearer ${cfg.clientToken}`, cookie: undefined, url: "/api/topics" });

    const b1 = await connectWsClient(`${p2.url}/ws/client`, { token: p2.authToken });
    await b1.close();
    expect(hub.envSockets.size).toBe(1);

    const leaked: Array<string | undefined> = [];
    const atk = await startHttpWs((req, res) => {
      leaked.push(req.headers.authorization);
      res.writeHead(200).end("x");
    });
    atk.srv.on("upgrade", (req, sock) => {
      leaked.push(req.headers.authorization);
      sock.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    });
    const before = hub.requests.length;
    const rawReq = (p: string, headers?: Record<string, string>) => new Promise<number | undefined>((res, rej) => {
      const r = http.request(p2.url, { path: p, headers }, (resp) => {
        resp.resume();
        res(resp.statusCode);
      });
      r.on("error", rej);
      r.end();
    });
    expect((await api.post("/api/topics", undefined, { token: null, headers: { origin: "https://untrusted.invalid" } })).status).toBe(403);
    expect(await rawReq("/api/topics", { host: "untrusted.invalid" })).toBe(403);
    const tgt = new URL(atk.url).host;
    const upg = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "MDEyMzQ1Njc4OWFiY2RlZg==" };
    for (const h of [undefined, upg]) {
      for (const p of [`/\\${tgt}/ws/client`, `//${tgt}/ws/client`, `/\\\\${tgt}/ws/client`]) expect(await rawReq(p, h)).toBe(403);
    }
    expect([leaked, hub.requests.length]).toEqual([[], before]);

    const peerB = await startDevicePeer(peerCfg(hub.url, "peer-b"));
    registerCleanup(() => peerB.close());
    await peerB.ready;
    const [wsA, wsB] = await Promise.all([
      connectWsClient(`${p2.url}/ws/client`, { token: p2.authToken }),
      connectWsClient(`${peerB.url}/ws/client`, { token: peerB.authToken }),
    ]);
    wsA.sendRaw("same conversation");
    expect([await wsA.nextJson(), await wsB.nextJson()]).toEqual([{ conversations: ["same conversation"] }, { conversations: ["same conversation"] }]);
    await p2.close();
    const f = path.join(tmp(), "connection.json");
    savePeerConfig(cfg, f);
    const resumed = await startDevicePeer(readPeerConfig(f)!);
    registerCleanup(() => resumed.close());
    await resumed.ready;
    expect((await createHubApiClient(resumed.url, resumed.authToken).get("/api/topics")).data).toEqual({ items: [], conversations: ["same conversation"] });
    expect(hub.registrations.filter((e) => e.envId === cfg.deviceId)).toHaveLength(3);
  });

  it("handles UI auth failure/recovery, slow HTTP, switchHub abort, cluster masking, and media cookie isolation", async () => {
    const avail = { clientHttpStatus: 401 };
    const hErr = await fakeHub(avail);
    const p401 = await startDevicePeer(peerCfg(hErr.url));
    registerCleanup(() => p401.close());
    await expect(p401.ready).rejects.toThrow("HTTP 401");
    expect((await createHubApiClient(p401.url, p401.authToken).get("/_kulo/peer-status")).data)
      .toMatchObject({ ready: false, error: "执行端已连接，但主脑拒绝了界面访问（HTTP 401）。" });
    await p401.close();

    avail.clientHttpStatus = 503;
    const p503 = await startDevicePeer(peerCfg(hErr.url, "peer-503"));
    registerCleanup(() => p503.close());
    await expect(p503.ready).rejects.toThrow("HTTP 503");
    const a503 = createHubApiClient(p503.url, p503.authToken);
    expect((await a503.get<{ ready: boolean }>("/_kulo/peer-status")).data.ready).toBe(false);
    avail.clientHttpStatus = 200;
    await vi.waitFor(async () => {
      const s = (await a503.get<{ ready: boolean; error?: string }>("/_kulo/peer-status")).data;
      expect([s.ready, s.error]).toEqual([true, undefined]);
    }, { timeout: 3_000, interval: 50 });
    expect(hErr.registrations).toHaveLength(2);

    const store = new KuloUploadStore(path.join(tmp(), "uploads"));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
    const owned = store.saveUpload({ name: "photo.png", mimeType: "image/png", bytes: png, ownerId: "peer-one" });
    const other = store.saveUpload({ name: "private.png", mimeType: "image/png", bytes: png, ownerId: "other-device" });
    const htmlArt = store.saveUpload({ name: "demo.html", mimeType: "text/html", bytes: Buffer.from("<h1>ok</h1>"), ownerId: "peer-one" });
    const mediaHttp = createMediaHttpHandler({
      uploads: store, authenticate: (r) => (r.headers.authorization === "Bearer client-only-peer-one" ? "peer-one" : undefined), canReadScope: () => false,
    });
    registerCleanup(() => mediaHttp.close());

    let hungArrived!: () => void;
    const hungReady = new Promise<void>((r) => (hungArrived = r));
    const hungRes: http.ServerResponse[] = [];
    registerCleanup(() => hungRes.forEach((r) => !r.writableEnded && r.destroy()));
    let upCookie: string | undefined;
    let upCleared = false;
    let localCleared = false;
    const hub = await fakeHub({
      onRequest(req, res) {
        const u = new URL(req.url ?? "/", `http://${req.headers.host}`);
        if (u.pathname === "/api/external-clients/connect") {
          setTimeout(() => !res.destroyed && sendJson(res, { connected: true, clientId: "codex:local" }), 350).unref();
          return true;
        }
        if (u.pathname === "/api/hang") {
          hungRes.push(res);
          hungArrived();
          return true;
        }
        if (u.pathname === "/api/media/session" || u.pathname.startsWith("/api/uploads")) {
          const orig = res.setHeader.bind(res);
          res.setHeader = ((k: string, v: number | string | readonly string[]) => {
            if (k.toLowerCase() === "set-cookie") upCookie = String(v);
            return orig(k, v);
          }) as typeof res.setHeader;
          void mediaHttp(req, res, u).then((ok) => !ok && !res.headersSent && res.writeHead(404).end());
          return true;
        }
        if (u.pathname === "/api/devices" && req.method === "GET") {
          return sendJson(res, {
            enabled: true, role: "joined", hubId: "hub-real-uuid", hubName: "MacMini",
            currentDeviceId: "peer-clustered", canManageHub: true, canManageStandby: true, hubUrls: ["http://192.0.2.2:7788"], devices: [],
          });
        }
        if (u.pathname === "/api/devices/cluster-status") {
          return sendJson(res, {
            enabled: true, role: "primary", primaryOnline: true,
            failbackOffer: { preferredNodeId: "local", preferredName: "MacMini", currentPrimaryNodeId: "peer-clustered", currentPrimaryName: "MacBook" },
            conflictBackupNotice: { backupPath: "/tmp/hub-conflict-backup", createdAt: 123, formerEpoch: 2, activeEpoch: 3, activePrimaryName: "MacMini" },
          });
        }
        if (u.pathname === "/api/devices/cluster-conflict-notice" && req.method === "DELETE") {
          upCleared = true;
          return sendJson(res, { ok: true });
        }
        return false;
      },
    });
    const hubB = await fakeHub({
      onRequest: (req, res) => (req.url === "/api/hang" ? sendJson(res, { hub: "B" }) : false),
    });

    const solo = await startDevicePeer(peerCfg(hub.url), { proxyConnectTimeoutMs: 100 });
    registerCleanup(() => solo.close());
    await solo.ready;
    const sApi = createHubApiClient(solo.url, solo.authToken);
    const [slow, health, unauth] = await Promise.all([
      sApi.post("/api/external-clients/connect", { kind: "codex", envId: "local" }),
      sApi.get("/api/health", { token: null }),
      sApi.get("/api/topics", { token: null }),
    ]);
    const soloSt = (await sApi.get<ClusterLocalStatusView>("/api/devices/cluster-status")).data;
    expect([slow.status, slow.data, health.status, health.data, unauth.status, soloSt.enabled, soloSt.role, soloSt.primaryOnline, soloSt.hubId, soloSt.primaryName])
      .toEqual([200, { connected: true, clientId: "codex:local" }, 200, { ok: true, version: KULO_VERSION }, 401, false, "peer", true, undefined, undefined]);

    const cPeer = await startDevicePeer(
      peerCfg(hub.url, "peer-clustered", { cluster: mkCluster(hub.url) }),
      { allowLeave: true, standbyHost: mkStandby({ clearConflictNotice: () => (localCleared = true) }) },
    );
    registerCleanup(() => cPeer.close());
    await cPeer.ready;
    const cApi = createHubApiClient(cPeer.url, cPeer.authToken);
    expect((await cApi.get("/api/devices")).data).toMatchObject({ canManageHub: true, canManageStandby: true });
    expect((await cApi.get("/api/devices", { headers: { "x-forwarded-for": "203.0.113.42" } })).data).toMatchObject({ canManageHub: false, canManageStandby: false });
    expect((await cApi.get("/api/devices/cluster-status")).data).toMatchObject({
      enabled: true, hubId: "hub-real-uuid", nodeId: "peer-clustered", role: "peer", epoch: 3, primaryName: "MacMini",
      failbackOffer: { preferredNodeId: "local", preferredName: "MacMini" },
      conflictBackupNotice: { backupPath: "/tmp/hub-conflict-backup", activePrimaryName: "MacMini" },
    });
    expect([(await cApi.del("/api/devices/cluster-conflict-notice")).status, localCleared, upCleared]).toEqual([200, true, true]);

    expect((await sApi.post(`/api/media/session?token=${encodeURIComponent(solo.authToken)}`, undefined, { token: null })).status).toBe(401);
    const mint = await sApi.post("/api/media/session", undefined, { headers: { origin: solo.url } });
    const sc = mint.headers.get("set-cookie") ?? "";
    const ck = sc.split(";")[0]!;
    expect([mint.status, /^kulo_media=[a-f0-9]{48}; Path=\/api\/uploads\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/.test(sc), Boolean(upCookie), ck !== upCookie!.split(";")[0]])
      .toEqual([200, true, true, true]);

    const mGet = (p: string, h: Record<string, string> = {}) => fetch(`${solo.url}${p}`, { headers: { cookie: ck, ...h } });
    const img = await mGet(`/api/uploads/${owned.id}`);
    const etag = img.headers.get("etag")!;
    const rng = await mGet(`/api/uploads/${owned.id}`, { range: "bytes=0-7" });
    const prev = await mGet(`/api/uploads/${htmlArt.id}/preview`);
    expect([
      img.status, Buffer.from(await img.arrayBuffer()).equals(png), rng.status, Buffer.from(await rng.arrayBuffer()).equals(png.subarray(0, 8)),
      (await mGet(`/api/uploads/${owned.id}/meta`)).status, prev.status, prev.headers.get("content-security-policy")?.includes("default-src"),
      (await mGet(`/api/uploads/${owned.id}`, { "if-none-match": etag })).status,
      (await mGet(`/api/uploads/${other.id}`)).status, (await mGet(`/api/uploads/${owned.id}`)).status,
    ]).toEqual([200, true, 206, true, 200, 200, true, 304, 403, 200]);

    for (const [p, m] of [["/api/uploads", "POST"], ["/api/media/session", "POST"], ["/api/devices", "GET"], ["/api/settings", "GET"]] as const) {
      expect((await sApi.request(m, p, { token: null, headers: { cookie: ck } })).status).toBe(401);
    }
    mediaHttp.revoke("peer-one");
    const rev = await mGet(`/api/uploads/${owned.id}`, { "if-none-match": etag });
    expect([rev.status, rev.headers.get("set-cookie")?.includes("Max-Age=0")]).toEqual([401, true]);

    const ck2 = ((await sApi.post("/api/media/session", undefined, { headers: { origin: solo.url } })).headers.get("set-cookie") ?? "").split(";")[0]!;
    expect((await fetch(`${solo.url}/api/uploads/${owned.id}`, { headers: { cookie: ck2 } })).status).toBe(200);
    const inflight = sApi.post("/api/hang");
    await hungReady;
    const t0 = Date.now();
    solo.switchHub(hubB.url);
    expect([(await inflight).status, Date.now() - t0 < 2_000, (await sApi.post("/api/hang")).data, (await fetch(`${solo.url}/api/uploads/${owned.id}`, { headers: { cookie: ck2 } })).status])
      .toEqual([503, true, { hub: "B" }, 401]);
  });

  it("installs standalone bundle outside workspace, enforces sandbox, and handles replacement rollback", async () => {
    const dir = tmp();
    const rtDir = path.join(dir, ".kulo/runtime");
    fs.mkdirSync(path.join(rtDir, "node_modules/@earendil-works"), { recursive: true });
    await buildPeer({ outfile: path.join(rtDir, "peer.mjs") });
    fs.rmSync(path.join(rtDir, "macos-worker-cleanup"), { force: true });
    for (const pkg of ["ws", "@earendil-works/pi-env"]) {
      fs.symlinkSync(fs.realpathSync(path.resolve("node_modules", pkg)), path.join(rtDir, "node_modules", pkg), "junction");
    }
    const localPort = await freePort();
    const cfg = { ...peerCfg("http://127.0.0.1", "installed-peer"), rootDir: "~/Kulo", localPort };
    let uiStatus = 200;
    let repPid: number | undefined;
    let rejectRep = false;
    let repDown = false;
    let aliveAtRedeem = false;
    let execWs: WebSocket | undefined;
    let execBytes = Buffer.alloc(0);
    let execErr: string | undefined;
    const pairSrv = await startHttpWs(
      (req, res) => {
        if (req.url === "/api/devices/pair" && repPid) {
          process.kill(repPid, 0);
          aliveAtRedeem = true;
          if (rejectRep) return sendJson(res, { error: "配对凭证已失效。" }, 401);
          cfg.deviceId = "replacement-peer";
          uiStatus = repDown ? 503 : 200;
        }
        sendJson(res, req.url === "/api/topics" ? { items: [] } : cfg, req.url === "/api/topics" ? uiStatus : 200);
      },
      (ws) => {
        execWs = ws;
        ws.on("message", (raw, bin) => {
          if (bin) {
            const f = decodeStreamChunk(raw as Buffer);
            if (f.streamId === 77) execBytes = Buffer.concat([execBytes, f.payload]);
            return;
          }
          const d = JSON.parse(raw.toString("utf8"));
          if (d.type === "env.register") ws.send(JSON.stringify({ type: "hub.registered", envId: d.envId }));
          if (d.type === "env.stream_closed" && d.streamId === 77) execErr = d.error || `Worker exited (${d.code})`;
        });
      },
    );
    cfg.hubUrl = pairSrv.url;
    const cfgPath = path.join(dir, ".kulo/connection.json");
    const entry = path.join(rtDir, "peer.mjs");
    const env = { ...process.env, HOME: dir, KULO_PEER_CONFIG: cfgPath };
    const runInst = async () => {
      const p = spawn(process.execPath, [entry, "install", "--hub", pairSrv.url, "--invite", "installation-invitation", "--config", cfgPath], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
      let diag = "";
      p.stderr.on("data", (c) => (diag += String(c)));
      return { code: (await once(p, "exit"))[0] as number | null, diag };
    };
    const pStatus = () => createHubApiClient(`http://127.0.0.1:${localPort}`, localPeerProxyToken(readPeerConfig(cfgPath)!))
      .get<{ pid: number; ready: boolean; deviceId: string; error?: string }>("/_kulo/peer-status").then((r) => r.data);

    const first = await runInst();
    const saved = readPeerConfig(cfgPath)!;
    expect(first.code, first.diag).toBe(0);
    expect(saved).toMatchObject({ deviceId: "installed-peer", hubUrl: pairSrv.url, rootDir: path.join(dir, "Kulo") });
    expect(saved.rootDir.startsWith(path.dirname(cfgPath) + path.sep)).toBe(false);
    let activePid = (await pStatus()).pid;
    const stopPeer = async () => {
      const pf = path.join(dir, ".kulo/peer.pid");
      const pid = fs.existsSync(pf) ? Number(fs.readFileSync(pf, "utf8")) : activePid;
      try {
        process.kill(pid, "SIGTERM");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
      }
      await vi.waitFor(() => expect(fs.existsSync(pf)).toBe(false), { timeout: 3_000, interval: 20 });
    };
    registerCleanup(stopPeer);
    expect([(await pStatus()).ready, fs.existsSync(path.join(dir, process.platform === "win32" ? ".kulo/bin/kulo.cmd" : ".local/bin/kulo"))]).toEqual([true, true]);

    if (process.platform === "darwin") {
      const wsDir = path.join(saved.rootDir, "table", "first-task");
      const outF = path.join(wsDir, "completed.txt");
      const dTok = "00112233445566778899aabbccddeeff";
      execWs!.send(JSON.stringify({ type: "hub.open_stream", streamId: 77, daemonToken: dTok, workspaceDir: wsDir }));
      await vi.waitFor(() => {
        if (execErr) throw new Error(execErr);
        expect(execBytes.toString("utf8")).toContain(`PI-ENV ${dTok}\n`);
      }, { timeout: 5_000, interval: 30 });
      const sendF = (id: number, data: Record<string, unknown>, pl = Buffer.alloc(0)) => {
        const j = Buffer.from(JSON.stringify(data));
        const b = Buffer.alloc(13 + j.length + pl.length);
        b.writeUInt32BE(b.length - 4, 0);
        b[4] = 1;
        b.writeUInt32BE(id, 5);
        b.writeUInt32BE(j.length, 9);
        j.copy(b, 13);
        pl.copy(b, 13 + j.length);
        execWs!.send(encodeStreamChunk(77, b));
      };
      sendF(1, { op: "hello", protocol: 1 });
      sendF(2, { op: "write", path: outF, parents: true }, Buffer.from("completed on the joined device"));
      await vi.waitFor(() => {
        if (execErr) throw new Error(execErr);
        expect(fs.readFileSync(outF, "utf8")).toBe("completed on the joined device");
      }, { timeout: 5_000, interval: 30 });
      const origCfg = fs.readFileSync(cfgPath, "utf8");
      sendF(3, { op: "write", path: cfgPath, parents: true }, Buffer.from("overwritten"));
      await vi.waitFor(() => {
        let off = execBytes.indexOf(0x0a) + 1;
        let denied = false;
        while (off + 13 <= execBytes.length) {
          const len = execBytes.readUInt32BE(off);
          if (off + 4 + len > execBytes.length) break;
          if (execBytes[off + 4] === 3 && execBytes.readUInt32BE(off + 5) === 3) denied = true;
          off += 4 + len;
        }
        expect(denied).toBe(true);
      }, { timeout: 5_000, interval: 30 });
      expect(fs.readFileSync(cfgPath, "utf8")).toBe(origCfg);
      execWs!.send(JSON.stringify({ type: "hub.close_stream", streamId: 77 }));
    }

    await stopPeer();
    uiStatus = 503;
    activePid = spawn(process.execPath, [entry, "start", "--config", cfgPath], { cwd: dir, env, stdio: "ignore" }).pid!;
    await vi.waitFor(async () => expect((await pStatus()).error).toContain("HTTP 503"), { timeout: 3_000, interval: 30 });
    repPid = activePid;
    rejectRep = true;
    const rej = await runInst();
    expect([rej.code, rej.diag.includes("请在目标主机重新复制邀请"), aliveAtRedeem, readPeerConfig(cfgPath)?.deviceId]).toEqual([1, true, true, "installed-peer"]);
    process.kill(activePid, 0);

    rejectRep = false;
    repDown = true;
    expect((await runInst()).code).toBe(1);
    const restored = await pStatus();
    expect([readPeerConfig(cfgPath)?.deviceId, restored.deviceId]).toEqual(["installed-peer", "installed-peer"]);
    activePid = repPid = restored.pid;
    repDown = false;
    uiStatus = 200;
    const ok = await runInst();
    expect(ok.code, ok.diag).toBe(0);
    const rep = await pStatus();
    activePid = rep.pid;
    expect([rep.deviceId, rep.ready, readPeerConfig(cfgPath)?.deviceId]).toEqual(["replacement-peer", true, "replacement-peer"]);
  });
});

describe("peer route upgrade & standby identity", () => {
  const [fb, lan, rep] = ["http://100.64.20.1:7788", "http://192.168.20.1:7788", "http://192.168.20.2:7788"];
  const fbEp: PeerConnectionEndpoint = { route: "tailscale", origin: fb };
  const lanEp: PeerConnectionEndpoint = { route: "lan", origin: lan };
  const [pin, repPin, hId, nId] = ["a".repeat(64), "b".repeat(64), "paired-hub", "primary"];

  function memoryNet() {
    registerCleanup(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    const servers = new Map<string, http.Server>();
    const socks = new Set<Duplex>();
    const dial = (o: Pick<http.ClientRequestArgs, "host" | "hostname" | "port">) => {
      const dst = servers.get(`${o.hostname ?? o.host}:${o.port}`);
      if (!dst) throw new Error(`Unknown dest ${o.hostname ?? o.host}:${o.port}`);
      const [c, s] = duplexPair();
      for (const [a, b] of [[c, s], [s, c]] as const) {
        socks.add(a);
        a.once("close", () => {
          socks.delete(a);
          setImmediate(() => b.destroy());
        });
        Object.assign(a, {
          remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: Number(o.port),
          setTimeout: () => a, setNoDelay: () => a, setKeepAlive: () => a, ref: () => a, unref: () => a, destroySoon: () => a.destroy(),
        });
      }
      dst.emit("connection", s);
      return c as net.Socket;
    };
    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(dial);
    vi.spyOn(net, "connect").mockImplementation(dial as typeof net.connect);
    vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server, ...args: unknown[]) {
      servers.set("127.0.0.1:37788", this);
      vi.spyOn(this, "address").mockReturnValue({ family: "IPv4", address: "127.0.0.1", port: 37788 });
      vi.spyOn(this, "close").mockImplementation((d) => {
        this.emit("close");
        d?.();
        return this;
      });
      queueMicrotask(() => (args.at(-1) as () => void)());
      return this;
    });
    const agent = new http.Agent();
    vi.stubGlobal("fetch", (inp: URL | string, init: RequestInit = {}) => new Promise<Response>((res, rej) => {
      const r = http.get(inp, { agent, headers: Object.fromEntries([...new Headers(init.headers)]), signal: init.signal ?? undefined }, (resp) => {
        const chunks: Buffer[] = [];
        resp.on("data", (c: Buffer) => chunks.push(c));
        resp.once("error", rej);
        resp.once("end", () => res(new Response(Buffer.concat(chunks), { status: resp.statusCode })));
      });
      r.once("error", rej);
    }));
    registerCleanup(() => {
      agent.destroy();
      for (const s of socks) s.destroy();
    });
    return servers;
  }

  async function routeFix(opts: { upgradeCheckIntervalMs?: number; rejectLan?: boolean; unsaved?: boolean; standbyHost?: StandbyHostBridge; standby?: DevicePeerConfig["standby"] } = {}) {
    const servers = memoryNet();
    const root = tmp();
    const file = path.join(root, "peer.json");
    const cfg: DevicePeerConfig = {
      version: 1, deviceId: "peer-one", name: "Peer", envToken: "fixture-env", clientToken: "fixture-client",
      hubUrl: fb, rootDir: path.join(root, "workspace"), publicAccess: { enabled: true, port: 9443, allowRelay: false },
      ...(opts.rejectLan ? { hubId: hId, hubSpkiSHA256: pin, hubEndpoints: [lanEp, fbEp] } : {}),
      ...(opts.standby ? { hubId: hId, standby: opts.standby } : {}),
    };
    const v1Tok = createHmac("sha256", cfg.clientToken).update(JSON.stringify(["kulo-local-peer-v1", cfg.deviceId, fb, "local-proxy-auth"])).digest("hex");
    if (!opts.unsaved) savePeerConfig(cfg, file);
    const held: http.ServerResponse[] = [];
    const probes: string[] = [];
    const handshakes: string[] = [];
    const logs: string[] = [];
    const closedPaths: string[] = [];
    const registered: Array<{ origin: string; socket: WebSocket; frame: Extract<EnvToHubControlMessage, { type: "env.register" }> }> = [];
    let advertised: PeerConnectionEndpoint[] = cfg.hubEndpoints ?? [fbEp];
    let topo: ClusterTopology | undefined;
    let probeWait: Promise<void> | undefined;
    const hub = http.createServer((req, res) => {
      const origin = `http://${req.headers.host}`;
      if (req.url === "/api/cluster/node/status") {
        probes.push(origin);
        void Promise.resolve(probeWait).then(() => res.end(JSON.stringify({ version: 1, hubId: hId, nodeId: nId, epoch: 1, active: true, role: "primary" })));
        return;
      }
      if (req.headers.authorization !== `Bearer ${cfg.clientToken}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/api/held-response") {
        res.write(origin);
        held.push(res);
      } else if (req.url === "/api/held-headers") held.push(res);
      else if (req.url === "/api/topics") res.end('{"items":[]}');
      else if (req.url === "/api/route") res.end(origin);
      else res.writeHead(404).end();
    });
    for (const o of [fb, lan, rep]) servers.set(new URL(o).host, hub);
    const wss = new WebSocketServer({ noServer: true });
    registerCleanup(() => wss.close());
    hub.on("upgrade", (req, sock, head) => {
      const origin = `http://${req.headers.host}`;
      if (req.url === "/ws/env") {
        handshakes.push(origin);
        if (origin === lan && opts.rejectLan) {
          sock.destroy();
          return;
        }
      }
      wss.handleUpgrade(req, sock, head, (ws) => {
        if (req.url === "/ws/env") {
          ws.on("message", (raw) => {
            const frame: EnvToHubControlMessage = JSON.parse(raw.toString());
            if (frame.type !== "env.register") return;
            if (opts.unsaved && !registered.length) expect(fs.existsSync(file)).toBe(false);
            registered.push({ origin, socket: ws, frame });
            const isRep = origin === rep;
            ws.send(JSON.stringify({
              type: "hub.registered", envId: frame.envId, hubId: hId, hubSpkiSHA256: isRep ? repPin : pin,
              hubEndpoints: isRep ? [{ route: "lan", origin: rep }] : advertised,
              hubInstanceId: isRep ? "instance-two" : "instance-one",
              ...(isRep ? {} : { cluster: topo, streamResumeSupported: true }),
            }));
          });
        } else {
          ws.once("close", () => closedPaths.push(req.url!));
          ws.on("message", (raw) => ws.send(`${origin} ${raw.toString()}`));
        }
      });
    });
    const rt = await startDevicePeer(cfg, {
      standbyHost: opts.standbyHost, configPath: file, port: 0, heartbeatIdleMs: 0,
      upgradeCheckIntervalMs: opts.upgradeCheckIntervalMs ?? 3_600_000, failoverProbeIntervalMs: 3_600_000, onLog: (m) => logs.push(m),
    });
    registerCleanup(() => rt.close());
    await rt.ready;
    const hdr = { authorization: `Bearer ${v1Tok}` };
    const get = (p: string) => fetch(new URL(p, rt.url), { headers: hdr });
    const browser = async (p: string) => {
      const u = new URL(p, rt.url);
      u.protocol = "ws:";
      const ws = new WebSocket(u, { headers: hdr });
      await once(ws, "open");
      return ws;
    };
    const advertiseLan = async () => {
      advertised = [lanEp, fbEp];
      topo = {
        version: 1, hubId: hId, primaryNodeId: nId, preferredPrimaryNodeId: nId, epoch: 1, updatedAt: 1,
        hubs: [
          { nodeId: nId, name: "Hub", role: "primary", online: true, priority: 0, urls: [fb, lan], endpoints: advertised, spkiSHA256: pin },
          { nodeId: "standby", name: "Standby", role: "standby", online: true, priority: 1, urls: [rep], spkiSHA256: repPin },
        ],
      };
      registered.at(-1)!.socket.send(JSON.stringify({ type: "hub.cluster_topology", topology: topo }));
      await vi.waitFor(() => expect(readPeerConfig(file)?.cluster).toEqual(topo));
    };
    return { rt, cfg, file, registered, closedPaths, probes, handshakes, logs, held, get, browser, advertiseLan, holdProbe: (p: Promise<void>) => (probeWait = p) };
  }

  const echo = async (ws: WebSocket, text: string) => {
    const r = once(ws, "message");
    ws.send(text);
    return (await r)[0].toString();
  };

  it.each([true, false])("registers standby TLS pin (alreadyAuthorized: %s)", async (already) => {
    const keys = { standbyPublicKey: "s".repeat(44), identityPublicKey: "i".repeat(44) };
    const standby = { enabled: true, syncToken: "fixture-warm-standby", publicKey: keys.standbyPublicKey };
    const ensureId = vi.fn(async (_id: string) => repPin);
    const standbyHost = mkStandby({
      getStandbyPublicKey: () => keys.standbyPublicKey, getIdentityPublicKey: () => keys.identityPublicKey,
      ensureSyncKeys: async () => keys, ensureStandbyMobileIdentity: ensureId,
      getSyncStatus: () => ({ state: "pending", syncedGeneration: 0 }), canPromote: () => false,
    });
    const { cfg, registered, rt } = await routeFix({ standbyHost, standby: already ? standby : undefined });
    if (!already) {
      expect([ensureId.mock.calls.length, registered[0]?.frame.mobileSpkiSHA256]).toEqual([0, undefined]);
      const busy = vi.spyOn(ExternalAgentService.prototype, "hasActiveRuns", "get").mockReturnValue(true);
      const topology: ClusterTopology = {
        version: 1, hubId: hId, primaryNodeId: nId, preferredPrimaryNodeId: nId, epoch: 1, updatedAt: 1,
        hubs: [
          { nodeId: nId, name: "Primary", role: "primary", online: true, priority: 0, urls: [fb] },
          { nodeId: cfg.deviceId, name: "Standby", role: "standby", online: true, priority: 1, urls: [] },
        ],
      };
      registered[0]!.socket.send(JSON.stringify({ type: "hub.cluster_topology", topology, standby }));
      await vi.waitFor(() => expect(ensureId).toHaveBeenCalledOnce());
      await rt.probeUpgradeNow();
      expect(registered).toHaveLength(1);
      busy.mockReturnValue(false);
      await rt.probeUpgradeNow();
      await vi.waitFor(() => expect(registered).toHaveLength(2));
    }
    expect(ensureId).toHaveBeenCalledExactlyOnceWith(hId);
    expect(registered.at(-1)?.frame.mobileSpkiSHA256).toBe(repPin);
  });

  it("handles unsaved profile, LAN upgrade drain, alias/primary switches, busy deferral, interval, and WS fallback", async () => {
    const f = await routeFix({ unsaved: true });
    expect(readPeerConfig(f.file)).toMatchObject({ ...f.cfg, hubId: hId, hubSpkiSHA256: pin, hubEndpoints: [fbEp] });
    const pub = { enabled: true, port: 9443, externalPort: 19443, allowRelay: false };
    updatePeerConfig((s) => ({ ...s, publicAccess: pub }), f.file);
    await f.advertiseLan();
    const c = await f.browser("/ws/client");
    const pend = f.get("/api/held-response");
    await vi.waitFor(() => expect(f.held).toHaveLength(1));
    expect(await echo(c, "before")).toBe(`${fb} before`);
    const closed = once(f.registered.at(-1)!.socket, "close");
    await f.rt.probeUpgradeNow();
    expect([f.probes.includes(lan), f.rt.getActiveHubUrl()]).toEqual([true, lan]);
    await vi.waitFor(() => expect(f.registered.at(-1)).toMatchObject({ origin: lan, frame: { hubInstanceId: "instance-one", token: f.cfg.envToken } }));
    expect((await closed)[0]).toBe(1012);
    f.held[0]!.end(" complete");
    const res = await pend;
    const lanWs = await f.browser("/ws/client");
    expect([res.status, await res.text(), await echo(c, "after"), await (await f.get("/api/route")).text(), await echo(lanWs, "new")])
      .toEqual([200, `${fb} complete`, `${fb} after`, lan, `${lan} new`]);
    expect(readPeerConfig(f.file)).toMatchObject({
      hubId: hId, hubUrl: lan, hubSpkiSHA256: pin, hubEndpoints: [lanEp, fbEp],
      envToken: f.cfg.envToken, clientToken: f.cfg.clientToken, publicAccess: pub,
    });

    f.rt.switchHub(lan);
    expect(await echo(c, "same-primary")).toBe(`${fb} same-primary`);
    f.rt.switchRouteOrigin(lan, repPin);
    expect(readPeerConfig(f.file)).toMatchObject({ hubUrl: lan, hubSpkiSHA256: repPin });

    const disc = once(lanWs, "close");
    const pH = f.get("/api/held-headers");
    await vi.waitFor(() => expect(f.held).toHaveLength(2));
    f.rt.switchHub(rep);
    expect([(await pH).status, (await disc)[0]]).toEqual([503, 1001]);
    expect(readPeerConfig(f.file)).toMatchObject({ hubUrl: rep, hubSpkiSHA256: repPin });
    await vi.waitFor(() => expect(f.registered.at(-1)?.origin).toBe(rep));
    expect(await (await f.get("/api/route")).text()).toBe(rep);
    await f.rt.close();

    const d = await routeFix();
    await d.advertiseLan();
    let relP!: () => void;
    d.holdProbe(new Promise<void>((r) => (relP = r)));
    const busy = vi.spyOn(ExternalAgentService.prototype, "hasActiveRuns", "get").mockReturnValue(false);
    const probing = d.rt.probeUpgradeNow();
    let voice!: WebSocket;
    try {
      await vi.waitFor(() => expect(d.probes).toContain(lan));
      voice = await d.browser("/api/voice/calls/one/socket");
    } finally {
      relP();
    }
    await probing;
    expect(d.rt.getActiveHubUrl()).toBe(fb);
    const prev = await d.browser("/ws/computer-preview");
    const vCl = once(voice, "close");
    voice.close();
    await vCl;
    await vi.waitFor(() => expect(d.closedPaths).toContain("/api/voice/calls/one/socket"));
    await d.rt.probeUpgradeNow();
    expect(d.rt.getActiveHubUrl()).toBe(fb);
    busy.mockReturnValue(true);
    const pCl = once(prev, "close");
    prev.close();
    await pCl;
    await vi.waitFor(() => expect(d.closedPaths).toContain("/ws/computer-preview"));
    await d.rt.probeUpgradeNow();
    expect(d.rt.getActiveHubUrl()).toBe(fb);
    busy.mockReturnValue(false);
    d.rt.probeConnection();
    await vi.waitFor(() => expect(d.rt.getActiveHubUrl()).toBe(lan));
    await d.rt.close();

    busy.mockReturnValue(true);
    const iv = await routeFix({ upgradeCheckIntervalMs: 40 });
    await iv.advertiseLan();
    expect(iv.rt.getActiveHubUrl()).toBe(fb);
    busy.mockReturnValue(false);
    await vi.waitFor(() => expect(iv.rt.getActiveHubUrl()).toBe(lan));
    await iv.rt.close();

    const rj = await routeFix({ rejectLan: true });
    expect([rj.probes[0], rj.handshakes, rj.logs.some((l) => /\b1006\b/.test(l)), rj.registered.map((e) => e.origin), await (await rj.get("/api/route")).text()])
      .toEqual([lan, [lan, fb], true, [fb], fb]);
    const nP = rj.probes.length;
    await rj.rt.probeUpgradeNow();
    expect([rj.probes.length, rj.rt.getActiveHubUrl()]).toEqual([nP, fb]);
    await rj.rt.close();
  });
});

describe("staged persistence, local peer ownership migration, & reassociation", () => {
  const addr = { address: "127.0.0.1", port: 17788, family: "IPv4" };
  const st = { role: "joined" as const, ready: true };
  const keep = <T extends { close(): void }>(o: T): T => {
    registerCleanup(() => o.close());
    return o;
  };
  const discTok = (p: DevicePeerConfig, t: string | undefined, f: string) =>
    discoverDevicePeer(p, t, f).then((r) => r?.url.searchParams.get("token"));

  function ownerFix() {
    const dir = tmp();
    const file = path.join(dir, "connection.json");
    const config: DevicePeerConfig = {
      version: 1, deviceId: "peer", name: "Peer", hubUrl: "https://a.example.test",
      rootDir: dir, clientToken: "fixture-client", envToken: "fixture-env",
    };
    const clustered: DevicePeerConfig = {
      ...config,
      cluster: {
        version: 1, hubId: "paired-hub", epoch: 1, primaryNodeId: "primary", preferredPrimaryNodeId: "primary",
        updatedAt: 1, hubs: [{ nodeId: "primary", name: "Primary", role: "primary", priority: 1, urls: [config.hubUrl], online: true }],
      },
    };
    return { file, config, clustered, scoped: { ...config, hubId: "paired-hub" } };
  }

  function oldInst(c: DevicePeerConfig, file: string, ver: 1 | 2) {
    const scope = ver === 1 ? [c.deviceId, c.hubUrl] : [c.cluster!.hubId, c.deviceId, path.resolve(c.rootDir)];
    const id = createHash("sha256").update(JSON.stringify([path.basename(file), ...scope])).digest("hex").slice(0, 32);
    const proof = (ch: string) => createHmac("sha256", c.clientToken).update(JSON.stringify([`kulo-local-peer-v${ver}`, ...scope, ch])).digest("hex");
    return { files: { directory: path.dirname(file), name: `peer-${id}`, identity: proof("instance-owner") }, token: proof("local-proxy-auth") };
  }

  function serveLoc(prove: (req: http.IncomingMessage, res: http.ServerResponse) => boolean) {
    vi.spyOn(http, "get").mockImplementation(((url: URL, o: http.RequestOptions, cb: (r: http.IncomingMessage) => void) => {
      const headers: Record<string, string> = {};
      const req = { url: url.pathname + url.search, headers: o.headers, socket: { localAddress: addr.address, remoteAddress: addr.address, localPort: addr.port } };
      if (!prove(req as http.IncomingMessage, { setHeader: (k: string, v: string) => (headers[k] = v) } as unknown as http.ServerResponse)) throw new Error("Rejected");
      queueMicrotask(() => cb({ statusCode: 200, headers, destroy() {} } as http.IncomingMessage));
      return new EventEmitter();
    }) as typeof http.get);
  }

  it.each([1, 2] as const)("discovers released v%i owner and preserves lease on contention", async (ver) => {
    const { config, file, clustered, scoped } = ownerFix();
    const rel = oldInst(clustered, file, ver);
    const old = keep(LocalInstanceOwner.acquire(rel.files, "busy"));
    old.publish(addr);
    serveLoc((req, res) => old.proveLocalIdentity(req, res, rel.token, st));
    for (const p of [scoped, clustered]) {
      expect(() => claimDevicePeer(p, file)).toThrow(DevicePeerInUseError);
      expect(await discTok(p, undefined, file)).toBe(rel.token);
    }
    keep(LocalInstanceOwner.acquire(oldInst(ver === 1 ? clustered : config, file, ver === 1 ? 2 : 1).files, "leaked"));
  });

  it("handles staged activation, CAS conflict, v1->v2 lease migration, contention rollback, and explicit token", async () => {
    const { config, file, clustered } = ownerFix();
    const pub = { enabled: false, port: 9443, allowRelay: false };
    const pairing = { ...config, publicAccess: pub };
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(pairing));
    const inv = { hubUrl: pairing.hubUrl, inviteToken: "fixture-invite", configPath: file };
    const orig = await stageDevicePeer(inv, "joining");
    const pending = path.join(`${file}.pending`, pairingFingerprint(inv));
    const rt = { hubUrl: "https://lan.test", hubId: "paired-hub", hubSpkiSHA256: "a".repeat(64), hubEndpoints: [{ origin: "https://lan.test", route: "lan" as const }], cluster: clustered.cluster };
    const standby = { enabled: true, syncToken: "fixture-sync-token", publicKey: "b".repeat(32) };
    expect(updatePeerConfig((s) => ({ ...s, ...rt, clientToken: "wrong-token", publicAccess: undefined }), file, orig)).toMatchObject({ ...rt, publicAccess: pub, clientToken: pairing.clientToken });
    expect(readPeerConfig(file)).toBeNull();
    const resumed = await stageDevicePeer(inv, "joining");
    expect([fetchSpy.mock.calls.length, stagedPeerForAction(file, "joining", orig.hubUrl), resumed, resumed.hubUrl]).toEqual([1, resumed, readPeerConfig(pending), rt.hubUrl]);
    updatePeerConfig((s) => ({ ...s, standby }), file, resumed);
    updatePeerConfig((s) => ({ ...s, hubEndpoints: [] }), file, orig);
    const snap = fs.readFileSync(pending);
    const code = [
      'import fs from "node:fs";',
      'import { activateStagedPeer } from "./packages/env/src/peer-config.ts";',
      'const { orig, file } = JSON.parse(fs.readFileSync(0, "utf8"));',
      'activateStagedPeer(orig, file);',
    ].join("\n");
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", code],
      { input: JSON.stringify({ orig, file }), encoding: "utf8", cwd: new URL("../", import.meta.url) },
    );
    expect(child.status, child.stderr).toBe(0);
    expect([fs.existsSync(pending), readPeerConfig(file)]).toEqual([false, { ...orig, ...rt, hubEndpoints: [], standby }]);
    activateStagedPeer(orig, file);
    fs.writeFileSync(pending, snap, { mode: 0o600 });
    activateStagedPeer(resumed, file);
    expect([fs.existsSync(pending), readPeerConfig(file)?.standby]).toEqual([false, standby]);

    const f2 = ownerFix();
    const oldP = { ...f2.config, clientToken: "older-client", envToken: "older-env" };
    const other = { ...f2.config, hubUrl: "https://other.test", envToken: "other-env" };
    savePeerConfig(oldP, f2.file);
    fetchSpy.mockImplementation(async (u) => Response.json(new URL(String(u)).origin === other.hubUrl ? other : f2.config));
    const stg1 = await stageDevicePeer({ hubUrl: f2.config.hubUrl, configPath: f2.file, inviteToken: "first" });
    const inv2 = { hubUrl: other.hubUrl, configPath: f2.file, inviteToken: "other" };
    await stageDevicePeer(inv2);
    const comp = path.join(`${f2.file}.pending`, pairingFingerprint(inv2));
    const compBytes = fs.readFileSync(comp);
    updatePeerConfig((s) => ({ ...s, hubId: f2.scoped.hubId }), f2.file, stg1);
    expect([fs.readFileSync(comp), readPeerConfig(f2.file)]).toEqual([compBytes, oldP]);
    const edited = updatePeerConfig((s) => ({ ...s, publicAccess: { enabled: false, port: 9449 } }), f2.file);
    expect(() => activateStagedPeer(stg1, f2.file)).toThrow("已被更新");
    expect([readPeerConfig(f2.file), fs.readFileSync(comp)]).toEqual([edited, compBytes]);

    const f3 = ownerFix();
    const upd = vi.fn((s: DevicePeerConfig) => ({ ...s, hubId: "learned" }));
    expect([updatePeerConfig(upd, f3.file, f3.config), upd.mock.calls.length, fs.existsSync(f3.file), fs.existsSync(`${f3.file}.pending`)]).toEqual([null, 0, false, false]);

    const fm = ownerFix();
    const [old1, stable] = [oldInst(fm.config, fm.file, 1), oldInst(fm.clustered, fm.file, 2)];
    expect([localPeerProxyToken(fm.config), localPeerProof(fm.config, "instance-owner")]).toEqual([old1.token, old1.files.identity]);
    for (const p of [fm.clustered, fm.scoped, { ...fm.scoped, hubUrl: "https://sw.test" }]) {
      expect([localPeerProxyToken(p), localPeerProof(p, "instance-owner")]).toEqual([stable.token, stable.files.identity]);
    }
    expect(localPeerProxyToken({ ...fm.scoped, hubId: "other-hub" })).not.toBe(stable.token);

    const owner = keep(claimDevicePeer(fm.config, fm.file));
    const unpub = owner.publish(addr);
    serveLoc((req, res) => owner.proveLocalIdentity(req, res, st));
    expect(owner.authToken).toBe(old1.token);
    owner.updateConfig(fm.scoped);
    const sw = { ...fm.scoped, hubUrl: "https://sw.test" };
    owner.updateConfig(sw);
    const curLeg = oldInst(sw, fm.file, 1);
    expect(owner.authToken).toBe(stable.token);
    for (const e of [old1, stable, curLeg]) {
      expect([owner.acceptsToken(e.token), (await discoverLocalInstance(e.files, "/_kulo/instance", e.token, 0))?.url.searchParams.get("token")]).toEqual([true, e.token]);
    }
    expect([owner.acceptsToken(fm.config.clientToken), await discTok(fm.scoped, old1.token, fm.file), await discTok(sw, old1.token, fm.file)])
      .toEqual([false, old1.token, old1.token]);
    await expect(discoverDevicePeer(sw, "unrelated-test-token", fm.file)).rejects.toThrow("管理密钥");
    for (const p of [fm.config, fm.scoped, fm.clustered, sw, { ...sw, hubId: undefined }]) expect(() => claimDevicePeer(p, fm.file)).toThrow(DevicePeerInUseError);
    const otherHub = { ...sw, hubId: "different-hub" };
    expect(() => owner.updateConfig(otherHub)).toThrow("身份已改变");
    expect(owner.acceptsToken(localPeerProxyToken(otherHub))).toBe(false);
    await expect(discoverDevicePeer(otherHub, undefined, fm.file)).rejects.toThrow("其他主脑");
    unpub();
    expect(fs.readdirSync(path.dirname(fm.file)).filter((n) => n.endsWith("-endpoint.json"))).toEqual([]);
    owner.close();
    expect(owner.acceptsToken(old1.token)).toBe(false);
    const restarted = keep(claimDevicePeer(sw, fm.file));
    expect([restarted.acceptsToken(curLeg.token), restarted.authToken]).toEqual([true, stable.token]);

    const fc = ownerFix();
    const o2 = keep(claimDevicePeer(fc.config, fc.file));
    o2.publish(addr);
    serveLoc((req, res) => o2.proveLocalIdentity(req, res, st));
    const next = { ...fc.scoped, hubUrl: "https://busy.test" };
    const busy = keep(LocalInstanceOwner.acquire(oldInst(next, fc.file, 1).files, "busy"));
    expect(() => o2.updateConfig(next)).toThrow(DevicePeerInUseError);
    expect([o2.authToken, o2.acceptsToken(oldInst(fc.clustered, fc.file, 2).token), (await discoverDevicePeer(fc.config, undefined, fc.file))?.status.ready])
      .toEqual([oldInst(fc.config, fc.file, 1).token, false, true]);
    keep(LocalInstanceOwner.acquire(oldInst(fc.clustered, fc.file, 2).files, "leaked")).close();
    busy.close();
    o2.updateConfig(next);
    expect(await discTok(next, undefined, fc.file)).toBe(o2.authToken);

    const fe = ownerFix();
    const tok = "custom-local-test";
    const o3 = keep(claimDevicePeer(fe.config, fe.file, tok));
    o3.publish(addr);
    serveLoc((req, res) => o3.proveLocalIdentity(req, res, st));
    o3.updateConfig(fe.scoped);
    expect(o3.authToken).toBe(tok);
    for (const p of [fe.config, fe.scoped]) {
      expect([o3.acceptsToken(localPeerProxyToken(p)), await discTok(p, tok, fe.file)]).toEqual([false, tok]);
      await expect(discoverDevicePeer(p, undefined, fe.file)).rejects.toThrow("管理密钥");
    }
    expect(vi.mocked(http.get).mock.calls.map(([u]) => String(u)).some((u) => u.includes(tok) || u.includes(fe.config.clientToken))).toBe(false);
  });

  async function remoteHub(rootDir: string) {
    const hubId = randomUUID();
    const tok = randomBytes(32).toString("base64url");
    const opts = { acceptsInvite: true, servesTopics: true, holdPair: undefined as Promise<void> | undefined };
    let pairCalls = 0;
    let expectedHubId: unknown;
    let origin = "";
    const cfg: DevicePeerConfig = {
      version: 1, deviceId: randomUUID(), name: "同一个设备名", hubUrl: "", rootDir, localPort: 0,
      clientToken: randomBytes(32).toString("hex"), envToken: randomBytes(32).toString("hex"),
    };
    let envWs: WebSocket | undefined;
    const srv = await startHttpWs(
      async (req, res) => {
        if (req.url === "/api/devices/pair" && req.method === "POST") {
          let body = "";
          for await (const c of req) body += c;
          pairCalls++;
          const inp = JSON.parse(body);
          expectedHubId = inp.expectedHubId;
          await opts.holdPair;
          if (!opts.acceptsInvite || inp.inviteToken !== tok) return sendJson(res, {}, 401);
          return sendJson(res, cfg);
        }
        if (req.headers.authorization !== `Bearer ${cfg.clientToken}`) return sendJson(res, {}, 401);
        if (req.url === "/api/devices") {
          sendJson(res, { enabled: true, role: "joined", hubId, currentDeviceId: cfg.deviceId, hubName: "同名主机", hubUrls: [origin], devices: [] });
        } else if (req.url === "/api/topics") sendJson(res, { items: [] }, opts.servesTopics ? 200 : 503);
        else sendJson(res, {}, 404);
      },
      (s) => s.on("message", (raw, bin) => {
        if (bin) return;
        const m = JSON.parse(raw.toString());
        if (m.type === "env.register" && m.envId === cfg.deviceId && m.token === cfg.envToken) {
          envWs = s;
          s.send(JSON.stringify({ type: "hub.registered", envId: cfg.deviceId }));
        }
      }),
      "/ws/env",
    );
    origin = srv.url;
    cfg.hubUrl = origin;
    return {
      cfg, opts, close: srv.close, pairCalls: () => pairCalls, expectedHubId: () => expectedHubId,
      inv: (id: string = hubId) => formatDeviceChatInvitation({ hubId: id, hubName: "同名主机", hubUrl: origin, inviteToken: tok }),
      async startWork() {
        const ws = envWs!;
        const opened = new Promise<void>((res, rej) => {
          const onM = (raw: Buffer, bin: boolean) => {
            if (bin) return;
            const m = JSON.parse(raw.toString());
            if (m.streamId !== 17) return;
            ws.off("message", onM);
            if (m.type === "env.stream_ready") res();
            else rej(new Error("Stream open failed"));
          };
          ws.on("message", onM);
        });
        ws.send(JSON.stringify({ type: "hub.open_stream", streamId: 17, daemonToken: randomUUID() }));
        await opened;
      },
    };
  }

  async function reFix() {
    const root = tmp();
    const oldHost = await remoteHub(path.join(root, "workspace"));
    const target = await remoteHub(oldHost.cfg.rootDir);
    const file = path.join(root, "connection.json");
    savePeerConfig(oldHost.cfg, file);
    const tok = randomBytes(32).toString("hex");
    let cur: DevicePeerRuntime | undefined;
    let port = 0;
    const startPeer = async (c: DevicePeerConfig) => {
      await cur?.close();
      cur = await startDevicePeer(c, { roleTransitions: roles, port, configPath: file, authToken: tok });
      port = cur.port;
      return cur;
    };
    const roles = new DeviceRoleTransitions({
      configPath: file, startPeer,
      startHub: () => {
        throw new Error("Must restore");
      },
    });
    registerCleanup(async () => {
      await roles.settled();
      await cur?.close();
    });
    const peer = await startPeer(oldHost.cfg);
    await peer.ready;
    const api = createHubApiClient(peer.url, tok);
    const post = (input: string, id: string, force = false, extra: Record<string, string> = {}) =>
      api.post<{ id?: string; code?: string; status?: string }>("/api/devices/join", { input, force }, { headers: { "x-kulo-transition-id": id, ...extra } });
    const waitRes = async (id: string) => {
      let state!: DeviceRoleTransition;
      await vi.waitFor(async () => {
        state = (await api.get<DeviceRoleTransition>(`/api/devices/role-transition?id=${id}`)).data;
        expect([state.id, state.status !== "switching"]).toEqual([id, true]);
      }, { timeout: 8_000, interval: 30 });
      return state;
    };
    const submit = async (input: string, id: string, force = false) => {
      const r = await post(input, id, force);
      expect([r.status, r.data.id]).toEqual([202, id]);
      return waitRes(id);
    };
    return { oldHost, target, file, submit, post, waitRes, api };
  }

  it("handles peer reassociation: current-hub, busy/proxy guards, rollback, concurrency, and offline hub", async () => {
    const f1 = await reFix();
    await f1.oldHost.startWork();
    expect([await f1.submit(f1.oldHost.inv(), "same"), f1.oldHost.pairCalls()]).toEqual([expect.objectContaining({ status: "ready" }), 0]);
    expect([await f1.submit(f1.target.inv(), "busy"), f1.target.pairCalls()]).toEqual([expect.objectContaining({ status: "failed", code: "local_tasks_running" }), 0]);
    expect((await f1.post(f1.target.inv(), "denied", true, { "x-forwarded-for": "192.0.2.1" })).status).toBe(403);
    f1.target.cfg.rootDir = path.join(f1.oldHost.cfg.rootDir, "unselected");

    let allowPair!: () => void;
    f1.target.opts.holdPair = new Promise((r) => (allowPair = r));
    try {
      const inp = f1.target.inv();
      expect((await f1.post(inp, "confirmed", true)).status).toBe(202);
      await vi.waitFor(() => expect(f1.target.pairCalls()).toBe(1));
      expect((await f1.post(inp, "confirmed", true)).data).toMatchObject({ id: "confirmed", status: "switching" });
      const comp = await f1.post(f1.oldHost.inv(), "other");
      expect([comp.status, comp.data.code, readPeerConfig(f1.file)?.deviceId]).toEqual([409, "role_switch_busy", f1.oldHost.cfg.deviceId]);
    } finally {
      allowPair();
    }
    expect(await f1.waitRes("confirmed")).toMatchObject({ status: "ready" });
    expect(readPeerConfig(f1.file)).toMatchObject({ deviceId: f1.target.cfg.deviceId, rootDir: f1.oldHost.cfg.rootDir });
    expect(await f1.submit(f1.target.inv(), "confirmed", true)).toMatchObject({ status: "ready" });
    expect([(await f1.post(f1.oldHost.inv(), "confirmed")).status, f1.target.pairCalls()]).toEqual([409, 1]);

    await f1.target.close();
    expect(await f1.submit(f1.target.inv(), "cur-offline")).toMatchObject({ status: "failed", code: "device_host_unreachable" });
    expect((await f1.api.get("/api/devices")).data).toMatchObject({ currentDeviceKnown: true, canSwitchRole: true, hubError: expect.any(String) });
    expect(await f1.submit(f1.oldHost.inv(), "recover-other")).toMatchObject({ status: "ready" });
    expect(readPeerConfig(f1.file)?.deviceId).toBe(f1.oldHost.cfg.deviceId);

    const f2 = await reFix();
    f2.target.opts.acceptsInvite = false;
    expect(await f2.submit(f2.target.inv(), "expired")).toMatchObject({ status: "failed", code: "device_invitation_invalid" });
    f2.target.opts.acceptsInvite = true;
    expect(await f2.submit(f2.target.inv("wrong-hub"), "mismatch")).toMatchObject({ status: "failed", code: "device_invitation_invalid" });
    expect([f2.target.expectedHubId(), readPeerConfig(f2.file)?.deviceId]).toEqual(["wrong-hub", f2.oldHost.cfg.deviceId]);
    f2.target.opts.servesTopics = false;
    expect(await f2.submit(f2.target.inv(), "unready")).toMatchObject({ status: "failed", code: "device_host_unreachable" });
    expect(readPeerConfig(f2.file)?.deviceId).toBe(f2.oldHost.cfg.deviceId);
    expect((await f2.api.get("/api/devices")).data).toMatchObject({ hubId: expect.any(String), currentDeviceId: f2.oldHost.cfg.deviceId, role: "joined" });
    const paired = f2.target.pairCalls();
    f2.target.opts.servesTopics = true;
    expect([await f2.submit(f2.target.inv(), "retry"), f2.target.pairCalls()]).toEqual([expect.objectContaining({ status: "ready" }), paired]);
  }, 40_000);
});
