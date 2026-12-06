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
  computeCircularSleepStats, computeEstimatedMaxHrBpm, computeLinearRollingStats,
  formatMinutesAsLocalTime, isCardioActivity, loadHealthDays, shiftLocalDate,
} from "./apple-health-baselines.js";
import {
  HealthBodyError, canonicalJson, dayStr, excludedSet, inHealthTransaction,
  readLatestBodyMetrics, upsertSql, validated, withHealthReceipt,
} from "./apple-health-schema.js";

export const MAX_PROFILE_REVISIONS = 20;
export interface AppleHealthProfileReadOptions { includeRevisions?: boolean; includeRevisionSnapshots?: boolean; revisionLimit?: number }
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

export class AppleHealthProfileError extends HealthBodyError<ProfileErrorBody & Record<string, unknown> & { message?: string }> {
  override name = "AppleHealthProfileError";
}
const fail = (status: number, body: ProfileErrorBody) => new AppleHealthProfileError(status, body);

const sShape = HealthProfileSubjectiveSchema.shape;
const storedSubjective = HealthProfileSubjectiveSchema.extend({
  goals: sShape.goals.default([]), injuries: sShape.injuries.default([]),
  preferredActivities: sShape.preferredActivities.default([]), customNotes: sShape.customNotes.default([]),
});
const storedObjective = HealthProfileObjectiveSchema.extend({ recomputedAt: HealthProfileObjectiveSchema.shape.recomputedAt.default(0) });
const storedProfile = AppleHealthProfileSchema.extend({ subjective: storedSubjective, objective: storedObjective });
const round1 = (v: number) => Math.round(v * 10) / 10;

export function readHealthProfile(db: DatabaseSync, opts: AppleHealthProfileReadOptions = {}): AppleHealthProfile {
  return inHealthTransaction(db, () => {
    const row = db.prepare("SELECT * FROM health_profile WHERE id = 1").get();
    const req = opts.revisionLimit ?? MAX_PROFILE_REVISIONS;
    const limit = Number.isNaN(req) ? MAX_PROFILE_REVISIONS : Math.min(MAX_PROFILE_REVISIONS, Math.max(0, Math.trunc(req)));
    const snap = opts.includeRevisionSnapshots === true;
    const revisions = opts.includeRevisions === false ? undefined : db.prepare(
      `SELECT version, changed_by changedBy, change_summary changeSummary, created_at createdAt ${snap ? ", subjective_json" : ""}
       FROM health_profile_revisions ORDER BY version DESC LIMIT ?`,
    ).all(limit).map(({ subjective_json, ...rev }) => (snap ? { ...rev, subjective: storedSubjective.parse(JSON.parse(String(subjective_json))) } : rev));
    return storedProfile.parse({
      subjective: JSON.parse(String(row?.subjective_json ?? "{}")), objective: JSON.parse(String(row?.objective_json ?? "{}")),
      subjectiveVersion: row?.subjective_version ?? 0, objectiveVersion: row?.objective_version ?? 0,
      updatedAt: row?.updated_at ?? 0, updatedBy: row?.updated_by ?? "system", ...(revisions ? { revisions } : {}),
    });
  }, true);
}

