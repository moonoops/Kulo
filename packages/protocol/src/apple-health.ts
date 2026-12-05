import { z } from "zod";
import { count, finite, localDate, nonempty, nonnegative, timestampMs } from "./zod-common.js";

export const APPLE_HEALTH_MAX_BATCH_SAMPLES = 250;
export const APPLE_HEALTH_MAX_BATCH_BYTES = 1_500_000;
export const APPLE_HEALTH_PROTOCOL_VERSION_V2 = 2 as const;
export const APPLE_HEALTH_HOT_TIMESERIES_DAYS = 30 as const;
export const APPLE_HEALTH_MAX_BATCH_TIMESERIES_SAMPLES = 600;
export const APPLE_HEALTH_MAX_BATCH_POINTS = 10_000;
export const APPLE_HEALTH_MAX_WORKOUT_HR_POINTS = 360;

export const APPLE_HEALTH_CATEGORIES = ["activity", "heart", "vitals", "sleep", "workouts", "body"] as const;
export const AppleHealthCategorySchema = z.enum(APPLE_HEALTH_CATEGORIES);
export type AppleHealthCategory = z.infer<typeof AppleHealthCategorySchema>;
export const APPLE_HEALTH_EXT_CATEGORIES = ["lifestyle"] as const;
export const AppleHealthExtCategorySchema = z.enum(APPLE_HEALTH_EXT_CATEGORIES);
export type AppleHealthExtCategory = z.infer<typeof AppleHealthExtCategorySchema>;
export const APPLE_HEALTH_ALL_CATEGORIES = [...APPLE_HEALTH_CATEGORIES, ...APPLE_HEALTH_EXT_CATEGORIES] as const;
export const AppleHealthAllCategorySchema = z.enum(APPLE_HEALTH_ALL_CATEGORIES);
export type AppleHealthAllCategory = z.infer<typeof AppleHealthAllCategorySchema>;

export const APPLE_HEALTH_DAILY_METRIC_DEFINITIONS = {
  steps: { category: "activity", unit: "count" }, active_energy_kcal: { category: "activity", unit: "kcal" },
  basal_energy_kcal: { category: "activity", unit: "kcal" }, distance_walking_running_m: { category: "activity", unit: "m" },
  flights_climbed: { category: "activity", unit: "count" }, exercise_minutes: { category: "activity", unit: "min" },
  stand_minutes: { category: "activity", unit: "min" }, heart_rate_bpm: { category: "heart", unit: "bpm" },
  resting_heart_rate_bpm: { category: "heart", unit: "bpm" }, hrv_sdnn_ms: { category: "heart", unit: "ms" },
  vo2_max: { category: "heart", unit: "ml_kg_min" }, spo2_pct: { category: "vitals", unit: "pct" },
  respiratory_rate_rpm: { category: "vitals", unit: "rpm" },
} as const;
export type AppleHealthDailyMetricKey = keyof typeof APPLE_HEALTH_DAILY_METRIC_DEFINITIONS;
export const APPLE_HEALTH_DAILY_METRIC_KEYS = Object.keys(APPLE_HEALTH_DAILY_METRIC_DEFINITIONS) as readonly AppleHealthDailyMetricKey[];
export const AppleHealthDailyMetricKeySchema = z.enum(APPLE_HEALTH_DAILY_METRIC_KEYS);

export const APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2 = {
  steps: { category: "activity", unit: "count", isCumulative: true }, active_energy_kcal: { category: "activity", unit: "kcal", isCumulative: true },
  basal_energy_kcal: { category: "activity", unit: "kcal", isCumulative: true }, distance_walking_running_m: { category: "activity", unit: "m", isCumulative: true },
  flights_climbed: { category: "activity", unit: "count", isCumulative: true }, exercise_minutes: { category: "activity", unit: "min", isCumulative: true },
  stand_minutes: { category: "activity", unit: "min", isCumulative: true }, heart_rate_bpm: { category: "heart", unit: "bpm", isCumulative: false },
  resting_heart_rate_bpm: { category: "heart", unit: "bpm", isCumulative: false }, walking_heart_rate_avg_bpm: { category: "heart", unit: "bpm", isCumulative: false },
  hr_recovery_1m_bpm: { category: "heart", unit: "bpm", isCumulative: false }, hrv_sdnn_ms: { category: "heart", unit: "ms", isCumulative: false },
  vo2_max: { category: "heart", unit: "ml_kg_min", isCumulative: false }, respiratory_rate_rpm: { category: "vitals", unit: "rpm", isCumulative: false },
  spo2_pct: { category: "vitals", unit: "pct", isCumulative: false }, sleeping_wrist_temp_c: { category: "vitals", unit: "degC", isCumulative: false, min: 20, max: 45 },
  sleep_breathing_disturbances: { category: "vitals", unit: "count", isCumulative: false }, bp_systolic_mmhg: { category: "vitals", unit: "mmHg", isCumulative: false },
  bp_diastolic_mmhg: { category: "vitals", unit: "mmHg", isCumulative: false }, blood_glucose_mg_dl: { category: "vitals", unit: "mg_dl", isCumulative: false },
  daylight_minutes: { category: "lifestyle", unit: "min", isCumulative: true }, env_audio_db: { category: "lifestyle", unit: "dBASPL", isCumulative: false },
  headphone_audio_db: { category: "lifestyle", unit: "dBASPL", isCumulative: false }, dietary_water_ml: { category: "lifestyle", unit: "ml", isCumulative: true },
  mindful_minutes: { category: "lifestyle", unit: "min", isCumulative: true }, state_of_mind_valence: { category: "lifestyle", unit: "score", isCumulative: false, min: -1, max: 1 },
} as const;
export type AppleHealthDailyMetricKeyV2 = keyof typeof APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2;
export const APPLE_HEALTH_DAILY_METRIC_KEYS_V2 = Object.keys(APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2) as readonly AppleHealthDailyMetricKeyV2[];
export const AppleHealthDailyMetricKeyV2Schema = z.enum(APPLE_HEALTH_DAILY_METRIC_KEYS_V2);

