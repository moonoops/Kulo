import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  CLUSTER_AUTH_HEADER, ClusterNonceGuard, DeviceRoleTransitions,
  collectDeviceSystemInfo, createClusterAuthHeader, decryptKeyMaterialWithKek,
  encryptClusterEnvelope, encryptKeyMaterialWithKek, generateClusterNodeKeyMaterial,
  probeUrlsHappyEyeballs, readPeerConfig, savePeerConfig, startDevicePeer,
  verifyAndDecryptClusterEnvelope, type DevicePeerRuntime,
} from "@kulo/env";
import {
  ConnectionVaultError, KuloHub, KuloSettingsDoc, KuloStateDoc,
  createStandbyHostBridge, getClusterProtectedPaths, migrateLegacyLocalReferences,
  resolveClusterPaths, runPreStartFence, startKuloHubServer,
  type ConnectionVaultKeyStore, type KuloHubServer,
} from "@kulo/hub";
import {
  compareAuthorityTuples, isAuthorityHigher,
  type ClusterLocalStatusView, type DeviceInterconnectionView, type DevicePeerConfig,
} from "@kulo/protocol";
import { KuloCapabilitiesDoc } from "../packages/hub/src/capabilities.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubApiClient, createHubFixture, createScriptedModels } from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const api = (url: string) => createHubApiClient(url);
const localApi = (port: number) => api(`http://127.0.0.1:${port}`);
const poll = <T>(fn: () => Promise<T | undefined | false>, timeoutMs = 15_000) =>
  waitFor(fn, { timeoutMs, intervalMs: 50, retryOnError: true });

function makeKeyStore(): ConnectionVaultKeyStore {
  const keys = new Map<string, Buffer>();
  return {
    async checkAvailability() {},
    async getOrCreateKey(ns: string, create = true) {
      let key = keys.get(ns);
      if (!key && create) {
        key = randomBytes(32);
        keys.set(ns, key);
      }
      if (!key) throw new ConnectionVaultError("connection_vault_key_missing");
      return Buffer.from(key);
    },
  };
}

function lanIpv4(): string {
  const ip = Object.values(os.networkInterfaces()).flat()
    .find((e) => e && !e.internal && e.family === "IPv4")?.address;
  if (!ip) throw new Error("Requires a non-loopback IPv4 interface.");
  return ip;
}

interface ManagedNode {
  name: string;
  dataDir: string;
  paths: ReturnType<typeof resolveClusterPaths>;
  hub?: KuloHub;
  server?: KuloHubServer;
  peer?: DevicePeerRuntime;
  roles: DeviceRoleTransitions;
  port: number;
  startAsHub(): Promise<void>;
  startAsPeer(cfg: DevicePeerConfig): Promise<DevicePeerRuntime>;
  stop(): Promise<void>;
}

