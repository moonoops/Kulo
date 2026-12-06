import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModels, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall,
  type Api, type Model,
} from "@earendil-works/pi-ai";
import * as P from "@kulo/protocol";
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
import { initHealthSchemaV2 } from "../packages/hub/src/connectors/apple-health-schema.js";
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
import { registerCleanup } from "./helpers/temp-env.js";

const EPOCH = Date.UTC(2026, 0, 30);
const day = (o = 0) => new Date(EPOCH + o * 86_400_000).toISOString().slice(0, 10);
const stmp = (o: number, m = 0) => EPOCH + o * 86_400_000 + m * 60_000;
const EMPTY = { goals: [], injuries: [], customNotes: [], preferredActivities: [] };
const MON = "2026-11-30";
const MID = Date.parse(`${MON}T00:00:00Z`);
const tAt = (m: number) => MID + m * 60_000;
const dAt = (m: number) => new Date(tAt(m)).toISOString().slice(0, 10);
const WS = { source: "xunji", localDate: MON, timezone: "UTC" } as const;
const EX_D = "2026-11-01";
const HINTS = { timezone: "UTC", localDateHint: EX_D, sourceAppHint: "keep_share" as const };
const RHR = "resting_heart_rate_bpm" as const;
const HRV = "hrv_sdnn_ms" as const;
const TEMP = "sleeping_wrist_temp_c" as const;
const rKg = (lb: number) => Math.round(lb * TX.LB_TO_KG * 100) / 100;
const CONFL = expect.objectContaining({ status: 409, body: expect.objectContaining({ error: "idempotency_payload_mismatch" }) });
const PRM = { systemPrompt: "Return JSON." };
const FENCE = "`".repeat(3);
const rej = (p: Promise<unknown>, m: Record<string, unknown>) => expect(p).rejects.toMatchObject(m);

const patchP = (
  db: DatabaseSync, v: number,
  body: Omit<P.AppleHealthProfilePatchRequest, "expectedSubjectiveVersion"> = {},
  opts?: Parameters<typeof updateSubjectiveProfile>[2],
) => updateSubjectiveProfile(db, { expectedSubjectiveVersion: v, ...body }, opts);

const rollP = (
  db: DatabaseSync, targetVersion: number, v?: number,
  ex?: { idempotencyKey?: string }, opts?: Parameters<typeof rollbackSubjectiveProfile>[2],
) => rollbackSubjectiveProfile(db, { targetVersion, ...(v !== undefined ? { expectedSubjectiveVersion: v } : {}), ...ex }, opts);

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function newDb() {
  const db = new DatabaseSync(":memory:");
  initHealthSchemaV2(db);
  registerCleanup(() => db.close());
  return db;
}

function hDb() {
  const db = newDb();
  const ins = (t: string, row: Record<string, SQLInputValue>) => {
    const c = Object.keys(row);
    db.prepare(`INSERT INTO ${t}(${c.join(",")}) VALUES (${c.map(() => "?").join(",")})`).run(...Object.values(row));
  };
  const daily = (o: number, metric: P.AppleHealthDailyMetricKeyV2, v: number, ex: Record<string, SQLInputValue> = {}) => {
    const d = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
    ins("health_daily_metrics", {
      local_date: day(o), metric, category: d.category, unit: d.unit,
      [d.isCumulative ? "sum_value" : "avg_value"]: v, sample_count: 1,
      source_device_id: "phone", priority_kind: "watch", source_kind: "iphone",
      timezone: "UTC", source_origin: "live", computed_at: EPOCH, updated_at: EPOCH, ...ex,
    });
  };
  const body = (id: string, metric: P.AppleHealthBodyMetricV2, value: number, m = 0) =>
    ins("health_body_samples", {
      hk_uuid: id, local_date: day(), metric, value, unit: P.APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[metric].unit,
      measured_at_ms: stmp(0, m), timezone: "UTC", content_fingerprint: id, source_device_id: "phone", source_origin: "live",
    });
  const seg = (id: string, o: number, a: number, b: number, stage = "asleep_core", tz = "UTC") =>
    ins("health_sleep_segments", {
      hk_uuid: id, local_wake_date: day(o), start_ms: stmp(o, a), end_ms: stmp(o, b),
      stage, timezone: tz, source_device_id: "watch", source_origin: "live",
    });
  const night = (o: number, dur: number, ex: Record<string, SQLInputValue> = {}) =>
    ins("health_sleep_nights", {
      local_wake_date: day(o), sleep_start_ms: stmp(o, -dur / 2), sleep_end_ms: stmp(o, dur / 2),
      time_in_bed_sec: dur * 60, total_asleep_sec: dur * 60, deep_sec: 1800, rem_sec: 3600,
      core_sec: (dur - 90) * 60, unspecified_asleep_sec: 0, awake_sec: 0, efficiency_pct: 96, primary_timezone: "UTC", ...ex,
    });
  const wk = (id: string, o: number, dur = 3600, ex: Record<string, SQLInputValue> = {}) =>
    ins("health_workouts", {
      hk_uuid: id, local_date: day(o), activity_type: "running", start_ms: stmp(o, 600),
      end_ms: stmp(o, 600) + dur * 1000, duration_sec: dur, avg_hr_bpm: 150, max_hr_bpm: 176,
      timezone: "UTC", source_device_id: "watch", source_origin: "live", content_fingerprint: id, ...ex,
    });
  const hr = (id: string, o: number, s: number, bpm: number) =>
    ins("health_workout_hr_samples", { workout_hk_uuid: id, local_date: day(o), offset_sec: s, hr_bpm: bpm });
  const tr = (id: string, o: number, ex: Record<string, SQLInputValue> = {}) =>
    ins("health_training_sessions", { id, canonical_session_id: id, source: "manual", local_date: day(o), timezone: "UTC", created_at: EPOCH, updated_at: EPOCH, ...ex });
  const exR = (id: string, sid: string, raw: string, name: string | null, muscle: string | null) =>
    ins("health_training_exercises", { id, session_id: sid, order_index: 0, raw_name: raw, canonical_name: name, muscle_group: muscle });
  const setR = (eid: string, idx: number, extra: Record<string, SQLInputValue> = {}) =>
    ins("health_training_sets", { id: `${eid}-${idx}`, exercise_id: eid, set_index: idx, ...extra });
  const base = (o: number, metric: P.AppleHealthBaselineMetric, v: number | null, m: number | null, z: number | null, valid = 15, gr = false) =>
    ins("health_baselines", { local_date: day(o), metric, value_today: v, mean_30d: m, z_score_30d: z, valid_days_30d: valid, tz_grace_active: Number(gr), computed_at: EPOCH });
  const ent = (m: P.AppleHealthBaselineMetric, o = 0) => BL.queryHealthBaselines(db, { asOfDate: day(o), metrics: [m] }).entries[0]!;
  return { db, ins, daily, body, seg, night, wk, hr, tr, exR, setR, base, ent };
}

function pErr(work: () => unknown, status: number, error: string) {
  try {
    work();
  } catch (e) {
    expect(e).toBeInstanceOf(AppleHealthProfileError);
    const f = e as AppleHealthProfileError;
    expect([f.status, f.body]).toEqual([status, expect.objectContaining({ error })]);
    return f.body;
  }
  throw new Error(`Expected ${error}`);
}

