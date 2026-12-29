import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { KULO_VERSION, REMOTE_UPDATE_CAPABILITY, type EnvNodeDescriptor } from "@kulo/protocol";
import { DeviceUpdateCoordinator, type DeviceUpdateCoordinatorOptions } from "../packages/hub/src/device-updates.js";
import { readDeviceUpdateRecord, writeDeviceUpdateRecord } from "../packages/hub/src/device-update-store.js";
import { useTempDir } from "./helpers/temp-env.js";

const receipt = { archiveSha256: "a".repeat(64), runtimeSha256: "b".repeat(64) };
const handoff = { state: "restarting" as const, targetVersion: KULO_VERSION, headlessReceipt: receipt };
const host: EnvNodeDescriptor = {
  id: "peer", name: "fixture", kind: "reverse-ws", online: true, platform: "linux", arch: "arm64", rootDir: "/tmp",
  updateMode: "headless-runtime", connectedAt: 1, lastSeenAt: 1, capabilities: [REMOTE_UPDATE_CAPABILITY],
};
function fixture() {
  const updateStateDir = useTempDir("kulo-update-record");
  const requestRemoteUpdate = vi.fn(async () => ({ status: "accepted" as const, targetVersion: KULO_VERSION }));
  const options = {
    updateStateDir, devices: {
      hubId: "fixture", localNodeId: "desktop", clusterEpoch: 1, isLocalPrincipal: (id: string) => id === "desktop",
      getDeviceRecord: () => ({ id: host.id, kind: "reverse-ws", pairedAt: 42, mobile: false, hasSsh: false }),
    },
    env: { getEnvDescriptor: () => host, requestRemoteUpdate },
    guardRemoteTasks: async () => {}, guardLocalTasks: async () => {}, getSshConnector: () => undefined,
  } as unknown as DeviceUpdateCoordinatorOptions;
  const open = (runningReceipt?: typeof receipt) => new DeviceUpdateCoordinator({
    ...options, localHeadlessInstall: { appRoot: "", installRoot: "", dataDir: "", closeRuntime: async () => {}, runningReceipt },
  });
  return { updateStateDir, requestRemoteUpdate, open };
}

it("persists only a bounded outcome to check, never a runnable request", () => {
  const { updateStateDir: dir } = fixture(), key = "f".repeat(64);
  const record = { startedAt: 5, restartingAt: 10, version: KULO_VERSION, archiveSha256: receipt.archiveSha256, receipt };
  expect(readDeviceUpdateRecord(dir, key)).toBeUndefined();
  writeDeviceUpdateRecord(dir, key, record);
  expect(readDeviceUpdateRecord(dir, key)).toEqual(record);
  const file = path.join(dir, "device-update-receipts", key + ".json");
  if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(stored).toEqual({ format: 1, ...record });
  for (const bad of [{ format: 2 }, { force: true }, { version: "invalid" }, { startedAt: -1 },
    { archiveSha256: "c".repeat(64) }, { receipt: { ...receipt, extra: true } }]) {
    fs.writeFileSync(file, JSON.stringify({ ...stored, ...bad }));
    expect(() => readDeviceUpdateRecord(dir, key)).toThrow();
  }
  writeDeviceUpdateRecord(dir, key, undefined);
  expect(readDeviceUpdateRecord(dir, key)).toBeUndefined();
});

