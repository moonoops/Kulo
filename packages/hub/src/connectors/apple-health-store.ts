import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, backup as sqliteBackup, type SQLInputValue, type StatementSync } from "node:sqlite";
import { setImmediate as yieldToHub } from "node:timers/promises";
import {
  APPLE_HEALTH_CATEGORIES, APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_DAILY_METRIC_KEYS,
  type AppleHealthBodySampleInput, type AppleHealthCategory, type AppleHealthDailyMetricInput,
  type AppleHealthDeletedUuidInput, type AppleHealthOwnerConfig, type AppleHealthOwnerStatus,
  type AppleHealthSleepSegmentInput, type AppleHealthSleepStage, type AppleHealthSourceKind,
  type AppleHealthSourceSyncState, type AppleHealthSyncBatch, type AppleHealthSyncBatchResponse,
  type AppleHealthWorkoutInput,
} from "@kulo/protocol";

const DAY = 86_400_000;
export const APPLE_HEALTH_EXPORT_SOURCE_ID = "apple-health-export";
const PRAGMAS = "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;";
const PRIORITY = { ios: "iphone", ipados: "ipad", watch: "watch", mac_import: "mac_import" } as const;
const SAMPLE_TABLES = { sleep: "health_sleep_segments", workouts: "health_workouts", body: "health_body_samples" } as const;
const STAGES = ["asleep_deep", "asleep_rem", "asleep_core", "awake", "asleep_unspecified"] as const;
const SCHEMA = `
  CREATE TABLE sync_meta (
    id INTEGER PRIMARY KEY CHECK(id=1), clear_epoch INTEGER NOT NULL, applied_clear_epoch INTEGER NOT NULL,
    cleared_at INTEGER NOT NULL, schema_version INTEGER NOT NULL
  );
  INSERT INTO sync_meta VALUES (1,0,0,0,1);
  CREATE TABLE health_sources (
    source_device_id TEXT PRIMARY KEY, device_name TEXT NOT NULL, source_kind TEXT NOT NULL,
    platform_version TEXT, timezone TEXT, enabled_categories TEXT NOT NULL, last_synced_at INTEGER NOT NULL
  );
  CREATE TABLE health_daily_metrics (
    local_date TEXT NOT NULL, metric TEXT NOT NULL, source_device_id TEXT NOT NULL, category TEXT NOT NULL,
    unit TEXT NOT NULL, sum_value REAL, avg_value REAL, min_value REAL, max_value REAL, latest_value REAL,
    sample_count INTEGER, timezone TEXT NOT NULL, source_kind TEXT NOT NULL, priority_kind TEXT NOT NULL,
    source_origin TEXT NOT NULL, computed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY(local_date, metric, source_device_id)
  );
  CREATE TABLE health_daily_tombstones (
    local_date TEXT NOT NULL, metric TEXT NOT NULL, source_device_id TEXT NOT NULL, computed_at INTEGER NOT NULL,
    PRIMARY KEY(local_date,metric,source_device_id)
  );
  CREATE TABLE health_sleep_segments (
    hk_uuid TEXT PRIMARY KEY, local_wake_date TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
    stage TEXT NOT NULL, timezone TEXT NOT NULL, source_name TEXT, source_bundle_id TEXT,
    source_device_id TEXT NOT NULL, source_origin TEXT NOT NULL
  );
  CREATE INDEX sleep_by_start ON health_sleep_segments(local_wake_date,start_ms);
  CREATE INDEX sleep_by_end ON health_sleep_segments(local_wake_date,end_ms);
  CREATE TABLE health_sleep_nights (
    local_wake_date TEXT PRIMARY KEY, sleep_start_ms INTEGER, sleep_end_ms INTEGER,
    time_in_bed_sec REAL NOT NULL, total_asleep_sec REAL NOT NULL, core_sec REAL NOT NULL,
    deep_sec REAL NOT NULL, rem_sec REAL NOT NULL, unspecified_asleep_sec REAL NOT NULL,
    awake_sec REAL NOT NULL, efficiency_pct REAL
  );
  CREATE TABLE health_workouts (
    hk_uuid TEXT PRIMARY KEY, local_date TEXT NOT NULL, activity_type TEXT NOT NULL, start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL, duration_sec REAL NOT NULL, active_energy_kcal REAL, distance_m REAL,
    avg_hr_bpm REAL, max_hr_bpm REAL, is_indoor INTEGER, timezone TEXT NOT NULL, source_name TEXT,
    content_fingerprint TEXT NOT NULL, source_device_id TEXT NOT NULL, source_origin TEXT NOT NULL
  );
  CREATE INDEX workouts_by_fingerprint ON health_workouts(content_fingerprint);
  CREATE INDEX workouts_by_date ON health_workouts(local_date, start_ms);
  CREATE TABLE health_body_samples (
    hk_uuid TEXT PRIMARY KEY, local_date TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, unit TEXT NOT NULL,
    measured_at_ms INTEGER NOT NULL, timezone TEXT NOT NULL, source_name TEXT, content_fingerprint TEXT NOT NULL,
    source_device_id TEXT NOT NULL, source_origin TEXT NOT NULL
  );
  CREATE INDEX body_by_fingerprint ON health_body_samples(content_fingerprint);
  CREATE INDEX body_by_date ON health_body_samples(local_date, measured_at_ms);
  CREATE TABLE health_sample_sources (
    domain TEXT NOT NULL, hk_uuid TEXT NOT NULL, source_device_id TEXT NOT NULL,
    PRIMARY KEY(domain,hk_uuid,source_device_id)
  );
  CREATE INDEX samples_by_source ON health_sample_sources(source_device_id,domain,hk_uuid);
  CREATE TABLE health_sync_batches (
    clear_epoch INTEGER NOT NULL, source_device_id TEXT NOT NULL, batch_id TEXT NOT NULL,
    content_hash TEXT NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(clear_epoch,source_device_id,batch_id)
  );
  CREATE VIEW health_dates AS
    SELECT local_date, category, source_device_id FROM health_daily_metrics UNION ALL
    SELECT local_wake_date, 'sleep', o.source_device_id FROM health_sleep_segments s
      JOIN health_sample_sources o ON o.domain='sleep' AND o.hk_uuid=s.hk_uuid UNION ALL
    SELECT local_date, 'workouts', o.source_device_id FROM health_workouts w
      JOIN health_sample_sources o ON o.domain='workouts' AND o.hk_uuid=w.hk_uuid UNION ALL
    SELECT local_date, 'body', o.source_device_id FROM health_body_samples b
      JOIN health_sample_sources o ON o.domain='body' AND o.hk_uuid=b.hk_uuid;
`;

