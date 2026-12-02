import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  APPLE_HEALTH_ALL_CATEGORIES, APPLE_HEALTH_BASELINE_METRICS, APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2,
  AppleHealthBaselinesSchema, HealthProfileObjectiveSchema, HealthProfileSubjectiveSchema,
  type AppleHealthActivitySummaryInput, type AppleHealthAllCategory, type AppleHealthBaselineAnomaly, type AppleHealthBaselineEntry, type AppleHealthBaselines,
  type AppleHealthBaselineMetric, type AppleHealthDailyMetricKeyV2, type HealthProfileObjective,
} from "@kulo/protocol";

const DAY_MS = 86_400_000, TAU = 2 * Math.PI;
const wrap = (n: number, modulus: number) => ((n % modulus) + modulus) % modulus;
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(n, high));
export function shiftLocalDate(localDate: string, deltaDays: number): string {
  const ms = Date.parse(localDate + "T00:00:00Z");
  if (!/^\d{4}-\d\d-\d\d$/.test(localDate) || !Number.isFinite(ms) ||
      new Date(ms).toISOString().slice(0, 10) !== localDate || !Number.isInteger(deltaDays)) throw new RangeError("Invalid local date");
  const shifted = new Date(ms + deltaDays * DAY_MS).toISOString().split("T")[0]!;
  if (shifted.length !== 10) throw new RangeError("Date outside four-digit year range");
  return shifted;
}
const datesEndingAt = (date: string, count: number) => Array.from({ length: count }, (_, i) => shiftLocalDate(date, -i));
const offsets = new Map<string, Intl.DateTimeFormat>();
export function getTimezoneOffsetMinutes(timezone: string, epochMs: number): number {
  let formatter = offsets.get(timezone);
  if (!formatter) {
    try { formatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" }); }
    catch (error) { if (error instanceof RangeError) return 0; throw error; }
    offsets.set(timezone, formatter);
  }
  const name = formatter.formatToParts(epochMs).find(p => p.type === "timeZoneName")?.value ?? "";
  const match = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(name);
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]) + Number(match[4] ?? 0) / 60) : 0;
}
export function getLocalMinuteOfDay(epochMs: number, timezone: string): number {
  return wrap(Math.floor(epochMs / 60_000 + getTimezoneOffsetMinutes(timezone, epochMs)), 1440);
}
export function formatMinutesAsLocalTime(minutes: number): string {
  if (!Number.isFinite(minutes)) throw new RangeError("Invalid local time");
  const minute = wrap(Math.round(minutes), 1440);
  return [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, "0")).join(":");
}
export function detectTimezoneGraceDates(dailyTimezones: ReadonlyMap<string, string>, targetDates: readonly string[]): Set<string> {
  const grace = new Set<string>(), targets = new Set(targetDates);
  let previous: { date: string; offset: number } | undefined;
  for (const date of [...dailyTimezones.keys()].sort()) {
    const offset = getTimezoneOffsetMinutes(dailyTimezones.get(date)!, Date.parse(date + "T12:00:00Z"));
    if (previous && previous.date >= shiftLocalDate(date, -7) && Math.abs(offset - previous.offset) >= 180) {
      for (let i = 0; i < 3; i++) {
        const day = shiftLocalDate(date, i);
        if (targets.has(day)) grace.add(day);
      }
    }
    previous = { date, offset };
  }
  return grace;
}
export function computeLinearRollingStats(values: readonly number[], sdFloor: number) {
  const count = values.length;
  if (!count) return { mean: null, sd: null, count };
  const mean = values.reduce((a, b) => a + b, 0) / count;
  const sd = count < 2 ? null : Math.max(sdFloor, Math.sqrt(values.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (count - 1)));
  return { mean, sd, count };
}
export function computeMedian(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
export function computeQuantile(values: readonly number[], q: number): number | null {
  if (!Number.isFinite(q) || q < 0 || q > 1) throw new RangeError("Invalid quantile");
  return [...values].sort((a, b) => a - b)[Math.floor(q * (values.length - 1))] ?? null;
}
export function computeEstimatedMaxHrBpm(hrSamples: readonly number[], birthYear: number | undefined, refYear: number): number | undefined {
  const peak = computeQuantile(hrSamples.filter(hr => hr > 30 && hr <= 260), 0.995);
  const ceiling = birthYear === undefined ? 210 : clamp(208 - 0.7 * clamp(refYear - birthYear, 10, 110) + 15, 130, 220);
  return peak === null ? undefined : Math.round(clamp(peak, 100, ceiling));
}
type SleepSegment = { startMs: number; endMs: number; stage: string; timezone: string };
type SleepCluster = { startMs: number; endMs: number; totalAsleepSec: number; midpointMs: number; timezone: string };
const asleep = new Set(["asleep_core", "asleep_deep", "asleep_rem", "asleep_unspecified"]);
export function extractPrimarySleepCluster(segments: readonly SleepSegment[]): SleepCluster | null {
  const sorted = segments.filter(s => asleep.has(s.stage) && s.endMs > s.startMs)
    .sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs || a.timezone.localeCompare(b.timezone));
  const clusters: SleepCluster[] = [];
  for (const { startMs, endMs, timezone } of sorted) {
    const last = clusters.at(-1);
    if (!last || startMs - last.endMs > 90 * 60_000) {
      clusters.push({ startMs, endMs, timezone, totalAsleepSec: (endMs - startMs) / 1000, midpointMs: 0 });
    } else {
      last.totalAsleepSec += Math.max(0, endMs - Math.max(startMs, last.endMs)) / 1000;
      last.endMs = Math.max(last.endMs, endMs);
    }
  }
  const distance = (c: SleepCluster) => Math.abs(signedCircularDiffMinutes(getLocalMinuteOfDay(c.midpointMs, c.timezone), 180));
  let best: SleepCluster | null = null;
  for (const c of clusters) {
    c.midpointMs = Math.round((c.startMs + c.endMs) / 2);
    if (c.totalAsleepSec >= 10_800 && (!best || c.totalAsleepSec > best.totalAsleepSec ||
        (c.totalAsleepSec === best.totalAsleepSec && distance(c) < distance(best)))) best = c;
  }
  return best;
}
export function computeCircularSleepStats(midpointsMin: readonly number[], sdFloorMin = 15) {
  const count = midpointsMin.length;
  const sin = midpointsMin.reduce((sum, m) => sum + Math.sin(m * TAU / 1440), 0) / count;
  const cos = midpointsMin.reduce((sum, m) => sum + Math.cos(m * TAU / 1440), 0) / count;
  const r = Math.hypot(sin, cos);
  if (!count || r < 1e-9) return { meanMin: null, circularSdMin: null, count };
  return { meanMin: wrap(Math.atan2(sin, cos) * 1440 / TAU, 1440), count,
    circularSdMin: count < 2 ? null : Math.max(sdFloorMin, Math.sqrt(-2 * Math.log(clamp(r, 1e-12, 1))) * 1440 / TAU) };
}
export function signedCircularDiffMinutes(valueMin: number, meanMin: number): number { return wrap(valueMin - meanMin + 720, 1440) - 720; }
type NightInterval = { startMs: number | null; endMs: number | null; totalAsleepSec: number; timezone: string | null };
function coldMidpoint(night?: NightInterval) {
  if (!night || night.startMs === null || night.endMs === null || night.endMs <= night.startMs || night.totalAsleepSec < 10_800) return null;
  return getLocalMinuteOfDay(Math.round((night.endMs + night.startMs) / 2), night.timezone ?? "UTC");
}
export function getNightMidpointMinutes(segments: readonly SleepSegment[], night?: NightInterval): number | null {
  const cluster = extractPrimarySleepCluster(segments);
  return cluster ? getLocalMinuteOfDay(cluster.midpointMs, cluster.timezone) : segments.length ? null : coldMidpoint(night);
}
const nonCardio = ["traditional_strength_training", "functional_strength_training", "strength_training", "weight_training",
  "core_training", "flexibility", "mind_and_body", "yoga", "pilates"];
