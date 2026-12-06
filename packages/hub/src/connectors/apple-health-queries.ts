import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import {
  APPLE_HEALTH_ALL_CATEGORIES, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2,
  APPLE_HEALTH_CARDIO_EVENT_METRICS, APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2,
  APPLE_HEALTH_DAILY_METRIC_KEYS_V2, APPLE_HEALTH_HOT_TIMESERIES_DAYS, APPLE_HEALTH_TIMESERIES_METRICS,
  AppleHealthMetricCoverageItemSchema, type AppleHealthActivitySummaryInput, type AppleHealthAllCategory,
  type AppleHealthMetricCoverageItem, type AppleHealthOwnerConfig, type AppleHealthOwnerStatus,
  type AppleHealthSleepStage, type AppleHealthSourceKind, type AppleHealthTimeseriesMetric,
} from "@kulo/protocol";
import { APPLE_HEALTH_SCHEMA_VERSION_V2, placeholders } from "./apple-health-schema.js";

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
const isKey = <T extends string>(keys: readonly T[], key: string): key is T => keys.some((k) => key === k);
const optStr = (v: SQLOutputValue | undefined) => (v == null ? undefined : String(v));
const formatters = new Map<string, Intl.DateTimeFormat>();

export function healthClock(ms: number, timezone: string): { date: string; hour: number } {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 253_402_300_799_999) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  let fmt = formatters.get(timezone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("sv-SE", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
      });
    } catch (err) {
      if (!(err instanceof RangeError) || timezone === "UTC") throw err;
      return healthClock(ms, "UTC");
    }
    if (formatters.size >= 128) formatters.clear();
    formatters.set(timezone, fmt);
  }
  const [date, hour] = fmt.format(ms).split(" ");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  return { date, hour: Number(hour) };
}

