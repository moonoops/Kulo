import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLUSTER_AUTH_HEADER,
  ClusterNonceGuard,
  createClusterAuthHeader,
  parseClusterAuthHeader,
  verifyAndDecryptClusterEnvelope,
  type ClusterEncryptedEnvelope,
} from "@kulo/env";
import { ApnsPushConfigViewSchema } from "@kulo/protocol";
import {
  ApnsStore,
  AssistantLedger,
  CLUSTER_APNS_FILES,
  CLUSTER_APNS_HEALTH_CAPABILITY,
  ClusterSyncHttpError,
  ClusterSyncService,
  ConnectionVaultError,
  KuloIdentityFiles,
  LocalConnectionVault,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES,
  StandbyReplicator,
  applyReplicaForPromotion,
  createStandbyVaultNamespace,
  ensureLocalClusterKeys,
  readReplicaState,
  recoverInterruptedClusterTransition,
  resolveClusterPaths,
  resolveHubConfig,
  startKuloHubServer,
  type ClusterSyncManifest,
  type ConnectionVaultKeyStore,
  type KuloHub,
} from "@kulo/hub";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { resolveEffectiveIdentityDir } from "../packages/hub/src/settings.js";
import { isSafeSyncRelativePath, readHealthClearFloor } from "../packages/hub/src/cluster-sync.js";
import { CLUSTER_HEALTH_PROFILE_V2_CAPABILITY } from "../packages/hub/src/cluster-sync-paths.js";
import { sha256File, verifyStagedHealthMeta } from "../packages/hub/src/cluster-sync-extras.js";
import { APPLE_HEALTH_SCHEMA_V1 } from "../packages/hub/src/connectors/apple-health-schema.js";
import { HEALTH_FAILOVER_PAUSE_FILE } from "../packages/hub/src/connectors/apple-health-service.js";
import { fetchWithHubAuth, HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

function tempDir(prefix = "kulo-cluster-sync-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class MemoryKeyStore implements ConnectionVaultKeyStore {
  readonly keys = new Map<string, Buffer>();
  locked = false;

  async checkAvailability(): Promise<void> {
    if (this.locked) throw new ConnectionVaultError("connection_vault_locked");
  }

  async getOrCreateKey(namespace: string, create = true): Promise<Buffer> {
    if (this.locked) throw new ConnectionVaultError("connection_vault_locked");
    let key = this.keys.get(namespace);
    if (!key && create) {
      key = randomBytes(32);
      this.keys.set(namespace, key);
    }
    if (!key) throw new ConnectionVaultError("connection_vault_key_missing");
    return Buffer.from(key);
  }
}

async function mobileSyncNode(id: string) {
  const paths = resolveClusterPaths(tempDir(`kulo-sync-${id}-`));
  const keyStore = new MemoryKeyStore();
  const keys = await ensureLocalClusterKeys({ ...paths, keyStore });
  async function openHub() {
    const stateDir = paths.hubStateDir;
    const hub = await openTestHub({
      connectionVault: new LocalConnectionVault({ stateDir, keyStore }),
      config: { stateDir, identityDir: path.join(stateDir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN,
        enableLocalEnv: false, memory: { ...resolveHubConfig({ stateDir }).memory, enabled: false } },
    });
    cleanups.push(() => hub.close());
    return hub;
  }
  async function listen(hub: KuloHub) {
    const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, clusterPaths: paths,
      clusterKeyStore: keyStore, enableMcpAppSandboxProxy: false });
    cleanups.push(() => server.close());
    return server;
  }
  return { id, paths, keys, keyStore, openHub, listen };
}

async function mobileSyncCluster(withPhone = false) {
  const primary = await mobileSyncNode("primary"), standby = await mobileSyncNode("standby");
  const hubId = randomUUID(), syncToken = randomUUID(), primaryToken = randomUUID(), phoneId = "paired-iphone";
  const paired = (id: string) => ({ id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1,
    envToken: randomUUID(), clientToken: randomUUID() });
  fs.writeFileSync(path.join(primary.paths.hubStateDir, "devices.json"), JSON.stringify({
    version: 1, enabled: true, hubId, localNodeId: primary.id, primaryNodeId: primary.id,
    preferredPrimaryNodeId: primary.id, clusterEpoch: 1, identityPublicKey: primary.keys.ed25519PublicKey,
    devices: [
      ...[primary, standby].map(node => ({ ...paired(node.id), standby: true, syncToken: node === standby ? syncToken : primaryToken,
        identityPublicKey: node.keys.ed25519PublicKey, standbyPublicKey: node.keys.x25519PublicKey })),
      ...(withPhone ? [{ ...paired(phoneId), mobile: { invitationId: randomUUID(), installationHash: "a".repeat(64) } }] : []),
    ],
  }));
  if (withPhone) {
    const connector = vi.spyOn(MobileConnector.prototype, "ensure").mockResolvedValue({
      hubId, spkiSHA256: "a".repeat(64), candidates: [], tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
    });
    cleanups.push(() => { connector.mockRestore(); });
  }
  const hub = await primary.openHub();
  async function startReplication(promotedHub?: KuloHub) {
    const [source, target, token, epoch] = promotedHub ? [standby, primary, primaryToken, 2] as const : [primary, standby, syncToken, 1] as const;
    const server = await source.listen(promotedHub ?? hub);
    const peer = new StandbyReplicator({
      ...target.paths, hubId, nodeId: target.id, syncToken: token, keyStore: target.keyStore,
      getPrimaryUrl: () => server.url, getPrimaryNodeId: () => source.id, getClusterEpoch: () => epoch,
      getPrimaryIdentityPublicKey: () => source.keys.ed25519PublicKey, getNodeKeys: async () => target.keys,
    });
    cleanups.push(() => peer.stop());
    const manifestPath = "/api/cluster/sync/manifest";
    const { header, nonce } = createClusterAuthHeader({ nodeId: target.id, secret: token, method: "GET", pathWithQuery: manifestPath });
    const response = await fetch(server.url + manifestPath, { headers: { [CLUSTER_AUTH_HEADER]: header } });
    expect(response.status).toBe(200);
    const envelope = await response.json() as ClusterEncryptedEnvelope;
    function readManifest(expectedResourceId: string): ClusterSyncManifest {
      const payload = verifyAndDecryptClusterEnvelope({ envelope, expectedResourceId, expectedRequestNonce: nonce,
        expectedHubId: hubId, expectedTargetNodeId: target.id, expectedMinEpoch: epoch,
        expectedSenderIdentityPublicKey: source.keys.ed25519PublicKey, recipientX25519PrivateDerB64: target.keys.x25519PrivateDerB64 });
      return JSON.parse(payload.toString("utf8"));
    }
    return { peer, readManifest };
  }
  return { primary, standby, phoneId, hubId, hub, startReplication };
}

