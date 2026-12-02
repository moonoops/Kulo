import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import {
  HealthTrainingLogCreateSchema, HealthTrainingLogUpdateSchema, HealthTrainingLogsQuerySchema, HealthTrainingSessionSchema,
  XunjiSyncStatusSchema, redactSensitiveText, type HealthTrainingE1rmSeries, type HealthTrainingLogCreate, type HealthTrainingLogUpdate,
  type HealthTrainingLogsQuery, type HealthTrainingLogsResponse, type HealthTrainingLogsSummary, type HealthTrainingSession,
  type HealthTrainingSessionInput, type HealthTrainingWeeklyMuscleSets, type TrainingCategory, type XunjiSyncStatus,
} from "@kulo/protocol";
import { computeEpleyE1rmKg, isActivityCompatibleForFusion, isHardSet, normalizeExerciseName, resolveWeightKg } from "./health-activity-taxonomy.js";
import {
  fuseTrainingSessionWithWorkouts, fuseWorkoutWithTrainingSessions, inTrainingTransaction, mergeUserRawMetaPreservingAudit,
  recalculateFusionAfterSessionDelete, type WorkoutFusionResult,
} from "./health-workout-fusion.js";

export class HealthTrainingStoreError extends Error {
  constructor(readonly status: number, readonly body: { error: string; message?: string } & Record<string, unknown>) {
    super(body.message ?? body.error);
    this.name = "HealthTrainingStoreError";
  }
}

export interface TrainingWriteReceipt {
  ok: true; action: string; sessionId: string; canonicalSessionId: string; contentRevision: number; updatedAt: number;
}

type Row = Record<string, SQLOutputValue>;
type RawMeta = Record<string, unknown> | null;
type WriteOptions = { now?: number; idempotencyKey?: string };
type ParsedCreate = ReturnType<typeof HealthTrainingLogCreateSchema.parse>;
type ParsedPatch = ReturnType<typeof HealthTrainingLogUpdateSchema.parse>;
type WriteResult = { session: HealthTrainingSession; fusion: WorkoutFusionResult | null; receipt: TrainingWriteReceipt };

const sessionColumns = `s.id, s.canonical_session_id canonicalSessionId, s.content_revision contentRevision, s.source,
  s.external_id externalId, s.local_date localDate, s.start_ms startMs, s.end_ms endMs, s.duration_sec durationSec,
  s.timezone, s.title, s.category, s.rpe, s.total_volume_kg totalVolumeKg, s.total_hard_sets totalHardSets, s.notes,
  s.fused_workout_hk_uuid fusedWorkoutHkUuid, s.fusion_confidence fusionConfidence, s.fusion_method fusionMethod,
  s.raw_meta_json rawMeta, s.created_at createdAt, s.updated_at updatedAt`;
const mirrorFilter = "COALESCE(s.fusion_method, '') != 'mirror_dedup'";
const dayMs = 86_400_000;

function parseJson(value: SQLOutputValue | undefined): RawMeta {
  return value == null ? null : JSON.parse(String(value));
}

