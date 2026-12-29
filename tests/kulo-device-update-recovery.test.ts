import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceUpdateCoordinator } from "../packages/hub/src/device-updates.js";
import { REMOTE_UPDATE_CAPABILITY } from "@kulo/protocol";
import { useTempDir } from "./helpers/temp-env.js";

type CoordinatorOptions = ConstructorParameters<typeof DeviceUpdateCoordinator>[0];
type PeerDescriptor = Parameters<DeviceUpdateCoordinator["observePeerRegistered"]>[1];
type HubOverrides = { hubId?: string; clusterEpoch?: number; localNodeId?: string; pairedAt?: number };

const TARGET = "0.3.1";
const RECEIPT = { archiveSha256: "a".repeat(64), runtimeSha256: "b".repeat(64) };

function startHub(stateDir: string, overrides: HubOverrides = {}) {
  const host: PeerDescriptor = {
    id: "host", name: "test", kind: "reverse-ws", online: true, kuloVersion: "0.3.0",
    platform: "linux", arch: "x64", rootDir: stateDir, updateMode: "headless-runtime",
    connectedAt: 1, lastSeenAt: 1, capabilities: [REMOTE_UPDATE_CAPABILITY],
  };
  const record = {
    id: host.id, kind: "reverse-ws" as const, mobile: false, hasSsh: false,
    pairedAt: overrides.pairedAt ?? 12, updateMode: "headless-runtime" as const,
  };
  const requestRemoteUpdate = vi.fn(async () => ({ status: "accepted" as const, targetVersion: TARGET }));
  const coord = new DeviceUpdateCoordinator({
    updateStateDir: stateDir,
    devices: {
      hubId: overrides.hubId ?? "hub-1",
      clusterEpoch: overrides.clusterEpoch ?? 1,
      localNodeId: overrides.localNodeId ?? "local-1",
      isLocalPrincipal: () => false,
      getDeviceRecord: (id: string) => (id === host.id ? record : undefined),
    } as unknown as CoordinatorOptions["devices"],
    env: {
      getEnvDescriptor: (id: string) => (id === host.id ? host : undefined),
      requestRemoteUpdate,
    } as unknown as CoordinatorOptions["env"],
    getSshConnector: () => undefined,
    guardLocalTasks: async () => {},
    guardRemoteTasks: async () => {},
    updateFetch: (() => { throw new Error("unexpected network fetch"); }) as unknown as typeof fetch,
  });
  return { coord, host, requestRemoteUpdate };
}

async function beginRestarting(stateDir: string) {
  const hub = startHub(stateDir);
  await expect(hub.coord.triggerDeviceUpdate(hub.host.id)).resolves.toMatchObject({ status: "accepted", targetVersion: TARGET });
  hub.coord.observeRemoteUpdateStatus(hub.host.id, { state: "restarting", targetVersion: TARGET, headlessReceipt: RECEIPT });
  return hub;
}

