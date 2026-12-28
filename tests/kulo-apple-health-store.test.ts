import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, backup, type SQLInputValue } from "node:sqlite";
import { PassThrough, Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createModels, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall,
  type Api, type Model,
} from "@earendil-works/pi-ai";
import {
  CLUSTER_HEALTH_PROFILE_V2_CAPABILITY, SUPPORTED_STANDBY_SYNC_CAPABILITIES,
  buildSnapshotExtras, parseHealthClusterMeta, validateSnapshotForStaging,
} from "../packages/hub/src/cluster-sync-extras.js";
import { AmbientModelService } from "../packages/hub/src/ambient-model-service.js";
import type {
  AmbientModelServiceHost, CompleteZeroToolMultimodalJsonImage as ImgIn,
  CompleteZeroToolMultimodalJsonInput as MmIn,
} from "../packages/hub/src/ambient-model-service.js";
import * as BL from "../packages/hub/src/connectors/apple-health-baselines.js";
import {
  AppleHealthProfileError, MAX_PROFILE_REVISIONS, readHealthProfile, refreshObjectiveProfile,
  rollbackSubjectiveProfile, updateSubjectiveProfile,
} from "../packages/hub/src/connectors/apple-health-profile.js";
import type { AppleHealthImportLimits } from "../packages/hub/src/connectors/apple-health-import.js";
import { AppleHealthService } from "../packages/hub/src/connectors/apple-health-service.js";
import {
  APPLE_HEALTH_EXPORT_SOURCE_ID as EXP_SRC, AppleHealthSchemaVersionError, AppleHealthStore,
} from "../packages/hub/src/connectors/apple-health-store.js";
import * as TX from "../packages/hub/src/connectors/health-activity-taxonomy.js";
import {
  TRAINING_IMPORT_MAX_BYTES as MAX_IMP_B, TRAINING_IMPORT_MAX_ROWS as MAX_IMP_R,
  computeDeterministicTrainingExternalId as detExtId, parseTrainingImportFile as pImp,
  type ParseTrainingImportFileResult,
} from "../packages/hub/src/connectors/health-csv-import.js";
import {
  HealthTrainingExtractManager, TRAINING_EXTRACT_ALLOWED_MIMES, TRAINING_EXTRACT_MAX_IMAGES,
  TRAINING_EXTRACT_MAX_IMAGE_BYTES, TRAINING_EXTRACT_MAX_TOTAL_IMAGE_BYTES,
  stripMarkdownJsonFences, validateAndNormalizeExtractCandidate as normCand,
  type HealthTrainingExtractManagerOptions as ExtOpts, type StartExtractJobContext as ExtCtx,
} from "../packages/hub/src/connectors/health-training-extract.js";
import {
  deleteTrainingSession as delS, getTrainingSessionById, getTrainingSessionsForWorkout, queryTrainingLogs,
  readTrainingSyncState, toXunjiSyncStatus, updateTrainingSession as updS, upsertTrainingSession as upS,
  upsertTrainingSyncState,
} from "../packages/hub/src/connectors/health-training-store.js";
import {
  computeDurationSimilarity, computeMultiIntervalIoU, computeSymmetricIoU,
  fuseTrainingSessionWithWorkouts, fuseWorkoutWithTrainingSessions, setManualWorkoutFusion as fMan,
} from "../packages/hub/src/connectors/health-workout-fusion.js";
import { isSafeMemoryText } from "../packages/hub/src/memory-helpers.js";
import * as P from "@kulo/protocol";
import { hasRequiredStartupSecrets } from "../packages/hub/src/connection-vault.js";
import { APPLE_HEALTH_SCHEMA_V1, initHealthSchemaV2, migrateHealthSchemaV1ToV2 } from "../packages/hub/src/connectors/apple-health-schema.js";
import { spyAmbientCompletion } from "./helpers/ambient-stream.js";
import { makeHealthBatch, makeHealthBatchV2 } from "./helpers/domain-fixtures.js";
import { createDeferred, registerCleanup, useTempDir } from "./helpers/temp-env.js";

const DATE = "2026-04-03";
const T = Date.parse(`${DATE}T08:30:00Z`);
const DAY = 86_400_000;
const setNow = (t: number) => vi.mocked(Date.now).mockReturnValue(t);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const oc = (o: object) => expect.objectContaining(o);
const arrC = (a: unknown[]) => expect.arrayContaining(a);
const sm = (p: string | RegExp) => expect.stringMatching(p);
const sc = (s: string) => expect.stringContaining(s);
const thr = (fn: () => unknown, m?: string | RegExp | object) => (m ? expect(fn).toThrow(m as never) : expect(fn).toThrow());
const rej = (p: Promise<unknown>, m: Record<string, unknown>) => expect(p).rejects.toMatchObject(m);
const rThr = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const closeTo = (a: number, b: number, p = 7) => expect(a).toBeCloseTo(b, p);
const noMatch = (v: unknown, p: string | RegExp) => expect(typeof v === "string" ? v : JSON.stringify(v)).not.toMatch(p);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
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
  d.prepare(
    "INSERT INTO health_training_sessions(id,canonical_session_id,source,local_date,timezone,fused_workout_hk_uuid,created_at,updated_at) " +
    "VALUES ('s','s','manual',?,'UTC',?,1,1)",
  ).run(date, wkId);
  if (!full) return;
  d.prepare(
    "INSERT INTO health_training_workout_links(session_id,workout_hk_uuid,iou_score,fusion_method,created_at) VALUES ('s',?,1,'manual',1)",
  ).run(wkId);
  d.exec(
    "INSERT INTO health_training_exercises(id,session_id,order_index,raw_name) VALUES ('e','s',0,'Squat'); " +
    "INSERT INTO health_training_sets(id,exercise_id,set_index,reps,weight_kg) VALUES ('st','e',0,8,60);",
  );
};

