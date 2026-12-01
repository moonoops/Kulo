import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_CATEGORIES, AppleHealthClearEpochConflictSchema, AppleHealthOwnerStatusSchema, AppleHealthSyncBatchResponseSchema,
  type AppleHealthBodySampleInput, type AppleHealthDailyMetricInput, type AppleHealthOwnerConfig,
  type AppleHealthSleepSegmentInput, type AppleHealthSyncBatch, type AppleHealthWorkoutInput,
} from "@kulo/protocol";
import { AppleHealthStore, APPLE_HEALTH_EXPORT_SOURCE_ID } from "../packages/hub/src/connectors/apple-health-store.js";

const date = "2026-04-03";
const instant = Date.parse(date + "T08:30:00Z");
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
    expect(await store.prune(30)).toBe(5);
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
    expect(store.getClusterMeta()).toMatchObject({ clearTargetEpoch: 0, appliedClearEpoch: 0, schemaVersion: 1,
      sha256: createHash("sha256").update(fs.readFileSync(dest)).digest("hex") });
    await store.clearAll();
    expect(fs.statSync(store.dbPath + "-wal").size).toBe(0);
    expect(fs.readFileSync(store.dbPath).includes(marker)).toBe(false);
    expect(store.getClusterMeta()).toMatchObject({ clearTargetEpoch: 1, appliedClearEpoch: 1, clearedAt: instant });
  });
});
