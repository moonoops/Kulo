import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { PassThrough, Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUPPORTED_STANDBY_SYNC_CAPABILITIES } from "../packages/hub/src/cluster-sync-extras.js";
import type { AppleHealthImportLimits } from "../packages/hub/src/connectors/apple-health-import.js";
import { AppleHealthService } from "../packages/hub/src/connectors/apple-health-service.js";
import { APPLE_HEALTH_EXPORT_SOURCE_ID as EXP_SRC, AppleHealthStore } from "../packages/hub/src/connectors/apple-health-store.js";
import { isSafeMemoryText } from "../packages/hub/src/hindsight.js";
import * as P from "@kulo/protocol";
import { buildSnapshotExtras, parseHealthClusterMeta, validateSnapshotForStaging } from "../packages/hub/src/cluster-sync-extras.js";
import { CLUSTER_HEALTH_PROFILE_V2_CAPABILITY } from "../packages/hub/src/cluster-sync-extras.js";
import { hasRequiredStartupSecrets } from "../packages/hub/src/connection-vault.js";
import { APPLE_HEALTH_SCHEMA_V1, initHealthSchemaV2, migrateHealthSchemaV1ToV2 } from "../packages/hub/src/connectors/apple-health-schema.js";
import { AppleHealthSchemaVersionError } from "../packages/hub/src/connectors/apple-health-store.js";
import { makeHealthBatch, makeHealthBatchV2 } from "./helpers/domain-fixtures.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const DATE = "2026-04-03";
const T = Date.parse(`${DATE}T08:30:00Z`);
const DAY = 86_400_000;
const setNow = (t: number) => vi.mocked(Date.now).mockReturnValue(t);
const rej = (p: Promise<unknown>, m: Record<string, unknown>) => expect(p).rejects.toMatchObject(m);
const cfg = (): P.AppleHealthOwnerConfig => ({
  enabled: true, aiAccessEnabled: false, allowedCategories: [...P.APPLE_HEALTH_CATEGORIES], retentionDays: 0,
});
const daily = (sum: number, ex?: Partial<P.AppleHealthDailyMetricInput>): P.AppleHealthDailyMetricInput => ({
  localDate: DATE, metric: "steps", category: "activity", unit: "count", sum, timezone: "UTC", computedAt: T, ...ex,
});
const b1 = (ex?: Partial<P.AppleHealthSyncBatch>) =>
  makeHealthBatch({ deviceName: undefined, timezone: undefined, syncedAt: T, ...ex });
const b2 = (ex?: Partial<P.AppleHealthSyncBatchV2>) =>
  makeHealthBatchV2({ deviceName: undefined, timezone: undefined, syncedAt: T, ...ex });
const wk = (): P.AppleHealthWorkoutInput => ({
  hkUuid: randomUUID(), activityType: "running", startMs: T, endMs: T + 1800_000, durationSec: 1800, timezone: "UTC",
});
const bd = (): P.AppleHealthBodySampleInput => ({
  hkUuid: randomUUID(), metric: "body_mass_kg", value: 70.25, unit: "kg", measuredAtMs: T, timezone: "UTC",
});
const slp = (
  stage: P.AppleHealthSleepSegmentInput["stage"], a: string, b: string, timezone = "UTC",
): P.AppleHealthSleepSegmentInput => ({
  hkUuid: randomUUID(), stage, startMs: Date.parse(`${a}Z`), endMs: Date.parse(`${b}Z`), timezone,
});
const bkt = (i: number, computedAt = T): P.AppleHealthTimeseriesSample => ({
  metric: "hr_5m", unit: "bpm", localDate: DATE, timezone: "UTC", bucketStartMs: T + i * 300_000,
  resolutionSec: 300, valAvg: 65 + i, valMin: 62 + i, valMax: 70 + i, sampleCount: i + 1, computedAt,
});

const GOLD = P.AppleHealthSyncBatchV2Schema.parse(JSON.parse(fs.readFileSync(
  new URL("../packages/protocol/fixtures/v2-ingest-batch.json", import.meta.url), "utf8",
)));
const G_DATE = GOLD.activitySummaries![0]!.localDate;
const G_WK = GOLD.workouts![0]!;
const LEG_WK = P.AppleHealthWorkoutInputSchema.parse(Object.fromEntries(
  Object.entries(G_WK).filter(([k]) => Object.hasOwn(P.AppleHealthWorkoutInputSchema.shape, k)),
));