describe("Apple Health SQLite store", () => {
  beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(T); });

  it("enforces pragmas, symlinks, source precedence, dedupe, 409, rollback, clearEpoch, sleep, and fingerprints", async () => {
    const h = openStore();
    eq([
      P.AppleHealthOwnerStatusSchema.parse(h.store.getStatus(cfg())).sources,
      await h.store.backupTo(path.join(h.dir, "absent.sqlite")),
      fs.existsSync(h.store.dbPath),
    ], [[], false, false]);
    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    is(P.AppleHealthSyncBatchResponseSchema.parse(await h.ing("phone", { dailyMetrics: [daily(100)] })).accepted.dailyMetrics, 1);
    const db = exec.mock.contexts[0] as DatabaseSync;
    const pragmas = { journal_mode: "wal", synchronous: 1, secure_delete: 1, foreign_keys: 1, busy_timeout: 5000 };
    for (const [k, v] of Object.entries(pragmas)) is(Object.values(db.prepare(`PRAGMA ${k}`).get()!)[0], v);
    eq([
      fs.statSync(h.dir).mode & 0o777, fs.statSync(h.store.dbPath).mode & 0o777,
      h.rows("PRAGMA table_info(health_daily_metrics)").filter((r) => r.pk).map((r) => r.name),
    ], [0o700, 0o600, ["local_date", "metric", "source_device_id"]]);

    const sym = openStore("kulo-sym-");
    const target = path.join(sym.dir, "outside");
    fs.writeFileSync(target, "ok");
    for (const link of [sym.store.dbPath, `${sym.store.dbPath}-wal`]) {
      fs.symlinkSync(target, link);
      await rThr(sym.ing("phone"), /regular file/);
      fs.unlinkSync(link);
    }
    fs.symlinkSync(sym.dir, path.join(sym.dir, "alias"));
    const alias = new AppleHealthStore(path.join(sym.dir, "alias"));
    registerCleanup(() => alias.close());
    await rThr(alias.clearAll(), /directory/);
    is(fs.readFileSync(target, "utf8"), "ok");

    const win = () => h.store.query("summary", { date: DATE }).dailyMetrics?.[0]?.sum;
    await h.ing("phone", { dailyMetrics: [daily(300)] });
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(1, { computedAt: T + 99e3 })] });
    is(win(), 300);
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(0, { empty: true, computedAt: T + 100e3 })] });
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(2)] });
    eq(h.rows("SELECT 1 FROM health_daily_metrics WHERE source_device_id='ipad'"), []);
    await h.ing("ipad", { sourceKind: "ipados", dailyMetrics: [daily(2, { computedAt: T + 100_001 })] });
    await h.pub([["daily", daily(200)]]);
    await h.ing("watch", { sourceKind: "watch", dailyMetrics: [daily(400)] });
    is(win(), 400);
    await h.store.deleteSource("watch");
    is(win(), 300);
    await h.ing("phone", { dailyMetrics: [daily(0, { empty: true })] });
    is(win(), 200);
    await h.store.deleteSource(EXP_SRC);
    is(win(), 2);
    for (const [id, sc, val] of [["a", 12, 10], ["b", 8, 90], ["c", 12, 15]] as const) {
      await h.ing(id, { dailyMetrics: [daily(val, { sampleCount: sc })] });
    }
    await h.ing("c", { dailyMetrics: [daily(1, { computedAt: T - 1 })] });
    eq(h.store.query("trends", { date: DATE }).series, [{ localDate: DATE, value: 15 }]);
    await h.store.deleteSource("phone");
    is(h.store.getSyncState("phone", cfg()).lastSyncedAt, undefined);

    const d2 = openStore("kulo-dd-");
    const onW = vi.fn();
    d2.store.setOnWrite(onW);
    const pol = () => ({ ...cfg(), allowedCategories: ["activity" as const] });
    const a = b1({ dailyMetrics: [daily(30)], workouts: [wk()] });
    mo(await d2.store.ingest("phone", a, pol), { duplicateBatch: false, ignoredDisallowedCategoryCount: 1 });
    mo(await d2.store.ingest("phone", a, pol), { duplicateBatch: true });
    await rej(d2.store.ingest("phone", { ...a, contentHash: "other" }, pol), { status: 409 });
    is(onW.mock.calls.length, 1);
    await d2.store.ingest("ipad", a, pol);
    await rThr(d2.ing("other", { dailyMetrics: [daily(99)], workouts: [{ ...wk(), durationSec: undefined! }] }));
    eq([onW.mock.calls.length, d2.store.getStatus(cfg()).sources.map((s) => s.sourceDeviceId)], [2, ["ipad", "phone"]]);

    const afterC = vi.fn();
    await rej(h.store.clearAll(1, afterC), { status: 409 });
    eq([await h.store.clearAll(0, afterC), afterC.mock.calls.length], [{ ok: true, clearEpoch: 1, clearedAt: T }, 1]);
    const oldErr = await h.ing("phone").catch((e) => e);
    eq([oldErr.status, P.AppleHealthClearEpochConflictSchema.parse(oldErr.body).currentClearEpoch], [409, 1]);

    await h.store.close();
    const re = new AppleHealthStore(h.dir);
    registerCleanup(() => re.close());
    const after = T + 3600_000;
    const post = await re.ingest("phone", b1({
      clearEpoch: 1,
      dailyMetrics: [
        daily(10, { computedAt: T - 1 }), daily(20, { computedAt: after }),
        daily(30, { computedAt: after, localDate: "2026-04-02" }),
      ],
      sleepSegments: [slp("asleep_core", `${DATE}T08:00:00`, `${DATE}T09:00:00`)],
      workouts: [{ ...wk(), startMs: T - 100 }],
      bodySamples: [{ ...bd(), measuredAtMs: T - 1 }, bd()],
    }), cfg);
    mo(post, { clearEpoch: 1, filteredBeforeClearedAtCount: 6, accepted: { bodySamples: 1, dailyMetrics: 0 } });
    await re.publishImport(h.stage([["daily", { ...daily(9, { computedAt: after }), earliestSampleMs: T + 1 }]]), 1, cfg);
    is(re.query("summary", { date: DATE }).dailyMetrics?.[0]?.sum, 9);

    const tom = "2026-04-04";
    const ring = { localDate: tom, moveMode: "active_energy" as const, isPaused: false, computedAt: T + DAY };
    const oHr = { workoutHkUuid: randomUUID(), points: [[0, 120] as [number, number]], localDate: DATE, stepSec: 10 };
    const post2 = await re.ingest("phone", b2({
      clearEpoch: 1,
      timeseriesSamples: [{ ...bkt(0), bucketStartMs: T - 1 }, { ...bkt(1), computedAt: T - 1 }, bkt(2)],
      timeseriesClearedDays: [{ metric: "hr_5m", localDate: DATE, clearedAt: T - 1 }],
      activitySummaries: [
        { ...ring, localDate: DATE }, { ...ring, localDate: "2026-04-02" }, { ...ring, computedAt: T - 1 }, ring,
      ],
      workoutHrSeries: [oHr],
    }), cfg);
    mo(post2, { accepted: { timeseriesSamples: 1, timeseriesClearedDays: 0, workoutHrSeries: 0, activitySummaries: 1 } });
    const par = wk();
    await re.ingest("phone", b2({ clearEpoch: 1, workouts: [par] }), cfg);
    await re.withWriteTransaction((d) =>
      d.prepare("UPDATE health_workouts SET start_ms=? WHERE hk_uuid=?").run(T - 1, par.hkUuid));
    is((await re.ingest("phone", b2({
      clearEpoch: 1, workoutHrSeries: [{ ...oHr, workoutHkUuid: par.hkUuid }],
    }), cfg)).accepted.workoutHrSeries, 0);

    const sh = openStore("kulo-sh-");
    setNow(Date.parse("2026-04-03T00:00:00+08:00"));
    const c1 = await sh.store.clearAll();
    mo(await sh.ing("phone", {
      clearEpoch: c1.clearEpoch,
      dailyMetrics: [daily(1, { timezone: "Asia/Shanghai", localDate: "2026-04-02" }), daily(2, { timezone: "Asia/Shanghai" })],
    }), { filteredBeforeClearedAtCount: 1, accepted: { dailyMetrics: 1 } });
    setNow(Date.parse("2026-04-02T20:30:00Z"));
    const part = openStore("kulo-pt-");
    const c2 = await part.store.clearAll();
    await part.ing2("phone", { clearEpoch: c2.clearEpoch, timezone: "Asia/Shanghai", collectorVersion: 2 });
    const ptRes = await part.ing2("phone", {
      clearEpoch: c2.clearEpoch,
      activitySummaries: [{ ...ring, localDate: DATE, computedAt: T }, { ...ring, localDate: tom, computedAt: T + DAY }],
    });
    mo(ptRes, { accepted: { activitySummaries: 1 }, filteredBeforeClearedAtCount: 1 });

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
      sleepSegments: [
        core, seg("awake", "14:00:00", "16:00:00"),
        seg("asleep_deep", "16:00:00", "17:00:00"), seg("asleep_rem", "20:00:00", "21:00:00"),
      ],
    });
    const slN = () => sl.store.query("sleep", { date: DATE }).sleepNights;
    mo(slN(), [{
      localWakeDate: DATE, coreSec: 7200, remSec: 3600, deepSec: 3600, awakeSec: 3600,
      unspecifiedAsleepSec: 18_000, totalAsleepSec: 32_400, timeInBedSec: 41_400, efficiencyPct: 78.3,
    }]);
    await sl.ing("watch", { deletedUuids: [{ domain: "sleep", hkUuid: core.hkUuid }] });
    mo(slN()?.[0]!, { coreSec: 0, awakeSec: 7200, totalAsleepSec: 28_800 });
    await sl.store.deleteSource("watch");
    mo(slN()?.[0]!, { awakeSec: 0, totalAsleepSec: 36_000 });
    await sl.ing("phone", { deletedUuids: [coarse, bA, bB].map((r) => ({ domain: "sleep", hkUuid: r.hkUuid })) });
    eq(slN(), []);
    await sl.ing("phone", { sleepSegments: [slp("awake", "2026-04-02T17:00:00", "2026-04-02T18:00:00", "invalid/zone")] });
    is(slN()?.[0]?.localWakeDate, DATE);
    const s4 = openStore("kulo-sc-");
    const sc = slp("asleep_core", `${DATE}T01:00:00`, `${DATE}T02:00:00`);
    await s4.ing("phone", { sleepSegments: [sc] });
    await s4.ing("watch", { sourceKind: "watch", sleepSegments: [sc] });
    await s4.store.withWriteTransaction((d) => {
      d.exec("DELETE FROM health_sleep_nights; DELETE FROM health_sleep_night_sources");
      d.exec("DELETE FROM health_sample_sources WHERE domain='sleep' AND source_device_id='phone'");
    });
    setNow(T + 31 * DAY);
    await s4.store.pruneHotData(30);
    eq([s4.cnt("health_sleep_segments"), s4.store.getCoverage(["sleep"]).syncedDevices], [0, 2]);
    await s4.store.deleteSource("watch");
    is(s4.store.getStatus(cfg()).totalSleepNights, 1);
    await s4.store.deleteSource("phone");
    is(s4.store.getStatus(cfg()).totalSleepNights, 0);

    setNow(T);
    for (const order of ["export-first", "native-first"] as const) {
      const fp = openStore("kulo-fp-");
      const w = { ...wk(), activityType: "HKWorkoutActivityTypeTraditionalStrengthTraining" };
      const b = bd();
      const imp: [string, object][] = [
        ["workouts", { ...w, hkUuid: "export:1", activityType: "traditional_strength_training" }],
        ["body", { ...b, hkUuid: "export:2" }],
      ];
      if (order === "export-first") await fp.pub(imp);
      await fp.ing("phone", { workouts: [w], bodySamples: [b] });
      if (order === "native-first") await fp.pub(imp);
      eq([
        fp.rows("SELECT hk_uuid,source_origin FROM health_workouts"),
        fp.rows("SELECT hk_uuid,source_origin FROM health_body_samples"),
      ], [[{ hk_uuid: w.hkUuid, source_origin: "healthkit" }], [{ hk_uuid: b.hkUuid, source_origin: "healthkit" }]]);
      await fp.ing("ipad", { sourceKind: "ipados", workouts: [w], bodySamples: [b] });
      await fp.store.deleteSource("phone");
      is(fp.store.getStatus(cfg()).totalWorkouts, 1);
      await fp.ing("ipad", {
        deletedUuids: [{ domain: "workouts", hkUuid: w.hkUuid }, { domain: "body", hkUuid: b.hkUuid }],
      });
      is(fp.store.getStatus(cfg()).totalDays, 0);
      if (order === "export-first") {
        setNow(GOLD.syncedAt);
        const exId = "export:ex-wk";
        await fp.pub([
          ["workouts", { ...G_WK, hkUuid: exId }],
          ["workout_hr", { ...GOLD.workoutHrSeries![0]!, workoutHkUuid: exId }],
        ]);
        await fp.store.withWriteTransaction((d) => seedTrain(d, G_DATE, exId, true));
        await fp.ing("phone", { workouts: [LEG_WK] });
        eq([
          fp.rows("SELECT hk_uuid,avg_power_w,elevation_gain_m FROM health_workouts"),
          fp.rows("SELECT workout_hk_uuid FROM health_training_workout_links"),
          fp.rows("SELECT fused_workout_hk_uuid FROM health_training_sessions"),
          fp.rows("PRAGMA foreign_key_check"),
        ], [
          [{ hk_uuid: G_WK.hkUuid, avg_power_w: 210, elevation_gain_m: 32 }],
          [{ workout_hk_uuid: G_WK.hkUuid }],
          [{ fused_workout_hk_uuid: G_WK.hkUuid }],
          [],
        ]);
        const hr = (v: number) => ({ workoutHkUuid: G_WK.hkUuid, localDate: G_DATE, stepSec: 10, points: [[0, v] as [number, number]] });
        eq([
          (await fp.ing2("other", { workoutHrSeries: [hr(170)] })).accepted.workoutHrSeries,
          (await fp.ing2("watch", { sourceKind: "watch", workouts: [LEG_WK], workoutHrSeries: [hr(130)] })).accepted.workoutHrSeries,
        ], [0, 1]);
        await fp.store.deleteSource("phone");
        eq(fp.rows("SELECT hr_bpm FROM health_workout_hr_samples"), [{ hr_bpm: 130 }]);
        setNow(T);
      }
    }
  });

  it("handles hot/cold retention, staging, consent/downsampling, all v2 metrics, idempotent writes, erasure, and migrations", async () => {
    const hot = [
      "health_timeseries_samples", "health_timeseries_tombstones",
      "health_workout_hr_samples", "health_sleep_segments", "health_write_receipts",
    ];
    const cold = [
      "health_daily_metrics", "health_workouts", "health_body_samples", "health_activity_summaries",
      "health_sleep_nights", "health_sleep_night_sources", "health_characteristics", "health_sync_batches",
    ];
    const pr = openStore("kulo-pr-");
    setNow(GOLD.syncedAt);
    await pr.store.ingest("phone", GOLD, cfg);
    await pr.store.executeIdempotentWrite({ idempotencyKey: "old", action: "w", payload: {} }, () => 1);
    is(await pr.store.prune(0), 0);
    const hotBefore = hot.map(pr.cnt);
    setNow(GOLD.syncedAt + 120 * DAY);
    is(await pr.store.prune(0), 0);
    await pr.pub([["body", { ...bd(), hkUuid: "preserve:old" }]]);
    eq(hot.map(pr.cnt), hotBefore);
    const coldBefore = cold.map(pr.cnt);
    setNow(GOLD.syncedAt + 31 * DAY);
    is(await pr.store.pruneHotData(30) > 0, true);
    eq(hot.map(pr.cnt), hot.map(() => 0));
    eq(cold.map(pr.cnt), coldBefore);
    is(await pr.store.prune(30) > 0, true);
    is(pr.cnt("health_characteristics"), 1);
    const nonChar = cold.filter((x) => x !== "health_characteristics");
    eq(nonChar.map(pr.cnt), nonChar.map(() => 0));
    await pr.store.ingest("phone", GOLD, () => ({ ...cfg(), retentionDays: 30 as const }));
    eq(hot.slice(0, 4).map(pr.cnt), [0, 0, 0, 0]);
    setNow(GOLD.syncedAt + 120 * DAY);
    const permanent = openStore("kulo-permanent-");
    await permanent.store.ingest("phone", GOLD, cfg);
    eq(hot.slice(0, 4).map(permanent.cnt), hotBefore.slice(0, 4));
    await permanent.store.clearAll(0);
    eq(hot.map(permanent.cnt), hot.map(() => 0));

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
    eq(await s3.pub([
      ["daily", GOLD.dailyMetrics![0]!], ["sleep", GOLD.sleepSegments![0]!], ["workouts", G_WK],
      ["body", GOLD.bodySamples![0]!], ["timeseries", GOLD.timeseriesSamples![1]!],
      ["workout_hr", GOLD.workoutHrSeries![0]!], ["activity_summary", GOLD.activitySummaries![0]!], ["characteristics", GOLD.characteristics!],
    ]), { importedDays: 1, importedWorkouts: 1, importedSleepNights: 1 });
    expect(hooks).toHaveBeenCalledWith(oc({ kind: "import", sourceDeviceId: EXP_SRC, suppressProactiveEvents: true }));
    await s3.store.ingest("phone", GOLD, cfg);
    const w = { date: G_DATE, days: 1 };
    const Q = s3.store.query.bind(s3.store);
    noMatch(Q("metric_coverage", w, ["vitals"]), "state_of_mind_valence");
    mo(Q("summary", w, []), { coverage: { totalDays: 0 }, dailyMetrics: [], workouts: [], sleepNights: [] });
    eq([
      Q("trends", { ...w, metric: "state_of_mind_valence" }, ["activity"]).series, Q("sleep_stages", w, ["activity"]).segments,
      Boolean(Q("workout_detail", { ...w, workoutId: G_WK.hkUuid }, ["sleep"]).workout), Q("timeseries", w, ["sleep"]).points,
      Q("cardio_events", w, ["vitals"]).events, Q("activity_summaries", w, ["workouts"]).summaries,
    ], [[], [], false, [], [], []]);
    for (const [act, opt] of [
      ["summary", { date: "2026-02-31" }], ["workouts", { limit: 101 }],
      ["trends", { metric: "unknown" }], ["workout_detail", undefined],
    ] as const) thr(() => Q(act, opt as never));
    await s3.store.withWriteTransaction((d) => {
      d.exec("UPDATE health_sleep_nights SET avg_hr_bpm=60, wrist_temp_c=34");
      seedTrain(d, G_DATE, G_WK.hkUuid);
    });
    await s3.ing("phone", { workouts: [{ ...LEG_WK, activeEnergyKcal: 321 }], sleepSegments: GOLD.sleepSegments, syncedAt: GOLD.syncedAt });
    eq([s3.rows("SELECT active_energy_kcal,avg_power_w FROM health_workouts"), s3.rows("SELECT avg_hr_bpm,wrist_temp_c FROM health_sleep_nights")],
      [[{ active_energy_kcal: 321, avg_power_w: 210 }], [{ avg_hr_bpm: 60, wrist_temp_c: 34 }]]);
    await s3.ing2("phone", { characteristics: { biologicalSex: "other", birthYear: null } });
    eq(s3.rows("SELECT birth_year,biological_sex FROM health_characteristics WHERE source_device_id='phone'"), [{ birth_year: null, biological_sex: "other" }]);
    await s3.store.deleteSource(EXP_SRC);
    await s3.store.deleteSource("phone");
    eq(s3.rows("SELECT fused_workout_hk_uuid FROM health_training_sessions"), [{ fused_workout_hk_uuid: null }]);

    vi.mocked(Date.now).mockReturnValue(T);
    const ms = openStore("kulo-met-");
    const inp = Array.from({ length: 25 }, (_, i) => bkt(i));
    await ms.ing2("phone", { timeseriesSamples: inp });
    await ms.ing2("watch", { sourceKind: "watch", timeseriesSamples: [{ ...inp[0]!, valMin: 14, valAvg: 25, valMax: 34 }] });
    mo(ms.store.query("timeseries", { date: DATE }).points?.[0], { valAvg: 25 });
    const red = ms.store.query("timeseries", { date: DATE, maxPoints: 1, sourceDeviceId: "phone" });
    const pts = red.points!;
    mo(red, { downsampled: true, originalCount: 25 });
    eq([
      Math.min(...pts.map((p) => Number(p.valMin))),
      Math.max(...pts.map((p) => Number(p.valMax))),
      pts.reduce((n, p) => n + Number(p.sampleCount), 0),
    ], [62, 94, inp.reduce((n, p) => n + p.sampleCount!, 0)]);
    closeTo(
      pts.reduce((n, p) => n + Number(p.valAvg) * Number(p.sampleCount), 0),
      inp.reduce((n, p) => n + p.valAvg! * p.sampleCount!, 0), 8,
    );
    const w0 = wk();
    const ser = {
      workoutHkUuid: w0.hkUuid, localDate: DATE, stepSec: 10,
      points: Array.from({ length: 25 }, (_, i): [number, number] => [i * 10, 90 + i]),
    };
    await ms.ing2("phone", { workouts: [w0], workoutHrSeries: [ser] });
    const wd = ms.store.query("workout_detail", { date: DATE, workoutId: w0.hkUuid, maxPoints: 10 });
    is(wd.hrSeries!.length <= 10, true);
    mo(wd.hrSummary, { min: 90, avg: 102, max: 114, pointCount: 25 });
    await ms.ing2("phone", { workoutHrSeries: [{ ...ser, points: [[30, 78]] }] });
    eq(ms.rows("SELECT offset_sec,hr_bpm FROM health_workout_hr_samples"), [{ offset_sec: 30, hr_bpm: 78 }]);

    const dMets = P.APPLE_HEALTH_DAILY_METRIC_KEYS_V2.map((metric) => {
      const { category, unit, isCumulative } = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
      const v = metric === "state_of_mind_valence" ? -0.4 : metric === "sleeping_wrist_temp_c" ? 34 : 0;
      return { metric, category, unit, timezone: "UTC", localDate: DATE, computedAt: T, ...(isCumulative ? { sum: v } : { avg: v }) };
    });
    const bVals = { body_mass_kg: 60.5, body_fat_pct: 16, height_cm: 160, bmi: 23.63, lean_body_mass_kg: 50.8 };
    const bSamps = P.APPLE_HEALTH_BODY_METRICS_V2.map((m) => ({
      ...bd(), metric: m, unit: P.APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[m].unit, value: bVals[m],
    }));
    mo((await ms.ing2("phone", { dailyMetrics: dMets, bodySamples: bSamps })).accepted, { dailyMetrics: 26, bodySamples: 5 });
    const q = (m: P.AppleHealthDailyMetricKeyV2, c = P.APPLE_HEALTH_ALL_CATEGORIES) =>
      ms.store.query("trends", { date: DATE, metric: m }, c);
    for (const m of dMets) mo(q(m.metric), { unit: m.unit, series: [{ localDate: DATE, value: m.sum ?? m.avg }] });
    const life = dMets.filter((r) => r.category === "lifestyle");
    is((await ms.ing2("opt-out", { dailyMetrics: life }, () => ({ ...cfg(), extAllowedCategories: [] }))).accepted.dailyMetrics, 0);
    is((await ms.ing2("opt-in", { dailyMetrics: life }, () => ({ ...cfg(), allowedCategories: [], extAllowedCategories: ["lifestyle"] }))).accepted.dailyMetrics, 6);

    const hotDefs = [
      ["hr_5m", "heart", "bpm"], ["hrv_sdnn_ms", "heart", "ms"], ["hr_recovery_1m_bpm", "heart", "bpm"],
      ["high_hr_event", "heart", "event"], ["low_hr_event", "heart", "event"],
      ["irregular_rhythm_event", "heart", "event"], ["ecg_summary", "heart", "summary"],
      ["respiratory_rate_rpm", "vitals", "rpm"], ["spo2_pct", "vitals", "pct"],
      ["bp_systolic_mmhg", "vitals", "mmHg"], ["bp_diastolic_mmhg", "vitals", "mmHg"],
      ["blood_glucose_mg_dl", "vitals", "mg_dl"], ["state_of_mind_valence", "lifestyle", "score"],
    ] as const;
    eq(hotDefs.map(([m]) => m).sort(), [...P.APPLE_HEALTH_TIMESERIES_METRICS].sort());
    const hPts = hotDefs.map(([metric, , unit], i) => ({
      localDate: DATE, bucketStartMs: T + i, timezone: "UTC", metric, unit, computedAt: T,
      ...(metric === "hr_5m" ? { resolutionSec: 300 } : { resolutionSec: 0, hkUuid: randomUUID() }),
    }));
    const hRes = await ms.ing2("heart", {
      timeseriesSamples: hPts,
      timeseriesClearedDays: hPts.map(({ metric }) => ({ metric, localDate: DATE, clearedAt: T - 1 })),
    }, () => ({ ...cfg(), allowedCategories: ["heart"] }));
    mo(hRes, { accepted: { timeseriesSamples: 7, timeseriesClearedDays: 7 }, ignoredDisallowedCategoryCount: 12 });
    await ms.ing2("all", { timeseriesSamples: hPts.map((p) => ({ ...p, ...(p.resolutionSec === 0 ? { hkUuid: randomUUID() } : {}) })) });
    for (const [metric, cat, unit] of hotDefs) {
      mo(ms.store.query("timeseries", { date: DATE, metric, sourceDeviceId: "all" }, [cat]), { unit, originalCount: 1 });
      eq(ms.store.query("timeseries", { date: DATE, metric }, [cat === "heart" ? "vitals" : "heart"]).points, []);
    }

    const ts = openStore("kulo-ts-");
    const starts = () => ts.rows("SELECT bucket_start_ms FROM health_timeseries_samples ORDER BY bucket_start_ms").map((r) => r.bucket_start_ms);
    await ts.ing2("phone", { timeseriesSamples: [bkt(0), bkt(1)] });
    await ts.ing2("phone", { timeseriesSamples: [bkt(1, T + 1), bkt(3, T + 1), bkt(0, T - 1)] });
    eq(starts(), [1, 3].map((i) => bkt(i).bucketStartMs));
    await ts.ing2("phone", { timeseriesClearedDays: [{ metric: "hr_5m", localDate: DATE, clearedAt: T + 2 }] });
    eq([
      starts(),
      (await ts.ing2("phone", { timeseriesSamples: [bkt(5, T + 2)] })).accepted.timeseriesSamples,
      (await ts.ing2("phone", { timeseriesSamples: [bkt(4, T + 3), bkt(5, T + 4)] })).accepted.timeseriesSamples,
      ts.cnt("health_timeseries_tombstones"),
    ], [[], 0, 2, 0]);

    const ev: P.AppleHealthTimeseriesSample = { ...bkt(0), resolutionSec: 0, metric: "high_hr_event", hkUuid: randomUUID(), unit: "event" };
    await ts.ing2("phone", { timeseriesSamples: [ev] });
    await ts.ing2("watch", { sourceKind: "watch", timeseriesSamples: [{ ...ev, valAvg: 190 }] });
    await ts.ing2("phone", { timeseriesSamples: [{ ...ev, bucketStartMs: T + 1, valAvg: 110 }] });
    const evQ = "SELECT source_device_id,hk_uuid,bucket_start_ms,val_avg FROM health_timeseries_samples WHERE metric='high_hr_event'";
    eq(ts.rows(evQ), [{ source_device_id: "phone", hk_uuid: ev.hkUuid, bucket_start_ms: T + 1, val_avg: 110 }]);
    await ts.ing2("phone", { deletedUuids: [{ domain: "timeseries", hkUuid: ev.hkUuid! }] });
    eq(ts.rows(evQ).map((r) => r.source_device_id), ["watch"]);
    await ts.ing2("watch", { deletedUuids: [{ domain: "cardio_event", hkUuid: ev.hkUuid! }] });
    eq(ts.rows(evQ), []);

    const rng = { localDate: DATE, moveMode: "active_energy" as const, activeEnergyKcal: 100, isPaused: false, computedAt: T };
    await ts.ing2("phone", { activitySummaries: [rng] });
    await ts.ing2("watch", { sourceKind: "watch", activitySummaries: [{ ...rng, activeEnergyKcal: 300 }] });
    const inv = { domain: "activity_summary" as const, hkUuid: randomUUID(), localDate: DATE };
    await ts.ing2("watch", {
      sourceKind: "watch", deletedUuids: [inv], activitySummaries: [{ ...rng, computedAt: T + 1, activeEnergyKcal: 250 }],
    });
    await ts.ing2("watch", { sourceKind: "watch", activitySummaries: [rng] });
    mo(ts.store.query("activity_summaries", { date: DATE }).summaries, [{ activeEnergyKcal: 250 }]);
    await ts.ing2("watch", { sourceKind: "watch", deletedUuids: [inv] });
    mo(ts.store.query("activity_summaries", { date: DATE }).summaries, [{ activeEnergyKcal: 100 }]);

    const req = { idempotencyKey: "k1", action: "set", expectedClearEpoch: 0, payload: { z: [{ b: 2, a: 1 }], x: "g" } };
    eq(await ts.store.executeIdempotentWrite(req, (d) => {
      d.exec("UPDATE health_profile SET subjective_version=1 WHERE id=1");
      return { v: 1 };
    }), { replayed: false, result: { v: 1 } });
    const rep = vi.fn(() => 0);
    eq(
      await ts.store.executeIdempotentWrite({ ...req, payload: { x: "g", z: [{ a: 1, b: 2 }] } }, rep),
      { replayed: true, result: { v: 1 } },
    );
    await rej(
      ts.store.executeIdempotentWrite({ ...req, action: "del" }, rep),
      { status: 409, body: { error: "idempotency_payload_mismatch" } },
    );
    const rReq = { ...req, idempotencyKey: "retry" };
    await rThr(ts.store.executeIdempotentWrite(rReq, (d) => {
      d.exec("UPDATE health_profile SET subjective_version=99");
      throw new Error("boom");
    }), "boom");
    eq(
      await Promise.all([1, 2].map(() => ts.store.executeIdempotentWrite(rReq, rep))),
      [{ replayed: false, result: 0 }, { replayed: true, result: 0 }],
    );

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
    eq([
      await full.store.backupTo(dest),
      withDb(dest, (d) => d.prepare("SELECT device_name FROM health_sources").get()?.device_name, true),
      full.store.getClusterMeta()?.sha256,
    ], [true, marker, createHash("sha256").update(fs.readFileSync(dest)).digest("hex")]);
    const tbls = full.rows("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'health_%' AND name<>'health_profile'").map((r) => String(r.name));
    is(tbls.every((t) => full.cnt(t) > 0), true);
    const vSpy = await full.store.withWriteTransaction((d) => {
      const orig = d.exec.bind(d);
      return vi.spyOn(d, "exec").mockImplementation((sql) => {
        if (sql === "VACUUM") throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
        orig(sql);
      });
    }, { markChanged: false });
    try {
      eq([await full.store.clearAll(0), full.store.hasPendingPhysicalCleanup()], [{ ok: true, clearEpoch: 1, clearedAt: GOLD.syncedAt }, true]);
    } finally {
      vSpy.mockRestore();
    }
    is(await full.store.runPendingPhysicalCleanup(), true);
    eq(tbls.map(full.cnt), tbls.map(() => 0));
    eq([fs.statSync(`${full.store.dbPath}-wal`).size, fs.readFileSync(full.store.dbPath).includes(marker)], [0, false]);

    vi.mocked(Date.now).mockReturnValue(T);
    const b = openStore("kulo-bsy-");
    await b.ing("phone", { dailyMetrics: [daily(37)] });
    await b.store.withWriteTransaction((d) => d.exec("PRAGMA busy_timeout=1"), { markChanged: false });
    const rdr = new DatabaseSync(b.store.dbPath, { readOnly: true });
    try {
      rdr.exec("BEGIN");
      eq([
        rdr.prepare("SELECT sum_value FROM health_daily_metrics").get()?.sum_value,
        await b.store.clearAll(0),
        await b.store.runPendingPhysicalCleanup(),
      ], [37, { ok: true, clearEpoch: 1, clearedAt: T }, false]);
    } finally {
      rdr.close();
    }
    eq([await b.store.runPendingPhysicalCleanup(), fs.statSync(`${b.store.dbPath}-wal`).size], [true, 0]);

    const rm = openStore("kulo-mig-");
    eq([
      rm.store.getClusterMeta(), rm.store.withReadDb((d) => d),
      await rm.store.migrateIfNeeded(), await rm.store.pruneHotData(), await rm.store.runPendingPhysicalCleanup(),
    ], [undefined, undefined, false, 0, false]);
    const v1Info = withDb(rm.store.dbPath, (d) => seedV1(d));
    const bV1 = fs.readFileSync(rm.store.dbPath);
    const ch = vi.fn();
    rm.store.setOnWrite(ch);
    mo(rm.store.getClusterMeta(), { clearTargetEpoch: 4, appliedClearEpoch: 4, schemaVersion: 1 });
    thr(() => rm.store.withReadDb((d) => d!.exec("UPDATE sync_meta SET cleared_at=0")), /read.?only/i);
    mo(rm.store.query("summary", { date: "2026-12-01" }), { dailyMetrics: [{ sum: 6300 }] });
    eq([
      fs.readFileSync(rm.store.dbPath).equals(bV1), await rm.store.migrateIfNeeded(),
      rm.store.getClusterMeta()?.schemaVersion, await rm.store.migrateIfNeeded(), ch.mock.calls.length,
    ], [true, true, 2, false, 1]);

    for (const ver of [3n, 9_007_199_254_740_993n]) {
      const fut = openStore("kulo-fut-");
      withDb(fut.store.dbPath, (d) => d.exec(`${APPLE_HEALTH_SCHEMA_V1}; UPDATE sync_meta SET schema_version=${ver}`));
      const snap = fs.readFileSync(fut.store.dbPath);
      thr(() => fut.store.getStatus(cfg()), AppleHealthSchemaVersionError);
      await rej(fut.store.migrateIfNeeded(), { foundVersion: Number(ver) });
      is(fs.readFileSync(fut.store.dbPath).equals(snap), true);
    }
    const autoOps: Array<[string, (m: ReturnType<typeof openStore>) => Promise<unknown>]> = [
      ["ingest", (m) => m.ing2("phone", { clearEpoch: 3, characteristics: { birthYear: 1994 } })],
      ["publishImport", (m) => m.pub([["characteristics", { birthYear: 1994 }]], 3)],
      ["clearAll", (m) => m.store.clearAll(3)],
      ["executeIdempotentWrite", (m) => m.store.executeIdempotentWrite({ idempotencyKey: "m", action: "t", payload: {} }, () => 1)],
    ];
    for (const [, run] of autoOps) {
      const m = openStore("kulo-am-");
      withDb(m.store.dbPath, (d) => d.exec(`${APPLE_HEALTH_SCHEMA_V1}; UPDATE sync_meta SET clear_epoch=3,applied_clear_epoch=2 WHERE id=1`));
      await run(m);
      is(m.store.getClusterMeta()?.schemaVersion, 2);
    }

    const mem = new DatabaseSync(":memory:");
    registerCleanup(() => mem.close());
    const { workoutId } = seedV1(mem);
    mem.exec("ALTER TABLE health_sources ADD COLUMN device_model TEXT; ALTER TABLE health_workouts ADD COLUMN avg_power_w REAL");
    mem.exec("PRAGMA foreign_keys=OFF; CREATE TABLE bad(w TEXT REFERENCES health_workouts(hk_uuid)); INSERT INTO bad VALUES ('missing')");
    const origSch = mem.prepare("SELECT * FROM sqlite_schema ORDER BY type, name").all();
    thr(() => migrateHealthSchemaV1ToV2(mem));
    eq(mem.prepare("SELECT * FROM sqlite_schema ORDER BY type, name").all(), origSch);
    mem.exec("DELETE FROM bad");
    eq([migrateHealthSchemaV1ToV2(mem), migrateHealthSchemaV1ToV2(mem)], [
      { migrated: true, fromVersion: 1, toVersion: 2 },
      { migrated: false, fromVersion: 2, toVersion: 2 },
    ]);
    seedTrain(mem, "2026-12-01", workoutId, true);
    mem.exec(`INSERT INTO health_workout_hr_samples(workout_hk_uuid,local_date,offset_sec,hr_bpm) VALUES ('${workoutId}','2026-12-01',30,129);
      SAVEPOINT b_del; DELETE FROM health_workouts WHERE hk_uuid='${workoutId}';`);
    eq([
      mem.prepare("SELECT * FROM health_workout_hr_samples").all(),
      mem.prepare("SELECT fused_workout_hk_uuid FROM health_training_sessions").all(),
    ], [[], [{ fused_workout_hk_uuid: null }]]);
    mem.exec("ROLLBACK TO b_del; RELEASE b_del; DELETE FROM health_training_sessions WHERE id='s'");
    eq(mem.prepare("SELECT * FROM health_training_sets").all(), []);
    const fresh = new DatabaseSync(":memory:");
    registerCleanup(() => fresh.close());
    initHealthSchemaV2(fresh);
    eq(fresh.prepare("SELECT id FROM health_profile").all(), [{ id: 1 }]);

    const baseM = { clearTargetEpoch: 4, appliedClearEpoch: 4, clearedAt: v1Info.clearedAt, sha256: "a".repeat(64) };
    eq([CLUSTER_HEALTH_PROFILE_V2_CAPABILITY, SUPPORTED_STANDBY_SYNC_CAPABILITIES.has("health-profile-v2")], ["health-profile-v2", true]);
    for (const vNum of [1, 2]) is(parseHealthClusterMeta({ ...baseM, schemaVersion: vNum }).schemaVersion, vNum);
    for (const vNum of [0, 3]) thr(() => parseHealthClusterMeta({ ...baseM, schemaVersion: vNum }));
    const sDir = useTempDir("kulo-sn-");
    const sFile = path.join(sDir, "health.sqlite");
    await backup(mem, sFile);
    const sha256 = createHash("sha256").update(fs.readFileSync(sFile)).digest("hex");
    const sInv = { sqlite: [{ name: "health.sqlite" as const, sha256 }], files: [] };
    const extras = buildSnapshotExtras(sDir, sInv.sqlite, sInv.files);
    eq(extras.requiredCapabilities, ["apns-health-v1", "health-profile-v2"]);
    thr(() => validateSnapshotForStaging({ ...sInv, ...extras, requiredCapabilities: [] }, new Set(["apns-health-v1"])), /health-profile-v2/);

    eq([isSafeMemoryText("training source uses xjllm_test-Key_01."), isSafeMemoryText("connected")], [false, true]);
    const refs = vi.fn(async () => {
      throw new Error("vault is locked");
    });
    const noStartup = await hasRequiredStartupSecrets({
      storedRefs: async () => ["health:xunji", "health:other", "apns:auth-key"], refs,
    });
    eq([noStartup, refs.mock.calls.length], [false, 0]);
    is(await hasRequiredStartupSecrets({ refs: async () => ["apns:auth-key", "health:xunji", "connection:ssh"] }), true);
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
    eq(await s.staged(), []);
    const mets = [
      ["StepCount", "count", 41, "steps", 41], ["ActiveEnergyBurned", "kJ", 418.4, "active_energy_kcal", 100],
      ["BasalEnergyBurned", "kcal", 1200, "basal_energy_kcal", 1200], ["DistanceWalkingRunning", "km", 2, "distance_walking_running_m", 2000],
      ["FlightsClimbed", "count", 5, "flights_climbed", 5], ["AppleExerciseTime", "s", 180, "exercise_minutes", 3],
      ["AppleStandTime", "min", 12, "stand_minutes", 12], ["HeartRate", "count/min", 75, "heart_rate_bpm", 75],
      ["RestingHeartRate", "bpm", 55, "resting_heart_rate_bpm", 55], ["WalkingHeartRateAverage", "count/min", 95, "walking_heart_rate_avg_bpm", 95],
      ["HeartRateRecoveryOneMinute", "bpm", 24, "hr_recovery_1m_bpm", 24], ["HeartRateVariabilitySDNN", "s", 0.044, "hrv_sdnn_ms", 44],
      ["VO2Max", "mL/kg/min", 40, "vo2_max", 40], ["RespiratoryRate", "rpm", 14, "respiratory_rate_rpm", 14],
      ["OxygenSaturation", "%", 0.97, "spo2_pct", 97], ["AppleSleepingWristTemperature", "degF", 98.6, "sleeping_wrist_temp_c", 37],
      ["AppleSleepingBreathingDisturbances", "count", 2.5, "sleep_breathing_disturbances", 2.5],
      ["BloodPressureSystolic", "mmHg", 121, "bp_systolic_mmhg", 121], ["BloodPressureDiastolic", "mmHg", 72, "bp_diastolic_mmhg", 72],
      ["BloodGlucose", "mmol&lt;180.1558800000541&gt;/L", 5.5, "blood_glucose_mg_dl", 99.085734],
      ["TimeInDaylight", "s", 1800, "daylight_minutes", 40], ["EnvironmentalAudioExposure", "dBASPL", 45, "env_audio_db", 55],
      ["HeadphoneAudioExposure", "dBASPL", 71, "headphone_audio_db", 71], ["DietaryWater", "L", 1, "dietary_water_ml", 1129.5735295625],
    ] as const;
    const qty = mets.filter(([t]) => t !== "BloodPressureDiastolic").map(([t, u, v]) => rec(t, u, v)).join("");
    const corr = '<Correlation type="HKCorrelationTypeIdentifierBloodPressure">' +
      `${rec("BloodPressureSystolic", "mmHg", 121)}${rec("BloodPressureDiastolic", "mmHg", 72)}</Correlation>`;
    const extra = [
      ["TimeInDaylight", "min", 10], ["EnvironmentalAudioExposure", "dB", 65], ["DietaryWater", "fl_oz_us", 1],
      ["DietaryWater", "mL", 100], ["AppleSleepingWristTemperature", "C", 10], ["AppleSleepingWristTemperature", "°F", 130],
    ].map(([t, u, v]) => rec(t as string, u as string, v as number)).join("");
    mo(await s.upload(`<HealthData>${qty}${corr}${extra}</HealthData>`), { status: "succeeded", importedDays: 1 });
    const dRows = s.qRows("SELECT * FROM health_daily_metrics");
    is(dRows.length, mets.length);
    for (const [, , , metric, val] of mets) {
      const col = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric].isCumulative ? "sum_value" : "avg_value";
      closeTo(Number(dRows.find((x) => x.metric === metric)![col]), val);
    }

    const s2 = await impSvc();
    const mind = (a: string, b: string, src: string) =>
      `<Record type="HKCategoryTypeIdentifierMindfulSession" startDate="${a} +0000" endDate="${b} +0000" ${src}>` +
      '<MetadataEntry key="HKTimeZone" value="Asia/Kolkata"/></Record>';
    const m1 = mind("2026-11-25 18:28:30", "2026-11-25 18:31:30", IP);
    const m2 = mind("2026-11-25 18:29:00", "2026-11-25 18:32:00", WT);
    const m3 = mind("2026-11-25 18:33:15", "2026-11-25 18:33:45", IP);
    const mood = ['valence="-0.5"', 'valence="0"', 'valence="-1.3"', ""]
      .map((v) => `<StateOfMind startDate="${T0}" endDate="${T0}" ${v}/>`).join("");
    const bodyXml = ([
      ["BodyMass", "g", 66400], ["BodyFatPercentage", "%", 0.21], ["Height", "ft", 5.5], ["Height", "in", 72],
      ["Height", "cm", 162], ["BodyMassIndex", "count", 25], ["LeanBodyMass", "kg", 48], ["BodyMass", "kg", 0.2],
      ["BodyFatPercentage", "%", 120], ["Height", "m", 10], ["BodyMassIndex", "count", 4.99], ["LeanBodyMass", "kg", 401],
    ] as const).map(([k, u, v]) => rec(k, u, v)).join("");
    const ws = (rows: readonly (readonly [string, string, number])[]) =>
      rows.map(([t, u, a]) => `<WorkoutStatistics type="HKQuantityTypeIdentifier${t}" unit="${u}" average="${a}"/>`).join("");
    const wkXml = (act: string, rows: readonly (readonly [string, string, number])[], el: string) =>
      `<Workout workoutActivityType="HKWorkoutActivityType${act}" startDate="${T0}" endDate="${T2}">` +
      `${ws(rows)}<MetadataEntry key="HKElevationAscended" value="${el}"/></Workout>`;
    const runS = [
      ["RunningPower", "kW", 0.24], ["RunningSpeed", "km/hr", 12], ["RunningStrideLength", "cm", 105],
      ["RunningGroundContactTime", "s", 0.252], ["RunningVerticalOscillation", "mm", 81],
    ] as const;
    const cycS = [["CyclingSpeed", "mph", 10], ["CyclingCadence", "count/min", 92], ["CyclingPower", "J/s", 185]] as const;
    const when = new Date(Date.now() - DAY).toISOString();
    const evTag = (k: string, m = "") => `<Record type="HKCategoryTypeIdentifier${k}" startDate="${when}" endDate="${when}">${m}</Record>`;
    const cXml = '<Me HKCharacteristicTypeIdentifierDateOfBirth="1988-04-03" HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexOther"/>' +
      evTag("HighHeartRateEvent", '<MetadataEntry key="HKMetadataKeyHeartRateEventThreshold" value="120 count/min"/>') +
      evTag("LowHeartRateEvent", '<MetadataEntry key="HKHeartRateEventThreshold" value="45"/>') + evTag("IrregularHeartRhythmEvent");
    mo(await s2.upload(
      `<HealthData>${m2}${m1}${m3}${m1}${mood}${bodyXml}${wkXml("Running", runS, "3200 cm")}${wkXml("Cycling", cycS, "41 m")}${cXml}</HealthData>`,
    ), { status: "succeeded", importedWorkouts: 2 });
    const evSql = "SELECT metric,hk_uuid,meta_json FROM health_timeseries_samples ORDER BY metric";
    eq([
      s2.qRows("SELECT local_date,sum_value FROM health_daily_metrics WHERE metric='mindful_minutes' ORDER BY local_date"),
      s2.qRows("SELECT avg_value,min_value,max_value,sample_count FROM health_daily_metrics WHERE metric='state_of_mind_valence'"),
      s2.qRows("SELECT metric,value FROM health_body_samples").length,
    ], [
      [{ local_date: "2026-11-25", sum_value: 1.5 }, { local_date: "2026-11-26", sum_value: 2.5 }],
      [{ avg_value: -0.25, min_value: -0.5, max_value: 0, sample_count: 2 }],
      7,
    ]);
    mo(s2.service.query("workouts"), {
      workouts: arrC([
        oc({ activityType: "running", avgPowerW: 240, avgPaceSecPerKm: 300, avgStrideLengthM: 1.05, avgGctMs: 252, elevationGainM: 32 }),
        oc({ activityType: "cycling", avgPowerW: 185, avgCadenceSpm: 92, elevationGainM: 41 }),
      ]),
    });
    const ev1 = s2.qRows(evSql);
    eq(ev1, [
      { metric: "high_hr_event", hk_uuid: sm(/^export:[0-9a-f]{64}$/), meta_json: JSON.stringify({ thresholdBpm: 120 }) },
      { metric: "irregular_rhythm_event", hk_uuid: sm(/^export:/), meta_json: null },
      { metric: "low_hr_event", hk_uuid: sm(/^export:/), meta_json: JSON.stringify({ thresholdBpm: 45 }) },
    ]);
    await s2.upload(`<HealthData>${cXml}</HealthData>`);
    eq([
      s2.qRows(evSql),
      s2.qRows("SELECT birth_year,biological_sex FROM health_characteristics"),
    ], [ev1, [{ birth_year: 1988, biological_sex: "other" }]]);
    await s2.service.updateConfig({ allowedCategories: ["heart"] });
    mo(await s2.upload(`<HealthData>${mind("2026-11-28 12:00:00", "2026-11-28 12:30:00", WT)}</HealthData>`), { importedDays: 0 });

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
      mo(await s2.upload(`<HealthData>${xml}</HealthData>`), { status: "succeeded", importedDays: hour === 0 ? 3 : 2 });
      eq(
        s2.qRows("SELECT local_date FROM health_activity_summaries ORDER BY local_date").map((r) => r.local_date),
        hour === 0 ? [dAt(0), dAt(1), dAt(2)] : [dAt(1), dAt(2)],
      );
    }

    for (const [name, method, zip64] of [["export.xml", 8, false], ["导出.xml", 0, false], ["Exportación.xml", 8, true]] as const) {
      const z = buildZip([
        { name: "apple_health_export/", mode: 0o040700 },
        { name: "apple_health_export/export_CDA.XML", content: "<ClinicalDocument/>" },
        { name: `apple_health_export/${name}`, method, content: SAMPLE_XML },
      ], zip64);
      mo(await s.upload(z, "export.zip"), { status: "succeeded", importedDays: 1 });
      mo(s.service.query("trends", { metric: "steps" }), { series: [{ localDate: "2026-11-25", value: 110 }] });
      eq(await s.staged(), []);
    }
    const dtd = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE HealthData [<!ELEMENT HealthData (Record*,Workout*)><!ATTLIST HealthData locale CDATA "100% public">]>\n';
    const hrW = 'sourceName="Fitness" sourceBundleId="com.apple.Watch"';
    const dtdB = rec("HeartRate", "count/min", 120, IP) + rec("HeartRate", "count/min", 80, hrW) +
      rec("HeartRate", "count/min", 100, hrW, T1, T1) + rec("ActiveEnergyBurned", "kcal", 7, WT) +
      `<Record type="HKCategoryTypeIdentifierSleepAnalysis" value="HKCategoryValueSleepAnalysisAsleepDeep" startDate="${T0}" endDate="${T1}"/>`;
    const localXml = path.join(s.root, "导出.xml");
    await writeFile(localXml, `${dtd}<HealthData>${STEPS_XML}${dtdB}</HealthData>`);
    mo(await s.wait((await s.service.startLocalImport(localXml)).jobId), { status: "succeeded", importedDays: 1, importedSleepNights: 1 });
    mo(s.service.query("summary"), {
      dailyMetrics: arrC([oc({ metric: "heart_rate_bpm", avg: 90 }), oc({ metric: "active_energy_kcal", sum: 7 })]),
    });
    const invalidDateWkXml =
      `<HealthData>` +
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" startDate="2026-02-28 10:00:00 +0800" endDate="2026-02-28 10:30:00 +0800"/>` +
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" startDate="2026-02-31 10:00:00 +0800" endDate="2026-02-31 10:30:00 +0800"/>` +
      `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" startDate="2026-02-29 10:00:00 +0800" endDate="2026-02-29 10:30:00 +0800"/>` +
      `</HealthData>`;
    mo(await s.upload(invalidDateWkXml), { status: "succeeded", importedWorkouts: 1 });
    expect(s.qRows("SELECT start_ms FROM health_workouts WHERE start_ms BETWEEN 1772000000000 AND 1773000000000").map((r) => r.start_ms))
      .toEqual([1772244000000]);

    const tzS = await impSvc();
    const tzRecs = ["America/Los_Angeles", "Invalid/Timezone"].map((z, i) =>
      rec("StepCount", "count", i + 1, IP, `2026-11-25 02:3${i}:00 +0530`, `2026-11-25 02:3${i}:00 +0530`)
        .replace("/>", `><MetadataEntry key="HKTimeZone" value="${z}"/></Record>`));
    await tzS.upload(`<HealthData>${tzRecs.join("")}</HealthData>`);
    mo(tzS.service.query("trends", { metric: "steps" }), {
      series: [{ localDate: "2026-11-24", value: 1 }, { localDate: "2026-11-25", value: 2 }],
    });
    const pfx = "<!DOCTYPE HealthData [<!--";
    const split = `${pfx}${"x".repeat(65_534 - pfx.length)}-->\n` +
      '<!ELEMENT HealthData ANY><!ATTLIST HealthData note CDATA "100% SYSTEM">]><HealthData note="';
    mo(await tzS.upload(`${split}${"x".repeat(131_070 - split.length)}&amp;&#x31;">${STEPS_XML}</HealthData>`), { status: "succeeded" });

    const failUp = async (svc: Awaited<ReturnType<typeof impSvc>>, data: Buffer | string, pat: RegExp, fn?: string) =>
      mo(await svc.upload(data, fn), { status: "failed", error: sm(pat) });
    for (const [name, pat, opts] of [
      ["../evil.xml", /unsafe path/i, {}], ["/outside.xml", /unsafe path/i, {}], ["dir\\evil.xml", /unsafe path/i, {}],
      ["link.xml", /regular files/i, { mode: 0o120777 }], ["enc.xml", /encrypted/i, { flags: 1 }],
      ["m.xml", /compression method/i, { method: 12 }], ["crc.xml", /zip structure/i, { badCrc: true }],
    ] as const) await failUp(tzS, buildZip([{ name, content: SAMPLE_XML, ...opts }]), pat, "export.zip");
    for (const names of [["a.xml", "b.xml"], ["export_cda.xml", "notes.txt"]]) {
      await failUp(tzS, buildZip(names.map((n) => ({ name: n, content: SAMPLE_XML }))), /exactly one/i, "x.zip");
    }
    for (const [xml, pat] of [
      ['<!DOCTYPE HealthData [<!ENTITY m "x">]><HealthData/>', /DTD/i], ['<!DOCTYPE HealthData SYSTEM "s.dtd"><HealthData/>', /DTD/i],
      ['<!DOCTYPE HealthData PUBLIC "id" "s.dtd"><HealthData/>', /DTD/i], ['<!DOCTYPE HealthData [%m;]><HealthData/>', /DTD/i],
      ['<HealthData title="&m;"/>', /entities/i], ["<ClinicalDocument/>", /root/i],
      ["<HealthData></Record>", /closing/i], ["<HealthData/><Extra/>", /root/i],
    ] as const) await failUp(tzS, xml, pat);
    const bomb = buildZip([{ name: "export.xml", content: `<HealthData>${" ".repeat(32_000)}</HealthData>`, declaredSize: 128 }]);
    for (const [lim, pat] of [
      [{ maxDecompressedBytes: 256 }, /decompressed byte limit/i], [{ ratioThresholdBytes: 128 }, /compression ratio/i],
    ] as const) {
      await failUp(await impSvc(lim), bomb, pat, "export.zip");
    }
    for (const [lim, xml, pat] of [
      [{ maxTokenBytes: 20 }, '<HealthData name="0123456789"/>', /token/i], [{ maxAttributes: 1 }, '<HealthData a="1" b="2"/>', /attribute/i],
      [{ maxDepth: 1 }, "<HealthData><Record/></HealthData>", /nesting/i], [{ maxTokens: 2 }, "<HealthData><Record/></HealthData>", /token/i],
    ] as const) await failUp(await impSvc(lim), xml, pat);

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
    for (const p of unsafe) await rej(tzS.service.startLocalImport(p), { status: 400 });

    const lim = await impSvc({ maxUploadBytes: 80, timeoutMs: 900 });
    const st = new PassThrough();
    const to = rej(lim.service.startUpload(st, "导出.xml"), { status: 408 });
    st.write("<HealthData>");
    await vi.waitFor(async () => {
      const [id] = await lim.staged();
      expect(id).toBeTruthy();
      eq([
        (await stat(path.join(lim.staging, id!))).mode & 0o777,
        (await stat(path.join(lim.staging, id!, "input.xml"))).mode & 0o777,
        (await readFile(path.join(lim.staging, id!, "input.xml"))).toString(),
      ], [0o700, 0o600, "<HealthData>"]);
    }, { interval: 5 });
    await to;
    st.end();
    eq(await lim.staged(), []);
    await rej(lim.service.startUpload(Readable.from([Buffer.alloc(81)])), { status: 413 });

    const prev = await tzS.upload(SAMPLE_XML);
    const active = await tzS.service.startUpload(Readable.from([Buffer.from(`<HealthData>${STEPS_XML.repeat(2000)}</HealthData>`)]));
    await rej(tzS.service.clearAll(5), { status: 409 });
    is((await tzS.service.clearAll(0)).clearEpoch, 1);
    eq([tzS.service.getImportJob(active.jobId)?.status, tzS.service.getImportJob(prev.jobId)], ["cancelled", undefined]);
    const inF = new PassThrough();
    const canc = rej(tzS.service.startUpload(inF), { status: 409 });
    inF.write("<HealthData>");
    await tzS.service.clearAll(1);
    await canc;
    inF.end();
    eq(await tzS.staged(), []);
  });
});

