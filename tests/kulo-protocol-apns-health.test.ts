import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as P from "@kulo/protocol";
import { isProtectedAcpPath, nativeAgentEnvironment } from "../packages/env/src/external-agent-drivers.js";
import {
  KULO_CORE_STATE_SENSITIVE_NAMES,
  KULO_INTERNAL_SECRET_ENV_RE,
  buildCoreStateProtectedPaths,
  stripBlockedEnv,
} from "../packages/env/src/trusted-execution.js";
import { stubEnv } from "./helpers/temp-env.js";

type Schema = { safeParse(v: unknown): { success: boolean } };
const ok = (s: Schema, v: unknown, msg?: string) => expect(s.safeParse(v).success, msg).toBe(true);
const bad = (s: Schema, v: unknown, msg?: string) => expect(s.safeParse(v).success, msg).toBe(false);
const readFix = (n: string): unknown =>
  JSON.parse(readFileSync(new URL(`../packages/protocol/fixtures/${n}.json`, import.meta.url), "utf8"));

const V2_FIXTURES = [
  ["v2-sync-state", P.AppleHealthSourceSyncStateV2Schema],
  ["v2-ingest-batch", P.AppleHealthSyncBatchV2Schema],
  ["v2-source-activate", P.AppleHealthActivateRequestSchema],
  ["v2-profile", P.AppleHealthProfileSchema],
] as const;

const ALL_FIXTURES = [
  ["apns-register", P.MobilePushRegisterRequestSchema],
  ["apns-alert-payload", P.ApnsAlertPayloadSchema],
  ["apns-collapse-ids", P.ApnsCollapseIdVectorsSchema],
  ["la-start", P.ApnsLiveActivityStartPayloadSchema],
  ["la-update", P.ApnsLiveActivityUpdatePayloadSchema],
  ["health-sync-batch", P.AppleHealthSyncBatchSchema],
  ["health-sync-state", P.AppleHealthSourceSyncStateSchema],
  ["health-409-clear-epoch", P.AppleHealthClearEpochConflictSchema],
  ...V2_FIXTURES,
] as const;

