import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  APNS_COLLAPSE_ID_MAX_BYTES, APNS_MAX_PAYLOAD_BYTES, APNS_PUSH_CAPABILITY,
  APPLE_HEALTH_CAPABILITY, APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_DAILY_METRIC_KEYS, APPLE_HEALTH_DEVICE_PRIORITY_KINDS,
  APPLE_HEALTH_MAX_BATCH_BYTES, APPLE_HEALTH_MAX_BATCH_SAMPLES,
  CLIENT_PRESENCE_CAPABILITY, MOBILE_HUB_CAPABILITIES,
  ApnsAlertPayloadSchema, ApnsCollapseIdVectorsSchema, ApnsLiveActivityEndPayloadSchema,
  ApnsLiveActivityStartPayloadSchema, ApnsLiveActivityUpdatePayloadSchema, ApnsPushConfigUpdateRequestSchema,
  ApnsPushConfigViewSchema, ApnsPushDestinationSchema, ApnsRegisteredDeviceSummarySchema,
  ApnsSilentBackgroundPayloadSchema, ApnsTestPushRequestSchema, ApnsTestPushResponseSchema,
  AppleHealthClearEpochConflictSchema, AppleHealthClearResponseSchema, AppleHealthDailyMetricInputSchema,
  AppleHealthOwnerConfigUpdateSchema, AppleHealthOwnerStatusSchema, AppleHealthSourceSyncStateSchema,
  AppleHealthSyncBatchResponseSchema, AppleHealthSyncBatchSchema, MobileLiveActivityRegisterRequestSchema,
  MobilePushRegisterRequestSchema, MobilePushRegisterResponseSchema, MobilePushRegisterWireRequestSchema, MobilePushStatusViewSchema,
  notificationCollapseId, sha256Hex,
  type AssistantWorkspaceSnapshot, type ClientPresenceMessage, type ClientPresenceState,
  type ClientToHubMessage, type ConnectorSourceStatus, type HubToClientMessage,
  type MobileConnectionMetadata, type MobileHubCapability,
} from "@kulo/protocol";
import { isProtectedAcpPath, nativeAgentEnvironment } from "../packages/env/src/external-agent-drivers.js";
import {
  buildCoreStateProtectedPaths, KULO_CORE_STATE_SENSITIVE_NAMES, KULO_INTERNAL_SECRET_ENV_RE, stripBlockedEnv,
} from "../packages/env/src/trusted-execution.js";

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../packages/protocol/fixtures/${name}.json`, import.meta.url), "utf8"));
}

const fixtures = [
  ["apns-register", MobilePushRegisterRequestSchema],
  ["apns-alert-payload", ApnsAlertPayloadSchema],
  ["apns-collapse-ids", ApnsCollapseIdVectorsSchema],
  ["la-start", ApnsLiveActivityStartPayloadSchema],
  ["la-update", ApnsLiveActivityUpdatePayloadSchema],
  ["health-sync-batch", AppleHealthSyncBatchSchema],
  ["health-sync-state", AppleHealthSourceSyncStateSchema],
  ["health-409-clear-epoch", AppleHealthClearEpochConflictSchema],
] as const;

describe("golden JSON shared with KuloCore", () => {
  it.each(fixtures)("round-trips every wire field in %s", (name, schema) => {
    const wire = readFixture(name);
    const parsed = schema.parse(wire);
    expect(parsed).toStrictEqual(wire);
    const encoded = JSON.stringify(parsed);
    const decoded = JSON.parse(encoded);
    expect(decoded).toStrictEqual(wire);
    expect(JSON.stringify(schema.parse(decoded))).toBe(encoded);
  });
});

describe("cross-platform notification identifiers", () => {
  it("matches every golden vector and the independent reference for its UTF-8 bytes", () => {
    const { cases } = ApnsCollapseIdVectorsSchema.parse(readFixture("apns-collapse-ids"));
    const control = /[\x00-\x1f\x7f]/;
    const coverage = new Set<string>();
    for (const { kind, id, expected } of cases) {
      const raw = `${kind}.${id}`;
      const bytes = Buffer.byteLength(raw);
      const keep = id.length > 0 && !control.test(raw) && bytes <= 64;
      const digest = createHash("sha256").update(raw, "utf8").digest("hex");
      const result = notificationCollapseId(kind, id);
      expect(result).toBe(expected);
      expect(result).toBe(keep ? raw : `${kind}.h.${digest.slice(0, 48)}`);
      expect(Buffer.byteLength(result)).toBeLessThanOrEqual(APNS_COLLAPSE_ID_MAX_BYTES);
      expect(result).not.toMatch(control);
      if (keep && bytes < 64) coverage.add(kind);
      if (/^[\x20-\x7e]+$/.test(raw) && (bytes === 64 || bytes === 65)) coverage.add(String(bytes));
      if (bytes > 64 && bytes > raw.length) coverage.add("multibyte");
      if (control.test(id)) coverage.add("control");
      if (id === "") coverage.add("empty");
    }
    expect(coverage).toEqual(new Set(["hub", "blocked", "64", "65", "multibyte", "control", "empty"]));
  });

  it("matches all 256 SHA bits, including both sides of the padding and block boundaries", () => {
    const inputs = ["", "abc", "通知🧡", "e\u0301", "a\x00b\x7f"];
    for (const length of [55, 56, 63, 64, 65, 119, 120, 128, 4096]) inputs.push("x".repeat(length));
    for (const input of inputs) {
      expect(sha256Hex(input)).toBe(createHash("sha256").update(input, "utf8").digest("hex"));
    }
    expect(APNS_COLLAPSE_ID_MAX_BYTES).toBe(64);
    expect(APNS_MAX_PAYLOAD_BYTES).toBe(4096);
  });
});

describe("APNs registration and payloads", () => {
  it("normalizes the Watch token spelling and keeps inherited registration identity optional", () => {
    const old = MobilePushRegisterRequestSchema.parse(readFixture("apns-register"));
    expect(MobilePushRegisterWireRequestSchema.parse(old)).toEqual(old);
    const token = old.apnsToken;
    const watch = { environment: "sandbox", bundleId: "io.kulo.app.watchkitapp", platform: "watchos", companionDeviceId: "phone-id" };
    expect(MobilePushRegisterWireRequestSchema.parse({ ...watch, token })).toEqual({ ...watch, apnsToken: token });
    for (const fields of [{ platform: "android" }, { companionDeviceId: "two/segments" }, { token: "00" }, { apnsToken: token }]) {
      expect(MobilePushRegisterWireRequestSchema.safeParse({ ...watch, token, ...fields }).success).toBe(false);
    }
  });

  it("validates hex tokens at each of the three registration entry points", () => {
    const device = MobilePushRegisterRequestSchema.parse(readFixture("apns-register"));
    const activity = { ticketId: "ticket-7", activityId: "activity-3", pushToken: device.apnsToken, environment: "sandbox" };
    expect(MobileLiveActivityRegisterRequestSchema.safeParse(activity).success).toBe(true);
    expect(MobilePushRegisterRequestSchema.safeParse({ ...device, pushToStartToken: null }).success).toBe(true);
    for (const token of ["", "123", "z".repeat(64)]) {
      expect(MobilePushRegisterRequestSchema.safeParse({ ...device, apnsToken: token }).success).toBe(false);
      expect(MobilePushRegisterRequestSchema.safeParse({ ...device, pushToStartToken: token }).success).toBe(false);
      expect(MobileLiveActivityRegisterRequestSchema.safeParse({ ...activity, pushToken: token }).success).toBe(false);
    }
    for (const apnsToken of ["ab", "0".repeat(258)]) {
      expect(MobilePushRegisterRequestSchema.safeParse({ ...device, apnsToken }).success).toBe(false);
    }
    expect(MobilePushRegisterResponseSchema.safeParse({
      registered: true, deviceId: "device-1", environment: device.environment, apnsConfigured: false,
      apnsReady: false, bundleIdMatches: true, liveActivitySupported: true, tokenGeneration: 1, updatedAt: 1000,
    }).success).toBe(true);
  });

  it("uses scoped topic and task destinations for alerts and silent sync", () => {
    const alert = ApnsAlertPayloadSchema.parse(readFixture("apns-alert-payload"));
    expect(alert.aps.category).toBe("KULO_HUB_NOTIFICATION");
    expect(ApnsAlertPayloadSchema.safeParse({ ...alert, aps: { ...alert.aps, category: "unknown" } }).success).toBe(false);
    expect(alert.kulo.destination.hubId).toBe(alert.kulo.hubId);
    expect(alert.kulo.collapseId).toBe(notificationCollapseId("hub", alert.kulo.notificationId));
    const topic = { kind: "topic", hubId: "hub-1", topicId: "topic-2" };
    const task = { kind: "task", hubId: "hub-1", ticketId: "ticket-3" };
    for (const destination of [topic, task]) {
      expect(ApnsPushDestinationSchema.parse(destination)).toStrictEqual(destination);
      expect(ApnsSilentBackgroundPayloadSchema.safeParse({
        aps: { "content-available": 1 }, kulo: { v: 1, hubId: "hub-1", kind: "sync_hint", destination, createdAt: 1000 },
      }).success).toBe(true);
    }
    for (const destination of [
      "kulo://topic/topic-2", "https://example.invalid", { kind: "pair", hubId: "hub-1" },
      { kind: "topic", ticketId: "t", hubId: "hub-1" }, { kind: "task", ticketId: "t" },
      { ...topic, url: "kulo://pair" },
    ]) {
      expect(ApnsPushDestinationSchema.safeParse(destination).success).toBe(false);
      expect(ApnsAlertPayloadSchema.safeParse({ ...alert, kulo: { ...alert.kulo, destination } }).success).toBe(false);
    }
    expect(ApnsAlertPayloadSchema.safeParse({ ...alert, kulo: { ...alert.kulo, hubId: "different-hub" } }).success).toBe(false);
  });

  it("applies the APNs byte cap to the entire payload, including multibyte text", () => {
    const alert = ApnsAlertPayloadSchema.parse(readFixture("apns-alert-payload"));
    const withBody = (body: string) => ({ ...alert, aps: { ...alert.aps, alert: { ...alert.aps.alert, body } } });
    const room = APNS_MAX_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(withBody("")));
    const body = "测".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    expect(ApnsAlertPayloadSchema.safeParse(withBody(body)).success).toBe(true);
    expect(ApnsAlertPayloadSchema.safeParse(withBody(body + "x")).success).toBe(false);
    const update = ApnsLiveActivityUpdatePayloadSchema.parse(readFixture("la-update"));
    const state = { ...update.aps["content-state"], summary: "🔔".repeat(1024) };
    expect(ApnsLiveActivityUpdatePayloadSchema.safeParse({ aps: { ...update.aps, "content-state": state } }).success).toBe(false);
  });

  it("distinguishes ActivityKit start, update and end events", () => {
    const start = ApnsLiveActivityStartPayloadSchema.parse(readFixture("la-start"));
    const update = ApnsLiveActivityUpdatePayloadSchema.parse(readFixture("la-update"));
    expect(start.aps["attributes-type"]).toBe("KuloTaskActivityAttributes");
    expect(start.aps.alert).toBeDefined();
    expect(update.aps["stale-date"]).toBeGreaterThanOrEqual(update.aps.timestamp);
    const end = { aps: { event: "end", timestamp: update.aps.timestamp, "dismissal-date": update.aps.timestamp + 60,
      "content-state": { status: "Done", summary: "Task complete", needsAttention: false } } };
    expect(ApnsLiveActivityEndPayloadSchema.parse(end)).toStrictEqual(end);
    expect(ApnsLiveActivityEndPayloadSchema.safeParse(update).success).toBe(false);
    expect(ApnsLiveActivityUpdatePayloadSchema.safeParse(start).success).toBe(false);
    expect(ApnsLiveActivityStartPayloadSchema.safeParse({ aps: { ...start.aps, "attributes-type": "Other" } }).success).toBe(false);
  });

  it("keeps tokens, private keys and proxy credentials out of public diagnostics", () => {
    const summary = { deviceId: "device-1", deviceName: "Test iPad", environment: "sandbox", bundleId: "io.kulo.app",
      tokenPrefix: "1234abcd…", online: false, foreground: false, hasPushToStartToken: false,
      activeLiveActivityCount: 0, updatedAt: 1000 };
    const view = { configured: true, enabled: true, ready: true, canManageApnsCredentials: true, keyScope: "sandbox",
      sandboxReady: true, productionReady: false, source: "vault", keyId: "ABCD012345", bundleId: "io.kulo.app",
      hasPrivateKey: true, vaultAvailable: true, proxyUrl: "http://proxy.example.invalid:8080", hasProxyAuth: true,
      contentPreview: "none", registeredDevices: [summary] };
    expect(ApnsPushConfigViewSchema.parse(view)).toStrictEqual(view);
    expect(ApnsRegisteredDeviceSummarySchema.safeParse({ ...summary, tokenPrefix: "a".repeat(64) }).success).toBe(false);
    expect(ApnsRegisteredDeviceSummarySchema.safeParse({ ...summary, apnsToken: "a".repeat(64) }).success).toBe(false);
    for (const proxyUrl of ["http://user@proxy.example.invalid", "http://proxy.example.invalid/example/../",
      "http://proxy.example.invalid?auth=fixture", "http://proxy.example.invalid/#example"]) {
      expect(ApnsPushConfigViewSchema.safeParse({ ...view, proxyUrl }).success).toBe(false);
    }
    expect(ApnsPushConfigViewSchema.safeParse({ ...view, privateKeyPem: "example" }).success).toBe(false);
    expect(ApnsPushConfigUpdateRequestSchema.parse({ enabled: false, proxyUrl: null })).toEqual({ enabled: false, proxyUrl: null });
    const status = { apnsConfigured: true, apnsReady: true, sandboxReady: true, productionReady: false,
      deviceRegistered: true, supportsLiveActivities: false, hasPushToStartToken: false, activeLiveActivityCount: 0 };
    expect(MobilePushStatusViewSchema.parse(status)).toStrictEqual(status);
    expect(ApnsTestPushRequestSchema.parse({})).toStrictEqual({});
    const result = { deviceId: summary.deviceId, deviceName: summary.deviceName, environment: summary.environment,
      ok: false, status: 410, reason: "Unregistered" };
    expect(ApnsTestPushResponseSchema.parse({ results: [result] })).toStrictEqual({ results: [result] });
  });
});

describe("HealthKit consent, source identity and ingestion", () => {
  it("accepts all canonical metric, category and unit combinations", () => {
    const metrics = [
      ["steps", "activity", "count"], ["active_energy_kcal", "activity", "kcal"], ["basal_energy_kcal", "activity", "kcal"],
      ["distance_walking_running_m", "activity", "m"], ["flights_climbed", "activity", "count"],
      ["exercise_minutes", "activity", "min"], ["stand_minutes", "activity", "min"],
      ["heart_rate_bpm", "heart", "bpm"], ["resting_heart_rate_bpm", "heart", "bpm"], ["hrv_sdnn_ms", "heart", "ms"],
      ["vo2_max", "heart", "ml_kg_min"], ["spo2_pct", "vitals", "pct"], ["respiratory_rate_rpm", "vitals", "rpm"],
    ] as const;
    expect(new Set(APPLE_HEALTH_DAILY_METRIC_KEYS)).toEqual(new Set(metrics.map(([key]) => key)));
    expect(new Set(APPLE_HEALTH_CATEGORIES)).toEqual(new Set(["activity", "heart", "vitals", "sleep", "workouts", "body"]));
    expect(APPLE_HEALTH_DEVICE_PRIORITY_KINDS).toEqual(["watch", "iphone", "mac_import", "ipad"]);
    for (const [metric, category, unit] of metrics) {
      const day = { localDate: "2026-11-29", metric, category, unit, empty: true, timezone: "UTC", computedAt: 1795957200000 };
      expect(AppleHealthDailyMetricInputSchema.parse(day)).toStrictEqual(day);
    }
  });

  it("preserves both known and unavailable daily sample counts alongside every sample domain", () => {
    const batch = AppleHealthSyncBatchSchema.parse(readFixture("health-sync-batch"));
    const daily = batch.dailyMetrics!;
    expect(daily.some((row) => typeof row.sampleCount === "number")).toBe(true);
    expect(daily.some((row) => !Object.hasOwn(row, "sampleCount"))).toBe(true);
    for (const rows of [batch.sleepSegments, batch.workouts, batch.bodySamples, batch.deletedUuids]) {
      expect(rows?.length).toBeGreaterThan(0);
    }

    const day = { localDate: "2026-11-29", metric: "steps", category: "activity", unit: "count",
      timezone: "Asia/Shanghai", computedAt: batch.syncedAt, empty: true };
    expect(AppleHealthDailyMetricInputSchema.parse(day)).toStrictEqual(day);
    expect(AppleHealthDailyMetricInputSchema.safeParse({ ...day, category: "heart" }).success).toBe(false);
    expect(AppleHealthDailyMetricInputSchema.safeParse({ ...day, unit: "kcal" }).success).toBe(false);
    expect(AppleHealthDailyMetricInputSchema.safeParse({ ...day, sampleCount: -1 }).success).toBe(false);
  });

  it("requires a clear epoch and derives ingest identity from the connection", () => {
    const batch = AppleHealthSyncBatchSchema.parse(readFixture("health-sync-batch"));
    const { clearEpoch, ...unscoped } = batch;
    expect(AppleHealthSyncBatchSchema.safeParse(unscoped).success).toBe(false);
    expect(AppleHealthSyncBatchSchema.safeParse({ ...batch, sourceDeviceId: "another-device" }).success).toBe(false);
    for (const sourceKind of ["ios", "ipados", "watch"]) {
      expect(AppleHealthSyncBatchSchema.safeParse({ ...batch, sourceKind }).success).toBe(true);
    }
    for (const sourceKind of ["mac_import", "android", "iphone", "ipad"]) {
      expect(AppleHealthSyncBatchSchema.safeParse({ ...batch, sourceKind }).success).toBe(false);
    }
    const ack = { ok: true, batchId: batch.batchId, duplicateBatch: false, clearEpoch, clearedAt: 0,
      accepted: { dailyMetrics: 2, sleepSegments: 1, workouts: 1, bodySamples: 1, deleted: 1 },
      ignoredDisallowedCategoryCount: 0, filteredBeforeClearedAtCount: 0, serverTimeMs: batch.syncedAt };
    expect(AppleHealthSyncBatchResponseSchema.parse(ack)).toStrictEqual(ack);
    const conflict = AppleHealthClearEpochConflictSchema.parse(readFixture("health-409-clear-epoch"));
    expect(conflict.currentClearEpoch).toBeGreaterThan(clearEpoch);
    const cleared = { ok: true, clearEpoch: conflict.currentClearEpoch, clearedAt: conflict.clearedAt };
    expect(AppleHealthClearResponseSchema.parse(cleared)).toStrictEqual(cleared);
  });

  it("counts records across domains and measures the byte limit in UTF-8", () => {
    expect(APPLE_HEALTH_MAX_BATCH_SAMPLES).toBe(250);
    expect(APPLE_HEALTH_MAX_BATCH_BYTES).toBe(1_500_000);
    const batch = AppleHealthSyncBatchSchema.parse(readFixture("health-sync-batch"));
    const base = { batchId: batch.batchId, contentHash: batch.contentHash, sourceKind: batch.sourceKind,
      clearEpoch: batch.clearEpoch, syncedAt: batch.syncedAt };
    const metrics = Array.from({ length: APPLE_HEALTH_MAX_BATCH_SAMPLES - 1 }, () => batch.dailyMetrics![0]!);
    const atLimit = { ...base, dailyMetrics: metrics, deletedUuids: [batch.deletedUuids![0]!] };
    expect(AppleHealthSyncBatchSchema.safeParse(atLimit).success).toBe(true);
    expect(AppleHealthSyncBatchSchema.safeParse({ ...atLimit, sleepSegments: [batch.sleepSegments![0]!] }).success).toBe(false);

    const room = APPLE_HEALTH_MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify({ ...base, deviceName: "" }));
    const deviceName = "测".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    expect(AppleHealthSyncBatchSchema.safeParse({ ...base, deviceName }).success).toBe(true);
    expect(AppleHealthSyncBatchSchema.safeParse({ ...base, deviceName: deviceName + "x" }).success).toBe(false);
  });

  it("reserves source inventory, coverage and AI access for the owner", () => {
    const state = AppleHealthSourceSyncStateSchema.parse(readFixture("health-sync-state"));
    const config = { enabled: state.enabled, aiAccessEnabled: false, retentionDays: state.retentionDays,
      allowedCategories: state.allowedCategories };
    const source = { sourceDeviceId: "import-1", deviceName: "Example export", sourceKind: "mac_import",
      enabledCategories: ["sleep"], sampleDays: 3 };
    const owner = { config, clearEpoch: state.clearEpoch, clearedAt: state.clearedAt, sources: [source],
      totalDays: 3, totalWorkouts: 0, totalSleepNights: 2, earliestDate: "2026-11-27", latestDate: "2026-11-29",
      importJob: { jobId: "import-job-1", status: "succeeded", importedDays: 3, startedAt: 1000, updatedAt: 2000 } };
    expect(AppleHealthOwnerStatusSchema.parse(owner)).toStrictEqual(owner);
    expect(AppleHealthOwnerConfigUpdateSchema.parse({ aiAccessEnabled: true })).toEqual({ aiAccessEnabled: true });
    for (const days of [0, 30, 90, 365]) {
      expect(AppleHealthOwnerConfigUpdateSchema.safeParse({ retentionDays: days }).success).toBe(true);
      expect(AppleHealthSourceSyncStateSchema.safeParse({ ...state, retentionDays: days }).success).toBe(true);
    }
    expect(AppleHealthOwnerConfigUpdateSchema.safeParse({ retentionDays: 2 }).success).toBe(false);
    for (const other of [{ sources: [source] }, { otherActiveDevices: [] }, { aiAccessEnabled: true },
      { totalDays: 3 }, { earliestDate: owner.earliestDate }, { importJob: owner.importJob }]) {
      expect(AppleHealthSourceSyncStateSchema.safeParse({ ...state, ...other }).success).toBe(false);
    }
  });
});

describe("mobile discovery and WebSocket contracts", () => {
  it("advertises the same versioned capabilities and accepts explicit mobile presence", () => {
    expect([APNS_PUSH_CAPABILITY, CLIENT_PRESENCE_CAPABILITY, APPLE_HEALTH_CAPABILITY])
      .toEqual(["push-v1", "presence-v1", "apple-health-v1"]);
    expect(MOBILE_HUB_CAPABILITIES).toEqual([APNS_PUSH_CAPABILITY, CLIENT_PRESENCE_CAPABILITY, APPLE_HEALTH_CAPABILITY]);
    const advertised = { supportsPresence: true, capabilities: [...MOBILE_HUB_CAPABILITIES] };
    const info = { hubName: "Test Hub", spkiSHA256: "test-pin", candidates: [], ...advertised } satisfies MobileConnectionMetadata;
    const snapshot = { type: "hub.snapshot", activeTopicId: "topic-1", topics: [], messages: [], tickets: [], envs: [],
      live: { busy: false, activeTools: [], queuedCount: 0 }, slots: { used: 0, max: 1, queuedCount: 0 },
      ...advertised } satisfies HubToClientMessage;
    const presence = { type: "client.presence", state: "foreground", seq: 2, activeTopicId: snapshot.activeTopicId,
      requestId: "presence-2" } satisfies ClientToHubMessage;
    expect(info.capabilities).toEqual(snapshot.capabilities);
    expect(JSON.parse(JSON.stringify(presence))).toStrictEqual(presence);
  });

  it("type-checks the public transport contracts and keeps health data out of the assistant snapshot", () => {
    type HubSnapshot = Extract<HubToClientMessage, { type: "hub.snapshot" }>;
    type Advertisement = { supportsPresence?: boolean; capabilities?: string[] };
    expectTypeOf<Pick<MobileConnectionMetadata, keyof Advertisement>>().toEqualTypeOf<Advertisement>();
    expectTypeOf<Pick<HubSnapshot, keyof Advertisement>>().toEqualTypeOf<Advertisement>();
    expectTypeOf<MobileHubCapability>().toEqualTypeOf<"push-v1" | "presence-v1" | "apple-health-v1">();
    expectTypeOf<ClientPresenceState>().toEqualTypeOf<"foreground" | "background">();
    expectTypeOf<Extract<ClientToHubMessage, { type: "client.presence" }>>().toEqualTypeOf<ClientPresenceMessage>();
    type HealthFields = "appleHealth" | "appleHealthSnapshot" | "health" | "devices" | "otherActiveDevices" |
      "sourceDeviceId" | "sampleDays" | "totalDays" | "totalWorkouts" | "totalSleepNights" |
      "coverage" | "earliestDate" | "latestDate" | "importJob";
    expectTypeOf<Extract<keyof AssistantWorkspaceSnapshot, HealthFields>>().toBeNever();
    type HealthNamedFields = Extract<keyof AssistantWorkspaceSnapshot, `${string}Health${string}` | `${string}health${string}`>;
    expectTypeOf<Exclude<AssistantWorkspaceSnapshot[HealthNamedFields], boolean | undefined>>().toBeNever();
    expectTypeOf<AssistantWorkspaceSnapshot["sources"]>().toEqualTypeOf<ConnectorSourceStatus[]>();

    // Vitest normally erases the wire types, and workspace tsc excludes root test files.
    const filename = fileURLToPath(import.meta.url);
    const program = ts.createProgram([filename], {
      noEmit: true, strict: true, noUncheckedIndexedAccess: true, skipLibCheck: true,
      module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2023, types: ["node"],
    });
    const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(filename)!);
    expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
  });
});

describe("health and push execution boundaries", () => {
  const stateDir = path.join(realpathSync(tmpdir()), "kulo-foundation-test-state");
  const sensitiveNames = ["health.sqlite", "health.sqlite-wal", "health.sqlite-shm",
    "apns-config.json", "apns-devices.json", "apns-runtime-state.json"];
  const protectedFiles = [...sensitiveNames, "health.sqlite.failover-paused", "health.sqlite.redaction-pending",
    "cache/apns-runtime-state.json", "cache/health-import"];

  it("protects the state files and private staging root for local workers", () => {
    expect(KULO_CORE_STATE_SENSITIVE_NAMES).toEqual(expect.arrayContaining(protectedFiles));
    const paths = buildCoreStateProtectedPaths({ stateDir });
    for (const file of protectedFiles) expect(paths).toContain(path.join(stateDir, file));
    for (const file of ["", "cache", "cache/reports"]) expect(paths).not.toContain(path.join(stateDir, file));
    expect(buildCoreStateProtectedPaths({ stateDir: " " })).toEqual([]);
  });

  it.each(["sandboxed", "trusted"] as const)("protects ACP reads and writes in %s mode", (mode) => {
    const blocked = [...protectedFiles, "cache/health-import/job-5/staging.sqlite", "cache/health-import/job-6/导出.xml"];
    const ordinary = ["project/notes.md", "health.sqlite.backup-example", "cache/health-imports/job/result.json",
      "project/health-import/info.json", "apns-devices.json.example"];
    for (const write of [false, true]) {
      for (const file of blocked) {
        const target = path.join(stateDir, file);
        expect(isProtectedAcpPath(target, write, "codex", mode), file).toBe(true);
        expect(isProtectedAcpPath(target.replaceAll("/", "\\"), write, "codex", mode), file).toBe(true);
        if (process.platform === "darwin" || process.platform === "win32") {
          expect(isProtectedAcpPath(target.toUpperCase(), write, "codex", mode), file).toBe(true);
        }
      }
      for (const file of ordinary) {
        expect(isProtectedAcpPath(path.join(stateDir, file), write, "codex", mode), file).toBe(false);
      }
    }
  });

  it("strips APNs credentials from child and external agent environments", () => {
    const keys = ["KULO_APNS_PRIVATE_KEY_PEM", "KULO_APNS_PROXY_URL"];
    const values = Object.fromEntries(keys.map((key) => [key, "fixture"]));
    expect(stripBlockedEnv({ ...values, LANG: "en_US.UTF-8" })).toEqual({ LANG: "en_US.UTF-8" });
    try {
      for (const key of keys) {
        expect(KULO_INTERNAL_SECRET_ENV_RE.test(key)).toBe(true);
        vi.stubEnv(key, "fixture");
      }
      for (const trustMode of ["sandboxed", "trusted"] as const) {
        const env = nativeAgentEnvironment("codex", { trustMode });
        for (const key of keys) expect(Object.hasOwn(env, key), key).toBe(false);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