function createManagedNode(name: string, standbyCapable: boolean): ManagedNode {
  const dataDir = useTempDir(`kulo-node-${name}-`, { realpath: false });
  const wsDir = path.join(dataDir, "workspace");
  fs.mkdirSync(wsDir, { recursive: true });
  const paths = resolveClusterPaths(dataDir);
  const keyStore = makeKeyStore();
  const protectedPaths = getClusterProtectedPaths(paths);
  const { models } = createScriptedModels({ modelId: "cluster-model", fallback: `来自 ${name} 主机` });
  const node: ManagedNode = {
    name, dataDir, paths, port: 0, roles: null as unknown as DeviceRoleTransitions,
    async stop() {
      const [p, s, h] = [node.peer, node.server, node.hub];
      node.peer = node.server = node.hub = undefined;
      for (const x of [p, s, h]) await x?.close().catch(() => {});
    },
    async startAsHub() {
      await node.stop();
      node.hub = await openTestHub({
        models, providerId: "openai", connectionVaultKeyStore: keyStore,
        config: {
          stateDir: paths.hubStateDir, localEnvRoot: wsDir, host: "0.0.0.0", port: node.port,
          authToken: ADMIN, envTokens: {}, workerEnvIds: [], enableLocalEnv: true,
          extraProtectedPaths: protectedPaths, memory: { enabled: false },
          model: { defaultProvider: "openai", defaultModel: "cluster-model", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
        },
      });
      node.server = await startKuloHubServer(node.hub, {
        host: "0.0.0.0", port: node.port, peerConfigPath: paths.peerConfigPath, peerRootDir: wsDir,
        roleTransitions: node.roles, clusterPaths: paths, clusterKeyStore: keyStore,
        clusterSyncDebounceMs: 60, clusterSyncMaxDelayMs: 120, clusterFenceIntervalMs: 5_000,
        enableMcpAppSandboxProxy: false, mobileConnector: { binaryPath: path.join(dataDir, "no-conn") },
      });
      node.port = node.server.port;
    },
    async startAsPeer(cfg: DevicePeerConfig) {
      await node.stop();
      savePeerConfig(cfg, paths.peerConfigPath);
      node.peer = await startDevicePeer(cfg, {
        port: node.port, configPath: paths.peerConfigPath, authToken: ADMIN,
        protectedPaths: [paths.hubStateDir, ...protectedPaths], roleTransitions: node.roles,
        ...(standbyCapable ? { standbyHost: createStandbyHostBridge({ paths, keyStore, pollIntervalMs: 60_000 }) } : {}),
      });
      node.port = node.peer.port;
      return node.peer;
    },
  };
  node.roles = new DeviceRoleTransitions({
    configPath: paths.peerConfigPath, rootDir: wsDir,
    startHub: () => node.startAsHub(), startPeer: (cfg) => node.startAsPeer(cfg),
  });
  registerCleanup(async () => {
    await node.roles.settled().catch(() => {});
    await node.stop();
  });
  return node;
}

async function setupThreeNodes(names: [string, string, string]) {
  const ip = lanIpv4();
  const [nodeA, nodeB, nodeC] = [createManagedNode(names[0], true), createManagedNode(names[1], true), createManagedNode(names[2], false)];
  await nodeA.startAsHub();
  const localA = localApi(nodeA.port);
  const lanOriginA = `http://${ip}:${nodeA.port}`;
  const lanA = api(lanOriginA);
  expect((await localA.patch("/api/devices", { enabled: true })).status).toBe(200);
  const pairPeer = async (target: ManagedNode) => {
    const inv = await lanA.post<{ command?: string }>("/api/devices/invitations", { hubUrl: lanOriginA, name: target.name });
    expect(inv.status).toBe(201);
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(inv.data.command ?? "")?.[1];
    expect(inviteToken).toBeTruthy();
    const pair = await lanA.post<DevicePeerConfig>("/api/devices/pair", {
      inviteToken, info: collectDeviceSystemInfo(), rootDir: path.join(target.dataDir, "workspace"),
    }, { token: null });
    expect(pair.status).toBe(200);
    await target.startAsPeer(pair.data);
    await target.peer!.ready;
    return pair.data;
  };
  const cfgB = await pairPeer(nodeB);
  const cfgC = await pairPeer(nodeC);
  return { ip, nodeA, nodeB, nodeC, localA, lanA, cfgB, cfgC };
}

const waitPrimary = (port: number, epoch: number) =>
  poll(async () => {
    const r = await localApi(port).get<ClusterLocalStatusView>("/api/devices/cluster-status");
    return r.ok && r.data.role === "primary" && r.data.epoch === epoch ? r.data : false;
  });

describe("3-node multi-hub warm-standby failover, pre-start fence, and zero-loss failback", () => {
  it("runs full lifecycle: standby grant, sync, crash failover, fence demote, handover, revoke wipe", async () => {
    const { ip, nodeA, nodeB, localA, lanA, cfgB, cfgC } = await setupThreeNodes(["MacMini", "MacBook", "Workstation"]);
    const topicA = await localA.post<{ id: string }>("/api/topics", { title: "集群容灾验证会话" });
    expect(topicA.ok).toBe(true);
    const upA = nodeA.hub!.uploads.saveUpload({
      name: "primary-note.txt", mimeType: "text/plain",
      bytes: Buffer.from("epoch-1-primary-payload", "utf8"), ownerId: "local",
    });

    const sbPath = `/api/devices/${cfgB.deviceId}/standby`;
    const cTok = { token: cfgC.clientToken };
    for (const headers of [{ "x-forwarded-for": "203.0.113.10" }, { origin: "https://evil.example" }]) {
      expect((await lanA.post(sbPath, { enabled: true }, { ...cTok, headers })).status).toBe(403);
    }
    expect((await lanA.post(`${sbPath}?token=${encodeURIComponent(cfgC.clientToken)}`, { enabled: true }, { token: null })).status).toBe(403);

    const viewC = await lanA.get<DeviceInterconnectionView>("/api/devices", cTok);
    expect([viewC.status, viewC.data.canManageHub, viewC.data.canManageStandby]).toEqual([200, true, true]);
    const grant = await lanA.post<DeviceInterconnectionView>(sbPath, { enabled: true }, cTok);
    expect(grant.status).toBe(200);
    expect(grant.data.devices.find((d) => d.id === cfgB.deviceId)?.clusterRole).toBe("standby");

    await poll(async () => {
      const b = (await localA.get<DeviceInterconnectionView>("/api/devices")).data.devices.find((d) => d.id === cfgB.deviceId);
      return b?.syncStatus?.state === "synced" && (b.syncStatus.syncedGeneration ?? 0) >= 1;
    });

    const cAuth = createClusterAuthHeader({ secret: cfgC.clientToken, nodeId: cfgC.deviceId, method: "GET", pathWithQuery: "/api/cluster/sync/manifest" });
    const cSync = await lanA.get<{ code?: string }>("/api/cluster/sync/manifest", { token: null, headers: { [CLUSTER_AUTH_HEADER]: cAuth.header } });
    expect([cSync.status, cSync.data.code]).toEqual([403, "standby_revoked"]);

    const lanB = api(`http://${ip}:${nodeB.port}`);
    const localB = localApi(nodeB.port);
    expect((await lanB.get("/api/devices")).status).toBe(403);
    const pAuth = createClusterAuthHeader({ secret: cfgC.clientToken, nodeId: cfgC.deviceId, method: "POST", pathWithQuery: "/_kulo/cluster/promote", body: "{}" });
    expect((await lanB.post("/_kulo/cluster/promote", {}, { token: null, headers: { [CLUSTER_AUTH_HEADER]: pAuth.header } })).status).toBe(409);

    await nodeA.stop();
    expect([200, 202]).toContain((await localB.post("/api/devices/promote", {})).status);
    await waitPrimary(nodeB.port, 2);

    expect((await nodeB.hub!.listTopics()).some((t) => t.id === topicA.data.id && t.title === "集群容灾验证会话")).toBe(true);
    const loadedA = nodeB.hub!.uploads.getUpload(upA.id);
    expect(loadedA).toBeTruthy();
    expect(fs.readFileSync(loadedA!.filePath, "utf8")).toBe("epoch-1-primary-payload");

    const topicB = await localB.post<{ id: string }>("/api/topics", { title: "备用主机接管期间新建会话" });
    expect(topicB.ok).toBe(true);
    const upB = nodeB.hub!.uploads.saveUpload({
      name: "standby-era-note.txt", mimeType: "text/plain",
      bytes: Buffer.from("epoch-2-standby-payload", "utf8"), ownerId: cfgB.deviceId,
    });

    const fence = await runPreStartFence(nodeA.paths, { defaultRootDir: path.join(nodeA.dataDir, "workspace"), probeTimeoutMs: 3_000 });
    expect(fence.action).toBe("start_peer");
    if (fence.action !== "start_peer") throw new Error("Expected start_peer");
    await nodeA.startAsPeer(fence.peerConfig);
    await nodeA.peer!.ready;

    const failback = await poll(async () => {
      const r = await localB.get<ClusterLocalStatusView>("/api/devices/cluster-status");
      return r.ok && r.data.failbackOffer?.ready ? r.data : false;
    });
    const prefId = readPeerConfig(nodeA.paths.peerConfigPath)?.deviceId;
    expect(failback.failbackOffer?.preferredPrimaryNodeId).toBe(prefId);

    expect([200, 202]).toContain((await localB.post("/api/cluster/handover", { targetNodeId: prefId })).status);
    await waitPrimary(nodeA.port, 3);

    const topicsBack = await nodeA.hub!.listTopics();
    expect(topicsBack.some((t) => t.id === topicA.data.id)).toBe(true);
    expect(topicsBack.some((t) => t.id === topicB.data.id && t.title === "备用主机接管期间新建会话")).toBe(true);
    expect(fs.readFileSync(nodeA.hub!.uploads.getUpload(upA.id)!.filePath, "utf8")).toBe("epoch-1-primary-payload");
    expect(fs.readFileSync(nodeA.hub!.uploads.getUpload(upB.id)!.filePath, "utf8")).toBe("epoch-2-standby-payload");

    await poll(async () => {
      const b = (await localA.get<DeviceInterconnectionView>("/api/devices")).data.devices.find((d) => d.id === cfgB.deviceId);
      return b?.status === "online" && b.clusterRole === "standby";
    });
    expect((await localA.post(sbPath, { enabled: false })).status).toBe(200);
    await poll(async () => !fs.existsSync(nodeB.paths.standbyDir), 10_000);
    expect(fs.existsSync(nodeB.paths.standbyDir)).toBe(false);
  }, 60_000);

  it("enforces reversible HandoverBarrier and remote Peer-triggered promotion when Primary is offline", async () => {
    const { nodeA, nodeB, nodeC, localA, cfgB } = await setupThreeNodes(["PrimaryBarrier", "StandbyRemote", "RemotePeer"]);
    nodeA.hub!.beginHandoverBarrier(10_000);
    const blocked = await localA.post<{ code?: string }>("/api/topics", { title: "blocked-during-handover" });
    expect([blocked.status, blocked.data.code]).toEqual([503, "cluster_handover_in_progress"]);
    nodeA.hub!.releaseHandoverBarrier();
    expect((await localA.post("/api/topics", { title: "restored-after-rollback" })).ok).toBe(true);
    expect((await localA.post(`/api/devices/${cfgB.deviceId}/standby`, { enabled: true })).status).toBe(200);

    await poll(async () => {
      const b = (await localA.get<DeviceInterconnectionView>("/api/devices")).data.devices.find((d) => d.id === cfgB.deviceId);
      const hubs = readPeerConfig(nodeC.paths.peerConfigPath)?.cluster?.hubs;
      return b?.syncStatus?.state === "synced" && Boolean(hubs?.some((h) => h.nodeId === cfgB.deviceId && h.urls.length > 0));
    });

    await nodeA.stop();
    const localC = localApi(nodeC.port);
    const remote = await localC.post<{ delegated?: boolean; targetNodeId?: string }>("/api/devices/promote", { targetNodeId: cfgB.deviceId });
    expect([200, 202]).toContain(remote.status);
    expect(remote.data).toMatchObject({ delegated: true, targetNodeId: cfgB.deviceId });
    await waitPrimary(nodeB.port, 2);
    await poll(async () => {
      const r = await localC.get<DeviceInterconnectionView>("/api/devices");
      return r.ok && r.data.primaryNodeId === cfgB.deviceId && !r.data.hubError;
    });
  }, 60_000);
});

describe("legacy 'local' cluster migration and physical localEnvId invariants", () => {
  it("idempotently migrates all 'local' references across all 4 Durable docs (array & record roles)", async () => {
    const { hub } = await createHubFixture({ prefix: "kulo-migration-", enableLocalEnv: true });
    await hub.harness.commit(async (tx) => {
      const p = await tx.doc(KuloProjectsDoc);
      p.projects["proj-1"] = { id: "proj-1", name: "Moco", deviceId: "local", workspaceDir: "/tmp/proj", directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", createdAt: 1, updatedAt: 1 };
      p.bindings["bind-1"] = { projectId: "proj-1", deviceId: "local", workspaceDir: "/tmp/proj", topicId: "topic-1", createdAt: 1 } as never;
      p.cleanup["local:dir-1"] = { deviceId: "local", directoryId: "dir-1", workspaceDir: "/tmp/proj", failedAt: 1 } as never;
      const st = await tx.doc(KuloStateDoc);
      st.topics["topic-1"] = { id: "topic-1", title: "Work", conversationId: 10, createdAt: 1, updatedAt: 1, targetDeviceId: "local" } as never;
      const base = { role: "developer", roleLabel: "开发", envId: "local", workspaceDir: "/tmp/proj", originTopicId: "topic-1", createdAt: 1, updatedAt: 1 };
      st.tickets["tkt-done"] = { ...base, id: "tkt-done", title: "Finished", status: "done" } as never;
      st.tickets["tkt-sched"] = { ...base, id: "tkt-sched", title: "Scheduled", status: "waiting" } as never;
      st.chatRequestTargets = { "req-1": "local", "req-2": "remote-peer" };
      const set = await tx.doc(KuloSettingsDoc);
      set.roles = [{ id: "developer", label: "开发", prompt: "", model: { provider: "openai", model: "gpt-5" }, external: { kind: "codex", envId: "local", verifiedAt: 1 } } as never];
      set.externalClients = { "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1 } as never };
      const caps = await tx.doc(KuloCapabilitiesDoc);
      caps.connections["conn-1"] = { id: "conn-1", browserEnvId: "local" } as never;
      caps.inputs = { "inp-1": { id: "inp-1", envId: "local", createdAt: 1 } as never };
    }, BG);

    const t1 = "node-macmini-01";
    expect(await migrateLegacyLocalReferences(hub.harness, t1, BG)).toMatchObject({
      migrated: true, projectsUpdated: 1, ticketsUpdated: 2, topicsUpdated: 1, settingsUpdated: true, capabilitiesUpdated: true,
    });
    const [pSnap, sSnap, setSnap, cSnap] = await Promise.all([
      hub.harness.snapshot(KuloProjectsDoc, BG), hub.harness.snapshot(KuloStateDoc, BG),
      hub.harness.snapshot(KuloSettingsDoc, BG), hub.harness.snapshot(KuloCapabilitiesDoc, BG),
    ]);
    expect([pSnap?.projects["proj-1"]?.deviceId, pSnap?.bindings["bind-1"]?.deviceId, pSnap?.cleanup["local:dir-1"], pSnap?.cleanup[`${t1}:dir-1`]?.deviceId]).toEqual([t1, t1, undefined, t1]);
    expect([sSnap?.topics["topic-1"]?.targetDeviceId, sSnap?.tickets["tkt-done"]?.envId, sSnap?.tickets["tkt-sched"]?.envId]).toEqual([t1, t1, t1]);
    expect(sSnap?.chatRequestTargets).toEqual({ "req-1": t1, "req-2": "remote-peer" });
    expect([setSnap?.roles[0]?.external?.envId, setSnap?.externalClients?.["codex:local"], setSnap?.externalClients?.[`codex:${t1}`]?.envId]).toEqual([t1, undefined, t1]);
    expect([cSnap?.connections["conn-1"]?.browserEnvId, cSnap?.inputs?.["inp-1"]?.envId]).toEqual([t1, t1]);
    expect((await migrateLegacyLocalReferences(hub.harness, t1, BG)).migrated).toBe(false);

    await hub.harness.commit(async (tx) => {
      const set = await tx.doc(KuloSettingsDoc);
      set.roles = {
        ext_codex: {
          id: "ext_codex", label: "Codex", whenToUse: "coding", prompt: "", externalClientId: "codex:local",
          external: { kind: "codex", envId: "local", workspaceMode: "staged", permissionPolicy: "ask" } as never,
        },
      };
    }, BG);
    const t2 = "node-macbook-99";
    expect(await migrateLegacyLocalReferences(hub.harness, t2, BG)).toMatchObject({ migrated: true, settingsUpdated: true });
    const recSnap = await hub.harness.snapshot(KuloSettingsDoc, BG);
    expect([recSnap?.roles.ext_codex?.external?.envId, recSnap?.roles.ext_codex?.externalClientId]).toEqual([t2, `codex:${t2}`]);
    expect((await migrateLegacyLocalReferences(hub.harness, t2, BG)).migrated).toBe(false);
  });

  it("keeps EnvManager local env lookup and extraProtectedPaths intact with physical localEnvId", async () => {
    const rootDir = useTempDir("kulo-migration-", { realpath: false });
    const standbyDir = path.join(rootDir, "standby");
    fs.mkdirSync(standbyDir, { recursive: true });
    fs.writeFileSync(path.join(standbyDir, "sync-key.enc"), "top-secret-key", "utf8");
    const { hub } = await createHubFixture({
      enableLocalEnv: true,
      config: { stateDir: path.join(rootDir, "hub"), localEnvId: "node-macmini-01", extraProtectedPaths: [standbyDir] },
    });
    expect([hub.envManager.localEnvId, hub.envManager.isLocalEnv("node-macmini-01"), hub.envManager.isLocalEnv("local")]).toEqual(["node-macmini-01", true, false]);
    const desc = hub.envManager.getEnvDescriptor("node-macmini-01");
    expect(desc).toMatchObject({ kind: "local", id: "node-macmini-01" });
    expect(hub.envManager.createExecutionEnv("node-macmini-01", desc!.rootDir).id).toBe("node:local");
  });
});

describe("cluster authority ordering and security primitives", () => {
  it.each([
    ["epoch > preferredPrimary", { epoch: 2, isPreferredPrimary: false, nodeId: "node-a" }, { epoch: 1, isPreferredPrimary: true, nodeId: "node-z" }],
    ["preferredPrimary > nodeId", { epoch: 2, isPreferredPrimary: true, nodeId: "node-a" }, { epoch: 2, isPreferredPrimary: false, nodeId: "node-z" }],
    ["nodeId tiebreak", { epoch: 2, isPreferredPrimary: false, nodeId: "node-b" }, { epoch: 2, isPreferredPrimary: false, nodeId: "node-a" }],
  ] as const)("orders AuthorityTuple deterministically (%s)", (_label, high, low) => {
    expect([isAuthorityHigher(high, low), compareAuthorityTuples(high, high)]).toEqual([true, 0]);
  });

  it("verifies HMAC-SHA256 cluster auth headers and blocks tampering, replays, and stale timestamps", () => {
    const guard = new ClusterNonceGuard(60_000);
    const secret = "sync-secret-fixture-value-0123456789";
    const body = JSON.stringify({ generation: 4, db: "kulo.sqlite", pages: [0, 1] });
    const now = 1_700_000_000_000;
    const base = { secret, nodeId: "standby-macbook", method: "POST", pathWithQuery: "/api/cluster/sync/sqlite-pages", body, timestampMs: now };
    const resolveSecret = (id: string) => (id === "standby-macbook" ? secret : undefined);
    const check = (headerValue: string, patch: Partial<Parameters<ClusterNonceGuard["verifyAndConsume"]>[0]> = {}) =>
      guard.verifyAndConsume({ headerValue, method: "POST", pathWithQuery: base.pathWithQuery, body, resolveSecret, now, ...patch });

    const signed = createClusterAuthHeader(base);
    expect(check(signed.header)).toEqual({ ok: true, nodeId: "standby-macbook", nonce: signed.nonce });
    expect(check(signed.header, { now: now + 1000 })).toEqual({ ok: false, reason: "replayed_nonce" });
    expect(check(createClusterAuthHeader(base).header, { body: JSON.stringify({ generation: 4, db: "kulo.sqlite", pages: [0, 2] }) })).toEqual({ ok: false, reason: "invalid_hmac" });
    const stale = createClusterAuthHeader({ secret, nodeId: "standby-macbook", method: "GET", pathWithQuery: "/api/cluster/sync/manifest", timestampMs: now - 120_000 });
    expect(check(stale.header, { method: "GET", pathWithQuery: "/api/cluster/sync/manifest", body: undefined })).toEqual({ ok: false, reason: "timestamp_out_of_window" });
  });

  it("encrypts sync envelopes, wraps KEK material, and races LAN ahead of Tailscale via Happy Eyeballs", async () => {
    const [pK, sK, aK] = [generateClusterNodeKeyMaterial(), generateClusterNodeKeyMaterial(), generateClusterNodeKeyMaterial()];
    const pt = Buffer.from(JSON.stringify({ secret: "fixture-api-key-12345" }), "utf8");
    const env = encryptClusterEnvelope({
      plaintext: pt, hubId: "hub-123", epoch: 2, generation: 9, senderNodeId: "node-primary",
      targetNodeId: "node-standby", requestNonce: "nonce-abcdef0123456789", resourceId: "vault",
      recipientX25519PublicKey: sK.x25519PublicKey, senderEd25519PrivateDerB64: pK.ed25519PrivateDerB64,
    });
    const base = {
      envelope: env, expectedHubId: "hub-123", expectedMinEpoch: 2, expectedTargetNodeId: "node-standby",
      expectedRequestNonce: "nonce-abcdef0123456789", expectedResourceId: "vault",
      expectedSenderIdentityPublicKey: pK.ed25519PublicKey, recipientX25519PrivateDerB64: sK.x25519PrivateDerB64,
    };
    expect(verifyAndDecryptClusterEnvelope(base).equals(pt)).toBe(true);
    const badCt = Buffer.from(env.ciphertext, "base64");
    badCt[0] = (badCt[0]! ^ 0xff) & 0xff;
    for (const patch of [
      { expectedSenderIdentityPublicKey: aK.ed25519PublicKey },
      { expectedRequestNonce: "nonce-different-000000" },
      { expectedMinEpoch: 3 },
      { envelope: { ...env, ciphertext: badCt.toString("base64") } },
    ]) expect(() => verifyAndDecryptClusterEnvelope({ ...base, ...patch })).toThrow();

    const kek = randomBytes(32);
    const sealed = encryptKeyMaterialWithKek(pK, kek, "sync-key:/data/kulo");
    expect(decryptKeyMaterialWithKek(sealed, kek, "sync-key:/data/kulo")).toEqual(pK);
    expect(() => decryptKeyMaterialWithKek(sealed, kek, "sync-key:/data/other")).toThrow();

    const aborted: string[] = [];
    const raced = await probeUrlsHappyEyeballs(
      ["http://100.88.1.2:7788", "http://192.168.1.10:7788"],
      async (url, signal) => {
        signal.addEventListener("abort", () => aborted.push(url));
        const lan = url.includes("192.168.");
        await new Promise((r) => setTimeout(r, lan ? 20 : 400));
        return lan ? "lan-ok" : "ts-ok";
      },
      { timeoutMs: 2_000, staggerMs: 100 },
    );
    expect(raced).toEqual({ url: "http://192.168.1.10:7788", value: "lan-ok" });
    expect(aborted).not.toContain("http://100.88.1.2:7788");
  });
});