describe("APNs & HealthKit golden fixtures, identifiers, and payloads", () => {
  const mobileDir = new URL(
    "../../kulo-mobile/ios/Packages/KuloCore/Tests/KuloCoreTests/Fixtures/",
    import.meta.url,
  );

  it.skipIf(!existsSync(mobileDir)).each(V2_FIXTURES)("matches KuloCore fixture %s", (name) => {
    const local = new URL(`../packages/protocol/fixtures/${name}.json`, import.meta.url);
    expect(readFileSync(local).equals(readFileSync(new URL(`${name}.json`, mobileDir)))).toBe(true);
  });

  it("round-trips golden fixtures, collapse-id vectors, SHA-256, and APNs schemas", () => {
    for (const [name, schema] of ALL_FIXTURES) {
      const wire = readFix(name);
      const parsed = schema.parse(wire);
      expect(parsed, name).toStrictEqual(wire);
      const re = schema.parse(JSON.parse(JSON.stringify(parsed)));
      expect(JSON.stringify(re)).toBe(JSON.stringify(parsed));
    }

    const { cases } = P.ApnsCollapseIdVectorsSchema.parse(readFix("apns-collapse-ids"));
    const ctrl = /[\x00-\x1f\x7f]/;
    const cov = new Set<string>();
    for (const { kind, id, expected } of cases) {
      const raw = `${kind}.${id}`;
      const bytes = Buffer.byteLength(raw);
      const keep = id.length > 0 && !ctrl.test(raw) && bytes <= 64;
      const hash = createHash("sha256").update(raw, "utf8").digest("hex");
      const out = P.notificationCollapseId(kind, id);
      expect(out).toBe(expected);
      expect(out).toBe(keep ? raw : `${kind}.h.${hash.slice(0, 48)}`);
      expect(Buffer.byteLength(out)).toBeLessThanOrEqual(P.APNS_COLLAPSE_ID_MAX_BYTES);
      if (keep && bytes < 64) cov.add(kind);
      if (/^[\x20-\x7e]+$/.test(raw) && (bytes === 64 || bytes === 65)) cov.add(String(bytes));
      if (bytes > 64 && bytes > raw.length) cov.add("multibyte");
      if (ctrl.test(id)) cov.add("control");
      if (id === "") cov.add("empty");
    }
    expect(cov).toEqual(new Set(["hub", "blocked", "64", "65", "multibyte", "control", "empty"]));

    const shaList = ["", "abc", "通知🧡", "e\u0301", "a\x00b\x7f"];
    for (const n of [55, 56, 63, 64, 65, 119, 120, 128, 4096]) shaList.push("x".repeat(n));
    for (const s of shaList) {
      expect(P.sha256Hex(s)).toBe(createHash("sha256").update(s, "utf8").digest("hex"));
    }
    expect([P.APNS_COLLAPSE_ID_MAX_BYTES, P.APNS_MAX_PAYLOAD_BYTES]).toEqual([64, 4096]);

    // Registration, destinations, 4096B UTF-8 cap, LiveActivity events, config redaction
    const dev = P.MobilePushRegisterRequestSchema.parse(readFix("apns-register"));
    expect(P.MobilePushRegisterWireRequestSchema.parse(dev)).toEqual(dev);
    const watch = {
      environment: "sandbox",
      bundleId: "io.kulo.app.watchkitapp",
      platform: "watchos",
      companionDeviceId: "phone-id",
    };
    const wire = P.MobilePushRegisterWireRequestSchema.parse({ ...watch, token: dev.apnsToken });
    expect(wire).toEqual({ ...watch, apnsToken: dev.apnsToken });
    for (const o of [{ platform: "android" }, { companionDeviceId: "a/b" }, { token: "00" }, { apnsToken: dev.apnsToken }]) {
      bad(P.MobilePushRegisterWireRequestSchema, { ...watch, token: dev.apnsToken, ...o });
    }
    ok(P.MobileLiveActivityRegisterRequestSchema, {
      ticketId: "t7", activityId: "a3", pushToken: dev.apnsToken, environment: "sandbox",
    });
    for (const tok of ["", "123", "z".repeat(64), "ab", "0".repeat(258)]) {
      bad(P.MobilePushRegisterRequestSchema, { ...dev, apnsToken: tok });
    }
    ok(P.MobilePushRegisterResponseSchema, {
      registered: true, deviceId: "d1", environment: dev.environment, apnsConfigured: false,
      apnsReady: false, bundleIdMatches: true, liveActivitySupported: true, tokenGeneration: 1, updatedAt: 1000,
    });

    const alert = P.ApnsAlertPayloadSchema.parse(readFix("apns-alert-payload"));
    expect(alert.kulo.collapseId).toBe(P.notificationCollapseId("hub", alert.kulo.notificationId));
    const topic = { kind: "topic", hubId: "hub-1", topicId: "t2" };
    const task = { kind: "task", hubId: "hub-1", ticketId: "k3" };
    for (const dest of [topic, task]) {
      expect(P.ApnsPushDestinationSchema.parse(dest)).toStrictEqual(dest);
      ok(P.ApnsSilentBackgroundPayloadSchema, {
        aps: { "content-available": 1 },
        kulo: { v: 1, hubId: "hub-1", kind: "sync_hint", destination: dest, createdAt: 1000 },
      });
    }
    for (const x of ["kulo://topic/t2", { kind: "pair", hubId: "hub-1" }, { ...topic, url: "kulo://pair" }]) {
      bad(P.ApnsPushDestinationSchema, x);
    }
    const withBody = (b: string) => ({ ...alert, aps: { ...alert.aps, alert: { ...alert.aps.alert, body: b } } });
    const room = P.APNS_MAX_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(withBody("")));
    const maxBody = "测".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    ok(P.ApnsAlertPayloadSchema, withBody(maxBody));
    bad(P.ApnsAlertPayloadSchema, withBody(`${maxBody}x`));

    const start = P.ApnsLiveActivityStartPayloadSchema.parse(readFix("la-start"));
    const upd = P.ApnsLiveActivityUpdatePayloadSchema.parse(readFix("la-update"));
    const end = {
      aps: {
        event: "end", timestamp: upd.aps.timestamp, "dismissal-date": upd.aps.timestamp + 60,
        "content-state": { status: "Done", summary: "Done", needsAttention: false },
      },
    };
    expect(P.ApnsLiveActivityEndPayloadSchema.parse(end)).toStrictEqual(end);
    bad(P.ApnsLiveActivityEndPayloadSchema, upd);
    bad(P.ApnsLiveActivityUpdatePayloadSchema, start);

    const sum = {
      deviceId: "d1", deviceName: "iPad", environment: "sandbox", bundleId: "io.kulo.app",
      tokenPrefix: "1234abcd…", online: false, foreground: false, hasPushToStartToken: false,
      activeLiveActivityCount: 0, updatedAt: 1000, route: "pushRelay" as const, e2eeStatus: "ready" as const,
    };
    const view = {
      canManageApnsCredentials: true, vaultAvailable: true, contentPreview: "none",
      pushRelayEnabled: true, relayPolicy: { enabled: true, origin: "https://push-relay.kulo.dev" },
      registeredDevices: [sum],
    };
    expect(P.ApnsPushConfigViewSchema.parse(view)).toStrictEqual(view);
    bad(P.ApnsRegisteredDeviceSummarySchema, { ...sum, apnsToken: "a".repeat(64) });
    for (const leak of [{ proxyUrl: "http://x" }, { privateKeyPem: "pem" }, { keyId: "ABCD012345" }]) {
      bad(P.ApnsPushConfigViewSchema, { ...view, ...leak });
    }
    bad(P.ApnsPushConfigUpdateRequestSchema, { privateKeyPem: "x" });
    ok(P.MobilePushStatusViewSchema, {
      apnsConfigured: false, apnsReady: true, sandboxReady: false, productionReady: false,
      deviceRegistered: true, supportsLiveActivities: false, hasPushToStartToken: false,
      activeLiveActivityCount: 0, directReady: false, activeRoute: "pushRelay",
    });
    expect(P.ApnsTestPushRequestSchema.parse({})).toStrictEqual({});
    ok(P.ApnsTestPushResponseSchema, {
      results: [{ deviceId: "d1", deviceName: "iPad", environment: "sandbox", ok: false, status: 410 }],
    });
  });
});