export function isCardioActivity(activityType: string): boolean { return !nonCardio.includes(activityType); }
type HrPoint = { offsetSec: number; hrBpm: number };
type CardioWorkout = { activityType: string; durationSec: number; avgHrBpm?: number | null };
export function computeWorkoutCardioLoad(workout: CardioWorkout, hrSamples: readonly HrPoint[], rhrBpm: number, maxHrBpm: number): number {
  const { durationSec, avgHrBpm } = workout;
  if (durationSec <= 0 || !isCardioActivity(workout.activityType)) return 0;
  const zone = (hr: number) => {
    const hrr = clamp((hr - rhrBpm) / Math.max(30, maxHrBpm - rhrBpm), 0, 1);
    return hrr < 0.6 ? 1 : hrr < 0.7 ? 2 : hrr < 0.8 ? 3 : hrr < 0.9 ? 4 : 5;
  };
  const points = hrSamples.filter(p => p.hrBpm > 0 && Number.isFinite(p.hrBpm) && p.offsetSec >= 0 && p.offsetSec <= durationSec)
    .sort((a, b) => a.offsetSec - b.offsetSec);
  if (!points.length) return durationSec / 60 * (avgHrBpm && avgHrBpm > 0 && Number.isFinite(avgHrBpm) ? zone(avgHrBpm) : 1.5);
  // Extend the first/last observed rate to the workout boundaries so each elapsed minute is counted once.
  return points.reduce((sum, p, i) => sum + ((points[i + 1]?.offsetSec ?? durationSec) - (i ? p.offsetSec : 0)) / 60 * zone(p.hrBpm), 0);
}
type Coverage = { minActiveDays28d?: number; minActiveWeeks28d?: number; minCoverageDays: number; earliestObservedDate?: string };
export function computeAcwrFromDailyLoads(dailyLoads: ReadonlyMap<string, number>, targetDate: string, options: Coverage) {
  let acute = 0, chronic = 0, activeDays28d = 0, first: string | undefined;
  const weeks = new Set<number>();
  for (let i = 0; i < 28; i++) {
    const date = shiftLocalDate(targetDate, -i), load = dailyLoads.get(date);
    if (load === undefined) continue;
    first = date;
    chronic += load;
    if (i < 7) acute += load;
    if (load > 0) { activeDays28d++; weeks.add(Math.floor(i / 7)); }
  }
  if (options.earliestObservedDate && options.earliestObservedDate <= targetDate) first = options.earliestObservedDate;
  const coverage = first ? (Date.parse(targetDate) - Date.parse(first)) / DAY_MS + 1 : 0;
  const valid = chronic > 0 && coverage >= options.minCoverageDays &&
    activeDays28d >= (options.minActiveDays28d ?? 0) && weeks.size >= (options.minActiveWeeks28d ?? 0);
  return { acwr: valid ? (acute / 7) / (chronic / 28) : null,
    acute7d: first ? acute / 7 : null, chronic28d: first ? chronic / 28 : null, activeDays28d };
}

