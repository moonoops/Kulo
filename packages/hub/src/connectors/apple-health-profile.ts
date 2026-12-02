import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  AppleHealthProfileActorSchema, AppleHealthProfileConflictSchema, AppleHealthProfilePatchRequestSchema,
  AppleHealthProfileRollbackRequestSchema, AppleHealthProfileSchema, HealthProfileObjectiveSchema,
  HealthProfileSubjectiveSchema, type AppleHealthProfile, type AppleHealthProfileActor,
  type AppleHealthProfileConflict, type AppleHealthProfilePatchRequest, type AppleHealthProfileRollbackRequest,
  type HealthProfileObjective, type HealthProfileSubjective,
} from "@kulo/protocol";
import {
  computeCircularSleepStats, computeEstimatedMaxHrBpm, computeLinearRollingStats, DAILY_SOURCE_ORDER_SQL,
  formatMinutesAsLocalTime, getNightMidpointMinutes, isCardioActivity, shiftLocalDate,
} from "./apple-health-baselines.js";

export const MAX_PROFILE_REVISIONS = 20;

export interface AppleHealthProfileReadOptions {
  includeRevisions?: boolean;
  includeRevisionSnapshots?: boolean;
  revisionLimit?: number;
}

export interface AppleHealthProfileWriteReceipt {
  ok: true;
  action: "profile_update" | "profile_rollback";
  subjectiveVersion: number;
  targetVersion?: number;
  updatedAt: number;
  updatedBy: AppleHealthProfileActor;
  changeSummary: string;
}

export interface AppleHealthProfileMutationResult {
  profile: AppleHealthProfile;
  receipt: AppleHealthProfileWriteReceipt;
  replayed: boolean;
}

type ItemField = "goals" | "injuries" | "customNotes";
type InvalidRequest = "invalid_profile_patch" | "invalid_profile_rollback";
type ProfileErrorBody = AppleHealthProfileConflict
  | { error: InvalidRequest | "idempotency_payload_mismatch"; message: string }
  | { error: "duplicate_profile_item_id" | "profile_item_not_found"; itemId: string; field: ItemField; message: string }
  | { error: "revision_expired"; targetVersion: number; oldestAvailableVersion: number; message: string }
  | { error: "revision_not_found"; targetVersion: number; currentSubjectiveVersion: number; message: string };

export class AppleHealthProfileError extends Error {
  constructor(readonly status: number, readonly body: ProfileErrorBody & Record<string, unknown> & { message?: string }) {
    super(body.message ?? body.error);
    this.name = "AppleHealthProfileError";
  }
}

const fields = HealthProfileSubjectiveSchema.shape;
const storedSubjective = HealthProfileSubjectiveSchema.extend({
  goals: fields.goals.default([]), injuries: fields.injuries.default([]),
  preferredActivities: fields.preferredActivities.default([]), customNotes: fields.customNotes.default([]),
});
const storedObjective = HealthProfileObjectiveSchema.extend({
  recomputedAt: HealthProfileObjectiveSchema.shape.recomputedAt.default(0),
});
const storedProfile = AppleHealthProfileSchema.extend({ subjective: storedSubjective, objective: storedObjective });

function inTransaction<T>(db: DatabaseSync, work: () => T, readOnly = false): T {
  const nested = db.isTransaction;
  if (nested && readOnly) return work();
  db.exec(nested ? "SAVEPOINT health_profile_write" : readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec(nested ? "RELEASE health_profile_write" : "COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? "ROLLBACK TO health_profile_write; RELEASE health_profile_write" : "ROLLBACK");
    throw error;
  }
}

function readRevisions(db: DatabaseSync, options: AppleHealthProfileReadOptions) {
  const requested = options.revisionLimit ?? MAX_PROFILE_REVISIONS;
  const limit = Number.isNaN(requested) ? MAX_PROFILE_REVISIONS : Math.min(MAX_PROFILE_REVISIONS, Math.max(0, Math.trunc(requested)));
  const snapshot = options.includeRevisionSnapshots === true;
  const rows = db.prepare(`SELECT version, changed_by AS changedBy, change_summary AS changeSummary,
    created_at AS createdAt ${snapshot ? ", subjective_json" : ""}
    FROM health_profile_revisions ORDER BY version DESC LIMIT ?`).all(limit);
  return rows.map(({ subjective_json, ...revision }) => snapshot
    ? { ...revision, subjective: storedSubjective.parse(JSON.parse(String(subjective_json))) } : revision);
}

export function readHealthProfile(db: DatabaseSync, options: AppleHealthProfileReadOptions = {}): AppleHealthProfile {
  // A deferred read transaction keeps the profile and its revision list in the same SQLite snapshot.
  return inTransaction(db, () => {
    const row = db.prepare("SELECT * FROM health_profile WHERE id = 1").get();
    return storedProfile.parse({
      subjective: JSON.parse(String(row?.subjective_json ?? "{}")), objective: JSON.parse(String(row?.objective_json ?? "{}")),
      subjectiveVersion: row?.subjective_version ?? 0, objectiveVersion: row?.objective_version ?? 0,
      updatedAt: row?.updated_at ?? 0, updatedBy: row?.updated_by ?? "system",
      ...(options.includeRevisions === false ? {} : { revisions: readRevisions(db, options) }),
    });
  }, true);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const record = entry as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
  });
}

