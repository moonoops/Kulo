import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync, backup as sqliteBackup, type StatementSync } from "node:sqlite";
import { setImmediate as yieldToHub } from "node:timers/promises";
import {
  APPLE_HEALTH_ALL_CATEGORIES, APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_EXT_CATEGORIES, APPLE_HEALTH_HOT_TIMESERIES_DAYS,
  type AppleHealthActivitySummaryInput, type AppleHealthAllCategory, type AppleHealthBodySampleInputV2,
  type AppleHealthCharacteristicsInput, type AppleHealthDailyMetricInputV2, type AppleHealthDeletedUuidV2, type AppleHealthExtCategory,
  type AppleHealthOwnerConfig, type AppleHealthOwnerStatus, type AppleHealthSleepSegmentInput,
  type AppleHealthSourceKind, type AppleHealthSourceSyncState, type AppleHealthSyncBatch, type AppleHealthSyncBatchResponse,
  type AppleHealthSyncBatchResponseV2, type AppleHealthSyncBatchV2, type AppleHealthTimeseriesClearedDay,
  type AppleHealthTimeseriesSample, type AppleHealthWorkoutHrSeries, type AppleHealthWorkoutInputV2,
} from "@kulo/protocol";
import {
  APPLE_HEALTH_SCHEMA_VERSION_V1, APPLE_HEALTH_SCHEMA_VERSION_V2, APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS, AppleHealthSchemaVersionError, initHealthSchemaV2, migrateHealthSchemaV1ToV2,
} from "./apple-health-schema.js";
import { healthImportCounts, visitHealthImportRows } from "./apple-health-import.js";
import {
  AppleHealthStoreError, coverageFor, executeHealthQuery, healthClock as clock, readSleepNight, shiftDate, sourceSampleDates, statusFor, timeseriesDefinition, workoutType,
  type AppleHealthCoverage, type AppleHealthQueryAction, type AppleHealthQueryOptions,
} from "./apple-health-queries.js";
export { AppleHealthSchemaVersionError, AppleHealthStoreError, type AppleHealthCoverage, type AppleHealthQueryAction, type AppleHealthQueryOptions };

const DAY = 86_400_000;
export const APPLE_HEALTH_EXPORT_SOURCE_ID = "apple-health-export";
const PRAGMAS = "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;";
const PRIORITY = { ios: "iphone", ipados: "ipad", watch: "watch", mac_import: "mac_import" } as const;
const SAMPLE_TABLES = { sleep: "health_sleep_segments", workouts: "health_workouts", body: "health_body_samples", timeseries: "health_timeseries_samples" } as const;
const WORKOUT_EXTENSIONS = Object.keys(APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS.health_workouts);
export type AppleHealthIngestPolicy = AppleHealthOwnerConfig & { extAllowedCategories?: readonly AppleHealthExtCategory[] };
export interface AppleHealthCommitSummary {
  kind: "ingest" | "import" | "delete_source" | "clear";
  sourceDeviceId?: string;
  clearEpoch: number;
  isBackfill: boolean;
  suppressProactiveEvents: boolean;
  affectedDates: string[];
  affectedSleepDates: string[];
  newWorkoutUuids: string[];
  workoutDates: string[];
  characteristicsUpdated: boolean;
  bodyUpdated: boolean;
}
type CommitHook = (summary: AppleHealthCommitSummary) => void;
type ReadConfig = () => AppleHealthIngestPolicy;
type SampleDomain = keyof typeof SAMPLE_TABLES;
type Deletion = Omit<AppleHealthDeletedUuidV2, "domain"> & { domain: AppleHealthDeletedUuidV2["domain"] | "cardio_event" | "activity_summary" };
type StoreBatchV2 = Omit<AppleHealthSyncBatchV2, "deletedUuids"> & { deletedUuids?: Deletion[] };
type ClearState = { clearEpoch: number; clearedAt: number };
type WriteContext = ClearState & { now: number };
type Meta = { clearTargetEpoch: number; appliedClearEpoch: number; clearedAt: number; schemaVersion: number };
function allowedCategories(policy: AppleHealthIngestPolicy): AppleHealthAllCategory[] {
  const ext = policy.extAllowedCategories ?? (APPLE_HEALTH_CATEGORIES.every(c => policy.allowedCategories.includes(c)) ? APPLE_HEALTH_EXT_CATEGORIES : []);
  return [...policy.allowedCategories, ...ext];
}
function commitSummary(kind: AppleHealthCommitSummary["kind"], clearEpoch: number, sourceDeviceId?: string, isBackfill = false): AppleHealthCommitSummary {
  return { kind, sourceDeviceId, clearEpoch, isBackfill, suppressProactiveEvents: isBackfill || kind !== "ingest",
    affectedDates: [], affectedSleepDates: [], newWorkoutUuids: [], workoutDates: [], characteristicsUpdated: false, bodyUpdated: false };
}
function supportedVersion(stored: unknown): number {
  const version = typeof stored === "bigint" || typeof stored === "number" ? Number(stored) : 0;
  if (version !== APPLE_HEALTH_SCHEMA_VERSION_V1 && version !== APPLE_HEALTH_SCHEMA_VERSION_V2) throw new AppleHealthSchemaVersionError(version);
  return version;
}
function getMeta(db: DatabaseSync): Meta {
  let stmt: StatementSync;
  try {
    stmt = db.prepare("SELECT clear_epoch AS clearTargetEpoch, applied_clear_epoch AS appliedClearEpoch, cleared_at AS clearedAt, schema_version AS schemaVersion FROM sync_meta WHERE id=1");
  } catch (err) {
    const names = db.prepare("PRAGMA table_info(sync_meta)").all().map(row => row.name);
    if (!names.includes("schema_version") || !names.includes("id")) throw new AppleHealthSchemaVersionError(0);
    const version = db.prepare("SELECT schema_version FROM sync_meta WHERE id=1");
    version.setReadBigInts(true);
    supportedVersion(version.get()?.schema_version);
    throw err;
  }
  stmt.setReadBigInts(true);
  const row = stmt.get(), schemaVersion = supportedVersion(row?.schemaVersion);
  return { schemaVersion, clearTargetEpoch: Number(row!.clearTargetEpoch), appliedClearEpoch: Number(row!.appliedClearEpoch), clearedAt: Number(row!.clearedAt) };
}

function checkEpoch(db: DatabaseSync, expected?: number): ClearState {
  const { clearTargetEpoch: clearEpoch, clearedAt } = getMeta(db);
  if (expected !== undefined && clearEpoch !== expected) throw new AppleHealthStoreError(409, {
    error: "clear_epoch_mismatch", currentClearEpoch: clearEpoch, clearedAt,
    message: "Health data was cleared. Refresh sync state before uploading this batch.",
  });
  return { clearEpoch, clearedAt };
}

