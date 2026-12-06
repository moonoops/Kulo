import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { runSqliteTransaction } from "../core/sqlite-db.js";

export const APPLE_HEALTH_SCHEMA_VERSION_V1 = 1;
export const APPLE_HEALTH_SCHEMA_VERSION_V2 = 2;
export const DAY_MS = 86_400_000;
export const IN_JSON = "(SELECT value FROM json_each(?))";

export class HealthBodyError<B extends { error: string; message?: string } = { error: string; message?: string }> extends Error {
  constructor(readonly status: number, readonly body: B) { super(body.message ?? body.error); }
}
export class AppleHealthSchemaVersionError extends Error {
  constructor(readonly foundVersion: number, readonly maxSupportedVersion = APPLE_HEALTH_SCHEMA_VERSION_V2) {
    super(`Unsupported health.sqlite schema version ${foundVersion} (maximum supported: ${maxSupportedVersion}).`);
    this.name = "AppleHealthSchemaVersionError";
  }
}

const tbl = (name: string, cols: string, noRowid = false, ifNot = true) =>
  `CREATE TABLE ${ifNot ? "IF NOT EXISTS " : ""}${name} (${cols})${noRowid ? " WITHOUT ROWID" : ""};`;
const idx = (name: string, on: string, opts = "", ifNot = true) =>
  `CREATE ${opts}INDEX ${ifNot ? "IF NOT EXISTS " : ""}${name} ON ${on};`;
const datesView = (sleepSrc: string, extra = "") => [
  "CREATE VIEW health_dates AS",
  "  SELECT local_date, category, source_device_id FROM health_daily_metrics UNION ALL",
  `  ${sleepSrc} UNION ALL`,
  "  SELECT w.local_date, 'workouts', o.source_device_id FROM health_workouts w"
    + " JOIN health_sample_sources o ON o.domain='workouts' AND o.hk_uuid=w.hk_uuid UNION ALL",
  "  SELECT b.local_date, 'body', o.source_device_id FROM health_body_samples b"
    + ` JOIN health_sample_sources o ON o.domain='body' AND o.hk_uuid=b.hk_uuid${extra};`,
].join("\n");