function groupRows(rows: Row[], key: string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const id = String(row[key]);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function hydrate(db: DatabaseSync, sessions: Row[], includeSets = true): HealthTrainingSession[] {
  if (!sessions.length) return [];
  const ids = JSON.stringify(sessions.map(s => s.id));
  const members = "(SELECT value FROM json_each(?))";
  const exercises = db.prepare(`SELECT id, session_id sessionId, order_index orderIndex, raw_name rawName,
    canonical_name canonicalName, muscle_group muscleGroup, equipment, laterality, superset_group supersetGroup, notes
    FROM health_training_exercises WHERE session_id IN ${members} ORDER BY session_id, order_index, id`).all(ids);
  const sets = includeSets ? db.prepare(`SELECT t.id, t.exercise_id exerciseId, t.set_index setIndex, t.set_type setType,
    t.weight_kg weightKg, t.input_unit inputUnit, t.reps, t.duration_sec durationSec, t.distance_m distanceM, t.rpe, t.rir,
    t.completed, t.e1rm_kg e1rmKg FROM health_training_sets t JOIN health_training_exercises e ON e.id=t.exercise_id
    WHERE e.session_id IN ${members} ORDER BY t.exercise_id, t.set_index, t.id`).all(ids) : [];
  const links = db.prepare(`SELECT l.session_id sessionId, w.hk_uuid workoutHkUuid, l.iou_score iouScore, l.fusion_method fusionMethod,
    CASE WHEN s.fused_workout_hk_uuid=w.hk_uuid THEN 'primary' ELSE 'secondary' END role, l.created_at createdAt,
    w.activity_type activityType, w.start_ms startMs, w.end_ms endMs, w.duration_sec durationSec, w.avg_hr_bpm avgHrBpm,
    w.max_hr_bpm maxHrBpm, w.active_energy_kcal activeEnergyKcal, w.source_name sourceName FROM health_training_workout_links l
    JOIN health_workouts w ON w.hk_uuid=l.workout_hk_uuid JOIN health_training_sessions s ON s.id=l.session_id
    WHERE s.id IN ${members} ORDER BY l.session_id, role, l.iou_score DESC, w.hk_uuid`).all(ids);
  const exercisesBySession = groupRows(exercises, "sessionId"), setsByExercise = groupRows(sets, "exerciseId");
  const linksBySession = groupRows(links, "sessionId");
  return sessions.map(s => HealthTrainingSessionSchema.parse({ ...s, rawMeta: parseJson(s.rawMeta),
    exercises: (exercisesBySession.get(String(s.id)) ?? []).map(e => ({ ...e,
      sets: (setsByExercise.get(String(e.id)) ?? []).map(t => ({ ...t, completed: t.completed === 1 })),
    })), workoutLinks: linksBySession.get(String(s.id)) ?? [],
  }));
}

export function getTrainingSessionById(db: DatabaseSync, sessionId: string): HealthTrainingSession | null {
  return inTrainingTransaction(db, () => hydrate(db,
    db.prepare(`SELECT ${sessionColumns} FROM health_training_sessions s WHERE s.id=?`).all(sessionId))[0] ?? null, true);
}

export function getTrainingSessionsForWorkout(db: DatabaseSync, workoutHkUuid: string): HealthTrainingSession[] {
  return inTrainingTransaction(db, () => hydrate(db, db.prepare(`SELECT ${sessionColumns} FROM health_training_sessions s
    WHERE s.fused_workout_hk_uuid=? OR EXISTS (SELECT 1 FROM health_training_workout_links l WHERE l.session_id=s.id AND l.workout_hk_uuid=?)
    ORDER BY (s.fused_workout_hk_uuid=?) DESC, s.local_date, s.start_ms, s.id`).all(workoutHkUuid, workoutHkUuid, workoutHkUuid)), true);
}

function requireSession(db: DatabaseSync, id: string, replayReceipt?: TrainingWriteReceipt) {
  const session = getTrainingSessionById(db, id);
  if (!session) throw new HealthTrainingStoreError(404, { error: "training_session_not_found",
    ...(replayReceipt && { replayed: true, receipt: replayReceipt }) });
  return session;
}

function validateSessionId(id: string) {
  if (typeof id !== "string" || !id.length || id.length > 128) throw new HealthTrainingStoreError(400, { error: "invalid_training_session_id" });
}

function validated<T>(result: { success: true; data: T } | { success: false; error: { message: string } }, error: string): T {
  if (!result.success) throw new HealthTrainingStoreError(400, { error, message: result.error.message });
  return result.data;
}

function withReceipt<T extends { receipt: TrainingWriteReceipt }>(
  db: DatabaseSync, action: string, payload: unknown, now: number, key: string | undefined, work: (saved?: TrainingWriteReceipt) => T,
): T & { replayed: boolean } {
  if (!Number.isSafeInteger(now) || now < 0 || (key !== undefined && (typeof key !== "string" || !key.length || key.length > 128))) {
    throw new HealthTrainingStoreError(400, { error: "invalid_training_write" });
  }
  return inTrainingTransaction(db, () => {
    const hash = key && createHash("sha256").update(JSON.stringify(payload, (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value)).digest("hex");
    const saved = key && db.prepare("SELECT action,payload_hash,result_json FROM health_write_receipts WHERE idempotency_key=?").get(key);
    if (saved) {
      if (saved.action !== action || saved.payload_hash !== hash) throw new HealthTrainingStoreError(409, { error: "idempotency_payload_mismatch" });
      return { ...work(JSON.parse(String(saved.result_json))), replayed: true };
    }
    try {
      const result = work();
      if (key && hash) db.prepare("INSERT INTO health_write_receipts(idempotency_key,action,payload_hash,result_json,created_at) VALUES(?,?,?,?,?)")
        .run(key, action, hash, JSON.stringify(result.receipt), now);
      return { ...result, replayed: false };
    } catch (error) {
      // Never replace a child row that belongs to another session; the savepoint restores the old tree.
      if (error instanceof Error && "errcode" in error && (error.errcode === 1555 || error.errcode === 2067)) {
        throw new HealthTrainingStoreError(409, { error: "duplicate_training_id" });
      }
      throw error;
    }
  });
}

function replaceExercises(db: DatabaseSync, sessionId: string, exercises: ParsedCreate["exercises"]) {
  db.prepare("DELETE FROM health_training_exercises WHERE session_id=?").run(sessionId);
  const exerciseStmt = db.prepare(`INSERT INTO health_training_exercises(id,session_id,order_index,raw_name,canonical_name,
    muscle_group,equipment,laterality,superset_group,notes) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const setStmt = db.prepare(`INSERT INTO health_training_sets(id,exercise_id,set_index,set_type,weight_kg,input_unit,reps,
    duration_sec,distance_m,rpe,rir,completed,e1rm_kg) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let volume = 0, hardSets = 0;
  for (const [order, exercise] of exercises.entries()) {
    const normalized = normalizeExerciseName(exercise.rawName), id = exercise.id ?? randomUUID();
    const field = (key: "canonicalName" | "muscleGroup" | "equipment" | "laterality") =>
      exercise[key] === undefined ? normalized[key] : exercise[key];
    exerciseStmt.run(id, sessionId, exercise.orderIndex ?? order, exercise.rawName, field("canonicalName"), field("muscleGroup"),
      field("equipment"), field("laterality"), exercise.supersetGroup ?? null, exercise.notes ?? null);
    for (const [index, set] of exercise.sets.entries()) {
      const weightKg = resolveWeightKg(set.weightKg, set.inputWeight, set.inputUnit);
      const e1rm = computeEpleyE1rmKg({ ...set, weightKg, reps: set.reps });
      setStmt.run(set.id ?? randomUUID(), id, set.setIndex ?? index, set.setType, weightKg, set.inputUnit, set.reps ?? null,
        set.durationSec ?? null, set.distanceM ?? null, set.rpe ?? null, set.rir ?? null, Number(set.completed), e1rm);
      if (isHardSet(set)) { hardSets++; volume += (weightKg ?? 0) * (set.reps ?? 0); }
    }
  }
  if (!Number.isFinite(volume)) throw new HealthTrainingStoreError(400, { error: "training_volume_out_of_range" });
  db.prepare("UPDATE health_training_sessions SET total_volume_kg=?, total_hard_sets=? WHERE id=?").run(volume, hardSets, sessionId);
}

const mutableColumns = { localDate: "local_date", startMs: "start_ms", endMs: "end_ms", durationSec: "duration_sec", timezone: "timezone",
  title: "title", category: "category", rpe: "rpe", notes: "notes" } as const;

function sessionFields(input: ParsedCreate | ParsedPatch, previousMeta: RawMeta, full: boolean): Record<string, SQLInputValue> {
  const fields: Record<string, SQLInputValue> = {};
  for (const key of Object.keys(mutableColumns) as (keyof typeof mutableColumns)[]) {
    if (full || input[key] !== undefined) fields[mutableColumns[key]] = input[key] ?? null;
  }
  if (full || input.rawMeta !== undefined) {
    const meta = mergeUserRawMetaPreservingAudit(previousMeta, input.rawMeta);
    fields.raw_meta_json = meta === null ? null : JSON.stringify(meta);
  }
  return fields;
}

function updateFields(db: DatabaseSync, id: string, fields: Record<string, SQLInputValue>, now: number) {
  const entries = Object.entries({ ...fields, updated_at: now });
  db.prepare(`UPDATE health_training_sessions SET ${entries.map(([k]) => k + "=?").join(",")}, content_revision=content_revision+1 WHERE id=?`)
    .run(...entries.map(([, value]) => value), id);
}

function linkedWorkouts(db: DatabaseSync, id: string): string[] {
  return db.prepare(`SELECT workout_hk_uuid uuid FROM health_training_workout_links WHERE session_id=?
    UNION SELECT fused_workout_hk_uuid FROM health_training_sessions WHERE id=? AND fused_workout_hk_uuid IS NOT NULL ORDER BY 1`)
    .all(id, id).map(r => String(r.uuid));
}

function formerFallbackCandidates(db: DatabaseSync, old: Row, next?: { localDate: string; category: string; timed: boolean }): string[] {
  if (old.start_ms != null && old.end_ms != null && Number(old.end_ms) > Number(old.start_ms)) return [];
  if (next && !next.timed && next.localDate === old.local_date && next.category === old.category) return [];
  // Two untimed sessions can suppress each other without sharing a link. Moving either away frees the other's day.
  const competitors = db.prepare(`SELECT DISTINCT category FROM health_training_sessions WHERE id!=? AND local_date=?
    AND (start_ms IS NULL OR end_ms IS NULL OR end_ms<=start_ms) AND COALESCE(fusion_method,'')!='mirror_dedup'`).all(old.id!, old.local_date!);
  if (!competitors.length) return [];
  const previousLinks = new Set(linkedWorkouts(db, String(old.id)));
  const workouts = db.prepare("SELECT hk_uuid,activity_type FROM health_workouts WHERE local_date=? ORDER BY hk_uuid").all(old.local_date!);
  return workouts.filter(w => !previousLinks.has(String(w.hk_uuid)) && isActivityCompatibleForFusion(old.category as TrainingCategory, String(w.activity_type)) &&
    competitors.some(s => isActivityCompatibleForFusion(s.category as TrainingCategory, String(w.activity_type)))).map(w => String(w.hk_uuid));
}

function finishWrite(db: DatabaseSync, id: string, action: string, now: number, autoFuse: boolean, formerCandidates: string[]): WriteResult {
  let fusion = autoFuse ? fuseTrainingSessionWithWorkouts(db, id, now) : null;
  for (const uuid of formerCandidates) {
    const { results } = fuseWorkoutWithTrainingSessions(db, uuid, now);
    fusion = results.find(r => r.sessionId === id) ?? fusion;
  }
  const session = requireSession(db, id);
  return { session, fusion, receipt: { ok: true, action, sessionId: id, canonicalSessionId: session.canonicalSessionId,
    contentRevision: session.contentRevision, updatedAt: now } };
}

export function upsertTrainingSession(db: DatabaseSync, input: HealthTrainingSessionInput | HealthTrainingLogCreate,
  options: WriteOptions & { autoFuse?: boolean } = {}) {
  const { idempotencyKey, ...data } = validated(HealthTrainingLogCreateSchema.safeParse(input), "invalid_training_session");
  const action = "training_log_create", now = options.now ?? Date.now(), autoFuse = options.autoFuse ?? data.autoFuse;
  return withReceipt(db, action, { ...data, autoFuse }, now, options.idempotencyKey ?? idempotencyKey, saved => {
    if (saved) return { session: requireSession(db, saved.sessionId, saved), receipt: saved, fusion: null, created: false };
    const identity = "SELECT id,source,raw_meta_json,category,local_date,start_ms,end_ms FROM health_training_sessions";
    const existing = data.externalId != null ? db.prepare(identity + " WHERE source=? AND external_id=?").get(data.source, data.externalId)
      : data.id ? db.prepare(identity + " WHERE id=?").get(data.id) : undefined;
    const id = existing ? String(existing.id) : data.id ?? randomUUID();
    const formerCandidates = existing && autoFuse ? formerFallbackCandidates(db, existing, { ...data,
      timed: data.startMs != null && data.endMs != null && data.endMs > data.startMs }) : [];
    const fields = sessionFields(data, parseJson(existing?.raw_meta_json), true);
    if (existing) {
      fields.source = data.source;
      if (data.externalId !== undefined || existing.source !== data.source) fields.external_id = data.externalId ?? null;
      updateFields(db, id, fields, now);
    } else {
      const row = { id, canonical_session_id: id, source: data.source, external_id: data.externalId ?? null, created_at: now, updated_at: now, ...fields };
      db.prepare(`INSERT INTO health_training_sessions(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`)
        .run(...Object.values(row));
    }
    replaceExercises(db, id, data.exercises);
    return { ...finishWrite(db, id, action, now, autoFuse, formerCandidates), created: !existing };
  });
}

export function updateTrainingSession(db: DatabaseSync, sessionId: string, patch: HealthTrainingLogUpdate,
  options: WriteOptions & { recomputeFusion?: boolean } = {}) {
  validateSessionId(sessionId);
  const { idempotencyKey, sessionId: payloadId, recomputeFusion, ...data } =
    validated(HealthTrainingLogUpdateSchema.safeParse(patch), "invalid_training_patch");
  if (payloadId !== undefined && sessionId !== payloadId) throw new HealthTrainingStoreError(400, { error: "training_session_id_mismatch" });
  const action = "training_log_update", now = options.now ?? Date.now();
  const autoFuse = options.recomputeFusion ?? recomputeFusion ?? ["localDate", "startMs", "endMs", "durationSec", "category", "title", "exercises", "rawMeta"]
    .some(k => Object.hasOwn(data, k));
  return withReceipt<WriteResult>(db, action, { sessionId, ...data, recomputeFusion: autoFuse }, now, options.idempotencyKey ?? idempotencyKey, saved => {
    if (saved) return { session: requireSession(db, sessionId, saved), fusion: null, receipt: saved };
    const current = db.prepare("SELECT id,local_date,category,start_ms,end_ms,raw_meta_json FROM health_training_sessions WHERE id=?").get(sessionId);
    if (!current) throw new HealthTrainingStoreError(404, { error: "training_session_not_found" });
    const start = data.startMs === undefined ? current.start_ms as number | null : data.startMs;
    const end = data.endMs === undefined ? current.end_ms as number | null : data.endMs;
    if (start != null && end != null && end < start) throw new HealthTrainingStoreError(400, { error: "invalid_training_interval" });
    const formerCandidates = autoFuse ? formerFallbackCandidates(db, current, { localDate: data.localDate ?? String(current.local_date),
      category: data.category ?? String(current.category), timed: start != null && end != null && end > start }) : [];
    updateFields(db, sessionId, sessionFields(data, parseJson(current.raw_meta_json), false), now);
    if (data.exercises !== undefined) replaceExercises(db, sessionId, data.exercises);
    return finishWrite(db, sessionId, action, now, autoFuse, formerCandidates);
  });
}

export function deleteTrainingSession(db: DatabaseSync, sessionId: string, options: WriteOptions = {}) {
  validateSessionId(sessionId);
  const action = "training_log_delete", now = options.now ?? Date.now();
  return withReceipt(db, action, { sessionId }, now, options.idempotencyKey, saved => {
    const row = !saved && db.prepare("SELECT id,canonical_session_id,content_revision,local_date,category,start_ms,end_ms FROM health_training_sessions WHERE id=?").get(sessionId);
    const receipt: TrainingWriteReceipt = saved ?? { ok: true, action, sessionId, canonicalSessionId: row ? String(row.canonical_session_id) : sessionId,
      contentRevision: row ? Number(row.content_revision) : 0, updatedAt: now };
    const affectedDates: string[] = [], reEvaluatedWorkoutUuids = row ? [...linkedWorkouts(db, sessionId), ...formerFallbackCandidates(db, row)] : [];
    if (row) {
      affectedDates.push(String(row.local_date));
      db.prepare("DELETE FROM health_training_sessions WHERE id=?").run(sessionId);
      recalculateFusionAfterSessionDelete(db, reEvaluatedWorkoutUuids, receipt.canonicalSessionId, now);
    }
    return { ok: true as const, sessionId, deleted: Boolean(row), affectedDates, reEvaluatedWorkoutUuids, receipt };
  });
}

function sessionFilter(query: HealthTrainingLogsQuery, from: string, to: string) {
  const conditions = ["s.local_date BETWEEN ? AND ?"], args: string[] = [from, to];
  for (const key of ["source", "category"] as const) {
    if (query[key]) { conditions.push(`s.${key}=?`); args.push(query[key]); }
  }
  const exerciseConditions = ["e.session_id=s.id"];
  if (query.muscleGroup) { exerciseConditions.push("e.muscle_group=?"); args.push(query.muscleGroup); }
  if (query.exercise) {
    const term = query.exercise.trim();
    if (term) {
      exerciseConditions.push("(lower(e.canonical_name)=lower(?) OR e.canonical_name=? OR instr(lower(e.raw_name),lower(?))>0)");
      args.push(term, normalizeExerciseName(term).canonicalName ?? term, term);
    } else exerciseConditions.push("0");
  }
  if (exerciseConditions.length > 1) {
    conditions.push(`EXISTS(SELECT 1 FROM health_training_exercises e WHERE ${exerciseConditions.join(" AND ")})`);
  }
  return { fromSql: "FROM health_training_sessions s WHERE " + conditions.join(" AND "), args };
}

function e1rmSeries(db: DatabaseSync, cohort: string, args: string[]): HealthTrainingE1rmSeries[] {
  const rows = db.prepare(`${cohort}, estimates AS (SELECT s.id sessionId,s.local_date localDate,s.start_ms startMs,
    e.canonical_name canonicalName,e.raw_name displayName,e.muscle_group muscleGroup,t.weight_kg weightKg,t.reps,
    COALESCE(t.e1rm_kg, ROUND(CASE WHEN t.reps=1 THEN t.weight_kg ELSE t.weight_kg*(1+t.reps/30.0) END,2)) e1rmKg,
    e.order_index exerciseOrder,e.id exerciseId,t.set_index setIndex,t.id setId FROM selected s
    JOIN health_training_exercises e ON e.session_id=s.id JOIN health_training_sets t ON t.exercise_id=e.id
    WHERE e.canonical_name IS NOT NULL AND t.completed=1 AND t.set_type IN ('working','failure','amrap')
      AND t.weight_kg>0 AND typeof(t.reps)='integer' AND t.reps BETWEEN 1 AND 15), ranked AS (SELECT *,
    ROW_NUMBER() OVER(PARTITION BY sessionId,canonicalName ORDER BY e1rmKg DESC,exerciseOrder,exerciseId,setIndex,setId) rank FROM estimates)
    SELECT * FROM ranked WHERE rank=1 ORDER BY canonicalName,localDate,startMs,sessionId`).iterate(...args);
  const series = new Map<string, HealthTrainingE1rmSeries>();
  for (const row of rows) {
    const name = String(row.canonicalName), date = String(row.localDate), kg = Number(row.e1rmKg);
    const point = { localDate: date, e1rmKg: kg, weightKg: Number(row.weightKg), reps: Number(row.reps), sessionId: String(row.sessionId) };
    const lift = series.get(name);
    if (lift) {
      lift.latestDate = date; lift.latestE1rmKg = kg;
      if (kg > lift.bestE1rmKg) { lift.bestE1rmKg = kg; lift.bestDate = date; }
      lift.points.push(point);
    } else {
      series.set(name, { canonicalName: name, displayName: String(row.displayName), muscleGroup: row.muscleGroup as HealthTrainingE1rmSeries["muscleGroup"],
        bestDate: date, latestDate: date, bestE1rmKg: kg, latestE1rmKg: kg, points: [point] });
    }
  }
  return [...series.values()];
}

function trainingSummary(db: DatabaseSync, fromSql: string, args: string[], sessionCount: number, weeks: number): HealthTrainingLogsSummary {
  const cohort = `WITH selected AS (SELECT s.* ${fromSql} AND ${mirrorFilter})`;
  const rows = db.prepare(`${cohort} SELECT date(s.local_date, '-6 days', 'weekday 1') weekStart, COALESCE(e.muscle_group,'other') muscle,
    COUNT(t.id) hardSets, COALESCE(SUM(t.reps*t.weight_kg),0) volume FROM selected s
    LEFT JOIN health_training_exercises e ON e.session_id=s.id
    LEFT JOIN health_training_sets t ON t.exercise_id=e.id AND t.completed=1 AND t.set_type!='warmup'
    GROUP BY weekStart,muscle ORDER BY weekStart,muscle`).iterate(...args);
  const breakdown = new Map<string, HealthTrainingWeeklyMuscleSets>(), muscleTotals = new Map<string, number>();
  let totalHardSets = 0, totalVolumeKg = 0;
  for (const row of rows) {
    const weekStart = String(row.weekStart), muscle = String(row.muscle), count = Number(row.hardSets), volume = Number(row.volume);
    const week = breakdown.get(weekStart) ?? { weekStart, setsByMuscle: {}, totalHardSets: 0, totalVolumeKg: 0 } satisfies HealthTrainingWeeklyMuscleSets;
    if (count) {
      week.setsByMuscle[muscle] = count;
      muscleTotals.set(muscle, (muscleTotals.get(muscle) ?? 0) + count);
    }
    week.totalHardSets += count; week.totalVolumeKg += volume;
    totalHardSets += count; totalVolumeKg += volume;
    breakdown.set(weekStart, week);
  }
  return { sessionCount, totalVolumeKg, totalHardSets, weeklyBreakdown: [...breakdown.values()],
    weeklyHardSetsByMuscle: Object.fromEntries([...muscleTotals].map(([muscle, count]) => [muscle, Math.round(count / weeks * 10) / 10])),
    e1rmProgression: e1rmSeries(db, cohort, args) };
}

export function queryTrainingLogs(db: DatabaseSync, query: HealthTrainingLogsQuery = {}): HealthTrainingLogsResponse {
  const q = validated(HealthTrainingLogsQuerySchema.safeParse(query), "invalid_training_logs_query");
  return inTrainingTransaction(db, () => {
    const latest = q.toDate ?? db.prepare("SELECT max(local_date) day FROM health_training_sessions").get()?.day;
    const end = String(latest ?? new Date().toISOString().slice(0, 10));
    const toDate = q.fromDate && end < q.fromDate ? q.fromDate : end;
    const fromDate = q.fromDate ?? new Date(Math.max(Date.parse("0000-01-01"), Date.parse(toDate) - ((q.days ?? 30) - 1) * dayMs)).toISOString().slice(0, 10);
    const { fromSql, args } = sessionFilter(q, fromDate, toDate);
    const counts = db.prepare(`SELECT COUNT(*) total, COUNT(*) FILTER(WHERE ${mirrorFilter}) regular ${fromSql}`).get(...args)!;
    const rows = db.prepare(`SELECT ${sessionColumns} ${fromSql} ${q.includeMirrorDedup ? "" : "AND " + mirrorFilter}
      ORDER BY s.local_date DESC,s.start_ms DESC,s.created_at DESC,s.id LIMIT ? OFFSET ?`).all(...args, q.limit, q.offset);
    const weeks = Math.max(1, ((Date.parse(toDate) - Date.parse(fromDate)) / dayMs + 1) / 7);
    return { fromDate, toDate, totalSessions: Number(q.includeMirrorDedup ? counts.total : counts.regular),
      sessions: hydrate(db, rows, q.includeSets), summary: trainingSummary(db, fromSql, args, Number(counts.regular), weeks) };
  }, true);
}

export interface TrainingSyncStateRecord {
  source: string; enabled: boolean; vaultRef: string | null; boundOrigin: string | null; lastSyncedDate: string | null;
  lastSyncAt: number | null; lastError: string | null; consecutiveAuthFails: number; schemaDriftCount: number;
  schemaDriftKeys: string[]; config: Record<string, unknown> | null;
}
export type TrainingSyncStatePatch = Partial<Omit<TrainingSyncStateRecord, "source">>;
type SyncRuntime = { maskedKeyHint?: string; backfillInProgress?: boolean; backfillProgressDays?: number; backfillTotalDays?: number };

export function readTrainingSyncState(db: DatabaseSync, source: string): TrainingSyncStateRecord | null {
  const row = db.prepare("SELECT * FROM health_training_sync_state WHERE source=?").get(source);
  if (!row) return null;
  const keys = JSON.parse(String(row.schema_drift_keys_json ?? "[]"));
  return { source, enabled: row.enabled === 1, vaultRef: row.vault_ref as string | null, boundOrigin: row.bound_origin as string | null,
    lastSyncedDate: row.last_synced_date as string | null, lastSyncAt: row.last_sync_at as number | null, lastError: row.last_error as string | null,
    consecutiveAuthFails: Number(row.consecutive_auth_fails), schemaDriftCount: Number(row.schema_drift_count),
    schemaDriftKeys: Array.isArray(keys) ? keys : Object.keys(keys), config: parseJson(row.config_json) };
}

function configWithoutCredentials(config: RawMeta) {
  const knownSecrets: string[] = [];
  const json = JSON.stringify(config, (field, value: unknown) => {
    if (!/^(apiKey|authorization|bearer|password|secret|clientSecret|(?:access|refresh)?token)$/i.test(field.replace(/[-_]/g, ""))) return value;
    if (typeof value === "string" && value) knownSecrets.push(value);
    return undefined;
  });
  return { knownSecrets, json };
}

function safeDiagnostic(text: string, secrets: string[]): string {
  return redactSensitiveText(text.replace(/\bxjllm_[\w-]+/gi, "[redacted]"), secrets);
}

function publicSyncFields(state: TrainingSyncStateRecord | null) {
  const { knownSecrets } = configWithoutCredentials(state?.config ?? null);
  const url = state?.boundOrigin ? URL.parse(state.boundOrigin) : null;
  const origin = url && ["http:", "https:"].includes(url.protocol) ? url.origin : undefined;
  return { boundOrigin: origin && safeDiagnostic(origin, knownSecrets) === origin ? origin : undefined,
    lastError: state?.lastError ? safeDiagnostic(state.lastError, knownSecrets).slice(0, 500) : undefined,
    schemaDriftKeys: [...new Set(state?.schemaDriftKeys ?? [])].filter(k => k.length > 0 && k.length <= 128 && safeDiagnostic(k, knownSecrets) === k).slice(0, 100) };
}

export function toXunjiSyncStatus(record: TrainingSyncStateRecord | null, runtime: SyncRuntime = {}): XunjiSyncStatus {
  const configured = Boolean(record?.vaultRef), auth = record?.config?.authStatus, failures = record?.consecutiveAuthFails ?? 0;
  const fields = publicSyncFields(record);
  const authStatus = !configured ? "unconfigured" : failures >= 3 || auth === "reauth_required" || auth === "origin_mismatch"
    ? "reauth_required" : fields.lastError || auth === "error" ? "error" : "ok";
  const hint = runtime.maskedKeyHint;
  return XunjiSyncStatusSchema.parse({ source: "xunji", configured, enabled: record?.enabled ?? false, authStatus, ...fields,
    maskedKeyHint: hint && /^(?:xjllm_)?(?:[•·*]+|…|\.{3})[a-zA-Z0-9_-]{0,4}$/.test(hint) ? hint : undefined,
    lastSyncedDate: record?.lastSyncedDate ?? undefined, lastSyncAt: record?.lastSyncAt ?? undefined,
    consecutiveAuthFails: failures, schemaDriftCount: record?.schemaDriftCount ?? 0, backfillInProgress: runtime.backfillInProgress ?? false,
    backfillProgressDays: runtime.backfillProgressDays, backfillTotalDays: runtime.backfillTotalDays });
}

export function upsertTrainingSyncState(db: DatabaseSync, source: string, patch: TrainingSyncStatePatch): TrainingSyncStateRecord {
  return inTrainingTransaction(db, () => {
    const previous = readTrainingSyncState(db, source) ?? { source, enabled: false, vaultRef: null, boundOrigin: null, lastSyncedDate: null,
      lastSyncAt: null, lastError: null, consecutiveAuthFails: 0, schemaDriftCount: 0, schemaDriftKeys: [], config: null };
    const next = { ...previous, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as TrainingSyncStateRecord;
    const fields = toXunjiSyncStatus(next), { json, knownSecrets } = configWithoutCredentials(next.config);
    const config = JSON.parse(json, (key, value: unknown) => {
      if (safeDiagnostic(key, knownSecrets) !== key) return undefined;
      return typeof value === "string" ? safeDiagnostic(value, knownSecrets) : value;
    });
    db.prepare(`INSERT INTO health_training_sync_state(source,enabled,vault_ref,bound_origin,last_synced_date,last_sync_at,last_error,
      consecutive_auth_fails,schema_drift_count,schema_drift_keys_json,config_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source) DO UPDATE SET enabled=excluded.enabled,vault_ref=excluded.vault_ref,bound_origin=excluded.bound_origin,
      last_synced_date=excluded.last_synced_date,last_sync_at=excluded.last_sync_at,last_error=excluded.last_error,
      consecutive_auth_fails=excluded.consecutive_auth_fails,schema_drift_count=excluded.schema_drift_count,
      schema_drift_keys_json=excluded.schema_drift_keys_json,config_json=excluded.config_json`)
      .run(source, Number(next.enabled), next.vaultRef, fields.boundOrigin ?? null, next.lastSyncedDate, next.lastSyncAt, fields.lastError ?? null,
        next.consecutiveAuthFails, next.schemaDriftCount, JSON.stringify(fields.schemaDriftKeys), config === null ? null : JSON.stringify(config));
    return readTrainingSyncState(db, source)!;
  });
}
