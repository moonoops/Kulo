import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
  UserEntry, type EntryRecord, type Extension, type GenerationHooks, type HookApi, type ToolExecutionApi,
  type ToolExecutionResult, type ToolHookCall, type ToolHooks, type ToolRegistration,
} from "@earendil-works/pi-durable";
import { CLUSTER_AUTH_HEADER, generateClusterNodeKeyMaterial, parseClusterAuthHeader, verifyAndDecryptClusterEnvelope } from "@kulo/env";
import {
  APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_MAX_BATCH_BYTES, AppleHealthActivateConflictSchema,
  AppleHealthActivateResponseSchema, AppleHealthBaselinesSchema, AppleHealthClearEpochConflictSchema, AppleHealthClearResponseSchema,
  AppleHealthExtConfigSchema, AppleHealthMetricCoverageItemSchema, AppleHealthProfileConflictSchema, AppleHealthProfileSchema,
  AppleHealthImportJobStatusSchema, AppleHealthOwnerConfigSchema, AppleHealthOwnerStatusSchema,
  AppleHealthSourceSyncStateSchema, AppleHealthSourceSyncStateV2Schema, AppleHealthSyncBatchResponseSchema,
  AppleHealthSyncBatchResponseV2Schema, AppleHealthSyncBatchV2Schema, MainCheckinListResponseSchema, MainCheckinSchema,
  type AppleHealthExtConfig, type AppleHealthOwnerConfig, type AppleHealthSourceSyncStateV2, type AppleHealthSyncBatch,
} from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPLE_HEALTH_SCHEMA_V1, initHealthSchemaV2 } from "../packages/hub/src/connectors/apple-health-schema.js";
import { AppleHealthService } from "../packages/hub/src/connectors/apple-health-service.js";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { validateSnapshotForStaging } from "../packages/hub/src/cluster-sync-extras.js";
import {
  CLUSTER_APNS_HEALTH_CAPABILITY, CLUSTER_BUILTIN_MEMORY_CAPABILITY, SUPPORTED_STANDBY_SYNC_CAPABILITIES,
} from "../packages/hub/src/cluster-sync-paths.js";
import {
  ClusterSyncService, StandbyReplicator, readReplicaState, type ClusterSyncServiceOptions,
} from "../packages/hub/src/cluster-sync.js";
import { extractEntryTextAndRole } from "../packages/hub/src/memory-flush-extract.js";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { startKuloHubServer } from "../packages/hub/src/server.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { CoordinatorEventEntry, KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { MemoryContextEntry, MemoryContextRevocationEntry } from "../packages/hub/src/builtin-memory-entries.js";
import { RecentWorkUpdateEntry } from "../packages/hub/src/recent-work.js";
import { classifyToolAction, finalizeToolActionMeta } from "../packages/hub/src/tool-step-summary.js";
import { createHealthToolsExtension } from "../packages/hub/src/tools-health.js";
import { createHealthWriteToolsExtension } from "../packages/hub/src/tools-health-write.js";
import { isToolSurfaceAllowed, resolveSettingsPreloadedTools, type ToolSurfaceRuntimeState } from "../packages/hub/src/tool-surface.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

