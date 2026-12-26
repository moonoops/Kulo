import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnvManager } from "@kulo/env";
import type { EnvNodeDescriptor } from "@kulo/protocol";
import { DeviceInterconnectionManager, type DeviceState } from "../packages/hub/src/devices.js";
import { makeEnvDescriptor, makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { readJson, useTempDir, waitFor } from "./helpers/temp-env.js";

const start = 1_800_000_000_000;
const phoneId = "phone", watchId = "watch", desktopId = "desktop";
const deviceInfo = { model: "Watch7,5", release: "26.2" };

function fixture() {
  vi.useFakeTimers({ now: start });
  const dir = useTempDir("kulo-observations");
  const watch = makePairedPeer(watchId, "watchos", { companionDeviceId: phoneId });
  const file = writeDevicesJson(dir, [
    makePairedPeer(phoneId, "ios"),
    { ...watch, mobile: { ...watch.mobile, platform: "watchos" } },
    makePairedPeer(desktopId, "desktop"),
  ]);
  const envs: EnvNodeDescriptor[] = [];
  const env = {
    listEnvs: () => envs, setRemoteConnectionsEnabled: vi.fn(), setDeviceCredential: vi.fn(),
    setDeviceDisplayName: vi.fn(), removeDevice: vi.fn(),
  } as unknown as EnvManager;
  const open = () => new DeviceInterconnectionManager(dir, env);
  const manager = open(), notify = vi.fn();
  manager.setOnWrite(notify);
  const saved = (id: string) => readJson<DeviceState>(file).devices.find((d) => d.id === id);
  const view = (id: string, m = manager) => m.view(7788, "http://localhost:7788").devices.find((d) => d.id === id);
  const writes = vi.spyOn(fs, "renameSync");
  return { manager, notify, envs, open, view, saved, writes };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("device observations across reconnects and Hub restarts", () => {
  it("persists an Env registration and last pong through the actual WS lifecycle without a device view request", async () => {
    const f = await createHubFixture();
    const peer = makePairedPeer(desktopId, "ssh");
    const file = writeDevicesJson(f.stateDir, [peer]);
    const { server } = await f.startHttpServer();
    const socket = await connectWsClient(server.envWsUrl);
    const info = { ...peer.info, platform: "linux", release: "6.8", model: "Compute", osVersion: "Ubuntu 24.04" };
    socket.send({ type: "env.register", envId: peer.id, token: peer.envToken, name: "Server", rootDir: "/test",
      platform: info.platform, arch: info.arch, info, capabilities: ["fs"] });
    await socket.waitForJson((msg) => msg.type === "hub.registered");
    const saved = () => readJson<DeviceState>(file).devices.find((d) => d.id === desktopId);
    const registered = saved()?.lastSeenAt;
    expect(registered).toBeGreaterThan(0);
    expect(saved()?.info).toMatchObject({ model: "Compute", osVersion: "Ubuntu 24.04" });
    await waitFor(() => Date.now() > registered!);
    socket.send({ type: "env.pong", ts: 1 });
    const lastSeen = await waitFor(() => {
      const at = f.hub.envManager.getEnvDescriptor(peer.id)?.lastSeenAt;
      return at && at > registered! ? at : undefined;
    });
    await socket.close();
    await waitFor(() => saved()?.lastSeenAt === lastSeen);
    await f.close();
    expect(saved()?.lastSeenAt).toBe(lastSeen);
  });

  it("checkpoints authenticated Env heartbeats without repeated writes or standby synchronization on settings polls", () => {
    const { manager, notify, envs, saved, writes, view, open } = fixture();
    const peer = makeEnvDescriptor({
      id: desktopId, kind: "reverse-ws", lastSeenAt: start, transportRoute: "relay", relayNodeId: "relay",
      info: { hostname: "peer", platform: "linux", release: "6.8", arch: "x64", model: "Workstation", osVersion: "Ubuntu 24.04", cpu: "cpu", memoryBytes: 0, ips: [] },
    });
    envs.push(peer);
    manager.observeEnvChanges(envs);
    expect(saved(desktopId)?.lastSeenAt).toBe(start);
    expect(saved(desktopId)?.info).toMatchObject({ model: "Workstation", osVersion: "Ubuntu 24.04" });
    expect(saved(desktopId)).not.toHaveProperty("transportRoute");
    expect(saved(desktopId)).not.toHaveProperty("relayNodeId");
    expect(notify).toHaveBeenCalledOnce();
    writes.mockClear();
    for (let i = 1; i <= 19; ++i) {
      vi.advanceTimersByTime(3_000);
      peer.lastSeenAt = Date.now();
      expect(view(desktopId)?.lastSeenAt).toBe(peer.lastSeenAt);
    }
    expect(writes).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3_000);
    expect(saved(desktopId)?.lastSeenAt).toBe(start + 57_000);
    expect(writes).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_000);
    expect(writes).toHaveBeenCalledOnce();
    peer.lastSeenAt = Date.now();
    vi.advanceTimersByTime(2_000);
    peer.online = false;
    manager.observeEnvChanges(envs);
    expect(notify).toHaveBeenCalledOnce();
    envs.length = 0;
    expect(view(desktopId, open())).toMatchObject({ status: "offline", lastSeenAt: peer.lastSeenAt, info: { model: "Workstation" } });
  });

  it("keeps direct Watch metadata and the newest phone/Watch activity when disabled without a device page visit", () => {
    const { manager, envs, saved, view, open, writes } = fixture();
    manager.mobilePresence.report(watchId, { transportRoute: "p2p", deviceInfo });
    expect(saved(watchId)?.info).toMatchObject(deviceInfo);
    vi.advanceTimersByTime(8_000);
    manager.mobilePresence.report(phoneId, { watchLinkState: { watchDeviceId: watchId, reachable: true, updatedAt: start + 7_000 } });
    vi.advanceTimersByTime(3_000);
    manager.mobilePresence.recordActivity(phoneId, "tailscale");
    envs.push(makeEnvDescriptor({ id: phoneId, kind: "reverse-ws", online: false, lastSeenAt: start + 1_000 }));
    manager.observeEnvChanges(envs);
    expect(view(phoneId)?.lastSeenAt).toBe(start + 11_000);
    manager.setEnabled(false);
    writes.mockClear();
    vi.advanceTimersByTime(120_000);
    expect(writes).not.toHaveBeenCalled();
    envs.length = 0;
    const reopened = open();
    expect(view(watchId, reopened)).toMatchObject({ status: "offline", lastSeenAt: start + 7_000, info: deviceInfo });
    expect(view(phoneId, reopened)).toMatchObject({ status: "offline", lastSeenAt: start + 11_000 });
    expect(view(watchId, reopened)).not.toHaveProperty("transportRoute");
  });

  it("stores companion-reported watch information, saves on socket close and stops all observation writes on shutdown", () => {
    const { manager, envs, notify, writes, saved } = fixture();
    manager.mobilePresence.report(phoneId, { watchLinkState: { watchDeviceId: watchId, reachable: true, deviceInfo } });
    expect(saved(watchId)?.info).toMatchObject(deviceInfo);
    const socket = manager.mobilePresence.openConnection(phoneId);
    notify.mockClear();
    vi.advanceTimersByTime(2_000);
    socket.activity();
    vi.advanceTimersByTime(1_000);
    socket.close();
    expect(saved(phoneId)?.lastSeenAt).toBe(start + 2_000);
    expect(notify).not.toHaveBeenCalled();
    envs.push(makeEnvDescriptor({ id: desktopId, kind: "reverse-ws", lastSeenAt: start + 3_000 }));
    manager.observeEnvChanges(envs);
    vi.advanceTimersByTime(1_000);
    envs[0]!.lastSeenAt = Date.now();
    manager.mobilePresence.recordActivity(phoneId, "lan");
    vi.advanceTimersByTime(3_000);
    manager.flushObservations();
    expect([saved(phoneId)?.lastSeenAt, saved(desktopId)?.lastSeenAt]).toEqual([start + 4_000, start + 4_000]);
    writes.mockClear();
    manager.mobilePresence.recordActivity(phoneId);
    manager.observeEnvChanges(envs);
    manager.flushObservations();
    vi.advanceTimersByTime(180_000);
    expect(writes).not.toHaveBeenCalled();
  });

  it("does not flush the phone on every unchanged, unreachable Watch report or resurrect a removed device", () => {
    const { manager, writes, saved } = fixture();
    const report = () => manager.mobilePresence.report(phoneId, { watchLinkState: { watchDeviceId: watchId, reachable: false } });
    report();
    writes.mockClear();
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(3_000);
      report();
    }
    expect(writes).not.toHaveBeenCalled();
    expect(saved(watchId)?.lastSeenAt).toBeUndefined();
    manager.remove(phoneId);
    writes.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(writes).not.toHaveBeenCalled();
    expect(saved(phoneId)).toBeUndefined();
  });

  it("retries failed metadata at the next checkpoint and shuts down safely if the final write fails", () => {
    const { manager, writes, saved, notify } = fixture();
    const failWrite = () => { throw Object.assign(new Error("local private path"), { code: "ENOSPC" }); };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    writes.mockImplementationOnce(failWrite);
    manager.mobilePresence.report(watchId, { deviceInfo });
    expect(saved(watchId)?.lastSeenAt).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(saved(watchId)?.info).toMatchObject(deviceInfo);
    expect(notify).toHaveBeenCalledOnce();
    manager.mobilePresence.recordActivity(watchId);
    writes.mockImplementationOnce(failWrite);
    expect(() => manager.flushObservations()).not.toThrow();
    expect(errors).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(errors.mock.calls)).not.toContain("local private path");
    writes.mockClear();
    vi.advanceTimersByTime(120_000);
    expect(writes).not.toHaveBeenCalled();
  });
});
