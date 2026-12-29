import type { EnvManager } from "@kulo/env";
import type { DeviceSshAddRequest, DeviceSshOnboardingJob } from "@kulo/protocol";
import { describe, expect, it, vi } from "vitest";
import { isValidStoredDeviceSshRecord } from "../packages/hub/src/device-helpers.js";
import { DeviceSshJobManager } from "../packages/hub/src/device-ssh-jobs.js";
import { DeviceInterconnectionManager, type DeviceState } from "../packages/hub/src/devices.js";
import { toDeviceSshHttpError } from "../packages/hub/src/http/device-ssh-routes.js";
import { makePairedPeer, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { createGate, readJson, useTempDir, writeJson } from "./helpers/temp-env.js";

const alias = "dev-box";
const record = (deviceId: string, sshSourceDeviceId?: string) => ({
  deviceId, sshConfigHost: alias, remotePort: 34876, remoteNodePath: "/usr/bin/node",
  ...(sshSourceDeviceId !== undefined && { sshSourceDeviceId }),
});

function fixture() {
  const dir = useTempDir("kulo-ssh-sources-");
  const file = writeDevicesJson(dir, [
    makePairedPeer("book", "desktop"),
    makePairedPeer("first", "ssh", { ssh: record("first") }),
    makePairedPeer("second", "ssh"),
  ]);
  const env = {
    listEnvs: () => [], setRemoteConnectionsEnabled: vi.fn(), setDeviceCredential: vi.fn(),
    setDeviceDisplayName: vi.fn(), removeDevice: vi.fn(), setLocalEnvId: vi.fn(),
  } as unknown as EnvManager;
  const open = () => new DeviceInterconnectionManager(dir, env);
  const read = () => readJson<DeviceState>(file);
  return { open, read, file };
}

describe("SSH onboarding source ownership", () => {
  it("keeps old Hub aliases separate from identically named aliases on paired computers after restart and removal", () => {
    const { open } = fixture();
    const m = open();
    m.recordSsh(record("second", "book"));
    const reopened = open();
    expect(reopened.findSshDevicesByLocalHost(alias)).toEqual([{ id: "first", name: "first" }]);
    expect(reopened.findSshDevicesByLocalHost(alias, "book")).toEqual([{ id: "second", name: "second" }]);
    const devices = reopened.view(7788, "http://localhost:7788", "book").devices;
    expect(devices.find(d => d.id === "first")).not.toHaveProperty("sshSourceDeviceId");
    expect(devices.find(d => d.id === "second")).toMatchObject({ sshConfigHost: alias, sshSourceDeviceId: "book" });
    reopened.remove("book");
    expect(open().getSshRecord("second")).toEqual(record("second", "book"));
    expect(open().findSshDevicesByLocalHost(alias)).toHaveLength(1);
  });

  it("preserves the actual source when a cluster changes primary computers", () => {
    const { file, read, open } = fixture();
    const m = open();
    m.ensureClusterBootstrap({ nodeId: "mini", standbyPublicKey: "a".repeat(44), identityPublicKey: "b".repeat(44) });
    m.recordSsh(record("second", "book"));
    expect(read().devices.find(d => d.id === "first")?.ssh).toEqual(record("first", "mini"));
    expect(open().sshRecords).toEqual([record("first"), record("second", "book")]);
    // Promotion changes the local/primary IDs, retaining the replicated device records.
    writeJson(file, { ...read(), localNodeId: "book", primaryNodeId: "book", clusterEpoch: 2 });
    const promoted = open();
    expect(promoted.sshRecords).toEqual([record("first", "mini"), record("second")]);
    expect(promoted.findSshDevicesByLocalHost(alias)).toEqual([{ id: "second", name: "second" }]);
    expect(promoted.findSshDevicesByLocalHost(alias, "mini")).toEqual([{ id: "first", name: "first" }]);
    expect(read().devices.find(d => d.id === "second")?.ssh).toEqual(record("second", "book"));
  });

  it("rejects malformed, self-referential and mixed-source records instead of restoring via the Hub", () => {
    for (const sshSourceDeviceId of [null, "", false, "local", "second", "a/b", " book ", "x".repeat(101)]) {
      expect(isValidStoredDeviceSshRecord({ ...record("second"), sshSourceDeviceId })).toBe(false);
    }
    expect(isValidStoredDeviceSshRecord({ ...record("second", "book"), connectionId: "connection-11111111-2222-3333-4444-555555555555" })).toBe(false);
    const { open, file, read } = fixture();
    const m = open();
    expect(() => m.recordSsh(record("second", ""))).toThrow();
    expect(m.getSshRecord("second")).toBeUndefined();
    const state = read();
    state.devices.find(d => d.id === "second")!.ssh = record("second", "local");
    writeJson(file, state);
    expect(open).toThrow("设备互联配置已损坏");
  });

  it("deduplicates only on the same machine and keeps that machine on every job update", async () => {
    const gate = createGate(), emitted: DeviceSshOnboardingJob[] = [];
    const inspect = vi.fn(() => ({ eligible: true }));
    const add = vi.fn(async (req: DeviceSshAddRequest) => {
      await gate.promise;
      return record(req.sshSourceDeviceId ? "second" : "first", req.sshSourceDeviceId);
    });
    const recordSsh = vi.fn();
    const jobs = new DeviceSshJobManager({
      connector: { add, isAddingConnection: () => false, remove: vi.fn() },
      isEnabled: () => true, recordSsh, removeDevice: vi.fn(), inspectLocalSshHost: inspect,
      inspectSshCredential: () => ({ eligible: false }), resolveDevice: () => undefined,
      toHttpError: toDeviceSshHttpError, onJobUpdate: j => emitted.push(j),
    });
    const hubReq = { sshConfigHost: alias, commandId: "hub-click" };
    const peerReq = { ...hubReq, sshSourceDeviceId: "book", commandId: "peer-click" };
    const hub = jobs.start(hubReq);
    const peer = jobs.start(peerReq);
    expect(peer.deduplicated).toBe(false);
    expect(peer.job.jobId).not.toBe(hub.job.jobId);
    expect(peer.job.sshSourceDeviceId).toBe("book");
    expect(inspect).toHaveBeenCalledWith(alias, "book");
    expect(jobs.start(peerReq)).toEqual({ ...peer, deduplicated: true });
    expect(jobs.start({ ...peerReq, commandId: "peer-repeat" }).deduplicated).toBe(true);
    expect(() => jobs.start({ ...peerReq, commandId: hubReq.commandId })).toThrow("其他 SSH 设备装配任务");
    expect(add).toHaveBeenCalledTimes(2);
    gate.resolve();
    await Promise.all([jobs.waitFor(hub.job.jobId), jobs.waitFor(peer.job.jobId)]);
    expect(recordSsh).toHaveBeenCalledWith(record("second", "book"));
    const updates = emitted.filter(j => j.jobId === peer.job.jobId);
    expect(updates.map(j => [j.status, j.sshSourceDeviceId])).toEqual([["running", "book"], ["succeeded", "book"]]);
  });

  it("tears down an uncommitted tunnel and allows retries if persisting the source fails", async () => {
    const remove = vi.fn(), removeDevice = vi.fn();
    const recordSsh = vi.fn().mockImplementationOnce(() => { throw new Error("storage unavailable"); });
    const jobs = new DeviceSshJobManager({
      connector: { add: async () => record("second", "book"), isAddingConnection: () => false, remove },
      isEnabled: () => true, recordSsh, removeDevice, resolveDevice: () => undefined,
      inspectSshCredential: () => ({ eligible: false }), toHttpError: toDeviceSshHttpError,
    });
    const request = { sshConfigHost: alias, sshSourceDeviceId: "book" };
    const first = jobs.start(request).job;
    expect(await jobs.waitFor(first.jobId)).toMatchObject({ status: "failed", error: "storage unavailable", sshSourceDeviceId: "book" });
    expect(remove).toHaveBeenCalledWith("second");
    expect(removeDevice).toHaveBeenCalledWith("second");
    const retry = jobs.start(request).job;
    expect(await jobs.waitFor(retry.jobId)).toMatchObject({ status: "succeeded", deviceId: "second" });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(removeDevice).toHaveBeenCalledTimes(1);
  });
});
