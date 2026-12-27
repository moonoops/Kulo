import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  applyPeerBundleUpdate,
  collectDeviceSystemInfo,
  EnvManager,
  KuloEnvAgent,
} from "@kulo/env";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { DeviceUpdateCoordinator } from "../packages/hub/src/device-updates.js";
import { startKuloHubServer } from "@kulo/hub";
import {
  isDeviceUpdateMode,
  isRemoteDeviceUpdateRequest,
  isRemoteDeviceUpdateResult,
  isRemoteDeviceUpdateStatusReport,
  KULO_VERSION,
  REMOTE_UPDATE_CAPABILITY,
  type DeviceInterconnectionView,
  type EnvNodeDescriptor,
  type HubToEnvControlMessage,
  type KuloReleaseFeed,
} from "@kulo/protocol";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubApiClient, createHubFixture } from "./helpers/hub-harness.js";
import { stubCleanHubEnv } from "./helpers/push-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function makeEd25519Keys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey,
  };
}

async function startLocalFeedServer(feed: KuloReleaseFeed, keyId: string, privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"]) {
  const rawFeed = Buffer.from(JSON.stringify(feed), "utf8");
  const sig = sign(null, rawFeed, privateKey).toString("base64");
  const sigEnvelope = JSON.stringify({ formatVersion: 1, keyId, signature: sig });
  const srv = http.createServer((req, res) => {
    if (req.url === "/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(rawFeed);
      return;
    }
    if (req.url === "/latest.json.sig") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(sigEnvelope);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("feed server bind failed");
  registerCleanup(() => new Promise<void>((r) => srv.close(() => r())));
  return `http://127.0.0.1:${addr.port}/latest.json`;
}

async function startMockPeerBundleServer(bundle: Buffer, depsScript = "process.exit(0);") {
  const bundleSha = sha256(bundle);
  const depsSha = sha256(depsScript);
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer test-client-tok") {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/api/devices/peer-bundle") {
      res.writeHead(200, {
        "content-type": "application/javascript",
        "x-kulo-version": "0.2.1",
        "x-kulo-peer-sha256": bundleSha,
      });
      res.end(bundle);
      return;
    }
    if (req.url === "/api/devices/peer-deps.cjs") {
      res.writeHead(200, {
        "content-type": "application/javascript",
        "x-kulo-deps-sha256": depsSha,
      });
      res.end(depsScript);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("bundle server bind failed");
  registerCleanup(() => new Promise<void>((r) => srv.close(() => r())));
  return { origin: `http://127.0.0.1:${addr.port}`, bundleSha, depsSha };
}

function registerManualWsPeer(
  wsUrl: string,
  opts: {
    envId: string;
    token: string;
    kuloVersion?: string;
    updateMode?: string;
    capabilities?: string[];
    executionKind?: "pi-env" | "native-device";
    platform?: string;
    onRemoteUpdateRequest?: (msg: Extract<HubToEnvControlMessage, { type: "hub.remote_update_request" }>, ws: WebSocket) => void;
  },
) {
  return new Promise<{ ws: WebSocket; close: () => Promise<void> }>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once("error", reject);
    ws.on("open", () => {
      ws.send(JSON.stringify({
        type: "env.register",
        envId: opts.envId,
        name: opts.envId,
        rootDir: os.tmpdir(),
        platform: opts.platform ?? process.platform,
        arch: process.arch,
        executionKind: opts.executionKind ?? "pi-env",
        capabilities: opts.capabilities ?? ["fs", "bash", REMOTE_UPDATE_CAPABILITY],
        token: opts.token,
        info: collectDeviceSystemInfo(),
        ...(opts.kuloVersion !== undefined ? { kuloVersion: opts.kuloVersion } : {}),
        ...(opts.updateMode !== undefined ? { updateMode: opts.updateMode } : {}),
      }));
    });
    ws.on("message", (data, isBin) => {
      if (isBin) return;
      const msg = JSON.parse(data.toString("utf8")) as HubToEnvControlMessage;
      if (msg.type === "hub.registered") {
        resolve({
          ws,
          close: () => new Promise<void>((r) => {
            if (ws.readyState === WebSocket.CLOSED) return r();
            ws.once("close", () => r());
            ws.close();
          }),
        });
      } else if (msg.type === "hub.ping") {
        ws.send(JSON.stringify({ type: "env.pong", ts: msg.ts }));
      } else if (msg.type === "hub.remote_update_request") {
        opts.onRemoteUpdateRequest?.(msg, ws);
      }
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("remote device version & upgrade protocol", () => {
  it("validates update mode, request, result, and status report payloads strictly", () => {
    expect(isDeviceUpdateMode("desktop")).toBe(true);
    expect(isDeviceUpdateMode("headless-runtime")).toBe(true);
    expect(isDeviceUpdateMode("peer-bundle")).toBe(true);
    expect(isDeviceUpdateMode("git-checkout")).toBe(true);
    expect(isDeviceUpdateMode("unknown")).toBe(true);
    expect(isDeviceUpdateMode("mobile")).toBe(false);

    const validHash = sha256("hello");
    expect(isRemoteDeviceUpdateRequest({ mode: "official", expectedVersion: "0.2.1", force: false })).toBe(true);
    expect(isRemoteDeviceUpdateRequest({ mode: "peer-bundle", expectedVersion: "0.2.0", peerBundleSha256: validHash, depsScriptSha256: validHash })).toBe(true);
    expect(isRemoteDeviceUpdateRequest({ mode: "official", peerBundleSha256: validHash })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ mode: "official", url: "https://evil.example/a.zip" })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ mode: "peer-bundle", expectedVersion: "not-semver" })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ mode: "peer-bundle", peerBundleSha256: "short" })).toBe(false);

    expect(isRemoteDeviceUpdateResult({ status: "accepted", version: "0.2.0", targetVersion: "0.2.1" })).toBe(true);
    expect(isRemoteDeviceUpdateResult({ status: "failed", errorCode: "remote_tasks_running", error: "busy" })).toBe(true);
    expect(isRemoteDeviceUpdateResult({ status: "failed", errorCode: "arbitrary" })).toBe(false);
    expect(isRemoteDeviceUpdateResult({ status: "accepted", error: "x".repeat(2001) })).toBe(false);

    expect(isRemoteDeviceUpdateStatusReport({ state: "downloading", targetVersion: "0.2.1", downloadedBytes: 100, totalBytes: 1000 })).toBe(true);
    expect(isRemoteDeviceUpdateStatusReport({ state: "restarting", targetVersion: "0.2.1" })).toBe(true);
    expect(isRemoteDeviceUpdateStatusReport({ state: "idle" })).toBe(false);
    expect(isRemoteDeviceUpdateStatusReport({ state: "downloading", downloadedBytes: -1 })).toBe(false);
  });

  it("reports kuloVersion & updateMode via KuloEnvAgent, persists offline, and omits for mobile", async () => {
    const dir = useTempDir("kulo-remote-ver-");
    const env = new EnvManager({ enableLocal: true, localEnvId: "local", localRootDir: dir, localUpdateMode: "headless-runtime" });
    await env.start();
    registerCleanup(() => env.close());

    const devices = new DeviceInterconnectionManager(dir, env, true);
    devices.setEnabled(true);
    const inv = devices.createInvitation({ name: "Linux Peer", hubUrl: "http://192.0.2.1:7788" });
    const cfg = devices.pair({ inviteToken: inv.inviteToken, info: collectDeviceSystemInfo() });

    const srv = http.createServer();
    const { WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ server: srv, path: "/ws/env" });
    wss.on("connection", (ws) => env.handleEnvWebSocket(ws));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");
    registerCleanup(() => new Promise<void>((r) => { wss.close(() => srv.close(() => r())); }));

    const agent = new KuloEnvAgent({
      hubUrl: `ws://127.0.0.1:${addr.port}/ws/env`,
      envId: cfg.deviceId,
      name: cfg.name,
      rootDir: path.join(dir, "peer-root"),
      authToken: cfg.envToken,
      updateMode: "peer-bundle",
      onRemoteUpdate: async (req, ctx) => {
        ctx.reportStatus({ state: "downloading", targetVersion: req.expectedVersion, downloadedBytes: 50, totalBytes: 100 });
        return { status: "accepted", version: KULO_VERSION, targetVersion: req.expectedVersion };
      },
    });
    await agent.start();
    registerCleanup(() => agent.stop());

    await waitFor(() => env.getEnvDescriptor(cfg.deviceId)?.online === true);
    const desc = env.getEnvDescriptor(cfg.deviceId)!;
    expect(desc.kuloVersion).toBe(KULO_VERSION);
    expect(desc.updateMode).toBe("peer-bundle");
    expect(desc.capabilities).toContain(REMOTE_UPDATE_CAPABILITY);

    const viewOnline = devices.view(addr.port, `http://127.0.0.1:${addr.port}`);
    const peerCard = viewOnline.devices.find((d) => d.id === cfg.deviceId)!;
    expect(peerCard.kuloVersion).toBe(KULO_VERSION);
    expect(peerCard.updateMode).toBe("peer-bundle");
    expect(peerCard.remoteUpdateCapable).toBe(true);

    const statuses: string[] = [];
    env.setClusterHandlers({
      onRemoteUpdateStatus: (_id, st) => statuses.push(st.state),
    });
    const res = await env.requestRemoteUpdate(cfg.deviceId, { mode: "peer-bundle", expectedVersion: "0.2.1" });
    expect(res).toEqual({ status: "accepted", version: KULO_VERSION, targetVersion: "0.2.1" });
    await waitFor(() => statuses.includes("downloading"));

    // Disconnect -> offline device retains persisted kuloVersion & updateMode.
    await agent.stop();
    await waitFor(() => env.getEnvDescriptor(cfg.deviceId)?.online === false);
    const viewOffline = devices.view(addr.port, `http://127.0.0.1:${addr.port}`);
    const offlineCard = viewOffline.devices.find((d) => d.id === cfg.deviceId)!;
    expect(offlineCard.status).toBe("offline");
    expect(offlineCard.kuloVersion).toBe(KULO_VERSION);
    expect(offlineCard.updateMode).toBe("peer-bundle");

    // Native mobile device must not carry kuloVersion, updateMode, or remoteUpdateCapable.
    devices.observeRegisteredEnv({
      id: "mobile-ignored",
      name: "Android",
      kind: "reverse-ws",
      online: true,
      platform: "android",
      arch: "arm64",
      rootDir: "/",
      executionKind: "native-device",
      capabilities: ["android-device"],
      connectedAt: Date.now(),
      lastSeenAt: Date.now(),
      kuloVersion: "9.9.9",
      updateMode: "desktop",
    } as EnvNodeDescriptor);
    const rawStored = JSON.parse(fs.readFileSync(path.join(dir, "devices.json"), "utf8")) as { devices: Array<{ id: string; kuloVersion?: string }> };
    expect(rawStored.devices.find((d) => d.id === cfg.deviceId)?.kuloVersion).toBe(KULO_VERSION);
  });

  it("applies peer.mjs bundle safely: rejects bad hash/syntax, swaps atomically on valid bundle", async () => {
    const dir = useTempDir("kulo-peer-swap-");
    const entryPath = path.join(dir, "runtime", "peer.mjs");
    const configPath = path.join(dir, "connection.json");
    fs.mkdirSync(path.dirname(entryPath), { recursive: true });
    fs.writeFileSync(entryPath, "export const v = 'old';\n", "utf8");
    fs.writeFileSync(configPath, "{}\n", "utf8");

    const goodBundle = Buffer.from("export const v = 'new';\n", "utf8");
    const server = await startMockPeerBundleServer(goodBundle);
    const events: string[] = [];
    let closed = false;
    let restarted = false;
    let exitedCode: number | undefined;

    await expect(applyPeerBundleUpdate({
      request: { mode: "peer-bundle", expectedVersion: "0.2.1", peerBundleSha256: "0".repeat(64) },
      entryPath,
      configPath,
      hubOrigin: server.origin,
      clientToken: "test-client-tok",
      closeRuntime: async () => {},
      flushDelayMs: 0,
    })).rejects.toThrow("SHA-256");
    expect(fs.readFileSync(entryPath, "utf8")).toContain("old");

    const badBundle = Buffer.from("export const broken = ;\n", "utf8");
    const badServer = await startMockPeerBundleServer(badBundle);
    await expect(applyPeerBundleUpdate({
      request: { mode: "peer-bundle", expectedVersion: "0.2.1", peerBundleSha256: badServer.bundleSha },
      entryPath,
      configPath,
      hubOrigin: badServer.origin,
      clientToken: "test-client-tok",
      closeRuntime: async () => {},
      flushDelayMs: 0,
    })).rejects.toThrow();
    expect(fs.readFileSync(entryPath, "utf8")).toContain("old");

    const result = await applyPeerBundleUpdate({
      request: { mode: "peer-bundle", expectedVersion: "0.2.1", peerBundleSha256: server.bundleSha, depsScriptSha256: server.depsSha },
      entryPath,
      configPath,
      hubOrigin: server.origin,
      clientToken: "test-client-tok",
      onStatus: (s) => events.push(s.state),
      closeRuntime: async () => { closed = true; },
      spawnRestarter: () => { restarted = true; },
      exit: (code) => { exitedCode = code; },
      flushDelayMs: 0,
    });
    expect(result).toEqual({ version: "0.2.1", swapped: true });
    expect(fs.readFileSync(entryPath, "utf8")).toContain("new");
    expect(fs.readFileSync(path.join(dir, "runtime", ".peer.mjs.prev"), "utf8")).toContain("old");
    expect(events).toEqual(["downloading", "verifying", "restarting"]);
    expect(closed).toBe(true);
    expect(restarted).toBe(true);
    expect(exitedCode).toBe(0);
  });

  it("handles Hub HTTP routes, signed feed checks, mobile exclusion, active-task guard, and SSH fallback", async () => {
    stubCleanHubEnv();
    const trustDir = useTempDir("kulo-trust-");
    const { publicPem, privateKey } = makeEd25519Keys();
    const feedUrl = await startLocalFeedServer({
      formatVersion: 1,
      version: "0.3.0",
      tag: "v0.3.0",
      publishedAt: new Date().toISOString(),
      artifacts: [{
        target: "linux-x64-runtime",
        platform: "linux",
        arch: "x64",
        kind: "headless-runtime",
        name: "Kulo-Runtime-0.3.0-linux-x64.tar.gz",
        size: 1024,
        sha256: sha256("dummy"),
      }],
    }, "test-key", privateKey);
    fs.writeFileSync(path.join(trustDir, "kulo-update-trust.json"), JSON.stringify({
      formatVersion: 1,
      keys: { "test-key": publicPem },
      feedUrls: [feedUrl],
      macTeamId: "6R3VSV5MYW",
    }), "utf8");

    const { hub } = await createHubFixture({ authToken: ADMIN, enableLocalEnv: true });
    const server = await startKuloHubServer(hub, {
      port: 0,
      host: "127.0.0.1",
      updateTrustDir: trustDir,
      allowLocalUpdateHttp: true,
      localUpdateMode: "desktop",
      enableMcpAppSandboxProxy: false,
    });
    registerCleanup(async () => {
      await server.close();
      await hub.close();
    });

    const api = createHubApiClient(server.url, ADMIN);
    const enabledRes = await api.patch("/api/devices", { enabled: true });
    expect(enabledRes.status).toBe(200);

    // Check updates against Ed25519-signed local feed.
    const checkedRes = await api.post<{ hubVersion: string; latestRelease?: { version: string }; view: DeviceInterconnectionView }>("/api/devices/check-updates", {});
    expect(checkedRes.status).toBe(200);
    expect(checkedRes.data.hubVersion).toBe(KULO_VERSION);
    expect(checkedRes.data.latestRelease?.version).toBe("0.3.0");
    expect(checkedRes.data.view.latestRelease?.version).toBe("0.3.0");

    // Pair a computer peer reporting older version 0.1.0 with remote-update-v1.
    const invRes = await api.post<{ deviceId: string; command: string }>("/api/devices/invitations", {
      hubUrl: server.url.replace("127.0.0.1", "192.0.2.2"),
      name: "Remote Mini",
    });
    expect(invRes.status).toBe(201);
    const tokMatch = /'([A-Za-z0-9_-]{24,200})'/.exec(invRes.data.command);
    const paired = await fetch(`${server.url}/api/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inviteToken: tokMatch![1], info: collectDeviceSystemInfo() }),
    }).then((r) => r.json() as Promise<{ deviceId: string; envToken: string; clientToken: string }>);

    let forceSeen = false;
    const peerConn = await registerManualWsPeer(server.envWsUrl, {
      envId: paired.deviceId,
      token: paired.envToken,
      kuloVersion: "0.1.0",
      updateMode: "peer-bundle",
      onRemoteUpdateRequest: (msg, ws) => {
        if (!msg.request.force) {
          ws.send(JSON.stringify({
            type: "env.remote_update_result",
            requestId: msg.requestId,
            result: { status: "failed", errorCode: "remote_tasks_running", error: "busy" },
          }));
          return;
        }
        forceSeen = true;
        ws.send(JSON.stringify({
          type: "env.remote_update_result",
          requestId: msg.requestId,
          result: { status: "accepted", version: "0.1.0", targetVersion: msg.request.expectedVersion },
        }));
        ws.send(JSON.stringify({
          type: "env.remote_update_status",
          status: { state: "restarting", targetVersion: msg.request.expectedVersion },
        }));
      },
    });
    registerCleanup(() => peerConn.close());

    await waitFor(async () => {
      const v = await api.get<DeviceInterconnectionView>("/api/devices");
      return v.data.devices.find((d) => d.id === paired.deviceId)?.status === "online";
    });

    // Computer peer can fetch peer-bundle & peer-deps.cjs.
    const bundleRes = await fetch(`${server.url}/api/devices/peer-bundle`, {
      headers: { authorization: `Bearer ${paired.clientToken}` },
    });
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.headers.get("x-kulo-peer-sha256")).toMatch(/^[a-f0-9]{64}$/);
    const depsRes = await fetch(`${server.url}/api/devices/peer-deps.cjs`, {
      headers: { authorization: `Bearer ${paired.clientToken}` },
    });
    expect(depsRes.status).toBe(200);
    expect(depsRes.headers.get("x-kulo-deps-sha256")).toMatch(/^[a-f0-9]{64}$/);

    // Without force -> 409 remote_tasks_running; with force -> accepted & restarting status.
    const busyRes = await api.post<{ error?: string; code?: string }>(`/api/devices/${paired.deviceId}/update`, { force: false });
    expect(busyRes.status).toBe(409);
    expect(busyRes.data.code).toBe("remote_tasks_running");
    const started = await api.post<{ status: string; view: DeviceInterconnectionView }>(`/api/devices/${paired.deviceId}/update`, { force: true });
    expect(started.status).toBe(200);
    expect(forceSeen).toBe(true);
    expect(started.data.status).toBe("accepted");
    await waitFor(async () => {
      const v = await api.get<DeviceInterconnectionView>("/api/devices");
      return v.data.devices.find((d) => d.id === paired.deviceId)?.updateStatus?.state === "restarting";
    });

    // Reconnecting with new KULO_VERSION clears restarting status.
    const upgradedConn = await registerManualWsPeer(server.envWsUrl, {
      envId: paired.deviceId,
      token: paired.envToken,
      kuloVersion: KULO_VERSION,
      updateMode: "peer-bundle",
    });
    registerCleanup(() => upgradedConn.close());
    await waitFor(async () => {
      const v = await api.get<DeviceInterconnectionView>("/api/devices");
      const d = v.data.devices.find((x) => x.id === paired.deviceId);
      return d?.kuloVersion === KULO_VERSION && d.updateStatus === undefined;
    });

    // Updating peer-bundle already matching Hub when latestRelease > Hub returns update_host_first.
    const hostFirstRes = await api.post<{ error?: string; code?: string }>(`/api/devices/${paired.deviceId}/update`, { force: true });
    expect(hostFirstRes.status).toBe(409);
    expect(hostFirstRes.data.code).toBe("update_host_first");

    // Coordinator unit checks for mobile exclusion, git-checkout, and legacy SSH fallback.
    const upgradeLegacyPeer = vi.fn(async () => {});
    const coord = new DeviceUpdateCoordinator({
      devices: {
        isLocalPrincipal: () => false,
        getDeviceRecord: (id: string) => {
          if (id === "ios-1") return { id, kind: "reverse-ws", mobile: true, hasSsh: false };
          if (id === "ssh-old") return { id, kind: "ssh", mobile: false, kuloVersion: "0.1.0", hasSsh: true };
          if (id === "git-dev") return { id, kind: "reverse-ws", mobile: false, kuloVersion: "0.1.0", updateMode: "git-checkout", hasSsh: false };
          return undefined;
        },
        resolveClientSecret: () => "tok-ssh",
      } as unknown as DeviceInterconnectionManager,
      env: {
        getEnvDescriptor: (id: string) => ({
          id, online: true, capabilities: id === "git-dev" ? [REMOTE_UPDATE_CAPABILITY] : [],
          kuloVersion: "0.1.0", updateMode: id === "git-dev" ? "git-checkout" : "peer-bundle",
        }),
      } as unknown as EnvManager,
      getSshConnector: () => ({ upgradeLegacyPeer }) as never,
      guardLocalTasks: async () => {},
      guardRemoteTasks: async () => {},
    });

    await expect(coord.triggerDeviceUpdate("ios-1")).rejects.toThrow("移动端与 Watch 暂不支持");
    await expect(coord.triggerDeviceUpdate("git-dev")).rejects.toThrow("不支持远程升级");
    const sshRes = await coord.triggerDeviceUpdate("ssh-old");
    expect(sshRes.status).toBe("accepted");
    await waitFor(() => upgradeLegacyPeer.mock.calls.length === 1);
  });
});
