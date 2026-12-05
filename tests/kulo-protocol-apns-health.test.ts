import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  APNS_COLLAPSE_ID_MAX_BYTES, APNS_MAX_PAYLOAD_BYTES, APNS_PUSH_CAPABILITY,
  APPLE_HEALTH_CAPABILITY, APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_DAILY_METRIC_KEYS, APPLE_HEALTH_DEVICE_PRIORITY_KINDS,
  APPLE_HEALTH_MAX_BATCH_BYTES, APPLE_HEALTH_MAX_BATCH_SAMPLES,
  APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  CLIENT_PRESENCE_CAPABILITY, CLOUD_P2P_CAPABILITY, MOBILE_HUB_CAPABILITIES, PUSH_RELAY_CAPABILITY,
  ApnsAlertPayloadSchema, ApnsCollapseIdVectorsSchema, ApnsLiveActivityEndPayloadSchema,
  ApnsLiveActivityStartPayloadSchema, ApnsLiveActivityUpdatePayloadSchema, ApnsPushConfigUpdateRequestSchema,
  ApnsPushConfigViewSchema, ApnsPushDestinationSchema, ApnsRegisteredDeviceSummarySchema,
  ApnsSilentBackgroundPayloadSchema, ApnsTestPushRequestSchema, ApnsTestPushResponseSchema,
  AppleHealthActivateRequestSchema, AppleHealthActivateResponseSchema, AppleHealthBaselinesSchema, AppleHealthBodySampleInputV2Schema,
  AppleHealthDailyMetricInputV2Schema, AppleHealthExtConfigSchema, AppleHealthExtConfigUpdateSchema, AppleHealthOwnerConfigSchema,
  AppleHealthProfilePatchRequestSchema, AppleHealthProfileRollbackRequestSchema, AppleHealthProfileSchema,
  AppleHealthSourceSyncStateV2Schema, AppleHealthSyncBatchResponseV2Schema, AppleHealthSyncBatchV2Schema,
  AppleHealthTimeseriesSampleSchema, AppleHealthWorkoutInputV2Schema,
  AppleHealthClearEpochConflictSchema, AppleHealthClearResponseSchema, AppleHealthDailyMetricInputSchema,
  AppleHealthOwnerConfigUpdateSchema, AppleHealthOwnerStatusSchema, AppleHealthSourceSyncStateSchema,
  AppleHealthSyncBatchResponseSchema, AppleHealthSyncBatchSchema, MobileLiveActivityRegisterRequestSchema,
  MobilePushRegisterRequestSchema, MobilePushRegisterResponseSchema, MobilePushRegisterWireRequestSchema, MobilePushStatusViewSchema,
  MainCheckinCreateInputSchema, MainCheckinListResponseSchema, MainCheckinScheduleSpecSchema, MainCheckinSchema, MainCheckinUpdateInputSchema,
  SENSITIVE_TEXT_REDACTION, buildMainCheckinOccurrenceKey, escapeUntrustedText, isAutonomousCoordinatorPromptText,
  isInternalCoordinatorPromptText, redactSensitiveText,
  notificationCollapseId, sha256Hex,
  type AssistantWorkspaceSnapshot, type ClientPresenceMessage, type ClientPresenceState,
  type ClientToHubMessage, type ConnectorSourceStatus, type HubToClientMessage,
  type MobileConnectionMetadata, type MobileHubCapability,
  type MainSessionNotificationEvent,
} from "@kulo/protocol";
import { isProtectedAcpPath, nativeAgentEnvironment } from "../packages/env/src/external-agent-drivers.js";
import {
  buildCoreStateProtectedPaths, KULO_CORE_STATE_SENSITIVE_NAMES, KULO_INTERNAL_SECRET_ENV_RE, stripBlockedEnv,
} from "../packages/env/src/trusted-execution.js";

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../packages/protocol/fixtures/${name}.json`, import.meta.url), "utf8"));
}

const v2Fixtures = [
  ["v2-sync-state", AppleHealthSourceSyncStateV2Schema],
  ["v2-ingest-batch", AppleHealthSyncBatchV2Schema],
  ["v2-source-activate", AppleHealthActivateRequestSchema],
  ["v2-profile", AppleHealthProfileSchema],
] as const;

const fixtures = [
  ["apns-register", MobilePushRegisterRequestSchema],
  ["apns-alert-payload", ApnsAlertPayloadSchema],
  ["apns-collapse-ids", ApnsCollapseIdVectorsSchema],
  ["la-start", ApnsLiveActivityStartPayloadSchema],
  ["la-update", ApnsLiveActivityUpdatePayloadSchema],
  ["health-sync-batch", AppleHealthSyncBatchSchema],
  ["health-sync-state", AppleHealthSourceSyncStateSchema],
  ["health-409-clear-epoch", AppleHealthClearEpochConflictSchema],
  ...v2Fixtures,
] as const;

describe("golden JSON shared with KuloCore", () => {
  const mobileFixtures = new URL("../../kulo-mobile/ios/Packages/KuloCore/Tests/KuloCoreTests/Fixtures/", import.meta.url);
  it.skipIf(!existsSync(mobileFixtures)).each(v2Fixtures)("matches KuloCore fixture %s byte for byte", (name) => {
    const local = new URL(`../packages/protocol/fixtures/${name}.json`, import.meta.url);
    expect(readFileSync(local).equals(readFileSync(new URL(`${name}.json`, mobileFixtures)))).toBe(true);
  });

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
      activeLiveActivityCount: 0, updatedAt: 1000, route: "pushRelay" as const, e2eeStatus: "ready" as const };
    const view = { canManageApnsCredentials: true, vaultAvailable: true, contentPreview: "none",
      pushRelayEnabled: true, relayPolicy: { enabled: true, origin: "https://push-relay.kulo.dev" },
      registeredDevices: [summary] };
    expect(ApnsPushConfigViewSchema.parse(view)).toStrictEqual(view);
    expect(ApnsRegisteredDeviceSummarySchema.safeParse({ ...summary, tokenPrefix: "a".repeat(64) }).success).toBe(false);
    expect(ApnsRegisteredDeviceSummarySchema.safeParse({ ...summary, apnsToken: "a".repeat(64) }).success).toBe(false);
    expect(ApnsPushConfigViewSchema.safeParse({ ...view, proxyUrl: "http://proxy.example.invalid:8080" }).success).toBe(false);
    expect(ApnsPushConfigViewSchema.safeParse({ ...view, privateKeyPem: "example" }).success).toBe(false);
    expect(ApnsPushConfigViewSchema.safeParse({ ...view, keyId: "ABCD012345" }).success).toBe(false);
    expect(ApnsPushConfigUpdateRequestSchema.parse({ pushRelayEnabled: true, contentPreview: "full" })).toEqual({ pushRelayEnabled: true, contentPreview: "full" });
    expect(ApnsPushConfigUpdateRequestSchema.safeParse({ enabled: false, proxyUrl: null }).success).toBe(false);
    expect(ApnsPushConfigUpdateRequestSchema.safeParse({ privateKeyPem: "example" }).success).toBe(false);
    const status = { apnsConfigured: false, apnsReady: true, sandboxReady: false, productionReady: false,
      deviceRegistered: true, supportsLiveActivities: false, hasPushToStartToken: false, activeLiveActivityCount: 0,
      directReady: false, activeRoute: "pushRelay" as const };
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

describe("HealthKit v2 wire contracts", () => {
  const localDate = "2026-12-01";
  const computedAt = Date.UTC(2026, 11, 1);
  const hkUuid = "00000000-0000-4000-8000-000000000001";
  const day = { localDate, timezone: "UTC", computedAt };
  const baseBatch = { protocolVersion: 2, batchId: hkUuid, contentHash: "fixture", sourceKind: "ios", clearEpoch: 4, syncedAt: computedAt };
  const bucket = { ...day, metric: "hr_5m", bucketStartMs: computedAt, resolutionSec: 300, unit: "bpm", valAvg: 72 };

  it("keeps extension settings out of the frozen v1 owner config", () => {
    const owner = { enabled: true, aiAccessEnabled: false, retentionDays: 30, allowedCategories: [...APPLE_HEALTH_CATEGORIES] };
    expect(AppleHealthOwnerConfigSchema.parse(owner)).toStrictEqual(owner);
    expect(AppleHealthOwnerConfigSchema.safeParse({ ...owner, allowedCategories: [...owner.allowedCategories, "lifestyle"] }).success).toBe(false);
    expect(AppleHealthOwnerConfigSchema.safeParse({ ...owner, sourceState: "receiving" }).success).toBe(false);
    expect(AppleHealthExtConfigSchema.parse({ futureSetting: true })).toStrictEqual({
      extAllowedCategories: ["lifestyle"], sourceState: "never_configured", aiAccessSetBy: "unset", consentRevision: 0, hotTimeseriesDays: 30,
    });
    expect(AppleHealthExtConfigUpdateSchema.parse({ sourceState: "owner_paused" })).toStrictEqual({ sourceState: "owner_paused" });
  });

  it("enforces the canonical unit, aggregation mode and bounds on every daily statistic", () => {
    const metrics = [
      ["steps", "activity", "count", true], ["active_energy_kcal", "activity", "kcal", true],
      ["basal_energy_kcal", "activity", "kcal", true], ["distance_walking_running_m", "activity", "m", true],
      ["flights_climbed", "activity", "count", true], ["exercise_minutes", "activity", "min", true], ["stand_minutes", "activity", "min", true],
      ["heart_rate_bpm", "heart", "bpm", false], ["resting_heart_rate_bpm", "heart", "bpm", false],
      ["walking_heart_rate_avg_bpm", "heart", "bpm", false], ["hr_recovery_1m_bpm", "heart", "bpm", false],
      ["hrv_sdnn_ms", "heart", "ms", false], ["vo2_max", "heart", "ml_kg_min", false],
      ["respiratory_rate_rpm", "vitals", "rpm", false], ["spo2_pct", "vitals", "pct", false],
      ["sleeping_wrist_temp_c", "vitals", "degC", false], ["sleep_breathing_disturbances", "vitals", "count", false],
      ["bp_systolic_mmhg", "vitals", "mmHg", false], ["bp_diastolic_mmhg", "vitals", "mmHg", false],
      ["blood_glucose_mg_dl", "vitals", "mg_dl", false], ["daylight_minutes", "lifestyle", "min", true],
      ["env_audio_db", "lifestyle", "dBASPL", false], ["headphone_audio_db", "lifestyle", "dBASPL", false],
      ["dietary_water_ml", "lifestyle", "ml", true], ["mindful_minutes", "lifestyle", "min", true],
      ["state_of_mind_valence", "lifestyle", "score", false],
    ] as const;
    expect(new Set(APPLE_HEALTH_DAILY_METRIC_KEYS_V2)).toEqual(new Set(metrics.map(([key]) => key)));
    const signedAndTemperatureCases: Record<string, { valid: number[]; invalid: number[] }> = {
      state_of_mind_valence: { valid: [-1, -0.5, 1], invalid: [-1.1, 1.1] },
      sleeping_wrist_temp_c: { valid: [20, 45], invalid: [19, 46] },
    };
    for (const [metric, category, unit, isCumulative] of metrics) {
      expect(APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric]).toMatchObject({ category, unit, isCumulative });
      const row = { ...day, metric, category, unit };
      expect(AppleHealthDailyMetricInputV2Schema.safeParse({ ...row, category: "body" }).success).toBe(false);
      expect(AppleHealthDailyMetricInputV2Schema.safeParse({ ...row, unit: "other" }).success).toBe(false);
      const { valid, invalid } = signedAndTemperatureCases[metric] ?? { valid: [0, 1], invalid: [-0.1] };
      for (const field of ["sum", "avg", "min", "max", "latest"]) {
        for (const value of valid) {
          const sample = { ...row, [field]: value };
          expect(AppleHealthDailyMetricInputV2Schema.parse(sample)).toStrictEqual(sample);
        }
        for (const value of [...invalid, Infinity, NaN]) {
          expect(AppleHealthDailyMetricInputV2Schema.safeParse({ ...row, [field]: value }).success, `${metric}.${field} = ${value}`).toBe(false);
        }
      }
    }
  });

  it("accepts the five body metrics at both limits and rejects wrong units or out-of-range values", () => {
    const metrics = [
      ["body_mass_kg", "kg", 1, 500], ["body_fat_pct", "pct", 0, 100], ["height_cm", "cm", 30, 280],
      ["bmi", "count", 5, 120], ["lean_body_mass_kg", "kg", 1, 400],
    ] as const;
    expect(new Set(APPLE_HEALTH_BODY_METRICS_V2)).toEqual(new Set(metrics.map(([key]) => key)));
    for (const [metric, unit, min, max] of metrics) {
      const row = { hkUuid, timezone: "UTC", measuredAtMs: computedAt, metric, unit };
      for (const value of [min, max]) expect(AppleHealthBodySampleInputV2Schema.parse({ ...row, value })).toEqual({ ...row, value });
      for (const value of [min - 0.01, max + 0.01, Infinity, NaN]) {
        expect(AppleHealthBodySampleInputV2Schema.safeParse({ ...row, value }).success, metric).toBe(false);
      }
      expect(AppleHealthBodySampleInputV2Schema.safeParse({ ...row, value: min, unit: unit === "kg" ? "cm" : "kg" }).success).toBe(false);
    }
  });

  it("distinguishes day-replaced buckets from UUID-addressable events and bounds each reading", () => {
    const event = { ...bucket, metric: "ecg_summary", resolutionSec: 0, unit: "summary" };
    expect(AppleHealthTimeseriesSampleSchema.parse(bucket)).toStrictEqual(bucket);
    expect(AppleHealthTimeseriesSampleSchema.safeParse({ ...bucket, hkUuid }).success).toBe(false);
    expect(AppleHealthTimeseriesSampleSchema.parse({ ...event, hkUuid })).toStrictEqual({ ...event, hkUuid });
    expect(AppleHealthTimeseriesSampleSchema.safeParse(event).success).toBe(false);
    expect(AppleHealthTimeseriesSampleSchema.safeParse({ ...event, hkUuid: "arbitrary" }).success).toBe(false);
    const mood = { ...event, hkUuid, metric: "state_of_mind_valence", unit: "score", valAvg: -0.1 };
    for (const field of ["valAvg", "valMin", "valMax"]) {
      for (const value of [-1, 1]) expect(AppleHealthTimeseriesSampleSchema.safeParse({ ...mood, [field]: value }).success).toBe(true);
      for (const value of [-1.1, 1.1]) expect(AppleHealthTimeseriesSampleSchema.safeParse({ ...mood, [field]: value }).success).toBe(false);
      expect(AppleHealthTimeseriesSampleSchema.safeParse({ ...bucket, [field]: -0.1 }).success).toBe(false);
    }
  });

  it("accepts metadata-only chunks with omitted or empty data arrays", () => {
    const coverage = [{ metric: "steps", category: "activity", status: "no_data", recent30dDays: 0 }];
    for (const metadata of [{ characteristics: { birthYear: null } }, { metricCoverage: coverage }]) {
      const payload = { ...baseBatch, ...metadata };
      expect(AppleHealthSyncBatchV2Schema.parse(payload)).toStrictEqual(payload);
      expect(AppleHealthSyncBatchV2Schema.parse({ ...payload, dailyMetrics: [] })).toStrictEqual({ ...payload, dailyMetrics: [] });
    }
  });

  it("shares a workout UUID across its dynamics, arbitrary metadata and HR series in the ingest fixture", () => {
    const batch = AppleHealthSyncBatchV2Schema.parse(readFixture("v2-ingest-batch"));
    const workout = batch.workouts!.find((row) => row.hkUuid === batch.workoutHrSeries![0]!.workoutHkUuid)!;
    expect(workout).toMatchObject({ avgPaceSecPerKm: expect.any(Number), metadata: expect.any(Object) });
    expect(AppleHealthWorkoutInputV2Schema.safeParse({ ...workout, endMs: workout.startMs - 1 }).success).toBe(false);
    for (const field of ["avgPaceSecPerKm", "avgCadenceSpm", "avgPowerW", "avgStrideLengthM", "avgGctMs", "avgVerticalOscCm", "elevationGainM"]) {
      expect(AppleHealthWorkoutInputV2Schema.safeParse({ ...workout, [field]: -1 }).success, field).toBe(false);
    }
    expect(batch.dailyMetrics?.find((row) => row.metric === "state_of_mind_valence")?.avg).toBeLessThan(0);
    expect(batch.dailyMetrics?.some((row) => row.metric === "sleeping_wrist_temp_c")).toBe(true);
    expect(batch.bodySamples?.some((row) => row.metric === "height_cm")).toBe(true);
    expect(batch.deletedUuids?.some((row) => row.domain === "timeseries")).toBe(true);
    expect(batch.timeseriesSamples).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "hr_5m", resolutionSec: 300 }),
      expect.objectContaining({ metric: "ecg_summary", resolutionSec: 0, hkUuid: expect.any(String), meta: expect.any(Object) }),
    ]));
    for (const rows of [batch.timeseriesClearedDays, batch.activitySummaries, batch.metricCoverage]) expect(rows?.length).toBeGreaterThan(0);
    expect(batch.characteristics).toBeDefined();
  });

  it("counts ordinary items, timeseries samples, workout points and serialized bytes independently", () => {
    const series = { workoutHkUuid: hkUuid, localDate, stepSec: 10, points: [] };
    const fixture = AppleHealthSyncBatchV2Schema.parse(readFixture("v2-ingest-batch"));
    const metric = fixture.dailyMetrics![0]!;
    const metrics = Array(249).fill(metric);
    const atItemLimit = { ...baseBatch, dailyMetrics: metrics, workoutHrSeries: [series] };
    expect(AppleHealthSyncBatchV2Schema.safeParse({ ...atItemLimit, timeseriesSamples: Array(600).fill(bucket) }).success).toBe(true);
    expect(AppleHealthSyncBatchV2Schema.safeParse({ ...atItemLimit, timeseriesSamples: Array(601).fill(bucket) }).success).toBe(false);
    for (const key of ["sleepSegments", "workouts", "bodySamples", "deletedUuids", "activitySummaries", "timeseriesClearedDays", "workoutHrSeries"] as const) {
      const mixedBatch = { ...baseBatch, dailyMetrics: metrics, [key]: [fixture[key]![0]] };
      expect(AppleHealthSyncBatchV2Schema.safeParse(mixedBatch).success, key).toBe(true);
      expect(AppleHealthSyncBatchV2Schema.safeParse({ ...mixedBatch, dailyMetrics: [...metrics, metric] }).success, key).toBe(false);
    }

    const points = Array.from({ length: 360 }, (_, i) => [i * 10, 100]);
    const workoutHrSeries = [...Array(27).fill({ ...series, points }), { ...series, points: points.slice(0, 279) }];
    const pointLimit = { ...baseBatch, workoutHrSeries, timeseriesSamples: [bucket] }; // 27 × 360 + 279 + 1
    expect(AppleHealthSyncBatchV2Schema.safeParse(pointLimit).success).toBe(true);
    expect(AppleHealthSyncBatchV2Schema.safeParse({ ...pointLimit, timeseriesSamples: [bucket, bucket] }).success).toBe(false);
    expect(AppleHealthSyncBatchV2Schema.safeParse({ ...baseBatch, workoutHrSeries: [{ ...series, points: [...points, [3600, 100]] }] }).success).toBe(false);

    const withNote = (note: string) => ({ ...baseBatch, timeseriesSamples: [{ ...bucket, meta: { note } }] });
    const room = APPLE_HEALTH_MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify(withNote("")));
    const note = "测".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    expect(AppleHealthSyncBatchV2Schema.safeParse(withNote(note)).success).toBe(true);
    expect(AppleHealthSyncBatchV2Schema.safeParse(withNote(note + "x")).success).toBe(false);
  });

  it("carries consent and v2 counters through strict activation and ingest acknowledgments", () => {
    const request = AppleHealthActivateRequestSchema.parse(readFixture("v2-source-activate"));
    expect(AppleHealthActivateRequestSchema.safeParse({ ...request, sourceDeviceId: "untrusted" }).success).toBe(false);
    const activated = { ok: true, protocolVersion: 2, sourceDeviceId: "phone", sourceState: "receiving", aiAccessSetBy: "phone_activate",
      consentRevision: 1, clearEpoch: 4, clearedAt: 0, allowedCategories: ["activity"], extAllowedCategories: ["lifestyle"],
      retentionDays: 90, hotTimeseriesDays: 30, alreadyActive: false, serverTimeMs: computedAt };
    expect(AppleHealthActivateResponseSchema.parse(activated)).toStrictEqual(activated);
    expect(AppleHealthActivateResponseSchema.safeParse({ ...activated, allowedCategories: ["lifestyle"] }).success).toBe(false);
    const accepted = { dailyMetrics: 1, sleepSegments: 0, workouts: 0, bodySamples: 0, deleted: 2, timeseriesSamples: 4,
      timeseriesClearedDays: 1, workoutHrSeries: 0, activitySummaries: 0, characteristicsUpdated: true, metricCoverageUpdated: 3 };
    const ack = { ok: true, protocolVersion: 2, batchId: hkUuid, duplicateBatch: false, clearEpoch: 4, clearedAt: 0,
      accepted, ignoredDisallowedCategoryCount: 0, serverTimeMs: computedAt };
    expect(AppleHealthSyncBatchResponseV2Schema.parse(ack)).toStrictEqual(ack);
    expect(AppleHealthSyncBatchResponseV2Schema.safeParse({ ...ack, accepted: { ...accepted, metricCoverageUpdated: false } }).success).toBe(false);
  });

  it("requires a CAS version and addresses individual profile items by stable ID", () => {
    const profile = AppleHealthProfileSchema.parse(readFixture("v2-profile"));
    const goal = profile.subjective.goals[0]!;
    const patch = { expectedSubjectiveVersion: profile.subjectiveVersion,
      goals: { update: [{ id: goal.id, patch: { status: "achieved" } }] },
      injuries: { removeIds: [profile.subjective.injuries[0]!.id] },
      customNotes: { add: [{ id: "note-new", text: "Try a different route", updatedAt: computedAt }] }, dietNotes: null };
    expect(AppleHealthProfilePatchRequestSchema.parse(patch)).toStrictEqual(patch);
    for (const invalid of [{ ...patch, expectedSubjectiveVersion: undefined }, { ...patch, goals: [goal] },
      { ...patch, goals: { update: [{ id: goal.id, patch: { id: "reassigned" } }] } }]) {
      expect(AppleHealthProfilePatchRequestSchema.safeParse(invalid).success).toBe(false);
    }
    expect(AppleHealthProfileRollbackRequestSchema.parse({ targetVersion: 0 })).toStrictEqual({ targetVersion: 0 });
    expect(AppleHealthProfileRollbackRequestSchema.safeParse({ expectedSubjectiveVersion: 4 }).success).toBe(false);
  });

  it("round-trips distinct cardio and strength baselines with insufficient history", () => {
    const entry = { localDate, valueToday: null, mean7d: null, mean30d: null, sd30d: null, mean90d: null, sd90d: null,
      zScore30d: null, validDays30d: 0, tzGraceActive: false, computedAt };
    const baselines = { asOfDate: localDate, tzGraceActive: false,
      entries: [{ ...entry, metric: "cardio_acwr" }, { ...entry, metric: "strength_acwr" }], anomalies: [] };
    expect(AppleHealthBaselinesSchema.parse(baselines)).toStrictEqual(baselines);
    expect(AppleHealthBaselinesSchema.safeParse({ ...baselines, entries: [{ ...entry, metric: "acwr" }] }).success).toBe(false);
  });
});

describe("main-session check-ins and sensitive text", () => {
  it("validates schedule boundaries and binds the occurrence to the plan version and conversation", () => {
    const daily = { kind: "daily", hour: 23, minute: 59, timezone: "UTC" };
    const weekly = { ...daily, kind: "weekly", daysOfWeek: [0, 6] };
    for (const schedule of [daily, weekly, { kind: "interval", everySeconds: 1800 }, { kind: "interval", everySeconds: 30 * 86400 }]) {
      expect(MainCheckinScheduleSpecSchema.parse(schedule)).toStrictEqual(schedule);
    }
    for (const schedule of [{ ...daily, hour: 24 }, { ...daily, minute: 60 }, { ...weekly, daysOfWeek: [7] },
      { ...daily, timezone: "Europe/UnknownCity" },
      { ...weekly, daysOfWeek: [] }, { ...weekly, daysOfWeek: Array(8).fill(0) }, { kind: "interval", everySeconds: 1799 },
      { kind: "interval", everySeconds: 30 * 86400 + 1 }]) {
      expect(MainCheckinScheduleSpecSchema.safeParse(schedule).success).toBe(false);
    }
    const plan = { id: "plan-42", version: 3, domain: "health", title: "Evening review", topicId: "topic-5",
      boundConversationId: 8, schedule: daily, instruction: "Review the day.", enabled: true, createdAt: 0, updatedAt: 100 };
    expect(MainCheckinSchema.parse(plan)).toStrictEqual(plan);
    expect(MainCheckinSchema.safeParse({ ...plan, domain: "general", lastOutcome: "silent_ok" }).success).toBe(true);
    expect(MainCheckinSchema.safeParse({ ...plan, boundConversationId: 0 }).success).toBe(false);
    expect(buildMainCheckinOccurrenceKey({ checkinId: plan.id, planVersion: plan.version, scheduledAtMs: 1200, boundConversationId: 8 }))
      .toBe("checkin:plan-42:v3:1200:8");
  });

  it("creates plans paused by default and keeps the conversation binding immutable on update", () => {
    const input = { domain: "general", topicId: "topic-2", boundConversationId: 12, title: "Morning review",
      instruction: "Review the upcoming tasks.", schedule: { kind: "interval", everySeconds: 86400 } };
    expect(MainCheckinCreateInputSchema.parse(input)).toStrictEqual({ ...input, enabled: false });
    expect(MainCheckinUpdateInputSchema.parse({ enabled: true })).toStrictEqual({ enabled: true });
    for (const update of [{ topicId: "root" }, { boundConversationId: 42 }, { nextRunAt: 0 }]) {
      expect(MainCheckinUpdateInputSchema.safeParse(update).success).toBe(false);
    }
    expect(MainCheckinListResponseSchema.parse({ checkins: [] })).toStrictEqual({ checkins: [] });
  });

  it("classifies the check-in marker as autonomous and neutralizes untrusted copies", () => {
    const marker = "[KULO_MAIN_CHECKIN] Review";
    expect(isInternalCoordinatorPromptText(marker)).toBe(true);
    expect(isAutonomousCoordinatorPromptText(marker)).toBe(true);
    expect(escapeUntrustedText(marker)).toBe("(KULO_MAIN_CHECKIN) Review");
    expect(isInternalCoordinatorPromptText(escapeUntrustedText(marker))).toBe(false);
    expectTypeOf<Pick<MainSessionNotificationEvent, "privateContext">>().toEqualTypeOf<{ privateContext?: boolean }>();
  });

  it("redacts bare Xunji tokens at the minimum suffix length", () => {
    expect(redactSensitiveText("Before xjllm_Ab-1_9Cd after")).toBe(`Before ${SENSITIVE_TEXT_REDACTION} after`);
    expect(redactSensitiveText("Before xjllm_1234567 after")).toBe("Before xjllm_1234567 after");
  });
});

describe("mobile discovery and WebSocket contracts", () => {
  it("advertises the same versioned capabilities and accepts explicit mobile presence", () => {
    expect([APNS_PUSH_CAPABILITY, CLIENT_PRESENCE_CAPABILITY, APPLE_HEALTH_CAPABILITY, PUSH_RELAY_CAPABILITY, CLOUD_P2P_CAPABILITY])
      .toEqual(["push-v1", "presence-v1", "apple-health-v1", "push-relay-v1", "cloud-p2p-v1"]);
    expect(MOBILE_HUB_CAPABILITIES).toEqual([APNS_PUSH_CAPABILITY, CLIENT_PRESENCE_CAPABILITY, APPLE_HEALTH_CAPABILITY, PUSH_RELAY_CAPABILITY, CLOUD_P2P_CAPABILITY]);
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
    expectTypeOf<MobileHubCapability>().toEqualTypeOf<"push-v1" | "presence-v1" | "apple-health-v1" | "push-relay-v1" | "cloud-p2p-v1">();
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
