import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  APPLE_HEALTH_ALL_CATEGORIES, APPLE_HEALTH_BASELINE_METRICS, APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2,
  AppleHealthBaselinesSchema, HealthProfileObjectiveSchema, HealthProfileSubjectiveSchema,
  type AppleHealthActivitySummaryInput, type AppleHealthAllCategory, type AppleHealthBaselineAnomaly,
  type AppleHealthBaselineEntry, type AppleHealthBaselines, type AppleHealthBaselineMetric,
  type AppleHealthDailyMetricKeyV2, type HealthProfileObjective,
} from "@kulo/protocol";
import { excludedSet, groupBy, inHealthTransaction, placeholders, upsertSql } from "./apple-health-schema.js";

const DAY_MS = 86_400_000, TAU = 2 * Math.PI;
const wrap = (n: number, m: number) => ((n % m) + m) % m;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi));

export function shiftLocalDate(localDate: string, deltaDays: number): string {
  const ms = Date.parse(`${localDate}T00:00:00Z`);
  if (!/^\d{4}-\d\d-\d\d$/.test(localDate) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== localDate || !Number.isInteger(deltaDays)) {
    throw new RangeError("Invalid local date");
  }
  const shifted = new Date(ms + deltaDays * DAY_MS).toISOString().split("T")[0]!;
  if (shifted.length !== 10) throw new RangeError("Date outside four-digit year range");
  return shifted;
}

const datesEndingAt = (date: string, n: number) => Array.from({ length: n }, (_, i) => shiftLocalDate(date, -i));
const offsets = new Map<string, Intl.DateTimeFormat>();

export function getTimezoneOffsetMinutes(timezone: string, epochMs: number): number {
  let fmt = offsets.get(timezone);
  if (!fmt) {
    try { fmt = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" }); }
    catch (err) { if (err instanceof RangeError) return 0; throw err; }
    offsets.set(timezone, fmt);
  }
  const m = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(fmt.formatToParts(epochMs).find((p) => p.type === "timeZoneName")?.value ?? "");
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]) + Number(m[4] ?? 0) / 60) : 0;
}

export const getLocalMinuteOfDay = (epochMs: number, tz: string) => wrap(Math.floor(epochMs / 60_000 + getTimezoneOffsetMinutes(tz, epochMs)), 1440);
export function formatMinutesAsLocalTime(minutes: number): string {
  if (!Number.isFinite(minutes)) throw new RangeError("Invalid local time");
  const m = wrap(Math.round(minutes), 1440);
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

export function detectTimezoneGraceDates(dailyTimezones: ReadonlyMap<string, string>, targetDates: readonly string[]): Set<string> {
  const grace = new Set<string>(), targets = new Set(targetDates);
  let prev: { date: string; offset: number } | undefined;
  for (const date of [...dailyTimezones.keys()].sort()) {
    const offset = getTimezoneOffsetMinutes(dailyTimezones.get(date)!, Date.parse(`${date}T12:00:00Z`));
    if (prev && prev.date >= shiftLocalDate(date, -7) && Math.abs(offset - prev.offset) >= 180) {
      for (let i = 0; i < 3; i++) { const d = shiftLocalDate(date, i); if (targets.has(d)) grace.add(d); }
    }
    prev = { date, offset };
  }
  return grace;
}

export function computeLinearRollingStats(values: readonly number[], sdFloor: number) {
  const count = values.length;
  if (!count) return { mean: null, sd: null, count };
  const mean = values.reduce((a, b) => a + b, 0) / count;
  const sd = count < 2 ? null : Math.max(sdFloor, Math.sqrt(values.reduce((s, x) => s + (x - mean) ** 2, 0) / (count - 1)));
  return { mean, sd, count };
}
export function computeMedian(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b), mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
export function computeQuantile(values: readonly number[], q: number): number | null {
  if (!Number.isFinite(q) || q < 0 || q > 1) throw new RangeError("Invalid quantile");
  return [...values].sort((a, b) => a - b)[Math.floor(q * (values.length - 1))] ?? null;
}
export function computeEstimatedMaxHrBpm(hrSamples: readonly number[], birthYear: number | undefined, refYear: number): number | undefined {
  const peak = computeQuantile(hrSamples.filter((hr) => hr > 30 && hr <= 260), 0.995);
  const ceiling = birthYear === undefined ? 210 : clamp(208 - 0.7 * clamp(refYear - birthYear, 10, 110) + 15, 130, 220);
  return peak === null ? undefined : Math.round(clamp(peak, 100, ceiling));
}

type SleepSegment = { startMs: number; endMs: number; stage: string; timezone: string };
type SleepCluster = { startMs: number; endMs: number; totalAsleepSec: number; midpointMs: number; timezone: string };
const ASLEEP = new Set(["asleep_core", "asleep_deep", "asleep_rem", "asleep_unspecified"]);
export const signedCircularDiffMinutes = (valueMin: number, meanMin: number): number => wrap(valueMin - meanMin + 720, 1440) - 720;

export function extractPrimarySleepCluster(segments: readonly SleepSegment[]): SleepCluster | null {
  const sorted = segments.filter((s) => ASLEEP.has(s.stage) && s.endMs > s.startMs)
    .sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs || a.timezone.localeCompare(b.timezone));
  const clusters: SleepCluster[] = [];
  for (const { startMs, endMs, timezone } of sorted) {
    const last = clusters.at(-1);
    if (!last || startMs - last.endMs > 90 * 60_000) clusters.push({ startMs, endMs, timezone, totalAsleepSec: (endMs - startMs) / 1000, midpointMs: 0 });
    else { last.totalAsleepSec += Math.max(0, endMs - Math.max(startMs, last.endMs)) / 1000; last.endMs = Math.max(last.endMs, endMs); }
  }
  const dist = (c: SleepCluster) => Math.abs(signedCircularDiffMinutes(getLocalMinuteOfDay(c.midpointMs, c.timezone), 180));
  let best: SleepCluster | null = null;
  for (const c of clusters) {
    c.midpointMs = Math.round((c.startMs + c.endMs) / 2);
    if (c.totalAsleepSec >= 10_800 && (
      !best || c.totalAsleepSec > best.totalAsleepSec || (c.totalAsleepSec === best.totalAsleepSec && dist(c) < dist(best))
    )) best = c;
  }
  return best;
}