it("requires a matching running receipt for the local Hub too", () => {
  const { open, requestRemoteUpdate } = fixture();
  open().observeRemoteUpdateStatus("desktop", handoff);
  expect(open().getDeviceStatus("local")?.state).toBe("restarting");
  expect(open({ ...receipt, runtimeSha256: "e".repeat(64) }).getDeviceStatus("desktop")?.state).toBe("restarting");
  const live = open(receipt);
  expect(live.getDeviceStatus("local")).toBeUndefined();
  const verified = { version: KULO_VERSION, inventory: receipt.runtimeSha256.slice(0, 16), handoffAt: expect.any(Number), current: "matched" };
  expect(live.inspectUpdate("local")?.lastVerified).toEqual(verified);
  expect(open().getDeviceStatus("desktop")).toBeUndefined();
  expect(open().inspectUpdate("desktop")).toEqual({ lastVerified: { ...verified, current: "unverified" } });
  const changed = { ...receipt, archiveSha256: "c".repeat(64) };
  const other = open(changed);
  expect(other.inspectUpdate("local")?.lastVerified?.current).toBe("different");
  other.observeRemoteUpdateStatus("desktop", { ...handoff, headlessReceipt: changed });
  expect(other.inspectUpdate("local")).toMatchObject({ state: "restarting", lastVerified: { ...verified, current: "different" } });
  expect(open(changed).inspectUpdate("local")).toEqual({ reportedInventory: verified.inventory, lastVerified: verified });
  expect(requestRemoteUpdate).not.toHaveBeenCalled();
});

it("keeps corrupt history out of recovery and never reports an up-to-date check as a verified restart", () => {
  const { updateStateDir, open, requestRemoteUpdate } = fixture();
  const first = open(receipt);
  first.observeRemoteUpdateStatus("desktop", { state: "up-to-date", targetVersion: KULO_VERSION });
  expect(first.inspectUpdate("local")?.lastVerified).toBeUndefined();
  first.observeRemoteUpdateStatus("desktop", handoff);
  expect(open(receipt).inspectUpdate("local")?.lastVerified?.current).toBe("matched");
  const dir = path.join(updateStateDir, "device-update-receipts");
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]!), "private-invalid-record");
  const next = open();
  expect(next.inspectUpdate("local")).toEqual({ historyUnavailable: true });
  expect(next.getDeviceStatus("local")).toBeUndefined();
  next.observeRemoteUpdateStatus("desktop", handoff);
  expect(open(receipt).inspectUpdate("local")?.lastVerified?.current).toBe("matched");
  expect(fs.readdirSync(dir)).toHaveLength(1);
  expect(requestRemoteUpdate).not.toHaveBeenCalled();
});

it("refuses to dispatch when the record cannot be saved and isolates corrupt evidence", async () => {
  const { updateStateDir, open, requestRemoteUpdate } = fixture();
  const dir = path.join(updateStateDir, "device-update-receipts");
  const hub = open();
  expect(hub.getDeviceStatus(host.id)).toBeUndefined();
  fs.writeFileSync(dir, "unavailable");
  await expect(hub.triggerDeviceUpdate(host.id)).rejects.toMatchObject({ code: "update_failed" });
  expect(requestRemoteUpdate).not.toHaveBeenCalled();
  fs.unlinkSync(dir);
  open().observeRemoteUpdateStatus(host.id, handoff);
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]!), "private-invalid-record");
  const reopened = open();
  const status = reopened.getDeviceStatus(host.id);
  expect(status).toMatchObject({ state: "error", error: expect.stringContaining("未知") });
  expect(JSON.stringify(status)).not.toMatch(/private-invalid-record|device-update-receipts/);
  await expect(reopened.triggerDeviceUpdate(host.id, { force: true })).rejects.toMatchObject({ code: "update_failed" });
  expect(requestRemoteUpdate).not.toHaveBeenCalled();
});

it("does not resurrect a handoff if the accepted response arrives after the new process", async () => {
  const { open, requestRemoteUpdate } = fixture();
  const hub = open();
  requestRemoteUpdate.mockImplementationOnce(async () => {
    hub.observeRemoteUpdateStatus(host.id, handoff);
    hub.observePeerRegistered(host.id, { ...host, kuloVersion: KULO_VERSION, headlessReceipt: receipt });
    return { status: "accepted", targetVersion: KULO_VERSION };
  });
  await hub.triggerDeviceUpdate(host.id);
  expect(hub.getDeviceStatus(host.id)).toBeUndefined();
  expect(open().getDeviceStatus(host.id)).toBeUndefined();
});