const round1 = (value: number) => Math.round(value * 10) / 10;

function bodyMeasurements(db: DatabaseSync, date: string) {
  const rows = db.prepare(`SELECT metric, value FROM (
    SELECT metric, value, ROW_NUMBER() OVER (PARTITION BY metric ORDER BY measured_at_ms DESC, hk_uuid DESC) AS rank
    FROM health_body_samples WHERE local_date <= ? AND metric IN ('body_mass_kg', 'body_fat_pct', 'height_cm', 'bmi')
  ) WHERE rank = 1`).all(date);
  const body = new Map(rows.map(row => [String(row.metric), Number(row.value)]));
  const latestWeightKg = body.get("body_mass_kg");
  const latestHeightCm = body.get("height_cm");
  const derivedBmi = latestWeightKg !== undefined && latestHeightCm !== undefined && latestHeightCm > 0
    ? round1(latestWeightKg / ((latestHeightCm / 100) ** 2)) : undefined;
  return { latestWeightKg, latestHeightCm, latestBodyFatPct: body.get("body_fat_pct"), latestBmi: body.get("bmi") ?? derivedBmi };
}

function heartBaselines(db: DatabaseSync, from: string, to: string) {
  const rows = db.prepare(`SELECT metric, value FROM (
    SELECT metric, COALESCE(avg_value, latest_value, sum_value) AS value,
      ROW_NUMBER() OVER (PARTITION BY local_date, metric ORDER BY ${DAILY_SOURCE_ORDER_SQL}) AS rank
    FROM health_daily_metrics WHERE local_date BETWEEN ? AND ? AND metric IN ('resting_heart_rate_bpm', 'hrv_sdnn_ms')
  ) WHERE rank = 1 AND value IS NOT NULL`).all(from, to);
  const rhr: number[] = [];
  const logHrv: number[] = [];
  for (const row of rows) {
    const value = Number(row.value);
    if (row.metric === "resting_heart_rate_bpm") rhr.push(value);
    else if (value > 0) logHrv.push(Math.log(value));
  }
  const rhrMean = computeLinearRollingStats(rhr, 0).mean;
  const hrvMean = computeLinearRollingStats(logHrv, 0).mean;
  return {
    rhrBaseline30d: rhrMean === null ? undefined : round1(rhrMean),
    hrvBaseline30d: hrvMean === null ? undefined : round1(Math.exp(hrvMean)),
  };
}

function estimatedMaxHr(db: DatabaseSync, date: string, birthYear: number | undefined) {
  const from = shiftLocalDate(date, -89);
  let rows = db.prepare(`SELECT hr_bpm AS value FROM health_workout_hr_samples
    WHERE local_date BETWEEN ? AND ? AND hr_bpm > 30 AND hr_bpm <= 260`).all(from, date);
  if (!rows.length) rows = db.prepare(`SELECT max_hr_bpm AS value FROM health_workouts
    WHERE local_date BETWEEN ? AND ? AND max_hr_bpm > 30 AND max_hr_bpm <= 260`).all(from, date);
  return computeEstimatedMaxHrBpm(rows.map(row => Number(row.value)), birthYear, Number(date.slice(0, 4)));
}

