import { afterEach, expect, it, vi } from "vitest";
import { resolveClusterPaths } from "@kulo/hub";
import { BUILTIN_MEMORY_SYNC_CAPABILITY, failbackClaim, type ClusterSyncStatus } from "@kulo/protocol";
import { ClusterHandover } from "../packages/hub/src/http/cluster-handover.js";
import { useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const ready: ClusterSyncStatus = { state: "synced", canPromote: true, syncedGeneration: 3, pendingUploadFiles: 0 };

function fixture() {
  const clusterPaths = resolveClusterPaths(useTempDir("kulo-return-"));
  const standby = { nodeId: "home", urls: ["http://127.0.0.1:7778"], syncToken: "s".repeat(32) };
  const env = { online: true, capabilities: [BUILTIN_MEMORY_SYNC_CAPABILITY] };
  const devices = {
    enabled: true, clusterEpoch: 4, hubId: "cluster", primaryNodeId: "current", localNodeId: "current", failoverFromNodeId: "home",
    isLocalPrincipal: (id: string) => id === "current",
    getStandbyRecord: () => standby, resolveSyncSecret: () => standby.syncToken, localHubUrls: () => ["http://127.0.0.1:7777"],
    getSelfDeviceRecord: () => ({ clientToken: "c".repeat(32), syncToken: "h".repeat(32) }),
    buildClusterTopology: () => ({ epoch: 4, hubs: [standby] }),
  };
  const hub = {
    config: { stateDir: clusterPaths.hubStateDir },
    connectionManager: { redact: (s: string) => s }, envManager: { getEnvDescriptor: () => env },
    isHandoverBarrierActive: false,
    beginHandoverBarrier() { this.isHandoverBarrierActive = true; },
    releaseHandoverBarrier() { this.isHandoverBarrierActive = false; },
    inspectActiveWorkForHandover: vi.fn(async () => ({ busy: false })),
  };
  const fenceMonitor = { start: vi.fn(), pause: vi.fn() };
  const roleTransitions = { canJoin: true, demoteToPeer: vi.fn() };
  const clusterSync = { flushNow: vi.fn(async () => ({ generation: 7 })) };
  const handover = new ClusterHandover({
    devices, hub, clusterPaths, roleTransitions, clusterSync, fenceMonitor,
    getActualPort: () => 7777, isClosing: () => false, ensurePrimaryClusterKeys: async () => ({}),
    standbyUpgrades: { guard: vi.fn(), isBusy: () => false },
  } as unknown as ConstructorParameters<typeof ClusterHandover>[0]);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    hubId: "cluster", epoch: 4, role: "standby", primaryNodeId: "current", nodeId: "home", canPromote: true,
  }));
  return { devices, hub, roleTransitions, clusterSync, handover, fetch, env, fenceMonitor };
}

it("resets readiness on reconnect, lost authorization, pending attachments or sync failure, not each increment", async () => {
  const { handover, hub, env, devices } = fixture();
  const now = vi.spyOn(Date, "now").mockReturnValue(100);
  hub.inspectActiveWorkForHandover.mockResolvedValue({ busy: true });
  for (const status of [
    undefined, { ...ready, state: "error" as const }, { ...ready, pendingUploadFiles: 1 }, { ...ready, vaultPending: true },
    { ...ready, canPromote: false }, { ...ready, canPromote: undefined }, { ...ready, syncedGeneration: 0 },
  ]) {
    handover.observe("home", ready);
    handover.observe("home", status);
    await handover.checkFailback(0);
  }
  handover.observe("home", ready);
  env.online = false;
  await handover.checkFailback(0);
  env.online = true;
  await handover.checkFailback(0);
  handover.observe("home", ready);
  now.mockReturnValue(199);
  handover.observe("home", { ...ready, state: "syncing" });
  await handover.checkFailback(100);
  expect(hub.inspectActiveWorkForHandover).not.toHaveBeenCalled();
  now.mockReturnValue(200);
  await handover.checkFailback(100);
  expect(hub.inspectActiveWorkForHandover).toHaveBeenCalledTimes(1);
  devices.failoverFromNodeId = "";
  await handover.checkFailback(0);
  expect(hub.inspectActiveWorkForHandover).toHaveBeenCalledTimes(1);
});

it("withdraws automatic failback if work arrives during preflight", async () => {
  const { handover, hub, clusterSync, fenceMonitor } = fixture();
  hub.inspectActiveWorkForHandover.mockResolvedValueOnce({ busy: false }).mockResolvedValueOnce({ busy: true });
  handover.observe("home", ready);
  await handover.checkFailback(0);
  expect(clusterSync.flushNow).not.toHaveBeenCalled();
  expect(hub.isHandoverBarrierActive).toBe(false);
  expect(fenceMonitor.start).toHaveBeenCalledOnce();
});

it("keeps service on the current host when a request times out before commit and rejects a late or wrong claim", async () => {
  const { handover, hub, roleTransitions, fetch, fenceMonitor } = fixture();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const probe = fetch.getMockImplementation()!;
  let claim = "";
  const attempts: boolean[] = [];
  fetch.mockImplementation(async (url, init) => {
    if (init?.method !== "POST") return probe(url, init);
    const p = JSON.parse(String(init.body));
    claim = failbackClaim(p.hubId, "home", p.targetEpoch, p.finalGeneration, p.decisionId);
    attempts.push(handover.commitFailback("other", claim), handover.commitFailback("home", "wrong"));
    throw new Error("dropped before commit");
  });
  handover.observe("home", ready);
  await handover.checkFailback(0);
  expect(attempts).toEqual([false, false]);
  expect(claim).not.toBe("");
  expect(handover.commitFailback("home", claim)).toBe(false);
  expect(hub.isHandoverBarrierActive).toBe(false);
  expect(fenceMonitor.start).toHaveBeenCalledOnce();
  expect(roleTransitions.demoteToPeer).not.toHaveBeenCalled();
});
