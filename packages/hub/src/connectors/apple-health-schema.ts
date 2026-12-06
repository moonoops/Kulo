import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { SqliteDb, runSqliteTransaction } from "../core/sqlite-db.js";

export const APPLE_HEALTH_SCHEMA_VERSION_V1 = 1;
export const APPLE_HEALTH_SCHEMA_VERSION_V2 = 2;
export const DAY_MS = 86_400_000;
export const IN_JSON = "(SELECT value FROM json_each(?))";

type ErrBody = { error: string; message?: string };
export class HealthBodyError<B extends ErrBody = ErrBody> extends Error {
  constructor(readonly status: number, readonly body: B) { super(body.message ?? body.error); }
}
export class HealthCodeError extends Error {
  constructor(readonly status: number, readonly code: string, message = code, readonly details?: Record<string, unknown>) { super(message); }
}
export class AppleHealthSchemaVersionError extends Error {
  constructor(readonly foundVersion: number, readonly maxSupportedVersion = APPLE_HEALTH_SCHEMA_VERSION_V2) {
    super(`Unsupported health.sqlite schema version ${foundVersion} (maximum supported: ${maxSupportedVersion}).`);
    this.name = "AppleHealthSchemaVersionError";
  }
}
export class AppleHealthStoreError extends HealthBodyError<{
  error: string; message?: string; currentClearEpoch?: number; clearedAt?: number;
}> {}
export type HealthSyncMeta = {
  clearTargetEpoch: number; appliedClearEpoch: number; clearedAt: number; schemaVersion: number;
};

const expandDdl = (s: string) => s.replaceAll("!T", "TEXT NOT NULL").replaceAll("!I", "INTEGER NOT NULL")
  .replaceAll("!R", "REAL NOT NULL").replaceAll("!D", "DEFAULT").replaceAll("@T", "TEXT PRIMARY KEY").replaceAll("!K", "PRIMARY KEY")
  .replaceAll("!S", "source_device_id").replaceAll("!L", "local_date").replaceAll("!W", "local_wake_date")
  .replaceAll("!C", "computed_at").replaceAll("!U", "updated_at").replaceAll("!X", "created_at");
const fk = (col: string, ref: string, onDel = "CASCADE") => `FOREIGN KEY(${col}) REFERENCES ${ref} ON DELETE ${onDel}`;
const tbl = (name: string, f: string, ...cols: string[]) =>
  `CREATE TABLE ${f.includes("!") ? "" : "IF NOT EXISTS "}${name === "sync_meta" ? name : `health_${name}`} (${expandDdl(cols.join(","))})`
  + `${f.includes("w") ? " WITHOUT ROWID" : ""};`;
const idx = (name: string, on: string, f = "") =>
  `CREATE ${f.includes("u") ? "UNIQUE " : ""}INDEX ${f.includes("!") ? "" : "IF NOT EXISTS "}${name} ON ${expandDdl(on)};`;
const datesView = (sleepSrc: string, extra = "") =>
  `CREATE VIEW health_dates AS\n  SELECT local_date, category, source_device_id FROM health_daily_metrics UNION ALL\n  ${sleepSrc} UNION ALL\n`
  + `  SELECT w.local_date, 'workouts', o.source_device_id FROM health_workouts w JOIN health_sample_sources o ON o.domain='workouts' AND o.hk_uuid=w.hk_uuid UNION ALL\n`
  + `  SELECT b.local_date, 'body', o.source_device_id FROM health_body_samples b JOIN health_sample_sources o ON o.domain='body' AND o.hk_uuid=b.hk_uuid${extra};`;

