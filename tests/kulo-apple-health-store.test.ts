import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_ALL_CATEGORIES, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2, APPLE_HEALTH_CATEGORIES,
  APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2, APPLE_HEALTH_TIMESERIES_METRICS,
  AppleHealthClearEpochConflictSchema, AppleHealthOwnerStatusSchema, AppleHealthSyncBatchResponseSchema,
  AppleHealthSyncBatchResponseV2Schema, AppleHealthSyncBatchV2Schema, AppleHealthWorkoutInputSchema,
  type AppleHealthBodySampleInput, type AppleHealthDailyMetricInput, type AppleHealthOwnerConfig,
  type AppleHealthSleepSegmentInput, type AppleHealthSyncBatch, type AppleHealthSyncBatchV2,
  type AppleHealthTimeseriesSample, type AppleHealthWorkoutInput,
} from "@kulo/protocol";
import { APPLE_HEALTH_SCHEMA_V1 } from "../packages/hub/src/connectors/apple-health-schema.js";
import {
  APPLE_HEALTH_EXPORT_SOURCE_ID, AppleHealthSchemaVersionError, AppleHealthStore, type AppleHealthCommitSummary,
} from "../packages/hub/src/connectors/apple-health-store.js";

const date = "2026-04-03";
const instant = Date.parse(date + "T08:30:00Z");
const dayMs = 86_400_000;
const config = (): AppleHealthOwnerConfig => ({ enabled: true, aiAccessEnabled: false, allowedCategories: [...APPLE_HEALTH_CATEGORIES], retentionDays: 0 });
const daily = (sum: number, extra?: Partial<AppleHealthDailyMetricInput>): AppleHealthDailyMetricInput =>
  ({ localDate: date, metric: "steps", category: "activity", unit: "count", sum, timezone: "UTC", computedAt: instant, ...extra });
const batch = (extra?: Partial<AppleHealthSyncBatch>): AppleHealthSyncBatch =>
  ({ batchId: randomUUID(), contentHash: randomUUID(), clearEpoch: 0, sourceKind: "ios", syncedAt: instant, ...extra });
const workout = (): AppleHealthWorkoutInput =>
  ({ hkUuid: randomUUID(), activityType: "running", startMs: instant, endMs: instant + 1800_000, durationSec: 1800, timezone: "UTC" });
const body = (): AppleHealthBodySampleInput =>
  ({ hkUuid: randomUUID(), metric: "body_mass_kg", value: 70.25, unit: "kg", measuredAtMs: instant, timezone: "UTC" });
const sleep = (stage: AppleHealthSleepSegmentInput["stage"], start: string, end: string, timezone = "UTC"): AppleHealthSleepSegmentInput =>
  ({ hkUuid: randomUUID(), stage, startMs: Date.parse(start + "Z"), endMs: Date.parse(end + "Z"), timezone });
const v2 = (extra: Partial<AppleHealthSyncBatchV2> = {}): AppleHealthSyncBatchV2 => ({ ...batch(), protocolVersion: 2, ...extra });
const bucket = (index: number, computedAt = instant): AppleHealthTimeseriesSample => ({
  metric: "hr_5m", unit: "bpm", localDate: date, timezone: "UTC", bucketStartMs: instant + index * 300_000,
  resolutionSec: 300, valAvg: 65 + index, valMin: 62 + index, valMax: 70 + index, sampleCount: index + 1, computedAt,
});
const golden = AppleHealthSyncBatchV2Schema.parse(JSON.parse(fs.readFileSync(
  new URL("../packages/protocol/fixtures/v2-ingest-batch.json", import.meta.url), "utf8")));
const goldenDate = golden.activitySummaries![0]!.localDate;
const goldenWorkout = golden.workouts![0]!;
const legacyWorkout = AppleHealthWorkoutInputSchema.parse(Object.fromEntries(
  Object.entries(goldenWorkout).filter(([key]) => Object.hasOwn(AppleHealthWorkoutInputSchema.shape, key))));