type Category = AppleHealthAllCategory;
type Metric = AppleHealthBaselineMetric;
type Entry = AppleHealthBaselineEntry;
function rows<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] { return db.prepare(sql).all(...params) as T[]; }
function groupBy<T>(items: readonly T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item), group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  return groups;
}
function inTransaction<T>(db: DatabaseSync, work: () => T, readOnly = false): T {
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT health_baselines_op" : readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec(nested ? "RELEASE health_baselines_op" : "COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? "ROLLBACK TO health_baselines_op; RELEASE health_baselines_op" : "ROLLBACK");
    throw error;
  }
}
export const DAILY_SOURCE_ORDER_SQL = `CASE priority_kind WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3
  WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 ELSE 0 END DESC, COALESCE(sample_count, 0) DESC, updated_at DESC, source_device_id ASC`;
type Night = NightInterval & { date: string; coreMin: number; deepMin: number; remMin: number; efficiencyPct: number | null;
  resp: number | null; spo2: number | null; temp: number | null };
type Day = { values: Map<string, number>; timezone?: string; night?: Night };
const placeholders = (items: readonly unknown[]) => items.map(() => "?").join(",");
function loadDays(db: DatabaseSync, from: string, to: string, categories: readonly Category[]) {
  const days = new Map<string, Day>();
  function day(date: string): Day {
    if (!days.has(date)) days.set(date, { values: new Map() });
    return days.get(date)!;
  }
  type Daily = { date: string; metric: AppleHealthDailyMetricKeyV2; category: Category; timezone: string;
    sum: number | null; avg: number | null; latest: number | null };
  const daily = rows<Daily>(db, `SELECT local_date date, metric, category, timezone, sum_value sum, avg_value avg, latest_value latest FROM
    (SELECT *, ROW_NUMBER() OVER (PARTITION BY local_date,metric ORDER BY ${DAILY_SOURCE_ORDER_SQL}) rank FROM health_daily_metrics
    WHERE local_date BETWEEN ? AND ? AND category IN (${placeholders(categories)})) WHERE rank=1 ORDER BY local_date, ${DAILY_SOURCE_ORDER_SQL}, metric`, from, to, ...categories);
  for (const r of daily) {
    const definition = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[r.metric];
    if (definition?.category !== r.category) continue;
    const d = day(r.date), value = definition.isCumulative ? r.sum ?? r.latest ?? r.avg : r.avg ?? r.latest ?? r.sum;
    if (value !== null) d.values.set(r.metric, value);
    d.timezone ??= r.timezone;
  }
  const sleep = categories.includes("sleep"), vitals = categories.includes("vitals");
  if (!sleep && !vitals) return days;
  const nights = rows<Night>(db, `SELECT local_wake_date date, sleep_start_ms startMs, sleep_end_ms endMs, total_asleep_sec totalAsleepSec,
    primary_timezone timezone, core_sec/60.0 coreMin, deep_sec/60.0 deepMin, rem_sec/60.0 remMin, efficiency_pct efficiencyPct,
    avg_resp_rate resp, avg_spo2_pct spo2, wrist_temp_c temp FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ?`, from, to);
  for (const n of nights) {
    if (!sleep && n.resp === null && n.spo2 === null && n.temp === null) continue;
    const d = day(n.date);
    if (vitals) for (const [key, value] of [["respiratory_rate_rpm", n.resp], ["spo2_pct", n.spo2], ["sleeping_wrist_temp_c", n.temp]] as const) {
      if (value !== null && !d.values.has(key)) d.values.set(key, value);
    }
    if (sleep) {
      d.night = n;
      d.values.set("sleep_dur", n.totalAsleepSec / 60);
      const midpoint = coldMidpoint(n);
      if (midpoint !== null) d.values.set("sleep_midpoint", midpoint);
    }
    if (n.timezone) d.timezone = n.timezone;
  }
  if (sleep) {
    const segments = rows<SleepSegment & { date: string }>(db, `SELECT local_wake_date date, start_ms startMs, end_ms endMs, stage, timezone
      FROM health_sleep_segments WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date,start_ms,hk_uuid`, from, to);
    for (const [date, group] of groupBy(segments, s => s.date)) {
      const d = day(date), cluster = extractPrimarySleepCluster(group);
      d.values.delete("sleep_midpoint"); // An aggregate spanning a nap and nighttime sleep is not a primary cluster.
      d.values.delete("sleep_dur");
      if (cluster) {
        d.values.set("sleep_midpoint", getLocalMinuteOfDay(cluster.midpointMs, cluster.timezone));
        d.values.set("sleep_dur", cluster.totalAsleepSec / 60);
        d.timezone = cluster.timezone;
      }
    }
  }
  return days;
}
const floors = { rhr: 1.5, hrv_ln: 0.12, resp_rate: 0.6, wrist_temp: 0.18, sleep_dur: 30, sleep_midpoint: 15 };
const physiologicalKeys = { rhr: "resting_heart_rate_bpm", hrv_ln: "hrv_sdnn_ms", resp_rate: "respiratory_rate_rpm",
  wrist_temp: "sleeping_wrist_temp_c", sleep_dur: "sleep_dur", sleep_midpoint: "sleep_midpoint" };