export const APPLE_HEALTH_SCHEMA_V1 = [
  tbl("sync_meta", [
    "id INTEGER PRIMARY KEY CHECK(id=1), clear_epoch INTEGER NOT NULL, applied_clear_epoch INTEGER NOT NULL",
    "cleared_at INTEGER NOT NULL, schema_version INTEGER NOT NULL",
  ].join(", "), false, false),
  "INSERT INTO sync_meta VALUES (1,0,0,0,1);",
  tbl("health_sources", [
    "source_device_id TEXT PRIMARY KEY, device_name TEXT NOT NULL, source_kind TEXT NOT NULL",
    "platform_version TEXT, timezone TEXT, enabled_categories TEXT NOT NULL, last_synced_at INTEGER NOT NULL",
  ].join(", "), false, false),
  tbl("health_daily_metrics", [
    "local_date TEXT NOT NULL, metric TEXT NOT NULL, source_device_id TEXT NOT NULL, category TEXT NOT NULL, unit TEXT NOT NULL",
    "sum_value REAL, avg_value REAL, min_value REAL, max_value REAL, latest_value REAL, sample_count INTEGER",
    "timezone TEXT NOT NULL, source_kind TEXT NOT NULL, priority_kind TEXT NOT NULL, source_origin TEXT NOT NULL",
    "computed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(local_date, metric, source_device_id)",
  ].join(", "), false, false),
  tbl("health_daily_tombstones", [
    "local_date TEXT NOT NULL, metric TEXT NOT NULL, source_device_id TEXT NOT NULL",
    "computed_at INTEGER NOT NULL, PRIMARY KEY(local_date,metric,source_device_id)",
  ].join(", "), false, false),
  tbl("health_sleep_segments", [
    "hk_uuid TEXT PRIMARY KEY, local_wake_date TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL",
    "stage TEXT NOT NULL, timezone TEXT NOT NULL, source_name TEXT, source_bundle_id TEXT, source_device_id TEXT NOT NULL, source_origin TEXT NOT NULL",
  ].join(", "), false, false),
  idx("sleep_by_start", "health_sleep_segments(local_wake_date,start_ms)", "", false),
  idx("sleep_by_end", "health_sleep_segments(local_wake_date,end_ms)", "", false),
  tbl("health_sleep_nights", [
    "local_wake_date TEXT PRIMARY KEY, sleep_start_ms INTEGER, sleep_end_ms INTEGER, time_in_bed_sec REAL NOT NULL",
    "total_asleep_sec REAL NOT NULL, core_sec REAL NOT NULL, deep_sec REAL NOT NULL, rem_sec REAL NOT NULL",
    "unspecified_asleep_sec REAL NOT NULL, awake_sec REAL NOT NULL, efficiency_pct REAL",
  ].join(", "), false, false),
  tbl("health_workouts", [
    "hk_uuid TEXT PRIMARY KEY, local_date TEXT NOT NULL, activity_type TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL",
    "duration_sec REAL NOT NULL, active_energy_kcal REAL, distance_m REAL, avg_hr_bpm REAL, max_hr_bpm REAL, is_indoor INTEGER",
    "timezone TEXT NOT NULL, source_name TEXT, content_fingerprint TEXT NOT NULL, source_device_id TEXT NOT NULL, source_origin TEXT NOT NULL",
  ].join(", "), false, false),
  idx("workouts_by_fingerprint", "health_workouts(content_fingerprint)", "", false),
  idx("workouts_by_date", "health_workouts(local_date, start_ms)", "", false),
  tbl("health_body_samples", [
    "hk_uuid TEXT PRIMARY KEY, local_date TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, unit TEXT NOT NULL",
    "measured_at_ms INTEGER NOT NULL, timezone TEXT NOT NULL, source_name TEXT, content_fingerprint TEXT NOT NULL",
    "source_device_id TEXT NOT NULL, source_origin TEXT NOT NULL",
  ].join(", "), false, false),
  idx("body_by_fingerprint", "health_body_samples(content_fingerprint)", "", false),
  idx("body_by_date", "health_body_samples(local_date, measured_at_ms)", "", false),
  tbl("health_sample_sources", [
    "domain TEXT NOT NULL, hk_uuid TEXT NOT NULL, source_device_id TEXT NOT NULL",
    "PRIMARY KEY(domain,hk_uuid,source_device_id)",
  ].join(", "), false, false),
  idx("samples_by_source", "health_sample_sources(source_device_id,domain,hk_uuid)", "", false),
  tbl("health_sync_batches", [
    "clear_epoch INTEGER NOT NULL, source_device_id TEXT NOT NULL, batch_id TEXT NOT NULL",
    "content_hash TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(clear_epoch,source_device_id,batch_id)",
  ].join(", "), false, false),
  datesView(
    "SELECT local_wake_date, 'sleep', o.source_device_id FROM health_sleep_segments s"
    + " JOIN health_sample_sources o ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid",
  ),
].join("\n");

export const APPLE_HEALTH_DATES_VIEW_V2 = datesView(
  "SELECT local_wake_date, 'sleep', source_device_id FROM health_sleep_night_sources",
  " UNION ALL\n  SELECT local_date, 'activity', source_device_id FROM health_activity_summaries",
);