function trainingFields(db: DatabaseSync, date: string) {
  const from = shiftLocalDate(date, -27);
  const workouts = db.prepare(
    "SELECT activity_type, SUM(duration_sec) s FROM health_workouts WHERE local_date BETWEEN ? AND ? AND duration_sec > 0 GROUP BY activity_type",
  ).all(from, date);
  const cardioMin = round1(workouts.reduce((t, r) => t + (isCardioActivity(String(r.activity_type)) ? Number(r.s) : 0), 0) / 240);
  const working = `FROM health_training_sessions s JOIN health_training_exercises e ON e.session_id=s.id
    JOIN health_training_sets t ON t.exercise_id=e.id WHERE COALESCE(s.fusion_method,'')!='mirror_dedup' AND t.completed=1 AND t.set_type!='warmup'`;
  const groups = db.prepare(
    `SELECT TRIM(e.muscle_group) m, COUNT(*)/4.0 w ${working} AND s.local_date BETWEEN ? AND ?`
    + " AND TRIM(e.muscle_group)!='' GROUP BY TRIM(e.muscle_group)",
  ).all(from, date);
  const lifts = db.prepare(`WITH eligible AS (
    SELECT COALESCE(e.canonical_name,e.raw_name) name, s.local_date date,
      COALESCE(t.e1rm_kg, CASE WHEN t.reps BETWEEN 1 AND 12 THEN t.weight_kg*(1+t.reps/30.0) END) value
    ${working} AND t.set_type IN ('working','failure','amrap') AND s.local_date<=?
  ), ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY name ORDER BY value DESC, date DESC) r FROM eligible WHERE TRIM(name)!='' AND value>=0)
  SELECT name, value, date FROM ranked WHERE r=1`).all(date);
  return {
    weeklyCardioMinutesAvg4w: cardioMin > 0 ? cardioMin : undefined,
    weeklyHardSetsByMuscle4w: groups.length ? Object.fromEntries(groups.map((r) => [String(r.m), Number(r.w)])) : undefined,
    keyLiftE1rmKg: lifts.length ? Object.fromEntries(lifts.map((r) => [String(r.name), { value: Number(r.value), date: String(r.date) }])) : undefined,
  };
}

export function refreshObjectiveProfile(db: DatabaseSync, now = Date.now(), opts: { asOfDate?: string } = {}): AppleHealthProfile {
  return inHealthTransaction(db, () => {
    const date = opts.asOfDate ?? dayStr(now), from = shiftLocalDate(date, -29), from90 = shiftLocalDate(date, -89);
    const char = db.prepare(`SELECT
      (SELECT birth_year FROM health_characteristics WHERE birth_year IS NOT NULL ORDER BY updated_at DESC, source_device_id LIMIT 1) birthYear,
      (SELECT biological_sex FROM health_characteristics WHERE biological_sex IS NOT NULL
        ORDER BY updated_at DESC, source_device_id LIMIT 1) biologicalSex`).get()!;
    const birthYear = char.birthYear == null ? undefined : Number(char.birthYear);
    const days = [...loadHealthDays(db, from, date, ["heart", "sleep"]).values()];
    const rhrMean = computeLinearRollingStats(days.flatMap((d) => d.values.get("resting_heart_rate_bpm") ?? []), 0).mean;
    const hrvMean = computeLinearRollingStats(
      days.flatMap((d) => { const v = d.values.get("hrv_sdnn_ms"); return v && v > 0 ? [Math.log(v)] : []; }), 0,
    ).mean;
    const sleepMean = computeCircularSleepStats(days.flatMap((d) => d.values.get("sleep_midpoint") ?? [])).meanMin;
    let hr = db.prepare("SELECT hr_bpm v FROM health_workout_hr_samples WHERE local_date BETWEEN ? AND ? AND hr_bpm>30 AND hr_bpm<=260").all(from90, date);
    if (!hr.length) {
      hr = db.prepare(
        "SELECT max_hr_bpm v FROM health_workouts WHERE local_date BETWEEN ? AND ? AND max_hr_bpm>30 AND max_hr_bpm<=260",
      ).all(from90, date);
    }
    const body = readLatestBodyMetrics(db, "<=", date);
    const objective: HealthProfileObjective = HealthProfileObjectiveSchema.parse({
      birthYear, biologicalSex: char.biologicalSex ?? undefined,
      latestWeightKg: body.weightKg, latestHeightCm: body.heightCm, latestBodyFatPct: body.bodyFatPct, latestBmi: body.bmi,
      estimatedMaxHrBpm: computeEstimatedMaxHrBpm(hr.map((r) => Number(r.v)), birthYear, Number(date.slice(0, 4))),
      rhrBaseline30d: rhrMean === null ? undefined : round1(rhrMean),
      hrvBaseline30d: hrvMean === null ? undefined : round1(Math.exp(hrvMean)),
      sleepMidpointBaseline30d: sleepMean === null ? undefined : formatMinutesAsLocalTime(sleepMean),
      ...trainingFields(db, date), recomputedAt: now,
    });
    const prev = db.prepare("SELECT objective_json FROM health_profile WHERE id = 1").get();
    const old = storedObjective.parse(JSON.parse(String(prev?.objective_json ?? "{}")));
    const changed = canonicalJson({ ...old, recomputedAt: now }) !== canonicalJson(objective);
    db.prepare(`INSERT INTO health_profile(id, objective_json, objective_version, updated_at) VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET objective_json=excluded.objective_json, objective_version=health_profile.objective_version+excluded.objective_version,
      updated_at=CASE WHEN excluded.objective_version=1 THEN excluded.updated_at ELSE health_profile.updated_at END,
      updated_by=CASE WHEN excluded.objective_version=1 THEN 'system' ELSE health_profile.updated_by END`)
      .run(JSON.stringify(objective), Number(changed), changed ? now : 0);
    return readHealthProfile(db);
  });
}

