import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "./helpers/temp-env.js";
import { DeviceUpdateCoordinator } from "../packages/hub/src/device-updates.js";
import { REMOTE_UPDATE_CAPABILITY } from "@kulo/protocol";

type CoordinatorOptions = ConstructorParameters<typeof DeviceUpdateCoordinator>[0];
type DeviceMgr = CoordinatorOptions["devices"];
type EnvMgr = CoordinatorOptions["env"];

function createHoldFirstGuard() {
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  let hold = true;
  const guard = vi.fn(async () => {
    if (!hold) return;
    hold = false;
    entered.resolve();
    await release.promise;
  });
  return { guard, entered, release };
}

function createRemoteHarness(guardRemoteTasks: CoordinatorOptions["guardRemoteTasks"], reviewInstall?: CoordinatorOptions["reviewInstall"]) {
  let pairedAt = 1_700_000_000_000;
  const node = {
    id: "host", name: "test", kind: "reverse-ws", online: true, kuloVersion: "1.0.0",
    platform: "linux", arch: "x64", rootDir: "/tmp/fake-kulo-host", updateMode: "headless-runtime",
    connectedAt: 1_700_000_000_000, lastSeenAt: 1_700_000_000_000, capabilities: [REMOTE_UPDATE_CAPABILITY],
  };
  const requestRemoteUpdate = vi.fn(async () => ({ status: "accepted" as const, targetVersion: "1.2.3" }));
  const coord = new DeviceUpdateCoordinator({
    devices: {
      localNodeId: "local-node",
      isLocalPrincipal: () => false,
      getDeviceRecord: (id: string) =>
        id === "host" ? { id: "host", kind: "reverse-ws", hasSsh: false, mobile: false, updateMode: "headless-runtime", pairedAt } : undefined,
    } as unknown as DeviceMgr,
    env: { getEnvDescriptor: (id: string) => (id === "host" ? node : undefined), requestRemoteUpdate } as unknown as EnvMgr,
    getSshConnector: () => undefined, guardLocalTasks: async () => {}, guardRemoteTasks, reviewInstall,
  });
  return { coord, requestRemoteUpdate, setPairedAt: (next: number) => { pairedAt = next; } };
}