function physiological(day: Day | undefined, metric: keyof typeof floors) {
  const v = day?.values.get(physiologicalKeys[metric]);
  return v === undefined ? null : metric === "hrv_ln" ? (v > 0 ? Math.log(v) : null) : v;
}
function graceDates(days: Map<string, Day>, dates: readonly string[]) {
  return detectTimezoneGraceDates(new Map([...days].flatMap(([d, row]) => row.timezone ? [[d, row.timezone] as const] : [])), dates);
}
function loadCardio(db: DatabaseSync, from: string, to: string, heart = true, body = true) {
  type Workout = CardioWorkout & { id: string; date: string; maxHr: number | null };
  const hrFields = heart ? "avg_hr_bpm avgHrBpm, max_hr_bpm maxHr" : "NULL avgHrBpm, NULL maxHr";
  const workouts = rows<Workout>(db, `SELECT hk_uuid id, local_date date, activity_type activityType, duration_sec durationSec,
    ${hrFields} FROM health_workouts WHERE local_date BETWEEN ? AND ? ORDER BY local_date,start_ms,hk_uuid`, from, to);
  const points = heart ? rows<HrPoint & { id: string; date: string }>(db, `SELECT workout_hk_uuid id, local_date date, offset_sec offsetSec, hr_bpm hrBpm
    FROM health_workout_hr_samples WHERE local_date BETWEEN ? AND ? ORDER BY local_date,workout_hk_uuid,offset_sec`, from, to) : [];
  const first = db.prepare(`SELECT MIN(local_date) d FROM health_workouts WHERE duration_sec>0 AND activity_type NOT IN (${placeholders(nonCardio)})`).get(...nonCardio)?.d;
  const birthYear = body && heart ? db.prepare(`SELECT birth_year FROM health_characteristics
    WHERE birth_year IS NOT NULL ORDER BY updated_at DESC,source_device_id LIMIT 1`).get()?.birth_year : undefined;
  return { workouts: groupBy(workouts, w => w.date), curves: groupBy(points, p => p.id), dailyHr: groupBy(points, p => p.date),
    first: first as string | null, birthYear: birthYear as number | undefined, heart };
}
function loadStrength(db: DatabaseSync, from: string, to: string) {
  const strength = rows<{ date: string; load: number }>(db, `SELECT date,SUM(load) load FROM (
    SELECT s.local_date date, CASE WHEN COUNT(t.id)=0 THEN COALESCE(s.total_hard_sets,0)*COALESCE(s.rpe,7.5)
    ELSE SUM(CASE WHEN t.completed=1 AND t.set_type!='warmup' THEN COALESCE(t.rpe,s.rpe,7.5) ELSE 0 END) END load
    FROM health_training_sessions s LEFT JOIN health_training_exercises e ON e.session_id=s.id LEFT JOIN health_training_sets t ON t.exercise_id=e.id
    WHERE s.local_date BETWEEN ? AND ? AND COALESCE(s.fusion_method,'')!='mirror_dedup' GROUP BY s.id) GROUP BY date`, from, to);
  const first = db.prepare("SELECT MIN(local_date) d FROM health_training_sessions WHERE COALESCE(fusion_method,'')!='mirror_dedup'").get()?.d;
  return { loads: new Map(strength.map(r => [r.date, r.load])), first: first as string | null };
}
function estimatedPeak(training: ReturnType<typeof loadCardio>, window: string[], year: number) {
  const samples = window.flatMap(d => training.dailyHr.get(d)?.map(p => p.hrBpm) ?? []);
  return computeEstimatedMaxHrBpm(samples, training.birthYear, year) ??
    computeEstimatedMaxHrBpm(window.flatMap(d => training.workouts.get(d)?.flatMap(w => w.maxHr ?? []) ?? []), training.birthYear, year);
}
function cardioRatio(training: ReturnType<typeof loadCardio>, date: string, window: string[], restingHr: number) {
  const year = Number(date.slice(0, 4));
  const maxHr = (training.heart ? estimatedPeak(training, window, year) : undefined) ??
    (training.birthYear === undefined ? 190 : 208 - 0.7 * clamp(year - training.birthYear, 10, 110));
  const cardio = new Map<string, number>();
  for (const d of window.slice(0, 28)) for (const w of training.workouts.get(d) ?? []) {
    const load = computeWorkoutCardioLoad(w, training.curves.get(w.id) ?? [], restingHr, maxHr);
    if (load > 0) cardio.set(d, (cardio.get(d) ?? 0) + load);
  }
  return computeAcwrFromDailyLoads(cardio, date, { earliestObservedDate: training.first ?? undefined, minCoverageDays: 14, minActiveDays28d: 4 }).acwr;
}
function difference(metric: Metric, value: number | null, mean: number | null) {
  return value === null || mean === null ? null : metric === "sleep_midpoint" ? signedCircularDiffMinutes(value, mean) : value - mean;
}
function rolling(metric: keyof typeof floors, prior: (Day | undefined)[], today?: Day) {
  const values = prior.map(d => physiological(d, metric)), valueToday = physiological(today, metric);
  function stats(length: number) {
    const window = values.slice(0, length).filter(v => v !== null);
    if (metric !== "sleep_midpoint") return computeLinearRollingStats(window, floors[metric]);
    const { meanMin: mean, circularSdMin: sd, count } = computeCircularSleepStats(window, floors[metric]);
    return { mean, sd, count };
  }
  const week = stats(7), month = stats(30), quarter = stats(90), delta = difference(metric, valueToday, month.mean);
  return { valueToday, mean7d: week.mean, mean30d: month.mean, sd30d: month.sd, mean90d: quarter.mean, sd90d: quarter.sd,
    zScore30d: month.count >= 7 && month.sd !== null && delta !== null ? delta / month.sd : null, validDays30d: month.count };
}
const hasData = (e: Pick<Entry, "valueToday" | "mean7d" | "mean30d" | "mean90d">) => [e.valueToday, e.mean7d, e.mean30d, e.mean90d].some(x => x !== null);
export function recomputeBaselinesForDates(db: DatabaseSync, localDates: readonly string[], now = Date.now()) {
  const recomputedDates = [...new Set(localDates.map(d => shiftLocalDate(d, 0)))].sort(), deletedDates: string[] = [];
  let upsertedRows = 0;
  if (!recomputedDates.length) return { recomputedDates, upsertedRows, deletedDates };
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("Invalid baseline timestamp");
  return inTransaction(db, () => {
    const from = shiftLocalDate(recomputedDates[0]!, -90), to = recomputedDates.at(-1)!;
    const days = loadDays(db, from, to, APPLE_HEALTH_ALL_CATEGORIES), grace = graceDates(days, recomputedDates);
    const cardio = loadCardio(db, from, to), strength = loadStrength(db, from, to);
    const upsert = db.prepare(`INSERT INTO health_baselines(local_date,metric,value_today,mean_7d,mean_30d,sd_30d,mean_90d,sd_90d,z_score_30d,valid_days_30d,tz_grace_active,computed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(local_date,metric) DO UPDATE SET value_today=excluded.value_today,mean_7d=excluded.mean_7d,mean_30d=excluded.mean_30d,
      sd_30d=excluded.sd_30d,mean_90d=excluded.mean_90d,sd_90d=excluded.sd_90d,z_score_30d=excluded.z_score_30d,valid_days_30d=excluded.valid_days_30d,
      tz_grace_active=excluded.tz_grace_active,computed_at=excluded.computed_at`);
    const remove = db.prepare("DELETE FROM health_baselines WHERE local_date=?");
    for (const date of recomputedDates) {
      const dates = datesEndingAt(date, 91), prior = dates.slice(1).map(d => days.get(d));
      const rhr = rolling("rhr", prior, days.get(date));
      const ratios = {
        cardio_acwr: cardioRatio(cardio, date, dates.slice(0, 90), rhr.mean30d ?? rhr.valueToday ?? 60),
        strength_acwr: computeAcwrFromDailyLoads(strength.loads, date, {
          earliestObservedDate: strength.first ?? undefined, minCoverageDays: 14, minActiveWeeks28d: 2,
        }).acwr,
      };
      const entries = APPLE_HEALTH_BASELINE_METRICS.map(metric => {
        if (metric === "cardio_acwr" || metric === "strength_acwr") return { metric, valueToday: ratios[metric],
          mean7d: null, mean30d: null, sd30d: null, mean90d: null, sd90d: null, zScore30d: null, validDays30d: 0 };
        return { metric, ...(metric === "rhr" ? rhr : rolling(metric, prior, days.get(date))) };
      });
      if (!entries.some(hasData)) {
        remove.run(date);
        deletedDates.push(date);
        continue;
      }
      for (const e of entries) upsert.run(date, e.metric, e.valueToday, e.mean7d, e.mean30d, e.sd30d, e.mean90d, e.sd90d,
        e.zScore30d, e.validDays30d, Number(grace.has(date)), now);
      upsertedRows += entries.length;
    }
    return { recomputedDates, upsertedRows, deletedDates };
  });
}