export const APPLE_HEALTH_SCHEMA_V1 = [
  tbl("sync_meta", "!", "id INTEGER !K CHECK(id=1),clear_epoch !I,applied_clear_epoch !I,cleared_at !I,schema_version !I"),
  "INSERT INTO sync_meta VALUES (1,0,0,0,1);",
  tbl("sources", "!", "!S @T,device_name !T,source_kind !T,platform_version TEXT,timezone TEXT,enabled_categories !T,last_synced_at !I"),
  tbl("daily_metrics", "!", "!L !T,metric !T,!S !T,category !T,unit !T,sum_value REAL,avg_value REAL,min_value REAL",
    "max_value REAL,latest_value REAL,sample_count INTEGER,timezone !T,source_kind !T,priority_kind !T,source_origin !T,!C !I,!U !I,!K(!L,metric,!S)"),
  tbl("daily_tombstones", "!", "!L !T,metric !T,!S !T,!C !I,!K(!L,metric,!S)"),
  tbl("sleep_segments", "!", "hk_uuid @T,!W !T,start_ms !I,end_ms !I,stage !T,timezone !T,source_name TEXT,source_bundle_id TEXT,!S !T,source_origin !T"),
  idx("sleep_by_start", "health_sleep_segments(!W,start_ms)", "!"),
  idx("sleep_by_end", "health_sleep_segments(!W,end_ms)", "!"),
  tbl("sleep_nights", "!", "!W @T,sleep_start_ms INTEGER,sleep_end_ms INTEGER,time_in_bed_sec !R,total_asleep_sec !R",
    "core_sec !R,deep_sec !R,rem_sec !R,unspecified_asleep_sec !R,awake_sec !R,efficiency_pct REAL"),
  tbl("workouts", "!", "hk_uuid @T,!L !T,activity_type !T,start_ms !I,end_ms !I,duration_sec !R,active_energy_kcal REAL,distance_m REAL",
    "avg_hr_bpm REAL,max_hr_bpm REAL,is_indoor INTEGER,timezone !T,source_name TEXT,content_fingerprint !T,!S !T,source_origin !T"),
  idx("workouts_by_fingerprint", "health_workouts(content_fingerprint)", "!"),
  idx("workouts_by_date", "health_workouts(!L,start_ms)", "!"),
  tbl("body_samples", "!", "hk_uuid @T,!L !T,metric !T,value !R,unit !T,measured_at_ms !I,timezone !T,source_name TEXT,content_fingerprint !T,!S !T,source_origin !T"),
  idx("body_by_fingerprint", "health_body_samples(content_fingerprint)", "!"),
  idx("body_by_date", "health_body_samples(!L,measured_at_ms)", "!"),
  tbl("sample_sources", "!", "domain !T,hk_uuid !T,!S !T,!K(domain,hk_uuid,!S)"),
  idx("samples_by_source", "health_sample_sources(!S,domain,hk_uuid)", "!"),
  tbl("sync_batches", "!", "clear_epoch !I,!S !T,batch_id !T,content_hash !T,received_at !I,!K(clear_epoch,!S,batch_id)"),
  datesView("SELECT local_wake_date, 'sleep', o.source_device_id FROM health_sleep_segments s JOIN health_sample_sources o ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid"),
].join("\n");

export const APPLE_HEALTH_DATES_VIEW_V2 = datesView(
  "SELECT local_wake_date, 'sleep', source_device_id FROM health_sleep_night_sources",
  " UNION ALL\n  SELECT local_date, 'activity', source_device_id FROM health_activity_summaries",
);

