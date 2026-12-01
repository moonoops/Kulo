import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { CLUSTER_AUTH_HEADER, generateClusterNodeKeyMaterial, parseClusterAuthHeader, verifyAndDecryptClusterEnvelope } from "@kulo/env";
import {
  APPLE_HEALTH_MAX_BATCH_BYTES, AppleHealthClearEpochConflictSchema, AppleHealthClearResponseSchema,
  AppleHealthImportJobStatusSchema, AppleHealthOwnerConfigSchema, AppleHealthOwnerStatusSchema,
  AppleHealthSourceSyncStateSchema, AppleHealthSyncBatchResponseSchema, type AppleHealthSyncBatch,
} from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { KuloStateDoc } from "../packages/hub/src/state.js";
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

async function withHealthServer(run: (fixture: Awaited<ReturnType<typeof openHealthServer>>) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-health-http-"));
  try {
    const fixture = await openHealthServer(dir);
    try {
      await run(fixture);
    } finally {
      await fixture.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function openHealthServer(dir: string) {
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
        ["GET", "sleep"], ["GET", "workouts"],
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

      for (const [method, suffix] of [["GET", "sync-state"], ["POST", "ingest"], ["DELETE", "self"]]) {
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
      const remaining = AppleHealthOwnerStatusSchema.parse((await get("status")).body);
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
      expect(AppleHealthOwnerStatusSchema.parse((await get("status")).body).sources).toEqual([]);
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
      const status = AppleHealthOwnerStatusSchema.parse((await request(healthRoot + "/status")).body);
      expect(status.sources).toHaveLength(1);
      expect((await request(healthRoot + "/sources/" + encodeURIComponent(status.sources[0]!.sourceDeviceId), { method: "DELETE" })).status).toBe(200);
      expect((await request(healthRoot + "/status")).body.totalDays).toBe(0);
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
      const tool = agent.deferred.find(t => t.name === "kulo_apple_health")!;
      expect(tool).toMatchObject({ deferred: true, replay: "safe", outputLimits: { maxBytes: 24_000, maxLines: 200 } });
      expect(agent.tools.some(t => t.name === tool.name)).toBe(false);
      const actions = (tool.parameters as { properties: { action: { enum: string[] } } }).properties;
      expect(actions.action.enum.toSorted()).toEqual(["sleep", "status", "summary", "trends", "workouts"]);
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
