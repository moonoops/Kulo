import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_ALL_CATEGORIES, APPLE_HEALTH_BASELINE_METRICS, APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2,
  APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2, AppleHealthBaselinesSchema, AppleHealthProfileConflictSchema,
  AppleHealthProfileSchema, HealthProfileObjectiveSchema, type AppleHealthAllCategory, type AppleHealthBaselineMetric,
  type AppleHealthBodyMetricV2, type AppleHealthDailyMetricKeyV2, type AppleHealthProfilePatchRequest,
  type ProfileGoalItem, type ProfileInjuryItem,
} from "@kulo/protocol";
import {
  assessHealthRecovery, buildDailyHealthDigest, computeAcwrFromDailyLoads, computeCircularSleepStats,
  computeEstimatedMaxHrBpm, computeLinearRollingStats, computeMedian, computeQuantile, computeWorkoutCardioLoad,
  detectTimezoneGraceDates, extractPrimarySleepCluster, formatMinutesAsLocalTime, getLocalMinuteOfDay,
  getTimezoneOffsetMinutes, queryHealthBaselines, recomputeBaselinesForDates, shiftLocalDate, signedCircularDiffMinutes,
} from "../packages/hub/src/connectors/apple-health-baselines.js";
import {
  AppleHealthProfileError, MAX_PROFILE_REVISIONS, readHealthProfile, refreshObjectiveProfile,
  rollbackSubjectiveProfile, updateSubjectiveProfile,
} from "../packages/hub/src/connectors/apple-health-profile.js";
import { initHealthSchemaV2 } from "../packages/hub/src/connectors/apple-health-schema.js";

const epoch = Date.UTC(2026, 0, 30);
const day = (offset = 0) => new Date(epoch + offset * 86_400_000).toISOString().slice(0, 10);
const stamp = (offset: number, minute = 0) => epoch + offset * 86_400_000 + minute * 60_000;
const emptySubjective = { goals: [], injuries: [], customNotes: [], preferredActivities: [] };
let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  initHealthSchemaV2(db);
});
afterEach(() => {
  db.close();
  vi.useRealTimers();
});

function insert(table: string, row: Record<string, SQLInputValue>) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .run(...Object.values(row));
}

function daily(offset: number, metric: AppleHealthDailyMetricKeyV2, value: number,
  options: { source?: string; kind?: string; sampleCount?: number; timezone?: string; updatedAt?: number } = {}) {
  const definition = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
  insert("health_daily_metrics", {
    local_date: day(offset), metric, category: definition.category, unit: definition.unit,
    [definition.isCumulative ? "sum_value" : "avg_value"]: value, sample_count: options.sampleCount ?? 1,
    source_device_id: options.source ?? "phone", priority_kind: options.kind ?? "watch", source_kind: "iphone",
    timezone: options.timezone ?? "UTC", source_origin: "live", computed_at: epoch, updated_at: options.updatedAt ?? epoch,
  });
}

function body(id: string, metric: AppleHealthBodyMetricV2, value: number, minute = 0) {
  insert("health_body_samples", {
    hk_uuid: id, local_date: day(), metric, value, unit: APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[metric].unit,
    measured_at_ms: stamp(0, minute), timezone: "UTC", content_fingerprint: id, source_device_id: "phone", source_origin: "live",
  });
}

function segment(id: string, offset: number, startMin: number, endMin: number, stage = "asleep_core", timezone = "UTC") {
  insert("health_sleep_segments", {
    hk_uuid: id, local_wake_date: day(offset), start_ms: stamp(offset, startMin), end_ms: stamp(offset, endMin),
    stage, timezone, source_device_id: "watch", source_origin: "live",
  });
}

function night(offset: number, duration: number, extras: Record<string, SQLInputValue> = {}) {
  insert("health_sleep_nights", {
    local_wake_date: day(offset), sleep_start_ms: stamp(offset, -duration / 2), sleep_end_ms: stamp(offset, duration / 2),
    time_in_bed_sec: duration * 60, total_asleep_sec: duration * 60, deep_sec: 1800, rem_sec: 3600,
    core_sec: (duration - 90) * 60, unspecified_asleep_sec: 0, awake_sec: 0, efficiency_pct: 96, primary_timezone: "UTC",
    ...extras,
  });
}

function workout(id: string, offset: number, durationSec = 3600, extras: Record<string, SQLInputValue> = {}) {
  insert("health_workouts", {
    hk_uuid: id, local_date: day(offset), activity_type: "running", start_ms: stamp(offset, 600),
    end_ms: stamp(offset, 600) + durationSec * 1000, duration_sec: durationSec, avg_hr_bpm: 150, max_hr_bpm: 176,
    timezone: "UTC", source_device_id: "watch", source_origin: "live", content_fingerprint: id, ...extras,
  });
}

function hrPoint(id: string, offset: number, seconds: number, bpm: number) {
  insert("health_workout_hr_samples", { workout_hk_uuid: id, local_date: day(offset), offset_sec: seconds, hr_bpm: bpm });
}

function training(id: string, offset: number, extras: Record<string, SQLInputValue> = {}) {
  insert("health_training_sessions", {
    id, canonical_session_id: id, source: "manual", local_date: day(offset), timezone: "UTC",
    created_at: epoch, updated_at: epoch, ...extras,
  });
}

function exercise(id: string, session: string, raw: string, name: string | null, muscle: string | null) {
  insert("health_training_exercises", {
    id, session_id: session, order_index: 0, raw_name: raw, canonical_name: name, muscle_group: muscle,
  });
}

function setRow(exerciseId: string, index: number, extras: Record<string, SQLInputValue> = {}) {
  insert("health_training_sets", { id: `${exerciseId}-${index}`, exercise_id: exerciseId, set_index: index, ...extras });
}

function baseline(offset: number, metric: AppleHealthBaselineMetric, value: number | null, mean: number | null,
  z: number | null, valid = 15, grace = false) {
  insert("health_baselines", {
    local_date: day(offset), metric, value_today: value, mean_30d: mean, z_score_30d: z, valid_days_30d: valid,
    tz_grace_active: Number(grace), computed_at: epoch,
  });
}

function entry(metric: AppleHealthBaselineMetric, offset = 0) {
  const result = queryHealthBaselines(db, { asOfDate: day(offset), metrics: [metric] });
  expect(result.entries).toHaveLength(1);
  return result.entries[0]!;
}

function profileError(work: () => unknown, status: number, error: string) {
  try {
    work();
  } catch (caught) {
    expect(caught).toBeInstanceOf(AppleHealthProfileError);
    const failure = caught as AppleHealthProfileError;
    expect(failure.status).toBe(status);
    expect(failure.body).toMatchObject({ error });
    return failure.body;
  }
  throw new Error(`Expected profile error ${error}`);
}

const goal = (id: string): ProfileGoalItem => ({
  id, category: "endurance", summary: "GOAL_CANARY", status: "active", updatedAt: 10,
});
const injury = (id: string): ProfileInjuryItem => ({
  id, bodyPart: "BODY_PART_CANARY", description: "INJURY_CANARY", contraindications: ["CONTRA_CANARY"],
  status: "recovering", notedAt: day(),
});
const note = (id: string) => ({ id, text: "NOTE_CANARY", updatedAt: 10 });