export const APPLE_HEALTH_SLEEP_STAGES = ["in_bed", "awake", "asleep_core", "asleep_deep", "asleep_rem", "asleep_unspecified"] as const;
export const AppleHealthSleepStageSchema = z.enum(APPLE_HEALTH_SLEEP_STAGES);
export type AppleHealthSleepStage = z.infer<typeof AppleHealthSleepStageSchema>;
export const APPLE_HEALTH_BODY_METRICS = ["body_mass_kg", "body_fat_pct"] as const;
export const AppleHealthBodyMetricSchema = z.enum(APPLE_HEALTH_BODY_METRICS);
export type AppleHealthBodyMetric = z.infer<typeof AppleHealthBodyMetricSchema>;

export const APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2 = {
  body_mass_kg: { unit: "kg", min: 1, max: 500 },
  body_fat_pct: { unit: "pct", min: 0, max: 100 },
  height_cm: { unit: "cm", min: 30, max: 280 },
  bmi: { unit: "count", min: 5, max: 120 },
  lean_body_mass_kg: { unit: "kg", min: 1, max: 400 },
} as const;
export type AppleHealthBodyMetricV2 = keyof typeof APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2;
export const APPLE_HEALTH_BODY_METRICS_V2 = Object.keys(APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2) as readonly AppleHealthBodyMetricV2[];
export const AppleHealthBodyMetricV2Schema = z.enum(APPLE_HEALTH_BODY_METRICS_V2);

export const APPLE_HEALTH_INGEST_SOURCE_KINDS = ["ios", "ipados", "watch"] as const;
export const AppleHealthIngestSourceKindSchema = z.enum(APPLE_HEALTH_INGEST_SOURCE_KINDS);
export type AppleHealthIngestSourceKind = z.infer<typeof AppleHealthIngestSourceKindSchema>;
export const APPLE_HEALTH_SOURCE_KINDS = [...APPLE_HEALTH_INGEST_SOURCE_KINDS, "mac_import"] as const;
export const AppleHealthSourceKindSchema = z.enum(APPLE_HEALTH_SOURCE_KINDS);
export type AppleHealthSourceKind = z.infer<typeof AppleHealthSourceKindSchema>;
export const APPLE_HEALTH_DEVICE_PRIORITY_KINDS = ["watch", "iphone", "mac_import", "ipad"] as const;
export const AppleHealthDevicePriorityKindSchema = z.enum(APPLE_HEALTH_DEVICE_PRIORITY_KINDS);
export type AppleHealthDevicePriorityKind = z.infer<typeof AppleHealthDevicePriorityKindSchema>;

const protocolVersion = z.literal(APPLE_HEALTH_PROTOCOL_VERSION_V2);
const hotTimeseriesDays = z.literal(APPLE_HEALTH_HOT_TIMESERIES_DAYS);
const categories = z.array(AppleHealthCategorySchema), extAllowedCategories = z.array(AppleHealthExtCategorySchema);
const retentionDays = z.literal([0, 30, 90, 365]), clearState = { clearEpoch: count, clearedAt: timestampMs };
const timezone = nonempty.max(128), idempotencyKey = nonempty.max(128), activationNonce = nonempty.max(256);
const nonnegativeRange = { min: 0, max: Infinity }, birthYear = z.int().min(1900).max(2100);
const localTime = z.iso.time({ precision: -1 }), ringValue = nonnegative.nullable().optional();

function checkMetricValues<K extends string>(row: Partial<Record<K, number>>, keys: readonly K[], bounds: { min: number; max: number }, ctx: z.RefinementCtx) {
  for (const key of keys) {
    const v = row[key];
    if (v !== undefined && (v < bounds.min || v > bounds.max)) ctx.addIssue({ code: "custom", path: [key], message: "Value is outside the range for this metric" });
  }
}