const entryColumns = `local_date localDate, metric, value_today valueToday, mean_7d mean7d, mean_30d mean30d, sd_30d sd30d,
  mean_90d mean90d, sd_90d sd90d, z_score_30d zScore30d, valid_days_30d validDays30d, tz_grace_active tzGraceActive, computed_at computedAt`;
type EntryRow = Omit<Entry, "tzGraceActive"> & { tzGraceActive: number };
function resolveDate(db: DatabaseSync, asOfDate?: string): string {
  const latest = asOfDate ?? db.prepare("SELECT MAX(local_date) d FROM health_baselines").get()?.d;
  return latest == null ? new Date().toISOString().slice(0, 10) : shiftLocalDate(String(latest), 0);
}
function readEntries(db: DatabaseSync, from: string, to: string, metrics: readonly Metric[] = APPLE_HEALTH_BASELINE_METRICS): Entry[] {
  if (!metrics.length) return [];
  return rows<EntryRow>(db, `SELECT ${entryColumns} FROM health_baselines WHERE local_date BETWEEN ? AND ? AND metric IN
    (${placeholders(metrics)}) ORDER BY local_date DESC,metric ASC`, from, to, ...metrics).map(r => ({ ...r, tzGraceActive: Boolean(r.tzGraceActive) }));
}
export type RecoverySignal = "optimal" | "normal" | "strained" | "insufficient_data";
export interface HealthRecoveryAssessment {
  recoverySignal: RecoverySignal;
  anomalyStreakDays: number;
  anomalyReasons: string[];
  tzGraceActive: boolean;
  jetLagSuppressed: boolean;
  anomalies: AppleHealthBaselineAnomaly[];
}
function breach(e: Pick<Entry, "metric" | "valueToday" | "mean30d" | "validDays30d" | "zScore30d">): boolean {
  const v = e.valueToday, z = e.zScore30d;
  if (v === null) return false;
  if (e.metric === "cardio_acwr" || e.metric === "strength_acwr") return v > 1.5;
  if (e.metric === "sleep_dur") return v < 360 || (e.validDays30d >= 7 && e.mean30d !== null && v < e.mean30d - 60);
  if (e.validDays30d < 7 || z === null) return false;
  if (e.metric === "rhr") return z >= 1.5 && e.mean30d !== null && v - e.mean30d >= 4;
  if (e.metric === "hrv_ln") return z <= -1.5;
  return (e.metric === "resp_rate" || e.metric === "wrist_temp") && z >= 1.8;
}
function assessEntries(db: DatabaseSync, date: string, today: Entry[], tzGraceActive = today.some(e => e.tzGraceActive),
  projectCardio?: (date: string) => number | null): HealthRecoveryAssessment {
  const history = db.prepare(`SELECT ${entryColumns} FROM health_baselines WHERE metric=? AND local_date<? ORDER BY local_date DESC`);
  const anomalies: AppleHealthBaselineAnomaly[] = [];
  for (const e of today) {
    const load = e.metric === "cardio_acwr" || e.metric === "strength_acwr";
    if ((!load && tzGraceActive) || !breach(e)) continue;
    let streakDays = 1;
    for (const raw of history.iterate(e.metric, date)) {
      const previous = raw as EntryRow;
      if (previous.localDate !== shiftLocalDate(date, -streakDays)) break;
      if (projectCardio && e.metric === "cardio_acwr" && previous.valueToday !== null) previous.valueToday = projectCardio(previous.localDate);
      if (!breach(previous)) break;
      streakDays++;
    }
    if (streakDays >= (load ? 1 : e.metric === "sleep_dur" ? 3 : 2)) anomalies.push({
      metric: e.metric, localDate: date, streakDays, direction: e.metric === "hrv_ln" || e.metric === "sleep_dur" ? "low" : "high",
    });
  }
  const enough = today.some(e => e.metric in floors && e.metric !== "sleep_midpoint" && e.valueToday !== null && e.validDays30d >= 7);
  const byMetric = new Map(today.filter(e => e.valueToday !== null).map(e => [e.metric, e]));
  const z = (metric: Metric) => byMetric.get(metric)?.zScore30d ?? 0;
  const sleep = byMetric.get("sleep_dur"), minutes = sleep?.valueToday;
  const strainedToday = z("rhr") >= 1 || z("hrv_ln") <= -1 || z("wrist_temp") >= 1.2 || z("resp_rate") >= 1.2 || (minutes != null && minutes < 360);
  const positive = z("hrv_ln") >= 0.5 || z("rhr") <= -0.5 || (minutes != null && minutes >= 420 && minutes >= (sleep?.mean30d ?? 0));
  const recoverySignal = !enough ? "insufficient_data" : anomalies.length ? "strained" : positive && !strainedToday ? "optimal" : "normal";
  return { recoverySignal, anomalyStreakDays: Math.max(0, ...anomalies.map(a => a.streakDays)), anomalyReasons: anomalies.map(a => `${a.metric}_${a.direction}`),
    tzGraceActive, jetLagSuppressed: tzGraceActive, anomalies };
}
export function assessHealthRecovery(db: DatabaseSync, asOfDate?: string, allowedMetrics?: readonly Metric[]): HealthRecoveryAssessment {
  return inTransaction(db, () => {
    const date = resolveDate(db, asOfDate);
    return assessEntries(db, date, readEntries(db, date, date, allowedMetrics));
  }, true);
}
export function queryHealthBaselines(db: DatabaseSync, options: { asOfDate?: string; metrics?: readonly Metric[]; days?: number } = {}): AppleHealthBaselines {
  return inTransaction(db, () => {
    const asOfDate = resolveDate(db, options.asOfDate), days = options.days ?? 1;
    if (!Number.isInteger(days) || days < 1) throw new RangeError("Invalid baseline day count");
    const entries = readEntries(db, shiftLocalDate(asOfDate, 1 - days), asOfDate, options.metrics);
    const { anomalies, tzGraceActive } = assessEntries(db, asOfDate, entries.filter(e => e.localDate === asOfDate));
    return AppleHealthBaselinesSchema.parse({ asOfDate, entries, anomalies, tzGraceActive });
  }, true);
}

