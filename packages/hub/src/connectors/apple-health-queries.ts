import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import * as P from "@kulo/protocol";
import {
  ACTIVITY_SUMMARY_COLS, APPLE_HEALTH_SCHEMA_VERSION_V2, AppleHealthSchemaVersionError, AppleHealthStoreError,
  DAY_MS, camelRow, dayStr, deleteBy, deviceRankSql, excludedSet, healthClock, initHealthSchemaV2,
  placeholders, readSyncMeta, shiftLocalDate, upsertSql, workoutType,
} from "./apple-health-schema.js";

export { AppleHealthStoreError, healthClock, shiftLocalDate as shiftDate, workoutType };

export type AppleHealthQueryAction = "summary" | "trends" | "sleep" | "sleep_stages" | "workouts"
  | "workout_detail" | "timeseries" | "metric_coverage" | "cardio_events" | "activity_summaries";
export interface AppleHealthQueryOptions {
  date?: string; days?: number; metric?: string; activityType?: string; limit?: number;
  includeSegments?: boolean; workoutId?: string; sourceDeviceId?: string; maxPoints?: number;
}
export interface AppleHealthCoverage {
  totalDays: number; syncedDevices: number; earliestDate?: string; latestDate?: string; lastSyncedAt?: number;
}

type Categories = readonly P.AppleHealthAllCategory[];
type Row = Record<string, SQLOutputValue>;
type AllRows = (sql: string, ...params: SQLInputValue[]) => Row[];
const isKey = <T extends string>(keys: readonly T[], key: string): key is T => keys.some((k) => key === k);
const optStr = (v: SQLOutputValue | undefined) => (v == null ? undefined : String(v));
const badQuery = (error: string): never => {
  throw new AppleHealthStoreError(400, { error });
};

const STAGES = ["asleep_deep", "asleep_rem", "asleep_core", "awake", "asleep_unspecified"] as const;

export function* readSleepNight(db: DatabaseSync, date: string) {
  const events = db.prepare(`SELECT start_ms at_ms,stage,1 change FROM health_sleep_segments WHERE local_wake_date=? UNION ALL
    SELECT end_ms,stage,-1 FROM health_sleep_segments WHERE local_wake_date=? ORDER BY 1`).iterate(date, date);
  const dur = { in_bed: 0, asleep_deep: 0, asleep_rem: 0, asleep_core: 0, awake: 0, asleep_unspecified: 0 };
  const active = { ...dur };
  let prev: number | undefined, start: number | null = null, end: number | null = null, steps = 0;
  for (const ev of events) {
    const at = Number(ev.at_ms), dt = (at - (prev ??= at)) / 1000;
    if (dt > 0) {
      if (active.in_bed) dur.in_bed += dt;
      const winner = STAGES.find((s) => active[s] > 0);
      if (winner) {
        dur[winner] += dt;
        if (winner !== "awake") {
          start ??= prev;
          end = at;
        }
      }
    }
    active[ev.stage as P.AppleHealthSleepStage] += Number(ev.change);
    prev = at;
    if (++steps % 2048 === 0) yield;
  }
  if (!steps) return undefined;
  const { in_bed: inBed, asleep_deep: deep, asleep_rem: rem, asleep_core: core, asleep_unspecified: unspecified, awake } = dur;
  const asleep = core + deep + rem + unspecified;
  const efficiency = inBed ? Math.min(100, Math.round(1000 * asleep / inBed) / 10) : null;
  const zone = db.prepare(`SELECT timezone FROM health_sleep_segments WHERE local_wake_date=? ORDER BY
    (stage LIKE 'asleep_%') DESC, CASE WHEN stage LIKE 'asleep_%' THEN end_ms-start_ms END DESC,
    end_ms DESC, hk_uuid LIMIT 1`).get(date);
  return {
    start, end, inBed, asleep, core, deep, rem, unspecified, awake, efficiency,
    timezone: zone?.timezone == null ? null : String(zone.timezone),
  };
}

export function timeseriesDefinition(metric: P.AppleHealthTimeseriesMetric): { category: P.AppleHealthAllCategory; unit: string } {
  if (metric === "hr_5m") return { category: "heart", unit: "bpm" };
  if (isKey(P.APPLE_HEALTH_CARDIO_EVENT_METRICS, metric)) {
    return { category: "heart", unit: metric === "ecg_summary" ? "summary" : "event" };
  }
  return P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
}