function fitsBatchByteLimit(batch: object): boolean {
  try { return new TextEncoder().encode(JSON.stringify(batch)).byteLength <= APPLE_HEALTH_MAX_BATCH_BYTES; }
  catch (e) { if (e instanceof TypeError || e instanceof RangeError) return false; throw e; }
}

// --- Owner config, status, and source sync state (v1 + v2) ---

export const AppleHealthOwnerConfigSchema = z.strictObject({ enabled: z.boolean(), aiAccessEnabled: z.boolean(), retentionDays, allowedCategories: categories });
export type AppleHealthOwnerConfig = z.infer<typeof AppleHealthOwnerConfigSchema>;
export const AppleHealthOwnerConfigUpdateSchema = AppleHealthOwnerConfigSchema.partial();
export type AppleHealthOwnerConfigUpdate = z.infer<typeof AppleHealthOwnerConfigUpdateSchema>;
export const AppleHealthSourceStateSchema = z.enum(["never_configured", "receiving", "owner_paused"]);
export type AppleHealthSourceState = z.infer<typeof AppleHealthSourceStateSchema>;
export const AppleHealthAiAccessSetBySchema = z.enum(["unset", "phone_activate", "owner"]);
export type AppleHealthAiAccessSetBy = z.infer<typeof AppleHealthAiAccessSetBySchema>;

const extConfigBase = {
  extAllowedCategories, sourceState: AppleHealthSourceStateSchema, aiAccessSetBy: AppleHealthAiAccessSetBySchema,
  consentRevision: count, hotTimeseriesDays, activatedAt: timestampMs.optional(), activatedByDeviceId: nonempty.max(128).optional(),
};
export const AppleHealthExtConfigSchema = z.object({
  ...extConfigBase, extAllowedCategories: extAllowedCategories.default(["lifestyle"]),
  sourceState: AppleHealthSourceStateSchema.default("never_configured"), aiAccessSetBy: AppleHealthAiAccessSetBySchema.default("unset"),
  consentRevision: count.default(0), hotTimeseriesDays: hotTimeseriesDays.default(APPLE_HEALTH_HOT_TIMESERIES_DAYS),
});
export type AppleHealthExtConfig = z.infer<typeof AppleHealthExtConfigSchema>;
export const AppleHealthExtConfigUpdateSchema = z.object(extConfigBase).partial();
export type AppleHealthExtConfigUpdate = z.infer<typeof AppleHealthExtConfigUpdateSchema>;

export const AppleHealthSourceSummarySchema = z.strictObject({
  sourceDeviceId: nonempty, deviceName: nonempty, sourceKind: AppleHealthSourceKindSchema,
  platformVersion: nonempty.optional(), timezone: nonempty.optional(),
  enabledCategories: categories, lastSyncedAt: timestampMs.optional(), sampleDays: count,
});
export type AppleHealthSourceSummary = z.infer<typeof AppleHealthSourceSummarySchema>;

export const AppleHealthImportJobStatusSchema = z.strictObject({
  jobId: nonempty, status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  sourceName: nonempty.optional(), progressRecords: count.optional(), importedDays: count.optional(),
  importedWorkouts: count.optional(), importedSleepNights: count.optional(), error: z.string().optional(),
  startedAt: timestampMs, updatedAt: timestampMs, finishedAt: timestampMs.optional(),
});
export type AppleHealthImportJobStatus = z.infer<typeof AppleHealthImportJobStatusSchema>;

export const AppleHealthOwnerStatusSchema = z.strictObject({
  config: AppleHealthOwnerConfigSchema, ...clearState, lastSyncedAt: timestampMs.optional(),
  earliestDate: localDate.optional(), latestDate: localDate.optional(),
  totalDays: count, totalWorkouts: count, totalSleepNights: count,
  sources: z.array(AppleHealthSourceSummarySchema), importJob: AppleHealthImportJobStatusSchema.optional(),
});
export type AppleHealthOwnerStatus = z.infer<typeof AppleHealthOwnerStatusSchema>;
export const AppleHealthClearResponseSchema = z.strictObject({ ok: z.literal(true), ...clearState });
export type AppleHealthClearResponse = z.infer<typeof AppleHealthClearResponseSchema>;

export const AppleHealthSourceSyncStateSchema = z.strictObject({
  sourceDeviceId: nonempty, enabled: z.boolean(), allowedCategories: categories,
  ...clearState, retentionDays, lastSyncedAt: timestampMs.optional(),
});
export type AppleHealthSourceSyncState = z.infer<typeof AppleHealthSourceSyncStateSchema>;
export const AppleHealthSourceSyncStateV2Schema = AppleHealthSourceSyncStateSchema.extend({
  protocolVersion, extAllowedCategories, sourceState: AppleHealthSourceStateSchema,
  aiAccessSetBy: AppleHealthAiAccessSetBySchema, consentRevision: count,
  activationNonce: activationNonce.optional(), activationNonceExpiresAt: timestampMs.optional(), hotTimeseriesDays,
});
export type AppleHealthSourceSyncStateV2 = z.infer<typeof AppleHealthSourceSyncStateV2Schema>;
export const AppleHealthSyncStateV2Schema = AppleHealthSourceSyncStateV2Schema;
export type AppleHealthSyncStateV2 = AppleHealthSourceSyncStateV2;