async function startMockSyncPrimary(options: {
  syncService: ClusterSyncService;
  syncToken: string;
  standbyNodeId: string;
  onSqlitePages?: (pages: number[]) => void;
}): Promise<{ origin: string; close: () => Promise<void> }> {
  const guard = new ClusterNonceGuard();
  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const authHeader = typeof req.headers[CLUSTER_AUTH_HEADER] === "string" ? req.headers[CLUSTER_AUTH_HEADER] : undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks);

    const parsed = parseClusterAuthHeader(authHeader);
    if (!parsed) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (parsed.nodeId !== options.standbyNodeId) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Revoked", code: "standby_revoked" }));
      return;
    }
    const auth = guard.verifyAndConsume({
      headerValue: authHeader,
      method: req.method ?? "GET",
      pathWithQuery: req.url ?? parsedUrl.pathname,
      body: req.method === "POST" ? rawBody : undefined,
      resolveSecret: () => options.syncToken,
    });
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: auth.reason }));
      return;
    }

    try {
      if (parsedUrl.pathname === "/api/cluster/sync/manifest" && req.method === "GET") {
        const env = await options.syncService.serveManifest(auth.nodeId, auth.nonce);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(env));
        return;
      }
      if (parsedUrl.pathname === "/api/cluster/sync/sqlite-pages" && req.method === "POST") {
        const body = JSON.parse(rawBody.toString("utf8")) as { generation: number; db: string; pages: number[] };
        options.onSqlitePages?.(body.pages);
        const env = await options.syncService.serveSqlitePages(auth.nodeId, auth.nonce, body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(env));
        return;
      }
      if (parsedUrl.pathname === "/api/cluster/sync/file" && req.method === "GET") {
        const env = await options.syncService.serveFile(auth.nodeId, auth.nonce, {
          generation: Number(parsedUrl.searchParams.get("generation")),
          relPath: parsedUrl.searchParams.get("path") ?? "",
          ...(parsedUrl.searchParams.has("offset") ? { offset: Number(parsedUrl.searchParams.get("offset")) } : {}),
          ...(parsedUrl.searchParams.has("length") ? { length: Number(parsedUrl.searchParams.get("length")) } : {}),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(env));
        return;
      }
      if (parsedUrl.pathname === "/api/cluster/sync/vault" && req.method === "GET") {
        const env = await options.syncService.serveVault(auth.nodeId, auth.nonce, Number(parsedUrl.searchParams.get("generation")));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(env));
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (error) {
      const status = error instanceof ClusterSyncHttpError ? error.status : 500;
      const code = error instanceof ClusterSyncHttpError ? error.code : "error";
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error), code }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock sync server");
  const close = () => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  cleanups.push(close);
  return { origin: `http://127.0.0.1:${addr.port}`, close };
}