const goal = (id: string): P.ProfileGoalItem => ({ id, category: "endurance", summary: "GOAL_CANARY", status: "active", updatedAt: 10 });
const inj = (id: string): P.ProfileInjuryItem => ({ id, bodyPart: "PART_CANARY", description: "INJ_CANARY", contraindications: ["CONTRA_CANARY"], status: "recovering", notedAt: day() });
const note = (id: string) => ({ id, text: "NOTE_CANARY", updatedAt: 10 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Health profile, baselines, recovery, and daily digest privacy", () => {
  it("handles subjective profile reads, CAS merges, neutral receipts, idempotency, savepoints, and 20-rev expiry", () => {
    const { db } = hDb();
    const def = { subjective: EMPTY, objective: { recomputedAt: 0 }, subjectiveVersion: 0, objectiveVersion: 0, updatedAt: 0, updatedBy: "system", revisions: [] };
    expect(readHealthProfile(db)).toEqual(def);
    const ro = newDb();
    ro.exec("DELETE FROM health_profile; PRAGMA query_only = ON");
    expect(P.AppleHealthProfileSchema.parse(readHealthProfile(ro))).toEqual(def);
    expect(readHealthProfile(ro, { includeRevisions: false })).not.toHaveProperty("revisions");

    const add = patchP(db, 0, {
      idempotencyKey: "add", goals: { add: [goal("a"), goal("b")] }, injuries: { add: [inj("a"), inj("b")] },
      customNotes: { add: [note("a"), note("b")] }, trainingSplit: "SPLIT_CANARY",
      preferredActivities: ["running"], sleepPreference: { targetBedtime: "23:00" }, dietNotes: "DIET_CANARY",
    }, { now: 11 });
    expect(add).toMatchObject({ replayed: false, receipt: { action: "profile_update", subjectiveVersion: 1, updatedBy: "owner_web" } });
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
    expect(P.AppleHealthProfileConflictSchema.parse(cf)).toEqual({ error: "profile_version_conflict", currentSubjectiveVersion: 2, profile: sib.profile });
    const mg = patchP(db, 2, req, { actor: "agent", now: 13 }).profile;
    expect(mg.subjective.goals[0]).toMatchObject({ id: "a", status: "paused", updatedAt: 13 });
    expect(mg.subjective.goals[1]).toEqual(sib.profile.subjective.goals[1]);
    const rem = patchP(db, 3, {
      goals: { removeIds: ["a", "c"] }, injuries: { removeIds: ["a", "c"] }, customNotes: { removeIds: ["a", "c"] },
      trainingSplit: null, preferredActivities: null, sleepPreference: null, dietNotes: null,
    }, { now: 14 }).profile;
    expect(rem.subjective.preferredActivities).toEqual([]);
    const rr = db.prepare("SELECT result_json FROM health_write_receipts").all();
    const rv = db.prepare("SELECT change_summary FROM health_profile_revisions").all();
    expect(JSON.stringify([rr, rv])).not.toMatch(/CANARY|sib|rev|running|23:00/);
    expect(rv.every((r) => String(r.change_summary).length <= 160)).toBe(true);

    const p = newDb();
    const w = { idempotencyKey: "u", sleepPreference: { targetDurationMin: 450, targetBedtime: "23:30" }, goals: { add: [goal("a")] } };
    const first = patchP(p, 0, w, { now: 11, actor: "agent" });
    pErr(() => patchP(p, 1, { goals: { add: [goal("a")] } }), 409, "duplicate_profile_item_id");
    pErr(() => patchP(p, 1, { goals: { removeIds: ["a"], update: [{ id: "a", patch: {} }] } }), 404, "profile_item_not_found");
    pErr(() => patchP(p, 1, { injuries: { add: [inj("x"), inj("x")] } }), 400, "invalid_profile_patch");
    pErr(() => patchP(p, 1, { goals: { update: [{ id: "a", patch: { id: "bad" } as never }] } }), 400, "invalid_profile_patch");
    pErr(() => rollbackSubjectiveProfile(p, {} as never), 400, "invalid_profile_rollback");

    const rol = rollP(p, 0, 1, { idempotencyKey: "r" }, { now: 12, actor: "owner_ios" });
    expect([rol.profile.subjective, rol.receipt]).toEqual([EMPTY, expect.objectContaining({ action: "profile_rollback", targetVersion: 0, changeSummary: "rolled_back_to_v0" })]);
    const cur = patchP(p, 2, { preferredActivities: ["walking"] }, { now: 13 }).profile;
    const rep = patchP(p, 0, { sleepPreference: { targetBedtime: "23:30", targetDurationMin: 450 }, goals: { add: [goal("a")] }, idempotencyKey: "u" }, { now: 90, actor: "agent" });
    expect(rep).toEqual({ replayed: true, profile: cur, receipt: first.receipt });
    pErr(() => patchP(p, 0, w, { actor: "system" }), 409, "idempotency_payload_mismatch");
    pErr(() => patchP(p, 0, { ...w, dietNotes: "D" }, { actor: "agent" }), 409, "idempotency_payload_mismatch");
    pErr(() => rollP(p, 1, undefined, { idempotencyKey: "u" }), 409, "idempotency_payload_mismatch");
    pErr(() => rollP(p, 1, 2), 409, "profile_version_conflict");

    p.exec("BEGIN IMMEDIATE; CREATE TRIGGER fail_r BEFORE INSERT ON health_write_receipts BEGIN SELECT RAISE(ABORT,'rf'); END");
    expect(() => patchP(p, 3, { trainingSplit: "x", idempotencyKey: "p1" })).toThrow(/rf/);
    expect(() => rollP(p, 1, 3, { idempotencyKey: "r1" })).toThrow(/rf/);
    expect([p.isTransaction, readHealthProfile(p).subjectiveVersion]).toEqual([true, 3]);
    p.exec("DROP TRIGGER fail_r; ROLLBACK");

    expect(MAX_PROFILE_REVISIONS).toBe(20);
    const rvDb = newDb();
    for (let i = 0; i < 20; i++) patchP(rvDb, i, { trainingSplit: String(i) }, { now: i });
    expect(rollP(rvDb, 0, 20, undefined, { now: 21 }).profile).toMatchObject({ subjectiveVersion: 21, subjective: EMPTY });
    expect(pErr(() => rollP(rvDb, 0), 404, "revision_expired")).toMatchObject({ oldestAvailableVersion: 2 });
    expect(pErr(() => rollP(rvDb, 23), 404, "revision_not_found")).toMatchObject({ currentSubjectiveVersion: 21 });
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
    expect(P.HealthProfileObjectiveSchema.parse(refO(h.db, EPOCH, { asOfDate: day() }).objective)).toEqual({
      birthYear: 1990, biologicalSex: "female", latestWeightKg: 72, latestHeightCm: 180, latestBodyFatPct: 17, latestBmi: 22.2,
      estimatedMaxHrBpm: 176, rhrBaseline30d: 60, hrvBaseline30d: 64, sleepMidpointBaseline30d: "00:00",
      weeklyCardioMinutesAvg4w: 15, weeklyHardSetsByMuscle4w: { shoulders: 0.75, back: 0.25 },
      keyLiftE1rmKg: { press: { value: 85, date: day(-1) }, Row: { value: 120, date: day(-1) } }, recomputedAt: EPOCH,
    });
    expect(refO(h.db, EPOCH + 100, { asOfDate: day() })).toMatchObject({ objectiveVersion: 1, updatedAt: EPOCH });
    h.body("bmi", "bmi", 24.5);
    expect(refO(h.db, EPOCH + 200, { asOfDate: day() })).toMatchObject({ objective: { latestBmi: 24.5 }, objectiveVersion: 2 });
    for (const t of ["body_samples", "characteristics", "daily_metrics", "sleep_segments", "sleep_nights", "workouts", "training_sessions"]) {
      h.db.exec(`DELETE FROM health_${t}`);
    }
    expect(refO(h.db, EPOCH + 300, { asOfDate: day() })).toMatchObject({ objective: { recomputedAt: EPOCH + 300 }, objectiveVersion: 3, subjective: init.subjective });

    expect([BL.shiftLocalDate("2024-03-01", -1), BL.shiftLocalDate("2025-12-31", 1)]).toEqual(["2024-02-29", "2026-01-01"]);
    expect(() => BL.shiftLocalDate("2025-02-29", 0)).toThrow();
    const tzOff = BL.getTimezoneOffsetMinutes;
    expect([tzOff("America/Los_Angeles", EPOCH), tzOff("America/Los_Angeles", Date.UTC(2026, 6, 1)), tzOff("Invalid/Timezone", EPOCH)]).toEqual([-480, -420, 0]);
    const maxHr = BL.computeEstimatedMaxHrBpm;
    expect([maxHr(Array<number>(199).fill(175).concat(245), 1990, 2026), maxHr([60], undefined, 2026), maxHr([260], 1966, 2026)]).toEqual([175, 100, 181]);
    expect(BL.computeCircularSleepStats([0, 720])).toEqual({ meanMin: null, circularSdMin: null, count: 2 });
    expect(BL.formatMinutesAsLocalTime(BL.computeCircularSleepStats([1410, 30]).meanMin!)).toBe("00:00");
    expect([BL.signedCircularDiffMinutes(30, 1410), BL.signedCircularDiffMinutes(1410, 30)]).toEqual([60, -60]);

    const run = { activityType: "running", durationSec: 600 };
    const pts = [145, 135, 125, 115, 100].map((hrBpm, i) => ({ offsetSec: (4 - i) * 120, hrBpm }));
    expect(BL.computeWorkoutCardioLoad(run, pts, 50, 150)).toBeCloseTo(30);
    expect(BL.computeWorkoutCardioLoad({ ...run, activityType: "traditional_strength_training" }, pts, 50, 150)).toBe(0);
    const acwr = BL.computeAcwrFromDailyLoads;
    const loads = new Map([[-21, 20], [-14, 20], [-7, 20], [0, 60]].map(([o, v]) => [day(o), v!]));
    const crd = { minCoverageDays: 14, minActiveDays28d: 4 };
    expect(acwr(loads, day(), crd)).toEqual({ acwr: 2, acute7d: 60 / 7, chronic28d: 120 / 28, activeDays28d: 4 });
    loads.delete(day(-14));
    expect(acwr(loads, day(), crd).acwr).toBeNull();
    const recL = new Map([[-3, 5], [-2, 20], [-1, 20], [0, 60]].map(([o, v]) => [day(o), v!]));
    expect(acwr(recL, day(), { ...crd, earliestObservedDate: day(-12) }).acwr).toBeNull();
    expect(acwr(recL, day(), { minCoverageDays: 14, minActiveWeeks28d: 2, earliestObservedDate: day(-28) }).acwr).toBeNull();

    const b = hDb();
    for (let o = -91; o <= 1; o++) b.daily(o, RHR, o < -90 || o >= 0 ? 90 : o < -30 ? 50 : o < -7 ? 64 : 60);
    for (let o = -10; o <= 0; o++) {
      b.daily(o, HRV, o === -2 ? 0 : o === -1 ? -8 : o === 0 ? 50 * Math.exp(0.24) : 50);
      b.daily(o, "respiratory_rate_rpm", o === 0 ? 14.6 : 14);
      b.daily(o, TEMP, o === 0 ? 36.36 : 36);
    }
    expect(recompute(b.db, [day(), day(-1), day()], EPOCH)).toEqual({ recomputedDates: [day(-1), day()], upsertedRows: 16, deletedDates: [] });
    expect(b.ent("rhr")).toMatchObject({ valueToday: 90, mean7d: 60, validDays30d: 30 });
    expect(b.ent("hrv_ln")).toMatchObject({ validDays30d: 8, sd30d: 0.12 });
    expect([b.ent("hrv_ln").zScore30d, b.ent("resp_rate").zScore30d, b.ent("wrist_temp").zScore30d].map((n) => Math.round(n!))).toEqual([2, 1, 2]);
    expect(() => recompute(b.db, ["2026-02-31"], EPOCH)).toThrow();
    b.db.exec(`BEGIN IMMEDIATE; CREATE TRIGGER fail_b BEFORE INSERT ON health_baselines WHEN NEW.local_date='${day()}' BEGIN SELECT RAISE(ABORT,'bf'); END`);
    expect(() => recompute(b.db, [day(-1), day()], EPOCH)).toThrow(/bf/);
    expect(b.db.isTransaction).toBe(true);
    b.db.exec("DROP TRIGGER fail_b; ROLLBACK");

    const tzDb = hDb();
    for (let o = -18; o <= 3; o++) {
      const tz = o < 0 ? "America/Los_Angeles" : "Asia/Shanghai";
      tzDb.night(o, 420, { primary_timezone: tz });
      tzDb.daily(o, RHR, o >= -1 ? 75 : 60, { timezone: tz });
    }
    recompute(tzDb.db, [-2, -1, 0, 1, 2, 3].map(day), EPOCH);
    for (const o of [0, 1, 2]) expect(assess(tzDb.db, day(o))).toMatchObject({ tzGraceActive: true, jetLagSuppressed: true, anomalies: [] });
    expect(assess(tzDb.db, day(3))).toMatchObject({ tzGraceActive: false, recoverySignal: "strained" });

    const nap = hDb();
    for (let o = -12; o <= -3; o++) nap.night(o, 420);
    for (let o = -2; o <= 0; o++) {
      nap.night(o, 240, { sleep_start_ms: stmp(o, 480), sleep_end_ms: stmp(o, 960) });
      nap.seg(`m-${o}`, o, 480, 600);
      nap.seg(`a-${o}`, o, 840, 960);
    }
    recompute(nap.db, [day(-2), day(-1), day()], EPOCH);
    expect(nap.ent("sleep_dur").valueToday).toBeNull();
    expect(BL.buildDailyHealthDigest(nap.db, day(), ["sleep"]).today.sleep).toMatchObject({ totalAsleepMin: 240, midpointLocalTime: null });

    const ac = hDb();
    for (const o of [-21, -14, -7, 0]) {
      ac.wk(`r-${o}`, o);
      if (o % 2 === 0) ac.hr(`r-${o}`, o, 0, 150);
    }
    recompute(ac.db, [day()], EPOCH);
    const origC = ac.ent("cardio_acwr").valueToday;
    expect(origC).toBeCloseTo(1);
    ac.tr("old", -14, { total_hard_sets: 2 });
    ac.tr("today", 0, { total_hard_sets: 70, rpe: 8 });
    ac.exR("sq", "today", "Squat", "squat", "legs");
    [{ rpe: 10 }, {}, { set_type: "warmup" }, { completed: 0 }].forEach((s, i) => ac.setR("sq", i, s));
    ac.tr("mir", 0, { total_hard_sets: 100, fusion_method: "mirror_dedup" });
    ac.wk("str", 0, 36_000, { activity_type: "functional_strength_training" });
    recompute(ac.db, [day()], EPOCH);
    expect(ac.ent("strength_acwr").valueToday).toBeCloseTo((4 * 18) / (15 + 18), 8);
    expect(ac.ent("cardio_acwr").valueToday).toBe(origC);

    for (const [m, v, mn, z, dir] of [
      ["rhr", 64, 60, 1.5, "high"], ["hrv_ln", 3.8, 4, -1.5, "low"],
      ["resp_rate", 17, 15, 1.8, "high"], ["wrist_temp", 36.5, 36, 1.8, "high"],
    ] as const) {
      ac.db.exec("DELETE FROM health_baselines");
      ac.base(-2, m, v, mn, z);
      expect(assess(ac.db, day(-2))).toMatchObject({ recoverySignal: "normal", anomalies: [] });
      ac.base(-1, m, v, mn, z, 7);
      expect(assess(ac.db, day(-1))).toMatchObject({ recoverySignal: "strained", anomalyStreakDays: 2, anomalies: [{ metric: m, direction: dir, streakDays: 2 }] });
      ac.base(0, m, v, mn, z, 6);
      expect(assess(ac.db, day())).toMatchObject({ recoverySignal: "insufficient_data", anomalies: [] });
    }
    ac.db.exec("DELETE FROM health_baselines");
    ac.base(0, "rhr", 64, 60, 2, 7, true);
    ac.base(-1, "rhr", 64, 60, 2);
    ac.base(0, "strength_acwr", 1.51, null, null, 0, true);
    expect(assess(ac.db, day())).toMatchObject({ recoverySignal: "strained", jetLagSuppressed: true, anomalies: [{ metric: "strength_acwr" }] });
    expect(assess(ac.db, day(), ["strength_acwr"]).recoverySignal).toBe("insufficient_data");
    ac.db.exec("DELETE FROM health_baselines");
    ac.base(-2, "rhr", 58, 60, -0.5);
    expect(assess(ac.db, day(-2)).recoverySignal).toBe("optimal");
    ac.base(-2, "wrist_temp", 36.3, 36, 1.2);
    expect(assess(ac.db, day(-2)).recoverySignal).toBe("normal");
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
      source_device_id: "phone", local_date: day(), move_mode: "active_energy",
      active_energy_kcal: 320, exercise_min: 36, stand_hours: 9, is_paused: 0, computed_at: EPOCH,
    });
    h.body("kg", "body_mass_kg", 64);
    h.body("bmi", "bmi", 22.1);
    h.wk("old", -7, 3600, { activity_type: "outside_canary" });
    h.wk("fut", 1, 3600, { activity_type: "future_canary" });
    for (let i = 0; i < 11; i++) h.wk(`r-${i}`, -(i % 7), 600 + i);
    patchP(h.db, 0, { goals: { add: [goal("a")] }, injuries: { add: [inj("r")] }, dietNotes: "DIET_CANARY", customNotes: { add: [note("p")] } }, { now: EPOCH });
    refO(h.db, EPOCH, { asOfDate: day() });
    recompute(h.db, [day()], EPOCH);
    const full = digest(h.db, day(), P.APPLE_HEALTH_ALL_CATEGORIES);
    expect(full.today).toMatchObject({
      activity: { steps: 5020, rings: { activeEnergyKcal: 320, standHours: 9 } },
      heart: { rhrBpm: 63, hrvMs: 45, vo2Max: 42 },
      vitals: { respRate: 15, spo2Pct: 98, spo2Avg7d: 96, wristTempDeltaC: 0.5, bloodGlucoseMgDl: 95 },
      sleep: { totalAsleepMin: 420, midpointLocalTime: "00:00" },
      body: { weightKg: 64, bmi: 22.1 },
      lifestyle: { daylightMin: 41, waterMl: 1200, stateOfMind: -0.25 },
    });
    expect(full.recentWorkouts).toHaveLength(10);
    expect(JSON.stringify(full)).not.toMatch(/DIET_CANARY|NOTE_CANARY|outside_canary|future_canary/);

    const p = hDb();
    for (let o = -8; o <= 0; o++) p.night(o, 420);
    p.daily(0, "steps", 3200);
    for (const o of [-21, -14, -7, -1, 0]) p.wk(`r-${o}`, o, 3600, { avg_hr_bpm: o < -1 ? 160 : 145, max_hr_bpm: 190 });
    p.hr("r-0", 0, 0, 245);
    p.hr("r-0", 0, 100, 245);
    patchP(p.db, 0, { sleepPreference: { targetBedtime: "23:00" } }, { now: EPOCH });
    const ref = (now = EPOCH) => {
      refO(p.db, now, { asOfDate: day() });
      recompute(p.db, [day(-2), day(-1), day()], now);
    };
    ref();
    const allow = ["activity", "sleep", "activity", "unknown"] as P.AppleHealthAllCategory[];
    const [bAllow, bEmpty, bWk] = [digest(p.db, day(), allow), digest(p.db, day(), []), digest(p.db, day(), ["workouts"])];
    expect(bWk.baselines.entries.find((r) => r.metric === "cardio_acwr")?.valueToday).toBeCloseTo(1.6);
    expect([bWk.recentWorkouts?.[0]?.avgHrBpm, bWk.recentWorkouts?.[0]?.maxHrBpm]).toEqual([undefined, undefined]);
    expect(digest(p.db, day(), ["heart"]).profile.objective.estimatedMaxHrBpm).toBe(210);

    for (let o = -12; o <= 0; o++) p.daily(o, RHR, 102);
    p.daily(0, "blood_glucose_mg_dl", 117);
    p.body("pv", "body_mass_kg", 74);
    p.ins("health_characteristics", { source_device_id: "w", birth_year: 1966, updated_at: EPOCH });
    patchP(p.db, 1, { goals: { add: [goal("pv")] }, injuries: { add: [inj("pv")] }, trainingSplit: "PRIV_SPLIT_CANARY", dietNotes: "DIET_CANARY", customNotes: { add: [note("pv")] } }, { now: EPOCH });
    ref(EPOCH + 100);
    expect([digest(p.db, day(), allow), digest(p.db, day(), []), digest(p.db, day(), ["workouts"])]).toEqual([bAllow, bEmpty, bWk]);
    expect(JSON.stringify(bAllow)).not.toMatch(/CANARY|rhr|hrv|wrist_temp|acwr|latestWeightKg/);
    expect(digest(p.db, day(), ["heart"]).profile.objective.estimatedMaxHrBpm).toBe(210);
    expect(digest(p.db, day(), P.APPLE_HEALTH_ALL_CATEGORIES).profile.objective).toMatchObject({ birthYear: 1966, estimatedMaxHrBpm: 181 });

    const tz = hDb();
    for (let o = -12; o <= 0; o++) tz.daily(o, RHR, o < -1 ? 60 : 75);
    recompute(tz.db, [day(-1), day()], EPOCH);
    const hB = digest(tz.db, day(), ["heart"]);
    tz.night(-1, 420, { primary_timezone: "America/Los_Angeles" });
    tz.night(0, 420, { primary_timezone: "Asia/Shanghai" });
    recompute(tz.db, [day(-1), day()], EPOCH + 100);
    expect(digest(tz.db, day(), ["heart"])).toEqual(hB);

    const slp = hDb();
    for (let o = -7; o <= 0; o++) slp.night(o, 420, { primary_timezone: null, sleep_start_ms: stmp(o, -30), sleep_end_ms: stmp(o, 390) });
    const runSlp = (now: number) => {
      refO(slp.db, now, { asOfDate: day() });
      recompute(slp.db, [day()], now);
      return digest(slp.db, day(), ["sleep"]);
    };
    const bSlp = runSlp(EPOCH);
    expect(bSlp.today.sleep?.midpointLocalTime).toBe("03:00");
    for (let o = -7; o <= 0; o++) slp.daily(o, RHR, 60, { timezone: "Asia/Shanghai" });
    expect(runSlp(EPOCH + 100)).toEqual(bSlp);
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
      expect(P.HealthTrainingLogCreateSchema.safeParse({ ...WS, ...x }).success).toBe(false);
    }
    expect([
      P.HealthWorkoutFusionRequestSchema.safeParse({ sessionId: "s", workoutHkUuid: "w", action: "link", role: "automatic" }).success,
      P.TrainingExtractRequestSchema.safeParse({ images: [{ data: "a", mimeType: "image/gif" }] }).success,
      P.XunjiSyncStatusSchema.safeParse({
        source: "xunji", configured: false, enabled: false, authStatus: "unconfigured",
        consecutiveAuthFails: 0, backfillInProgress: false, schemaDriftCount: 0, schemaDriftKeys: [], apiKey: "sec",
      }).success,
    ]).toEqual([false, false, false]);

    for (const [slug, cat] of [
      ["traditional_strength_training", "strength"], ["running", "cardio"], ["cross_training", "hiit"],
      ["yoga", "mobility"], ["badminton", "sport"], ["unrecognized", "other"],
    ] as const) {
      const xml = `HKWorkoutActivityType${slug.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("")}`;
      expect([TX.classifyWorkoutActivityCategory(slug), TX.classifyWorkoutActivityCategory(xml)]).toEqual([cat, cat]);
    }
    expect([
      TX.isActivityCompatibleForFusion("strength", "cross_training"),
      TX.isActivityCompatibleForFusion("strength", "running"),
      TX.isSupportWorkoutForSession("strength", "running"),
    ]).toEqual([true, false, true]);
    for (const [cn, en] of [["杠铃卧推", "Barbell Bench Press"], ["杠铃深蹲", "Back Squat"], ["传统硬拉", "Deadlift"], ["军事推举", "OHP"]]) {
      expect(TX.normalizeExerciseName(cn!).canonicalName).toBe(TX.normalizeExerciseName(en!).canonicalName);
    }
    expect(TX.normalizeExerciseName("单臂哑铃胸部练习")).toMatchObject({ muscleGroup: "chest", equipment: "dumbbell", laterality: "unilateral" });
    expect([TX.matchesThirdPartySourceName("xunji", "训记"), TX.matchesThirdPartySourceName("xunji", "Apple Watch")]).toEqual([true, false]);
    expect(TX.resolveWeightKg(undefined, 100, "lb")).toBeCloseTo(45.359237, 9);
    const set = { completed: true, setType: "working", weightKg: 95, reps: 1 } as const;
    expect([TX.computeEpleyE1rmKg(set), TX.computeEpleyE1rmKg({ ...set, reps: 5, setType: "amrap" })])
      .toEqual([95, Math.round(95 * (1 + 5 / 30) * 100) / 100]);
    for (const bad of [{ completed: false }, { setType: "warmup" }, { setType: "dropset" }, { reps: 16 }] as const) {
      expect(TX.computeEpleyE1rmKg({ ...set, ...bad })).toBeNull();
    }
    expect([TX.isHardSet({ completed: true, setType: "dropset" }), TX.isHardSet({ completed: true, setType: "warmup" })]).toEqual([true, false]);
    const mi = [{ startMs: 30, endMs: 50 }, { startMs: -10, endMs: 20 }, { startMs: 10, endMs: 25 }];
    expect([computeSymmetricIoU(0, 70, 0, 10), computeMultiIntervalIoU(0, 60, mi), computeDurationSimilarity(80, 100)])
      .toEqual([expect.closeTo(1 / 7, 9), expect.closeTo(45 / 70, 9), 0.8]);

    const a1 = mkCtx();
    a1.wk("short", 10, 90);
    a1.wk("eq-d", 12, 112);
    expect(a1.up(log("s1", { endMs: tAt(100) })).session).toMatchObject({ fusedWorkoutHkUuid: "eq-d", fusionMethod: "exact_overlap" });
    a1.wk("z-w", 300, 360);
    a1.wk("a-w", 300, 360);
    expect(a1.up(log("s2", { startMs: tAt(300), endMs: tAt(360) })).session.fusedWorkoutHkUuid).toBe("a-w");
    a1.wk("warm", 500, 510, { act: "running" });
    a1.wk("lift", 510, 565, { hr: 135 });
    const s3 = a1.up(log("s3", { startMs: tAt(500), endMs: tAt(570), exercises: [setEx("卧推")] })).session;
    expect(P.HealthTrainingSessionSchema.parse(s3).workoutLinks).toMatchObject([
      { workoutHkUuid: "lift", role: "primary", avgHrBpm: 135 },
      { workoutHkUuid: "warm", role: "secondary", fusionMethod: "multi_segment_union" },
    ]);
    expect(getTrainingSessionsForWorkout(a1.db, "warm")).toEqual([s3]);
    a1.wk("aft", 1440, 1480);
    expect(a1.up(log("cm", { startMs: tAt(1410), endMs: tAt(1480) })).session.fusedWorkoutHkUuid).toBe("aft");
    a1.upd("cm", { startMs: tAt(1400), endMs: tAt(1470) });
    expect(a1.cur("cm").fusedWorkoutHkUuid).toBeNull();
    a1.wk("bef", 1405, 1438);
    fuseWorkoutWithTrainingSessions(a1.db, "bef");
    expect(a1.cur("cm").workoutLinks.map((l) => l.workoutHkUuid).sort()).toEqual(["aft", "bef"]);

    const a4 = mkCtx();
    a4.wk("chest", 480, 540, { meta: { title: "Morning Chest" } });
    expect(a4.up(log("wm", { startMs: null, endMs: null, title: "Leg Day" })).session.fusedWorkoutHkUuid).toBeNull();
    a4.del("wm");
    expect(a4.up(log("weak", { startMs: null, endMs: null, exercises: [setEx("卧推")] })).session)
      .toMatchObject({ fusedWorkoutHkUuid: "chest", fusionMethod: "same_day_window" });
    expect(a4.up(log("timed", { startMs: tAt(480), endMs: tAt(540) })).session)
      .toMatchObject({ fusedWorkoutHkUuid: "chest", fusionMethod: "exact_overlap" });
    expect(a4.cur("weak").fusedWorkoutHkUuid).toBeNull();

    const man = mkCtx();
    man.wk("w", 0, 60);
    man.up(log("own"));
    man.up(log("wait", { startMs: tAt(10), source: "hevy" }));
    const ul = { sessionId: "own", workoutHkUuid: "w", action: "unlink", idempotencyKey: "ul" } as const;
    expect(man.fm(ul, 10).replayed).toBe(false);
    expect(man.cur("wait")).toMatchObject({ fusedWorkoutHkUuid: "w", fusionMethod: "exact_overlap" });
    expect(man.cur("own")).toMatchObject({ fusedWorkoutHkUuid: null, rawMeta: { _fusionAudit: { manualUnlinkedWorkouts: ["w"] } } });
    expect(man.fm(ul, 20).replayed).toBe(true);
    expect(() => man.fm({ ...ul, action: "link" })).toThrow(CONFL);
    man.upd("own", { rawMeta: null });
    fuseTrainingSessionWithWorkouts(man.db, "own");
    expect(man.cur("own").fusedWorkoutHkUuid).toBeNull();
    man.wk("mp", 640, 650, { act: "running" });
    man.wk("ms", 820, 825, { act: "yoga" });
    man.fm({ sessionId: "own", workoutHkUuid: "mp", action: "link", role: "secondary", idempotencyKey: "lnk" });
    man.fm({ sessionId: "own", workoutHkUuid: "ms", action: "link", role: "secondary" });
    expect(man.cur("own").fusedWorkoutHkUuid).toBe("mp");
    man.fm({ sessionId: "own", workoutHkUuid: "mp", action: "unlink" });
    expect(man.cur("own")).toMatchObject({ fusedWorkoutHkUuid: "ms", workoutLinks: [{ workoutHkUuid: "ms", role: "primary" }] });
    expect(() => man.fm({ sessionId: "missing", workoutHkUuid: "w", action: "link" })).toThrow(expect.objectContaining({ status: 404 }));

    const mir = mkCtx();
    mir.wk("mir-wk", 0, 60, { src: "训记" });
    mir.wk("wt-wk", 2, 58, { hr: 142 });
    const rich = log("rich", { exercises: [{ rawName: "杠铃卧推", sets: [{ weightKg: 100, reps: 5 }, { weightKg: 90, reps: 5 }] }, setEx("深蹲", 50, 2)] });
    mir.up(log("dup", { source: "hevy", exercises: [setEx("Flat Bench Press", 200, 5)] }));
    mir.up(rich);
    expect(mir.cur("dup")).toMatchObject({ fusionMethod: "mirror_dedup", canonicalSessionId: mir.cur("rich").canonicalSessionId });
    expect(mir.cur("rich").fusedWorkoutHkUuid).toBe("wt-wk");
    expect(P.HealthTrainingLogsResponseSchema.parse(queryTrainingLogs(mir.db, { days: 7 })).sessions.map((s) => s.id)).toEqual(["rich"]);
    const all = queryTrainingLogs(mir.db, { days: 7, includeMirrorDedup: true });
    expect([all.totalSessions, all.summary])
      .toEqual([2, expect.objectContaining({ sessionCount: 1, totalHardSets: 3, totalVolumeKg: 1050, weeklyHardSetsByMuscle: { chest: 2, legs: 1 } })]);
    const del = mir.del("rich", { idempotencyKey: "dr" });
    expect(mir.cur("dup")).toMatchObject({ fusedWorkoutHkUuid: "mir-wk", fusionMethod: "exact_overlap" });
    expect(mir.del("rich", { idempotencyKey: "dr" })).toMatchObject({ replayed: true, receipt: del.receipt });

    const inp = { ...log("s", { startMs: tAt(400), endMs: tAt(460), externalId: "ext", notes: "PRIV_N", rawMeta: { a: "PRIV_M", b: 2 }, exercises: [setEx("Bench Press")] }), idempotencyKey: "c1" };
    const cr = mir.up(inp, { now: 100 });
    expect(mir.up({ ...inp, rawMeta: { b: 2, a: "PRIV_M" } }, { now: 150 })).toMatchObject({ replayed: true, receipt: cr.receipt });
    expect(() => mir.upd("s", { idempotencyKey: "c1", notes: null })).toThrow(CONFL);
    expect(JSON.stringify(mir.db.prepare("SELECT result_json FROM health_write_receipts").all())).not.toMatch(/PRIV_|Bench Press/);

    const sa = mir.up(log("a", { startMs: tAt(600), endMs: tAt(660), exercises: [{ rawName: "Squat", sets: [{ id: "owned", weightKg: 50, reps: 5 }] }] })).session;
    const sb = mir.up(log("b", { startMs: tAt(700), endMs: tAt(760), exercises: [setEx("Bench Press")] })).session;
    expect(() => mir.upd("b", { exercises: [{ rawName: "OHP", sets: [{ id: "owned" }] }] })).toThrow();
    expect([mir.cur("a"), mir.cur("b")]).toEqual([sa, sb]);
    mir.del("s");
    expect(() => mir.up(inp)).toThrow(expect.objectContaining({ status: 404 }));

    mir.db.exec("CREATE TEMP TRIGGER fail_r BEFORE INSERT ON health_write_receipts WHEN NEW.idempotency_key='bad' BEGIN SELECT RAISE(ABORT,'fail'); END; BEGIN IMMEDIATE");
    expect(() => mir.upd("b", { title: "chg", idempotencyKey: "bad" })).toThrow();
    expect([mir.db.isTransaction, mir.cur("b")]).toEqual([true, sb]);
    mir.db.exec("ROLLBACK");

    expect(toXunjiSyncStatus(null)).toMatchObject({ authStatus: "unconfigured", configured: false });
    const xSt = upsertTrainingSyncState(mir.db, "xunji", {
      enabled: true, vaultRef: "health:xunji", boundOrigin: "https://example.invalid",
      lastSyncedDate: MON, lastSyncAt: 100, config: { privateOption: "INT_CFG" },
    });
    const pub = toXunjiSyncStatus(xSt, { maskedKeyHint: "****abcd", backfillInProgress: true });
    expect(P.XunjiSyncStatusSchema.parse(pub)).toMatchObject({ authStatus: "ok", maskedKeyHint: "****abcd" });
    expect(JSON.stringify(pub)).not.toMatch(/health:xunji|INT_CFG|vaultRef/);
    const sec = `xjllm_${"a".repeat(24)}`;
    mir.db.prepare("UPDATE health_training_sync_state SET last_error=?, consecutive_auth_fails=3 WHERE source='xunji'").run(`Bearer ${sec}`);
    const diag = toXunjiSyncStatus(readTrainingSyncState(mir.db, "xunji"), { maskedKeyHint: sec });
    expect([diag.authStatus, JSON.stringify(diag).includes(sec)]).toEqual(["reauth_required", false]);
    expect(toXunjiSyncStatus(upsertTrainingSyncState(mir.db, "xunji", { lastError: "apiKey=CANARY_VAL" })).lastError).not.toContain("CANARY_VAL");
  });
});