export function computeCircularSleepStats(midpointsMin: readonly number[], sdFloorMin = 15) {
  const count = midpointsMin.length;
  const sin = midpointsMin.reduce((s, m) => s + Math.sin(m * TAU / 1440), 0) / count;
  const cos = midpointsMin.reduce((s, m) => s + Math.cos(m * TAU / 1440), 0) / count;
  const r = Math.hypot(sin, cos);
  if (!count || r < 1e-9) return { meanMin: null, circularSdMin: null, count };
  return {
    meanMin: wrap(Math.atan2(sin, cos) * 1440 / TAU, 1440), count,
    circularSdMin: count < 2 ? null : Math.max(sdFloorMin, Math.sqrt(-2 * Math.log(clamp(r, 1e-12, 1))) * 1440 / TAU),
  };
}

type NightInterval = { startMs: number | null; endMs: number | null; totalAsleepSec: number; timezone: string | null };
const coldMidpoint = (n?: NightInterval) =>
  !n || n.startMs === null || n.endMs === null || n.endMs <= n.startMs || n.totalAsleepSec < 10_800
    ? null : getLocalMinuteOfDay(Math.round((n.endMs + n.startMs) / 2), n.timezone ?? "UTC");
export function getNightMidpointMinutes(segments: readonly SleepSegment[], night?: NightInterval): number | null {
  const cl = extractPrimarySleepCluster(segments);
  return cl ? getLocalMinuteOfDay(cl.midpointMs, cl.timezone) : segments.length ? null : coldMidpoint(night);
}

const NON_CARDIO = ["traditional_strength_training", "functional_strength_training", "strength_training", "weight_training",
  "core_training", "flexibility", "mind_and_body", "yoga", "pilates"];
export const isCardioActivity = (activityType: string): boolean => !NON_CARDIO.includes(activityType);

type HrPoint = { offsetSec: number; hrBpm: number };
type CardioWorkout = { activityType: string; durationSec: number; avgHrBpm?: number | null };
export function computeWorkoutCardioLoad(workout: CardioWorkout, hrSamples: readonly HrPoint[], rhrBpm: number, maxHrBpm: number): number {
  const { durationSec, avgHrBpm } = workout;
  if (durationSec <= 0 || !isCardioActivity(workout.activityType)) return 0;
  const zone = (hr: number) => {
    const hrr = clamp((hr - rhrBpm) / Math.max(30, maxHrBpm - rhrBpm), 0, 1);
    return hrr < 0.6 ? 1 : hrr < 0.7 ? 2 : hrr < 0.8 ? 3 : hrr < 0.9 ? 4 : 5;
  };
  const pts = hrSamples.filter((p) => p.hrBpm > 0 && Number.isFinite(p.hrBpm) && p.offsetSec >= 0 && p.offsetSec <= durationSec)
    .sort((a, b) => a.offsetSec - b.offsetSec);
  if (!pts.length) return (durationSec / 60) * (avgHrBpm && avgHrBpm > 0 && Number.isFinite(avgHrBpm) ? zone(avgHrBpm) : 1.5);
  return pts.reduce((sum, p, i) => sum + ((pts[i + 1]?.offsetSec ?? durationSec) - (i ? p.offsetSec : 0)) / 60 * zone(p.hrBpm), 0);
}

type Coverage = { minActiveDays28d?: number; minActiveWeeks28d?: number; minCoverageDays: number; earliestObservedDate?: string };
export function computeAcwrFromDailyLoads(dailyLoads: ReadonlyMap<string, number>, targetDate: string, opts: Coverage) {
  let acute = 0, chronic = 0, activeDays28d = 0, first: string | undefined;
  const weeks = new Set<number>();
  for (let i = 0; i < 28; i++) {
    const d = shiftLocalDate(targetDate, -i), load = dailyLoads.get(d);
    if (load === undefined) continue;
    first = d; chronic += load;
    if (i < 7) acute += load;
    if (load > 0) { activeDays28d++; weeks.add(Math.floor(i / 7)); }
  }
  if (opts.earliestObservedDate && opts.earliestObservedDate <= targetDate) first = opts.earliestObservedDate;
  const coverage = first ? (Date.parse(targetDate) - Date.parse(first)) / DAY_MS + 1 : 0;
  const valid = chronic > 0 && coverage >= opts.minCoverageDays && activeDays28d >= (opts.minActiveDays28d ?? 0) && weeks.size >= (opts.minActiveWeeks28d ?? 0);
  return { acwr: valid ? (acute / 7) / (chronic / 28) : null, acute7d: first ? acute / 7 : null, chronic28d: first ? chronic / 28 : null, activeDays28d };
}

