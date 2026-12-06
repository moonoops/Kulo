import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLUSTER_AUTH_HEADER, ClusterNonceGuard, createClusterAuthHeader, parseClusterAuthHeader,
  verifyAndDecryptClusterEnvelope, type ClusterEncryptedEnvelope,
} from "@kulo/env";
import { ApnsPushConfigViewSchema } from "@kulo/protocol";
import {
  ApnsStore, AssistantLedger, CLUSTER_APNS_FILES, CLUSTER_APNS_HEALTH_CAPABILITY as APNS_CAP,
  ClusterSyncHttpError, ClusterSyncService, ConnectionVaultError, KuloIdentityFiles,
  LocalConnectionVault, SUPPORTED_STANDBY_SYNC_CAPABILITIES as CAPS, StandbyReplicator,
  applyReplicaForPromotion, createStandbyVaultNamespace, ensureLocalClusterKeys,
  readReplicaState, recoverInterruptedClusterTransition, resolveClusterPaths, resolveHubConfig,
  startKuloHubServer, type ClusterSyncManifest, type ConnectionVaultKeyStore, type KuloHub,
} from "@kulo/hub";
import { isSafeSyncRelativePath, readHealthClearFloor } from "../packages/hub/src/cluster-sync.js";
import { sha256File, verifyStagedHealthMeta } from "../packages/hub/src/cluster-sync-extras.js";
import { CLUSTER_HEALTH_PROFILE_V2_CAPABILITY as V2_CAP } from "../packages/hub/src/cluster-sync-paths.js";
import { APPLE_HEALTH_SCHEMA_V1 } from "../packages/hub/src/connectors/apple-health-schema.js";
import { HEALTH_FAILOVER_PAUSE_FILE as PAUSE_FILE } from "../packages/hub/src/connectors/apple-health-service.js";
import { AppleHealthStore } from "../packages/hub/src/connectors/apple-health-store.js";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { resolveEffectiveIdentityDir } from "../packages/hub/src/settings.js";
import { makeHealthBatch } from "./helpers/domain-fixtures.js";
import { fetchWithHubAuth, HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const j = path.join;
const ex = (p: string) => fs.existsSync(p);
const rd = (p: string) => fs.readFileSync(p, "utf8");
const wr = (p: string, data: string | Buffer, mode?: number) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data, mode ? { mode } : undefined);
};
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const sharedModels = createScriptedModels({ modelId: "sync-test" }).models;
const WAL_T = "PRAGMA journal_mode = WAL; CREATE TABLE t (k TEXT PRIMARY KEY);";
const APNS_RES = `manifest:${APNS_CAP}`;