export class AppleHealthStoreError extends Error {
  constructor(readonly status: number, readonly body: { error: string; message?: string; currentClearEpoch?: number; clearedAt?: number }) {
    super(body.message ?? body.error);
  }
}

export type AppleHealthQueryAction = "summary" | "trends" | "sleep" | "workouts";
export interface AppleHealthQueryOptions { date?: string; days?: number; metric?: string; activityType?: string; limit?: number }
type ReadConfig = () => AppleHealthOwnerConfig;
type SampleDomain = keyof typeof SAMPLE_TABLES;
type ClearState = { clearEpoch: number; clearedAt: number };
type Meta = { clearTargetEpoch: number; appliedClearEpoch: number; clearedAt: number; schemaVersion: number };
export interface AppleHealthCoverage { totalDays: number; syncedDevices: number; earliestDate?: string; latestDate?: string; lastSyncedAt?: number }
type Counts = AppleHealthSyncBatchResponse["accepted"];
const counts = (): Counts => ({ dailyMetrics: 0, sleepSegments: 0, workouts: 0, bodySamples: 0, deleted: 0 });
const placeholders = (n: number) => Array<string>(n).fill("?").join(",");
const formatters = new Map<string, Intl.DateTimeFormat>();

function clock(ms: number, timezone: string): { date: string; hour: number } {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 253_402_300_799_999) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  let formatter = formatters.get(timezone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("sv-SE", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
      });
    } catch (err) {
      if (!(err instanceof RangeError) || timezone === "UTC") throw err;
      return clock(ms, "UTC");
    }
    if (formatters.size >= 128) formatters.clear();
    formatters.set(timezone, formatter);
  }
  const [date, hour] = formatter.format(ms).split(" ");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new AppleHealthStoreError(400, { error: "invalid_health_date" });
  return { date, hour: Number(hour) };
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

function getMeta(db: DatabaseSync): Meta {
  const row = db.prepare("SELECT clear_epoch AS clearTargetEpoch, applied_clear_epoch AS appliedClearEpoch, cleared_at AS clearedAt, schema_version AS schemaVersion FROM sync_meta WHERE id=1").get();
  if (!row || row.schemaVersion !== 1) throw new Error("Unsupported health.sqlite schema.");
  return row as unknown as Meta;
}

function checkEpoch(db: DatabaseSync, expected?: number): ClearState {
  const { clearTargetEpoch: clearEpoch, clearedAt } = getMeta(db);
  if (expected !== undefined && clearEpoch !== expected) throw new AppleHealthStoreError(409, {
    error: "clear_epoch_mismatch", currentClearEpoch: clearEpoch, clearedAt,
    message: "Health data was cleared. Refresh sync state before uploading this batch.",
  });
  return { clearEpoch, clearedAt };
}

function enabledConfig(getConfig: ReadConfig): AppleHealthOwnerConfig {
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
    db.exec("ROLLBACK");
    throw err;
  }
}

function regularFile(file: string): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("Apple Health storage requires a regular file.");
  return stat !== undefined;
}

