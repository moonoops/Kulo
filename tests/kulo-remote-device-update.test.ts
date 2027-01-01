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
  type RemoteDeviceUpdateRequest,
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
    headlessReceipt?: EnvNodeDescriptor["headlessReceipt"];
    macInventoryHash?: string;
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
        ...(opts.headlessReceipt && { headlessReceipt: opts.headlessReceipt }),
        ...(opts.macInventoryHash && { macInventoryHash: opts.macInventoryHash }),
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
    const pinned = { mode: "official", expectedVersion: "0.2.1", expectedArchiveSha256: validHash };
    expect(isRemoteDeviceUpdateRequest(pinned)).toBe(true);
    expect(isRemoteDeviceUpdateRequest({ ...pinned, mode: "peer-bundle" })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ ...pinned, expectedVersion: undefined })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ ...pinned, expectedArchiveSha256: "bad" })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ mode: "official", url: "https://evil.example/a.zip" })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ mode: "peer-bundle", expectedVersion: "not-semver" })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ mode: "peer-bundle", peerBundleSha256: "short" })).toBe(false);

    expect(isRemoteDeviceUpdateResult({ status: "accepted", version: "0.2.0", targetVersion: "0.2.1" })).toBe(true);
    expect(isRemoteDeviceUpdateResult({ status: "failed", errorCode: "remote_tasks_running", error: "busy" })).toBe(true);
    expect(isRemoteDeviceUpdateResult({ status: "failed", errorCode: "arbitrary" })).toBe(false);
    expect(isRemoteDeviceUpdateResult({ status: "accepted", error: "x".repeat(2001) })).toBe(false);

    expect(isRemoteDeviceUpdateStatusReport({ state: "downloading", targetVersion: "0.2.1", downloadedBytes: 100, totalBytes: 1000 })).toBe(true);
    expect(isRemoteDeviceUpdateStatusReport({ state: "restarting", targetVersion: "0.2.1" })).toBe(true);
    const receipt = { archiveSha256: validHash, runtimeSha256: "b".repeat(64) };
    const report = { state: "restarting", targetVersion: "0.2.1", headlessReceipt: receipt };
    expect(isRemoteDeviceUpdateStatusReport(report)).toBe(true);
    expect(isRemoteDeviceUpdateStatusReport({ ...report, state: "checking" })).toBe(false);
    expect(isRemoteDeviceUpdateStatusReport({ ...report, targetVersion: undefined })).toBe(false);
    for (const headlessReceipt of [null, {}, { ...receipt, runtimeSha256: "x" }, { ...receipt, path: "/tmp" }]) {
      expect(isRemoteDeviceUpdateStatusReport({ ...report, headlessReceipt })).toBe(false);
    }
    const macHealth = { formatVersion: 1, version: "0.2.1", archiveSha256: "a".repeat(64), inventoryHash: "b".repeat(64) };
    const req = { mode: "official", expectedVersion: macHealth.version, expectedMacHealth: macHealth };
    expect(isRemoteDeviceUpdateRequest(req)).toBe(true);
    expect(isRemoteDeviceUpdateRequest({ ...req, expectedVersion: "0.2.2" })).toBe(false);
    expect(isRemoteDeviceUpdateRequest({ ...req, expectedArchiveSha256: macHealth.archiveSha256 })).toBe(false);
    expect(isRemoteDeviceUpdateStatusReport({ state: "restarting", targetVersion: macHealth.version, macHealth })).toBe(true);
    expect(isRemoteDeviceUpdateStatusReport({ ...report, macHealth })).toBe(false);
    expect(isRemoteDeviceUpdateStatusReport({ state: "idle" })).toBe(false);
    expect(isRemoteDeviceUpdateStatusReport({ state: "downloading", downloadedBytes: -1 })).toBe(false);
  });

  it("keeps waiting for the requested build when a different or unknown version reconnects", () => {
    const coord = new DeviceUpdateCoordinator({} as ConstructorParameters<typeof DeviceUpdateCoordinator>[0]);
    const peer: EnvNodeDescriptor = { id: "host", name: "test", kind: "reverse-ws", online: true,
      platform: "linux", arch: "arm64", rootDir: "/tmp", updateMode: "headless-runtime",
      connectedAt: Date.now(), lastSeenAt: Date.now(), capabilities: [] };
    const headlessReceipt = { archiveSha256: "a".repeat(64), runtimeSha256: "b".repeat(64) };
    const reconnect = (kuloVersion?: string) => coord.observePeerRegistered(peer.id, { ...peer, kuloVersion, headlessReceipt });
    const pending = { state: "restarting", targetVersion: "0.2.1+chosen", headlessReceipt } as const;
    coord.observeRemoteUpdateStatus(peer.id, pending);
    const first = coord.getDeviceStatus(peer.id);
    for (const version of [undefined, "0.2.0", "0.2.2", "unknown", "0.2.1", "0.2.1+other"]) {
      reconnect(version);
      expect(coord.getDeviceStatus(peer.id)).toEqual(first);
    }
    for (const proof of [undefined, { ...headlessReceipt, archiveSha256: "c".repeat(64) }, { ...headlessReceipt, runtimeSha256: "d".repeat(64) }]) {
      coord.observePeerRegistered(peer.id, { ...peer, kuloVersion: "0.2.1+chosen", headlessReceipt: proof });
      expect(coord.getDeviceStatus(peer.id)).toEqual(first);
    }
    reconnect("v0.2.1+chosen");
    expect(coord.getDeviceStatus(peer.id)).toBeUndefined();

    coord.observeRemoteUpdateStatus(peer.id, { state: "restarting" });
    reconnect("0.2.1");
    expect(coord.getDeviceStatus(peer.id)?.state).toBe("restarting");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    try {
      expect(coord.getDeviceStatus(peer.id)).toMatchObject({ state: "error", error: expect.stringContaining("未确认") });
    } finally { clock.mockRestore(); }
  });

  it("keeps the checked Mac selection through feed refresh, native handoff and reconnect", async () => {
    const dir = useTempDir("kulo-mac-selection-"), version = KULO_VERSION;
    const { publicPem, privateKey } = makeEd25519Keys();
    const release = (name: string) => ({ formatVersion: 1 as const, version,
      archiveSha256: sha256(name + "-zip"), inventoryHash: sha256(name + "-installed") });
    const first = release("first"), other = release("other");
    const publish = async (macHealth: typeof first) => {
      const url = await startLocalFeedServer({
        formatVersion: 1, version, tag: "v" + version, publishedAt: new Date().toISOString(), artifacts: [
          { target: "darwin-arm64-app-zip", platform: "darwin", arch: "arm64", kind: "app-zip",
            name: "Kulo-arm64.zip", size: 1024, sha256: macHealth.archiveSha256, macHealth },
        ],
      }, "test", privateKey);
      fs.writeFileSync(path.join(dir, "kulo-update-trust.json"), JSON.stringify({
        formatVersion: 1, keys: { test: publicPem }, feedUrls: [url],
      }));
    };
    const host: EnvNodeDescriptor = {
      id: "mac", name: "Mac", kind: "reverse-ws", online: true, kuloVersion: version,
      platform: "darwin", arch: "arm64", rootDir: dir, updateMode: "desktop", macInventoryHash: other.inventoryHash,
      connectedAt: 1, lastSeenAt: 1, capabilities: [REMOTE_UPDATE_CAPABILITY],
    };
    const requestRemoteUpdate = vi.fn(async (_id: string, _request: RemoteDeviceUpdateRequest) =>
      ({ status: "accepted" as "accepted" | "up-to-date", targetVersion: version }));
    const guardRemoteTasks = vi.fn(async () => {});
    const options = {
      updateTrustDir: dir, updateStateDir: dir, allowLocalUpdateHttp: true,
      devices: { isLocalPrincipal: (id: string) => id === "local", getDeviceRecord: () => host } as unknown as DeviceInterconnectionManager,
      env: { getEnvDescriptor: () => host, requestRemoteUpdate } as unknown as EnvManager,
      getSshConnector: () => undefined, guardLocalTasks: async () => {}, guardRemoteTasks,
    };
    await publish(first);
    const coord = new DeviceUpdateCoordinator(options);
    await coord.checkUpdates();
    guardRemoteTasks.mockImplementationOnce(async () => {
      await publish(other);
      await coord.checkUpdates({ force: true });
    });
    await coord.triggerDeviceUpdate(host.id);
    expect(requestRemoteUpdate.mock.calls[0]?.[1]).toMatchObject({ expectedVersion: version, expectedMacHealth: first });
    coord.observeRemoteUpdateStatus(host.id, { state: "restarting", targetVersion: version, macHealth: other });
    expect(coord.getDeviceStatus(host.id)).toMatchObject({ state: "error", error: expect.stringContaining("不一致") });
    host.macInventoryHash = first.inventoryHash;
    requestRemoteUpdate.mockResolvedValueOnce({ status: "up-to-date", targetVersion: version });
    await expect(coord.triggerDeviceUpdate(host.id)).rejects.toThrow(/尚未核实/);
    const local = vi.fn(async () => ({ status: "accepted" as const, targetVersion: version }));
    const boot = (inventoryHash: string) => new DeviceUpdateCoordinator({ ...options, localMac: { inventoryHash, arch: "arm64" }, onLocalDesktopUpdate: local });
    const hub = boot(first.inventoryHash);
    await hub.checkUpdates();
    await hub.triggerDeviceUpdate("local");
    expect(local).toHaveBeenCalledWith(expect.any(Function), version, other);
    hub.observeRemoteUpdateStatus("local", { state: "restarting", targetVersion: version, macHealth: other });
    expect(boot(first.inventoryHash).getDeviceStatus("local")?.state).toBe("restarting");
    expect(boot(other.inventoryHash).getDeviceStatus("local")).toBeUndefined();
    expect(local).toHaveBeenCalledOnce();
  });

  it("pins a checked headless archive across feed refresh and does not accept a different installed build", async () => {
    const dir = useTempDir("kulo-handoff-");
    const { publicPem, privateKey } = makeEd25519Keys();
    const version = "0.2.1";
    const chosen = { archiveSha256: sha256("original"), runtimeSha256: sha256("verified files") };
    const replacement = { archiveSha256: sha256("republished"), runtimeSha256: sha256("other files") };
    const publish = async (digest: string, release = version) => {
      const feed = await startLocalFeedServer({
        formatVersion: 1, version: release, tag: "v" + release, publishedAt: new Date().toISOString(),
        artifacts: [{ target: "linux-x64-runtime", platform: "linux", arch: "x64", kind: "headless-runtime",
          name: `Kulo-Runtime-${release}-linux-x64.tar.gz`, size: 1024, sha256: digest }],
      }, "test", privateKey);
      fs.writeFileSync(path.join(dir, "kulo-update-trust.json"), JSON.stringify({
        formatVersion: 1, keys: { test: publicPem }, feedUrls: [feed],
      }));
    };
    const host: EnvNodeDescriptor = {
      id: "host", name: "test", kind: "reverse-ws", online: true, kuloVersion: version,
      platform: "linux", arch: "x64", rootDir: dir, updateMode: "headless-runtime", headlessReceipt: chosen,
      connectedAt: Date.now(), lastSeenAt: Date.now(), capabilities: [REMOTE_UPDATE_CAPABILITY],
    };
    const requestRemoteUpdate = vi.fn(async (_id: string, _request: RemoteDeviceUpdateRequest) =>
      ({ status: "accepted" as "accepted" | "up-to-date", targetVersion: version }));
    const guardRemoteTasks = vi.fn(async () => {});
    const coord = new DeviceUpdateCoordinator({
      updateTrustDir: dir, allowLocalUpdateHttp: true,
      devices: { isLocalPrincipal: () => false, getDeviceRecord: () => host } as unknown as DeviceInterconnectionManager,
      env: { getEnvDescriptor: () => host, requestRemoteUpdate } as unknown as EnvManager,
      getSshConnector: () => undefined, guardLocalTasks: async () => {}, guardRemoteTasks,
    });
    await publish(chosen.archiveSha256);
    await coord.checkUpdates();
    guardRemoteTasks.mockImplementationOnce(async () => {
      await publish(replacement.archiveSha256);
      await coord.checkUpdates({ force: true });
    });
    await coord.triggerDeviceUpdate(host.id);
    expect(requestRemoteUpdate.mock.calls[0]?.[1]).toMatchObject({ expectedVersion: version, expectedArchiveSha256: chosen.archiveSha256 });
    coord.observeRemoteUpdateStatus(host.id, { state: "restarting", targetVersion: version, headlessReceipt: chosen });
    coord.observePeerRegistered(host.id, { ...host, headlessReceipt: replacement });
    expect(coord.getDeviceStatus(host.id)?.state).toBe("restarting");
    coord.observePeerRegistered(host.id, host);
    expect(coord.getDeviceStatus(host.id)).toBeUndefined();

    requestRemoteUpdate.mockResolvedValueOnce({ status: "up-to-date", targetVersion: version });
    await expect(coord.triggerDeviceUpdate(host.id)).rejects.toThrow(/尚未核实/);
    expect(requestRemoteUpdate.mock.calls[1]?.[1]?.expectedArchiveSha256).toBe(replacement.archiveSha256);
    await coord.triggerDeviceUpdate(host.id);
    coord.observeRemoteUpdateStatus(host.id, { state: "restarting", targetVersion: version, headlessReceipt: chosen });
    coord.observePeerRegistered(host.id, host);
    expect(coord.getDeviceStatus(host.id)).toMatchObject({ state: "error", error: expect.stringContaining("不一致") });

    const desktop = vi.fn(async () => ({ status: "up-to-date" as const }));
    const local = new DeviceUpdateCoordinator({
      updateTrustDir: dir, allowLocalUpdateHttp: true,
      devices: { isLocalPrincipal: () => true } as unknown as DeviceInterconnectionManager,
      env: {} as EnvManager, getSshConnector: () => undefined, guardRemoteTasks,
      guardLocalTasks: async () => {
        await publish(replacement.archiveSha256, "0.3.0");
        await local.checkUpdates({ force: true });
      },
      onLocalDesktopUpdate: desktop,
    });
    await local.checkUpdates();
    await local.triggerDeviceUpdate("local");
    expect(desktop).toHaveBeenCalledWith(expect.any(Function), version, undefined);
  });

  it("does not interrupt active work for unsupported updates even when force is set", async () => {
    const guard = vi.fn(async () => {});
    const coord = new DeviceUpdateCoordinator({
      devices: { isLocalPrincipal: (id: string) => id === "local", getDeviceRecord: () => ({ id: "peer" }) } as unknown as DeviceInterconnectionManager,
      env: { getEnvDescriptor: () => ({ online: true, updateMode: "git-checkout", capabilities: [REMOTE_UPDATE_CAPABILITY] }) } as unknown as EnvManager,
      getSshConnector: () => undefined, guardLocalTasks: guard, guardRemoteTasks: guard,
    });
    for (const id of ["local", "peer"]) {
      await expect(coord.triggerDeviceUpdate(id, { force: true })).rejects.toMatchObject({ code: "update_unsupported" });
    }
    expect(guard).not.toHaveBeenCalled();
  });

  it("verifies headless release receipt end-to-end across KuloEnvAgent, EnvManager, and DeviceUpdateCoordinator", async () => {
    const dir = useTempDir("kulo-headless-receipt-");
    const env = new EnvManager({ enableLocal: true, localEnvId: "local", localRootDir: dir, localUpdateMode: "headless-runtime" });
    await env.start();
    registerCleanup(() => env.close());

    const devices = new DeviceInterconnectionManager(dir, env, true);
    devices.setEnabled(true);
    const inv = devices.createInvitation({ name: "Linux Headless Peer", hubUrl: "http://192.0.2.1:7788" });
    const cfg = devices.pair({ inviteToken: inv.inviteToken, info: collectDeviceSystemInfo() });

    const srv = http.createServer();
    const { WebSocketServer } = await import("ws");
    const wss = new WebSocketServer({ server: srv, path: "/ws/env" });
    wss.on("connection", (ws) => env.handleEnvWebSocket(ws));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");
    registerCleanup(() => new Promise<void>((r) => { wss.close(() => srv.close(() => r())); }));

    const coord = new DeviceUpdateCoordinator({} as ConstructorParameters<typeof DeviceUpdateCoordinator>[0]);
    const registrations: EnvNodeDescriptor[] = [];
    const statuses: Parameters<DeviceUpdateCoordinator["observeRemoteUpdateStatus"]>[1][] = [];
    env.setClusterHandlers({
      onPeerRegistered: (id, desc) => {
        if (id !== cfg.deviceId) return;
        coord.observePeerRegistered(id, desc);
        registrations.push(desc);
      },
      onRemoteUpdateStatus: (id, st) => {
        if (id !== cfg.deviceId) return;
        coord.observeRemoteUpdateStatus(id, st);
        statuses.push(st);
      },
    });

    const targetVersion = KULO_VERSION;
    const oldReceipt = { archiveSha256: sha256("headless-old-archive"), runtimeSha256: sha256("headless-old-runtime") };
    const targetReceipt = { archiveSha256: sha256("headless-target-archive"), runtimeSha256: sha256("headless-target-runtime") };
    const wrongArchiveReceipt = { archiveSha256: sha256("headless-wrong-archive"), runtimeSha256: targetReceipt.runtimeSha256 };
    const wrongRuntimeReceipt = { archiveSha256: targetReceipt.archiveSha256, runtimeSha256: sha256("headless-wrong-runtime") };

    const connectPeer = async (
      headlessReceipt?: { archiveSha256: string; runtimeSha256: string } | undefined,
      onRemoteUpdate?: ConstructorParameters<typeof KuloEnvAgent>[0]["onRemoteUpdate"],
    ) => {
      const prevRegs = registrations.length;
      const agent = new KuloEnvAgent({
        hubUrl: `ws://127.0.0.1:${addr.port}/ws/env`,
        envId: cfg.deviceId,
        name: cfg.name,
        rootDir: path.join(dir, "peer-root"),
        authToken: cfg.envToken,
        updateMode: "headless-runtime",
        ...(headlessReceipt ? { headlessReceipt } : {}),
        ...(onRemoteUpdate ? { onRemoteUpdate } : {}),
      });
      await agent.start();
      registerCleanup(() => agent.stop());
      await waitFor(() => registrations.length > prevRegs && env.getEnvDescriptor(cfg.deviceId)?.online === true);
      const desc = env.getEnvDescriptor(cfg.deviceId);
      const registeredDesc = registrations.at(-1);
      if (!desc || !registeredDesc) throw new Error("expected registered descriptor");
      expect(desc.updateMode).toBe("headless-runtime");
      expect(desc.kuloVersion).toBe(KULO_VERSION);
      if (headlessReceipt) {
        expect(desc.headlessReceipt).toEqual(headlessReceipt);
        expect(registeredDesc.headlessReceipt).toEqual(headlessReceipt);
      } else {
        expect(desc.headlessReceipt).toBeUndefined();
        expect(registeredDesc.headlessReceipt).toBeUndefined();
      }
      return { agent, desc };
    };

    const disconnectPeer = async (agent: KuloEnvAgent) => {
      await agent.stop();
      await waitFor(() => env.getEnvDescriptor(cfg.deviceId)?.online !== true);
    };

    const initial = await connectPeer(oldReceipt, async (req, ctx) => {
      expect(req.expectedArchiveSha256).toBe(targetReceipt.archiveSha256);
      const nextVersion = req.expectedVersion ?? targetVersion;
      ctx.reportStatus({ state: "restarting", targetVersion: nextVersion, headlessReceipt: targetReceipt });
      return { status: "accepted", version: KULO_VERSION, targetVersion: nextVersion };
    });
    expect(initial.desc.capabilities).toContain(REMOTE_UPDATE_CAPABILITY);

    const res = await env.requestRemoteUpdate(cfg.deviceId, { mode: "official", expectedVersion: targetVersion, expectedArchiveSha256: targetReceipt.archiveSha256 });
    expect(res).toEqual({ status: "accepted", version: KULO_VERSION, targetVersion });
    await waitFor(() => statuses.some((st) => st.state === "restarting"));

    const restarting = statuses.find((st) => st.state === "restarting");
    expect(restarting).toEqual({ state: "restarting", targetVersion, headlessReceipt: targetReceipt });
    const pending = coord.getDeviceStatus(cfg.deviceId);
    expect(pending).toMatchObject({ state: "restarting", targetVersion });
    await disconnectPeer(initial.agent);

    for (const receipt of [oldReceipt, undefined, wrongArchiveReceipt, wrongRuntimeReceipt]) {
      const peer = await connectPeer(receipt);
      expect(coord.getDeviceStatus(cfg.deviceId)).toEqual(pending);
      await disconnectPeer(peer.agent);
    }

    const matched = await connectPeer(targetReceipt);
    expect(coord.getDeviceStatus(cfg.deviceId)).toBeUndefined();
    await disconnectPeer(matched.agent);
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

  it.each(["headless", "mac"])("reopens the actual Hub after %s handoff and waits for the selected runtime without re-dispatch", async mode => {
    stubCleanHubEnv();
    const options = { authToken: ADMIN, enableLocalEnv: true, http: true };
    const first = await createHubFixture(options);
    const { stateDir, identityDir, localEnvRoot } = first;
    const reopen = () => createHubFixture({ ...options, config: { stateDir, identityDir, localEnvRoot } });
    const api = first.api!;
    expect((await api.patch("/api/devices", { enabled: true })).status).toBe(200);
    const invitation = await api.post<{ command: string }>("/api/devices/invitations", {
      hubUrl: first.server!.url.replace("127.0.0.1", "192.0.2.2"), name: "Runtime test",
    });
    expect(invitation.status).toBe(201);
    const paired = await fetch(first.server!.url + "/api/devices/pair", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ inviteToken: /'([A-Za-z0-9_-]{24,200})'/.exec(invitation.data.command)?.[1], info: collectDeviceSystemInfo() }),
    }).then(r => r.json() as Promise<{ deviceId: string; envToken: string }>);
    const envId = paired.deviceId, route = `/api/devices/${envId}/update`;
    const targetVersion = "0.3.1+approved";
    const receipt = { archiveSha256: sha256("selected"), runtimeSha256: sha256("running") };
    const mac = mode === "mac";
    const handoff = mac ? { macHealth: { formatVersion: 1, version: targetVersion,
      archiveSha256: receipt.archiveSha256, inventoryHash: receipt.runtimeSha256 } } : { headlessReceipt: receipt };
    const view = async (fx: typeof first) => (await fx.api!.get<DeviceInterconnectionView>("/api/devices"))
      .data.devices.find(d => d.id === envId);
    let sent = 0;
    const connect = async (fx: typeof first, kuloVersion: string, headlessReceipt?: typeof receipt) => {
      const peer = await registerManualWsPeer(fx.server!.envWsUrl, {
        envId, token: paired.envToken, kuloVersion,
        ...(mac ? { platform: "darwin", updateMode: "desktop", macInventoryHash: headlessReceipt?.runtimeSha256 }
          : { platform: "linux", updateMode: "headless-runtime", headlessReceipt }),
        onRemoteUpdateRequest: (msg, ws) => {
          sent++;
          ws.send(JSON.stringify({ type: "env.remote_update_result", requestId: msg.requestId, result: { status: "accepted", targetVersion } }));
          ws.send(JSON.stringify({ type: "env.remote_update_status", status: { state: "restarting", targetVersion, ...handoff } }));
        },
      });
      registerCleanup(peer.close);
      await waitFor(async () => (await view(fx))?.status === "online");
      return peer;
    };
    const old = await connect(first, "0.1.0");
    expect((await api.post(route, {})).status).toBe(200);
    await waitFor(async () => (await view(first))?.updateStatus?.state === "restarting");
    const expected = (await view(first))!.updateStatus;
    await old.close();
    await first.close();

    const second = await reopen();
    expect((await view(second))?.updateStatus).toEqual(expected);
    const wrong = await connect(second, targetVersion, { ...receipt, runtimeSha256: sha256("other") });
    expect((await view(second))?.updateStatus).toEqual(expected);
    expect((await second.api!.post(route, { force: true })).status).toBe(409);
    await wrong.close();
    const right = await connect(second, targetVersion, receipt);
    await waitFor(async () => (await view(second))?.updateStatus === undefined);
    await right.close();
    await second.close();
    const third = await reopen();
    expect(await view(third)).toBeDefined();
    expect((await view(third))?.updateStatus).toBeUndefined();
    expect(sent).toBe(1);
    await third.close();
  });

  it("handles Hub HTTP routes, signed feed checks, mobile exclusion, active-task guard, and SSH fallback", async () => {
    stubCleanHubEnv();
    const trustDir = useTempDir("kulo-trust-");
    const { publicPem, privateKey } = makeEd25519Keys();
    const [maj, min] = KULO_VERSION.split(".").map(Number);
    const newerVersion = `${maj}.${min + 1}.0`;
    const feedUrl = await startLocalFeedServer({
      formatVersion: 1,
      version: newerVersion,
      tag: `v${newerVersion}`,
      publishedAt: new Date().toISOString(),
      artifacts: [{
        target: "linux-x64-runtime",
        platform: "linux",
        arch: "x64",
        kind: "headless-runtime",
        name: `Kulo-Runtime-${newerVersion}-linux-x64.tar.gz`,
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
    const onLocalDesktopUpdate = vi.fn(async () => ({ status: "accepted" as const }));
    const server = await startKuloHubServer(hub, {
      port: 0,
      host: "127.0.0.1",
      updateTrustDir: trustDir,
      onLocalDesktopUpdate,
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
    expect(checkedRes.data.latestRelease?.version).toBe(newerVersion);
    expect(checkedRes.data.view.latestRelease?.version).toBe(newerVersion);

    const localUpdate = await api.post("/api/devices/local/update", { force: false });
    expect(localUpdate.status).toBe(200);
    expect(onLocalDesktopUpdate).toHaveBeenCalledWith(expect.any(Function), newerVersion, undefined);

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