export const APPLE_HEALTH_V2_TABLES_DDL = [
  tbl("sleep_night_sources", "w", "!W !T,!S !T,!K(!W,!S)"),
  idx("idx_sleep_night_sources_dev", "health_sleep_night_sources(!S,!W)"),
  tbl("timeseries_samples", "w", "!S !T,metric !T,!L !T,bucket_start_ms !I,resolution_sec !I,hk_uuid TEXT,val_avg REAL,val_min REAL,val_max REAL",
    "sample_count !I !D 1,unit !T,timezone !T,!C !I,meta_json TEXT,!K(!S,metric,!L,bucket_start_ms,resolution_sec)"),
  idx("idx_ts_metric_date", "health_timeseries_samples(metric,!L,bucket_start_ms)"),
  idx("idx_ts_date_prune", "health_timeseries_samples(!L)"),
  idx("idx_ts_hk_uuid", "health_timeseries_samples(hk_uuid) WHERE hk_uuid IS NOT NULL", "u"),
  tbl("timeseries_tombstones", "w", "!S !T,metric !T,!L !T,deleted_at !I,!K(!S,metric,!L)"),
  tbl("workout_hr_samples", "w", "workout_hk_uuid !T,!L !T,offset_sec !I,hr_bpm !R,!K(workout_hk_uuid,offset_sec)", fk("workout_hk_uuid", "health_workouts(hk_uuid)")),
  idx("idx_workout_hr_date", "health_workout_hr_samples(!L)"),
  tbl("activity_summaries", "w", "!S !T,!L !T,move_mode !T !D 'active_energy',active_energy_kcal REAL,active_energy_goal REAL",
    "move_time_min REAL,move_time_goal REAL,exercise_min REAL,exercise_goal REAL,stand_hours REAL,stand_goal REAL,is_paused !I !D 0,!C !I,!K(!S,!L)"),
  tbl("characteristics", "w", "!S @T,birth_year INTEGER,biological_sex TEXT,!U !I"),
  tbl("profile", "", "id INTEGER !K CHECK(id=1),subjective_json !T !D '{}',objective_json !T !D '{}',subjective_version !I !D 0,objective_version !I !D 0,!U !I !D 0,updated_by !T !D 'system'"),
  tbl("profile_revisions", "", "version INTEGER !K,subjective_json !T,changed_by !T,change_summary !T,!X !I"),
  tbl("baselines", "w", "!L !T,metric !T,value_today REAL,mean_7d REAL,mean_30d REAL,sd_30d REAL,mean_90d REAL,sd_90d REAL,z_score_30d REAL,valid_days_30d !I !D 0,tz_grace_active !I !D 0,!C !I,!K(!L,metric)"),
  idx("idx_baselines_metric_date", "health_baselines(metric,!L)"),
  tbl("training_sessions", "", "id @T,canonical_session_id !T,content_revision !I !D 1,source !T,external_id TEXT,!L !T,start_ms INTEGER,end_ms INTEGER",
    "duration_sec INTEGER,timezone !T,title TEXT,category !T !D 'strength',rpe REAL,total_volume_kg REAL,total_hard_sets INTEGER,notes TEXT",
    "fused_workout_hk_uuid TEXT,fusion_confidence REAL,fusion_method TEXT,raw_meta_json TEXT,!X !I,!U !I", fk("fused_workout_hk_uuid", "health_workouts(hk_uuid)", "SET NULL")),
  idx("idx_training_source_ext", "health_training_sessions(source,external_id) WHERE external_id IS NOT NULL", "u"),
  idx("idx_training_date", "health_training_sessions(!L,start_ms)"),
  idx("idx_training_canonical", "health_training_sessions(canonical_session_id)"),
  idx("idx_training_fused_workout", "health_training_sessions(fused_workout_hk_uuid) WHERE fused_workout_hk_uuid IS NOT NULL"),
  tbl("training_workout_links", "w", "session_id !T,workout_hk_uuid !T,iou_score !R,fusion_method !T,!X !I,!K(session_id,workout_hk_uuid)",
    fk("session_id", "health_training_sessions(id)"), fk("workout_hk_uuid", "health_workouts(hk_uuid)")),
  tbl("training_exercises", "", "id @T,session_id !T,order_index !I,raw_name !T,canonical_name TEXT,muscle_group TEXT,equipment TEXT,laterality TEXT,superset_group TEXT,notes TEXT",
    fk("session_id", "health_training_sessions(id)")),
  idx("idx_training_ex_session", "health_training_exercises(session_id,order_index)"),
  idx("idx_training_ex_canonical", "health_training_exercises(canonical_name,muscle_group)"),
  tbl("training_sets", "", "id @T,exercise_id !T,set_index !I,set_type !T !D 'working',weight_kg REAL,input_unit !T !D 'kg',reps INTEGER",
    "duration_sec INTEGER,distance_m REAL,rpe REAL,rir REAL,completed !I !D 1,e1rm_kg REAL", fk("exercise_id", "health_training_exercises(id)")),
  idx("idx_training_sets_ex", "health_training_sets(exercise_id,set_index)"),
  tbl("training_sync_state", "w", "source @T,enabled !I !D 0,vault_ref TEXT,bound_origin TEXT,last_synced_date TEXT,last_sync_at INTEGER,last_error TEXT",
    "consecutive_auth_fails !I !D 0,schema_drift_count !I !D 0,schema_drift_keys_json TEXT,config_json TEXT"),
  tbl("write_receipts", "w", "idempotency_key @T,action !T,payload_hash !T,result_json !T,!X !I"),
  idx("idx_write_receipts_created", "health_write_receipts(created_at)"),
  tbl("event_log", "w", "event_key @T,event_type !T,rule_id TEXT,topic_id TEXT,clear_epoch !I,notified_revision !I !D 1,triggered_at !I"),
].join("\n");