type Category = AppleHealthAllCategory;
type Metric = AppleHealthBaselineMetric;
type Entry = AppleHealthBaselineEntry;
const rows = <T>(db: DatabaseSync, sql: string, ...p: SQLInputValue[]): T[] => db.prepare(sql).all(...p) as T[];

export const DAILY_SOURCE_ORDER_SQL = [
  "CASE priority_kind WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3 WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 ELSE 0 END DESC",
  "COALESCE(sample_count, 0) DESC, updated_at DESC, source_device_id ASC",
].join(", ");
export const BASELINE_CATEGORY: Record<Metric, Category> = {
  rhr: "heart", hrv_ln: "heart", resp_rate: "vitals", wrist_temp: "vitals",
  sleep_dur: "sleep", sleep_midpoint: "sleep", cardio_acwr: "workouts", strength_acwr: "workouts",
};

type Night = NightInterval & {
  date: string; coreMin: number; deepMin: number; remMin: number;
  efficiencyPct: number | null; resp: number | null; spo2: number | null; temp: number | null;
};
type Day = { values: Map<string, number>; timezone?: string; night?: Night };

function loadDays(db: DatabaseSync, from: string, to: string, categories: readonly Category[]) {
  const days = new Map<string, Day>();
  const day = (d: string) => { let v = days.get(d); if (!v) days.set(d, (v = { values: new Map() })); return v; };
  type Daily = {
    date: string; metric: AppleHealthDailyMetricKeyV2; category: Category;
    timezone: string; sum: number | null; avg: number | null; latest: number | null;
  };
  for (const r of rows<Daily>(db, `SELECT local_date date, metric, category, timezone, sum_value sum, avg_value avg, latest_value latest FROM
    (SELECT *, ROW_NUMBER() OVER (PARTITION BY local_date,metric ORDER BY ${DAILY_SOURCE_ORDER_SQL}) rank FROM health_daily_metrics
    WHERE local_date BETWEEN ? AND ? AND category IN (${placeholders(categories.length)}))
    WHERE rank=1 ORDER BY local_date, ${DAILY_SOURCE_ORDER_SQL}, metric`, from, to, ...categories)) {
    const def = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[r.metric];
    if (def?.category !== r.category) continue;
    const d = day(r.date), v = def.isCumulative ? r.sum ?? r.latest ?? r.avg : r.avg ?? r.latest ?? r.sum;
    if (v !== null) d.values.set(r.metric, v);
    d.timezone ??= r.timezone;
  }
  const sleep = categories.includes("sleep"), vitals = categories.includes("vitals");
  if (!sleep && !vitals) return days;
  for (const n of rows<Night>(db, `SELECT local_wake_date date, sleep_start_ms startMs, sleep_end_ms endMs, total_asleep_sec totalAsleepSec,
    primary_timezone timezone, core_sec/60.0 coreMin, deep_sec/60.0 deepMin, rem_sec/60.0 remMin, efficiency_pct efficiencyPct,
    avg_resp_rate resp, avg_spo2_pct spo2, wrist_temp_c temp FROM health_sleep_nights WHERE local_wake_date BETWEEN ? AND ?`, from, to)) {
    if (!sleep && n.resp === null && n.spo2 === null && n.temp === null) continue;
    const d = day(n.date);
    if (vitals) for (const [k, v] of [["respiratory_rate_rpm", n.resp], ["spo2_pct", n.spo2], ["sleeping_wrist_temp_c", n.temp]] as const) {
      if (v !== null && !d.values.has(k)) d.values.set(k, v);
    }
    if (sleep) { d.night = n; d.values.set("sleep_dur", n.totalAsleepSec / 60); const mid = coldMidpoint(n); if (mid !== null) d.values.set("sleep_midpoint", mid); }
    if (n.timezone) d.timezone = n.timezone;
  }
  if (sleep) {
    const segs = rows<SleepSegment & { date: string }>(db, `SELECT local_wake_date date, start_ms startMs, end_ms endMs, stage, timezone
      FROM health_sleep_segments WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date,start_ms,hk_uuid`, from, to);
    for (const [date, grp] of groupBy(segs, (s) => s.date)) {
      const d = day(date), cl = extractPrimarySleepCluster(grp);
      d.values.delete("sleep_midpoint"); d.values.delete("sleep_dur");
      if (cl) {
        d.values.set("sleep_midpoint", getLocalMinuteOfDay(cl.midpointMs, cl.timezone));
        d.values.set("sleep_dur", cl.totalAsleepSec / 60);
        d.timezone = cl.timezone;
      }
    }
  }
  return days;
}