const PB_EPOCH = Date.UTC(2026, 0, 30);
const pbDay = (o = 0) => new Date(PB_EPOCH + o * DAY).toISOString().slice(0, 10);
const stmp = (o: number, m = 0) => PB_EPOCH + o * DAY + m * 60_000;
const PB_EMPTY = { goals: [], injuries: [], customNotes: [], preferredActivities: [] };
const MON = "2026-11-30";
const MID = Date.parse(`${MON}T00:00:00Z`);
const tAt = (m: number) => MID + m * 60_000;
const dAt = (m: number) => new Date(tAt(m)).toISOString().slice(0, 10);
const WS = { source: "xunji", localDate: MON, timezone: "UTC" } as const;
const EX_D = "2026-11-01";
const HINTS = { timezone: "UTC", localDateHint: EX_D, sourceAppHint: "keep_share" as const };
const [RHR, HRV, TEMP] = ["resting_heart_rate_bpm", "hrv_sdnn_ms", "sleeping_wrist_temp_c"] as const;
const rKg = (lb: number) => Math.round(lb * TX.LB_TO_KG * 100) / 100;
const CONFL = oc({ status: 409, body: oc({ error: "idempotency_payload_mismatch" }) });
const PRM = { systemPrompt: "Return JSON." };
const FENCE = "`".repeat(3);