function makeKeyStore(): ConnectionVaultKeyStore & { locked: boolean } {
  const keys = new Map<string, Buffer>();
  return {
    locked: false,
    async checkAvailability() {
      if (this.locked) throw new ConnectionVaultError("connection_vault_locked");
    },
    async getOrCreateKey(ns: string, create = true) {
      if (this.locked) throw new ConnectionVaultError("connection_vault_locked");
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

async function makeNode(id: string) {
  const dataDir = useTempDir(`kulo-sync-${id}-`, { realpath: false });
  const paths = resolveClusterPaths(dataDir);
  fs.mkdirSync(paths.hubStateDir, { recursive: true });
  const keyStore = makeKeyStore();
  const keys = await ensureLocalClusterKeys({ ...paths, keyStore });
  const openHub = async () => {
    const stateDir = paths.hubStateDir;
    const hub = await openTestHub({
      models: sharedModels, providerId: "openai",
      connectionVault: new LocalConnectionVault({ stateDir, keyStore }),
      config: {
        stateDir, identityDir: j(stateDir, "identity"), authToken: ADMIN,
        enableLocalEnv: false, memory: { ...resolveHubConfig({ stateDir }).memory, enabled: false },
      },
    });
    registerCleanup(() => hub.close());
    return hub;
  };
  const listen = async (hub: KuloHub) => {
    const srv = await startKuloHubServer(hub, {
      host: "127.0.0.1", port: 0, clusterPaths: paths, clusterKeyStore: keyStore,
      clusterSyncDebounceMs: 20, clusterSyncMaxDelayMs: 50, clusterFenceIntervalMs: 60_000,
      enableMcpAppSandboxProxy: false, mobileConnector: { binaryPath: j(dataDir, "no-conn") },
    });
    registerCleanup(() => srv.close());
    return srv;
  };
  return { id, dataDir, paths, dir: paths.hubStateDir, sbDir: paths.standbyDir, keys, keyStore, openHub, listen };
}
type SyncNode = Awaited<ReturnType<typeof makeNode>>;

function startMockPrimary(svc: ClusterSyncService, syncToken: string, standbyId: string, onPages?: (p: number[]) => void) {
  const guard = new ClusterNonceGuard();
  return createMockHttpServer(async (req) => {
    const hdr = typeof req.headers[CLUSTER_AUTH_HEADER] === "string" ? req.headers[CLUSTER_AUTH_HEADER] : undefined;
    const parsed = parseClusterAuthHeader(hdr);
    if (!parsed) return { status: 401, body: { error: "Unauthorized" } };
    if (parsed.nodeId !== standbyId) return { status: 403, body: { error: "Revoked", code: "standby_revoked" } };
    const auth = guard.verifyAndConsume({
      headerValue: hdr, method: req.method, pathWithQuery: req.raw.url ?? req.pathname,
      body: req.method === "POST" ? req.rawBody : undefined, resolveSecret: () => syncToken,
    });
    if (!auth.ok) return { status: 401, body: { error: auth.reason } };
    try {
      const q = req.url.searchParams;
      if (req.pathname === "/api/cluster/sync/manifest" && req.method === "GET") return await svc.serveManifest(auth.nodeId, auth.nonce);
      if (req.pathname === "/api/cluster/sync/sqlite-pages" && req.method === "POST") {
        const body = req.json<{ generation: number; db: string; pages: number[] }>();
        onPages?.(body.pages);
        return await svc.serveSqlitePages(auth.nodeId, auth.nonce, body);
      }
      if (req.pathname === "/api/cluster/sync/file" && req.method === "GET") {
        return await svc.serveFile(auth.nodeId, auth.nonce, {
          generation: Number(q.get("generation")), relPath: q.get("path") ?? "",
          ...(q.has("offset") ? { offset: Number(q.get("offset")) } : {}),
          ...(q.has("length") ? { length: Number(q.get("length")) } : {}),
        });
      }
      if (req.pathname === "/api/cluster/sync/vault" && req.method === "GET") return await svc.serveVault(auth.nodeId, auth.nonce, Number(q.get("generation")));
      return { status: 404 };
    } catch (e) {
      return {
        status: e instanceof ClusterSyncHttpError ? e.status : 500,
        body: { error: e instanceof Error ? e.message : String(e), code: e instanceof ClusterSyncHttpError ? e.code : "error" },
      };
    }
  });
}

async function setupPair(opts: { withPhone?: boolean; sql?: string } = {}) {
  const [primary, standby] = [await makeNode("primary"), await makeNode("standby")];
  const [hubId, syncToken, primaryToken, phoneId] = [randomUUID(), randomUUID(), randomUUID(), "paired-iphone"];
  const dev = (id: string) => ({ id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1, envToken: randomUUID(), clientToken: randomUUID() });
  wr(j(primary.dir, "devices.json"), JSON.stringify({
    version: 1, enabled: true, hubId, localNodeId: primary.id, primaryNodeId: primary.id,
    preferredPrimaryNodeId: primary.id, clusterEpoch: 1, identityPublicKey: primary.keys.ed25519PublicKey,
    devices: [
      ...[primary, standby].map((n) => ({
        ...dev(n.id), standby: true, syncToken: n === standby ? syncToken : primaryToken,
        identityPublicKey: n.keys.ed25519PublicKey, standbyPublicKey: n.keys.x25519PublicKey,
      })),
      ...(opts.withPhone ? [{ ...dev(phoneId), mobile: { invitationId: randomUUID(), installationHash: "a".repeat(64) } }] : []),
    ],
  }));
  if (opts.sql) {
    const db = new DatabaseSync(j(primary.dir, "kulo.sqlite"));
    registerCleanup(() => db.close());
    db.exec(opts.sql);
  }
  const makePeer = (src: SyncNode, dst: SyncNode, url: string, tok: string, epoch: number) => {
    const peer = new StandbyReplicator({
      ...dst.paths, hubId, nodeId: dst.id, syncToken: tok, keyStore: dst.keyStore,
      getPrimaryUrl: () => url, getPrimaryNodeId: () => src.id, getClusterEpoch: () => epoch,
      getPrimaryIdentityPublicKey: () => src.keys.ed25519PublicKey, getNodeKeys: async () => dst.keys,
    });
    registerCleanup(() => peer.stop());
    return peer;
  };
  const fetchManifest = async (url: string, src: SyncNode, dst: SyncNode, tok: string, epoch: number) => {
    const pq = "/api/cluster/sync/manifest";
    const { header, nonce } = createClusterAuthHeader({ nodeId: dst.id, secret: tok, method: "GET", pathWithQuery: pq });
    const res = await fetch(url + pq, { headers: { [CLUSTER_AUTH_HEADER]: header } });
    expect(res.status).toBe(200);
    const envelope = (await res.json()) as ClusterEncryptedEnvelope;
    return (expectedResourceId: string): ClusterSyncManifest => JSON.parse(verifyAndDecryptClusterEnvelope({
      envelope, expectedResourceId, expectedRequestNonce: nonce, expectedHubId: hubId,
      expectedTargetNodeId: dst.id, expectedMinEpoch: epoch,
      expectedSenderIdentityPublicKey: src.keys.ed25519PublicKey, recipientX25519PrivateDerB64: dst.keys.x25519PrivateDerB64,
    }).toString("utf8"));
  };
  const startMock = async (cfg: {
    src?: SyncNode; dst?: SyncNode; tok?: string; epoch?: number; vault?: LocalConnectionVault;
    backupLedger?: (d: string) => Promise<boolean>;
    backupDb?: ConstructorParameters<typeof ClusterSyncService>[0]["backupSqliteDb"];
    getHealthMeta?: () => ReturnType<AppleHealthStore["getClusterMeta"]>;
    onPages?: (p: number[]) => void; skipManifest?: boolean;
  } = {}) => {
    const [src, dst, tok, epoch] = [cfg.src ?? primary, cfg.dst ?? standby, cfg.tok ?? syncToken, cfg.epoch ?? 1];
    const svc = new ClusterSyncService({
      stateDir: src.dir, getHubId: () => hubId, getPrimaryNodeId: () => src.id,
      getClusterEpoch: () => epoch, hasRemoteStandbys: () => true,
      getEffectiveIdentityDir: () => j(src.dir, "identity"),
      backupAssistantLedger: cfg.backupLedger ?? (async () => false),
      ...(cfg.backupDb ? { backupSqliteDb: cfg.backupDb } : {}),
      ...(cfg.getHealthMeta ? { getHealthMeta: cfg.getHealthMeta } : {}),
      readVaultEntries: () => (cfg.vault ? cfg.vault.entries() : Promise.resolve([])),
      getSenderKeys: () => src.keys,
      resolveStandbyPublicKey: (id) => (id === dst.id ? dst.keys.x25519PublicKey : undefined),
      notifySyncAvailable: () => {}, debounceMs: 20, maxDelayMs: 50,
    });
    registerCleanup(() => svc.close());
    const srv = await startMockPrimary(svc, tok, dst.id, cfg.onPages);
    const peer = makePeer(src, dst, srv.origin, tok, epoch);
    const readManifest = cfg.skipManifest ? undefined : await fetchManifest(srv.origin, src, dst, tok, epoch);
    return { svc, peer, readManifest: readManifest! };
  };
  const promote = (reason: "handover" | "failover" = "failover", expectedMinHealthClearEpoch?: number) =>
    applyReplicaForPromotion(standby.paths, {
      nodeId: standby.id, targetEpoch: 2, reason, expectedMinHealthClearEpoch,
      primaryIdentityPublicKey: primary.keys.ed25519PublicKey, keyStore: standby.keyStore,
    });
  return { primary, standby, hubId, syncToken, primaryToken, phoneId, makePeer, fetchManifest, startMock, promote };
}

async function setupHealthReplica(withSample = false) {
  const c = await setupPair({ sql: WAL_T });
  const store = new AppleHealthStore(c.primary.dir);
  registerCleanup(() => store.close());
  const cleared = await store.clearAll(0);
  if (withSample) {
    const syncedAt = Date.now();
    await store.ingest(
      c.phoneId,
      makeHealthBatch({ clearEpoch: cleared.clearEpoch, syncedAt, bodySamples: [{ hkUuid: randomUUID(), metric: "body_mass_kg", value: 60, unit: "kg", measuredAtMs: syncedAt, timezone: "UTC" }] }),
      () => ({ enabled: true, retentionDays: 90, allowedCategories: ["body"] }),
    );
  }
  const rep = await c.startMock({ getHealthMeta: () => store.getClusterMeta() });
  const state = await rep.peer.syncForHandover(rep.readManifest(APNS_RES).generation);
  return { ...c, ...cleared, ...rep, state };
}

describe("warm-standby tiered sync engine and crash-idempotent promotion", () => {
  it("boots a promoted Hub with replicated Health clear floor, samples, APNs registration and vault key", async () => {
    const c = await setupPair({ withPhone: true });
    vi.spyOn(MobileConnector.prototype, "ensure").mockResolvedValue({
      hubId: c.hubId, spkiSHA256: "a".repeat(64), candidates: [],
      tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
    });
    const hub = await c.primary.openHub();
    const [pDir, sDir, cacheFile, importDir] = [c.primary.dir, c.standby.dir, "cache/apns-runtime-state.json", "cache/health-import"];
    await hub.appleHealth.updateConfig({ enabled: true, allowedCategories: ["body"] });
    const { clearEpoch, clearedAt } = await hub.appleHealth.clearAll(0);
    expect(clearEpoch).toBe(1);
    const measuredAtMs = Date.now();
    const sample = { hkUuid: randomUUID(), metric: "body_mass_kg", value: 71.5, unit: "kg", measuredAtMs, timezone: "UTC" } as const;
    expect((await hub.appleHealth.ingest(c.phoneId, makeHealthBatch({ clearEpoch, syncedAt: measuredAtMs, bodySamples: [sample] }))).accepted.bodySamples).toBe(1);
    const sourceState = hub.appleHealth.getSyncState(c.phoneId);

    const apns = new ApnsStore({ stateDir: pDir, connectionManager: hub.connectionManager, devices: { isMobilePrincipal: (id) => id === c.phoneId }, env: {} });
    await apns.ready;
    await apns.saveConfig({ pushRelayEnabled: true, contentPreview: "full" });
    await apns.saveConfig({ contentPreview: "title" });
    const [apnsToken, pushKey] = [randomBytes(32).toString("hex"), randomBytes(32).toString("base64url")];
    await apns.registerDevice(c.phoneId, {
      apnsToken, pushToStartToken: randomBytes(32).toString("hex"), environment: "sandbox", bundleId: "io.kulo.app",
      pushRelay: {
        origin: apns.relayStore.relayOrigin, relayToken: "kpr1.cluster." + randomBytes(32).toString("base64url"),
        grantGeneration: 1, expiresAt: Date.now() + 90 * 86_400_000,
      },
      e2ee: { kid: "cluster-k1", keyVersion: 1, pushKeyB64Url: pushKey },
    }, { protocolVersion: 2 });
    apns.updateDeviceState(c.phoneId, { pendingBadgeCount: 8, lastErrorCode: "BadDeviceToken" });
    wr(j(pDir, importDir, "partial.xml"), "<HealthData/>");

    const getMeta = vi.spyOn(hub.appleHealth, "getClusterMeta");
    const pSrv = await c.primary.listen(hub);
    const peer = c.makePeer(c.primary, c.standby, pSrv.url, c.syncToken, 1);
    const manifest = (await c.fetchManifest(pSrv.url, c.primary, c.standby, c.syncToken, 1))(APNS_RES);
    expect(getMeta).toHaveBeenCalled();
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toEqual(expect.arrayContaining([...CLUSTER_APNS_FILES]));
    expect([paths.includes(cacheFile), paths.some((p) => p.startsWith(importDir + "/"))]).toEqual([false, false]);
    const health = manifest.sqlite.find((d) => d.name === "health.sqlite");
    expect(health?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.requiredCapabilities).toContain(V2_CAP);
    expect(manifest.healthMeta).toEqual({ clearTargetEpoch: clearEpoch, appliedClearEpoch: clearEpoch, clearedAt, schemaVersion: 2, sha256: health!.sha256 });

    const replica = await peer.syncForHandover(manifest.generation);
    expect(replica.healthMeta).toEqual(manifest.healthMeta);
    for (const f of CLUSTER_APNS_FILES) expect(fs.readFileSync(j(peer.replicaDir, f)).equals(fs.readFileSync(j(pDir, f)))).toBe(true);
    for (const f of [cacheFile, importDir]) expect(ex(j(peer.replicaDir, f))).toBe(false);
    const rVault = new LocalConnectionVault({
      stateDir: peer.replicaDir, helperStateDir: sDir,
      namespaceOverride: createStandbyVaultNamespace(c.standby.dataDir), keyStore: c.standby.keyStore,
    });
    expect((await rVault.get(`apns:device:${c.phoneId}`))?.pushKeySecret).toBe(pushKey);
    await peer.stop();

    wr(j(sDir, importDir, "abandoned.xml"), "<HealthData/>");
    wr(j(sDir, "cache", "unrelated"), "host-local");
    wr(j(sDir, cacheFile), JSON.stringify({ version: 1, devices: {}, lastConfigError: "InvalidProviderToken", lastConfigErrorAt: Date.now() }));
    await c.promote("handover");
    expect(ex(j(sDir, cacheFile))).toBe(false);
    const pHub = await c.standby.openHub();
    const srv = await c.standby.listen(pHub);
    expect([ex(j(sDir, importDir)), rd(j(sDir, "cache", "unrelated")), pHub.appleHealth.getSyncState(c.phoneId)])
      .toEqual([false, "host-local", sourceState]);
    expect(pHub.appleHealth.query("summary", { date: new Date(measuredAtMs).toISOString().slice(0, 10) }).bodySamples)
      .toMatchObject([{ metric: sample.metric, value: sample.value, measuredAtMs }]);

    const pushCfg = async () => {
      const r = await fetchWithHubAuth(srv.url + "/api/mobile/push/config");
      expect(r.status).toBe(200);
      return ApnsPushConfigViewSchema.parse(await r.json());
    };
    const init = await pushCfg();
    expect(init).toMatchObject({
      pushRelayEnabled: true, contentPreview: "title", vaultAvailable: true,
      registeredDevices: [{ deviceId: c.phoneId, tokenPrefix: apnsToken.slice(0, 8) + "…", hasPushToStartToken: true, route: "pushRelay", e2eeStatus: "ready", e2eeKeyId: "cluster-k1" }],
    });
    expect(init.registeredDevices[0]?.lastErrorCode).toBeUndefined();
    const cfgFile = j(sDir, "apns-config.json");
    wr(cfgFile, JSON.stringify({ ...JSON.parse(rd(cfgFile)), contentPreview: "none" }));
    expect((await pushCfg()).contentPreview).toBe("title");
    await srv.reloadApnsFromDisk();
    expect(await pushCfg()).toMatchObject({ pushRelayEnabled: true, contentPreview: "none", vaultAvailable: true });
  });

  it("refuses promotion when replica Health metadata mismatches without touching local Hub", async () => {
    const { peer, state, promote, standby } = await setupHealthReplica();
    await peer.stop();
    const [dbPath, stPath] = [j(peer.replicaDir, "health.sqlite"), j(peer.replicaDir, "replica-state.json")];
    fs.renameSync(dbPath, dbPath + ".saved");
    await expect(promote("failover")).rejects.toThrow(/health\.sqlite/);
    fs.renameSync(dbPath + ".saved", dbPath);
    wr(stPath, JSON.stringify({ ...state, healthMeta: { ...state.healthMeta, sha256: "0".repeat(64) } }));
    await expect(promote("failover")).rejects.toThrow(/摘要/);
    wr(stPath, JSON.stringify({ ...state, healthMeta: undefined }));
    await expect(promote("failover")).rejects.toThrow(/缺少同步校验信息/);
    expect([ex(standby.paths.clusterTransitionPath), ex(j(standby.dir, "kulo.sqlite"))]).toEqual([false, false]);
  });

  it("preserves v1 replica bytes, migrates only promoted copy, and replicates next v2 backup", async () => {
    const c = await setupPair({ sql: WAL_T });
    const syncedAt = Date.now();
    const clearedAt = syncedAt - 1000;
    const legacy = new DatabaseSync(j(c.primary.dir, "health.sqlite"));
    try {
      legacy.exec(APPLE_HEALTH_SCHEMA_V1);
      legacy.prepare("UPDATE sync_meta SET clear_epoch=4, applied_clear_epoch=4, cleared_at=?").run(clearedAt);
      legacy.prepare(
        "INSERT INTO health_sources (source_device_id, device_name, source_kind, enabled_categories, last_synced_at)"
        + " VALUES (?, 'Legacy phone', 'ios', '[\"activity\"]', ?)",
      ).run(c.phoneId, syncedAt);
    } finally {
      legacy.close();
    }
    const { peer, readManifest } = await c.startMock();
    const v1 = readManifest(APNS_RES);
    expect(v1.healthMeta).toMatchObject({ schemaVersion: 1, clearTargetEpoch: 4, clearedAt });
    expect(v1.requiredCapabilities).not.toContain(V2_CAP);
    await peer.syncForHandover(v1.generation);
    await peer.stop();
    const v1Rep = j(peer.replicaDir, "health.sqlite");
    verifyStagedHealthMeta(peer.replicaDir, v1.healthMeta);
    expect([
      sha256File(v1Rep).sha256, modeOf(j(c.standby.sbDir, "health-clear-floor.json")),
      readHealthClearFloor(c.standby.sbDir, c.hubId), readHealthClearFloor(c.standby.sbDir, randomUUID()),
    ]).toEqual([v1.healthMeta!.sha256, 0o600, { hubId: c.hubId, clearTargetEpoch: 4, clearedAt }, undefined]);

    const pauseFile = j(c.standby.dir, PAUSE_FILE);
    wr(pauseFile, "old quarantine");
    await c.promote("handover");
    expect([ex(pauseFile), sha256File(j(c.standby.dir, "health.sqlite")).sha256]).toEqual([false, v1.healthMeta!.sha256]);
    const pHub = await c.standby.openHub();
    expect(pHub.appleHealth.getClusterMeta()).toMatchObject({ schemaVersion: 2, clearTargetEpoch: 4, clearedAt });
    expect(pHub.appleHealth.getSyncState(c.phoneId)).toMatchObject({ clearEpoch: 4, lastSyncedAt: syncedAt });

    const next = await c.startMock({
      src: c.standby, dst: c.primary, tok: c.primaryToken, epoch: 2,
      backupDb: (name, dest) => pHub.backupSyncSqlite(name, dest), getHealthMeta: () => pHub.appleHealth.getClusterMeta(),
    });
    const v2 = next.readManifest(APNS_RES);
    expect(v2.healthMeta).toMatchObject({ schemaVersion: 2, clearTargetEpoch: 4, clearedAt });
    expect(v2.requiredCapabilities).toContain(V2_CAP);
    expect(v2.healthMeta!.sha256).not.toBe(v1.healthMeta!.sha256);
    await next.peer.syncForHandover(v2.generation);
    verifyStagedHealthMeta(next.peer.replicaDir, v2.healthMeta);
    expect(sha256File(v1Rep).sha256).toBe(v1.healthMeta!.sha256);
  });

  it.each(["same-cluster active database", "requested epoch"] as const)(
    "fences an older replica using %s across state loss, failover and retry",
    async (src) => {
      const c = await setupHealthReplica(true);
      const active = j(c.standby.dir, "health.sqlite");
      const known = c.clearEpoch + 1;
      const fromActive = src === "same-cluster active database";
      if (fromActive) {
        fs.copyFileSync(j(c.peer.replicaDir, "devices.json"), j(c.standby.dir, "devices.json"));
        const local = new DatabaseSync(active);
        try {
          local.exec(APPLE_HEALTH_SCHEMA_V1);
          local.prepare("UPDATE sync_meta SET clear_epoch=?, applied_clear_epoch=?, cleared_at=?").run(known, known, c.clearedAt + 1);
        } finally {
          local.close();
        }
      }
      await expect(c.promote("handover", fromActive ? undefined : known)).rejects.toThrow("备用副本健康数据清除状态落后于已知底线");
      expect([ex(c.standby.paths.clusterTransitionPath), ex(active), readHealthClearFloor(c.standby.sbDir, c.hubId)])
        .toEqual([false, fromActive, { hubId: c.hubId, clearTargetEpoch: known, clearedAt: fromActive ? c.clearedAt + 1 : c.clearedAt }]);

      const stFile = j(c.peer.replicaDir, "replica-state.json");
      fs.unlinkSync(stFile);
      expect([await c.peer.triggerSync(), ex(stFile)]).toEqual([null, false]);
      expect(c.peer.status.error).toMatch(/回退了已应用的健康数据清除记录/);
      wr(stFile, JSON.stringify(c.state));
      await c.peer.stop();

      for (let i = 0; i < 2; i++) {
        await c.promote("failover");
        expect([ex(active), modeOf(j(c.standby.dir, PAUSE_FILE))]).toEqual([false, 0o600]);
      }
      const pHub = await c.standby.openHub();
      expect(pHub.appleHealth.getStatus()).toMatchObject({ degraded: true, degradedReason: "failover_health_clear_floor_unverified", sources: [] });
      expect(() => pHub.appleHealth.query("summary", {})).toThrow(expect.objectContaining({ status: 503 }));
      await expect(async () => pHub.backupSyncSqlite("health.sqlite", j(useTempDir("kulo-bak-"), "b.sqlite")))
        .rejects.toThrow(expect.objectContaining({ status: 503 }));
    },
  );

  it.each(["active database", "saved floor"] as const)("quarantines an unreadable %s across repeated failover", async (damaged) => {
    const c = await setupHealthReplica();
    const [active, floorFile, marker] = [j(c.standby.dir, "health.sqlite"), j(c.standby.sbDir, "health-clear-floor.json"), j(c.standby.dir, PAUSE_FILE)];
    const target = damaged === "active database" ? active : floorFile;
    fs.copyFileSync(j(c.peer.replicaDir, "devices.json"), j(c.standby.dir, "devices.json"));
    wr(target, "incomplete file", 0o600);
    if (damaged === "saved floor") {
      expect([await c.peer.triggerSync(), c.peer.status.error]).toEqual([null, "备用健康数据清除底线文件无效。"]);
    }
    await c.peer.stop();
    await expect(c.promote("failover", -1)).rejects.toThrow("健康数据清除底线无效");
    await expect(c.promote("handover")).rejects.toThrow("备用副本健康数据清除状态落后于已知底线，无法切换为主机。");
    expect([rd(target), ex(c.standby.paths.clusterTransitionPath)]).toEqual(["incomplete file", false]);

    await c.promote("failover");
    expect([ex(j(c.standby.dir, "kulo.sqlite")), ex(active)]).toEqual([true, false]);
    expect(JSON.parse(rd(marker))).toMatchObject({ hubId: c.hubId, unverified: true });
    if (damaged === "active database") {
      expect(readHealthClearFloor(c.standby.sbDir, c.hubId)).toEqual({ hubId: c.hubId, clearTargetEpoch: c.clearEpoch, clearedAt: c.clearedAt, unverified: true });
      fs.unlinkSync(marker);
    } else {
      expect(rd(floorFile)).toBe("incomplete file");
      fs.unlinkSync(floorFile);
    }
    await c.promote("failover");
    expect(ex(active)).toBe(false);
    expect((await c.standby.openHub()).appleHealth.getStatus()).toMatchObject({ degraded: true, degradedReason: "failover_health_clear_floor_unverified" });
  });

  it("rejects pristine manifests omitting a recorded clear and negotiates APNs/Health capabilities", async () => {
    const c0 = await setupPair({ sql: WAL_T });
    const r0 = await c0.startMock();
    expect(r0.readManifest("manifest").healthMeta).toBeUndefined();
    wr(j(c0.standby.sbDir, "health-clear-floor.json"), JSON.stringify({ hubId: c0.hubId, clearTargetEpoch: 1, clearedAt: Date.now() }), 0o600);
    expect([await r0.peer.triggerSync(), ex(r0.peer.replicaDir)]).toEqual([null, false]);
    expect(r0.peer.status.error).toMatch(/回退了已应用的健康数据清除记录/);

    for (const feat of ["pristine", "health.sqlite", ...CLUSTER_APNS_FILES] as const) {
      const c = await setupPair({ sql: WAL_T });
      let store: AppleHealthStore | undefined;
      if (feat === "health.sqlite") {
        store = new AppleHealthStore(c.primary.dir);
        registerCleanup(() => store!.close());
        await store.clearAll(0);
      }
      if (feat === "apns-config.json") wr(j(c.primary.dir, feat), JSON.stringify({ version: 1, enabled: false }));
      if (feat === "apns-devices.json") wr(j(c.primary.dir, feat), JSON.stringify({ version: 1, tokenGeneration: 0, devices: {} }));
      const { peer, readManifest } = await c.startMock({ getHealthMeta: () => store?.getClusterMeta() });
      const sup = new Set([...CAPS].filter((cap) => cap !== APNS_CAP));
      const spy = vi.spyOn(CAPS, "has").mockImplementation((cap) => sup.has(cap));
      try {
        if (feat === "pristine") {
          const m = readManifest("manifest");
          expect(m.requiredCapabilities ?? []).not.toContain(APNS_CAP);
          const rep = await peer.syncForHandover(m.generation);
          expect(rep.generation).toBeGreaterThanOrEqual(m.generation);
          expect(rep.healthMeta).toBeUndefined();
        } else {
          expect(readManifest(APNS_RES).requiredCapabilities).toContain(APNS_CAP);
          expect(() => readManifest("manifest")).toThrow(/信封头校验失败/);
          expect([await peer.triggerSync(), ex(j(c.standby.sbDir, "staging")), ex(peer.replicaDir)]).toEqual([null, false, false]);
          expect(peer.status).toMatchObject({ state: "error", syncedGeneration: 0, error: expect.stringContaining(APNS_CAP) });
        }
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("replicates 4KB SQLite deltas, ledger, Vault across KeyStores, >1MB uploads, identity backups, and preserves host files", async () => {
    const c = await setupPair();
    const [pDir, sDir] = [c.primary.dir, c.standby.dir];
    const db = new DatabaseSync(j(pDir, "kulo.sqlite"));
    registerCleanup(() => db.close());
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
    const ins = db.prepare("INSERT INTO items (id, body) VALUES (?, ?)");
    for (let i = 1; i <= 40; i++) ins.run(i, `payload-${i}-${"x".repeat(800)}`);

    const ledger = new AssistantLedger({ stateDir: pDir });
    registerCleanup(() => ledger.close());
    await ledger.recordDigest({
      createdAt: Date.now(), appId: "com.apple.mail", appLabel: "Mail", category: "work",
      disposition: "archive", urgency: "normal", digest: "Invoice approved by finance",
      eventIds: ["evt-1"], situationKey: "mail:invoice",
    }, (s) => s);

    const secretRef = "durable-secret:00000000-0000-4000-8000-000000000001";
    const pVault = new LocalConnectionVault({ stateDir: pDir, keyStore: c.primary.keyStore });
    await pVault.set(secretRef, { value: "fixture-primary-secret-999" });

    const pIdDir = j(pDir, "identity");
    fs.mkdirSync(pIdDir, { recursive: true });
    const pId = new KuloIdentityFiles(() => ({ directory: pIdDir, directoryRevision: 1 }), { managedDirectory: pIdDir });
    const saved = await pId.saveRelationship({
      file: "relationship.md", expected: (await pId.read("relationship.md")).version,
      content: "# 协作关系\n主节点写入的长期偏好。", summary: "首次记录偏好",
    });
    expect(saved.backupId).toBeTruthy();

    const large = randomBytes(1_250_000);
    wr(j(pDir, "uploads", "blobs", "report.bin"), large);

    const counts: number[] = [];
    const { svc, peer } = await c.startMock({
      vault: pVault, backupLedger: (d) => ledger.backupTo(d), onPages: (p) => counts.push(p.length), skipManifest: true,
    });
    expect((await svc.flushNow()).generation).toBe(1);
    const st1 = await peer.syncForHandover(1);
    expect([st1.generation, st1.uploadsComplete]).toEqual([1, true]);
    const pages1 = counts.reduce((a, b) => a + b, 0);
    expect(pages1).toBeGreaterThan(5);

    counts.length = 0;
    db.prepare("UPDATE items SET body = ? WHERE id = 1").run("updated-row-1");
    svc.markDirty("sqlite");
    expect((await svc.flushNow()).generation).toBe(2);
    expect((await peer.syncForHandover(2)).generation).toBe(2);
    const pages2 = counts.reduce((a, b) => a + b, 0);
    expect(pages2).toBeGreaterThan(0);
    expect(pages2).toBeLessThan(pages1);

    const sbVault = new LocalConnectionVault({
      stateDir: peer.replicaDir, helperStateDir: sDir,
      namespaceOverride: createStandbyVaultNamespace(c.standby.dataDir), keyStore: c.standby.keyStore,
    });
    expect(await sbVault.get(secretRef)).toEqual({ value: "fixture-primary-secret-999" });

    const thumb = j(sDir, "cache", "thumbnails", "att_oldcache1-0000000000000000.v1.webp");
    for (const [rel, val] of [
      ["managed-hindsight/local.db", "hindsight-local"], ["memory-llm-bridge.json", '{"local":true}'],
      ["runtime-token", "local-standby-token"], ["mobile-connect/old.pem", "old-standalone-cert"],
      ["devices.json", JSON.stringify({ version: 1, hubId: "foreign-standalone-hub", enabled: false, devices: [] })],
      ["kulo.sqlite-wal", "STALE-CORRUPT-WAL"], ["kulo.sqlite.redaction-pending", "1"],
    ] as const) wr(j(sDir, rel), val);
    wr(thumb, "RIFF0000WEBP");

    const prom = await c.promote("failover");
    expect([prom.hubId, prom.epoch, Boolean(prom.archivedStandalonePath)]).toEqual([c.hubId, 2, true]);
    expect([ex(j(prom.archivedStandalonePath!, "mobile-connect", "old.pem")), ex(j(prom.archivedStandalonePath!, "cache"))]).toEqual([true, false]);
    for (const gone of ["mobile-connect", "kulo.sqlite-wal", "kulo.sqlite.redaction-pending"]) expect(ex(j(sDir, gone))).toBe(false);
    expect([rd(j(sDir, "managed-hindsight", "local.db")), ex(thumb), rd(j(sDir, "memory-llm-bridge.json")), rd(j(sDir, "runtime-token"))])
      .toEqual(["hindsight-local", true, '{"local":true}', "local-standby-token"]);

    const pDb = new DatabaseSync(j(sDir, "kulo.sqlite"), { readOnly: true });
    registerCleanup(() => pDb.close());
    expect(pDb.prepare("SELECT body FROM items WHERE id = 1").get()).toEqual({ body: "updated-row-1" });
    const pLedger = new AssistantLedger({ stateDir: sDir });
    registerCleanup(() => pLedger.close());
    expect((await pLedger.recentDigests()).items[0]?.digest).toBe("Invoice approved by finance");
    expect(await new LocalConnectionVault({ stateDir: sDir, keyStore: c.standby.keyStore }).get(secretRef)).toEqual({ value: "fixture-primary-secret-999" });
    expect(fs.readFileSync(j(sDir, "uploads", "blobs", "report.bin")).equals(large)).toBe(true);

    const sIdDir = j(sDir, "identity");
    const sId = new KuloIdentityFiles(() => ({ directory: sIdDir, directoryRevision: 1 }), { managedDirectory: sIdDir });
    expect((await sId.read("relationship.md")).content).toContain("主节点写入的长期偏好");
    expect((await sId.readBackup("relationship.md", saved.backupId!)).file).toBe("relationship.md");
  });

  it("enforces locked-keychain vault-envelope barrier, recovers interrupted promotion, and checks identity fallback", async () => {
    const c = await setupPair({ sql: `${WAL_T} INSERT INTO t VALUES ('gen1');` });
    const ref = "durable-secret:11111111-1111-4111-8111-111111111111";
    const pVault = new LocalConnectionVault({ stateDir: c.primary.dir, keyStore: c.primary.keyStore });
    await pVault.set(ref, { value: "secret-while-standby-locked" });
    c.standby.keyStore.locked = true;
    const { svc, peer } = await c.startMock({ vault: pVault, skipManifest: true });

    await svc.flushNow();
    expect([
      (await peer.triggerSync())?.pendingVaultEnvelope,
      ex(j(peer.replicaDir, "vault-envelope.enc")),
      readReplicaState(peer.replicaDir)?.pendingVaultEnvelope,
    ]).toEqual([true, true, true]);

    c.standby.keyStore.locked = false;
    wr(c.standby.paths.clusterTransitionPath, JSON.stringify({
      version: 1, action: "promote", hubId: c.hubId, nodeId: c.standby.id, targetEpoch: 2,
      reason: "failover", stage: "copying", startedAt: Date.now(), primaryIdentityPublicKey: c.primary.keys.ed25519PublicKey,
    }));
    const rec = await recoverInterruptedClusterTransition(c.standby.paths, { keyStore: c.standby.keyStore });
    expect([rec.recovered, ex(c.standby.paths.clusterTransitionPath)]).toEqual([true, false]);
    expect(await new LocalConnectionVault({ stateDir: c.standby.dir, keyStore: c.standby.keyStore }).get(ref))
      .toEqual({ value: "secret-while-standby-locked" });

    const dir = useTempDir("kulo-id-fb-", { realpath: false });
    const [defId, custom] = [j(dir, "hub", "identity"), j(dir, "custom")];
    fs.mkdirSync(defId, { recursive: true });
    fs.mkdirSync(custom, { recursive: true });
    expect([
      resolveEffectiveIdentityDir({ identity: { directory: "/nonexistent/other-host/custom", directoryRevision: 2 } } as never, defId),
      resolveEffectiveIdentityDir({ identity: { directory: custom, directoryRevision: 2 } } as never, defId),
    ]).toEqual([defId, custom]);
  });

  it("syncs allowlisted trusted SSH known-hosts across failover, blocks unsafe files, and prunes removals", async () => {
    const cid = (s: string) => `connection-00000000-0000-4000-8000-0000000000${s}`;
    const [trusted, untrusted, orphan, symlink, oversized] = ["aa", "bb", "cc", "dd", "ee"].map(cid) as [string, string, string, string, string];
    expect(isSafeSyncRelativePath(`connection-runtime/${trusted}.known-hosts`)).toBe(true);
    for (const bad of [`connection-runtime/${trusted}.known-hosts.tmp`, "connection-runtime/other.txt", `connection-runtime/nested/${trusted}.known-hosts`]) {
      expect(isSafeSyncRelativePath(bad)).toBe(false);
    }

    const c = await setupPair({ sql: `${WAL_T} INSERT INTO t VALUES ('ok');` });
    const pVault = new LocalConnectionVault({ stateDir: c.primary.dir, keyStore: c.primary.keyStore });
    await pVault.set(`connection:${trusted}`, { password: "pw", __binding: JSON.stringify(["ssh", "10.0.0.10", 22, "demo"]) });
    const mkC = (id: string, name: string, host: string, status: string, fp?: string) => ({
      id, kind: "ssh", name, host, port: 22, username: "u", revision: 1, status,
      hasCredential: true, secretFields: ["password"], ...(fp ? { trustedHostFingerprint: fp } : {}), createdAt: 1, updatedAt: 1,
    });
    const writeConns = (inc: boolean) => wr(j(c.primary.dir, "connections.json"), JSON.stringify({
      version: 1, inputs: {}, imports: {}, requests: {},
      connections: {
        [untrusted]: mkC(untrusted, "Untrusted", "10.0.0.11", "saved"),
        [symlink]: mkC(symlink, "Symlink", "10.0.0.12", "verified", "ssh-ed25519 SHA256:s"),
        [oversized]: mkC(oversized, "Huge", "10.0.0.13", "verified", "ssh-ed25519 SHA256:h"),
        ...(inc ? { [trusted]: mkC(trusted, "LocalStation", "10.0.0.10", "verified", "ssh-ed25519 SHA256:valid") } : {}),
      },
    }));
    writeConns(true);

    const rtDir = j(c.primary.dir, "connection-runtime");
    fs.mkdirSync(rtDir, { recursive: true, mode: 0o700 });
    for (const [id, data] of [
      [trusted, "kulo-connection-valid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1inaskvnmoT7eUffkbAvYviNhZ8k2G0aVKustDv0Js\n"],
      [untrusted, "kulo-connection-untrusted ssh-ed25519 AAAA\n"],
      [orphan, "kulo-connection-orphan ssh-ed25519 AAAA\n"],
      [oversized, "a".repeat(70 * 1024)],
    ] as const) wr(j(rtDir, `${id}.known-hosts`), data, 0o600);
    const out = j(c.primary.dataDir, "outside.txt");
    wr(out, "outside-secret\n");
    fs.symlinkSync(out, j(rtDir, `${symlink}.known-hosts`));

    const { svc, peer } = await c.startMock({ vault: pVault, skipManifest: true });
    await peer.syncForHandover((await svc.flushNow()).generation);
    const repKnown = j(peer.replicaDir, "connection-runtime", `${trusted}.known-hosts`);
    expect([ex(repKnown), modeOf(j(peer.replicaDir, "connection-runtime")), modeOf(repKnown)]).toEqual([true, 0o700, 0o600]);
    for (const blk of [untrusted, orphan, symlink, oversized]) expect(ex(j(peer.replicaDir, "connection-runtime", `${blk}.known-hosts`))).toBe(false);

    const stale = j(c.standby.dir, "connection-runtime", `${orphan}.known-hosts`);
    wr(stale, "stale\n");
    await c.promote("failover");
    const promKnown = j(c.standby.dir, "connection-runtime", `${trusted}.known-hosts`);
    expect([ex(promKnown), ex(stale), modeOf(j(c.standby.dir, "connection-runtime")), modeOf(promKnown)]).toEqual([true, false, 0o700, 0o600]);

    writeConns(false);
    fs.rmSync(j(rtDir, `${trusted}.known-hosts`), { force: true });
    svc.markDirty("files");
    await peer.syncForHandover((await svc.flushNow()).generation);
    expect(ex(repKnown)).toBe(false);
  });
});