const FLOORS = { rhr: 1.5, hrv_ln: 0.12, resp_rate: 0.6, wrist_temp: 0.18, sleep_dur: 30, sleep_midpoint: 15 };
const PHYS_KEYS = {
  rhr: "resting_heart_rate_bpm", hrv_ln: "hrv_sdnn_ms", resp_rate: "respiratory_rate_rpm",
  wrist_temp: "sleeping_wrist_temp_c", sleep_dur: "sleep_dur", sleep_midpoint: "sleep_midpoint",
};
const physiological = (d: Day | undefined, m: keyof typeof FLOORS) => {
  const v = d?.values.get(PHYS_KEYS[m]);
  return v === undefined ? null : m === "hrv_ln" ? (v > 0 ? Math.log(v) : null) : v;
};
const graceDates = (days: Map<string, Day>, dates: readonly string[]) =>
  detectTimezoneGraceDates(new Map([...days].flatMap(([d, r]) => (r.timezone ? [[d, r.timezone] as const] : []))), dates);

function loadCardio(db: DatabaseSync, from: string, to: string, heart = true, body = true) {
  type W = CardioWorkout & { id: string; date: string; maxHr: number | null };
  const hrCols = heart ? "avg_hr_bpm avgHrBpm, max_hr_bpm maxHr" : "NULL avgHrBpm, NULL maxHr";
  const workouts = rows<W>(db, `SELECT hk_uuid id, local_date date, activity_type activityType, duration_sec durationSec, ${hrCols}
    FROM health_workouts WHERE local_date BETWEEN ? AND ? ORDER BY local_date,start_ms,hk_uuid`, from, to);
  const points = heart
    ? rows<HrPoint & { id: string; date: string }>(db, `SELECT workout_hk_uuid id, local_date date, offset_sec offsetSec, hr_bpm hrBpm
        FROM health_workout_hr_samples WHERE local_date BETWEEN ? AND ? ORDER BY local_date,workout_hk_uuid,offset_sec`, from, to)
    : [];
  const first = db.prepare(
    `SELECT MIN(local_date) d FROM health_workouts WHERE duration_sec>0 AND activity_type NOT IN (${placeholders(NON_CARDIO.length)})`,
  ).get(...NON_CARDIO)?.d;
  const birthYear = body && heart
    ? db.prepare("SELECT birth_year FROM health_characteristics WHERE birth_year IS NOT NULL ORDER BY updated_at DESC,source_device_id LIMIT 1").get()?.birth_year
    : undefined;
  return {
    workouts: groupBy(workouts, (w) => w.date), curves: groupBy(points, (p) => p.id), dailyHr: groupBy(points, (p) => p.date),
    first: first as string | null, birthYear: birthYear as number | undefined, heart,
  };
}

function loadStrength(db: DatabaseSync, from: string, to: string) {
  const strength = rows<{ date: string; load: number }>(db, `SELECT date,SUM(load) load FROM (
    SELECT s.local_date date, CASE WHEN COUNT(t.id)=0 THEN COALESCE(s.total_hard_sets,0)*COALESCE(s.rpe,7.5)
    ELSE SUM(CASE WHEN t.completed=1 AND t.set_type!='warmup' THEN COALESCE(t.rpe,s.rpe,7.5) ELSE 0 END) END load
    FROM health_training_sessions s LEFT JOIN health_training_exercises e ON e.session_id=s.id LEFT JOIN health_training_sets t ON t.exercise_id=e.id
    WHERE s.local_date BETWEEN ? AND ? AND COALESCE(s.fusion_method,'')!='mirror_dedup' GROUP BY s.id) GROUP BY date`, from, to);
  const first = db.prepare("SELECT MIN(local_date) d FROM health_training_sessions WHERE COALESCE(fusion_method,'')!='mirror_dedup'").get()?.d;
  return { loads: new Map(strength.map((r) => [r.date, r.load])), first: first as string | null };
}

const estimatedPeak = (tr: ReturnType<typeof loadCardio>, win: string[], year: number) =>
  computeEstimatedMaxHrBpm(win.flatMap((d) => tr.dailyHr.get(d)?.map((p) => p.hrBpm) ?? []), tr.birthYear, year)
  ?? computeEstimatedMaxHrBpm(win.flatMap((d) => tr.workouts.get(d)?.flatMap((w) => w.maxHr ?? []) ?? []), tr.birthYear, year);

function cardioRatio(tr: ReturnType<typeof loadCardio>, date: string, win: string[], rhr: number) {
  const year = Number(date.slice(0, 4));
  const maxHr = (tr.heart ? estimatedPeak(tr, win, year) : undefined) ?? (tr.birthYear === undefined ? 190 : 208 - 0.7 * clamp(year - tr.birthYear, 10, 110));
  const cardio = new Map<string, number>();
  for (const d of win.slice(0, 28)) for (const w of tr.workouts.get(d) ?? []) {
    const load = computeWorkoutCardioLoad(w, tr.curves.get(w.id) ?? [], rhr, maxHr);
    if (load > 0) cardio.set(d, (cardio.get(d) ?? 0) + load);
  }
  return computeAcwrFromDailyLoads(cardio, date, { earliestObservedDate: tr.first ?? undefined, minCoverageDays: 14, minActiveDays28d: 4 }).acwr;
}