export const shiftDate = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export const workoutType = (name: string): string =>
  name.replace(/^HKWorkoutActivityType/i, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

const STAGES = ["asleep_deep", "asleep_rem", "asleep_core", "awake", "asleep_unspecified"] as const;

export function* readSleepNight(db: DatabaseSync, date: string) {
  const events = db.prepare(`SELECT start_ms at_ms,stage,1 change FROM health_sleep_segments WHERE local_wake_date=? UNION ALL
    SELECT end_ms,stage,-1 FROM health_sleep_segments WHERE local_wake_date=? ORDER BY 1`).iterate(date, date);
  const dur = { in_bed: 0, asleep_deep: 0, asleep_rem: 0, asleep_core: 0, awake: 0, asleep_unspecified: 0 };
  const active = { ...dur };
  let prev: number | undefined, start: number | null = null, end: number | null = null, steps = 0;
  for (const ev of events) {
    const at = Number(ev.at_ms);
    prev ??= at;
    const dt = (at - prev) / 1000;
    if (dt > 0) {
      if (active.in_bed) dur.in_bed += dt;
      const winner = STAGES.find((s) => active[s] > 0);
      if (winner) {
        dur[winner] += dt;
        if (winner !== "awake") { start ??= prev; end = at; }
      }
    }
    active[ev.stage as AppleHealthSleepStage] += Number(ev.change);
    prev = at;
    if (++steps % 2048 === 0) yield;
  }
  if (!steps) return undefined;
  const { in_bed: inBed, asleep_deep: deep, asleep_rem: rem, asleep_core: core, asleep_unspecified: unspecified, awake } = dur;
  const asleep = core + deep + rem + unspecified;
  const efficiency = inBed ? Math.min(100, Math.round(1000 * asleep / inBed) / 10) : null;
  const zone = db.prepare(`SELECT timezone FROM health_sleep_segments WHERE local_wake_date=? ORDER BY
    (stage LIKE 'asleep_%') DESC, CASE WHEN stage LIKE 'asleep_%' THEN end_ms-start_ms END DESC, end_ms DESC, hk_uuid LIMIT 1`).get(date);
  return { start, end, inBed, asleep, core, deep, rem, unspecified, awake, efficiency, timezone: zone?.timezone == null ? null : String(zone.timezone) };
}

export function timeseriesDefinition(metric: AppleHealthTimeseriesMetric): { category: AppleHealthAllCategory; unit: string } {
  if (metric === "hr_5m") return { category: "heart", unit: "bpm" };
  if (isKey(APPLE_HEALTH_CARDIO_EVENT_METRICS, metric)) return { category: "heart", unit: metric === "ecg_summary" ? "summary" : "event" };
  return APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
}

export function coverageFor(db: DatabaseSync | undefined, categories: Categories): AppleHealthCoverage {
  if (!db || !categories.length) return { totalDays: 0, syncedDevices: 0 };
  const r = db.prepare(`SELECT MIN(d.local_date) earliestDate, MAX(d.local_date) latestDate,
    COUNT(DISTINCT d.local_date) totalDays, COUNT(DISTINCT d.source_device_id) syncedDevices, MAX(s.last_synced_at) lastSyncedAt
    FROM health_dates d JOIN health_sources s USING(source_device_id) WHERE d.category IN (${placeholders(categories.length)})`).get(...categories)!;
  return {
    totalDays: Number(r.totalDays), syncedDevices: Number(r.syncedDevices),
    earliestDate: optStr(r.earliestDate), latestDate: optStr(r.latestDate),
    lastSyncedAt: r.lastSyncedAt == null ? undefined : Number(r.lastSyncedAt),
  };
}

export function statusFor(db: DatabaseSync | undefined, config: AppleHealthOwnerConfig,
  state: { clearEpoch: number; clearedAt: number }): AppleHealthOwnerStatus {
  const { earliestDate, latestDate, totalDays } = coverageFor(db, APPLE_HEALTH_ALL_CATEGORIES);
  const rows = db?.prepare(`SELECT s.*, COALESCE(d.days,0) days FROM health_sources s LEFT JOIN
    (SELECT source_device_id, COUNT(DISTINCT local_date) days FROM health_dates GROUP BY source_device_id) d USING(source_device_id)
    ORDER BY last_synced_at DESC, source_device_id`).all() ?? [];
  const sources = rows.map((r) => ({
    sourceDeviceId: String(r.source_device_id), deviceName: String(r.device_name), sourceKind: r.source_kind as AppleHealthSourceKind,
    platformVersion: optStr(r.platform_version), timezone: optStr(r.timezone),
    enabledCategories: (JSON.parse(String(r.enabled_categories)) as string[]).filter((c) => isKey(APPLE_HEALTH_CATEGORIES, c)),
    lastSyncedAt: Number(r.last_synced_at), sampleDays: Number(r.days),
  }));
  const { enabled, aiAccessEnabled, retentionDays, allowedCategories } = config;
  return {
    config: { enabled, aiAccessEnabled, retentionDays, allowedCategories }, clearEpoch: state.clearEpoch, clearedAt: state.clearedAt,
    earliestDate, latestDate, totalDays,
    totalWorkouts: Number(db?.prepare("SELECT COUNT(*) n FROM health_workouts").get()?.n ?? 0),
    totalSleepNights: Number(db?.prepare("SELECT COUNT(*) n FROM health_sleep_nights").get()?.n ?? 0),
    lastSyncedAt: sources[0]?.lastSyncedAt, sources,
  };
}

function queryWindow(action: AppleHealthQueryAction, opts: AppleHealthQueryOptions, latestDate?: string) {
  const hot = action === "timeseries" || action === "cardio_events" || action === "metric_coverage";
  const { days = hot ? APPLE_HEALTH_HOT_TIMESERIES_DAYS : action === "workouts" ? 30 : action === "trends" ? 14 : 7, limit = 20 } = opts;
  const date = opts.date ?? (hot ? undefined : latestDate) ?? new Date(Date.now()).toISOString().slice(0, 10);
  const time = Date.parse(`${date}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== date
    || !Number.isInteger(days) || days < 1 || days > (action === "summary" || action === "sleep" ? 90 : 365)
    || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(opts.maxPoints ?? 360)) {
    throw new AppleHealthStoreError(400, { error: "invalid_health_window" });
  }
  const maxPoints = Math.max(action === "timeseries" ? 10 : 1, Math.min(2000, Math.trunc(opts.maxPoints ?? 360)));
  return { from: shiftDate(date, 1 - days), to: date, limit, maxPoints };
}

const deviceRank = (k: string) =>
  `CASE ${k} WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3 WHEN 'ios' THEN 3 WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 WHEN 'ipados' THEN 1 ELSE 0 END DESC`;
const DAILY_COLS = "local_date localDate,metric,category,unit,sum_value sum,avg_value avg,min_value min,max_value max,latest_value latest,sample_count sampleCount";
const SLEEP_COLS = [
  "local_wake_date localWakeDate,sleep_start_ms sleepStartMs,sleep_end_ms sleepEndMs,time_in_bed_sec timeInBedSec",
  "total_asleep_sec totalAsleepSec,core_sec coreSec,deep_sec deepSec,rem_sec remSec",
  "unspecified_asleep_sec unspecifiedAsleepSec,awake_sec awakeSec,efficiency_pct efficiencyPct",
].join(",");
const SLEEP_EXT = ",primary_timezone primaryTimezone,avg_hr_bpm avgHrBpm,min_hr_bpm minHrBpm,avg_resp_rate avgRespRate,avg_spo2_pct avgSpo2Pct,wrist_temp_c wristTempC";
const WORKOUT_COLS = [
  "hk_uuid hkUuid,local_date localDate,activity_type activityType,start_ms startMs,end_ms endMs,duration_sec durationSec",
  "active_energy_kcal activeEnergyKcal,distance_m distanceM,avg_hr_bpm avgHrBpm,max_hr_bpm maxHrBpm,is_indoor isIndoor",
].join(",");
const WORKOUT_EXT = [
  ",avg_pace_sec_per_km avgPaceSecPerKm,avg_cadence_spm avgCadenceSpm,avg_power_w avgPowerW",
  "avg_stride_length_m avgStrideLengthM,avg_gct_ms avgGctMs,avg_vertical_osc_cm avgVerticalOscCm",
  "elevation_gain_m elevationGainM,metadata_json metadata",
].join(",");
const WORKOUT_OPT = ["avgPaceSecPerKm", "avgCadenceSpm", "avgPowerW", "avgStrideLengthM", "avgGctMs", "avgVerticalOscCm", "elevationGainM", "metadata"] as const;
const SLEEP_OPT = ["primaryTimezone", "avgHrBpm", "minHrBpm", "avgRespRate", "avgSpo2Pct", "wristTempC"] as const;

function presentFields(row: Row, optional: readonly string[], jsonField?: string) {
  const out: Record<string, SQLOutputValue | Record<string, unknown>> = { ...row };
  for (const k of optional) if (out[k] == null) delete out[k];
  if (jsonField && out[jsonField] != null) out[jsonField] = JSON.parse(String(out[jsonField]));
  return out;
}
const workoutRow = (row: Row) => presentFields(row, WORKOUT_OPT, "metadata");

function dailyRows(all: AllRows, categories: Categories, from: string, to: string, metric?: string) {
  if (!categories.length) return [];
  return all(`SELECT ${DAILY_COLS} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY local_date, metric ORDER BY
    ${deviceRank("priority_kind")}, COALESCE(sample_count,0) DESC, COALESCE(sum_value,avg_value,latest_value,0) DESC,
    updated_at DESC, source_device_id) r FROM health_daily_metrics WHERE local_date BETWEEN ? AND ?
    AND category IN (${placeholders(categories.length)}) ${metric ? "AND metric=?" : ""}) WHERE r=1 ORDER BY local_date DESC, metric`,
    from, to, ...categories, ...(metric ? [metric] : []));
}

function activitySummaries(all: AllRows, from: string, to: string, sourceId?: string) {
  const numOrNull = (v: SQLOutputValue | undefined) => (v == null ? null : Number(v));
  return all(`SELECT local_date localDate,source_device_id sourceDeviceId,move_mode moveMode,active_energy_kcal activeEnergyKcal,
    active_energy_goal activeEnergyGoal,move_time_min moveTimeMin,move_time_goal moveTimeGoal,exercise_min exerciseMin,
    exercise_goal exerciseGoal,stand_hours standHours,stand_goal standGoal,is_paused isPaused,computed_at computedAt
    FROM (SELECT a.*, ROW_NUMBER() OVER (PARTITION BY local_date ORDER BY ${deviceRank("s.source_kind")}, computed_at DESC,
      a.source_device_id) r FROM health_activity_summaries a JOIN health_sources s USING(source_device_id)
      WHERE local_date BETWEEN ? AND ? ${sourceId === undefined ? "" : "AND a.source_device_id=?"})
    WHERE r=1 ORDER BY local_date DESC`, from, to, ...(sourceId === undefined ? [] : [sourceId]))
    .map((r) => ({
      localDate: String(r.localDate), sourceDeviceId: String(r.sourceDeviceId), moveMode: r.moveMode as AppleHealthActivitySummaryInput["moveMode"],
      activeEnergyKcal: numOrNull(r.activeEnergyKcal), activeEnergyGoal: numOrNull(r.activeEnergyGoal),
      moveTimeMin: numOrNull(r.moveTimeMin), moveTimeGoal: numOrNull(r.moveTimeGoal),
      exerciseMin: numOrNull(r.exerciseMin), exerciseGoal: numOrNull(r.exerciseGoal),
      standHours: numOrNull(r.standHours), standGoal: numOrNull(r.standGoal),
      computedAt: Number(r.computedAt), isPaused: Boolean(r.isPaused),
    }));
}

function trendRows(all: AllRows, categories: Categories, metric: string, from: string, to: string) {
  let unit: string, rows: Row[];
  if (metric === "sleep_hours") {
    unit = "h";
    rows = categories.includes("sleep")
      ? all(
          `SELECT local_wake_date localDate, total_asleep_sec/3600.0 value
            FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC`,
          from, to,
        )
      : [];
  } else if (isKey(APPLE_HEALTH_BODY_METRICS_V2, metric)) {
    unit = APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[metric].unit;
    rows = categories.includes("body") ? all(`SELECT local_date localDate, value FROM (SELECT *, ROW_NUMBER() OVER
      (PARTITION BY local_date ORDER BY measured_at_ms DESC, hk_uuid) rank FROM health_body_samples WHERE metric=? AND local_date BETWEEN ? AND ?)
      WHERE rank=1 ORDER BY local_date DESC`, metric, from, to) : [];
  } else if (isKey(APPLE_HEALTH_DAILY_METRIC_KEYS_V2, metric)) {
    const def = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
    unit = def.unit;
    rows = categories.includes(def.category) ? dailyRows(all, categories, from, to, metric).flatMap((r) => {
      const value = r.sum ?? r.avg ?? r.latest;
      return value == null ? [] : [{ localDate: r.localDate!, value }];
    }) : [];
  } else throw new AppleHealthStoreError(400, { error: "invalid_health_metric" });
  const series = rows.reverse().map((r) => ({ localDate: String(r.localDate), value: Number(r.value) }));
  const vals = series.map((r) => r.value);
  const statistics = vals.length
    ? { avg: vals.reduce((a, b) => a + b, 0) / vals.length, min: Math.min(...vals), max: Math.max(...vals), delta: vals.at(-1)! - vals[0]! }
    : null;
  return { metric, unit, series, statistics };
}

const timeseriesOwner = (src: string) =>
  `(t.source_device_id=${src} OR EXISTS (SELECT 1 FROM health_sample_sources o WHERE o.domain='timeseries' AND o.hk_uuid=t.hk_uuid AND o.source_device_id=${src}))`;

export function sourceSampleDates(db: DatabaseSync, id: string) {
  const dates = db.prepare(`SELECT local_date,category FROM health_dates WHERE source_device_id=?
    UNION SELECT local_date,'timeseries' FROM health_timeseries_samples t WHERE ${timeseriesOwner("?")}`).all(id, id, id);
  const hotSleepDates = db.prepare(`SELECT DISTINCT s.local_wake_date FROM health_sleep_segments s LEFT JOIN health_sample_sources o
    ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid WHERE s.source_device_id=? OR o.source_device_id=? ORDER BY s.local_wake_date`)
    .all(id, id).map((r) => String(r.local_wake_date));
  const ofCat = (cat: string) => dates.filter((r) => r.category === cat).map((r) => String(r.local_date));
  return {
    affectedDates: [...new Set([...dates.map((r) => String(r.local_date)), ...hotSleepDates])].sort(),
    affectedSleepDates: [...new Set([...ofCat("sleep"), ...hotSleepDates])].sort(),
    workoutDates: ofCat("workouts").sort(), bodyUpdated: dates.some((r) => r.category === "body"), hotSleepDates,
  };
}

function timeseriesRows(all: AllRows, metric: AppleHealthTimeseriesMetric, from: string, to: string, maxPoints: number, sourceId?: string) {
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
    TOTAL(sample_count) sampleCount, CASE WHEN COUNT(*)=1 THEN MIN(val_avg) ELSE SUM(val_avg*(sample_count/NULLIF(avg_weight,0))) END valAvg,
    CASE WHEN COUNT(*)=1 THEN MIN(val_min) ELSE MIN(COALESCE(val_min,val_avg)) END valMin,
    CASE WHEN COUNT(*)=1 THEN MAX(val_max) ELSE MAX(COALESCE(val_max,val_avg)) END valMax,
    SUM(COUNT(*)) OVER () originalCount FROM ranges GROUP BY bin ORDER BY bin`,
    metric, from, to, ...(sourceId === undefined ? [] : [sourceId, sourceId]), maxPoints);
  const originalCount = Number(rows[0]?.originalCount ?? 0);
  const points = rows.map(({ originalCount: _, ...r }) => presentFields(
    sourceId === undefined ? r : { ...r, sourceDeviceId: sourceId }, ["hkUuid", "meta", "timezone", "sourceDeviceId"], "meta"));
  return { points, originalCount, downsampled: originalCount > points.length };
}