const mkImg = (mimeType: ImgIn["mimeType"] = "image/png", bytes = 1) =>
  ({ data: Buffer.alloc(bytes, 1).toString("base64"), mimeType });
const mkEx = (sets: unknown[], rawName = "杠铃卧推") => ({ rawName, sets });
const wkJson = (session: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) =>
  JSON.stringify({ confidence: 0.95, warnings: [], session: { title: "Push", localDate: EX_D, exercises: [mkEx([{ inputWeight: 135, inputUnit: "lbs", reps: 8 }])], ...session }, ...fields });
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
  const complete = vi.spyOn(models, "completeSimple").mockResolvedValue(fauxAssistantMessage("ok"));
  const pCfg = vi.fn<AmbientModelServiceHost["persistedConfig"]>().mockResolvedValue(
    bg ? { mode: "kulo-provider", modelId: sec.id, providerId: sec.provider, revision: 1 } : { mode: "auto", revision: 1 },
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
    const { svc, complete, model, pCfg, runM } = mkAmb();
    for (const [inp, code, status] of [
      [{ userText: " \t" }, "invalid_multimodal_input", 400],
      [{ images: Array(6).fill(mkImg()) }, "multimodal_image_limit_exceeded", 413],
      [{ images: [{ ...mkImg(), mimeType: "image/gif" as never }] }, "invalid_multimodal_mime", 400],
      [{ images: [{ ...mkImg(), data: "data:image/png;base64,YQ==" }] }, "invalid_multimodal_image", 400],
      [{ images: [mkImg("image/webp", 4 * 1024 ** 2 + 1)] }, "multimodal_image_too_large", 413],
    ] as const) {
      await rej(runM(inp), { code, status });
    }
    expect([complete.mock.calls.length, pCfg.mock.calls.length]).toEqual([0, 0]);

    const imgs = (["image/jpeg", "image/png", "image/webp"] as const).map((m, i) => mkImg(m, i + 1));
    complete
      .mockResolvedValueOnce(fauxAssistantMessage([fauxThinking("hidden"), fauxText("[private]"), fauxText("sec")]))
      .mockResolvedValueOnce(fauxAssistantMessage(fauxToolCall("bad", {}), { stopReason: "stop" }))
      .mockResolvedValueOnce(fauxAssistantMessage("cut", { stopReason: "length" }))
      .mockResolvedValueOnce(fauxAssistantMessage("[private]"));
    const raw = imgs.map((im) => ({ ...im, data: ` \t${im.data.slice(0, 2)}\r\n${im.data.slice(2)}` }));
    expect(await runM({ images: raw, userText: " read [private] " })).toBe("[redacted]\nsec");
    expect(complete).toHaveBeenCalledWith(model, {
      systemPrompt: PRM.systemPrompt,
      messages: [{ role: "user", timestamp: expect.any(Number), content: [{ type: "text", text: " read [redacted] " }, ...imgs.map((im) => ({ type: "image", ...im }))] }],
    }, expect.objectContaining({ disableNativeTools: true, cacheRetention: "none", maxTokens: 4096 }));
    await rej(runM({ userText: "x" }), { code: "assistant_multimodal_invalid_response" });
    await rej(runM({ userText: "x" }), { code: "assistant_multimodal_invalid_response" });
    expect(await svc.completeZeroToolVisionJson({ ...PRM, userText: "cam [private]", imageBase64: "c2V0", mimeType: "image/jpeg" })).toBe("[redacted]");
    await svc.close();
    await expect(svc.completeZeroToolVisionJson({ ...PRM, userText: "x", imageBase64: "c2V0", mimeType: "image/jpeg" })).rejects.toThrow("ambient_model_closed");

    await rej(mkAmb({ input: ["text"] }).runM({ images: [mkImg()] }), { code: "assistant_vision_model_unavailable" });
    await rej(mkAmb(null).runM({ images: [mkImg()] }), { code: "assistant_model_unavailable" });
    await rej(mkAmb({}, { input: ["text"], baseUrl: "http://127.0.0.1:8181/v1" }).runM({ images: [mkImg()], allowCloudFallback: false }), { code: "ambient_cloud_fallback_disallowed" });
    await expect(mkAmb({ baseUrl: "http://127.0.0.1:8181/v1" }).runM({ images: [mkImg()], allowCloudFallback: false })).resolves.toBe("ok");

    const ab = mkAmb({}, { input: ["text"] });
    const ent = deferred<void>();
    const rel = deferred<void>();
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
    await expect(pAb).rejects.toThrow("aborted");
    expect(ab.complete).not.toHaveBeenCalled();

    expect([TRAINING_EXTRACT_ALLOWED_MIMES.length, TRAINING_EXTRACT_MAX_IMAGES, TRAINING_EXTRACT_MAX_IMAGE_BYTES, TRAINING_EXTRACT_MAX_TOTAL_IMAGE_BYTES])
      .toEqual([3, 5, 4 * 1024 ** 2, 12 * 1024 ** 2]);
    expect(stripMarkdownJsonFences(`${FENCE}\n{}\n${FENCE}`)).toBe("{}");
    const ex1 = mkExt();
    for (const [inp, cx, status, code] of [
      [{ images: [{ ...mkImg(), data: "bad" }] }, exCtx({ verifyConsent: () => false }), 403, "health_ai_access_disabled"],
      [{ images: [{ ...mkImg(), data: "bad" }] }, exCtx({ canSendToModel: () => false }), 429, "health_extract_model_disallowed"],
      [{ images: Array(5).fill(mkImg()), assetIds: ["a"] }, exCtx(), 413, "training_extract_too_many_images"],
      [{ images: Array(4).fill(mkImg("image/jpeg", 3.5 * 1024 ** 2)) }, exCtx(), 413, "training_extract_payload_too_large"],
      [{ assetIds: ["x"] }, exCtx(), 400, "extract_asset_resolver_unavailable"],
    ] as const) {
      await rej(ex1.mgr.startExtractJob(inp as never, cx), { status, code });
    }
    const aEx = mkExt({ resolveAsset: vi.fn(async () => mkImg("image/webp", 4 * 1024 ** 2)) });
    const oA = await aEx.mgr.startExtractJob({ images: Array(3).fill(mkImg("image/webp", 4 * 1024 ** 2)), assetIds: ["x"] }, exCtx());
    expect(await aEx.mgr.waitForJob(oA.jobId)).toMatchObject({ status: "failed", error: expect.stringContaining("training_extract_payload_too_large") });

    const sets = [{ setIndex: 8, inputWeight: 1000, inputUnit: "磅", weightKg: 30, reps: 101 }, { setIndex: 8, inputWeight: 90, inputUnit: "公斤", reps: 5 }];
    const norm = normCand(wkJson({ localDate: undefined, extra: 1, exercises: [mkEx(sets), mkEx(sets, "Bench Press")] }, { requiresConfirmation: false, confidence: 1 }), HINTS);
    expect([norm.session.localDate, norm.requiresConfirmation, "extra" in norm.session]).toEqual([EX_D, true, false]);
    expect(norm.session.exercises[0]!.sets).toMatchObject([{ setIndex: 0, weightKg: rKg(1000), inputUnit: "lb" }, { setIndex: 1, weightKg: 90, inputUnit: "kg" }]);
    expect(norm.warnings).toEqual(expect.arrayContaining([
      "Duplicate set indices detected and normalized; please review sets.",
      "Possible duplicate exercise/sets detected (check overlapping screenshots).",
    ]));
    expect(normCand(wkJson({ title: "bypass confirmation" }), HINTS).confidence).toBeLessThanOrEqual(0.7);
    ex1.complete.mockResolvedValueOnce("not json SECRET_OCR");
    const badS = await ex1.mgr.waitForJob((await ex1.mgr.startExtractJob({ text: "SECRET_OCR" }, exCtx())).jobId);
    expect(badS).toMatchObject({ status: "failed", error: expect.stringContaining("extract_invalid_json") });
    expect(badS?.error).not.toContain("SECRET_OCR");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 10;
    const inv = deferred<MmIn>();
    const resp = deferred<string>();
    const tm = mkExt({ now: () => now, jobTimeoutMs: 1000, jobTtlMs: 4000, maxRetainedJobs: 1 });
    tm.complete.mockImplementation(async (i) => {
      inv.resolve(i);
      return resp.promise;
    });
    const [tj, tj2] = await Promise.all([
      tm.mgr.startExtractJob({ text: "slow", idempotencyKey: "k" }, exCtx()),
      tm.mgr.startExtractJob({ text: "slow", idempotencyKey: "k" }, exCtx()),
    ]);
    expect(tj.jobId).toBe(tj2.jobId);
    await rej(tm.mgr.startExtractJob({ text: "diff", idempotencyKey: "k" }, exCtx()), { status: 409, code: "idempotency_payload_mismatch" });
    const tR = await inv.promise;
    await vi.advanceTimersByTimeAsync(1001);
    expect(tR.signal?.aborted).toBe(true);
    expect((await tm.mgr.waitForJob(tj.jobId))?.status).toBe("failed");
    resp.resolve(wkJson());
    now += 4001;
    expect(tm.mgr.getJob(tj.jobId)).toBeNull();
    vi.useRealTimers();

    const imp = (content: string | Buffer, ex?: Partial<Parameters<typeof pImp>[0]>): ParseTrainingImportFileResult => {
      const r = pImp({ content, defaultTimezone: "UTC", ...ex });
      for (const s of r.sessions) expect(P.HealthTrainingSessionInputSchema.safeParse(s.session).success).toBe(true);
      for (const e of r.errors) expect(P.TrainingFileImportErrorSchema.parse(e)).toEqual(e);
      return r;
    };
    const strong = [
      "Date,Workout Name,Duration,Exercise Name,Set Order,Weight,Reps,Distance,Seconds,Notes,Workout Notes,RPE",
      ...["W", "1", "F", "D", "Rest Timer"].map((o) => `2026-11-01 18:30:00,Push,1h 15m,杠铃卧推,${o},80,8,0,45,Pause,First,8`),
    ].join("\n");
    const sp = imp(strong);
    expect(sp).toMatchObject({ detectedPreset: "strong_csv", source: "csv_import", totalRows: 5, errors: [] });
    expect(sp.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.setType)).toEqual(["warmup", "working", "failure", "dropset"]);
    for (const [dur, sec] of [["1h 15m 30s", 4530], ["45m", 2700], ["1:15:00", 4500], ["45:30", 2730]] as const) {
      expect(imp(`日期,动作,时长,秒数\n${EX_D},卧推,${dur},60`).sessions[0]!.session.durationSec).toBe(sec);
    }
    const hevy = 'title,start_time,end_time,description,exercise_title,superset_id,exercise_notes,set_index,set_type,weight_lbs,reps,distance_km,duration_seconds,rpe\nPush,"1 Nov 2026, 18:30","1 Nov 2026, 19:45",Notes,bench press,12,First,0,normal,135,5,1.25,30,8';
    const hp = imp(hevy, { defaultTimezone: "Asia/Shanghai" });
    expect(hp).toMatchObject({ detectedPreset: "hevy_csv", source: "hevy", errors: [] });
    expect(hp.sessions[0]!.session).toMatchObject({ startMs: Date.UTC(2026, 10, 1, 10, 30), exercises: [{ supersetGroup: "12" }] });

    const cn = ['训练日期,训练标题,动作名称,组序号,重量(磅),次数,组时长,完成,动作备注,训练备注', '2026/11/01,"推日, A",杠铃卧推,1,135,8,30,1,"慢放, ""停""', '半秒",保持节奏'].join("\n");
    const cp = imp(Buffer.from(`\uFEFF${cn.replaceAll("\n", "\r\n")}`, "utf8"), { filename: "训练.CSV" });
    expect(cp.sessions[0]!.session.exercises![0]!.notes?.replace(/\r\n/g, "\n")).toBe('慢放, "停"\n半秒');
    const semi = imp(['date;title;movement;weight;repetitions;rir;"ignored,,,,"', ...["135 lb", "80kg", "自重"].map((w) => `${EX_D};"Push; A";卧推;${w};5;2;`)].join("\r"));
    expect(semi.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.inputUnit)).toEqual(["lb", "kg", "bw"]);

    const jO = { local_date: EX_D, start_ms: Date.UTC(2026, 10, 1, 12), duration_sec: 3600, title: "Gym", movements: [{ exercise_title: "卧推", sets: [{ set_index: 0, input_weight: 135, input_unit: "lb", reps: 8, set_type: "warmup" }] }] };
    for (const k of ["array", "sessions", "workouts", "trains", "single"] as const) {
      const b = k === "array" ? [jO] : k === "single" ? jO : { [k]: [jO] };
      expect(imp(`\uFEFF ${JSON.stringify(b)}`).sessions).toHaveLength(1);
    }
    const multi = imp(JSON.stringify([jO, jO, jO]));
    expect(multi.sessions[0]!.externalId).toMatch(/^imp_[a-f0-9]{32}$/);
    expect([multi.sessions[1]!.externalId, multi.sessions[2]!.externalId]).toEqual([`${multi.sessions[0]!.externalId}#2`, `${multi.sessions[0]!.externalId}#3`]);
    expect(detExtId({ ...multi.sessions[0]!.session, title: "  GYM  " })).toBe(multi.sessions[0]!.externalId);

    const errCsv = ["Date,Exercise,Weight,Reps,RPE,Notes", `${EX_D},卧推,80,8,8,ok`, "bad-date,卧推,70,5,8,", `${EX_D},卧推,-70,5,8,`, `${EX_D},卧推,80,7,8,"unfinished`].join("\r\n");
    const er = imp(errCsv);
    expect(er.errors).toContainEqual(expect.objectContaining({ row: 5, code: "csv_unterminated_quote" }));
    expect(er.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.reps)).toEqual([8]);

    const jM = imp(JSON.stringify([{ localDate: "2026-02-30", exercises: [mkEx([{ reps: 1 }])] }, { localDate: EX_D, exercises: [mkEx([{ reps: 8, weightKg: 50 }, { reps: -1 }, { reps: 7 }])] }]), { format: "json" });
    expect([jM.sessions[0]!.session.exercises![0]!.sets!.map((s) => s.reps), jM.errors.map((e) => e.row)]).toEqual([[8, 7], [1, 2]]);

    const sDb = newDb();
    const f1 = imp(cn).sessions[0]!;
    const f2 = imp(`\uFEFF${cn.replaceAll("\n", "\r\n").replaceAll("保持节奏", "Reviewed")}`).sessions[0]!;
    expect(f2.externalId).toBe(f1.externalId);
    const u1 = upS(sDb, f1.session, { autoFuse: false, now: 100 });
    const u2 = upS(sDb, f2.session, { autoFuse: false, now: 200 });
    expect([u1.created, u2.created, u2.session.id === u1.session.id, u2.session.notes]).toEqual([true, false, true, "Reviewed"]);
    expect([MAX_IMP_B, MAX_IMP_R]).toEqual([10 * 1024 * 1024, 50_000]);
    expect(() => pImp({ content: "中".repeat(Math.floor(MAX_IMP_B / 3) + 1) })).toThrow(expect.objectContaining({ status: 413, code: "training_import_file_too_large" }));
    expect(() => pImp({ content: `date,exercise\n${`${EX_D},x\n`.repeat(MAX_IMP_R + 1)}` })).toThrow(expect.objectContaining({ status: 413, code: "training_import_row_limit_exceeded" }));
  });
});
