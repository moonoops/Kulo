import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  CLUSTER_AUTH_HEADER as AUTH_HDR, ClusterNonceGuard, DeviceRoleTransitions,
  collectDeviceSystemInfo, createClusterAuthHeader as signCluster,
  decryptKeyMaterialWithKek as decKek, encryptClusterEnvelope as encEnv,
  encryptKeyMaterialWithKek as encKek, generateClusterNodeKeyMaterial as genKeys,
  parseClusterAuthHeader, probeUrlsHappyEyeballs, readPeerConfig, savePeerConfig,
  startDevicePeer, verifyAndDecryptClusterEnvelope as decEnv,
  type ClusterEncryptedEnvelope, type DevicePeerRuntime,
} from "@kulo/env";
import { Readable } from "node:stream";
import type http from "node:http";
import { createPeerClusterController } from "../packages/env/src/peer-cluster.js";
import { KuloHub, createStandbyHostBridge, getClusterProtectedPaths, recoverInterruptedClusterTransition as recoverProm, resolveClusterPaths, runPreStartFence, startKuloHubServer, type KuloHubServer } from "@kulo/hub";
import { ApnsStore } from "../packages/hub/src/apns-store.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { applyReplicaForPromotion as applyProm } from "../packages/hub/src/cluster-lifecycle.js";
import { migrateLegacyLocalReferences as migrateLocal } from "../packages/hub/src/cluster-migration.js";
import { CLUSTER_APNS_FILES as APNS_F, CLUSTER_APNS_HEALTH_CAPABILITY as APNS_CAP, SUPPORTED_STANDBY_SYNC_CAPABILITIES as CAPS } from "../packages/hub/src/cluster-sync-extras.js";
import { ClusterSyncHttpError, ClusterSyncService, StandbyReplicator, ensureLocalClusterKeys, readReplicaState, type ClusterSyncManifest } from "../packages/hub/src/cluster-sync.js";
import { resolveHubConfig, type KuloHubConfigOverrides } from "../packages/hub/src/config.js";
import { LocalConnectionVault, createStandbyVaultNamespace as sbNs } from "../packages/hub/src/connection-vault.js";
import { KuloIdentityFiles } from "../packages/hub/src/identity-files.js";
import { openDatabase, registerDataKey, verifyDatabase } from "../packages/hub/src/core/protected-sqlite.js";
import { discardKeys, KEY_RECORD, openDataKeys } from "../packages/hub/src/data-key.js";
import type { KuloHubServerOptions } from "../packages/hub/src/server.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { BUILTIN_MEMORY_FAILOVER_PAUSE_FILE } from "../packages/hub/src/cluster-sync-extras.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { MainBrainStateDoc } from "../packages/hub/src/main-brain-state.js";
import { nativeMemoryScope } from "../packages/hub/src/native-memory-scope.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  ApnsPushConfigViewSchema, compareAuthorityTuples, isAuthorityHigher,
  type ClusterLocalStatusView, type DeviceInterconnectionView, type DevicePeerConfig,
} from "@kulo/protocol";
import { KuloCapabilitiesDoc } from "../packages/hub/src/capabilities.js";
import { isSafeSyncRelativePath as isSafeRel, readHealthClearFloor as readFloor } from "../packages/hub/src/cluster-sync.js";
import { sha256File, verifyStagedHealthMeta } from "../packages/hub/src/cluster-sync-extras.js";
import { CLUSTER_HEALTH_PROFILE_V2_CAPABILITY as V2_CAP } from "../packages/hub/src/cluster-sync-extras.js";
import { APPLE_HEALTH_SCHEMA_V1 } from "../packages/hub/src/connectors/apple-health-schema.js";
import { HEALTH_FAILOVER_PAUSE_FILE as PAUSE_F } from "../packages/hub/src/connectors/apple-health-service.js";
import { AppleHealthStore } from "../packages/hub/src/connectors/apple-health-store.js";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { resolveEffectiveIdentityDir as effIdDir } from "../packages/hub/src/settings.js";
import { MemoryKeyStore, makeHealthBatch, makePairedPeer } from "./helpers/domain-fixtures.js";
import { fetchWithHubAuth, HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubApiClient as api, createHubFixture, createScriptedModels, sendAndWait, type HubApiClient } from "./helpers/hub-harness.js";
import { queuedRecovery, queuedSettingsChange } from "./helpers/recovery-check.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { readJson, registerCleanup, useTempDir, waitFor, writeFile, writeJson } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const [j, ex] = [path.join, fs.existsSync];
const rd = (p: string) => fs.readFileSync(p, "utf8");
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const locApi = (port: number) => api(`http://127.0.0.1:${port}`);
const poll = <T>(fn: () => Promise<T | undefined | false>, timeoutMs = 15_000) => waitFor(fn, { timeoutMs, intervalMs: 50, retryOnError: true });
const devOf = async (c: HubApiClient, id: string) => (await c.get<DeviceInterconnectionView>("/api/devices")).data.devices.find((d) => d.id === id);
const models = createScriptedModels({ modelId: "cluster-model" }).models;
const [SYNC, DEVS, HDB, KDB, FLOOR, CRT] = ["/api/cluster/sync", "/api/devices", "health.sqlite", "kulo.sqlite", "health-clear-floor.json", "connection-runtime"];
const WAL_T = "PRAGMA journal_mode = WAL; CREATE TABLE t (k TEXT PRIMARY KEY);";
const APNS_RES = `manifest:${APNS_CAP}`;
const DEGRADED = { degraded: true, degradedReason: "failover_health_clear_floor_unverified" };
const LAG_ERR = "备用副本健康数据清除状态落后于已知底线";
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const oc = (o: object) => expect.objectContaining(o);
const ac = (a: unknown[]) => expect.arrayContaining(a);
const sc = (s: string) => expect.stringContaining(s);
const has = (v: string | readonly unknown[] | undefined, p: unknown) => expect(v).toContain(p);
const noHas = (v: string | readonly unknown[] | undefined, p: unknown) => expect(v).not.toContain(p);
const thr = (fn: () => unknown, m?: string | RegExp | object) => (m ? expect(fn).toThrow(m as never) : expect(fn).toThrow());
const rej = (p: Promise<unknown> | (() => Promise<unknown>), m: string | RegExp | object) =>
  expect(typeof p === "function" ? p() : p).rejects.toThrow(m as never);