export const APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS = {
  health_sources: { device_model: "TEXT", metric_coverage_json: "TEXT", collector_version: "INTEGER NOT NULL DEFAULT 1" },
  health_sleep_nights: { primary_timezone: "TEXT", avg_hr_bpm: "REAL", min_hr_bpm: "REAL", avg_resp_rate: "REAL", avg_spo2_pct: "REAL", wrist_temp_c: "REAL" },
  health_workouts: {
    avg_pace_sec_per_km: "REAL", avg_cadence_spm: "REAL", avg_power_w: "REAL", avg_stride_length_m: "REAL",
    avg_gct_ms: "REAL", avg_vertical_osc_cm: "REAL", elevation_gain_m: "REAL", metadata_json: "TEXT",
  },
} as const;

let savepointSeq = 0;
export function inHealthTransaction<T>(db: DatabaseSync, work: () => T, readOnly = false): T {
  if (!db.isTransaction) return runSqliteTransaction(db, work, readOnly ? "DEFERRED" : "IMMEDIATE");
  if (readOnly) return work();
  const sp = `health_sp_${++savepointSeq}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = work();
    db.exec(`RELEASE ${sp}`);
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw error;
  }
}

export const placeholders = (count: number): string => Array<string>(count).fill("?").join(",");
export const excludedSet = (cols: string): string => cols.split(",").map((c) => `${c}=excluded.${c}`).join(",");
export const upsertSql = (table: string, cols: string, conflict: string, setClause: string, where?: string): string =>
  `INSERT INTO ${table} (${cols}) VALUES (${placeholders(cols.split(",").length)}) ON CONFLICT(${conflict}) DO UPDATE SET ${setClause}${where ? ` WHERE ${where}` : ""}`;
export const camelKey = (s: string): string => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
export const camelRow = <T = Record<string, SQLOutputValue>>(row: Record<string, SQLOutputValue>): T =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [camelKey(k), v])) as T;
export const rows = <T = Record<string, SQLOutputValue>>(db: DatabaseSync, sql: string, ...p: SQLInputValue[]): T[] =>
  db.prepare(sql).all(...p) as T[];
export const camelRows = <T = Record<string, SQLOutputValue>>(db: DatabaseSync, sql: string, ...p: SQLInputValue[]): T[] =>
  db.prepare(sql).all(...p).map((r) => camelRow<T>(r));
export const optStr = (v: SQLOutputValue | undefined): string | undefined => (v == null ? undefined : String(v));
export const parseJsonVal = <T = unknown>(v: SQLOutputValue | undefined, fb = "{}"): T => JSON.parse(String(v ?? fb)) as T;
export function presentFields(row: Record<string, SQLOutputValue>, optional: readonly string[], jsonField?: string) {
  const out: Record<string, SQLOutputValue | Record<string, unknown>> = camelRow(row);
  for (const k of optional) if (out[k] == null) delete out[k];
  if (jsonField && out[jsonField] != null) out[jsonField] = parseJsonVal(out[jsonField] as SQLOutputValue);
  return out;
}
export const deleteBy = (db: DatabaseSync, tables: readonly string[], where: string, ...p: SQLInputValue[]): void => {
  for (const t of tables) db.prepare(`DELETE FROM health_${t} WHERE ${where}`).run(...p);
};
export const totalChanges = (db: DatabaseSync) => Number(db.prepare("SELECT total_changes() n").get()!.n);
export const cutoffDate = (now: number, days: number) => dayStr(now - days * DAY_MS);

export class StmtCache {
  readonly #stmts = new Map<string, StatementSync>();
  constructor(readonly db: DatabaseSync) {}
  stmt(sql: string): StatementSync {
    let s = this.#stmts.get(sql);
    if (!s) this.#stmts.set(sql, (s = this.db.prepare(sql)));
    return s;
  }
  run(sql: string, ...p: SQLInputValue[]) { return this.stmt(sql).run(...p); }
  get<T = Record<string, SQLOutputValue>>(sql: string, ...p: SQLInputValue[]): T | undefined { return this.stmt(sql).get(...p) as T | undefined; }
  all<T = Record<string, SQLOutputValue>>(sql: string, ...p: SQLInputValue[]): T[] { return this.stmt(sql).all(...p) as T[]; }
}

export const deviceRankSql = (col: string): string =>
  `CASE ${col} WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3 WHEN 'ios' THEN 3 WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 WHEN 'ipados' THEN 1 ELSE 0 END DESC`;
export const DAILY_SOURCE_ORDER_SQL = `${deviceRankSql("priority_kind")}, COALESCE(sample_count, 0) DESC, updated_at DESC, source_device_id ASC`;
export const TRAINING_LINK_WHERE =
  "WHERE s.fused_workout_hk_uuid=? OR EXISTS (SELECT 1 FROM health_training_workout_links l WHERE l.session_id=s.id AND l.workout_hk_uuid=?)";
export const ACTIVITY_SUMMARY_COLS =
  "move_mode,active_energy_kcal,active_energy_goal,move_time_min,move_time_goal,exercise_min,exercise_goal,stand_hours,stand_goal,is_paused";
export const dayStr = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const isIsoDate = (d: string): boolean => {
  const ms = Date.parse(`${d}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(ms) && dayStr(ms) === d;
};
export const workoutType = (name: string): string =>
  name.replace(/^HKWorkoutActivityType/i, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

export function shiftLocalDate(localDate: string, deltaDays: number): string {
  const ms = Date.parse(`${localDate}T00:00:00Z`);
  if (!isIsoDate(localDate) || !Number.isInteger(deltaDays)) throw new RangeError("Invalid local date");
  const shifted = new Date(ms + deltaDays * DAY_MS).toISOString().split("T")[0]!;
  if (shifted.length !== 10) throw new RangeError("Date outside four-digit year range");
  return shifted;
}

const wallClocks = new Map<string, Intl.DateTimeFormat>();
export function formatWallClock(ms: number, timezone: string): string {
  let fmt = wallClocks.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("sv-SE", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3, hourCycle: "h23",
    });
    if (wallClocks.size >= 128) wallClocks.clear();
    wallClocks.set(timezone, fmt);
  }
  return fmt.format(ms).replace(" ", "T").replace(",", ".");
}
export function solveWallClock(nominalMs: number, timezone: string): number | undefined {
  for (let i = 0, ms = nominalMs; i < 4; i++) {
    const delta = nominalMs - Date.parse(`${formatWallClock(ms, timezone)}Z`);
    if (!delta) return ms;
    ms += delta;
  }
  return undefined;
}
export function healthClock(ms: number, timezone: string): { date: string; hour: number } {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 253_402_300_799_999) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  let wall: string;
  try { wall = formatWallClock(ms, timezone); }
  catch (err) {
    if (err instanceof RangeError && timezone !== "UTC") return healthClock(ms, "UTC");
    throw err;
  }
  const date = wall.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  return { date, hour: Number(wall.slice(11, 13)) };
}