describe("DeviceUpdateCoordinator Hub restart recovery", () => {
  const getDir = () => useTempDir("kulo-device-update-recovery-");
  afterEach(() => { vi.useRealTimers(); });

  it("recovers restarting status across Hub restart and clears only on verified reconnect", async () => {
    const dir = getDir();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });

    const first = await beginRestarting(dir);
    expect(first.requestRemoteUpdate).toHaveBeenCalledTimes(1);
    const before = first.coord.getDeviceStatus(first.host.id);
    expect(before).toMatchObject({ state: "restarting", targetVersion: TARGET, updatedAt: t0 });

    vi.setSystemTime(t0 + 5_000);
    const second = startHub(dir);
    expect(second.coord.getDeviceStatus(second.host.id)).toEqual(before);
    await expect(second.coord.triggerDeviceUpdate(second.host.id)).rejects.toMatchObject({ code: "update_in_progress" });
    expect(second.requestRemoteUpdate).not.toHaveBeenCalled();

    for (const ignored of [
      { ...second.host, kuloVersion: "0.3.0", headlessReceipt: RECEIPT },
      { ...second.host, kuloVersion: "0.3.2", headlessReceipt: RECEIPT },
      { ...second.host, kuloVersion: TARGET },
      { ...second.host, kuloVersion: TARGET, headlessReceipt: { ...RECEIPT, runtimeSha256: "c".repeat(64) } },
    ]) {
      second.coord.observePeerRegistered(second.host.id, ignored);
      expect(second.coord.getDeviceStatus(second.host.id)).toEqual(before);
    }

    second.coord.observePeerRegistered(second.host.id, { ...second.host, kuloVersion: TARGET, headlessReceipt: RECEIPT });
    expect(second.coord.getDeviceStatus(second.host.id)).toBeUndefined();

    const third = startHub(dir);
    expect(third.coord.getDeviceStatus(third.host.id)).toBeUndefined();
  });

  it("does not borrow pending state across old/new pairings or different clusters", async () => {
    const dir = getDir();
    const cases: readonly (readonly [string, HubOverrides])[] = [
      ["new-pairing", { pairedAt: 99 }],
      ["old-pairing", { pairedAt: 5 }],
      ["other-hub", { hubId: "hub-2" }],
      ["other-epoch", { clusterEpoch: 2 }],
      ["other-node", { localNodeId: "local-2" }],
    ];
    for (const [name, override] of cases) {
      const stateDir = join(dir, name);
      mkdirSync(stateDir, { recursive: true });
      await beginRestarting(stateDir);

      const other = startHub(stateDir, override);
      expect(other.coord.getDeviceStatus(other.host.id), name).toBeUndefined();
      await expect(other.coord.triggerDeviceUpdate(other.host.id)).resolves.toMatchObject({ status: "accepted", targetVersion: TARGET });
    }
  });

  it("reports unconfirmed error without re-sending when restarted after dispatch before receipt", async () => {
    const dir = getDir();
    const first = startHub(dir);
    await expect(first.coord.triggerDeviceUpdate(first.host.id)).resolves.toMatchObject({ status: "accepted", targetVersion: TARGET });
    expect(first.requestRemoteUpdate).toHaveBeenCalledTimes(1);

    const restarted = startHub(dir);
    const status = restarted.coord.getDeviceStatus(restarted.host.id);
    expect(status?.state).toBe("error");
    expect(status?.error).toMatch(/未确认|未知/);
    await expect(restarted.coord.triggerDeviceUpdate(first.host.id, { force: true })).rejects.toMatchObject({ code: "update_in_progress" });
    expect(restarted.requestRemoteUpdate).not.toHaveBeenCalled();
  });

  it("keeps the original deadline across repeated handoffs and still accepts late proof", async () => {
    const dir = getDir(), t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });
    await beginRestarting(dir);
    vi.setSystemTime(t0 + 299_000);
    const hub = startHub(dir);
    hub.coord.observeRemoteUpdateStatus(hub.host.id, { state: "restarting", targetVersion: TARGET, headlessReceipt: RECEIPT });
    expect(hub.coord.getDeviceStatus(hub.host.id)?.updatedAt).toBe(t0);
    vi.setSystemTime(t0 + 301_000);
    const after = startHub(dir);
    expect(after.coord.getDeviceStatus(after.host.id)).toMatchObject({ state: "error", error: expect.stringContaining("超时") });
    const proof = { ...after.host, kuloVersion: TARGET, headlessReceipt: RECEIPT };
    after.coord.observePeerRegistered(proof.id, { ...proof, online: false });
    expect(after.coord.getDeviceStatus(proof.id)?.state).toBe("error");
    after.coord.observePeerRegistered(proof.id, proof);
    expect(startHub(dir).coord.getDeviceStatus(proof.id)).toBeUndefined();
    expect(after.requestRemoteUpdate).not.toHaveBeenCalled();
  });

  it("separates pre-dispatch rejection from a lost response and never replays on restart", async () => {
    const dir = getDir(), { coord, requestRemoteUpdate, host } = startHub(dir);
    requestRemoteUpdate.mockImplementationOnce(() => { throw new Error("offline"); });
    await expect(coord.triggerDeviceUpdate(host.id)).rejects.toThrow("offline");
    expect(startHub(dir).coord.getDeviceStatus(host.id)).toBeUndefined();
    requestRemoteUpdate.mockRejectedValueOnce(new Error("no response"));
    await expect(coord.triggerDeviceUpdate(host.id)).rejects.toThrow("no response");
    expect(coord.getDeviceStatus(host.id)?.error).toContain("未知");
    const reopened = startHub(dir);
    await expect(reopened.coord.triggerDeviceUpdate(host.id, { force: true })).rejects.toMatchObject({ code: "update_in_progress" });
    expect(reopened.requestRemoteUpdate).not.toHaveBeenCalled();
  });

  it("keeps a paired Mac handoff across Hub restart until that exact desktop runtime registers", async () => {
    const dir = getDir(), { coord, host } = startHub(dir);
    Object.assign(host, { platform: "darwin", arch: "arm64", updateMode: "desktop" });
    const macHealth = { formatVersion: 1 as const, version: TARGET, archiveSha256: RECEIPT.archiveSha256, inventoryHash: "f".repeat(64) };
    await coord.triggerDeviceUpdate(host.id);
    coord.observeRemoteUpdateStatus(host.id, { state: "restarting", targetVersion: TARGET, macHealth });
    const current = { ...host, kuloVersion: TARGET };
    coord.observePeerRegistered(host.id, { ...current, macInventoryHash: "a".repeat(64) });
    expect(coord.getDeviceStatus(host.id)?.state).toBe("restarting");
    const next = startHub(dir);
    expect(next.coord.getDeviceStatus(host.id)?.state).toBe("restarting");
    next.coord.observePeerRegistered(host.id, current);
    expect(next.coord.getDeviceStatus(host.id)?.state).toBe("restarting");
    expect(next.coord.inspectUpdate(host.id)).not.toHaveProperty("lastVerified");
    Object.assign(next.host, current, { macInventoryHash: macHealth.inventoryHash });
    next.coord.observePeerRegistered(host.id, next.host);
    expect(next.coord.getDeviceStatus(host.id)).toBeUndefined();
    const inventory = macHealth.inventoryHash.slice(0, 16);
    const verified = { version: TARGET, inventory, handoffAt: expect.any(Number), current: "matched" };
    expect(next.coord.inspectUpdate(host.id)).toEqual({ reportedInventory: inventory, lastVerified: verified });
    const reopened = startHub(dir);
    Object.assign(reopened.host, next.host, { online: false });
    expect(reopened.coord.getDeviceStatus(host.id)).toBeUndefined();
    expect(reopened.coord.inspectUpdate(host.id)).toEqual({ lastVerified: { ...verified, current: "unverified" } });
    Object.assign(reopened.host, { online: true, macInventoryHash: inventory + "0".repeat(48) });
    expect(reopened.coord.inspectUpdate(host.id)).toEqual({ reportedInventory: inventory, lastVerified: { ...verified, current: "different" } });
    for (const overrides of [{ pairedAt: 99 }, { clusterEpoch: 2 }]) {
      expect(startHub(dir, overrides).coord.inspectUpdate(host.id)?.lastVerified).toBeUndefined();
    }
    expect(next.requestRemoteUpdate).not.toHaveBeenCalled();
    expect(reopened.requestRemoteUpdate).not.toHaveBeenCalled();
  });

  it("does not apply an expired headless receipt to a new explicit desktop request", async () => {
    const dir = getDir(), t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });
    await beginRestarting(dir);
    vi.setSystemTime(t0 + 301_000);
    const { coord, host } = startHub(dir);
    host.updateMode = "desktop";
    await coord.triggerDeviceUpdate(host.id);
    expect(coord.getDeviceStatus(host.id)?.state).toBe("updating");
    coord.observePeerRegistered(host.id, { ...host, kuloVersion: TARGET });
    expect(startHub(dir).coord.getDeviceStatus(host.id)).toBeUndefined();
  });
});