const patchP = (
  db: DatabaseSync, v: number,
  body: Omit<P.AppleHealthProfilePatchRequest, "expectedSubjectiveVersion"> = {},
  opts?: Parameters<typeof updateSubjectiveProfile>[2],
) => updateSubjectiveProfile(db, { expectedSubjectiveVersion: v, ...body }, opts);

const rollP = (
  db: DatabaseSync, targetVersion: number, v?: number,
  ex?: { idempotencyKey?: string }, opts?: Parameters<typeof rollbackSubjectiveProfile>[2],
) => rollbackSubjectiveProfile(db, {
  targetVersion, ...(v !== undefined ? { expectedSubjectiveVersion: v } : {}), ...ex,
}, opts);

function newMemDb() {
  const db = new DatabaseSync(":memory:");
  initHealthSchemaV2(db);
  registerCleanup(() => db.close());
  return db;
}

function hDb() {
  const db = newMemDb();
  const ins = (t: string, row: Record<string, SQLInputValue>) => {
    const c = Object.keys(row);
    db.prepare(`INSERT INTO ${t}(${c.join(",")}) VALUES (${c.map(() => "?").join(",")})`).run(...Object.values(row));
  };
  const daily = (o: number, metric: P.AppleHealthDailyMetricKeyV2, v: number, ex: Record<string, SQLInputValue> = {}) => {
    const d = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
    ins("health_daily_metrics", {
      local_date: pbDay(o), metric, category: d.category, unit: d.unit,
      [d.isCumulative ? "sum_value" : "avg_value"]: v, sample_count: 1,
      source_device_id: "phone", priority_kind: "watch", source_kind: "iphone",
      timezone: "UTC", source_origin: "live", computed_at: PB_EPOCH, updated_at: PB_EPOCH, ...ex,
    });
  };
  const body = (id: string, metric: P.AppleHealthBodyMetricV2, value: number, m = 0) =>
    ins("health_body_samples", {
      hk_uuid: id, local_date: pbDay(), metric, value,
      unit: P.APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[metric].unit,
      measured_at_ms: stmp(0, m), timezone: "UTC", content_fingerprint: id,
      source_device_id: "phone", source_origin: "live",
    });
  const seg = (id: string, o: number, a: number, b: number, stage = "asleep_core", tz = "UTC") =>
    ins("health_sleep_segments", {
      hk_uuid: id, local_wake_date: pbDay(o), start_ms: stmp(o, a), end_ms: stmp(o, b),
      stage, timezone: tz, source_device_id: "watch", source_origin: "live",
    });
  const night = (o: number, dur: number, ex: Record<string, SQLInputValue> = {}) =>
    ins("health_sleep_nights", {
      local_wake_date: pbDay(o), sleep_start_ms: stmp(o, -dur / 2), sleep_end_ms: stmp(o, dur / 2),
      time_in_bed_sec: dur * 60, total_asleep_sec: dur * 60, deep_sec: 1800, rem_sec: 3600,
      core_sec: (dur - 90) * 60, unspecified_asleep_sec: 0, awake_sec: 0,
      efficiency_pct: 96, primary_timezone: "UTC", ...ex,
    });
  const wkR = (id: string, o: number, dur = 3600, ex: Record<string, SQLInputValue> = {}) =>
    ins("health_workouts", {
      hk_uuid: id, local_date: pbDay(o), activity_type: "running", start_ms: stmp(o, 600),
      end_ms: stmp(o, 600) + dur * 1000, duration_sec: dur, avg_hr_bpm: 150, max_hr_bpm: 176,
      timezone: "UTC", source_device_id: "watch", source_origin: "live", content_fingerprint: id, ...ex,
    });
  const hr = (id: string, o: number, s: number, bpm: number) =>
    ins("health_workout_hr_samples", { workout_hk_uuid: id, local_date: pbDay(o), offset_sec: s, hr_bpm: bpm });
  const tr = (id: string, o: number, ex: Record<string, SQLInputValue> = {}) =>
    ins("health_training_sessions", {
      id, canonical_session_id: id, source: "manual", local_date: pbDay(o), timezone: "UTC",
      created_at: PB_EPOCH, updated_at: PB_EPOCH, ...ex,
    });
  const exR = (id: string, sid: string, raw: string, name: string | null, muscle: string | null) =>
    ins("health_training_exercises", { id, session_id: sid, order_index: 0, raw_name: raw, canonical_name: name, muscle_group: muscle });
  const setR = (eid: string, idx: number, extra: Record<string, SQLInputValue> = {}) =>
    ins("health_training_sets", { id: `${eid}-${idx}`, exercise_id: eid, set_index: idx, ...extra });
  const base = (
    o: number, metric: P.AppleHealthBaselineMetric, v: number | null,
    m: number | null, z: number | null, valid = 15, gr = false,
  ) => ins("health_baselines", {
    local_date: pbDay(o), metric, value_today: v, mean_30d: m, z_score_30d: z,
    valid_days_30d: valid, tz_grace_active: Number(gr), computed_at: PB_EPOCH,
  });
  const ent = (m: P.AppleHealthBaselineMetric, o = 0) =>
    BL.queryHealthBaselines(db, { asOfDate: pbDay(o), metrics: [m] }).entries[0]!;
  return { db, ins, daily, body, seg, night, wk: wkR, hr, tr, exR, setR, base, ent };
}