// --- Sample & batch ingestion schemas (v1 + v2) ---

const endAfterStart: [(r: { startMs: number; endMs: number }) => boolean, { path: string[]; message: string }] = [(r) => r.endMs >= r.startMs, { path: ["endMs"], message: "End precedes start" }];

export const AppleHealthDailyMetricInputSchema = z.strictObject({
  localDate, metric: AppleHealthDailyMetricKeySchema,
  category: AppleHealthCategorySchema.extract(["activity", "heart", "vitals"]), unit: nonempty,
  sum: z.number().optional(), avg: z.number().optional(), min: z.number().optional(),
  max: z.number().optional(), latest: z.number().optional(), sampleCount: count.optional(),
  empty: z.boolean().optional(), timezone: nonempty, computedAt: timestampMs,
})
  .refine((r) => r.category === APPLE_HEALTH_DAILY_METRIC_DEFINITIONS[r.metric].category, { path: ["category"], message: "Category must match the metric" })
  .refine((r) => r.unit === APPLE_HEALTH_DAILY_METRIC_DEFINITIONS[r.metric].unit, { path: ["unit"], message: "Unit must match the metric" });
export type AppleHealthDailyMetricInput = z.infer<typeof AppleHealthDailyMetricInputSchema>;

export const AppleHealthDailyMetricInputV2Schema = z.strictObject({
  ...AppleHealthDailyMetricInputSchema.shape, metric: AppleHealthDailyMetricKeyV2Schema,
  category: AppleHealthAllCategorySchema, sum: finite.optional(), avg: finite.optional(),
  min: finite.optional(), max: finite.optional(), latest: finite.optional(),
}).superRefine((row, ctx) => {
  const def = APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2[row.metric];
  if (row.category !== def.category) ctx.addIssue({ code: "custom", path: ["category"], message: "Category must match the metric" });
  if (row.unit !== def.unit) ctx.addIssue({ code: "custom", path: ["unit"], message: "Unit must match the metric" });
  checkMetricValues(row, ["sum", "avg", "min", "max", "latest"], "min" in def ? def : nonnegativeRange, ctx);
});
export type AppleHealthDailyMetricInputV2 = z.infer<typeof AppleHealthDailyMetricInputV2Schema>;

export const AppleHealthSleepSegmentInputSchema = z.strictObject({
  hkUuid: z.uuid(), startMs: timestampMs, endMs: timestampMs, stage: AppleHealthSleepStageSchema,
  timezone: nonempty, sourceName: nonempty.optional(), sourceBundleId: nonempty.optional(),
}).refine(...endAfterStart);
export type AppleHealthSleepSegmentInput = z.infer<typeof AppleHealthSleepSegmentInputSchema>;

export const AppleHealthWorkoutInputSchema = z.strictObject({
  hkUuid: z.uuid(), activityType: nonempty, startMs: timestampMs, endMs: timestampMs,
  durationSec: z.number().nonnegative(), timezone: nonempty,
  activeEnergyKcal: z.number().nonnegative().optional(), distanceM: z.number().nonnegative().optional(),
  avgHrBpm: z.number().nonnegative().optional(), maxHrBpm: z.number().nonnegative().optional(),
  isIndoor: z.boolean().optional(), sourceName: nonempty.optional(),
}).refine(...endAfterStart);
export type AppleHealthWorkoutInput = z.infer<typeof AppleHealthWorkoutInputSchema>;
export const AppleHealthWorkoutInputV2Schema = AppleHealthWorkoutInputSchema.safeExtend({
  avgPaceSecPerKm: nonnegative.optional(), avgCadenceSpm: nonnegative.optional(), avgPowerW: nonnegative.optional(),
  avgStrideLengthM: nonnegative.optional(), avgGctMs: nonnegative.optional(), avgVerticalOscCm: nonnegative.optional(),
  elevationGainM: nonnegative.optional(), metadata: z.record(z.string(), z.unknown()).optional(),
});
export type AppleHealthWorkoutInputV2 = z.infer<typeof AppleHealthWorkoutInputV2Schema>;

export const AppleHealthBodySampleInputSchema = z.strictObject({
  hkUuid: z.uuid(), metric: AppleHealthBodyMetricSchema, value: z.number().nonnegative(),
  unit: z.enum(["kg", "pct"]), measuredAtMs: timestampMs, timezone: nonempty, sourceName: nonempty.optional(),
}).refine((r) => r.unit === (r.metric === "body_mass_kg" ? "kg" : "pct"), { path: ["unit"], message: "Unit must match the metric" });
export type AppleHealthBodySampleInput = z.infer<typeof AppleHealthBodySampleInputSchema>;