export function coverageFor(db: DatabaseSync | undefined, categories: Categories): AppleHealthCoverage {
  if (!db || !categories.length) return { totalDays: 0, syncedDevices: 0 };
  const r = db.prepare(`SELECT MIN(d.local_date) earliestDate, MAX(d.local_date) latestDate,
    COUNT(DISTINCT d.local_date) totalDays, COUNT(DISTINCT d.source_device_id) syncedDevices,
    MAX(s.last_synced_at) lastSyncedAt
    FROM health_dates d JOIN health_sources s USING(source_device_id)
    WHERE d.category IN (${placeholders(categories.length)})`).get(...categories)!;
  return {
    totalDays: Number(r.totalDays), syncedDevices: Number(r.syncedDevices),
    earliestDate: optStr(r.earliestDate), latestDate: optStr(r.latestDate),
    lastSyncedAt: r.lastSyncedAt == null ? undefined : Number(r.lastSyncedAt),
  };
}

const mapSourceBase = (r: Row) => ({
  sourceDeviceId: String(r.sourceDeviceId), deviceName: String(r.deviceName),
  sourceKind: r.sourceKind as P.AppleHealthSourceKind,
  platformVersion: optStr(r.platformVersion), timezone: optStr(r.timezone), lastSyncedAt: Number(r.lastSyncedAt),
});

export function statusFor(
  db: DatabaseSync | undefined, config: P.AppleHealthOwnerConfig, state: { clearEpoch: number; clearedAt: number },
): P.AppleHealthOwnerStatus {
  const { earliestDate, latestDate, totalDays } = coverageFor(db, P.APPLE_HEALTH_ALL_CATEGORIES);
  const srcRows = db?.prepare(`SELECT s.source_device_id, s.device_name, s.source_kind, s.platform_version,
    s.timezone, s.enabled_categories enabled, s.last_synced_at, COALESCE(d.days,0) sample_days
    FROM health_sources s LEFT JOIN (
      SELECT source_device_id, COUNT(DISTINCT local_date) days FROM health_dates GROUP BY source_device_id
    ) d USING(source_device_id) ORDER BY last_synced_at DESC, source_device_id`).all() ?? [];
  const sources = srcRows.map((raw) => {
    const r = camelRow(raw);
    return {
      ...mapSourceBase(r),
      enabledCategories: (JSON.parse(String(r.enabled)) as string[]).filter((c) => isKey(P.APPLE_HEALTH_CATEGORIES, c)),
      sampleDays: Number(r.sampleDays),
    };
  });
  const count = (t: string) => Number(db?.prepare(`SELECT COUNT(*) n FROM ${t}`).get()?.n ?? 0);
  const { enabled, aiAccessEnabled, retentionDays, allowedCategories } = config;
  return {
    config: { enabled, aiAccessEnabled, retentionDays, allowedCategories }, ...state,
    earliestDate, latestDate, totalDays, totalWorkouts: count("health_workouts"),
    totalSleepNights: count("health_sleep_nights"), lastSyncedAt: sources[0]?.lastSyncedAt, sources,
  };
}