function pErr(work: () => unknown, status: number, error: string) {
  try {
    work();
  } catch (e) {
    expect(e).toBeInstanceOf(AppleHealthProfileError);
    const f = e as AppleHealthProfileError;
    eq([f.status, f.body], [status, oc({ error })]);
    return f.body;
  }
  throw new Error(`Expected ${error}`);
}

const goal = (id: string): P.ProfileGoalItem => ({
  id, category: "endurance", summary: "GOAL_CANARY", status: "active", updatedAt: 10,
});
const inj = (id: string): P.ProfileInjuryItem => ({
  id, bodyPart: "PART_CANARY", description: "INJ_CANARY",
  contraindications: ["CONTRA_CANARY"], status: "recovering", notedAt: pbDay(),
});
const note = (id: string) => ({ id, text: "NOTE_CANARY", updatedAt: 10 });

describe("Health profile, baselines, recovery, and daily digest privacy", () => {

  it("handles subjective profile reads, CAS merges, neutral receipts, idempotency, savepoints, and 20-rev expiry", () => {
    const { db } = hDb();
    const def = {
      subjective: PB_EMPTY, objective: { recomputedAt: 0 },
      subjectiveVersion: 0, objectiveVersion: 0, updatedAt: 0, updatedBy: "system", revisions: [],
    };
    eq(readHealthProfile(db), def);
    const ro = newMemDb();
    ro.exec("DELETE FROM health_profile; PRAGMA query_only = ON");
    eq(P.AppleHealthProfileSchema.parse(readHealthProfile(ro)), def);
    expect(readHealthProfile(ro, { includeRevisions: false })).not.toHaveProperty("revisions");

    const add = patchP(db, 0, {
      idempotencyKey: "add", goals: { add: [goal("a"), goal("b")] }, injuries: { add: [inj("a"), inj("b")] },
      customNotes: { add: [note("a"), note("b")] }, trainingSplit: "SPLIT_CANARY",
      preferredActivities: ["running"], sleepPreference: { targetBedtime: "23:00" }, dietNotes: "DIET_CANARY",
    }, { now: 11 });
    mo(add, { replayed: false, receipt: { action: "profile_update", subjectiveVersion: 1, updatedBy: "owner_web" } });
    const sib = patchP(db, 1, {
      goals: { update: [{ id: "b", patch: { summary: "sib g" } }] },
      injuries: { update: [{ id: "b", patch: { description: "sib i" } }] },
      customNotes: { update: [{ id: "b", patch: { text: "sib n" } }] },
    }, { actor: "owner_ios", now: 12 });
    const req = {
      idempotencyKey: "ed",
      goals: { update: [{ id: "a", patch: { status: "paused" as const } }], add: [goal("c")] },
      injuries: { update: [{ id: "a", patch: { status: "resolved" as const } }], add: [inj("c")] },
      customNotes: { update: [{ id: "a", patch: { text: "rev", updatedAt: 4 } }], add: [note("c")] },
    };
    const cf = pErr(() => patchP(db, 1, req), 409, "profile_version_conflict");
    eq(P.AppleHealthProfileConflictSchema.parse(cf), {
      error: "profile_version_conflict", currentSubjectiveVersion: 2, profile: sib.profile,
    });
    const mg = patchP(db, 2, req, { actor: "agent", now: 13 }).profile;
    mo(mg.subjective.goals[0], { id: "a", status: "paused", updatedAt: 13 });
    eq(mg.subjective.goals[1], sib.profile.subjective.goals[1]);
    const rem = patchP(db, 3, {
      goals: { removeIds: ["a", "c"] }, injuries: { removeIds: ["a", "c"] }, customNotes: { removeIds: ["a", "c"] },
      trainingSplit: null, preferredActivities: null, sleepPreference: null, dietNotes: null,
    }, { now: 14 }).profile;
    eq(rem.subjective.preferredActivities, []);
    const rr = db.prepare("SELECT result_json FROM health_write_receipts").all();
    const rv = db.prepare("SELECT change_summary FROM health_profile_revisions").all();
    noMatch([rr, rv], /CANARY|sib|rev|running|23:00/);
    is(rv.every((r) => String(r.change_summary).length <= 160), true);

    const p = newMemDb();
    const w = {
      idempotencyKey: "u", sleepPreference: { targetDurationMin: 450, targetBedtime: "23:30" },
      goals: { add: [goal("a")] },
    };
    const first = patchP(p, 0, w, { now: 11, actor: "agent" });
    for (const [fn, code, err] of [
      [() => patchP(p, 1, { goals: { add: [goal("a")] } }), 409, "duplicate_profile_item_id"],
      [() => patchP(p, 1, { goals: { removeIds: ["a"], update: [{ id: "a", patch: {} }] } }), 404, "profile_item_not_found"],
      [() => patchP(p, 1, { injuries: { add: [inj("x"), inj("x")] } }), 400, "invalid_profile_patch"],
      [() => patchP(p, 1, { goals: { update: [{ id: "a", patch: { id: "bad" } as never }] } }), 400, "invalid_profile_patch"],
      [() => rollbackSubjectiveProfile(p, {} as never), 400, "invalid_profile_rollback"],
    ] as const) pErr(fn, code, err);

    const rol = rollP(p, 0, 1, { idempotencyKey: "r" }, { now: 12, actor: "owner_ios" });
    eq([rol.profile.subjective, rol.receipt], [PB_EMPTY, oc({ action: "profile_rollback", targetVersion: 0, changeSummary: "rolled_back_to_v0" })]);
    const cur = patchP(p, 2, { preferredActivities: ["walking"] }, { now: 13 }).profile;
    const rep = patchP(p, 0, {
      sleepPreference: { targetBedtime: "23:30", targetDurationMin: 450 },
      goals: { add: [goal("a")] }, idempotencyKey: "u",
    }, { now: 90, actor: "agent" });
    eq(rep, { replayed: true, profile: cur, receipt: first.receipt });
    for (const fn of [
      () => patchP(p, 0, w, { actor: "system" }),
      () => patchP(p, 0, { ...w, dietNotes: "D" }, { actor: "agent" }),
      () => rollP(p, 1, undefined, { idempotencyKey: "u" }),
    ]) pErr(fn, 409, "idempotency_payload_mismatch");
    pErr(() => rollP(p, 1, 2), 409, "profile_version_conflict");

    p.exec("BEGIN IMMEDIATE; CREATE TRIGGER fail_r BEFORE INSERT ON health_write_receipts BEGIN SELECT RAISE(ABORT,'rf'); END");
    thr(() => patchP(p, 3, { trainingSplit: "x", idempotencyKey: "p1" }), /rf/);
    thr(() => rollP(p, 1, 3, { idempotencyKey: "r1" }), /rf/);
    eq([p.isTransaction, readHealthProfile(p).subjectiveVersion], [true, 3]);
    p.exec("DROP TRIGGER fail_r; ROLLBACK");

    is(MAX_PROFILE_REVISIONS, 20);
    const rvDb = newMemDb();
    for (let i = 0; i < 20; i++) patchP(rvDb, i, { trainingSplit: String(i) }, { now: i });
    mo(rollP(rvDb, 0, 20, undefined, { now: 21 }).profile, { subjectiveVersion: 21, subjective: PB_EMPTY });
    mo(pErr(() => rollP(rvDb, 0), 404, "revision_expired"), { oldestAvailableVersion: 2 });
    mo(pErr(() => rollP(rvDb, 23), 404, "revision_not_found"), { currentSubjectiveVersion: 21 });
  });

  it("derives objective metrics, HR caps, calendar/sleep/TRIMP/ACWR math, baselines, and recovery streaks", () => {
    const h = hDb();
    const refO = refreshObjectiveProfile;
    const recompute = BL.recomputeBaselinesForDates;
    const assess = BL.assessHealthRecovery;
    h.ins("health_characteristics", { source_device_id: "old", birth_year: 1970, biological_sex: "female", updated_at: 4 });
    h.ins("health_characteristics", { source_device_id: "a", birth_year: 1990, biological_sex: null, updated_at: 5 });
    h.body("o", "body_mass_kg", 100, -5);
    h.body("wb", "body_mass_kg", 72);
    h.body("h", "height_cm", 180);
    h.body("f", "body_fat_pct", 17);
    for (const [o, v] of [[-30, 90], [-29, 55], [-1, 60], [0, 65], [1, 95]] as const) h.daily(o, RHR, v);
    h.daily(-1, RHR, 85, { source_device_id: "tab", priority_kind: "ipad", sample_count: 20 });
    for (const [o, v] of [[-29, 32], [-1, 128], [-2, -1], [0, 0]] as const) h.daily(o, HRV, v);
    h.seg("ov", -1, -240, 180);
    h.seg("np", -1, 840, 900);
    h.night(-1, 480, { sleep_start_ms: stmp(-1, -240), sleep_end_ms: stmp(-1, 900) });
    h.night(0, 420, { sleep_start_ms: stmp(0, -180), sleep_end_ms: stmp(0, 240) });
    h.wk("rec", -27, 3600);
    h.wk("out", -28, 7200);
    h.wk("str", -1, 6000, { activity_type: "traditional_strength_training" });
    for (let i = 0; i < 200; i++) h.hr("rec", -27, i * 10, i === 199 ? 248 : 176);
    h.tr("m", -1);
    h.exR("pr", "m", "Overhead press", "press", "shoulders");
    const prSets: Array<Record<string, SQLInputValue>> = [
      { weight_kg: 60, reps: 12 }, { weight_kg: 100, reps: 12, e1rm_kg: 85 },
      { weight_kg: 200, reps: 13 }, { e1rm_kg: 700, set_type: "warmup" }, { e1rm_kg: 800, completed: 0 },
    ];
    prSets.forEach((s, i) => h.setR("pr", i, s));
    h.exR("rw", "m", "Row", null, "back");
    h.setR("rw", 0, { weight_kg: 90, reps: 10 });
    h.tr("mir", 0, { fusion_method: "mirror_dedup" });
    h.exR("mp", "mir", "Press", "press", "shoulders");
    h.setR("mp", 0, { e1rm_kg: 900 });
    const init = patchP(h.db, 0, { injuries: { add: [inj("a")] } }, { now: 10 }).profile;
    eq(P.HealthProfileObjectiveSchema.parse(refO(h.db, PB_EPOCH, { asOfDate: pbDay() }).objective), {
      birthYear: 1990, biologicalSex: "female", latestWeightKg: 72, latestHeightCm: 180, latestBodyFatPct: 17, latestBmi: 22.2,
      estimatedMaxHrBpm: 176, rhrBaseline30d: 60, hrvBaseline30d: 64, sleepMidpointBaseline30d: "00:00",
      weeklyCardioMinutesAvg4w: 15, weeklyHardSetsByMuscle4w: { shoulders: 0.75, back: 0.25 },
      keyLiftE1rmKg: { press: { value: 85, date: pbDay(-1) }, Row: { value: 120, date: pbDay(-1) } }, recomputedAt: PB_EPOCH,
    });
    mo(refO(h.db, PB_EPOCH + 100, { asOfDate: pbDay() }), { objectiveVersion: 1, updatedAt: PB_EPOCH });
    h.body("bmi", "bmi", 24.5);
    mo(refO(h.db, PB_EPOCH + 200, { asOfDate: pbDay() }), { objective: { latestBmi: 24.5 }, objectiveVersion: 2 });
    for (const t of ["body_samples", "characteristics", "daily_metrics", "sleep_segments", "sleep_nights", "workouts", "training_sessions"]) {
      h.db.exec(`DELETE FROM health_${t}`);
    }
    mo(refO(h.db, PB_EPOCH + 300, { asOfDate: pbDay() }), {
      objective: { recomputedAt: PB_EPOCH + 300 }, objectiveVersion: 3, subjective: init.subjective,
    });

    eq([BL.shiftLocalDate("2024-03-01", -1), BL.shiftLocalDate("2025-12-31", 1)], ["2024-02-29", "2026-01-01"]);
    thr(() => BL.shiftLocalDate("2025-02-29", 0));
    const tzOff = BL.getTimezoneOffsetMinutes;
    eq([tzOff("America/Los_Angeles", PB_EPOCH), tzOff("America/Los_Angeles", Date.UTC(2026, 6, 1)), tzOff("Invalid/Timezone", PB_EPOCH)],
      [-480, -420, 0]);
    const maxHr = BL.computeEstimatedMaxHrBpm;
    eq([maxHr(Array<number>(199).fill(175).concat(245), 1990, 2026), maxHr([60], undefined, 2026), maxHr([260], 1966, 2026)],
      [175, 100, 181]);
    is(BL.computeQuantile([], 0.995), null);
    closeTo(BL.computeQuantile([100, 190], 0.995)!, 189.55, 4);
    eq([
      maxHr([185], undefined, 2026),
      maxHr([100, 190], undefined, 2026),
      maxHr([100, 110, 120, 130, 140, 150, 160, 170, 180, 190], undefined, 2026),
    ], [185, 190, 190]);
    eq(BL.computeCircularSleepStats([0, 720]), { meanMin: null, circularSdMin: null, count: 2 });
    is(BL.formatMinutesAsLocalTime(BL.computeCircularSleepStats([1410, 30]).meanMin!), "00:00");
    eq([BL.signedCircularDiffMinutes(30, 1410), BL.signedCircularDiffMinutes(1410, 30)], [60, -60]);

    const run = { activityType: "running", durationSec: 600 };
    const pts = [145, 135, 125, 115, 100].map((hrBpm, i) => ({ offsetSec: (4 - i) * 120, hrBpm }));
    closeTo(BL.computeWorkoutCardioLoad(run, pts, 50, 150), 30, 2);
    is(BL.computeWorkoutCardioLoad({ ...run, activityType: "traditional_strength_training" }, pts, 50, 150), 0);
    const acwr = BL.computeAcwrFromDailyLoads;
    const loads = new Map([[-21, 20], [-14, 20], [-7, 20], [0, 60]].map(([o, v]) => [pbDay(o), v!]));
    const crd = { minCoverageDays: 14, minActiveDays28d: 4 };
    eq(acwr(loads, pbDay(), crd), { acwr: 2, acute7d: 60 / 7, chronic28d: 120 / 28, activeDays28d: 4 });
    loads.delete(pbDay(-14));
    const recL = new Map([[-3, 5], [-2, 20], [-1, 20], [0, 60]].map(([o, v]) => [pbDay(o), v!]));
    eq([
      acwr(loads, pbDay(), crd).acwr,
      acwr(recL, pbDay(), { ...crd, earliestObservedDate: pbDay(-12) }).acwr,
      acwr(recL, pbDay(), { minCoverageDays: 14, minActiveWeeks28d: 2, earliestObservedDate: pbDay(-28) }).acwr,
    ], [null, null, null]);

    const b = hDb();
    for (let o = -91; o <= 1; o++) b.daily(o, RHR, o < -90 || o >= 0 ? 90 : o < -30 ? 50 : o < -7 ? 64 : 60);
    for (let o = -10; o <= 0; o++) {
      b.daily(o, HRV, o === -2 ? 0 : o === -1 ? -8 : o === 0 ? 50 * Math.exp(0.24) : 50);
      b.daily(o, "respiratory_rate_rpm", o === 0 ? 14.6 : 14);
      b.daily(o, TEMP, o === 0 ? 36.36 : 36);
    }
    eq(recompute(b.db, [pbDay(), pbDay(-1), pbDay()], PB_EPOCH), { recomputedDates: [pbDay(-1), pbDay()], upsertedRows: 16, deletedDates: [] });
    mo(b.ent("rhr"), { valueToday: 90, mean7d: 60, validDays30d: 30 });
    mo(b.ent("hrv_ln"), { validDays30d: 8, sd30d: 0.12 });
    eq([b.ent("hrv_ln").zScore30d, b.ent("resp_rate").zScore30d, b.ent("wrist_temp").zScore30d].map((n) => Math.round(n!)), [2, 1, 2]);
    thr(() => recompute(b.db, ["2026-02-31"], PB_EPOCH));
    b.db.exec(
      `BEGIN IMMEDIATE; CREATE TRIGGER fail_b BEFORE INSERT ON health_baselines WHEN NEW.local_date='${pbDay()}' ` +
      "BEGIN SELECT RAISE(ABORT,'bf'); END",
    );
    thr(() => recompute(b.db, [pbDay(-1), pbDay()], PB_EPOCH), /bf/);
    is(b.db.isTransaction, true);
    b.db.exec("DROP TRIGGER fail_b; ROLLBACK");

    const tzDb = hDb();
    for (let o = -18; o <= 3; o++) {
      const tz = o < 0 ? "America/Los_Angeles" : "Asia/Shanghai";
      tzDb.night(o, 420, { primary_timezone: tz });
      tzDb.daily(o, RHR, o >= -1 ? 75 : 60, { timezone: tz });
    }
    recompute(tzDb.db, [-2, -1, 0, 1, 2, 3].map(pbDay), PB_EPOCH);
    for (const o of [0, 1, 2]) mo(assess(tzDb.db, pbDay(o)), { tzGraceActive: true, jetLagSuppressed: true, anomalies: [] });
    mo(assess(tzDb.db, pbDay(3)), { tzGraceActive: false, recoverySignal: "strained" });

    const nap = hDb();
    for (let o = -12; o <= -3; o++) nap.night(o, 420);
    for (let o = -2; o <= 0; o++) {
      nap.night(o, 240, { sleep_start_ms: stmp(o, 480), sleep_end_ms: stmp(o, 960) });
      nap.seg(`m-${o}`, o, 480, 600);
      nap.seg(`a-${o}`, o, 840, 960);
    }
    recompute(nap.db, [pbDay(-2), pbDay(-1), pbDay()], PB_EPOCH);
    is(nap.ent("sleep_dur").valueToday, null);
    mo(BL.buildDailyHealthDigest(nap.db, pbDay(), ["sleep"]).today.sleep, { totalAsleepMin: 240, midpointLocalTime: null });

    const ac = hDb();
    for (const o of [-21, -14, -7, 0]) {
      ac.wk(`r-${o}`, o);
      if (o % 2 === 0) ac.hr(`r-${o}`, o, 0, 150);
    }
    recompute(ac.db, [pbDay()], PB_EPOCH);
    const origC = ac.ent("cardio_acwr").valueToday!;
    closeTo(origC, 1, 2);
    ac.tr("old", -14, { total_hard_sets: 2 });
    ac.tr("today", 0, { total_hard_sets: 70, rpe: 8 });
    ac.exR("sq", "today", "Squat", "squat", "legs");
    [{ rpe: 10 }, {}, { set_type: "warmup" }, { completed: 0 }].forEach((s, i) => ac.setR("sq", i, s));
    ac.tr("mir", 0, { total_hard_sets: 100, fusion_method: "mirror_dedup" });
    ac.wk("str", 0, 36_000, { activity_type: "functional_strength_training" });
    recompute(ac.db, [pbDay()], PB_EPOCH);
    closeTo(ac.ent("strength_acwr").valueToday!, (4 * 18) / (15 + 18), 8);
    is(ac.ent("cardio_acwr").valueToday, origC);

    for (const [m, v, mn, z, dir] of [
      ["rhr", 64, 60, 1.5, "high"], ["hrv_ln", 3.8, 4, -1.5, "low"],
      ["resp_rate", 17, 15, 1.8, "high"], ["wrist_temp", 36.5, 36, 1.8, "high"],
    ] as const) {
      ac.db.exec("DELETE FROM health_baselines");
      ac.base(-2, m, v, mn, z);
      mo(assess(ac.db, pbDay(-2)), { recoverySignal: "normal", anomalies: [] });
      ac.base(-1, m, v, mn, z, 7);
      mo(assess(ac.db, pbDay(-1)), { recoverySignal: "strained", anomalyStreakDays: 2, anomalies: [{ metric: m, direction: dir, streakDays: 2 }] });
      ac.base(0, m, v, mn, z, 6);
      mo(assess(ac.db, pbDay()), { recoverySignal: "insufficient_data", anomalies: [] });
    }
    ac.db.exec("DELETE FROM health_baselines");
    ac.base(0, "rhr", 64, 60, 2, 7, true);
    ac.base(-1, "rhr", 64, 60, 2);
    ac.base(0, "strength_acwr", 1.51, null, null, 0, true);
    mo(assess(ac.db, pbDay()), { recoverySignal: "strained", jetLagSuppressed: true, anomalies: [{ metric: "strength_acwr" }] });
    is(assess(ac.db, pbDay(), ["strength_acwr"]).recoverySignal, "insufficient_data");
    ac.db.exec("DELETE FROM health_baselines");
    ac.base(-2, "rhr", 58, 60, -0.5);
    is(assess(ac.db, pbDay(-2)).recoverySignal, "optimal");
    ac.base(-2, "wrist_temp", 36.3, 36, 1.2);
    is(assess(ac.db, pbDay(-2)).recoverySignal, "normal");
  });

  it("builds full daily digest and strictly isolates partial category grants from unauthorized data/TZ/HR/birthYear", () => {
    const digest = BL.buildDailyHealthDigest;
    const recompute = BL.recomputeBaselinesForDates;
    const refO = refreshObjectiveProfile;
    const h = hDb();
    for (let o = -7; o <= -1; o++) {
      for (const [m, v] of [["spo2_pct", 96], [TEMP, 36], [RHR, 60]] as const) h.daily(o, m, v);
    }
    for (const [m, v] of [
      ["steps", 5020], [RHR, 63], [HRV, 45], ["vo2_max", 42], ["blood_glucose_mg_dl", 95],
      ["daylight_minutes", 41], ["dietary_water_ml", 1200], ["state_of_mind_valence", -0.25],
    ] as [P.AppleHealthDailyMetricKeyV2, number][]) h.daily(0, m, v);
    h.night(0, 420, { wrist_temp_c: 36.5, avg_spo2_pct: 98, avg_resp_rate: 15 });
    h.ins("health_activity_summaries", {
      source_device_id: "phone", local_date: pbDay(), move_mode: "active_energy",
      active_energy_kcal: 320, exercise_min: 36, stand_hours: 9, is_paused: 0, computed_at: PB_EPOCH,
    });
    h.body("kg", "body_mass_kg", 64);
    h.body("bmi", "bmi", 22.1);
    h.wk("old", -7, 3600, { activity_type: "outside_canary" });
    h.wk("fut", 1, 3600, { activity_type: "future_canary" });
    for (let i = 0; i < 11; i++) h.wk(`r-${i}`, -(i % 7), 600 + i);
    patchP(h.db, 0, {
      goals: { add: [goal("a")] }, injuries: { add: [inj("r")] },
      dietNotes: "DIET_CANARY", customNotes: { add: [note("p")] },
    }, { now: PB_EPOCH });
    refO(h.db, PB_EPOCH, { asOfDate: pbDay() });
    recompute(h.db, [pbDay()], PB_EPOCH);
    const full = digest(h.db, pbDay(), P.APPLE_HEALTH_ALL_CATEGORIES);
    mo(full.today, {
      activity: { steps: 5020, rings: { activeEnergyKcal: 320, standHours: 9 } },
      heart: { rhrBpm: 63, hrvMs: 45, vo2Max: 42 },
      vitals: { respRate: 15, spo2Pct: 98, spo2Avg7d: 96, wristTempDeltaC: 0.5, bloodGlucoseMgDl: 95 },
      sleep: { totalAsleepMin: 420, midpointLocalTime: "00:00" },
      body: { weightKg: 64, bmi: 22.1 },
      lifestyle: { daylightMin: 41, waterMl: 1200, stateOfMind: -0.25 },
    });
    is(full.recentWorkouts.length, 10);
    noMatch(full, /DIET_CANARY|NOTE_CANARY|outside_canary|future_canary/);

    const p = hDb();
    for (let o = -8; o <= 0; o++) p.night(o, 420);
    p.daily(0, "steps", 3200);
    for (const o of [-21, -14, -7, -1, 0]) p.wk(`r-${o}`, o, 3600, { avg_hr_bpm: o < -1 ? 160 : 145, max_hr_bpm: 190 });
    p.hr("r-0", 0, 0, 245);
    p.hr("r-0", 0, 100, 245);
    patchP(p.db, 0, { sleepPreference: { targetBedtime: "23:00" } }, { now: PB_EPOCH });
    const ref = (now = PB_EPOCH) => {
      refO(p.db, now, { asOfDate: pbDay() });
      recompute(p.db, [pbDay(-2), pbDay(-1), pbDay()], now);
    };
    ref();
    const allow = ["activity", "sleep", "activity", "unknown"] as P.AppleHealthAllCategory[];
    const [bAllow, bEmpty, bWk] = [digest(p.db, pbDay(), allow), digest(p.db, pbDay(), []), digest(p.db, pbDay(), ["workouts"])];
    closeTo(bWk.baselines.entries.find((r) => r.metric === "cardio_acwr")?.valueToday!, 1.6, 2);
    eq([
      bWk.recentWorkouts?.[0]?.avgHrBpm, bWk.recentWorkouts?.[0]?.maxHrBpm,
      digest(p.db, pbDay(), ["heart"]).profile.objective.estimatedMaxHrBpm,
    ], [undefined, undefined, 210]);

    for (let o = -12; o <= 0; o++) p.daily(o, RHR, 102);
    p.daily(0, "blood_glucose_mg_dl", 117);
    p.body("pv", "body_mass_kg", 74);
    p.ins("health_characteristics", { source_device_id: "w", birth_year: 1966, updated_at: PB_EPOCH });
    patchP(p.db, 1, {
      goals: { add: [goal("pv")] }, injuries: { add: [inj("pv")] },
      trainingSplit: "PRIV_SPLIT_CANARY", dietNotes: "DIET_CANARY", customNotes: { add: [note("pv")] },
    }, { now: PB_EPOCH });
    ref(PB_EPOCH + 100);
    eq([digest(p.db, pbDay(), allow), digest(p.db, pbDay(), []), digest(p.db, pbDay(), ["workouts"])], [bAllow, bEmpty, bWk]);
    noMatch(bAllow, /CANARY|rhr|hrv|wrist_temp|acwr|latestWeightKg/);
    is(digest(p.db, pbDay(), ["heart"]).profile.objective.estimatedMaxHrBpm, 210);
    mo(digest(p.db, pbDay(), P.APPLE_HEALTH_ALL_CATEGORIES).profile.objective, { birthYear: 1966, estimatedMaxHrBpm: 181 });

    const tz = hDb();
    for (let o = -12; o <= 0; o++) tz.daily(o, RHR, o < -1 ? 60 : 75);
    recompute(tz.db, [pbDay(-1), pbDay()], PB_EPOCH);
    const hB = digest(tz.db, pbDay(), ["heart"]);
    tz.night(-1, 420, { primary_timezone: "America/Los_Angeles" });
    tz.night(0, 420, { primary_timezone: "Asia/Shanghai" });
    recompute(tz.db, [pbDay(-1), pbDay()], PB_EPOCH + 100);
    eq(digest(tz.db, pbDay(), ["heart"]), hB);

    const slp = hDb();
    for (let o = -7; o <= 0; o++) slp.night(o, 420, { primary_timezone: null, sleep_start_ms: stmp(o, -30), sleep_end_ms: stmp(o, 390) });
    const runSlp = (now: number) => {
      refO(slp.db, now, { asOfDate: pbDay() });
      recompute(slp.db, [pbDay()], now);
      return digest(slp.db, pbDay(), ["sleep"]);
    };
    const bSlp = runSlp(PB_EPOCH);
    is(bSlp.today.sleep?.midpointLocalTime, "03:00");
    for (let o = -7; o <= 0; o++) slp.daily(o, RHR, 60, { timezone: "Asia/Shanghai" });
    eq(runSlp(PB_EPOCH + 100), bSlp);
  });
});