function withDb<R>(file: string, fn: (db: DatabaseSync) => R, readOnly = false): R {
  const db = readOnly ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function openStore(prefix = "kulo-hs-") {
  const dir = useTempDir(prefix);
  const store = new AppleHealthStore(dir);
  registerCleanup(() => store.close());
  const rows = (sql: string) => withDb(store.dbPath, (d) => d.prepare(sql).all(), true);
  const cnt = (t: string) => withDb(store.dbPath, (d) => Number(d.prepare(`SELECT COUNT(*) n FROM ${t}`).get()!.n), true);
  const stage = (items: [string, object][]) => {
    const file = path.join(dir, `${randomUUID()}.sqlite`);
    withDb(file, (d) => {
      d.exec("CREATE TABLE import_rows(domain TEXT,payload TEXT)");
      const ins = d.prepare("INSERT INTO import_rows VALUES(?,?)");
      for (const [dom, row] of items) ins.run(dom, JSON.stringify(row));
    });
    return file;
  };
  const ing = (dev: string, ex?: Partial<P.AppleHealthSyncBatch>, pol = cfg) => store.ingest(dev, b1(ex), pol);
  const ing2 = (dev: string, ex?: Partial<P.AppleHealthSyncBatchV2>, pol = cfg) => store.ingest(dev, b2(ex), pol);
  const pub = (items: [string, object][], epoch = 0) => store.publishImport(stage(items), epoch, cfg);
  return { dir, store, rows, cnt, stage, ing, ing2, pub };
}

function seedV1(db: DatabaseSync, clearedAt = 1_796_000_000_000) {
  const t = Date.parse("2026-12-01T07:00:00Z");
  const ids = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  db.exec(`${APPLE_HEALTH_SCHEMA_V1};
    UPDATE sync_meta SET clear_epoch=4,applied_clear_epoch=4,cleared_at=${clearedAt} WHERE id=1;
    INSERT INTO health_sources(source_device_id,device_name,source_kind,timezone,enabled_categories,last_synced_at) VALUES
      ('phone','Phone','ios','UTC','["sleep","workouts","body"]',${t}),('watch','Watch','watch','UTC','["activity","sleep","workouts"]',${t});
    INSERT INTO health_daily_metrics(local_date,metric,source_device_id,category,unit,sum_value,timezone,source_kind,priority_kind,source_origin,computed_at,updated_at)
      VALUES ('2026-12-01','steps','watch','activity','count',6300,'UTC','watch','watch','healthkit',${t},${t});
    INSERT INTO health_sleep_segments(hk_uuid,local_wake_date,start_ms,end_ms,stage,timezone,source_device_id,source_origin)
      VALUES ('${ids[0]}','2026-12-01',${t - 7200e3},${t},'asleep_core','UTC','watch','healthkit');
    INSERT INTO health_sleep_nights VALUES ('2026-12-01',${t - 7200e3},${t},7200,7200,7200,0,0,0,0,100);
    INSERT INTO health_workouts(hk_uuid,local_date,activity_type,start_ms,end_ms,duration_sec,timezone,content_fingerprint,source_device_id,source_origin)
      VALUES ('${ids[2]}','2026-12-01','running',${t + 3600e3},${t + 5400e3},1800,'UTC','run-fp','watch','healthkit');
    INSERT INTO health_body_samples(hk_uuid,local_date,metric,value,unit,measured_at_ms,timezone,content_fingerprint,source_device_id,source_origin)
      VALUES ('${ids[3]}','2026-12-01','body_mass_kg',68.7,'kg',${t},'UTC','mass-fp','phone','healthkit');
    INSERT INTO health_sample_sources VALUES ('sleep','${ids[0]}','watch'),('workouts','${ids[2]}','watch'),('body','${ids[3]}','phone');`);
  return { wakeTime: t, workoutId: ids[2]!, clearedAt };
}

const seedTrain = (d: DatabaseSync, date: string, wkId: string, full = false) => {
  d.prepare("INSERT INTO health_training_sessions(id,canonical_session_id,source,local_date,timezone,fused_workout_hk_uuid,created_at,updated_at) VALUES ('s','s','manual',?,'UTC',?,1,1)").run(date, wkId);
  if (!full) return;
  d.prepare("INSERT INTO health_training_workout_links(session_id,workout_hk_uuid,iou_score,fusion_method,created_at) VALUES ('s',?,1,'manual',1)").run(wkId);
  d.exec("INSERT INTO health_training_exercises(id,session_id,order_index,raw_name) VALUES ('e','s',0,'Squat'); INSERT INTO health_training_sets(id,exercise_id,set_index,reps,weight_kg) VALUES ('st','e',0,8,60);");
};

describe("Apple Health SQLite store", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(T);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces pragmas, symlinks, source precedence, dedupe, 409, rollback, clearEpoch, sleep, and fingerprints", async () => {
    const h = openStore();
    expect(P.AppleHealthOwnerStatusSchema.parse(h.store.getStatus(cfg())).sources).toEqual([]);
    expect(await h.store.backupTo(path.join(h.dir, "absent.sqlite"))).toBe(false);
    expect(fs.existsSync(h.store.dbPath)).toBe(false);
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    expect(P.AppleHealthSyncBatchResponseSchema.parse(await h.ing("phone", { dailyMetrics: [daily(100)] })).accepted.dailyMetrics).toBe(1);
    const db = exec.mock.contexts[0] as DatabaseSync;
    for (const [k, v] of Object.entries({ journal_mode: "wal", synchronous: 1, secure_delete: 1, foreign_keys: 1, busy_timeout: 5000 })) {
      expect(Object.values(db.prepare(`PRAGMA ${k}`).get()!)[0]).toBe(v);
    }
    expect([fs.statSync(h.dir).mode & 0o777, fs.statSync(h.store.dbPath).mode & 0o777]).toEqual([0o700, 0o600]);
    const pkCols = h.rows("PRAGMA table_info(health_daily_metrics)").filter((r) => r.pk).map((r) => r.name);
    expect(pkCols).toEqual(["local_date", "metric", "source_device_id"]);

    const sym = openStore("kulo-sym-");
    const target = path.join(sym.dir, "outside");
    fs.writeFileSync(target, "ok");
    for (const link of [sym.store.dbPath, `${sym.store.dbPath}-wal`]) {
      fs.symlinkSync(target, link);
      await expect(sym.ing("phone")).rejects.toThrow(/regular file/);
      fs.unlinkSync(link);
    }
    fs.symlinkSync(sym.dir, path.join(sym.dir, "alias"));
    const alias = new AppleHealthStore(path.join(sym.dir, "alias"));
    registerCleanup(() => alias.close());
    await expect(alias.clearAll()).rejects.toThrow(/directory/);
    expect(fs.readFileSync(target, "utf8")).toBe("ok");

    const win = () => h.store.query("summary", { date: DATE }).dailyMetrics?.[0]?.sum;
    await h.ing("phone", { dailyMetrics: [daily(300)] });
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(1, { computedAt: T + 99e3 })] });
    expect(win()).toBe(300);
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(0, { empty: true, computedAt: T + 100e3 })] });
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(2)] });
    expect(h.rows("SELECT 1 FROM health_daily_metrics WHERE source_device_id='ipad'")).toEqual([]);
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(2, { computedAt: T + 100_001 })] });
    await h.pub([["daily", daily(200)]]);
    await h.ing("watch", { sourceKind: "watch", dailyMetrics: [daily(400)] });
    expect(win()).toBe(400);
    await h.store.deleteSource("watch");
    expect(win()).toBe(300);
    await h.ing("phone", { dailyMetrics: [daily(0, { empty: true })] });
    expect(win()).toBe(200);
    await h.store.deleteSource(EXP_SRC);
    expect(win()).toBe(2);
    for (const [id, sc, val] of [["a", 12, 10], ["b", 8, 90], ["c", 12, 15]] as const) {
      await h.ing(id, { dailyMetrics: [daily(val, { sampleCount: sc })] });
    }
    await h.ing("c", { dailyMetrics: [daily(1, { computedAt: T - 1 })] });
    expect(h.store.query("trends", { date: DATE }).series).toEqual([{ localDate: DATE, value: 15 }]);
    await h.store.deleteSource("phone");
    expect(h.store.getSyncState("phone", cfg()).lastSyncedAt).toBeUndefined();

    const d2 = openStore("kulo-dd-");
    const onW = vi.fn();
    d2.store.setOnWrite(onW);
    const pol = () => ({ ...cfg(), allowedCategories: ["activity" as const] });
    const a = b1({ dailyMetrics: [daily(30)], workouts: [wk()] });
    await expect(d2.store.ingest("phone", a, pol)).resolves.toMatchObject({ duplicateBatch: false, ignoredDisallowedCategoryCount: 1 });
    await expect(d2.store.ingest("phone", a, pol)).resolves.toMatchObject({ duplicateBatch: true });
    await expect(d2.store.ingest("phone", { ...a, contentHash: "other" }, pol)).rejects.toMatchObject({ status: 409 });
    expect(onW).toHaveBeenCalledTimes(1);
    await d2.store.ingest("ipad", a, pol);
    expect(onW).toHaveBeenCalledTimes(2);
    await expect(d2.ing("other", { dailyMetrics: [daily(99)], workouts: [{ ...wk(), durationSec: undefined! }] })).rejects.toThrow();
    expect(d2.store.getStatus(cfg()).sources.map((s) => s.sourceDeviceId)).toEqual(["ipad", "phone"]);

    const afterC = vi.fn();
    await expect(h.store.clearAll(1, afterC)).rejects.toMatchObject({ status: 409 });
    expect(await h.store.clearAll(0, afterC)).toEqual({ ok: true, clearEpoch: 1, clearedAt: T });
    expect(afterC).toHaveBeenCalledOnce();
    const oldErr = await h.ing("phone").catch((e) => e);
    expect([oldErr.status, P.AppleHealthClearEpochConflictSchema.parse(oldErr.body).currentClearEpoch]).toEqual([409, 1]);

    await h.store.close();
    const re = new AppleHealthStore(h.dir);
    registerCleanup(() => re.close());
    const after = T + 3600_000;
    const post = await re.ingest("phone", b1({
      clearEpoch: 1,
      dailyMetrics: [daily(10, { computedAt: T - 1 }), daily(20, { computedAt: after }), daily(30, { computedAt: after, localDate: "2026-04-02" })],
      sleepSegments: [slp("asleep_core", `${DATE}T08:00:00`, `${DATE}T09:00:00`)],
      workouts: [{ ...wk(), startMs: T - 100 }],
      bodySamples: [{ ...bd(), measuredAtMs: T - 1 }, bd()],
    }), cfg);
    expect(post).toMatchObject({ clearEpoch: 1, filteredBeforeClearedAtCount: 6, accepted: { bodySamples: 1, dailyMetrics: 0 } });
    await re.publishImport(h.stage([["daily", { ...daily(9, { computedAt: after }), earliestSampleMs: T + 1 }]]), 1, cfg);
    expect(re.query("summary", { date: DATE }).dailyMetrics?.[0]?.sum).toBe(9);

    const tom = "2026-04-04";
    const ring = { localDate: tom, moveMode: "active_energy" as const, isPaused: false, computedAt: T + DAY };
    const oHr = { workoutHkUuid: randomUUID(), points: [[0, 120] as [number, number]], localDate: DATE, stepSec: 10 };
    const post2 = await re.ingest("phone", b2({
      clearEpoch: 1,
      timeseriesSamples: [{ ...bkt(0), bucketStartMs: T - 1 }, { ...bkt(1), computedAt: T - 1 }, bkt(2)],
      timeseriesClearedDays: [{ metric: "hr_5m", localDate: DATE, clearedAt: T - 1 }],
      activitySummaries: [{ ...ring, localDate: DATE }, { ...ring, localDate: "2026-04-02" }, { ...ring, computedAt: T - 1 }, ring],
      workoutHrSeries: [oHr],
    }), cfg);
    expect(post2).toMatchObject({ accepted: { timeseriesSamples: 1, timeseriesClearedDays: 0, workoutHrSeries: 0, activitySummaries: 1 } });
    const par = wk();
    await re.ingest("phone", b2({ clearEpoch: 1, workouts: [par] }), cfg);
    await re.withWriteTransaction((d) => d.prepare("UPDATE health_workouts SET start_ms=? WHERE hk_uuid=?").run(T - 1, par.hkUuid));
    expect((await re.ingest("phone", b2({ clearEpoch: 1, workoutHrSeries: [{ ...oHr, workoutHkUuid: par.hkUuid }] }), cfg)).accepted.workoutHrSeries).toBe(0);

    const sh = openStore("kulo-sh-");
    setNow(Date.parse("2026-04-03T00:00:00+08:00"));
    const c1 = await sh.store.clearAll();
    expect(await sh.ing("phone", {
      clearEpoch: c1.clearEpoch,
      dailyMetrics: [daily(1, { timezone: "Asia/Shanghai", localDate: "2026-04-02" }), daily(2, { timezone: "Asia/Shanghai" })],
    })).toMatchObject({ filteredBeforeClearedAtCount: 1, accepted: { dailyMetrics: 1 } });
    setNow(Date.parse("2026-04-02T20:30:00Z"));
    const part = openStore("kulo-pt-");
    const c2 = await part.store.clearAll();
    await part.ing2("phone", { clearEpoch: c2.clearEpoch, timezone: "Asia/Shanghai", collectorVersion: 2 });
    const ptRes = await part.ing2("phone", {
      clearEpoch: c2.clearEpoch,
      activitySummaries: [{ ...ring, localDate: DATE, computedAt: T }, { ...ring, localDate: tom, computedAt: T + DAY }],
    });
    expect(ptRes).toMatchObject({ accepted: { activitySummaries: 1 }, filteredBeforeClearedAtCount: 1 });

    setNow(T);
    const sl = openStore("kulo-slp-");
    const seg = (st: P.AppleHealthSleepSegmentInput["stage"], a: string, b: string) =>
      slp(st, `2026-04-02T${a}`, `2026-04-02T${b}`, "Asia/Shanghai");
    const [coarse, bA, bB, core] = [
      seg("asleep_unspecified", "12:00:00", "22:00:00"), seg("in_bed", "11:30:00", "18:00:00"),
      seg("in_bed", "17:30:00", "23:00:00"), seg("asleep_core", "13:00:00", "15:00:00"),
    ];
    await sl.ing("phone", { sleepSegments: [coarse, bA, bB] });
    await sl.ing("watch", {
      sourceKind: "watch",
      sleepSegments: [core, seg("awake", "14:00:00", "16:00:00"), seg("asleep_deep", "16:00:00", "17:00:00"), seg("asleep_rem", "20:00:00", "21:00:00")],
    });
    const slN = () => sl.store.query("sleep", { date: DATE }).sleepNights;
    expect(slN()).toMatchObject([{
      localWakeDate: DATE, coreSec: 7200, remSec: 3600, deepSec: 3600, awakeSec: 3600,
      unspecifiedAsleepSec: 18_000, totalAsleepSec: 32_400, timeInBedSec: 41_400, efficiencyPct: 78.3,
    }]);
    await sl.ing("watch", { deletedUuids: [{ domain: "sleep", hkUuid: core.hkUuid }] });
    expect(slN()?.[0]).toMatchObject({ coreSec: 0, awakeSec: 7200, totalAsleepSec: 28_800 });
    await sl.store.deleteSource("watch");
    expect(slN()?.[0]).toMatchObject({ awakeSec: 0, totalAsleepSec: 36_000 });
    await sl.ing("phone", { deletedUuids: [coarse, bA, bB].map((r) => ({ domain: "sleep", hkUuid: r.hkUuid })) });
    expect(slN()).toEqual([]);
    await sl.ing("phone", { sleepSegments: [slp("awake", "2026-04-02T17:00:00", "2026-04-02T18:00:00", "invalid/zone")] });
    expect(slN()?.[0]?.localWakeDate).toBe(DATE);
    const s4 = openStore("kulo-sc-");
    const sc = slp("asleep_core", `${DATE}T01:00:00`, `${DATE}T02:00:00`);
    await s4.ing("phone", { sleepSegments: [sc] });
    await s4.ing("watch", { sourceKind: "watch", sleepSegments: [sc] });
    await s4.store.withWriteTransaction((d) => {
      d.exec("DELETE FROM health_sleep_nights; DELETE FROM health_sleep_night_sources; DELETE FROM health_sample_sources WHERE domain='sleep' AND source_device_id='phone'");
    });
    setNow(T + 31 * DAY);
    await s4.store.pruneHotData(30);
    expect([s4.cnt("health_sleep_segments"), s4.store.getCoverage(["sleep"]).syncedDevices]).toEqual([0, 2]);
    await s4.store.deleteSource("watch");
    expect(s4.store.getStatus(cfg()).totalSleepNights).toBe(1);
    await s4.store.deleteSource("phone");
    expect(s4.store.getStatus(cfg()).totalSleepNights).toBe(0);

    setNow(T);
    for (const order of ["export-first", "native-first"] as const) {
      const fp = openStore("kulo-fp-");
      const w = { ...wk(), activityType: "HKWorkoutActivityTypeTraditionalStrengthTraining" };
      const b = bd();
      const imp: [string, object][] = [["workouts", { ...w, hkUuid: "export:1", activityType: "traditional_strength_training" }], ["body", { ...b, hkUuid: "export:2" }]];
      if (order === "export-first") await fp.pub(imp);
      await fp.ing("phone", { workouts: [w], bodySamples: [b] });
      if (order === "native-first") await fp.pub(imp);
      expect(fp.rows("SELECT hk_uuid,source_origin FROM health_workouts")).toEqual([{ hk_uuid: w.hkUuid, source_origin: "healthkit" }]);
      expect(fp.rows("SELECT hk_uuid,source_origin FROM health_body_samples")).toEqual([{ hk_uuid: b.hkUuid, source_origin: "healthkit" }]);
      await fp.ing("ipad", { sourceKind: "ipados", workouts: [w], bodySamples: [b] });
      await fp.store.deleteSource("phone");
      expect(fp.store.getStatus(cfg()).totalWorkouts).toBe(1);
      await fp.ing("ipad", { deletedUuids: [{ domain: "workouts", hkUuid: w.hkUuid }, { domain: "body", hkUuid: b.hkUuid }] });
      expect(fp.store.getStatus(cfg()).totalDays).toBe(0);
      if (order === "export-first") {
        setNow(GOLD.syncedAt);
        const exId = "export:ex-wk";
        await fp.pub([["workouts", { ...G_WK, hkUuid: exId }], ["workout_hr", { ...GOLD.workoutHrSeries![0]!, workoutHkUuid: exId }]]);
        await fp.store.withWriteTransaction((d) => seedTrain(d, G_DATE, exId, true));
        await fp.ing("phone", { workouts: [LEG_WK] });
        expect(fp.rows("SELECT hk_uuid,avg_power_w,elevation_gain_m FROM health_workouts")).toEqual([{ hk_uuid: G_WK.hkUuid, avg_power_w: 210, elevation_gain_m: 32 }]);
        expect(fp.rows("SELECT workout_hk_uuid FROM health_training_workout_links")).toEqual([{ workout_hk_uuid: G_WK.hkUuid }]);
        expect(fp.rows("SELECT fused_workout_hk_uuid FROM health_training_sessions")).toEqual([{ fused_workout_hk_uuid: G_WK.hkUuid }]);
        expect(fp.rows("PRAGMA foreign_key_check")).toEqual([]);
        const hr = (v: number) => ({ workoutHkUuid: G_WK.hkUuid, localDate: G_DATE, stepSec: 10, points: [[0, v] as [number, number]] });
        expect((await fp.ing2("other", { workoutHrSeries: [hr(170)] })).accepted.workoutHrSeries).toBe(0);
        expect((await fp.ing2("watch", { sourceKind: "watch", workouts: [LEG_WK], workoutHrSeries: [hr(130)] })).accepted.workoutHrSeries).toBe(1);
        await fp.store.deleteSource("phone");
        expect(fp.rows("SELECT hr_bpm FROM health_workout_hr_samples")).toEqual([{ hr_bpm: 130 }]);
        setNow(T);
      }
    }
  });

  it("handles hot/cold retention, staging, consent/downsampling, all v2 metrics, idempotent writes, erasure, and migrations", async () => {
    const hot = ["health_timeseries_samples", "health_timeseries_tombstones", "health_workout_hr_samples", "health_sleep_segments", "health_write_receipts"];
    const cold = ["health_daily_metrics", "health_workouts", "health_body_samples", "health_activity_summaries", "health_sleep_nights", "health_sleep_night_sources", "health_characteristics", "health_sync_batches"];
    const pr = openStore("kulo-pr-");
    setNow(GOLD.syncedAt);
    await pr.store.ingest("phone", GOLD, cfg);
    await pr.store.executeIdempotentWrite({ idempotencyKey: "old", action: "w", payload: {} }, () => 1);
    expect(await pr.store.prune(0)).toBe(0);
    const coldBefore = cold.map(pr.cnt);
    setNow(GOLD.syncedAt + 31 * DAY);
    expect(await pr.store.pruneHotData(30)).toBeGreaterThan(0);
    for (const t of hot) expect(pr.cnt(t), t).toBe(0);
    expect(cold.map(pr.cnt)).toEqual(coldBefore);
    expect(await pr.store.prune(30)).toBeGreaterThan(0);
    expect(pr.cnt("health_characteristics")).toBe(1);
    for (const t of cold.filter((x) => x !== "health_characteristics")) expect(pr.cnt(t), t).toBe(0);
    await pr.store.ingest("phone", GOLD, cfg);
    for (const t of hot.slice(0, 4)) expect(pr.cnt(t), t).toBe(0);

    setNow(T);
    const h = openStore();
    const file = h.stage(Array.from({ length: 240 }, (_, i): [string, object] => ["body", { ...bd(), hkUuid: `export:${i}` }]));
    const ab = new AbortController();
    const p1 = h.store.publishImport(file, 0, cfg, ab.signal);
    await nextTurn();
    ab.abort();
    await rej(p1, { name: "AbortError" });
    let cur = cfg();
    const p2 = h.store.publishImport(file, 0, () => cur);
    await nextTurn();
    cur = { ...cur, allowedCategories: ["activity"] };
    await rej(p2, { status: 409, body: { error: "health_import_consent_changed" } });
    await h.store.clearAll(0);
    await rej(h.store.publishImport(file, 0, cfg), { status: 409, body: { currentClearEpoch: 1 } });

    setNow(GOLD.syncedAt);
    const s3 = openStore("kulo-q-");
    const hooks = vi.fn();
    s3.store.setOnCommit(hooks);
    expect(await s3.pub([
      ["daily", GOLD.dailyMetrics![0]!], ["sleep", GOLD.sleepSegments![0]!], ["workouts", G_WK],
      ["body", GOLD.bodySamples![0]!], ["timeseries", GOLD.timeseriesSamples![1]!],
      ["workout_hr", GOLD.workoutHrSeries![0]!], ["activity_summary", GOLD.activitySummaries![0]!], ["characteristics", GOLD.characteristics!],
    ])).toEqual({ importedDays: 1, importedWorkouts: 1, importedSleepNights: 1 });
    expect(hooks).toHaveBeenCalledWith(expect.objectContaining({ kind: "import", sourceDeviceId: EXP_SRC, suppressProactiveEvents: true }));
    await s3.store.ingest("phone", GOLD, cfg);
    const w = { date: G_DATE, days: 1 };
    const Q = s3.store.query.bind(s3.store);
    expect(JSON.stringify(Q("metric_coverage", w, ["vitals"]))).not.toContain("state_of_mind_valence");
    expect(Q("summary", w, [])).toMatchObject({ coverage: { totalDays: 0 }, dailyMetrics: [], workouts: [], sleepNights: [] });
    expect(Q("trends", { ...w, metric: "state_of_mind_valence" }, ["activity"]).series).toEqual([]);
    expect(Q("sleep_stages", w, ["activity"]).segments).toEqual([]);
    expect(Q("workout_detail", { ...w, workoutId: G_WK.hkUuid }, ["sleep"]).workout).toBeFalsy();
    expect(Q("timeseries", w, ["sleep"]).points).toEqual([]);
    expect(Q("cardio_events", w, ["vitals"]).events).toEqual([]);
    expect(Q("activity_summaries", w, ["workouts"]).summaries).toEqual([]);
    for (const [act, opt] of [["summary", { date: "2026-02-31" }], ["workouts", { limit: 101 }], ["trends", { metric: "unknown" }], ["workout_detail", undefined]] as const) {
      expect(() => Q(act, opt as never)).toThrow();
    }
    await s3.store.withWriteTransaction((d) => {
      d.exec("UPDATE health_sleep_nights SET avg_hr_bpm=60, wrist_temp_c=34");
      seedTrain(d, G_DATE, G_WK.hkUuid);
    });
    await s3.ing("phone", { workouts: [{ ...LEG_WK, activeEnergyKcal: 321 }], sleepSegments: GOLD.sleepSegments, syncedAt: GOLD.syncedAt });
    expect(s3.rows("SELECT active_energy_kcal,avg_power_w FROM health_workouts")).toEqual([{ active_energy_kcal: 321, avg_power_w: 210 }]);
    expect(s3.rows("SELECT avg_hr_bpm,wrist_temp_c FROM health_sleep_nights")).toEqual([{ avg_hr_bpm: 60, wrist_temp_c: 34 }]);
    await s3.ing2("phone", { characteristics: { biologicalSex: "other", birthYear: null } });
    expect(s3.rows("SELECT birth_year,biological_sex FROM health_characteristics WHERE source_device_id='phone'")).toEqual([{ birth_year: null, biological_sex: "other" }]);
    await s3.store.deleteSource(EXP_SRC);
    await s3.store.deleteSource("phone");
    expect(s3.rows("SELECT fused_workout_hk_uuid FROM health_training_sessions")).toEqual([{ fused_workout_hk_uuid: null }]);

    vi.mocked(Date.now).mockReturnValue(T);
    const ms = openStore("kulo-met-");
    const inp = Array.from({ length: 25 }, (_, i) => bkt(i));
    await ms.ing2("phone", { timeseriesSamples: inp });
    await ms.ing2("watch", { sourceKind: "watch", timeseriesSamples: [{ ...inp[0]!, valMin: 14, valAvg: 25, valMax: 34 }] });
    expect(ms.store.query("timeseries", { date: DATE }).points?.[0]).toMatchObject({ valAvg: 25 });
    const red = ms.store.query("timeseries", { date: DATE, maxPoints: 1, sourceDeviceId: "phone" });
    const pts = red.points!;
    expect(red).toMatchObject({ downsampled: true, originalCount: 25 });
    expect([Math.min(...pts.map((p) => Number(p.valMin))), Math.max(...pts.map((p) => Number(p.valMax)))]).toEqual([62, 94]);
    expect(pts.reduce((n, p) => n + Number(p.sampleCount), 0)).toBe(inp.reduce((n, p) => n + p.sampleCount!, 0));
    expect(pts.reduce((n, p) => n + Number(p.valAvg) * Number(p.sampleCount), 0))
      .toBeCloseTo(inp.reduce((n, p) => n + p.valAvg! * p.sampleCount!, 0), 8);
    const w0 = wk();
    const ser = { workoutHkUuid: w0.hkUuid, localDate: DATE, stepSec: 10, points: Array.from({ length: 25 }, (_, i): [number, number] => [i * 10, 90 + i]) };
    await ms.ing2("phone", { workouts: [w0], workoutHrSeries: [ser] });
    const wd = ms.store.query("workout_detail", { date: DATE, workoutId: w0.hkUuid, maxPoints: 10 });
    expect(wd.hrSeries!.length).toBeLessThanOrEqual(10);
    expect(wd.hrSummary).toMatchObject({ min: 90, avg: 102, max: 114, pointCount: 25 });
    await ms.ing2("phone", { workoutHrSeries: [{ ...ser, points: [[30, 78]] }] });
    expect(ms.rows("SELECT offset_sec,hr_bpm FROM health_workout_hr_samples")).toEqual([{ offset_sec: 30, hr_bpm: 78 }]);

    const dMets = P.APPLE_HEALTH_DAILY_METRIC_KEYS_V2.map((metric) => {
      const { category, unit, isCumulative } = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
      const v = metric === "state_of_mind_valence" ? -0.4 : metric === "sleeping_wrist_temp_c" ? 34 : 0;
      return { metric, category, unit, timezone: "UTC", localDate: DATE, computedAt: T, ...(isCumulative ? { sum: v } : { avg: v }) };
    });
    const bVals = { body_mass_kg: 60.5, body_fat_pct: 16, height_cm: 160, bmi: 23.63, lean_body_mass_kg: 50.8 };
    const bSamps = P.APPLE_HEALTH_BODY_METRICS_V2.map((m) => ({
      ...bd(), metric: m, unit: P.APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[m].unit, value: bVals[m],
    }));
    expect((await ms.ing2("phone", { dailyMetrics: dMets, bodySamples: bSamps })).accepted).toMatchObject({ dailyMetrics: 26, bodySamples: 5 });
    for (const m of dMets) {
      expect(ms.store.query("trends", { date: DATE, metric: m.metric }, P.APPLE_HEALTH_ALL_CATEGORIES))
        .toMatchObject({ unit: m.unit, series: [{ localDate: DATE, value: m.sum ?? m.avg }] });
    }
    const life = dMets.filter((r) => r.category === "lifestyle");
    expect((await ms.ing2("opt-out", { dailyMetrics: life }, () => ({ ...cfg(), extAllowedCategories: [] }))).accepted.dailyMetrics).toBe(0);
    expect((await ms.ing2("opt-in", { dailyMetrics: life }, () => ({ ...cfg(), allowedCategories: [], extAllowedCategories: ["lifestyle"] }))).accepted.dailyMetrics).toBe(6);

    const hotDefs = [
      ["hr_5m", "heart", "bpm"],
      ["hrv_sdnn_ms", "heart", "ms"],
      ["hr_recovery_1m_bpm", "heart", "bpm"],
      ["high_hr_event", "heart", "event"],
      ["low_hr_event", "heart", "event"],
      ["irregular_rhythm_event", "heart", "event"],
      ["ecg_summary", "heart", "summary"],
      ["respiratory_rate_rpm", "vitals", "rpm"],
      ["spo2_pct", "vitals", "pct"],
      ["bp_systolic_mmhg", "vitals", "mmHg"],
      ["bp_diastolic_mmhg", "vitals", "mmHg"],
      ["blood_glucose_mg_dl", "vitals", "mg_dl"],
      ["state_of_mind_valence", "lifestyle", "score"],
    ] as const;
    expect(hotDefs.map(([m]) => m).sort()).toEqual([...P.APPLE_HEALTH_TIMESERIES_METRICS].sort());
    const hPts = hotDefs.map(([metric, , unit], i) => ({
      localDate: DATE, bucketStartMs: T + i, timezone: "UTC", metric, unit, computedAt: T,
      ...(metric === "hr_5m" ? { resolutionSec: 300 } : { resolutionSec: 0, hkUuid: randomUUID() }),
    }));
    const hRes = await ms.ing2("heart", {
      timeseriesSamples: hPts, timeseriesClearedDays: hPts.map(({ metric }) => ({ metric, localDate: DATE, clearedAt: T - 1 })),
    }, () => ({ ...cfg(), allowedCategories: ["heart"] }));
    expect(hRes).toMatchObject({ accepted: { timeseriesSamples: 7, timeseriesClearedDays: 7 }, ignoredDisallowedCategoryCount: 12 });
    await ms.ing2("all", { timeseriesSamples: hPts.map((p) => ({ ...p, ...(p.resolutionSec === 0 ? { hkUuid: randomUUID() } : {}) })) });
    for (const [metric, cat, unit] of hotDefs) {
      expect(ms.store.query("timeseries", { date: DATE, metric, sourceDeviceId: "all" }, [cat])).toMatchObject({ unit, originalCount: 1 });
      expect(ms.store.query("timeseries", { date: DATE, metric }, [cat === "heart" ? "vitals" : "heart"]).points).toEqual([]);
    }

    const ts = openStore("kulo-ts-");
    const starts = () => ts.rows("SELECT bucket_start_ms FROM health_timeseries_samples ORDER BY bucket_start_ms").map((r) => r.bucket_start_ms);
    await ts.ing2("phone", { timeseriesSamples: [bkt(0), bkt(1)] });
    await ts.ing2("phone", { timeseriesSamples: [bkt(1, T + 1), bkt(3, T + 1), bkt(0, T - 1)] });
    expect(starts()).toEqual([1, 3].map((i) => bkt(i).bucketStartMs));
    await ts.ing2("phone", { timeseriesClearedDays: [{ metric: "hr_5m", localDate: DATE, clearedAt: T + 2 }] });
    expect(starts()).toEqual([]);
    expect((await ts.ing2("phone", { timeseriesSamples: [bkt(5, T + 2)] })).accepted.timeseriesSamples).toBe(0);
    expect((await ts.ing2("phone", { timeseriesSamples: [bkt(4, T + 3), bkt(5, T + 4)] })).accepted.timeseriesSamples).toBe(2);
    expect(ts.cnt("health_timeseries_tombstones")).toBe(0);

    const ev: P.AppleHealthTimeseriesSample = { ...bkt(0), resolutionSec: 0, metric: "high_hr_event", hkUuid: randomUUID(), unit: "event" };
    await ts.ing2("phone", { timeseriesSamples: [ev] });
    await ts.ing2("watch", { sourceKind: "watch", timeseriesSamples: [{ ...ev, valAvg: 190 }] });
    await ts.ing2("phone", { timeseriesSamples: [{ ...ev, bucketStartMs: T + 1, valAvg: 110 }] });
    const evQ = "SELECT source_device_id,hk_uuid,bucket_start_ms,val_avg FROM health_timeseries_samples WHERE metric='high_hr_event'";
    expect(ts.rows(evQ)).toEqual([{ source_device_id: "phone", hk_uuid: ev.hkUuid, bucket_start_ms: T + 1, val_avg: 110 }]);
    await ts.ing2("phone", { deletedUuids: [{ domain: "timeseries", hkUuid: ev.hkUuid! }] });
    expect(ts.rows(evQ).map((r) => r.source_device_id)).toEqual(["watch"]);
    await ts.ing2("watch", { deletedUuids: [{ domain: "cardio_event", hkUuid: ev.hkUuid! }] });
    expect(ts.rows(evQ)).toEqual([]);

    const rng = { localDate: DATE, moveMode: "active_energy" as const, activeEnergyKcal: 100, isPaused: false, computedAt: T };
    await ts.ing2("phone", { activitySummaries: [rng] });
    await ts.ing2("watch", { sourceKind: "watch", activitySummaries: [{ ...rng, activeEnergyKcal: 300 }] });
    const inv = { domain: "activity_summary" as const, hkUuid: randomUUID(), localDate: DATE };
    await ts.ing2("watch", { sourceKind: "watch", deletedUuids: [inv], activitySummaries: [{ ...rng, computedAt: T + 1, activeEnergyKcal: 250 }] });
    await ts.ing2("watch", { sourceKind: "watch", activitySummaries: [rng] });
    expect(ts.store.query("activity_summaries", { date: DATE }).summaries).toMatchObject([{ activeEnergyKcal: 250 }]);
    await ts.ing2("watch", { sourceKind: "watch", deletedUuids: [inv] });
    expect(ts.store.query("activity_summaries", { date: DATE }).summaries).toMatchObject([{ activeEnergyKcal: 100 }]);

    const req = { idempotencyKey: "k1", action: "set", expectedClearEpoch: 0, payload: { z: [{ b: 2, a: 1 }], x: "g" } };
    expect(await ts.store.executeIdempotentWrite(req, (d) => {
      d.exec("UPDATE health_profile SET subjective_version=1 WHERE id=1");
      return { v: 1 };
    })).toEqual({ replayed: false, result: { v: 1 } });
    const rep = vi.fn(() => 0);
    expect(await ts.store.executeIdempotentWrite({ ...req, payload: { x: "g", z: [{ a: 1, b: 2 }] } }, rep)).toEqual({ replayed: true, result: { v: 1 } });
    await expect(ts.store.executeIdempotentWrite({ ...req, action: "del" }, rep)).rejects.toMatchObject({ status: 409, body: { error: "idempotency_payload_mismatch" } });
    const rReq = { ...req, idempotencyKey: "retry" };
    await expect(ts.store.executeIdempotentWrite(rReq, (d) => {
      d.exec("UPDATE health_profile SET subjective_version=99");
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(await Promise.all([1, 2].map(() => ts.store.executeIdempotentWrite(rReq, rep)))).toEqual([{ replayed: false, result: 0 }, { replayed: true, result: 0 }]);

    const full = openStore("kulo-fl-");
    vi.mocked(Date.now).mockReturnValue(GOLD.syncedAt);
    const marker = "UNIQUE_ERASURE_TEST_MARKER";
    const dest = path.join(full.dir, "backup.sqlite");
    await full.store.ingest("phone", { ...GOLD, deviceName: marker }, cfg);
    await full.ing2("phone", { dailyMetrics: [daily(0, { empty: true })] });
    await full.store.executeIdempotentWrite({ idempotencyKey: "t", action: "seed", payload: {} }, (d) => {
      d.exec(`UPDATE health_profile SET objective_json='{"s":1}',subjective_json='{"g":1}',subjective_version=3 WHERE id=1;
        INSERT INTO health_profile_revisions(version,subjective_json,changed_by,change_summary,created_at) VALUES (3,'{}','owner','set',123);
        INSERT INTO health_baselines(local_date,metric,computed_at) VALUES ('${G_DATE}','steps',123);
        INSERT INTO health_event_log(event_key,event_type,clear_epoch,triggered_at) VALUES ('ev','workout',0,123);
        INSERT INTO health_training_sync_state(source,enabled) VALUES ('xunji',1);`);
      seedTrain(d, G_DATE, G_WK.hkUuid, true);
      return true;
    });
    expect(await full.store.backupTo(dest)).toBe(true);
    expect(withDb(dest, (d) => d.prepare("SELECT device_name FROM health_sources").get()?.device_name, true)).toBe(marker);
    expect(full.store.getClusterMeta()?.sha256).toBe(createHash("sha256").update(fs.readFileSync(dest)).digest("hex"));
    const tbls = full.rows("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'health_%' AND name<>'health_profile'").map((r) => String(r.name));
    for (const t of tbls) expect(full.cnt(t), t).toBeGreaterThan(0);
    const vSpy = await full.store.withWriteTransaction((d) => {
      const orig = d.exec.bind(d);
      return vi.spyOn(d, "exec").mockImplementation((sql) => {
        if (sql === "VACUUM") throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
        orig(sql);
      });
    }, { markChanged: false });
    try {
      expect(await full.store.clearAll(0)).toEqual({ ok: true, clearEpoch: 1, clearedAt: GOLD.syncedAt });
      expect(full.store.hasPendingPhysicalCleanup()).toBe(true);
    } finally {
      vSpy.mockRestore();
    }
    expect(await full.store.runPendingPhysicalCleanup()).toBe(true);
    for (const t of tbls) expect(full.cnt(t), t).toBe(0);
    expect(fs.statSync(`${full.store.dbPath}-wal`).size).toBe(0);
    expect(fs.readFileSync(full.store.dbPath).includes(marker)).toBe(false);

    vi.mocked(Date.now).mockReturnValue(T);
    const b = openStore("kulo-bsy-");
    await b.ing("phone", { dailyMetrics: [daily(37)] });
    await b.store.withWriteTransaction((d) => d.exec("PRAGMA busy_timeout=1"), { markChanged: false });
    const rdr = new DatabaseSync(b.store.dbPath, { readOnly: true });
    try {
      rdr.exec("BEGIN");
      expect(rdr.prepare("SELECT sum_value FROM health_daily_metrics").get()?.sum_value).toBe(37);
      expect(await b.store.clearAll(0)).toEqual({ ok: true, clearEpoch: 1, clearedAt: T });
      expect(await b.store.runPendingPhysicalCleanup()).toBe(false);
    } finally {
      rdr.close();
    }
    expect(await b.store.runPendingPhysicalCleanup()).toBe(true);
    expect(fs.statSync(`${b.store.dbPath}-wal`).size).toBe(0);

    const rm = openStore("kulo-mig-");
    expect([rm.store.getClusterMeta(), rm.store.withReadDb((d) => d), await rm.store.migrateIfNeeded(), await rm.store.pruneHotData(), await rm.store.runPendingPhysicalCleanup()])
      .toEqual([undefined, undefined, false, 0, false]);
    const v1Info = withDb(rm.store.dbPath, (d) => seedV1(d));
    const bV1 = fs.readFileSync(rm.store.dbPath);
    const ch = vi.fn();
    rm.store.setOnWrite(ch);
    expect(rm.store.getClusterMeta()).toMatchObject({ clearTargetEpoch: 4, appliedClearEpoch: 4, schemaVersion: 1 });
    expect(() => rm.store.withReadDb((d) => d!.exec("UPDATE sync_meta SET cleared_at=0"))).toThrow(/read.?only/i);
    expect(rm.store.query("summary", { date: "2026-12-01" })).toMatchObject({ dailyMetrics: [{ sum: 6300 }] });
    expect(fs.readFileSync(rm.store.dbPath).equals(bV1)).toBe(true);
    expect([await rm.store.migrateIfNeeded(), rm.store.getClusterMeta()?.schemaVersion, await rm.store.migrateIfNeeded()]).toEqual([true, 2, false]);
    expect(ch).toHaveBeenCalledOnce();

    for (const ver of [3n, 9_007_199_254_740_993n]) {
      const fut = openStore("kulo-fut-");
      withDb(fut.store.dbPath, (d) => {
        d.exec(APPLE_HEALTH_SCHEMA_V1);
        d.prepare("UPDATE sync_meta SET schema_version=?").run(ver);
      });
      const snap = fs.readFileSync(fut.store.dbPath);
      expect(() => fut.store.getStatus(cfg())).toThrow(AppleHealthSchemaVersionError);
      await expect(fut.store.migrateIfNeeded()).rejects.toMatchObject({ foundVersion: Number(ver) });
      expect(fs.readFileSync(fut.store.dbPath).equals(snap)).toBe(true);
    }
    const autoOps: Array<[string, (m: ReturnType<typeof openStore>) => Promise<unknown>]> = [
      ["ingest", (m) => m.ing2("phone", { clearEpoch: 3, characteristics: { birthYear: 1994 } })],
      ["publishImport", (m) => m.pub([["characteristics", { birthYear: 1994 }]], 3)],
      ["clearAll", (m) => m.store.clearAll(3)],
      ["executeIdempotentWrite", (m) => m.store.executeIdempotentWrite({ idempotencyKey: "m", action: "t", payload: {} }, () => 1)],
    ];
    for (const [cmd, run] of autoOps) {
      const m = openStore("kulo-am-");
      withDb(m.store.dbPath, (d) => d.exec(`${APPLE_HEALTH_SCHEMA_V1}; UPDATE sync_meta SET clear_epoch=3,applied_clear_epoch=2 WHERE id=1`));
      await run(m);
      expect(m.store.getClusterMeta()?.schemaVersion, cmd).toBe(2);
    }

    const mem = new DatabaseSync(":memory:");
    registerCleanup(() => mem.close());
    const { workoutId } = seedV1(mem);
    mem.exec("ALTER TABLE health_sources ADD COLUMN device_model TEXT; ALTER TABLE health_workouts ADD COLUMN avg_power_w REAL");
    mem.exec("PRAGMA foreign_keys=OFF; CREATE TABLE bad(w TEXT REFERENCES health_workouts(hk_uuid)); INSERT INTO bad VALUES ('missing')");
    const origSch = mem.prepare("SELECT * FROM sqlite_schema ORDER BY type, name").all();
    expect(() => migrateHealthSchemaV1ToV2(mem)).toThrow();
    expect(mem.prepare("SELECT * FROM sqlite_schema ORDER BY type, name").all()).toEqual(origSch);
    mem.exec("DELETE FROM bad");
    expect([migrateHealthSchemaV1ToV2(mem), migrateHealthSchemaV1ToV2(mem)])
      .toEqual([{ migrated: true, fromVersion: 1, toVersion: 2 }, { migrated: false, fromVersion: 2, toVersion: 2 }]);
    seedTrain(mem, "2026-12-01", workoutId, true);
    mem.exec(`INSERT INTO health_workout_hr_samples(workout_hk_uuid,local_date,offset_sec,hr_bpm) VALUES ('${workoutId}','2026-12-01',30,129);
      SAVEPOINT b_del; DELETE FROM health_workouts WHERE hk_uuid='${workoutId}';`);
    expect([mem.prepare("SELECT * FROM health_workout_hr_samples").all(), mem.prepare("SELECT fused_workout_hk_uuid FROM health_training_sessions").all()])
      .toEqual([[], [{ fused_workout_hk_uuid: null }]]);
    mem.exec("ROLLBACK TO b_del; RELEASE b_del; DELETE FROM health_training_sessions WHERE id='s'");
    expect(mem.prepare("SELECT * FROM health_training_sets").all()).toEqual([]);
    const fresh = new DatabaseSync(":memory:");
    registerCleanup(() => fresh.close());
    initHealthSchemaV2(fresh);
    expect(fresh.prepare("SELECT id FROM health_profile").all()).toEqual([{ id: 1 }]);

    const baseM = { clearTargetEpoch: 4, appliedClearEpoch: 4, clearedAt: v1Info.clearedAt, sha256: "a".repeat(64) };
    expect([CLUSTER_HEALTH_PROFILE_V2_CAPABILITY, SUPPORTED_STANDBY_SYNC_CAPABILITIES.has("health-profile-v2")]).toEqual(["health-profile-v2", true]);
    for (const vNum of [1, 2]) expect(parseHealthClusterMeta({ ...baseM, schemaVersion: vNum }).schemaVersion).toBe(vNum);
    for (const vNum of [0, 3]) expect(() => parseHealthClusterMeta({ ...baseM, schemaVersion: vNum })).toThrow();
    const sDir = useTempDir("kulo-sn-");
    const sFile = path.join(sDir, "health.sqlite");
    await backup(mem, sFile);
    const sha256 = createHash("sha256").update(fs.readFileSync(sFile)).digest("hex");
    const sInv = { sqlite: [{ name: "health.sqlite" as const, sha256 }], files: [] };
    const extras = buildSnapshotExtras(sDir, sInv.sqlite, sInv.files);
    expect(extras.requiredCapabilities).toEqual(["apns-health-v1", "health-profile-v2"]);
    expect(() => validateSnapshotForStaging({ ...sInv, ...extras, requiredCapabilities: [] }, new Set(["apns-health-v1"]))).toThrow(/health-profile-v2/);

    expect([isSafeMemoryText("training source uses xjllm_test-Key_01."), isSafeMemoryText("connected")]).toEqual([false, true]);
    const refs = vi.fn(async () => {
      throw new Error("vault is locked");
    });
    await expect(hasRequiredStartupSecrets({ storedRefs: async () => ["health:xunji", "health:other", "apns:auth-key"], refs })).resolves.toBe(false);
    expect(refs).not.toHaveBeenCalled();
    await expect(hasRequiredStartupSecrets({ refs: async () => ["apns:auth-key", "health:xunji", "connection:ssh"] })).resolves.toBe(true);
  });
});

type ZipEntry = {
  name: string;
  content?: string;
  method?: number;
  flags?: number;
  mode?: number;
  declaredSize?: number;
  badCrc?: boolean;
};

function buildZip(entries: ZipEntry[], zip64 = false) {
  const files: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const e of entries) {
    const nm = Buffer.from(e.name);
    const data = Buffer.from(e.content ?? "");
    const m = e.method ?? 8;
    const pk = m === 8 ? deflateRawSync(data) : data;
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50);
    for (const [v, p] of [[20, 4], [e.flags ?? 0x800, 6], [m, 8], [nm.length, 26]] as const) l.writeUInt16LE(v, p);
    for (const [v, p] of [[e.badCrc ? 1 : crc32(data), 14], [pk.length, 18], [e.declaredSize ?? data.length, 22]] as const) l.writeUInt32LE(v, p);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50);
    c.writeUInt16LE(0x0314, 4);
    l.copy(c, 6, 4, 28);
    c.writeUInt32LE(((e.mode ?? 0o100600) << 16) >>> 0, 38);
    c.writeUInt32LE(off, 42);
    files.push(l, nm, pk);
    central.push(c, nm);
    off += l.length + nm.length + pk.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  for (const [v, p] of [[zip64 ? 0xffff : entries.length, 8], [zip64 ? 0xffff : entries.length, 10]] as const) end.writeUInt16LE(v, p);
  for (const [v, p] of [[zip64 ? 0xffffffff : cd.length, 12], [zip64 ? 0xffffffff : off, 16]] as const) end.writeUInt32LE(v, p);
  const suf: Buffer[] = [];
  if (zip64) {
    const r = Buffer.alloc(56);
    r.writeUInt32LE(0x06064b50);
    for (const [v, p] of [[44, 4], [entries.length, 24], [entries.length, 32], [cd.length, 40], [off, 48]] as const) r.writeBigUInt64LE(BigInt(v), p);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50);
    loc.writeBigUInt64LE(BigInt(off + cd.length), 8);
    loc.writeUInt32LE(1, 16);
    suf.push(r, loc);
  }
  return Buffer.concat([...files, cd, ...suf, end]);
}

