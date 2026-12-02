import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import {
  APPLE_HEALTH_ALL_CATEGORIES, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2,
  APPLE_HEALTH_CARDIO_EVENT_METRICS, APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  APPLE_HEALTH_HOT_TIMESERIES_DAYS, APPLE_HEALTH_TIMESERIES_METRICS, AppleHealthMetricCoverageItemSchema,
  type AppleHealthActivitySummaryInput, type AppleHealthAllCategory, type AppleHealthMetricCoverageItem, type AppleHealthOwnerConfig, type AppleHealthOwnerStatus,
  type AppleHealthSleepStage, type AppleHealthSourceKind, type AppleHealthTimeseriesMetric,
} from "@kulo/protocol";
import { APPLE_HEALTH_SCHEMA_VERSION_V2 } from "./apple-health-schema.js";

export class AppleHealthStoreError extends Error {
  constructor(readonly status: number, readonly body: { error: string; message?: string; currentClearEpoch?: number; clearedAt?: number }) {
    super(body.message ?? body.error);
  }
}

export type AppleHealthQueryAction = "summary" | "trends" | "sleep" | "sleep_stages" | "workouts"
  | "workout_detail" | "timeseries" | "metric_coverage" | "cardio_events" | "activity_summaries";
export interface AppleHealthQueryOptions {
  date?: string; days?: number; metric?: string; activityType?: string; limit?: number;
  includeSegments?: boolean; workoutId?: string; sourceDeviceId?: string; maxPoints?: number;
}
export interface AppleHealthCoverage {
  totalDays: number; syncedDevices: number; earliestDate?: string; latestDate?: string; lastSyncedAt?: number;
}
type Categories = readonly AppleHealthAllCategory[];
type Row = Record<string, SQLOutputValue>;
type AllRows = (sql: string, ...params: SQLInputValue[]) => Row[];
const placeholders = (count: number) => Array<string>(count).fill("?").join(",");
const isKey = <T extends string>(keys: readonly T[], key: string): key is T => keys.some(k => key === k);
const formatters = new Map<string, Intl.DateTimeFormat>();

export function healthClock(ms: number, timezone: string): { date: string; hour: number } {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 253_402_300_799_999) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  let formatter = formatters.get(timezone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("sv-SE", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
      });
    } catch (err) {
      if (!(err instanceof RangeError) || timezone === "UTC") throw err;
      return healthClock(ms, "UTC");
    }
    if (formatters.size >= 128) formatters.clear();
    formatters.set(timezone, formatter);
  }
  const [date, hour] = formatter.format(ms).split(" ");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  return { date, hour: Number(hour) };
}