describe("Training taxonomy, workout fusion, and training store CRUD", () => {

  const mkCtx = () => {
    const { db, ins } = hDb();
    const wk = (id: string, a: number, b: number, o: { act?: string; src?: string; meta?: Record<string, unknown>; hr?: number } = {}) =>
      ins("health_workouts", {
        hk_uuid: id, local_date: dAt(a), activity_type: o.act ?? "traditional_strength_training",
        start_ms: tAt(a), end_ms: tAt(b), duration_sec: (b - a) * 60, timezone: "UTC",
        content_fingerprint: id, source_device_id: "watch", source_origin: "healthkit",
        source_name: o.src ?? "Apple Watch", metadata_json: o.meta ? JSON.stringify(o.meta) : null,
        avg_hr_bpm: o.hr ?? null, max_hr_bpm: 170, active_energy_kcal: 300,
      });
    return {
      db, wk, cur: (id: string) => getTrainingSessionById(db, id)!,
      up: (s: Parameters<typeof upS>[1], o?: Parameters<typeof upS>[2]) => upS(db, s, o),
      upd: (id: string, p: Parameters<typeof updS>[2]) => updS(db, id, p),
      del: (id: string, o?: Parameters<typeof delS>[2]) => delS(db, id, o),
      fm: (r: Parameters<typeof fMan>[1], now?: number) => fMan(db, r, now),
    };
  };
  const log = (id: string, ch: Partial<P.HealthTrainingSessionInput> = {}): P.HealthTrainingSessionInput =>
    ({ ...WS, id, startMs: tAt(0), endMs: tAt(60), ...ch });
  const setEx = (rawName: string, weightKg = 100, reps = 5): P.HealthTrainingExerciseInput =>
    ({ rawName, sets: [{ weightKg, reps }] });

  it("validates contracts, taxonomy, e1RM, IoU, fusion, manual audit, mirror dedup, neutral receipts, and Xunji redaction", () => {
    for (const x of [{ localDate: "2026-02-30" }, { source: "unknown" }, { rpe: 11 }, { startMs: 10, endMs: 9 }]) {
      is(P.HealthTrainingLogCreateSchema.safeParse({ ...WS, ...x }).success, false);
    }
    eq([
      P.HealthWorkoutFusionRequestSchema.safeParse({ sessionId: "s", workoutHkUuid: "w", action: "link", role: "automatic" }).success,
      P.TrainingExtractRequestSchema.safeParse({ images: [{ data: "a", mimeType: "image/gif" }] }).success,
      P.XunjiSyncStatusSchema.safeParse({
        source: "xunji", configured: false, enabled: false, authStatus: "unconfigured",
        consecutiveAuthFails: 0, backfillInProgress: false, schemaDriftCount: 0, schemaDriftKeys: [], apiKey: "sec",
      }).success,
    ], [false, false, false]);

    for (const [slug, cat] of [
      ["traditional_strength_training", "strength"], ["running", "cardio"], ["cross_training", "hiit"],
      ["yoga", "mobility"], ["badminton", "sport"], ["unrecognized", "other"],
    ] as const) {
      const xml = `HKWorkoutActivityType${slug.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("")}`;
      eq([TX.classifyWorkoutActivityCategory(slug), TX.classifyWorkoutActivityCategory(xml)], [cat, cat]);
    }
    eq([
      TX.isActivityCompatibleForFusion("strength", "cross_training"),
      TX.isActivityCompatibleForFusion("strength", "running"),
      TX.isSupportWorkoutForSession("strength", "running"),
    ], [true, false, true]);
    for (const [cn, en] of [["杠铃卧推", "Barbell Bench Press"], ["杠铃深蹲", "Back Squat"], ["传统硬拉", "Deadlift"], ["军事推举", "OHP"]]) {
      is(TX.normalizeExerciseName(cn!).canonicalName, TX.normalizeExerciseName(en!).canonicalName);
    }
    mo(TX.normalizeExerciseName("单臂哑铃胸部练习"), { muscleGroup: "chest", equipment: "dumbbell", laterality: "unilateral" });
    eq([TX.matchesThirdPartySourceName("xunji", "训记"), TX.matchesThirdPartySourceName("xunji", "Apple Watch")], [true, false]);
    closeTo(TX.resolveWeightKg(undefined, 100, "lb")!, 45.359237, 9);
    const set = { completed: true, setType: "working", weightKg: 95, reps: 1 } as const;
    eq([TX.computeEpleyE1rmKg(set), TX.computeEpleyE1rmKg({ ...set, reps: 5, setType: "amrap" })],
      [95, Math.round(95 * (1 + 5 / 30) * 100) / 100]);
    for (const bad of [{ completed: false }, { setType: "warmup" }, { setType: "dropset" }, { reps: 16 }] as const) {
      is(TX.computeEpleyE1rmKg({ ...set, ...bad }), null);
    }
    eq([TX.isHardSet({ completed: true, setType: "dropset" }), TX.isHardSet({ completed: true, setType: "warmup" })], [true, false]);
    const mi = [{ startMs: 30, endMs: 50 }, { startMs: -10, endMs: 20 }, { startMs: 10, endMs: 25 }];
    eq([computeSymmetricIoU(0, 70, 0, 10), computeMultiIntervalIoU(0, 60, mi), computeDurationSimilarity(80, 100)],
      [expect.closeTo(1 / 7, 9), expect.closeTo(45 / 70, 9), 0.8]);

    const a1 = mkCtx();
    a1.wk("short", 10, 90);
    a1.wk("eq-d", 12, 112);
    mo(a1.up(log("s1", { endMs: tAt(100) })).session, { fusedWorkoutHkUuid: "eq-d", fusionMethod: "exact_overlap" });
    a1.wk("z-w", 300, 360);
    a1.wk("a-w", 300, 360);
    is(a1.up(log("s2", { startMs: tAt(300), endMs: tAt(360) })).session.fusedWorkoutHkUuid, "a-w");
    a1.wk("warm", 500, 510, { act: "running" });
    a1.wk("lift", 510, 565, { hr: 135 });
    const s3 = a1.up(log("s3", { startMs: tAt(500), endMs: tAt(570), exercises: [setEx("卧推")] })).session;
    mo(P.HealthTrainingSessionSchema.parse(s3).workoutLinks, [
      { workoutHkUuid: "lift", role: "primary", avgHrBpm: 135 },
      { workoutHkUuid: "warm", role: "secondary", fusionMethod: "multi_segment_union" },
    ]);
    eq(getTrainingSessionsForWorkout(a1.db, "warm"), [s3]);
    a1.wk("aft", 1440, 1480);
    is(a1.up(log("cm", { startMs: tAt(1410), endMs: tAt(1480) })).session.fusedWorkoutHkUuid, "aft");
    a1.upd("cm", { startMs: tAt(1400), endMs: tAt(1470) });
    is(a1.cur("cm").fusedWorkoutHkUuid, null);
    a1.wk("bef", 1405, 1438);
    fuseWorkoutWithTrainingSessions(a1.db, "bef");
    eq(a1.cur("cm").workoutLinks.map((l) => l.workoutHkUuid).sort(), ["aft", "bef"]);

    const a4 = mkCtx();
    a4.wk("chest", 480, 540, { meta: { title: "Morning Chest" } });
    is(a4.up(log("wm", { startMs: null, endMs: null, title: "Leg Day" })).session.fusedWorkoutHkUuid, null);
    a4.del("wm");
    mo(a4.up(log("weak", { startMs: null, endMs: null, exercises: [setEx("卧推")] })).session,
      { fusedWorkoutHkUuid: "chest", fusionMethod: "same_day_window" });
    mo(a4.up(log("timed", { startMs: tAt(480), endMs: tAt(540) })).session,
      { fusedWorkoutHkUuid: "chest", fusionMethod: "exact_overlap" });
    is(a4.cur("weak").fusedWorkoutHkUuid, null);

    const man = mkCtx();
    man.wk("w", 0, 60);
    man.up(log("own"));
    man.up(log("wait", { startMs: tAt(10), source: "hevy" }));
    const ul = { sessionId: "own", workoutHkUuid: "w", action: "unlink", idempotencyKey: "ul" } as const;
    is(man.fm(ul, 10).replayed, false);
    mo(man.cur("wait"), { fusedWorkoutHkUuid: "w", fusionMethod: "exact_overlap" });
    mo(man.cur("own"), { fusedWorkoutHkUuid: null, rawMeta: { _fusionAudit: { manualUnlinkedWorkouts: ["w"] } } });
    is(man.fm(ul, 20).replayed, true);
    thr(() => man.fm({ ...ul, action: "link" }), CONFL);
    man.upd("own", { rawMeta: null });
    fuseTrainingSessionWithWorkouts(man.db, "own");
    is(man.cur("own").fusedWorkoutHkUuid, null);
    man.wk("mp", 640, 650, { act: "running" });
    man.wk("ms", 820, 825, { act: "yoga" });
    man.fm({ sessionId: "own", workoutHkUuid: "mp", action: "link", role: "secondary", idempotencyKey: "lnk" });
    man.fm({ sessionId: "own", workoutHkUuid: "ms", action: "link", role: "secondary" });
    is(man.cur("own").fusedWorkoutHkUuid, "mp");
    man.fm({ sessionId: "own", workoutHkUuid: "mp", action: "unlink" });
    mo(man.cur("own"), { fusedWorkoutHkUuid: "ms", workoutLinks: [{ workoutHkUuid: "ms", role: "primary" }] });
    thr(() => man.fm({ sessionId: "missing", workoutHkUuid: "w", action: "link" }), oc({ status: 404 }));

    const mir = mkCtx();
    mir.wk("mir-wk", 0, 60, { src: "训记" });
    mir.wk("wt-wk", 2, 58, { hr: 142 });
    const rich = log("rich", {
      exercises: [{ rawName: "杠铃卧推", sets: [{ weightKg: 100, reps: 5 }, { weightKg: 90, reps: 5 }] }, setEx("深蹲", 50, 2)],
    });
    mir.up(log("dup", { source: "hevy", exercises: [setEx("Flat Bench Press", 200, 5)] }));
    mir.up(rich);
    mo(mir.cur("dup"), { fusionMethod: "mirror_dedup", canonicalSessionId: mir.cur("rich").canonicalSessionId });
    is(mir.cur("rich").fusedWorkoutHkUuid, "wt-wk");
    eq(P.HealthTrainingLogsResponseSchema.parse(queryTrainingLogs(mir.db, { days: 7 })).sessions.map((s) => s.id), ["rich"]);
    const all = queryTrainingLogs(mir.db, { days: 7, includeMirrorDedup: true });
    eq(
      [all.totalSessions, all.summary],
      [2, oc({ sessionCount: 1, totalHardSets: 3, totalVolumeKg: 1050, weeklyHardSetsByMuscle: { chest: 2, legs: 1 } })],
    );
    const del = mir.del("rich", { idempotencyKey: "dr" });
    mo(mir.cur("dup"), { fusedWorkoutHkUuid: "mir-wk", fusionMethod: "exact_overlap" });
    mo(mir.del("rich", { idempotencyKey: "dr" }), { replayed: true, receipt: del.receipt });

    const inp = {
      ...log("s", {
        startMs: tAt(400), endMs: tAt(460), externalId: "ext", notes: "PRIV_N",
        rawMeta: { a: "PRIV_M", b: 2 }, exercises: [setEx("Bench Press")],
      }),
      idempotencyKey: "c1",
    };
    const cr = mir.up(inp, { now: 100 });
    mo(mir.up({ ...inp, rawMeta: { b: 2, a: "PRIV_M" } }, { now: 150 }), { replayed: true, receipt: cr.receipt });
    thr(() => mir.upd("s", { idempotencyKey: "c1", notes: null }), CONFL);
    noMatch(mir.db.prepare("SELECT result_json FROM health_write_receipts").all(), /PRIV_|Bench Press/);

    const sa = mir.up(
      log("a", { startMs: tAt(600), endMs: tAt(660), exercises: [{ rawName: "Squat", sets: [{ id: "owned", weightKg: 50, reps: 5 }] }] }),
    ).session;
    const sb = mir.up(log("b", { startMs: tAt(700), endMs: tAt(760), exercises: [setEx("Bench Press")] })).session;
    thr(() => mir.upd("b", { exercises: [{ rawName: "OHP", sets: [{ id: "owned" }] }] }));
    eq([mir.cur("a"), mir.cur("b")], [sa, sb]);
    mir.del("s");
    thr(() => mir.up(inp), oc({ status: 404 }));

    mir.db.exec(
      "CREATE TEMP TRIGGER fail_r BEFORE INSERT ON health_write_receipts WHEN NEW.idempotency_key='bad' " +
      "BEGIN SELECT RAISE(ABORT,'fail'); END; BEGIN IMMEDIATE",
    );
    thr(() => mir.upd("b", { title: "chg", idempotencyKey: "bad" }));
    eq([mir.db.isTransaction, mir.cur("b")], [true, sb]);
    mir.db.exec("ROLLBACK");

    mo(toXunjiSyncStatus(null), { authStatus: "unconfigured", configured: false });
    const xSt = upsertTrainingSyncState(mir.db, "xunji", {
      enabled: true, vaultRef: "health:xunji", boundOrigin: "https://example.invalid",
      lastSyncedDate: MON, lastSyncAt: 100, config: { privateOption: "INT_CFG" },
    });
    const pub = toXunjiSyncStatus(xSt, { maskedKeyHint: "****abcd", backfillInProgress: true });
    mo(P.XunjiSyncStatusSchema.parse(pub), { authStatus: "ok", maskedKeyHint: "****abcd" });
    noMatch(pub, /health:xunji|INT_CFG|vaultRef/);
    const sec = `xjllm_${"a".repeat(24)}`;
    mir.db.prepare("UPDATE health_training_sync_state SET last_error=?, consecutive_auth_fails=3 WHERE source='xunji'").run(`Bearer ${sec}`);
    const diag = toXunjiSyncStatus(readTrainingSyncState(mir.db, "xunji"), { maskedKeyHint: sec });
    eq([diag.authStatus, JSON.stringify(diag).includes(sec)], ["reauth_required", false]);
    noMatch(toXunjiSyncStatus(upsertTrainingSyncState(mir.db, "xunji", { lastError: "apiKey=CANARY_VAL" })).lastError, "CANARY_VAL");
  });
});