const baselineCategory: Record<Metric, Category> = { rhr: "heart", hrv_ln: "heart", resp_rate: "vitals", wrist_temp: "vitals",
  sleep_dur: "sleep", sleep_midpoint: "sleep", cardio_acwr: "workouts", strength_acwr: "workouts" };
// A stored ratio can encode an ungranted resting HR or age. Re-evaluate it and its streak with the same grants.
function digestCalibration(db: DatabaseSync, allowed: Set<Category>) {
  let cache: { from: string; to: string; cardio: ReturnType<typeof loadCardio>; days: Map<string, Day> } | undefined;
  function sources(date: string) {
    if (!cache || date < cache.from || date > cache.to) {
      const from = shiftLocalDate(date, -27), heart = allowed.has("heart");
      cache = { from, to: date, cardio: loadCardio(db, shiftLocalDate(from, -89), date, heart, allowed.has("body")),
        days: heart ? loadDays(db, shiftLocalDate(from, -30), date, ["heart"]) : new Map() };
    }
    return cache;
  }
  return {
    ratio(date: string) {
      const { days, cardio } = sources(date), window = datesEndingAt(date, 90);
      const priorRhr = window.slice(1, 31).flatMap(d => days.get(d)?.values.get("resting_heart_rate_bpm") ?? []);
      const rhr = computeLinearRollingStats(priorRhr, 0).mean ?? days.get(date)?.values.get("resting_heart_rate_bpm") ?? 60;
      return cardioRatio(cardio, date, window, rhr);
    },
    maxHr(date: string) { return estimatedPeak(sources(date).cardio, datesEndingAt(date, 90), Number(date.slice(0, 4))); },
  };
}
function digestProfile(db: DatabaseSync, allowed: Set<Category>, ageFreeMaxHr: () => number | undefined) {
  const row = db.prepare("SELECT subjective_json,objective_json FROM health_profile WHERE id=1").get();
  const obj = HealthProfileObjectiveSchema.parse({ recomputedAt: 0, ...JSON.parse(String(row?.objective_json ?? "{}")) });
  const sub = HealthProfileSubjectiveSchema.parse({ goals: [], injuries: [], preferredActivities: [], customNotes: [], ...JSON.parse(String(row?.subjective_json ?? "{}")) });
  if (allowed.has("heart") && !allowed.has("body") && obj.estimatedMaxHrBpm !== undefined) obj.estimatedMaxHrBpm = ageFreeMaxHr();
  const fields = { body: ["birthYear", "biologicalSex", "latestWeightKg", "latestHeightCm", "latestBmi", "latestBodyFatPct"],
    heart: ["estimatedMaxHrBpm", "rhrBaseline30d", "hrvBaseline30d"], sleep: ["sleepMidpointBaseline30d"],
    workouts: ["weeklyCardioMinutesAvg4w", "weeklyHardSetsByMuscle4w", "keyLiftE1rmKg"] } as const;
  const objective: Partial<Omit<HealthProfileObjective, "recomputedAt">> = Object.fromEntries(Object.entries(fields).filter(([c]) => allowed.has(c as Category))
    .flatMap(([, keys]) => keys.flatMap(k => obj[k] === undefined ? [] : [[k, obj[k]]])));
  // Goals, injuries, training split and activity names can all contain unrestricted, cross-category text.
  const subjective = { ...(allowed.size === APPLE_HEALTH_ALL_CATEGORIES.length ? {
    activeGoals: sub.goals.filter(g => g.status === "active"), activeInjuries: sub.injuries.filter(i => i.status !== "resolved"),
    preferredActivities: sub.preferredActivities, ...(sub.trainingSplit === undefined ? {} : { trainingSplit: sub.trainingSplit }),
  } : {}), ...(allowed.has("sleep") && sub.sleepPreference ? { sleepPreference: sub.sleepPreference } : {}) };
  return { objective, subjective };
}
function bodyToday(db: DatabaseSync, date: string) {
  const body = new Map(rows<{ metric: string; value: number }>(db, `SELECT metric,value FROM (
    SELECT metric,value,ROW_NUMBER() OVER(PARTITION BY metric ORDER BY measured_at_ms DESC,hk_uuid DESC) rank
    FROM health_body_samples WHERE local_date=?) WHERE rank=1`, date).map(r => [r.metric, r.value]));
  const weightKg = body.get("body_mass_kg") ?? null, heightCm = body.get("height_cm") ?? null;
  return { weightKg, heightCm, bodyFatPct: body.get("body_fat_pct") ?? null, leanBodyMassKg: body.get("lean_body_mass_kg") ?? null,
    bmi: body.get("bmi") ?? (weightKg !== null && heightCm !== null && heightCm > 0 ? Math.round(10 * weightKg / (heightCm / 100) ** 2) / 10 : null) };
}
type Rings = Omit<AppleHealthActivitySummaryInput, "localDate" | "computedAt">;
function activityRings(db: DatabaseSync, date: string): Rings | null {
  const ring = db.prepare(`SELECT move_mode moveMode, active_energy_kcal activeEnergyKcal, active_energy_goal activeEnergyGoal, move_time_min moveTimeMin,
    move_time_goal moveTimeGoal, exercise_min exerciseMin, exercise_goal exerciseGoal, stand_hours standHours, stand_goal standGoal, is_paused isPaused
    FROM health_activity_summaries WHERE local_date=? ORDER BY computed_at DESC,source_device_id LIMIT 1`).get(date) as
    (Omit<Rings, "isPaused"> & { isPaused: number }) | undefined;
  return ring ? { ...ring, isPaused: Boolean(ring.isPaused) } : null;
}
type DigestWorkout = { localDate: string; activityType: string; durationSec: number; activeEnergyKcal: number | null;
  distanceM: number | null; avgHrBpm?: number | null; maxHrBpm?: number | null };
