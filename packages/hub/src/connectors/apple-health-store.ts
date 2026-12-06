import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { setImmediate as yieldToHub } from "node:timers/promises";
import * as P from "@kulo/protocol";
import { SerialQueue } from "../core/json-store.js";
import { SqliteDb, runSqliteTransaction } from "../core/sqlite-db.js";
import { healthImportCounts, visitHealthImportRows } from "./apple-health-import.js";
import {
  SAMPLE_TABLES, allowedCategories, checkEpoch, checkSafePaths, commitSummary, coverageFor, cutoffDate,
  enabledConfig, epochOrZero, executeHealthQuery, initOrValidateSchema, pruneHealthData, recomputeNight,
  regularFile, sourceSampleDates, statusFor, sweepNight, timeseriesDefinition, totalChanges,
  type AppleHealthCommitSummary, type AppleHealthCoverage, type AppleHealthIngestPolicy,
  type AppleHealthQueryAction, type AppleHealthQueryOptions, type ClearState, type SampleDomain,
} from "./apple-health-queries.js";
import {
  ACTIVITY_SUMMARY_COLS, APPLE_HEALTH_SCHEMA_VERSION_V1, APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS,
  AppleHealthSchemaVersionError, AppleHealthStoreError, deleteBy, excludedSet, groupBy,
  healthClock as clock, migrateHealthSchemaV1ToV2, readSyncMeta, shiftLocalDate as shiftDate,
  upsertSql, withHealthReceipt, workoutType, type HealthSyncMeta,
} from "./apple-health-schema.js";

export { AppleHealthSchemaVersionError, AppleHealthStoreError, type AppleHealthCommitSummary, type AppleHealthCoverage, type AppleHealthIngestPolicy, type AppleHealthQueryAction, type AppleHealthQueryOptions };
export const APPLE_HEALTH_EXPORT_SOURCE_ID = "apple-health-export";

const PRIORITY = { ios: "iphone", ipados: "ipad", watch: "watch", mac_import: "mac_import" } as const;
const WORKOUT_EXT = Object.keys(APPLE_HEALTH_V1_TO_V2_ALTER_COLUMNS.health_workouts);
const DAILY_UP = "sum_value,avg_value,min_value,max_value,latest_value,sample_count,timezone,source_kind,priority_kind,computed_at,updated_at";
const DAILY_COLS = `local_date,metric,source_device_id,category,unit,${DAILY_UP.replace(",computed_at", ",source_origin,computed_at")}`;
const WORKOUT_BASE_UP = "local_date,activity_type,start_ms,end_ms,duration_sec,active_energy_kcal,distance_m,avg_hr_bpm,"
  + "max_hr_bpm,is_indoor,timezone,source_name,content_fingerprint,source_device_id,source_origin";
const TS_UP = "hk_uuid,val_avg,val_min,val_max,sample_count,unit,timezone,computed_at,meta_json";
const ACT_UP = `${ACTIVITY_SUMMARY_COLS},computed_at`;
const SLEEP_SEG_COLS = "hk_uuid,local_wake_date,start_ms,end_ms,stage,timezone,source_name,source_bundle_id,source_device_id,source_origin";
const BODY_COLS = "hk_uuid,local_date,metric,value,unit,measured_at_ms,timezone,source_name,content_fingerprint,source_device_id,source_origin";
const SRC_COLS = "source_device_id,device_name,source_kind,platform_version,timezone,"
  + "enabled_categories,last_synced_at,device_model,metric_coverage_json,collector_version";
const DAILY_KEY = "local_date=? AND metric=? AND source_device_id=?";
const TS_KEY = "source_device_id=? AND metric=? AND local_date=?";
const SAMPLE_SRC = "health_sample_sources WHERE domain=? AND hk_uuid=?";
const CLEAR_TABLES = (
  "health_training_sets health_training_exercises health_training_workout_links health_training_sessions health_training_sync_state health_workout_hr_samples"
  + " health_timeseries_samples health_timeseries_tombstones health_activity_summaries health_characteristics health_profile_revisions health_baselines"
  + " health_write_receipts health_event_log health_sleep_night_sources health_sleep_segments health_sleep_nights health_workouts health_body_samples"
  + " health_sample_sources health_daily_metrics health_daily_tombstones health_sync_batches health_sources"
).split(" ");

const coalesceExcl = (tbl: string, cols: readonly string[]) => cols.map((c) => `${c}=COALESCE(excluded.${c},${tbl}.${c})`).join(",");
const SQL = {
  dailyTomb: upsertSql("health_daily_tombstones", "local_date,metric,source_device_id,computed_at",
    "local_date,metric,source_device_id", "computed_at=MAX(computed_at,excluded.computed_at)"),
  daily: upsertSql("health_daily_metrics", DAILY_COLS, "local_date,metric,source_device_id",
    excludedSet(DAILY_UP), "excluded.computed_at>=computed_at"),
  workout: upsertSql("health_workouts", `hk_uuid,${WORKOUT_BASE_UP},${WORKOUT_EXT.join(",")}`, "hk_uuid",
    `${excludedSet(WORKOUT_BASE_UP)},${coalesceExcl("health_workouts", WORKOUT_EXT)}`),
  tsTomb: upsertSql("health_timeseries_tombstones", "source_device_id,metric,local_date,deleted_at",
    "source_device_id,metric,local_date", "deleted_at=MAX(deleted_at,excluded.deleted_at)"),
  ts: upsertSql("health_timeseries_samples", `source_device_id,metric,local_date,bucket_start_ms,resolution_sec,${TS_UP}`,
    "source_device_id,metric,local_date,bucket_start_ms,resolution_sec",
    excludedSet(TS_UP), "excluded.computed_at>=health_timeseries_samples.computed_at"),
  act: upsertSql("health_activity_summaries", `source_device_id,local_date,${ACT_UP}`,
    "source_device_id,local_date", excludedSet(ACT_UP), "excluded.computed_at>=health_activity_summaries.computed_at"),
  source: upsertSql("health_sources", SRC_COLS, "source_device_id", [
    "device_name=COALESCE(?,health_sources.device_name),source_kind=excluded.source_kind",
    coalesceExcl("health_sources", ["platform_version", "timezone", "device_model", "metric_coverage_json"]),
    "enabled_categories=excluded.enabled_categories,last_synced_at=excluded.last_synced_at",
    "collector_version=CASE WHEN ? IS NOT NULL THEN excluded.collector_version ELSE health_sources.collector_version END",
  ].join(",")),
};