type ElemChanges<T extends { id: string }> = { removeIds?: string[]; update?: { id: string; patch: Partial<Omit<T, "id">> }[]; add?: T[] };
function patchItems<T extends { id: string; updatedAt?: number }>(
  field: ItemField, current: T[], ch: ElemChanges<T> | undefined, now: number, summary: string[],
): T[] {
  if (!ch) return current;
  const { add = [], update = [], removeIds = [] } = ch;
  for (const b of [add, update]) {
    if (new Set(b.map((i) => i.id)).size !== b.length) {
      throw fail(400, { error: "invalid_profile_patch", message: "Repeated IDs in the same operation." });
    }
  }
  const items = new Map(current.map((i) => [i.id, i])), label = field === "customNotes" ? "custom_notes" : field;
  for (const id of removeIds) items.delete(id);
  if (current.length - items.size) summary.push(`removed_${label}_${current.length - items.size}`);
  for (const { id, patch } of update) {
    const item = items.get(id);
    if (!item) throw fail(404, { error: "profile_item_not_found", itemId: id, field, message: "The item to update does not exist." });
    const next = { ...item, ...compact(patch), id };
    if (field !== "injuries") next.updatedAt = patch.updatedAt ?? now;
    items.set(id, next);
  }
  if (update.length) summary.push(`updated_${label}_${update.length}`);
  for (const item of add) {
    if (items.has(item.id)) {
      throw fail(409, { error: "duplicate_profile_item_id", itemId: item.id, field, message: "An item with that ID already exists." });
    }
    items.set(item.id, item);
  }
  if (add.length) summary.push(`added_${label}_${add.length}`);
  return [...items.values()];
}

type Change = { subjective: HealthProfileSubjective; changeSummary: string; targetVersion?: number };
type MutationOptions = { actor?: AppleHealthProfileActor; now?: number };
const SUBJ_UPSERT = upsertSql(
  "health_profile", "id,subjective_json,subjective_version,updated_at,updated_by", "id",
  excludedSet("subjective_json,subjective_version,updated_at,updated_by"),
);

