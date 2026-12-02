import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Readable } from "node:stream";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppleHealthImportLimits } from "../packages/hub/src/connectors/apple-health-import.js";
import { AppleHealthService } from "../packages/hub/src/connectors/apple-health-service.js";
import { APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2 } from "@kulo/protocol";

interface Entry {
  name: string;
  content?: string;
  method?: number;
  flags?: number;
  mode?: number;
  declaredSize?: number;
  badCrc?: boolean;
}

// Tiny standard archives with real offsets, sizes and CRCs exercise the same reader used for uploads.
function zip(entries: Entry[], zip64 = false) {
  const files: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.from(entry.content ?? "");
    const method = entry.method ?? 8;
    const packed = method === 8 ? deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(entry.flags ?? 0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entry.badCrc ? 1 : crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(entry.declaredSize ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(0x0314, 4);
    local.copy(header, 6, 4, 28);
    header.writeUInt32LE(((entry.mode ?? 0o100600) << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    files.push(local, name, packed);
    central.push(header, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : directory.length, 12);
  end.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  const suffix: Buffer[] = [];
  if (zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(directory.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50);
    locator.writeBigUInt64LE(BigInt(offset + directory.length), 8);
    locator.writeUInt32LE(1, 16);
    suffix.push(record, locator);
  }
  return Buffer.concat([...files, directory, ...suffix, end]);
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
async function createService(importLimits?: Partial<AppleHealthImportLimits>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "kulo-health-import-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const identityDir = path.join(root, "identity");
  const newIdentityDir = path.join(root, "new-identity");
  const staging = path.join(stateDir, "cache", "health-import");
  await mkdir(path.join(staging, "interrupted"), { recursive: true });
  await writeFile(path.join(staging, "interrupted", "input.zip"), "stale");
  const service = new AppleHealthService({
    stateDir, identityDir, getIdentityDir: () => newIdentityDir, canWrite: () => true,
    saveConfig: async () => {}, importLimits,
  });
  cleanup.push(() => service.close());
  await service.start();
  await service.updateConfig({ enabled: true, retentionDays: 0 });
  async function wait(jobId: string) {
    await vi.waitFor(() => {
      expect(service.getImportJob(jobId)?.status).toMatch(/^(succeeded|failed|cancelled)$/);
    }, { interval: 10, timeout: 10_000 });
    return service.getImportJob(jobId)!;
  }
  async function upload(content: Buffer | string, name = "export.xml") {
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    const job = await service.startUpload(Readable.from([bytes.subarray(0, 5), bytes.subarray(5)]), name);
    return wait(job.jobId);
  }
  async function stagedJobs() {
    return readdir(staging).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
  }
  return { service, root, stateDir, identityDir, newIdentityDir, staging, upload, stagedJobs, wait };
}

const start = "2026-11-25 06:00:00 +0530";
const minute = "2026-11-25 06:01:00 +0530";
const twoMinutes = "2026-11-25 06:02:00 +0530";
function record(type: string, unit: string, value: number, source: string, from = start, to = start) {
  return `<Record type="HKQuantityTypeIdentifier${type}" unit="${unit}" value="${value}" ${source} startDate="${from}" endDate="${to}"/>`;
}
const iphone = 'sourceName="iPhone"';
const watch = 'sourceName="Fitness" device="&lt;Apple Watch&gt;"';
const dtd = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE HealthData [\n<!-- Apple system uses % as a unit, with public field names -->\n<!ELEMENT HealthData (Record*,Workout*)>\n<!ATTLIST HealthData locale CDATA "system 100% public">\n]>\n';
const steps = record("StepCount", "count", 100, iphone, start, twoMinutes)
  + record("StepCount", "count", 60, watch, minute, twoMinutes);
const sample = `<HealthData>${steps}</HealthData>`;

function storedRows(service: AppleHealthService, sql: string) {
  return service.store.withReadDb(db => db!.prepare(sql).all());
}

describe("Apple Health v2 XML import", () => {
  it("converts 24 quantity metrics, honors their aggregation and rejects out-of-range temperatures", async () => {
    const { service, upload } = await createService();
    const examples = [
      ["StepCount", "count", 41, "steps", 41], ["ActiveEnergyBurned", "kJ", 418.4, "active_energy_kcal", 100],
      ["BasalEnergyBurned", "kcal", 1200, "basal_energy_kcal", 1200], ["DistanceWalkingRunning", "km", 2, "distance_walking_running_m", 2000],
      ["FlightsClimbed", "count", 5, "flights_climbed", 5], ["AppleExerciseTime", "s", 180, "exercise_minutes", 3],
      ["AppleStandTime", "min", 12, "stand_minutes", 12], ["HeartRate", "count/min", 75, "heart_rate_bpm", 75],
      ["RestingHeartRate", "bpm", 55, "resting_heart_rate_bpm", 55], ["WalkingHeartRateAverage", "count/min", 95, "walking_heart_rate_avg_bpm", 95],
      ["HeartRateRecoveryOneMinute", "bpm", 24, "hr_recovery_1m_bpm", 24], ["HeartRateVariabilitySDNN", "s", 0.044, "hrv_sdnn_ms", 44],
      ["VO2Max", "mL/kg/min", 40, "vo2_max", 40], ["RespiratoryRate", "rpm", 14, "respiratory_rate_rpm", 14],
      ["OxygenSaturation", "%", 0.97, "spo2_pct", 97], ["AppleSleepingWristTemperature", "degF", 98.6, "sleeping_wrist_temp_c", 37],
      ["AppleSleepingBreathingDisturbances", "count", 2.5, "sleep_breathing_disturbances", 2.5],
      ["BloodPressureSystolic", "mmHg", 121, "bp_systolic_mmhg", 121], ["BloodPressureDiastolic", "mmHg", 72, "bp_diastolic_mmhg", 72],
      ["BloodGlucose", "mmol&lt;180.1558800000541&gt;/L", 5.5, "blood_glucose_mg_dl", 99.085734],
      ["TimeInDaylight", "s", 1800, "daylight_minutes", 40], ["EnvironmentalAudioExposure", "dBASPL", 45, "env_audio_db", 55],
      ["HeadphoneAudioExposure", "dBASPL", 71, "headphone_audio_db", 71], ["DietaryWater", "L", 1, "dietary_water_ml", 1129.5735295625],
    ] as const;
    const quantities = examples.filter(([type]) => type !== "BloodPressureDiastolic")
      .map(([type, unit, value]) => record(type, unit, value, iphone)).join("");
    const correlation = '<Correlation type="HKCorrelationTypeIdentifierBloodPressure">'
      + record("BloodPressureSystolic", "mmHg", 121, iphone) + record("BloodPressureDiastolic", "mmHg", 72, iphone) + "</Correlation>";
    const extra = record("TimeInDaylight", "min", 10, iphone) + record("EnvironmentalAudioExposure", "dB", 65, iphone)
      + record("DietaryWater", "fl_oz_us", 1, iphone) + record("DietaryWater", "mL", 100, iphone)
      + record("AppleSleepingWristTemperature", "C", 10, iphone) + record("AppleSleepingWristTemperature", "°F", 130, iphone);
    expect(await upload("<HealthData>" + quantities + correlation + extra + "</HealthData>")).toMatchObject({ status: "succeeded", importedDays: 1 });
    const rows = storedRows(service, "SELECT * FROM health_daily_metrics");
    expect(rows).toHaveLength(examples.length);
    for (const [, , , metric, value] of examples) {
      const row = rows.find(r => r.metric === metric);
      const { category, unit, isCumulative } = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[metric];
      expect(row, metric).toMatchObject({ local_date: "2026-11-25", unit, category });
      expect(row![isCumulative ? "sum_value" : "avg_value"], metric).toBeCloseTo(value, 7);
      expect(row![isCumulative ? "avg_value" : "sum_value"], metric).toBeNull();
    }
    expect(rows.find(r => r.metric === "bp_systolic_mmhg")?.sample_count).toBe(1);
    expect(rows.find(r => r.metric === "sleeping_wrist_temp_c")?.sample_count).toBe(1);
    expect(rows.some(r => r.metric === "state_of_mind_valence" || r.metric === "mindful_minutes")).toBe(false);
  });

  it("unions overlapping mindful sessions across sources and splits them at the local midnight", async () => {
    const { service, upload } = await createService();
    const session = (from: string, to: string, source: string) => `<Record type="HKCategoryTypeIdentifierMindfulSession"
      startDate="${from} +0000" endDate="${to} +0000" ${source}><MetadataEntry key="HKTimeZone" value="Asia/Kolkata"/></Record>`;
    // Local midnight is 18:30 UTC. Sessions arrive out of order, including an exact duplicate.
    const first = session("2026-11-25 18:28:30", "2026-11-25 18:31:30", iphone);
    const second = session("2026-11-25 18:29:00", "2026-11-25 18:32:00", watch);
    const third = session("2026-11-25 18:33:15", "2026-11-25 18:33:45", iphone);
    const empty = session("2026-11-27 00:00:00", "2026-11-27 00:00:00", iphone);
    expect(await upload("<HealthData>" + second + first + third + first + empty + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(storedRows(service, "SELECT local_date,sum_value FROM health_daily_metrics ORDER BY local_date")).toEqual([
      { local_date: "2026-11-25", sum_value: 1.5 }, { local_date: "2026-11-26", sum_value: 2.5 },
    ]);
    await service.updateConfig({ allowedCategories: ["heart"] });
    expect(await upload("<HealthData>" + session("2026-11-28 12:00:00", "2026-11-28 12:30:00", watch) + "</HealthData>"))
      .toMatchObject({ status: "succeeded", importedDays: 0 });
    expect(storedRows(service, "SELECT local_date FROM health_daily_metrics")).toHaveLength(2);
  });

  it("retains a supplied state-of-mind valence, including zero, and omits invalid or absent values", async () => {
    const { service, upload } = await createService();
    const mood = (value: string) => `<StateOfMind startDate="${start}" endDate="${start}" ${value}/>`;
    const xml = ['valence="-0.5"', 'valence="0"', 'valence="-1.3"', ""].map(mood).join("");
    expect(await upload("<HealthData>" + xml + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(storedRows(service, "SELECT metric,avg_value,min_value,max_value,sample_count FROM health_daily_metrics")).toEqual([
      { metric: "state_of_mind_valence", avg_value: -0.25, min_value: -0.5, max_value: 0, sample_count: 2 },
    ]);
  });

  it("normalizes five body metrics and drops samples outside their protocol bounds", async () => {
    const { service, upload } = await createService();
    const rows = [
      ["BodyMass", "g", 66400], ["BodyFatPercentage", "%", 0.21], ["Height", "ft", 5.5], ["Height", "in", 72], ["Height", "cm", 162],
      ["BodyMassIndex", "count", 25], ["LeanBodyMass", "kg", 48], ["BodyMass", "kg", 0.2], ["BodyFatPercentage", "%", 120],
      ["Height", "m", 10], ["BodyMassIndex", "count", 4.99], ["LeanBodyMass", "kg", 401],
    ] as const;
    expect(await upload("<HealthData>" + rows.map(([k, u, v]) => record(k, u, v, iphone)).join("") + "</HealthData>"))
      .toMatchObject({ status: "succeeded" });
    const samples = storedRows(service, "SELECT metric,unit,value FROM health_body_samples ORDER BY metric,value");
    expect(samples).toHaveLength(7);
    expect(samples).toMatchObject([
      { metric: "bmi", unit: "count", value: 25 }, { metric: "body_fat_pct", unit: "pct", value: 21 },
      { metric: "body_mass_kg", unit: "kg", value: expect.closeTo(66.4) },
      ...[162, 167.64, 182.88].map(v => ({ metric: "height_cm", unit: "cm", value: expect.closeTo(v) })),
      { metric: "lean_body_mass_kg", unit: "kg", value: 48 },
    ]);
  });

  it("imports workout and cycling dynamics from statistics and unit-bearing elevation metadata", async () => {
    const { service, upload } = await createService();
    const stat = (type: string, unit: string, avg: number) =>
      `<WorkoutStatistics type="HKQuantityTypeIdentifier${type}" unit="${unit}" average="${avg}"/>`;
    const workout = (activity: string, stats: string, elevation: string) => `<Workout workoutActivityType="HKWorkoutActivityType${activity}"
      startDate="${start}" endDate="${twoMinutes}">${stats}<MetadataEntry key="HKElevationAscended" value="${elevation}"/></Workout>`;
    const running = stat("RunningPower", "kW", 0.24) + stat("RunningSpeed", "km/hr", 12) + stat("RunningStrideLength", "cm", 105)
      + stat("RunningGroundContactTime", "s", 0.252) + stat("RunningVerticalOscillation", "mm", 81);
    const cycling = stat("CyclingSpeed", "mph", 10) + stat("CyclingCadence", "count/min", 92) + stat("CyclingPower", "J/s", 185);
    expect(await upload("<HealthData>" + workout("Running", running, "3200 cm") + workout("Cycling", cycling, "41 m") + "</HealthData>"))
      .toMatchObject({ status: "succeeded", importedWorkouts: 2 });
    expect(service.query("workouts")).toMatchObject({ workouts: expect.arrayContaining([
      expect.objectContaining({ activityType: "running", avgPowerW: 240, avgPaceSecPerKm: 300, avgStrideLengthM: 1.05,
        avgGctMs: 252, avgVerticalOscCm: expect.closeTo(8.1), elevationGainM: 32 }),
      expect.objectContaining({ activityType: "cycling", avgPowerW: 185, avgPaceSecPerKm: expect.closeTo(1000 / 4.4704),
        avgCadenceSpm: 92, elevationGainM: 41 }),
    ]) });
  });

  it.each([["midnight", 0], ["midday", 12]] as const)("filters activity summaries against a %s clear and preserves both move modes", async (_, hour) => {
    const { service, upload } = await createService();
    const today = new Date().toISOString().slice(0, 10);
    const dayMs = 86_400_000, base = Date.parse(today + "T00:00:00Z") - 4 * dayMs;
    const date = (offset: number) => new Date(base + offset * dayMs).toISOString().slice(0, 10);
    const clock = vi.spyOn(Date, "now").mockReturnValue(base + hour * 3_600_000);
    try { await service.clearAll(); } finally { clock.mockRestore(); }
    const ring = (offset: number, attrs: string) => `<ActivitySummary dateComponents="${date(offset)}" ${attrs}/>`;
    const energy = 'activityMoveMode="HKActivityMoveModeActiveEnergy" activeEnergyBurned="418.4" activeEnergyBurnedGoal="836.8" '
      + 'activeEnergyBurnedUnit="kJ" appleExerciseTime="40" appleExerciseTimeGoal="30" appleStandHours="8" appleStandHoursGoal="12"';
    const move = 'moveMode="apple_move_time" appleMoveTime="0" appleMoveTimeGoal="60" isPaused="1"';
    const xml = ring(-1, energy) + ring(0, energy) + ring(1, energy) + ring(2, move)
      + '<ActivitySummary dateComponents="2026-02-31" activeEnergyBurned="500"/>';
    const job = await upload("<HealthData>" + xml + "</HealthData>");
    expect(job).toMatchObject({ status: "succeeded", importedDays: hour === 0 ? 3 : 2, progressRecords: 5 });
    const rings = storedRows(service, "SELECT * FROM health_activity_summaries ORDER BY local_date");
    expect(rings.map(r => r.local_date)).toEqual(hour === 0 ? [date(0), date(1), date(2)] : [date(1), date(2)]);
    expect(rings.at(-2)).toMatchObject({ move_mode: "active_energy", active_energy_kcal: expect.closeTo(100),
      active_energy_goal: expect.closeTo(200), move_time_min: null, exercise_min: 40, exercise_goal: 30,
      stand_hours: 8, stand_goal: 12, is_paused: 0 });
    expect(rings.at(-1)).toMatchObject({ move_mode: "apple_move_time", active_energy_kcal: null, active_energy_goal: null,
      move_time_min: 0, move_time_goal: 60, exercise_min: null, stand_goal: null, is_paused: 1 });
  });

  it("stages only birth year and sex, and reimports cardio events under stable discrete sample IDs", async () => {
    const { service, upload } = await createService();
    const stagedTraits: unknown[] = [];
    const publish = service.store.publishImport.bind(service.store);
    vi.spyOn(service.store, "publishImport").mockImplementation((file, ...args) => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        for (const row of db.prepare("SELECT payload FROM import_rows WHERE domain='characteristics'").iterate())
          stagedTraits.push(JSON.parse(String(row.payload)));
      } finally { db.close(); }
      return publish(file, ...args);
    });
    const commits = vi.fn();
    service.store.setOnCommit(commits);
    const when = new Date(Date.now() - 86_400_000).toISOString();
    const event = (kind: string, metadata = "") =>
      `<Record type="HKCategoryTypeIdentifier${kind}" startDate="${when}" endDate="${when}">${metadata}</Record>`;
    const me = '<Me HKCharacteristicTypeIdentifierDateOfBirth="1988-04-03" HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexOther" '
      + 'HKCharacteristicTypeIdentifierBloodType="unused"/>';
    const xml = "<HealthData>" + me + event("HighHeartRateEvent", '<MetadataEntry key="HKMetadataKeyHeartRateEventThreshold" value="120 count/min"/>')
      + event("LowHeartRateEvent", '<MetadataEntry key="HKHeartRateEventThreshold" value="45"/>') + event("IrregularHeartRhythmEvent") + "</HealthData>";
    const selectEvents = () => storedRows(service, "SELECT metric,unit,hk_uuid,resolution_sec,meta_json FROM health_timeseries_samples ORDER BY metric");
    expect(await upload(xml)).toMatchObject({ status: "succeeded" });
    const events = selectEvents();
    expect(events).toEqual([
      { metric: "high_hr_event", unit: "event", resolution_sec: 0, hk_uuid: expect.stringMatching(/^export:[0-9a-f]{64}$/), meta_json: JSON.stringify({ thresholdBpm: 120 }) },
      { metric: "irregular_rhythm_event", unit: "event", resolution_sec: 0, hk_uuid: expect.stringMatching(/^export:/), meta_json: null },
      { metric: "low_hr_event", unit: "event", resolution_sec: 0, hk_uuid: expect.stringMatching(/^export:/), meta_json: JSON.stringify({ thresholdBpm: 45 }) },
    ]);
    expect(await upload(xml)).toMatchObject({ status: "succeeded" });
    expect(selectEvents()).toEqual(events);
    expect(stagedTraits).toEqual(Array(2).fill({ birthYear: 1988, biologicalSex: "other" }));
    expect(storedRows(service, "SELECT * FROM health_characteristics")).toEqual([{
      source_device_id: "apple-health-export", birth_year: 1988, biological_sex: "other", updated_at: expect.any(Number),
    }]);
    expect(commits).toHaveBeenCalledTimes(2);
    expect(commits).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "import", sourceDeviceId: "apple-health-export",
      isBackfill: true, suppressProactiveEvents: true, characteristicsUpdated: true }));
  });

  it("publishes a staged workout HR series after its parent without deriving points from summary statistics", async () => {
    const { service, root } = await createService();
    const staged = path.join(root, "curves.sqlite");
    const now = Date.now(), startMs = now - 60_000;
    const localDate = new Date(startMs).toISOString().slice(0, 10);
    const workout = { hkUuid: "export:test-workout", activityType: "running", startMs, endMs: now, durationSec: 60, timezone: "UTC" };
    const db = new DatabaseSync(staged);
    try {
      db.exec("CREATE TABLE import_rows(domain TEXT,payload TEXT)");
      const insert = db.prepare("INSERT INTO import_rows(domain,payload) VALUES (?,?)");
      insert.run("workout_hr", JSON.stringify({ workoutHkUuid: workout.hkUuid, localDate, stepSec: 10, points: [[0, 118], [50, 135]] }));
      insert.run("workouts", JSON.stringify(workout));
    } finally { db.close(); }
    expect(await service.store.publishImport(staged, 0, () => service.getConfig()))
      .toEqual({ importedDays: 1, importedWorkouts: 1, importedSleepNights: 0 });
    expect(storedRows(service, "SELECT offset_sec,hr_bpm FROM health_workout_hr_samples ORDER BY offset_sec")).toEqual([
      { offset_sec: 0, hr_bpm: 118 }, { offset_sec: 50, hr_bpm: 135 },
    ]);
  });
});

describe("Apple Health export import", () => {
  it.each([["export.xml", 8, false], ["导出.xml", 0, false], ["Exportación.xml", 8, true]] as const)(
    "stages and publishes the single localized %s in a ZIP", async (name, method, zip64) => {
      const { service, upload, stagedJobs } = await createService();
      expect(await stagedJobs()).toEqual([]);
      const input = zip([
        { name: "apple_health_export/", mode: 0o040700 },
        { name: "apple_health_export/export_CDA.XML", content: "<ClinicalDocument/>" },
        { name: "apple_health_export/" + name, method, content: sample },
      ], zip64);
      const job = await upload(input, "export.zip");
      expect(job).toMatchObject({ status: "succeeded", importedDays: 1 });
      expect(service.query("trends", { metric: "steps" })).toMatchObject({ series: [{ localDate: "2026-11-25", value: 110 }] });
      expect(await stagedJobs()).toEqual([]);
    },
  );

  it("imports local XML with Apple's internal DTD and bounded, source-deduplicated daily statistics", async () => {
    const { root, service, wait, stagedJobs } = await createService();
    const hrWatch = 'sourceName="Fitness" sourceBundleId="com.apple.Watch"';
    const extra = record("HeartRate", "count/min", 120, iphone) + record("HeartRate", "count/min", 80, hrWatch)
      + record("HeartRate", "count/min", 100, hrWatch, minute, minute)
      + record("ActiveEnergyBurned", "kcal", 7, watch) + record("ActiveEnergyBurned", "kJ", 8.368, iphone)
      + record("BodyMass", "g", 66500, 'sourceName="Scale &amp; &#65;"')
      + record("BodyFatPercentage", "%", 0.21, iphone)
      + `<Record type="HKCategoryTypeIdentifierSleepAnalysis" value="HKCategoryValueSleepAnalysisAsleepDeep" startDate="${start}" endDate="${minute}"/>`
      + `<Workout workoutActivityType="HKWorkoutActivityTypeRunning" startDate="${start}" endDate="${twoMinutes}" duration="2" durationUnit="min">
        <WorkoutStatistics type="HKQuantityTypeIdentifierActiveEnergyBurned" sum="41.84" unit="kJ"/>
        <WorkoutStatistics type="HKQuantityTypeIdentifierDistanceWalkingRunning" sum="1.5" unit="km"/>
        <WorkoutStatistics type="HKQuantityTypeIdentifierHeartRate" average="110" maximum="133" unit="count/min"/>
        <MetadataEntry key="HKIndoorWorkout" value="1"/></Workout>`;
    const input = path.join(root, "导出.xml");
    await writeFile(input, dtd + "<HealthData>" + steps + extra + "</HealthData>");
    expect(await wait((await service.startLocalImport(input)).jobId)).toMatchObject({
      status: "succeeded", importedDays: 1, importedSleepNights: 1, importedWorkouts: 1,
    });
    const result = service.query("summary");
    expect(result).toMatchObject({
      dailyMetrics: expect.arrayContaining([
        expect.objectContaining({ metric: "steps", sum: 110 }),
        expect.objectContaining({ metric: "heart_rate_bpm", avg: 90, min: 80, max: 100, sampleCount: 2 }),
        expect.objectContaining({ metric: "active_energy_kcal", sum: 7 }),
      ]),
      workouts: [expect.objectContaining({ activityType: "running", durationSec: 120, activeEnergyKcal: 10, distanceM: 1500, avgHrBpm: 110, maxHrBpm: 133 })],
      sleepNights: [expect.objectContaining({ deepSec: 60 })],
      bodySamples: expect.arrayContaining([expect.objectContaining({ value: 66.5 }), expect.objectContaining({ value: 21 })]),
    });
    expect(await stagedJobs()).toEqual([]);
  });

  it("uses event-local time zone metadata for daily attribution and falls back to the export offset", async () => {
    const { service, upload } = await createService();
    const time = "2026-11-25 02:30:00 +0530";
    const records = ["America/Los_Angeles", "Invalid/Timezone"].map((zone, i) =>
      record("StepCount", "count", i + 1, iphone, time.replace("02:30", "02:3" + i), time.replace("02:30", "02:3" + i))
        .replace("/>", '><MetadataEntry key="HKTimeZone" value="' + zone + '"/></Record>'));
    expect(await upload("<HealthData>" + records.join("") + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.query("trends", { metric: "steps" })).toMatchObject({
      series: [{ localDate: "2026-11-24", value: 1 }, { localDate: "2026-11-25", value: 2 }],
    });
  });

  it("preserves an internal DTD comment and an attribute split across stream chunks", async () => {
    const { service, upload } = await createService();
    const prefix = "<!DOCTYPE HealthData [<!--";
    const comment = prefix + "x".repeat(65_534 - prefix.length) + "-->\n";
    const content = comment + '<!ELEMENT HealthData ANY><!ATTLIST HealthData note CDATA "100% SYSTEM">]>';
    const root = content + '<HealthData note="';
    const padding = "x".repeat(131_070 - root.length);
    expect(await upload(root + padding + '&amp;&#x31;">' + steps + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.getStatus().totalDays).toBe(1);
  });

  it("uses surviving fractions of overlapping multi-minute heart measurements", async () => {
    const { service, upload } = await createService();
    const records = record("HeartRate", "count/min", 60, iphone, start, twoMinutes)
      + record("HeartRate", "count/min", 90, watch, minute, twoMinutes);
    expect(await upload("<HealthData>" + records + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.query("trends", { metric: "heart_rate_bpm" })).toMatchObject({ series: [{ value: 80 }] });
  });

  it("filters raw records on the clear day before rolling up that day's surviving samples", async () => {
    const { service, upload } = await createService();
    const { clearedAt } = await service.clearAll();
    const before = new Date(clearedAt - 1).toISOString();
    const after = new Date(clearedAt + 1).toISOString();
    const input = record("StepCount", "count", 99, watch, before, before) + record("StepCount", "count", 4, watch, after, after);
    expect(await upload("<HealthData>" + input + "</HealthData>")).toMatchObject({ status: "succeeded" });
    expect(service.query("trends", { metric: "steps" })).toMatchObject({ series: [{ value: 4 }] });
  });

  it.each([
    ["../evil.xml", /unsafe path/i, {}], ["/outside.xml", /unsafe path/i, {}],
    ["folder\\evil.xml", /unsafe path/i, {}], ["link.xml", /regular files/i, { mode: 0o120777 }],
    ["encrypted.xml", /encrypted/i, { flags: 1 }], ["method.xml", /compression method/i, { method: 12 }],
    ["bad-crc.xml", /zip structure/i, { badCrc: true }],
  ] as const)("rejects unsafe ZIP entry %s without publishing", async (name, error, options) => {
    const { service, upload, stagedJobs } = await createService();
    expect(await upload(zip([{ name, content: sample, ...options }]), "export.zip")).toMatchObject({ status: "failed", error: expect.stringMatching(error) });
    expect(service.getStatus().sources).toEqual([]);
    expect(await stagedJobs()).toEqual([]);
  });
  it.each([["a.xml", "b.xml"], ["export_cda.xml", "notes.txt"]])("validates exactly one non-CDA XML in the archive", async (...names) => {
    const { upload } = await createService();
    expect(await upload(zip(names.map(name => ({ name, content: sample }))), "sample.zip")).toMatchObject({
      status: "failed", error: expect.stringMatching(/exactly one/i),
    });
  });

  it.each([
    ['<!DOCTYPE HealthData [<!ENTITY marker "example">]><HealthData/>', /DTD/i],
    ['<!DOCTYPE HealthData SYSTEM "sample.dtd"><HealthData/>', /DTD/i],
    ['<!DOCTYPE HealthData PUBLIC "id" "sample.dtd"><HealthData/>', /DTD/i],
    ['<!DOCTYPE HealthData [%marker;]><HealthData/>', /DTD/i],
    ['<HealthData title="&marker;"/>', /entities/i],
    ["<ClinicalDocument/>", /root/i], ["<HealthData></Record>", /closing/i],
    ["<HealthData/><Extra/>", /root/i],
  ])("rejects an unsupported XML document before publication", async (xml, reason) => {
    const { service, upload, stagedJobs } = await createService();
    expect(await upload(String(xml))).toMatchObject({ status: "failed", error: expect.stringMatching(reason) });
    expect(service.getStatus().totalDays).toBe(0);
    expect(await stagedJobs()).toEqual([]);
  });

  it.each([
    [{ maxDecompressedBytes: 256 }, /decompressed byte limit/i],
    [{ ratioThresholdBytes: 128 }, /compression ratio/i],
  ] as const)("enforces actual runtime limits even with a misleading declared uncompressed size", async (limits, reason) => {
    const { upload } = await createService(limits);
    const body = "<HealthData>" + " ".repeat(32_000) + "</HealthData>";
    expect(await upload(zip([{ name: "export.xml", content: body, declaredSize: 128 }]), "export.zip")).toMatchObject({
      status: "failed", error: expect.stringMatching(reason),
    });
  });
  it.each([
    [{ maxTokenBytes: 20 }, '<HealthData name="0123456789"/>', /token/i],
    [{ maxAttributes: 1 }, '<HealthData a="1" b="2"/>', /attribute/i],
    [{ maxDepth: 1 }, "<HealthData><Record/></HealthData>", /nesting/i],
    [{ maxTokens: 2 }, "<HealthData><Record/></HealthData>", /token/i],
  ] as const)("enforces XML parsing budgets", async (limits, input, reason) => {
    const { upload } = await createService(limits);
    expect(await upload(input)).toMatchObject({ status: "failed", error: expect.stringMatching(reason) });
  });

  it("rejects local links, FIFOs, directories, state and both identity paths before worker admission", async () => {
    const { service, root, stateDir, identityDir, newIdentityDir, stagedJobs } = await createService();
    const regular = path.join(root, "export.xml");
    await writeFile(regular, sample);
    const link = path.join(root, "link.xml");
    await symlink(regular, link);
    const fifo = path.join(root, "pipe");
    const unsafe = [root, link];
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [fifo]);
      unsafe.push(fifo);
    }
    for (const dir of [stateDir, identityDir, newIdentityDir]) {
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, "private.xml");
      await writeFile(file, sample);
      unsafe.push(file);
    }
    const alias = path.join(root, "aliased-root");
    await symlink(stateDir, alias, "dir");
    unsafe.push(path.join(alias, "private.xml"));
    for (const input of unsafe) await expect(service.startLocalImport(input)).rejects.toMatchObject({ status: 400 });
    expect(await stagedJobs()).toEqual([]);
  });

  it("bounds streaming uploads and wall time, and unlinks partially written private staging", async () => {
    const { service, staging, stagedJobs } = await createService({ maxUploadBytes: 80, timeoutMs: 900 });
    const stream = new PassThrough();
    const accepted = service.startUpload(stream, "导出.xml");
    const timeout = expect(accepted).rejects.toMatchObject({ status: 408 });
    stream.write("<HealthData>");
    await vi.waitFor(async () => {
      const [id] = await stagedJobs();
      expect(id).toBeTruthy();
      const jobDir = path.join(staging, id!);
      const file = path.join(jobDir, "input.xml");
      expect((await stat(jobDir)).mode & 0o777).toBe(0o700);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await readFile(file)).toString()).toBe("<HealthData>");
    }, { interval: 5 });
    await timeout;
    stream.end();
    expect(await stagedJobs()).toEqual([]);
    await expect(service.startUpload(Readable.from([Buffer.alloc(81)]))).rejects.toMatchObject({ status: 413 });
    expect(await stagedJobs()).toEqual([]);
  });

  it("cancels active workers and in-flight uploads on clear, purging job details and all staged files", async () => {
    const { service, stagedJobs, upload } = await createService();
    const previous = await upload(sample);
    const active = await service.startUpload(Readable.from([Buffer.from("<HealthData>" + steps.repeat(2000) + "</HealthData>")]));
    await expect(service.clearAll(5)).rejects.toMatchObject({ status: 409 });
    expect((await service.clearAll(0)).clearEpoch).toBe(1);
    expect(service.getImportJob(active.jobId)).toMatchObject({ status: "cancelled" });
    expect(service.getImportJob(previous.jobId)).toBeUndefined();
    expect(service.getStatus()).toMatchObject({ totalDays: 0, sources: [] });
    expect(service.getStatus().importJob).toBeUndefined();
    expect(await stagedJobs()).toEqual([]);
    const stream = new PassThrough();
    const cancelled = expect(service.startUpload(stream)).rejects.toMatchObject({ status: 409 });
    stream.write("<HealthData>");
    await service.clearAll(1);
    await cancelled;
    stream.end();
    expect(await stagedJobs()).toEqual([]);
  });
});