function cardioEvents(all: AllRows, metrics: readonly string[], from: string, to: string, limit: number, sourceId?: string) {
  return all(`SELECT hk_uuid hkUuid, metric, local_date localDate, bucket_start_ms bucketStartMs, timezone, source_device_id sourceDeviceId,
    sample_count sampleCount, unit, val_avg valAvg, val_min valMin, val_max valMax, computed_at computedAt, meta_json meta
    FROM health_timeseries_samples t WHERE metric IN (${placeholders(metrics.length)}) AND resolution_sec=0
    AND local_date BETWEEN ? AND ? ${sourceId === undefined ? "" : "AND " + timeseriesOwner("?")}
    ORDER BY bucket_start_ms DESC, hk_uuid LIMIT ?`, ...metrics, from, to, ...(sourceId === undefined ? [] : [sourceId, sourceId]), limit)
    .map((r) => presentFields(sourceId === undefined ? r : { ...r, sourceDeviceId: sourceId }, ["valAvg", "valMin", "valMax", "meta"], "meta"));
}

function workoutHeartRate(rows: Row[], duration: number, maxPoints: number) {
  const curve = rows.map((r) => ({ offsetSec: Number(r.offset_sec), hrBpm: Number(r.hr_bpm) }));
  let step = 0, total = 0, min = Infinity, max = -Infinity;
  for (const [i, pt] of curve.entries()) {
    total += pt.hrBpm; min = Math.min(min, pt.hrBpm); max = Math.max(max, pt.hrBpm);
    if (i > 0) for (let gap = pt.offsetSec - curve[i - 1]!.offsetSec; gap;) [step, gap] = [gap, step % gap];
  }
  const n = curve.length;
  const stepSec = step >= 10 && step <= 300 ? step : Math.max(10, Math.min(300, Math.ceil(duration / 360)));
  const hrSummary = { min: n ? min : null, avg: n ? total / n : null, max: n ? max : null, pointCount: n, stepSec: n ? stepSec : null };
  if (n <= maxPoints) return { hrSeries: curve, hrSummary };
  const hrSeries = Array.from({ length: maxPoints }, (_, i) => {
    const grp = curve.slice(Math.floor(i * n / maxPoints), Math.floor((i + 1) * n / maxPoints));
    return { offsetSec: grp[0]!.offsetSec, hrBpm: grp.reduce((s, p) => s + p.hrBpm, 0) / grp.length };
  });
  return { hrSeries, hrSummary };
}