const mkImg = (mimeType: ImgIn["mimeType"] = "image/png", bytes = 1) =>
  ({ data: Buffer.alloc(bytes, 1).toString("base64"), mimeType });
const mkEx = (sets: unknown[], rawName = "杠铃卧推") => ({ rawName, sets });
const wkJson = (session: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    confidence: 0.95, warnings: [],
    session: { title: "Push", localDate: EX_D, exercises: [mkEx([{ inputWeight: 135, inputUnit: "lbs", reps: 8 }])], ...session },
    ...fields,
  });
const exCtx = (p: Partial<ExtCtx> = {}): ExtCtx => ({ clearEpoch: 0, getCurrentClearEpoch: () => 0, verifyConsent: () => true, ...p });

function mkAmb(main: Partial<Model<Api>> | null = {}, bg?: Partial<Model<Api>>) {
  const model: Model<Api> = {
    id: "main", name: "Main", provider: "api-main", input: ["text", "image"], reasoning: false,
    api: "openai-completions", baseUrl: "https://model.example/v1", maxTokens: 8192, contextWindow: 32768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...main,
  };
  const sec: Model<Api> = { ...model, id: "bg", provider: "api-bg", ...bg };
  const models = createModels();
  vi.spyOn(models, "getModel").mockImplementation((p, id) =>
    bg && p === sec.provider && id === sec.id ? sec : main && p === model.provider && id === model.id ? model : undefined);
  const checkAuth = vi.spyOn(models, "checkAuth").mockResolvedValue({ type: "api_key" });
  const complete = spyAmbientCompletion(models).mockResolvedValue(fauxAssistantMessage("ok"));
  const pCfg = vi.fn<AmbientModelServiceHost["persistedConfig"]>().mockResolvedValue(
    { mode: "kulo-provider", modelId: bg ? sec.id : model.id, providerId: bg ? sec.provider : model.provider, revision: 1 },
  );
  const svc = new AmbientModelService({
    stateDir: "/nonexistent/kulo-u", models, persistedConfig: pCfg,
    defaultModel: () => ({ provider: model.provider, modelId: model.id }),
    saveConfig: async () => {}, redact: (t) => t.replaceAll("[private]", "[redacted]"),
  });
  const runM = (i: Partial<MmIn>) => svc.completeZeroToolMultimodalJson({ ...PRM, ...i });
  return { svc, complete, model, pCfg, checkAuth, runM };
}

