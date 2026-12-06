import type { DatabaseSync } from "node:sqlite";
import {
  AppleHealthProfileActorSchema, AppleHealthProfileConflictSchema, AppleHealthProfilePatchRequestSchema,
  AppleHealthProfileRollbackRequestSchema, AppleHealthProfileSchema, HealthProfileObjectiveSchema,
  HealthProfileSubjectiveSchema, type AppleHealthProfile, type AppleHealthProfileActor,
  type AppleHealthProfileConflict, type AppleHealthProfilePatchRequest, type AppleHealthProfileRollbackRequest,
  type HealthProfileObjective, type HealthProfileSubjective,
} from "@kulo/protocol";
import { compact } from "../core/validation.js";
import {
  computeCircularSleepStats, computeEstimatedMaxHrBpm, computeLinearRollingStats, DAILY_SOURCE_ORDER_SQL,
  formatMinutesAsLocalTime, getNightMidpointMinutes, isCardioActivity, shiftLocalDate,
} from "./apple-health-baselines.js";
import { canonicalJson, groupBy, inHealthTransaction, withHealthReceipt } from "./apple-health-schema.js";

export const MAX_PROFILE_REVISIONS = 20;
export interface AppleHealthProfileReadOptions {
  includeRevisions?: boolean; includeRevisionSnapshots?: boolean; revisionLimit?: number;
}
export interface AppleHealthProfileWriteReceipt {
  ok: true; action: "profile_update" | "profile_rollback"; subjectiveVersion: number;
  targetVersion?: number; updatedAt: number; updatedBy: AppleHealthProfileActor; changeSummary: string;
}
export interface AppleHealthProfileMutationResult {
  profile: AppleHealthProfile; receipt: AppleHealthProfileWriteReceipt; replayed: boolean;
}

type ItemField = "goals" | "injuries" | "customNotes";
type ProfileErrorBody = AppleHealthProfileConflict
  | { error: "invalid_profile_patch" | "invalid_profile_rollback" | "idempotency_payload_mismatch"; message: string }
  | { error: "duplicate_profile_item_id" | "profile_item_not_found"; itemId: string; field: ItemField; message: string }
  | { error: "revision_expired"; targetVersion: number; oldestAvailableVersion: number; message: string }
  | { error: "revision_not_found"; targetVersion: number; currentSubjectiveVersion: number; message: string };

export class AppleHealthProfileError extends Error {
  constructor(readonly status: number, readonly body: ProfileErrorBody & Record<string, unknown> & { message?: string }) {
    super(body.message ?? body.error);
    this.name = "AppleHealthProfileError";
  }
}

const sShape = HealthProfileSubjectiveSchema.shape;
const storedSubjective = HealthProfileSubjectiveSchema.extend({
  goals: sShape.goals.default([]), injuries: sShape.injuries.default([]),
  preferredActivities: sShape.preferredActivities.default([]), customNotes: sShape.customNotes.default([]),
});
const storedObjective = HealthProfileObjectiveSchema.extend({
  recomputedAt: HealthProfileObjectiveSchema.shape.recomputedAt.default(0),
});
const storedProfile = AppleHealthProfileSchema.extend({ subjective: storedSubjective, objective: storedObjective });
const round1 = (v: number) => Math.round(v * 10) / 10;

function readRevisions(db: DatabaseSync, opts: AppleHealthProfileReadOptions) {
  const req = opts.revisionLimit ?? MAX_PROFILE_REVISIONS;
  const limit = Number.isNaN(req) ? MAX_PROFILE_REVISIONS : Math.min(MAX_PROFILE_REVISIONS, Math.max(0, Math.trunc(req)));
  const snap = opts.includeRevisionSnapshots === true;
  const rows = db.prepare(`SELECT version, changed_by AS changedBy, change_summary AS changeSummary,
    created_at AS createdAt ${snap ? ", subjective_json" : ""}
    FROM health_profile_revisions ORDER BY version DESC LIMIT ?`).all(limit);
  return rows.map(({ subjective_json, ...rev }) =>
    (snap ? { ...rev, subjective: storedSubjective.parse(JSON.parse(String(subjective_json))) } : rev));
}