export const AppleHealthBodySampleInputV2Schema = z.strictObject({
  ...AppleHealthBodySampleInputSchema.shape, metric: AppleHealthBodyMetricV2Schema,
  unit: z.enum(["kg", "pct", "cm", "count"]), value: finite,
}).superRefine((row, ctx) => {
  const def = APPLE_HEALTH_BODY_METRIC_DEFINITIONS_V2[row.metric];
  if (row.unit !== def.unit) ctx.addIssue({ code: "custom", path: ["unit"], message: "Unit must match the metric" });
  checkMetricValues(row, ["value"], def, ctx);
});
export type AppleHealthBodySampleInputV2 = z.infer<typeof AppleHealthBodySampleInputV2Schema>;

export const AppleHealthDeletedUuidInputSchema = z.strictObject({ domain: z.enum(["sleep", "workouts", "body", "daily"]), hkUuid: z.uuid(), localDate: localDate.optional() });
export type AppleHealthDeletedUuidInput = z.infer<typeof AppleHealthDeletedUuidInputSchema>;
export const AppleHealthDeletedUuidV2Schema = z.strictObject({ domain: z.enum(["daily", "sleep", "workouts", "body", "timeseries"]), hkUuid: z.uuid(), localDate: localDate.optional() });
export type AppleHealthDeletedUuidV2 = z.infer<typeof AppleHealthDeletedUuidV2Schema>;

export const APPLE_HEALTH_TIMESERIES_METRICS = [
  "hr_5m", "hrv_sdnn_ms", "hr_recovery_1m_bpm", "respiratory_rate_rpm", "spo2_pct",
  "bp_systolic_mmhg", "bp_diastolic_mmhg", "blood_glucose_mg_dl", "high_hr_event",
  "low_hr_event", "irregular_rhythm_event", "ecg_summary", "state_of_mind_valence",
] as const;
export const APPLE_HEALTH_CARDIO_EVENT_METRICS = ["high_hr_event", "low_hr_event", "irregular_rhythm_event", "ecg_summary"] as const;
export const AppleHealthTimeseriesMetricSchema = z.enum(APPLE_HEALTH_TIMESERIES_METRICS);
export type AppleHealthTimeseriesMetric = z.infer<typeof AppleHealthTimeseriesMetricSchema>;

export const AppleHealthTimeseriesSampleSchema = z.strictObject({
  metric: AppleHealthTimeseriesMetricSchema, localDate, bucketStartMs: timestampMs, resolutionSec: count,
  hkUuid: z.uuid().optional(), valAvg: finite.optional(), valMin: finite.optional(), valMax: finite.optional(),
  sampleCount: z.int().positive().optional(), unit: nonempty.max(32), timezone,
  computedAt: timestampMs, meta: z.record(z.string(), z.unknown()).optional(),
}).superRefine((row, ctx) => {
  if ((row.resolutionSec === 0) !== (row.hkUuid !== undefined)) {
    ctx.addIssue({ code: "custom", path: ["hkUuid"], message: row.resolutionSec === 0 ? "A discrete sample requires hkUuid" : "Omit hkUuid for a time bucket" });
  }
  checkMetricValues(row, ["valAvg", "valMin", "valMax"], row.metric === "state_of_mind_valence" ? APPLE_HEALTH_DAILY_METRIC_DEFINITIONS_V2.state_of_mind_valence : nonnegativeRange, ctx);
});
export type AppleHealthTimeseriesSample = z.infer<typeof AppleHealthTimeseriesSampleSchema>;
export const AppleHealthTimeseriesClearedDaySchema = z.strictObject({ metric: AppleHealthTimeseriesMetricSchema, localDate, clearedAt: timestampMs });
export type AppleHealthTimeseriesClearedDay = z.infer<typeof AppleHealthTimeseriesClearedDaySchema>;
export const AppleHealthWorkoutHrSeriesSchema = z.strictObject({
  workoutHkUuid: z.uuid(), localDate, stepSec: z.int().min(10).max(300),
  points: z.array(z.tuple([count, nonnegative])).max(APPLE_HEALTH_MAX_WORKOUT_HR_POINTS),
});
export type AppleHealthWorkoutHrSeries = z.infer<typeof AppleHealthWorkoutHrSeriesSchema>;
export const AppleHealthActivitySummaryInputSchema = z.strictObject({
  localDate, moveMode: z.enum(["active_energy", "apple_move_time"]),
  activeEnergyKcal: ringValue, activeEnergyGoal: ringValue, moveTimeMin: ringValue, moveTimeGoal: ringValue,
  exerciseMin: ringValue, exerciseGoal: ringValue, standHours: ringValue, standGoal: ringValue,
  isPaused: z.boolean(), computedAt: timestampMs,
});
export type AppleHealthActivitySummaryInput = z.infer<typeof AppleHealthActivitySummaryInputSchema>;

