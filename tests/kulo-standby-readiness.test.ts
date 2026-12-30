import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startDevicePeer, type StandbyHostBridge } from "../packages/env/src/peer.js";
import { offlineDeviceView } from "../packages/env/src/peer-http-helpers.js";
import { createStandbyHostBridge, resolveClusterPaths } from "../packages/hub/src/cluster-lifecycle.js";
import { isClusterSyncStatus, type ClusterNodeStatus, type ClusterSyncStatus, type ClusterTopology } from "@kulo/protocol";
import { makePairedPeer, makePeerConfig, MemoryKeyStore, writeDevicesJson } from "./helpers/domain-fixtures.js";
import { startHttpWsPair } from "./helpers/push-harness.js";
import { registerCleanup, useTempDir, writeFile, writeJson } from "./helpers/temp-env.js";

const hubId = "cluster-one", nodeId = "standby-one", primaryNodeId = "primary-one";
const cluster = (url: string): ClusterTopology => ({
  version: 1, hubId, primaryNodeId, preferredPrimaryNodeId: primaryNodeId, updatedAt: 1, epoch: 2,
  hubs: [
    { nodeId: primaryNodeId, name: "Primary", role: "primary", priority: 0, urls: [url], online: true },
    { nodeId, name: "Standby", role: "standby", priority: 1, urls: [], online: true },
  ],
});

describe("standby readiness", () => {
  it("accepts legacy reports and rejects non-boolean readiness", () => {
    expect(isClusterSyncStatus({ state: "synced" })).toBe(true);
    expect(isClusterSyncStatus({ state: "syncing", canPromote: false })).toBe(true);
    expect(isClusterSyncStatus({ state: "synced", canPromote: "yes" })).toBe(false);
  });

  it.each([true, false])("publishes the actual promotion gate over the peer socket while syncing (host runtime=%s)", async canStart => {
    const received: ClusterSyncStatus[] = [];
    const { url, wss } = await startHttpWsPair((_req, res) => res.end(JSON.stringify({ items: [] })), ws => {
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "env.register") ws.send(JSON.stringify({ type: "hub.registered", envId: msg.envId }));
        if (msg.type === "env.sync_status") received.push(msg.status);
      });
    });
    const paths = resolveClusterPaths(useTempDir("standby-ready-"));
    const config = makePeerConfig({
      hubUrl: url, deviceId: nodeId, cluster: cluster(url), rootDir: useTempDir("standby-ws-"),
      standby: { enabled: true, publicKey: "p".repeat(43), syncToken: "s".repeat(32) },
    });
    let report!: (status: ClusterSyncStatus) => void;
    let ready = false;
    const bridge: StandbyHostBridge = {
      ...createStandbyHostBridge({ paths, keyStore: new MemoryKeyStore() }),
      ensureStandbyMobileIdentity: undefined,
      configureStandby: opts => { report = opts.onStatus; },
      canPromote: () => ready,
    };
    const peer = await startDevicePeer(config, {
      configPath: paths.peerConfigPath, standbyHost: bridge, port: 0, onLeave: canStart ? () => {} : undefined,
    });
    registerCleanup(() => peer.close());
    await peer.ready;
    const first = { state: "syncing" as const, syncedGeneration: 0 };
    const incremental = { state: "syncing" as const, syncedGeneration: 7, syncedAt: 456, pendingUploadFiles: 1 };
    report(first);
    ready = true;
    report(incremental);
    ready = false;
    report(incremental);
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received).toEqual([{ ...first, canPromote: false }, { ...incremental, canPromote: canStart }, { ...incremental, canPromote: false }]);

    const oldReport = report;
    const topology = { ...cluster(url), epoch: 3 };
    for (const ws of wss.clients) ws.send(JSON.stringify({ type: "hub.cluster_topology", topology }));
    await vi.waitFor(() => expect(report).not.toBe(oldReport));
    ready = true;
    oldReport({ state: "synced", syncedGeneration: 7 });
    report({ state: "synced", syncedGeneration: 8 });
    await vi.waitFor(() => expect(received.at(-1)?.syncedGeneration).toBe(8));
    expect(received.slice(3)).toEqual([{ state: "synced", syncedGeneration: 8, canPromote: canStart }]);
  });

  it("does not report a stale, foreign, ungranted or revoked replica as promotable", async () => {
    const paths = resolveClusterPaths(useTempDir("standby-grant-"));
    const replica = join(paths.standbyDir, "replica");
    const bridge = createStandbyHostBridge({ paths, keyStore: new MemoryKeyStore() });
    registerCleanup(() => bridge.close());
    bridge.configureStandby({ hubId, nodeId, primaryNodeId, primaryUrl: "http://127.0.0.1:9", epoch: 2, syncToken: "s".repeat(32), onStatus: () => {}, onRevoked: () => {} });
    const saveState = (epoch: number) => writeJson(join(replica, "replica-state.json"), { version: 1, hubId, primaryNodeId, epoch, generation: 7, vaultRevision: 1, syncedAt: 456 });
    const dev = makePairedPeer(nodeId, "desktop", { standby: true });
    writeDevicesJson(replica, [dev], [], hubId);
    saveState(1);
    writeFile(join(replica, "kulo.sqlite"), "");
    expect(bridge.canPromote()).toBe(false);
    saveState(2);
    expect(bridge.canPromote()).toBe(true);
    writeDevicesJson(replica, [dev], [], "other-cluster");
    expect(bridge.canPromote()).toBe(false);
    writeDevicesJson(replica, [{ ...dev, standby: false }], [], hubId);
    expect(bridge.canPromote()).toBe(false);
    writeDevicesJson(replica, [dev], [nodeId], hubId);
    expect(bridge.canPromote()).toBe(false);
  });

  it("keeps observed readiness in the offline topology only for the current cluster and epoch", () => {
    const hubUrl = "http://127.0.0.1:7788";
    const cfg = makePeerConfig({ hubUrl, cluster: cluster(hubUrl) });
    const status: ClusterNodeStatus = {
      version: 1, hubId, nodeId, name: "standby", role: "standby", active: false, epoch: 2, primaryNodeId,
      preferredPrimaryNodeId: primaryNodeId, isPreferredPrimary: false, syncState: "syncing", syncedGeneration: 7, syncedAt: 456, canPromote: true,
    };
    const ready = (changes: Partial<ClusterNodeStatus>, age = 0) => offlineDeviceView(cfg, new URL(hubUrl), "offline", true, {
      standby: false, hasStandby: false, canSwitch: false, urls: [], obs: new Map([[nodeId, { status: { ...status, ...changes }, observedAt: Date.now() - age }]]),
    }).devices.find(d => d.id === nodeId)?.syncStatus?.canPromote;
    expect(ready({})).toBe(true);
    expect(ready({ canPromote: false })).toBe(false);
    expect(ready({ epoch: 1 })).toBe(false);
    expect(ready({ hubId: "other-cluster" })).toBe(false);
    expect(ready({ handoverInProgress: true })).toBe(false);
    expect(ready({}, 31_000)).toBe(false);
  });
});