export function readHealthProfile(db: DatabaseSync, opts: AppleHealthProfileReadOptions = {}): AppleHealthProfile {
  return inHealthTransaction(db, () => {
    const row = db.prepare("SELECT * FROM health_profile WHERE id = 1").get();
    return storedProfile.parse({
      subjective: JSON.parse(String(row?.subjective_json ?? "{}")), objective: JSON.parse(String(row?.objective_json ?? "{}")),
      subjectiveVersion: row?.subjective_version ?? 0, objectiveVersion: row?.objective_version ?? 0,
      updatedAt: row?.updated_at ?? 0, updatedBy: row?.updated_by ?? "system",
      ...(opts.includeRevisions === false ? {} : { revisions: readRevisions(db, opts) }),
    });
  }, true);
}

function bodyMeasurements(db: DatabaseSync, date: string) {
  const rows = db.prepare(`SELECT metric, value FROM (
    SELECT metric, value, ROW_NUMBER() OVER (PARTITION BY metric ORDER BY measured_at_ms DESC, hk_uuid DESC) AS rank
    FROM health_body_samples WHERE local_date <= ? AND metric IN ('body_mass_kg', 'body_fat_pct', 'height_cm', 'bmi')
  ) WHERE rank = 1`).all(date);
  const body = new Map(rows.map((r) => [String(r.metric), Number(r.value)]));
  const w = body.get("body_mass_kg"), h = body.get("height_cm");
  const derivedBmi = w !== undefined && h !== undefined && h > 0 ? round1(w / ((h / 100) ** 2)) : undefined;
  return { latestWeightKg: w, latestHeightCm: h, latestBodyFatPct: body.get("body_fat_pct"), latestBmi: body.get("bmi") ?? derivedBmi };
}

function heartBaselines(db: DatabaseSync, from: string, to: string) {
  const rows = db.prepare(`SELECT metric, value FROM (
    SELECT metric, COALESCE(avg_value, latest_value, sum_value) AS value,
      ROW_NUMBER() OVER (PARTITION BY local_date, metric ORDER BY ${DAILY_SOURCE_ORDER_SQL}) AS rank
    FROM health_daily_metrics WHERE local_date BETWEEN ? AND ? AND metric IN ('resting_heart_rate_bpm', 'hrv_sdnn_ms')
  ) WHERE rank = 1 AND value IS NOT NULL`).all(from, to);
  const rhr: number[] = [], logHrv: number[] = [];
  for (const r of rows) {
    const v = Number(r.value);
    if (r.metric === "resting_heart_rate_bpm") rhr.push(v);
    else if (v > 0) logHrv.push(Math.log(v));
  }
  const rhrMean = computeLinearRollingStats(rhr, 0).mean, hrvMean = computeLinearRollingStats(logHrv, 0).mean;
  return {
    rhrBaseline30d: rhrMean === null ? undefined : round1(rhrMean),
    hrvBaseline30d: hrvMean === null ? undefined : round1(Math.exp(hrvMean)),
  };
}

function estimatedMaxHr(db: DatabaseSync, date: string, birthYear: number | undefined) {
  const from = shiftLocalDate(date, -89);
  let rows = db.prepare("SELECT hr_bpm AS value FROM health_workout_hr_samples WHERE local_date BETWEEN ? AND ? AND hr_bpm > 30 AND hr_bpm <= 260").all(from, date);
  if (!rows.length) {
    rows = db.prepare(
      "SELECT max_hr_bpm AS value FROM health_workouts WHERE local_date BETWEEN ? AND ? AND max_hr_bpm > 30 AND max_hr_bpm <= 260",
    ).all(from, date);
  }
  return computeEstimatedMaxHrBpm(rows.map((r) => Number(r.value)), birthYear, Number(date.slice(0, 4)));
}

function sleepBaseline(db: DatabaseSync, from: string, to: string) {
  type Seg = Parameters<typeof getNightMidpointMinutes>[0][number];
  type Night = NonNullable<Parameters<typeof getNightMidpointMinutes>[1]>;
  const segments = db.prepare(`SELECT local_wake_date AS date, start_ms AS startMs, end_ms AS endMs, stage, timezone
    FROM health_sleep_segments WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date, start_ms, hk_uuid`)
    .all(from, to) as (Seg & { date: string })[];
  const nights = db.prepare(`SELECT local_wake_date AS date, sleep_start_ms AS startMs, sleep_end_ms AS endMs,
    total_asleep_sec AS totalAsleepSec, primary_timezone AS timezone
    FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ?`).all(from, to) as (Night & { date: string })[];
  const byDate = groupBy(segments, (s) => s.date), byNight = new Map(nights.map((n) => [n.date, n]));
  const mins: number[] = [];
  for (const d of new Set([...byDate.keys(), ...byNight.keys()])) {
    const mid = getNightMidpointMinutes(byDate.get(d) ?? [], byNight.get(d));
    if (mid !== null) mins.push(mid);
  }
  const mean = computeCircularSleepStats(mins).meanMin;
  return mean === null ? undefined : formatMinutesAsLocalTime(mean);
}