export const APPLE_HEALTH_V2_TABLES_DDL = [
  tbl("health_sleep_night_sources", "local_wake_date TEXT NOT NULL, source_device_id TEXT NOT NULL, PRIMARY KEY (local_wake_date, source_device_id)", true),
  idx("idx_sleep_night_sources_dev", "health_sleep_night_sources(source_device_id, local_wake_date)"),
  tbl("health_timeseries_samples", [
    "source_device_id TEXT NOT NULL, metric TEXT NOT NULL, local_date TEXT NOT NULL, bucket_start_ms INTEGER NOT NULL, resolution_sec INTEGER NOT NULL",
    "hk_uuid TEXT, val_avg REAL, val_min REAL, val_max REAL, sample_count INTEGER NOT NULL DEFAULT 1, unit TEXT NOT NULL, timezone TEXT NOT NULL",
    "computed_at INTEGER NOT NULL, meta_json TEXT, PRIMARY KEY (source_device_id, metric, local_date, bucket_start_ms, resolution_sec)",
  ].join(", "), true),
  idx("idx_ts_metric_date", "health_timeseries_samples(metric, local_date, bucket_start_ms)"),
  idx("idx_ts_date_prune", "health_timeseries_samples(local_date)"),
  idx("idx_ts_hk_uuid", "health_timeseries_samples(hk_uuid) WHERE hk_uuid IS NOT NULL", "UNIQUE "),
  tbl("health_timeseries_tombstones", [
    "source_device_id TEXT NOT NULL, metric TEXT NOT NULL, local_date TEXT NOT NULL",
    "deleted_at INTEGER NOT NULL, PRIMARY KEY (source_device_id, metric, local_date)",
  ].join(", "), true),
  tbl("health_workout_hr_samples", [
    "workout_hk_uuid TEXT NOT NULL, local_date TEXT NOT NULL, offset_sec INTEGER NOT NULL, hr_bpm REAL NOT NULL",
    "PRIMARY KEY (workout_hk_uuid, offset_sec)",
    "FOREIGN KEY (workout_hk_uuid) REFERENCES health_workouts(hk_uuid) ON DELETE CASCADE",
  ].join(", "), true),
  idx("idx_workout_hr_date", "health_workout_hr_samples(local_date)"),
  tbl("health_activity_summaries", [
    "source_device_id TEXT NOT NULL, local_date TEXT NOT NULL, move_mode TEXT NOT NULL DEFAULT 'active_energy'",
    "active_energy_kcal REAL, active_energy_goal REAL, move_time_min REAL, move_time_goal REAL, exercise_min REAL, exercise_goal REAL",
    "stand_hours REAL, stand_goal REAL, is_paused INTEGER NOT NULL DEFAULT 0, computed_at INTEGER NOT NULL, PRIMARY KEY (source_device_id, local_date)",
  ].join(", "), true),
  tbl("health_characteristics", "source_device_id TEXT PRIMARY KEY, birth_year INTEGER, biological_sex TEXT, updated_at INTEGER NOT NULL", true),
  tbl("health_profile", [
    "id INTEGER PRIMARY KEY CHECK (id = 1), subjective_json TEXT NOT NULL DEFAULT '{}'",
    "objective_json TEXT NOT NULL DEFAULT '{}', subjective_version INTEGER NOT NULL DEFAULT 0",
    "objective_version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0",
    "updated_by TEXT NOT NULL DEFAULT 'system'",
  ].join(", ")),
  tbl("health_profile_revisions", [
    "version INTEGER PRIMARY KEY, subjective_json TEXT NOT NULL, changed_by TEXT NOT NULL",
    "change_summary TEXT NOT NULL, created_at INTEGER NOT NULL",
  ].join(", ")),
  tbl("health_baselines", [
    "local_date TEXT NOT NULL, metric TEXT NOT NULL, value_today REAL, mean_7d REAL, mean_30d REAL, sd_30d REAL",
    "mean_90d REAL, sd_90d REAL, z_score_30d REAL, valid_days_30d INTEGER NOT NULL DEFAULT 0",
    "tz_grace_active INTEGER NOT NULL DEFAULT 0, computed_at INTEGER NOT NULL, PRIMARY KEY (local_date, metric)",
  ].join(", "), true),
  idx("idx_baselines_metric_date", "health_baselines(metric, local_date)"),
  tbl("health_training_sessions", [
    "id TEXT PRIMARY KEY, canonical_session_id TEXT NOT NULL, content_revision INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL, external_id TEXT",
    "local_date TEXT NOT NULL, start_ms INTEGER, end_ms INTEGER, duration_sec INTEGER, timezone TEXT NOT NULL, title TEXT, category TEXT NOT NULL DEFAULT 'strength'",
    "rpe REAL, total_volume_kg REAL, total_hard_sets INTEGER, notes TEXT, fused_workout_hk_uuid TEXT, fusion_confidence REAL, fusion_method TEXT, raw_meta_json TEXT",
    "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, FOREIGN KEY (fused_workout_hk_uuid) REFERENCES health_workouts(hk_uuid) ON DELETE SET NULL",
  ].join(", ")),
  idx("idx_training_source_ext", "health_training_sessions(source, external_id) WHERE external_id IS NOT NULL", "UNIQUE "),
  idx("idx_training_date", "health_training_sessions(local_date, start_ms)"),
  idx("idx_training_canonical", "health_training_sessions(canonical_session_id)"),
  idx("idx_training_fused_workout", "health_training_sessions(fused_workout_hk_uuid) WHERE fused_workout_hk_uuid IS NOT NULL"),
  tbl("health_training_workout_links", [
    "session_id TEXT NOT NULL, workout_hk_uuid TEXT NOT NULL, iou_score REAL NOT NULL, fusion_method TEXT NOT NULL, created_at INTEGER NOT NULL",
    "PRIMARY KEY (session_id, workout_hk_uuid), FOREIGN KEY (session_id) REFERENCES health_training_sessions(id) ON DELETE CASCADE",
    "FOREIGN KEY (workout_hk_uuid) REFERENCES health_workouts(hk_uuid) ON DELETE CASCADE",
  ].join(", "), true),
  tbl("health_training_exercises", [
    "id TEXT PRIMARY KEY, session_id TEXT NOT NULL, order_index INTEGER NOT NULL, raw_name TEXT NOT NULL, canonical_name TEXT",
    "muscle_group TEXT, equipment TEXT, laterality TEXT, superset_group TEXT, notes TEXT, FOREIGN KEY (session_id) REFERENCES health_training_sessions(id) ON DELETE CASCADE",
  ].join(", ")),
  idx("idx_training_ex_session", "health_training_exercises(session_id, order_index)"),
  idx("idx_training_ex_canonical", "health_training_exercises(canonical_name, muscle_group)"),
  tbl("health_training_sets", [
    "id TEXT PRIMARY KEY, exercise_id TEXT NOT NULL, set_index INTEGER NOT NULL, set_type TEXT NOT NULL DEFAULT 'working', weight_kg REAL",
    "input_unit TEXT NOT NULL DEFAULT 'kg', reps INTEGER, duration_sec INTEGER, distance_m REAL, rpe REAL, rir REAL, completed INTEGER NOT NULL DEFAULT 1, e1rm_kg REAL",
    "FOREIGN KEY (exercise_id) REFERENCES health_training_exercises(id) ON DELETE CASCADE",
  ].join(", ")),
  idx("idx_training_sets_ex", "health_training_sets(exercise_id, set_index)"),
  tbl("health_training_sync_state", [
    "source TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, vault_ref TEXT, bound_origin TEXT, last_synced_date TEXT, last_sync_at INTEGER",
    "last_error TEXT, consecutive_auth_fails INTEGER NOT NULL DEFAULT 0, schema_drift_count INTEGER NOT NULL DEFAULT 0, schema_drift_keys_json TEXT, config_json TEXT",
  ].join(", "), true),
  tbl("health_write_receipts", [
    "idempotency_key TEXT PRIMARY KEY, action TEXT NOT NULL, payload_hash TEXT NOT NULL",
    "result_json TEXT NOT NULL, created_at INTEGER NOT NULL",
  ].join(", "), true),
  idx("idx_write_receipts_created", "health_write_receipts(created_at)"),
  tbl("health_event_log", [
    "event_key TEXT PRIMARY KEY, event_type TEXT NOT NULL, rule_id TEXT, topic_id TEXT",
    "clear_epoch INTEGER NOT NULL, notified_revision INTEGER NOT NULL DEFAULT 1, triggered_at INTEGER NOT NULL",
  ].join(", "), true),
].join("\n");