function mkExt(opts: Partial<ExtOpts> = {}) {
  const complete = vi.fn<ExtOpts["completeMultimodalJson"]>().mockResolvedValue(wkJson());
  return { mgr: new HealthTrainingExtractManager({ completeMultimodalJson: complete, defaultTimezone: "UTC", ...opts }), complete };
}

describe("Ambient multimodal completions, async extraction, and deterministic CSV/JSON import", () => {

  it("enforces multimodal envelopes, async extraction limits/warnings/TTL, and CSV/JSON import parsing", async () => {
    const { svc, complete, model, pCfg, runM } = mkAmb({ baseUrl: "http://127.0.0.1:8181/v1" });
    for (const [inp, code, status] of [
      [{ userText: " \t" }, "invalid_multimodal_input", 400],
      [{ images: Array(6).fill(mkImg()) }, "multimodal_image_limit_exceeded", 413],
      [{ images: [{ ...mkImg(), mimeType: "image/gif" as never }] }, "invalid_multimodal_mime", 400],
      [{ images: [{ ...mkImg(), data: "data:image/png;base64,YQ==" }] }, "invalid_multimodal_image", 400],
      [{ images: [mkImg("image/webp", 4 * 1024 ** 2 + 1)] }, "multimodal_image_too_large", 413],
    ] as const) await rej(runM(inp), { code, status });
    eq([complete.mock.calls.length, pCfg.mock.calls.length], [0, 0]);

    const imgs = (["image/jpeg", "image/png", "image/webp"] as const).map((m, i) => mkImg(m, i + 1));
    complete
      .mockResolvedValueOnce(fauxAssistantMessage([fauxThinking("hidden"), fauxText("[private]"), fauxText("sec")]))
      .mockResolvedValueOnce(fauxAssistantMessage(fauxToolCall("bad", {}), { stopReason: "stop" }))
      .mockResolvedValueOnce(fauxAssistantMessage("cut", { stopReason: "length" }))
      .mockResolvedValueOnce(fauxAssistantMessage("[private]"));
    const raw = imgs.map((im) => ({ ...im, data: ` \t${im.data.slice(0, 2)}\r\n${im.data.slice(2)}` }));
    is(await runM({ images: raw, userText: " read [private] " }), "[redacted]\nsec");
    expect(complete).toHaveBeenCalledWith(model, {
      systemPrompt: PRM.systemPrompt,
      messages: [{
        role: "user", timestamp: expect.any(Number),
        content: [{ type: "text", text: " read [redacted] " }, ...imgs.map((im) => ({ type: "image", ...im }))],
      }],
    }, oc({ disableNativeTools: true, cacheRetention: "none", maxTokens: 4096 }));
    await rej(runM({ userText: "x" }), { code: "assistant_multimodal_invalid_response" });
    await rej(runM({ userText: "x" }), { code: "assistant_multimodal_invalid_response" });
    is(await svc.completeZeroToolVisionJson({ ...PRM, userText: "cam [private]", imageBase64: "c2V0", mimeType: "image/jpeg" }), "[redacted]");
    await svc.close();
    await rThr(svc.completeZeroToolVisionJson({ ...PRM, userText: "x", imageBase64: "c2V0", mimeType: "image/jpeg" }), "ambient_model_closed");

    for (const [m, bg, code] of [
      [{ input: ["text"] }, undefined, "assistant_vision_model_unavailable"],
      [null, undefined, "assistant_model_unavailable"],
      [{}, { input: ["text"], baseUrl: "http://127.0.0.1:8181/v1" }, "assistant_vision_model_unavailable"],
    ] as const) await rej(mkAmb(m as never, bg as never).runM({ images: [mkImg()], allowCloudFallback: false }), { code });
    is(await mkAmb({ baseUrl: "http://127.0.0.1:8181/v1" }).runM({ images: [mkImg()], allowCloudFallback: false }), "ok");

    const ab = mkAmb({}, { input: ["text"], baseUrl: "http://127.0.0.1:8181/v1" });
    const [ent, rel] = [createDeferred<void>(), createDeferred<void>()];
    ab.checkAuth.mockImplementationOnce(async () => {
      ent.resolve();
      await rel.promise;
      return { type: "api_key" };
    });
    const ac = new AbortController();
    const pAb = ab.runM({ images: [mkImg()], signal: ac.signal });
    await ent.promise;
    ac.abort(new Error("aborted"));
    rel.resolve();
    await rThr(pAb, "aborted");
    expect(ab.complete).not.toHaveBeenCalled();

    eq(
      [
        TRAINING_EXTRACT_ALLOWED_MIMES.length, TRAINING_EXTRACT_MAX_IMAGES,
        TRAINING_EXTRACT_MAX_IMAGE_BYTES, TRAINING_EXTRACT_MAX_TOTAL_IMAGE_BYTES,
      ],
      [3, 5, 4 * 1024 ** 2, 12 * 1024 ** 2],
    );
    is(stripMarkdownJsonFences(`${FENCE}\n{}\n${FENCE}`), "{}");
    const ex1 = mkExt();
    for (const [inp, cx, status, code] of [
      [{ images: [{ ...mkImg(), data: "bad" }] }, exCtx({ verifyConsent: () => false }), 403, "health_ai_access_disabled"],
      [{ images: [{ ...mkImg(), data: "bad" }] }, exCtx({ canSendToModel: () => false }), 429, "health_extract_model_disallowed"],
      [{ images: Array(5).fill(mkImg()), assetIds: ["a"] }, exCtx(), 413, "training_extract_too_many_images"],
      [{ images: Array(4).fill(mkImg("image/jpeg", 3.5 * 1024 ** 2)) }, exCtx(), 413, "training_extract_payload_too_large"],
      [{ assetIds: ["x"] }, exCtx(), 400, "extract_asset_resolver_unavailable"],
    ] as const) await rej(ex1.mgr.startExtractJob(inp as never, cx), { status, code });
    const aEx = mkExt({ resolveAsset: vi.fn(async () => mkImg("image/webp", 4 * 1024 ** 2)) });
    const oA = await aEx.mgr.startExtractJob({ images: Array(3).fill(mkImg("image/webp", 4 * 1024 ** 2)), assetIds: ["x"] }, exCtx());
    mo(await aEx.mgr.waitForJob(oA.jobId), { status: "failed", error: sc("training_extract_payload_too_large") });

    const sets = [
      { setIndex: 8, inputWeight: 1000, inputUnit: "磅", weightKg: 30, reps: 101 },
      { setIndex: 8, inputWeight: 90, inputUnit: "公斤", reps: 5 },
    ];
    const norm = normCand(wkJson(
      { localDate: undefined, extra: 1, exercises: [mkEx(sets), mkEx(sets, "Bench Press")] },
      { requiresConfirmation: false, confidence: 1 },
    ), HINTS);
    eq([norm.session.localDate, norm.requiresConfirmation, "extra" in norm.session], [EX_D, true, false]);
    mo(norm.session.exercises[0]!.sets, [{ setIndex: 0, weightKg: rKg(1000), inputUnit: "lb" }, { setIndex: 1, weightKg: 90, inputUnit: "kg" }]);
    eq(norm.warnings, arrC([
      "Duplicate set indices detected and normalized; please review sets.",
      "Possible duplicate exercise/sets detected (check overlapping screenshots).",
    ]));
    is(normCand(wkJson({ title: "bypass confirmation" }), HINTS).confidence <= 0.7, true);
    ex1.complete.mockResolvedValueOnce("not json SECRET_OCR");
    const badS = await ex1.mgr.waitForJob((await ex1.mgr.startExtractJob({ text: "SECRET_OCR" }, exCtx())).jobId);
    mo(badS, { status: "failed", error: sc("extract_invalid_json") });
    noMatch(badS?.error, "SECRET_OCR");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 10;
    const [inv, resp] = [createDeferred<MmIn>(), createDeferred<string>()];
    const tm = mkExt({ now: () => now, jobTimeoutMs: 1000, jobTtlMs: 4000, maxRetainedJobs: 1 });
    tm.complete.mockImplementation(async (i) => {
      inv.resolve(i);
      return resp.promise;
    });
    const [tj, tj2] = await Promise.all([
      tm.mgr.startExtractJob({ text: "slow", idempotencyKey: "k" }, exCtx()),
      tm.mgr.startExtractJob({ text: "slow", idempotencyKey: "k" }, exCtx()),
    ]);
    is(tj.jobId, tj2.jobId);
    await rej(tm.mgr.startExtractJob({ text: "diff", idempotencyKey: "k" }, exCtx()), { status: 409, code: "idempotency_payload_mismatch" });
    const tR = await inv.promise;
    await vi.advanceTimersByTimeAsync(1001);
    eq([tR.signal?.aborted, (await tm.mgr.waitForJob(tj.jobId))?.status], [true, "failed"]);
    resp.resolve(wkJson());
    now += 4001;
    is(tm.mgr.getJob(tj.jobId), null);
    vi.useRealTimers();

    const imp = (content: string | Buffer, ex?: Partial<Parameters<typeof pImp>[0]>): ParseTrainingImportFileResult => {
      const r = pImp({ content, defaultTimezone: "UTC", ...ex });
      for (const s of r.sessions) is(P.HealthTrainingSessionInputSchema.safeParse(s.session).success, true);
      for (const e of r.errors) eq(P.TrainingFileImportErrorSchema.parse(e), e);
      return r;
    };
    const strong = [
      "Date,Workout Name,Duration,Exercise Name,Set Order,Weight,Reps,Distance,Seconds,Notes,Workout Notes,RPE",
      ...["W", "1", "F", "D", "Rest Timer"].map((o) => `2026-11-01 18:30:00,Push,1h 15m,杠铃卧推,${o},80,8,0,45,Pause,First,8`),
    ].join("\n");
    const sp = imp(strong);
    mo(sp, { detectedPreset: "strong_csv", source: "csv_import", totalRows: 5, errors: [] });
    eq(sp.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.setType), ["warmup", "working", "failure", "dropset"]);
    for (const [dur, sec] of [["1h 15m 30s", 4530], ["45m", 2700], ["1:15:00", 4500], ["45:30", 2730]] as const) {
      is(imp(`日期,动作,时长,秒数\n${EX_D},卧推,${dur},60`).sessions[0]!.session.durationSec, sec);
    }
    const hevy = [
      "title,start_time,end_time,description,exercise_title,superset_id,exercise_notes,set_index,set_type,weight_lbs,reps,distance_km,duration_seconds,rpe",
      'Push,"1 Nov 2026, 18:30","1 Nov 2026, 19:45",Notes,bench press,12,First,0,normal,135,5,1.25,30,8',
    ].join("\n");
    const hp = imp(hevy, { defaultTimezone: "Asia/Shanghai" });
    mo(hp, { detectedPreset: "hevy_csv", source: "hevy", errors: [] });
    mo(hp.sessions[0]!.session, { startMs: Date.UTC(2026, 10, 1, 10, 30), exercises: [{ supersetGroup: "12" }] });

    const cn = [
      "训练日期,训练标题,动作名称,组序号,重量(磅),次数,组时长,完成,动作备注,训练备注",
      '2026/11/01,"推日, A",杠铃卧推,1,135,8,30,1,"慢放, ""停""', '半秒",保持节奏',
    ].join("\n");
    const cp = imp(Buffer.from(`\uFEFF${cn.replaceAll("\n", "\r\n")}`, "utf8"), { filename: "训练.CSV" });
    is(cp.sessions[0]!.session.exercises![0]!.notes?.replace(/\r\n/g, "\n"), '慢放, "停"\n半秒');
    const semi = imp([
      'date;title;movement;weight;repetitions;rir;"ignored,,,,"',
      ...["135 lb", "80kg", "自重"].map((w) => `${EX_D};"Push; A";卧推;${w};5;2;`),
    ].join("\r"));
    eq(semi.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.inputUnit), ["lb", "kg", "bw"]);

    const jO = {
      local_date: EX_D, start_ms: Date.UTC(2026, 10, 1, 12), duration_sec: 3600, title: "Gym",
      movements: [{ exercise_title: "卧推", sets: [{ set_index: 0, input_weight: 135, input_unit: "lb", reps: 8, set_type: "warmup" }] }],
    };
    for (const k of ["array", "sessions", "workouts", "trains", "single"] as const) {
      is(imp(`\uFEFF ${JSON.stringify(k === "array" ? [jO] : k === "single" ? jO : { [k]: [jO] })}`).sessions.length, 1);
    }
    const multi = imp(JSON.stringify([jO, jO, jO]));
    expect(multi.sessions[0]!.externalId).toMatch(/^imp_[a-f0-9]{32}$/);
    eq([multi.sessions[1]!.externalId, multi.sessions[2]!.externalId, detExtId({ ...multi.sessions[0]!.session, title: "  GYM  " })],
      [`${multi.sessions[0]!.externalId}#2`, `${multi.sessions[0]!.externalId}#3`, multi.sessions[0]!.externalId]);

    const er = imp([
      "Date,Exercise,Weight,Reps,RPE,Notes", `${EX_D},卧推,80,8,8,ok`,
      "bad-date,卧推,70,5,8,", `${EX_D},卧推,-70,5,8,`, `${EX_D},卧推,80,7,8,"unfinished`,
    ].join("\r\n"));
    expect(er.errors).toContainEqual(oc({ row: 5, code: "csv_unterminated_quote" }));
    eq(er.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.reps), [8]);

    const jM = imp(JSON.stringify([
      { localDate: "2026-02-30", exercises: [mkEx([{ reps: 1 }])] },
      { localDate: EX_D, exercises: [mkEx([{ reps: 8, weightKg: 50 }, { reps: -1 }, { reps: 7 }])] },
    ]), { format: "json" });
    eq([jM.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.reps), jM.errors.map((e) => e.row)], [[8, 7], [1, 2]]);

    const sDb = newMemDb();
    const f1 = imp(cn).sessions[0]!;
    const f2 = imp(`\uFEFF${cn.replaceAll("\n", "\r\n").replaceAll("保持节奏", "Reviewed")}`).sessions[0]!;
    is(f2.externalId, f1.externalId);
    const [u1, u2] = [upS(sDb, f1.session, { autoFuse: false, now: 100 }), upS(sDb, f2.session, { autoFuse: false, now: 200 })];
    eq(
      [u1.created, u2.created, u2.session.id === u1.session.id, u2.session.notes, MAX_IMP_B, MAX_IMP_R],
      [true, false, true, "Reviewed", 10 * 1024 * 1024, 50_000],
    );
    thr(() => pImp({ content: "中".repeat(Math.floor(MAX_IMP_B / 3) + 1) }), oc({ status: 413, code: "training_import_file_too_large" }));
    thr(
      () => pImp({ content: `date,exercise\n${`${EX_D},x\n`.repeat(MAX_IMP_R + 1)}` }),
      oc({ status: 413, code: "training_import_row_limit_exceeded" }),
    );
  });
});