const T0 = "2026-11-25 06:00:00 +0530";
const T1 = "2026-11-25 06:01:00 +0530";
const T2 = "2026-11-25 06:02:00 +0530";
const IP = 'sourceName="iPhone"';
const WT = 'sourceName="Fitness" device="&lt;Apple Watch&gt;"';
const rec = (t: string, u: string, v: number, src = IP, a = T0, b = T0) =>
  `<Record type="HKQuantityTypeIdentifier${t}" unit="${u}" value="${v}" ${src} startDate="${a}" endDate="${b}"/>`;
const STEPS_XML = rec("StepCount", "count", 100, IP, T0, T2) + rec("StepCount", "count", 60, WT, T1, T2);
const SAMPLE_XML = `<HealthData>${STEPS_XML}</HealthData>`;

async function impSvc(importLimits?: Partial<AppleHealthImportLimits>) {
  const root = useTempDir("kulo-imp-");
  const stateDir = path.join(root, "state");
  const identityDir = path.join(root, "id");
  const newIdentityDir = path.join(root, "id2");
  const staging = path.join(stateDir, "cache", "health-import");
  await mkdir(path.join(staging, "interrupted"), { recursive: true });
  await writeFile(path.join(staging, "interrupted", "input.zip"), "stale");
  const service = new AppleHealthService({
    stateDir, identityDir, getIdentityDir: () => newIdentityDir,
    canWrite: () => true, saveConfig: async () => {}, importLimits,
  });
  registerCleanup(() => service.close());
  await service.start();
  await service.updateConfig({ enabled: true, retentionDays: 0 });
  const wait = async (id: string) => {
    await vi.waitFor(() => expect(service.getImportJob(id)?.status).toMatch(/^(succeeded|failed|cancelled)$/), { interval: 10, timeout: 10_000 });
    return service.getImportJob(id)!;
  };
  const upload = async (content: Buffer | string, name = "export.xml") => {
    const buf = typeof content === "string" ? Buffer.from(content) : content;
    return wait((await service.startUpload(Readable.from([buf.subarray(0, 5), buf.subarray(5)]), name)).jobId);
  };
  const staged = () => readdir(staging).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : Promise.reject(e)));
  const qRows = (sql: string) => service.store.withReadDb((d) => d!.prepare(sql).all())!;
  return { service, root, stateDir, identityDir, newIdentityDir, staging, upload, staged, wait, qRows };
}