function sleepBaseline(db: DatabaseSync, from: string, to: string) {
  type Segment = Parameters<typeof getNightMidpointMinutes>[0][number];
  type Night = NonNullable<Parameters<typeof getNightMidpointMinutes>[1]>;
  const segments = db.prepare(`SELECT local_wake_date AS date, start_ms AS startMs, end_ms AS endMs, stage, timezone
    FROM health_sleep_segments WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date, start_ms, hk_uuid`)
    .all(from, to) as (Segment & { date: string })[];
  const nights = db.prepare(`SELECT local_wake_date AS date, sleep_start_ms AS startMs, sleep_end_ms AS endMs,
    total_asleep_sec AS totalAsleepSec, primary_timezone AS timezone
    FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ?`).all(from, to) as (Night & { date: string })[];
  const byDate = new Map<string, Segment[]>();
  for (const segment of segments) {
    const group = byDate.get(segment.date);
    if (group) group.push(segment);
    else byDate.set(segment.date, [segment]);
  }
  const byNight = new Map(nights.map(night => [night.date, night]));
  const minutes: number[] = [];
  for (const date of new Set([...byDate.keys(), ...byNight.keys()])) {
    const midpoint = getNightMidpointMinutes(byDate.get(date) ?? [], byNight.get(date));
    if (midpoint !== null) minutes.push(midpoint);
  }
  const mean = computeCircularSleepStats(minutes).meanMin;
  return mean === null ? undefined : formatMinutesAsLocalTime(mean);
}

function trainingFields(db: DatabaseSync, date: string) {
  const from = shiftLocalDate(date, -27);
  const workouts = db.prepare(`SELECT activity_type, SUM(duration_sec) AS seconds FROM health_workouts
    WHERE local_date BETWEEN ? AND ? AND duration_sec > 0 GROUP BY activity_type`).all(from, date);
  const seconds = workouts.reduce((total, row) => total + (isCardioActivity(String(row.activity_type)) ? Number(row.seconds) : 0), 0);
  const cardioMinutes = round1(seconds / 60 / 4);
  const workingSets = `FROM health_training_sessions s JOIN health_training_exercises e ON e.session_id = s.id
    JOIN health_training_sets t ON t.exercise_id = e.id
    WHERE COALESCE(s.fusion_method, '') != 'mirror_dedup' AND t.completed = 1 AND t.set_type != 'warmup'`;
  const groups = db.prepare(`SELECT TRIM(e.muscle_group) AS muscle, COUNT(*) / 4.0 AS weeklySets ${workingSets}
    AND s.local_date BETWEEN ? AND ? AND TRIM(e.muscle_group) != '' GROUP BY TRIM(e.muscle_group)`).all(from, date);
  const lifts = db.prepare(`WITH eligible AS (
    SELECT COALESCE(e.canonical_name, e.raw_name) AS name, s.local_date AS date,
      COALESCE(t.e1rm_kg, CASE WHEN t.reps BETWEEN 1 AND 12 THEN t.weight_kg * (1 + t.reps / 30.0) END) AS value
    ${workingSets} AND t.set_type IN ('working', 'failure', 'amrap') AND s.local_date <= ?
  ), ranked AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY name ORDER BY value DESC, date DESC) AS rank
    FROM eligible WHERE TRIM(name) != '' AND value >= 0
  ) SELECT name, value, date FROM ranked WHERE rank = 1`).all(date);
  return {
    weeklyCardioMinutesAvg4w: cardioMinutes > 0 ? cardioMinutes : undefined,
    weeklyHardSetsByMuscle4w: groups.length ? Object.fromEntries(groups.map(r => [String(r.muscle), Number(r.weeklySets)])) : undefined,
    keyLiftE1rmKg: lifts.length ? Object.fromEntries(lifts.map(r => [String(r.name), { value: Number(r.value), date: String(r.date) }])) : undefined,
  };
}