describe("Apple Health encrypted standby replication", () => {
  let stateDir: string;
  let services: ClusterSyncService[];
  const primaryKeys = generateClusterNodeKeyMaterial();
  const standbyKeys = generateClusterNodeKeyMaterial();

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-health-replica-"));
    services = [];
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const service of services) await service.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function primary(overrides: Partial<ClusterSyncServiceOptions> = {}) {
    const service = new ClusterSyncService({
      stateDir,
      getHubId: () => "test-hub", getPrimaryNodeId: () => "primary", getClusterEpoch: () => 1,
      hasRemoteStandbys: () => true, getEffectiveIdentityDir: () => path.join(stateDir, "identity"),
      readVaultEntries: async () => [], getSenderKeys: () => primaryKeys,
      resolveStandbyPublicKey: () => standbyKeys.x25519PublicKey, notifySyncAvailable: () => {},
      ...overrides,
    });
    services.push(service);
    return service;
  }

  function healthDatabase() {
    const db = new DatabaseSync(path.join(stateDir, "health.sqlite"));
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE sync_meta(id INTEGER PRIMARY KEY, clear_epoch INTEGER, applied_clear_epoch INTEGER,
                             cleared_at INTEGER, schema_version INTEGER);
      INSERT INTO sync_meta VALUES(1, 2, 2, 123456, 1)`);
    return db;
  }

  async function readLegacyManifest(service: ClusterSyncService) {
    const envelope = await service.serveManifest("standby", "legacy-manifest");
    return verifyAndDecryptClusterEnvelope({
      envelope, expectedHubId: "test-hub", expectedMinEpoch: 1, expectedTargetNodeId: "standby",
      expectedRequestNonce: "legacy-manifest", expectedResourceId: "manifest",
      expectedSenderIdentityPublicKey: primaryKeys.ed25519PublicKey,
      recipientX25519PrivateDerB64: standbyKeys.x25519PrivateDerB64,
    });
  }

  it.each(["apns-config.json", "apns-devices.json"])("requires the new capability for %s alone", async (name) => {
    fs.writeFileSync(path.join(stateDir, name), "{}");
    fs.mkdirSync(path.join(stateDir, "cache", "health-import"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "cache", "apns-runtime-state.json"), "{}");
    const manifest = await primary().flushNow();
    expect(manifest.requiredCapabilities).toEqual([CLUSTER_APNS_HEALTH_CAPABILITY]);
    expect(manifest.files.map((f) => f.path)).toEqual(expect.arrayContaining([name]));
    expect(manifest.files.some((f) => f.path.includes("cache"))).toBe(false);
    expect(manifest.healthMeta).toBeUndefined();
    const oldCapabilities = new Set([CLUSTER_BUILTIN_MEMORY_CAPABILITY]);
    expect(() => validateSnapshotForStaging({ ...manifest, requiredCapabilities: [] }, oldCapabilities)).toThrow(/不支持同步能力/);
    expect(() => validateSnapshotForStaging({ ...manifest, sqlite: [{ name: "unrecognized.sqlite", sha256: "" }] })).toThrow(/数据库/);
  });

  it("leaves the last generation published on backup failure and retries via the baseline entry point", async () => {
    const notify = vi.fn();
    let failure: "absent" | "throws" | "missing-output" = "absent";
    const service = primary({
      notifySyncAvailable: notify,
      backupSqliteDb: async (name) => {
        if (name === "health.sqlite" && failure === "throws") throw new Error("backup I/O error");
        return name === "health.sqlite" && failure === "missing-output";
      },
    });
    const initial = await service.flushNow();
    expect(initial.requiredCapabilities).toBeUndefined();
    expect(JSON.parse((await readLegacyManifest(service)).toString("utf8")).generation).toBe(initial.generation);
    failure = "throws";
    await expect(service.flushNow()).rejects.toThrow("backup I/O error");
    failure = "missing-output";
    await expect(service.triggerBaseline()).rejects.toThrow();
    expect(service.currentGeneration).toBe(initial.generation);
    expect(notify).toHaveBeenCalledTimes(1);
    failure = "absent";
    expect((await service.triggerBaseline())?.generation).toBe(initial.generation + 1);
  });

  it("keeps import staging private even when the owner chooses an overlapping identity directory", async () => {
    const cache = path.join(stateDir, "cache");
    const job = path.join(cache, "health-import", "active");
    fs.mkdirSync(job, { recursive: true });
    fs.writeFileSync(path.join(job, "input.xml"), "<HealthData/>");
    const service = primary({ getEffectiveIdentityDir: () => cache });
    const snapshot = await service.flushNow();
    expect(snapshot.files.some(file => file.path.startsWith("identity/"))).toBe(false);
    expect(snapshot.requiredCapabilities).toBeUndefined();
  });

  it("aborts publication if the health epoch advances between the backup and manifest", async () => {
    healthDatabase().close();
    const service = primary({
      getHealthMeta: () => ({ clearTargetEpoch: 3, appliedClearEpoch: 3, clearedAt: 234567, schemaVersion: 1 }),
    });
    await expect(service.flushNow()).rejects.toThrow(/清除状态/);
    expect(service.currentGeneration).toBe(0);
  });

  it("checks peer capabilities before fetching pages and verifies the staged DB's clear state before commit", async () => {
    const db = healthDatabase();
    const service = primary(); // The Wave 1B server does not supply getHealthMeta.
    let manifest;
    try { manifest = await service.flushNow(); } finally { db.close(); }
    expect(manifest.healthMeta).toEqual({
      clearTargetEpoch: 2, appliedClearEpoch: 2, clearedAt: 123456, schemaVersion: 1, sha256: manifest.sqlite[0]?.sha256,
    });
    expect(manifest.requiredCapabilities).toEqual([CLUSTER_APNS_HEALTH_CAPABILITY]);
    const meta = manifest.healthMeta!;
    await expect(readLegacyManifest(service)).rejects.toThrow(/信封头校验失败/);
    expect(() => validateSnapshotForStaging({ ...manifest, healthMeta: { ...meta, sha256: "0".repeat(64) } })).toThrow(/摘要/);
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const { pathname, searchParams } = new URL(String(url));
      requests.push(pathname);
      const auth = parseClusterAuthHeader(new Headers(init?.headers).get(CLUSTER_AUTH_HEADER) ?? undefined)!;
      switch (pathname) {
        case "/api/cluster/sync/manifest": return Response.json(await service.serveManifest(auth.nodeId, auth.nonce));
        case "/api/cluster/sync/sqlite-pages":
          return Response.json(await service.serveSqlitePages(auth.nodeId, auth.nonce, JSON.parse(String(init?.body))));
        case "/api/cluster/sync/vault":
          return Response.json(await service.serveVault(auth.nodeId, auth.nonce, Number(searchParams.get("generation"))));
        case "/api/cluster/sync/file":
          return Response.json(await service.serveFile(auth.nodeId, auth.nonce, {
            generation: Number(searchParams.get("generation")), relPath: searchParams.get("path")!,
          }));
        default: throw new Error("Unexpected cluster request");
      }
    });
    const standbyDir = path.join(stateDir, "standby");
    const peer = new StandbyReplicator({
      dataDir: stateDir, hubStateDir: path.join(stateDir, "secondary"), standbyDir,
      hubId: "test-hub", nodeId: "standby", syncToken: "test-pair", getPrimaryUrl: () => "https://primary.invalid",
      getPrimaryNodeId: () => "primary", getClusterEpoch: () => 1,
      getPrimaryIdentityPublicKey: () => primaryKeys.ed25519PublicKey, getNodeKeys: async () => standbyKeys,
    });
    try {
      const oldPeer = vi.spyOn(SUPPORTED_STANDBY_SYNC_CAPABILITIES, "has").mockImplementation((cap) => cap === CLUSTER_BUILTIN_MEMORY_CAPABILITY);
      expect(await peer.triggerSync()).toBeNull();
      expect(peer.status.error).toMatch(/不支持同步能力/);
      expect(requests).toEqual(["/api/cluster/sync/manifest"]);
      expect(fs.existsSync(path.join(standbyDir, "staging"))).toBe(false);
      oldPeer.mockRestore();

      manifest.healthMeta = { ...meta, clearedAt: meta.clearedAt + 1 };
      expect(await peer.triggerSync()).toBeNull();
      expect(peer.status.error).toMatch(/清除状态/);
      expect(readReplicaState(peer.replicaDir)).toBeNull();
      manifest.healthMeta = meta;
      await peer.syncForHandover(manifest.generation);
      expect(readReplicaState(peer.replicaDir)?.healthMeta).toEqual(meta);
      const replica = new DatabaseSync(path.join(peer.replicaDir, "health.sqlite"), { readOnly: true });
      try { expect(replica.prepare("SELECT clear_epoch FROM sync_meta").get()?.clear_epoch).toBe(2); }
      finally { replica.close(); }

      // A later generation may come from an older primary after failover. Keep the verified clear floor.
      const sourcePath = path.join(stateDir, "health.sqlite");
      const older = [{ epoch: 1, cutoff: meta.clearedAt }, { epoch: 3, cutoff: meta.clearedAt - 1 }, undefined];
      for (const floor of older) {
        if (floor) {
          const source = new DatabaseSync(sourcePath);
          try {
            source.prepare("UPDATE sync_meta SET clear_epoch=?, applied_clear_epoch=?, cleared_at=?")
              .run(floor.epoch, floor.epoch, floor.cutoff);
          } finally { source.close(); }
        } else {
          fs.rmSync(sourcePath);
        }
        await service.flushNow();
        requests.length = 0;
        expect(await peer.triggerSync()).toBeNull();
        expect(peer.status.error).toMatch(/清除记录/);
        expect(requests).toEqual(["/api/cluster/sync/manifest"]);
        expect(readReplicaState(peer.replicaDir)?.healthMeta).toEqual(meta);
      }
    } finally { await peer.stop(); }
  });
});

const healthRoot = "/api/assistant/health";
const statusSchema = AppleHealthOwnerStatusSchema.extend({
  ext: AppleHealthExtConfigSchema.optional(), degraded: AppleHealthOwnerConfigSchema.shape.enabled.optional(),
  degradedReason: AppleHealthActivateConflictSchema.shape.message, syncing: AppleHealthOwnerConfigSchema.shape.enabled.optional(),
});

function pairedDevice(id: string, platform: "ios" | "watchos" | "android" | "desktop" | "ssh") {
  return {
    id, name: id, kind: platform === "ssh" ? "ssh" : "reverse-ws", rootDir: "", pairedAt: Date.now(),
    clientToken: randomUUID(), envToken: randomUUID(),
    info: { platform, hostname: id, arch: "arm64", release: "1", cpu: "", memoryBytes: 0, ips: [] },
    ...(["ios", "watchos", "android"].includes(platform) ? {
      mobile: { invitationId: randomUUID(), installationHash: "c".repeat(64) },
    } : {}),
  };
}

async function withHealthServer(run: (fixture: Awaited<ReturnType<typeof openHealthServer>>) => Promise<void>,
  prepare?: (stateDir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-health-http-"));
  try {
    const fixture = await openHealthServer(dir, prepare);
    try {
      await run(fixture);
    } finally {
      await fixture.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function openHealthServer(dir: string, prepare?: (stateDir: string) => void) {
  const peers = {
    first: pairedDevice("device-first", "ios"),
    second: pairedDevice("device-second", "ios"),
    watch: pairedDevice("device-watch", "watchos"),
    android: pairedDevice("device-android", "android"),
    desktop: pairedDevice("device-desktop", "desktop"),
    ssh: pairedDevice("device-ssh", "ssh"),
    revoked: pairedDevice("device-revoked", "ios"),
  };
  const stateDir = path.join(dir, "hub");
  fs.mkdirSync(stateDir, { mode: 0o700 });
  prepare?.(stateDir);
  fs.writeFileSync(path.join(stateDir, "devices.json"), JSON.stringify({
    version: 1, enabled: true, hubId: randomUUID(), devices: Object.values(peers), revokedIds: [peers.revoked.id],
  }), { mode: 0o600 });

  // Exercise the HTTP leg behind the connector. Only the out-of-process TLS listener is substituted.
  let connectorHeader: string | undefined;
  const connector = vi.spyOn(MobileConnector.prototype, "ensure").mockImplementation(async function(this: MobileConnector) {
    connectorHeader = this.token;
    return { hubId: "test", spkiSHA256: "c".repeat(64), candidates: [], tailscale: { mode: "unavailable", state: "", loginAvailable: false } };
  });
  const provider = fauxProvider({ provider: "health-test", models: [{ id: "health-model" }] });
  const models = createModels();
  models.setProvider(provider.provider);
  const hub = await openTestHub({ models, providerId: "health-test", config: {
    stateDir, identityDir: path.join(dir, "identity"), localEnvRoot: path.join(dir, "workspace"),
    model: { defaultProvider: "health-test", defaultModel: "health-model", thinkingLevel: "off" },
    host: "127.0.0.1", authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false, memory: { enabled: false },
  } });
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0 });
  async function request(pathname: string, options: {
    method?: string; token?: string | null; viaConnector?: boolean; body?: unknown; binary?: Uint8Array;
    headers?: Record<string, string>;
  } = {}) {
    const { method = "GET", token = HUB_TEST_ADMIN_TOKEN, viaConnector, body, binary } = options;
    if (viaConnector && !connectorHeader) throw new Error("Test connector did not start");
    const response = await fetch(new URL(pathname, server.url), {
      method, headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(viaConnector ? { "x-kulo-connector": connectorHeader!, "x-forwarded-proto": "https" } : {}),
        ...(binary ? { "content-type": "application/octet-stream" } : body !== undefined ? { "content-type": "application/json" } : {}),
        ...options.headers,
      },
      body: binary ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    return { status: response.status, body: await response.json() };
  }
  return {
    hub, peers, request, provider,
    close: async () => {
      try { await server.close(); } finally {
        try { await hub.close(); } finally { connector.mockRestore(); }
      }
    },
  };
}

function stepBatch(sum: number, name: string): AppleHealthSyncBatch {
  const now = Date.now();
  return {
    batchId: randomUUID(), contentHash: randomUUID(), sourceKind: "ios", syncedAt: now,
    clearEpoch: 0, deviceName: name, enabledCategories: ["activity"], timezone: "UTC",
    dailyMetrics: [{
      localDate: new Date(now).toISOString().slice(0, 10), metric: "steps", category: "activity", unit: "count",
      sum, sampleCount: 1, timezone: "UTC", computedAt: now,
    }],
  };
}

describe("Apple Health HTTP authorities", () => {
  it("gates every owner and source endpoint before reading data or accepting changes", async () => {
    await withHealthServer(async ({ peers, request }) => {
      const ownerRoutes = [
        ["GET", "config"], ["PUT", "config"], ["GET", "status"], ["POST", "clear"], ["POST", "import"],
        ["GET", "import/missing"], ["DELETE", "sources/missing"], ["GET", "summary"], ["GET", "trends"],
        ["GET", "sleep"], ["GET", "workouts"], ["GET", "config/ext"], ["PUT", "config/ext"],
        ...["coverage", "sleep-stages", "workout-detail", "timeseries", "cardio-events", "activity-summaries",
          "baselines", "digest"].map(route => ["GET", route]),
      ];
      for (const [method, suffix] of ownerRoutes) {
        const endpoint = `${healthRoot}/${suffix}`;
        for (const [device, viaConnector] of [[peers.first, true], [peers.watch, true], [peers.android, true], [peers.ssh, false]] as const) {
          expect((await request(endpoint, { method, token: device.clientToken, viaConnector })).status, suffix).toBe(403);
        }
        expect((await request(endpoint + `?token=${HUB_TEST_ADMIN_TOKEN}`, { method, token: null })).status, suffix).toBe(403);
        expect((await request(endpoint + "?token=", { method })).status, suffix).toBe(403);
      }
      for (const token of [HUB_TEST_ADMIN_TOKEN, peers.desktop.clientToken]) {
        for (const suffix of ["config", "status", "summary", "trends", "sleep", "workouts"]) {
          expect((await request(`${healthRoot}/${suffix}`, { token })).status, suffix).toBe(200);
        }
        expect((await request(healthRoot + "/config", { method: "PUT", body: { enabled: true }, token })).status).toBe(200);
      }
      expect((await request(healthRoot + "/config", {
        method: "PUT", headers: { origin: "https://unrelated.invalid" }, body: { aiAccessEnabled: true },
      })).status).toBe(403);
      for (const suffix of ["trends?metric=unknown", "summary?days=366", "sleep?date=2026-02-30", "workouts?limit=0"]) {
        expect((await request(healthRoot + "/" + suffix)).status, suffix).toBe(400);
      }
      expect((await request(healthRoot + "/import", {
        method: "POST", token: peers.desktop.clientToken, body: { filePath: "/unavailable" },
      })).status).toBe(403);

      for (const [method, suffix] of [["GET", "sync-state"], ["POST", "ingest"], ["POST", "source/activate"], ["DELETE", "self"]]) {
        const endpoint = `${healthRoot}/${suffix}`;
        expect((await request(endpoint, { method, token: null })).status).toBe(401);
        expect((await request(endpoint, { method, token: peers.revoked.clientToken, viaConnector: true })).status).toBe(401);
        // The mobile connector authenticates only paired client bearers, including on health routes.
        expect((await request(endpoint, { method, token: HUB_TEST_ADMIN_TOKEN, viaConnector: true })).status, suffix).toBe(401);
        for (const token of [peers.watch.clientToken, peers.android.clientToken, peers.ssh.clientToken, peers.desktop.clientToken]) {
          expect((await request(endpoint, { method, token, viaConnector: true })).status, suffix).toBe(403);
        }
        expect((await request(endpoint, { method, token: peers.first.clientToken })).status).toBe(403);
        expect((await request(endpoint + `?token=${peers.first.clientToken}`, { method, token: null, viaConnector: true })).status)
          .toBe(method === "GET" ? 401 : 403);
        expect((await request(endpoint + "?token=", { method, token: peers.first.clientToken, viaConnector: true })).status).toBe(403);
      }
      for (const [method, suffix] of [["GET", "profile"], ["PUT", "profile"], ["POST", "profile/rollback"],
        ["GET", "checkins"], ["PATCH", "checkins/missing"], ["DELETE", "checkins/missing"]]) {
        const endpoint = healthRoot + "/" + suffix + "?v=2";
        expect((await request(endpoint, { method, token: null })).status).toBe(401);
        expect((await request(endpoint, { method, token: peers.first.clientToken })).status).toBe(403);
        for (const peer of [peers.watch, peers.android, peers.ssh]) {
          expect((await request(endpoint, { method, token: peer.clientToken, viaConnector: true })).status).toBe(403);
        }
        expect((await request(endpoint, { method, token: peers.revoked.clientToken, viaConnector: true })).status).toBe(401);
      }
    });
  });

  it("allows paired desktop peers over the verified TLS connector to manage owner, profile, check-in, and training routes", async () => {
    await withHealthServer(async ({ peers, request }) => {
      const desktopViaConnector = { token: peers.desktop.clientToken, viaConnector: true };

      for (const suffix of ["status", "config/ext", "coverage", "summary", "checkins", "profile", "training/sessions?v=2", "training-sources/xunji?v=2"]) {
        expect((await request(`${healthRoot}/${suffix}`, desktopViaConnector)).status, suffix).toBe(200);
      }

      const updated = await request(healthRoot + "/profile", {
        ...desktopViaConnector, method: "PUT", body: { expectedSubjectiveVersion: 0, trainingSplit: "Upper / Lower" },
      });
      expect(updated.status).toBe(200);
      expect(AppleHealthProfileSchema.parse(updated.body)).toMatchObject({
        subjectiveVersion: 1, updatedBy: "owner_web", subjective: { trainingSplit: "Upper / Lower" },
      });

      const rolledBack = await request(healthRoot + "/profile/rollback", {
        ...desktopViaConnector, method: "POST", body: { expectedSubjectiveVersion: 1, targetVersion: 0 },
      });
      expect(rolledBack.status).toBe(200);
      expect(AppleHealthProfileSchema.parse(rolledBack.body)).toMatchObject({
        subjectiveVersion: 2, updatedBy: "owner_web",
      });

      // Desktop peers over the connector must still fail closed on cross-origin, untrusted proxy headers, query tokens, and local host imports.
      expect((await request(healthRoot + "/profile", {
        ...desktopViaConnector, method: "PUT", headers: { origin: "https://unrelated.invalid" },
        body: { expectedSubjectiveVersion: 2, trainingSplit: "Blocked" },
      })).status).toBe(403);
      expect((await request(healthRoot + "/checkins", {
        ...desktopViaConnector, headers: { "x-real-ip": "203.0.113.10" },
      })).status).toBe(403);
      expect((await request(healthRoot + "/checkins?token=", desktopViaConnector)).status).toBe(403);
      expect((await request(healthRoot + "/import", {
        ...desktopViaConnector, method: "POST", body: { filePath: "/unavailable" },
      })).status).toBe(403);
    });
  });

  it("uses the authenticated source for reads, writes and self-removal and preserves clear conflicts on the wire", async () => {
    await withHealthServer(async ({ peers, request }) => {
      const phone = { token: peers.first.clientToken, viaConnector: true };
      const ipad = { token: peers.second.clientToken, viaConnector: true };
      const get = (suffix: string) => request(healthRoot + "/" + suffix);
      const config = AppleHealthOwnerConfigSchema.parse((await get("config")).body);
      expect(config).toMatchObject({ enabled: false, aiAccessEnabled: false });
      const first = stepBatch(851392, "private health source A");
      expect(await request(healthRoot + "/ingest", { ...phone, method: "POST", body: first })).toMatchObject({
        status: 409, body: { error: "health_source_disabled" },
      });
      expect((await request(healthRoot + "/config", { method: "PUT", body: { enabled: true } })).status).toBe(200);
      const endpoint = healthRoot + "/ingest";
      const ingest = await request(endpoint, { ...phone, method: "POST", body: { ...first, sourceDeviceId: peers.second.id } });
      expect(ingest.status).toBe(200);
      expect(AppleHealthSyncBatchResponseSchema.parse(ingest.body)).toMatchObject({ duplicateBatch: false, accepted: { dailyMetrics: 1 } });
      expect(AppleHealthSyncBatchResponseSchema.parse((await request(endpoint, {
        ...phone, method: "POST", body: first,
      })).body).duplicateBatch).toBe(true);
      const otherState = AppleHealthSourceSyncStateSchema.parse((await request(healthRoot + "/sync-state", ipad)).body);
      expect(otherState.sourceDeviceId).toBe(peers.second.id);
      expect(otherState.lastSyncedAt).toBeUndefined();
      expect(AppleHealthSourceSyncStateSchema.parse((await request(healthRoot + "/sync-state", phone)).body).lastSyncedAt).toBeDefined();
      const other = { ...stepBatch(47188, "private health source B"), sourceKind: "ipados" };
      expect((await request(endpoint, { ...ipad, method: "POST", body: other })).status).toBe(200);
      expect((await get("status")).body.sources).toHaveLength(2);
      expect((await request(healthRoot + "/self?sourceDeviceId=" + peers.second.id, { ...phone, method: "DELETE" })).status).toBe(200);
      const remaining = statusSchema.parse((await get("status")).body);
      expect(remaining.sources.map((source) => source.sourceDeviceId)).toEqual([peers.second.id]);
      expect(remaining.totalDays).toBe(1);

      expect((await request(endpoint, { ...ipad, method: "POST", body: { ...other, extra: 1 } })).status).toBe(400);
      expect((await request(endpoint, {
        ...ipad, method: "POST", body: { ...other, platformVersion: "x".repeat(APPLE_HEALTH_MAX_BATCH_BYTES) },
      })).status).toBe(413);
      expect((await request(healthRoot + "/config", { method: "PUT", body: { retentionDays: 300 } })).status).toBe(400);
      expect((await request(healthRoot + "/clear", { method: "POST", body: { confirm: false } })).status).toBe(400);

      const cleared = AppleHealthClearResponseSchema.parse((await request(healthRoot + "/clear", {
        method: "POST", body: { confirm: true, expectedClearEpoch: 0 },
      })).body);
      const stale = await request(endpoint, { ...ipad, method: "POST", body: other });
      expect(stale.status).toBe(409);
      expect(AppleHealthClearEpochConflictSchema.parse(stale.body)).toMatchObject({
        currentClearEpoch: cleared.clearEpoch, clearedAt: cleared.clearedAt,
      });
      const staleClear = await request(healthRoot + "/clear", { method: "POST", body: { confirm: true, expectedClearEpoch: 0 } });
      expect(staleClear.status).toBe(409);
      expect(AppleHealthClearEpochConflictSchema.parse(staleClear.body).currentClearEpoch).toBe(cleared.clearEpoch);
      expect(statusSchema.parse((await get("status")).body).sources).toEqual([]);
    });
  });

  it("accepts owner uploads and host-local files, polls jobs and removes the import source", async () => {
    await withHealthServer(async ({ hub, request }) => {
      expect((await request(healthRoot + "/import/missing")).status).toBe(404);
      await request(healthRoot + "/config", { method: "PUT", body: { enabled: true, retentionDays: 0 } });
      const xml = '<HealthData><Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" unit="count" value="1" startDate="2026-01-03 10:00:00 +0000" endDate="2026-01-03 10:00:05 +0000"/></HealthData>';
      const accepted = await request(healthRoot + "/import", {
        method: "POST", binary: Buffer.from(xml), headers: { "x-health-import-filename": encodeURIComponent("导出.xml") },
      });
      async function waitForImport(response: typeof accepted) {
        expect(response.status).toBe(202);
        const jobId = AppleHealthImportJobStatusSchema.parse(response.body).jobId;
        await vi.waitFor(async () => {
          const polled = await request(healthRoot + "/import/" + jobId);
          expect(AppleHealthImportJobStatusSchema.parse(polled.body).status).toBe("succeeded");
        }, { timeout: 10_000 });
      }
      await waitForImport(accepted);
      const filePath = path.join(path.dirname(hub.config.stateDir), "export.xml");
      fs.writeFileSync(filePath, xml, { mode: 0o600 });
      await waitForImport(await request(healthRoot + "/import", { method: "POST", body: { filePath } }));
      expect((await request(healthRoot + "/import", {
        method: "POST", body: { filePath: path.join(hub.config.stateDir, "devices.json") },
      })).status).toBe(400);
      const status = statusSchema.parse((await request(healthRoot + "/status")).body);
      expect(status.sources).toHaveLength(1);
      expect((await request(healthRoot + "/sources/" + encodeURIComponent(status.sources[0]!.sourceDeviceId), { method: "DELETE" })).status).toBe(200);
      expect((await request(healthRoot + "/status")).body.totalDays).toBe(0);
    });
  });
});

type HealthFixture = Awaited<ReturnType<typeof openHealthServer>>;

function iosClient({ request, peers }: HealthFixture, peer = peers.first) {
  const mobile = { token: peer.clientToken, viaConnector: true };
  return {
    get: (route: string, headers?: Record<string, string>) => request(healthRoot + route, { ...mobile, headers }),
    put: (route: string, body: unknown) => request(healthRoot + route, { ...mobile, method: "PUT", body }),
    post: (route: string, body: unknown) => request(healthRoot + route, { ...mobile, method: "POST", body }),
    state: async () => AppleHealthSourceSyncStateV2Schema.parse((await request(healthRoot + "/sync-state?v=2", mobile)).body),
  };
}

function activation(state: AppleHealthSourceSyncStateV2) {
  return { protocolVersion: 2 as const, activationNonce: state.activationNonce!, consentRevision: state.consentRevision,
    clearEpoch: state.clearEpoch, idempotencyKey: randomUUID(), deviceName: "Test phone", deviceModel: "iPhone",
    enableAiByDefault: true, timezone: "UTC" };
}

describe("Apple Health v2 consent and profile contracts", () => {
  it("negotiates v2, binds nonces to the device and consent, and replays exact activation receipts", async () => {
    const clock = vi.spyOn(Date, "now");
    await withHealthServer(async f => {
      const phone = iosClient(f), other = iosClient(f, f.peers.second);
      expect(AppleHealthSourceSyncStateSchema.parse((await phone.get("/sync-state")).body)).toMatchObject({ enabled: false });
      const beforeProbe = Date.now(), state = await phone.state();
      expect(state).toMatchObject({ protocolVersion: 2, sourceState: "never_configured", aiAccessSetBy: "unset",
        consentRevision: 0, activationNonce: expect.any(String), activationNonceExpiresAt: expect.any(Number) });
      expect(state.activationNonceExpiresAt!).toBeGreaterThanOrEqual(beforeProbe + 120_000);
      expect(state.activationNonceExpiresAt!).toBeLessThanOrEqual(Date.now() + 120_000);
      const byHeader = AppleHealthSourceSyncStateV2Schema.parse((await phone.get("/sync-state", { "X-Kulo-Health-Protocol": "2" })).body);
      expect(byHeader.activationNonce).toBeTruthy();
      expect(byHeader.activationNonce).not.toBe(state.activationNonce);
      const body = activation(state);
      for (const deviceModel of ["iPad Pro", "Apple Watch"]) {
        expect(await phone.post("/source/activate", { ...body, deviceModel })).toMatchObject({
          status: 403, body: { error: "health_iphone_source_required" },
        });
      }
      expect(await other.post("/source/activate", body)).toMatchObject({ status: 409, body: { error: "nonce_invalid" } });
      const first = await phone.post("/source/activate", body);
      expect(first.status).toBe(200);
      expect(AppleHealthActivateResponseSchema.parse(first.body)).toMatchObject({
        alreadyActive: false, consentRevision: 1, aiAccessSetBy: "phone_activate", sourceState: "receiving",
      });
      expect(await phone.post("/source/activate", body)).toEqual(first);
      expect(await phone.post("/source/activate", { ...body, timezone: "Asia/Tokyo" })).toMatchObject({
        status: 409, body: { error: "idempotency_payload_mismatch" },
      });
      const stale = await phone.post("/source/activate", activation(byHeader));
      expect(stale.status).toBe(409);
      expect(AppleHealthActivateConflictSchema.parse(stale.body)).toMatchObject({ error: "stale_consent_revision", consentRevision: 1 });
      expect(AppleHealthOwnerConfigSchema.parse((await f.request(healthRoot + "/config")).body).aiAccessEnabled).toBe(true);
      const active = activation(await phone.state());
      expect(await phone.post("/source/activate", active)).toMatchObject({ status: 200, body: { alreadyActive: true, consentRevision: 1 } });
      expect(await phone.post("/source/activate", { ...active, idempotencyKey: randomUUID() })).toMatchObject({
        status: 409, body: { error: "nonce_invalid" },
      });
      const expiring = await phone.state();
      clock.mockReturnValue(expiring.activationNonceExpiresAt! + 1);
      expect(await phone.post("/source/activate", activation(expiring))).toMatchObject({ status: 409, body: { error: "nonce_invalid" } });
      await f.request(healthRoot + "/config", { method: "PUT", body: { enabled: false } });
      const paused = await phone.state();
      expect(paused).toMatchObject({ sourceState: "owner_paused", consentRevision: 2 });
      expect(paused.activationNonce).toBeUndefined();
      expect(await phone.post("/source/activate", activation(expiring))).toMatchObject({ status: 409,
        body: { error: "health_source_paused_by_owner", sourceState: "owner_paused", consentRevision: 2 } });
    }).finally(() => clock.mockRestore());
  });

  it("restores owner consent after a failed source commit and after restart at the same interruption point", async () => {
    await withHealthServer(async f => {
      const phone = iosClient(f), health = f.hub.appleHealth;
      const original = activation(await phone.state());
      const interruptedDir = path.join(path.dirname(f.hub.config.stateDir), "interrupted-hub");
      fs.mkdirSync(interruptedDir);
      let interrupted: { config: AppleHealthOwnerConfig; ext: AppleHealthExtConfig } | undefined;
      const fail = vi.spyOn(health.store, "executeIdempotentWrite").mockImplementationOnce(async () => {
        // Snapshot both durable resources after consent was saved but before the source or final receipt committed.
        const doc = await f.hub.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT);
        interrupted = { config: AppleHealthOwnerConfigSchema.parse(doc?.appleHealth), ext: AppleHealthExtConfigSchema.parse(doc?.appleHealthExt) };
        await health.store.backupTo(path.join(interruptedDir, "health.sqlite"));
        throw new Error("test final write failure");
      });
      try {
        expect((await phone.post("/source/activate", original)).status).toBeGreaterThanOrEqual(500);
      } finally { fail.mockRestore(); }
      const persisted = await f.hub.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT);
      expect(persisted?.appleHealth).toMatchObject({ enabled: false, aiAccessEnabled: false });
      expect(persisted?.appleHealthExt).toMatchObject({ sourceState: "never_configured", consentRevision: 0 });
      expect(health.getStatus().sources).toEqual([]);
      expect(health.store.withReadDb(db => db?.prepare("SELECT COUNT(*) AS n FROM health_write_receipts").get()?.n)).toBe(0);
      expect(await phone.post("/source/activate", activation(await phone.state()))).toMatchObject({ status: 200, body: { alreadyActive: false } });
      expect(interrupted).toMatchObject({ config: { enabled: true }, ext: { sourceState: "receiving" } });
      const saveConfigs = vi.fn(async () => {});
      const restarted = new AppleHealthService({ stateDir: interruptedDir, identityDir: interruptedDir,
        canWrite: () => true, saveConfig: async () => {}, saveConfigs });
      try {
        await restarted.start(interrupted!.config, interrupted!.ext);
        expect(saveConfigs).toHaveBeenCalledWith(expect.objectContaining({ enabled: false, aiAccessEnabled: false }),
          expect.objectContaining({ sourceState: "never_configured", consentRevision: 0 }));
        expect(restarted.getStatus()).toMatchObject({ config: { enabled: false }, ext: { consentRevision: 0 }, sources: [] });
        const challenge = activation(restarted.getSyncStateV2(f.peers.first.id));
        const receipt = await restarted.activateSource(f.peers.first.id, challenge);
        expect(receipt).toMatchObject({ ok: true, alreadyActive: false, consentRevision: 1 });
        expect(await restarted.activateSource(f.peers.first.id, challenge)).toEqual(receipt);
      } finally { await restarted.close(); }
    });
  });

  it("preserves owner AI choices, frozen Web categories and consent revisions across both config endpoints", async () => {
    await withHealthServer(async f => {
      const phone = iosClient(f);
      const put = (route: string, body: unknown) => f.request(healthRoot + route, { method: "PUT", body });
      const ext = async () => AppleHealthExtConfigSchema.parse((await f.request(healthRoot + "/config/ext")).body);
      expect(await ext()).toMatchObject({ extAllowedCategories: ["lifestyle"], consentRevision: 0 });
      await put("/config", { aiAccessEnabled: false, allowedCategories: APPLE_HEALTH_CATEGORIES });
      expect(await ext()).toMatchObject({ extAllowedCategories: ["lifestyle"], aiAccessSetBy: "owner", consentRevision: 1 });
      expect(await phone.post("/source/activate", activation(await phone.state()))).toMatchObject({ status: 200,
        body: { aiAccessSetBy: "owner", consentRevision: 2 } });
      expect((await f.request(healthRoot + "/config")).body.aiAccessEnabled).toBe(false);
      await put("/config", { enabled: false });
      expect((await put("/config/ext", { sourceState: "owner_paused", extAllowedCategories: ["lifestyle", "lifestyle"] })).body)
        .toMatchObject({ sourceState: "owner_paused", extAllowedCategories: ["lifestyle"], consentRevision: 3 });
      const resumed = await put("/config/ext", { sourceState: "receiving" });
      expect(resumed).toMatchObject({ status: 200, body: { sourceState: "receiving", consentRevision: 4 } });
      expect(AppleHealthOwnerConfigSchema.parse((await f.request(healthRoot + "/config")).body)).toMatchObject({ enabled: true, aiAccessEnabled: false });
      await put("/config/ext", { aiAccessSetBy: "unset", consentRevision: 0 });
      expect(await ext()).toMatchObject({ aiAccessSetBy: "owner", consentRevision: 4 });
    });
  });

  it("treats an existing disabled v1 source as an owner pause and keeps AI disabled after resuming", async () => {
    await withHealthServer(async f => {
      const phone = iosClient(f);
      expect(await phone.state()).toMatchObject({ enabled: false, sourceState: "owner_paused", consentRevision: 0, aiAccessSetBy: "owner" });
      expect((await phone.state()).activationNonce).toBeUndefined();
      await f.request(healthRoot + "/config", { method: "PUT", body: { enabled: true } });
      expect(await phone.post("/source/activate", activation(await phone.state()))).toMatchObject({
        status: 200, body: { alreadyActive: true, aiAccessSetBy: "owner" },
      });
      expect((await f.request(healthRoot + "/config")).body.aiAccessEnabled).toBe(false);
      expect((await f.hub.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT))?.appleHealthExt).toMatchObject({ aiAccessSetBy: "owner" });
    }, dir => {
      const db = new DatabaseSync(path.join(dir, "health.sqlite"));
      try {
        db.exec(APPLE_HEALTH_SCHEMA_V1);
        db.prepare("INSERT INTO health_sources VALUES (?, ?, 'ios', NULL, 'UTC', '[]', ?)").run("device-first", "Legacy iPhone", Date.now());
      } finally { db.close(); }
    });
  });

  it("rechecks the paired principal immediately before an activation commit", async () => {
    await withHealthServer(async f => {
      const phone = iosClient(f);
      const auth = vi.spyOn(DeviceInterconnectionManager.prototype, "authenticateClient");
      const original = f.hub.appleHealth.activateSource.bind(f.hub.appleHealth);
      const challenge = activation(await phone.state());
      const manager = auth.mock.contexts[0]!;
      let checks = 0;
      const intercepted = vi.spyOn(f.hub.appleHealth, "activateSource").mockImplementation((id, body, check) =>
        original(id, body, () => {
          if (++checks === 2) manager.remove(id);
          check!();
        }));
      try {
        expect(await phone.post("/source/activate", challenge)).toMatchObject({ status: 403, body: { error: "health_pairing_revoked" } });
        expect(checks).toBe(2);
        expect((await f.request(healthRoot + "/config")).body.enabled).toBe(false);
        expect(statusSchema.parse((await f.request(healthRoot + "/status")).body).sources).toEqual([]);
      } finally { auth.mockRestore(); intercepted.mockRestore(); }
    });
  });

  it("preserves strict batch response negotiation and projects all owner read endpoints from collected records", async () => {
    await withHealthServer(async f => {
      const phone = iosClient(f);
      const fixture = fs.readFileSync(new URL("../packages/protocol/fixtures/v2-ingest-batch.json", import.meta.url), "utf8");
      const batch = AppleHealthSyncBatchV2Schema.parse(JSON.parse(fixture));
      const time = vi.spyOn(Date, "now").mockReturnValue(batch.syncedAt);
      try {
        await f.request(healthRoot + "/config", { method: "PUT", body: { enabled: true } });
        const accepted = await phone.post("/ingest", { ...batch, sourceDeviceId: f.peers.second.id });
        expect(accepted.status).toBe(200);
        expect(AppleHealthSyncBatchResponseV2Schema.parse(accepted.body).accepted).toMatchObject({
          timeseriesSamples: 2, workoutHrSeries: 1, activitySummaries: 1, characteristicsUpdated: true,
        });
        const { protocolVersion, ...body } = batch;
        expect(AppleHealthSyncBatchResponseV2Schema.parse((await phone.post("/ingest?v=2", body)).body).duplicateBatch).toBe(true);
        expect((await phone.post("/ingest?v=2", { ...body, protocolVersion: 3 })).status).toBe(400);
        expect((await phone.post("/ingest", body)).status).toBe(400);
        const date = batch.activitySummaries![0]!.localDate, id = batch.workouts![0]!.hkUuid;
        const get = async (route: string) => {
          const reply = await f.request(healthRoot + route);
          expect(reply.status, route).toBe(200);
          return reply.body;
        };
        const prefix = "?date=" + date;
        const coverage = await get("/coverage" + prefix + "&sourceDeviceId=" + f.peers.first.id);
        expect(coverage.sourceDeviceId).toBe(f.peers.first.id);
        expect(AppleHealthMetricCoverageItemSchema.array().parse(coverage.items))
          .toEqual(expect.arrayContaining([expect.objectContaining({ metric: "state_of_mind_valence", status: "ok" })]));
        expect((await get("/sleep-stages" + prefix)).segments[0]).toMatchObject({ stage: "asleep_core" });
        for (const flag of ["includeSegments", "include_segments"]) expect((await get("/sleep" + prefix + "&" + flag + "=true")).sleepSegments).toHaveLength(1);
        for (const name of ["workoutId", "id"]) expect((await get("/workout-detail?" + name + "=" + id)).hrSeries).toHaveLength(3);
        expect((await get("/timeseries" + prefix + "&days=1&maxPoints=10&metric=hr_5m&sourceDeviceId=" + f.peers.first.id)).points).toHaveLength(1);
        expect((await get("/cardio-events" + prefix)).events).toHaveLength(1);
        expect((await get("/activity-summaries" + prefix)).summaries[0]).toMatchObject({ activeEnergyKcal: 420 });
        const baselines = AppleHealthBaselinesSchema.parse(await get("/baselines?days=1&metrics=wrist_temp,rhr&asOfDate=" + date));
        expect(baselines.asOfDate).toBe(date);
        expect(baselines.entries.map(entry => entry.metric)).toContain("wrist_temp");
        expect(await get("/digest" + prefix)).toMatchObject({ date, today: { vitals: { wristTempC: 33.9 } } });
        expect((await get("/baselines?days=366&asOfDate=" + date)).asOfDate).toBe(date);
        for (const route of ["/baselines?metrics=unknown", "/baselines?days=-1", "/baselines?asOfDate=0000-01-01&days=2",
          "/digest?date=2025-02-30"]) {
          expect((await f.request(healthRoot + route)).status).toBe(400);
        }
      } finally { time.mockRestore(); }
    });
  });

  it("serves the same strict profile and conflicts to owner and paired iOS, including revision expiry", async () => {
    await withHealthServer(async f => {
      const phone = iosClient(f);
      const ownerPut = (body: unknown) => f.request(healthRoot + "/profile", { method: "PUT", body });
      const ownerRollback = (body: unknown) => f.request(healthRoot + "/profile/rollback", { method: "POST", body });
      expect(AppleHealthProfileSchema.parse((await phone.get("/profile?v=2")).body).subjectiveVersion).toBe(0);
      const mobileUpdate = { protocolVersion: 2, expectedSubjectiveVersion: 0, trainingSplit: "A/B" };
      expect((await phone.put("/profile?v=2", { ...mobileUpdate, unknown: true })).status).toBe(400);
      expect((await phone.put("/profile?v=2", { ...mobileUpdate, protocolVersion: 3 })).status).toBe(400);
      expect(AppleHealthProfileSchema.parse((await phone.put("/profile?v=2", mobileUpdate)).body)).toMatchObject({
        subjectiveVersion: 1, updatedBy: "owner_ios", subjective: { trainingSplit: "A/B" },
      });
      const stale = await ownerPut({ expectedSubjectiveVersion: 0, trainingSplit: "C" });
      expect(stale.status).toBe(409);
      expect(AppleHealthProfileConflictSchema.parse(stale.body)).toMatchObject({ currentSubjectiveVersion: 1, profile: { subjectiveVersion: 1 } });
      expect(AppleHealthProfileSchema.parse((await ownerPut({ expectedSubjectiveVersion: 1, dietNotes: "X" })).body).updatedBy).toBe("owner_web");
      expect(AppleHealthProfileSchema.parse((await phone.post("/profile/rollback?v=2", {
        protocolVersion: 2, targetVersion: 1, expectedSubjectiveVersion: 2,
      })).body)).toMatchObject({ subjectiveVersion: 3, updatedBy: "owner_ios" });
      expect(AppleHealthProfileSchema.parse((await ownerRollback({ targetVersion: 1, expectedSubjectiveVersion: 3 })).body))
        .toMatchObject({ subjectiveVersion: 4, updatedBy: "owner_web" });
      expect((await phone.get("/profile?includeRevisions=false")).body.revisions).toBeUndefined();
      const revisions = (await phone.get("/profile?includeRevisionSnapshots=true&revisionLimit=1")).body.revisions;
      expect(revisions).toHaveLength(1);
      expect(revisions[0].subjective.trainingSplit).toBe("A/B");
      for (let v = 4; v < 21; v++) await f.hub.appleHealth.updateProfile({ expectedSubjectiveVersion: v, trainingSplit: "Week " + v });
      expect(await phone.post("/profile/rollback?v=2", { targetVersion: 1, expectedSubjectiveVersion: 21 })).toMatchObject({
        status: 404, body: { error: "revision_expired", targetVersion: 1 },
      });
    });
  });

  it("exposes only health-domain check-ins and rejects enabling one with an expired binding", async () => {
    await withHealthServer(async f => {
      const phone = iosClient(f);
      const create = (domain: "health" | "general") => f.hub.mainCheckins.create({
        domain, title: "Review", instruction: "Review.", topicId: "root", boundConversationId: Number(f.hub.rootConversation.id),
        schedule: { kind: "interval", everySeconds: 3600 }, enabled: false,
      });
      const health = await create("health"), general = await create("general");
      const item = (id: string) => healthRoot + "/checkins/" + id;
      const mobile = { token: f.peers.first.clientToken, viaConnector: true };
      expect(MainCheckinListResponseSchema.parse((await phone.get("/checkins")).body).checkins.map(c => c.id)).toEqual([health.id]);
      expect(MainCheckinSchema.parse((await f.request(item(health.id), { method: "PATCH", body: { enabled: true } })).body).enabled).toBe(true);
      expect(MainCheckinSchema.parse((await f.request(item(health.id), { method: "PATCH", ...mobile, body: { enabled: false } })).body))
        .toMatchObject({ enabled: false, pausedReason: "owner_paused" });
      for (const id of [general.id, "missing"]) {
        for (const method of ["PATCH", "DELETE"]) expect(await f.request(item(id), { method, ...mobile })).toMatchObject({
          status: 404, body: { error: "checkin_not_found" },
        });
      }
      await f.hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).topics!.root!.archived = true; }, BACKGROUND_CONTEXT);
      expect(await f.request(item(health.id), { method: "PATCH", ...mobile, body: { enabled: true } })).toMatchObject({
        status: 409, body: { error: "checkin_binding_invalid" },
      });
      expect(await f.request(item(health.id), { method: "DELETE", ...mobile })).toEqual({ status: 200, body: { ok: true } });
      expect((await f.request(healthRoot + "/checkins")).body).toEqual({ checkins: [] });
      expect(await f.hub.mainCheckins.get(general.id)).toMatchObject({ domain: "general" });
    });
  });

  it("boots the Hub with a future health schema and returns a recoverable status without serving private records", async () => {
    await withHealthServer(async f => {
      const status = await f.request(healthRoot + "/status");
      expect(status.status).toBe(200);
      expect(statusSchema.parse(status.body)).toMatchObject({ degraded: true, degradedReason: expect.any(String), totalDays: 0, sources: [] });
      for (const route of ["/coverage", "/summary", "/profile", "/baselines", "/digest"]) {
        expect(await f.request(healthRoot + route)).toMatchObject({ status: 503, body: { error: "health_subsystem_degraded" } });
      }
      expect(await iosClient(f).get("/sync-state?v=2")).toMatchObject({ status: 503, body: { error: "health_subsystem_degraded" } });
    }, dir => {
      const db = new DatabaseSync(path.join(dir, "health.sqlite"));
      try { initHealthSchemaV2(db); db.exec("UPDATE sync_meta SET schema_version = 99 WHERE id = 1"); }
      finally { db.close(); }
    });
  });
});

function sourceSurface(audience: ToolSurfaceRuntimeState["audience"]): ToolSurfaceRuntimeState {
  return {
    audience, memoryEnabled: true, sharedMemoryEnabled: true, ttsEnabled: true, webSearchAvailable: true,
    customizationEnabled: true, deviceInviteAvailable: true, settingsModule: "connections",
  };
}

describe("Apple Health AI disclosure boundaries", () => {
  it("keeps the generic REST/tool snapshots private and enforces live human consent even on direct tool invocation", async () => {
    await withHealthServer(async ({ hub, peers, request }) => {
      await request(healthRoot + "/config", { method: "PUT", body: { enabled: true } });
      const batch = stepBatch(9145723, "private health sample source");
      expect((await request(healthRoot + "/ingest", {
        token: peers.first.clientToken, viaConnector: true, method: "POST", body: batch,
      })).status).toBe(200);
      const privateMarker = /appleHealth|apple-health|private health sample source|"totalSleepNights"|9145723/;
      expect(JSON.stringify((await request("/api/assistant", { viaConnector: true, token: peers.android.clientToken })).body)).not.toMatch(privateMarker);
      const agent = await hub.rootConversation.agent(BACKGROUND_CONTEXT);
      const tool = agent.tools.find(t => t.name === "kulo_apple_health")!;
      expect(tool).toMatchObject({ replay: "safe", outputLimits: { maxBytes: 24_000, maxLines: 200 } });
      expect(agent.deferred.some(t => t.name === tool.name)).toBe(false);
      const actions = (tool.parameters as { properties: { action: { enum: string[] } } }).properties;
      expect(actions.action.enum.toSorted()).toEqual(["status", "summary", "trends", "sleep", "sleep_stages",
        "workouts", "workout_detail", "timeseries", "profile_get", "baselines", "digest", "training_logs"].toSorted());
      expect(actions).not.toHaveProperty("ai_access_enabled");
      expect(actions).not.toHaveProperty("enabled");
      expect(resolveSettingsPreloadedTools(sourceSurface("settings"))).not.toContain(tool.name);
      for (const audience of ["settings", "computer-worker", "computer-subagent", "android-worker", "android-subagent"] as const) {
        expect(isToolSurfaceAllowed(tool.name, sourceSurface(audience))).toBe(false);
      }
      const api = { conversationId: hub.rootConversation.id, snapshot: hub.harness.snapshot.bind(hub.harness) } as ToolExecutionApi;
      const invoke = (target: ToolRegistration, args: object, caller = api) => target.execute(args, caller, BACKGROUND_CONTEXT);
      const generic = [...agent.tools, ...agent.deferred].find(t => t.name === "kulo_assistant_read")!;
      const genericResult = await invoke(generic, {});
      expect(genericResult.isError).toBeFalsy();
      expect(JSON.stringify(genericResult.output)).not.toMatch(privateMarker);
      for (const action of ["summary", "trends", "sleep", "workouts"]) {
        const reply = await invoke(tool, { action });
        expect(JSON.stringify(reply.output)).toContain("ai_access_disabled");
        expect(JSON.stringify(reply.output)).not.toContain("9145723");
      }
      for (const args of [{ action: "configure", enabled: true }, { action: "status", ai_access_enabled: true }]) {
        expect((await invoke(tool, args)).isError).toBe(true);
      }
      expect(hub.appleHealth.getConfig().aiAccessEnabled).toBe(false);
      await request(healthRoot + "/config", { method: "PUT", body: { aiAccessEnabled: true } });
      const status = (await invoke(tool, { action: "status" })).output?.[0];
      expect(status?.type === "text" && JSON.parse(status.text)).toMatchObject({ coverage: { totalDays: 1, syncedDevices: 1 } });
      for (const denied of [7, 8, 9]) {
        const caller = {
          conversationId: denied, snapshot: async (doc: unknown) => doc === KuloStateDoc ? {
            conversationToTicket: { "8": "worker" }, conversationToSubagent: { "9": "subagent" },
          } : doc === SettingsAssistantDoc ? { conversationId: 7 } : undefined,
        } as unknown as ToolExecutionApi;
        expect((await invoke(tool, { action: "status" }, caller)).isError).toBe(true);
        expect((await invoke(tool, { action: "summary" }, caller)).isError).toBe(true);
      }
      const enabled = await invoke(tool, { action: "trends", metric: "steps" });
      const output = enabled.output?.[0];
      expect(output?.type).toBe("text");
      expect(JSON.parse(output?.type === "text" ? output.text : "{}")).toMatchObject({
        dataSource: "apple-health", sensitive: true, excludeFromMemory: true,
        disclaimer: "Apple Health wellness telemetry; not medical advice or diagnosis.",
        coverage: { totalDays: 1 }, series: [{ value: 9145723 }],
      });
      await request(healthRoot + "/config", { method: "PUT", body: { enabled: false } });
      expect(JSON.stringify((await invoke(tool, { action: "trends" })).output)).not.toContain("9145723");
    });
  });

  it("supplies the current query to the model while omitting its values from durable tool results and background memory extraction", async () => {
    await withHealthServer(async ({ hub, peers, request, provider }) => {
      await request(healthRoot + "/config", { method: "PUT", body: { enabled: true, aiAccessEnabled: true } });
      const batch = stepBatch(7926183, "private provider sample");
      expect((await request(healthRoot + "/ingest", {
        token: peers.first.clientToken, viaConnector: true, method: "POST", body: batch,
      })).status).toBe(200);
      let shownToProvider = "";
      let laterTurn = "";
      provider.setResponses([
        fauxAssistantMessage(fauxToolCall("tool_search", { query: "kulo_apple_health", limit: 1 }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("kulo_apple_health", { action: "trends", metric: "steps" }), { stopReason: "toolUse" }),
        (ctx) => {
          shownToProvider = JSON.stringify(ctx.messages.filter(m => m.role === "toolResult" && m.toolName === "kulo_apple_health"));
          return fauxAssistantMessage("查询完成。");
        },
        (ctx) => { laterTurn = JSON.stringify(ctx.messages); return fauxAssistantMessage("好的。"); },
      ]);
      await (await hub.sendUserMessage("查看 Apple Health 中的步数趋势。")).wait(BACKGROUND_CONTEXT);
      expect(shownToProvider).toContain("7926183");
      const history = await hub.rootConversation.context(BACKGROUND_CONTEXT);
      const receipts = history.entries.filter(entry =>
        entry.model?.some(message => message.role === "toolResult" && message.toolName === "kulo_apple_health"));
      expect(receipts).toHaveLength(1);
      expect(JSON.stringify(receipts)).not.toContain("7926183");
      expect(extractEntryTextAndRole(receipts[0]!, text => text)).toBeUndefined();
      await request(healthRoot + "/config", { method: "PUT", body: { aiAccessEnabled: false } });
      await (await hub.sendUserMessage("查询结束。")).wait(BACKGROUND_CONTEXT);
      expect(laterTurn).toContain("查询完成");
      expect(laterTurn).not.toContain("7926183");
    });
  });
});

function toolHooks(extension: Extension) {
  const hooks = Object.assign({}, ...extension.hooks!.map(h => h.handlers)) as ToolHooks & GenerationHooks;
  return {
    ...hooks,
    async restore(call: ToolHookCall, receipt: ToolExecutionResult, api: HookApi, previousTurn = false) {
      const messages: Message[] = [
        { role: "user", content: "Review", timestamp: 1 }, fauxAssistantMessage(call, { stopReason: "toolUse" }),
        { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], details: receipt.details, isError: false, timestamp: 2 },
      ];
      if (previousTurn) messages.push({ role: "user", content: "Another question", timestamp: 3 });
      const projection = await hooks.beforeRequest({ messages }, api, BACKGROUND_CONTEXT);
      const result = (projection?.messages ?? messages)[2]!;
      return result.role === "toolResult" ? result.content : [];
    },
  };
}

function replyText(reply: ToolExecutionResult) {
  const block = reply.output?.[0];
  if (block?.type !== "text") throw new Error("Expected a text response");
  return block.text;
}

describe("Apple Health split tool replay", () => {
  it("downsamples nested curves across their full span, and rehydrates only current, authorized read receipts", async () => {
    let clearEpoch = 3;
    const points = Array.from({ length: 2600 }, (_, offset) => ({ offset, hr: 100 + offset % 38 }));
    const getDigest = vi.fn(() => ({ detail: { hrSeries: points, points, segments: points } }));
    const host = { getClearState: () => ({ clearEpoch }), getConfig: () => ({ enabled: true, aiAccessEnabled: true }),
      getCoverage: () => ({ totalDays: 2 }), getDigest, getProfile: () => ({}), getBaselines: () => ({}), query: () => ({ coverage: {} }) };
    const ext = createHealthToolsExtension(() => host), tool = ext.tools![0]!, hooks = toolHooks(ext);
    const api = { conversationId: 1, snapshot: async () => undefined } as unknown as HookApi & ToolExecutionApi;
    const call: ToolHookCall = { id: "read-1", name: tool.name, type: "toolCall", arguments: { action: "digest" } };
    const reply = await tool.execute(call.arguments, api, BACKGROUND_CONTEXT);
    const text = replyText(reply), parsed = JSON.parse(text);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(24_000);
    expect(parsed.truncated).toBe(true);
    for (const name of ["points", "hrSeries"]) {
      const sampled = parsed.digest.detail[name];
      expect(sampled[0]).toEqual(points[0]);
      expect(sampled.at(-1)).toEqual(points.at(-1));
      expect(sampled.length).toBeLessThan(points.length);
    }
    const saved = (await hooks.afterTool(call, reply, api, BACKGROUND_CONTEXT))!;
    expect(saved).toMatchObject({ output: [], details: { conversationId: 1, clearEpoch: 3, mode: "read" } });
    expect(await hooks.restore(call, saved, api)).toEqual(reply.output);
    getDigest.mockClear();
    expect(await hooks.restore(call, saved, api, true)).toEqual([]);
    expect(await hooks.restore(call, saved, { ...api, conversationId: 2 as never })).toEqual([]);
    for (const details of [{ ...saved.details as object, mode: "write" }, { ...saved.details as object, dataSource: "untrusted" }]) {
      expect(await hooks.restore(call, { ...saved, details }, api)).toEqual([]);
    }
    clearEpoch++;
    expect(JSON.stringify(await hooks.restore(call, saved, api))).toContain("health_data_cleared");
    expect(getDigest).not.toHaveBeenCalled();
  });

  it("admits only genuine user turns, writes one durable mutation per call, and restores only neutral receipts", async () => {
    await withHealthServer(async ({ hub }) => {
      const host = hub.appleHealth;
      const ext = createHealthWriteToolsExtension(() => host), tool = ext.tools![0]!, hooks = toolHooks(ext);
      expect(tool).toMatchObject({ name: "kulo_health_write", deferred: true, replay: "unsafe", outputLimits: { maxBytes: 24_000, maxLines: 200 } });
      expect((tool.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum).toEqual(["profile_update", "profile_rollback", "log_training", "update_training", "fuse_workout", "sync_training"]);
      const user = { kind: UserEntry.kind, data: {}, model: [{ role: "user", content: "Remember my injury." }] } as EntryRecord;
      const privateText = "TEST_PRIVATE_SHOULDER_17914";
      const call: ToolHookCall = { id: "health-step", type: "toolCall", name: tool.name, arguments: {
        action: "profile_update", expected_subjective_version: 0, injuries: { add: [{ id: "one", body_part: "shoulder",
          description: privateText, status: "active", contraindications: [] }] },
        custom_notes: { add: [{ id: "two", text: privateText }] }, sleep_preference: { target_bedtime: "22:30" },
      } };
      let entries: EntryRecord[] = [user];
      const memo = new Map<string, unknown>();
      let at = Date.now();
      const api = { callId: call.id, conversationId: hub.rootConversation.id, now: () => at,
        memo: async (key: string, value: unknown) => { if (!memo.has(key)) memo.set(key, value); return memo.get(key); },
        snapshot: hub.harness.snapshot.bind(hub.harness), entries: async () => ({ items: entries }),
      } as unknown as HookApi & ToolExecutionApi;
      const execute = () => tool.execute(call.arguments, api, BACKGROUND_CONTEXT);
      expect(JSON.stringify(await execute())).toContain("health_source_disabled");
      await host.updateConfig({ enabled: true, aiAccessEnabled: true });
      for (const kind of [CoordinatorEventEntry.kind, WorkerRelayEntry.kind, "unknown.custom.input"]) {
        entries = [user, { kind, data: { eventKind: "main_scheduled_checkin", checkinDomain: "health" } } as EntryRecord];
        expect(await hooks.beforeTool(call, api, BACKGROUND_CONTEXT)).toMatchObject({ block: expect.any(String) });
        expect((await execute()).isError).toBe(true);
      }
      entries = [{ kind: MemoryContextEntry.kind } as EntryRecord];
      expect(await hooks.beforeTool(call, api, BACKGROUND_CONTEXT)).toMatchObject({ block: expect.any(String) });
      expect(host.getProfile().subjectiveVersion).toBe(0);
      entries = [RecentWorkUpdateEntry.kind, MemoryContextRevocationEntry.kind, MemoryContextEntry.kind].map(kind => ({ kind }) as EntryRecord).concat(user);
      expect(await hooks.beforeTool(call, api, BACKGROUND_CONTEXT)).toBeUndefined();
      const reply = await execute();
      expect(reply.isError).toBeFalsy();
      const saved = (await hooks.afterTool(call, reply, api, BACKGROUND_CONTEXT))!;
      expect(saved).toMatchObject({ output: [], details: { mode: "write", conversationId: Number(api.conversationId), clearEpoch: 0,
        writeReceipt: { ok: true, action: "profile_update", subjectiveVersion: 1, updatedBy: "agent", replayed: false } } });
      expect(JSON.stringify(saved)).not.toContain(privateText);
      const receipt = saved.details as { writeReceipt: object };
      expect(Object.keys(receipt.writeReceipt).sort()).toEqual(["ok", "action", "subjectiveVersion", "updatedAt", "updatedBy", "changeSummary", "replayed"].sort());
      expect(host.getProfile().subjective).toMatchObject({ injuries: [{ description: privateText, notedAt: new Date(at).toISOString().slice(0, 10) }],
        customNotes: [{ text: privateText, updatedAt: at }], sleepPreference: { targetBedtime: "22:30" } });
      expect(host.store.withReadDb(db => db?.prepare("SELECT idempotency_key FROM health_write_receipts").get()?.idempotency_key))
        .toBe("toolcall:" + Number(api.conversationId) + ":" + call.id);
      at += 86_400_000;
      const replay = await execute();
      expect(replay.details).toMatchObject({ writeReceipt: { subjectiveVersion: 1, replayed: true } });
      const conflict = await tool.execute({ action: "profile_update", expected_subjective_version: 0,
        idempotency_key: "new-request", diet_notes: privateText }, api, BACKGROUND_CONTEXT);
      expect(JSON.parse(replyText(conflict))).toMatchObject({ reason: "profile_version_conflict", currentSubjectiveVersion: 1 });
      expect(JSON.stringify(conflict)).not.toContain(privateText);
      const rollback = await tool.execute({ action: "profile_rollback", target_version: 0,
        expected_subjective_version: 1, idempotency_key: "restore-zero" }, api, BACKGROUND_CONTEXT);
      expect(rollback.details).toMatchObject({ writeReceipt: { targetVersion: 0, subjectiveVersion: 2 } });
      expect(host.getProfile().subjective.injuries).toEqual([]);
      const update = vi.spyOn(host, "updateProfile");
      try {
        const restored = await hooks.restore(call, saved, api);
        expect(restored[0]?.type === "text" && JSON.parse(restored[0].text)).toEqual(receipt.writeReceipt);
        expect(await hooks.restore(call, saved, api, true)).toEqual([]);
        expect(update).not.toHaveBeenCalled();
        await host.clearAll();
        expect(JSON.stringify(await hooks.restore(call, saved, api))).toContain("health_data_cleared");
        expect(update).not.toHaveBeenCalled();
      } finally { update.mockRestore(); }
      const meta = classifyToolAction({ name: tool.name, args: call.arguments });
      expect(meta).toEqual({ category: "write", labelKey: "kulo_health_write", status: "running" });
      expect(finalizeToolActionMeta(meta, { name: tool.name, isError: true, content: [{ type: "text", text: privateText }] }))
        .toEqual({ category: "write", labelKey: "kulo_health_write", status: "error" });
    });
  });
});