describe("Apple Health SQLite", () => {
  let dir: string, store: AppleHealthStore;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-health-store-"));
    store = new AppleHealthStore(dir);
    vi.spyOn(Date, "now").mockReturnValue(instant);
  });
  afterEach(async () => { await store.close(); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

  function inspect<T>(fn: (db: DatabaseSync) => T, file = store.dbPath): T {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  }

  function stageRows(rows: [string, object][]): string {
    const file = path.join(dir, randomUUID() + ".sqlite");
    const stage = new DatabaseSync(file);
    try {
      stage.exec("CREATE TABLE import_rows(domain TEXT,payload TEXT)");
      for (const [domain, row] of rows) stage.prepare("INSERT INTO import_rows VALUES(?,?)").run(domain, JSON.stringify(row));
    } finally { stage.close(); }
    return file;
  }

  const publish = (rows: [string, object][], epoch = 0) => store.publishImport(stageRows(rows), epoch, config);
  const rows = (sql: string) => inspect(db => db.prepare(sql).all());
  const count = (table: string) => inspect(db => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n));

  function seedLegacy() {
    const db = new DatabaseSync(store.dbPath);
    try {
      db.exec(APPLE_HEALTH_SCHEMA_V1);
      db.exec(`
        UPDATE sync_meta SET clear_epoch=3, applied_clear_epoch=2, cleared_at=123 WHERE id=1;
        INSERT INTO health_sources(source_device_id, device_name, source_kind, enabled_categories, last_synced_at)
          VALUES ('phone','Phone','ios','["activity","sleep"]',${instant});
        INSERT INTO health_daily_metrics(local_date, metric, source_device_id, category, unit, sum_value,
          timezone, source_kind, priority_kind, source_origin, computed_at, updated_at)
          VALUES ('${date}','steps','phone','activity','count',47,'UTC','ios','iphone','healthkit',${instant},${instant});
        INSERT INTO health_sleep_segments(hk_uuid, local_wake_date, start_ms, end_ms, stage, timezone, source_device_id, source_origin)
          VALUES ('old-sleep','${date}',${instant - 30000},${instant},'asleep_core','UTC','phone','healthkit');
        INSERT INTO health_sample_sources(domain, hk_uuid, source_device_id) VALUES ('sleep','old-sleep','phone');
        INSERT INTO health_sleep_nights(local_wake_date, sleep_start_ms, sleep_end_ms, time_in_bed_sec, total_asleep_sec,
          core_sec, deep_sec, rem_sec, unspecified_asleep_sec, awake_sec) VALUES ('${date}',${instant - 30000},${instant},0,30,30,0,0,0,0);
      `);
    } finally { db.close(); }
  }

  it("creates privately on first write, enforces its connection pragmas and the per-device primary key", async () => {
    expect(AppleHealthOwnerStatusSchema.parse(store.getStatus(config())).sources).toEqual([]);
    expect(await store.backupTo(path.join(dir, "absent.sqlite"))).toBe(false);
    expect(fs.existsSync(store.dbPath)).toBe(false);
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    const first = await store.ingest("phone", batch({ dailyMetrics: [daily(100)] }), config);
    expect(AppleHealthSyncBatchResponseSchema.parse(first).accepted.dailyMetrics).toBe(1);
    const db = exec.mock.contexts[0] as DatabaseSync;
    for (const [pragma, value] of Object.entries({ journal_mode: "wal", synchronous: 1, secure_delete: 1, foreign_keys: 1 })) {
      expect(db.prepare("PRAGMA " + pragma).get()).toMatchObject({ [pragma]: value });
    }
    expect(db.prepare("PRAGMA busy_timeout").get()).toMatchObject({ timeout: 5000 });
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(store.dbPath).mode & 0o777).toBe(0o600);
    expect(inspect(conn => conn.prepare("PRAGMA table_info(health_daily_metrics)").all().filter(c => c.pk).map(c => c.name)))
      .toEqual(["local_date", "metric", "source_device_id"]);
  });

  it("rejects symlinks to a database, directory, or SQLite sidecar", async () => {
    const target = path.join(dir, "outside");
    fs.writeFileSync(target, "unchanged");
    fs.symlinkSync(target, store.dbPath);
    await expect(store.ingest("phone", batch(), config)).rejects.toThrow(/regular file/);
    fs.unlinkSync(store.dbPath);
    fs.symlinkSync(target, store.dbPath + "-wal");
    await expect(store.ingest("phone", batch(), config)).rejects.toThrow(/regular file/);
    fs.symlinkSync(dir, path.join(dir, "alias"));
    const alias = new AppleHealthStore(path.join(dir, "alias"));
    await expect(alias.clearAll()).rejects.toThrow(/directory/);
    await alias.close();
    expect(fs.readFileSync(target, "utf8")).toBe("unchanged");
  });

  it("resolves watch > iPhone > import > iPad at query time, including empty per-source tombstones", async () => {
    const winner = () => store.query("summary", { date }).dailyMetrics?.[0]?.sum;
    await store.ingest("phone", batch({ dailyMetrics: [daily(300)] }), config);
    await store.ingest("ipad", batch({ sourceKind: "ipados", dailyMetrics: [daily(1, { computedAt: instant + 99_000 })] }), config);
    expect(winner()).toBe(300);
    await store.ingest("ipad", batch({ sourceKind: "ipados", dailyMetrics: [daily(0, { empty: true, computedAt: instant + 100_000 })] }), config);
    expect(winner()).toBe(300);
    await store.ingest("ipad", batch({ sourceKind: "ipados", dailyMetrics: [daily(2)] }), config);
    expect(inspect(db => db.prepare("SELECT 1 FROM health_daily_metrics WHERE source_device_id='ipad'").get())).toBeUndefined();
    await store.ingest("ipad", batch({ sourceKind: "ipados", dailyMetrics: [daily(2, { computedAt: instant + 100_001 })] }), config);
    await publish([["daily", daily(200)]]);
    await store.ingest("watch", batch({ sourceKind: "watch", dailyMetrics: [daily(400)] }), config);
    expect(winner()).toBe(400);
    await store.deleteSource("watch");
    expect(winner()).toBe(300);
    await store.ingest("phone", batch({ dailyMetrics: [daily(0, { empty: true })] }), config);
    expect(winner()).toBe(200);
    await store.deleteSource(APPLE_HEALTH_EXPORT_SOURCE_ID);
    expect(winner()).toBe(2);
    expect(inspect(db => db.prepare("SELECT sample_count FROM health_daily_metrics").get()?.sample_count)).toBeNull();
  });

  it("uses sample count then value between sources at equal priority and ignores stale same-source aggregates", async () => {
    for (const [id, count, value] of [["a", 12, 10], ["b", 8, 90], ["c", 12, 15]] as const) {
      await store.ingest(id, batch({ dailyMetrics: [daily(value, { sampleCount: count })] }), config);
    }
    await store.ingest("c", batch({ dailyMetrics: [daily(1, { computedAt: instant - 1 })] }), config);
    expect(store.query("trends", { date }).series).toEqual([{ localDate: date, value: 15 }]);
  });

  it("deduplicates retries by device and epoch, rejects a changed hash, filters categories and rolls back a rejected batch", async () => {
    const onWrite = vi.fn();
    store.setOnWrite(onWrite);
    const policy = () => ({ ...config(), allowedCategories: ["activity" as const] });
    const a = batch({ dailyMetrics: [daily(30)], workouts: [workout()] });
    await expect(store.ingest("phone", a, policy)).resolves.toMatchObject({ duplicateBatch: false, ignoredDisallowedCategoryCount: 1 });
    await expect(store.ingest("phone", a, policy)).resolves.toMatchObject({ duplicateBatch: true });
    await expect(store.ingest("phone", { ...a, contentHash: "other" }, policy)).rejects.toMatchObject({ status: 409 });
    expect(onWrite).toHaveBeenCalledTimes(1);
    await store.ingest("ipad", a, policy);
    expect(onWrite).toHaveBeenCalledTimes(2);
    await expect(store.ingest("other", batch({ dailyMetrics: [daily(99)], workouts: [{ ...workout(), durationSec: undefined! }] }), config)).rejects.toThrow();
    expect(store.getStatus(config()).sources.map(s => s.sourceDeviceId)).toEqual(["ipad", "phone"]);
    expect(store.getStatus(config()).totalWorkouts).toBe(0);
  });

  it("preserves both epoch and cutoff across reopen, blocks same-day opaque recomputation and pre-clear samples", async () => {
    await store.ingest("phone", batch({ dailyMetrics: [daily(44)] }), config);
    const afterCommit = vi.fn();
    await expect(store.clearAll(1, afterCommit)).rejects.toMatchObject({ status: 409 });
    expect(afterCommit).not.toHaveBeenCalled();
    const cleared = await store.clearAll(0, afterCommit);
    expect(cleared).toEqual({ ok: true, clearEpoch: 1, clearedAt: instant });
    expect(afterCommit).toHaveBeenCalledOnce();
    const old = await store.ingest("phone", batch(), config).catch(err => err);
    expect(AppleHealthClearEpochConflictSchema.parse(old.body)).toMatchObject({ currentClearEpoch: 1, clearedAt: instant });
    expect(old.status).toBe(409);
    const wiped = store.getStatus(config());
    expect([wiped.totalDays, wiped.totalWorkouts, wiped.totalSleepNights, wiped.sources.length]).toEqual([0, 0, 0, 0]);
    await store.close();
    store = new AppleHealthStore(dir);
    const after = instant + 3600_000;
    await expect(store.ingest("phone", batch({ clearEpoch: 1,
      dailyMetrics: [daily(10, { computedAt: instant - 1 }), daily(20, { computedAt: after }),
        daily(30, { computedAt: after, localDate: "2026-04-02" })],
      sleepSegments: [sleep("asleep_core", "2026-04-03T08:00:00", "2026-04-03T09:00:00")],
      workouts: [{ ...workout(), startMs: instant - 100 }], bodySamples: [{ ...body(), measuredAtMs: instant - 1 }, body()],
    }), config)).resolves.toMatchObject({ clearEpoch: 1, filteredBeforeClearedAtCount: 6, accepted: { bodySamples: 1, dailyMetrics: 0 } });
    await publish([["daily", { ...daily(9, { computedAt: after }), earliestSampleMs: instant + 1 }]], 1);
    expect(store.query("summary", { date }).dailyMetrics?.[0]?.sum).toBe(9);
  });

  it("merges sleep intervals with independent in-bed union, stage precedence and segment-local wake dates", async () => {
    // 20:00–06:00 local UTC+8. The UTC date stays the same while the segment crosses local midnight.
    const seg = (stage: AppleHealthSleepSegmentInput["stage"], a: string, b: string) => sleep(stage, a, b, "Asia/Shanghai");
    const coarse = seg("asleep_unspecified", "2026-04-02T12:00:00", "2026-04-02T22:00:00");
    const bed = seg("in_bed", "2026-04-02T11:30:00", "2026-04-02T18:00:00");
    const moreBed = seg("in_bed", "2026-04-02T17:30:00", "2026-04-02T23:00:00");
    const core = seg("asleep_core", "2026-04-02T13:00:00", "2026-04-02T15:00:00");
    const awake = seg("awake", "2026-04-02T14:00:00", "2026-04-02T16:00:00");
    const deep = seg("asleep_deep", "2026-04-02T16:00:00", "2026-04-02T17:00:00");
    const rem = seg("asleep_rem", "2026-04-02T20:00:00", "2026-04-02T21:00:00");
    await store.ingest("phone", batch({ sleepSegments: [coarse, bed, moreBed] }), config);
    await store.ingest("watch", batch({ sourceKind: "watch", sleepSegments: [core, awake, deep, rem] }), config);
    expect(store.query("sleep", { date }).sleepNights).toMatchObject([{ localWakeDate: date, coreSec: 7200, remSec: 3600, deepSec: 3600,
      awakeSec: 3600, unspecifiedAsleepSec: 18_000, totalAsleepSec: 32_400, timeInBedSec: 41_400, efficiencyPct: 78.3 }]);
    await store.ingest("watch", batch({ deletedUuids: [{ domain: "sleep", hkUuid: core.hkUuid }] }), config);
    expect(store.query("sleep", { date }).sleepNights?.[0]).toMatchObject({ coreSec: 0, awakeSec: 7200, totalAsleepSec: 28_800 });
    await store.deleteSource("watch");
    expect(store.query("sleep", { date }).sleepNights?.[0]).toMatchObject({ awakeSec: 0, totalAsleepSec: 36_000 });
    await store.ingest("phone", batch({ deletedUuids: [coarse, bed, moreBed].map(row => ({ domain: "sleep", hkUuid: row.hkUuid })) }), config);
    expect(store.query("sleep", { date }).sleepNights).toEqual([]);
    const edge = sleep("awake", "2026-04-02T17:00:00", "2026-04-02T18:00:00", "invalid/zone");
    await store.ingest("phone", batch({ sleepSegments: [edge] }), config);
    expect(store.query("sleep", { date }).sleepNights?.[0]?.localWakeDate).toBe(date);
  });

  it("accepts a complete native day that starts exactly at the clear cutoff in the device timezone", async () => {
    vi.mocked(Date.now).mockReturnValue(Date.parse("2026-04-03T00:00:00+08:00"));
    const { clearEpoch } = await store.clearAll();
    const response = await store.ingest("phone", batch({ clearEpoch, dailyMetrics: [
      daily(1, { timezone: "Asia/Shanghai", localDate: "2026-04-02" }),
      daily(2, { timezone: "Asia/Shanghai" }),
    ] }), config);
    expect(response).toMatchObject({ filteredBeforeClearedAtCount: 1, accepted: { dailyMetrics: 1 } });
  });

  it.each(["export-first", "native-first"])("reconciles workouts and body fingerprints in %s order", async order => {
    const w = { ...workout(), activityType: "HKWorkoutActivityTypeTraditionalStrengthTraining" }, b = body();
    const importRows: [string, object][] = [["workouts", { ...w, hkUuid: "export:one", activityType: "traditional_strength_training" }], ["body", { ...b, hkUuid: "export:two" }]];
    if (order === "export-first") await publish(importRows);
    await store.ingest("phone", batch({ workouts: [w], bodySamples: [b] }), config);
    if (order === "native-first") await publish(importRows);
    for (const [table, key] of [["health_workouts", w.hkUuid], ["health_body_samples", b.hkUuid]]) {
      expect(inspect(db => db.prepare(`SELECT hk_uuid, source_origin FROM ${table}`).all())).toEqual([{ hk_uuid: key, source_origin: "healthkit" }]);
    }
    await store.ingest("ipad", batch({ sourceKind: "ipados", workouts: [w], bodySamples: [b] }), config);
    expect(store.query("workouts", { date, activityType: "traditionalStrengthTraining" }).workouts).toHaveLength(1);
    expect(store.getStatus(config()).sources.filter(s => s.sourceKind !== "mac_import").map(s => s.sampleDays)).toEqual([1, 1]);
    await store.deleteSource("phone");
    expect(store.getStatus(config()).totalWorkouts).toBe(1);
    expect(store.query("summary", { date }).bodySamples).toHaveLength(1);
    await store.ingest("ipad", batch({ deletedUuids: [{ domain: "workouts", hkUuid: w.hkUuid }, { domain: "body", hkUuid: b.hkUuid }] }), config);
    expect(store.getStatus(config()).totalDays).toBe(0);
  });

  it("scopes date invalidation and rerollup to the authenticated source, including self deletion", async () => {
    await store.ingest("phone", batch({ dailyMetrics: [daily(40)] }), config);
    await store.ingest("ipad", batch({ sourceKind: "ipados", dailyMetrics: [daily(2)] }), config);
    await store.ingest("phone", batch({ dailyMetrics: [daily(30)], deletedUuids: [{ domain: "daily", hkUuid: randomUUID(), localDate: date }] }), config);
    expect(store.query("summary", { date }).dailyMetrics?.[0]?.sum).toBe(30);
    await store.deleteSource("phone");
    expect(store.getSyncState("phone", config()).lastSyncedAt).toBeUndefined();
    expect(store.getStatus(config()).sources.map(s => s.sourceDeviceId)).toEqual(["ipad"]);
    expect(store.query("summary", { date }).dailyMetrics?.[0]?.sum).toBe(2);
    expect(inspect(db => db.prepare("SELECT DISTINCT source_device_id FROM health_sync_batches").all())).toEqual([{ source_device_id: "ipad" }]);
  });

  it("prunes all old sample domains, preserves recent data and enforces retention on ingest", async () => {
    const old = Date.parse("2025-04-01T05:00:00Z");
    const stale = batch({ dailyMetrics: [daily(30, { localDate: "2025-04-01" })],
      workouts: [{ ...workout(), startMs: old, endMs: old + 5_000 }],
      bodySamples: [{ ...body(), measuredAtMs: old }],
      sleepSegments: [sleep("awake", "2025-04-01T01:00:00", "2025-04-01T02:00:00")] });
    await store.ingest("phone", stale, config);
    expect(await store.prune(0)).toBe(0);
    await store.ingest("phone", batch({ dailyMetrics: [daily(40)] }), () => ({ ...config(), retentionDays: 90 }));
    expect(store.getStatus(config())).toMatchObject({ totalWorkouts: 0, totalSleepNights: 0, earliestDate: date, latestDate: date });
    await store.ingest("phone", { ...stale, batchId: randomUUID() }, config);
    expect(await store.prune(30)).toBeGreaterThan(0);
    for (const table of ["health_sleep_segments", "health_sleep_nights", "health_sleep_night_sources", "health_workouts", "health_body_samples"]) {
      expect(count(table), table).toBe(0);
    }
    expect(rows("SELECT local_date, sum_value FROM health_daily_metrics")).toEqual([{ local_date: date, sum_value: 40 }]);
    expect(inspect(db => db.prepare("SELECT count(*) n FROM health_sample_sources").get()?.n)).toBe(0);
  });

  it("rolls back an interrupted import, isolates reads until commit and rechecks consent and epoch", async () => {
    const file = stageRows(Array.from({ length: 300 }, (_, i): [string, object] => ["body", { ...body(), hkUuid: "export:" + i }]));
    const abort = new AbortController();
    const pending = store.publishImport(file, 0, config, abort.signal);
    await nextTurn();
    expect(store.getStatus(config()).sources).toEqual([]);
    expect(store.query("summary", { date }).bodySamples).toEqual([]);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(store.getStatus(config()).totalDays).toBe(0);

    let current = config();
    const narrowed = store.publishImport(file, 0, () => current);
    await nextTurn();
    current = { ...current, allowedCategories: ["activity"] };
    await expect(narrowed).rejects.toMatchObject({ status: 409, body: { error: "health_import_consent_changed" } });
    expect(store.getStatus(config()).sources).toEqual([]);
    await store.clearAll(0);
    await expect(store.publishImport(file, 0, config)).rejects.toMatchObject({ status: 409, body: { currentClearEpoch: 1 } });
    expect(store.getStatus(config()).totalDays).toBe(0);
  });

  it("restricts every query projection to allowed categories and the requested date range", async () => {
    const a = "2026-04-01", b = "2026-04-02";
    await store.ingest("phone", batch({ dailyMetrics: [daily(2, { localDate: a }), daily(5, { localDate: b }), daily(8)],
      workouts: [workout()], bodySamples: [body()], sleepSegments: [sleep("asleep_core", date + "T01:00:00", date + "T02:00:00")] }), config);
    expect(store.query("trends", { metric: "steps", days: 2, date }).series).toEqual([{ localDate: b, value: 5 }, { localDate: date, value: 8 }]);
    expect(store.query("trends", { metric: "steps", days: 2, date }).statistics).toEqual({ avg: 6.5, min: 5, max: 8, delta: 3 });
    expect(store.query("trends", { metric: "sleep_hours", date }).series).toEqual([{ localDate: date, value: 1 }]);
    expect(store.query("trends", { metric: "body_mass_kg", date }).series).toHaveLength(1);
    expect(store.query("summary", { date }, ["activity"])).toMatchObject({ sleepNights: [], workouts: [], bodySamples: [], coverage: { totalDays: 3 } });
    expect(store.query("trends", { metric: "sleep_hours", date }, [])).toMatchObject({ series: [], statistics: null, coverage: { totalDays: 0 } });
    expect(() => store.query("summary", { date: "2026-02-31" })).toThrow();
    expect(() => store.query("workouts", { limit: 101 })).toThrow();
  });

  it("backs up live WAL pages, reports actual I/O failures, and truncates WAL after erasure and vacuum", async () => {
    const marker = "UNIQUE_ERASURE_TEST_MARKER", dest = path.join(dir, "backup.sqlite");
    await store.ingest("phone", batch({ deviceName: marker, dailyMetrics: [daily(99)] }), config);
    expect(fs.statSync(store.dbPath + "-wal").size).toBeGreaterThan(0);
    await expect(store.backupTo(path.join(dir, "no-parent", "backup.sqlite"))).rejects.toThrow();
    expect(await store.backupTo(dest)).toBe(true);
    expect(inspect(db => db.prepare("SELECT device_name FROM health_sources").get()?.device_name, dest)).toBe(marker);
    expect(store.getClusterMeta()).toMatchObject({ clearTargetEpoch: 0, appliedClearEpoch: 0, schemaVersion: 2,
      sha256: createHash("sha256").update(fs.readFileSync(dest)).digest("hex") });
    await store.clearAll();
    expect(fs.statSync(store.dbPath + "-wal").size).toBe(0);
    expect(fs.readFileSync(store.dbPath).includes(marker)).toBe(false);
    expect(store.getClusterMeta()).toMatchObject({ clearTargetEpoch: 1, appliedClearEpoch: 1, clearedAt: instant });
  });

  it("leaves an absent database absent through reads, migration and maintenance", async () => {
    expect(store.getClusterMeta()).toBeUndefined();
    expect(store.getSyncState("phone", config()).clearEpoch).toBe(0);
    expect(store.getCoverage(APPLE_HEALTH_ALL_CATEGORIES)).toEqual({ totalDays: 0, syncedDevices: 0 });
    expect(store.withReadDb(db => db)).toBeUndefined();
    expect(store.query("workout_detail", { workoutId: "missing" })).toMatchObject({ hrSeries: [], trainingSessions: [] });
    expect(store.query("timeseries")).toMatchObject({ originalCount: 0, points: [] });
    expect(store.query("sleep_stages")).toMatchObject({ segments: [], sleepNights: [] });
    expect(store.query("activity_summaries")).toMatchObject({ summaries: [] });
    expect(store.query("cardio_events")).toMatchObject({ events: [] });
    expect(store.query("metric_coverage")).toMatchObject({ sources: [] });
    expect(await store.migrateIfNeeded()).toBe(false);
    expect(await store.prune(0)).toBe(0);
    expect(await store.pruneHotData()).toBe(0);
    expect(await store.runPendingPhysicalCleanup()).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("reads an on-disk v1 snapshot byte-for-byte untouched, then migrates once and preserves its records", async () => {
    seedLegacy();
    const before = fs.readFileSync(store.dbPath);
    const originals = rows("SELECT name FROM sqlite_schema WHERE type='table' AND name!='sync_meta'").map(({ name }) => {
      const columns = rows(`PRAGMA table_info(${name})`).map(c => c.name).join(",");
      const sql = `SELECT ${columns} FROM ${name}`;
      return { sql, data: rows(sql) };
    });
    const changed = vi.fn();
    store.setOnWrite(changed);
    const meta = { clearTargetEpoch: 3, appliedClearEpoch: 2, clearedAt: 123 };
    expect(store.getClusterMeta()).toMatchObject({ ...meta, schemaVersion: 1 });
    expect(AppleHealthOwnerStatusSchema.parse(store.getStatus(config()))).toMatchObject({ clearEpoch: 3, totalDays: 1, totalSleepNights: 1 });
    expect(store.getSyncState("phone", config()).lastSyncedAt).toBe(instant);
    expect(store.getCoverage(["sleep"])).toMatchObject({ totalDays: 1, syncedDevices: 1 });
    expect(store.withReadDb((db, version) => [version, db!.prepare("SELECT schema_version FROM sync_meta").get()?.schema_version]))
      .toEqual([1, 1]);
    expect(() => store.withReadDb(db => db!.exec("UPDATE sync_meta SET cleared_at=0"))).toThrow(/read.?only/i);
    expect(store.query("summary", { date })).toMatchObject({ dailyMetrics: [{ sum: 47 }], sleepNights: [{ totalAsleepSec: 30 }] });
    expect(store.query("sleep_stages", { date })).toMatchObject({ segments: [{ stage: "asleep_core" }] });
    expect(store.query("timeseries", { date })).toMatchObject({ points: [] });
    expect(store.query("workout_detail", { date, workoutId: "missing" })).toMatchObject({ hrSeries: [], trainingSessions: [] });
    expect(store.query("cardio_events", { date })).toMatchObject({ events: [] });
    expect(store.query("activity_summaries", { date })).toMatchObject({ summaries: [] });
    expect(() => store.query("metric_coverage", { date })).not.toThrow();
    expect(rows("SELECT schema_version FROM sync_meta")).toEqual([{ schema_version: 1 }]);
    expect(fs.readFileSync(store.dbPath).equals(before)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["health.sqlite"]);
    expect(changed).not.toHaveBeenCalled();

    expect(await store.migrateIfNeeded()).toBe(true);
    expect(store.getClusterMeta()).toMatchObject({ ...meta, schemaVersion: 2 });
    for (const { sql, data } of originals) expect(rows(sql), sql).toEqual(data);
    expect(rows("SELECT * FROM health_sleep_night_sources")).toEqual([{ local_wake_date: date, source_device_id: "phone" }]);
    expect(await store.migrateIfNeeded()).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
  });

  it("reads a checkpointed v2 file without changing its bytes or creating WAL sidecars, then sees live commits", async () => {
    await store.ingest("phone", batch({ dailyMetrics: [daily(1)] }), config);
    await store.close();
    store = new AppleHealthStore(dir);
    const before = fs.readFileSync(store.dbPath);
    expect(fs.readdirSync(dir)).toEqual(["health.sqlite"]);
    expect(store.query("trends", { date }).series).toEqual([{ localDate: date, value: 1 }]);
    expect(() => store.withReadDb(db => db!.exec("DELETE FROM health_daily_metrics"))).toThrow(/read.?only/i);
    expect(fs.readdirSync(dir)).toEqual(["health.sqlite"]);
    expect(fs.readFileSync(store.dbPath)).toEqual(before);
    const other = new AppleHealthStore(dir);
    try {
      await other.ingest("phone", batch({ dailyMetrics: [daily(2)] }), config);
      expect(store.query("trends", { date }).series).toEqual([{ localDate: date, value: 2 }]);
    } finally { await other.close(); }
    await store.ingest("phone", batch({ dailyMetrics: [daily(3)] }), config);
    expect(store.query("trends", { date }).series).toEqual([{ localDate: date, value: 3 }]);
    expect(() => store.withReadDb(db => db!.exec("DELETE FROM health_daily_metrics"))).toThrow(/read.?only/i);
  });

  it.each([["id INTEGER", "1", 0], ["id INTEGER,schema_version INTEGER", "1,3", 3]] as const)(
    "guards an incomplete metadata table before writing (%s)", async (columns, values, version) => {
      const db = new DatabaseSync(store.dbPath);
      try { db.exec(`CREATE TABLE sync_meta(${columns}); INSERT INTO sync_meta VALUES (${values});`); }
      finally { db.close(); }
      expect(() => store.getClusterMeta()).toThrow(AppleHealthSchemaVersionError);
      await expect(store.migrateIfNeeded()).rejects.toMatchObject({ name: "AppleHealthSchemaVersionError", foundVersion: version });
    });

  it.each([3n, 9_007_199_254_740_993n])("rejects an unsupported SQLite version %s on reads and migration", async version => {
    const db = new DatabaseSync(store.dbPath);
    try {
      db.exec(APPLE_HEALTH_SCHEMA_V1);
      db.prepare("UPDATE sync_meta SET schema_version=?").run(version);
    } finally { db.close(); }
    const before = fs.readFileSync(store.dbPath);
    expect(() => store.getClusterMeta()).toThrow(AppleHealthSchemaVersionError);
    expect(() => store.getStatus(config())).toThrow(AppleHealthSchemaVersionError);
    await expect(store.migrateIfNeeded()).rejects.toMatchObject({ name: "AppleHealthSchemaVersionError", foundVersion: Number(version) });
    expect(fs.readFileSync(store.dbPath).equals(before)).toBe(true);
  });

  it.each(["ingest", "publishImport", "deleteSource", "prune", "pruneHotData", "clearAll", "withWriteTransaction", "executeIdempotentWrite"] as const)(
    "migrates v1 before %s without an explicit startup migration", async command => {
      seedLegacy();
      switch (command) {
        case "ingest": await store.ingest("phone", v2({ clearEpoch: 3, characteristics: { birthYear: 1994 } }), config); break;
        case "publishImport": await publish([["characteristics", { birthYear: 1994 }]], 3); break;
        case "deleteSource": await store.deleteSource("phone"); break;
        case "prune": await store.prune(0); break;
        case "pruneHotData": await store.pruneHotData(); break;
        case "clearAll": await store.clearAll(3); break;
        case "withWriteTransaction": await store.withWriteTransaction(db => db.prepare("SELECT * FROM health_profile").get()); break;
        case "executeIdempotentWrite": await store.executeIdempotentWrite({ idempotencyKey: "migrate", action: "test", payload: {} },
          db => db.prepare("SELECT version FROM health_profile_revisions").all()); break;
      }
      expect(store.getClusterMeta()?.schemaVersion).toBe(2);
    });

  it("keeps v2 workout children, night physiology and source metadata across v1 updates", async () => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt);
    await store.ingest("phone", golden, config);
    await store.withWriteTransaction(db => {
      db.exec(`UPDATE health_sleep_nights SET avg_hr_bpm=60, min_hr_bpm=49, avg_resp_rate=12, avg_spo2_pct=98, wrist_temp_c=34;
        INSERT INTO health_training_sessions(id,canonical_session_id,source,local_date,timezone,fused_workout_hk_uuid,created_at,updated_at)
          VALUES ('session','session','manual','${goldenDate}','UTC','${goldenWorkout.hkUuid}',1,1);
        INSERT INTO health_training_workout_links(session_id,workout_hk_uuid,iou_score,fusion_method,created_at)
          VALUES ('session','${goldenWorkout.hkUuid}',1,'manual',1);`);
    });
    const response = await store.ingest("phone", batch({ workouts: [{ ...legacyWorkout, activeEnergyKcal: 321 }],
      sleepSegments: golden.sleepSegments, syncedAt: golden.syncedAt }), config);
    expect(AppleHealthSyncBatchResponseSchema.parse(response)).toEqual(response);
    expect(rows("SELECT * FROM health_workouts")).toMatchObject([{ active_energy_kcal: 321,
      avg_pace_sec_per_km: 360, avg_cadence_spm: 165, avg_power_w: 210, avg_stride_length_m: 1.01,
      avg_gct_ms: 252, avg_vertical_osc_cm: 8.2, elevation_gain_m: 32, metadata_json: JSON.stringify(goldenWorkout.metadata) }]);
    expect(rows("SELECT * FROM health_sleep_nights")).toMatchObject([{ primary_timezone: "UTC",
      avg_hr_bpm: 60, min_hr_bpm: 49, avg_resp_rate: 12, avg_spo2_pct: 98, wrist_temp_c: 34 }]);
    const [source] = rows("SELECT * FROM health_sources");
    expect(source).toMatchObject({ device_name: golden.deviceName, device_model: golden.deviceModel, collector_version: 2,
      platform_version: golden.platformVersion, timezone: golden.timezone });
    expect(JSON.parse(String(source!.metric_coverage_json))).toEqual(golden.metricCoverage);
    expect(JSON.parse(String(source!.enabled_categories))).toContain("lifestyle");
    expect(AppleHealthOwnerStatusSchema.parse(store.getStatus(config())).sources[0]?.enabledCategories).toEqual([...APPLE_HEALTH_CATEGORIES]);
    expect(rows("SELECT offset_sec,hr_bpm FROM health_workout_hr_samples ORDER BY offset_sec")).toEqual([
      { offset_sec: 0, hr_bpm: 120 }, { offset_sec: 900, hr_bpm: 150 }, { offset_sec: 1790, hr_bpm: 135 },
    ]);
    expect(rows("SELECT fused_workout_hk_uuid FROM health_training_sessions")).toEqual([{ fused_workout_hk_uuid: goldenWorkout.hkUuid }]);
    expect(count("health_training_workout_links")).toBe(1);
    expect(store.query("sleep", { date: goldenDate }).sleepNights).toMatchObject([{ avgHrBpm: 60, wristTempC: 34 }]);
    expect(store.query("workout_detail", { date: goldenDate, workoutId: goldenWorkout.hkUuid }).trainingSessions).toHaveLength(1);
    await store.deleteSource("phone");
    expect(count("health_workout_hr_samples")).toBe(0);
    expect(count("health_training_workout_links")).toBe(0);
    expect(rows("SELECT fused_workout_hk_uuid FROM health_training_sessions")).toEqual([{ fused_workout_hk_uuid: null }]);
  });

  it.each(["prune(0)", "pruneHotData(30)"])("keeps cold data and expires every hot domain with %s", async method => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt);
    await store.ingest("phone", golden, config);
    await store.executeIdempotentWrite({ idempotencyKey: "old", action: "write", payload: {} }, () => 42);
    const hot = ["health_timeseries_samples", "health_timeseries_tombstones", "health_workout_hr_samples", "health_sleep_segments", "health_write_receipts"];
    const cold = ["health_daily_metrics", "health_workouts", "health_body_samples", "health_activity_summaries",
      "health_sleep_nights", "health_sleep_night_sources", "health_characteristics", "health_sync_batches"];
    for (const table of [...hot, ...cold]) expect(count(table), table).toBeGreaterThan(0);
    const before = cold.map(count);
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt + 31 * dayMs);
    const removed = method === "prune(0)" ? await store.prune(0) : await store.pruneHotData(30);
    expect(removed).toBeGreaterThan(0);
    for (const table of hot) expect(count(table), table).toBe(0);
    expect(rows("SELECT DISTINCT domain FROM health_sample_sources ORDER BY domain")).toEqual([{ domain: "body" }, { domain: "workouts" }]);
    expect(cold.map(count)).toEqual(before);
    expect(await store.prune(0)).toBe(0);
    await store.prune(30);
    expect(count("health_characteristics")).toBe(1);
    for (const table of cold.filter(t => t !== "health_characteristics")) expect(count(table), table).toBe(0);
  });

  it.each(["ingest", "publishImport"])("commits an older backfill through %s with cold summaries and a 30-day hot window", async method => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt + 31 * dayMs);
    if (method === "ingest") await store.ingest("phone", golden, config);
    else await publish([["daily", golden.dailyMetrics![0]!], ["workouts", goldenWorkout], ["workout_hr", golden.workoutHrSeries![0]!],
      ["body", golden.bodySamples![0]!], ["timeseries", golden.timeseriesSamples![0]!], ["sleep", golden.sleepSegments![0]!],
      ["activity_summary", golden.activitySummaries![0]!]]);
    expect(count("health_timeseries_samples")).toBe(0);
    expect(count("health_timeseries_tombstones")).toBe(0);
    expect(count("health_workout_hr_samples")).toBe(0);
    expect(count("health_sleep_segments")).toBe(0);
    for (const table of ["health_daily_metrics", "health_workouts", "health_body_samples", "health_sleep_nights", "health_sleep_night_sources",
      "health_activity_summaries"]) expect(count(table), table).toBeGreaterThan(0);
    expect(await store.prune(0)).toBe(0);
  });

  it("preserves both sleep owners through hot pruning, recovers missing rollups, and erases the last cold owner", async () => {
    const segment = sleep("asleep_core", date + "T01:00:00", date + "T02:00:00");
    await store.ingest("phone", batch({ sleepSegments: [segment] }), config);
    await store.ingest("watch", batch({ sourceKind: "watch", sleepSegments: [segment] }), config);
    const owners = () => rows("SELECT DISTINCT source_device_id FROM health_dates WHERE category='sleep' ORDER BY source_device_id");
    expect(owners()).toEqual([{ source_device_id: "phone" }, { source_device_id: "watch" }]);
    await store.withWriteTransaction(db => {
      db.exec("DELETE FROM health_sleep_nights; DELETE FROM health_sleep_night_sources");
      db.exec("DELETE FROM health_sample_sources WHERE domain='sleep' AND source_device_id='phone'");
    });
    vi.mocked(Date.now).mockReturnValue(instant + 31 * dayMs);
    await store.pruneHotData(30);
    expect(count("health_sleep_segments")).toBe(0);
    expect(rows("SELECT total_asleep_sec FROM health_sleep_nights")).toEqual([{ total_asleep_sec: 3600 }]);
    expect(owners()).toEqual([{ source_device_id: "phone" }, { source_device_id: "watch" }]);
    expect(store.getCoverage(["sleep"])).toMatchObject({ syncedDevices: 2, totalDays: 1 });
    await store.deleteSource("watch");
    expect(store.getStatus(config()).totalSleepNights).toBe(1);
    expect(owners()).toEqual([{ source_device_id: "phone" }]);
    expect(store.getCoverage(["sleep"])).toMatchObject({ syncedDevices: 1 });
    await store.deleteSource("phone");
    expect(count("health_sleep_night_sources")).toBe(0);
    expect(store.getStatus(config()).totalSleepNights).toBe(0);
  });

  it("drops a sleep claim only after the source's last segment on that wake date disappears", async () => {
    const a = sleep("asleep_core", date + "T01:00:00", date + "T02:00:00");
    const b = sleep("asleep_deep", date + "T02:00:00", date + "T03:00:00");
    await store.ingest("phone", batch({ sleepSegments: [a, b] }), config);
    await store.ingest("watch", batch({ sourceKind: "watch", sleepSegments: [a, b] }), config);
    for (const [index, segment] of [a, b].entries()) {
      await store.ingest("phone", batch({ deletedUuids: [{ domain: "sleep", hkUuid: segment.hkUuid }] }), config);
      expect(count("health_sleep_night_sources")).toBe(2 - index);
      expect(count("health_sleep_segments")).toBe(2);
    }
    await store.ingest("watch", batch({ deletedUuids: [a, b].map(s => ({ domain: "sleep", hkUuid: s.hkUuid })) }), config);
    expect(count("health_sleep_night_sources")).toBe(0);
    expect(count("health_sleep_nights")).toBe(0);
  });

  it("ingests the frozen golden fixture, emits commit-scoped summaries and handles pure metadata tail chunks", async () => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt);
    const hook = vi.fn<(summary: AppleHealthCommitSummary) => void>();
    const perBatch = vi.fn((summary: AppleHealthCommitSummary) => {
      expect(count("health_sync_batches")).toBe(1);
      expect(summary.kind).toBe("ingest");
    });
    const writes = vi.fn();
    store.setOnWrite(writes);
    store.setOnCommit(hook);
    const response = await store.ingest("phone", golden, config, perBatch);
    expect(AppleHealthSyncBatchResponseV2Schema.parse(response)).toEqual(response);
    expect(response).toMatchObject({ protocolVersion: 2, duplicateBatch: false, ignoredDisallowedCategoryCount: 0, accepted: {
      dailyMetrics: 3, sleepSegments: 1, workouts: 1, bodySamples: 1, timeseriesSamples: 2, timeseriesClearedDays: 1,
      workoutHrSeries: 1, activitySummaries: 1, characteristicsUpdated: true, metricCoverageUpdated: 3, deleted: 0,
    } });
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ kind: "ingest", sourceDeviceId: "phone", clearEpoch: 0, isBackfill: true,
      affectedDates: expect.arrayContaining([goldenDate]), affectedSleepDates: [goldenDate], newWorkoutUuids: [goldenWorkout.hkUuid],
      workoutDates: [goldenDate], characteristicsUpdated: true, bodyUpdated: true }));
    expect((await store.ingest("phone", golden, config, perBatch)).duplicateBatch).toBe(true);
    expect(writes).toHaveBeenCalledOnce();
    expect(hook).toHaveBeenCalledOnce();
    expect(perBatch).toHaveBeenCalledOnce();

    const tail = v2({ characteristics: { biologicalSex: "other" }, metricCoverage: [], deviceModel: "Tail model", collectorVersion: 3 });
    expect(await store.ingest("phone", tail, config)).toMatchObject({ accepted: { characteristicsUpdated: true,
      metricCoverageUpdated: 0, dailyMetrics: 0, timeseriesSamples: 0, activitySummaries: 0 } });
    expect(count("health_sync_batches")).toBe(2);
    expect(rows("SELECT device_model,collector_version,metric_coverage_json FROM health_sources")).toEqual([
      { device_model: "Tail model", collector_version: 3, metric_coverage_json: "[]" },
    ]);
    expect(rows("SELECT birth_year,biological_sex FROM health_characteristics")).toEqual([{ birth_year: 1990, biological_sex: "other" }]);
    await store.ingest("phone", v2({ characteristics: { birthYear: null } }), config);
    expect(rows("SELECT birth_year,biological_sex FROM health_characteristics")).toEqual([{ birth_year: null, biological_sex: "other" }]);
    expect(hook).toHaveBeenLastCalledWith(expect.objectContaining({ affectedSleepDates: [], newWorkoutUuids: [], characteristicsUpdated: true, bodyUpdated: false }));
    await store.deleteSource("absent");
    expect(hook).toHaveBeenCalledTimes(3);
    await store.deleteSource("phone");
    expect(hook).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "delete_source", sourceDeviceId: "phone", clearEpoch: 0 }));
    await store.clearAll(0);
    expect(hook).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "clear", clearEpoch: 1 }));
  });

  it("accepts every v2 daily and body metric, including negative and zero values, with the exact units", async () => {
    const dailyMetrics = APPLE_HEALTH_DAILY_METRIC_KEYS_V2.map(metric => {
      const { category, unit, isCumulative } = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
      const value = metric === "state_of_mind_valence" ? -0.4 : metric === "sleeping_wrist_temp_c" ? 34 : 0;
      return { metric, category, unit, timezone: "UTC", localDate: date, computedAt: instant,
        ...(isCumulative ? { sum: value } : { avg: value }) };
    });
    const bodyValues = { body_mass_kg: 60.5, body_fat_pct: 16, height_cm: 160, bmi: 23.63, lean_body_mass_kg: 50.8 };
    const bodySamples = APPLE_HEALTH_BODY_METRICS_V2.map(metric => ({
      ...body(), metric, unit: APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[metric].unit, value: bodyValues[metric],
    }));
    const input = AppleHealthSyncBatchV2Schema.parse(v2({ dailyMetrics, bodySamples }));
    expect((await store.ingest("phone", input, config)).accepted).toMatchObject({ dailyMetrics: 26, bodySamples: 5 });
    const summary = store.query("summary", { date }, APPLE_HEALTH_ALL_CATEGORIES);
    expect(summary.dailyMetrics).toHaveLength(26);
    expect(summary.bodySamples).toHaveLength(5);
    for (const { metric, unit, sum, avg } of dailyMetrics) {
      expect(store.query("trends", { date, metric }, APPLE_HEALTH_ALL_CATEGORIES)).toMatchObject({ unit, series: [{ localDate: date, value: sum ?? avg }] });
    }
    for (const { metric, unit, value } of bodySamples) {
      expect(store.query("trends", { date, metric }, ["body"])).toMatchObject({ unit, series: [{ localDate: date, value }] });
    }
    const lifestyle = v2({ dailyMetrics: dailyMetrics.filter(r => r.category === "lifestyle") });
    expect((await store.ingest("narrowed", lifestyle, () => ({ ...config(), allowedCategories: ["activity"] }))).ignoredDisallowedCategoryCount).toBe(6);
    expect((await store.ingest("opt-out", lifestyle, () => ({ ...config(), extAllowedCategories: [] }))).accepted.dailyMetrics).toBe(0);
    expect((await store.ingest("opt-in", lifestyle, () => ({ ...config(), allowedCategories: [], extAllowedCategories: ["lifestyle"] }))).accepted.dailyMetrics).toBe(6);
  });

  it("joins same-generation bucket chunks, replaces older generations, and rejects stale data across tombstones", async () => {
    const put = (timeseriesSamples: AppleHealthTimeseriesSample[]) => store.ingest("phone", v2({ timeseriesSamples }), config);
    const starts = () => rows("SELECT bucket_start_ms FROM health_timeseries_samples ORDER BY bucket_start_ms").map(r => r.bucket_start_ms);
    await put([bucket(0), bucket(1)]);
    await put([bucket(2)]);
    expect(starts()).toEqual([0, 1, 2].map(i => bucket(i).bucketStartMs));
    await put([bucket(1, instant + 1), bucket(3, instant + 1), bucket(0, instant - 1)]);
    expect(starts()).toEqual([1, 3].map(i => bucket(i).bucketStartMs));
    expect((await put([bucket(0)])).accepted.timeseriesSamples).toBe(0);
    await put([bucket(4, instant + 1)]);
    expect(starts()).toEqual([1, 3, 4].map(i => bucket(i).bucketStartMs));
    const clearBuckets = (clearedAt: number) => store.ingest("phone", v2({ timeseriesClearedDays: [{ metric: "hr_5m", localDate: date, clearedAt }] }), config);
    await clearBuckets(instant);
    expect(starts()).toHaveLength(3);
    expect((await clearBuckets(instant + 2)).accepted.timeseriesClearedDays).toBe(1);
    await clearBuckets(instant - 1);
    expect(rows("SELECT deleted_at FROM health_timeseries_tombstones")).toEqual([{ deleted_at: instant + 2 }]);
    expect(starts()).toEqual([]);
    expect((await put([bucket(5, instant + 2)])).accepted.timeseriesSamples).toBe(0);
    expect((await put([bucket(5, instant + 3)])).accepted.timeseriesSamples).toBe(1);
    expect(count("health_timeseries_tombstones")).toBe(0);
    expect(starts()).toEqual([bucket(5).bucketStartMs]);
  });

  it("preserves eligible buckets with distinct computations in one group and excludes rows behind its persisted watermarks", async () => {
    const put = (timeseriesSamples: AppleHealthTimeseriesSample[]) => store.ingest("phone", v2({ timeseriesSamples }), config);
    const stored = () => rows("SELECT bucket_start_ms AS start, computed_at AS computed FROM health_timeseries_samples ORDER BY bucket_start_ms");
    const pair = (index: number, elapsed: number) => ({ start: bucket(index).bucketStartMs, computed: instant + elapsed });
    await put([bucket(0, instant + 10), bucket(1, instant + 10)]);
    const byGeneration = await put([bucket(0, instant + 9), bucket(2, instant + 11), bucket(3, instant + 12)]);
    expect(byGeneration.accepted.timeseriesSamples).toBe(2);
    expect(stored()).toEqual([pair(2, 11), pair(3, 12)]);
    await store.ingest("phone", v2({ timeseriesClearedDays: [{ metric: "hr_5m", localDate: date, clearedAt: instant + 13 }] }), config);
    const afterClear = await put([bucket(1, instant + 12), bucket(2, instant + 13), bucket(4, instant + 14), bucket(5, instant + 15)]);
    expect(afterClear.accepted.timeseriesSamples).toBe(2);
    expect(stored()).toEqual([pair(4, 14), pair(5, 15)]);
    expect(count("health_timeseries_tombstones")).toBe(0);
  });

  it("invalidates only this source's computed buckets, preserving discrete values of the same metric and other devices", async () => {
    const glucose = { ...bucket(0), metric: "blood_glucose_mg_dl" as const, unit: "mg_dl" };
    const raw = { ...glucose, hkUuid: randomUUID(), resolutionSec: 0 };
    await store.ingest("phone", v2({ timeseriesSamples: [glucose, raw] }), config);
    await store.ingest("watch", v2({ sourceKind: "watch", timeseriesSamples: [glucose] }), config);
    await store.ingest("phone", v2({ timeseriesClearedDays: [{ metric: glucose.metric, localDate: date, clearedAt: instant }] }), config);
    expect(rows("SELECT source_device_id,resolution_sec,hk_uuid FROM health_timeseries_samples ORDER BY source_device_id")).toEqual([
      { source_device_id: "phone", resolution_sec: 0, hk_uuid: raw.hkUuid }, { source_device_id: "watch", resolution_sec: 300, hk_uuid: null },
    ]);
    await store.deleteSource("phone");
    expect(rows("SELECT source_device_id FROM health_timeseries_samples")).toEqual([{ source_device_id: "watch" }]);
    expect(count("health_timeseries_tombstones")).toBe(0);
  });

  it("preserves imported dynamics, HR and training links when the native workout adopts the exported fingerprint", async () => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt);
    const exportUuid = "export:example-workout";
    await publish([["workouts", { ...goldenWorkout, hkUuid: exportUuid }],
      ["workout_hr", { ...golden.workoutHrSeries![0]!, workoutHkUuid: exportUuid }]]);
    await store.withWriteTransaction(db => {
      db.prepare(`INSERT INTO health_training_sessions
        (id,canonical_session_id,source,local_date,timezone,fused_workout_hk_uuid,created_at,updated_at)
        VALUES ('session','session','manual',?,'UTC',?,1,1)`).run(goldenDate, exportUuid);
      db.prepare(`INSERT INTO health_training_workout_links(session_id,workout_hk_uuid,iou_score,fusion_method,created_at)
        VALUES ('session',?,1,'manual',1)`).run(exportUuid);
    });
    await store.ingest("phone", batch({ workouts: [legacyWorkout] }), config);
    expect(rows("SELECT * FROM health_workouts")).toMatchObject([{ hk_uuid: goldenWorkout.hkUuid, source_device_id: "phone",
      source_origin: "healthkit", avg_pace_sec_per_km: 360, avg_power_w: 210, elevation_gain_m: 32 }]);
    const detail = store.query("workout_detail", { workoutId: goldenWorkout.hkUuid });
    expect(detail.workout?.metadata).toEqual(goldenWorkout.metadata);
    expect(detail.hrSeries).toEqual(golden.workoutHrSeries![0]!.points.map(([offsetSec, hrBpm]) => ({ offsetSec, hrBpm })));
    expect(rows("SELECT workout_hk_uuid FROM health_training_workout_links")).toEqual([{ workout_hk_uuid: goldenWorkout.hkUuid }]);
    expect(rows("SELECT fused_workout_hk_uuid FROM health_training_sessions")).toEqual([{ fused_workout_hk_uuid: goldenWorkout.hkUuid }]);
    expect(rows("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("allows the workout owner and authenticated co-owners to replace its curve", async () => {
    const parent = workout();
    const curve = (hr: number) => ({ workoutHkUuid: parent.hkUuid, localDate: date, stepSec: 10, points: [[0, hr] as [number, number]] });
    await store.ingest("phone", v2({ workouts: [parent], workoutHrSeries: [curve(110)] }), config);
    const unauthorized = await store.ingest("other", v2({ workoutHrSeries: [curve(170)] }), config);
    expect(unauthorized.accepted.workoutHrSeries).toBe(0);
    expect(rows("SELECT hr_bpm FROM health_workout_hr_samples")).toEqual([{ hr_bpm: 110 }]);
    const coowner = await store.ingest("watch", v2({ sourceKind: "watch", workouts: [parent], workoutHrSeries: [curve(130)] }), config);
    expect(coowner.accepted.workoutHrSeries).toBe(1);
    await store.deleteSource("phone");
    expect(rows("SELECT source_device_id FROM health_workouts")).toEqual([{ source_device_id: "watch" }]);
    expect(rows("SELECT hr_bpm FROM health_workout_hr_samples")).toEqual([{ hr_bpm: 130 }]);
  });

  it("resolves every hot metric's category for ingestion, tombstones and reads", async () => {
    const definitions = [
      ["hr_5m", "heart", "bpm"], ["hrv_sdnn_ms", "heart", "ms"], ["hr_recovery_1m_bpm", "heart", "bpm"],
      ["high_hr_event", "heart", "event"], ["low_hr_event", "heart", "event"], ["irregular_rhythm_event", "heart", "event"],
      ["ecg_summary", "heart", "summary"], ["respiratory_rate_rpm", "vitals", "rpm"], ["spo2_pct", "vitals", "pct"],
      ["bp_systolic_mmhg", "vitals", "mmHg"], ["bp_diastolic_mmhg", "vitals", "mmHg"], ["blood_glucose_mg_dl", "vitals", "mg_dl"],
      ["state_of_mind_valence", "lifestyle", "score"],
    ] as const;
    expect(definitions.map(([metric]) => metric).sort()).toEqual([...APPLE_HEALTH_TIMESERIES_METRICS].sort());
    const points = definitions.map(([metric, , unit], i) => ({
      localDate: date, bucketStartMs: instant + i, timezone: "UTC", metric, unit, computedAt: instant,
      ...(metric === "hr_5m" ? { resolutionSec: 300 } : { resolutionSec: 0, hkUuid: randomUUID() }),
    }));
    const report = v2({ timeseriesSamples: points, timeseriesClearedDays: points.map(({ metric }) => ({ metric, localDate: date, clearedAt: instant - 1 })) });
    expect(await store.ingest("phone", report, () => ({ ...config(), allowedCategories: ["heart"] }))).toMatchObject({
      accepted: { timeseriesSamples: 7, timeseriesClearedDays: 7 }, ignoredDisallowedCategoryCount: 12,
    });
    const otherDevice = points.map(p => ({ ...p, ...(p.resolutionSec === 0 ? { hkUuid: randomUUID() } : {}) }));
    await store.ingest("all", v2({ timeseriesSamples: otherDevice }), config);
    for (const [metric, category, unit] of definitions) {
      expect(store.query("timeseries", { date, metric, sourceDeviceId: "all" }, [category]))
        .toMatchObject({ unit, originalCount: 1, points: [{ bucketStartMs: otherDevice.find(p => p.metric === metric)!.bucketStartMs }] });
      expect(store.query("timeseries", { date, metric }, [category === "heart" ? "vitals" : "heart"]).points).toEqual([]);
    }
  });

  it.each(["deleteSource", "deletedUuids"] as const)("hands off shared discrete UUIDs on %s, preserving the other owner's event", async deletion => {
    const sample: AppleHealthTimeseriesSample = { ...bucket(0), resolutionSec: 0, metric: "high_hr_event", hkUuid: randomUUID(),
      unit: "event", meta: { thresholdBpm: 115 } };
    const uuid = sample.hkUuid!;
    await store.ingest("phone", v2({ timeseriesSamples: [sample] }), config);
    await store.ingest("watch", v2({ sourceKind: "watch", timeseriesSamples: [{ ...sample, valAvg: 190 }] }), config);
    await store.ingest("phone", v2({ timeseriesSamples: [{ ...sample, bucketStartMs: instant + 1, valAvg: 110 }] }), config);
    expect(rows("SELECT source_device_id, hk_uuid, bucket_start_ms, val_avg FROM health_timeseries_samples")).toEqual([
      { source_device_id: "phone", hk_uuid: uuid, bucket_start_ms: instant + 1, val_avg: 110 },
    ]);
    expect(count("health_sample_sources")).toBe(2);
    if (deletion === "deleteSource") await store.deleteSource("phone");
    else await store.ingest("phone", v2({ deletedUuids: [{ domain: "timeseries", hkUuid: uuid }] }), config);
    expect(rows("SELECT source_device_id,hk_uuid FROM health_timeseries_samples")).toEqual([{ source_device_id: "watch", hk_uuid: uuid }]);
    expect(count("health_sample_sources")).toBe(1);
    await store.ingest("watch", { ...v2(), deletedUuids: [{ domain: "cardio_event", hkUuid: uuid }] }, config);
    expect(count("health_timeseries_samples")).toBe(0);
    expect(count("health_sample_sources")).toBe(0);
    const single = { ...sample, hkUuid: randomUUID() };
    const result = await store.ingest("phone", v2({ timeseriesSamples: [single], deletedUuids: [{ domain: "timeseries", hkUuid: single.hkUuid }] }), config);
    expect(result.accepted).toMatchObject({ timeseriesSamples: 1, deleted: 1 });
    expect(count("health_timeseries_samples")).toBe(0);
  });

  it("rejects distinct discrete UUIDs in one source's slot and preserves a co-owner's future handoff slot", async () => {
    const first = { ...bucket(0), metric: "hrv_sdnn_ms" as const, unit: "ms", resolutionSec: 0, hkUuid: randomUUID() };
    const different = { ...first, hkUuid: randomUUID(), valAvg: 50 };
    const conflict = { status: 409, body: { error: "timeseries_sample_conflict" } };
    await store.ingest("phone", v2({ timeseriesSamples: [first] }), config);
    await expect(store.ingest("phone", v2({ timeseriesSamples: [different], dailyMetrics: [daily(200)] }), config)).rejects.toMatchObject(conflict);
    expect(count("health_daily_metrics")).toBe(0);
    await store.ingest("watch", v2({ sourceKind: "watch", timeseriesSamples: [first] }), config);
    await expect(store.ingest("watch", v2({ sourceKind: "watch", timeseriesSamples: [different] }), config)).rejects.toMatchObject(conflict);
    expect(rows("SELECT hk_uuid FROM health_sample_sources ORDER BY source_device_id")).toEqual([{ hk_uuid: first.hkUuid }, { hk_uuid: first.hkUuid }]);
    expect(count("health_sync_batches")).toBe(2);
    await store.deleteSource("phone");
    expect(rows("SELECT source_device_id,hk_uuid,val_avg FROM health_timeseries_samples")).toEqual([
      { source_device_id: "watch", hk_uuid: first.hkUuid, val_avg: first.valAvg }]);
    // A claim cannot introduce a future collision with an existing discrete row of the claimant.
    await store.ingest("other", v2({ timeseriesSamples: [different] }), config);
    await expect(store.ingest("other", v2({ timeseriesSamples: [first] }), config)).rejects.toMatchObject(conflict);
    expect(count("health_sample_sources")).toBe(2);
  });

  it("enforces the clear timestamp on bucket starts, computations, hot tombstones, parents and complete activity days", async () => {
    const { clearEpoch } = await store.clearAll();
    const tomorrow = "2026-04-04";
    const ring = { localDate: tomorrow, moveMode: "active_energy" as const, isPaused: false, computedAt: instant + dayMs };
    const missingParent = { workoutHkUuid: randomUUID(), points: [[0, 120] as [number, number]], localDate: date, stepSec: 10 };
    const input = v2({ clearEpoch, timeseriesSamples: [
      { ...bucket(0), bucketStartMs: instant - 1 }, { ...bucket(1), computedAt: instant - 1 }, bucket(2),
    ], timeseriesClearedDays: [{ metric: "hr_5m", localDate: date, clearedAt: instant - 1 }],
    activitySummaries: [{ ...ring, localDate: date }, { ...ring, localDate: "2026-04-02" }, { ...ring, computedAt: instant - 1 }, ring],
    workoutHrSeries: [missingParent] });
    expect(await store.ingest("phone", input, config)).toMatchObject({ accepted: {
      timeseriesSamples: 1, timeseriesClearedDays: 0, workoutHrSeries: 0, activitySummaries: 1,
    } });
    expect(rows("SELECT bucket_start_ms FROM health_timeseries_samples")).toEqual([{ bucket_start_ms: bucket(2).bucketStartMs }]);
    expect(rows("SELECT local_date FROM health_activity_summaries")).toEqual([{ local_date: tomorrow }]);
    const parent = workout();
    await store.ingest("phone", v2({ clearEpoch, workouts: [parent] }), config);
    await store.withWriteTransaction(db => db.prepare("UPDATE health_workouts SET start_ms=? WHERE hk_uuid=?").run(instant - 1, parent.hkUuid));
    expect((await store.ingest("phone", v2({ clearEpoch, workoutHrSeries: [{ ...missingParent, workoutHkUuid: parent.hkUuid }] }), config))
      .accepted.workoutHrSeries).toBe(0);
    expect(count("health_workout_hr_samples")).toBe(0);
    const midnight = Date.parse(tomorrow + "T00:00:00Z");
    vi.mocked(Date.now).mockReturnValue(midnight);
    const cleared = await store.clearAll(clearEpoch);
    expect((await store.ingest("phone", v2({ clearEpoch: cleared.clearEpoch, activitySummaries: [{ ...ring, computedAt: midnight }] }), config))
      .accepted.activitySummaries).toBe(1);
  });

  it("applies source-scoped activity invalidation before replacement and keeps the latest computed rings", async () => {
    const base = { localDate: date, moveMode: "active_energy" as const, activeEnergyKcal: 100, isPaused: false, computedAt: instant };
    await store.ingest("phone", v2({ activitySummaries: [base] }), config);
    await store.ingest("watch", v2({ sourceKind: "watch", activitySummaries: [{ ...base, activeEnergyKcal: 300 }] }), config);
    expect(store.query("activity_summaries", { date }).summaries).toMatchObject([{ activeEnergyKcal: 300 }]);
    const invalidation = { domain: "activity_summary" as const, hkUuid: randomUUID(), localDate: date };
    await store.ingest("watch", { ...v2(), sourceKind: "watch", deletedUuids: [invalidation], activitySummaries: [
      { ...base, computedAt: instant + 1, activeEnergyKcal: 250 }] }, config);
    await store.ingest("watch", v2({ sourceKind: "watch", activitySummaries: [base] }), config);
    expect(store.query("activity_summaries", { date }).summaries).toMatchObject([{ activeEnergyKcal: 250 }]);
    await store.ingest("watch", { ...v2(), sourceKind: "watch", deletedUuids: [invalidation] }, config);
    expect(store.query("activity_summaries", { date }).summaries).toMatchObject([{ activeEnergyKcal: 100 }]);
  });

  it("uses the previously reported device timezone for timezone-less ring chunks after a partial local day was cleared", async () => {
    const clearAt = Date.parse("2026-04-02T20:30:00Z"); // April 3, 04:30 in Shanghai.
    vi.mocked(Date.now).mockReturnValue(clearAt);
    const { clearEpoch } = await store.clearAll();
    await store.ingest("phone", v2({ clearEpoch, timezone: "Asia/Shanghai", collectorVersion: 2 }), config);
    const ring = { localDate: date, moveMode: "active_energy" as const, isPaused: false, computedAt: instant };
    expect(await store.ingest("phone", v2({ clearEpoch, activitySummaries: [ring] }), config)).toMatchObject({
      accepted: { activitySummaries: 0 }, filteredBeforeClearedAtCount: 1,
    });
    expect(count("health_activity_summaries")).toBe(0);
    expect((await store.ingest("phone", v2({ clearEpoch, activitySummaries: [{ ...ring, localDate: "2026-04-04", computedAt: instant + dayMs }] }), config))
      .accepted.activitySummaries).toBe(1);
  });

  it("publishes the full staging vocabulary atomically and suppresses historical notifications", async () => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt);
    const hooks = vi.fn((summary: AppleHealthCommitSummary) => {
      expect(store.getStatus(config()).totalWorkouts).toBe(1);
      expect(summary.kind).toBe("import");
    });
    store.setOnCommit(hooks);
    const result = await publish([
      ["daily", golden.dailyMetrics![0]!], ["sleep", golden.sleepSegments![0]!], ["workouts", goldenWorkout], ["body", golden.bodySamples![0]!],
      ["timeseries", golden.timeseriesSamples![1]!], ["workout_hr", golden.workoutHrSeries![0]!],
      ["activity_summary", golden.activitySummaries![0]!], ["characteristics", golden.characteristics!],
    ]);
    expect(result).toEqual({ importedDays: 1, importedWorkouts: 1, importedSleepNights: 1 });
    for (const table of ["health_sleep_night_sources", "health_daily_metrics", "health_body_samples", "health_timeseries_samples",
      "health_workout_hr_samples", "health_activity_summaries", "health_characteristics"]) expect(count(table), table).toBeGreaterThan(0);
    expect(hooks).toHaveBeenCalledWith(expect.objectContaining({ kind: "import", sourceDeviceId: APPLE_HEALTH_EXPORT_SOURCE_ID, clearEpoch: 0,
      isBackfill: true, suppressProactiveEvents: true, affectedDates: [goldenDate], affectedSleepDates: [goldenDate], newWorkoutUuids: [goldenWorkout.hkUuid] }));
  });

  it("projects the v2 workout, sleep, activity, cardio and coverage records and enforces category consent on every action", async () => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt);
    await store.ingest("phone", golden, config);
    const window = { date: goldenDate, days: 1 };
    const query = (action: Parameters<AppleHealthStore["query"]>[0]) => store.query(action, window, APPLE_HEALTH_ALL_CATEGORIES);
    const summary = query("summary");
    expect(summary).toMatchObject({ coverage: { syncedDevices: 1, totalDays: 1 }, activitySummaries: [{ standHours: 11 }],
      sleepNights: [{ coreSec: 900, primaryTimezone: "UTC" }], bodySamples: [{ metric: "height_cm", unit: "cm" }],
      workouts: [{ hkUuid: goldenWorkout.hkUuid, avgPowerW: 210, metadata: goldenWorkout.metadata }] });
    expect(query("sleep")).not.toHaveProperty("sleepSegments");
    expect(store.query("sleep", { ...window, includeSegments: true })).toMatchObject({ sleepSegments: [{ stage: "asleep_core" }] });
    expect(query("sleep_stages")).toMatchObject({ from: goldenDate, to: goldenDate, hotRetentionDays: 30,
      segments: [{ localWakeDate: goldenDate, startMs: golden.sleepSegments![0]!.startMs }], sleepNights: summary.sleepNights });
    expect(query("workouts").workouts).toEqual(summary.workouts);
    const detail = store.query("workout_detail", { ...window, workoutId: goldenWorkout.hkUuid });
    expect(detail).toMatchObject({ workout: { activityType: "running", avgCadenceSpm: 165, avgPaceSecPerKm: 360 },
      hrSummary: { min: 120, avg: 135, max: 150, pointCount: 3 }, trainingSessions: [] });
    expect(detail.hrSeries).toEqual(golden.workoutHrSeries![0]!.points.map(([offsetSec, hrBpm]) => ({ offsetSec, hrBpm })));
    expect(query("timeseries")).toMatchObject({ metric: "hr_5m", unit: "bpm", from: goldenDate, to: goldenDate,
      downsampled: false, originalCount: 1, points: [{ valMin: 112, valMax: 129, valAvg: 120, sampleCount: 14 }] });
    const ecg = golden.timeseriesSamples![1]!;
    expect(store.query("cardio_events", { ...window, metric: "ecg_summary" })).toMatchObject({ events: [{ hkUuid: ecg.hkUuid, meta: ecg.meta }] });
    expect(store.query("cardio_events", { ...window, metric: "low_hr_event" })).toMatchObject({ events: [] });
    expect(query("activity_summaries").summaries).toEqual(summary.activitySummaries);
    const diagnostics = store.query("metric_coverage", window, ["vitals"]);
    expect(diagnostics.sources).toMatchObject([{ deviceModel: "iPhone", collectorVersion: 2,
      metricCoverage: expect.arrayContaining([expect.objectContaining({ metric: "sleeping_wrist_temp_c", recent30dDays: 12 })]) }]);
    expect(diagnostics.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: "sleeping_wrist_temp_c", observed30dCount: 1, observed30dDays: 1 }),
      expect.objectContaining({ metric: "blood_glucose_mg_dl", status: "no_data", observed30dCount: 0 }),
    ]));
    expect(JSON.stringify(diagnostics)).not.toContain("state_of_mind_valence");
    expect(store.query("summary", window, [])).toMatchObject({ coverage: { totalDays: 0 }, dailyMetrics: [], bodySamples: [],
      activitySummaries: [], workouts: [], sleepNights: [] });
    expect(store.query("trends", { ...window, metric: "state_of_mind_valence" }, ["activity"]).series).toEqual([]);
    expect(store.query("sleep", { ...window, includeSegments: true }, ["activity"])).toMatchObject({ sleepSegments: [], sleepNights: [] });
    expect(store.query("sleep_stages", window, ["activity"])).toMatchObject({ segments: [], sleepNights: [] });
    expect(store.query("workouts", window, ["sleep"]).workouts).toEqual([]);
    const deniedDetail = store.query("workout_detail", { ...window, workoutId: goldenWorkout.hkUuid }, ["sleep"]);
    expect(deniedDetail.workout).toBeFalsy();
    expect(deniedDetail).toMatchObject({ hrSeries: [], trainingSessions: [] });
    expect(store.query("timeseries", window, ["sleep"]).points).toEqual([]);
    expect(store.query("cardio_events", window, ["vitals"]).events).toEqual([]);
    expect(store.query("activity_summaries", window, ["workouts"]).summaries).toEqual([]);
    for (const action of ["trends", "timeseries"] as const) {
      expect(() => store.query(action, { metric: "unknown" })).toThrow(expect.objectContaining({ status: 400, body: { error: "invalid_health_metric" } }));
    }
    expect(() => store.query("workout_detail")).toThrow(expect.objectContaining({ status: 400, body: { error: "invalid_health_query" } }));
  });

  it("preserves extrema and sample-weighted averages across downsampling, with source priority or an explicit device", async () => {
    const input = Array.from({ length: 25 }, (_, i) => bucket(i));
    await store.ingest("phone", v2({ timeseriesSamples: input }), config);
    await store.ingest("watch", v2({ sourceKind: "watch", timeseriesSamples: [{ ...input[0]!, valMin: 14, valAvg: 25, valMax: 34 }] }), config);
    const plain = store.query("timeseries", { date });
    expect(plain.points?.[0]).toMatchObject({ valAvg: 25 });
    expect(plain.originalCount).toBe(25);
    const reduced = store.query("timeseries", { date, maxPoints: 1, sourceDeviceId: "phone" });
    expect(reduced).toMatchObject({ downsampled: true, originalCount: 25 });
    const points = reduced.points!;
    expect(points.length).toBeGreaterThan(1);
    expect(points.length).toBeLessThanOrEqual(10);
    expect(Math.min(...points.map(p => Number(p.valMin)))).toBe(62);
    expect(Math.max(...points.map(p => Number(p.valMax)))).toBe(94);
    expect(points.reduce((n, p) => n + Number(p.sampleCount), 0)).toBe(input.reduce((n, p) => n + p.sampleCount!, 0));
    expect(points.reduce((n, p) => n + Number(p.valAvg) * Number(p.sampleCount), 0))
      .toBeCloseTo(input.reduce((n, p) => n + p.valAvg! * p.sampleCount!, 0), 8);
    const w = workout();
    const series = { workoutHkUuid: w.hkUuid, localDate: date, stepSec: 10,
      points: Array.from({ length: 25 }, (_, i): [number, number] => [i * 10, 90 + i]) };
    await store.ingest("phone", v2({ workouts: [w], workoutHrSeries: [series] }), config);
    const detail = store.query("workout_detail", { date, workoutId: w.hkUuid, maxPoints: 10 });
    expect(detail.hrSeries!.length).toBeLessThanOrEqual(10);
    expect(detail.hrSummary).toMatchObject({ min: 90, avg: 102, max: 114, pointCount: 25, stepSec: 10 });
    await store.ingest("phone", v2({ workoutHrSeries: [{ ...series, points: [[30, 78]] }] }), config);
    expect(rows("SELECT offset_sec,hr_bpm FROM health_workout_hr_samples")).toEqual([{ offset_sec: 30, hr_bpm: 78 }]);
  });

  it("replays durable logical writes after a restart, rejects a different action or nested payload, and rolls back failed work", async () => {
    const changed = vi.fn();
    store.setOnWrite(changed);
    const request = { idempotencyKey: "profile-update", action: "set", expectedClearEpoch: 0,
      payload: { z: [{ second: 2, first: 1 }], a: "goal" } };
    const result = { version: 1, counts: [0, 2] };
    const first = await store.executeIdempotentWrite(request, (db, ctx) => {
      expect(ctx).toMatchObject({ clearEpoch: 0, clearedAt: 0, now: instant });
      db.exec("UPDATE health_profile SET subjective_version=1 WHERE id=1");
      return result;
    });
    expect(first).toEqual({ replayed: false, result });
    const hash = createHash("sha256").update('{"a":"goal","z":[{"first":1,"second":2}]}').digest("hex");
    expect(rows("SELECT action,payload_hash FROM health_write_receipts")).toEqual([{ action: "set", payload_hash: hash }]);
    expect(changed).toHaveBeenCalledOnce();
    await store.close();
    store = new AppleHealthStore(dir);
    store.setOnWrite(changed);
    const replay = vi.fn(() => 0);
    expect(await store.executeIdempotentWrite({ ...request, payload: { a: "goal", z: [{ first: 1, second: 2 }] } }, replay))
      .toEqual({ replayed: true, result });
    for (const mismatch of [{ ...request, action: "remove" }, { ...request, payload: { ...request.payload, z: [{ first: 2, second: 2 }] } }]) {
      await expect(store.executeIdempotentWrite(mismatch, replay)).rejects.toMatchObject({ status: 409, body: { error: "idempotency_payload_mismatch" } });
    }
    await expect(store.executeIdempotentWrite({ ...request, expectedClearEpoch: 1 }, replay))
      .rejects.toMatchObject({ status: 409, body: { error: "clear_epoch_mismatch" } });
    expect(replay).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    const retriable = { ...request, idempotencyKey: "retry" };
    await expect(store.executeIdempotentWrite(retriable, db => {
      db.exec("UPDATE health_profile SET subjective_version=99");
      throw new Error("interrupted");
    })).rejects.toThrow("interrupted");
    expect(count("health_write_receipts")).toBe(1);
    const readVersion = () => store.withReadDb((db, version) => [version, db!.prepare("SELECT subjective_version FROM health_profile").get()!.subjective_version]);
    expect(readVersion()).toEqual([2, 1]);
    expect(await Promise.all([1, 2].map(() => store.executeIdempotentWrite(retriable, replay))))
      .toEqual([{ replayed: false, result: 0 }, { replayed: true, result: 0 }]);
    expect(replay).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledTimes(2);
    await expect(store.withWriteTransaction(replay, { expectedClearEpoch: 10 })).rejects.toMatchObject({ status: 409, body: { error: "clear_epoch_mismatch" } });
    await store.withWriteTransaction((db, { now }) => db.prepare("UPDATE health_profile SET updated_at=?").run(now), { markChanged: false });
    expect(changed).toHaveBeenCalledTimes(2);
    await store.withWriteTransaction(db => db.exec("UPDATE health_profile SET subjective_version=2"), { expectedClearEpoch: 0 });
    expect(changed).toHaveBeenCalledTimes(3);
    expect(readVersion()).toEqual([2, 2]);
  });

  it("clears populated v1 and v2 tables including training, profiles, receipts, events, and observations", async () => {
    vi.mocked(Date.now).mockReturnValue(golden.syncedAt);
    await store.ingest("phone", golden, config);
    await store.ingest("phone", v2({ dailyMetrics: [daily(0, { empty: true })] }), config);
    await store.executeIdempotentWrite({ idempotencyKey: "training-sync", action: "seed", payload: {} }, db => {
      db.exec(`
        UPDATE health_profile SET objective_json='{"score":1}',subjective_json='{"goal":1}',subjective_version=3,
          objective_version=2,updated_at=123,updated_by='owner' WHERE id=1;
        INSERT INTO health_profile_revisions(version,subjective_json,changed_by,change_summary,created_at) VALUES (3,'{}','owner','set goal',123);
        INSERT INTO health_baselines(local_date,metric,computed_at) VALUES ('${goldenDate}','steps',123);
        INSERT INTO health_event_log(event_key,event_type,clear_epoch,triggered_at) VALUES ('event','workout',0,123);
        INSERT INTO health_training_sessions(id,canonical_session_id,source,local_date,timezone,fused_workout_hk_uuid,created_at,updated_at)
          VALUES ('session','session','manual','${goldenDate}','UTC','${goldenWorkout.hkUuid}',1,1);
        INSERT INTO health_training_workout_links(session_id,workout_hk_uuid,iou_score,fusion_method,created_at)
          VALUES ('session','${goldenWorkout.hkUuid}',1,'manual',1);
        INSERT INTO health_training_exercises(id,session_id,order_index,raw_name) VALUES ('exercise','session',0,'example');
        INSERT INTO health_training_sets(id,exercise_id,set_index) VALUES ('set','exercise',0);
        INSERT INTO health_training_sync_state(source,enabled) VALUES ('training-app',1);
      `);
      return true;
    });
    const tables = rows("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'health_%' AND name<>'health_profile'").map(r => String(r.name));
    for (const table of tables) expect(count(table), table).toBeGreaterThan(0);
    expect(await store.clearAll(0)).toEqual({ ok: true, clearEpoch: 1, clearedAt: golden.syncedAt });
    for (const table of tables) expect(count(table), table).toBe(0);
    expect(rows("SELECT * FROM health_profile")).toEqual([{ id: 1, subjective_json: "{}", objective_json: "{}",
      subjective_version: 0, objective_version: 0, updated_at: 0, updated_by: "system" }]);
    expect(store.getClusterMeta()).toMatchObject({ clearTargetEpoch: 1, appliedClearEpoch: 1, clearedAt: golden.syncedAt });
  });

  it("keeps a clear committed if VACUUM runs out of temporary disk space", async () => {
    await store.ingest("phone", batch({ dailyMetrics: [daily(37)] }), config);
    const vacuum = await store.withWriteTransaction(db => {
      const exec = db.exec.bind(db);
      return vi.spyOn(db, "exec").mockImplementation(sql => {
        if (sql === "VACUUM") throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
        exec(sql);
      });
    }, { markChanged: false });
    try {
      expect(await store.clearAll(0)).toEqual({ ok: true, clearEpoch: 1, clearedAt: instant });
      expect(store.hasPendingPhysicalCleanup()).toBe(true);
      expect(count("health_daily_metrics")).toBe(0);
    } finally { vacuum.mockRestore(); }
    expect(await store.runPendingPhysicalCleanup()).toBe(true);
    expect(store.getClearState()).toEqual({ clearEpoch: 1, clearedAt: instant });
  });

  it.each(["runPendingPhysicalCleanup", "prune", "pruneHotData"] as const)("commits a clear under a real busy WAL and completes cleanup with %s", async retry => {
    await store.ingest("phone", batch({ dailyMetrics: [daily(37)] }), config);
    await store.withWriteTransaction(db => db.exec("PRAGMA busy_timeout=1"), { markChanged: false });
    const reader = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT sum_value FROM health_daily_metrics").get()?.sum_value).toBe(37);
      const onCommitted = vi.fn(() => {
        expect(store.getClearState()).toEqual({ clearEpoch: 1, clearedAt: instant });
        expect(store.hasPendingPhysicalCleanup()).toBe(true);
      });
      expect(await store.clearAll(0, onCommitted)).toEqual({ ok: true, clearEpoch: 1, clearedAt: instant });
      expect(onCommitted).toHaveBeenCalledOnce();
      expect(store.getStatus(config())).toMatchObject({ sources: [], totalDays: 0 });
      expect(store.hasPendingPhysicalCleanup()).toBe(true);
      expect(await store.runPendingPhysicalCleanup()).toBe(false);
      expect(reader.prepare("SELECT sum_value FROM health_daily_metrics").get()?.sum_value).toBe(37);
    } finally { reader.close(); }
    if (retry === "runPendingPhysicalCleanup") expect(await store.runPendingPhysicalCleanup()).toBe(true);
    else if (retry === "prune") await store.prune(0);
    else await store.pruneHotData();
    expect(store.hasPendingPhysicalCleanup()).toBe(false);
    expect(await store.runPendingPhysicalCleanup()).toBe(false);
    expect(store.getClearState()).toEqual({ clearEpoch: 1, clearedAt: instant });
    expect(fs.statSync(store.dbPath + "-wal").size).toBe(0);
  });
});