export const AppleHealthBiologicalSexSchema = z.enum(["female", "male", "other", "not_set"]);
export type AppleHealthBiologicalSex = z.infer<typeof AppleHealthBiologicalSexSchema>;
export const AppleHealthCharacteristicsInputSchema = z.strictObject({ birthYear: birthYear.nullable().optional(), biologicalSex: AppleHealthBiologicalSexSchema.optional() });
export type AppleHealthCharacteristicsInput = z.infer<typeof AppleHealthCharacteristicsInputSchema>;
export const AppleHealthMetricCoverageStatusSchema = z.enum(["ok", "no_data", "locked", "backfilling", "category_disabled", "os_unsupported"]);
export type AppleHealthMetricCoverageStatus = z.infer<typeof AppleHealthMetricCoverageStatusSchema>;
export const AppleHealthMetricCoverageItemSchema = z.strictObject({
  metric: nonempty.max(64), category: AppleHealthAllCategorySchema, status: AppleHealthMetricCoverageStatusSchema,
  lastSampleDate: localDate.optional(), recent30dDays: count.optional(),
});
export type AppleHealthMetricCoverageItem = z.infer<typeof AppleHealthMetricCoverageItemSchema>;

const countSamples = (lists: ReadonlyArray<readonly unknown[] | undefined>) => lists.reduce((t, r) => t + (r?.length ?? 0), 0) <= APPLE_HEALTH_MAX_BATCH_SAMPLES;

export const AppleHealthSyncBatchSchema = z.strictObject({
  batchId: z.uuid(), contentHash: nonempty, clearEpoch: count, sourceKind: AppleHealthIngestSourceKindSchema,
  deviceName: nonempty.optional(), platformVersion: nonempty.optional(), timezone: nonempty.optional(),
  enabledCategories: categories.optional(), syncedAt: timestampMs,
  dailyMetrics: z.array(AppleHealthDailyMetricInputSchema).optional(), sleepSegments: z.array(AppleHealthSleepSegmentInputSchema).optional(),
  workouts: z.array(AppleHealthWorkoutInputSchema).optional(), bodySamples: z.array(AppleHealthBodySampleInputSchema).optional(),
  deletedUuids: z.array(AppleHealthDeletedUuidInputSchema).optional(),
})
  .refine((b) => countSamples([b.dailyMetrics, b.sleepSegments, b.workouts, b.bodySamples, b.deletedUuids]), { message: "Too many samples in sync batch", abort: true })
  .refine(fitsBatchByteLimit, "Sync batch exceeds the UTF-8 byte limit");
export type AppleHealthSyncBatch = z.infer<typeof AppleHealthSyncBatchSchema>;

export const AppleHealthSyncBatchV2Schema = z.strictObject({
  protocolVersion, ...AppleHealthSyncBatchSchema.shape,
  deviceModel: nonempty.max(64).optional(), collectorVersion: z.int().min(2).optional(),
  enabledCategories: z.array(AppleHealthAllCategorySchema).optional(), isBackfill: z.boolean().optional(),
  dailyMetrics: z.array(AppleHealthDailyMetricInputV2Schema).optional(), workouts: z.array(AppleHealthWorkoutInputV2Schema).optional(),
  bodySamples: z.array(AppleHealthBodySampleInputV2Schema).optional(), deletedUuids: z.array(AppleHealthDeletedUuidV2Schema).optional(),
  timeseriesSamples: z.array(AppleHealthTimeseriesSampleSchema).max(APPLE_HEALTH_MAX_BATCH_TIMESERIES_SAMPLES).optional(),
  timeseriesClearedDays: z.array(AppleHealthTimeseriesClearedDaySchema).max(64).optional(),
  workoutHrSeries: z.array(AppleHealthWorkoutHrSeriesSchema).max(60).optional(),
  activitySummaries: z.array(AppleHealthActivitySummaryInputSchema).max(64).optional(),
  characteristics: AppleHealthCharacteristicsInputSchema.optional(), metricCoverage: z.array(AppleHealthMetricCoverageItemSchema).max(64).optional(),
})
  .refine((b) => countSamples([b.dailyMetrics, b.sleepSegments, b.workouts, b.bodySamples, b.deletedUuids, b.activitySummaries, b.timeseriesClearedDays, b.workoutHrSeries]), { message: "Too many samples in sync batch", abort: true })
  .refine((b) => (b.timeseriesSamples?.length ?? 0) + (b.workoutHrSeries?.reduce((t, s) => t + s.points.length, 0) ?? 0) <= APPLE_HEALTH_MAX_BATCH_POINTS, { message: "Too many points in sync batch", abort: true })
  .refine(fitsBatchByteLimit, "Sync batch must fit the UTF-8 JSON byte limit");
export type AppleHealthSyncBatchV2 = z.infer<typeof AppleHealthSyncBatchV2Schema>;