export function untilAborted<T>(op: T | Promise<T>, signal: AbortSignal, makeAbort?: () => Error): Promise<T> {
  let onAbort: () => void;
  const stopped = new Promise<never>((_, rej) => {
    onAbort = () => rej(makeAbort ? makeAbort() : signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([op, stopped]).finally(() => signal.removeEventListener("abort", onAbort));
}
export function validated<T>(res: { success: true; data: T } | { success: false; error: { message: string } }, makeErr: (m: string) => Error): T {
  if (!res.success) throw makeErr(res.error.message);
  return res.data;
}

export function readCharacteristics(db: DatabaseSync): { birthYear?: number; biologicalSex?: string } {
  const row = db.prepare(`SELECT
    (SELECT birth_year FROM health_characteristics WHERE birth_year IS NOT NULL ORDER BY updated_at DESC, source_device_id LIMIT 1) birthYear,
    (SELECT biological_sex FROM health_characteristics WHERE biological_sex IS NOT NULL ORDER BY updated_at DESC, source_device_id LIMIT 1) biologicalSex`).get();
  return { birthYear: row?.birthYear == null ? undefined : Number(row.birthYear), biologicalSex: optStr(row?.biologicalSex) };
}
export function readLatestBodyMetrics(db: DatabaseSync, op: "=" | "<=", date: string) {
  const m = new Map(rows<{ metric: string; value: number }>(db, `SELECT metric, value FROM (
    SELECT metric, value, ROW_NUMBER() OVER (PARTITION BY metric ORDER BY measured_at_ms DESC, hk_uuid DESC) r
    FROM health_body_samples WHERE local_date ${op} ?
  ) WHERE r = 1`, date).map((r) => [r.metric, r.value]));
  const weightKg = m.get("body_mass_kg"), heightCm = m.get("height_cm");
  const derivedBmi = weightKg !== undefined && heightCm !== undefined && heightCm > 0
    ? Math.round(10 * weightKg / (heightCm / 100) ** 2) / 10 : undefined;
  return { weightKg, heightCm, bodyFatPct: m.get("body_fat_pct"), leanBodyMassKg: m.get("lean_body_mass_kg"), bmi: m.get("bmi") ?? derivedBmi };
}
export function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item), list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  }
  return map;
}
export function canonicalJson(value: unknown): string {
  const ser = (v: unknown): string => Array.isArray(v) ? `[${v.map(ser).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${ser((v as Record<string, unknown>)[k])}`).join(",")}}`
    : JSON.stringify(v);
  return ser(JSON.parse(JSON.stringify(value) ?? "null"));
}
export const hashCanonicalPayload = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

export function withHealthReceipt<T>(
  db: DatabaseSync, opts: { key?: string; action: string; payload: unknown; now: number; onConflict: () => never }, work: () => T,
): { replayed: boolean; result: T } {
  if (!opts.key) return { replayed: false, result: work() };
  const payloadHash = hashCanonicalPayload(opts.payload);
  const prior = db.prepare("SELECT action, payload_hash, result_json FROM health_write_receipts WHERE idempotency_key = ?").get(opts.key);
  if (prior) {
    if (prior.action !== opts.action || prior.payload_hash !== payloadHash) opts.onConflict();
    return { replayed: true, result: parseJsonVal<T>(prior.result_json) };
  }
  const result = work();
  db.prepare("INSERT INTO health_write_receipts(idempotency_key, action, payload_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(opts.key, opts.action, payloadHash, JSON.stringify(result), opts.now);
  return { replayed: false, result };
}

export function assertSchemaVersion(stored: unknown): number {
  const v = typeof stored === "bigint" || typeof stored === "number" ? Number(stored) : 0;
  if (v !== APPLE_HEALTH_SCHEMA_VERSION_V1 && v !== APPLE_HEALTH_SCHEMA_VERSION_V2) throw new AppleHealthSchemaVersionError(v);
  return v;
}
function readSchemaVersion(db: DatabaseSync): number {
  const cols = new Set(db.prepare("PRAGMA table_info(sync_meta)").all().map((r) => r.name));
  if (!cols.has("id") || !cols.has("schema_version")) throw new AppleHealthSchemaVersionError(0);
  const query = db.prepare("SELECT schema_version FROM sync_meta WHERE id = 1");
  query.setReadBigInts(true);
  return assertSchemaVersion(query.get()?.schema_version);
}
export function readSyncMeta(db: DatabaseSync): HealthSyncMeta {
  let stmt: StatementSync;
  try {
    stmt = db.prepare("SELECT clear_epoch clearTargetEpoch, applied_clear_epoch appliedClearEpoch, cleared_at clearedAt, schema_version schemaVersion FROM sync_meta WHERE id = 1");
  } catch (err) {
    readSchemaVersion(db);
    throw err;
  }
  stmt.setReadBigInts(true);
  const r = stmt.get()!;
  return {
    schemaVersion: assertSchemaVersion(r.schemaVersion), clearTargetEpoch: Number(r.clearTargetEpoch),
    appliedClearEpoch: Number(r.appliedClearEpoch), clearedAt: Number(r.clearedAt),
  };
}

export function migrateHealthSchemaV1ToV2(db: DatabaseSync): { migrated: boolean; fromVersion: number; toVersion: number } {
  db.exec("PRAGMA foreign_keys = ON");
  return runSqliteTransaction(db, () => {
    const fromVersion = readSchemaVersion(db);
    if (fromVersion === APPLE_HEALTH_SCHEMA_VERSION_V2) return { migrated: false, fromVersion, toVersion: fromVersion };
    for (const [table, columns] of Object.entries(APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS)) {
      const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
      for (const [col, def] of Object.entries(columns)) if (!existing.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
    db.exec(`${APPLE_HEALTH_V2_TABLES_DDL}
      INSERT OR IGNORE INTO health_sleep_night_sources(local_wake_date, source_device_id)
      SELECT DISTINCT s.local_wake_date, COALESCE(o.source_device_id, s.source_device_id) FROM health_sleep_segments s LEFT JOIN health_sample_sources o ON o.domain = 'sleep' AND o.hk_uuid = s.hk_uuid;
      INSERT OR IGNORE INTO health_profile(id, subjective_json, objective_json, subjective_version, objective_version, updated_at, updated_by) VALUES (1, '{}', '{}', 0, 0, 0, 'system');
      DROP VIEW IF EXISTS health_dates;
      ${APPLE_HEALTH_DATES_VIEW_V2}`);
    if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Foreign key check failed during health.sqlite migration.");
    db.prepare("UPDATE sync_meta SET schema_version = ? WHERE id = 1").run(APPLE_HEALTH_SCHEMA_VERSION_V2);
    return { migrated: true, fromVersion, toVersion: APPLE_HEALTH_SCHEMA_VERSION_V2 };
  });
}
export function initHealthSchemaV2(db: DatabaseSync): void {
  db.exec("PRAGMA foreign_keys = ON");
  runSqliteTransaction(db, () => db.exec(APPLE_HEALTH_SCHEMA_V1));
  migrateHealthSchemaV1ToV2(db);
}
export function withMemoryHealthDb<T>(work: (db: DatabaseSync) => T): T {
  const mem = new SqliteDb({ filePath: ":memory:", wal: false, onOpen: initHealthSchemaV2 });
  try { return work(mem.open()); }
  finally { mem.close(); }
}

export function regularFile(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Apple Health storage requires a regular file.");
  return stat !== undefined;
}
export function checkSafePaths(dbPath: string): { exists: boolean; hasSidecar: boolean } {
  const dirStat = fs.lstatSync(path.dirname(dbPath), { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw new Error("Unsafe Apple Health state directory.");
  return { exists: regularFile(dbPath), hasSidecar: ["-wal", "-shm", "-journal"].some((s) => regularFile(dbPath + s)) };
}
export function initOrValidateSchema(db: DatabaseSync, create: boolean): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_meta'").get()) {
    if (!create || db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) throw new AppleHealthSchemaVersionError(0);
    initHealthSchemaV2(db);
  }
  readSyncMeta(db);
}
export function openSafeHealthWriter(dbPath: string, create: boolean): SqliteDb | undefined {
  const { exists } = checkSafePaths(dbPath);
  if (!create && !exists) return undefined;
  const dir = path.dirname(dbPath);
  if (!exists) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(dbPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600));
  }
  const sq = new SqliteDb({
    filePath: dbPath, secureDelete: true,
    onOpen: (db) => {
      fs.chmodSync(dir, 0o700);
      fs.chmodSync(dbPath, 0o600);
      initOrValidateSchema(db, create);
    },
  });
  sq.open();
  return sq;
}
export function openSafeHealthReader(dbPath: string, configured: boolean): { db: DatabaseSync; cacheable: boolean } | undefined {
  const { exists, hasSidecar } = checkSafePaths(dbPath);
  if (!exists) return undefined;
  const db = new DatabaseSync(!configured && !hasSidecar ? `${pathToFileURL(dbPath).href}?immutable=1` : dbPath, { readOnly: true });
  try {
    initOrValidateSchema(db, false);
    return { db, cacheable: configured };
  } catch (err) {
    db.close();
    throw err;
  }
}
export async function backupSafeHealthSqlite(dbPath: string, destPath: string, writer?: SqliteDb): Promise<string | undefined> {
  if (!checkSafePaths(dbPath).exists) return undefined;
  if (path.resolve(destPath) === dbPath) throw new Error("Apple Health backup requires a separate destination.");
  const destExists = regularFile(destPath);
  if (destExists) {
    const dest = fs.statSync(destPath), src = fs.statSync(dbPath);
    if (dest.nlink !== 1 || (dest.dev === src.dev && dest.ino === src.ino)) throw new Error("Unsafe Apple Health backup destination.");
  }
  for (const s of ["-wal", "-shm", "-journal"]) regularFile(destPath + s);
  const fd = fs.openSync(destPath, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | (destExists ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL), 0o600);
  try { fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
  if (writer?.isOpen) {
    readSyncMeta(writer.db);
    await writer.backupTo(destPath, { rate: 256 });
  } else {
    const tmp = new SqliteDb({ filePath: dbPath, readOnly: true, foreignKeys: false, onOpen: (d) => initOrValidateSchema(d, false) });
    try { await tmp.backupTo(destPath, { rate: 256 }); } finally { tmp.close(); }
  }
  const sha = createHash("sha256");
  for await (const chunk of fs.createReadStream(destPath)) sha.update(chunk);
  return sha.digest("hex");
}