describe("Apple Health streaming XML & ZIP import", () => {
  it("converts 24 metrics, mindful/mood/body/workouts/rings/traits/ZIP64 and enforces XML/ZIP/path safety limits", async () => {
    const s = await impSvc();
    expect(await s.staged()).toEqual([]);
    const mets = [
      ["StepCount", "count", 41, "steps", 41],
      ["ActiveEnergyBurned", "kJ", 418.4, "active_energy_kcal", 100],
      ["BasalEnergyBurned", "kcal", 1200, "basal_energy_kcal", 1200],
      ["DistanceWalkingRunning", "km", 2, "distance_walking_running_m", 2000],
      ["FlightsClimbed", "count", 5, "flights_climbed", 5],
      ["AppleExerciseTime", "s", 180, "exercise_minutes", 3],
      ["AppleStandTime", "min", 12, "stand_minutes", 12],
      ["HeartRate", "count/min", 75, "heart_rate_bpm", 75],
      ["RestingHeartRate", "bpm", 55, "resting_heart_rate_bpm", 55],
      ["WalkingHeartRateAverage", "count/min", 95, "walking_heart_rate_avg_bpm", 95],
      ["HeartRateRecoveryOneMinute", "bpm", 24, "hr_recovery_1m_bpm", 24],
      ["HeartRateVariabilitySDNN", "s", 0.044, "hrv_sdnn_ms", 44],
      ["VO2Max", "mL/kg/min", 40, "vo2_max", 40],
      ["RespiratoryRate", "rpm", 14, "respiratory_rate_rpm", 14],
      ["OxygenSaturation", "%", 0.97, "spo2_pct", 97],
      ["AppleSleepingWristTemperature", "degF", 98.6, "sleeping_wrist_temp_c", 37],
      ["AppleSleepingBreathingDisturbances", "count", 2.5, "sleep_breathing_disturbances", 2.5],
      ["BloodPressureSystolic", "mmHg", 121, "bp_systolic_mmhg", 121],
      ["BloodPressureDiastolic", "mmHg", 72, "bp_diastolic_mmhg", 72],
      ["BloodGlucose", "mmol&lt;180.1558800000541&gt;/L", 5.5, "blood_glucose_mg_dl", 99.085734],
      ["TimeInDaylight", "s", 1800, "daylight_minutes", 40],
      ["EnvironmentalAudioExposure", "dBASPL", 45, "env_audio_db", 55],
      ["HeadphoneAudioExposure", "dBASPL", 71, "headphone_audio_db", 71],
      ["DietaryWater", "L", 1, "dietary_water_ml", 1129.5735295625],
    ] as const;
    const qty = mets.filter(([t]) => t !== "BloodPressureDiastolic").map(([t, u, v]) => rec(t, u, v)).join("");
    const corr = `<Correlation type="HKCorrelationTypeIdentifierBloodPressure">${rec("BloodPressureSystolic", "mmHg", 121)}${rec("BloodPressureDiastolic", "mmHg", 72)}</Correlation>`;
    const extra = [
      ["TimeInDaylight", "min", 10], ["EnvironmentalAudioExposure", "dB", 65], ["DietaryWater", "fl_oz_us", 1],
      ["DietaryWater", "mL", 100], ["AppleSleepingWristTemperature", "C", 10], ["AppleSleepingWristTemperature", "°F", 130],
    ].map(([t, u, v]) => rec(t as string, u as string, v as number)).join("");
    expect(await s.upload(`<HealthData>${qty}${corr}${extra}</HealthData>`)).toMatchObject({ status: "succeeded", importedDays: 1 });
    const dRows = s.qRows("SELECT * FROM health_daily_metrics");
    expect(dRows).toHaveLength(mets.length);
    for (const [, , , metric, val] of mets) {
      const col = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric].isCumulative ? "sum_value" : "avg_value";
      expect(dRows.find((x) => x.metric === metric)![col], metric).toBeCloseTo(val, 7);
    }

    const s2 = await impSvc();
    const mind = (a: string, b: string, src: string) =>
      `<Record type="HKCategoryTypeIdentifierMindfulSession" startDate="${a} +0000" endDate="${b} +0000" ${src}><MetadataEntry key="HKTimeZone" value="Asia/Kolkata"/></Record>`;
    const m1 = mind("2026-11-25 18:28:30", "2026-11-25 18:31:30", IP);
    const m2 = mind("2026-11-25 18:29:00", "2026-11-25 18:32:00", WT);
    const m3 = mind("2026-11-25 18:33:15", "2026-11-25 18:33:45", IP);
    const mood = ['valence="-0.5"', 'valence="0"', 'valence="-1.3"', ""].map((v) => `<StateOfMind startDate="${T0}" endDate="${T0}" ${v}/>`).join("");
    const bodyXml = ([
      ["BodyMass", "g", 66400],
      ["BodyFatPercentage", "%", 0.21],
      ["Height", "ft", 5.5],
      ["Height", "in", 72],
      ["Height", "cm", 162],
      ["BodyMassIndex", "count", 25],
      ["LeanBodyMass", "kg", 48],
      ["BodyMass", "kg", 0.2],
      ["BodyFatPercentage", "%", 120],
      ["Height", "m", 10],
      ["BodyMassIndex", "count", 4.99],
      ["LeanBodyMass", "kg", 401],
    ] as const).map(([k, u, v]) => rec(k, u, v)).join("");
    const ws = (rows: readonly (readonly [string, string, number])[]) =>
      rows.map(([t, u, a]) => `<WorkoutStatistics type="HKQuantityTypeIdentifier${t}" unit="${u}" average="${a}"/>`).join("");
    const wkXml = (act: string, rows: readonly (readonly [string, string, number])[], el: string) =>
      `<Workout workoutActivityType="HKWorkoutActivityType${act}" startDate="${T0}" endDate="${T2}">${ws(rows)}<MetadataEntry key="HKElevationAscended" value="${el}"/></Workout>`;
    const runS = [
      ["RunningPower", "kW", 0.24],
      ["RunningSpeed", "km/hr", 12],
      ["RunningStrideLength", "cm", 105],
      ["RunningGroundContactTime", "s", 0.252],
      ["RunningVerticalOscillation", "mm", 81],
    ] as const;
    const cycS = [
      ["CyclingSpeed", "mph", 10],
      ["CyclingCadence", "count/min", 92],
      ["CyclingPower", "J/s", 185],
    ] as const;
    const when = new Date(Date.now() - DAY).toISOString();
    const evTag = (k: string, m = "") => `<Record type="HKCategoryTypeIdentifier${k}" startDate="${when}" endDate="${when}">${m}</Record>`;
    const cXml = '<Me HKCharacteristicTypeIdentifierDateOfBirth="1988-04-03" HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexOther"/>' +
      evTag("HighHeartRateEvent", '<MetadataEntry key="HKMetadataKeyHeartRateEventThreshold" value="120 count/min"/>') +
      evTag("LowHeartRateEvent", '<MetadataEntry key="HKHeartRateEventThreshold" value="45"/>') + evTag("IrregularHeartRhythmEvent");
    expect(await s2.upload(`<HealthData>${m2}${m1}${m3}${m1}${mood}${bodyXml}${wkXml("Running", runS, "3200 cm")}${wkXml("Cycling", cycS, "41 m")}${cXml}</HealthData>`))
      .toMatchObject({ status: "succeeded", importedWorkouts: 2 });
    expect(s2.qRows("SELECT local_date,sum_value FROM health_daily_metrics WHERE metric='mindful_minutes' ORDER BY local_date"))
      .toEqual([{ local_date: "2026-11-25", sum_value: 1.5 }, { local_date: "2026-11-26", sum_value: 2.5 }]);
    expect(s2.qRows("SELECT avg_value,min_value,max_value,sample_count FROM health_daily_metrics WHERE metric='state_of_mind_valence'"))
      .toEqual([{ avg_value: -0.25, min_value: -0.5, max_value: 0, sample_count: 2 }]);
    expect(s2.qRows("SELECT metric,value FROM health_body_samples")).toHaveLength(7);
    expect(s2.service.query("workouts")).toMatchObject({
      workouts: expect.arrayContaining([
        expect.objectContaining({ activityType: "running", avgPowerW: 240, avgPaceSecPerKm: 300, avgStrideLengthM: 1.05, avgGctMs: 252, elevationGainM: 32 }),
        expect.objectContaining({ activityType: "cycling", avgPowerW: 185, avgCadenceSpm: 92, elevationGainM: 41 }),
      ]),
    });
    const evSql = "SELECT metric,hk_uuid,meta_json FROM health_timeseries_samples ORDER BY metric";
    const ev1 = s2.qRows(evSql);
    expect(ev1).toEqual([
      { metric: "high_hr_event", hk_uuid: expect.stringMatching(/^export:[0-9a-f]{64}$/), meta_json: JSON.stringify({ thresholdBpm: 120 }) },
      { metric: "irregular_rhythm_event", hk_uuid: expect.stringMatching(/^export:/), meta_json: null },
      { metric: "low_hr_event", hk_uuid: expect.stringMatching(/^export:/), meta_json: JSON.stringify({ thresholdBpm: 45 }) },
    ]);
    await s2.upload(`<HealthData>${cXml}</HealthData>`);
    expect(s2.qRows(evSql)).toEqual(ev1);
    expect(s2.qRows("SELECT birth_year,biological_sex FROM health_characteristics")).toEqual([{ birth_year: 1988, biological_sex: "other" }]);
    await s2.service.updateConfig({ allowedCategories: ["heart"] });
    expect(await s2.upload(`<HealthData>${mind("2026-11-28 12:00:00", "2026-11-28 12:30:00", WT)}</HealthData>`)).toMatchObject({ importedDays: 0 });

    await s2.service.updateConfig({ allowedCategories: [...P.APPLE_HEALTH_CATEGORIES] });
    for (const hour of [0, 12] as const) {
      const base = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`) - 4 * DAY;
      const dAt = (o: number) => new Date(base + o * DAY).toISOString().slice(0, 10);
      const clk = vi.spyOn(Date, "now").mockReturnValue(base + hour * 3_600_000);
      try {
        await s2.service.clearAll();
      } finally {
        clk.mockRestore();
      }
      const en =
        'activityMoveMode="HKActivityMoveModeActiveEnergy" activeEnergyBurned="418.4" ' +
        'activeEnergyBurnedGoal="836.8" activeEnergyBurnedUnit="kJ" ' +
        'appleExerciseTime="40" appleExerciseTimeGoal="30" appleStandHours="8" appleStandHoursGoal="12"';
      const mv = 'moveMode="apple_move_time" appleMoveTime="0" appleMoveTimeGoal="60" isPaused="1"';
      const xml =
        `${[-1, 0, 1].map((o) => `<ActivitySummary dateComponents="${dAt(o)}" ${en}/>`).join("")}` +
        `<ActivitySummary dateComponents="${dAt(2)}" ${mv}/>` +
        `<ActivitySummary dateComponents="2026-02-31" activeEnergyBurned="500"/>`;
      expect(await s2.upload(`<HealthData>${xml}</HealthData>`)).toMatchObject({ status: "succeeded", importedDays: hour === 0 ? 3 : 2 });
      expect(s2.qRows("SELECT local_date FROM health_activity_summaries ORDER BY local_date").map((r) => r.local_date))
        .toEqual(hour === 0 ? [dAt(0), dAt(1), dAt(2)] : [dAt(1), dAt(2)]);
    }

    for (const [name, method, zip64] of [["export.xml", 8, false], ["导出.xml", 0, false], ["Exportación.xml", 8, true]] as const) {
      const z = buildZip([
        { name: "apple_health_export/", mode: 0o040700 },
        { name: "apple_health_export/export_CDA.XML", content: "<ClinicalDocument/>" },
        { name: `apple_health_export/${name}`, method, content: SAMPLE_XML },
      ], zip64);
      expect(await s.upload(z, "export.zip")).toMatchObject({ status: "succeeded", importedDays: 1 });
      expect(s.service.query("trends", { metric: "steps" })).toMatchObject({ series: [{ localDate: "2026-11-25", value: 110 }] });
      expect(await s.staged()).toEqual([]);
    }
    const dtd = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [<!ELEMENT HealthData (Record*,Workout*)><!ATTLIST HealthData locale CDATA "100% public">]>\n';
    const hrW = 'sourceName="Fitness" sourceBundleId="com.apple.Watch"';
    const dtdB = rec("HeartRate", "count/min", 120, IP) + rec("HeartRate", "count/min", 80, hrW) +
      rec("HeartRate", "count/min", 100, hrW, T1, T1) + rec("ActiveEnergyBurned", "kcal", 7, WT) +
      `<Record type="HKCategoryTypeIdentifierSleepAnalysis" value="HKCategoryValueSleepAnalysisAsleepDeep" startDate="${T0}" endDate="${T1}"/>`;
    const localXml = path.join(s.root, "导出.xml");
    await writeFile(localXml, `${dtd}<HealthData>${STEPS_XML}${dtdB}</HealthData>`);
    expect(await s.wait((await s.service.startLocalImport(localXml)).jobId)).toMatchObject({ status: "succeeded", importedDays: 1, importedSleepNights: 1 });
    expect(s.service.query("summary")).toMatchObject({
      dailyMetrics: expect.arrayContaining([
        expect.objectContaining({ metric: "heart_rate_bpm", avg: 90 }),
        expect.objectContaining({ metric: "active_energy_kcal", sum: 7 }),
      ]),
    });

    const tzS = await impSvc();
    const tzRecs = ["America/Los_Angeles", "Invalid/Timezone"].map((z, i) =>
      rec("StepCount", "count", i + 1, IP, `2026-11-25 02:3${i}:00 +0530`, `2026-11-25 02:3${i}:00 +0530`)
        .replace("/>", `><MetadataEntry key="HKTimeZone" value="${z}"/></Record>`));
    await tzS.upload(`<HealthData>${tzRecs.join("")}</HealthData>`);
    expect(tzS.service.query("trends", { metric: "steps" })).toMatchObject({ series: [{ localDate: "2026-11-24", value: 1 }, { localDate: "2026-11-25", value: 2 }] });
    const pfx = "<!DOCTYPE HealthData [<!--";
    const split = `${pfx}${"x".repeat(65_534 - pfx.length)}-->\n<!ELEMENT HealthData ANY><!ATTLIST HealthData note CDATA "100% SYSTEM">]><HealthData note="`;
    expect(await tzS.upload(`${split}${"x".repeat(131_070 - split.length)}&amp;&#x31;">${STEPS_XML}</HealthData>`)).toMatchObject({ status: "succeeded" });

    const failUp = async (svc: Awaited<ReturnType<typeof impSvc>>, data: Buffer | string, pat: RegExp, fn?: string) =>
      expect(await svc.upload(data, fn), fn ?? String(pat)).toMatchObject({ status: "failed", error: expect.stringMatching(pat) });
    for (const [name, pat, opts] of [
      ["../evil.xml", /unsafe path/i, {}],
      ["/outside.xml", /unsafe path/i, {}],
      ["dir\\evil.xml", /unsafe path/i, {}],
      ["link.xml", /regular files/i, { mode: 0o120777 }],
      ["enc.xml", /encrypted/i, { flags: 1 }],
      ["m.xml", /compression method/i, { method: 12 }],
      ["crc.xml", /zip structure/i, { badCrc: true }],
    ] as const) {
      await failUp(tzS, buildZip([{ name, content: SAMPLE_XML, ...opts }]), pat, "export.zip");
    }
    for (const names of [["a.xml", "b.xml"], ["export_cda.xml", "notes.txt"]]) {
      await failUp(tzS, buildZip(names.map((n) => ({ name: n, content: SAMPLE_XML }))), /exactly one/i, "x.zip");
    }
    for (const [xml, pat] of [
      ['<!DOCTYPE HealthData [<!ENTITY m "x">]><HealthData/>', /DTD/i],
      ['<!DOCTYPE HealthData SYSTEM "s.dtd"><HealthData/>', /DTD/i],
      ['<!DOCTYPE HealthData PUBLIC "id" "s.dtd"><HealthData/>', /DTD/i],
      ['<!DOCTYPE HealthData [%m;]><HealthData/>', /DTD/i],
      ['<HealthData title="&m;"/>', /entities/i],
      ["<ClinicalDocument/>", /root/i],
      ["<HealthData></Record>", /closing/i],
      ["<HealthData/><Extra/>", /root/i],
    ] as const) {
      await failUp(tzS, xml, pat);
    }
    const bomb = buildZip([{ name: "export.xml", content: `<HealthData>${" ".repeat(32_000)}</HealthData>`, declaredSize: 128 }]);
    for (const [lim, pat] of [[{ maxDecompressedBytes: 256 }, /decompressed byte limit/i], [{ ratioThresholdBytes: 128 }, /compression ratio/i]] as const) {
      await failUp(await impSvc(lim), bomb, pat, "export.zip");
    }
    for (const [lim, xml, pat] of [
      [{ maxTokenBytes: 20 }, '<HealthData name="0123456789"/>', /token/i],
      [{ maxAttributes: 1 }, '<HealthData a="1" b="2"/>', /attribute/i],
      [{ maxDepth: 1 }, "<HealthData><Record/></HealthData>", /nesting/i],
      [{ maxTokens: 2 }, "<HealthData><Record/></HealthData>", /token/i],
    ] as const) {
      await failUp(await impSvc(lim), xml, pat);
    }

    const reg = path.join(tzS.root, "export.xml");
    await writeFile(reg, SAMPLE_XML);
    const lnk = path.join(tzS.root, "link.xml");
    await symlink(reg, lnk);
    const unsafe = [tzS.root, lnk];
    if (process.platform !== "win32") {
      const fifo = path.join(tzS.root, "pipe");
      execFileSync("mkfifo", [fifo]);
      unsafe.push(fifo);
    }
    for (const d of [tzS.stateDir, tzS.identityDir, tzS.newIdentityDir]) {
      await mkdir(d, { recursive: true });
      const f = path.join(d, "p.xml");
      await writeFile(f, SAMPLE_XML);
      unsafe.push(f);
    }
    const alias = path.join(tzS.root, "aliased-state");
    await symlink(tzS.stateDir, alias, "dir");
    unsafe.push(path.join(alias, "p.xml"));
    for (const p of unsafe) await expect(tzS.service.startLocalImport(p)).rejects.toMatchObject({ status: 400 });

    const lim = await impSvc({ maxUploadBytes: 80, timeoutMs: 900 });
    const st = new PassThrough();
    const to = expect(lim.service.startUpload(st, "导出.xml")).rejects.toMatchObject({ status: 408 });
    st.write("<HealthData>");
    await vi.waitFor(async () => {
      const [id] = await lim.staged();
      expect(id).toBeTruthy();
      expect((await stat(path.join(lim.staging, id!))).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(lim.staging, id!, "input.xml"))).mode & 0o777).toBe(0o600);
      expect((await readFile(path.join(lim.staging, id!, "input.xml"))).toString()).toBe("<HealthData>");
    }, { interval: 5 });
    await to;
    st.end();
    expect(await lim.staged()).toEqual([]);
    await expect(lim.service.startUpload(Readable.from([Buffer.alloc(81)]))).rejects.toMatchObject({ status: 413 });

    const prev = await tzS.upload(SAMPLE_XML);
    const active = await tzS.service.startUpload(Readable.from([Buffer.from(`<HealthData>${STEPS_XML.repeat(2000)}</HealthData>`)]));
    await expect(tzS.service.clearAll(5)).rejects.toMatchObject({ status: 409 });
    expect((await tzS.service.clearAll(0)).clearEpoch).toBe(1);
    expect([tzS.service.getImportJob(active.jobId)?.status, tzS.service.getImportJob(prev.jobId)]).toEqual(["cancelled", undefined]);
    const inF = new PassThrough();
    const canc = expect(tzS.service.startUpload(inF)).rejects.toMatchObject({ status: 409 });
    inF.write("<HealthData>");
    await tzS.service.clearAll(1);
    await canc;
    inF.end();
    expect(await tzS.staged()).toEqual([]);
  });
});