function trainingFields(db: DatabaseSync, date: string) {
  const from = shiftLocalDate(date, -27);
  const workouts = db.prepare(
    "SELECT activity_type, SUM(duration_sec) AS seconds FROM health_workouts WHERE local_date BETWEEN ? AND ? AND duration_sec > 0 GROUP BY activity_type",
  ).all(from, date);
  const cardioMin = round1(workouts.reduce((t, r) => t + (isCardioActivity(String(r.activity_type)) ? Number(r.seconds) : 0), 0) / 60 / 4);
  const workingSets = `FROM health_training_sessions s JOIN health_training_exercises e ON e.session_id = s.id
    JOIN health_training_sets t ON t.exercise_id = e.id WHERE COALESCE(s.fusion_method, '') != 'mirror_dedup' AND t.completed = 1 AND t.set_type != 'warmup'`;
  const groups = db.prepare(`SELECT TRIM(e.muscle_group) AS muscle, COUNT(*) / 4.0 AS weeklySets ${workingSets}
    AND s.local_date BETWEEN ? AND ? AND TRIM(e.muscle_group) != '' GROUP BY TRIM(e.muscle_group)`).all(from, date);
  const lifts = db.prepare(`WITH eligible AS (
    SELECT COALESCE(e.canonical_name, e.raw_name) AS name, s.local_date AS date,
      COALESCE(t.e1rm_kg, CASE WHEN t.reps BETWEEN 1 AND 12 THEN t.weight_kg * (1 + t.reps / 30.0) END) AS value
    ${workingSets} AND t.set_type IN ('working', 'failure', 'amrap') AND s.local_date <= ?
  ), ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY name ORDER BY value DESC, date DESC) AS rank FROM eligible WHERE TRIM(name) != '' AND value >= 0)
  SELECT name, value, date FROM ranked WHERE rank = 1`).all(date);
  return {
    weeklyCardioMinutesAvg4w: cardioMin > 0 ? cardioMin : undefined,
    weeklyHardSetsByMuscle4w: groups.length ? Object.fromEntries(groups.map((r) => [String(r.muscle), Number(r.weeklySets)])) : undefined,
    keyLiftE1rmKg: lifts.length ? Object.fromEntries(lifts.map((r) => [String(r.name), { value: Number(r.value), date: String(r.date) }])) : undefined,
  };
}

export function refreshObjectiveProfile(db: DatabaseSync, now = Date.now(), opts: { asOfDate?: string } = {}): AppleHealthProfile {
  return inHealthTransaction(db, () => {
    const date = opts.asOfDate ?? new Date(now).toISOString().slice(0, 10), from = shiftLocalDate(date, -29);
    const row = db.prepare(`SELECT
      (SELECT birth_year FROM health_characteristics WHERE birth_year IS NOT NULL ORDER BY updated_at DESC, source_device_id ASC LIMIT 1) AS birthYear,
      (SELECT biological_sex FROM health_characteristics WHERE biological_sex IS NOT NULL
        ORDER BY updated_at DESC, source_device_id ASC LIMIT 1) AS biologicalSex`).get()!;
    const birthYear = row.birthYear == null ? undefined : Number(row.birthYear);
    const objective: HealthProfileObjective = HealthProfileObjectiveSchema.parse({
      birthYear, biologicalSex: row.biologicalSex ?? undefined, ...bodyMeasurements(db, date),
      estimatedMaxHrBpm: estimatedMaxHr(db, date, birthYear), ...heartBaselines(db, from, date),
      sleepMidpointBaseline30d: sleepBaseline(db, from, date), ...trainingFields(db, date), recomputedAt: now,
    });
    const prev = db.prepare("SELECT objective_json FROM health_profile WHERE id = 1").get();
    const old = storedObjective.parse(JSON.parse(String(prev?.objective_json ?? "{}")));
    const changed = canonicalJson({ ...old, recomputedAt: now }) !== canonicalJson(objective);
    db.prepare(`INSERT INTO health_profile(id, objective_json, objective_version, updated_at) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET objective_json = excluded.objective_json,
      objective_version = health_profile.objective_version + excluded.objective_version,
      updated_at = CASE WHEN excluded.objective_version = 1 THEN excluded.updated_at ELSE health_profile.updated_at END,
      updated_by = CASE WHEN excluded.objective_version = 1 THEN 'system' ELSE health_profile.updated_by END`)
      .run(JSON.stringify(objective), Number(changed), changed ? now : 0);
    return readHealthProfile(db);
  });
}