export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function workoutType(name: string): string {
  return name.replace(/^HKWorkoutActivityType/i, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

const STAGES = ["asleep_deep", "asleep_rem", "asleep_core", "awake", "asleep_unspecified"] as const;

export function* readSleepNight(db: DatabaseSync, date: string) {
  // SQLite merges the indexed start/end scans. Only the six active stage counts are needed in memory.
  const events = db.prepare(`SELECT start_ms at_ms,stage,1 change FROM health_sleep_segments WHERE local_wake_date=? UNION ALL
    SELECT end_ms,stage,-1 FROM health_sleep_segments WHERE local_wake_date=? ORDER BY 1`).iterate(date, date);
  const durations = { in_bed: 0, asleep_deep: 0, asleep_rem: 0, asleep_core: 0, awake: 0, asleep_unspecified: 0 };
  const active = { ...durations };
  let previous: number | undefined, start: number | null = null, end: number | null = null, steps = 0;
  for (const event of events) {
    const at = Number(event.at_ms);
    previous ??= at;
    const delta = (at - previous) / 1000;
    if (delta > 0) {
      if (active.in_bed) durations.in_bed += delta;
      const winner = STAGES.find(stage => active[stage] > 0);
      if (winner) {
        durations[winner] += delta;
        if (winner !== "awake") { start ??= previous; end = at; }
      }
    }
    active[event.stage as AppleHealthSleepStage] += Number(event.change);
    previous = at;
    if (++steps % 2048 === 0) yield;
  }
  if (!steps) return undefined;
  const { in_bed: inBed, asleep_deep: deep, asleep_rem: rem, asleep_core: core, asleep_unspecified: unspecified, awake } = durations;
  const asleep = core + deep + rem + unspecified;
  const efficiency = inBed ? Math.min(100, Math.round(1000 * asleep / inBed) / 10) : null;
  const zone = db.prepare(`SELECT timezone FROM health_sleep_segments WHERE local_wake_date=? ORDER BY
    (stage LIKE 'asleep_%') DESC, CASE WHEN stage LIKE 'asleep_%' THEN end_ms-start_ms END DESC, end_ms DESC, hk_uuid LIMIT 1`).get(date);
  return { start, end, inBed, asleep, core, deep, rem, unspecified, awake, efficiency,
    timezone: zone?.timezone == null ? null : String(zone.timezone) };
}

export function timeseriesDefinition(metric: AppleHealthTimeseriesMetric): { category: AppleHealthAllCategory; unit: string } {
  if (metric === "hr_5m") return { category: "heart", unit: "bpm" };
  if (isKey(APPLE_HEALTH_CARDIO_EVENT_METRICS, metric)) return { category: "heart", unit: metric === "ecg_summary" ? "summary" : "event" };
  return APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
}

export function coverageFor(db: DatabaseSync | undefined, categories: Categories): AppleHealthCoverage {
  if (!db || !categories.length) return { totalDays: 0, syncedDevices: 0 };
  const row = db.prepare(`SELECT MIN(d.local_date) earliestDate, MAX(d.local_date) latestDate,
    COUNT(DISTINCT d.local_date) totalDays, COUNT(DISTINCT d.source_device_id) syncedDevices, MAX(s.last_synced_at) lastSyncedAt
    FROM health_dates d JOIN health_sources s USING(source_device_id) WHERE d.category IN (${placeholders(categories.length)})`).get(...categories)!;
  return { totalDays: Number(row.totalDays), syncedDevices: Number(row.syncedDevices),
    earliestDate: row.earliestDate == null ? undefined : String(row.earliestDate),
    latestDate: row.latestDate == null ? undefined : String(row.latestDate),
    lastSyncedAt: row.lastSyncedAt == null ? undefined : Number(row.lastSyncedAt) };
}

export function statusFor(db: DatabaseSync | undefined, config: AppleHealthOwnerConfig,
  state: { clearEpoch: number; clearedAt: number }): AppleHealthOwnerStatus {
  const { earliestDate, latestDate, totalDays } = coverageFor(db, APPLE_HEALTH_ALL_CATEGORIES);
  const rows = db?.prepare(`SELECT s.*, COALESCE(d.days,0) days FROM health_sources s LEFT JOIN
    (SELECT source_device_id, COUNT(DISTINCT local_date) days FROM health_dates GROUP BY source_device_id) d USING(source_device_id)
    ORDER BY last_synced_at DESC, source_device_id`).all() ?? [];
  const sources = rows.map(row => ({
    sourceDeviceId: String(row.source_device_id), deviceName: String(row.device_name), sourceKind: row.source_kind as AppleHealthSourceKind,
    platformVersion: row.platform_version == null ? undefined : String(row.platform_version),
    timezone: row.timezone == null ? undefined : String(row.timezone),
    enabledCategories: (JSON.parse(String(row.enabled_categories)) as string[]).filter(c => isKey(APPLE_HEALTH_CATEGORIES, c)),
    lastSyncedAt: Number(row.last_synced_at), sampleDays: Number(row.days),
  }));
  // The owner status is a frozen v1 contract, even when handed an extended ingest policy.
  const { enabled, aiAccessEnabled, retentionDays, allowedCategories } = config;
  return { config: { enabled, aiAccessEnabled, retentionDays, allowedCategories }, clearEpoch: state.clearEpoch, clearedAt: state.clearedAt,
    earliestDate, latestDate, totalDays,
    totalWorkouts: Number(db?.prepare("SELECT COUNT(*) n FROM health_workouts").get()?.n ?? 0),
    totalSleepNights: Number(db?.prepare("SELECT COUNT(*) n FROM health_sleep_nights").get()?.n ?? 0),
    lastSyncedAt: sources[0]?.lastSyncedAt, sources };
}

function queryWindow(action: AppleHealthQueryAction, options: AppleHealthQueryOptions, latestDate?: string) {
  const hot = action === "timeseries" || action === "cardio_events" || action === "metric_coverage";
  const { days = hot ? APPLE_HEALTH_HOT_TIMESERIES_DAYS : action === "workouts" ? 30 : action === "trends" ? 14 : 7, limit = 20 } = options;
  const date = options.date ?? (hot ? undefined : latestDate) ?? new Date(Date.now()).toISOString().slice(0, 10);
  const time = Date.parse(date + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date
      || !Number.isInteger(days) || days < 1 || days > (action === "summary" || action === "sleep" ? 90 : 365)
      || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(options.maxPoints ?? 360)) {
    throw new AppleHealthStoreError(400, { error: "invalid_health_window" });
  }
  const maxPoints = Math.max(action === "timeseries" ? 10 : 1, Math.min(2000, Math.trunc(options.maxPoints ?? 360)));
  return { from: shiftDate(date, 1 - days), to: date, limit, maxPoints };
}

const deviceRank = (kind: string) => `CASE ${kind} WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3 WHEN 'ios' THEN 3
  WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 WHEN 'ipados' THEN 1 ELSE 0 END DESC`;
const DAILY_FIELDS = `local_date localDate, metric, category, unit, sum_value sum, avg_value avg, min_value min,
  max_value max, latest_value latest, sample_count sampleCount`;
const SLEEP_FIELDS = `local_wake_date localWakeDate, sleep_start_ms sleepStartMs, sleep_end_ms sleepEndMs,
  time_in_bed_sec timeInBedSec, total_asleep_sec totalAsleepSec, core_sec coreSec, deep_sec deepSec, rem_sec remSec,
  unspecified_asleep_sec unspecifiedAsleepSec, awake_sec awakeSec, efficiency_pct efficiencyPct`;
const SLEEP_EXT = `, primary_timezone primaryTimezone, avg_hr_bpm avgHrBpm, min_hr_bpm minHrBpm,
  avg_resp_rate avgRespRate, avg_spo2_pct avgSpo2Pct, wrist_temp_c wristTempC`;
const WORKOUT_FIELDS = `hk_uuid hkUuid, local_date localDate, activity_type activityType, start_ms startMs, end_ms endMs,
  duration_sec durationSec, active_energy_kcal activeEnergyKcal, distance_m distanceM, avg_hr_bpm avgHrBpm,
  max_hr_bpm maxHrBpm, is_indoor isIndoor`;
const WORKOUT_EXT = `, avg_pace_sec_per_km avgPaceSecPerKm, avg_cadence_spm avgCadenceSpm, avg_power_w avgPowerW,
  avg_stride_length_m avgStrideLengthM, avg_gct_ms avgGctMs, avg_vertical_osc_cm avgVerticalOscCm,
  elevation_gain_m elevationGainM, metadata_json metadata`;
const BODY_FIELDS = "local_date localDate, metric, value, unit, measured_at_ms measuredAtMs";

function presentFields(row: Row, optional: readonly string[], jsonField?: string) {
  const output: Record<string, SQLOutputValue | Record<string, unknown>> = { ...row };
  for (const key of optional) if (output[key] == null) delete output[key];
  if (jsonField && output[jsonField] != null) output[jsonField] = JSON.parse(String(output[jsonField]));
  return output;
}

function workoutRow(row: Row) {
  return presentFields(row, ["avgPaceSecPerKm", "avgCadenceSpm", "avgPowerW", "avgStrideLengthM",
    "avgGctMs", "avgVerticalOscCm", "elevationGainM", "metadata"], "metadata");
}

function dailyRows(all: AllRows, categories: Categories, from: string, to: string, metric?: string) {
  if (!categories.length) return [];
  return all(`SELECT ${DAILY_FIELDS} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY local_date, metric ORDER BY
    ${deviceRank("priority_kind")}, COALESCE(sample_count,0) DESC, COALESCE(sum_value,avg_value,latest_value,0) DESC,
    updated_at DESC, source_device_id) r FROM health_daily_metrics WHERE local_date BETWEEN ? AND ?
    AND category IN (${placeholders(categories.length)}) ${metric ? "AND metric=?" : ""}) WHERE r=1 ORDER BY local_date DESC, metric`,
    from, to, ...categories, ...(metric ? [metric] : []));
}

function activitySummaries(all: AllRows, from: string, to: string, sourceId?: string) {
  const value = (n: SQLOutputValue | undefined) => n == null ? null : Number(n);
  return all(`SELECT local_date localDate, source_device_id sourceDeviceId, move_mode moveMode, active_energy_kcal activeEnergyKcal,
    active_energy_goal activeEnergyGoal, move_time_min moveTimeMin, move_time_goal moveTimeGoal, exercise_min exerciseMin,
    exercise_goal exerciseGoal, stand_hours standHours, stand_goal standGoal, is_paused isPaused, computed_at computedAt
    FROM (SELECT a.*, ROW_NUMBER() OVER (PARTITION BY local_date ORDER BY ${deviceRank("s.source_kind")}, computed_at DESC,
      a.source_device_id) r FROM health_activity_summaries a JOIN health_sources s USING(source_device_id)
      WHERE local_date BETWEEN ? AND ? ${sourceId === undefined ? "" : "AND a.source_device_id=?"})
    WHERE r=1 ORDER BY local_date DESC`, from, to, ...(sourceId === undefined ? [] : [sourceId]))
    .map(row => ({
      localDate: String(row.localDate), sourceDeviceId: String(row.sourceDeviceId), moveMode: row.moveMode as AppleHealthActivitySummaryInput["moveMode"],
      activeEnergyKcal: value(row.activeEnergyKcal), activeEnergyGoal: value(row.activeEnergyGoal),
      moveTimeMin: value(row.moveTimeMin), moveTimeGoal: value(row.moveTimeGoal), exerciseMin: value(row.exerciseMin),
      exerciseGoal: value(row.exerciseGoal), standHours: value(row.standHours), standGoal: value(row.standGoal),
      computedAt: Number(row.computedAt), isPaused: Boolean(row.isPaused),
    }));
}

function trendRows(all: AllRows, categories: Categories, metric: string, from: string, to: string) {
  let unit: string;
  let rows: Row[];
  if (metric === "sleep_hours") {
    unit = "h";
    rows = categories.includes("sleep") ? all(`SELECT local_wake_date localDate, total_asleep_sec / 3600.0 value
      FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC`, from, to) : [];
  } else if (isKey(APPLE_HEALTH_BODY_METRICS_V2, metric)) {
    unit = APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[metric].unit;
    rows = categories.includes("body") ? all(`SELECT local_date localDate, value FROM (SELECT *, ROW_NUMBER() OVER
      (PARTITION BY local_date ORDER BY measured_at_ms DESC, hk_uuid) rank FROM health_body_samples WHERE metric=? AND local_date BETWEEN ? AND ?)
      WHERE rank=1 ORDER BY local_date DESC`, metric, from, to) : [];
  } else if (isKey(APPLE_HEALTH_DAILY_METRIC_KEYS_V2, metric)) {
    const definition = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
    unit = definition.unit;
    rows = categories.includes(definition.category) ? dailyRows(all, categories, from, to, metric).flatMap(row => {
      const value = row.sum ?? row.avg ?? row.latest;
      return value == null ? [] : [{ localDate: row.localDate!, value }];
    }) : [];
  } else throw new AppleHealthStoreError(400, { error: "invalid_health_metric" });
  const series = rows.reverse().map(row => ({ localDate: String(row.localDate), value: Number(row.value) }));
  const values = series.map(row => row.value);
  const statistics = values.length ? { avg: values.reduce((a, b) => a + b, 0) / values.length,
    min: Math.min(...values), max: Math.max(...values), delta: values.at(-1)! - values[0]! } : null;
  return { metric, unit, series, statistics };
}

// A discrete sample is shared by all devices that claimed its UUID, including after an ownership handoff.
const timeseriesOwner = (source: string) => `(t.source_device_id=${source} OR EXISTS (SELECT 1 FROM health_sample_sources o
  WHERE o.domain='timeseries' AND o.hk_uuid=t.hk_uuid AND o.source_device_id=${source}))`;

export function sourceSampleDates(db: DatabaseSync, id: string) {
  const dates = db.prepare(`SELECT local_date,category FROM health_dates WHERE source_device_id=?
    UNION SELECT local_date,'timeseries' FROM health_timeseries_samples t WHERE ${timeseriesOwner("?")}`).all(id, id, id);
  const hotSleepDates = db.prepare(`SELECT DISTINCT s.local_wake_date FROM health_sleep_segments s LEFT JOIN health_sample_sources o
    ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid WHERE s.source_device_id=? OR o.source_device_id=? ORDER BY s.local_wake_date`)
    .all(id, id).map(row => String(row.local_wake_date));
  const datesFor = (category: string) => dates.filter(row => row.category === category).map(row => String(row.local_date));
  return { affectedDates: [...new Set([...dates.map(row => String(row.local_date)), ...hotSleepDates])].sort(),
    affectedSleepDates: [...new Set([...datesFor("sleep"), ...hotSleepDates])].sort(), workoutDates: datesFor("workouts").sort(),
    bodyUpdated: dates.some(row => row.category === "body"), hotSleepDates };
}

function timeseriesRows(all: AllRows, metric: AppleHealthTimeseriesMetric, from: string, to: string, maxPoints: number, sourceId?: string) {
  // SQLite ranks sources before reducing the curve. Only bounded output crosses into JS, even for a long raw stream.
  const rows = all(`WITH ranked AS (
    SELECT t.*, ROW_NUMBER() OVER (PARTITION BY local_date, bucket_start_ms, resolution_sec, hk_uuid
      ORDER BY ${deviceRank("s.source_kind")}, sample_count DESC, computed_at DESC, t.source_device_id) AS rank
    FROM health_timeseries_samples t JOIN health_sources s USING(source_device_id) WHERE t.metric=? AND local_date BETWEEN ? AND ?
      ${sourceId === undefined ? "" : "AND " + timeseriesOwner("?")}
  ), bins AS (SELECT *, NTILE(?) OVER (ORDER BY bucket_start_ms, resolution_sec, hk_uuid, local_date) AS bin FROM ranked WHERE rank=1),
  ranges AS (SELECT *, FIRST_VALUE(local_date) OVER (PARTITION BY bin ORDER BY bucket_start_ms, resolution_sec, hk_uuid, local_date) start_date,
    TOTAL(CASE WHEN val_avg IS NOT NULL THEN sample_count END) OVER (PARTITION BY bin) avg_weight FROM bins)
  SELECT MIN(start_date) localDate, MIN(bucket_start_ms) bucketStartMs,
    CASE WHEN COUNT(*)=1 THEN MIN(resolution_sec) ELSE (MAX(bucket_start_ms+resolution_sec*1000)-MIN(bucket_start_ms))/1000.0 END resolutionSec,
    CASE WHEN COUNT(*)=1 THEN MIN(hk_uuid) END hkUuid, CASE WHEN COUNT(*)=1 THEN MIN(meta_json) END meta,
    CASE WHEN MIN(timezone)=MAX(timezone) THEN MIN(timezone) END timezone, MAX(computed_at) computedAt,
    CASE WHEN MIN(source_device_id)=MAX(source_device_id) THEN MIN(source_device_id) END sourceDeviceId,
    TOTAL(sample_count) sampleCount, CASE WHEN COUNT(*)=1 THEN MIN(val_avg)
      ELSE SUM(val_avg*(sample_count/NULLIF(avg_weight,0))) END valAvg,
    CASE WHEN COUNT(*)=1 THEN MIN(val_min) ELSE MIN(COALESCE(val_min,val_avg)) END valMin,
    CASE WHEN COUNT(*)=1 THEN MAX(val_max) ELSE MAX(COALESCE(val_max,val_avg)) END valMax,
    SUM(COUNT(*)) OVER () originalCount FROM ranges GROUP BY bin ORDER BY bin`,
    metric, from, to, ...(sourceId === undefined ? [] : [sourceId, sourceId]), maxPoints);
  const originalCount = Number(rows[0]?.originalCount ?? 0);
  const points = rows.map(({ originalCount: _, ...row }) => presentFields(
    sourceId === undefined ? row : { ...row, sourceDeviceId: sourceId }, ["hkUuid", "meta", "timezone", "sourceDeviceId"], "meta"));
  return { points, originalCount, downsampled: originalCount > points.length };
}

function cardioEvents(all: AllRows, metrics: readonly string[], from: string, to: string, limit: number, sourceId?: string) {
  return all(`SELECT hk_uuid hkUuid, metric, local_date localDate, bucket_start_ms bucketStartMs, timezone, source_device_id sourceDeviceId,
    sample_count sampleCount, unit, val_avg valAvg, val_min valMin, val_max valMax, computed_at computedAt, meta_json meta
    FROM health_timeseries_samples t WHERE metric IN (${placeholders(metrics.length)}) AND resolution_sec=0
    AND local_date BETWEEN ? AND ? ${sourceId === undefined ? "" : "AND " + timeseriesOwner("?")}
    ORDER BY bucket_start_ms DESC, hk_uuid LIMIT ?`, ...metrics, from, to, ...(sourceId === undefined ? [] : [sourceId, sourceId]), limit)
    .map(row => presentFields(sourceId === undefined ? row : { ...row, sourceDeviceId: sourceId }, ["valAvg", "valMin", "valMax", "meta"], "meta"));
}

function workoutHeartRate(rows: Row[], duration: number, maxPoints: number) {
  const curve = rows.map(row => ({ offsetSec: Number(row.offset_sec), hrBpm: Number(row.hr_bpm) }));
  // Missing readings can leave holes in the sampling grid. Their offset differences still share the base step.
  let step = 0, total = 0, min = Infinity, max = -Infinity;
  for (const [i, point] of curve.entries()) {
    total += point.hrBpm;
    min = Math.min(min, point.hrBpm);
    max = Math.max(max, point.hrBpm);
    if (i > 0) {
      let gap = point.offsetSec - curve[i - 1]!.offsetSec;
      while (gap) [step, gap] = [gap, step % gap];
    }
  }
  const pointCount = curve.length;
  const stepSec = step >= 10 && step <= 300 ? step : Math.max(10, Math.min(300, Math.ceil(duration / 360)));
  const hrSummary = { min: pointCount ? min : null, avg: pointCount ? total / pointCount : null,
    max: pointCount ? max : null, pointCount, stepSec: pointCount ? stepSec : null };
  if (pointCount <= maxPoints) return { hrSeries: curve, hrSummary };
  const hrSeries = Array.from({ length: maxPoints }, (_, i) => {
    const group = curve.slice(Math.floor(i * pointCount / maxPoints), Math.floor((i + 1) * pointCount / maxPoints));
    return { offsetSec: group[0]!.offsetSec, hrBpm: group.reduce((sum, point) => sum + point.hrBpm, 0) / group.length };
  });
  return { hrSeries, hrSummary };
}

const domainCategories = new Map<string, AppleHealthAllCategory>([
  ["sleep_nights", "sleep"], ["sleep_segments", "sleep"], ["workouts", "workouts"],
  ["workout_hr", "workouts"], ["activity_summary", "activity"],
]);

function metricCategory(metric: string): AppleHealthAllCategory | undefined {
  if (isKey(APPLE_HEALTH_DAILY_METRIC_KEYS_V2, metric)) return APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric].category;
  if (isKey(APPLE_HEALTH_BODY_METRICS_V2, metric)) return "body";
  if (isKey(APPLE_HEALTH_TIMESERIES_METRICS, metric)) return timeseriesDefinition(metric).category;
  return domainCategories.get(metric);
}

function observedCoverage(all: AllRows, v2: boolean, categories: Categories, to: string, sourceId?: string) {
  const selects: string[] = [];
  const params: SQLInputValue[] = sourceId === undefined ? [] : [sourceId];
  const from = shiftDate(to, 1 - APPLE_HEALTH_HOT_TIMESERIES_DAYS);
  function observe(table: string, metric: string, day: string, category?: AppleHealthAllCategory,
    owner = "t.source_device_id=device.id", filter?: { sql: string; values: readonly string[] }) {
    if ((category && !categories.includes(category)) || filter?.values.length === 0) return;
    const scope = sourceId === undefined ? "" : " CROSS JOIN device";
    let sql = `SELECT ${metric} metric, ${day} day FROM ${table} t${scope} WHERE ${day} BETWEEN ? AND ?`;
    params.push(from, to);
    if (filter) {
      sql += ` AND ${filter.sql} IN (${placeholders(filter.values.length)})`;
      params.push(...filter.values);
    }
    if (sourceId !== undefined) sql += " AND " + owner;
    selects.push(sql);
  }
  const ownerOf = (domain: string, uuid = "t.hk_uuid") => `EXISTS (SELECT 1 FROM health_sample_sources o
    WHERE o.domain='${domain}' AND o.hk_uuid=${uuid} AND o.source_device_id=device.id)`;
  observe("health_daily_metrics", "metric", "local_date", undefined, undefined, { sql: "category", values: categories });
  observe("health_body_samples", "metric", "local_date", "body", ownerOf("body"));
  observe("health_workouts", "'workouts'", "local_date", "workouts", ownerOf("workouts"));
  observe("health_sleep_segments", "'sleep_segments'", "local_wake_date", "sleep", ownerOf("sleep"));
  const nightOwner = v2 ? `EXISTS (SELECT 1 FROM health_sleep_night_sources n
    WHERE n.local_wake_date=t.local_wake_date AND n.source_device_id=device.id)` :
    `EXISTS (SELECT 1 FROM health_dates d WHERE d.category='sleep' AND d.local_date=t.local_wake_date AND d.source_device_id=device.id)`;
  observe("health_sleep_nights", "'sleep_nights'", "local_wake_date", "sleep", nightOwner);
  if (v2) {
    observe("health_activity_summaries", "'activity_summary'", "local_date", "activity");
    observe("health_workout_hr_samples", "'workout_hr'", "local_date", "workouts", ownerOf("workouts", "t.workout_hk_uuid"));
    const metrics = APPLE_HEALTH_TIMESERIES_METRICS.filter(metric => categories.includes(timeseriesDefinition(metric).category));
    observe("health_timeseries_samples", "metric", "local_date", undefined, timeseriesOwner("device.id"), { sql: "metric", values: metrics });
  }
  const device = sourceId === undefined ? "" : "WITH device(id) AS (VALUES (?))";
  return selects.length ? all(`${device} SELECT metric, COUNT(*) observed30dCount, COUNT(DISTINCT day) observed30dDays,
    MAX(day) lastSampleDate FROM (${selects.join(" UNION ALL ")}) GROUP BY metric ORDER BY metric`, ...params) : [];
}

function metricCoverage(all: AllRows, v2: boolean, categories: Categories, to: string, sourceId?: string) {
  type Metric = AppleHealthMetricCoverageItem & { observed30dCount: number; observed30dDays: number };
  const metrics = new Map<string, Metric>();
  if (!categories.length) return { sources: [], metrics: [] };
  const observed = observedCoverage(all, v2, categories, to, sourceId);
  const sourceRows = all(`SELECT source_device_id sourceDeviceId, device_name deviceName, source_kind sourceKind,
    platform_version platformVersion, timezone, enabled_categories enabled, last_synced_at lastSyncedAt
    ${v2 ? ", device_model deviceModel, metric_coverage_json reported, collector_version collectorVersion" : ""}
    FROM health_sources ${sourceId === undefined ? "" : "WHERE source_device_id=?"}
    ORDER BY ${deviceRank("source_kind")}, last_synced_at DESC, source_device_id`, ...(sourceId === undefined ? [] : [sourceId]));
  const sources = sourceRows.flatMap(({ enabled, reported, ...row }) => {
    const enabledCategories = (JSON.parse(String(enabled)) as AppleHealthAllCategory[]).filter(c => categories.includes(c));
    const items = reported == null ? [] : AppleHealthMetricCoverageItemSchema.array().parse(JSON.parse(String(reported)));
    const metricCoverage = items.filter(item => categories.includes(item.category) && (metricCategory(item.metric) ?? item.category) === item.category);
    for (const item of metricCoverage) {
      if (!metrics.has(item.metric)) metrics.set(item.metric, { ...item, observed30dCount: 0, observed30dDays: 0 });
    }
    if (!enabledCategories.length && !metricCoverage.length) {
      // Older collectors can send data without advertising any enabled categories or per-metric status.
      if (!observed.length || (sourceId === undefined && !observedCoverage(all, v2, categories, to, String(row.sourceDeviceId)).length)) return [];
    }
    return [{ sourceDeviceId: String(row.sourceDeviceId), deviceName: String(row.deviceName), sourceKind: row.sourceKind as AppleHealthSourceKind,
      platformVersion: row.platformVersion == null ? undefined : String(row.platformVersion),
      timezone: row.timezone == null ? undefined : String(row.timezone), lastSyncedAt: Number(row.lastSyncedAt),
      ...(v2 ? { deviceModel: row.deviceModel == null ? undefined : String(row.deviceModel), collectorVersion: Number(row.collectorVersion) } : {}),
      enabledCategories, metricCoverage }];
  });
  for (const row of observed) {
    const metric = String(row.metric), category = metricCategory(metric);
    if (!category || !categories.includes(category)) continue;
    const observed30dCount = Number(row.observed30dCount), observed30dDays = Number(row.observed30dDays);
    const observedDate = String(row.lastSampleDate);
    const reported = metrics.get(metric);
    const lastSampleDate = reported?.lastSampleDate && reported.lastSampleDate > observedDate ? reported.lastSampleDate : observedDate;
    metrics.set(metric, { metric, category, status: "ok", recent30dDays: observed30dDays, ...reported, lastSampleDate,
      observed30dDays, observed30dCount });
  }
  return { sources, metrics: [...metrics.values()].sort((a, b) => a.metric.localeCompare(b.metric)) };
}

export function executeHealthQuery(db: DatabaseSync | undefined, schemaVersion: number, action: AppleHealthQueryAction,
  options: AppleHealthQueryOptions = {}, categories: Categories = APPLE_HEALTH_ALL_CATEGORIES) {
  const coverage = coverageFor(db, categories);
  const { from, to, limit, maxPoints } = queryWindow(action, options, coverage.latestDate);
  const all: AllRows = (sql, ...params) => db?.prepare(sql).all(...params) ?? [];
  const v2 = schemaVersion === APPLE_HEALTH_SCHEMA_VERSION_V2;
  const sleepNights = () => categories.includes("sleep") ? all(`SELECT ${SLEEP_FIELDS}${v2 ? SLEEP_EXT : ""}
    FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC`, from, to)
    .map(row => presentFields(row, ["primaryTimezone", "avgHrBpm", "minHrBpm", "avgRespRate", "avgSpo2Pct", "wristTempC"])) : [];
  const segments = () => categories.includes("sleep") ? all(`SELECT hk_uuid hkUuid, local_wake_date localWakeDate,
    start_ms startMs, end_ms endMs, stage, timezone, source_device_id sourceDeviceId FROM health_sleep_segments
    WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC, start_ms ASC, hk_uuid LIMIT ?`,
    from, to, Math.min(options.limit ?? maxPoints, maxPoints)) : [];
  const workouts = () => categories.includes("workouts") ? all(`SELECT ${WORKOUT_FIELDS}${v2 ? WORKOUT_EXT : ""}
    FROM health_workouts WHERE local_date BETWEEN ? AND ? ${options.activityType ? "AND activity_type=?" : ""}
    ORDER BY start_ms DESC, hk_uuid LIMIT ?`, from, to, ...(options.activityType ? [workoutType(options.activityType)] : []), limit).map(workoutRow) : [];
  const summaries = () => v2 && categories.includes("activity") ? activitySummaries(all, from, to, options.sourceDeviceId) : [];

  switch (action) {
    case "summary": return { coverage, dailyMetrics: dailyRows(all, categories, from, to), sleepNights: sleepNights(), workouts: workouts(),
      bodySamples: categories.includes("body") ? all(`SELECT ${BODY_FIELDS} FROM health_body_samples
        WHERE local_date BETWEEN ? AND ? ORDER BY measured_at_ms DESC, hk_uuid LIMIT ?`, from, to, limit) : [],
      ...(v2 ? { activitySummaries: summaries() } : {}) };
    case "trends": return { coverage, ...trendRows(all, categories, options.metric ?? "steps", from, to) };
    case "sleep": return { coverage, sleepNights: sleepNights(), ...(options.includeSegments === true ? { sleepSegments: segments() } : {}) };
    case "sleep_stages": return { coverage, from, to, hotRetentionDays: APPLE_HEALTH_HOT_TIMESERIES_DAYS,
      sleepNights: sleepNights(), segments: segments() };
    case "workouts": return { coverage, workouts: workouts() };
    case "workout_detail": {
      const id = options.workoutId;
      if (!id?.trim()) throw new AppleHealthStoreError(400, { error: "invalid_health_query" });
      const row = categories.includes("workouts") ? all(`SELECT ${WORKOUT_FIELDS}${v2 ? WORKOUT_EXT : ""}
        FROM health_workouts WHERE hk_uuid=?`, id)[0] : undefined;
      const hrRows = row && v2 ? all("SELECT offset_sec, hr_bpm FROM health_workout_hr_samples WHERE workout_hk_uuid=? ORDER BY offset_sec", id) : [];
      const trainingSessions = row && v2 ? all(`SELECT s.id, s.canonical_session_id canonicalSessionId, s.local_date localDate,
        s.title, s.category, s.source, s.duration_sec durationSec, s.total_volume_kg totalVolumeKg, s.total_hard_sets totalHardSets
        FROM health_training_sessions s WHERE s.fused_workout_hk_uuid=? OR EXISTS (SELECT 1 FROM health_training_workout_links l
          WHERE l.session_id=s.id AND l.workout_hk_uuid=?) ORDER BY s.start_ms, s.id`, id, id) : [];
      return { coverage, workout: row ? workoutRow(row) : null, ...workoutHeartRate(hrRows, Number(row?.durationSec ?? 0), maxPoints), trainingSessions };
    }
    case "timeseries": {
      const metric = options.metric ?? "hr_5m";
      if (!isKey(APPLE_HEALTH_TIMESERIES_METRICS, metric)) throw new AppleHealthStoreError(400, { error: "invalid_health_metric" });
      const { unit, category } = timeseriesDefinition(metric);
      const result = v2 && categories.includes(category) ? timeseriesRows(all, metric, from, to, maxPoints, options.sourceDeviceId)
        : { points: [], originalCount: 0, downsampled: false };
      return { coverage, metric, unit, from, to, ...result };
    }
    case "cardio_events": {
      const metric = options.metric;
      if (metric !== undefined && !isKey(APPLE_HEALTH_CARDIO_EVENT_METRICS, metric)) throw new AppleHealthStoreError(400, { error: "invalid_health_metric" });
      return { coverage, from, to, events: v2 && categories.includes("heart")
        ? cardioEvents(all, metric ? [metric] : APPLE_HEALTH_CARDIO_EVENT_METRICS, from, to, Math.min(limit, maxPoints), options.sourceDeviceId) : [] };
    }
    case "activity_summaries": return { coverage, from, to, summaries: summaries() };
    case "metric_coverage": return { coverage, ...metricCoverage(all, v2, categories, to, options.sourceDeviceId) };
    default: throw new AppleHealthStoreError(400, { error: "invalid_health_query" });
  }
}