describe("warm-standby tiered sync engine and crash-idempotent promotion", () => {
  it("boots a promoted Hub with its replicated Health clear floor, samples, APNs registration and vault key", async () => {
    const { primary, standby, phoneId, hub, startReplication } = await mobileSyncCluster(true);
    const primaryDir = primary.paths.hubStateDir, promotedDir = standby.paths.hubStateDir;
    const cacheFile = "cache/apns-runtime-state.json", importDir = "cache/health-import";
    await hub.appleHealth.updateConfig({ enabled: true, allowedCategories: ["body"] });
    const { clearEpoch, clearedAt } = await hub.appleHealth.clearAll(0);
    expect(clearEpoch).toBe(1);
    const measuredAtMs = Date.now();
    const bodySample = { hkUuid: randomUUID(), metric: "body_mass_kg", value: 71.5, unit: "kg", measuredAtMs, timezone: "UTC" } as const;
    const upload = await hub.appleHealth.ingest(phoneId, {
      batchId: randomUUID(), contentHash: randomUUID(), clearEpoch, sourceKind: "ios", syncedAt: measuredAtMs, bodySamples: [bodySample],
    });
    expect(upload.accepted.bodySamples).toBe(1);
    const sourceState = hub.appleHealth.getSyncState(phoneId);

    const apns = new ApnsStore({ stateDir: primaryDir, connectionManager: hub.connectionManager,
      devices: { isMobilePrincipal: id => id === phoneId }, env: {} });
    await apns.ready;
    await apns.saveConfig({ pushRelayEnabled: true, contentPreview: "full" });
    await apns.saveConfig({ contentPreview: "title" });
    const apnsToken = randomBytes(32).toString("hex");
    const pushKeyB64Url = randomBytes(32).toString("base64url");
    const relayToken = "kpr1.cluster." + randomBytes(32).toString("base64url");
    await apns.registerDevice(phoneId, {
      apnsToken, pushToStartToken: randomBytes(32).toString("hex"), environment: "sandbox", bundleId: "io.kulo.app",
      pushRelay: { origin: apns.relayStore.relayOrigin, relayToken, grantGeneration: 1, expiresAt: Date.now() + 90 * 86_400_000 },
      e2ee: { kid: "cluster-k1", keyVersion: 1, pushKeyB64Url },
    }, { protocolVersion: 2 });
    apns.updateDeviceState(phoneId, { pendingBadgeCount: 8, lastErrorCode: "BadDeviceToken" });
    fs.mkdirSync(path.join(primaryDir, importDir), { recursive: true });
    fs.writeFileSync(path.join(primaryDir, importDir, "partial.xml"), "<HealthData/>");

    const getHealthMeta = vi.spyOn(hub.appleHealth, "getClusterMeta");
    const { peer, readManifest } = await startReplication();
    expect(getHealthMeta).toHaveBeenCalled();
    const manifest = readManifest("manifest:" + CLUSTER_APNS_HEALTH_CAPABILITY);
    expect(manifest.files.map(file => file.path)).toEqual(expect.arrayContaining([...CLUSTER_APNS_FILES]));
    expect(manifest.files.map(file => file.path)).not.toContain(cacheFile);
    expect(manifest.files.some(file => file.path.startsWith(importDir + "/"))).toBe(false);
    const health = manifest.sqlite.find(db => db.name === "health.sqlite");
    expect(health?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.requiredCapabilities).toContain(CLUSTER_HEALTH_PROFILE_V2_CAPABILITY);
    expect(manifest.healthMeta).toEqual({ clearTargetEpoch: clearEpoch, appliedClearEpoch: clearEpoch,
      clearedAt, schemaVersion: 2, sha256: health!.sha256 });
    const replica = await peer.syncForHandover(manifest.generation);
    expect(replica.healthMeta).toEqual(manifest.healthMeta);
    for (const file of CLUSTER_APNS_FILES) {
      expect(fs.readFileSync(path.join(peer.replicaDir, file)).equals(fs.readFileSync(path.join(primaryDir, file)))).toBe(true);
    }
    for (const file of [cacheFile, importDir]) expect(fs.existsSync(path.join(peer.replicaDir, file))).toBe(false);
    const replicaVault = new LocalConnectionVault({ stateDir: peer.replicaDir, helperStateDir: promotedDir,
      namespaceOverride: createStandbyVaultNamespace(standby.paths.dataDir), keyStore: standby.keyStore });
    expect((await replicaVault.get("apns:device:" + phoneId))?.pushKeySecret === pushKeyB64Url).toBe(true);
    await peer.stop();

    fs.mkdirSync(path.join(promotedDir, importDir), { recursive: true });
    fs.writeFileSync(path.join(promotedDir, importDir, "abandoned.xml"), "<HealthData/>");
    fs.writeFileSync(path.join(promotedDir, "cache", "unrelated"), "host-local");
    fs.writeFileSync(path.join(promotedDir, cacheFile), JSON.stringify({ version: 1, devices: {},
      lastConfigError: "InvalidProviderToken", lastConfigErrorAt: Date.now() }));
    await applyReplicaForPromotion(standby.paths, { nodeId: standby.id, targetEpoch: 2, reason: "handover",
      primaryIdentityPublicKey: primary.keys.ed25519PublicKey, keyStore: standby.keyStore });
    expect(fs.existsSync(path.join(promotedDir, cacheFile))).toBe(false);
    const promotedHub = await standby.openHub();
    const server = await standby.listen(promotedHub);
    expect(fs.existsSync(path.join(promotedDir, importDir))).toBe(false);
    expect(fs.readFileSync(path.join(promotedDir, "cache", "unrelated"), "utf8")).toBe("host-local");
    expect(promotedHub.appleHealth.getSyncState(phoneId)).toEqual(sourceState);
    const summary = promotedHub.appleHealth.query("summary", { date: new Date(measuredAtMs).toISOString().slice(0, 10) });
    expect(summary.bodySamples).toMatchObject([{ metric: bodySample.metric, value: bodySample.value, measuredAtMs }]);

    async function pushConfig() {
      const response = await fetchWithHubAuth(server.url + "/api/mobile/push/config");
      expect(response.status).toBe(200);
      return ApnsPushConfigViewSchema.parse(await response.json());
    }
    const initial = await pushConfig();
    expect(initial).toMatchObject({ pushRelayEnabled: true, contentPreview: "title", vaultAvailable: true,
      registeredDevices: [
        { deviceId: phoneId, tokenPrefix: apnsToken.slice(0, 8) + "…", hasPushToStartToken: true, route: "pushRelay", e2eeStatus: "ready", e2eeKeyId: "cluster-k1" },
      ] });
    expect(initial.registeredDevices[0]?.lastErrorCode).toBeUndefined();
    const configFile = path.join(promotedDir, "apns-config.json");
    const configOnDisk = JSON.parse(fs.readFileSync(configFile, "utf8"));
    fs.writeFileSync(configFile, JSON.stringify({ ...configOnDisk, contentPreview: "none" }));
    expect((await pushConfig()).contentPreview).toBe("title");
    await server.reloadApnsFromDisk();
    expect(await pushConfig()).toMatchObject({ pushRelayEnabled: true, contentPreview: "none", vaultAvailable: true });
  });

  it("refuses promotion before touching the local Hub when the replica no longer matches its Health metadata", async () => {
    const { primary, standby, hub, startReplication } = await mobileSyncCluster();
    await hub.appleHealth.clearAll(0);
    const { peer, readManifest } = await startReplication();
    const manifest = readManifest("manifest:" + CLUSTER_APNS_HEALTH_CAPABILITY);
    const state = await peer.syncForHandover(manifest.generation);
    await peer.stop();
    const promote = () => applyReplicaForPromotion(standby.paths, { nodeId: standby.id, targetEpoch: 2,
      reason: "failover", primaryIdentityPublicKey: primary.keys.ed25519PublicKey, keyStore: standby.keyStore });
    const dbPath = path.join(peer.replicaDir, "health.sqlite");
    const statePath = path.join(peer.replicaDir, "replica-state.json");

    fs.renameSync(dbPath, dbPath + ".saved");
    await expect(promote()).rejects.toThrow(/health\.sqlite/);
    fs.renameSync(dbPath + ".saved", dbPath);
    fs.writeFileSync(statePath, JSON.stringify({ ...state, healthMeta: { ...state.healthMeta, sha256: "0".repeat(64) } }));
    await expect(promote()).rejects.toThrow(/摘要/);
    fs.writeFileSync(statePath, JSON.stringify({ ...state, healthMeta: undefined }));
    await expect(promote()).rejects.toThrow(/缺少同步校验信息/);
    expect(fs.existsSync(standby.paths.clusterTransitionPath)).toBe(false);
    expect(fs.existsSync(path.join(standby.paths.hubStateDir, "kulo.sqlite"))).toBe(false);
  });

  it("preserves the verified v1 replica bytes, migrates only the promoted copy and replicates the next v2 backup", async () => {
    const { primary, standby, hubId, phoneId, startReplication } = await mobileSyncCluster();
    const syncedAt = Date.now(), clearedAt = syncedAt - 1000;
    const legacy = new DatabaseSync(path.join(primary.paths.hubStateDir, "health.sqlite"));
    try {
      legacy.exec(APPLE_HEALTH_SCHEMA_V1);
      legacy.prepare("UPDATE sync_meta SET clear_epoch=4, applied_clear_epoch=4, cleared_at=?").run(clearedAt);
      legacy.prepare(`INSERT INTO health_sources (source_device_id, device_name, source_kind, enabled_categories, last_synced_at)
        VALUES (?, 'Legacy phone', 'ios', '["activity"]', ?)`).run(phoneId, syncedAt);
    } finally { legacy.close(); }

    const { peer, readManifest } = await startReplication();
    const resource = "manifest:" + CLUSTER_APNS_HEALTH_CAPABILITY;
    const v1 = readManifest(resource);
    expect(v1.healthMeta).toMatchObject({ schemaVersion: 1, clearTargetEpoch: 4, clearedAt });
    expect(v1.requiredCapabilities).not.toContain(CLUSTER_HEALTH_PROFILE_V2_CAPABILITY);
    await peer.syncForHandover(v1.generation);
    await peer.stop();
    const v1Replica = path.join(peer.replicaDir, "health.sqlite"), active = path.join(standby.paths.hubStateDir, "health.sqlite");
    verifyStagedHealthMeta(peer.replicaDir, v1.healthMeta);
    expect(sha256File(v1Replica).sha256).toBe(v1.healthMeta!.sha256);
    expect(readHealthClearFloor(standby.paths.standbyDir, hubId)).toEqual({ hubId, clearTargetEpoch: 4, clearedAt });
    expect(fs.statSync(path.join(standby.paths.standbyDir, "health-clear-floor.json")).mode & 0o777).toBe(0o600);
    expect(readHealthClearFloor(standby.paths.standbyDir, randomUUID())).toBeUndefined();

    const pauseFile = path.join(standby.paths.hubStateDir, HEALTH_FAILOVER_PAUSE_FILE);
    fs.writeFileSync(pauseFile, "old quarantine");
    await applyReplicaForPromotion(standby.paths, { nodeId: standby.id, targetEpoch: 2, reason: "handover",
      primaryIdentityPublicKey: primary.keys.ed25519PublicKey, keyStore: standby.keyStore });
    expect(fs.existsSync(pauseFile)).toBe(false);
    expect(sha256File(active).sha256).toBe(v1.healthMeta!.sha256);
    const promotedHub = await standby.openHub();
    expect(promotedHub.appleHealth.getClusterMeta()).toMatchObject({ schemaVersion: 2, clearTargetEpoch: 4, clearedAt });
    expect(promotedHub.appleHealth.getSyncState(phoneId)).toMatchObject({ clearEpoch: 4, lastSyncedAt: syncedAt });
    const next = await startReplication(promotedHub);
    const v2 = next.readManifest(resource);
    expect(v2.healthMeta).toMatchObject({ schemaVersion: 2, clearTargetEpoch: 4, clearedAt });
    expect(v2.requiredCapabilities).toContain(CLUSTER_HEALTH_PROFILE_V2_CAPABILITY);
    expect(v2.healthMeta!.sha256).not.toBe(v1.healthMeta!.sha256);
    await next.peer.syncForHandover(v2.generation);
    verifyStagedHealthMeta(next.peer.replicaDir, v2.healthMeta);
    expect(sha256File(v1Replica).sha256).toBe(v1.healthMeta!.sha256);
  });

  it.each(["same-cluster active database", "requested epoch"] as const)(
    "fences an older replica using the %s across state loss, failover and retry", async (floorSource) => {
      const { primary, standby, hubId, hub, phoneId, startReplication } = await mobileSyncCluster();
      await hub.appleHealth.updateConfig({ enabled: true });
      const { clearEpoch, clearedAt } = await hub.appleHealth.clearAll(0);
      const syncedAt = Date.now();
      await hub.appleHealth.ingest(phoneId, { sourceKind: "ios", clearEpoch, batchId: randomUUID(), contentHash: randomUUID(),
        syncedAt, bodySamples: [{ hkUuid: randomUUID(), metric: "body_mass_kg", value: 60, unit: "kg", measuredAtMs: syncedAt, timezone: "UTC" }] });
      const { peer, readManifest } = await startReplication();
      const manifest = readManifest("manifest:" + CLUSTER_APNS_HEALTH_CAPABILITY);
      const state = await peer.syncForHandover(manifest.generation);
      const active = path.join(standby.paths.hubStateDir, "health.sqlite");
      const knownEpoch = clearEpoch + 1, fromActive = floorSource === "same-cluster active database";
      if (fromActive) {
        fs.copyFileSync(path.join(peer.replicaDir, "devices.json"), path.join(standby.paths.hubStateDir, "devices.json"));
        const local = new DatabaseSync(active);
        try {
          local.exec(APPLE_HEALTH_SCHEMA_V1);
          local.prepare("UPDATE sync_meta SET clear_epoch=?, applied_clear_epoch=?, cleared_at=?").run(knownEpoch, knownEpoch, clearedAt + 1);
        } finally { local.close(); }
      }
      const promote = (reason: "handover" | "failover", expectedMinHealthClearEpoch?: number) =>
        applyReplicaForPromotion(standby.paths, { nodeId: standby.id, targetEpoch: 2, reason,
          expectedMinHealthClearEpoch, primaryIdentityPublicKey: primary.keys.ed25519PublicKey, keyStore: standby.keyStore });
      await expect(promote("handover", fromActive ? undefined : knownEpoch)).rejects.toThrow("备用副本健康数据清除状态落后于已知底线");
      expect(fs.existsSync(standby.paths.clusterTransitionPath)).toBe(false);
      expect(fs.existsSync(active)).toBe(fromActive);
      expect(readHealthClearFloor(standby.paths.standbyDir, hubId)).toEqual({
        hubId, clearTargetEpoch: knownEpoch, clearedAt: fromActive ? clearedAt + 1 : clearedAt,
      });

      const stateFile = path.join(peer.replicaDir, "replica-state.json");
      fs.unlinkSync(stateFile);
      expect(await peer.triggerSync()).toBeNull();
      expect(peer.status.error).toMatch(/回退了已应用的健康数据清除记录/);
      expect(fs.existsSync(stateFile)).toBe(false);
      fs.writeFileSync(stateFile, JSON.stringify(state));
      await peer.stop();
      for (let attempt = 0; attempt < 2; attempt++) {
        await promote("failover");
        expect(fs.existsSync(active)).toBe(false);
        expect(fs.statSync(path.join(standby.paths.hubStateDir, HEALTH_FAILOVER_PAUSE_FILE)).mode & 0o777).toBe(0o600);
      }
      const promotedHub = await standby.openHub();
      expect(promotedHub.appleHealth.getStatus()).toMatchObject({ degraded: true, degradedReason: "failover_health_clear_floor_unverified", sources: [] });
      expect(() => promotedHub.appleHealth.query("summary", {})).toThrow(expect.objectContaining({ status: 503 }));
      await expect(async () => promotedHub.backupSyncSqlite("health.sqlite", path.join(tempDir(), "backup.sqlite")))
        .rejects.toThrow(expect.objectContaining({ status: 503 }));
    });

  it.each(["active database", "saved floor"] as const)("quarantines an unreadable %s across repeated failover", async (damaged) => {
    const { primary, standby, hubId, hub, startReplication } = await mobileSyncCluster();
    const { clearEpoch, clearedAt } = await hub.appleHealth.clearAll(0);
    const { peer, readManifest } = await startReplication();
    const manifest = readManifest("manifest:" + CLUSTER_APNS_HEALTH_CAPABILITY);
    await peer.syncForHandover(manifest.generation);
    const active = path.join(standby.paths.hubStateDir, "health.sqlite");
    const floorFile = path.join(standby.paths.standbyDir, "health-clear-floor.json");
    const marker = path.join(standby.paths.hubStateDir, HEALTH_FAILOVER_PAUSE_FILE);
    const damagedFile = damaged === "active database" ? active : floorFile;
    fs.copyFileSync(path.join(peer.replicaDir, "devices.json"), path.join(standby.paths.hubStateDir, "devices.json"));
    fs.writeFileSync(damagedFile, "incomplete file", { mode: 0o600 });
    if (damaged === "saved floor") {
      expect(await peer.triggerSync()).toBeNull();
      expect(peer.status.error).toBe("备用健康数据清除底线文件无效。");
    }
    await peer.stop();
    const promote = (reason: "handover" | "failover", expectedMinHealthClearEpoch?: number) =>
      applyReplicaForPromotion(standby.paths, { nodeId: standby.id, targetEpoch: 2, reason, expectedMinHealthClearEpoch,
        primaryIdentityPublicKey: primary.keys.ed25519PublicKey, keyStore: standby.keyStore });
    await expect(promote("failover", -1)).rejects.toThrow("健康数据清除底线无效");
    await expect(promote("handover")).rejects.toThrow("备用副本健康数据清除状态落后于已知底线，无法切换为主机。");
    expect(fs.readFileSync(damagedFile, "utf8")).toBe("incomplete file");
    expect(fs.existsSync(standby.paths.clusterTransitionPath)).toBe(false);
    await promote("failover");
    expect(fs.existsSync(path.join(standby.paths.hubStateDir, "kulo.sqlite"))).toBe(true);
    expect(fs.existsSync(active)).toBe(false);
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toMatchObject({ hubId, unverified: true });
    if (damaged === "active database") {
      expect(readHealthClearFloor(standby.paths.standbyDir, hubId)).toEqual({ hubId, clearTargetEpoch: clearEpoch, clearedAt, unverified: true });
      fs.unlinkSync(marker);
    } else {
      expect(fs.readFileSync(floorFile, "utf8")).toBe("incomplete file");
      fs.unlinkSync(floorFile);
    }
    await promote("failover");
    expect(fs.existsSync(active)).toBe(false);
    const promotedHub = await standby.openHub();
    expect(promotedHub.appleHealth.getStatus()).toMatchObject({ degraded: true, degradedReason: "failover_health_clear_floor_unverified" });
  });

  it("rejects a pristine manifest that omits a previously observed clear even without replica-state", async () => {
    const { hubId, standby, startReplication } = await mobileSyncCluster();
    const { peer, readManifest } = await startReplication();
    expect(readManifest("manifest").healthMeta).toBeUndefined();
    fs.writeFileSync(path.join(standby.paths.standbyDir, "health-clear-floor.json"),
      JSON.stringify({ hubId, clearTargetEpoch: 1, clearedAt: Date.now() }), { mode: 0o600 });
    expect(await peer.triggerSync()).toBeNull();
    expect(peer.status.error).toMatch(/回退了已应用的健康数据清除记录/);
    expect(fs.existsSync(peer.replicaDir)).toBe(false);
  });

  it.each(["pristine", "health.sqlite", ...CLUSTER_APNS_FILES])("negotiates a %s primary with a standby lacking APNs/Health support", async feature => {
    const { primary, standby, hub, startReplication } = await mobileSyncCluster();
    if (feature === "health.sqlite") await hub.appleHealth.clearAll(0);
    if (feature === "apns-config.json") fs.writeFileSync(path.join(primary.paths.hubStateDir, feature), JSON.stringify({ version: 1, enabled: false }));
    if (feature === "apns-devices.json") fs.writeFileSync(path.join(primary.paths.hubStateDir, feature), JSON.stringify({ version: 1, tokenGeneration: 0, devices: {} }));
    const { peer, readManifest } = await startReplication();
    const supported = new Set([...SUPPORTED_STANDBY_SYNC_CAPABILITIES].filter(cap => cap !== CLUSTER_APNS_HEALTH_CAPABILITY));
    const capabilities = vi.spyOn(SUPPORTED_STANDBY_SYNC_CAPABILITIES, "has").mockImplementation(cap => supported.has(cap));
    try {
      if (feature === "pristine") {
        const manifest = readManifest("manifest");
        expect(manifest.requiredCapabilities ?? []).not.toContain(CLUSTER_APNS_HEALTH_CAPABILITY);
        const replica = await peer.syncForHandover(manifest.generation);
        expect(replica.generation).toBeGreaterThanOrEqual(manifest.generation);
        expect(replica.healthMeta).toBeUndefined();
      } else {
        const manifest = readManifest("manifest:" + CLUSTER_APNS_HEALTH_CAPABILITY);
        expect(manifest.requiredCapabilities).toContain(CLUSTER_APNS_HEALTH_CAPABILITY);
        expect(() => readManifest("manifest")).toThrow(/信封头校验失败/);
        expect(await peer.triggerSync()).toBeNull();
        expect(peer.status).toMatchObject({ state: "error", syncedGeneration: 0, error: expect.stringContaining(CLUSTER_APNS_HEALTH_CAPABILITY) });
        expect(fs.existsSync(path.join(standby.paths.standbyDir, "staging"))).toBe(false);
        expect(fs.existsSync(peer.replicaDir)).toBe(false);
      }
    } finally { capabilities.mockRestore(); }
  });

  it("replicates kulo.sqlite + assistant.sqlite incrementally by 4KB pages, re-encrypts Vault across independent KeyStores, syncs uploads, and preserves local host files on promotion", async () => {
    const primaryData = tempDir("kulo-primary-");
    const standbyData = tempDir("kulo-standby-");
    const primaryPaths = resolveClusterPaths(primaryData);
    const standbyPaths = resolveClusterPaths(standbyData);
    fs.mkdirSync(primaryPaths.hubStateDir, { recursive: true });
    fs.mkdirSync(standbyPaths.hubStateDir, { recursive: true });

    const primaryKeyStore = new MemoryKeyStore();
    const standbyKeyStore = new MemoryKeyStore();
    const primaryKeys = await ensureLocalClusterKeys({
      dataDir: primaryData,
      hubStateDir: primaryPaths.hubStateDir,
      standbyDir: primaryPaths.standbyDir,
      keyStore: primaryKeyStore,
    });
    const standbyKeys = await ensureLocalClusterKeys({
      dataDir: standbyData,
      hubStateDir: standbyPaths.hubStateDir,
      standbyDir: standbyPaths.standbyDir,
      keyStore: standbyKeyStore,
    });

    const hubId = "hub-cluster-sync-test";
    const primaryNodeId = "node-macmini";
    const standbyNodeId = "node-macbook";
    const syncToken = "sync-tok-fixture-0123456789abcdef";

    // Populate primary kulo.sqlite (WAL mode) with multiple pages
    const primaryDbPath = path.join(primaryPaths.hubStateDir, "kulo.sqlite");
    const primaryDb = new DatabaseSync(primaryDbPath);
    cleanups.push(() => primaryDb.close());
    primaryDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
    const insert = primaryDb.prepare("INSERT INTO items (id, body) VALUES (?, ?)");
    for (let i = 1; i <= 40; i++) insert.run(i, `payload-${i}-${"x".repeat(800)}`);

    // Populate primary assistant.sqlite
    const ledger = new AssistantLedger({ stateDir: primaryPaths.hubStateDir });
    cleanups.push(() => ledger.close());
    await ledger.recordDigest({
      createdAt: Date.now(),
      appId: "com.apple.mail",
      appLabel: "Mail",
      category: "work",
      disposition: "archive",
      urgency: "normal",
      digest: "Invoice approved by finance",
      eventIds: ["evt-1"],
      situationKey: "mail:invoice",
    }, (s) => s);

    // Populate primary Vault
    const primaryVault = new LocalConnectionVault({ stateDir: primaryPaths.hubStateDir, keyStore: primaryKeyStore });
    await primaryVault.set("durable-secret:00000000-0000-4000-8000-000000000001", { value: "fixture-primary-secret-999" });

    // Populate primary managed identity + backup (verify managed:identity portability!)
    const primaryIdentityDir = path.join(primaryPaths.hubStateDir, "identity");
    fs.mkdirSync(primaryIdentityDir, { recursive: true });
    const primaryIdentity = new KuloIdentityFiles(
      () => ({ directory: primaryIdentityDir, directoryRevision: 1 }),
      { managedDirectory: primaryIdentityDir },
    );
    const initRead = await primaryIdentity.read("relationship.md");
    const saved = await primaryIdentity.saveRelationship({
      file: "relationship.md",
      expected: initRead.version,
      content: "# 协作关系\n主节点写入的长期偏好。",
      summary: "首次记录偏好",
    });
    expect(saved.backupId).toBeTruthy();

    // Populate primary devices.json & an upload file > 1MB (tests multi-chunk Range resume)
    fs.writeFileSync(
      path.join(primaryPaths.hubStateDir, "devices.json"),
      JSON.stringify({
        version: 1,
        hubId,
        enabled: true,
        localName: "Mac mini",
        localNodeId: primaryNodeId,
        legacyLocalNodeId: primaryNodeId,
        clusterEpoch: 1,
        primaryNodeId,
        preferredPrimaryNodeId: primaryNodeId,
        identityPublicKey: primaryKeys.ed25519PublicKey,
        devices: [
          {
            id: primaryNodeId,
            name: "Mac mini",
            envToken: "env-p",
            clientToken: "cli-p",
            syncToken: "sync-p",
            rootDir: "/tmp",
            pairedAt: 1,
            standby: true,
            standbyPriority: 0,
            standbyPublicKey: primaryKeys.x25519PublicKey,
            identityPublicKey: primaryKeys.ed25519PublicKey,
          },
          {
            id: standbyNodeId,
            name: "MacBook Pro",
            envToken: "env-s",
            clientToken: "cli-s",
            syncToken,
            rootDir: "/tmp",
            pairedAt: 2,
            standby: true,
            standbyPriority: 1,
            standbyPublicKey: standbyKeys.x25519PublicKey,
            identityPublicKey: standbyKeys.ed25519PublicKey,
          },
        ],
      }),
    );
    const uploadsDir = path.join(primaryPaths.hubStateDir, "uploads", "blobs");
    fs.mkdirSync(uploadsDir, { recursive: true });
    const largeUpload = randomBytes(1_250_000);
    fs.writeFileSync(path.join(uploadsDir, "report.bin"), largeUpload);

    const syncService = new ClusterSyncService({
      stateDir: primaryPaths.hubStateDir,
      getHubId: () => hubId,
      getPrimaryNodeId: () => primaryNodeId,
      getClusterEpoch: () => 1,
      hasRemoteStandbys: () => true,
      getEffectiveIdentityDir: () => primaryIdentityDir,
      backupAssistantLedger: (dest) => ledger.backupTo(dest),
      readVaultEntries: () => primaryVault.entries(),
      getSenderKeys: () => primaryKeys,
      resolveStandbyPublicKey: (id) => (id === standbyNodeId ? standbyKeys.x25519PublicKey : undefined),
      notifySyncAvailable: () => {},
      debounceMs: 50,
      maxDelayMs: 100,
    });
    cleanups.push(() => syncService.close());

    const fetchedPageCounts: number[] = [];
    const mockServer = await startMockSyncPrimary({
      syncService,
      syncToken,
      standbyNodeId,
      onSqlitePages: (pages) => fetchedPageCounts.push(pages.length),
    });

    const replicator = new StandbyReplicator({
      dataDir: standbyData,
      hubStateDir: standbyPaths.hubStateDir,
      standbyDir: standbyPaths.standbyDir,
      hubId,
      nodeId: standbyNodeId,
      syncToken,
      getPrimaryUrl: () => mockServer.origin,
      getPrimaryNodeId: () => primaryNodeId,
      getPrimaryIdentityPublicKey: () => primaryKeys.ed25519PublicKey,
      getClusterEpoch: () => 1,
      getNodeKeys: async () => standbyKeys,
      keyStore: standbyKeyStore,
    });
    cleanups.push(() => replicator.stop());

    // 1. Baseline sync (gen 1)
    const gen1Manifest = await syncService.flushNow();
    expect(gen1Manifest.generation).toBe(1);
    const state1 = await replicator.syncForHandover(1);
    expect(state1.generation).toBe(1);
    expect(state1.uploadsComplete).toBe(true);
    const totalPagesGen1 = fetchedPageCounts.reduce((a, b) => a + b, 0);
    expect(totalPagesGen1).toBeGreaterThan(5);

    // 2. Incremental mutation of 1 row -> gen 2 fetches dramatically fewer pages!
    fetchedPageCounts.length = 0;
    primaryDb.prepare("UPDATE items SET body = ? WHERE id = 1").run("updated-row-1");
    syncService.markDirty("sqlite");
    const gen2Manifest = await syncService.flushNow();
    expect(gen2Manifest.generation).toBe(2);
    const state2 = await replicator.syncForHandover(2);
    expect(state2.generation).toBe(2);
    const deltaPagesGen2 = fetchedPageCounts.reduce((a, b) => a + b, 0);
    expect(deltaPagesGen2).toBeGreaterThan(0);
    expect(deltaPagesGen2).toBeLessThan(totalPagesGen1);

    // 3. Verify Standby's Vault re-encrypted under Standby's own KeyStore
    const standbyVault = new LocalConnectionVault({
      stateDir: replicator.replicaDir,
      helperStateDir: standbyPaths.hubStateDir,
      namespaceOverride: createStandbyVaultNamespace(standbyData),
      keyStore: standbyKeyStore,
    });
    expect(await standbyVault.get("durable-secret:00000000-0000-4000-8000-000000000001")).toEqual({
      value: "fixture-primary-secret-999",
    });

    // 4. Plant local host-owned files AND foreign standalone hub + stale WAL files on Standby
    fs.mkdirSync(path.join(standbyPaths.hubStateDir, "managed-hindsight"), { recursive: true });
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "managed-hindsight", "local.db"), "hindsight-local");
    fs.mkdirSync(path.join(standbyPaths.hubStateDir, "cache", "thumbnails"), { recursive: true });
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "cache", "thumbnails", "att_oldcache1-0000000000000000.v1.webp"), "RIFF0000WEBP");
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "memory-llm-bridge.json"), "{\"local\":true}");
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "runtime-token"), "local-standby-token");
    fs.mkdirSync(path.join(standbyPaths.hubStateDir, "mobile-connect"), { recursive: true });
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "mobile-connect", "old.pem"), "old-standalone-cert");
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "devices.json"), JSON.stringify({ version: 1, hubId: "foreign-standalone-hub", enabled: false, devices: [] }));
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "kulo.sqlite-wal"), "STALE-CORRUPT-WAL");
    fs.writeFileSync(path.join(standbyPaths.hubStateDir, "kulo.sqlite.redaction-pending"), "1");

    // 5. Promote Standby -> verify preserved local dirs, archived standalone hub, cleaned WAL, restored DB/Vault/Identity/Uploads
    const promoted = await applyReplicaForPromotion(standbyPaths, {
      nodeId: standbyNodeId,
      targetEpoch: 2,
      reason: "failover",
      primaryIdentityPublicKey: primaryKeys.ed25519PublicKey,
      keyStore: standbyKeyStore,
    });
    expect(promoted.hubId).toBe(hubId);
    expect(promoted.epoch).toBe(2);
    expect(promoted.archivedStandalonePath).toBeTruthy();
    expect(fs.existsSync(path.join(promoted.archivedStandalonePath!, "mobile-connect", "old.pem"))).toBe(true);
    expect(fs.existsSync(path.join(standbyPaths.hubStateDir, "mobile-connect"))).toBe(false);
    expect(fs.existsSync(path.join(standbyPaths.hubStateDir, "kulo.sqlite-wal"))).toBe(false);
    expect(fs.existsSync(path.join(standbyPaths.hubStateDir, "kulo.sqlite.redaction-pending"))).toBe(false);
    // Preserved local host files remain untouched (regenerable cache is not archived into standalone-backups)
    expect(fs.readFileSync(path.join(standbyPaths.hubStateDir, "managed-hindsight", "local.db"), "utf8")).toBe("hindsight-local");
    expect(fs.existsSync(path.join(promoted.archivedStandalonePath!, "cache"))).toBe(false);
    expect(fs.existsSync(path.join(standbyPaths.hubStateDir, "cache", "thumbnails", "att_oldcache1-0000000000000000.v1.webp"))).toBe(true);
    expect(fs.readFileSync(path.join(standbyPaths.hubStateDir, "memory-llm-bridge.json"), "utf8")).toBe("{\"local\":true}");
    expect(fs.readFileSync(path.join(standbyPaths.hubStateDir, "runtime-token"), "utf8")).toBe("local-standby-token");

    // Verify promoted DB, assistant.sqlite, Vault, Uploads, and Identity backup portability!
    const promotedDb = new DatabaseSync(path.join(standbyPaths.hubStateDir, "kulo.sqlite"), { readOnly: true });
    cleanups.push(() => promotedDb.close());
    expect(promotedDb.prepare("SELECT body FROM items WHERE id = 1").get()).toEqual({ body: "updated-row-1" });

    const promotedLedger = new AssistantLedger({ stateDir: standbyPaths.hubStateDir });
    cleanups.push(() => promotedLedger.close());
    expect((await promotedLedger.recentDigests()).items[0]?.digest).toBe("Invoice approved by finance");

    const promotedVault = new LocalConnectionVault({ stateDir: standbyPaths.hubStateDir, keyStore: standbyKeyStore });
    expect(await promotedVault.get("durable-secret:00000000-0000-4000-8000-000000000001")).toEqual({
      value: "fixture-primary-secret-999",
    });

    expect(fs.readFileSync(path.join(standbyPaths.hubStateDir, "uploads", "blobs", "report.bin")).equals(largeUpload)).toBe(true);

    const promotedIdentityDir = path.join(standbyPaths.hubStateDir, "identity");
    const promotedIdentity = new KuloIdentityFiles(
      () => ({ directory: promotedIdentityDir, directoryRevision: 1 }),
      { managedDirectory: promotedIdentityDir },
    );
    expect((await promotedIdentity.read("relationship.md")).content).toContain("主节点写入的长期偏好");
    // Cross-host backup rollback metadata works because `directoryIdentity` is `"managed:identity"`!
    const backupRead = await promotedIdentity.readBackup("relationship.md", saved.backupId!);
    expect(backupRead.file).toBe("relationship.md");
  });

  it("enforces single-generation atomic barrier via vault-envelope.enc when Standby Keychain is locked and recovers interrupted promotion", async () => {
    const primaryData = tempDir("kulo-locked-primary-");
    const standbyData = tempDir("kulo-locked-standby-");
    const primaryPaths = resolveClusterPaths(primaryData);
    const standbyPaths = resolveClusterPaths(standbyData);
    fs.mkdirSync(primaryPaths.hubStateDir, { recursive: true });
    fs.mkdirSync(standbyPaths.hubStateDir, { recursive: true });

    const primaryKeyStore = new MemoryKeyStore();
    const standbyKeyStore = new MemoryKeyStore();
    const primaryKeys = await ensureLocalClusterKeys({
      dataDir: primaryData,
      hubStateDir: primaryPaths.hubStateDir,
      standbyDir: primaryPaths.standbyDir,
      keyStore: primaryKeyStore,
    });
    const standbyKeys = await ensureLocalClusterKeys({
      dataDir: standbyData,
      hubStateDir: standbyPaths.hubStateDir,
      standbyDir: standbyPaths.standbyDir,
      keyStore: standbyKeyStore,
    });

    const hubId = "hub-locked-test";
    const primaryNodeId = "node-p";
    const standbyNodeId = "node-s";
    const syncToken = "sync-tok-locked-0123456789abcdef";

    const db = new DatabaseSync(path.join(primaryPaths.hubStateDir, "kulo.sqlite"));
    cleanups.push(() => db.close());
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (k TEXT PRIMARY KEY); INSERT INTO t VALUES ('gen1');");

    const primaryVault = new LocalConnectionVault({ stateDir: primaryPaths.hubStateDir, keyStore: primaryKeyStore });
    await primaryVault.set("durable-secret:11111111-1111-4111-8111-111111111111", { value: "secret-while-standby-locked" });
    fs.writeFileSync(
      path.join(primaryPaths.hubStateDir, "devices.json"),
      JSON.stringify({
        version: 1,
        hubId,
        enabled: true,
        localNodeId: primaryNodeId,
        primaryNodeId,
        preferredPrimaryNodeId: primaryNodeId,
        clusterEpoch: 1,
        identityPublicKey: primaryKeys.ed25519PublicKey,
        devices: [
          { id: primaryNodeId, name: "P", envToken: "ep", clientToken: "cp", syncToken: "sp", rootDir: "/tmp", pairedAt: 1, standby: true, standbyPublicKey: primaryKeys.x25519PublicKey, identityPublicKey: primaryKeys.ed25519PublicKey },
          { id: standbyNodeId, name: "S", envToken: "es", clientToken: "cs", syncToken, rootDir: "/tmp", pairedAt: 2, standby: true, standbyPublicKey: standbyKeys.x25519PublicKey, identityPublicKey: standbyKeys.ed25519PublicKey },
        ],
      }),
    );

    const syncService = new ClusterSyncService({
      stateDir: primaryPaths.hubStateDir,
      getHubId: () => hubId,
      getPrimaryNodeId: () => primaryNodeId,
      getClusterEpoch: () => 1,
      hasRemoteStandbys: () => true,
      getEffectiveIdentityDir: () => path.join(primaryPaths.hubStateDir, "identity"),
      backupAssistantLedger: async () => false,
      readVaultEntries: () => primaryVault.entries(),
      getSenderKeys: () => primaryKeys,
      resolveStandbyPublicKey: () => standbyKeys.x25519PublicKey,
      notifySyncAvailable: () => {},
    });
    cleanups.push(() => syncService.close());
    const mockServer = await startMockSyncPrimary({ syncService, syncToken, standbyNodeId });

    // Lock Standby Keychain BEFORE syncing!
    standbyKeyStore.locked = true;
    const replicator = new StandbyReplicator({
      dataDir: standbyData,
      hubStateDir: standbyPaths.hubStateDir,
      standbyDir: standbyPaths.standbyDir,
      hubId,
      nodeId: standbyNodeId,
      syncToken,
      getPrimaryUrl: () => mockServer.origin,
      getPrimaryNodeId: () => primaryNodeId,
      getPrimaryIdentityPublicKey: () => primaryKeys.ed25519PublicKey,
      getClusterEpoch: () => 1,
      getNodeKeys: async () => standbyKeys,
      keyStore: standbyKeyStore,
    });
    cleanups.push(() => replicator.stop());

    await syncService.flushNow();
    const lockedState = await replicator.triggerSync();
    expect(lockedState?.pendingVaultEnvelope).toBe(true);
    expect(fs.existsSync(path.join(replicator.replicaDir, "vault-envelope.enc"))).toBe(true);
    expect(readReplicaState(replicator.replicaDir)?.pendingVaultEnvelope).toBe(true);

    // Simulate a crash mid-promotion (interrupted `cluster-transition.json`) then unlock Keychain on restart!
    standbyKeyStore.locked = false;
    fs.writeFileSync(
      standbyPaths.clusterTransitionPath,
      JSON.stringify({
        version: 1,
        action: "promote",
        hubId,
        nodeId: standbyNodeId,
        targetEpoch: 2,
        reason: "failover",
        stage: "copying",
        startedAt: Date.now(),
        primaryIdentityPublicKey: primaryKeys.ed25519PublicKey,
      }),
    );

    const recovered = await recoverInterruptedClusterTransition(standbyPaths, { keyStore: standbyKeyStore });
    expect(recovered.recovered).toBe(true);
    expect(fs.existsSync(standbyPaths.clusterTransitionPath)).toBe(false);

    const promotedVault = new LocalConnectionVault({ stateDir: standbyPaths.hubStateDir, keyStore: standbyKeyStore });
    expect(await promotedVault.get("durable-secret:11111111-1111-4111-8111-111111111111")).toEqual({
      value: "secret-while-standby-locked",
    });
  });

  it("falls back to managed default identity directory when a custom absolute path from another host does not exist", () => {
    const dir = tempDir("kulo-identity-fallback-");
    const defaultIdentity = path.join(dir, "hub", "identity");
    fs.mkdirSync(defaultIdentity, { recursive: true });

    const doc = {
      identity: { directory: "/nonexistent/other-host/custom-identity", directoryRevision: 2 },
    } as never;
    expect(resolveEffectiveIdentityDir(doc, defaultIdentity)).toBe(defaultIdentity);

    const existingCustom = path.join(dir, "custom");
    fs.mkdirSync(existingCustom, { recursive: true });
    const docExisting = {
      identity: { directory: existingCustom, directoryRevision: 2 },
    } as never;
    expect(resolveEffectiveIdentityDir(docExisting, defaultIdentity)).toBe(existingCustom);
  });

  it("syncs allowlisted trusted SSH known-hosts files across failover, blocks orphans/symlinks/oversized files, and prunes removals", async () => {
    const trustedId = "connection-00000000-0000-4000-8000-0000000000aa";
    const untrustedId = "connection-00000000-0000-4000-8000-0000000000bb";
    const orphanId = "connection-00000000-0000-4000-8000-0000000000cc";
    const symlinkId = "connection-00000000-0000-4000-8000-0000000000dd";
    const oversizedId = "connection-00000000-0000-4000-8000-0000000000ee";

    expect(isSafeSyncRelativePath(`connection-runtime/${trustedId}.known-hosts`)).toBe(true);
    expect(isSafeSyncRelativePath(`connection-runtime/${trustedId}.known-hosts.tmp`)).toBe(false);
    expect(isSafeSyncRelativePath("connection-runtime/other.txt")).toBe(false);
    expect(isSafeSyncRelativePath(`connection-runtime/nested/${trustedId}.known-hosts`)).toBe(false);

    const primaryData = tempDir("kulo-ssh-sync-primary-");
    const standbyData = tempDir("kulo-ssh-sync-standby-");
    const primaryPaths = resolveClusterPaths(primaryData);
    const standbyPaths = resolveClusterPaths(standbyData);
    fs.mkdirSync(primaryPaths.hubStateDir, { recursive: true });
    fs.mkdirSync(standbyPaths.hubStateDir, { recursive: true });

    const primaryKeyStore = new MemoryKeyStore();
    const standbyKeyStore = new MemoryKeyStore();
    const primaryKeys = await ensureLocalClusterKeys({ dataDir: primaryData, hubStateDir: primaryPaths.hubStateDir, standbyDir: primaryPaths.standbyDir, keyStore: primaryKeyStore });
    const standbyKeys = await ensureLocalClusterKeys({ dataDir: standbyData, hubStateDir: standbyPaths.hubStateDir, standbyDir: standbyPaths.standbyDir, keyStore: standbyKeyStore });

    const hubId = "hub-ssh-sync-test";
    const primaryNodeId = "node-primary-ssh";
    const standbyNodeId = "node-standby-ssh";
    const syncToken = "sync-tok-ssh-0123456789abcdef0123";

    const db = new DatabaseSync(path.join(primaryPaths.hubStateDir, "kulo.sqlite"));
    cleanups.push(() => db.close());
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (k TEXT PRIMARY KEY); INSERT INTO t VALUES ('ok');");

    const primaryVault = new LocalConnectionVault({ stateDir: primaryPaths.hubStateDir, keyStore: primaryKeyStore });
    await primaryVault.set(`connection:${trustedId}`, { password: "pw", __binding: JSON.stringify(["ssh", "10.0.0.10", 22, "demo"]) });

    const writeConnectionsDoc = (includeTrusted: boolean) => {
      const connections: Record<string, unknown> = {
        [untrustedId]: { id: untrustedId, kind: "ssh", name: "Untrusted", host: "10.0.0.11", port: 22, username: "u", revision: 1, status: "saved", hasCredential: true, secretFields: ["password"], createdAt: 1, updatedAt: 1 },
        [symlinkId]: { id: symlinkId, kind: "ssh", name: "Symlink", host: "10.0.0.12", port: 22, username: "u", revision: 1, status: "verified", hasCredential: true, secretFields: ["password"], trustedHostFingerprint: "ssh-ed25519 SHA256:s", createdAt: 1, updatedAt: 1 },
        [oversizedId]: { id: oversizedId, kind: "ssh", name: "Huge", host: "10.0.0.13", port: 22, username: "u", revision: 1, status: "verified", hasCredential: true, secretFields: ["password"], trustedHostFingerprint: "ssh-ed25519 SHA256:h", createdAt: 1, updatedAt: 1 },
      };
      if (includeTrusted) {
        connections[trustedId] = { id: trustedId, kind: "ssh", name: "LocalStation", host: "10.0.0.10", port: 22, username: "demo", revision: 1, status: "verified", hasCredential: true, secretFields: ["password"], trustedHostFingerprint: "ssh-ed25519 SHA256:valid", createdAt: 1, updatedAt: 1 };
      }
      fs.writeFileSync(path.join(primaryPaths.hubStateDir, "connections.json"), JSON.stringify({ version: 1, connections, inputs: {}, imports: {}, requests: {} }));
    };
    writeConnectionsDoc(true);

    const runtimeDir = path.join(primaryPaths.hubStateDir, "connection-runtime");
    fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runtimeDir, `${trustedId}.known-hosts`), "kulo-connection-valid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1inaskvnmoT7eUffkbAvYviNhZ8k2G0aVKustDv0Js\n", { mode: 0o600 });
    fs.writeFileSync(path.join(runtimeDir, `${untrustedId}.known-hosts`), "kulo-connection-untrusted ssh-ed25519 AAAA\n", { mode: 0o600 });
    fs.writeFileSync(path.join(runtimeDir, `${orphanId}.known-hosts`), "kulo-connection-orphan ssh-ed25519 AAAA\n", { mode: 0o600 });
    const outsideTarget = path.join(primaryData, "outside.txt");
    fs.writeFileSync(outsideTarget, "outside-secret\n");
    fs.symlinkSync(outsideTarget, path.join(runtimeDir, `${symlinkId}.known-hosts`));
    fs.writeFileSync(path.join(runtimeDir, `${oversizedId}.known-hosts`), "a".repeat(70 * 1024));

    fs.writeFileSync(path.join(primaryPaths.hubStateDir, "devices.json"), JSON.stringify({
      version: 1, hubId, enabled: true, localNodeId: primaryNodeId, primaryNodeId, preferredPrimaryNodeId: primaryNodeId, clusterEpoch: 1,
      identityPublicKey: primaryKeys.ed25519PublicKey,
      devices: [{ id: standbyNodeId, name: "Standby", tokenHash: "h", clusterRole: "standby", syncPublicKey: standbyKeys.x25519PublicKey, identityPublicKey: standbyKeys.ed25519PublicKey, createdAt: 1, updatedAt: 1 }],
    }));

    const syncService = new ClusterSyncService({
      stateDir: primaryPaths.hubStateDir,
      getHubId: () => hubId,
      getPrimaryNodeId: () => primaryNodeId,
      getClusterEpoch: () => 1,
      hasRemoteStandbys: () => true,
      getEffectiveIdentityDir: () => path.join(primaryPaths.hubStateDir, "identity"),
      backupAssistantLedger: async () => false,
      readVaultEntries: async () => primaryVault.entries(),
      getSenderKeys: () => primaryKeys,
      resolveStandbyPublicKey: (id) => (id === standbyNodeId ? standbyKeys.x25519PublicKey : undefined),
      notifySyncAvailable: () => undefined,
    });
    cleanups.push(() => syncService.close());
    const srv = await startMockSyncPrimary({ syncService, syncToken, standbyNodeId });
    cleanups.push(() => srv.close());

    const replicator = new StandbyReplicator({
      dataDir: standbyData,
      hubStateDir: standbyPaths.hubStateDir,
      standbyDir: standbyPaths.standbyDir,
      hubId,
      nodeId: standbyNodeId,
      syncToken,
      getPrimaryUrl: () => srv.origin,
      getPrimaryNodeId: () => primaryNodeId,
      getPrimaryIdentityPublicKey: () => primaryKeys.ed25519PublicKey,
      getClusterEpoch: () => 1,
      getNodeKeys: async () => standbyKeys,
      keyStore: standbyKeyStore,
    });
    cleanups.push(() => replicator.stop());

    const gen1 = await syncService.flushNow();
    await replicator.syncForHandover(gen1.generation);

    const replicaKnownHosts = path.join(replicator.replicaDir, "connection-runtime", `${trustedId}.known-hosts`);
    expect(fs.existsSync(replicaKnownHosts)).toBe(true);
    expect(fs.statSync(path.join(replicator.replicaDir, "connection-runtime")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(replicaKnownHosts).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(replicator.replicaDir, "connection-runtime", `${untrustedId}.known-hosts`))).toBe(false);
    expect(fs.existsSync(path.join(replicator.replicaDir, "connection-runtime", `${orphanId}.known-hosts`))).toBe(false);
    expect(fs.existsSync(path.join(replicator.replicaDir, "connection-runtime", `${symlinkId}.known-hosts`))).toBe(false);
    expect(fs.existsSync(path.join(replicator.replicaDir, "connection-runtime", `${oversizedId}.known-hosts`))).toBe(false);

    // Promote standby -> verify known-hosts landed in promoted hub with strict modes and stale local files removed
    const staleLocal = path.join(standbyPaths.hubStateDir, "connection-runtime", `${orphanId}.known-hosts`);
    fs.mkdirSync(path.dirname(staleLocal), { recursive: true });
    fs.writeFileSync(staleLocal, "stale\n");
    await applyReplicaForPromotion(standbyPaths, {
      nodeId: standbyNodeId,
      targetEpoch: 2,
      reason: "failover",
      primaryIdentityPublicKey: primaryKeys.ed25519PublicKey,
      keyStore: standbyKeyStore,
    });
    const promotedKnownHosts = path.join(standbyPaths.hubStateDir, "connection-runtime", `${trustedId}.known-hosts`);
    expect(fs.existsSync(promotedKnownHosts)).toBe(true);
    expect(fs.existsSync(staleLocal)).toBe(false);
    expect(fs.statSync(path.join(standbyPaths.hubStateDir, "connection-runtime")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(promotedKnownHosts).mode & 0o777).toBe(0o600);

    // Delete SSH connection on primary -> standby prunes its known-hosts file on next sync
    writeConnectionsDoc(false);
    fs.rmSync(path.join(runtimeDir, `${trustedId}.known-hosts`), { force: true });
    syncService.markDirty("files");
    const gen2 = await syncService.flushNow();
    await replicator.syncForHandover(gen2.generation);
    expect(fs.existsSync(replicaKnownHosts)).toBe(false);
  });
});