function recentWorkouts(db: DatabaseSync, date: string, allowHeart: boolean) {
  return rows<DigestWorkout>(db, `SELECT local_date localDate, activity_type activityType, duration_sec durationSec, active_energy_kcal activeEnergyKcal,
    distance_m distanceM${allowHeart ? ",avg_hr_bpm avgHrBpm,max_hr_bpm maxHrBpm" : ""} FROM health_workouts
    WHERE local_date BETWEEN ? AND ? ORDER BY local_date DESC,start_ms DESC,hk_uuid DESC LIMIT 10`, shiftLocalDate(date, -6), date);
}
export function buildDailyHealthDigest(db: DatabaseSync, date: string, allowedCategories: readonly Category[]) {
  const allowed = new Set(allowedCategories.filter(c => APPLE_HEALTH_ALL_CATEGORIES.includes(c)));
  return inTransaction(db, () => {
    const days = loadDays(db, shiftLocalDate(date, -30), date, [...allowed]), day = days.get(date), night = day?.night;
    const value = (key: string) => day?.values.get(key) ?? null;
    const priorValues = (key: string, n: number) => Array.from({ length: n }, (_, i) => days.get(shiftLocalDate(date, -i - 1))?.values.get(key)).filter(v => v !== undefined);
    const temp = value("sleeping_wrist_temp_c"), median = computeMedian(priorValues("sleeping_wrist_temp_c", 30)), midpoint = value("sleep_midpoint");
    const today = {
      ...(allowed.has("activity") && { activity: { steps: value("steps"), activeEnergyKcal: value("active_energy_kcal"), basalEnergyKcal: value("basal_energy_kcal"),
        distanceWalkingRunningM: value("distance_walking_running_m"), flightsClimbed: value("flights_climbed"), exerciseMin: value("exercise_minutes"),
        standMin: value("stand_minutes"), rings: activityRings(db, date) } }),
      ...(allowed.has("heart") && { heart: { rhrBpm: value("resting_heart_rate_bpm"), hrvMs: value("hrv_sdnn_ms"), vo2Max: value("vo2_max"),
        avgHrBpm: value("heart_rate_bpm"), walkingAvgHrBpm: value("walking_heart_rate_avg_bpm"), hrRecovery1mBpm: value("hr_recovery_1m_bpm") } }),
      ...(allowed.has("vitals") && { vitals: { respRate: value("respiratory_rate_rpm"), spo2Pct: value("spo2_pct"),
        spo2Avg7d: computeLinearRollingStats(priorValues("spo2_pct", 7), 0).mean, spo2Avg30d: computeLinearRollingStats(priorValues("spo2_pct", 30), 0).mean,
        wristTempC: temp, wristTempMedian30d: median, wristTempDeltaC: temp !== null && median !== null ? temp - median : null,
        bpSystolicMmhg: value("bp_systolic_mmhg"), bpDiastolicMmhg: value("bp_diastolic_mmhg"), bloodGlucoseMgDl: value("blood_glucose_mg_dl") } }),
      ...(allowed.has("sleep") && { sleep: { totalAsleepMin: night ? night.totalAsleepSec / 60 : value("sleep_dur"), deepMin: night?.deepMin ?? null,
        remMin: night?.remMin ?? null, coreMin: night?.coreMin ?? null, efficiencyPct: night?.efficiencyPct ?? null,
        midpointLocalTime: midpoint === null ? null : formatMinutesAsLocalTime(midpoint) } }),
      ...(allowed.has("body") && { body: bodyToday(db, date) }),
      ...(allowed.has("lifestyle") && { lifestyle: { daylightMin: value("daylight_minutes"), mindfulMin: value("mindful_minutes"),
        waterMl: value("dietary_water_ml"), stateOfMind: value("state_of_mind_valence") } }),
    };
    const metrics = APPLE_HEALTH_BASELINE_METRICS.filter(m => allowed.has(baselineCategory[m]));
    const calibration = digestCalibration(db, allowed);
    const projectCardio = allowed.has("heart") && allowed.has("body") ? undefined : calibration.ratio;
    const selected = readEntries(db, date, date, metrics).filter(hasData).map(e =>
      e.metric === "cardio_acwr" && e.valueToday !== null && projectCardio ? { ...e, valueToday: projectCardio(date) } : e);
    // Computation timestamps, empty sibling rows and travel flags can reflect writes to an ungranted category.
    const tzGraceActive = allowed.size === APPLE_HEALTH_ALL_CATEGORIES.length ? selected.some(e => e.tzGraceActive) : graceDates(days, [date]).has(date);
    const entries = selected.map(({ computedAt, ...e }) => ({ ...e, tzGraceActive,
      delta7d: difference(e.metric, e.valueToday, e.mean7d), delta30d: difference(e.metric, e.valueToday, e.mean30d) }));
    return { date, allowedCategories: [...allowed], today, baselines: { entries, recovery: assessEntries(db, date, selected, tzGraceActive, projectCardio) },
      ...(allowed.has("workouts") && { recentWorkouts: recentWorkouts(db, date, allowed.has("heart")) }),
      profile: digestProfile(db, allowed, () => calibration.maxHr(date)) };
  }, true);
}
export type DailyHealthDigest = ReturnType<typeof buildDailyHealthDigest>;