const difference = (m: Metric, v: number | null, mean: number | null) =>
  v === null || mean === null ? null : m === "sleep_midpoint" ? signedCircularDiffMinutes(v, mean) : v - mean;

function rolling(metric: keyof typeof FLOORS, prior: (Day | undefined)[], today?: Day) {
  const vals = prior.map((d) => physiological(d, metric)), valueToday = physiological(today, metric);
  const stats = (n: number) => {
    const w = vals.slice(0, n).filter((v) => v !== null);
    if (metric !== "sleep_midpoint") return computeLinearRollingStats(w, FLOORS[metric]);
    const { meanMin: mean, circularSdMin: sd, count } = computeCircularSleepStats(w, FLOORS[metric]);
    return { mean, sd, count };
  };
  const wk = stats(7), mo = stats(30), q = stats(90), delta = difference(metric, valueToday, mo.mean);
  return {
    valueToday, mean7d: wk.mean, mean30d: mo.mean, sd30d: mo.sd, mean90d: q.mean, sd90d: q.sd,
    zScore30d: mo.count >= 7 && mo.sd !== null && delta !== null ? delta / mo.sd : null, validDays30d: mo.count,
  };
}

const hasData = (e: Pick<Entry, "valueToday" | "mean7d" | "mean30d" | "mean90d">) => [e.valueToday, e.mean7d, e.mean30d, e.mean90d].some((x) => x !== null);
const BASELINE_UP = "value_today,mean_7d,mean_30d,sd_30d,mean_90d,sd_90d,z_score_30d,valid_days_30d,tz_grace_active,computed_at";
const BASELINE_UPSERT = upsertSql("health_baselines", `local_date,metric,${BASELINE_UP}`, "local_date,metric", excludedSet(BASELINE_UP));

export function recomputeBaselinesForDates(db: DatabaseSync, localDates: readonly string[], now = Date.now()) {
  const recomputedDates = [...new Set(localDates.map((d) => shiftLocalDate(d, 0)))].sort(), deletedDates: string[] = [];
  let upsertedRows = 0;
  if (!recomputedDates.length) return { recomputedDates, upsertedRows, deletedDates };
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("Invalid baseline timestamp");
  return inHealthTransaction(db, () => {
    const from = shiftLocalDate(recomputedDates[0]!, -90), to = recomputedDates.at(-1)!;
    const days = loadDays(db, from, to, APPLE_HEALTH_ALL_CATEGORIES), grace = graceDates(days, recomputedDates);
    const cardio = loadCardio(db, from, to), strength = loadStrength(db, from, to);
    const upsert = db.prepare(BASELINE_UPSERT), remove = db.prepare("DELETE FROM health_baselines WHERE local_date=?");
    for (const date of recomputedDates) {
      const dates = datesEndingAt(date, 91), prior = dates.slice(1).map((d) => days.get(d));
      const rhr = rolling("rhr", prior, days.get(date));
      const ratios = {
        cardio_acwr: cardioRatio(cardio, date, dates.slice(0, 90), rhr.mean30d ?? rhr.valueToday ?? 60),
        strength_acwr: computeAcwrFromDailyLoads(strength.loads, date, {
          earliestObservedDate: strength.first ?? undefined, minCoverageDays: 14, minActiveWeeks28d: 2,
        }).acwr,
      };
      const entries = APPLE_HEALTH_BASELINE_METRICS.map((metric) => metric === "cardio_acwr" || metric === "strength_acwr"
        ? { metric, valueToday: ratios[metric], mean7d: null, mean30d: null, sd30d: null, mean90d: null, sd90d: null, zScore30d: null, validDays30d: 0 }
        : { metric, ...(metric === "rhr" ? rhr : rolling(metric, prior, days.get(date))) });
      if (!entries.some(hasData)) { remove.run(date); deletedDates.push(date); continue; }
      for (const e of entries) {
        upsert.run(date, e.metric, e.valueToday, e.mean7d, e.mean30d, e.sd30d, e.mean90d, e.sd90d, e.zScore30d, e.validDays30d, Number(grace.has(date)), now);
      }
      upsertedRows += entries.length;
    }
    return { recomputedDates, upsertedRows, deletedDates };
  });
}

const ENTRY_COLS = [
  "local_date localDate,metric,value_today valueToday,mean_7d mean7d,mean_30d mean30d,sd_30d sd30d",
  "mean_90d mean90d,sd_90d sd90d,z_score_30d zScore30d,valid_days_30d validDays30d,tz_grace_active tzGraceActive,computed_at computedAt",
].join(",");
type EntryRow = Omit<Entry, "tzGraceActive"> & { tzGraceActive: number };
const resolveDate = (db: DatabaseSync, asOf?: string) => {
  const latest = asOf ?? db.prepare("SELECT MAX(local_date) d FROM health_baselines").get()?.d;
  return latest == null ? new Date().toISOString().slice(0, 10) : shiftLocalDate(String(latest), 0);
};
const readEntries = (db: DatabaseSync, from: string, to: string, metrics: readonly Metric[] = APPLE_HEALTH_BASELINE_METRICS): Entry[] =>
  metrics.length
    ? rows<EntryRow>(db, `SELECT ${ENTRY_COLS} FROM health_baselines WHERE local_date BETWEEN ? AND ?
        AND metric IN (${placeholders(metrics.length)}) ORDER BY local_date DESC,metric ASC`, from, to, ...metrics)
        .map((r) => ({ ...r, tzGraceActive: Boolean(r.tzGraceActive) }))
    : [];