export function refreshObjectiveProfile(db: DatabaseSync, now = Date.now(), options: { asOfDate?: string } = {}): AppleHealthProfile {
  return inTransaction(db, () => {
    const date = options.asOfDate ?? new Date(now).toISOString().slice(0, 10);
    const from = shiftLocalDate(date, -29);
    const row = db.prepare(`SELECT
      (SELECT birth_year FROM health_characteristics WHERE birth_year IS NOT NULL
        ORDER BY updated_at DESC, source_device_id ASC LIMIT 1) AS birthYear,
      (SELECT biological_sex FROM health_characteristics WHERE biological_sex IS NOT NULL
        ORDER BY updated_at DESC, source_device_id ASC LIMIT 1) AS biologicalSex`).get()!;
    const birthYear = row.birthYear == null ? undefined : Number(row.birthYear);
    const objective: HealthProfileObjective = HealthProfileObjectiveSchema.parse({
      birthYear, biologicalSex: row.biologicalSex ?? undefined, ...bodyMeasurements(db, date),
      estimatedMaxHrBpm: estimatedMaxHr(db, date, birthYear), ...heartBaselines(db, from, date),
      sleepMidpointBaseline30d: sleepBaseline(db, from, date), ...trainingFields(db, date), recomputedAt: now,
    });
    const previous = db.prepare("SELECT objective_json FROM health_profile WHERE id = 1").get();
    const old = storedObjective.parse(JSON.parse(String(previous?.objective_json ?? "{}")));
    const changed = canonicalJson({ ...old, recomputedAt: now }) !== canonicalJson(objective);
    db.prepare(`INSERT INTO health_profile(id, objective_json, objective_version, updated_at)
      VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET objective_json = excluded.objective_json,
      objective_version = health_profile.objective_version + excluded.objective_version,
      updated_at = CASE WHEN excluded.objective_version = 1 THEN excluded.updated_at ELSE health_profile.updated_at END,
      updated_by = CASE WHEN excluded.objective_version = 1 THEN 'system' ELSE health_profile.updated_by END`)
      .run(JSON.stringify(objective), Number(changed), changed ? now : 0);
    return readHealthProfile(db);
  });
}

interface ElementChanges<T extends { id: string }> {
  removeIds?: string[];
  update?: { id: string; patch: Partial<Omit<T, "id">> }[];
  add?: T[];
}

function patchItems<T extends { id: string; updatedAt?: number }>(
  field: ItemField, current: T[], changes: ElementChanges<T> | undefined, now: number, summary: string[],
): T[] {
  if (!changes) return current;
  const { add = [], update = [], removeIds = [] } = changes;
  for (const batch of [add, update]) {
    if (new Set(batch.map(item => item.id)).size !== batch.length) {
      throw new AppleHealthProfileError(400, { error: "invalid_profile_patch", message: "Repeated IDs in the same operation." });
    }
  }
  const items = new Map(current.map(item => [item.id, item]));
  const label = field === "customNotes" ? "custom_notes" : field;
  for (const id of removeIds) items.delete(id);
  const removed = current.length - items.size;
  if (removed) summary.push(`removed_${label}_${removed}`);
  for (const { id, patch } of update) {
    const item = items.get(id);
    if (!item) throw new AppleHealthProfileError(404, {
      error: "profile_item_not_found", itemId: id, field, message: "The item to update does not exist.",
    });
    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const updated = { ...item, ...defined, id };
    if (field !== "injuries") updated.updatedAt = patch.updatedAt ?? now;
    items.set(id, updated);
  }
  if (update.length) summary.push(`updated_${label}_${update.length}`);
  for (const item of add) {
    if (items.has(item.id)) throw new AppleHealthProfileError(409, {
      error: "duplicate_profile_item_id", itemId: item.id, field, message: "An item with that ID already exists.",
    });
    items.set(item.id, item);
  }
  if (add.length) summary.push(`added_${label}_${add.length}`);
  return [...items.values()];
}

type Change = { subjective: HealthProfileSubjective; changeSummary: string; targetVersion?: number };

function patchSubjective(current: HealthProfileSubjective, patch: AppleHealthProfilePatchRequest, now: number): Change {
  const summary: string[] = [];
  const next: HealthProfileSubjective = { ...current,
    goals: patchItems("goals", current.goals, patch.goals, now, summary),
    injuries: patchItems("injuries", current.injuries, patch.injuries, now, summary),
    customNotes: patchItems("customNotes", current.customNotes, patch.customNotes, now, summary),
  };
  for (const [field, label] of [["trainingSplit", "training_split"], ["sleepPreference", "sleep_preference"], ["dietNotes", "diet_notes"]] as const) {
    if (patch[field] === undefined) continue;
    if (patch[field] === null) delete next[field];
    else Object.assign(next, { [field]: patch[field] });
    summary.push(`updated_${label}`);
  }
  if (patch.preferredActivities !== undefined) {
    next.preferredActivities = patch.preferredActivities ?? [];
    summary.push("updated_preferred_activities");
  }
  const detail = summary.join(",");
  const changeSummary = detail.length > 160 ? "updated_multiple_profile_fields" : detail || "updated_profile";
  return { subjective: HealthProfileSubjectiveSchema.parse(next), changeSummary };
}

type MutationOptions = { actor?: AppleHealthProfileActor; now?: number };
type Action = AppleHealthProfileWriteReceipt["action"];