describe("subjective profile and durable receipts", () => {
  it("reads the seeded defaults or a missing singleton without writing", () => {
    const expected = { subjective: emptySubjective, objective: { recomputedAt: 0 }, subjectiveVersion: 0,
      objectiveVersion: 0, updatedAt: 0, updatedBy: "system", revisions: [] };
    expect(readHealthProfile(db)).toEqual(expected);
    db.exec("DELETE FROM health_profile; PRAGMA query_only = ON");
    const read = readHealthProfile(db);
    expect(AppleHealthProfileSchema.parse(read)).toEqual(expected);
    expect(readHealthProfile(db, { includeRevisions: false })).not.toHaveProperty("revisions");
    expect(db.prepare("SELECT COUNT(*) AS n FROM health_profile").get()?.n).toBe(0);
  });

  it("preserves unrelated element edits across writers, returns the current snapshot on stale CAS, and clears scalars", () => {
    const added = updateSubjectiveProfile(db, {
      expectedSubjectiveVersion: 0, idempotencyKey: "add", goals: { add: [goal("a"), goal("b")] },
      injuries: { add: [injury("a"), injury("b")] }, customNotes: { add: [note("a"), note("b")] },
      trainingSplit: "SPLIT_CANARY", preferredActivities: ["running"], sleepPreference: { targetBedtime: "23:00" },
      dietNotes: "DIET_CANARY",
    }, { now: 11 });
    expect(added).toMatchObject({ replayed: false, receipt: { action: "profile_update", subjectiveVersion: 1, updatedBy: "owner_web" } });
    const sibling = updateSubjectiveProfile(db, {
      expectedSubjectiveVersion: 1, goals: { update: [{ id: "b", patch: { summary: "sibling goal" } }] },
      injuries: { update: [{ id: "b", patch: { description: "sibling injury" } }] },
      customNotes: { update: [{ id: "b", patch: { text: "sibling note" } }] },
    }, { actor: "owner_ios", now: 12 });
    const request: AppleHealthProfilePatchRequest = {
      expectedSubjectiveVersion: 1, idempotencyKey: "edits", goals: { update: [{ id: "a", patch: { status: "paused" } }], add: [goal("c")] },
      injuries: { update: [{ id: "a", patch: { status: "resolved" } }], add: [injury("c")] },
      customNotes: { update: [{ id: "a", patch: { text: "revised", updatedAt: 4 } }], add: [note("c")] },
      dietNotes: undefined,
    };
    const failure = profileError(() => updateSubjectiveProfile(db, request), 409, "profile_version_conflict");
    expect(AppleHealthProfileConflictSchema.parse(failure)).toEqual({
      error: "profile_version_conflict", currentSubjectiveVersion: 2, profile: sibling.profile,
    });
    const merged = updateSubjectiveProfile(db, { ...request, expectedSubjectiveVersion: 2 }, { actor: "agent", now: 13 }).profile;
    expect(merged.subjective).toEqual({
      ...added.profile.subjective,
      goals: [{ ...goal("a"), status: "paused", updatedAt: 13 }, sibling.profile.subjective.goals[1], goal("c")],
      injuries: [{ ...injury("a"), status: "resolved" }, sibling.profile.subjective.injuries[1], injury("c")],
      customNotes: [{ ...note("a"), text: "revised", updatedAt: 4 }, sibling.profile.subjective.customNotes[1], note("c")],
    });
    const removed = updateSubjectiveProfile(db, {
      expectedSubjectiveVersion: 3, goals: { removeIds: ["a", "c"] }, injuries: { removeIds: ["a", "c"] },
      customNotes: { removeIds: ["a", "c"] }, trainingSplit: null, preferredActivities: null, sleepPreference: null, dietNotes: null,
    }, { now: 14 }).profile;
    expect(removed.subjective).toEqual({ preferredActivities: [], goals: [merged.subjective.goals[1]],
      injuries: [merged.subjective.injuries[1]], customNotes: [merged.subjective.customNotes[1]] });
    const history = readHealthProfile(db, { includeRevisionSnapshots: true, revisionLimit: 2 }).revisions;
    expect(history?.map(row => row.version)).toEqual([4, 3]);
    expect(history?.[1]?.subjective).toEqual(merged.subjective);
    expect(removed.revisions?.every(row => !("subjective" in row))).toBe(true);
    const receiptRows = db.prepare("SELECT result_json FROM health_write_receipts").all();
    const revisionRows = db.prepare("SELECT change_summary FROM health_profile_revisions").all();
    expect(JSON.stringify([receiptRows, revisionRows])).not.toMatch(/CANARY|sibling|revised|running|23:00/);
    expect(revisionRows.every(row => String(row.change_summary).length <= 160)).toBe(true);
  });

  it("validates strict requests, duplicate IDs and missing patches atomically", () => {
    updateSubjectiveProfile(db, { expectedSubjectiveVersion: 0, goals: { add: [goal("a")] } }, { now: 10 });
    const initial = readHealthProfile(db, { includeRevisionSnapshots: true });
    const tryPatch = (fields: Partial<AppleHealthProfilePatchRequest>, status: number, error: string) =>
      profileError(() => updateSubjectiveProfile(db, { expectedSubjectiveVersion: 1, idempotencyKey: "retry", ...fields }), status, error);
    expect(tryPatch({ goals: { add: [goal("a")] } }, 409, "duplicate_profile_item_id")).toMatchObject({ itemId: "a", field: "goals" });
    expect(tryPatch({ goals: { removeIds: ["a"], update: [{ id: "a", patch: {} }] } }, 404, "profile_item_not_found"))
      .toMatchObject({ itemId: "a", field: "goals" });
    tryPatch({ injuries: { add: [injury("a"), injury("a")] } }, 400, "invalid_profile_patch");
    tryPatch({ goals: { update: [{ id: "a", patch: {} }, { id: "a", patch: {} }] } }, 400, "invalid_profile_patch");
    tryPatch({ goals: { update: [{ id: "a", patch: { id: "changed" } as never }] } }, 400, "invalid_profile_patch");
    profileError(() => rollbackSubjectiveProfile(db, {} as never), 400, "invalid_profile_rollback");
    expect(readHealthProfile(db, { includeRevisionSnapshots: true })).toEqual(initial);
    expect(db.prepare("SELECT COUNT(*) AS n FROM health_write_receipts").get()?.n).toBe(0);
  });

  it("replays canonical nested payloads before CAS and binds keys to both action and actor", () => {
    const write = { expectedSubjectiveVersion: 0, idempotencyKey: "update", sleepPreference: { targetDurationMin: 450, targetBedtime: "23:30" } };
    const first = updateSubjectiveProfile(db, write, { now: 11, actor: "agent" });
    const rolled = rollbackSubjectiveProfile(db, { targetVersion: 0, expectedSubjectiveVersion: 1, idempotencyKey: "roll" }, { now: 12 });
    expect(rolled.profile.subjective).toEqual(emptySubjective);
    const current = updateSubjectiveProfile(db, { expectedSubjectiveVersion: 2, preferredActivities: ["walking"] }, { now: 13 }).profile;
    const replay = updateSubjectiveProfile(db, {
      sleepPreference: { targetBedtime: "23:30", targetDurationMin: 450 }, idempotencyKey: "update", expectedSubjectiveVersion: 0,
    }, { now: 90, actor: "agent" });
    expect(replay).toEqual({ replayed: true, profile: current, receipt: first.receipt });
    expect(rollbackSubjectiveProfile(db, { expectedSubjectiveVersion: 1, idempotencyKey: "roll", targetVersion: 0 }, { now: 99 }))
      .toEqual({ replayed: true, profile: current, receipt: rolled.receipt });
    profileError(() => updateSubjectiveProfile(db, write, { actor: "system" }), 409, "idempotency_payload_mismatch");
    profileError(() => updateSubjectiveProfile(db, { ...write, dietNotes: "DIET_CANARY" }, { actor: "agent" }), 409, "idempotency_payload_mismatch");
    profileError(() => rollbackSubjectiveProfile(db, { targetVersion: 1, idempotencyKey: "update" }), 409, "idempotency_payload_mismatch");
    profileError(() => rollbackSubjectiveProfile(db, { targetVersion: 1, expectedSubjectiveVersion: 1, idempotencyKey: "roll" }), 409, "idempotency_payload_mismatch");
    const stale = profileError(() => rollbackSubjectiveProfile(db, { targetVersion: 1, expectedSubjectiveVersion: 2 }), 409, "profile_version_conflict");
    expect(AppleHealthProfileConflictSchema.parse(stale).profile).toEqual(current);
    expect(db.prepare("SELECT payload_hash FROM health_write_receipts").all().map(r => r.payload_hash))
      .toEqual([expect.stringMatching(/^[a-f0-9]{64}$/), expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(readHealthProfile(db)).toEqual(current);
  });

  it("rolls back a failed final receipt insert while preserving an outer transaction's preceding edits", () => {
    db.exec("BEGIN IMMEDIATE");
    const first = updateSubjectiveProfile(db, { expectedSubjectiveVersion: 0, goals: { add: [goal("a")] } }, { now: 10 }).profile;
    db.exec(`CREATE TRIGGER refuse_receipt BEFORE INSERT ON health_write_receipts
      BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`);
    const rollback = { targetVersion: 0, expectedSubjectiveVersion: 1, idempotencyKey: "retry" };
    expect(() => rollbackSubjectiveProfile(db, rollback, { now: 11 })).toThrow(/injected receipt failure/);
    expect(() => updateSubjectiveProfile(db, { expectedSubjectiveVersion: 1, trainingSplit: "retry", idempotencyKey: "patch" }))
      .toThrow(/injected receipt failure/);
    expect(db.isTransaction).toBe(true);
    expect(readHealthProfile(db)).toEqual(first);
    db.exec("DROP TRIGGER refuse_receipt");
    expect(rollbackSubjectiveProfile(db, rollback, { now: 12 }).profile.subjectiveVersion).toBe(2);
    db.exec("ROLLBACK");
    expect(readHealthProfile(db)).toMatchObject({ subjectiveVersion: 0, revisions: [] });
    expect(db.prepare("SELECT COUNT(*) AS n FROM health_write_receipts").get()?.n).toBe(0);
  });

  it("restores the exact targeted snapshot into a new version and leaves prior history intact", () => {
    const first = updateSubjectiveProfile(db, { expectedSubjectiveVersion: 0, injuries: { add: [injury("a")] } }, { now: 10 });
    const second = updateSubjectiveProfile(db, { expectedSubjectiveVersion: 1, injuries: { removeIds: ["a"] } }, { now: 11 });
    const rolled = rollbackSubjectiveProfile(db, { targetVersion: 1 }, { now: 12, actor: "owner_ios" });
    expect(rolled.receipt).toEqual({ ok: true, action: "profile_rollback", subjectiveVersion: 3, targetVersion: 1,
      changeSummary: "rolled_back_to_v1", updatedAt: 12, updatedBy: "owner_ios" });
    expect(rolled.profile.subjective).toEqual(first.profile.subjective);
    const history = readHealthProfile(db, { includeRevisionSnapshots: true }).revisions;
    expect(history?.map(r => [r.version, r.subjective])).toEqual([
      [3, first.profile.subjective], [2, second.profile.subjective], [1, first.profile.subjective],
    ]);
  });

  it("retains exactly twenty versions and distinguishes expired snapshots from a future target", () => {
    expect(MAX_PROFILE_REVISIONS).toBe(20);
    for (let version = 0; version < 22; version++) {
      updateSubjectiveProfile(db, { expectedSubjectiveVersion: version, trainingSplit: String(version) }, { now: 10 + version });
    }
    const expected = Array.from({ length: 20 }, (_, i) => 22 - i);
    expect(readHealthProfile(db, { revisionLimit: 100 }).revisions?.map(row => row.version)).toEqual(expected);
    expect(db.prepare("SELECT version FROM health_profile_revisions ORDER BY version DESC").all().map(row => row.version)).toEqual(expected);
    for (const targetVersion of [0, 1, 2]) {
      expect(profileError(() => rollbackSubjectiveProfile(db, { targetVersion }), 404, "revision_expired"))
        .toMatchObject({ targetVersion, oldestAvailableVersion: 3 });
    }
    expect(profileError(() => rollbackSubjectiveProfile(db, { targetVersion: 23 }), 404, "revision_not_found"))
      .toMatchObject({ targetVersion: 23, currentSubjectiveVersion: 22 });
    expect(readHealthProfile(db).subjectiveVersion).toBe(22);
  });

  it("allows the initial empty snapshot at version twenty, then expires it", () => {
    for (let i = 0; i < 20; i++) updateSubjectiveProfile(db, { expectedSubjectiveVersion: i, trainingSplit: String(i) }, { now: i });
    const reset = rollbackSubjectiveProfile(db, { targetVersion: 0, expectedSubjectiveVersion: 20 }, { now: 21 }).profile;
    expect(reset).toMatchObject({ subjectiveVersion: 21, subjective: emptySubjective });
    expect(profileError(() => rollbackSubjectiveProfile(db, { targetVersion: 0 }), 404, "revision_expired"))
      .toMatchObject({ oldestAvailableVersion: 2 });
  });
});

describe("objective profile derivation", () => {
  it("derives demographics, body metrics, ranked heart baselines, primary sleep and training from current rows", () => {
    insert("health_characteristics", { source_device_id: "old", birth_year: 1970, biological_sex: "female", updated_at: 4 });
    insert("health_characteristics", { source_device_id: "b", birth_year: 1980, biological_sex: null, updated_at: 5 });
    insert("health_characteristics", { source_device_id: "a", birth_year: 1990, biological_sex: null, updated_at: 5 });
    body("older", "body_mass_kg", 100, -5);
    body("weight-a", "body_mass_kg", 80);
    body("weight-b", "body_mass_kg", 72);
    body("height", "height_cm", 180);
    body("fat", "body_fat_pct", 17);
    for (const [offset, value] of [[-30, 90], [-29, 55], [-1, 60], [0, 65], [1, 95]] as const) {
      daily(offset, "resting_heart_rate_bpm", value);
    }
    daily(-1, "resting_heart_rate_bpm", 85, { source: "tablet", kind: "ipad", sampleCount: 20 });
    daily(-29, "hrv_sdnn_ms", 32);
    daily(-1, "hrv_sdnn_ms", 128);
    daily(-2, "hrv_sdnn_ms", -1);
    daily(0, "hrv_sdnn_ms", 0);
    segment("overnight", -1, -240, 180);
    segment("afternoon", -1, 840, 900);
    night(-1, 480, { sleep_start_ms: stamp(-1, -240), sleep_end_ms: stamp(-1, 900) });
    night(0, 420, { sleep_start_ms: stamp(0, -180), sleep_end_ms: stamp(0, 240) });
    workout("recent", -27, 3600);
    workout("outside", -28, 7200);
    workout("strength", -1, 6000, { activity_type: "traditional_strength_training" });
    workout("future", 1, 7200);
    for (let i = 0; i < 200; i++) hrPoint("recent", -27, i * 10, i === 199 ? 248 : 176);
    training("manual", -1);
    exercise("press", "manual", "Overhead press", "press", "shoulders");
    setRow("press", 0, { weight_kg: 60, reps: 12 }); // Estimated 84 kg.
    setRow("press", 1, { weight_kg: 100, reps: 12, e1rm_kg: 85 }); // Measured estimate takes precedence.
    setRow("press", 2, { weight_kg: 200, reps: 13 });
    setRow("press", 3, { e1rm_kg: 700, set_type: "warmup" });
    setRow("press", 4, { e1rm_kg: 800, completed: 0 });
    exercise("row", "manual", "Row", null, "back");
    setRow("row", 0, { weight_kg: 90, reps: 10 });
    exercise("no-muscle", "manual", "Carry", "carry", "");
    setRow("no-muscle", 0, { duration_sec: 120 });
    training("mirror", 0, { fusion_method: "mirror_dedup" });
    exercise("mirror-press", "mirror", "Press", "press", "shoulders");
    setRow("mirror-press", 0, { e1rm_kg: 900 });
    const initial = updateSubjectiveProfile(db, { expectedSubjectiveVersion: 0, injuries: { add: [injury("a")] } }, { now: 10 }).profile;
    const first = refreshObjectiveProfile(db, epoch, { asOfDate: day() });
    expect(HealthProfileObjectiveSchema.parse(first.objective)).toEqual({
      birthYear: 1990, biologicalSex: "female", latestWeightKg: 72, latestHeightCm: 180, latestBodyFatPct: 17, latestBmi: 22.2,
      estimatedMaxHrBpm: 176, rhrBaseline30d: 60, hrvBaseline30d: 64, sleepMidpointBaseline30d: "00:00",
      weeklyCardioMinutesAvg4w: 15, weeklyHardSetsByMuscle4w: { shoulders: 0.75, back: 0.25 },
      keyLiftE1rmKg: { press: { value: 85, date: day(-1) }, Row: { value: 120, date: day(-1) } }, recomputedAt: epoch,
    });
    expect(first).toMatchObject({ subjective: initial.subjective, subjectiveVersion: 1, objectiveVersion: 1, updatedAt: epoch });
    const same = refreshObjectiveProfile(db, epoch + 100, { asOfDate: day() });
    expect(same).toMatchObject({ objectiveVersion: 1, updatedAt: epoch, objective: { recomputedAt: epoch + 100 } });
    body("bmi", "bmi", 24.5);
    expect(refreshObjectiveProfile(db, epoch + 200, { asOfDate: day() })).toMatchObject({
      objective: { latestBmi: 24.5 }, objectiveVersion: 2, updatedAt: epoch + 200,
    });
    db.exec(`DELETE FROM health_body_samples; DELETE FROM health_characteristics; DELETE FROM health_daily_metrics;
      DELETE FROM health_sleep_segments; DELETE FROM health_sleep_nights; DELETE FROM health_workouts; DELETE FROM health_training_sessions`);
    const cleared = refreshObjectiveProfile(db, epoch + 300, { asOfDate: day() });
    expect(HealthProfileObjectiveSchema.parse(cleared.objective)).toEqual({ recomputedAt: epoch + 300 });
    expect(cleared).toMatchObject({ objectiveVersion: 3, subjectiveVersion: 1, subjective: initial.subjective });
  });

  it("calibrates HR on the bounded 90-day curve, caps persistent spikes, falls back to workout maxima, and joins outer writes", () => {
    db.exec("DELETE FROM health_profile; BEGIN IMMEDIATE");
    workout("distant", -90, 3600, { max_hr_bpm: 240 });
    hrPoint("distant", -90, 0, 245);
    workout("future", 1, 3600, { max_hr_bpm: 240 });
    hrPoint("future", 1, 0, 245);
    expect(refreshObjectiveProfile(db, epoch, { asOfDate: day() }).objective).toEqual({ recomputedAt: epoch });
    workout("in-window", -89, 3600, { max_hr_bpm: 164 });
    expect(refreshObjectiveProfile(db, epoch, { asOfDate: day() }).objective.estimatedMaxHrBpm).toBe(164);
    hrPoint("in-window", -89, 0, 248);
    hrPoint("in-window", -89, 10, 248);
    expect(refreshObjectiveProfile(db, epoch, { asOfDate: day() }).objective.estimatedMaxHrBpm).toBe(210);
    insert("health_characteristics", { source_device_id: "watch", birth_year: 1966, updated_at: epoch });
    expect(refreshObjectiveProfile(db, epoch, { asOfDate: day() }).objective.estimatedMaxHrBpm).toBe(181);
    db.exec("ROLLBACK");
    expect(db.prepare("SELECT COUNT(*) AS n FROM health_profile").get()?.n).toBe(0);
  });
});

describe("UTC arithmetic, circular sleep and exercise calculations", () => {
  it("uses strict calendar dates and IANA wall time with DST and sub-hour offsets", () => {
    expect(shiftLocalDate("2024-03-01", -1)).toBe("2024-02-29");
    expect(shiftLocalDate("2025-12-31", 1)).toBe("2026-01-01");
    for (const invalid of ["2025-02-29", "2024-02-30", "2024-2-01", "2024-02-01T01:00Z"]) {
      expect(() => shiftLocalDate(invalid, 0)).toThrow();
    }
    expect(getTimezoneOffsetMinutes("America/Los_Angeles", epoch)).toBe(-480);
    expect(getTimezoneOffsetMinutes("America/Los_Angeles", Date.UTC(2026, 6, 1))).toBe(-420);
    expect(getTimezoneOffsetMinutes("Asia/Kathmandu", epoch)).toBe(345);
    expect(getTimezoneOffsetMinutes("Invalid/Timezone", epoch)).toBe(0);
    expect(getLocalMinuteOfDay(epoch, "Asia/Kathmandu")).toBe(345);
    expect(getLocalMinuteOfDay(epoch, "America/Los_Angeles")).toBe(960);
    expect(getLocalMinuteOfDay(epoch, "UTC")).toBe(0);
    expect([-1, 0, 60, 1439, 1440, 1500].map(formatMinutesAsLocalTime)).toEqual(["23:59", "00:00", "01:00", "23:59", "00:00", "01:00"]);
  });

  it("applies small-sample guards, exact median, P99.5 optical spike rejection and physiological caps", () => {
    expect(computeLinearRollingStats([], 1.5)).toEqual({ mean: null, sd: null, count: 0 });
    expect(computeLinearRollingStats([4], 1.5)).toEqual({ mean: 4, sd: null, count: 1 });
    expect(computeLinearRollingStats([2, 4, 6], 1.5)).toEqual({ mean: 4, sd: 2, count: 3 });
    expect(computeLinearRollingStats([4, 4], 1.5).sd).toBe(1.5);
    expect(computeMedian([])).toBeNull();
    expect(computeMedian([90, 2, 6, 4])).toBe(5);
    expect(computeMedian([90, 2, 6])).toBe(6);
    expect(computeQuantile([], 0.995)).toBeNull();
    expect(computeQuantile([42], 0.995)).toBe(42);
    expect(computeQuantile([99, 1], 0)).toBe(1);
    expect(computeQuantile([99, 1], 1)).toBe(99);
    for (const size of [200, 2000]) {
      const samples = Array<number>(size - 1).fill(175).concat(245);
      expect(computeQuantile(samples, 0.995)).toBeCloseTo(175, 0);
      expect(computeEstimatedMaxHrBpm(samples, 1990, 2026)).toBe(175);
    }
    expect(computeEstimatedMaxHrBpm([NaN, 30, 261, Infinity], 1970, 2026)).toBeUndefined();
    expect(computeEstimatedMaxHrBpm([60], undefined, 2026)).toBe(100);
    expect(computeEstimatedMaxHrBpm([260], undefined, 2026)).toBe(210);
    expect(computeEstimatedMaxHrBpm([260], 1880, 2026)).toBe(146);
    expect(computeEstimatedMaxHrBpm([260], 2050, 2026)).toBe(216);
  });

  it("unions overlapping asleep stages, bridges 90-minute gaps, and breaks ties by local 03:00", () => {
    const item = (startMin: number, endMin: number, stage = "asleep_core", timezone = "UTC") =>
      ({ startMs: stamp(0, startMin), endMs: stamp(0, endMin), stage, timezone });
    const pieces = [item(150, 240, "asleep_rem"), item(-60, 60), item(0, 50, "asleep_deep"), item(840, 900),
      item(241, 839, "in_bed"), item(61, 149, "awake"), item(750, 700)];
    expect(extractPrimarySleepCluster(pieces)).toEqual({
      startMs: stamp(0, -60), endMs: stamp(0, 240), midpointMs: stamp(0, 90), totalAsleepSec: 210 * 60, timezone: "UTC",
    });
    expect(extractPrimarySleepCluster([item(0, 179), item(270, 330)])).toBeNull();
    expect(extractPrimarySleepCluster([item(90, 270, "asleep_unspecified", "Asia/Kathmandu"), item(510, 690, "asleep_deep", "America/Los_Angeles")])?.startMs)
      .toBe(stamp(0, 510));
    expect(extractPrimarySleepCluster([item(0, 180, "awake")])).toBeNull();
  });

  it("uses a circular mean and SD at midnight, and detects antipodal data with no mean", () => {
    expect(computeCircularSleepStats([])).toEqual({ meanMin: null, circularSdMin: null, count: 0 });
    expect(computeCircularSleepStats([0, 720])).toEqual({ meanMin: null, circularSdMin: null, count: 2 });
    expect(computeCircularSleepStats([120]).circularSdMin).toBeNull();
    expect(computeCircularSleepStats([15, 15]).circularSdMin).toBe(15);
    expect(computeCircularSleepStats([15, 15], 30).circularSdMin).toBe(30);
    const stats = computeCircularSleepStats([1410, 30]);
    expect(formatMinutesAsLocalTime(stats.meanMin!)).toBe("00:00");
    expect(stats.circularSdMin).toBeCloseTo(Math.sqrt(-2 * Math.log(Math.cos(Math.PI / 24))) * 1440 / (2 * Math.PI), 6);
    expect(signedCircularDiffMinutes(30, 1410)).toBe(60);
    expect(signedCircularDiffMinutes(1410, 30)).toBe(-60);
  });

  it("integrates Edwards zone minutes over ordered intervals and uses independent HR fallbacks", () => {
    const run = { activityType: "running", durationSec: 600 };
    const samples = [145, 135, 125, 115, 100].map((hrBpm, index) => ({ offsetSec: (4 - index) * 120, hrBpm }));
    expect(computeWorkoutCardioLoad(run, samples, 50, 150)).toBeCloseTo(2 * (1 + 2 + 3 + 4 + 5));
    expect(computeWorkoutCardioLoad({ ...run, avgHrBpm: 130 }, [], 50, 150)).toBeCloseTo(40);
    expect(computeWorkoutCardioLoad(run, [], 50, 150)).toBeCloseTo(15);
    expect(computeWorkoutCardioLoad(run, [{ offsetSec: 60, hrBpm: 145 }, { offsetSec: 200, hrBpm: 145 }], 50, 150))
      .toBeCloseTo(50);
    expect(computeWorkoutCardioLoad({ ...run, durationSec: 0 }, samples, 50, 150)).toBe(0);
    for (const activityType of ["traditional_strength_training", "functional_strength_training", "strength_training",
      "weight_training", "core_training", "flexibility", "mind_and_body", "yoga", "pilates"]) {
      expect(computeWorkoutCardioLoad({ ...run, activityType }, samples, 50, 150)).toBe(0);
    }
  });

  it("enforces coverage, modality-specific active days/weeks and a positive chronic denominator", () => {
    const loads = new Map([[-21, 20], [-14, 20], [-7, 20], [0, 60]].map(([offset, value]) => [day(offset), value!]));
    const cardio = { minCoverageDays: 14, minActiveDays28d: 4 };
    expect(computeAcwrFromDailyLoads(loads, day(), cardio)).toEqual({
      acwr: 2, acute7d: 60 / 7, chronic28d: 120 / 28, activeDays28d: 4,
    });
    loads.delete(day(-14));
    expect(computeAcwrFromDailyLoads(loads, day(), cardio).acwr).toBeNull();
    const recent = new Map([[-3, 5], [-2, 20], [-1, 20], [0, 60]].map(([offset, value]) => [day(offset), value!]));
    expect(computeAcwrFromDailyLoads(recent, day(), cardio).acwr).toBeNull();
    expect(computeAcwrFromDailyLoads(recent, day(), { ...cardio, earliestObservedDate: day(-12) }).acwr).toBeNull();
    expect(computeAcwrFromDailyLoads(recent, day(), { ...cardio, earliestObservedDate: day(-13) }).acwr).toBe(4);
    const strength = { minCoverageDays: 14, minActiveWeeks28d: 2, earliestObservedDate: day(-28) };
    expect(computeAcwrFromDailyLoads(recent, day(), strength).acwr).toBeNull();
    recent.set(day(-14), 10);
    expect(computeAcwrFromDailyLoads(recent, day(), strength).acwr).toBeCloseTo(4 * 105 / 115);
    expect(computeAcwrFromDailyLoads(new Map([[day(-14), 0], [day(), 0]]), day(), strength).acwr).toBeNull();
  });
});

describe("materialized baselines", () => {
  it("excludes D from each rolling window and ranks sources, using only positive HRV in log space", () => {
    const hrHistory: number[] = [];
    for (let offset = -91; offset <= 1; offset++) {
      const rhr = offset < -90 || offset >= 0 ? 90 : offset < -30 ? 50 : offset < -7 ? 64 : 60;
      daily(offset, "resting_heart_rate_bpm", rhr);
      if (offset >= -90 && offset < 0) hrHistory.push(rhr);
    }
    daily(-5, "resting_heart_rate_bpm", 100, { source: "other", kind: "iphone", sampleCount: 100 });
    daily(-4, "resting_heart_rate_bpm", 100, { source: "older-watch", updatedAt: epoch - 1 });
    for (let offset = -10; offset <= 0; offset++) {
      daily(offset, "hrv_sdnn_ms", offset === -2 ? 0 : offset === -1 ? -8 : offset === 0 ? 50 * Math.exp(0.24) : 50);
      daily(offset, "respiratory_rate_rpm", offset === 0 ? 14.6 : 14);
      daily(offset, "sleeping_wrist_temp_c", offset === 0 ? 36.36 : 36);
    }
    daily(-5, "hrv_sdnn_ms", 5, { source: "low-count", sampleCount: 0 });
    const result = recomputeBaselinesForDates(db, [day(), day(-1), day()], epoch);
    expect(result).toEqual({ recomputedDates: [day(-1), day()], upsertedRows: 16, deletedDates: [] });
    expect(queryHealthBaselines(db, { asOfDate: day() }).entries.map(row => row.metric)).toEqual([...APPLE_HEALTH_BASELINE_METRICS].sort());
    const rhr = entry("rhr");
    const mean = (data: number[]) => data.reduce((sum, n) => sum + n, 0) / data.length;
    const sd = (data: number[]) => Math.sqrt(data.reduce((sum, n) => sum + (n - mean(data)) ** 2, 0) / (data.length - 1));
    expect(rhr).toMatchObject({ valueToday: 90, mean7d: 60, mean30d: mean(hrHistory.slice(-30)),
      mean90d: mean(hrHistory), computedAt: epoch, validDays30d: 30 });
    expect(rhr.sd30d).toBeCloseTo(sd(hrHistory.slice(-30)), 6);
    expect(rhr.sd90d).toBeCloseTo(sd(hrHistory), 6);
    expect(rhr.zScore30d).toBeCloseTo((90 - rhr.mean30d!) / rhr.sd30d!, 6);
    const hrv = entry("hrv_ln");
    expect(hrv).toMatchObject({ validDays30d: 8, sd30d: 0.12 });
    expect(hrv.mean30d).toBeCloseTo(Math.log(50), 10);
    expect(hrv.zScore30d).toBeCloseTo(2, 8);
    expect(entry("hrv_ln", -1).valueToday).toBeNull();
    expect(entry("resp_rate").sd30d).toBe(0.6);
    expect(entry("resp_rate").zScore30d).toBeCloseTo(1, 8);
    expect(entry("wrist_temp").sd30d).toBe(0.18);
    expect(entry("wrist_temp").zScore30d).toBeCloseTo(2, 8);
    db.exec("PRAGMA query_only = ON");
    expect(queryHealthBaselines(db).asOfDate).toBe(day());
    const history = queryHealthBaselines(db, { metrics: ["wrist_temp", "rhr"], days: 2 });
    expect(AppleHealthBaselinesSchema.parse(history).entries.map(row => [row.localDate, row.metric])).toEqual([
      [day(), "rhr"], [day(), "wrist_temp"], [day(-1), "rhr"], [day(-1), "wrist_temp"],
    ]);
    expect(queryHealthBaselines(db, { metrics: [] })).toMatchObject({ entries: [], anomalies: [] });
  });

  it("keeps sparse z-scores null, floors near-constant RHR and replaces/removes stale rows after source removal", () => {
    vi.useFakeTimers().setSystemTime(epoch);
    expect(queryHealthBaselines(db)).toEqual({ asOfDate: day(), entries: [], anomalies: [], tzGraceActive: false });
    expect(recomputeBaselinesForDates(db, [], epoch)).toEqual({ recomputedDates: [], deletedDates: [], upsertedRows: 0 });
    expect(() => recomputeBaselinesForDates(db, [day(), "2026-02-31"], epoch)).toThrow();
    for (let offset = -6; offset <= 0; offset++) daily(offset, "resting_heart_rate_bpm", offset === 0 ? 64 : 60);
    recomputeBaselinesForDates(db, [day()], epoch);
    expect(entry("rhr")).toMatchObject({ valueToday: 64, mean30d: 60, sd30d: 1.5, validDays30d: 6, zScore30d: null });
    daily(-7, "resting_heart_rate_bpm", 60);
    recomputeBaselinesForDates(db, [day()], epoch);
    expect(entry("rhr").zScore30d).toBeCloseTo(4 / 1.5);
    db.prepare("DELETE FROM health_daily_metrics WHERE local_date = ?").run(day());
    recomputeBaselinesForDates(db, [day()], epoch);
    expect(entry("rhr")).toMatchObject({ valueToday: null, mean7d: 60, mean90d: 60, zScore30d: null });
    db.exec("DELETE FROM health_daily_metrics");
    expect(recomputeBaselinesForDates(db, [day()], epoch)).toMatchObject({ deletedDates: [day()], upsertedRows: 0 });
    expect(queryHealthBaselines(db, { asOfDate: day() }).entries).toEqual([]);
  });

  it("preserves earlier outer work when a multi-date baseline refresh fails after writing its first day", () => {
    db.exec("BEGIN IMMEDIATE");
    daily(-1, "resting_heart_rate_bpm", 60);
    daily(0, "resting_heart_rate_bpm", 65);
    db.exec(`CREATE TRIGGER refuse_day BEFORE INSERT ON health_baselines WHEN NEW.local_date = '${day()}'
      BEGIN SELECT RAISE(ABORT, 'injected baseline failure'); END`);
    expect(() => recomputeBaselinesForDates(db, [day(-1), day()], epoch)).toThrow(/injected baseline failure/);
    expect(db.isTransaction).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM health_baselines").get()?.n).toBe(0);
    db.exec("DROP TRIGGER refuse_day");
    expect(recomputeBaselinesForDates(db, [day()], epoch).upsertedRows).toBe(8);
    expect(entry("rhr").mean7d).toBe(60);
    db.exec("ROLLBACK");
    expect(queryHealthBaselines(db, { asOfDate: day() }).entries).toEqual([]);
  });

  it("rejects invalid protocol timestamps before upserting or removing a previously materialized day", () => {
    daily(0, "resting_heart_rate_bpm", 60);
    recomputeBaselinesForDates(db, [day()], epoch);
    const original = queryHealthBaselines(db, { asOfDate: day() });
    for (const invalid of [-1, 1.5, NaN]) {
      expect(() => recomputeBaselinesForDates(db, [day()], invalid)).toThrow();
      expect(queryHealthBaselines(db, { asOfDate: day() })).toEqual(original);
    }
    db.exec("DELETE FROM health_daily_metrics");
    expect(() => recomputeBaselinesForDates(db, [day()], -1)).toThrow();
    expect(queryHealthBaselines(db, { asOfDate: day() })).toEqual(original);
  });

  it("computes midpoint z-scores around midnight using raw overnight clusters and pruned-night fallbacks", () => {
    for (let offset = -8; offset <= 0; offset++) {
      const midpoint = offset === 0 ? -60 : offset % 2 === 0 ? 30 : -30;
      if (offset % 2 === 0) {
        segment(`night-${offset}`, offset, midpoint - 210, midpoint + 210);
        segment(`nap-${offset}`, offset, 840, 900);
        night(offset, 480, { sleep_start_ms: stamp(offset, midpoint - 210), sleep_end_ms: stamp(offset, 900) });
      } else {
        night(offset, 420, { sleep_start_ms: stamp(offset, midpoint - 210), sleep_end_ms: stamp(offset, midpoint + 210) });
      }
    }
    recomputeBaselinesForDates(db, [day()], epoch);
    const mid = entry("sleep_midpoint");
    expect(mid).toMatchObject({ valueToday: 1380, validDays30d: 8 });
    expect(formatMinutesAsLocalTime(mid.mean30d!)).toBe("00:00");
    expect(mid.sd30d).toBeCloseTo(30.04, 1);
    expect(mid.zScore30d).toBeCloseTo(-60 / mid.sd30d!, 6);
    expect(entry("sleep_dur").sd30d).toBeGreaterThanOrEqual(30);
  });

  it("honors the seven-day observation gap and suppresses physiological streaks during exactly three adaptation days", () => {
    const observed = new Map([[day(-8), "Asia/Shanghai"], [day(), "UTC"], [day(7), "Europe/Moscow"]]);
    expect(detectTimezoneGraceDates(observed, [day(8), day(), day(9), day(10), day(7)])).toEqual(new Set([day(7), day(8), day(9)]));
    for (let offset = -18; offset <= 3; offset++) {
      const timezone = offset < 0 ? "America/Los_Angeles" : "Asia/Shanghai";
      night(offset, 420, { primary_timezone: timezone });
      daily(offset, "resting_heart_rate_bpm", offset >= -1 ? 75 : 60, { timezone });
    }
    recomputeBaselinesForDates(db, [-2, -1, 0, 1, 2, 3].map(day), epoch);
    for (const offset of [0, 1, 2]) {
      expect(entry("rhr", offset).tzGraceActive).toBe(true);
      expect(assessHealthRecovery(db, day(offset))).toMatchObject({ tzGraceActive: true, jetLagSuppressed: true, anomalies: [] });
      expect(queryHealthBaselines(db, { asOfDate: day(offset) })).toMatchObject({ tzGraceActive: true, anomalies: [] });
    }
    const settled = assessHealthRecovery(db, day(3));
    expect(settled).toMatchObject({ tzGraceActive: false, jetLagSuppressed: false, recoverySignal: "strained" });
    expect(settled.anomalies).toContainEqual({ metric: "rhr", localDate: day(3), direction: "high", streakDays: 5 });
  });

  it("retains the observed total for a nap-only day without manufacturing an overnight duration, midpoint or deficit streak", () => {
    for (let offset = -12; offset <= -3; offset++) night(offset, 420);
    for (let offset = -2; offset <= 0; offset++) {
      night(offset, 240, { sleep_start_ms: stamp(offset, 480), sleep_end_ms: stamp(offset, 960) });
      segment(`morning-${offset}`, offset, 480, 600);
      segment(`afternoon-${offset}`, offset, 840, 960);
    }
    recomputeBaselinesForDates(db, [day(-2), day(-1), day()], epoch);
    expect(entry("sleep_dur").valueToday).toBeNull();
    expect(entry("sleep_midpoint").valueToday).toBeNull();
    expect(assessHealthRecovery(db, day()).anomalies).toEqual([]);
    expect(buildDailyHealthDigest(db, day(), ["sleep"]).today.sleep).toMatchObject({ totalAsleepMin: 240, midpointLocalTime: null });
  });

  it("requires fourteen days of observation even with four recent cardio workouts", () => {
    daily(0, "resting_heart_rate_bpm", 60);
    for (const offset of [-3, -2, -1, 0]) workout(`run-${offset}`, offset);
    recomputeBaselinesForDates(db, [day()], epoch);
    expect(entry("cardio_acwr").valueToday).toBeNull();
    workout("old", -13, 3600);
    recomputeBaselinesForDates(db, [day()], epoch);
    expect(entry("cardio_acwr").valueToday).toBeCloseTo(4 * 4 / 5);
  });

  it("keeps cardio TRIMP and strength set-RPE independent, excluding mirror, warmup and uncompleted logs", () => {
    for (const offset of [-21, -14, -7, 0]) {
      workout(`run-${offset}`, offset);
      if (offset % 2 === 0) hrPoint(`run-${offset}`, offset, 0, 150);
    }
    recomputeBaselinesForDates(db, [day()], epoch);
    const originalCardio = entry("cardio_acwr").valueToday;
    expect(originalCardio).toBeCloseTo(1);
    expect(entry("strength_acwr").valueToday).toBeNull();
    training("old", -14, { total_hard_sets: 2 }); // 2 × default 7.5.
    training("today", 0, { total_hard_sets: 70, rpe: 8 });
    exercise("squat", "today", "Squat", "squat", "legs");
    setRow("squat", 0, { rpe: 10 });
    setRow("squat", 1);
    setRow("squat", 2, { set_type: "warmup" });
    setRow("squat", 3, { completed: 0 });
    training("warmup-only", 0, { total_hard_sets: 99 });
    exercise("warmup", "warmup-only", "Press", "press", "shoulders");
    setRow("warmup", 0, { set_type: "warmup" });
    training("mirror", 0, { total_hard_sets: 100, fusion_method: "mirror_dedup" });
    workout("long-strength", 0, 36_000, { activity_type: "functional_strength_training" });
    recomputeBaselinesForDates(db, [day()], epoch);
    const strengthRatio = entry("strength_acwr").valueToday;
    expect(strengthRatio).toBeCloseTo(4 * 18 / (15 + 18), 8);
    expect(entry("cardio_acwr").valueToday).toBe(originalCardio);
    workout("long-run", 0, 7200);
    recomputeBaselinesForDates(db, [day()], epoch);
    expect(entry("strength_acwr").valueToday).toBe(strengthRatio);
    expect(entry("cardio_acwr").valueToday).toBeCloseTo(2);
    db.prepare("DELETE FROM health_workouts WHERE hk_uuid = ?").run("run--14");
    recomputeBaselinesForDates(db, [day()], epoch);
    expect(entry("cardio_acwr").valueToday).toBeNull();
  });
});

describe("recovery assessment and anomaly streaks", () => {
  it.each([
    ["rhr", 64, 60, 1.5, "high"], ["hrv_ln", 3.8, 4, -1.5, "low"],
    ["resp_rate", 17, 15, 1.8, "high"], ["wrist_temp", 36.5, 36, 1.8, "high"],
  ] as const)("requires consecutive qualifying days and a valid baseline for %s", (metric, value, mean, z, direction) => {
    baseline(-4, metric, value, mean, z);
    baseline(-2, metric, value, mean, z);
    expect(assessHealthRecovery(db, day(-2))).toMatchObject({ recoverySignal: "normal", anomalies: [] });
    baseline(-1, metric, value, mean, z, 7);
    const anomaly = { metric, direction, localDate: day(-1), streakDays: 2 };
    expect(assessHealthRecovery(db, day(-1))).toMatchObject({ recoverySignal: "strained", anomalyStreakDays: 2, anomalies: [anomaly] });
    expect(queryHealthBaselines(db, { asOfDate: day(-1), metrics: [metric] }).anomalies).toEqual([anomaly]);
    baseline(0, metric, value, mean, z, 6);
    expect(assessHealthRecovery(db, day())).toMatchObject({ recoverySignal: "insufficient_data", anomalies: [] });
  });

  it("requires an absolute RHR change and three consecutive absolute or relative short sleeps", () => {
    for (let offset = -2; offset <= 0; offset++) {
      baseline(offset, "rhr", 63.99, 60, 2.65);
      baseline(offset, "sleep_dur", offset === -2 ? 359 : 390, offset === -2 ? null : 451, 0, offset === -2 ? 0 : 7);
    }
    expect(assessHealthRecovery(db, day(-1)).anomalies).toEqual([]);
    expect(assessHealthRecovery(db, day())).toMatchObject({ recoverySignal: "strained", anomalyStreakDays: 3, anomalies: [
      { metric: "sleep_dur", localDate: day(), direction: "low", streakDays: 3 },
    ] });
  });

  it("keeps workload warnings independent of jet lag and requires physiological coverage for recovery status", () => {
    baseline(0, "rhr", 64, 60, 2, 7, true);
    baseline(-1, "rhr", 64, 60, 2);
    baseline(0, "cardio_acwr", 1.5, null, null, 0, true);
    baseline(0, "strength_acwr", 1.51, null, null, 0, true);
    const anomaly = { metric: "strength_acwr", localDate: day(), direction: "high", streakDays: 1 };
    expect(assessHealthRecovery(db, day())).toMatchObject({ recoverySignal: "strained", jetLagSuppressed: true, anomalies: [anomaly] });
    expect(assessHealthRecovery(db, day(), ["strength_acwr"])).toMatchObject({ recoverySignal: "insufficient_data", anomalies: [anomaly] });
    expect(queryHealthBaselines(db, { asOfDate: day(), metrics: ["rhr"] }).anomalies).toEqual([]);
  });

  it("requires a positive marker for optimal and falls back to normal on a single-day severe marker", () => {
    expect(assessHealthRecovery(db, day()).recoverySignal).toBe("insufficient_data");
    baseline(-3, "rhr", 60, 60, 0);
    expect(assessHealthRecovery(db, day(-3)).recoverySignal).toBe("normal");
    baseline(-2, "rhr", 58, 60, -0.5);
    baseline(-1, "hrv_ln", 4.1, 4, 0.5);
    baseline(0, "sleep_dur", 420, 419, 0);
    for (const offset of [-2, -1, 0]) expect(assessHealthRecovery(db, day(offset)).recoverySignal).toBe("optimal");
    baseline(-2, "wrist_temp", 36.3, 36, 1.2);
    baseline(-1, "sleep_dur", 350, 420, -2);
    baseline(0, "hrv_ln", 3.8, 4, -1);
    for (const offset of [-2, -1, 0]) expect(assessHealthRecovery(db, day(offset)).recoverySignal).toBe("normal");
  });
});

describe("daily health digest", () => {
  it("combines prior complete-day references, baseline deltas, recovery, workouts and the allowed profile", () => {
    for (let offset = -7; offset <= -1; offset++) {
      daily(offset, "spo2_pct", 96);
      daily(offset, "sleeping_wrist_temp_c", 36);
      daily(offset, "resting_heart_rate_bpm", 60);
    }
    daily(-30, "spo2_pct", 90);
    daily(-30, "sleeping_wrist_temp_c", 40);
    daily(-30, "resting_heart_rate_bpm", 68);
    daily(-31, "spo2_pct", 50);
    const measurements: [AppleHealthDailyMetricKeyV2, number][] = [
      ["steps", 5020], ["resting_heart_rate_bpm", 63], ["hrv_sdnn_ms", 45], ["vo2_max", 42],
      ["heart_rate_bpm", 86], ["bp_systolic_mmhg", 120], ["bp_diastolic_mmhg", 80], ["blood_glucose_mg_dl", 95],
      ["daylight_minutes", 41], ["mindful_minutes", 8], ["dietary_water_ml", 1200], ["state_of_mind_valence", -0.25],
    ];
    for (const [metric, value] of measurements) daily(0, metric, value);
    night(0, 420, { wrist_temp_c: 36.5, avg_spo2_pct: 98, avg_resp_rate: 15 });
    insert("health_activity_summaries", { source_device_id: "phone", local_date: day(), move_mode: "active_energy",
      active_energy_kcal: 320, exercise_min: 36, stand_hours: 9, is_paused: 0, computed_at: epoch });
    body("kg", "body_mass_kg", 64);
    body("cm", "height_cm", 170);
    body("bmi", "bmi", 22.1);
    body("fat", "body_fat_pct", 16);
    body("lean", "lean_body_mass_kg", 52);
    workout("older", -7, 3600, { activity_type: "outside_window_canary" });
    workout("future", 1, 3600, { activity_type: "future_canary" });
    for (let i = 0; i < 11; i++) workout(`recent-${i}`, -(i % 7), 600 + i);
    updateSubjectiveProfile(db, { expectedSubjectiveVersion: 0,
      goals: { add: [goal("active"), { ...goal("paused"), status: "paused" }] },
      injuries: { add: [injury("recovering"), { ...injury("resolved"), status: "resolved" }] },
      trainingSplit: "SPLIT_CANARY", preferredActivities: ["running"], dietNotes: "DIET_CANARY", customNotes: { add: [note("private")] },
      sleepPreference: { targetWakeTime: "07:00" },
    }, { now: epoch });
    refreshObjectiveProfile(db, epoch, { asOfDate: day() });
    recomputeBaselinesForDates(db, [day()], epoch);
    db.exec("PRAGMA query_only = ON");
    const digest = buildDailyHealthDigest(db, day(), APPLE_HEALTH_ALL_CATEGORIES);
    expect(digest.today).toMatchObject({
      activity: { steps: 5020, rings: { activeEnergyKcal: 320, exerciseMin: 36, standHours: 9, isPaused: false } },
      heart: { rhrBpm: 63, hrvMs: 45, vo2Max: 42, avgHrBpm: 86 },
      vitals: { respRate: 15, spo2Pct: 98, spo2Avg7d: 96, spo2Avg30d: 95.25,
        wristTempC: 36.5, wristTempMedian30d: 36, wristTempDeltaC: 0.5,
        bpSystolicMmhg: 120, bpDiastolicMmhg: 80, bloodGlucoseMgDl: 95 },
      sleep: { totalAsleepMin: 420, deepMin: 30, remMin: 60, coreMin: 330, efficiencyPct: 96, midpointLocalTime: "00:00" },
      body: { weightKg: 64, heightCm: 170, bmi: 22.1, bodyFatPct: 16, leanBodyMassKg: 52 },
      lifestyle: { daylightMin: 41, mindfulMin: 8, waterMl: 1200, stateOfMind: -0.25 },
    });
    expect(digest.baselines.entries.find(row => row.metric === "rhr")).toMatchObject({ delta7d: 3, delta30d: 2 });
    expect(digest.baselines.recovery).toEqual(assessHealthRecovery(db, day()));
    expect(digest.recentWorkouts).toHaveLength(10);
    expect(digest.recentWorkouts?.every(row => typeof row.localDate === "string" && row.localDate >= day(-6) && row.localDate <= day())).toBe(true);
    expect(digest.recentWorkouts?.[0]).toMatchObject({ localDate: day(), avgHrBpm: 150, maxHrBpm: 176 });
    expect(digest.profile).toMatchObject({
      objective: { latestWeightKg: 64, estimatedMaxHrBpm: 176, sleepMidpointBaseline30d: "00:00" },
      subjective: { activeGoals: [goal("active")], activeInjuries: [injury("recovering")],
        trainingSplit: "SPLIT_CANARY", preferredActivities: ["running"], sleepPreference: { targetWakeTime: "07:00" } },
    });
    expect(JSON.stringify(digest)).not.toMatch(/DIET_CANARY|NOTE_CANARY|outside_window_canary|future_canary/);
  });

  it("keeps partial grants identical after private readings, anomaly streaks, workouts and free text are added", () => {
    for (let offset = -8; offset <= 0; offset++) night(offset, 420);
    daily(0, "steps", 3200);
    updateSubjectiveProfile(db, { expectedSubjectiveVersion: 0, sleepPreference: { targetBedtime: "23:00" } }, { now: epoch });
    const refresh = () => {
      refreshObjectiveProfile(db, epoch, { asOfDate: day() });
      recomputeBaselinesForDates(db, [day(-1), day()], epoch);
    };
    refresh();
    const allowed = ["activity", "sleep", "activity", "unknown"] as AppleHealthAllCategory[];
    const before = buildDailyHealthDigest(db, day(), allowed);
    const empty = buildDailyHealthDigest(db, day(), []);
    for (let offset = -12; offset <= 0; offset++) daily(offset, "resting_heart_rate_bpm", offset >= -1 ? 75 : 60);
    daily(0, "blood_glucose_mg_dl", 117);
    daily(0, "dietary_water_ml", 905);
    body("private", "body_mass_kg", 74);
    workout("private-run", 0, 3600, { activity_type: "PRIVATE_WORKOUT_CANARY" });
    updateSubjectiveProfile(db, { expectedSubjectiveVersion: 1, goals: { add: [goal("private")] }, injuries: { add: [injury("private")] },
      trainingSplit: "PRIVATE_TRAINING_CANARY", preferredActivities: ["PRIVATE_ACTIVITY_CANARY"],
      dietNotes: "DIET_CANARY", customNotes: { add: [note("private")] },
    }, { now: epoch });
    refresh();
    db.exec("PRAGMA query_only = ON");
    expect(assessHealthRecovery(db, day()).recoverySignal).toBe("strained");
    const after = buildDailyHealthDigest(db, day(), allowed);
    expect(after).toEqual(before);
    expect(after.allowedCategories).toEqual(["activity", "sleep"]);
    expect(after.date).toBe(day());
    expect(Object.keys(after.today).sort()).toEqual(["activity", "sleep"]);
    expect(after).not.toHaveProperty("recentWorkouts");
    expect(after.baselines.entries.map(row => row.metric).sort()).toEqual(["sleep_dur", "sleep_midpoint"]);
    expect(after.baselines.recovery).toMatchObject({ recoverySignal: "optimal", anomalyReasons: [], anomalies: [] });
    expect(after.profile.subjective).toHaveProperty("sleepPreference", { targetBedtime: "23:00" });
    expect(JSON.stringify(after)).not.toMatch(/CANARY|rhr|hrv|wrist_temp|resp_rate|acwr|latestWeightKg|estimatedMaxHrBpm/);
    expect(buildDailyHealthDigest(db, day(), [])).toEqual(empty);
    expect(empty).toMatchObject({ allowedCategories: [], today: {}, baselines: {
      entries: [], recovery: { recoverySignal: "insufficient_data", anomalyReasons: [], anomalies: [] },
    } });
    const onlyWorkouts = buildDailyHealthDigest(db, day(), ["workouts"]);
    expect(onlyWorkouts.recentWorkouts?.[0]).toHaveProperty("activityType", "PRIVATE_WORKOUT_CANARY");
    expect(onlyWorkouts.recentWorkouts?.[0]).not.toHaveProperty("avgHrBpm");
    expect(onlyWorkouts.recentWorkouts?.[0]).not.toHaveProperty("maxHrBpm");
    expect(JSON.stringify(onlyWorkouts.profile)).not.toMatch(/CANARY|estimatedMaxHrBpm|latestWeightKg|sleepPreference/);
  });

  it("keeps unauthorized timezone jumps and recalculation timestamps out of permitted recovery and entries", () => {
    for (let offset = -12; offset <= 0; offset++) daily(offset, "resting_heart_rate_bpm", offset < -1 ? 60 : 75);
    recomputeBaselinesForDates(db, [day(-1), day()], epoch);
    const before = buildDailyHealthDigest(db, day(), ["heart"]);
    expect(before.baselines.recovery).toMatchObject({ recoverySignal: "strained", tzGraceActive: false, jetLagSuppressed: false });
    night(-1, 420, { primary_timezone: "America/Los_Angeles" });
    night(0, 420, { primary_timezone: "Asia/Shanghai" });
    recomputeBaselinesForDates(db, [day(-1), day()], epoch + 100);
    expect(queryHealthBaselines(db, { asOfDate: day() })).toMatchObject({ tzGraceActive: true, anomalies: [] });
    expect(buildDailyHealthDigest(db, day(), ["heart"])).toEqual(before);
  });

  it("keeps a cold sleep midpoint consistent when the migrated night has no timezone and only another category reports one", () => {
    for (let offset = -7; offset <= 0; offset++) night(offset, 420, { primary_timezone: null,
      sleep_start_ms: stamp(offset, -30), sleep_end_ms: stamp(offset, 390) });
    function sleepOnly(now: number) {
      refreshObjectiveProfile(db, now, { asOfDate: day() });
      recomputeBaselinesForDates(db, [day()], now);
      return buildDailyHealthDigest(db, day(), ["sleep"]);
    }
    const before = sleepOnly(epoch);
    expect(before.today.sleep?.midpointLocalTime).toBe("03:00");
    expect(before.baselines.entries.find(row => row.metric === "sleep_midpoint")).toMatchObject({
      valueToday: 180, mean7d: expect.closeTo(180, 6), validDays30d: 7, sd30d: 15,
    });
    expect(before.profile.objective.sleepMidpointBaseline30d).toBe("03:00");
    for (let offset = -7; offset <= 0; offset++) daily(offset, "resting_heart_rate_bpm", 60, { timezone: "Asia/Shanghai" });
    expect(sleepOnly(epoch + 100)).toEqual(before);
  });

  it("derives workouts-only cardio ratios and streaks without using denied heart rates or birth year", () => {
    for (const offset of [-21, -14, -7, -1, 0]) {
      workout(`run-${offset}`, offset, 3600, { avg_hr_bpm: offset < -1 ? 160 : 145, max_hr_bpm: 190 });
    }
    const dates = [day(-2), day(-1), day()];
    recomputeBaselinesForDates(db, dates, epoch);
    const before = buildDailyHealthDigest(db, day(), ["workouts"]);
    expect(before.baselines.entries.find(row => row.metric === "cardio_acwr")?.valueToday).toBeCloseTo(1.6);
    expect(before.baselines.recovery.anomalies).toEqual([{ metric: "cardio_acwr", direction: "high", localDate: day(), streakDays: 2 }]);
    for (let offset = -12; offset <= 0; offset++) daily(offset, "resting_heart_rate_bpm", 102);
    insert("health_characteristics", { source_device_id: "watch", birth_year: 1946, updated_at: epoch });
    recomputeBaselinesForDates(db, dates, epoch + 100);
    expect(buildDailyHealthDigest(db, day(), ["workouts"])).toEqual(before);
  });

  it("uses the age-free maximum HR cap for a heart-only grant while a full grant uses birth year", () => {
    workout("max-hr", 0, 600);
    hrPoint("max-hr", 0, 0, 245);
    hrPoint("max-hr", 0, 100, 245);
    refreshObjectiveProfile(db, epoch, { asOfDate: day() });
    const before = buildDailyHealthDigest(db, day(), ["heart"]);
    expect(before.profile.objective.estimatedMaxHrBpm).toBe(210);
    insert("health_characteristics", { source_device_id: "watch", birth_year: 1966, updated_at: epoch });
    refreshObjectiveProfile(db, epoch + 100, { asOfDate: day() });
    expect(buildDailyHealthDigest(db, day(), ["heart"])).toEqual(before);
    expect(buildDailyHealthDigest(db, day(), APPLE_HEALTH_ALL_CATEGORIES).profile.objective).toMatchObject({
      birthYear: 1966, estimatedMaxHrBpm: 181,
    });
  });
});