export type RecoverySignal = "optimal" | "normal" | "strained" | "insufficient_data";
export interface HealthRecoveryAssessment {
  recoverySignal: RecoverySignal; anomalyStreakDays: number; anomalyReasons: string[];
  tzGraceActive: boolean; jetLagSuppressed: boolean; anomalies: AppleHealthBaselineAnomaly[];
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

function assessEntries(db: DatabaseSync, date: string, today: Entry[], tzGraceActive = today.some((e) => e.tzGraceActive),
  projectCardio?: (d: string) => number | null): HealthRecoveryAssessment {
  const history = db.prepare(`SELECT ${ENTRY_COLS} FROM health_baselines WHERE metric=? AND local_date<? ORDER BY local_date DESC`);
  const anomalies: AppleHealthBaselineAnomaly[] = [];
  for (const e of today) {
    const load = e.metric === "cardio_acwr" || e.metric === "strength_acwr";
    if ((!load && tzGraceActive) || !breach(e)) continue;
    let streakDays = 1;
    for (const raw of history.iterate(e.metric, date)) {
      const prev = raw as EntryRow;
      if (prev.localDate !== shiftLocalDate(date, -streakDays)) break;
      if (projectCardio && e.metric === "cardio_acwr" && prev.valueToday !== null) prev.valueToday = projectCardio(prev.localDate);
      if (!breach(prev)) break;
      streakDays++;
    }
    if (streakDays >= (load ? 1 : e.metric === "sleep_dur" ? 3 : 2)) {
      anomalies.push({ metric: e.metric, localDate: date, streakDays, direction: e.metric === "hrv_ln" || e.metric === "sleep_dur" ? "low" : "high" });
    }
  }
  const enough = today.some((e) => e.metric in FLOORS && e.metric !== "sleep_midpoint" && e.valueToday !== null && e.validDays30d >= 7);
  const byM = new Map(today.filter((e) => e.valueToday !== null).map((e) => [e.metric, e]));
  const z = (m: Metric) => byM.get(m)?.zScore30d ?? 0, sleep = byM.get("sleep_dur"), mins = sleep?.valueToday;
  const strained = z("rhr") >= 1 || z("hrv_ln") <= -1 || z("wrist_temp") >= 1.2 || z("resp_rate") >= 1.2 || (mins != null && mins < 360);
  const pos = z("hrv_ln") >= 0.5 || z("rhr") <= -0.5 || (mins != null && mins >= 420 && mins >= (sleep?.mean30d ?? 0));
  const recoverySignal: RecoverySignal = !enough ? "insufficient_data" : anomalies.length ? "strained" : pos && !strained ? "optimal" : "normal";
  return {
    recoverySignal, anomalyStreakDays: Math.max(0, ...anomalies.map((a) => a.streakDays)),
    anomalyReasons: anomalies.map((a) => `${a.metric}_${a.direction}`), tzGraceActive, jetLagSuppressed: tzGraceActive, anomalies,
  };
}

export const assessHealthRecovery = (db: DatabaseSync, asOfDate?: string, allowedMetrics?: readonly Metric[]): HealthRecoveryAssessment =>
  inHealthTransaction(db, () => { const d = resolveDate(db, asOfDate); return assessEntries(db, d, readEntries(db, d, d, allowedMetrics)); }, true);

export function queryHealthBaselines(db: DatabaseSync, opts: { asOfDate?: string; metrics?: readonly Metric[]; days?: number } = {}): AppleHealthBaselines {
  return inHealthTransaction(db, () => {
    const asOfDate = resolveDate(db, opts.asOfDate), days = opts.days ?? 1;
    if (!Number.isInteger(days) || days < 1) throw new RangeError("Invalid baseline day count");
    const entries = readEntries(db, shiftLocalDate(asOfDate, 1 - days), asOfDate, opts.metrics);
    const { anomalies, tzGraceActive } = assessEntries(db, asOfDate, entries.filter((e) => e.localDate === asOfDate));
    return AppleHealthBaselinesSchema.parse({ asOfDate, entries, anomalies, tzGraceActive });
  }, true);
}

function digestCalibration(db: DatabaseSync, allowed: Set<Category>) {
  let cache: { from: string; to: string; cardio: ReturnType<typeof loadCardio>; days: Map<string, Day> } | undefined;
  const sources = (date: string) => {
    if (!cache || date < cache.from || date > cache.to) {
      const from = shiftLocalDate(date, -27), heart = allowed.has("heart");
      cache = {
        from, to: date, cardio: loadCardio(db, shiftLocalDate(from, -89), date, heart, allowed.has("body")),
        days: heart ? loadDays(db, shiftLocalDate(from, -30), date, ["heart"]) : new Map(),
      };
    }
    return cache;
  };
  return {
    ratio(date: string) {
      const { days, cardio } = sources(date), win = datesEndingAt(date, 90);
      const rhr = computeLinearRollingStats(win.slice(1, 31).flatMap((d) => days.get(d)?.values.get("resting_heart_rate_bpm") ?? []), 0).mean
        ?? days.get(date)?.values.get("resting_heart_rate_bpm") ?? 60;
      return cardioRatio(cardio, date, win, rhr);
    },
    maxHr: (date: string) => estimatedPeak(sources(date).cardio, datesEndingAt(date, 90), Number(date.slice(0, 4))),
  };
}

function digestProfile(db: DatabaseSync, allowed: Set<Category>, ageFreeMaxHr: () => number | undefined) {
  const row = db.prepare("SELECT subjective_json,objective_json FROM health_profile WHERE id=1").get();
  const obj = HealthProfileObjectiveSchema.parse({ recomputedAt: 0, ...JSON.parse(String(row?.objective_json ?? "{}")) });
  const sub = HealthProfileSubjectiveSchema.parse({
    goals: [], injuries: [], preferredActivities: [], customNotes: [],
    ...JSON.parse(String(row?.subjective_json ?? "{}")),
  });
  if (allowed.has("heart") && !allowed.has("body") && obj.estimatedMaxHrBpm !== undefined) obj.estimatedMaxHrBpm = ageFreeMaxHr();
  const fields = {
    body: ["birthYear", "biologicalSex", "latestWeightKg", "latestHeightCm", "latestBmi", "latestBodyFatPct"],
    heart: ["estimatedMaxHrBpm", "rhrBaseline30d", "hrvBaseline30d"], sleep: ["sleepMidpointBaseline30d"],
    workouts: ["weeklyCardioMinutesAvg4w", "weeklyHardSetsByMuscle4w", "keyLiftE1rmKg"],
  } as const;
  const objective: Partial<Omit<HealthProfileObjective, "recomputedAt">> = Object.fromEntries(
    Object.entries(fields).filter(([c]) => allowed.has(c as Category)).flatMap(([, keys]) => keys.flatMap((k) => (obj[k] === undefined ? [] : [[k, obj[k]]]))),
  );
  const subjective = {
    ...(allowed.size === APPLE_HEALTH_ALL_CATEGORIES.length ? {
      activeGoals: sub.goals.filter((g) => g.status === "active"), activeInjuries: sub.injuries.filter((i) => i.status !== "resolved"),
      preferredActivities: sub.preferredActivities, ...(sub.trainingSplit === undefined ? {} : { trainingSplit: sub.trainingSplit }),
    } : {}),
    ...(allowed.has("sleep") && sub.sleepPreference ? { sleepPreference: sub.sleepPreference } : {}),
  };
  return { objective, subjective };
}

function bodyToday(db: DatabaseSync, date: string) {
  const body = new Map(rows<{ metric: string; value: number }>(db, `SELECT metric,value FROM (
    SELECT metric,value,ROW_NUMBER() OVER(PARTITION BY metric ORDER BY measured_at_ms DESC,hk_uuid DESC) rank
    FROM health_body_samples WHERE local_date=?) WHERE rank=1`, date).map((r) => [r.metric, r.value]));
  const weightKg = body.get("body_mass_kg") ?? null, heightCm = body.get("height_cm") ?? null;
  return {
    weightKg, heightCm, bodyFatPct: body.get("body_fat_pct") ?? null, leanBodyMassKg: body.get("lean_body_mass_kg") ?? null,
    bmi: body.get("bmi") ?? (weightKg !== null && heightCm !== null && heightCm > 0 ? Math.round(10 * weightKg / (heightCm / 100) ** 2) / 10 : null),
  };
}

type Rings = Omit<AppleHealthActivitySummaryInput, "localDate" | "computedAt">;
function activityRings(db: DatabaseSync, date: string): Rings | null {
  const ring = db.prepare(`SELECT move_mode moveMode, active_energy_kcal activeEnergyKcal, active_energy_goal activeEnergyGoal,
    move_time_min moveTimeMin, move_time_goal moveTimeGoal, exercise_min exerciseMin, exercise_goal exerciseGoal,
    stand_hours standHours, stand_goal standGoal, is_paused isPaused
    FROM health_activity_summaries WHERE local_date=? ORDER BY computed_at DESC,source_device_id LIMIT 1`).get(date) as
    | (Omit<Rings, "isPaused"> & { isPaused: number }) | undefined;
  return ring ? { ...ring, isPaused: Boolean(ring.isPaused) } : null;
}

const pickVals = <M extends Record<string, string>>(val: (k: string) => number | null, spec: M) =>
  Object.fromEntries(Object.entries(spec).map(([out, k]) => [out, val(k)])) as { [K in keyof M]: number | null };

const ACTIVITY_FIELDS = {
  steps: "steps", activeEnergyKcal: "active_energy_kcal", basalEnergyKcal: "basal_energy_kcal",
  distanceWalkingRunningM: "distance_walking_running_m", flightsClimbed: "flights_climbed",
  exerciseMin: "exercise_minutes", standMin: "stand_minutes",
} as const;
const HEART_FIELDS = {
  rhrBpm: "resting_heart_rate_bpm", hrvMs: "hrv_sdnn_ms", vo2Max: "vo2_max",
  avgHrBpm: "heart_rate_bpm", walkingAvgHrBpm: "walking_heart_rate_avg_bpm", hrRecovery1mBpm: "hr_recovery_1m_bpm",
} as const;
const LIFESTYLE_FIELDS = {
  daylightMin: "daylight_minutes", mindfulMin: "mindful_minutes", waterMl: "dietary_water_ml", stateOfMind: "state_of_mind_valence",
} as const;

type DigestWorkout = {
  localDate: string; activityType: string; durationSec: number;
  activeEnergyKcal: number | null; distanceM: number | null; avgHrBpm?: number | null; maxHrBpm?: number | null;
};
export function buildDailyHealthDigest(db: DatabaseSync, date: string, allowedCategories: readonly Category[]) {
  const allowed = new Set(allowedCategories.filter((c) => APPLE_HEALTH_ALL_CATEGORIES.includes(c)));
  return inHealthTransaction(db, () => {
    const days = loadDays(db, shiftLocalDate(date, -30), date, [...allowed]), day = days.get(date), night = day?.night;
    const val = (k: string) => day?.values.get(k) ?? null;
    const prior = (k: string, n: number) => Array.from(
      { length: n }, (_, i) => days.get(shiftLocalDate(date, -i - 1))?.values.get(k),
    ).filter((v) => v !== undefined);
    const temp = val("sleeping_wrist_temp_c"), med = computeMedian(prior("sleeping_wrist_temp_c", 30)), mid = val("sleep_midpoint");
    const today = {
      ...(allowed.has("activity") && { activity: { ...pickVals(val, ACTIVITY_FIELDS), rings: activityRings(db, date) } }),
      ...(allowed.has("heart") && { heart: pickVals(val, HEART_FIELDS) }),
      ...(allowed.has("vitals") && {
        vitals: {
          respRate: val("respiratory_rate_rpm"), spo2Pct: val("spo2_pct"),
          spo2Avg7d: computeLinearRollingStats(prior("spo2_pct", 7), 0).mean,
          spo2Avg30d: computeLinearRollingStats(prior("spo2_pct", 30), 0).mean,
          wristTempC: temp, wristTempMedian30d: med, wristTempDeltaC: temp !== null && med !== null ? temp - med : null,
          bpSystolicMmhg: val("bp_systolic_mmhg"), bpDiastolicMmhg: val("bp_diastolic_mmhg"), bloodGlucoseMgDl: val("blood_glucose_mg_dl"),
        },
      }),
      ...(allowed.has("sleep") && {
        sleep: {
          totalAsleepMin: night ? night.totalAsleepSec / 60 : val("sleep_dur"),
          deepMin: night?.deepMin ?? null, remMin: night?.remMin ?? null, coreMin: night?.coreMin ?? null,
          efficiencyPct: night?.efficiencyPct ?? null, midpointLocalTime: mid === null ? null : formatMinutesAsLocalTime(mid),
        },
      }),
      ...(allowed.has("body") && { body: bodyToday(db, date) }),
      ...(allowed.has("lifestyle") && { lifestyle: pickVals(val, LIFESTYLE_FIELDS) }),
    };
    const metrics = APPLE_HEALTH_BASELINE_METRICS.filter((m) => allowed.has(BASELINE_CATEGORY[m]));
    const cal = digestCalibration(db, allowed), proj = allowed.has("heart") && allowed.has("body") ? undefined : cal.ratio;
    const selected = readEntries(db, date, date, metrics).filter(hasData).map((e) =>
      (e.metric === "cardio_acwr" && e.valueToday !== null && proj ? { ...e, valueToday: proj(date) } : e),
    );
    const tzGraceActive = allowed.size === APPLE_HEALTH_ALL_CATEGORIES.length ? selected.some((e) => e.tzGraceActive) : graceDates(days, [date]).has(date);
    const entries = selected.map(({ computedAt, ...e }) => ({
      ...e, tzGraceActive, delta7d: difference(e.metric, e.valueToday, e.mean7d), delta30d: difference(e.metric, e.valueToday, e.mean30d),
    }));
    const recentWorkouts = allowed.has("workouts")
      ? rows<DigestWorkout>(db, `SELECT local_date localDate, activity_type activityType, duration_sec durationSec,
          active_energy_kcal activeEnergyKcal, distance_m distanceM${allowed.has("heart") ? ",avg_hr_bpm avgHrBpm,max_hr_bpm maxHrBpm" : ""}
          FROM health_workouts WHERE local_date BETWEEN ? AND ? ORDER BY local_date DESC,start_ms DESC,hk_uuid DESC LIMIT 10`,
          shiftLocalDate(date, -6), date)
      : undefined;
    return {
      date, allowedCategories: [...allowed], today,
      baselines: { entries, recovery: assessEntries(db, date, selected, tzGraceActive, proj) },
      ...(recentWorkouts && { recentWorkouts }),
      profile: digestProfile(db, allowed, () => cal.maxHr(date)),
    };
  }, true);
}
export type DailyHealthDigest = ReturnType<typeof buildDailyHealthDigest>;