type CommitHook = (summary: AppleHealthCommitSummary) => void;
type ReadConfig = () => AppleHealthIngestPolicy;
type Deletion = Omit<P.AppleHealthDeletedUuidV2, "domain"> & {
  domain: P.AppleHealthDeletedUuidV2["domain"] | "cardio_event" | "activity_summary";
};
type StoreBatchV2 = Omit<P.AppleHealthSyncBatchV2, "deletedUuids"> & { deletedUuids?: Deletion[] };
type WriteContext = ClearState & { now: number };
type NumericAcceptedKey = "dailyMetrics" | "sleepSegments" | "workouts" | "bodySamples" | "deleted"
  | "timeseriesSamples" | "timeseriesClearedDays" | "workoutHrSeries" | "activitySummaries";

const fingerprint = (...parts: (string | number)[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

class HealthWriter {
  readonly accepted = {
    dailyMetrics: 0, sleepSegments: 0, workouts: 0, bodySamples: 0, deleted: 0, timeseriesSamples: 0,
    timeseriesClearedDays: 0, workoutHrSeries: 0, activitySummaries: 0, characteristicsUpdated: false, metricCoverageUpdated: 0,
  };
  readonly nights = new Set<string>();
  readonly dates = new Map<string, number>();
  readonly workoutDates = new Set<string>();
  readonly newWorkouts = new Set<string>();
  readonly allowed: P.AppleHealthAllCategory[];
  bodyUpdated = false;
  ignoredDisallowedCategoryCount = 0;
  filteredBeforeClearedAtCount = 0;
  readonly #prepared = new Map<string, StatementSync>();
  readonly #origin: "apple-health-export" | "healthkit";

  constructor(
    readonly db: DatabaseSync, readonly id: string, readonly kind: P.AppleHealthSourceKind,
    config: AppleHealthIngestPolicy, readonly cutoff: number, readonly now: number, readonly timezone?: string,
  ) {
    this.allowed = allowedCategories(config);
    this.#origin = kind === "mac_import" ? "apple-health-export" : "healthkit";
  }

  #stmt(sql: string): StatementSync {
    let s = this.#prepared.get(sql);
    if (!s) this.#prepared.set(sql, (s = this.db.prepare(sql)));
    return s;
  }
  #run(sql: string, ...p: SQLInputValue[]) { return this.#stmt(sql).run(...p); }
  #get(sql: string, ...p: SQLInputValue[]) { return this.#stmt(sql).get(...p); }
  #allowed(category: P.AppleHealthAllCategory, ts: number): boolean {
    if (!this.allowed.includes(category)) {
      this.ignoredDisallowedCategoryCount++;
      return false;
    }
    if (ts < this.cutoff) {
      this.filteredBeforeClearedAtCount++;
      return false;
    }
    return true;
  }
  #mark(date: string, workout = false): void {
    this.dates.set(date, (this.dates.get(date) ?? 0) + Number(workout));
    if (workout) this.workoutDates.add(date);
  }
  #accept(field: NumericAcceptedKey, date: string, workout = false): void {
    this.#mark(date, workout);
    this.accepted[field]++;
  }
  summary(kind: "ingest" | "import", clearEpoch: number, isBackfill: boolean): AppleHealthCommitSummary {
    return {
      ...commitSummary(kind, clearEpoch, this.id, isBackfill),
      affectedDates: [...this.dates.keys()].sort(), affectedSleepDates: [...this.nights].sort(),
      newWorkoutUuids: [...this.newWorkouts], workoutDates: [...this.workoutDates].sort(),
      bodyUpdated: this.bodyUpdated, characteristicsUpdated: this.accepted.characteristicsUpdated,
    };
  }

  daily(row: P.AppleHealthDailyMetricInputV2, earliestSampleMs?: number): void {
    if (!this.#allowed(row.category, row.computedAt)) return;
    if (this.cutoff > 0 && !row.empty) {
      const cutoffDay = clock(this.cutoff, row.timezone).date;
      const partial = row.localDate === cutoffDay && clock(this.cutoff - 1, row.timezone).date === cutoffDay;
      if (row.localDate < cutoffDay || (partial && !(earliestSampleMs !== undefined && earliestSampleMs >= this.cutoff))) {
        this.filteredBeforeClearedAtCount++;
        return;
      }
    }
    const key = [row.localDate, row.metric, this.id];
    if (row.empty) {
      this.#run(SQL.dailyTomb, ...key, row.computedAt);
      this.#run(`DELETE FROM health_daily_metrics WHERE ${DAILY_KEY} AND computed_at<=?`, ...key, row.computedAt);
    } else {
      if (this.#get(`SELECT 1 FROM health_daily_tombstones WHERE ${DAILY_KEY} AND computed_at>=?`, ...key, row.computedAt)) return;
      this.#run(`DELETE FROM health_daily_tombstones WHERE ${DAILY_KEY}`, ...key);
      const vals = [row.sum, row.avg, row.min, row.max, row.latest, row.sampleCount].map((v) => v ?? null);
      this.#run(SQL.daily, ...key, row.category, row.unit, ...vals, row.timezone, this.kind, PRIORITY[this.kind], this.#origin, row.computedAt, this.now);
    }
    this.#accept("dailyMetrics", row.localDate);
  }

  #claim(domain: SampleDomain, uuid: string, fp?: string): boolean {
    const table = SAMPLE_TABLES[domain];
    if (fp) {
      if (this.#origin === "apple-health-export") {
        if (this.#get(`SELECT 1 FROM ${table} WHERE content_fingerprint=? AND source_origin='healthkit' LIMIT 1`, fp)) return false;
      } else if (domain === "body") {
        this.#run(`DELETE FROM health_sample_sources WHERE domain=? AND hk_uuid IN
          (SELECT hk_uuid FROM ${table} WHERE source_origin='apple-health-export' AND content_fingerprint=?)`, domain, fp);
        this.#run(`DELETE FROM ${table} WHERE source_origin='apple-health-export' AND content_fingerprint=?`, fp);
      }
    }
    this.#run("INSERT OR IGNORE INTO health_sample_sources (domain,hk_uuid,source_device_id) VALUES (?,?,?)", domain, uuid, this.id);
    const owner = this.#get(`SELECT source_device_id FROM ${table} WHERE hk_uuid=?`, uuid);
    return !owner || owner.source_device_id === this.id || (domain === "workouts" && owner.source_device_id === APPLE_HEALTH_EXPORT_SOURCE_ID);
  }
  #releaseNightOwner(date: string, owner: string): void {
    this.#run(`DELETE FROM health_sleep_night_sources WHERE local_wake_date=? AND source_device_id=? AND NOT EXISTS (
      SELECT 1 FROM health_sleep_segments s LEFT JOIN health_sample_sources o ON o.hk_uuid=s.hk_uuid AND o.domain='sleep'
      WHERE s.local_wake_date=? AND (s.source_device_id=? OR o.source_device_id=?))`, date, owner, date, owner, owner);
  }

  sleep(row: P.AppleHealthSleepSegmentInput): void {
    if (!this.#allowed("sleep", row.startMs)) return;
    const prev = this.#get("SELECT local_wake_date FROM health_sleep_segments WHERE hk_uuid=?", row.hkUuid);
    if (prev) {
      const prevDate = String(prev.local_wake_date);
      this.nights.add(prevDate);
      this.#mark(prevDate);
    }
    if (!this.#claim("sleep", row.hkUuid)) {
      this.#run("INSERT OR IGNORE INTO health_sleep_night_sources (local_wake_date,source_device_id) VALUES (?,?)", prev!.local_wake_date!, this.id);
      return;
    }
    const { date, hour } = clock(row.endMs, row.timezone), wake = hour >= 18 ? shiftDate(date, 1) : date;
    this.#run(`INSERT OR REPLACE INTO health_sleep_segments (${SLEEP_SEG_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      row.hkUuid, wake, row.startMs, row.endMs, row.stage, row.timezone, row.sourceName ?? null, row.sourceBundleId ?? null, this.id, this.#origin);
    if (prev && prev.local_wake_date !== wake) {
      const owners = this.#stmt("SELECT source_device_id FROM health_sample_sources WHERE domain='sleep' AND hk_uuid=?").all(row.hkUuid);
      for (const o of owners) this.#releaseNightOwner(String(prev.local_wake_date), String(o.source_device_id));
    }
    this.nights.add(wake);
    this.#accept("sleepSegments", wake);
  }

  #adoptExportWorkouts(uuid: string, fp: string): boolean {
    const matches = this.#stmt("SELECT hk_uuid FROM health_workouts WHERE source_origin='apple-health-export' AND content_fingerprint=? ORDER BY hk_uuid").all(fp);
    const coalesceExt = WORKOUT_EXT.map((c) => `COALESCE(native.${c},legacy.${c})`).join(",");
    for (const { hk_uuid: old } of matches) {
      this.#run(`UPDATE health_workouts AS native SET (${WORKOUT_EXT.join(",")})=
        (SELECT ${coalesceExt} FROM health_workouts legacy WHERE legacy.hk_uuid=?) WHERE native.hk_uuid=?`, old!, uuid);
      this.#run(`INSERT OR IGNORE INTO health_workout_hr_samples (workout_hk_uuid,local_date,offset_sec,hr_bpm)
        SELECT ?,local_date,offset_sec,hr_bpm FROM health_workout_hr_samples WHERE workout_hk_uuid=?`, uuid, old!);
      this.#run(`INSERT OR IGNORE INTO health_training_workout_links (session_id,workout_hk_uuid,iou_score,fusion_method,created_at)
        SELECT session_id,?,iou_score,fusion_method,created_at FROM health_training_workout_links WHERE workout_hk_uuid=?`, uuid, old!);
      this.#run("UPDATE health_training_sessions SET fused_workout_hk_uuid=? WHERE fused_workout_hk_uuid=?", uuid, old!);
      this.#run("DELETE FROM health_sample_sources WHERE domain='workouts' AND hk_uuid=?", old!);
      this.#run("DELETE FROM health_workouts WHERE hk_uuid=?", old!);
    }
    return matches.length > 0;
  }

  workout(row: P.AppleHealthWorkoutInputV2): void {
    if (!this.#allowed("workouts", row.startMs)) return;
    const activity = workoutType(row.activityType);
    const fp = fingerprint(activity, Math.floor(row.startMs / 60_000), Math.floor(row.endMs / 60_000), Math.round(row.durationSec));
    if (!this.#claim("workouts", row.hkUuid, fp)) return;
    const date = clock(row.startMs, row.timezone).date;
    const prior = this.#get("SELECT local_date FROM health_workouts WHERE hk_uuid=?", row.hkUuid);
    if (prior) {
      const priorDate = String(prior.local_date);
      this.#mark(priorDate);
      this.workoutDates.add(priorDate);
    }
    const ext = [row.avgPaceSecPerKm, row.avgCadenceSpm, row.avgPowerW, row.avgStrideLengthM,
      row.avgGctMs, row.avgVerticalOscCm, row.elevationGainM, JSON.stringify(row.metadata)].map((v) => v ?? null);
    this.#run(SQL.workout, row.hkUuid, date, activity, row.startMs, row.endMs, row.durationSec, row.activeEnergyKcal ?? null, row.distanceM ?? null,
      row.avgHrBpm ?? null, row.maxHrBpm ?? null, row.isIndoor == null ? null : Number(row.isIndoor), row.timezone, row.sourceName ?? null, fp, this.id, this.#origin, ...ext);
    if (!(this.#origin === "healthkit" && this.#adoptExportWorkouts(row.hkUuid, fp)) && !prior) this.newWorkouts.add(row.hkUuid);
    this.#accept("workouts", date, true);
  }

  body(row: P.AppleHealthBodySampleInputV2): void {
    if (!this.#allowed("body", row.measuredAtMs)) return;
    const fp = fingerprint(row.metric, Math.floor(row.measuredAtMs / 60_000), Math.round(row.value * 1000));
    if (!this.#claim("body", row.hkUuid, fp)) return;
    const date = clock(row.measuredAtMs, row.timezone).date;
    this.#run(`INSERT OR REPLACE INTO health_body_samples (${BODY_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      row.hkUuid, date, row.metric, row.value, row.unit, row.measuredAtMs, row.timezone, row.sourceName ?? null, fp, this.id, this.#origin);
    this.bodyUpdated = true;
    this.#accept("bodySamples", date);
  }

  timeseriesCleared(row: P.AppleHealthTimeseriesClearedDay): void {
    if (!this.#allowed(timeseriesDefinition(row.metric).category, row.clearedAt)) return;
    const key = [this.id, row.metric, row.localDate, row.clearedAt];
    this.#run(SQL.tsTomb, ...key);
    this.#run(`DELETE FROM health_timeseries_samples WHERE ${TS_KEY} AND resolution_sec>0 AND computed_at<=?`, ...key);
    this.#accept("timeseriesClearedDays", row.localDate);
  }

  timeseries(rows: P.AppleHealthTimeseriesSample[]): void {
    const bucketed: P.AppleHealthTimeseriesSample[] = [];
    const conflictSql = `SELECT 1 FROM health_timeseries_samples t WHERE t.metric=? AND t.local_date=?
      AND t.bucket_start_ms=? AND t.resolution_sec=0 AND t.hk_uuid<>? AND EXISTS (
        SELECT 1 FROM health_sample_sources owner WHERE owner.domain='timeseries' AND owner.hk_uuid=?
        AND (owner.source_device_id=t.source_device_id OR EXISTS (SELECT 1 FROM health_sample_sources other
        WHERE other.domain='timeseries' AND other.hk_uuid=t.hk_uuid AND other.source_device_id=owner.source_device_id))) LIMIT 1`;
    for (const row of rows) {
      if (!this.#allowed(timeseriesDefinition(row.metric).category, Math.min(row.bucketStartMs, row.computedAt))) continue;
      if (row.resolutionSec !== 0) {
        bucketed.push(row);
        continue;
      }
      if (!row.hkUuid?.trim()) continue;
      const owns = this.#claim("timeseries", row.hkUuid);
      const old = this.#get("SELECT * FROM health_timeseries_samples WHERE hk_uuid=?", row.hkUuid);
      const writable = owns && (!old || Number(old.computed_at) <= row.computedAt);
      const slot = writable ? [row.metric, row.localDate, row.bucketStartMs] : [old!.metric!, old!.local_date!, old!.bucket_start_ms!];
      if (this.#get(conflictSql, ...slot, row.hkUuid, row.hkUuid)) throw new AppleHealthStoreError(409, { error: "timeseries_sample_conflict" });
      if (!writable) continue;
      if (old && (old.bucket_start_ms !== row.bucketStartMs || old.metric !== row.metric || old.local_date !== row.localDate)) {
        this.#run("DELETE FROM health_timeseries_samples WHERE hk_uuid=?", row.hkUuid);
      }
      this.#putPoint(row);
    }
    for (const group of groupBy(bucketed, (r) => `${r.metric}\0${r.localDate}`).values()) {
      const { metric, localDate } = group[0]!, key = [this.id, metric, localDate], newest = Math.max(...group.map((r) => r.computedAt));
      const tomb = this.#get(`SELECT deleted_at FROM health_timeseries_tombstones WHERE ${TS_KEY}`, ...key);
      const existing = this.#get(`SELECT MAX(computed_at) t FROM health_timeseries_samples WHERE ${TS_KEY} AND resolution_sec>0`, ...key);
      const deletedAt = Number(tomb?.deleted_at ?? -1), existingMax = Number(existing?.t ?? -1);
      if (deletedAt >= newest || existingMax > newest) continue;
      if (existingMax >= 0 && existingMax < newest) {
        this.#run(`DELETE FROM health_timeseries_samples WHERE ${TS_KEY} AND resolution_sec>0 AND computed_at<?`, ...key, newest);
      }
      if (tomb) this.#run(`DELETE FROM health_timeseries_tombstones WHERE ${TS_KEY} AND deleted_at<?`, ...key, newest);
      for (const row of group) if (row.computedAt > deletedAt && row.computedAt >= existingMax) this.#putPoint(row);
    }
  }
  #putPoint(row: P.AppleHealthTimeseriesSample): void {
    const changed = this.#run(SQL.ts, this.id, row.metric, row.localDate, row.bucketStartMs, row.resolutionSec, row.hkUuid ?? null,
      row.valAvg ?? null, row.valMin ?? null, row.valMax ?? null, row.sampleCount ?? 1, row.unit, row.timezone, row.computedAt, JSON.stringify(row.meta) ?? null);
    if (changed.changes) this.#accept("timeseriesSamples", row.localDate);
  }

  workoutHr(row: P.AppleHealthWorkoutHrSeries): void {
    if (!this.#allowed("workouts", this.cutoff)) return;
    const parent = this.#get(`SELECT start_ms,local_date FROM health_workouts WHERE hk_uuid=? AND (source_device_id=? OR EXISTS
      (SELECT 1 FROM health_sample_sources o WHERE o.domain='workouts' AND o.hk_uuid=health_workouts.hk_uuid AND o.source_device_id=?))`,
      row.workoutHkUuid, this.id, this.id);
    if (!parent || !this.#allowed("workouts", Number(parent.start_ms))) return;
    this.#run("DELETE FROM health_workout_hr_samples WHERE workout_hk_uuid=?", row.workoutHkUuid);
    const ins = this.#stmt("INSERT OR REPLACE INTO health_workout_hr_samples (workout_hk_uuid,local_date,offset_sec,hr_bpm) VALUES (?,?,?,?)");
    for (const [offset, bpm] of row.points) ins.run(row.workoutHkUuid, parent.local_date!, offset, bpm);
    const day = String(parent.local_date);
    this.workoutDates.add(day);
    this.#accept("workoutHrSeries", day);
  }

  activity(row: P.AppleHealthActivitySummaryInput): void {
    if (!this.#allowed("activity", row.computedAt)) return;
    const zone = this.timezone ?? this.#get("SELECT timezone FROM health_sources WHERE source_device_id=?", this.id)?.timezone;
    if (this.cutoff > 0 && row.localDate <= clock(this.cutoff - 1, String(zone ?? "UTC")).date) {
      this.filteredBeforeClearedAtCount++;
      return;
    }
    const vals = [row.activeEnergyKcal, row.activeEnergyGoal, row.moveTimeMin, row.moveTimeGoal,
      row.exerciseMin, row.exerciseGoal, row.standHours, row.standGoal].map((v) => v ?? null);
    const changed = this.#run(SQL.act, this.id, row.localDate, row.moveMode, ...vals, Number(row.isPaused), row.computedAt);
    if (changed.changes) this.#accept("activitySummaries", row.localDate);
  }

  characteristics(row: P.AppleHealthCharacteristicsInput): void {
    this.#run(`INSERT INTO health_characteristics (source_device_id,birth_year,biological_sex,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(source_device_id) DO UPDATE SET birth_year=CASE WHEN ? THEN excluded.birth_year ELSE birth_year END,
      biological_sex=COALESCE(excluded.biological_sex,biological_sex),updated_at=excluded.updated_at`,
      this.id, row.birthYear ?? null, row.biologicalSex ?? null, this.now, Number(row.birthYear !== undefined));
    this.accepted.characteristicsUpdated = true;
  }

  remove({ domain, hkUuid, localDate }: Deletion): void {
    if (domain === "daily" || domain === "activity_summary") {
      if (!localDate) return;
      const tbl = domain === "daily" ? "health_daily_metrics" : "health_activity_summaries";
      const n = Number(this.#run(`DELETE FROM ${tbl} WHERE source_device_id=? AND local_date=?`, this.id, localDate).changes);
      if (n) this.#mark(localDate);
      this.accepted.deleted += n;
      return;
    }
    if (domain === "cardio_event") domain = "timeseries";
    if (!this.#run(`DELETE FROM ${SAMPLE_SRC} AND source_device_id=?`, domain, hkUuid, this.id).changes) return;
    const table = SAMPLE_TABLES[domain], dateCol = domain === "sleep" ? "local_wake_date" : "local_date";
    const old = this.#get(`SELECT ${dateCol} date FROM ${table} WHERE hk_uuid=?`, hkUuid);
    const next = this.#get(`SELECT MIN(source_device_id) owner FROM ${SAMPLE_SRC}`, domain, hkUuid);
    if (next?.owner) this.#run(`UPDATE ${table} SET source_device_id=? WHERE hk_uuid=? AND source_device_id=?`, next.owner, hkUuid, this.id);
    else this.#run(`DELETE FROM ${table} WHERE hk_uuid=?`, hkUuid);
    if (old) {
      const date = String(old.date);
      this.#mark(date);
      if (domain === "sleep") {
        this.nights.add(date);
        this.#releaseNightOwner(date, this.id);
      }
      if (domain === "workouts") {
        this.workoutDates.add(date);
        if (!next?.owner) this.newWorkouts.delete(hkUuid);
      }
      if (domain === "body") this.bodyUpdated = true;
    }
    this.accepted.deleted++;
  }

  source(info: Pick<
    StoreBatchV2,
    "deviceName" | "enabledCategories" | "platformVersion" | "timezone" | "deviceModel" | "collectorVersion" | "metricCoverage"
  >): void {
    const prev = info.enabledCategories ? undefined : this.#get("SELECT enabled_categories FROM health_sources WHERE source_device_id=?", this.id);
    const reported: P.AppleHealthAllCategory[] = info.enabledCategories ?? (prev ? JSON.parse(String(prev.enabled_categories)) : []);
    this.#run(SQL.source, this.id, info.deviceName ?? this.id, this.kind, info.platformVersion ?? null, info.timezone ?? null,
      JSON.stringify(reported.filter((c) => this.allowed.includes(c))), this.now, info.deviceModel ?? null,
      JSON.stringify(info.metricCoverage) ?? null, info.collectorVersion ?? 1, info.deviceName ?? null, info.collectorVersion ?? null);
    this.accepted.metricCoverageUpdated = info.metricCoverage?.length ?? 0;
  }
}

export class AppleHealthStore {
  readonly dbPath: string;
  readonly #queue = new SerialQueue();
  #writer?: SqliteDb;
  #reader?: DatabaseSync;
  #configured = false;
  #needsPhysicalCleanup = false;
  #onCommit?: CommitHook;
  #onWrite?: () => void;
  #closed = false;
  #backupSha?: string;

  constructor(stateDir: string) { this.dbPath = path.join(path.resolve(stateDir), "health.sqlite"); }
  setOnCommit(hook?: CommitHook): void { this.#onCommit = hook; }
  setOnWrite(hook?: () => void): void { this.#onWrite = hook; }
  hasPendingPhysicalCleanup(): boolean { return this.#needsPhysicalCleanup; }
  #changed(): void {
    this.#backupSha = undefined;
    this.#onWrite?.();
  }
  #enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    return this.#closed ? Promise.reject(new Error("Apple Health store is closed.")) : this.#queue.run(work);
  }

  #openWriter(create: true): DatabaseSync;
  #openWriter(create: false): DatabaseSync | undefined;
  #openWriter(create: boolean): DatabaseSync | undefined {
    if (this.#writer?.isOpen) {
      readSyncMeta(this.#writer.db);
      return this.#writer.db;
    }
    const { exists } = checkSafePaths(this.dbPath);
    if (!create && !exists) return undefined;
    const dir = path.dirname(this.dbPath);
    if (!exists) {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const flags = fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_CREAT | fs.constants.O_EXCL;
      fs.closeSync(fs.openSync(this.dbPath, flags, 0o600));
    }
    const sq = new SqliteDb({
      filePath: this.dbPath, secureDelete: true,
      onOpen: (db) => {
        fs.chmodSync(dir, 0o700);
        fs.chmodSync(this.dbPath, 0o600);
        initOrValidateSchema(db, create);
      },
    });
    const db = sq.open();
    this.#writer = sq;
    this.#configured = true;
    return db;
  }

  #openReadOnly(): DatabaseSync | undefined {
    if (this.#reader) {
      readSyncMeta(this.#reader);
      return this.#reader;
    }
    const { exists, hasSidecar } = checkSafePaths(this.dbPath);
    if (!exists) return undefined;
    const uri = !this.#configured && !hasSidecar ? `${pathToFileURL(this.dbPath).href}?immutable=1` : this.dbPath;
    const db = new DatabaseSync(uri, { readOnly: true });
    try {
      initOrValidateSchema(db, false);
      return this.#configured ? (this.#reader = db) : db;
    } catch (err) {
      db.close();
      throw err;
    }
  }
  #ensureV2(db: DatabaseSync): void {
    if (readSyncMeta(db).schemaVersion === APPLE_HEALTH_SCHEMA_VERSION_V1 && migrateHealthSchemaV1ToV2(db).migrated) this.#changed();
  }
  migrateIfNeeded(): Promise<boolean> {
    return this.#enqueue(() => {
      if (!this.withReadDb((_db, v) => v === APPLE_HEALTH_SCHEMA_VERSION_V1)) return false;
      const db = this.#openWriter(false);
      if (!db || !migrateHealthSchemaV1ToV2(db).migrated) return false;
      this.#changed();
      return true;
    });
  }

  withReadDb<T>(work: (db: DatabaseSync | undefined, schemaVersion: number) => T): T {
    if (this.#closed) throw new Error("Apple Health store is closed.");
    const db = this.#openReadOnly();
    try {
      return work(db, db ? readSyncMeta(db).schemaVersion : 0);
    } finally {
      if (db !== this.#reader) db?.close();
    }
  }
  getClearState(): ClearState { return this.withReadDb((db) => epochOrZero(db)); }
  getClusterMeta(): (HealthSyncMeta & { sha256?: string }) | undefined {
    return this.withReadDb((db) => (db ? { ...readSyncMeta(db), sha256: this.#backupSha } : undefined));
  }
  getStatus(config: P.AppleHealthOwnerConfig): P.AppleHealthOwnerStatus { return this.withReadDb((db) => statusFor(db, config, epochOrZero(db))); }
  getCoverage(categories: readonly P.AppleHealthAllCategory[]): AppleHealthCoverage { return this.withReadDb((db) => coverageFor(db, categories)); }
  getSyncState(sourceDeviceId: string, config: P.AppleHealthOwnerConfig): P.AppleHealthSourceSyncState {
    return this.withReadDb((db) => {
      const row = db?.prepare("SELECT last_synced_at FROM health_sources WHERE source_device_id=?").get(sourceDeviceId);
      return {
        sourceDeviceId, enabled: config.enabled, allowedCategories: config.allowedCategories, retentionDays: config.retentionDays,
        ...epochOrZero(db), lastSyncedAt: row ? Number(row.last_synced_at) : undefined,
      };
    });
  }
  query(action: AppleHealthQueryAction, options: AppleHealthQueryOptions = {}, categories: readonly P.AppleHealthAllCategory[] = P.APPLE_HEALTH_ALL_CATEGORIES) {
    return this.withReadDb((db, version) => executeHealthQuery(db, version, action, options, categories));
  }

  #tx<T>(
    create: boolean, fallback: T, epoch: number | undefined,
    work: (db: DatabaseSync, ctx: WriteContext) => T, committed: (db: DatabaseSync, result: T) => void,
  ): Promise<T> {
    return this.#enqueue(() => {
      const db = create ? this.#openWriter(true) : this.#openWriter(false);
      if (!db) return fallback;
      this.#ensureV2(db);
      const result = runSqliteTransaction(db, () => work(db, { ...checkEpoch(db, epoch), now: Date.now() }));
      committed(db, result);
      return result;
    });
  }

  ingest(sourceDeviceId: string, batch: P.AppleHealthSyncBatchV2, getConfig: ReadConfig, onCommit?: CommitHook): Promise<P.AppleHealthSyncBatchResponseV2>;
  ingest(sourceDeviceId: string, batch: StoreBatchV2, getConfig: ReadConfig, onCommit?: CommitHook): Promise<P.AppleHealthSyncBatchResponseV2>;
  ingest(sourceDeviceId: string, batch: P.AppleHealthSyncBatch, getConfig: ReadConfig, onCommit?: CommitHook): Promise<P.AppleHealthSyncBatchResponse>;
  ingest(
    sourceDeviceId: string, batch: P.AppleHealthSyncBatch | StoreBatchV2, getConfig: ReadConfig, onCommit?: CommitHook,
  ): Promise<P.AppleHealthSyncBatchResponse | P.AppleHealthSyncBatchResponseV2> {
    return this.#enqueue(() => {
      enabledConfig(getConfig);
      const db = this.#openWriter(true);
      this.#ensureV2(db);
      let summary: AppleHealthCommitSummary | undefined;
      const response = runSqliteTransaction(db, () => {
        const config = enabledConfig(getConfig), state = checkEpoch(db, batch.clearEpoch), now = Date.now();
        const v2 = "protocolVersion" in batch && batch.protocolVersion === 2 ? batch : undefined;
        const prior = db.prepare("SELECT content_hash FROM health_sync_batches WHERE clear_epoch=? AND source_device_id=? AND batch_id=?")
          .get(state.clearEpoch, sourceDeviceId, batch.batchId);
        if (prior && prior.content_hash !== batch.contentHash) throw new AppleHealthStoreError(409, { error: "batch_content_conflict" });
        const w = new HealthWriter(db, sourceDeviceId, batch.sourceKind, config, state.clearedAt, now, batch.timezone);
        if (!prior) {
          const isInv = (d: Deletion) => d.domain === "daily" || d.domain === "activity_summary";
          for (const r of batch.deletedUuids ?? []) if (isInv(r)) w.remove(r);
          for (const r of batch.dailyMetrics ?? []) w.daily(r);
          for (const r of batch.sleepSegments ?? []) w.sleep(r);
          for (const r of batch.workouts ?? []) w.workout(r);
          for (const r of batch.bodySamples ?? []) w.body(r);
          for (const r of v2?.timeseriesClearedDays ?? []) w.timeseriesCleared(r);
          if (v2?.timeseriesSamples) w.timeseries(v2.timeseriesSamples);
          for (const r of v2?.workoutHrSeries ?? []) w.workoutHr(r);
          for (const r of v2?.activitySummaries ?? []) w.activity(r);
          if (v2?.characteristics) w.characteristics(v2.characteristics);
          for (const r of batch.deletedUuids ?? []) if (!isInv(r)) w.remove(r);
          for (const d of w.nights) recomputeNight(db, d);
          w.source(batch);
          db.prepare("INSERT INTO health_sync_batches (clear_epoch,source_device_id,batch_id,content_hash,received_at) VALUES (?,?,?,?,?)")
            .run(state.clearEpoch, sourceDeviceId, batch.batchId, batch.contentHash, now);
          pruneHealthData(db, config.retentionDays, P.APPLE_HEALTH_HOT_TIMESERIES_DAYS, now);
          summary = w.summary("ingest", state.clearEpoch, !!v2?.isBackfill);
        }
        const base = {
          ok: true as const, batchId: batch.batchId, duplicateBatch: !!prior, ...state, serverTimeMs: now,
          ignoredDisallowedCategoryCount: w.ignoredDisallowedCategoryCount, filteredBeforeClearedAtCount: w.filteredBeforeClearedAtCount,
        };
        const { dailyMetrics, sleepSegments, workouts, bodySamples, deleted } = w.accepted;
        return v2 ? { ...base, protocolVersion: 2 as const, accepted: w.accepted }
          : { ...base, accepted: { dailyMetrics, sleepSegments, workouts, bodySamples, deleted } };
      });
      if (summary) {
        this.#changed();
        this.#onCommit?.(summary);
        onCommit?.(summary);
      }
      return response;
    });
  }

  publishImport(stagedPath: string, clearEpoch: number, getConfig: ReadConfig, signal?: AbortSignal) {
    return this.#enqueue(async () => {
      signal?.throwIfAborted();
      enabledConfig(getConfig);
      const db = this.#openWriter(true);
      this.#ensureV2(db);
      const tick = async () => {
        await yieldToHub();
        signal?.throwIfAborted();
      };
      try {
        db.exec("BEGIN IMMEDIATE");
        const config = enabledConfig(getConfig), { clearedAt } = checkEpoch(db, clearEpoch);
        const w = new HealthWriter(db, APPLE_HEALTH_EXPORT_SOURCE_ID, "mac_import", config, clearedAt, Date.now());
        await visitHealthImportRows(stagedPath, (item) => {
          if (item.domain === "daily") w.daily(item.row, item.row.earliestSampleMs);
          else if (item.domain === "sleep") w.sleep(item.row);
          else if (item.domain === "workouts") w.workout(item.row);
          else if (item.domain === "body") w.body(item.row);
          else if (item.domain === "timeseries") w.timeseries([item.row]);
          else if (item.domain === "workout_hr") w.workoutHr(item.row);
          else if (item.domain === "activity_summary") w.activity(item.row);
          else w.characteristics(item.row);
        }, signal);
        let processed = 0;
        for (const night of w.nights) {
          for (const _ of sweepNight(db, night)) await tick();
          if (++processed % 16 === 0) await tick();
        }
        const current = enabledConfig(getConfig), allowed = allowedCategories(current);
        if (w.allowed.some((c) => !allowed.includes(c))) throw new AppleHealthStoreError(409, { error: "health_import_consent_changed" });
        signal?.throwIfAborted();
        w.source({ deviceName: "Apple Health export", enabledCategories: w.allowed });
        const now = Date.now();
        pruneHealthData(db, current.retentionDays, P.APPLE_HEALTH_HOT_TIMESERIES_DAYS, now);
        db.exec("COMMIT");
        this.#changed();
        this.#onCommit?.(w.summary("import", clearEpoch, true));
        return healthImportCounts(w.dates, w.nights, current.retentionDays > 0 ? cutoffDate(now, current.retentionDays) : "");
      } catch (err) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    });
  }

  deleteSource(sourceDeviceId: string): Promise<void> {
    return this.#tx<AppleHealthCommitSummary | undefined>(false, undefined, undefined, (db, ctx) => {
      const before = totalChanges(db), { hotSleepDates, ...affected } = sourceSampleDates(db, sourceDeviceId);
      const summary = { ...commitSummary("delete_source", ctx.clearEpoch, sourceDeviceId), ...affected };
      db.prepare("DELETE FROM health_sample_sources WHERE source_device_id=?").run(sourceDeviceId);
      for (const [domain, table] of Object.entries(SAMPLE_TABLES)) {
        const rem = `SELECT MIN(source_device_id) FROM health_sample_sources WHERE domain=? AND hk_uuid=${table}.hk_uuid`;
        db.prepare(`DELETE FROM ${table} WHERE source_device_id=? AND (${rem}) IS NULL`).run(sourceDeviceId, domain);
        db.prepare(`UPDATE ${table} SET source_device_id=(${rem}) WHERE source_device_id=?`).run(domain, sourceDeviceId);
      }
      db.prepare("DELETE FROM health_sleep_night_sources WHERE source_device_id=?").run(sourceDeviceId);
      for (const d of hotSleepDates) {
        if (db.prepare("SELECT 1 FROM health_sleep_segments WHERE local_wake_date=? LIMIT 1").get(d)) recomputeNight(db, d);
      }
      db.exec("DELETE FROM health_sleep_nights WHERE NOT EXISTS (SELECT 1 FROM health_sleep_night_sources s WHERE s.local_wake_date=health_sleep_nights.local_wake_date)");
      summary.characteristicsUpdated = !!db.prepare("DELETE FROM health_characteristics WHERE source_device_id=?").run(sourceDeviceId).changes;
      deleteBy(db, [
        "health_daily_metrics", "health_daily_tombstones", "health_timeseries_tombstones",
        "health_activity_summaries", "health_sync_batches", "health_sources",
      ], "source_device_id=?", sourceDeviceId);
      return totalChanges(db) > before ? summary : undefined;
    }, (_db, removed) => {
      if (removed) {
        this.#changed();
        this.#onCommit?.(removed);
      }
    }).then(() => undefined);
  }

  pruneHotData(hotDays: number = P.APPLE_HEALTH_HOT_TIMESERIES_DAYS): Promise<number> { return this.prune(0, hotDays); }
  prune(retentionDays: number, hotDays: number = P.APPLE_HEALTH_HOT_TIMESERIES_DAYS): Promise<number> {
    return this.#tx(false, 0, undefined, (db, ctx) => pruneHealthData(db, retentionDays, hotDays, ctx.now), (db, changed) => {
      if (changed) this.#changed();
      if (this.#needsPhysicalCleanup) this.#runPhysicalCleanup(db);
    });
  }
  clearAll(expectedClearEpoch?: number, onCommitted?: () => void) {
    return this.#tx<{ ok: true; clearEpoch: number; clearedAt: number }>(true, undefined as never, expectedClearEpoch, (db, old) => {
      for (const t of CLEAR_TABLES) db.exec(`DELETE FROM ${t}`);
      db.exec("UPDATE health_profile SET subjective_json='{}',objective_json='{}',subjective_version=0,objective_version=0,updated_at=0,updated_by='system' WHERE id=1");
      const clearEpoch = old.clearEpoch + 1, clearedAt = Math.max(old.clearedAt, old.now);
      db.prepare("UPDATE sync_meta SET clear_epoch=?,applied_clear_epoch=?,cleared_at=? WHERE id=1").run(clearEpoch, clearEpoch, clearedAt);
      return { ok: true, clearEpoch, clearedAt };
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
      if ([5, 6, 7, 9, 13].includes(Number((err as { errcode?: number }).errcode) & 255)) return false;
      throw err;
    } finally {
      db.exec("PRAGMA busy_timeout=5000");
    }
  }
  runPendingPhysicalCleanup(): Promise<boolean> { return this.#enqueue(() => this.#needsPhysicalCleanup && this.#runPhysicalCleanup(this.#writer!.db)); }
  withWriteTransaction<T>(work: (db: DatabaseSync, ctx: WriteContext) => T, opts: { expectedClearEpoch?: number; markChanged?: boolean } = {}): Promise<T> {
    return this.#tx(true, undefined as T, opts.expectedClearEpoch, work, () => { if (opts.markChanged !== false) this.#changed(); });
  }
  executeIdempotentWrite<T>(
    params: { idempotencyKey: string; action: string; payload: unknown; expectedClearEpoch?: number },
    work: (db: DatabaseSync, ctx: WriteContext) => T,
  ): Promise<{ replayed: boolean; result: T }> {
    return this.#tx(true, undefined as unknown as { replayed: boolean; result: T }, params.expectedClearEpoch,
      (db, ctx) => withHealthReceipt(db, {
        key: params.idempotencyKey, action: params.action, payload: params.payload, now: ctx.now,
        onConflict: () => {
          throw new AppleHealthStoreError(409, { error: "idempotency_payload_mismatch", message: "Idempotency key already used with a different payload." });
        },
      }, () => work(db, ctx)),
      (_db, entry) => { if (!entry.replayed) this.#changed(); },
    );
  }

  backupTo(destPath: string): Promise<boolean> {
    return this.#enqueue(async () => {
      if (!checkSafePaths(this.dbPath).exists) return false;
      if (path.resolve(destPath) === this.dbPath) throw new Error("Apple Health backup requires a separate destination.");
      const destExists = regularFile(destPath);
      if (destExists) {
        const dest = fs.statSync(destPath), src = fs.statSync(this.dbPath);
        if (dest.nlink !== 1 || (dest.dev === src.dev && dest.ino === src.ino)) throw new Error("Unsafe Apple Health backup destination.");
      }
      for (const s of ["-wal", "-shm", "-journal"]) regularFile(destPath + s);
      const flags = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | (destExists ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL);
      const fd = fs.openSync(destPath, flags, 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
      if (this.#writer?.isOpen) {
        readSyncMeta(this.#writer.db);
        await this.#writer.backupTo(destPath, { rate: 256 });
      } else {
        const tmp = new SqliteDb({ filePath: this.dbPath, readOnly: true, foreignKeys: false, onOpen: (d) => initOrValidateSchema(d, false) });
        try {
          await tmp.backupTo(destPath, { rate: 256 });
        } finally {
          tmp.close();
        }
      }
      const sha = createHash("sha256");
      for await (const chunk of fs.createReadStream(destPath)) sha.update(chunk);
      this.#backupSha = sha.digest("hex");
      return true;
    });
  }
  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue.drain();
    this.#reader?.close();
    this.#writer?.close();
    this.#writer = undefined;
  }
}
