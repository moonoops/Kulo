import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";
import { SqliteDb, runSqliteTransaction } from "../core/sqlite-db.js";

export const APPLE_HEALTH_SCHEMA_VERSION_V1 = 1;
export const APPLE_HEALTH_SCHEMA_VERSION_V2 = 2;
export const DAY_MS = 86_400_000;
export const IN_JSON = "(SELECT value FROM json_each(?))";

type ErrBody = { error: string; message?: string };
export class HealthBodyError<B extends ErrBody = ErrBody> extends Error {
  constructor(readonly status: number, readonly body: B) { super(body.message ?? body.error); }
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

// Expand compact DDL tokens: !T = TEXT NOT NULL, !I = INTEGER NOT NULL, !R = REAL NOT NULL, @T = TEXT PRIMARY KEY
const expandDdl = (s: string) =>
  s.replaceAll("!T", "TEXT NOT NULL").replaceAll("!I", "INTEGER NOT NULL")
    .replaceAll("!R", "REAL NOT NULL").replaceAll("@T", "TEXT PRIMARY KEY");
const tbl = (name: string, flags: string, ...cols: string[]) =>
  `CREATE TABLE ${flags.includes("!") ? "" : "IF NOT EXISTS "}${name} (${expandDdl(cols.join(", "))})${flags.includes("w") ? " WITHOUT ROWID" : ""};`;
const idx = (name: string, on: string, flags = "") =>
  `CREATE ${flags.includes("u") ? "UNIQUE " : ""}INDEX ${flags.includes("!") ? "" : "IF NOT EXISTS "}${name} ON ${on};`;
const datesView = (sleepSrc: string, extra = "") => [
  "CREATE VIEW health_dates AS",
  "  SELECT local_date, category, source_device_id FROM health_daily_metrics UNION ALL",
  `  ${sleepSrc} UNION ALL`,
  "  SELECT w.local_date, 'workouts', o.source_device_id FROM health_workouts w JOIN health_sample_sources o ON o.domain='workouts' AND o.hk_uuid=w.hk_uuid UNION ALL",
  `  SELECT b.local_date, 'body', o.source_device_id FROM health_body_samples b JOIN health_sample_sources o ON o.domain='body' AND o.hk_uuid=b.hk_uuid${extra};`,
].join("\n");

export const APPLE_HEALTH_SCHEMA_V1 = [
  tbl("sync_meta", "!", "id INTEGER PRIMARY KEY CHECK(id=1), clear_epoch !I, applied_clear_epoch !I, cleared_at !I, schema_version !I"),
  "INSERT INTO sync_meta VALUES (1,0,0,0,1);",
  tbl("health_sources", "!",
    "source_device_id @T, device_name !T, source_kind !T, platform_version TEXT, timezone TEXT, enabled_categories !T, last_synced_at !I"),
  tbl("health_daily_metrics", "!",
    "local_date !T, metric !T, source_device_id !T, category !T, unit !T, sum_value REAL, avg_value REAL, min_value REAL",
    "max_value REAL, latest_value REAL, sample_count INTEGER, timezone !T, source_kind !T, priority_kind !T, source_origin !T",
    "computed_at !I, updated_at !I, PRIMARY KEY(local_date, metric, source_device_id)"),
  tbl("health_daily_tombstones", "!", "local_date !T, metric !T, source_device_id !T, computed_at !I, PRIMARY KEY(local_date,metric,source_device_id)"),
  tbl("health_sleep_segments", "!",
    "hk_uuid @T, local_wake_date !T, start_ms !I, end_ms !I, stage !T, timezone !T, source_name TEXT, source_bundle_id TEXT, source_device_id !T, source_origin !T"),
  idx("sleep_by_start", "health_sleep_segments(local_wake_date,start_ms)", "!"),
  idx("sleep_by_end", "health_sleep_segments(local_wake_date,end_ms)", "!"),
  tbl("health_sleep_nights", "!",
    "local_wake_date @T, sleep_start_ms INTEGER, sleep_end_ms INTEGER, time_in_bed_sec !R, total_asleep_sec !R",
    "core_sec !R, deep_sec !R, rem_sec !R, unspecified_asleep_sec !R, awake_sec !R, efficiency_pct REAL"),
  tbl("health_workouts", "!",
    "hk_uuid @T, local_date !T, activity_type !T, start_ms !I, end_ms !I, duration_sec !R, active_energy_kcal REAL",
    "distance_m REAL, avg_hr_bpm REAL, max_hr_bpm REAL, is_indoor INTEGER, timezone !T, source_name TEXT, content_fingerprint !T, source_device_id !T, source_origin !T"),
  idx("workouts_by_fingerprint", "health_workouts(content_fingerprint)", "!"),
  idx("workouts_by_date", "health_workouts(local_date, start_ms)", "!"),
  tbl("health_body_samples", "!",
    "hk_uuid @T, local_date !T, metric !T, value !R, unit !T, measured_at_ms !I, timezone !T, source_name TEXT, content_fingerprint !T, source_device_id !T, source_origin !T"),
  idx("body_by_fingerprint", "health_body_samples(content_fingerprint)", "!"),
  idx("body_by_date", "health_body_samples(local_date, measured_at_ms)", "!"),
  tbl("health_sample_sources", "!", "domain !T, hk_uuid !T, source_device_id !T, PRIMARY KEY(domain,hk_uuid,source_device_id)"),
  idx("samples_by_source", "health_sample_sources(source_device_id,domain,hk_uuid)", "!"),
  tbl("health_sync_batches", "!", "clear_epoch !I, source_device_id !T, batch_id !T, content_hash !T, received_at !I, PRIMARY KEY(clear_epoch,source_device_id,batch_id)"),
  datesView("SELECT local_wake_date, 'sleep', o.source_device_id FROM health_sleep_segments s JOIN health_sample_sources o ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid"),
].join("\n");

export const APPLE_HEALTH_DATES_VIEW_V2 = datesView(
  "SELECT local_wake_date, 'sleep', source_device_id FROM health_sleep_night_sources",
  " UNION ALL\n  SELECT local_date, 'activity', source_device_id FROM health_activity_summaries",
);

export const APPLE_HEALTH_V2_TABLES_DDL = [
  tbl("health_sleep_night_sources", "w", "local_wake_date !T, source_device_id !T, PRIMARY KEY (local_wake_date, source_device_id)"),
  idx("idx_sleep_night_sources_dev", "health_sleep_night_sources(source_device_id, local_wake_date)"),
  tbl("health_timeseries_samples", "w",
    "source_device_id !T, metric !T, local_date !T, bucket_start_ms !I, resolution_sec !I, hk_uuid TEXT, val_avg REAL, val_min REAL, val_max REAL",
    "sample_count !I DEFAULT 1, unit !T, timezone !T, computed_at !I, meta_json TEXT, PRIMARY KEY (source_device_id, metric, local_date, bucket_start_ms, resolution_sec)"),
  idx("idx_ts_metric_date", "health_timeseries_samples(metric, local_date, bucket_start_ms)"),
  idx("idx_ts_date_prune", "health_timeseries_samples(local_date)"),
  idx("idx_ts_hk_uuid", "health_timeseries_samples(hk_uuid) WHERE hk_uuid IS NOT NULL", "u"),
  tbl("health_timeseries_tombstones", "w", "source_device_id !T, metric !T, local_date !T, deleted_at !I, PRIMARY KEY (source_device_id, metric, local_date)"),
  tbl("health_workout_hr_samples", "w",
    "workout_hk_uuid !T, local_date !T, offset_sec !I, hr_bpm !R, PRIMARY KEY (workout_hk_uuid, offset_sec)",
    "FOREIGN KEY (workout_hk_uuid) REFERENCES health_workouts(hk_uuid) ON DELETE CASCADE"),
  idx("idx_workout_hr_date", "health_workout_hr_samples(local_date)"),
  tbl("health_activity_summaries", "w",
    "source_device_id !T, local_date !T, move_mode !T DEFAULT 'active_energy', active_energy_kcal REAL, active_energy_goal REAL",
    "move_time_min REAL, move_time_goal REAL, exercise_min REAL, exercise_goal REAL, stand_hours REAL, stand_goal REAL",
    "is_paused !I DEFAULT 0, computed_at !I, PRIMARY KEY (source_device_id, local_date)"),
  tbl("health_characteristics", "w", "source_device_id @T, birth_year INTEGER, biological_sex TEXT, updated_at !I"),
  tbl("health_profile", "",
    "id INTEGER PRIMARY KEY CHECK (id = 1), subjective_json !T DEFAULT '{}', objective_json !T DEFAULT '{}'",
    "subjective_version !I DEFAULT 0, objective_version !I DEFAULT 0, updated_at !I DEFAULT 0, updated_by !T DEFAULT 'system'"),
  tbl("health_profile_revisions", "", "version INTEGER PRIMARY KEY, subjective_json !T, changed_by !T, change_summary !T, created_at !I"),
  tbl("health_baselines", "w",
    "local_date !T, metric !T, value_today REAL, mean_7d REAL, mean_30d REAL, sd_30d REAL, mean_90d REAL, sd_90d REAL",
    "z_score_30d REAL, valid_days_30d !I DEFAULT 0, tz_grace_active !I DEFAULT 0, computed_at !I, PRIMARY KEY (local_date, metric)"),
  idx("idx_baselines_metric_date", "health_baselines(metric, local_date)"),
  tbl("health_training_sessions", "",
    "id @T, canonical_session_id !T, content_revision !I DEFAULT 1, source !T, external_id TEXT, local_date !T, start_ms INTEGER, end_ms INTEGER",
    "duration_sec INTEGER, timezone !T, title TEXT, category !T DEFAULT 'strength', rpe REAL, total_volume_kg REAL, total_hard_sets INTEGER",
    "notes TEXT, fused_workout_hk_uuid TEXT, fusion_confidence REAL, fusion_method TEXT, raw_meta_json TEXT, created_at !I, updated_at !I",
    "FOREIGN KEY (fused_workout_hk_uuid) REFERENCES health_workouts(hk_uuid) ON DELETE SET NULL"),
  idx("idx_training_source_ext", "health_training_sessions(source, external_id) WHERE external_id IS NOT NULL", "u"),
  idx("idx_training_date", "health_training_sessions(local_date, start_ms)"),
  idx("idx_training_canonical", "health_training_sessions(canonical_session_id)"),
  idx("idx_training_fused_workout", "health_training_sessions(fused_workout_hk_uuid) WHERE fused_workout_hk_uuid IS NOT NULL"),
  tbl("health_training_workout_links", "w",
    "session_id !T, workout_hk_uuid !T, iou_score !R, fusion_method !T, created_at !I, PRIMARY KEY (session_id, workout_hk_uuid)",
    "FOREIGN KEY (session_id) REFERENCES health_training_sessions(id) ON DELETE CASCADE, FOREIGN KEY (workout_hk_uuid) REFERENCES health_workouts(hk_uuid) ON DELETE CASCADE"),
  tbl("health_training_exercises", "",
    "id @T, session_id !T, order_index !I, raw_name !T, canonical_name TEXT, muscle_group TEXT, equipment TEXT, laterality TEXT",
    "superset_group TEXT, notes TEXT, FOREIGN KEY (session_id) REFERENCES health_training_sessions(id) ON DELETE CASCADE"),
  idx("idx_training_ex_session", "health_training_exercises(session_id, order_index)"),
  idx("idx_training_ex_canonical", "health_training_exercises(canonical_name, muscle_group)"),
  tbl("health_training_sets", "",
    "id @T, exercise_id !T, set_index !I, set_type !T DEFAULT 'working', weight_kg REAL, input_unit !T DEFAULT 'kg', reps INTEGER",
    "duration_sec INTEGER, distance_m REAL, rpe REAL, rir REAL, completed !I DEFAULT 1, e1rm_kg REAL",
    "FOREIGN KEY (exercise_id) REFERENCES health_training_exercises(id) ON DELETE CASCADE"),
  idx("idx_training_sets_ex", "health_training_sets(exercise_id, set_index)"),
  tbl("health_training_sync_state", "w",
    "source @T, enabled !I DEFAULT 0, vault_ref TEXT, bound_origin TEXT, last_synced_date TEXT, last_sync_at INTEGER, last_error TEXT",
    "consecutive_auth_fails !I DEFAULT 0, schema_drift_count !I DEFAULT 0, schema_drift_keys_json TEXT, config_json TEXT"),
  tbl("health_write_receipts", "w", "idempotency_key @T, action !T, payload_hash !T, result_json !T, created_at !I"),
  idx("idx_write_receipts_created", "health_write_receipts(created_at)"),
  tbl("health_event_log", "w",
    "event_key @T, event_type !T, rule_id TEXT, topic_id TEXT, clear_epoch !I, notified_revision !I DEFAULT 1, triggered_at !I"),
].join("\n");

export const APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS = {
  health_sources: { device_model: "TEXT", metric_coverage_json: "TEXT", collector_version: "INTEGER NOT NULL DEFAULT 1" },
  health_sleep_nights: {
    primary_timezone: "TEXT", avg_hr_bpm: "REAL", min_hr_bpm: "REAL", avg_resp_rate: "REAL", avg_spo2_pct: "REAL", wrist_temp_c: "REAL",
  },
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
  `INSERT INTO ${table} (${cols}) VALUES (${placeholders(cols.split(",").length)}) `
  + `ON CONFLICT(${conflict}) DO UPDATE SET ${setClause}${where ? ` WHERE ${where}` : ""}`;
export const camelKey = (s: string): string => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
export const camelRow = <T = Record<string, SQLOutputValue>>(row: Record<string, SQLOutputValue>): T =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [camelKey(k), v])) as T;
export const rows = <T = Record<string, SQLOutputValue>>(db: DatabaseSync, sql: string, ...p: SQLInputValue[]): T[] =>
  db.prepare(sql).all(...p) as T[];