function mutateSubjective(
  db: DatabaseSync, action: AppleHealthProfileWriteReceipt["action"],
  request: AppleHealthProfilePatchRequest | AppleHealthProfileRollbackRequest,
  opts: MutationOptions, change: (cur: AppleHealthProfile, now: number) => Change,
): AppleHealthProfileMutationResult {
  const parsedActor = AppleHealthProfileActorSchema.safeParse(opts.actor ?? "owner_web"), now = opts.now ?? Date.now();
  if (!parsedActor.success || !Number.isSafeInteger(now) || now < 0) {
    throw fail(400, {
      error: action === "profile_update" ? "invalid_profile_patch" : "invalid_profile_rollback",
      message: "Invalid profile actor or timestamp.",
    });
  }
  const actor = parsedActor.data, { idempotencyKey, ...payload } = request;
  return inHealthTransaction(db, () => {
    const { replayed, result: receipt } = withHealthReceipt<AppleHealthProfileWriteReceipt>(db, {
      key: idempotencyKey, action,
      payload: action === "profile_update" ? { action, actor, patch: payload } : { action, actor, ...payload }, now,
      onConflict: () => {
        throw fail(409, {
          error: "idempotency_payload_mismatch",
          message: "This idempotency key is already bound to a different request.",
        });
      },
    }, () => {
      const cur = readHealthProfile(db, { includeRevisions: false });
      if (request.expectedSubjectiveVersion !== undefined && request.expectedSubjectiveVersion !== cur.subjectiveVersion) {
        throw fail(409, AppleHealthProfileConflictSchema.parse({
          error: "profile_version_conflict", currentSubjectiveVersion: cur.subjectiveVersion, profile: readHealthProfile(db),
        }));
      }
      const { subjective, changeSummary, targetVersion } = change(cur, now), json = JSON.stringify(subjective), ver = cur.subjectiveVersion + 1;
      db.prepare(SUBJ_UPSERT).run(1, json, ver, now, actor);
      db.prepare("INSERT INTO health_profile_revisions(version,subjective_json,changed_by,change_summary,created_at) VALUES (?,?,?,?,?)")
        .run(ver, json, actor, changeSummary, now);
      db.prepare("DELETE FROM health_profile_revisions WHERE version NOT IN (SELECT version FROM health_profile_revisions ORDER BY version DESC LIMIT ?)")
        .run(MAX_PROFILE_REVISIONS);
      return { ok: true, action, subjectiveVersion: ver, updatedAt: now, updatedBy: actor, changeSummary, ...compact({ targetVersion }) };
    });
    return { profile: readHealthProfile(db), receipt, replayed };
  });
}

export function updateSubjectiveProfile(
  db: DatabaseSync, input: AppleHealthProfilePatchRequest, opts: MutationOptions = {},
): AppleHealthProfileMutationResult {
  const patch = validated(AppleHealthProfilePatchRequestSchema.safeParse(input), (message) => fail(400, { error: "invalid_profile_patch", message }));
  return mutateSubjective(db, "profile_update", patch, opts, ({ subjective: cur }, now) => {
    const summary: string[] = [];
    const next: HealthProfileSubjective = {
      ...cur, goals: patchItems("goals", cur.goals, patch.goals, now, summary),
      injuries: patchItems("injuries", cur.injuries, patch.injuries, now, summary),
      customNotes: patchItems("customNotes", cur.customNotes, patch.customNotes, now, summary),
    };
    for (const [f, lbl] of [["trainingSplit", "training_split"], ["sleepPreference", "sleep_preference"], ["dietNotes", "diet_notes"]] as const) {
      if (patch[f] === undefined) continue;
      if (patch[f] === null) delete next[f]; else Object.assign(next, { [f]: patch[f] });
      summary.push(`updated_${lbl}`);
    }
    if (patch.preferredActivities !== undefined) {
      next.preferredActivities = patch.preferredActivities ?? [];
      summary.push("updated_preferred_activities");
    }
    const detail = summary.join(",");
    return {
      subjective: HealthProfileSubjectiveSchema.parse(next),
      changeSummary: detail.length > 160 ? "updated_multiple_profile_fields" : detail || "updated_profile",
    };
  });
}

export function rollbackSubjectiveProfile(
  db: DatabaseSync, input: AppleHealthProfileRollbackRequest, opts: MutationOptions = {},
): AppleHealthProfileMutationResult {
  const data = validated(AppleHealthProfileRollbackRequestSchema.safeParse(input), (message) => fail(400, { error: "invalid_profile_rollback", message }));
  const { targetVersion } = data;
  return mutateSubjective(db, "profile_rollback", data, opts, (cur) => {
    if (targetVersion > cur.subjectiveVersion) {
      throw fail(404, {
        error: "revision_not_found", targetVersion,
        currentSubjectiveVersion: cur.subjectiveVersion, message: "The requested version does not exist.",
      });
    }
    const row = db.prepare("SELECT subjective_json FROM health_profile_revisions WHERE version = ?").get(targetVersion);
    if (!row && !(targetVersion === 0 && cur.subjectiveVersion <= MAX_PROFILE_REVISIONS)) {
      const oldest = db.prepare("SELECT MIN(version) v FROM health_profile_revisions").get();
      throw fail(404, {
        error: "revision_expired", targetVersion,
        oldestAvailableVersion: Number(oldest?.v ?? cur.subjectiveVersion),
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