function queryWindow(action: AppleHealthQueryAction, opts: AppleHealthQueryOptions, latestDate?: string) {
  const hot = action === "timeseries" || action === "cardio_events" || action === "metric_coverage";
  const { days = hot ? P.APPLE_HEALTH_HOT_TIMESERIES_DAYS : action === "workouts" ? 30 : action === "trends" ? 14 : 7, limit = 20 } = opts;
  const date = opts.date ?? (hot ? undefined : latestDate) ?? dayStr(Date.now());
  const time = Date.parse(`${date}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(time) || dayStr(time) !== date
    || !Number.isInteger(days) || days < 1 || days > (action === "summary" || action === "sleep" ? 90 : 365)
    || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(opts.maxPoints ?? 360)
  ) {
    badQuery("invalid_health_window");
  }
  return {
    from: shiftLocalDate(date, 1 - days), to: date, limit,
    maxPoints: Math.max(action === "timeseries" ? 10 : 1, Math.min(2000, Math.trunc(opts.maxPoints ?? 360))),
  };
}

const DAILY_COLS =
  "local_date,metric,category,unit,sum_value sum,avg_value avg,min_value min,max_value max,latest_value latest,sample_count";
const WORKOUT_COLS =
  "hk_uuid,local_date,activity_type,start_ms,end_ms,duration_sec,active_energy_kcal,distance_m,avg_hr_bpm,max_hr_bpm,is_indoor";
const WORKOUT_EXT =
  ",avg_pace_sec_per_km,avg_cadence_spm,avg_power_w,avg_stride_length_m,avg_gct_ms,avg_vertical_osc_cm,elevation_gain_m,metadata_json metadata";
const WORKOUT_OPT = [
  "avgPaceSecPerKm", "avgCadenceSpm", "avgPowerW", "avgStrideLengthM",
  "avgGctMs", "avgVerticalOscCm", "elevationGainM", "metadata",
] as const;
const SLEEP_OPT = ["primaryTimezone", "avgHrBpm", "minHrBpm", "avgRespRate", "avgSpo2Pct", "wristTempC"] as const;

function presentFields(row: Row, optional: readonly string[], jsonField?: string) {
  const out: Record<string, SQLOutputValue | Record<string, unknown>> = camelRow(row);
  for (const k of optional) if (out[k] == null) delete out[k];
  if (jsonField && out[jsonField] != null) out[jsonField] = JSON.parse(String(out[jsonField]));
  return out;
}
const workoutRow = (row: Row) => presentFields(row, WORKOUT_OPT, "metadata");
const tsOwner = (src: string) =>
  `(t.source_device_id=${src} OR EXISTS (`
  + `SELECT 1 FROM health_sample_sources o WHERE o.domain='timeseries' AND o.hk_uuid=t.hk_uuid AND o.source_device_id=${src}))`;

function dailyRows(all: AllRows, categories: Categories, from: string, to: string, metric?: string) {
  if (!categories.length) return [];
  return all(`SELECT ${DAILY_COLS} FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY local_date, metric ORDER BY
    ${deviceRankSql("priority_kind")}, COALESCE(sample_count,0) DESC, COALESCE(sum_value,avg_value,latest_value,0) DESC,
    updated_at DESC, source_device_id) r FROM health_daily_metrics WHERE local_date BETWEEN ? AND ?
    AND category IN (${placeholders(categories.length)}) ${metric ? "AND metric=?" : ""}) WHERE r=1 ORDER BY local_date DESC, metric`,
    from, to, ...categories, ...(metric ? [metric] : [])).map((r) => camelRow(r));
}

function activitySummaries(all: AllRows, from: string, to: string, sourceId?: string) {
  type SummaryRow = Omit<P.AppleHealthActivitySummaryInput, "isPaused"> & { sourceDeviceId: string; isPaused: number };
  return all(`SELECT local_date, source_device_id, ${ACTIVITY_SUMMARY_COLS}, computed_at
    FROM (SELECT a.*, ROW_NUMBER() OVER (PARTITION BY local_date ORDER BY ${deviceRankSql("s.source_kind")}, computed_at DESC,
      a.source_device_id) r FROM health_activity_summaries a JOIN health_sources s USING(source_device_id)
      WHERE local_date BETWEEN ? AND ? ${sourceId === undefined ? "" : "AND a.source_device_id=?"})
    WHERE r=1 ORDER BY local_date DESC`, from, to, ...(sourceId === undefined ? [] : [sourceId]))
    .map((raw) => {
      const r = camelRow<SummaryRow>(raw);
      return { ...r, isPaused: Boolean(r.isPaused) };
    });
}

function trendRows(all: AllRows, categories: Categories, metric: string, from: string, to: string) {
  let unit = "h", rawRows: Row[] = [];
  if (metric === "sleep_hours") {
    if (categories.includes("sleep")) {
      rawRows = all(
        "SELECT local_wake_date localDate, total_asleep_sec/3600.0 value"
        + " FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC",
        from, to,
      );
    }
  } else if (isKey(P.APPLE_HEALTH_BODY_METRICS_V2, metric)) {
    unit = P.APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[metric].unit;
    if (categories.includes("body")) {
      rawRows = all(`SELECT local_date localDate, value FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY local_date ORDER BY measured_at_ms DESC, hk_uuid) r
        FROM health_body_samples WHERE metric=? AND local_date BETWEEN ? AND ?
      ) WHERE r=1 ORDER BY local_date DESC`, metric, from, to);
    }
  } else if (isKey(P.APPLE_HEALTH_DAILY_METRIC_KEYS_V2, metric)) {
    const def = P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
    unit = def.unit;
    if (categories.includes(def.category)) {
      rawRows = dailyRows(all, categories, from, to, metric).flatMap((r) => {
        const value = r.sum ?? r.avg ?? r.latest;
        return value == null ? [] : [{ localDate: r.localDate!, value }];
      });
    }
  } else {
    badQuery("invalid_health_metric");
  }
  const series = rawRows.reverse().map((r) => ({ localDate: String(r.localDate), value: Number(r.value) }));
  const vals = series.map((r) => r.value);
  const statistics = vals.length
    ? { avg: vals.reduce((a, b) => a + b, 0) / vals.length, min: Math.min(...vals), max: Math.max(...vals), delta: vals.at(-1)! - vals[0]! }
    : null;
  return { metric, unit, series, statistics };
}

export function sourceSampleDates(db: DatabaseSync, id: string) {
  const dates = db.prepare(`SELECT local_date,category FROM health_dates WHERE source_device_id=?
    UNION SELECT local_date,'timeseries' FROM health_timeseries_samples t WHERE ${tsOwner("?")}`).all(id, id, id);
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

function timeseriesRows(
  all: AllRows, metric: P.AppleHealthTimeseriesMetric, from: string, to: string, maxPoints: number, sourceId?: string,
) {
  const rows = all(`WITH ranked AS (
    SELECT t.*, ROW_NUMBER() OVER (
      PARTITION BY local_date, bucket_start_ms, resolution_sec, hk_uuid
      ORDER BY ${deviceRankSql("s.source_kind")}, sample_count DESC, computed_at DESC, t.source_device_id
    ) AS rank
    FROM health_timeseries_samples t JOIN health_sources s USING(source_device_id)
    WHERE t.metric=? AND local_date BETWEEN ? AND ?
      ${sourceId === undefined ? "" : "AND " + tsOwner("?")}
  ), bins AS (
    SELECT *, NTILE(?) OVER (ORDER BY bucket_start_ms, resolution_sec, hk_uuid, local_date) AS bin
    FROM ranked WHERE rank=1
  ), ranges AS (
    SELECT *,
      FIRST_VALUE(local_date) OVER (PARTITION BY bin ORDER BY bucket_start_ms, resolution_sec, hk_uuid, local_date) start_date,
      TOTAL(CASE WHEN val_avg IS NOT NULL THEN sample_count END) OVER (PARTITION BY bin) avg_weight
    FROM bins
  )
  SELECT MIN(start_date) localDate, MIN(bucket_start_ms) bucketStartMs,
    CASE WHEN COUNT(*)=1 THEN MIN(resolution_sec)
      ELSE (MAX(bucket_start_ms+resolution_sec*1000)-MIN(bucket_start_ms))/1000.0 END resolutionSec,
    CASE WHEN COUNT(*)=1 THEN MIN(hk_uuid) END hkUuid, CASE WHEN COUNT(*)=1 THEN MIN(meta_json) END meta,
    CASE WHEN MIN(timezone)=MAX(timezone) THEN MIN(timezone) END timezone, MAX(computed_at) computedAt,
    CASE WHEN MIN(source_device_id)=MAX(source_device_id) THEN MIN(source_device_id) END sourceDeviceId,
    TOTAL(sample_count) sampleCount,
    CASE WHEN COUNT(*)=1 THEN MIN(val_avg)
      ELSE SUM(val_avg*(sample_count/NULLIF(avg_weight,0))) END valAvg,
    CASE WHEN COUNT(*)=1 THEN MIN(val_min) ELSE MIN(COALESCE(val_min,val_avg)) END valMin,
    CASE WHEN COUNT(*)=1 THEN MAX(val_max) ELSE MAX(COALESCE(val_max,val_avg)) END valMax,
    SUM(COUNT(*)) OVER () originalCount FROM ranges GROUP BY bin ORDER BY bin`,
    metric, from, to, ...(sourceId === undefined ? [] : [sourceId, sourceId]), maxPoints);
  const originalCount = Number(rows[0]?.originalCount ?? 0);
  const points = rows.map(({ originalCount: _, ...r }) => presentFields(
    sourceId === undefined ? r : { ...r, sourceDeviceId: sourceId }, ["hkUuid", "meta", "timezone", "sourceDeviceId"], "meta",
  ));
  return { points, originalCount, downsampled: originalCount > points.length };
}

function workoutHeartRate(hrRows: Row[], duration: number, maxPoints: number) {
  const curve = hrRows.map((r) => ({ offsetSec: Number(r.offset_sec), hrBpm: Number(r.hr_bpm) }));
  let step = 0, total = 0, min = Infinity, max = -Infinity;
  for (const [i, pt] of curve.entries()) {
    total += pt.hrBpm;
    min = Math.min(min, pt.hrBpm);
    max = Math.max(max, pt.hrBpm);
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

const DOMAIN_CATS: Record<string, P.AppleHealthAllCategory> = {
  sleep_nights: "sleep", sleep_segments: "sleep", workouts: "workouts", workout_hr: "workouts", activity_summary: "activity",
};
function metricCategory(metric: string): P.AppleHealthAllCategory | undefined {
  if (isKey(P.APPLE_HEALTH_DAILY_METRIC_KEYS_V2, metric)) return P.APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric].category;
  if (isKey(P.APPLE_HEALTH_BODY_METRICS_V2, metric)) return "body";
  if (isKey(P.APPLE_HEALTH_TIMESERIES_METRICS, metric)) return timeseriesDefinition(metric).category;
  return DOMAIN_CATS[metric];
}

function observedCoverage(all: AllRows, v2: boolean, categories: Categories, to: string, sourceId?: string) {
  const selects: string[] = [], params: SQLInputValue[] = sourceId === undefined ? [] : [sourceId];
  const from = shiftLocalDate(to, 1 - P.APPLE_HEALTH_HOT_TIMESERIES_DAYS);
  const ownerOf = (d: string, u = "t.hk_uuid") =>
    `EXISTS (SELECT 1 FROM health_sample_sources o WHERE o.domain='${d}' AND o.hk_uuid=${u} AND o.source_device_id=device.id)`;
  const specs: ReadonlyArray<readonly [string, string, string, P.AppleHealthAllCategory?, string?, { sql: string; values: readonly string[] }?]> = [
    ["health_daily_metrics", "metric", "local_date", undefined, undefined, { sql: "category", values: categories }],
    ["health_body_samples", "metric", "local_date", "body", ownerOf("body")],
    ["health_workouts", "'workouts'", "local_date", "workouts", ownerOf("workouts")],
    ["health_sleep_segments", "'sleep_segments'", "local_wake_date", "sleep", ownerOf("sleep")],
    ["health_sleep_nights", "'sleep_nights'", "local_wake_date", "sleep", v2
      ? "EXISTS (SELECT 1 FROM health_sleep_night_sources n WHERE n.local_wake_date=t.local_wake_date AND n.source_device_id=device.id)"
      : "EXISTS (SELECT 1 FROM health_dates d WHERE d.category='sleep' AND d.local_date=t.local_wake_date AND d.source_device_id=device.id)"],
    ...(v2 ? [
      ["health_activity_summaries", "'activity_summary'", "local_date", "activity"] as const,
      ["health_workout_hr_samples", "'workout_hr'", "local_date", "workouts", ownerOf("workouts", "t.workout_hk_uuid")] as const,
      ["health_timeseries_samples", "metric", "local_date", undefined, tsOwner("device.id"), {
        sql: "metric", values: P.APPLE_HEALTH_TIMESERIES_METRICS.filter((m) => categories.includes(timeseriesDefinition(m).category)),
      }] as const,
    ] : []),
  ];
  for (const [table, metric, day, cat, owner = "t.source_device_id=device.id", filter] of specs) {
    if ((cat && !categories.includes(cat)) || filter?.values.length === 0) continue;
    let sql = `SELECT ${metric} metric, ${day} day FROM ${table} t${sourceId === undefined ? "" : " CROSS JOIN device"} WHERE ${day} BETWEEN ? AND ?`;
    params.push(from, to);
    if (filter) {
      sql += ` AND ${filter.sql} IN (${placeholders(filter.values.length)})`;
      params.push(...filter.values);
    }
    if (sourceId !== undefined) sql += ` AND ${owner}`;
    selects.push(sql);
  }
  const cte = sourceId === undefined ? "" : "WITH device(id) AS (VALUES (?))";
  return selects.length ? all(`${cte} SELECT metric, COUNT(*) observed30dCount, COUNT(DISTINCT day) observed30dDays,
    MAX(day) lastSampleDate FROM (${selects.join(" UNION ALL ")}) GROUP BY metric ORDER BY metric`, ...params) : [];
}

function metricCoverage(all: AllRows, v2: boolean, categories: Categories, to: string, sourceId?: string) {
  type Metric = P.AppleHealthMetricCoverageItem & { observed30dCount: number; observed30dDays: number };
  const metrics = new Map<string, Metric>();
  if (!categories.length) return { sources: [], metrics: [] };
  const observed = observedCoverage(all, v2, categories, to, sourceId);
  const cols = "source_device_id,device_name,source_kind,platform_version,timezone,enabled_categories enabled,last_synced_at"
    + (v2 ? ",device_model,metric_coverage_json reported,collector_version" : "");
  const sourceRows = all(
    `SELECT ${cols} FROM health_sources ${sourceId === undefined ? "" : "WHERE source_device_id=?"} ORDER BY ${deviceRankSql("source_kind")}, last_synced_at DESC, source_device_id`,
    ...(sourceId === undefined ? [] : [sourceId]),
  );
  const sources = sourceRows.flatMap((raw) => {
    const { enabled, reported, ...r } = camelRow(raw);
    const enabledCategories = (JSON.parse(String(enabled)) as P.AppleHealthAllCategory[]).filter((c) => categories.includes(c));
    const items = reported == null ? [] : P.AppleHealthMetricCoverageItemSchema.array().parse(JSON.parse(String(reported)));
    const cov = items.filter((i) => categories.includes(i.category) && (metricCategory(i.metric) ?? i.category) === i.category);
    for (const i of cov) if (!metrics.has(i.metric)) metrics.set(i.metric, { ...i, observed30dCount: 0, observed30dDays: 0 });
    if (!enabledCategories.length && !cov.length
      && (!observed.length || (sourceId === undefined && !observedCoverage(all, v2, categories, to, String(r.sourceDeviceId)).length))) return [];
    return [{
      ...mapSourceBase(r),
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
    metrics.set(metric, {
      metric, category, status: "ok", recent30dDays: observed30dDays,
      ...rep, lastSampleDate, observed30dDays, observed30dCount,
    });
  }
  return { sources, metrics: [...metrics.values()].sort((a, b) => a.metric.localeCompare(b.metric)) };
}

export function executeHealthQuery(
  db: DatabaseSync | undefined, schemaVersion: number, action: AppleHealthQueryAction,
  opts: AppleHealthQueryOptions = {}, categories: Categories = P.APPLE_HEALTH_ALL_CATEGORIES,
) {
  const coverage = coverageFor(db, categories), { from, to, limit, maxPoints } = queryWindow(action, opts, coverage.latestDate);
  const all: AllRows = (sql, ...p) => db?.prepare(sql).all(...p) ?? [];
  const v2 = schemaVersion === APPLE_HEALTH_SCHEMA_VERSION_V2, has = (c: P.AppleHealthAllCategory) => categories.includes(c);
  const sleepNights = () => has("sleep")
    ? all("SELECT * FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC", from, to)
      .map((r) => presentFields(r, SLEEP_OPT))
    : [];
  const segments = () => has("sleep")
    ? all(`SELECT hk_uuid,local_wake_date,start_ms,end_ms,stage,timezone,source_device_id FROM health_sleep_segments
      WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC, start_ms ASC, hk_uuid LIMIT ?`,
      from, to, Math.min(opts.limit ?? maxPoints, maxPoints)).map((r) => camelRow(r))
    : [];
  const workouts = () => has("workouts")
    ? all(`SELECT ${WORKOUT_COLS}${v2 ? WORKOUT_EXT : ""} FROM health_workouts WHERE local_date BETWEEN ? AND ?
      ${opts.activityType ? "AND activity_type=?" : ""} ORDER BY start_ms DESC, hk_uuid LIMIT ?`,
      from, to, ...(opts.activityType ? [workoutType(opts.activityType)] : []), limit).map(workoutRow)
    : [];
  const summaries = () => (v2 && has("activity") ? activitySummaries(all, from, to, opts.sourceDeviceId) : []);

  switch (action) {
    case "summary": return {
      coverage, dailyMetrics: dailyRows(all, categories, from, to), sleepNights: sleepNights(), workouts: workouts(),
      bodySamples: has("body")
        ? all("SELECT local_date,metric,value,unit,measured_at_ms FROM health_body_samples WHERE local_date BETWEEN ? AND ? ORDER BY measured_at_ms DESC, hk_uuid LIMIT ?",
          from, to, limit).map((r) => camelRow(r))
        : [],
      ...(v2 ? { activitySummaries: summaries() } : {}),
    };
    case "trends": return { coverage, ...trendRows(all, categories, opts.metric ?? "steps", from, to) };
    case "sleep": return { coverage, sleepNights: sleepNights(), ...(opts.includeSegments === true ? { sleepSegments: segments() } : {}) };
    case "sleep_stages":
      return { coverage, from, to, hotRetentionDays: P.APPLE_HEALTH_HOT_TIMESERIES_DAYS, sleepNights: sleepNights(), segments: segments() };
    case "workouts": return { coverage, workouts: workouts() };
    case "workout_detail": {
      const id = opts.workoutId;
      if (!id?.trim()) return badQuery("invalid_health_query");
      const row = has("workouts") ? all(`SELECT ${WORKOUT_COLS}${v2 ? WORKOUT_EXT : ""} FROM health_workouts WHERE hk_uuid=?`, id)[0] : undefined;
      const hrRows = row && v2 ? all("SELECT offset_sec, hr_bpm FROM health_workout_hr_samples WHERE workout_hk_uuid=? ORDER BY offset_sec", id) : [];
      const trainingSessions = row && v2 ? all(`SELECT s.id, s.canonical_session_id, s.local_date, s.title, s.category, s.source,
        s.duration_sec, s.total_volume_kg, s.total_hard_sets FROM health_training_sessions s
        WHERE s.fused_workout_hk_uuid=? OR EXISTS (SELECT 1 FROM health_training_workout_links l WHERE l.session_id=s.id AND l.workout_hk_uuid=?)
        ORDER BY s.start_ms, s.id`, id, id).map((r) => camelRow(r)) : [];
      return {
        coverage, workout: row ? workoutRow(row) : null,
        ...workoutHeartRate(hrRows, Number(row?.duration_sec ?? 0), maxPoints), trainingSessions,
      };
    }
    case "timeseries": {
      const metric = opts.metric ?? "hr_5m";
      if (!isKey(P.APPLE_HEALTH_TIMESERIES_METRICS, metric)) return badQuery("invalid_health_metric");
      const { unit, category } = timeseriesDefinition(metric);
      const res = v2 && has(category)
        ? timeseriesRows(all, metric, from, to, maxPoints, opts.sourceDeviceId)
        : { points: [], originalCount: 0, downsampled: false };
      return { coverage, metric, unit, from, to, ...res };
    }
    case "cardio_events": {
      const metric = opts.metric;
      if (metric !== undefined && !isKey(P.APPLE_HEALTH_CARDIO_EVENT_METRICS, metric)) return badQuery("invalid_health_metric");
      const metrics = metric ? [metric] : P.APPLE_HEALTH_CARDIO_EVENT_METRICS, src = opts.sourceDeviceId;
      const events = v2 && has("heart")
        ? all(`SELECT hk_uuid, metric, local_date, bucket_start_ms, timezone, source_device_id,
            sample_count, unit, val_avg, val_min, val_max, computed_at, meta_json meta
            FROM health_timeseries_samples t WHERE metric IN (${placeholders(metrics.length)}) AND resolution_sec=0
            AND local_date BETWEEN ? AND ? ${src === undefined ? "" : "AND " + tsOwner("?")} ORDER BY bucket_start_ms DESC, hk_uuid LIMIT ?`,
          ...metrics, from, to, ...(src === undefined ? [] : [src, src]), Math.min(limit, maxPoints))
          .map((r) => presentFields(src === undefined ? r : { ...r, source_device_id: src }, ["valAvg", "valMin", "valMax", "meta"], "meta"))
        : [];
      return { coverage, from, to, events };
    }
    case "activity_summaries": return { coverage, from, to, summaries: summaries() };
    case "metric_coverage": return { coverage, ...metricCoverage(all, v2, categories, to, opts.sourceDeviceId) };
    default: return badQuery("invalid_health_query");
  }
}

export type AppleHealthIngestPolicy = P.AppleHealthOwnerConfig & {
  extAllowedCategories?: readonly P.AppleHealthExtCategory[];
};
export interface AppleHealthCommitSummary {
  kind: "ingest" | "import" | "delete_source" | "clear";
  sourceDeviceId?: string; clearEpoch: number; isBackfill: boolean; suppressProactiveEvents: boolean;
  affectedDates: string[]; affectedSleepDates: string[]; newWorkoutUuids: string[]; workoutDates: string[];
  characteristicsUpdated: boolean; bodyUpdated: boolean;
}
export type ClearState = { clearEpoch: number; clearedAt: number };
export const SAMPLE_TABLES = {
  sleep: "health_sleep_segments", workouts: "health_workouts",
  body: "health_body_samples", timeseries: "health_timeseries_samples",
} as const;
export type SampleDomain = keyof typeof SAMPLE_TABLES;

const SLEEP_NIGHT_UP = [
  "sleep_start_ms,sleep_end_ms,time_in_bed_sec,total_asleep_sec,core_sec",
  "deep_sec,rem_sec,unspecified_asleep_sec,awake_sec,efficiency_pct",
].join(",");
const SLEEP_NIGHT_SQL = upsertSql(
  "health_sleep_nights", `local_wake_date,${SLEEP_NIGHT_UP},primary_timezone`, "local_wake_date",
  `${excludedSet(SLEEP_NIGHT_UP)},primary_timezone=COALESCE(excluded.primary_timezone,health_sleep_nights.primary_timezone)`,
);

export const allowedCategories = (p: AppleHealthIngestPolicy): P.AppleHealthAllCategory[] => [
  ...p.allowedCategories,
  ...(p.extAllowedCategories
    ?? (P.APPLE_HEALTH_CATEGORIES.every((c) => p.allowedCategories.includes(c)) ? P.APPLE_HEALTH_EXT_CATEGORIES : [])),
];
export const commitSummary = (
  kind: AppleHealthCommitSummary["kind"], clearEpoch: number, sourceDeviceId?: string, isBackfill = false,
): AppleHealthCommitSummary => ({
  kind, sourceDeviceId, clearEpoch, isBackfill, suppressProactiveEvents: isBackfill || kind !== "ingest",
  affectedDates: [], affectedSleepDates: [], newWorkoutUuids: [], workoutDates: [],
  characteristicsUpdated: false, bodyUpdated: false,
});
export function checkEpoch(db: DatabaseSync, expected?: number): ClearState {
  const { clearTargetEpoch: clearEpoch, clearedAt } = readSyncMeta(db);
  if (expected !== undefined && clearEpoch !== expected) {
    throw new AppleHealthStoreError(409, {
      error: "clear_epoch_mismatch", currentClearEpoch: clearEpoch, clearedAt,
      message: "Health data was cleared. Refresh sync state before uploading this batch.",
    });
  }
  return { clearEpoch, clearedAt };
}
export const epochOrZero = (db?: DatabaseSync): ClearState => (db ? checkEpoch(db) : { clearEpoch: 0, clearedAt: 0 });
export const enabledConfig = (getConfig: () => AppleHealthIngestPolicy) => {
  const cfg = getConfig();
  if (!cfg.enabled) throw new AppleHealthStoreError(409, { error: "health_source_disabled" });
  return cfg;
};
export function regularFile(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Apple Health storage requires a regular file.");
  return stat !== undefined;
}
export function checkSafePaths(dbPath: string): { exists: boolean; hasSidecar: boolean } {
  const dirStat = fs.lstatSync(path.dirname(dbPath), { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw new Error("Unsafe Apple Health state directory.");
  return {
    exists: regularFile(dbPath),
    hasSidecar: ["-wal", "-shm", "-journal"].some((s) => regularFile(dbPath + s)),
  };
}
export function initOrValidateSchema(db: DatabaseSync, create: boolean): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_meta'").get()) {
    if (!create || db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) {
      throw new AppleHealthSchemaVersionError(0);
    }
    initHealthSchemaV2(db);
  }
  readSyncMeta(db);
}
export const cutoffDate = (now: number, days: number) => dayStr(now - days * DAY_MS);
export const totalChanges = (db: DatabaseSync) => Number(db.prepare("SELECT total_changes() n").get()!.n);

export function persistNightOwners(db: DatabaseSync, predicate: "=?" | "<?", date: string): void {
  db.prepare(`INSERT OR IGNORE INTO health_sleep_night_sources (local_wake_date,source_device_id)
    SELECT local_wake_date,source_device_id FROM health_sleep_segments WHERE local_wake_date${predicate} UNION
    SELECT s.local_wake_date,COALESCE(o.source_device_id,s.source_device_id) FROM health_sleep_segments s
    LEFT JOIN health_sample_sources o ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid
    WHERE s.local_wake_date${predicate}`).run(date, date);
}
export function* sweepNight(db: DatabaseSync, date: string): Generator<void> {
  const night = yield* readSleepNight(db, date);
  if (!night) {
    deleteBy(db, ["health_sleep_nights", "health_sleep_night_sources"], "local_wake_date=?", date);
    return;
  }
  db.prepare(SLEEP_NIGHT_SQL).run(
    date, night.start, night.end, night.inBed, night.asleep, night.core,
    night.deep, night.rem, night.unspecified, night.awake, night.efficiency, night.timezone,
  );
  persistNightOwners(db, "=?", date);
}
export const recomputeNight = (db: DatabaseSync, date: string) => {
  for (const _ of sweepNight(db, date)) { /* drain */ }
};

function removeOrphans(db: DatabaseSync, ...domains: SampleDomain[]): void {
  for (const d of domains) {
    db.prepare(`DELETE FROM health_sample_sources WHERE domain=? AND NOT EXISTS
      (SELECT 1 FROM ${SAMPLE_TABLES[d]} s WHERE s.hk_uuid=health_sample_sources.hk_uuid)`).run(d);
  }
}
export function pruneHealthData(db: DatabaseSync, retentionDays: number, hotDays: number, now: number): number {
  const before = totalChanges(db);
  if (hotDays > 0) {
    const hot = cutoffDate(now, hotDays);
    const unbuilt = db.prepare(`SELECT DISTINCT s.local_wake_date FROM health_sleep_segments s WHERE s.local_wake_date<?
      AND NOT EXISTS (SELECT 1 FROM health_sleep_nights n WHERE n.local_wake_date=s.local_wake_date)`).all(hot);
    for (const r of unbuilt) recomputeNight(db, String(r.local_wake_date));
    persistNightOwners(db, "<?", hot);
    deleteBy(db, ["health_sleep_segments"], "local_wake_date<?", hot);
    deleteBy(db, ["health_timeseries_samples", "health_timeseries_tombstones", "health_workout_hr_samples"], "local_date<?", hot);
    removeOrphans(db, "sleep", "timeseries");
    db.prepare("DELETE FROM health_write_receipts WHERE created_at<?").run(now - hotDays * DAY_MS);
  }
  if (retentionDays > 0) {
    const cold = cutoffDate(now, retentionDays);
    deleteBy(db, [
      "health_daily_metrics", "health_daily_tombstones", "health_workouts",
      "health_body_samples", "health_activity_summaries", "health_baselines",
    ], "local_date<?", cold);
    deleteBy(db, ["health_sleep_nights", "health_sleep_night_sources"], "local_wake_date<?", cold);
    removeOrphans(db, "workouts", "body");
    db.prepare("DELETE FROM health_sync_batches WHERE received_at<?").run(now - retentionDays * DAY_MS);
  }
  return totalChanges(db) - before;
}