export const APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS = {
  health_sources: { device_model: "TEXT", metric_coverage_json: "TEXT", collector_version: "INTEGER NOT NULL DEFAULT 1" },
  health_sleep_nights: {
    primary_timezone: "TEXT", avg_hr_bpm: "REAL", min_hr_bpm: "REAL",
    avg_resp_rate: "REAL", avg_spo2_pct: "REAL", wrist_temp_c: "REAL",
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

export const rows = <T = Record<string, SQLOutputValue>>(db: DatabaseSync, sql: string, ...p: SQLInputValue[]): T[] =>
  db.prepare(sql).all(...p) as T[];
export const deleteBy = (db: DatabaseSync, tables: readonly string[], where: string, ...p: SQLInputValue[]): void => {
  for (const t of tables) db.prepare(`DELETE FROM ${t} WHERE ${where}`).run(...p);
};
export const deviceRankSql = (col: string): string =>
  `CASE ${col} WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3 WHEN 'ios' THEN 3 WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 WHEN 'ipados' THEN 1 ELSE 0 END DESC`;
export const DAILY_SOURCE_ORDER_SQL = `${deviceRankSql("priority_kind")}, COALESCE(sample_count, 0) DESC, updated_at DESC, source_device_id ASC`;
export const ACTIVITY_SUMMARY_COLS = [
  "move_mode moveMode, active_energy_kcal activeEnergyKcal, active_energy_goal activeEnergyGoal",
  "move_time_min moveTimeMin, move_time_goal moveTimeGoal, exercise_min exerciseMin, exercise_goal exerciseGoal",
  "stand_hours standHours, stand_goal standGoal, is_paused isPaused",
].join(", ");

export const dayStr = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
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

export function untilAborted<T>(op: T | Promise<T>, signal: AbortSignal, makeAbort?: () => Error): Promise<T> {
  let onAbort: () => void;
  const stopped = new Promise<never>((_, rej) => {
    onAbort = () => rej(makeAbort ? makeAbort() : signal.reason);
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([op, stopped]).finally(() => signal.removeEventListener("abort", onAbort));
}

export function validated<T>(
  res: { success: true; data: T } | { success: false; error: { message: string } },
  makeErr: (message: string) => Error,
): T {
  if (!res.success) throw makeErr(res.error.message);
  return res.data;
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
    if (list) list.push(item); else map.set(key, [item]);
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
export const hashCanonicalPayload = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

export function withHealthReceipt<T>(
  db: DatabaseSync,
  opts: { key?: string; action: string; payload: unknown; now: number; onConflict: () => never },
  work: () => T,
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

export function migrateHealthSchemaV1ToV2(db: DatabaseSync): { migrated: boolean; fromVersion: number; toVersion: number } {
  db.exec("PRAGMA foreign_keys = ON");
  return runSqliteTransaction(db, () => {
    const cols = new Set(db.prepare("PRAGMA table_info(sync_meta)").all().map((r) => r.name));
    if (!cols.has("id") || !cols.has("schema_version")) throw new AppleHealthSchemaVersionError(0);
    const query = db.prepare("SELECT schema_version FROM sync_meta WHERE id = 1");
    query.setReadBigInts(true);
    const stored = query.get()?.schema_version;
    const fromVersion = typeof stored === "bigint" || typeof stored === "number" ? Number(stored) : 0;
    if (fromVersion !== APPLE_HEALTH_SCHEMA_VERSION_V1 && fromVersion !== APPLE_HEALTH_SCHEMA_VERSION_V2) {
      throw new AppleHealthSchemaVersionError(fromVersion);
    }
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