describe("DeviceUpdateCoordinator admission concurrency", () => {
  it("reviews the selected node before any interruption and rechecks its pairing immediately after", async () => {
    const guard = vi.fn(async () => {});
    const review = vi.fn<NonNullable<CoordinatorOptions["reviewInstall"]>>().mockResolvedValue(undefined);
    const { coord, requestRemoteUpdate, setPairedAt } = createRemoteHarness(guard, review);
    review.mockRejectedValueOnce(new Error("owner cancelled"));
    await expect(coord.triggerDeviceUpdate("host", { force: true })).rejects.toThrow("owner cancelled");
    review.mockImplementationOnce(async () => { setPairedAt(1_800_000_000_000); });
    await expect(coord.triggerDeviceUpdate("host", { force: true })).rejects.toMatchObject({ code: "update_failed" });
    expect(guard).not.toHaveBeenCalled();
    expect(requestRemoteUpdate).not.toHaveBeenCalled();
    await expect(coord.triggerDeviceUpdate("host")).resolves.toMatchObject({ status: "accepted" });
    expect(review).toHaveBeenCalledTimes(3);
    expect(review.mock.calls[0]![0]).toMatchObject({ deviceId: "host", current: "1.0.0", request: { force: true } });
    expect(guard).toHaveBeenCalledOnce();
    expect(requestRemoteUpdate).toHaveBeenCalledOnce();
  });

  it("rejects concurrent remote headless-runtime updates during guard even with force and sends one RPC", async () => {
    const { guard, entered, release } = createHoldFirstGuard();
    const { coord, requestRemoteUpdate } = createRemoteHarness(guard);
    const p1 = coord.triggerDeviceUpdate("host");
    try {
      await Promise.race([entered.promise, p1]);
      const p2 = coord.triggerDeviceUpdate("host", { force: true });
      await expect(p2).rejects.toMatchObject({ status: 409, code: "update_in_progress" });
      expect(guard).toHaveBeenCalledTimes(1);
      expect(requestRemoteUpdate).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    await expect(p1).resolves.toMatchObject({ status: "accepted", targetVersion: "1.2.3" });
    expect(guard).toHaveBeenCalledTimes(1);
    expect(requestRemoteUpdate).toHaveBeenCalledTimes(1);
  });

  it("resets pending remote admission when the first guard fails", async () => {
    const { guard, entered, release } = createHoldFirstGuard();
    const { coord, requestRemoteUpdate } = createRemoteHarness(guard);
    const p1 = coord.triggerDeviceUpdate("host");
    await Promise.race([entered.promise, p1]);
    release.reject(new Error("remote tasks busy"));
    await expect(p1).rejects.toThrow("remote tasks busy");
    expect(requestRemoteUpdate).not.toHaveBeenCalled();
    await expect(coord.triggerDeviceUpdate("host")).resolves.toMatchObject({ status: "accepted" });
    expect(guard).toHaveBeenCalledTimes(2);
    expect(requestRemoteUpdate).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent local desktop updates across local and actual-local-id aliases", async () => {
    const { guard, entered, release } = createHoldFirstGuard();
    const onLocalDesktopUpdate = vi.fn(async () => ({ status: "accepted" as const, targetVersion: "2.0.0" }));
    const coord = new DeviceUpdateCoordinator({
      devices: {
        localNodeId: "actual-local-id",
        isLocalPrincipal: (id: string) => id === "local" || id === "actual-local-id",
        getDeviceRecord: () => undefined,
      } as unknown as DeviceMgr,
      env: { getEnvDescriptor: () => undefined, requestRemoteUpdate: vi.fn() } as unknown as EnvMgr,
      getSshConnector: () => undefined, guardLocalTasks: guard, guardRemoteTasks: async () => {}, onLocalDesktopUpdate,
    });
    const p1 = coord.triggerDeviceUpdate("local");
    try {
      await Promise.race([entered.promise, p1]);
      const p2 = coord.triggerDeviceUpdate("actual-local-id", { force: true });
      await expect(p2).rejects.toMatchObject({ status: 409, code: "update_in_progress" });
      expect(guard).toHaveBeenCalledTimes(1);
      expect(onLocalDesktopUpdate).not.toHaveBeenCalled();
    } finally {
      release.resolve();
    }
    await expect(p1).resolves.toMatchObject({ status: "accepted", targetVersion: "2.0.0" });
    expect(guard).toHaveBeenCalledTimes(1);
    expect(onLocalDesktopUpdate).toHaveBeenCalledTimes(1);
  });

  it("skips RPC when aborted while awaiting the remote guard", async () => {
    const { guard, entered, release } = createHoldFirstGuard();
    const { coord, requestRemoteUpdate } = createRemoteHarness(guard);
    const ac = new AbortController();
    const p = coord.triggerDeviceUpdate("host", { signal: ac.signal });
    await Promise.race([entered.promise, p]);
    ac.abort();
    release.resolve();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(requestRemoteUpdate).not.toHaveBeenCalled();
    await expect(coord.triggerDeviceUpdate("host")).resolves.toMatchObject({ status: "accepted" });
    expect(requestRemoteUpdate).toHaveBeenCalledTimes(1);
  });

  it("skips RPC when remote device is re-paired while awaiting the guard", async () => {
    const { guard, entered, release } = createHoldFirstGuard();
    const { coord, requestRemoteUpdate, setPairedAt } = createRemoteHarness(guard);
    const p = coord.triggerDeviceUpdate("host");
    await Promise.race([entered.promise, p]);
    setPairedAt(1_700_000_001_000);
    release.resolve();
    await expect(p).rejects.toMatchObject({ code: "update_failed" });
    expect(requestRemoteUpdate).not.toHaveBeenCalled();
    await expect(coord.triggerDeviceUpdate("host")).resolves.toMatchObject({ status: "accepted" });
    expect(requestRemoteUpdate).toHaveBeenCalledTimes(1);
  });
});