function enabledConfig(getConfig: ReadConfig): AppleHealthIngestPolicy {
  const config = getConfig();
  if (!config.enabled) throw new AppleHealthStoreError(409, { error: "health_source_disabled" });
  return config;
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

function regularFile(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Apple Health storage requires a regular file.");
  return stat !== undefined;
}

function canonicalJson(value: unknown): string {
  const sorted = (v: unknown): string => {
    if (Array.isArray(v)) return "[" + v.map(sorted).join(",") + "]";
    if (v && typeof v === "object") return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + sorted((v as Record<string, unknown>)[k])).join(",") + "}";
    return JSON.stringify(v);
  };
  return sorted(JSON.parse(JSON.stringify(value)));
}
function fingerprint(...parts: (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// A pruned segment can no longer identify the devices allowed to remove its cold night.
function persistNightOwners(db: DatabaseSync, predicate: "=?" | "<?", date: string): void {
  db.prepare(`INSERT OR IGNORE INTO health_sleep_night_sources (local_wake_date,source_device_id)
    SELECT local_wake_date,source_device_id FROM health_sleep_segments WHERE local_wake_date${predicate} UNION
    SELECT s.local_wake_date,COALESCE(o.source_device_id,s.source_device_id) FROM health_sleep_segments s
    LEFT JOIN health_sample_sources o ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid WHERE s.local_wake_date${predicate}`).run(date, date);
}
function* sweepNight(db: DatabaseSync, date: string): Generator<void> {
  const night = yield* readSleepNight(db, date);
  if (!night) {
    db.prepare("DELETE FROM health_sleep_nights WHERE local_wake_date=?").run(date);
    db.prepare("DELETE FROM health_sleep_night_sources WHERE local_wake_date=?").run(date);
    return;
  }
  db.prepare(`INSERT INTO health_sleep_nights (local_wake_date,sleep_start_ms,sleep_end_ms,time_in_bed_sec,total_asleep_sec,core_sec,
    deep_sec,rem_sec,unspecified_asleep_sec,awake_sec,efficiency_pct,primary_timezone) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(local_wake_date) DO UPDATE SET sleep_start_ms=excluded.sleep_start_ms,sleep_end_ms=excluded.sleep_end_ms,
    time_in_bed_sec=excluded.time_in_bed_sec,total_asleep_sec=excluded.total_asleep_sec,core_sec=excluded.core_sec,deep_sec=excluded.deep_sec,
    rem_sec=excluded.rem_sec,unspecified_asleep_sec=excluded.unspecified_asleep_sec,awake_sec=excluded.awake_sec,
    efficiency_pct=excluded.efficiency_pct,primary_timezone=COALESCE(excluded.primary_timezone,health_sleep_nights.primary_timezone)`)
    .run(date, night.start, night.end, night.inBed, night.asleep, night.core, night.deep, night.rem, night.unspecified, night.awake, night.efficiency, night.timezone);
  persistNightOwners(db, "=?", date);
}

function recomputeNight(db: DatabaseSync, date: string): void {
  for (const _ of sweepNight(db, date)) { /* Native writes drain the sweep inside their transaction. */ }
}

class HealthWriter {
  readonly accepted = { dailyMetrics: 0, sleepSegments: 0, workouts: 0, bodySamples: 0, deleted: 0,
    timeseriesSamples: 0, timeseriesClearedDays: 0, workoutHrSeries: 0, activitySummaries: 0, characteristicsUpdated: false, metricCoverageUpdated: 0 };
  readonly nights = new Set<string>();
  readonly dates = new Map<string, number>();
  readonly workoutDates = new Set<string>();
  readonly newWorkouts = new Set<string>();
  readonly allowed: AppleHealthAllCategory[];
  bodyUpdated = false;
  ignoredDisallowedCategoryCount = 0;
  filteredBeforeClearedAtCount = 0;
  readonly #prepared = new Map<string, StatementSync>();
  readonly #origin: "apple-health-export" | "healthkit";
  constructor(readonly db: DatabaseSync, readonly id: string, readonly kind: AppleHealthSourceKind,
    config: AppleHealthIngestPolicy, readonly cutoff: number, readonly now: number, readonly timezone?: string) {
    this.allowed = allowedCategories(config);
    this.#origin = kind === "mac_import" ? "apple-health-export" : "healthkit";
  }

  stmt(sql: string): StatementSync {
    let s = this.#prepared.get(sql);
    if (!s) { s = this.db.prepare(sql); this.#prepared.set(sql, s); }
    return s;
  }

  #allowed(category: AppleHealthAllCategory, timestamp: number): boolean {
    if (!this.allowed.includes(category)) { this.ignoredDisallowedCategoryCount++; return false; }
    if (timestamp < this.cutoff) { this.filteredBeforeClearedAtCount++; return false; }
    return true;
  }

  daily(row: AppleHealthDailyMetricInputV2, earliestSampleMs?: number): void {
    if (!this.#allowed(row.category, row.computedAt)) return;
    // Native daily statistics carry no interval start. A recomputation after erasure can still contain erased hours.
    if (this.cutoff > 0 && !row.empty) {
      const cutoffDate = clock(this.cutoff, row.timezone).date;
      const partialDay = row.localDate === cutoffDate && clock(this.cutoff - 1, row.timezone).date === cutoffDate;
      const provenPostClear = earliestSampleMs !== undefined && earliestSampleMs >= this.cutoff;
      if (row.localDate < cutoffDate || (partialDay && !provenPostClear)) {
        this.filteredBeforeClearedAtCount++;
        return;
      }
    }
    if (row.empty) {
      this.stmt(`INSERT INTO health_daily_tombstones (local_date,metric,source_device_id,computed_at) VALUES (?,?,?,?) ON CONFLICT(local_date,metric,source_device_id)
        DO UPDATE SET computed_at=MAX(computed_at,excluded.computed_at)`).run(row.localDate, row.metric, this.id, row.computedAt);
      this.stmt("DELETE FROM health_daily_metrics WHERE local_date=? AND metric=? AND source_device_id=? AND computed_at<=?")
        .run(row.localDate, row.metric, this.id, row.computedAt);
    } else {
      // A delayed, different batch must not resurrect a day the source has already retracted.
      const key = [row.localDate, row.metric, this.id];
      if (this.stmt("SELECT 1 FROM health_daily_tombstones WHERE local_date=? AND metric=? AND source_device_id=? AND computed_at>=?")
        .get(...key, row.computedAt)) return;
      this.stmt("DELETE FROM health_daily_tombstones WHERE local_date=? AND metric=? AND source_device_id=?").run(...key);
      this.stmt(`INSERT INTO health_daily_metrics (local_date,metric,source_device_id,category,unit,sum_value,avg_value,min_value,
        max_value,latest_value,sample_count,timezone,source_kind,priority_kind,source_origin,computed_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(local_date,metric,source_device_id) DO UPDATE SET
          sum_value=excluded.sum_value, avg_value=excluded.avg_value, min_value=excluded.min_value,
          max_value=excluded.max_value, latest_value=excluded.latest_value, sample_count=excluded.sample_count,
          timezone=excluded.timezone, source_kind=excluded.source_kind, priority_kind=excluded.priority_kind,
          computed_at=excluded.computed_at, updated_at=excluded.updated_at WHERE excluded.computed_at>=computed_at`)
        .run(row.localDate, row.metric, this.id, row.category, row.unit, row.sum ?? null, row.avg ?? null, row.min ?? null,
          row.max ?? null, row.latest ?? null, row.sampleCount ?? null, row.timezone, this.kind, PRIORITY[this.kind],
          this.#origin, row.computedAt, this.now);
    }
    this.#markDate(row.localDate);
    this.accepted.dailyMetrics++;
  }

  #markDate(date: string, workout = false): void {
    this.dates.set(date, (this.dates.get(date) ?? 0) + Number(workout));
    if (workout) this.workoutDates.add(date);
  }

  summary(kind: "ingest" | "import", clearEpoch: number, isBackfill: boolean): AppleHealthCommitSummary {
    return { ...commitSummary(kind, clearEpoch, this.id, isBackfill), affectedDates: [...this.dates.keys()].sort(),
      affectedSleepDates: [...this.nights].sort(), newWorkoutUuids: [...this.newWorkouts], workoutDates: [...this.workoutDates].sort(),
      bodyUpdated: this.bodyUpdated, characteristicsUpdated: this.accepted.characteristicsUpdated };
  }

  // The same native UUID can arrive through multiple paired devices. Its last owner can erase the shared row.
  #claim(domain: SampleDomain, uuid: string, fp?: string): boolean {
    const table = SAMPLE_TABLES[domain];
    if (fp) {
      if (this.#origin === "apple-health-export") {
        if (this.stmt(`SELECT 1 FROM ${table} WHERE content_fingerprint=? AND source_origin='healthkit' LIMIT 1`).get(fp)) return false;
      } else if (domain === "body") {
        this.stmt(`DELETE FROM health_sample_sources WHERE domain=? AND hk_uuid IN
          (SELECT hk_uuid FROM ${table} WHERE source_origin='apple-health-export' AND content_fingerprint=?)`).run(domain, fp);
        this.stmt(`DELETE FROM ${table} WHERE source_origin='apple-health-export' AND content_fingerprint=?`).run(fp);
      }
    }
    this.stmt("INSERT OR IGNORE INTO health_sample_sources (domain,hk_uuid,source_device_id) VALUES (?,?,?)").run(domain, uuid, this.id);
    const owner = this.stmt(`SELECT source_device_id FROM ${table} WHERE hk_uuid=?`).get(uuid);
    return !owner || owner.source_device_id === this.id || (domain === "workouts" && owner.source_device_id === APPLE_HEALTH_EXPORT_SOURCE_ID);
  }

  #releaseNightOwner(date: string, owner: string): void {
    this.stmt(`DELETE FROM health_sleep_night_sources WHERE local_wake_date=? AND source_device_id=? AND NOT EXISTS (
      SELECT 1 FROM health_sleep_segments s LEFT JOIN health_sample_sources o ON o.hk_uuid=s.hk_uuid AND o.domain='sleep'
      WHERE s.local_wake_date=? AND (s.source_device_id=? OR o.source_device_id=?))`).run(date, owner, date, owner, owner);
  }
  sleep(row: AppleHealthSleepSegmentInput): void {
    if (!this.#allowed("sleep", row.startMs)) return;
    const previous = this.stmt("SELECT local_wake_date FROM health_sleep_segments WHERE hk_uuid=?").get(row.hkUuid);
    if (previous) { this.nights.add(String(previous.local_wake_date)); this.#markDate(String(previous.local_wake_date)); }
    if (!this.#claim("sleep", row.hkUuid)) {
      this.stmt("INSERT OR IGNORE INTO health_sleep_night_sources (local_wake_date,source_device_id) VALUES (?,?)").run(previous!.local_wake_date!, this.id);
      return;
    }
    const { date, hour } = clock(row.endMs, row.timezone);
    const wake = hour >= 18 ? shiftDate(date, 1) : date;
    this.stmt("INSERT OR REPLACE INTO health_sleep_segments (hk_uuid,local_wake_date,start_ms,end_ms,stage,timezone,source_name,source_bundle_id,source_device_id,source_origin) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(row.hkUuid, wake, row.startMs, row.endMs, row.stage, row.timezone, row.sourceName ?? null,
        row.sourceBundleId ?? null, this.id, this.#origin);
    if (previous && previous.local_wake_date !== wake) {
      for (const owner of this.stmt("SELECT source_device_id FROM health_sample_sources WHERE domain='sleep' AND hk_uuid=?").all(row.hkUuid))
        this.#releaseNightOwner(String(previous.local_wake_date), String(owner.source_device_id));
    }
    this.nights.add(wake);
    this.#markDate(wake);
    this.accepted.sleepSegments++;
  }

  // Publish the canonical parent before moving its children. Dropping the export first would invoke ON DELETE CASCADE.
  #adoptExportWorkouts(uuid: string, fp: string): boolean {
    const matches = this.stmt("SELECT hk_uuid FROM health_workouts WHERE source_origin='apple-health-export' AND content_fingerprint=? ORDER BY hk_uuid").all(fp);
    for (const { hk_uuid: old } of matches) {
      this.stmt(`UPDATE health_workouts AS native SET (${WORKOUT_EXTENSIONS.join(",")})=
        (SELECT ${WORKOUT_EXTENSIONS.map(c => `COALESCE(native.${c},legacy.${c})`).join(",")} FROM health_workouts legacy WHERE legacy.hk_uuid=?) WHERE native.hk_uuid=?`).run(old!, uuid);
      this.stmt(`INSERT OR IGNORE INTO health_workout_hr_samples (workout_hk_uuid,local_date,offset_sec,hr_bpm)
        SELECT ?,local_date,offset_sec,hr_bpm FROM health_workout_hr_samples WHERE workout_hk_uuid=?`).run(uuid, old!);
      this.stmt(`INSERT OR IGNORE INTO health_training_workout_links (session_id,workout_hk_uuid,iou_score,fusion_method,created_at)
        SELECT session_id,?,iou_score,fusion_method,created_at FROM health_training_workout_links WHERE workout_hk_uuid=?`).run(uuid, old!);
      this.stmt("UPDATE health_training_sessions SET fused_workout_hk_uuid=? WHERE fused_workout_hk_uuid=?").run(uuid, old!);
      this.stmt("DELETE FROM health_sample_sources WHERE domain='workouts' AND hk_uuid=?").run(old!);
      this.stmt("DELETE FROM health_workouts WHERE hk_uuid=?").run(old!);
    }
    return matches.length > 0;
  }
  workout(row: AppleHealthWorkoutInputV2): void {
    if (!this.#allowed("workouts", row.startMs)) return;
    const activity = workoutType(row.activityType);
    const fp = fingerprint(activity, Math.floor(row.startMs / 60_000), Math.floor(row.endMs / 60_000), Math.round(row.durationSec));
    if (!this.#claim("workouts", row.hkUuid, fp)) return;
    const date = clock(row.startMs, row.timezone).date;
    const prior = this.stmt("SELECT local_date FROM health_workouts WHERE hk_uuid=?").get(row.hkUuid);
    if (prior) { this.#markDate(String(prior.local_date)); this.workoutDates.add(String(prior.local_date)); }
    this.stmt(`INSERT INTO health_workouts (hk_uuid,local_date,activity_type,start_ms,end_ms,duration_sec,active_energy_kcal,distance_m,
      avg_hr_bpm,max_hr_bpm,is_indoor,timezone,source_name,content_fingerprint,source_device_id,source_origin,avg_pace_sec_per_km,
      avg_cadence_spm,avg_power_w,avg_stride_length_m,avg_gct_ms,avg_vertical_osc_cm,elevation_gain_m,metadata_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(hk_uuid) DO UPDATE SET
      local_date=excluded.local_date,activity_type=excluded.activity_type,start_ms=excluded.start_ms,end_ms=excluded.end_ms,
      duration_sec=excluded.duration_sec,active_energy_kcal=excluded.active_energy_kcal,distance_m=excluded.distance_m,
      avg_hr_bpm=excluded.avg_hr_bpm,max_hr_bpm=excluded.max_hr_bpm,is_indoor=excluded.is_indoor,timezone=excluded.timezone,
      source_name=excluded.source_name,content_fingerprint=excluded.content_fingerprint,source_device_id=excluded.source_device_id,source_origin=excluded.source_origin,
      ${WORKOUT_EXTENSIONS.map(c => `${c}=COALESCE(excluded.${c},health_workouts.${c})`).join(",")}`)
      .run(row.hkUuid, date, activity, row.startMs, row.endMs, row.durationSec,
        row.activeEnergyKcal ?? null, row.distanceM ?? null, row.avgHrBpm ?? null, row.maxHrBpm ?? null,
        row.isIndoor == null ? null : Number(row.isIndoor), row.timezone, row.sourceName ?? null, fp, this.id, this.#origin,
        row.avgPaceSecPerKm ?? null, row.avgCadenceSpm ?? null, row.avgPowerW ?? null, row.avgStrideLengthM ?? null,
        row.avgGctMs ?? null, row.avgVerticalOscCm ?? null, row.elevationGainM ?? null, JSON.stringify(row.metadata) ?? null);
    const adopted = this.#origin === "healthkit" && this.#adoptExportWorkouts(row.hkUuid, fp);
    if (!adopted && !prior) this.newWorkouts.add(row.hkUuid);
    this.#markDate(date, true);
    this.accepted.workouts++;
  }

  body(row: AppleHealthBodySampleInputV2): void {
    if (!this.#allowed("body", row.measuredAtMs)) return;
    const fp = fingerprint(row.metric, Math.floor(row.measuredAtMs / 60_000), Math.round(row.value * 1000));
    if (!this.#claim("body", row.hkUuid, fp)) return;
    const date = clock(row.measuredAtMs, row.timezone).date;
    this.stmt("INSERT OR REPLACE INTO health_body_samples (hk_uuid,local_date,metric,value,unit,measured_at_ms,timezone,source_name,content_fingerprint,source_device_id,source_origin) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(row.hkUuid, date, row.metric, row.value, row.unit, row.measuredAtMs,
        row.timezone, row.sourceName ?? null, fp, this.id, this.#origin);
    this.#markDate(date);
    this.bodyUpdated = true;
    this.accepted.bodySamples++;
  }

  timeseriesCleared(row: AppleHealthTimeseriesClearedDay): void {
    if (!this.#allowed(timeseriesDefinition(row.metric).category, row.clearedAt)) return;
    const key = [this.id, row.metric, row.localDate, row.clearedAt];
    this.stmt(`INSERT INTO health_timeseries_tombstones (source_device_id,metric,local_date,deleted_at) VALUES (?,?,?,?)
      ON CONFLICT(source_device_id,metric,local_date) DO UPDATE SET deleted_at=MAX(deleted_at,excluded.deleted_at)`).run(...key);
    this.stmt("DELETE FROM health_timeseries_samples WHERE source_device_id=? AND metric=? AND local_date=? AND resolution_sec>0 AND computed_at<=?").run(...key);
    this.#markDate(row.localDate);
    this.accepted.timeseriesClearedDays++;
  }

  timeseries(rows: AppleHealthTimeseriesSample[]): void {
    const groups = new Map<string, AppleHealthTimeseriesSample[]>();
    for (const row of rows) {
      if (!this.#allowed(timeseriesDefinition(row.metric).category, Math.min(row.bucketStartMs, row.computedAt))) continue;
      if (row.resolutionSec === 0) {
        if (!row.hkUuid?.trim()) continue;
        const owns = this.#claim("timeseries", row.hkUuid);
        const old = this.stmt("SELECT * FROM health_timeseries_samples WHERE hk_uuid=?").get(row.hkUuid);
        const writable = owns && (!old || Number(old.computed_at) <= row.computedAt);
        // A co-owner must be able to take this PK on handoff without evicting another UUID.
        const slot = writable ? [row.metric, row.localDate, row.bucketStartMs] : [old!.metric!, old!.local_date!, old!.bucket_start_ms!];
        const conflict = this.stmt(`SELECT 1 FROM health_timeseries_samples t WHERE t.metric=? AND t.local_date=? AND t.bucket_start_ms=?
          AND t.resolution_sec=0 AND t.hk_uuid<>? AND EXISTS (SELECT 1 FROM health_sample_sources owner WHERE owner.domain='timeseries'
          AND owner.hk_uuid=? AND (owner.source_device_id=t.source_device_id OR EXISTS (SELECT 1 FROM health_sample_sources other
          WHERE other.domain='timeseries' AND other.hk_uuid=t.hk_uuid AND other.source_device_id=owner.source_device_id))) LIMIT 1`);
        if (conflict.get(...slot, row.hkUuid, row.hkUuid)) throw new AppleHealthStoreError(409, { error: "timeseries_sample_conflict" });
        if (!writable) continue;
        if (old && (old.bucket_start_ms !== row.bucketStartMs || old.metric !== row.metric || old.local_date !== row.localDate)) {
          this.stmt("DELETE FROM health_timeseries_samples WHERE hk_uuid=?").run(row.hkUuid);
          this.#markDate(String(old.local_date));
        }
        this.#putPoint(row);
      } else {
        const key = row.metric + "/" + row.localDate;
        const group = groups.get(key);
        if (group) group.push(row); else groups.set(key, [row]);
      }
    }
    for (const group of groups.values()) {
      const { metric, localDate } = group[0]!;
      const key = [this.id, metric, localDate];
      const newest = Math.max(...group.map(row => row.computedAt));
      const tombstone = this.stmt("SELECT deleted_at FROM health_timeseries_tombstones WHERE source_device_id=? AND metric=? AND local_date=?").get(...key);
      const existing = this.stmt("SELECT MAX(computed_at) t FROM health_timeseries_samples WHERE source_device_id=? AND metric=? AND local_date=? AND resolution_sec>0").get(...key);
      const deletedAt = Number(tombstone?.deleted_at ?? -1), existingMax = Number(existing?.t ?? -1);
      if (deletedAt >= newest || existingMax > newest) continue;
      if (existingMax >= 0 && existingMax < newest) {
        this.stmt("DELETE FROM health_timeseries_samples WHERE source_device_id=? AND metric=? AND local_date=? AND resolution_sec>0 AND computed_at<?").run(...key, newest);
      }
      if (tombstone) this.stmt("DELETE FROM health_timeseries_tombstones WHERE source_device_id=? AND metric=? AND local_date=? AND deleted_at<?").run(...key, newest);
      for (const row of group) if (row.computedAt > deletedAt && row.computedAt >= existingMax) this.#putPoint(row);
    }
  }
  #putPoint(row: AppleHealthTimeseriesSample): void {
    const changed = this.stmt(`INSERT INTO health_timeseries_samples (source_device_id,metric,local_date,bucket_start_ms,resolution_sec,hk_uuid,
      val_avg,val_min,val_max,sample_count,unit,timezone,computed_at,meta_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_device_id,metric,local_date,bucket_start_ms,resolution_sec) DO UPDATE SET hk_uuid=excluded.hk_uuid,
      val_avg=excluded.val_avg,val_min=excluded.val_min,val_max=excluded.val_max,sample_count=excluded.sample_count,unit=excluded.unit,
      timezone=excluded.timezone,computed_at=excluded.computed_at,meta_json=excluded.meta_json WHERE excluded.computed_at>=health_timeseries_samples.computed_at`)
      .run(this.id, row.metric, row.localDate, row.bucketStartMs, row.resolutionSec, row.hkUuid ?? null, row.valAvg ?? null,
        row.valMin ?? null, row.valMax ?? null, row.sampleCount ?? 1, row.unit, row.timezone, row.computedAt, JSON.stringify(row.meta) ?? null);
    if (changed.changes) { this.accepted.timeseriesSamples++; this.#markDate(row.localDate); }
  }

  workoutHr(row: AppleHealthWorkoutHrSeries): void {
    if (!this.#allowed("workouts", this.cutoff)) return;
    const parent = this.stmt(`SELECT start_ms,local_date FROM health_workouts WHERE hk_uuid=? AND (source_device_id=? OR EXISTS
      (SELECT 1 FROM health_sample_sources o WHERE o.domain='workouts' AND o.hk_uuid=health_workouts.hk_uuid AND o.source_device_id=?))`).get(row.workoutHkUuid, this.id, this.id);
    if (!parent || !this.#allowed("workouts", Number(parent.start_ms))) return;
    this.stmt("DELETE FROM health_workout_hr_samples WHERE workout_hk_uuid=?").run(row.workoutHkUuid);
    const insert = this.stmt("INSERT OR REPLACE INTO health_workout_hr_samples (workout_hk_uuid,local_date,offset_sec,hr_bpm) VALUES (?,?,?,?)");
    for (const [offset, bpm] of row.points) insert.run(row.workoutHkUuid, parent.local_date!, offset, bpm);
    this.workoutDates.add(String(parent.local_date));
    this.#markDate(String(parent.local_date));
    this.accepted.workoutHrSeries++;
  }
  activity(row: AppleHealthActivitySummaryInput): void {
    if (!this.#allowed("activity", row.computedAt)) return;
    const zone = this.timezone ?? this.stmt("SELECT timezone FROM health_sources WHERE source_device_id=?").get(this.id)?.timezone;
    if (this.cutoff > 0 && row.localDate <= clock(this.cutoff - 1, String(zone ?? "UTC")).date) { this.filteredBeforeClearedAtCount++; return; }
    const changed = this.stmt(`INSERT INTO health_activity_summaries (source_device_id,local_date,move_mode,active_energy_kcal,active_energy_goal,
      move_time_min,move_time_goal,exercise_min,exercise_goal,stand_hours,stand_goal,is_paused,computed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source_device_id,local_date) DO UPDATE SET move_mode=excluded.move_mode,active_energy_kcal=excluded.active_energy_kcal,
      active_energy_goal=excluded.active_energy_goal,move_time_min=excluded.move_time_min,move_time_goal=excluded.move_time_goal,
      exercise_min=excluded.exercise_min,exercise_goal=excluded.exercise_goal,stand_hours=excluded.stand_hours,stand_goal=excluded.stand_goal,
      is_paused=excluded.is_paused,computed_at=excluded.computed_at WHERE excluded.computed_at>=health_activity_summaries.computed_at`)
      .run(this.id, row.localDate, row.moveMode, row.activeEnergyKcal ?? null, row.activeEnergyGoal ?? null, row.moveTimeMin ?? null,
        row.moveTimeGoal ?? null, row.exerciseMin ?? null, row.exerciseGoal ?? null, row.standHours ?? null, row.standGoal ?? null, Number(row.isPaused), row.computedAt);
    if (changed.changes) { this.#markDate(row.localDate); this.accepted.activitySummaries++; }
  }
  characteristics(row: AppleHealthCharacteristicsInput): void {
    this.stmt(`INSERT INTO health_characteristics (source_device_id,birth_year,biological_sex,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(source_device_id) DO UPDATE SET birth_year=CASE WHEN ? THEN excluded.birth_year ELSE birth_year END,
      biological_sex=COALESCE(excluded.biological_sex,biological_sex),updated_at=excluded.updated_at`)
      .run(this.id, row.birthYear ?? null, row.biologicalSex ?? null, this.now, Number(row.birthYear !== undefined));
    this.accepted.characteristicsUpdated = true;
  }

  remove({ domain, hkUuid, localDate }: Deletion): void {
    if (domain === "daily" || domain === "activity_summary") {
      if (!localDate) return;
      const table = domain === "daily" ? "health_daily_metrics" : "health_activity_summaries";
      const n = Number(this.stmt(`DELETE FROM ${table} WHERE source_device_id=? AND local_date=?`).run(this.id, localDate).changes);
      if (n) this.#markDate(localDate);
      this.accepted.deleted += n;
      return;
    }
    if (domain === "cardio_event") domain = "timeseries";
    if (!this.stmt("DELETE FROM health_sample_sources WHERE domain=? AND hk_uuid=? AND source_device_id=?").run(domain, hkUuid, this.id).changes) return;
    const table = SAMPLE_TABLES[domain], dateColumn = domain === "sleep" ? "local_wake_date" : "local_date";
    const old = this.stmt(`SELECT ${dateColumn} date FROM ${table} WHERE hk_uuid=?`).get(hkUuid);
    const next = this.stmt("SELECT MIN(source_device_id) owner FROM health_sample_sources WHERE domain=? AND hk_uuid=?").get(domain, hkUuid);
    if (next?.owner) this.stmt(`UPDATE ${table} SET source_device_id=? WHERE hk_uuid=? AND source_device_id=?`).run(next.owner, hkUuid, this.id);
    else this.stmt(`DELETE FROM ${table} WHERE hk_uuid=?`).run(hkUuid);
    if (old) {
      const date = String(old.date);
      this.#markDate(date);
      if (domain === "sleep") { this.nights.add(date); this.#releaseNightOwner(date, this.id); }
      if (domain === "workouts") { this.workoutDates.add(date); if (!next?.owner) this.newWorkouts.delete(hkUuid); }
      if (domain === "body") this.bodyUpdated = true;
    }
    this.accepted.deleted++;
  }

  source(info: Pick<StoreBatchV2, "deviceName" | "enabledCategories" | "platformVersion" | "timezone" | "deviceModel" | "collectorVersion" | "metricCoverage">): void {
    const previous = info.enabledCategories ? undefined : this.stmt("SELECT enabled_categories FROM health_sources WHERE source_device_id=?").get(this.id);
    const reported: AppleHealthAllCategory[] = info.enabledCategories ?? (previous ? JSON.parse(String(previous.enabled_categories)) : []);
    this.stmt(`INSERT INTO health_sources (source_device_id,device_name,source_kind,platform_version,timezone,enabled_categories,last_synced_at,
      device_model,metric_coverage_json,collector_version) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_device_id) DO UPDATE SET
      device_name=COALESCE(?,health_sources.device_name),source_kind=excluded.source_kind,platform_version=COALESCE(excluded.platform_version,health_sources.platform_version),
      timezone=COALESCE(excluded.timezone,health_sources.timezone),enabled_categories=excluded.enabled_categories,last_synced_at=excluded.last_synced_at,
      device_model=COALESCE(excluded.device_model,health_sources.device_model),metric_coverage_json=COALESCE(excluded.metric_coverage_json,health_sources.metric_coverage_json),
      collector_version=CASE WHEN ? IS NOT NULL THEN excluded.collector_version ELSE health_sources.collector_version END`)
      .run(this.id, info.deviceName ?? this.id, this.kind, info.platformVersion ?? null, info.timezone ?? null, JSON.stringify(reported.filter(c => this.allowed.includes(c))),
        this.now, info.deviceModel ?? null, JSON.stringify(info.metricCoverage) ?? null, info.collectorVersion ?? 1, info.deviceName ?? null, info.collectorVersion ?? null);
    this.accepted.metricCoverageUpdated = info.metricCoverage?.length ?? 0;
  }
}

const cutoffDate = (now: number, days: number) => new Date(now - days * DAY).toISOString().slice(0, 10);
const totalChanges = (db: DatabaseSync) => Number(db.prepare("SELECT total_changes() n").get()!.n);
function removeOrphanClaims(db: DatabaseSync, domain: SampleDomain): void {
  db.prepare(`DELETE FROM health_sample_sources WHERE domain=? AND NOT EXISTS
    (SELECT 1 FROM ${SAMPLE_TABLES[domain]} s WHERE s.hk_uuid=health_sample_sources.hk_uuid)`).run(domain);
}
function pruneHotRows(db: DatabaseSync, hotDays: number, now: number): number {
  if (hotDays <= 0) return 0;
  const date = cutoffDate(now, hotDays), before = totalChanges(db);
  for (const row of db.prepare(`SELECT DISTINCT s.local_wake_date FROM health_sleep_segments s WHERE s.local_wake_date<? AND NOT EXISTS
    (SELECT 1 FROM health_sleep_nights n WHERE n.local_wake_date=s.local_wake_date)`).all(date)) recomputeNight(db, String(row.local_wake_date));
  persistNightOwners(db, "<?", date);
  db.prepare("DELETE FROM health_sleep_segments WHERE local_wake_date<?").run(date);
  for (const table of ["health_timeseries_samples","health_timeseries_tombstones","health_workout_hr_samples"])
    db.prepare(`DELETE FROM ${table} WHERE local_date<?`).run(date);
  removeOrphanClaims(db, "sleep");
  removeOrphanClaims(db, "timeseries");
  db.prepare("DELETE FROM health_write_receipts WHERE created_at<?").run(now - hotDays * DAY);
  return totalChanges(db) - before;
}
function pruneColdRows(db: DatabaseSync, retentionDays: number, now: number): number {
  if (retentionDays <= 0) return 0;
  const date = cutoffDate(now, retentionDays), before = totalChanges(db);
  for (const table of ["health_daily_metrics","health_daily_tombstones","health_workouts","health_body_samples","health_activity_summaries","health_baselines"])
    db.prepare(`DELETE FROM ${table} WHERE local_date<?`).run(date);
  for (const table of ["health_sleep_nights","health_sleep_night_sources"]) db.prepare(`DELETE FROM ${table} WHERE local_wake_date<?`).run(date);
  for (const domain of ["workouts", "body"] as const) removeOrphanClaims(db, domain);
  db.prepare("DELETE FROM health_sync_batches WHERE received_at<?").run(now - retentionDays * DAY);
  return totalChanges(db) - before;
}

export class AppleHealthStore {
  readonly dbPath: string;
  #db?: DatabaseSync;
  #reader?: DatabaseSync;
  #configured = false;
  #needsPhysicalCleanup = false;
  #onCommit?: CommitHook;
  #serial: Promise<void> = Promise.resolve();
  #closed = false;
  #backupSha?: string;
  #onWrite?: () => void;

  constructor(stateDir: string) { this.dbPath = path.join(path.resolve(stateDir), "health.sqlite"); }

  setOnCommit(hook?: CommitHook): void { this.#onCommit = hook; }
  setOnWrite(hook?: () => void): void { this.#onWrite = hook; }

  #changed(): void { this.#backupSha = undefined; this.#onWrite?.(); }

  #enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("Apple Health store is closed."));
    const run = this.#serial.then(work);
    this.#serial = run.then(() => undefined, () => undefined);
    return run;
  }

  #open(create: true): DatabaseSync;
  #open(create: false, readOnly?: boolean): DatabaseSync | undefined;
  #open(create: boolean, readOnly = false): DatabaseSync | undefined {
    const cached = readOnly ? this.#reader : this.#db;
    if (cached) { getMeta(cached); return cached; }
    const dir = path.dirname(this.dbPath), dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (dirStat && !dirStat.isDirectory()) throw new Error("Unsafe Apple Health state directory.");
    const exists = regularFile(this.dbPath);
    if (!create && !exists) return undefined;
    const sidecars = ["-wal", "-shm", "-journal"].map(suffix => regularFile(this.dbPath + suffix));
    if (!exists) {
      if (!dirStat) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(this.dbPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600));
    }
    // SQLite otherwise creates a WAL and SHM on first SELECT against a checkpointed standalone file.
    const snapshot = readOnly && !this.#configured && !sidecars.includes(true);
    const db = new DatabaseSync(snapshot ? pathToFileURL(this.dbPath).href + "?immutable=1" : this.dbPath, { readOnly });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_meta'").get()) {
        if (!create || db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) throw new AppleHealthSchemaVersionError(0);
        initHealthSchemaV2(db);
      }
      getMeta(db);
      if (!readOnly) return this.#db = db;
      return this.#configured ? this.#reader = db : db;
    } catch (err) { db.close(); throw err; }
  }
  #configureWriter(db: DatabaseSync): void {
    if (!this.#configured) {
      fs.chmodSync(path.dirname(this.dbPath), 0o700);
      fs.chmodSync(this.dbPath, 0o600);
      db.exec(PRAGMAS);
      this.#configured = true;
    }
  }
  #ensureV2(db: DatabaseSync): void {
    this.#configureWriter(db);
    if (getMeta(db).schemaVersion === APPLE_HEALTH_SCHEMA_VERSION_V1 && migrateHealthSchemaV1ToV2(db).migrated) this.#changed();
  }
  migrateIfNeeded(): Promise<boolean> {
    return this.#enqueue(() => {
      const db = this.#open(false);
      if (!db) return false;
      if (getMeta(db).schemaVersion === APPLE_HEALTH_SCHEMA_VERSION_V1) this.#configureWriter(db);
      if (!migrateHealthSchemaV1ToV2(db).migrated) return false;
      this.#changed();
      return true;
    });
  }
  #read(): DatabaseSync | undefined {
    if (this.#closed) throw new Error("Apple Health store is closed.");
    return this.#open(false, true);
  }
  withReadDb<T>(work: (db: DatabaseSync | undefined, schemaVersion: number) => T): T {
    const db = this.#read();
    try { return work(db, db ? getMeta(db).schemaVersion : 0); }
    finally { if (db !== this.#reader) db?.close(); }
  }

  getClearState(): ClearState {
    return this.withReadDb(db => db ? checkEpoch(db) : { clearEpoch: 0, clearedAt: 0 });
  }
  getClusterMeta(): (Meta & { sha256?: string }) | undefined {
    return this.withReadDb(db => db ? { ...getMeta(db), sha256: this.#backupSha } : undefined);
  }
  getStatus(config: AppleHealthOwnerConfig): AppleHealthOwnerStatus {
    return this.withReadDb(db => statusFor(db, config, db ? checkEpoch(db) : { clearEpoch: 0, clearedAt: 0 }));
  }
  getCoverage(categories: readonly AppleHealthAllCategory[]): AppleHealthCoverage {
    return this.withReadDb(db => coverageFor(db, categories));
  }
  getSyncState(sourceDeviceId: string, config: AppleHealthOwnerConfig): AppleHealthSourceSyncState {
    return this.withReadDb(db => {
      const row = db?.prepare("SELECT last_synced_at FROM health_sources WHERE source_device_id=?").get(sourceDeviceId);
      return { sourceDeviceId, enabled: config.enabled, allowedCategories: config.allowedCategories, retentionDays: config.retentionDays,
        ...(db ? checkEpoch(db) : { clearEpoch: 0, clearedAt: 0 }), lastSyncedAt: row ? Number(row.last_synced_at) : undefined };
    });
  }
  query(action: AppleHealthQueryAction, options: AppleHealthQueryOptions = {}, categories: readonly AppleHealthAllCategory[] = APPLE_HEALTH_ALL_CATEGORIES) {
    return this.withReadDb((db, version) => executeHealthQuery(db, version, action, options, categories));
  }

  ingest(sourceDeviceId: string, batch: AppleHealthSyncBatchV2, getConfig: ReadConfig, onCommit?: CommitHook): Promise<AppleHealthSyncBatchResponseV2>;
  ingest(sourceDeviceId: string, batch: StoreBatchV2, getConfig: ReadConfig, onCommit?: CommitHook): Promise<AppleHealthSyncBatchResponseV2>;
  ingest(sourceDeviceId: string, batch: AppleHealthSyncBatch, getConfig: ReadConfig, onCommit?: CommitHook): Promise<AppleHealthSyncBatchResponse>;
  ingest(sourceDeviceId: string, batch: AppleHealthSyncBatch | StoreBatchV2, getConfig: ReadConfig, onCommit?: CommitHook): Promise<AppleHealthSyncBatchResponse | AppleHealthSyncBatchResponseV2> {
    return this.#enqueue(() => {
      enabledConfig(getConfig);
      const db = this.#open(true);
      this.#ensureV2(db);
      let summary: AppleHealthCommitSummary | undefined;
      const response = transaction(db, () => {
        const config = enabledConfig(getConfig), state = checkEpoch(db, batch.clearEpoch), now = Date.now();
        const v2 = "protocolVersion" in batch && batch.protocolVersion === 2 ? batch : undefined;
        const prior = db.prepare("SELECT content_hash FROM health_sync_batches WHERE clear_epoch=? AND source_device_id=? AND batch_id=?")
          .get(state.clearEpoch, sourceDeviceId, batch.batchId);
        if (prior && prior.content_hash !== batch.contentHash) throw new AppleHealthStoreError(409, { error: "batch_content_conflict" });
        const write = new HealthWriter(db, sourceDeviceId, batch.sourceKind, config, state.clearedAt, now, batch.timezone);
        if (!prior) {
          const invalidation = (d: Deletion) => d.domain === "daily" || d.domain === "activity_summary";
          for (const row of batch.deletedUuids ?? []) if (invalidation(row)) write.remove(row);
          for (const row of batch.dailyMetrics ?? []) write.daily(row);
          for (const row of batch.sleepSegments ?? []) write.sleep(row);
          for (const row of batch.workouts ?? []) write.workout(row);
          for (const row of batch.bodySamples ?? []) write.body(row);
          for (const row of v2?.timeseriesClearedDays ?? []) write.timeseriesCleared(row);
          if (v2?.timeseriesSamples) write.timeseries(v2.timeseriesSamples);
          for (const row of v2?.workoutHrSeries ?? []) write.workoutHr(row);
          for (const row of v2?.activitySummaries ?? []) write.activity(row);
          if (v2?.characteristics) write.characteristics(v2.characteristics);
          for (const row of batch.deletedUuids ?? []) if (!invalidation(row)) write.remove(row);
          for (const date of write.nights) recomputeNight(db, date);
          write.source(batch);
          db.prepare("INSERT INTO health_sync_batches (clear_epoch,source_device_id,batch_id,content_hash,received_at) VALUES (?,?,?,?,?)")
            .run(state.clearEpoch, sourceDeviceId, batch.batchId, batch.contentHash, now);
          pruneHotRows(db, APPLE_HEALTH_HOT_TIMESERIES_DAYS, now);
          pruneColdRows(db, config.retentionDays, now);
          summary = write.summary("ingest", state.clearEpoch, !!v2?.isBackfill);
        }
        const result = { ok: true as const, batchId: batch.batchId, duplicateBatch: !!prior, ...state, serverTimeMs: now,
          ignoredDisallowedCategoryCount: write.ignoredDisallowedCategoryCount, filteredBeforeClearedAtCount: write.filteredBeforeClearedAtCount };
        const { dailyMetrics, sleepSegments, workouts, bodySamples, deleted } = write.accepted;
        return v2 ? { ...result, protocolVersion: 2 as const, accepted: write.accepted } :
          { ...result, accepted: { dailyMetrics, sleepSegments, workouts, bodySamples, deleted } };
      });
      if (summary) { this.#changed(); this.#onCommit?.(summary); onCommit?.(summary); }
      return response;
    });
  }

  publishImport(stagedPath: string, clearEpoch: number, getConfig: ReadConfig, signal?: AbortSignal) {
    return this.#enqueue(async () => {
      signal?.throwIfAborted();
      enabledConfig(getConfig);
      const db = this.#open(true);
      this.#ensureV2(db);
      try {
        db.exec("BEGIN IMMEDIATE");
        const config = enabledConfig(getConfig);
        const { clearedAt } = checkEpoch(db, clearEpoch);
        const write = new HealthWriter(db, APPLE_HEALTH_EXPORT_SOURCE_ID, "mac_import", config, clearedAt, Date.now());
        await visitHealthImportRows(stagedPath, ({ domain, row }) => {
          switch (domain) {
            case "daily": return write.daily(row, row.earliestSampleMs);
            case "sleep": return write.sleep(row);
            case "workouts": return write.workout(row);
            case "body": return write.body(row);
            case "timeseries": return write.timeseries([row]);
            case "workout_hr": return write.workoutHr(row);
            case "activity_summary": return write.activity(row);
            case "characteristics": return write.characteristics(row);
          }
        }, signal);
        let processed = 0;
        for (const night of write.nights) {
          for (const _ of sweepNight(db, night)) { await yieldToHub(); signal?.throwIfAborted(); }
          if (++processed % 16 === 0) { await yieldToHub(); signal?.throwIfAborted(); }
        }
        const current = enabledConfig(getConfig);
        const allowed = allowedCategories(current);
        if (write.allowed.some(c => !allowed.includes(c))) {
          throw new AppleHealthStoreError(409, { error: "health_import_consent_changed" });
        }
        signal?.throwIfAborted();
        write.source({ deviceName: "Apple Health export", enabledCategories: write.allowed });
        const now = Date.now();
        pruneHotRows(db, APPLE_HEALTH_HOT_TIMESERIES_DAYS, now);
        pruneColdRows(db, current.retentionDays, now);
        const floor = current.retentionDays > 0 ? cutoffDate(now, current.retentionDays) : "";
        db.exec("COMMIT");
        this.#changed();
        this.#onCommit?.(write.summary("import", clearEpoch, true));
        return healthImportCounts(write.dates, write.nights, floor);
      } catch (err) { if (db.isTransaction) db.exec("ROLLBACK"); throw err; }
    });
  }

  deleteSource(sourceDeviceId: string): Promise<void> {
    return this.#enqueue(() => {
      const db = this.#open(false);
      if (!db) return;
      this.#ensureV2(db);
      const removed = transaction(db, () => {
        const before = totalChanges(db);
        const { hotSleepDates, ...affected } = sourceSampleDates(db, sourceDeviceId);
        const summary = { ...commitSummary("delete_source", checkEpoch(db).clearEpoch, sourceDeviceId), ...affected };
        db.prepare("DELETE FROM health_sample_sources WHERE source_device_id=?").run(sourceDeviceId);
        for (const [domain, table] of Object.entries(SAMPLE_TABLES)) {
          const remaining = `SELECT MIN(source_device_id) FROM health_sample_sources WHERE domain=? AND hk_uuid=${table}.hk_uuid`;
          db.prepare(`DELETE FROM ${table} WHERE source_device_id=? AND (${remaining}) IS NULL`).run(sourceDeviceId, domain);
          db.prepare(`UPDATE ${table} SET source_device_id=(${remaining}) WHERE source_device_id=?`).run(domain, sourceDeviceId);
        }
        db.prepare("DELETE FROM health_sleep_night_sources WHERE source_device_id=?").run(sourceDeviceId);
        for (const date of hotSleepDates) {
          if (db.prepare("SELECT 1 FROM health_sleep_segments WHERE local_wake_date=? LIMIT 1").get(date)) recomputeNight(db, date);
        }
        db.exec("DELETE FROM health_sleep_nights WHERE NOT EXISTS (SELECT 1 FROM health_sleep_night_sources s WHERE s.local_wake_date=health_sleep_nights.local_wake_date)");
        summary.characteristicsUpdated = !!db.prepare("DELETE FROM health_characteristics WHERE source_device_id=?").run(sourceDeviceId).changes;
        for (const table of ["health_daily_metrics","health_daily_tombstones","health_timeseries_tombstones","health_activity_summaries","health_sync_batches","health_sources"])
          db.prepare(`DELETE FROM ${table} WHERE source_device_id=?`).run(sourceDeviceId);
        return totalChanges(db) > before ? summary : undefined;
      });
      if (removed) { this.#changed(); this.#onCommit?.(removed); }
    });
  }
  pruneHotData(hotDays: number = APPLE_HEALTH_HOT_TIMESERIES_DAYS): Promise<number> { return this.prune(0, hotDays); }
  prune(retentionDays: number, hotDays: number = APPLE_HEALTH_HOT_TIMESERIES_DAYS): Promise<number> {
    return this.#enqueue(() => {
      const db = this.#open(false);
      if (!db) return 0;
      this.#ensureV2(db);
      const now = Date.now();
      const changed = transaction(db, () => pruneHotRows(db, hotDays, now) + pruneColdRows(db, retentionDays, now));
      if (changed) this.#changed();
      if (this.#needsPhysicalCleanup) this.#runPhysicalCleanup(db);
      return changed;
    });
  }

  clearAll(expectedClearEpoch?: number, onCommitted?: () => void) {
    return this.#write(expectedClearEpoch, (db, old) => {
      for (const table of ["health_training_sets","health_training_exercises","health_training_workout_links","health_training_sessions","health_training_sync_state",
        "health_workout_hr_samples","health_timeseries_samples","health_timeseries_tombstones","health_activity_summaries","health_characteristics","health_profile_revisions",
        "health_baselines","health_write_receipts","health_event_log","health_sleep_night_sources","health_sleep_segments","health_sleep_nights","health_workouts",
        "health_body_samples","health_sample_sources","health_daily_metrics","health_daily_tombstones","health_sync_batches","health_sources"]) db.exec(`DELETE FROM ${table}`);
      db.exec("UPDATE health_profile SET subjective_json='{}',objective_json='{}',subjective_version=0,objective_version=0,updated_at=0,updated_by='system' WHERE id=1");
      const clearEpoch = old.clearEpoch + 1, clearedAt = Math.max(old.clearedAt, old.now);
      db.prepare("UPDATE sync_meta SET clear_epoch=?,applied_clear_epoch=?,cleared_at=? WHERE id=1").run(clearEpoch, clearEpoch, clearedAt);
      return { ok: true as const, clearEpoch, clearedAt };
    }, (db, state) => {
      this.#needsPhysicalCleanup = true;
      this.#changed();
      onCommitted?.();
      this.#onCommit?.(commitSummary("clear", state.clearEpoch));
      this.#runPhysicalCleanup(db);
    });
  }
  #runPhysicalCleanup(db: DatabaseSync): boolean {
    const checkpoint = () => db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy === 0;
    db.exec("PRAGMA busy_timeout=0");
    try {
      if (!checkpoint()) return false;
      db.exec("VACUUM");
      if (!checkpoint()) return false;
      this.#needsPhysicalCleanup = false;
      return true;
    } catch (err) {
      const code = Number((err as { errcode?: number }).errcode) & 255;
      // SQLite can retry compaction after contention, memory pressure, interruption, or a full disk.
      if ([5, 6, 7, 9, 13].includes(code)) return false; // BUSY, LOCKED, NOMEM, INTERRUPT, FULL
      throw err;
    } finally { db.exec("PRAGMA busy_timeout=5000"); }
  }
  hasPendingPhysicalCleanup(): boolean { return this.#needsPhysicalCleanup; }
  runPendingPhysicalCleanup(): Promise<boolean> {
    return this.#enqueue(() => this.#needsPhysicalCleanup && this.#runPhysicalCleanup(this.#db!));
  }

  #write<T>(epoch: number | undefined, work: (db: DatabaseSync, ctx: WriteContext) => T, committed: (db: DatabaseSync, result: T) => void): Promise<T> {
    return this.#enqueue(() => {
      const db = this.#open(true);
      this.#ensureV2(db);
      const result = transaction(db, () => work(db, { ...checkEpoch(db, epoch), now: Date.now() }));
      committed(db, result);
      return result;
    });
  }
  withWriteTransaction<T>(work: (db: DatabaseSync, ctx: WriteContext) => T, options: { expectedClearEpoch?: number; markChanged?: boolean } = {}): Promise<T> {
    return this.#write(options.expectedClearEpoch, work, () => { if (options.markChanged !== false) this.#changed(); });
  }
  executeIdempotentWrite<T>(params: { idempotencyKey: string; action: string; payload: unknown; expectedClearEpoch?: number },
    work: (db: DatabaseSync, ctx: WriteContext) => T): Promise<{ replayed: boolean; result: T }> {
    return this.#write(params.expectedClearEpoch, (db, ctx) => {
      const payloadHash = createHash("sha256").update(canonicalJson(params.payload)).digest("hex");
      const prior = db.prepare("SELECT action,payload_hash,result_json FROM health_write_receipts WHERE idempotency_key=?").get(params.idempotencyKey);
      if (prior) {
        if (prior.action !== params.action || prior.payload_hash !== payloadHash) throw new AppleHealthStoreError(409, {
          error: "idempotency_payload_mismatch", message: "Idempotency key already used with a different payload." });
        return { replayed: true, result: JSON.parse(String(prior.result_json)) as T };
      }
      const result = work(db, ctx);
      db.prepare("INSERT INTO health_write_receipts (idempotency_key,action,payload_hash,result_json,created_at) VALUES (?,?,?,?,?)")
        .run(params.idempotencyKey, params.action, payloadHash, JSON.stringify(result), ctx.now);
      return { replayed: false, result };
    }, (_db, entry) => { if (!entry.replayed) this.#changed(); });
  }

  backupTo(destPath: string): Promise<boolean> {
    return this.#enqueue(async () => {
      const db = this.#open(false);
      if (!db) return false;
      if (path.resolve(destPath) === this.dbPath) throw new Error("Apple Health backup requires a separate destination.");
      const destExists = regularFile(destPath);
      if (destExists) {
        const dest = fs.statSync(destPath), src = fs.statSync(this.dbPath);
        if (dest.nlink !== 1 || (dest.dev === src.dev && dest.ino === src.ino)) throw new Error("Unsafe Apple Health backup destination.");
      }
      for (const suffix of ["-wal", "-shm", "-journal"]) regularFile(destPath + suffix);
      const fd = fs.openSync(destPath, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | (destExists ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL), 0o600);
      try { fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
      await sqliteBackup(db, destPath, { rate: 256 });
      const sha = createHash("sha256");
      for await (const chunk of fs.createReadStream(destPath)) sha.update(chunk);
      this.#backupSha = sha.digest("hex");
      return true;
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#serial;
    this.#reader?.close();
    this.#db?.close();
    this.#db = undefined;
  }
}