function mutateSubjective(
  db: DatabaseSync, action: Action, request: AppleHealthProfilePatchRequest | AppleHealthProfileRollbackRequest,
  options: MutationOptions, change: (current: AppleHealthProfile, now: number) => Change,
): AppleHealthProfileMutationResult {
  const parsedActor = AppleHealthProfileActorSchema.safeParse(options.actor ?? "owner_web"), now = options.now ?? Date.now();
  if (!parsedActor.success || !Number.isSafeInteger(now) || now < 0) throw new AppleHealthProfileError(400, {
    error: action === "profile_update" ? "invalid_profile_patch" : "invalid_profile_rollback", message: "Invalid profile actor or timestamp.",
  });
  const actor = parsedActor.data, { idempotencyKey, ...payload } = request;
  return inTransaction(db, () => {
    const hashInput = action === "profile_update" ? { action, actor, patch: payload } : { action, actor, ...payload };
    const hash = idempotencyKey ? createHash("sha256").update(canonicalJson(hashInput)).digest("hex") : null;
    if (idempotencyKey) {
      const saved = db.prepare("SELECT action, payload_hash, result_json FROM health_write_receipts WHERE idempotency_key = ?").get(idempotencyKey);
      if (saved) {
        if (saved.action !== action || saved.payload_hash !== hash) throw new AppleHealthProfileError(409, {
          error: "idempotency_payload_mismatch", message: "This idempotency key is already bound to a different request.",
        });
        return { profile: readHealthProfile(db), receipt: JSON.parse(String(saved.result_json)), replayed: true };
      }
    }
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
    db.prepare(`INSERT INTO health_profile_revisions(version, subjective_json, changed_by, change_summary, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(version, json, actor, changeSummary, now);
    db.prepare(`DELETE FROM health_profile_revisions WHERE version NOT IN
      (SELECT version FROM health_profile_revisions ORDER BY version DESC LIMIT ?)`).run(MAX_PROFILE_REVISIONS);
    const receipt: AppleHealthProfileWriteReceipt = { ok: true, action, subjectiveVersion: version, updatedAt: now,
      updatedBy: actor, changeSummary, ...(targetVersion === undefined ? {} : { targetVersion }) };
    if (idempotencyKey) db.prepare(`INSERT INTO health_write_receipts(idempotency_key, action, payload_hash, result_json, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(idempotencyKey, action, hash, JSON.stringify(receipt), now);
    return { profile: readHealthProfile(db), receipt, replayed: false };
  });
}

export function updateSubjectiveProfile(
  db: DatabaseSync, input: AppleHealthProfilePatchRequest, options: MutationOptions = {},
): AppleHealthProfileMutationResult {
  const result = AppleHealthProfilePatchRequestSchema.safeParse(input);
  if (!result.success) throw new AppleHealthProfileError(400, { error: "invalid_profile_patch", message: result.error.message });
  return mutateSubjective(db, "profile_update", result.data, options, (current, now) => patchSubjective(current.subjective, result.data, now));
}

export function rollbackSubjectiveProfile(
  db: DatabaseSync, input: AppleHealthProfileRollbackRequest, options: MutationOptions = {},
): AppleHealthProfileMutationResult {
  const result = AppleHealthProfileRollbackRequestSchema.safeParse(input);
  if (!result.success) throw new AppleHealthProfileError(400, { error: "invalid_profile_rollback", message: result.error.message });
  const { targetVersion } = result.data;
  return mutateSubjective(db, "profile_rollback", result.data, options, current => {
    if (targetVersion > current.subjectiveVersion) throw new AppleHealthProfileError(404, {
      error: "revision_not_found", targetVersion, currentSubjectiveVersion: current.subjectiveVersion, message: "The requested version does not exist.",
    });
    const row = db.prepare("SELECT subjective_json FROM health_profile_revisions WHERE version = ?").get(targetVersion);
    if (!row && !(targetVersion === 0 && current.subjectiveVersion <= MAX_PROFILE_REVISIONS)) {
      const oldest = db.prepare("SELECT MIN(version) AS version FROM health_profile_revisions").get();
      throw new AppleHealthProfileError(404, { error: "revision_expired", targetVersion,
        oldestAvailableVersion: Number(oldest?.version ?? current.subjectiveVersion), message: "The requested revision is no longer retained." });
    }
    return { targetVersion, subjective: storedSubjective.parse(JSON.parse(String(row?.subjective_json ?? "{}"))),
      changeSummary: `rolled_back_to_v${targetVersion}` };
  });
}