export const camelRows = <T = Record<string, SQLOutputValue>>(db: DatabaseSync, sql: string, ...p: SQLInputValue[]): T[] =>
  db.prepare(sql).all(...p).map((r) => camelRow<T>(r));
export const deleteBy = (db: DatabaseSync, tables: readonly string[], where: string, ...p: SQLInputValue[]): void => {
  for (const t of tables) db.prepare(`DELETE FROM ${t} WHERE ${where}`).run(...p);
};
export const deviceRankSql = (col: string): string =>
  `CASE ${col} WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3 WHEN 'ios' THEN 3 WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 WHEN 'ipados' THEN 1 ELSE 0 END DESC`;
export const DAILY_SOURCE_ORDER_SQL = `${deviceRankSql("priority_kind")}, COALESCE(sample_count, 0) DESC, updated_at DESC, source_device_id ASC`;
export const ACTIVITY_SUMMARY_COLS =
  "move_mode,active_energy_kcal,active_energy_goal,move_time_min,move_time_goal,exercise_min,exercise_goal,stand_hours,stand_goal,is_paused";
export const dayStr = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export const workoutType = (name: string): string =>
  name.replace(/^HKWorkoutActivityType/i, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

export function shiftLocalDate(localDate: string, deltaDays: number): string {
  const ms = Date.parse(`${localDate}T00:00:00Z`);
  if (!/^\d{4}-\d\d-\d\d$/.test(localDate) || !Number.isFinite(ms) || dayStr(ms) !== localDate || !Number.isInteger(deltaDays)) {
    throw new RangeError("Invalid local date");
  }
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
  try {
    wall = formatWallClock(ms, timezone);
  } catch (err) {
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
export function validated<T>(
  res: { success: true; data: T } | { success: false; error: { message: string } }, makeErr: (message: string) => Error,
): T {
  if (!res.success) throw makeErr(res.error.message);
  return res.data;
}

export function readCharacteristics(db: DatabaseSync): { birthYear?: number; biologicalSex?: string } {
  const row = db.prepare(`SELECT
    (SELECT birth_year FROM health_characteristics WHERE birth_year IS NOT NULL ORDER BY updated_at DESC, source_device_id LIMIT 1) birthYear,
    (SELECT biological_sex FROM health_characteristics WHERE biological_sex IS NOT NULL ORDER BY updated_at DESC, source_device_id LIMIT 1) biologicalSex`).get();
  return {
    birthYear: row?.birthYear == null ? undefined : Number(row.birthYear),
    biologicalSex: row?.biologicalSex == null ? undefined : String(row.biologicalSex),
  };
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
  const ser = (v: unknown): string => Array.isArray(v)
    ? `[${v.map(ser).join(",")}]`
    : v && typeof v === "object"
      ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${ser((v as Record<string, unknown>)[k])}`).join(",")}}`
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
    return { replayed: true, result: JSON.parse(String(prior.result_json)) as T };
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
    stmt = db.prepare(
      "SELECT clear_epoch clearTargetEpoch, applied_clear_epoch appliedClearEpoch, cleared_at clearedAt, schema_version schemaVersion FROM sync_meta WHERE id = 1",
    );
  } catch (err) {
    readSchemaVersion(db);
    throw err;
  }
  stmt.setReadBigInts(true);
  const r = stmt.get();
  return {
    schemaVersion: assertSchemaVersion(r?.schemaVersion), clearTargetEpoch: Number(r!.clearTargetEpoch),
    appliedClearEpoch: Number(r!.appliedClearEpoch), clearedAt: Number(r!.clearedAt),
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
    db.exec(APPLE_HEALTH_V2_TABLES_DDL);
    db.exec(`
      INSERT OR IGNORE INTO health_sleep_night_sources(local_wake_date, source_device_id)
      SELECT DISTINCT s.local_wake_date, COALESCE(o.source_device_id, s.source_device_id)
      FROM health_sleep_segments s LEFT JOIN health_sample_sources o ON o.domain = 'sleep' AND o.hk_uuid = s.hk_uuid;
      INSERT OR IGNORE INTO health_profile(id, subjective_json, objective_json, subjective_version, objective_version, updated_at, updated_by)
      VALUES (1, '{}', '{}', 0, 0, 0, 'system');
      DROP VIEW IF EXISTS health_dates;
    `);
    db.exec(APPLE_HEALTH_DATES_VIEW_V2);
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
  try {
    return work(mem.open());
  } finally {
    mem.close();
  }
}