const DOMAIN_CATS: Record<string, AppleHealthAllCategory> = {
  sleep_nights: "sleep", sleep_segments: "sleep", workouts: "workouts", workout_hr: "workouts", activity_summary: "activity",
};
function metricCategory(metric: string): AppleHealthAllCategory | undefined {
  if (isKey(APPLE_HEALTH_DAILY_METRIC_KEYS_V2, metric)) return APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric].category;
  if (isKey(APPLE_HEALTH_BODY_METRICS_V2, metric)) return "body";
  if (isKey(APPLE_HEALTH_TIMESERIES_METRICS, metric)) return timeseriesDefinition(metric).category;
  return DOMAIN_CATS[metric];
}

function observedCoverage(all: AllRows, v2: boolean, categories: Categories, to: string, sourceId?: string) {
  const selects: string[] = [], params: SQLInputValue[] = sourceId === undefined ? [] : [sourceId];
  const from = shiftDate(to, 1 - APPLE_HEALTH_HOT_TIMESERIES_DAYS);
  const observe = (table: string, metric: string, day: string, cat?: AppleHealthAllCategory,
    owner = "t.source_device_id=device.id", filter?: { sql: string; values: readonly string[] }) => {
    if ((cat && !categories.includes(cat)) || filter?.values.length === 0) return;
    let sql = `SELECT ${metric} metric, ${day} day FROM ${table} t${sourceId === undefined ? "" : " CROSS JOIN device"} WHERE ${day} BETWEEN ? AND ?`;
    params.push(from, to);
    if (filter) { sql += ` AND ${filter.sql} IN (${placeholders(filter.values.length)})`; params.push(...filter.values); }
    if (sourceId !== undefined) sql += ` AND ${owner}`;
    selects.push(sql);
  };
  const ownerOf = (domain: string, uuid = "t.hk_uuid") =>
    `EXISTS (SELECT 1 FROM health_sample_sources o WHERE o.domain='${domain}' AND o.hk_uuid=${uuid} AND o.source_device_id=device.id)`;
  observe("health_daily_metrics", "metric", "local_date", undefined, undefined, { sql: "category", values: categories });
  observe("health_body_samples", "metric", "local_date", "body", ownerOf("body"));
  observe("health_workouts", "'workouts'", "local_date", "workouts", ownerOf("workouts"));
  observe("health_sleep_segments", "'sleep_segments'", "local_wake_date", "sleep", ownerOf("sleep"));
  observe("health_sleep_nights", "'sleep_nights'", "local_wake_date", "sleep", v2
    ? "EXISTS (SELECT 1 FROM health_sleep_night_sources n WHERE n.local_wake_date=t.local_wake_date AND n.source_device_id=device.id)"
    : "EXISTS (SELECT 1 FROM health_dates d WHERE d.category='sleep' AND d.local_date=t.local_wake_date AND d.source_device_id=device.id)");
  if (v2) {
    observe("health_activity_summaries", "'activity_summary'", "local_date", "activity");
    observe("health_workout_hr_samples", "'workout_hr'", "local_date", "workouts", ownerOf("workouts", "t.workout_hk_uuid"));
    observe("health_timeseries_samples", "metric", "local_date", undefined, timeseriesOwner("device.id"), {
      sql: "metric", values: APPLE_HEALTH_TIMESERIES_METRICS.filter((m) => categories.includes(timeseriesDefinition(m).category)),
    });
  }
  const cte = sourceId === undefined ? "" : "WITH device(id) AS (VALUES (?))";
  return selects.length ? all(`${cte} SELECT metric, COUNT(*) observed30dCount, COUNT(DISTINCT day) observed30dDays,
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
  const sources = sourceRows.flatMap(({ enabled, reported, ...r }) => {
    const enabledCategories = (JSON.parse(String(enabled)) as AppleHealthAllCategory[]).filter((c) => categories.includes(c));
    const items = reported == null ? [] : AppleHealthMetricCoverageItemSchema.array().parse(JSON.parse(String(reported)));
    const cov = items.filter((i) => categories.includes(i.category) && (metricCategory(i.metric) ?? i.category) === i.category);
    for (const i of cov) if (!metrics.has(i.metric)) metrics.set(i.metric, { ...i, observed30dCount: 0, observed30dDays: 0 });
    if (!enabledCategories.length && !cov.length
      && (!observed.length || (sourceId === undefined && !observedCoverage(all, v2, categories, to, String(r.sourceDeviceId)).length))) return [];
    return [{
      sourceDeviceId: String(r.sourceDeviceId), deviceName: String(r.deviceName), sourceKind: r.sourceKind as AppleHealthSourceKind,
      platformVersion: optStr(r.platformVersion), timezone: optStr(r.timezone), lastSyncedAt: Number(r.lastSyncedAt),
      ...(v2 ? { deviceModel: optStr(r.deviceModel), collectorVersion: Number(r.collectorVersion) } : {}),
      enabledCategories, metricCoverage: cov,
    }];
  });
  for (const r of observed) {
    const metric = String(r.metric), category = metricCategory(metric);
    if (!category || !categories.includes(category)) continue;
    const observed30dCount = Number(r.observed30dCount), observed30dDays = Number(r.observed30dDays), obsDate = String(r.lastSampleDate);
    const rep = metrics.get(metric);
    const lastSampleDate = rep?.lastSampleDate && rep.lastSampleDate > obsDate ? rep.lastSampleDate : obsDate;
    metrics.set(metric, { metric, category, status: "ok", recent30dDays: observed30dDays, ...rep, lastSampleDate, observed30dDays, observed30dCount });
  }
  return { sources, metrics: [...metrics.values()].sort((a, b) => a.metric.localeCompare(b.metric)) };
}

export function executeHealthQuery(db: DatabaseSync | undefined, schemaVersion: number, action: AppleHealthQueryAction,
  opts: AppleHealthQueryOptions = {}, categories: Categories = APPLE_HEALTH_ALL_CATEGORIES) {
  const coverage = coverageFor(db, categories);
  const { from, to, limit, maxPoints } = queryWindow(action, opts, coverage.latestDate);
  const all: AllRows = (sql, ...p) => db?.prepare(sql).all(...p) ?? [];
  const v2 = schemaVersion === APPLE_HEALTH_SCHEMA_VERSION_V2;
  const sleepNights = () => categories.includes("sleep")
    ? all(`SELECT ${SLEEP_COLS}${v2 ? SLEEP_EXT : ""} FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC`, from, to)
      .map((r) => presentFields(r, SLEEP_OPT))
    : [];
  const segments = () => categories.includes("sleep")
    ? all(`SELECT hk_uuid hkUuid,local_wake_date localWakeDate,start_ms startMs,end_ms endMs,stage,timezone,source_device_id sourceDeviceId
      FROM health_sleep_segments WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC, start_ms ASC, hk_uuid LIMIT ?`,
      from, to, Math.min(opts.limit ?? maxPoints, maxPoints))
    : [];
  const workouts = () => categories.includes("workouts")
    ? all(`SELECT ${WORKOUT_COLS}${v2 ? WORKOUT_EXT : ""} FROM health_workouts WHERE local_date BETWEEN ? AND ? ${opts.activityType ? "AND activity_type=?" : ""}
      ORDER BY start_ms DESC, hk_uuid LIMIT ?`, from, to, ...(opts.activityType ? [workoutType(opts.activityType)] : []), limit).map(workoutRow)
    : [];
  const summaries = () => (v2 && categories.includes("activity") ? activitySummaries(all, from, to, opts.sourceDeviceId) : []);

  switch (action) {
    case "summary": return {
      coverage, dailyMetrics: dailyRows(all, categories, from, to), sleepNights: sleepNights(), workouts: workouts(),
      bodySamples: categories.includes("body")
        ? all(
            `SELECT local_date localDate,metric,value,unit,measured_at_ms measuredAtMs
              FROM health_body_samples WHERE local_date BETWEEN ? AND ? ORDER BY measured_at_ms DESC, hk_uuid LIMIT ?`,
            from, to, limit,
          )
        : [],
      ...(v2 ? { activitySummaries: summaries() } : {}),
    };
    case "trends": return { coverage, ...trendRows(all, categories, opts.metric ?? "steps", from, to) };
    case "sleep": return { coverage, sleepNights: sleepNights(), ...(opts.includeSegments === true ? { sleepSegments: segments() } : {}) };
    case "sleep_stages": return { coverage, from, to, hotRetentionDays: APPLE_HEALTH_HOT_TIMESERIES_DAYS, sleepNights: sleepNights(), segments: segments() };
    case "workouts": return { coverage, workouts: workouts() };
    case "workout_detail": {
      const id = opts.workoutId;
      if (!id?.trim()) throw new AppleHealthStoreError(400, { error: "invalid_health_query" });
      const row = categories.includes("workouts") ? all(`SELECT ${WORKOUT_COLS}${v2 ? WORKOUT_EXT : ""} FROM health_workouts WHERE hk_uuid=?`, id)[0] : undefined;
      const hrRows = row && v2 ? all("SELECT offset_sec, hr_bpm FROM health_workout_hr_samples WHERE workout_hk_uuid=? ORDER BY offset_sec", id) : [];
      const trainingSessions = row && v2 ? all(`SELECT s.id, s.canonical_session_id canonicalSessionId, s.local_date localDate,
        s.title, s.category, s.source, s.duration_sec durationSec, s.total_volume_kg totalVolumeKg, s.total_hard_sets totalHardSets
        FROM health_training_sessions s WHERE s.fused_workout_hk_uuid=? OR EXISTS (SELECT 1 FROM health_training_workout_links l
          WHERE l.session_id=s.id AND l.workout_hk_uuid=?) ORDER BY s.start_ms, s.id`, id, id) : [];
      return { coverage, workout: row ? workoutRow(row) : null, ...workoutHeartRate(hrRows, Number(row?.durationSec ?? 0), maxPoints), trainingSessions };
    }
    case "timeseries": {
      const metric = opts.metric ?? "hr_5m";
      if (!isKey(APPLE_HEALTH_TIMESERIES_METRICS, metric)) throw new AppleHealthStoreError(400, { error: "invalid_health_metric" });
      const { unit, category } = timeseriesDefinition(metric);
      const res = v2 && categories.includes(category)
        ? timeseriesRows(all, metric, from, to, maxPoints, opts.sourceDeviceId)
        : { points: [], originalCount: 0, downsampled: false };
      return { coverage, metric, unit, from, to, ...res };
    }
    case "cardio_events": {
      const metric = opts.metric;
      if (metric !== undefined && !isKey(APPLE_HEALTH_CARDIO_EVENT_METRICS, metric)) throw new AppleHealthStoreError(400, { error: "invalid_health_metric" });
      const events = v2 && categories.includes("heart")
        ? cardioEvents(all, metric ? [metric] : APPLE_HEALTH_CARDIO_EVENT_METRICS, from, to, Math.min(limit, maxPoints), opts.sourceDeviceId)
        : [];
      return { coverage, from, to, events };
    }
    case "activity_summaries": return { coverage, from, to, summaries: summaries() };
    case "metric_coverage": return { coverage, ...metricCoverage(all, v2, categories, to, opts.sourceDeviceId) };
    default: throw new AppleHealthStoreError(400, { error: "invalid_health_query" });
  }
}