export const AppleHealthSyncBatchResponseSchema = z.strictObject({
  ok: z.literal(true), batchId: z.uuid(), duplicateBatch: z.boolean(), ...clearState,
  accepted: z.strictObject({ dailyMetrics: count, sleepSegments: count, workouts: count, bodySamples: count, deleted: count }),
  ignoredDisallowedCategoryCount: count, filteredBeforeClearedAtCount: count.optional(), serverTimeMs: timestampMs,
});
export type AppleHealthSyncBatchResponse = z.infer<typeof AppleHealthSyncBatchResponseSchema>;
export const AppleHealthSyncBatchResponseV2Schema = AppleHealthSyncBatchResponseSchema.extend({
  protocolVersion,
  accepted: AppleHealthSyncBatchResponseSchema.shape.accepted.extend({
    timeseriesSamples: count, timeseriesClearedDays: count, workoutHrSeries: count,
    activitySummaries: count, characteristicsUpdated: z.boolean(), metricCoverageUpdated: count,
  }),
});
export type AppleHealthSyncBatchResponseV2 = z.infer<typeof AppleHealthSyncBatchResponseV2Schema>;
export const AppleHealthClearEpochConflictSchema = z.strictObject({
  error: z.literal("clear_epoch_mismatch"), currentClearEpoch: count, clearedAt: timestampMs, message: z.string().optional(),
});
export type AppleHealthClearEpochConflict = z.infer<typeof AppleHealthClearEpochConflictSchema>;

// --- Activation, Profile & Baselines (v2) ---

export const AppleHealthActivateRequestSchema = z.strictObject({
  protocolVersion, activationNonce, consentRevision: count, clearEpoch: count, idempotencyKey,
  deviceName: nonempty.max(128), deviceModel: nonempty.max(64).optional(),
  platformVersion: nonempty.max(64).optional(), timezone: timezone.optional(), enableAiByDefault: z.boolean(),
});
export type AppleHealthActivateRequest = z.infer<typeof AppleHealthActivateRequestSchema>;
export const AppleHealthActivateResponseSchema = AppleHealthSourceSyncStateV2Schema
  .omit({ enabled: true, activationNonce: true, activationNonceExpiresAt: true, lastSyncedAt: true })
  .extend({ ok: z.literal(true), alreadyActive: z.boolean(), serverTimeMs: timestampMs });
export type AppleHealthActivateResponse = z.infer<typeof AppleHealthActivateResponseSchema>;
export const AppleHealthActivateConflictSchema = z.strictObject({
  error: z.enum(["health_source_paused_by_owner", "stale_consent_revision", "nonce_invalid", "clear_epoch_mismatch", "idempotency_payload_mismatch"]),
  sourceState: AppleHealthSourceStateSchema.optional(), consentRevision: count.optional(),
  currentClearEpoch: count.optional(), clearedAt: timestampMs.optional(), message: z.string().optional(),
});
export type AppleHealthActivateConflict = z.infer<typeof AppleHealthActivateConflictSchema>;

export const ProfileGoalItemSchema = z.strictObject({
  id: nonempty, category: z.enum(["fat_loss", "muscle_gain", "endurance", "sleep", "general_health", "rehab"]),
  summary: z.string().max(160), targetMetric: nonempty.optional(), targetValue: finite.optional(),
  targetDate: localDate.optional(), status: z.enum(["active", "achieved", "paused"]), updatedAt: timestampMs,
});
export type ProfileGoalItem = z.infer<typeof ProfileGoalItemSchema>;
export const ProfileInjuryItemSchema = z.strictObject({
  id: nonempty, bodyPart: nonempty, description: z.string(), contraindications: z.array(nonempty),
  status: z.enum(["active", "recovering", "resolved"]), notedAt: localDate,
});
export type ProfileInjuryItem = z.infer<typeof ProfileInjuryItemSchema>;
export const ProfileCustomNoteItemSchema = z.strictObject({ id: nonempty, text: z.string(), updatedAt: timestampMs });
export type ProfileCustomNoteItem = z.infer<typeof ProfileCustomNoteItemSchema>;
export const HealthProfileSleepPreferenceSchema = z.strictObject({
  targetBedtime: localTime.optional(), targetWakeTime: localTime.optional(), targetDurationMin: nonnegative.optional(),
});
export type HealthProfileSleepPreference = z.infer<typeof HealthProfileSleepPreferenceSchema>;
export const HealthProfileSubjectiveSchema = z.strictObject({
  goals: z.array(ProfileGoalItemSchema), injuries: z.array(ProfileInjuryItemSchema),
  trainingSplit: z.string().optional(), preferredActivities: z.array(nonempty),
  sleepPreference: HealthProfileSleepPreferenceSchema.optional(), dietNotes: z.string().optional(),
  customNotes: z.array(ProfileCustomNoteItemSchema),
});
export type HealthProfileSubjective = z.infer<typeof HealthProfileSubjectiveSchema>;
export const HealthProfileObjectiveSchema = z.strictObject({
  birthYear: birthYear.optional(), biologicalSex: AppleHealthBiologicalSexSchema.optional(),
  latestWeightKg: nonnegative.optional(), latestBodyFatPct: nonnegative.optional(), latestHeightCm: nonnegative.optional(),
  latestBmi: nonnegative.optional(), estimatedMaxHrBpm: nonnegative.optional(), rhrBaseline30d: nonnegative.optional(),
  hrvBaseline30d: nonnegative.optional(), sleepMidpointBaseline30d: localTime.optional(),
  weeklyCardioMinutesAvg4w: nonnegative.optional(), weeklyHardSetsByMuscle4w: z.record(nonempty, nonnegative).optional(),
  keyLiftE1rmKg: z.record(nonempty, z.strictObject({ value: nonnegative, date: localDate })).optional(), recomputedAt: timestampMs,
});
export type HealthProfileObjective = z.infer<typeof HealthProfileObjectiveSchema>;