function withDb(file: string, fn: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(file);
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function seedV1(file: string, ep: number, ca: number, pid?: string, ts?: number) {
  withDb(file, (db) => {
    db.exec(APPLE_HEALTH_SCHEMA_V1);
    db.prepare("UPDATE sync_meta SET clear_epoch=?, applied_clear_epoch=?, cleared_at=?").run(ep, ep, ca);
    if (pid) {
      db.prepare("INSERT INTO health_sources (source_device_id, device_name, source_kind, enabled_categories, last_synced_at) VALUES (?, 'Legacy phone', 'ios', '[\"activity\"]', ?)").run(pid, ts);
    }
  });
}

const vaultOf = (stateDir: string, keyStore: MemoryKeyStore, extra: Partial<ConstructorParameters<typeof LocalConnectionVault>[0]> = {}) =>
  new LocalConnectionVault({ stateDir, keyStore, ...extra });
const sbVault = (n: SyncNode, repDir: string) => vaultOf(repDir, n.keyStore, { helperStateDir: n.dir, namespaceOverride: sbNs(n.dataDir) });
const idFiles = (dir: string) => new KuloIdentityFiles(() => ({ directory: dir, directoryRevision: 1 }), { managedDirectory: dir });
const saveTxt = (hub: KuloHub, name: string, text: string, ownerId: string) =>
  hub.uploads.saveUpload({ name, mimeType: "text/plain", bytes: Buffer.from(text, "utf8"), ownerId });

function initNode(prefix: string) {
  const dataDir = useTempDir(prefix, { realpath: false });
  const [wsDir, paths, keyStore] = [j(dataDir, "workspace"), resolveClusterPaths(dataDir), new MemoryKeyStore()];
  fs.mkdirSync(paths.hubStateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  const open = (cfg: KuloHubConfigOverrides = {}) => openTestHub({
    models, providerId: "openai", connectionVaultKeyStore: keyStore, connectionVault: vaultOf(paths.hubStateDir, keyStore),
    config: {
      stateDir: paths.hubStateDir, identityDir: j(paths.hubStateDir, "identity"), authToken: ADMIN, enableLocalEnv: false,
      memory: { ...resolveHubConfig({ stateDir: paths.hubStateDir }).memory, enabled: false }, ...cfg,
    },
  });
  const serve = (hub: KuloHub, opts: Partial<KuloHubServerOptions> = {}) => startKuloHubServer(hub, {
    host: "127.0.0.1", port: 0, clusterPaths: paths, clusterKeyStore: keyStore,
    clusterSyncDebounceMs: 20, clusterSyncMaxDelayMs: 50, clusterFenceIntervalMs: 60_000,
    enableMcpAppSandboxProxy: false, mobileConnector: { binaryPath: j(dataDir, "no-conn") }, ...opts,
  });
  return { dataDir, wsDir, paths, dir: paths.hubStateDir, sbDir: paths.standbyDir, keyStore, open, serve };
}

async function makeNode(id: string) {
  const n = initNode(`kulo-sync-${id}-`);
  const keys = await ensureLocalClusterKeys({ ...n.paths, keyStore: n.keyStore });
  const track = async <T extends { close(): Promise<void> }>(p: Promise<T>) => {
    const x = await p;
    registerCleanup(() => x.close());
    return x;
  };
  return { id, ...n, keys, openHub: () => track(n.open()), listen: (h: KuloHub) => track(n.serve(h)) };
}
type SyncNode = Awaited<ReturnType<typeof makeNode>>;

function startMockPrimary(svc: ClusterSyncService, tok: string, sbId: string, onPages?: (p: number[]) => void) {
  const guard = new ClusterNonceGuard();
  return createMockHttpServer(async (req) => {
    const h = req.headers[AUTH_HDR];
    const hdr = typeof h === "string" ? h : undefined;
    const parsed = parseClusterAuthHeader(hdr);
    if (!parsed) return { status: 401, body: { error: "Unauthorized" } };
    if (parsed.nodeId !== sbId) return { status: 403, body: { error: "Revoked", code: "standby_revoked" } };
    const auth = guard.verifyAndConsume({
      headerValue: hdr, method: req.method, pathWithQuery: req.raw.url ?? req.pathname,
      body: req.method === "POST" ? req.rawBody : undefined, resolveSecret: () => tok,
    });
    if (!auth.ok) return { status: 401, body: { error: auth.reason } };
    try {
      const [q, r] = [req.url.searchParams, `${req.method} ${req.pathname}`];
      if (r === `GET ${SYNC}/manifest`) return await svc.serveManifest(auth.nodeId, auth.nonce);
      if (r === `POST ${SYNC}/sqlite-pages`) {
        const b = req.json<{ generation: number; db: string; pages: number[] }>();
        onPages?.(b.pages);
        return await svc.serveSqlitePages(auth.nodeId, auth.nonce, b);
      }
      if (r === `GET ${SYNC}/file`) {
        return await svc.serveFile(auth.nodeId, auth.nonce, {
          generation: Number(q.get("generation")), relPath: q.get("path") ?? "",
          ...(q.has("offset") ? { offset: Number(q.get("offset")) } : {}),
          ...(q.has("length") ? { length: Number(q.get("length")) } : {}),
        });
      }
      return r === `GET ${SYNC}/vault` ? await svc.serveVault(auth.nodeId, auth.nonce, Number(q.get("generation"))) : { status: 404 };
    } catch (e) {
      const he = e instanceof ClusterSyncHttpError ? e : undefined;
      return { status: he?.status ?? 500, body: { error: e instanceof Error ? e.message : String(e), code: he?.code ?? "error" } };
    }
  });
}

async function setupPair(opts: { withPhone?: boolean; sql?: string } = {}) {
  const [p, s] = await Promise.all([makeNode("primary"), makeNode("standby")]);
  const [hubId, syncTok, priTok, phoneId] = [randomUUID(), randomUUID(), randomUUID(), "paired-iphone"];
  writeJson(j(p.dir, "devices.json"), {
    version: 1, enabled: true, hubId, localNodeId: p.id, primaryNodeId: p.id,
    preferredPrimaryNodeId: p.id, clusterEpoch: 1, identityPublicKey: p.keys.ed25519PublicKey,
    devices: [
      ...[p, s].map((n) => makePairedPeer(n.id, "desktop", {
        pairedAt: 1, standby: true, syncToken: n === s ? syncTok : priTok,
        identityPublicKey: n.keys.ed25519PublicKey, standbyPublicKey: n.keys.x25519PublicKey,
      })),
      ...(opts.withPhone ? [makePairedPeer(phoneId, "ios", { pairedAt: 1 })] : []),
    ],
  });
  if (opts.sql) withDb(j(p.dir, KDB), (db) => db.exec(opts.sql!));
  const makePeer = (src: SyncNode, dst: SyncNode, url: string, tok: string, ep: number) => {
    const peer = new StandbyReplicator({
      ...dst.paths, hubId, nodeId: dst.id, syncToken: tok, keyStore: dst.keyStore,
      getPrimaryUrl: () => url, getPrimaryNodeId: () => src.id, getClusterEpoch: () => ep,
      getPrimaryIdentityPublicKey: () => src.keys.ed25519PublicKey, getNodeKeys: async () => dst.keys,
    });
    registerCleanup(() => peer.stop());
    return peer;
  };
  const fetchManifest = async (url: string, src: SyncNode, dst: SyncNode, tok: string, ep: number) => {
    const pq = `${SYNC}/manifest`;
    const { header, nonce } = signCluster({ nodeId: dst.id, secret: tok, method: "GET", pathWithQuery: pq });
    const res = await fetch(url + pq, { headers: { [AUTH_HDR]: header } });
    is(res.status, 200);
    const envelope = (await res.json()) as ClusterEncryptedEnvelope;
    return (expectedResourceId: string): ClusterSyncManifest => JSON.parse(decEnv({
      envelope, expectedResourceId, expectedRequestNonce: nonce, expectedHubId: hubId,
      expectedTargetNodeId: dst.id, expectedMinEpoch: ep,
      expectedSenderIdentityPublicKey: src.keys.ed25519PublicKey,
      recipientX25519PrivateDerB64: dst.keys.x25519PrivateDerB64,
    }).toString("utf8"));
  };
  const startMock = async (cfg: {
    src?: SyncNode; dst?: SyncNode; tok?: string; ep?: number; vault?: LocalConnectionVault;
    backupLedger?: (d: string) => Promise<boolean>;
    backupDb?: ConstructorParameters<typeof ClusterSyncService>[0]["backupSqliteDb"];
    getHealthMeta?: () => ReturnType<AppleHealthStore["getClusterMeta"]>;
    getBuiltinMemoryMeta?: ConstructorParameters<typeof ClusterSyncService>[0]["getBuiltinMemoryMeta"];
    onPages?: (pages: number[]) => void; skipManifest?: boolean;
  } = {}) => {
    const [src, dst, tok, ep] = [cfg.src ?? p, cfg.dst ?? s, cfg.tok ?? syncTok, cfg.ep ?? 1];
    const svc = new ClusterSyncService({
      stateDir: src.dir, getHubId: () => hubId, getPrimaryNodeId: () => src.id,
      getClusterEpoch: () => ep, hasRemoteStandbys: () => true,
      getEffectiveIdentityDir: () => j(src.dir, "identity"),
      backupAssistantLedger: cfg.backupLedger ?? (async () => false),
      ...(cfg.backupDb ? { backupSqliteDb: cfg.backupDb } : {}),
      ...(cfg.getHealthMeta ? { getHealthMeta: cfg.getHealthMeta } : {}),
      ...(cfg.getBuiltinMemoryMeta ? { getBuiltinMemoryMeta: cfg.getBuiltinMemoryMeta } : {}),
      readVaultEntries: () => (cfg.vault ? cfg.vault.entries() : Promise.resolve([])),
      getSenderKeys: () => src.keys,
      resolveStandbyPublicKey: (id) => (id === dst.id ? dst.keys.x25519PublicKey : undefined),
      notifySyncAvailable: () => {}, debounceMs: 20, maxDelayMs: 50,
    });
    registerCleanup(() => svc.close());
    const srv = await startMockPrimary(svc, tok, dst.id, cfg.onPages);
    const peer = makePeer(src, dst, srv.origin, tok, ep);
    const readManifest = cfg.skipManifest ? undefined : await fetchManifest(srv.origin, src, dst, tok, ep);
    return { svc, peer, readManifest: readManifest! };
  };
  const promote = (reason: "handover" | "failover" = "failover", expectedMinHealthClearEpoch?: number) =>
    applyProm(s.paths, {
      nodeId: s.id, targetEpoch: 2, reason, expectedMinHealthClearEpoch,
      primaryIdentityPublicKey: p.keys.ed25519PublicKey, keyStore: s.keyStore,
    });
  return { p, s, hubId, syncTok, priTok, phoneId, makePeer, fetchManifest, startMock, promote };
}

async function setupHealth(withSample = false) {
  const c = await setupPair({ sql: WAL_T });
  const store = new AppleHealthStore(c.p.dir);
  registerCleanup(() => store.close());
  const cleared = await store.clearAll(0);
  if (withSample) {
    const ts = Date.now();
    await store.ingest(c.phoneId, makeHealthBatch({
      clearEpoch: cleared.clearEpoch, syncedAt: ts,
      bodySamples: [{ hkUuid: randomUUID(), metric: "body_mass_kg", value: 60, unit: "kg", measuredAtMs: ts, timezone: "UTC" }],
    }), () => ({ enabled: true, retentionDays: 90, allowedCategories: ["body"] }));
  }
  const rep = await c.startMock({ getHealthMeta: () => store.getClusterMeta() });
  const state = await rep.peer.syncForHandover(rep.readManifest(APNS_RES).generation);
  return { ...c, ...cleared, ...rep, state };
}

function createManagedNode(name: string, standbyCapable: boolean, fenceIntervalMs = 5_000) {
  const n = initNode(`kulo-node-${name}-`);
  const prot = getClusterProtectedPaths(n.paths);
  let [hub, srv, peer, port] = [undefined as KuloHub | undefined, undefined as KuloHubServer | undefined, undefined as DevicePeerRuntime | undefined, 0];
  const stop = async () => {
    const items = [peer, srv, hub];
    peer = srv = hub = undefined;
    for (const x of items) await x?.close().catch(() => {});
  };
  const startAsHub = async () => {
    await stop();
    hub = await n.open({
      localEnvRoot: n.wsDir, host: "0.0.0.0", port, envTokens: {}, workerEnvIds: [], enableLocalEnv: true, extraProtectedPaths: prot,
      model: { defaultProvider: "openai", defaultModel: "cluster-model", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
    });
    srv = await n.serve(hub, {
      host: "0.0.0.0", port, peerConfigPath: n.paths.peerConfigPath, peerRootDir: n.wsDir,
      roleTransitions: roles, clusterSyncDebounceMs: 60, clusterSyncMaxDelayMs: 120, clusterFenceIntervalMs: fenceIntervalMs,
    });
    port = srv.port;
  };
  const startAsPeer = async (cfg: DevicePeerConfig) => {
    await stop();
    savePeerConfig(cfg, n.paths.peerConfigPath);
    peer = await startDevicePeer(cfg, {
      port, configPath: n.paths.peerConfigPath, authToken: ADMIN, protectedPaths: [n.dir, ...prot], roleTransitions: roles,
      ...(standbyCapable ? { standbyHost: createStandbyHostBridge({ paths: n.paths, keyStore: n.keyStore, pollIntervalMs: 60_000 }) } : {}),
    });
    port = peer.port;
    return peer;
  };
  const roles = new DeviceRoleTransitions({ configPath: n.paths.peerConfigPath, rootDir: n.wsDir, startHub: startAsHub, startPeer: startAsPeer });
  registerCleanup(async () => {
    await roles.settled().catch(() => {});
    await stop();
  });
  return {
    name, ...n, roles, startAsHub, startAsPeer, stop,
    get hub() { return hub; }, get peer() { return peer; }, get port() { return port; },
  };
}

async function setupThree(names: [string, string, string], fenceIntervalMs?: number) {
  const ip = Object.values(os.networkInterfaces()).flat().find((e) => e && !e.internal && e.family === "IPv4")?.address;
  if (!ip) throw new Error("Requires a non-loopback IPv4 interface.");
  const [a, b, c] = [createManagedNode(names[0], true, fenceIntervalMs), createManagedNode(names[1], true, fenceIntervalMs), createManagedNode(names[2], false)];
  await a.startAsHub();
  const [locA, lanOrigA] = [locApi(a.port), `http://${ip}:${a.port}`];
  const lanA = api(lanOrigA);
  is((await locA.patch(DEVS, { enabled: true })).status, 200);
  const pairPeer = async (t: ReturnType<typeof createManagedNode>) => {
    const inv = await lanA.post<{ command?: string }>(`${DEVS}/invitations`, { hubUrl: lanOrigA, name: t.name });
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(inv.data.command ?? "")?.[1];
    eq([inv.status, Boolean(inviteToken)], [201, true]);
    const pair = await lanA.post<DevicePeerConfig>(`${DEVS}/pair`, { inviteToken, info: collectDeviceSystemInfo(), rootDir: t.wsDir }, { token: null });
    is(pair.status, 200);
    await t.startAsPeer(pair.data);
    await t.peer!.ready;
    return pair.data;
  };
  return { ip, a, b, c, locA, lanA, cfgB: await pairPeer(b), cfgC: await pairPeer(c) };
}

const waitPrimary = (port: number, epoch: number) => poll(async () => {
  const r = await locApi(port).get<ClusterLocalStatusView>(`${DEVS}/cluster-status`);
  return r.ok && r.data.role === "primary" && r.data.epoch === epoch ? r.data : false;
});
const waitSynced = (c: HubApiClient, id: string, extra?: () => boolean) => poll(async () => {
  const b = await devOf(c, id);
  return b?.syncStatus?.state === "synced" && (b.syncStatus.syncedGeneration ?? 0) >= 1 && (extra ? extra() : true);
});

describe("warm-standby tiered sync engine and crash-idempotent promotion", () => {
  it.each(["handover", "failover"] as const)("protects subconscious consent and preserves chat through %s", async reason => {
    const c = await setupPair();
    const assistant = { defaultProvider: "openai", defaultModel: "cluster-model", thinkingLevel: "off" } as const;
    const open = async (node: SyncNode) => {
      const scripted = createScriptedModels({ modelId: assistant.defaultModel, fallback: "本机回复" });
      vi.spyOn(scripted.models, "checkAuth").mockResolvedValue({ type: "oauth" });
      const hub = await openTestHub({
        models: scripted.models, providerId: "openai", dataProtection: { keyStore: node.keyStore },
        config: { stateDir: node.dir, identityDir: j(node.dir, "identity"), authToken: ADMIN, enableLocalEnv: false,
          model: { ...assistant, subscriptionModels: { openai: [{ id: assistant.defaultModel }] } }, watchdogMinutes: 0 },
      });
      registerCleanup(() => hub.close());
      return { hub, calls: scripted.calls, scripted };
    };
    const read = async (h: KuloHub) => (await h.collaboration.backgroundSettings(await h.ambientModel.status())).subconsciousModel;
    const run = (h: KuloHub) => h.ambientModel.completeZeroToolJson({ systemPrompt: "classify", userContent: "sample", maxTokens: 512 });
    const { hub, scripted } = await open(c.p);
    const { primaryRevision, managed: _managed, consent: _consent, ...input } = await read(hub);
    await hub.collaboration.saveAgent({ id: "kulo", revision: primaryRevision, subconsciousModel: { ...input, assistant, consent: "grant" } });
    expect(await run(hub)).toBe("本机回复");
    expect((await sendAndWait(hub, "交接前的问题")).status).toBe("done");
    const queued = reason === "failover" ? await queuedSettingsChange(hub) : undefined;
    const verifyRecovery = reason === "failover" ? await queuedRecovery(hub, scripted) : undefined;
    const before = await read(hub);
    const { peer, svc } = await c.startMock({
      skipManifest: true, backupDb: (db, dest) => hub.backupSyncSqlite(db, dest),
      getBuiltinMemoryMeta: () => hub.memoryRuntime.builtinMemory.getClusterMeta(),
      getHealthMeta: () => hub.appleHealth.getClusterMeta(),
    });
    const manifest = await svc.flushNow();
    await peer.syncForHandover(manifest.generation);
    await peer.stop();
    if (reason === "failover") {
      // A revocation can be newer than the last replicated generation.
      await queued!.decline();
      await hub.ambientModel.configure({ mode: "off", expectedRevision: before.backgroundRevision });
      expect((await read(hub)).consent).toBe("declined");
      const guard = j(c.s.dir, "failover-trust-guard.json");
      fs.mkdirSync(guard);
      await expect(c.promote(reason)).rejects.toThrow();
      expect(ex(j(c.s.dir, KDB))).toBe(false);
      expect(ex(c.s.paths.clusterMembershipPath)).toBe(false);
      fs.rmdirSync(guard);
      expect(await recoverProm(c.s.paths, { keyStore: c.s.keyStore })).toEqual({ recovered: true });
    } else await c.promote(reason);
    const { hub: promoted, calls } = await open(c.s);
    await queued?.verifyExpired(promoted);
    await verifyRecovery?.(promoted);
    const after = await read(promoted);
    expect(after.assistant).toMatchObject(assistant);
    if (reason === "failover") {
      expect(after.consent).not.toBe("granted");
      expect(after.backgroundRevision).toBeGreaterThan(before.backgroundRevision);
      const count = calls.length;
      await expect(run(promoted)).rejects.toThrow();
      expect(calls).toHaveLength(count);
    } else {
      expect(after.consent).toBe("granted");
      expect(await run(promoted)).toBe("本机回复");
    }
    expect((await sendAndWait(promoted, "接着聊")).status).toBe("done");
    const messages = (await promoted.getTopicView("root")).messages.map(m => m.text);
    expect(messages).toEqual(expect.arrayContaining(["交接前的问题", "接着聊"]));
    expect(messages.filter(t => t === "本机回复")).toHaveLength(2);
  });

  it("replicates an encrypted rolling summary with its grant and no plaintext sidecar", async () => {
    const c = await setupPair();
    const open = async (node: SyncNode) => {
      const hub = await openTestHub({
        models, providerId: "openai", dataProtection: { keyStore: node.keyStore },
        config: { stateDir: node.dir, identityDir: j(node.dir, "identity"), authToken: ADMIN, enableLocalEnv: false },
      });
      registerCleanup(() => hub.close());
      return hub;
    };
    const primary = await open(c.p);
    const text = "RollingSummaryHandover";
    await primary._rt.capAssembly!.livingSummary.updateFromTurn({ userText: text, assistantText: "OK" });
    expect(await primary._rt.capAssembly!.livingSummary.readGlobal()).toContain(text);
    const { peer, svc } = await c.startMock({
      skipManifest: true, backupDb: (db, dest) => primary.backupSyncSqlite(db, dest),
      getBuiltinMemoryMeta: () => primary.memoryRuntime.builtinMemory.getClusterMeta(),
      getHealthMeta: () => primary.appleHealth.getClusterMeta(),
    });
    const manifest = await svc.flushNow();
    await peer.syncForHandover(manifest.generation);
    await peer.stop();
    expect(fs.readFileSync(j(peer.replicaDir, KDB)).includes(text)).toBe(false);
    await c.promote("handover");
    const promoted = await open(c.s);
    expect(await promoted._rt.capAssembly!.livingSummary.readGlobal()).toContain(text);
    for (const dir of [c.p.dir, c.s.dir]) expect(ex(j(dir, "living-summary-v2"))).toBe(false);
  });

  it("binds an encrypted replica to its approved standby, rejects envelope swaps and rewraps on promotion", async () => {
    const c = await setupPair();
    const initial = await openDataKeys(c.p.dir, c.p.keyStore);
    registerCleanup(() => discardKeys(initial));
    registerCleanup(registerDataKey(c.p.dir, initial.data));
    const db = openDatabase(j(c.p.dir, KDB));
    registerCleanup(() => db.close());
    db.exec(WAL_T);
    db.prepare("INSERT INTO t VALUES(?)").run("synthetic protected row");
    const store = new AppleHealthStore(c.p.dir);
    registerCleanup(() => store.close());
    await store.clearAll(0);
    const { peer, readManifest } = await c.startMock({ getHealthMeta: () => store.getClusterMeta() });
    const manifest = readManifest(APNS_RES);
    has(manifest.requiredCapabilities, "encrypted-sqlite-v1");
    expect(manifest.dataKeyEnvelope).toBeDefined();
    expect(isSafeRel("identity/.secure/data-key.json")).toBe(false);
    const state = await peer.syncForHandover(manifest.generation);
    expect(state.dataKeyEnvelope).toBeDefined();
    const rep = peer.replicaDir, meta = j(rep, "replica-state.json");
    expect(rd(meta).includes(initial.data.toString("base64"))).toBe(false);
    expect(ex(j(rep, ".secure"))).toBe(false);
    verifyDatabase(j(rep, KDB), initial.data);
    expect(rd(j(rep, KDB)).includes("synthetic protected row")).toBe(false);
    writeJson(meta, { ...state, generation: state.generation + 1 });
    await rej(c.promote("handover"), /密钥与同步快照不匹配/);
    expect(ex(j(c.s.dir, KDB))).toBe(false);
    writeJson(meta, state);
    const standalone = await openDataKeys(c.s.dir, c.s.keyStore);
    registerCleanup(() => discardKeys(standalone));
    const release = registerDataKey(c.s.dir, standalone.data);
    const foreign = openDatabase(j(c.s.dir, KDB));
    try { foreign.exec(WAL_T); } finally { foreign.close(); release(); }
    const oldRecord = rd(j(c.s.dir, KEY_RECORD));
    const { archivedStandalonePath: archive } = await c.promote("handover");
    expect(ex(j(archive!, ".secure"))).toBe(false);
    expect(rd(j(c.s.dir, ".secure", `data-key-${path.basename(archive!)}.json`)) === oldRecord).toBe(true);
    verifyDatabase(j(archive!, KDB), standalone.data);
    const promoted = await openDataKeys(c.s.dir, c.s.keyStore);
    registerCleanup(() => discardKeys(promoted));
    expect(promoted.data.equals(initial.data)).toBe(true);
    expect(promoted.recovery.equals(initial.recovery)).toBe(false);
    registerCleanup(registerDataKey(c.s.dir, promoted.data));
    const reader = openDatabase(j(c.s.dir, KDB), { readOnly: true });
    try { expect(reader.prepare("SELECT k FROM t").get()?.k).toBe("synthetic protected row"); }
    finally { reader.close(); }
    verifyDatabase(j(c.s.dir, HDB), promoted.data);
  });

  it.each(["handover", "failover"] as const)("protects historical consent and native sessions on %s", async reason => {
    const c = await setupPair();
    const primary = await c.p.openHub();
    const cid = primary.rootConversation.id;
    const memory = primary.memoryRuntime.builtinMemory;
    await memory.start();
    await memory.clearAll({ confirm: true, expectedEpoch: 0, operationId: "old-reset" });
    const id = await primary.harness.commit(async tx => {
      const bindings = await tx.doc(MainBrainStateDoc);
      bindings.sessions[cid] = { sessionId: "old-native" } as never;
      bindings.byAssistant = { old: { sessionId: "old-native" } as never };
      const e = await tx.appendEntry(KuloUserEntry, cid, {
        data: { kuloContentVersion: 1, text: "撤权前的行程", attachments: [], projectScope: null, createdAt: 100 },
        model: [{ role: "user", content: "撤权前的行程", timestamp: 100 }],
      });
      return Number(e.id);
    }, BG);
    await memory.history.drain();
    const previousScope = await nativeMemoryScope(primary.harness, BG);
    const query = { query: "撤权前" };
    const old = (await memory.history.search(+cid, query)).matches[0]!;
    expect(old.ref).toBeTruthy();
    const { peer, svc } = await c.startMock({ skipManifest: true, backupDb: (name, dest) => primary.backupSyncSqlite(name, dest),
      getBuiltinMemoryMeta: () => memory.getClusterMeta() });
    const manifest = await svc.flushNow();
    expect(manifest.builtinMemoryMeta).toBeDefined();
    await peer.syncForHandover(manifest.generation);
    await peer.stop();
    if (reason === "failover") await primary.personality.addForgottenTerm("撤权前");
    for (const f of ["authorized-history.sqlite", "conversation-history.sqlite-wal"]) writeFile(j(c.s.dir, f), "stale");
    await c.promote(reason);
    for (const f of ["authorized-history.sqlite", "conversation-history.sqlite-wal"]) expect(ex(j(c.s.dir, f))).toBe(false);
    const marker = j(c.s.dir, BUILTIN_MEMORY_FAILOVER_PAUSE_FILE);
    expect(ex(marker)).toBe(reason === "failover");
    const promoted = await c.s.openHub();
    const bm = promoted.memoryRuntime.builtinMemory;
    if (reason === "handover") {
      await poll(async () => bm.isEffectiveActive() || false);
      await bm.history.drain();
      expect((await bm.history.search(+cid, query)).matches[0]?.excerpt).toBe("撤权前的行程");
      expect((await promoted.harness.snapshot(MainBrainStateDoc, BG))?.sessions[cid]?.sessionId).toBe("old-native");
      expect(await nativeMemoryScope(promoted.harness, BG)).toBe(previousScope);
      return;
    }
    expect(modeOf(marker)).toBe(0o600);
    expect((await bm.getStateView()).replicaPaused).toBe(true);
    expect(await nativeMemoryScope(promoted.harness, BG)).not.toBe(previousScope);
    expect(await promoted.harness.snapshot(MainBrainStateDoc, BG)).toEqual({ sessions: {} });
    await expect(bm.history.search(+cid, query)).rejects.toMatchObject({ status: 403 });
    await expect(bm.history.original({ ref: old.ref })).rejects.toMatchObject({ status: 403 });
    await expect(promoted.history.search(+cid, query)).rejects.toMatchObject({ status: 403 });
    await expect(promoted.history.read(+cid, { entryId: id })).rejects.toMatchObject({ status: 403 });
    await promoted.close();
    fs.unlinkSync(marker);
    const restarted = await c.s.openHub();
    const recovered = restarted.memoryRuntime.builtinMemory;
    expect((await recovered.getStateView()).replicaPaused).toBe(true);
    await expect(restarted.history.read(+cid, { entryId: id })).rejects.toMatchObject({ status: 403 });
    await expect(recovered.clearAll({ confirm: true, expectedEpoch: 0, operationId: "old-reset" })).rejects.toMatchObject({ status: 409 });
    expect((await recovered.getStateView()).replicaPaused).toBe(true);
    await recovered.clearAll({ confirm: true, expectedEpoch: 1, operationId: "confirmed-reset" });
    expect(recovered.isEffectiveActive()).toBe(true);
    await recovered.history.drain();
    expect((await recovered.history.search(+cid, query)).matches).toEqual([]);
    expect((await restarted.history.search(+cid, query)).matches).toEqual([]);
  });

  it("boots a promoted Hub with replicated Health clear floor, samples, APNs registration and vault key", async () => {
    const c = await setupPair({ withPhone: true });
    vi.spyOn(MobileConnector.prototype, "ensure").mockResolvedValue({
      hubId: c.hubId, spkiSHA256: "a".repeat(64), candidates: [],
      tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
    });
    const hub = await c.p.openHub();
    const [pDir, sDir, cf, imp] = [c.p.dir, c.s.dir, "cache/apns-runtime-state.json", "cache/health-import"];
    await hub.appleHealth.updateConfig({ enabled: true, allowedCategories: ["body"] });
    const { clearEpoch: ce, clearedAt: ca } = await hub.appleHealth.clearAll(0);
    is(ce, 1);
    const ts = Date.now();
    const sample = { hkUuid: randomUUID(), metric: "body_mass_kg", value: 71.5, unit: "kg", measuredAtMs: ts, timezone: "UTC" } as const;
    is((await hub.appleHealth.ingest(c.phoneId, makeHealthBatch({ clearEpoch: ce, syncedAt: ts, bodySamples: [sample] }))).accepted.bodySamples, 1);
    const srcState = hub.appleHealth.getSyncState(c.phoneId);

    const apns = new ApnsStore({
      stateDir: pDir, connectionManager: hub.connectionManager,
      devices: { isMobilePrincipal: (id) => id === c.phoneId }, env: {},
    });
    await apns.ready;
    await apns.saveConfig({ pushRelayEnabled: true, contentPreview: "full" });
    await apns.saveConfig({ contentPreview: "title" });
    const [aTok, pKey] = [randomBytes(32).toString("hex"), randomBytes(32).toString("base64url")];
    await apns.registerDevice(c.phoneId, {
      apnsToken: aTok, pushToStartToken: randomBytes(32).toString("hex"), environment: "sandbox", bundleId: "io.kulo.app",
      pushRelay: {
        origin: apns.relayStore.relayOrigin, relayToken: "kpr1.cluster." + randomBytes(32).toString("base64url"),
        grantGeneration: 1, expiresAt: Date.now() + 90 * 86_400_000,
      },
      e2ee: { kid: "cluster-k1", keyVersion: 1, pushKeyB64Url: pKey },
    }, { protocolVersion: 2 });
    apns.updateDeviceState(c.phoneId, { pendingBadgeCount: 8, lastErrorCode: "BadDeviceToken" });
    writeFile(j(pDir, imp, "partial.xml"), "<HealthData/>");

    const getMeta = vi.spyOn(hub.appleHealth, "getClusterMeta");
    const pSrv = await c.p.listen(hub);
    const peer = c.makePeer(c.p, c.s, pSrv.url, c.syncTok, 1);
    const m = (await c.fetchManifest(pSrv.url, c.p, c.s, c.syncTok, 1))(APNS_RES);
    is(getMeta.mock.calls.length > 0, true);
    const mPaths = m.files.map((f) => f.path);
    eq(mPaths, ac([...APNS_F]));
    eq([mPaths.includes(cf), mPaths.some((x) => x.startsWith(`${imp}/`))], [false, false]);
    const hEntry = m.sqlite.find((d) => d.name === HDB);
    is(/^[0-9a-f]{64}$/.test(hEntry?.sha256 ?? ""), true);
    has(m.requiredCapabilities, V2_CAP);
    eq(m.healthMeta, { clearTargetEpoch: ce, appliedClearEpoch: ce, clearedAt: ca, schemaVersion: 2, sha256: hEntry!.sha256 });

    const rep = await peer.syncForHandover(m.generation);
    eq(rep.healthMeta, m.healthMeta);
    for (const f of APNS_F) is(fs.readFileSync(j(peer.replicaDir, f)).equals(fs.readFileSync(j(pDir, f))), true);
    for (const f of [cf, imp]) is(ex(j(peer.replicaDir, f)), false);
    is((await sbVault(c.s, peer.replicaDir).get(`apns:device:${c.phoneId}`))?.pushKeySecret, pKey);
    await peer.stop();

    writeFile(j(sDir, imp, "abandoned.xml"), "<HealthData/>");
    writeFile(j(sDir, "cache", "unrelated"), "host-local");
    writeJson(j(sDir, cf), { version: 1, devices: {}, lastConfigError: "InvalidProviderToken", lastConfigErrorAt: Date.now() });
    await c.promote("handover");
    is(ex(j(sDir, cf)), false);
    const pHub = await c.s.openHub();
    const srv = await c.s.listen(pHub);
    eq([ex(j(sDir, imp)), rd(j(sDir, "cache", "unrelated")), pHub.appleHealth.getSyncState(c.phoneId)], [false, "host-local", srcState]);
    mo(
      pHub.appleHealth.query("summary", { date: new Date(ts).toISOString().slice(0, 10) }).bodySamples,
      [{ metric: sample.metric, value: sample.value, measuredAtMs: ts }],
    );

    const pushCfg = async () => {
      const r = await fetchWithHubAuth(`${srv.url}/api/mobile/push/config`);
      is(r.status, 200);
      return ApnsPushConfigViewSchema.parse(await r.json());
    };
    const init = await pushCfg();
    mo(init, {
      pushRelayEnabled: true, contentPreview: "title", vaultAvailable: true,
      registeredDevices: [{
        deviceId: c.phoneId, tokenPrefix: `${aTok.slice(0, 8)}…`, hasPushToStartToken: true,
        route: "pushRelay", e2eeStatus: "ready", e2eeKeyId: "cluster-k1",
      }],
    });
    is(init.registeredDevices[0]?.lastErrorCode, undefined);
    const cfgFile = j(sDir, "apns-config.json");
    writeJson(cfgFile, { ...readJson<Record<string, unknown>>(cfgFile), contentPreview: "none" });
    is((await pushCfg()).contentPreview, "title");
    await srv.reloadApnsFromDisk();
    mo(await pushCfg(), { pushRelayEnabled: true, contentPreview: "none", vaultAvailable: true });
  });

  it("refuses promotion when replica Health metadata mismatches without touching local Hub", async () => {
    const { peer, state, promote, s } = await setupHealth();
    await peer.stop();
    const [dbPath, stPath] = [j(peer.replicaDir, HDB), j(peer.replicaDir, "replica-state.json")];
    fs.renameSync(dbPath, `${dbPath}.saved`);
    await rej(promote("failover"), /health\.sqlite/);
    fs.renameSync(`${dbPath}.saved`, dbPath);
    for (const [hm, re] of [[{ ...state.healthMeta, sha256: "0".repeat(64) }, /摘要/], [undefined, /缺少同步校验信息/]] as const) {
      writeJson(stPath, { ...state, healthMeta: hm });
      await rej(promote("failover"), re);
    }
    eq([ex(s.paths.clusterTransitionPath), ex(j(s.dir, KDB))], [false, false]);
  });

  it("preserves v1 replica bytes, migrates only promoted copy, and replicates next v2 backup", async () => {
    const c = await setupPair({ sql: WAL_T });
    const [ts, ca] = [Date.now(), Date.now() - 1000];
    seedV1(j(c.p.dir, HDB), 4, ca, c.phoneId, ts);
    const { peer, readManifest } = await c.startMock();
    const v1 = readManifest(APNS_RES);
    mo(v1.healthMeta!, { schemaVersion: 1, clearTargetEpoch: 4, clearedAt: ca });
    noHas(v1.requiredCapabilities, V2_CAP);
    await peer.syncForHandover(v1.generation);
    await peer.stop();
    const v1Rep = j(peer.replicaDir, HDB);
    verifyStagedHealthMeta(peer.replicaDir, v1.healthMeta);
    eq(
      [sha256File(v1Rep).sha256, modeOf(j(c.s.sbDir, FLOOR)), readFloor(c.s.sbDir, c.hubId), readFloor(c.s.sbDir, randomUUID())],
      [v1.healthMeta!.sha256, 0o600, { hubId: c.hubId, clearTargetEpoch: 4, clearedAt: ca }, undefined],
    );

    const pf = j(c.s.dir, PAUSE_F);
    writeFile(pf, "old quarantine");
    await c.promote("handover");
    eq([ex(pf), sha256File(j(c.s.dir, HDB)).sha256], [false, v1.healthMeta!.sha256]);
    const pHub = await c.s.openHub();
    mo(pHub.appleHealth.getClusterMeta()!, { schemaVersion: 2, clearTargetEpoch: 4, clearedAt: ca });
    mo(pHub.appleHealth.getSyncState(c.phoneId), { clearEpoch: 4, lastSyncedAt: ts });

    const next = await c.startMock({
      src: c.s, dst: c.p, tok: c.priTok, ep: 2,
      backupDb: (name, dest) => pHub.backupSyncSqlite(name, dest), getHealthMeta: () => pHub.appleHealth.getClusterMeta(),
    });
    const v2 = next.readManifest(APNS_RES);
    mo(v2.healthMeta!, { schemaVersion: 2, clearTargetEpoch: 4, clearedAt: ca });
    eq([v2.requiredCapabilities?.includes(V2_CAP), v2.healthMeta!.sha256 !== v1.healthMeta!.sha256], [true, true]);
    await next.peer.syncForHandover(v2.generation);
    verifyStagedHealthMeta(next.peer.replicaDir, v2.healthMeta);
    is(sha256File(v1Rep).sha256, v1.healthMeta!.sha256);
  });

  it.each(["same-cluster active database", "requested epoch"] as const)(
    "fences an older replica using %s across state loss, failover and retry",
    async (src) => {
      const c = await setupHealth(true);
      const [active, known, fromAct] = [j(c.s.dir, HDB), c.clearEpoch + 1, src === "same-cluster active database"];
      if (fromAct) {
        fs.copyFileSync(j(c.peer.replicaDir, "devices.json"), j(c.s.dir, "devices.json"));
        seedV1(active, known, c.clearedAt + 1);
      }
      await rej(c.promote("handover", fromAct ? undefined : known), LAG_ERR);
      eq([ex(c.s.paths.clusterTransitionPath), ex(active), readFloor(c.s.sbDir, c.hubId)], [
        false, fromAct, { hubId: c.hubId, clearTargetEpoch: known, clearedAt: fromAct ? c.clearedAt + 1 : c.clearedAt },
      ]);
      const stFile = j(c.peer.replicaDir, "replica-state.json");
      fs.unlinkSync(stFile);
      eq([await c.peer.triggerSync(), ex(stFile)], [null, false]);
      is(/回退了已应用的健康数据清除记录/.test(c.peer.status.error ?? ""), true);
      writeJson(stFile, c.state);
      await c.peer.stop();
      for (let i = 0; i < 2; i++) {
        await c.promote("failover");
        eq([ex(active), modeOf(j(c.s.dir, PAUSE_F))], [false, 0o600]);
      }
      const pHub = await c.s.openHub();
      mo(pHub.appleHealth.getStatus(), { ...DEGRADED, sources: [] });
      thr(() => pHub.appleHealth.query("summary", {}), oc({ status: 503 }));
      await rej(async () => pHub.backupSyncSqlite(HDB, j(useTempDir("kulo-bak-"), "b.sqlite")), oc({ status: 503 }));
    },
  );

  it.each(["active database", "saved floor"] as const)("quarantines an unreadable %s across repeated failover", async (damaged) => {
    const c = await setupHealth();
    const [active, floorFile, marker] = [j(c.s.dir, HDB), j(c.s.sbDir, FLOOR), j(c.s.dir, PAUSE_F)];
    const target = damaged === "active database" ? active : floorFile;
    fs.copyFileSync(j(c.peer.replicaDir, "devices.json"), j(c.s.dir, "devices.json"));
    writeFile(target, "incomplete file", 0o600);
    if (damaged === "saved floor") eq([await c.peer.triggerSync(), c.peer.status.error], [null, "备用健康数据清除底线文件无效。"]);
    await c.peer.stop();
    await rej(c.promote("failover", -1), "健康数据清除底线无效");
    await rej(c.promote("handover"), `${LAG_ERR}，无法切换为主机。`);
    eq([rd(target), ex(c.s.paths.clusterTransitionPath)], ["incomplete file", false]);

    await c.promote("failover");
    eq([ex(j(c.s.dir, KDB)), ex(active)], [true, false]);
    mo(readJson(marker), { hubId: c.hubId, unverified: true });
    if (damaged === "active database") {
      eq(readFloor(c.s.sbDir, c.hubId), { hubId: c.hubId, clearTargetEpoch: c.clearEpoch, clearedAt: c.clearedAt, unverified: true });
      fs.unlinkSync(marker);
    } else {
      is(rd(floorFile), "incomplete file");
      fs.unlinkSync(floorFile);
    }
    await c.promote("failover");
    is(ex(active), false);
    mo((await c.s.openHub()).appleHealth.getStatus(), DEGRADED);
  });

  it("rejects pristine manifests omitting a recorded clear and negotiates APNs/Health capabilities", async () => {
    const c0 = await setupPair({ sql: WAL_T });
    const r0 = await c0.startMock();
    is(r0.readManifest("manifest").healthMeta, undefined);
    writeJson(j(c0.s.sbDir, FLOOR), { hubId: c0.hubId, clearTargetEpoch: 1, clearedAt: Date.now() });
    eq([await r0.peer.triggerSync(), ex(r0.peer.replicaDir)], [null, false]);
    is(/回退了已应用的健康数据清除记录/.test(r0.peer.status.error ?? ""), true);

    for (const feat of ["pristine", HDB, ...APNS_F] as const) {
      const c = await setupPair({ sql: WAL_T });
      let store: AppleHealthStore | undefined;
      if (feat === HDB) {
        store = new AppleHealthStore(c.p.dir);
        registerCleanup(() => store!.close());
        await store.clearAll(0);
      }
      if (feat === "apns-config.json") writeJson(j(c.p.dir, feat), { version: 1, enabled: false });
      if (feat === "apns-devices.json") writeJson(j(c.p.dir, feat), { version: 1, tokenGeneration: 0, devices: {} });
      const { peer, readManifest } = await c.startMock({ getHealthMeta: () => store?.getClusterMeta() });
      const sup = new Set([...CAPS].filter((cap) => cap !== APNS_CAP));
      const spy = vi.spyOn(CAPS, "has").mockImplementation((cap) => sup.has(cap));
      try {
        if (feat === "pristine") {
          const m = readManifest("manifest");
          noHas(m.requiredCapabilities ?? [], APNS_CAP);
          const rep = await peer.syncForHandover(m.generation);
          eq([rep.generation >= m.generation, rep.healthMeta], [true, undefined]);
        } else {
          has(readManifest(APNS_RES).requiredCapabilities, APNS_CAP);
          thr(() => readManifest("manifest"), /信封头校验失败/);
          eq([await peer.triggerSync(), ex(j(c.s.sbDir, "staging")), ex(peer.replicaDir)], [null, false, false]);
          mo(peer.status, { state: "error", syncedGeneration: 0, error: sc(APNS_CAP) });
        }
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("replicates 4KB SQLite deltas, ledger, Vault across KeyStores, >1MB uploads, identity backups, and preserves host files", async () => {
    const c = await setupPair();
    const [pDir, sDir] = [c.p.dir, c.s.dir];
    const db = new DatabaseSync(j(pDir, KDB));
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

    const ref = "durable-secret:00000000-0000-4000-8000-000000000001";
    const pVault = vaultOf(pDir, c.p.keyStore);
    await pVault.set(ref, { value: "fixture-primary-secret-999" });

    const pIdDir = j(pDir, "identity");
    fs.mkdirSync(pIdDir, { recursive: true });
    const pId = idFiles(pIdDir);
    const saved = await pId.saveProactivePreferences({
      expected: (await pId.read("proactive-preferences.md")).version,
      content: "# 主动提醒偏好\n主节点写入的长期偏好。", summary: "首次记录偏好",
    });
    is(Boolean(saved.backupId), true);

    const large = randomBytes(1_250_000);
    writeFile(j(pDir, "uploads", "blobs", "report.bin"), large);
    const counts: number[] = [];
    const { svc, peer } = await c.startMock({
      vault: pVault, backupLedger: (d) => ledger.backupTo(d), onPages: (p) => counts.push(p.length), skipManifest: true,
    });
    is((await svc.flushNow()).generation, 1);
    const st1 = await peer.syncForHandover(1);
    const pages1 = counts.reduce((a, b) => a + b, 0);
    eq([st1.generation, st1.uploadsComplete, pages1 > 5], [1, true, true]);

    counts.length = 0;
    db.prepare("UPDATE items SET body = ? WHERE id = 1").run("updated-row-1");
    svc.markDirty("sqlite");
    eq([(await svc.flushNow()).generation, (await peer.syncForHandover(2)).generation], [2, 2]);
    const pages2 = counts.reduce((a, b) => a + b, 0);
    is(pages2 > 0 && pages2 < pages1, true);
    eq(await sbVault(c.s, peer.replicaDir).get(ref), { value: "fixture-primary-secret-999" });

    const thumb = j(sDir, "cache", "thumbnails", "att_oldcache1-0000000000000000.v1.webp");
    for (const [rel, val] of [
      ["runtime-token", "local-standby-token"], ["mobile-connect/old.pem", "old-standalone-cert"],
      ["devices.json", JSON.stringify({ version: 1, hubId: "foreign-standalone-hub", enabled: false, devices: [] })],
      ["kulo.sqlite-wal", "STALE-CORRUPT-WAL"], ["kulo.sqlite.redaction-pending", "1"],
    ] as const) writeFile(j(sDir, rel), val);
    writeFile(thumb, "RIFF0000WEBP");

    const prom = await c.promote("failover");
    const arch = prom.archivedStandalonePath!;
    eq([prom.hubId, prom.epoch, Boolean(arch), ex(j(arch, "mobile-connect", "old.pem")), ex(j(arch, "cache"))],
      [c.hubId, 2, true, true, false]);
    for (const gone of ["mobile-connect", "kulo.sqlite-wal", "kulo.sqlite.redaction-pending"]) is(ex(j(sDir, gone)), false);
    eq([ex(thumb), rd(j(sDir, "runtime-token"))],
      [true, "local-standby-token"]);

    withDb(j(sDir, KDB), (pDb) => eq(pDb.prepare("SELECT body FROM items WHERE id = 1").get(), { body: "updated-row-1" }));
    const pLedger = new AssistantLedger({ stateDir: sDir });
    registerCleanup(() => pLedger.close());
    is((await pLedger.recentDigests()).items[0]?.digest, "Invoice approved by finance");
    eq(await vaultOf(sDir, c.s.keyStore).get(ref), { value: "fixture-primary-secret-999" });
    is(fs.readFileSync(j(sDir, "uploads", "blobs", "report.bin")).equals(large), true);
    const sId = idFiles(j(sDir, "identity"));
    has((await sId.read("proactive-preferences.md")).content, "主节点写入的长期偏好");
    is((await sId.readBackup("proactive-preferences.md", saved.backupId!)).file, "proactive-preferences.md");
  });

  it("enforces locked-keychain vault-envelope barrier, recovers interrupted promotion, and checks identity fallback", async () => {
    const c = await setupPair({ sql: `${WAL_T} INSERT INTO t VALUES ('gen1');` });
    const ref = "durable-secret:11111111-1111-4111-8111-111111111111";
    const pVault = vaultOf(c.p.dir, c.p.keyStore);
    await pVault.set(ref, { value: "secret-while-standby-locked" });
    c.s.keyStore.locked = true;
    const { svc, peer } = await c.startMock({ vault: pVault, skipManifest: true });
    await svc.flushNow();
    eq(
      [(await peer.triggerSync())?.pendingVaultEnvelope, ex(j(peer.replicaDir, "vault-envelope.enc")), readReplicaState(peer.replicaDir)?.pendingVaultEnvelope],
      [true, true, true],
    );
    await rej(peer.syncForHandover(svc.currentGeneration), /密钥库已锁定/);

    c.s.keyStore.locked = false;
    writeJson(c.s.paths.clusterTransitionPath, {
      version: 1, action: "promote", hubId: c.hubId, nodeId: c.s.id, targetEpoch: 2,
      reason: "failover", stage: "copying", startedAt: Date.now(), primaryIdentityPublicKey: c.p.keys.ed25519PublicKey,
    });
    const rec = await recoverProm(c.s.paths, { keyStore: c.s.keyStore });
    eq([rec.recovered, ex(c.s.paths.clusterTransitionPath)], [true, false]);
    eq(await vaultOf(c.s.dir, c.s.keyStore).get(ref), { value: "secret-while-standby-locked" });

    const dir = useTempDir("kulo-id-fb-", { realpath: false });
    const [defId, custom] = [j(dir, "hub", "identity"), j(dir, "custom")];
    for (const d of [defId, custom]) fs.mkdirSync(d, { recursive: true });
    eq([
      effIdDir({ identity: { directory: "/nonexistent/other-host/custom", directoryRevision: 2 } } as never, defId),
      effIdDir({ identity: { directory: custom, directoryRevision: 2 } } as never, defId),
    ], [defId, custom]);
  });

  it("syncs device connections, requires support on the standby and prunes disconnected bindings on promotion", async () => {
    const c = await setupPair({ sql: WAL_T });
    const vault = vaultOf(c.p.dir, c.p.keyStore);
    const manager = new KuloConnections({ stateDir: c.p.dir, vault });
    registerCleanup(() => manager.closeAsync());
    const entry = await manager.registerDevice({ deviceId: c.p.id, driverId: "gh", profile: "default",
      accountFingerprint: "7".repeat(64), remark: "Office", allAgentsAvailable: true });
    const file = "device-connections.json";
    expect(isSafeRel(file)).toBe(true);
    const { svc, peer } = await c.startMock({ vault, skipManifest: true });
    const first = await svc.flushNow();
    expect(first.requiredCapabilities).toContain("connectors-v2");
    const supported = new Set([...CAPS].filter(cap => cap !== "connectors-v2"));
    const missing = vi.spyOn(CAPS, "has").mockImplementation(cap => supported.has(cap));
    try {
      eq([await peer.triggerSync(), ex(j(c.s.sbDir, "staging")), ex(peer.replicaDir)], [null, false, false]);
      mo(peer.status, { state: "error", syncedGeneration: 0, error: sc("connectors-v2") });
    }
    finally { missing.mockRestore(); }
    await peer.syncForHandover(first.generation);
    const replica = new KuloConnections({ stateDir: peer.replicaDir, vault });
    expect(replica.listDeviceConnections()).toMatchObject([{ id: entry.id, deviceId: c.p.id, remark: "Office", allAgentsAvailable: true }]);
    await replica.closeAsync();
    const stale = rd(j(peer.replicaDir, file));
    await manager.remove(entry.id, entry.revision);
    svc.markDirty("files");
    const next = await svc.flushNow();
    expect(next.requiredCapabilities ?? []).not.toContain("connectors-v2");
    await peer.syncForHandover(next.generation);
    expect(ex(j(peer.replicaDir, file))).toBe(false);
    writeFile(j(c.s.dir, file), stale);
    await c.promote("handover");
    expect(ex(j(c.s.dir, file))).toBe(false);
  });

  it("syncs allowlisted trusted SSH known-hosts across failover, blocks unsafe files, and prunes removals", async () => {
    const cid = (s: string) => `connection-00000000-0000-4000-8000-0000000000${s}`;
    const [trusted, untrusted, orphan, symlink, oversized] = ["aa", "bb", "cc", "dd", "ee"].map(cid) as [string, string, string, string, string];
    const kh = (dir: string, id: string) => j(dir, CRT, `${id}.known-hosts`);
    is(isSafeRel(`${CRT}/${trusted}.known-hosts`), true);
    for (const bad of [`${CRT}/${trusted}.known-hosts.tmp`, `${CRT}/other.txt`, `${CRT}/nested/${trusted}.known-hosts`]) is(isSafeRel(bad), false);

    const c = await setupPair({ sql: `${WAL_T} INSERT INTO t VALUES ('ok');` });
    const pVault = vaultOf(c.p.dir, c.p.keyStore);
    await pVault.set(`connection:${trusted}`, { password: "pw", __binding: JSON.stringify(["ssh", "10.0.0.10", 22, "demo"]) });
    const mkC = (id: string, name: string, host: string, status: string, fp?: string) => ({
      id, kind: "ssh", name, host, port: 22, username: "u", revision: 1, status,
      hasCredential: true, secretFields: ["password"], ...(fp ? { trustedHostFingerprint: fp } : {}), createdAt: 1, updatedAt: 1,
    });
    const writeConns = (inc: boolean) => writeJson(j(c.p.dir, "connections.json"), {
      version: 1, inputs: {}, imports: {}, requests: {},
      connections: {
        [untrusted]: mkC(untrusted, "Untrusted", "10.0.0.11", "saved"),
        [symlink]: mkC(symlink, "Symlink", "10.0.0.12", "verified", "ssh-ed25519 SHA256:s"),
        [oversized]: mkC(oversized, "Huge", "10.0.0.13", "verified", "ssh-ed25519 SHA256:h"),
        ...(inc ? { [trusted]: mkC(trusted, "LocalStation", "10.0.0.10", "verified", "ssh-ed25519 SHA256:valid") } : {}),
      },
    });
    writeConns(true);
    fs.mkdirSync(j(c.p.dir, CRT), { recursive: true, mode: 0o700 });
    for (const [id, data] of [
      [trusted, "kulo-connection-valid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1inaskvnmoT7eUffkbAvYviNhZ8k2G0aVKustDv0Js\n"],
      [untrusted, "kulo-connection-untrusted ssh-ed25519 AAAA\n"],
      [orphan, "kulo-connection-orphan ssh-ed25519 AAAA\n"],
      [oversized, "a".repeat(70 * 1024)],
    ] as const) writeFile(kh(c.p.dir, id), data, 0o600);
    const out = j(c.p.dataDir, "outside.txt");
    writeFile(out, "outside-secret\n");
    fs.symlinkSync(out, kh(c.p.dir, symlink));

    const { svc, peer } = await c.startMock({ vault: pVault, skipManifest: true });
    await peer.syncForHandover((await svc.flushNow()).generation);
    const repKnown = kh(peer.replicaDir, trusted);
    eq([ex(repKnown), modeOf(j(peer.replicaDir, CRT)), modeOf(repKnown)], [true, 0o700, 0o600]);
    for (const blk of [untrusted, orphan, symlink, oversized]) is(ex(kh(peer.replicaDir, blk)), false);

    const stale = kh(c.s.dir, orphan);
    writeFile(stale, "stale\n");
    await c.promote("failover");
    const promKnown = kh(c.s.dir, trusted);
    eq([ex(promKnown), ex(stale), modeOf(j(c.s.dir, CRT)), modeOf(promKnown)], [true, false, 0o700, 0o600]);

    writeConns(false);
    fs.rmSync(kh(c.p.dir, trusted), { force: true });
    svc.markDirty("files");
    await peer.syncForHandover((await svc.flushNow()).generation);
    is(ex(repKnown), false);
  });
});

describe("3-node multi-hub warm-standby failover, pre-start fence, and zero-loss failback", () => {
  it("automatically returns after a crash and temporary host restart, waiting for idle without a desktop request", async () => {
    const { a, b, locA, cfgB } = await setupThree(["Original", "Temporary", "Client"], 300);
    is((await locA.post(`${DEVS}/${cfgB.deviceId}/standby`, { enabled: true })).status, 200);
    await waitSynced(locA, cfgB.deviceId);
    await a.stop();
    const locB = locApi(b.port);
    has([200, 202], (await locB.post(`${DEVS}/promote`, {})).status);
    await waitPrimary(b.port, 2);
    await b.startAsHub();
    const fence = await runPreStartFence(a.paths, { defaultRootDir: a.wsDir });
    if (fence.action !== "start_peer") throw new Error("Expected returning host to be fenced");
    const hub = b.hub!;
    const busy = vi.spyOn(hub, "inspectActiveWorkForHandover").mockResolvedValue({
      busy: true, activeTurns: 1, activeTickets: 0, activeVoiceCalls: 0, activeSettingsTurns: 0, activeMediaJobs: 0,
    });
    const abort = vi.spyOn(hub, "abortActiveWorkForHandover");
    await a.startAsPeer(fence.peerConfig);
    await a.peer!.ready;
    await waitSynced(locB, fence.peerConfig.deviceId);
    await poll(async () => busy.mock.calls.length > 0, 5_000);
    is(abort.mock.calls.length, 0);
    is(hub.isHandoverBarrierActive, false);
    const created = await locB.post<{ id: string }>("/api/topics", { title: "Written while busy" });
    const file = saveTxt(hub, "during-failover.txt", "return this file", cfgB.deviceId);
    // Lose the signed decision once after it was durably recorded. The
    // returning machine must not trust an unsigned response or open a writer.
    const fetch = globalThis.fetch;
    let receipts = 0;
    let reserved = false;
    const demote = vi.spyOn(b.roles, "demoteToPeer");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const r = await fetch(url, init);
      if (String(url).endsWith("/api/cluster/sync/failback-commit") && r.ok) {
        receipts++;
        if (receipts === 1) {
          reserved = hub.isHandoverBarrierActive && readPeerConfig(b.paths.peerConfigPath)?.cluster?.epoch === 3;
          await r.body?.cancel();
          return Response.json({ committed: init?.body });
        }
      }
      return r;
    });
    busy.mockRestore();
    await waitPrimary(a.port, 3);
    eq([receipts, reserved, demote.mock.calls.length], [2, true, 1]);
    is((await a.hub!.listTopics()).some(t => t.id === created.data.id), true);
    is(rd(a.hub!.uploads.getUpload(file.id)!.filePath), "return this file");
    await waitSynced(locA, cfgB.deviceId);
    is(abort.mock.calls.length, 0);
  }, 45_000);

  it("leaves a planned move in place and keeps manual return available", async () => {
    const { a, b, locA, cfgB } = await setupThree(["Home", "Planned", "Viewer"], 250);
    is((await locA.post(`${DEVS}/${cfgB.deviceId}/standby`, { enabled: true })).status, 200);
    await waitSynced(locA, cfgB.deviceId);
    has([200, 202], (await locA.post("/api/cluster/handover", { targetNodeId: cfgB.deviceId })).status);
    await waitPrimary(b.port, 2);
    const locB = locApi(b.port);
    const original = readPeerConfig(a.paths.peerConfigPath)!.deviceId;
    await waitSynced(locB, original);
    await new Promise(r => setTimeout(r, 900));
    const status = await locB.get<ClusterLocalStatusView>(`${DEVS}/cluster-status`);
    eq([status.data.role, status.data.epoch, status.data.failbackOffer?.preferredPrimaryNodeId], ["primary", 2, original]);
  }, 45_000);

  it("runs full lifecycle: standby grant, sync, crash failover, fence demote, handover, revoke wipe", async () => {
    const { ip, a, b, locA, lanA, cfgB, cfgC } = await setupThree(["MacMini", "MacBook", "Workstation"]);
    const topicA = await locA.post<{ id: string }>("/api/topics", { title: "集群容灾验证会话" });
    is(topicA.ok, true);
    const upA = saveTxt(a.hub!, "primary-note.txt", "epoch-1-primary-payload", "local");

    const [sbPath, cTok] = [`${DEVS}/${cfgB.deviceId}/standby`, { token: cfgC.clientToken }];
    for (const headers of [{ "x-forwarded-for": "203.0.113.10" }, { origin: "https://evil.example" }]) {
      is((await lanA.post(sbPath, { enabled: true }, { ...cTok, headers })).status, 403);
    }
    is((await lanA.post(`${sbPath}?token=${encodeURIComponent(cfgC.clientToken)}`, { enabled: true }, { token: null })).status, 403);

    const viewC = await lanA.get<DeviceInterconnectionView>(DEVS, cTok);
    const grant = await lanA.post<DeviceInterconnectionView>(sbPath, { enabled: true }, cTok);
    eq([
      viewC.status, viewC.data.canManageHub, viewC.data.canManageStandby,
      grant.status, grant.data.devices.find((d) => d.id === cfgB.deviceId)?.clusterRole,
    ], [200, true, true, 200, "standby"]);
    await waitSynced(locA, cfgB.deviceId);

    const cAuth = signCluster({ secret: cfgC.clientToken, nodeId: cfgC.deviceId, method: "GET", pathWithQuery: `${SYNC}/manifest` });
    const cSync = await lanA.get<{ code?: string }>(`${SYNC}/manifest`, { token: null, headers: { [AUTH_HDR]: cAuth.header } });
    eq([cSync.status, cSync.data.code], [403, "standby_revoked"]);

    const [lanB, locB] = [api(`http://${ip}:${b.port}`), locApi(b.port)];
    const pAuth = signCluster({ secret: cfgC.clientToken, nodeId: cfgC.deviceId, method: "POST", pathWithQuery: "/_kulo/cluster/promote", body: "{}" });
    eq([
      (await lanB.get(DEVS)).status,
      (await lanB.post("/_kulo/cluster/promote", {}, { token: null, headers: { [AUTH_HDR]: pAuth.header } })).status,
    ], [403, 409]);

    await a.stop();
    has([200, 202], (await locB.post(`${DEVS}/promote`, {})).status);
    await waitPrimary(b.port, 2);
    const loadedA = b.hub!.uploads.getUpload(upA.id);
    eq(
      [(await b.hub!.listTopics()).some((t) => t.id === topicA.data.id && t.title === "集群容灾验证会话"), Boolean(loadedA), rd(loadedA!.filePath)],
      [true, true, "epoch-1-primary-payload"],
    );

    const topicB = await locB.post<{ id: string }>("/api/topics", { title: "备用主机接管期间新建会话" });
    is(topicB.ok, true);
    const upB = saveTxt(b.hub!, "standby-era-note.txt", "epoch-2-standby-payload", cfgB.deviceId);

    const fence = await runPreStartFence(a.paths, { defaultRootDir: a.wsDir, probeTimeoutMs: 3_000 });
    is(fence.action, "start_peer");
    if (fence.action !== "start_peer") throw new Error("Expected start_peer");
    await a.startAsPeer(fence.peerConfig);
    await a.peer!.ready;

    const prefId = fence.peerConfig.deviceId;
    await waitSynced(locB, prefId);
    const failback = await locB.get<ClusterLocalStatusView>(`${DEVS}/cluster-status`);
    is(failback.data.failbackOffer, undefined);

    has([200, 202], (await locB.post("/api/cluster/handover", { targetNodeId: prefId })).status);
    await waitPrimary(a.port, 3);
    const topicsBack = await a.hub!.listTopics();
    eq([
      topicsBack.some((t) => t.id === topicA.data.id),
      topicsBack.some((t) => t.id === topicB.data.id && t.title === "备用主机接管期间新建会话"),
      rd(a.hub!.uploads.getUpload(upA.id)!.filePath), rd(a.hub!.uploads.getUpload(upB.id)!.filePath),
    ], [true, true, "epoch-1-primary-payload", "epoch-2-standby-payload"]);

    await poll(async () => {
      const d = await devOf(locA, cfgB.deviceId);
      return d?.status === "online" && d.clusterRole === "standby";
    });
    is((await locA.post(sbPath, { enabled: false })).status, 200);
    await poll(async () => !ex(b.sbDir), 10_000);
    is(ex(b.sbDir), false);
  }, 60_000);

  it("enforces reversible HandoverBarrier and remote Peer-triggered promotion when Primary is offline", async () => {
    const { a, b, c, locA, cfgB } = await setupThree(["PrimaryBarrier", "StandbyRemote", "RemotePeer"]);
    a.hub!.beginHandoverBarrier(10_000);
    const blocked = await locA.post<{ code?: string }>("/api/topics", { title: "blocked-during-handover" });
    eq([blocked.status, blocked.data.code], [503, "cluster_handover_in_progress"]);
    const pairing = await locA.post<{ code?: string }>(`${DEVS}/pair`, {}, { token: null });
    eq([pairing.status, pairing.data.code], [503, "cluster_handover_in_progress"]);
    a.hub!.releaseHandoverBarrier();
    eq([
      (await locA.post("/api/topics", { title: "restored-after-rollback" })).ok,
      (await locA.post(`${DEVS}/${cfgB.deviceId}/standby`, { enabled: true })).status,
    ], [true, 200]);

    await waitSynced(locA, cfgB.deviceId, () =>
      Boolean(readPeerConfig(c.paths.peerConfigPath)?.cluster?.hubs?.some((h) => h.nodeId === cfgB.deviceId && h.urls.length > 0)));
    await a.stop();
    const locC = locApi(c.port);
    const remote = await locC.post<{ delegated?: boolean; targetNodeId?: string }>(`${DEVS}/promote`, { targetNodeId: cfgB.deviceId });
    has([200, 202], remote.status);
    mo(remote.data, { delegated: true, targetNodeId: cfgB.deviceId });
    await waitPrimary(b.port, 2);
    await poll(async () => {
      const r = await locC.get<DeviceInterconnectionView>(DEVS);
      return r.ok && r.data.primaryNodeId === cfgB.deviceId && !r.data.hubError;
    });
  }, 60_000);
});

describe("legacy 'local' cluster migration and physical localEnvId invariants", () => {
  it("idempotently migrates all 'local' references across all 4 Durable docs (array & record roles)", async () => {
    const { hub } = await createHubFixture({ prefix: "kulo-migration-", enableLocalEnv: true });
    const [ts1, wd] = [{ createdAt: 1, updatedAt: 1 }, "/tmp/proj"];
    await hub.harness.commit(async (tx) => {
      const p = await tx.doc(KuloProjectsDoc);
      p.projects["proj-1"] = {
        id: "proj-1", name: "Moco", deviceId: "local", workspaceDir: wd,
        directoryId: "dir-1", revision: 1, grantRevision: 1, notes: "", ...ts1,
      };
      p.bindings["bind-1"] = { projectId: "proj-1", deviceId: "local", workspaceDir: wd, topicId: "topic-1", createdAt: 1 } as never;
      p.cleanup["local:dir-1"] = { deviceId: "local", directoryId: "dir-1", workspaceDir: wd, failedAt: 1 } as never;
      const st = await tx.doc(KuloStateDoc);
      st.topics["topic-1"] = { id: "topic-1", title: "Work", conversationId: 10, targetDeviceId: "local", ...ts1 } as never;
      const base = { role: "developer", roleLabel: "开发", envId: "local", workspaceDir: wd, originTopicId: "topic-1", ...ts1 };
      st.tickets["tkt-done"] = { ...base, id: "tkt-done", title: "Finished", status: "done" } as never;
      st.tickets["tkt-sched"] = { ...base, id: "tkt-sched", title: "Scheduled", status: "waiting",
        externalExecution: { binding: { envId: "local", kind: "codex" } } } as never;
      st.chatRequestTargets = { "req-1": "local", "req-2": "remote-peer" };
      const set = await tx.doc(KuloSettingsDoc);
      set.roles = [{
        id: "developer", label: "开发", prompt: "", model: { provider: "openai", model: "gpt-5" },
        external: { kind: "codex", envId: "local", verifiedAt: 1 },
      } as never];
      set.externalClients = { "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1 } as never };
    }, BG);

    const t1 = "node-macmini-01";
    mo(await migrateLocal(hub.harness, t1, BG), {
      migrated: true, projectsUpdated: 1, ticketsUpdated: 2, topicsUpdated: 1, settingsUpdated: true, capabilitiesUpdated: false,
    });
    const [pS, sS, setS] = await Promise.all([
      hub.harness.snapshot(KuloProjectsDoc, BG), hub.harness.snapshot(KuloStateDoc, BG),
      hub.harness.snapshot(KuloSettingsDoc, BG),
    ]);
    eq([
      pS?.projects["proj-1"]?.deviceId, pS?.bindings["bind-1"]?.deviceId, pS?.cleanup["local:dir-1"], pS?.cleanup[`${t1}:dir-1`]?.deviceId,
      sS?.topics["topic-1"]?.targetDeviceId, sS?.tickets["tkt-done"]?.envId, sS?.tickets["tkt-sched"]?.envId, sS?.chatRequestTargets,
      setS?.roles[0]?.external?.envId, setS?.externalClients?.["codex:local"], setS?.externalClients?.[`codex:${t1}`]?.envId,
      (await migrateLocal(hub.harness, t1, BG)).migrated,
    ], [t1, t1, undefined, t1, t1, t1, t1, { "req-1": t1, "req-2": "remote-peer" }, t1, undefined, t1, false]);
    eq(sS?.tickets["tkt-sched"]?.externalExecution?.binding.envId, t1);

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
    mo(await migrateLocal(hub.harness, t2, BG), { migrated: true, settingsUpdated: true });
    const recS = await hub.harness.snapshot(KuloSettingsDoc, BG);
    eq([recS?.roles.ext_codex?.external?.envId, recS?.roles.ext_codex?.externalClientId, (await migrateLocal(hub.harness, t2, BG)).migrated],
      [t2, `codex:${t2}`, false]);
  });

  it("keeps EnvManager local env lookup and extraProtectedPaths intact with physical localEnvId", async () => {
    const rootDir = useTempDir("kulo-migration-", { realpath: false });
    const standbyDir = j(rootDir, "standby");
    writeFile(j(standbyDir, "sync-key.enc"), "top-secret-key");
    const { hub } = await createHubFixture({
      enableLocalEnv: true, config: { stateDir: j(rootDir, "hub"), localEnvId: "node-macmini-01", extraProtectedPaths: [standbyDir] },
    });
    const desc = hub.envManager.getEnvDescriptor("node-macmini-01");
    eq([
      hub.envManager.localEnvId, hub.envManager.isLocalEnv("node-macmini-01"),
      hub.envManager.isLocalEnv("local"), hub.envManager.createExecutionEnv("node-macmini-01", desc!.rootDir).id,
    ], ["node-macmini-01", true, false, "node:local"]);
    mo(desc!, { kind: "local", id: "node-macmini-01" });
  });
});

describe("cluster authority ordering and security primitives", () => {
  it.each([
    ["epoch > preferredPrimary", { epoch: 2, isPreferredPrimary: false, nodeId: "node-a" }, { epoch: 1, isPreferredPrimary: true, nodeId: "node-z" }],
    ["preferredPrimary > nodeId", { epoch: 2, isPreferredPrimary: true, nodeId: "node-a" }, { epoch: 2, isPreferredPrimary: false, nodeId: "node-z" }],
    ["nodeId tiebreak", { epoch: 2, isPreferredPrimary: false, nodeId: "node-b" }, { epoch: 2, isPreferredPrimary: false, nodeId: "node-a" }],
  ] as const)("orders AuthorityTuple deterministically (%s)", (_label, high, low) => {
    eq([isAuthorityHigher(high, low), compareAuthorityTuples(high, high)], [true, 0]);
  });

  it("verifies HMAC-SHA256 cluster auth headers and blocks tampering, replays, and stale timestamps", () => {
    const guard = new ClusterNonceGuard(60_000);
    const [secret, body, now] = [
      "sync-secret-fixture-value-0123456789", JSON.stringify({ generation: 4, db: KDB, pages: [0, 1] }), 1_700_000_000_000,
    ];
    const base = { secret, nodeId: "standby-macbook", method: "POST", pathWithQuery: `${SYNC}/sqlite-pages`, body, timestampMs: now };
    const resolveSecret = (id: string) => (id === "standby-macbook" ? secret : undefined);
    const check = (headerValue: string, patch: Partial<Parameters<ClusterNonceGuard["verifyAndConsume"]>[0]> = {}) =>
      guard.verifyAndConsume({ headerValue, method: "POST", pathWithQuery: base.pathWithQuery, body, resolveSecret, now, ...patch });
    const signed = signCluster(base);
    eq(check(signed.header), { ok: true, nodeId: "standby-macbook", nonce: signed.nonce });
    eq(check(signed.header, { now: now + 1000 }), { ok: false, reason: "replayed_nonce" });
    eq(check(signCluster(base).header, { body: JSON.stringify({ generation: 4, db: KDB, pages: [0, 2] }) }), { ok: false, reason: "invalid_hmac" });
    const stale = signCluster({ secret, nodeId: "standby-macbook", method: "GET", pathWithQuery: `${SYNC}/manifest`, timestampMs: now - 120_000 });
    eq(check(stale.header, { method: "GET", pathWithQuery: `${SYNC}/manifest`, body: undefined }), { ok: false, reason: "timestamp_out_of_window" });
  });

  it("encrypts sync envelopes, wraps KEK material, and races LAN ahead of Tailscale via Happy Eyeballs", async () => {
    const [pK, sK, aK] = [genKeys(), genKeys(), genKeys()];
    const pt = Buffer.from(JSON.stringify({ secret: "fixture-api-key-12345" }), "utf8");
    const env = encEnv({
      plaintext: pt, hubId: "hub-123", epoch: 2, generation: 9, senderNodeId: "node-primary",
      targetNodeId: "node-standby", requestNonce: "nonce-abcdef0123456789", resourceId: "vault",
      recipientX25519PublicKey: sK.x25519PublicKey, senderEd25519PrivateDerB64: pK.ed25519PrivateDerB64,
    });
    const base = {
      envelope: env, expectedHubId: "hub-123", expectedMinEpoch: 2, expectedTargetNodeId: "node-standby",
      expectedRequestNonce: "nonce-abcdef0123456789", expectedResourceId: "vault",
      expectedSenderIdentityPublicKey: pK.ed25519PublicKey, recipientX25519PrivateDerB64: sK.x25519PrivateDerB64,
    };
    is(decEnv(base).equals(pt), true);
    const badCt = Buffer.from(env.ciphertext, "base64");
    badCt[0] = (badCt[0]! ^ 0xff) & 0xff;
    for (const patch of [
      { expectedSenderIdentityPublicKey: aK.ed25519PublicKey }, { expectedRequestNonce: "nonce-different-000000" },
      { expectedMinEpoch: 3 }, { envelope: { ...env, ciphertext: badCt.toString("base64") } },
    ]) thr(() => decEnv({ ...base, ...patch }));

    const kek = randomBytes(32);
    const sealed = encKek(pK, kek, "sync-key:/data/kulo");
    eq(decKek(sealed, kek, "sync-key:/data/kulo"), pK);
    thr(() => decKek(sealed, kek, "sync-key:/data/other"));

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
    eq([raced, aborted.includes("http://100.88.1.2:7788")], [{ url: "http://192.168.1.10:7788", value: "lan-ok" }, false]);
  });

  it("serializes StandbyReplicator.syncForHandover against concurrent triggerSync and pending reschedules", async () => {
    const c = await setupPair();
    const { svc, peer } = await c.startMock({ skipManifest: true });
    const gen = (await svc.flushNow()).generation;
    let active = 0;
    let maxConcurrent = 0;
    const origFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const isManifest = String(args[0]).includes("/api/cluster/sync/manifest");
      if (isManifest) {
        active += 1;
        maxConcurrent = Math.max(maxConcurrent, active);
      }
      try {
        if (isManifest) await new Promise((r) => setTimeout(r, 25));
        return await origFetch(...args);
      } finally {
        if (isManifest) active -= 1;
      }
    });
    try {
      const p1 = peer.triggerSync();
      const p2 = peer.triggerSync();
      const pHandover = peer.syncForHandover(gen);
      const [, , ho] = await Promise.all([p1, p2, pHandover]);
      eq([maxConcurrent, ho.generation], [1, gen]);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects non-integer/negative/unsafe epochs, finalGeneration, and non-numeric leaseMs in peer cluster prepare-promote and handover-accept", async () => {
    const syncSecret = "sync-secret-0123456789abcdef";
    const mkCtrl = () => {
      const cfg: DevicePeerConfig = {
        version: 1, deviceId: "sb-2", name: "Standby 2", hubUrl: "http://127.0.0.1:7788",
        hubId: "hub-alpha", envToken: "et", clientToken: "ct", rootDir: "/tmp",
        standby: { syncToken: syncSecret },
        cluster: {
          hubId: "hub-alpha", epoch: 5, primaryNodeId: "pri-1", preferredPrimaryNodeId: "sb-1",
          updatedAt: 1, hubs: [{ nodeId: "pri-1", name: "Pri", role: "primary", priority: 0, urls: ["http://127.0.0.1:7788"], online: true }],
        },
      };
      return createPeerClusterController({
        st: { cfg, hub: new URL(cfg.hubUrl), act: { origin: cfg.hubUrl }, closed: false, resumeUntil: 0, prom: false },
        ep: { handoverTarget: () => undefined } as never,
        roles: { canLeave: true } as never,
        standby: {
          isRevokedDevice: () => false,
          resolveClusterSyncSecret: () => syncSecret,
          resolveClusterClientSecret: () => undefined,
          canPromote: () => true,
          getIdentityPublicKey: () => undefined,
        } as never,
        nonceGuard: new ClusterNonceGuard(),
        observed: new Map(),
        probeMs: 5_000, offMs: 15_000, minFails: 2,
        isRegistered: () => true, isStandby: () => true, isOnline: () => true, canUpgrade: () => false,
        curSync: () => ({ state: "synced", syncedAt: 1, syncedGeneration: 1 }),
        switchPrimary: () => {}, switchRouteOrigin: () => {}, probeConnection: () => {},
      });
    };
    const send = async (ctrl: ReturnType<typeof mkCtrl>, url: string, nodeId: string, payload: Record<string, unknown>) => {
      const bodyStr = JSON.stringify(payload);
      const { header } = signCluster({ secret: syncSecret, nodeId, method: "POST", pathWithQuery: url, body: bodyStr });
      const req = Object.assign(Readable.from([Buffer.from(bodyStr)]), {
        method: "POST", url, headers: { "content-type": "application/json", [AUTH_HDR]: header },
      }) as unknown as http.IncomingMessage;
      let status = 0, out = "";
      const res = {
        writeHead: (code: number) => { status = code; return res; },
        end: (chunk?: string | Buffer) => { out = chunk ? String(chunk) : ""; return res; },
        once: () => res,
      } as unknown as http.ServerResponse;
      await ctrl.handleRemoteCluster(req, res);
      return { status, body: out ? JSON.parse(out) : null };
    };

    const ctrl = mkCtrl();
    for (const bad of [
      { hubId: "hub-alpha", nodeId: "sb-1", epoch: 7.5 },
      { hubId: "hub-alpha", nodeId: "sb-1", epoch: -1 },
      { hubId: "hub-alpha", nodeId: "sb-1", epoch: 0 },
      { hubId: "hub-alpha", nodeId: "sb-1", epoch: 1e308 },
      { hubId: "hub-alpha", nodeId: "sb-1", epoch: 6, leaseMs: "abc" },
      { hubId: "hub-alpha", nodeId: "sb-1", epoch: 6, leaseMs: -100 },
    ]) {
      eq((await send(ctrl, "/_kulo/cluster/prepare-promote", "sb-1", bad)).status, 400);
    }
    const ok = await send(ctrl, "/_kulo/cluster/prepare-promote", "sb-1", {
      hubId: "hub-alpha", nodeId: "sb-1", epoch: 6, isPreferredPrimary: true, leaseMs: 5_000,
    });
    eq([ok.status, ok.body?.granted, Number.isSafeInteger(ok.body?.expiresAt)], [200, true, true]);

    for (const badHo of [
      { hubId: "hub-alpha", targetEpoch: 5.5, finalGeneration: 1 },
      { hubId: "hub-alpha", targetEpoch: 6, finalGeneration: -1 },
      { hubId: "hub-alpha", targetEpoch: 6, finalGeneration: 1.5 },
      { hubId: "hub-alpha", targetEpoch: 1e308, finalGeneration: 1 },
    ]) {
      eq((await send(ctrl, "/_kulo/cluster/handover-accept", "pri-1", badHo)).status, 400);
    }
  });
});