describe("HealthKit v1/v2 wire contracts, check-ins, and execution boundaries", () => {
  const localDate = "2026-12-01";
  const computedAt = Date.UTC(2026, 11, 1);
  const hkUuid = "00000000-0000-4000-8000-000000000001";
  const baseV2 = { protocolVersion: 2, batchId: hkUuid, contentHash: "fx", sourceKind: "ios", clearEpoch: 4, syncedAt: computedAt };
  const bucket = { localDate, timezone: "UTC", computedAt, metric: "hr_5m", bucketStartMs: computedAt, resolutionSec: 300, unit: "bpm", valAvg: 72 };

  it("enforces v1/v2 daily, body, timeseries, batch caps, consent, profile, baselines, check-ins, tsc, and ACP guards", () => {
    expect(P.APPLE_HEALTH_DAILY_METRIC_KEYS).toHaveLength(13);
    expect(P.APPLE_HEALTH_DAILY_METRIC_KEYS_V2).toHaveLength(26);
    expect(P.APPLE_HEALTH_DEVICE_PRIORITY_KINDS).toEqual(["watch", "iphone", "mac_import", "ipad"]);
    expect([P.APPLE_HEALTH_MAX_BATCH_SAMPLES, P.APPLE_HEALTH_MAX_BATCH_BYTES]).toEqual([250, 1_500_000]);

    const b1 = P.AppleHealthSyncBatchSchema.parse(readFix("health-sync-batch"));
    const { clearEpoch: _c, ...noEpoch } = b1;
    bad(P.AppleHealthSyncBatchSchema, noEpoch);
    bad(P.AppleHealthSyncBatchSchema, { ...b1, sourceDeviceId: "spoof" });
    bad(P.AppleHealthSyncBatchSchema, { ...b1, sourceKind: "android" });
    bad(P.AppleHealthDailyMetricInputSchema, { localDate, metric: "steps", category: "heart", unit: "count", timezone: "UTC", computedAt });
    const conf = P.AppleHealthClearEpochConflictSchema.parse(readFix("health-409-clear-epoch"));
    expect(P.AppleHealthClearResponseSchema.parse({ ok: true, clearEpoch: conf.currentClearEpoch, clearedAt: conf.clearedAt }).ok).toBe(true);

    const st1 = P.AppleHealthSourceSyncStateSchema.parse(readFix("health-sync-state"));
    const owner = { enabled: true, aiAccessEnabled: false, retentionDays: 30, allowedCategories: [...P.APPLE_HEALTH_CATEGORIES] };
    bad(P.AppleHealthOwnerConfigSchema, { ...owner, allowedCategories: [...P.APPLE_HEALTH_CATEGORIES, "lifestyle"] });
    bad(P.AppleHealthOwnerConfigSchema, { ...owner, sourceState: "receiving" });
    bad(P.AppleHealthOwnerConfigUpdateSchema, { retentionDays: 2 });
    bad(P.AppleHealthSourceSyncStateSchema, { ...st1, aiAccessEnabled: true });
    ok(P.AppleHealthOwnerStatusSchema, { config: owner, clearEpoch: 0, clearedAt: 0, sources: [], totalDays: 0, totalWorkouts: 0, totalSleepNights: 0 });
    expect(P.AppleHealthExtConfigSchema.parse({ futureSetting: true })).toMatchObject({
      extAllowedCategories: ["lifestyle"], sourceState: "never_configured", consentRevision: 0,
    });
    expect(P.AppleHealthExtConfigUpdateSchema.parse({ sourceState: "owner_paused" })).toEqual({ sourceState: "owner_paused" });

    for (const metric of P.APPLE_HEALTH_DAILY_METRIC_KEYS_V2) {
      const def = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
      const row = { localDate, timezone: "UTC", computedAt, metric, category: def.category, unit: def.unit };
      const good = metric === "state_of_mind_valence" ? -0.5 : metric === "sleeping_wrist_temp_c" ? 36 : 1;
      const out = metric === "state_of_mind_valence" ? 1.1 : metric === "sleeping_wrist_temp_c" ? 19 : -0.1;
      ok(P.AppleHealthDailyMetricInputV2Schema, { ...row, avg: good }, metric);
      bad(P.AppleHealthDailyMetricInputV2Schema, { ...row, avg: out }, metric);
    }
    const bodyBounds = [
      ["body_mass_kg", "kg", 1, 500],
      ["body_fat_pct", "pct", 0, 100],
      ["height_cm", "cm", 30, 280],
      ["bmi", "count", 5, 120],
      ["lean_body_mass_kg", "kg", 1, 400],
    ] as const;
    expect(new Set(P.APPLE_HEALTH_BODY_METRICS_V2)).toEqual(new Set(bodyBounds.map(([m]) => m)));
    for (const [metric, unit, min, max] of bodyBounds) {
      const row = { hkUuid, timezone: "UTC", measuredAtMs: computedAt, metric, unit };
      ok(P.AppleHealthBodySampleInputV2Schema, { ...row, value: min });
      bad(P.AppleHealthBodySampleInputV2Schema, { ...row, value: max + 0.01 });
    }
    const ev = { ...bucket, metric: "ecg_summary", resolutionSec: 0, unit: "summary" };
    bad(P.AppleHealthTimeseriesSampleSchema, { ...bucket, hkUuid });
    bad(P.AppleHealthTimeseriesSampleSchema, ev);
    ok(P.AppleHealthTimeseriesSampleSchema, { ...ev, hkUuid });

    const b2 = P.AppleHealthSyncBatchV2Schema.parse(readFix("v2-ingest-batch"));
    bad(P.AppleHealthWorkoutInputV2Schema, { ...b2.workouts![0]!, avgPowerW: -1 });
    const series = { workoutHkUuid: hkUuid, localDate, stepSec: 10, points: [] };
    const at250 = { ...baseV2, dailyMetrics: Array(249).fill(b2.dailyMetrics![0]!), workoutHrSeries: [series] };
    ok(P.AppleHealthSyncBatchV2Schema, { ...at250, timeseriesSamples: Array(600).fill(bucket) });
    bad(P.AppleHealthSyncBatchV2Schema, { ...at250, timeseriesSamples: Array(601).fill(bucket) });
    const pts360 = Array.from({ length: 360 }, (_, i) => [i * 10, 100]);
    const at10k = {
      ...baseV2,
      workoutHrSeries: [...Array(27).fill({ ...series, points: pts360 }), { ...series, points: pts360.slice(0, 279) }],
      timeseriesSamples: [bucket],
    };
    ok(P.AppleHealthSyncBatchV2Schema, at10k);
    bad(P.AppleHealthSyncBatchV2Schema, { ...at10k, timeseriesSamples: [bucket, bucket] });
    const withNote = (note: string) => ({ ...baseV2, timeseriesSamples: [{ ...bucket, meta: { note } }] });
    const room = P.APPLE_HEALTH_MAX_BATCH_BYTES - Buffer.byteLength(JSON.stringify(withNote("")));
    const maxNote = "测".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    ok(P.AppleHealthSyncBatchV2Schema, withNote(maxNote));
    bad(P.AppleHealthSyncBatchV2Schema, withNote(`${maxNote}x`));

    const actReq = P.AppleHealthActivateRequestSchema.parse(readFix("v2-source-activate"));
    bad(P.AppleHealthActivateRequestSchema, { ...actReq, sourceDeviceId: "spoof" });
    const prof = P.AppleHealthProfileSchema.parse(readFix("v2-profile"));
    bad(P.AppleHealthProfilePatchRequestSchema, {
      expectedSubjectiveVersion: prof.subjectiveVersion,
      goals: { update: [{ id: prof.subjective.goals[0]!.id, patch: { id: "bad" } }] },
    });
    expect(P.AppleHealthProfileRollbackRequestSchema.parse({ targetVersion: 0 })).toEqual({ targetVersion: 0 });
    const bEnt = { localDate, valueToday: null, mean7d: null, mean30d: null, sd30d: null, mean90d: null, sd90d: null, zScore30d: null, validDays30d: 0, tzGraceActive: false, computedAt };
    ok(P.AppleHealthBaselinesSchema, { asOfDate: localDate, tzGraceActive: false, entries: [{ ...bEnt, metric: "cardio_acwr" }, { ...bEnt, metric: "strength_acwr" }], anomalies: [] });
    bad(P.AppleHealthBaselinesSchema, { asOfDate: localDate, tzGraceActive: false, entries: [{ ...bEnt, metric: "acwr" }], anomalies: [] });

    // Check-ins, redaction, WS types + tsc semantic check, ACP path & env guards
    const daily = { kind: "daily", hour: 23, minute: 59, timezone: "UTC" };
    expect(P.MainCheckinScheduleSpecSchema.parse(daily)).toStrictEqual(daily);
    for (const x of [{ ...daily, hour: 24 }, { ...daily, timezone: "Europe/UnknownCity" }, { kind: "interval", everySeconds: 1799 }]) {
      bad(P.MainCheckinScheduleSpecSchema, x);
    }
    const plan = { id: "p42", version: 3, domain: "health", title: "Evening", topicId: "t5", boundConversationId: 8, schedule: daily, instruction: "Review.", enabled: true, createdAt: 0, updatedAt: 100 };
    expect(P.MainCheckinSchema.parse(plan)).toStrictEqual(plan);
    expect(P.buildMainCheckinOccurrenceKey({ checkinId: "p42", planVersion: 3, scheduledAtMs: 1200, boundConversationId: 8 })).toBe("checkin:p42:v3:1200:8");
    expect(P.MainCheckinCreateInputSchema.parse({ domain: "general", topicId: "t2", boundConversationId: 12, title: "M", instruction: "R", schedule: { kind: "interval", everySeconds: 86400 } }).enabled).toBe(false);
    bad(P.MainCheckinUpdateInputSchema, { boundConversationId: 42 });
    expect(P.MainCheckinListResponseSchema.parse({ checkins: [] })).toEqual({ checkins: [] });

    const marker = "[KULO_MAIN_CHECKIN] Review";
    expect(P.isInternalCoordinatorPromptText(marker)).toBe(true);
    expect(P.isAutonomousCoordinatorPromptText(marker)).toBe(true);
    expect(P.isInternalCoordinatorPromptText(P.escapeUntrustedText(marker))).toBe(false);
    expect(P.redactSensitiveText("Before xjllm_Ab-1_9Cd after")).toBe(`Before ${P.SENSITIVE_TEXT_REDACTION} after`);
    expect(P.redactSensitiveText("Before xjllm_1234567 after")).toBe("Before xjllm_1234567 after");

    expect(P.MOBILE_HUB_CAPABILITIES).toEqual([
      P.APNS_PUSH_CAPABILITY, P.CLIENT_PRESENCE_CAPABILITY, P.APPLE_HEALTH_CAPABILITY, P.PUSH_RELAY_CAPABILITY, P.CLOUD_P2P_CAPABILITY,
      P.TARGETED_RETRY_CAPABILITY,
    ]);
    type HubSnapshot = Extract<P.HubToClientMessage, { type: "hub.snapshot" }>;
    type Adv = {
      supportsPresence?: boolean;
      capabilities?: string[];
    };
    expectTypeOf<Pick<P.MainSessionNotificationEvent, "privateContext">>().toEqualTypeOf<{ privateContext?: boolean }>();
    expectTypeOf<Pick<P.MobileConnectionMetadata, keyof Adv>>().toEqualTypeOf<Adv>();
    expectTypeOf<Pick<HubSnapshot, keyof Adv>>().toEqualTypeOf<Adv>();
    expectTypeOf<P.MobileHubCapability>().toEqualTypeOf<"push-v1" | "presence-v1" | "apple-health-v1" | "push-relay-v1" | "cloud-p2p-v1" | "targeted-retry-v1">();
    expectTypeOf<P.ClientPresenceState>().toEqualTypeOf<"foreground" | "background">();
    expectTypeOf<Extract<P.ClientToHubMessage, { type: "client.presence" }>>().toEqualTypeOf<P.ClientPresenceMessage>();
    type HealthFields = "appleHealth" | "appleHealthSnapshot" | "health" | "devices" | "otherActiveDevices"
      | "sourceDeviceId" | "sampleDays" | "totalDays" | "totalWorkouts" | "totalSleepNights"
      | "coverage" | "earliestDate" | "latestDate" | "importJob";
    expectTypeOf<Extract<keyof P.AssistantWorkspaceSnapshot, HealthFields>>().toBeNever();
    type HealthNamed = Extract<keyof P.AssistantWorkspaceSnapshot, `${string}Health${string}` | `${string}health${string}`>;
    expectTypeOf<Exclude<P.AssistantWorkspaceSnapshot[HealthNamed], boolean | undefined>>().toBeNever();
    expectTypeOf<P.AssistantWorkspaceSnapshot["sources"]>().toEqualTypeOf<P.ConnectorSourceStatus[]>();

    const filename = fileURLToPath(import.meta.url);
    const prog = ts.createProgram([filename], {
      noEmit: true, strict: true, noUncheckedIndexedAccess: true, skipLibCheck: true,
      module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2023, types: ["node"],
    });
    const diags = prog.getSemanticDiagnostics(prog.getSourceFile(filename)!);
    expect(diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);

    const stateDir = path.join(realpathSync(tmpdir()), "kulo-foundation-state");
    const prot = [
      "health.sqlite", "health.sqlite-wal", "health.sqlite-shm", "apns-config.json",
      "apns-devices.json", "apns-runtime-state.json", "health.sqlite.failover-paused",
      "health.sqlite.redaction-pending", "cache/apns-runtime-state.json", "cache/health-import",
    ];
    expect(KULO_CORE_STATE_SENSITIVE_NAMES).toEqual(expect.arrayContaining(prot));
    const paths = buildCoreStateProtectedPaths({ stateDir });
    for (const f of prot) expect(paths).toContain(path.join(stateDir, f));
    expect(buildCoreStateProtectedPaths({ stateDir: " " })).toEqual([]);
    for (const mode of ["sandboxed", "trusted"] as const) {
      for (const write of [false, true]) {
        for (const f of [...prot, "cache/health-import/job-5/staging.sqlite", "cache/health-import/job-6/导出.xml"]) {
          const t = path.join(stateDir, f);
          expect(isProtectedAcpPath(t, write, "codex", mode), f).toBe(true);
          expect(isProtectedAcpPath(t.replaceAll("/", "\\"), write, "codex", mode), f).toBe(true);
          if (process.platform === "darwin" || process.platform === "win32") {
            expect(isProtectedAcpPath(t.toUpperCase(), write, "codex", mode), f).toBe(true);
          }
        }
        for (const allowed of ["project/notes.md", "health.sqlite.backup-example", "apns-devices.json.example"]) {
          expect(isProtectedAcpPath(path.join(stateDir, allowed), write, "codex", mode), allowed).toBe(false);
        }
      }
    }
    const keys = ["KULO_APNS_PRIVATE_KEY_PEM", "KULO_APNS_PROXY_URL"];
    expect(stripBlockedEnv({ KULO_APNS_PRIVATE_KEY_PEM: "x", KULO_APNS_PROXY_URL: "y", LANG: "en_US.UTF-8" })).toEqual({ LANG: "en_US.UTF-8" });
    stubEnv({ KULO_APNS_PRIVATE_KEY_PEM: "fixture", KULO_APNS_PROXY_URL: "fixture" });
    for (const k of keys) expect(KULO_INTERNAL_SECRET_ENV_RE.test(k)).toBe(true);
    for (const trustMode of ["sandboxed", "trusted"] as const) {
      const env = nativeAgentEnvironment("codex", { trustMode });
      for (const k of keys) expect(Object.hasOwn(env, k), k).toBe(false);
    }
  });
});