export const AppleHealthProfileActorSchema = z.enum(["agent", "owner_web", "owner_ios", "system"]);
export type AppleHealthProfileActor = z.infer<typeof AppleHealthProfileActorSchema>;
export const AppleHealthProfileRevisionSchema = z.strictObject({
  version: count, changedBy: AppleHealthProfileActorSchema, changeSummary: z.string().max(160),
  createdAt: timestampMs, subjective: HealthProfileSubjectiveSchema.optional(),
});
export type AppleHealthProfileRevision = z.infer<typeof AppleHealthProfileRevisionSchema>;
export const AppleHealthProfileSchema = z.strictObject({
  subjective: HealthProfileSubjectiveSchema, objective: HealthProfileObjectiveSchema,
  subjectiveVersion: count, objectiveVersion: count, updatedAt: timestampMs,
  updatedBy: AppleHealthProfileActorSchema, revisions: z.array(AppleHealthProfileRevisionSchema).max(20).optional(),
});
export type AppleHealthProfile = z.infer<typeof AppleHealthProfileSchema>;

const elementChanges = <Item extends z.ZodType, Patch extends z.ZodType>(item: Item, patch: Patch) =>
  z.strictObject({ add: z.array(item).optional(), update: z.array(z.strictObject({ id: nonempty, patch })).optional(), removeIds: z.array(nonempty).optional() });
export const AppleHealthProfilePatchRequestSchema = z.strictObject({
  expectedSubjectiveVersion: count,
  goals: elementChanges(ProfileGoalItemSchema, ProfileGoalItemSchema.omit({ id: true }).partial()).optional(),
  injuries: elementChanges(ProfileInjuryItemSchema, ProfileInjuryItemSchema.omit({ id: true }).partial()).optional(),
  customNotes: elementChanges(ProfileCustomNoteItemSchema, ProfileCustomNoteItemSchema.omit({ id: true }).partial()).optional(),
  trainingSplit: z.string().nullable().optional(), preferredActivities: HealthProfileSubjectiveSchema.shape.preferredActivities.nullable().optional(),
  sleepPreference: HealthProfileSleepPreferenceSchema.nullable().optional(), dietNotes: z.string().nullable().optional(), idempotencyKey: idempotencyKey.optional(),
});
export type AppleHealthProfilePatchRequest = z.infer<typeof AppleHealthProfilePatchRequestSchema>;
export const AppleHealthProfileRollbackRequestSchema = z.strictObject({
  targetVersion: count, expectedSubjectiveVersion: count.optional(), idempotencyKey: idempotencyKey.optional(),
});
export type AppleHealthProfileRollbackRequest = z.infer<typeof AppleHealthProfileRollbackRequestSchema>;
export const AppleHealthProfileConflictSchema = z.strictObject({
  error: z.literal("profile_version_conflict"), currentSubjectiveVersion: count, profile: AppleHealthProfileSchema,
});
export type AppleHealthProfileConflict = z.infer<typeof AppleHealthProfileConflictSchema>;

export const APPLE_HEALTH_BASELINE_METRICS = ["rhr", "hrv_ln", "resp_rate", "wrist_temp", "sleep_dur", "sleep_midpoint", "cardio_acwr", "strength_acwr"] as const;
export const AppleHealthBaselineMetricSchema = z.enum(APPLE_HEALTH_BASELINE_METRICS);
export type AppleHealthBaselineMetric = z.infer<typeof AppleHealthBaselineMetricSchema>;
const baselineVal = finite.nullable();
export const AppleHealthBaselineEntrySchema = z.strictObject({
  localDate, metric: AppleHealthBaselineMetricSchema, valueToday: baselineVal, mean7d: baselineVal, mean30d: baselineVal,
  sd30d: baselineVal, mean90d: baselineVal, sd90d: baselineVal, zScore30d: baselineVal,
  validDays30d: count, tzGraceActive: z.boolean(), computedAt: timestampMs,
});
export type AppleHealthBaselineEntry = z.infer<typeof AppleHealthBaselineEntrySchema>;
export const AppleHealthBaselineAnomalySchema = z.strictObject({
  metric: AppleHealthBaselineMetricSchema, localDate, streakDays: z.int().positive(), direction: z.enum(["high", "low"]),
});
export type AppleHealthBaselineAnomaly = z.infer<typeof AppleHealthBaselineAnomalySchema>;
export const AppleHealthBaselinesSchema = z.strictObject({
  asOfDate: localDate, tzGraceActive: z.boolean(),
  entries: z.array(AppleHealthBaselineEntrySchema), anomalies: z.array(AppleHealthBaselineAnomalySchema),
});
export type AppleHealthBaselines = z.infer<typeof AppleHealthBaselinesSchema>;