interface ElementChanges<T extends { id: string }> {
  removeIds?: string[]; update?: { id: string; patch: Partial<Omit<T, "id">> }[]; add?: T[];
}

function patchItems<T extends { id: string; updatedAt?: number }>(
  field: ItemField, current: T[], changes: ElementChanges<T> | undefined, now: number, summary: string[],
): T[] {
  if (!changes) return current;
  const { add = [], update = [], removeIds = [] } = changes;
  for (const batch of [add, update]) {
    if (new Set(batch.map((i) => i.id)).size !== batch.length) {
      throw new AppleHealthProfileError(400, { error: "invalid_profile_patch", message: "Repeated IDs in the same operation." });
    }
  }
  const items = new Map(current.map((i) => [i.id, i])), label = field === "customNotes" ? "custom_notes" : field;
  for (const id of removeIds) items.delete(id);
  if (current.length - items.size) summary.push(`removed_${label}_${current.length - items.size}`);
  for (const { id, patch } of update) {
    const item = items.get(id);
    if (!item) throw new AppleHealthProfileError(404, { error: "profile_item_not_found", itemId: id, field, message: "The item to update does not exist." });
    const updated = { ...item, ...compact(patch), id };
    if (field !== "injuries") updated.updatedAt = patch.updatedAt ?? now;
    items.set(id, updated);
  }
  if (update.length) summary.push(`updated_${label}_${update.length}`);
  for (const item of add) {
    if (items.has(item.id)) {
      throw new AppleHealthProfileError(409, {
        error: "duplicate_profile_item_id", itemId: item.id, field, message: "An item with that ID already exists.",
      });
    }
    items.set(item.id, item);
  }
  if (add.length) summary.push(`added_${label}_${add.length}`);
  return [...items.values()];
}

type Change = { subjective: HealthProfileSubjective; changeSummary: string; targetVersion?: number };

function patchSubjective(current: HealthProfileSubjective, patch: AppleHealthProfilePatchRequest, now: number): Change {
  const summary: string[] = [];
  const next: HealthProfileSubjective = {
    ...current,
    goals: patchItems("goals", current.goals, patch.goals, now, summary),
    injuries: patchItems("injuries", current.injuries, patch.injuries, now, summary),
    customNotes: patchItems("customNotes", current.customNotes, patch.customNotes, now, summary),
  };
  for (const [f, label] of [["trainingSplit", "training_split"], ["sleepPreference", "sleep_preference"], ["dietNotes", "diet_notes"]] as const) {
    if (patch[f] === undefined) continue;
    if (patch[f] === null) delete next[f]; else Object.assign(next, { [f]: patch[f] });
    summary.push(`updated_${label}`);
  }
  if (patch.preferredActivities !== undefined) { next.preferredActivities = patch.preferredActivities ?? []; summary.push("updated_preferred_activities"); }
  const detail = summary.join(",");
  return {
    subjective: HealthProfileSubjectiveSchema.parse(next),
    changeSummary: detail.length > 160 ? "updated_multiple_profile_fields" : detail || "updated_profile",
  };
}

type MutationOptions = { actor?: AppleHealthProfileActor; now?: number };