function fingerprint(...parts: (string | number)[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function workoutType(name: string): string {
  return name.replace(/^HKWorkoutActivityType/i, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function* sweepNight(db: DatabaseSync, date: string): Generator<void> {
  // SQLite can merge the two ordered index scans. The sweep retains only the six active stage counts.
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
  if (!steps) {
    db.prepare("DELETE FROM health_sleep_nights WHERE local_wake_date=?").run(date);
    return;
  }
  const { in_bed, asleep_deep, asleep_rem, asleep_core, asleep_unspecified, awake } = durations;
  const asleep = asleep_core + asleep_deep + asleep_rem + asleep_unspecified;
  const efficiency = in_bed ? Math.min(100, Math.round(1000 * asleep / in_bed) / 10) : null;
  db.prepare("INSERT OR REPLACE INTO health_sleep_nights VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(date, start, end, in_bed, asleep, asleep_core, asleep_deep, asleep_rem, asleep_unspecified, awake, efficiency);
}

function recomputeNight(db: DatabaseSync, date: string): void {
  const sweep = sweepNight(db, date);
  // Native ingest and deletion finish the sweep inside their synchronous SQLite transaction.
  while (!sweep.next().done) { /* continue the next slice */ }
}

class HealthWriter {
  readonly accepted = counts();
  readonly nights = new Set<string>();
  readonly importDays = new Map<string, number>();
  ignoredDisallowedCategoryCount = 0;
  filteredBeforeClearedAtCount = 0;
  readonly #prepared = new Map<string, StatementSync>();
  readonly #origin: "apple-health-export" | "healthkit";
  constructor(readonly db: DatabaseSync, readonly id: string, readonly kind: AppleHealthSourceKind,
    readonly config: AppleHealthOwnerConfig, readonly cutoff: number, readonly now: number) {
    this.#origin = kind === "mac_import" ? "apple-health-export" : "healthkit";
  }

  stmt(sql: string): StatementSync {
    let s = this.#prepared.get(sql);
    if (!s) { s = this.db.prepare(sql); this.#prepared.set(sql, s); }
    return s;
  }

  #allowed(category: AppleHealthCategory, timestamp: number): boolean {
    if (!this.config.allowedCategories.includes(category)) { this.ignoredDisallowedCategoryCount++; return false; }
    if (timestamp < this.cutoff) { this.filteredBeforeClearedAtCount++; return false; }
    return true;
  }

  daily(row: AppleHealthDailyMetricInput, earliestSampleMs?: number): void {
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
      this.stmt(`INSERT INTO health_daily_tombstones VALUES (?,?,?,?) ON CONFLICT(local_date,metric,source_device_id)
        DO UPDATE SET computed_at=MAX(computed_at,excluded.computed_at)`).run(row.localDate, row.metric, this.id, row.computedAt);
      this.stmt("DELETE FROM health_daily_metrics WHERE local_date=? AND metric=? AND source_device_id=? AND computed_at<=?")
        .run(row.localDate, row.metric, this.id, row.computedAt);
    } else {
      // A delayed, different batch must not resurrect a day the source has already retracted.
      const key = [row.localDate, row.metric, this.id];
      if (this.stmt("SELECT 1 FROM health_daily_tombstones WHERE local_date=? AND metric=? AND source_device_id=? AND computed_at>=?")
        .get(...key, row.computedAt)) return;
      this.stmt("DELETE FROM health_daily_tombstones WHERE local_date=? AND metric=? AND source_device_id=?").run(...key);
      this.stmt(`INSERT INTO health_daily_metrics VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(local_date,metric,source_device_id) DO UPDATE SET
          sum_value=excluded.sum_value, avg_value=excluded.avg_value, min_value=excluded.min_value,
          max_value=excluded.max_value, latest_value=excluded.latest_value, sample_count=excluded.sample_count,
          timezone=excluded.timezone, source_kind=excluded.source_kind, priority_kind=excluded.priority_kind,
          computed_at=excluded.computed_at, updated_at=excluded.updated_at WHERE excluded.computed_at>=computed_at`)
        .run(row.localDate, row.metric, this.id, row.category, row.unit, row.sum ?? null, row.avg ?? null, row.min ?? null,
          row.max ?? null, row.latest ?? null, row.sampleCount ?? null, row.timezone, this.kind, PRIORITY[this.kind],
          this.#origin, row.computedAt, this.now);
    }
    this.#importedDate(row.localDate);
    this.accepted.dailyMetrics++;
  }

  #importedDate(date: string, workout = false): void {
    if (this.kind === "mac_import") this.importDays.set(date, (this.importDays.get(date) ?? 0) + Number(workout));
  }

  // The same native UUID can arrive through multiple paired devices. Its last owner can erase the shared row.
  #claim(domain: SampleDomain, uuid: string, fp?: string): boolean {
    const table = SAMPLE_TABLES[domain];
    if (fp) {
      if (this.#origin === "apple-health-export") {
        if (this.stmt(`SELECT 1 FROM ${table} WHERE content_fingerprint=? AND source_origin='healthkit' LIMIT 1`).get(fp)) return false;
      } else {
        this.stmt(`DELETE FROM health_sample_sources WHERE domain=? AND hk_uuid IN
          (SELECT hk_uuid FROM ${table} WHERE source_origin='apple-health-export' AND content_fingerprint=?)`).run(domain, fp);
        this.stmt(`DELETE FROM ${table} WHERE source_origin='apple-health-export' AND content_fingerprint=?`).run(fp);
      }
    }
    this.stmt("INSERT OR IGNORE INTO health_sample_sources VALUES (?,?,?)").run(domain, uuid, this.id);
    const owner = this.stmt(`SELECT source_device_id FROM ${table} WHERE hk_uuid=?`).get(uuid);
    return !owner || owner.source_device_id === this.id;
  }

  sleep(row: AppleHealthSleepSegmentInput): void {
    if (!this.#allowed("sleep", row.startMs) || !this.#claim("sleep", row.hkUuid)) return;
    const previous = this.stmt("SELECT local_wake_date FROM health_sleep_segments WHERE hk_uuid=?").get(row.hkUuid);
    if (previous) this.nights.add(String(previous.local_wake_date));
    const { date, hour } = clock(row.endMs, row.timezone);
    const wake = hour >= 18 ? shiftDate(date, 1) : date;
    this.stmt("INSERT OR REPLACE INTO health_sleep_segments VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(row.hkUuid, wake, row.startMs, row.endMs, row.stage, row.timezone, row.sourceName ?? null,
        row.sourceBundleId ?? null, this.id, this.#origin);
    this.nights.add(wake);
    this.#importedDate(wake);
    this.accepted.sleepSegments++;
  }

  workout(row: AppleHealthWorkoutInput): void {
    if (!this.#allowed("workouts", row.startMs)) return;
    const activity = workoutType(row.activityType);
    const fp = fingerprint(activity, Math.floor(row.startMs / 60_000), Math.floor(row.endMs / 60_000), Math.round(row.durationSec));
    if (!this.#claim("workouts", row.hkUuid, fp)) return;
    const date = clock(row.startMs, row.timezone).date;
    this.stmt("INSERT OR REPLACE INTO health_workouts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(row.hkUuid, date, activity, row.startMs, row.endMs, row.durationSec,
        row.activeEnergyKcal ?? null, row.distanceM ?? null, row.avgHrBpm ?? null, row.maxHrBpm ?? null,
        row.isIndoor == null ? null : Number(row.isIndoor), row.timezone, row.sourceName ?? null, fp, this.id, this.#origin);
    this.#importedDate(date, true);
    this.accepted.workouts++;
  }

  body(row: AppleHealthBodySampleInput): void {
    if (!this.#allowed("body", row.measuredAtMs)) return;
    const fp = fingerprint(row.metric, Math.floor(row.measuredAtMs / 60_000), Math.round(row.value * 1000));
    if (!this.#claim("body", row.hkUuid, fp)) return;
    const date = clock(row.measuredAtMs, row.timezone).date;
    this.stmt("INSERT OR REPLACE INTO health_body_samples VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(row.hkUuid, date, row.metric, row.value, row.unit, row.measuredAtMs,
        row.timezone, row.sourceName ?? null, fp, this.id, this.#origin);
    this.#importedDate(date);
    this.accepted.bodySamples++;
  }

  remove({ domain, hkUuid, localDate }: AppleHealthDeletedUuidInput): void {
    if (domain === "daily") {
      // Aggregates have no HKSample UUID. A supplied dirty date invalidates this source's rows before replacements.
      if (localDate) this.accepted.deleted += Number(this.stmt("DELETE FROM health_daily_metrics WHERE source_device_id=? AND local_date=?").run(this.id, localDate).changes);
    } else if (this.stmt("DELETE FROM health_sample_sources WHERE domain=? AND hk_uuid=? AND source_device_id=?").run(domain, hkUuid, this.id).changes) {
      const table = SAMPLE_TABLES[domain];
      const next = this.stmt("SELECT source_device_id FROM health_sample_sources WHERE domain=? AND hk_uuid=? ORDER BY source_device_id LIMIT 1").get(domain, hkUuid);
      if (next) this.stmt(`UPDATE ${table} SET source_device_id=? WHERE hk_uuid=? AND source_device_id=?`).run(next.source_device_id!, hkUuid, this.id);
      else {
        if (domain === "sleep") {
          const old = this.stmt("SELECT local_wake_date FROM health_sleep_segments WHERE hk_uuid=?").get(hkUuid);
          if (old) this.nights.add(String(old.local_wake_date));
        }
        this.stmt(`DELETE FROM ${table} WHERE hk_uuid=?`).run(hkUuid);
      }
      this.accepted.deleted++;
    }
  }

  source(info: Pick<AppleHealthSyncBatch, "deviceName" | "enabledCategories" | "platformVersion" | "timezone">): void {
    const previous = info.enabledCategories ? undefined : this.stmt("SELECT enabled_categories FROM health_sources WHERE source_device_id=?").get(this.id);
    const reported: AppleHealthCategory[] = info.enabledCategories ?? (previous ? JSON.parse(String(previous.enabled_categories)) : []);
    const enabled = reported.filter(c => this.config.allowedCategories.includes(c));
    this.stmt(`INSERT INTO health_sources VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(source_device_id) DO UPDATE SET device_name=COALESCE(?,device_name), source_kind=excluded.source_kind,
        platform_version=COALESCE(excluded.platform_version,platform_version), timezone=COALESCE(excluded.timezone,timezone),
        enabled_categories=excluded.enabled_categories, last_synced_at=excluded.last_synced_at`)
      .run(this.id, info.deviceName ?? this.id, this.kind, info.platformVersion ?? null, info.timezone ?? null,
        JSON.stringify(enabled), this.now, info.deviceName ?? null);
  }
}

function pruneRows(db: DatabaseSync, days: number, now: number): number {
  if (days <= 0) return 0;
  const cutoff = now - days * DAY;
  const date = new Date(cutoff).toISOString().slice(0, 10);
  let changes = 0;
  for (const [table, dateColumn] of [
    ["health_daily_metrics", "local_date"], ["health_daily_tombstones", "local_date"], ["health_workouts", "local_date"], ["health_body_samples", "local_date"],
    ["health_sleep_segments", "local_wake_date"], ["health_sleep_nights", "local_wake_date"],
  ]) {
    const removed = Number(db.prepare(`DELETE FROM ${table} WHERE ${dateColumn}<?`).run(date).changes);
    changes += removed;
    if (!removed) continue;
    const domain = Object.entries(SAMPLE_TABLES).find(([, name]) => name === table)?.[0];
    if (domain) db.prepare(`DELETE FROM health_sample_sources WHERE domain=? AND NOT EXISTS
      (SELECT 1 FROM ${table} WHERE hk_uuid=health_sample_sources.hk_uuid)`).run(domain);
  }
  return changes + Number(db.prepare("DELETE FROM health_sync_batches WHERE received_at<?").run(cutoff).changes);
}

function coverageFor(db: DatabaseSync | undefined, categories: readonly AppleHealthCategory[]): AppleHealthCoverage {
  if (!db || !categories.length) return { totalDays: 0, syncedDevices: 0 };
  const row = db.prepare(`SELECT MIN(d.local_date) earliestDate, MAX(d.local_date) latestDate,
    COUNT(DISTINCT d.local_date) totalDays, COUNT(DISTINCT d.source_device_id) syncedDevices, MAX(s.last_synced_at) lastSyncedAt
    FROM health_dates d JOIN health_sources s USING(source_device_id) WHERE d.category IN (${placeholders(categories.length)})`).get(...categories)!;
  return { totalDays: Number(row.totalDays), syncedDevices: Number(row.syncedDevices),
    earliestDate: row.earliestDate == null ? undefined : String(row.earliestDate),
    latestDate: row.latestDate == null ? undefined : String(row.latestDate),
    lastSyncedAt: row.lastSyncedAt == null ? undefined : Number(row.lastSyncedAt) };
}

const RANK = `ROW_NUMBER() OVER (PARTITION BY local_date,metric ORDER BY CASE priority_kind
  WHEN 'watch' THEN 4 WHEN 'iphone' THEN 3 WHEN 'mac_import' THEN 2 WHEN 'ipad' THEN 1 ELSE 0 END DESC,
  COALESCE(sample_count,0) DESC, COALESCE(sum_value,avg_value,latest_value,0) DESC, updated_at DESC, source_device_id) AS rank`;
const DAILY_FIELDS = `local_date localDate, metric, category, unit, sum_value sum, avg_value avg, min_value min,
  max_value max, latest_value latest, sample_count sampleCount`;
const SLEEP_FIELDS = `local_wake_date localWakeDate, sleep_start_ms sleepStartMs, sleep_end_ms sleepEndMs,
  time_in_bed_sec timeInBedSec, total_asleep_sec totalAsleepSec, core_sec coreSec, deep_sec deepSec, rem_sec remSec,
  unspecified_asleep_sec unspecifiedAsleepSec, awake_sec awakeSec, efficiency_pct efficiencyPct`;
const WORKOUT_FIELDS = `local_date localDate, activity_type activityType, start_ms startMs, end_ms endMs, duration_sec durationSec,
  active_energy_kcal activeEnergyKcal, distance_m distanceM, avg_hr_bpm avgHrBpm, max_hr_bpm maxHrBpm, is_indoor isIndoor`;
const BODY_FIELDS = "local_date localDate, metric, value, unit, measured_at_ms measuredAtMs";

function queryWindow(action: AppleHealthQueryAction, options: AppleHealthQueryOptions, latestDate?: string) {
  const { days = action === "workouts" ? 30 : action === "trends" ? 14 : 7, limit = 20 } = options;
  const date = options.date ?? latestDate ?? new Date().toISOString().slice(0, 10);
  const numericDate = Date.parse(date + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(numericDate) || new Date(numericDate).toISOString().slice(0, 10) !== date
      || !Number.isInteger(days) || days < 1 || days > (action === "summary" || action === "sleep" ? 90 : 365)
      || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new AppleHealthStoreError(400, { error: "invalid_health_window" });
  return { from: shiftDate(date, 1 - days), to: date, limit };
}

export class AppleHealthStore {
  readonly dbPath: string;
  #db?: DatabaseSync;
  #serial: Promise<void> = Promise.resolve();
  #closed = false;
  #backupSha?: string;
  #onWrite?: () => void;

  constructor(stateDir: string) { this.dbPath = path.join(path.resolve(stateDir), "health.sqlite"); }

  setOnWrite(hook?: () => void): void { this.#onWrite = hook; }

  #changed(): void { this.#backupSha = undefined; this.#onWrite?.(); }

  #enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("Apple Health store is closed."));
    const run = this.#serial.then(work);
    this.#serial = run.then(() => undefined, () => undefined);
    return run;
  }

  #open(create: true): DatabaseSync;
  #open(create: false): DatabaseSync | undefined;
  #open(create: boolean): DatabaseSync | undefined {
    if (this.#db) return this.#db;
    const dir = path.dirname(this.dbPath);
    const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (dirStat && !dirStat.isDirectory()) throw new Error("Unsafe Apple Health state directory.");
    const exists = regularFile(this.dbPath);
    if (!create && !exists) return undefined;
    if (!dirStat) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    else if ((dirStat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    for (const suffix of ["-wal", "-shm", "-journal"]) regularFile(this.dbPath + suffix);
    const fd = fs.openSync(this.dbPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | (exists ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL), 0o600);
    try { fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec(PRAGMAS);
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sync_meta'").get()) {
        if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) throw new Error("Unrecognized health.sqlite schema.");
        transaction(db, () => db.exec(SCHEMA));
      }
      getMeta(db);
      return this.#db = db;
    } catch (err) { db.close(); throw err; }
  }

  #read(): DatabaseSync | undefined {
    if (this.#closed) throw new Error("Apple Health store is closed.");
    return this.#open(false);
  }

  getClearState(): ClearState {
    const db = this.#read();
    return db ? checkEpoch(db) : { clearEpoch: 0, clearedAt: 0 };
  }

  getClusterMeta(): (Meta & { sha256?: string }) | undefined {
    const db = this.#read();
    return db ? { ...getMeta(db), sha256: this.#backupSha } : undefined;
  }

  getStatus(config: AppleHealthOwnerConfig): AppleHealthOwnerStatus {
    const db = this.#read();
    const coverage = coverageFor(db, APPLE_HEALTH_CATEGORIES);
    const sources = (db?.prepare(`SELECT s.*, COALESCE(d.days, 0) days FROM health_sources s LEFT JOIN
      (SELECT source_device_id, COUNT(DISTINCT local_date) days FROM health_dates GROUP BY source_device_id) d USING(source_device_id)
      ORDER BY last_synced_at DESC, source_device_id`).all() ?? []).map(row => ({
        sourceDeviceId: String(row.source_device_id), deviceName: String(row.device_name),
        sourceKind: row.source_kind as AppleHealthSourceKind, platformVersion: row.platform_version == null ? undefined : String(row.platform_version),
        timezone: row.timezone == null ? undefined : String(row.timezone), enabledCategories: JSON.parse(String(row.enabled_categories)) as AppleHealthCategory[],
        lastSyncedAt: Number(row.last_synced_at), sampleDays: Number(row.days),
      }));
    return { config, ...this.getClearState(), earliestDate: coverage.earliestDate, latestDate: coverage.latestDate,
      totalDays: coverage.totalDays, totalWorkouts: Number(db?.prepare("SELECT COUNT(*) n FROM health_workouts").get()?.n ?? 0),
      totalSleepNights: Number(db?.prepare("SELECT COUNT(*) n FROM health_sleep_nights").get()?.n ?? 0),
      lastSyncedAt: sources[0]?.lastSyncedAt, sources };
  }

  getCoverage(categories: readonly AppleHealthCategory[]): AppleHealthCoverage {
    return coverageFor(this.#read(), categories);
  }

  getSyncState(sourceDeviceId: string, config: AppleHealthOwnerConfig): AppleHealthSourceSyncState {
    const row = this.#read()?.prepare("SELECT last_synced_at FROM health_sources WHERE source_device_id=?").get(sourceDeviceId);
    return { sourceDeviceId, enabled: config.enabled, allowedCategories: config.allowedCategories, retentionDays: config.retentionDays,
      ...this.getClearState(), lastSyncedAt: row ? Number(row.last_synced_at) : undefined };
  }

  query(action: AppleHealthQueryAction, options: AppleHealthQueryOptions = {}, categories: readonly AppleHealthCategory[] = APPLE_HEALTH_CATEGORIES) {
    const db = this.#read();
    const coverage = coverageFor(db, categories);
    const { from, to, limit } = queryWindow(action, options, coverage.latestDate);
    const all = (sql: string, ...params: SQLInputValue[]) => db?.prepare(sql).all(...params) ?? [];
    const daily = (metric?: string) => !categories.length ? [] : all(`SELECT ${DAILY_FIELDS} FROM
      (SELECT *, ${RANK} FROM health_daily_metrics WHERE local_date BETWEEN ? AND ? AND category IN
      (${placeholders(categories.length)}) ${metric ? "AND metric=?" : ""}) WHERE rank=1 ORDER BY local_date DESC, metric`,
      from, to, ...categories, ...(metric ? [metric] : []));
    const sleep = () => categories.includes("sleep") ? all(`SELECT ${SLEEP_FIELDS} FROM health_sleep_nights
      WHERE local_wake_date BETWEEN ? AND ? ORDER BY local_wake_date DESC`, from, to) : [];
    const workouts = () => categories.includes("workouts") ? all(`SELECT ${WORKOUT_FIELDS} FROM health_workouts
      WHERE local_date BETWEEN ? AND ? ${options.activityType ? "AND activity_type=?" : ""} ORDER BY start_ms DESC LIMIT ?`,
      from, to, ...(options.activityType ? [workoutType(options.activityType)] : []), limit) : [];
    if (action === "sleep") return { coverage, sleepNights: sleep() };
    if (action === "workouts") return { coverage, workouts: workouts() };
    if (action === "summary") return { coverage, dailyMetrics: daily(), sleepNights: sleep(), workouts: workouts(),
      bodySamples: categories.includes("body") ? all(`SELECT ${BODY_FIELDS} FROM health_body_samples
        WHERE local_date BETWEEN ? AND ? ORDER BY measured_at_ms DESC LIMIT ?`, from, to, limit) : [] };
    if (action !== "trends") throw new AppleHealthStoreError(400, { error: "invalid_health_query" });
    const metric = options.metric ?? "steps";
    let unit: string | undefined;
    let series: { localDate: string; value: number }[];
    if (metric === "sleep_hours") {
      unit = "h";
      series = sleep().map(r => ({ localDate: String(r.localWakeDate), value: Number(r.totalAsleepSec) / 3600 }));
    } else if (APPLE_HEALTH_BODY_METRICS.some(key => key === metric)) {
      unit = metric === "body_mass_kg" ? "kg" : "pct";
      series = categories.includes("body") ? all(`SELECT local_date, value FROM (SELECT *, ROW_NUMBER() OVER
        (PARTITION BY local_date ORDER BY measured_at_ms DESC, hk_uuid) rank FROM health_body_samples WHERE metric=? AND local_date BETWEEN ? AND ?)
        WHERE rank=1 ORDER BY local_date DESC`, metric, from, to).map(r => ({ localDate: String(r.local_date), value: Number(r.value) })) : [];
    } else if (APPLE_HEALTH_DAILY_METRIC_KEYS.some(key => key === metric)) {
      series = daily(metric).flatMap(r => {
        unit = String(r.unit);
        const value = r.sum ?? r.avg ?? r.latest;
        return value == null ? [] : [{ localDate: String(r.localDate), value: Number(value) }];
      });
    } else throw new AppleHealthStoreError(400, { error: "invalid_health_metric" });
    series.reverse();
    const values = series.map(r => r.value);
    const statistics = values.length ? { avg: values.reduce((a,b) => a+b, 0) / values.length, min: Math.min(...values),
      max: Math.max(...values), delta: values.at(-1)! - values[0]! } : null;
    return { coverage, metric, unit, series, statistics };
  }

  ingest(sourceDeviceId: string, batch: AppleHealthSyncBatch, getConfig: ReadConfig): Promise<AppleHealthSyncBatchResponse> {
    return this.#enqueue(() => {
      enabledConfig(getConfig);
      const db = this.#open(true);
      const response = transaction(db, () => {
        const config = enabledConfig(getConfig);
        const state = checkEpoch(db, batch.clearEpoch);
        const prior = db.prepare("SELECT content_hash FROM health_sync_batches WHERE clear_epoch=? AND source_device_id=? AND batch_id=?")
          .get(state.clearEpoch, sourceDeviceId, batch.batchId);
        const now = Date.now();
        if (prior && prior.content_hash !== batch.contentHash) throw new AppleHealthStoreError(409, { error: "batch_content_conflict" });
        const result: AppleHealthSyncBatchResponse = { ok: true, batchId: batch.batchId, duplicateBatch: !!prior,
          ...state, accepted: counts(), ignoredDisallowedCategoryCount: 0, filteredBeforeClearedAtCount: 0, serverTimeMs: now };
        if (prior) return result;
        const write = new HealthWriter(db, sourceDeviceId, batch.sourceKind, config, state.clearedAt, now);
        for (const row of batch.deletedUuids ?? []) if (row.domain === "daily") write.remove(row);
        for (const row of batch.dailyMetrics ?? []) write.daily(row);
        for (const row of batch.sleepSegments ?? []) write.sleep(row);
        for (const row of batch.workouts ?? []) write.workout(row);
        for (const row of batch.bodySamples ?? []) write.body(row);
        for (const row of batch.deletedUuids ?? []) if (row.domain !== "daily") write.remove(row);
        for (const date of write.nights) recomputeNight(db, date);
        write.source(batch);
        db.prepare("INSERT INTO health_sync_batches VALUES (?,?,?,?,?)").run(state.clearEpoch, sourceDeviceId, batch.batchId, batch.contentHash, now);
        pruneRows(db, config.retentionDays, now);
        return { ...result, accepted: write.accepted, filteredBeforeClearedAtCount: write.filteredBeforeClearedAtCount,
          ignoredDisallowedCategoryCount: write.ignoredDisallowedCategoryCount };
      });
      if (!response.duplicateBatch) this.#changed();
      return response;
    });
  }

  publishImport(stagedPath: string, clearEpoch: number, getConfig: ReadConfig, signal?: AbortSignal) {
    return this.#enqueue(async () => {
      signal?.throwIfAborted();
      enabledConfig(getConfig);
      this.#open(true);
      // A separate connection keeps concurrent Hub reads on the last committed snapshot between bounded publish slices.
      const db = new DatabaseSync(this.dbPath);
      try {
        db.exec(PRAGMAS);
        const staged = new DatabaseSync(stagedPath, { readOnly: true });
        try {
          db.exec("BEGIN IMMEDIATE");
          try {
            const config = enabledConfig(getConfig);
            const { clearedAt } = checkEpoch(db, clearEpoch);
            const write = new HealthWriter(db, APPLE_HEALTH_EXPORT_SOURCE_ID, "mac_import", config, clearedAt, Date.now());
            let processed = 0;
            for (const item of staged.prepare("SELECT domain,payload FROM import_rows").iterate()) {
              const row = JSON.parse(String(item.payload));
              switch (item.domain) {
                case "daily": write.daily(row, row.earliestSampleMs); break;
                case "sleep": write.sleep(row); break;
                case "workouts": write.workout(row); break;
                case "body": write.body(row); break;
                default: throw new Error("Unexpected Apple Health staging record.");
              }
              if (++processed % 128 === 0) { await yieldToHub(); signal?.throwIfAborted(); }
            }
            for (const night of write.nights) {
              for (const _ of sweepNight(db, night)) { await yieldToHub(); signal?.throwIfAborted(); }
              if (++processed % 16 === 0) { await yieldToHub(); signal?.throwIfAborted(); }
            }
            const current = enabledConfig(getConfig);
            if (config.allowedCategories.some(c => !current.allowedCategories.includes(c))) {
              throw new AppleHealthStoreError(409, { error: "health_import_consent_changed" });
            }
            signal?.throwIfAborted();
            write.source({ deviceName: "Apple Health export", enabledCategories: config.allowedCategories });
            pruneRows(db, current.retentionDays, Date.now());
            const floor = current.retentionDays > 0 ? new Date(Date.now() - current.retentionDays * DAY).toISOString().slice(0, 10) : "";
            let importedDays = 0, importedWorkouts = 0, importedSleepNights = 0;
            for (const [date, workouts] of write.importDays) {
              if (date < floor) continue;
              importedDays++;
              importedWorkouts += workouts;
              if (write.nights.has(date)) importedSleepNights++;
            }
            db.exec("COMMIT");
            this.#changed();
            return { importedDays, importedWorkouts, importedSleepNights };
          } catch (err) { if (db.isTransaction) db.exec("ROLLBACK"); throw err; }
        } finally { staged.close(); }
      } finally { db.close(); }
    });
  }

  deleteSource(sourceDeviceId: string): Promise<void> {
    return this.#enqueue(() => {
      const db = this.#open(false);
      if (!db) return;
      const removed = transaction(db, () => {
        const dates = db.prepare("SELECT DISTINCT local_wake_date FROM health_sleep_segments WHERE source_device_id=?").all(sourceDeviceId);
        db.prepare("DELETE FROM health_sample_sources WHERE source_device_id=?").run(sourceDeviceId);
        for (const [domain, table] of Object.entries(SAMPLE_TABLES)) {
          const remaining = `SELECT MIN(source_device_id) FROM health_sample_sources WHERE domain=? AND hk_uuid=${table}.hk_uuid`;
          db.prepare(`DELETE FROM ${table} WHERE source_device_id=? AND (${remaining}) IS NULL`).run(sourceDeviceId, domain);
          db.prepare(`UPDATE ${table} SET source_device_id=(${remaining}) WHERE source_device_id=?`).run(domain, sourceDeviceId);
        }
        for (const row of dates) recomputeNight(db, String(row.local_wake_date));
        db.prepare("DELETE FROM health_daily_metrics WHERE source_device_id=?").run(sourceDeviceId);
        db.prepare("DELETE FROM health_daily_tombstones WHERE source_device_id=?").run(sourceDeviceId);
        db.prepare("DELETE FROM health_sync_batches WHERE source_device_id=?").run(sourceDeviceId);
        return db.prepare("DELETE FROM health_sources WHERE source_device_id=?").run(sourceDeviceId).changes;
      });
      if (removed) this.#changed();
    });
  }

  prune(retentionDays: number): Promise<number> {
    return this.#enqueue(() => {
      const db = retentionDays ? this.#open(false) : undefined;
      if (!db) return 0;
      const changed = transaction(db, () => pruneRows(db, retentionDays, Date.now()));
      if (changed) this.#changed();
      return changed;
    });
  }

  clearAll(expectedClearEpoch?: number, onCommitted?: () => void) {
    return this.#enqueue(() => {
      const db = this.#open(true);
      const state = transaction(db, () => {
        const old = checkEpoch(db, expectedClearEpoch);
        for (const table of ["health_daily_metrics", "health_daily_tombstones", "health_sleep_segments", "health_sleep_nights", "health_workouts",
          "health_body_samples", "health_sample_sources", "health_sync_batches", "health_sources"]) db.exec(`DELETE FROM ${table}`);
        const clearEpoch = old.clearEpoch + 1, clearedAt = Math.max(old.clearedAt, Date.now());
        db.prepare("UPDATE sync_meta SET clear_epoch=?,applied_clear_epoch=?,cleared_at=? WHERE id=1").run(clearEpoch, clearEpoch, clearedAt);
        return { ok: true as const, clearEpoch, clearedAt };
      });
      this.#changed();
      onCommitted?.();
      const checkpoint = () => {
        if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) throw new Error("Apple Health WAL checkpoint was busy.");
      };
      checkpoint();
      db.exec("VACUUM");
      checkpoint();
      return state;
    });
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
    this.#db?.close();
    this.#db = undefined;
  }
}