function mutateSubjective(
  db: DatabaseSync, action: AppleHealthProfileWriteReceipt["action"],
  request: AppleHealthProfilePatchRequest | AppleHealthProfileRollbackRequest,
  opts: MutationOptions, change: (current: AppleHealthProfile, now: number) => Change,
): AppleHealthProfileMutationResult {
  const parsedActor = AppleHealthProfileActorSchema.safeParse(opts.actor ?? "owner_web"), now = opts.now ?? Date.now();
  if (!parsedActor.success || !Number.isSafeInteger(now) || now < 0) {
    throw new AppleHealthProfileError(400, {
      error: action === "profile_update" ? "invalid_profile_patch" : "invalid_profile_rollback",
      message: "Invalid profile actor or timestamp.",
    });
  }
  const actor = parsedActor.data, { idempotencyKey, ...payload } = request;
  return inHealthTransaction(db, () => {
    const hashPayload = action === "profile_update" ? { action, actor, patch: payload } : { action, actor, ...payload };
    const { replayed, result: receipt } = withHealthReceipt<AppleHealthProfileWriteReceipt>(db, {
      key: idempotencyKey, action, payload: hashPayload, now,
      onConflict: () => {
        throw new AppleHealthProfileError(409, {
          error: "idempotency_payload_mismatch",
          message: "This idempotency key is already bound to a different request.",
        });
      },
    }, () => {
      const current = readHealthProfile(db, { includeRevisions: false });
      if (request.expectedSubjectiveVersion !== undefined && request.expectedSubjectiveVersion !== current.subjectiveVersion) {
        throw new AppleHealthProfileError(409, AppleHealthProfileConflictSchema.parse({
          error: "profile_version_conflict", currentSubjectiveVersion: current.subjectiveVersion, profile: readHealthProfile(db),
        }));
      }
      const { subjective, changeSummary, targetVersion } = change(current, now);
      const json = JSON.stringify(subjective), version = current.subjectiveVersion + 1;
      db.prepare(`INSERT INTO health_profile(id, subjective_json, subjective_version, updated_at, updated_by) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET subjective_json = excluded.subjective_json, subjective_version = excluded.subjective_version,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by`).run(json, version, now, actor);
      db.prepare("INSERT INTO health_profile_revisions(version, subjective_json, changed_by, change_summary, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(version, json, actor, changeSummary, now);
      db.prepare("DELETE FROM health_profile_revisions WHERE version NOT IN (SELECT version FROM health_profile_revisions ORDER BY version DESC LIMIT ?)")
        .run(MAX_PROFILE_REVISIONS);
      return { ok: true, action, subjectiveVersion: version, updatedAt: now, updatedBy: actor, changeSummary, ...compact({ targetVersion }) };
    });
    return { profile: readHealthProfile(db), receipt, replayed };
  });
}

export function updateSubjectiveProfile(db: DatabaseSync, input: AppleHealthProfilePatchRequest, opts: MutationOptions = {}): AppleHealthProfileMutationResult {
  const r = AppleHealthProfilePatchRequestSchema.safeParse(input);
  if (!r.success) throw new AppleHealthProfileError(400, { error: "invalid_profile_patch", message: r.error.message });
  return mutateSubjective(db, "profile_update", r.data, opts, (cur, now) => patchSubjective(cur.subjective, r.data, now));
}

export function rollbackSubjectiveProfile(db: DatabaseSync, input: AppleHealthProfileRollbackRequest, opts: MutationOptions = {}): AppleHealthProfileMutationResult {
  const r = AppleHealthProfileRollbackRequestSchema.safeParse(input);
  if (!r.success) throw new AppleHealthProfileError(400, { error: "invalid_profile_rollback", message: r.error.message });
  const { targetVersion } = r.data;
  return mutateSubjective(db, "profile_rollback", r.data, opts, (cur) => {
    if (targetVersion > cur.subjectiveVersion) {
      throw new AppleHealthProfileError(404, {
        error: "revision_not_found", targetVersion,
        currentSubjectiveVersion: cur.subjectiveVersion, message: "The requested version does not exist.",
      });
    }
    const row = db.prepare("SELECT subjective_json FROM health_profile_revisions WHERE version = ?").get(targetVersion);
    if (!row && !(targetVersion === 0 && cur.subjectiveVersion <= MAX_PROFILE_REVISIONS)) {
      const oldest = db.prepare("SELECT MIN(version) AS version FROM health_profile_revisions").get();
      throw new AppleHealthProfileError(404, {
        error: "revision_expired", targetVersion, oldestAvailableVersion: Number(oldest?.version ?? cur.subjectiveVersion),
        message: "The requested revision is no longer retained.",
      });
    }
    return {
      targetVersion,
      subjective: storedSubjective.parse(JSON.parse(String(row?.subjective_json ?? "{}"))),
      changeSummary: `rolled_back_to_v${targetVersion}`,
    };
  });
}
