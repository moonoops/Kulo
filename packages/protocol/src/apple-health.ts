import { z } from "zod";

export const APPLE_HEALTH_MAX_BATCH_SAMPLES = 250;
export const APPLE_HEALTH_MAX_BATCH_BYTES = 1_500_000;

export const APPLE_HEALTH_CATEGORIES = ["activity", "heart", "vitals", "sleep", "workouts", "body"] as const;
export const AppleHealthCategorySchema = z.enum(APPLE_HEALTH_CATEGORIES);
export type AppleHealthCategory = z.infer<typeof AppleHealthCategorySchema>;

export const APPLE_HEALTH_DAILY_METRIC_DEFINITIONS = {
  steps: { category: "activity", unit: "count" },
  active_energy_kcal: { category: "activity", unit: "kcal" },
  basal_energy_kcal: { category: "activity", unit: "kcal" },
  distance_walking_running_m: { category: "activity", unit: "m" },
  flights_climbed: { category: "activity", unit: "count" },
  exercise_minutes: { category: "activity", unit: "min" },
  stand_minutes: { category: "activity", unit: "min" },
  heart_rate_bpm: { category: "heart", unit: "bpm" },
  resting_heart_rate_bpm: { category: "heart", unit: "bpm" },
  hrv_sdnn_ms: { category: "heart", unit: "ms" },
  vo2_max: { category: "heart", unit: "ml_kg_min" },
  spo2_pct: { category: "vitals", unit: "pct" },
  respiratory_rate_rpm: { category: "vitals", unit: "rpm" },
} as const;
export type AppleHealthDailyMetricKey = keyof typeof APPLE_HEALTH_DAILY_METRIC_DEFINITIONS;
export const APPLE_HEALTH_DAILY_METRIC_KEYS = Object.keys(APPLE_HEALTH_DAILY_METRIC_DEFINITIONS) as readonly AppleHealthDailyMetricKey[];
export const AppleHealthDailyMetricKeySchema = z.enum(APPLE_HEALTH_DAILY_METRIC_KEYS);

export const APPLE_HEALTH_SLEEP_STAGES = ["in_bed", "awake", "asleep_core", "asleep_deep", "asleep_rem", "asleep_unspecified"] as const;
export const AppleHealthSleepStageSchema = z.enum(APPLE_HEALTH_SLEEP_STAGES);
export type AppleHealthSleepStage = z.infer<typeof AppleHealthSleepStageSchema>;

export const APPLE_HEALTH_BODY_METRICS = ["body_mass_kg", "body_fat_pct"] as const;
export const AppleHealthBodyMetricSchema = z.enum(APPLE_HEALTH_BODY_METRICS);
export type AppleHealthBodyMetric = z.infer<typeof AppleHealthBodyMetricSchema>;

export const APPLE_HEALTH_INGEST_SOURCE_KINDS = ["ios", "ipados", "watch"] as const;
export const AppleHealthIngestSourceKindSchema = z.enum(APPLE_HEALTH_INGEST_SOURCE_KINDS);
export type AppleHealthIngestSourceKind = z.infer<typeof AppleHealthIngestSourceKindSchema>;

export const APPLE_HEALTH_SOURCE_KINDS = [...APPLE_HEALTH_INGEST_SOURCE_KINDS, "mac_import"] as const;
export const AppleHealthSourceKindSchema = z.enum(APPLE_HEALTH_SOURCE_KINDS);
export type AppleHealthSourceKind = z.infer<typeof AppleHealthSourceKindSchema>;

/** Resolution order for overlapping daily aggregates from different sources. */
export const APPLE_HEALTH_DEVICE_PRIORITY_KINDS = ["watch", "iphone", "mac_import", "ipad"] as const;
export const AppleHealthDevicePriorityKindSchema = z.enum(APPLE_HEALTH_DEVICE_PRIORITY_KINDS);
export type AppleHealthDevicePriorityKind = z.infer<typeof AppleHealthDevicePriorityKindSchema>;

const nonempty = z.string().min(1);
const count = z.int().nonnegative();
const timestampMs = z.int().nonnegative();
const categories = z.array(AppleHealthCategorySchema);
const retentionDays = z.literal([0, 30, 90, 365]);
const clearState = { clearEpoch: count, clearedAt: timestampMs };

/** Owner administration views include consent and source inventory. */
export const AppleHealthOwnerConfigSchema = z.strictObject({
  enabled: z.boolean(),
  aiAccessEnabled: z.boolean(),
  retentionDays,
  allowedCategories: categories,
});
export type AppleHealthOwnerConfig = z.infer<typeof AppleHealthOwnerConfigSchema>;

export const AppleHealthOwnerConfigUpdateSchema = AppleHealthOwnerConfigSchema.partial();
export type AppleHealthOwnerConfigUpdate = z.infer<typeof AppleHealthOwnerConfigUpdateSchema>;

export const AppleHealthSourceSummarySchema = z.strictObject({
  sourceDeviceId: nonempty,
  deviceName: nonempty,
  sourceKind: AppleHealthSourceKindSchema,
  platformVersion: nonempty.optional(),
  timezone: nonempty.optional(),
  enabledCategories: categories,
  lastSyncedAt: timestampMs.optional(),
  sampleDays: count,
});
export type AppleHealthSourceSummary = z.infer<typeof AppleHealthSourceSummarySchema>;

export const AppleHealthImportJobStatusSchema = z.strictObject({
  jobId: nonempty,
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  sourceName: nonempty.optional(),
  progressRecords: count.optional(),
  importedDays: count.optional(),
  importedWorkouts: count.optional(),
  importedSleepNights: count.optional(),
  error: z.string().optional(),
  startedAt: timestampMs,
  updatedAt: timestampMs,
  finishedAt: timestampMs.optional(),
});
export type AppleHealthImportJobStatus = z.infer<typeof AppleHealthImportJobStatusSchema>;

export const AppleHealthOwnerStatusSchema = z.strictObject({
  config: AppleHealthOwnerConfigSchema,
  ...clearState,
  lastSyncedAt: timestampMs.optional(),
  earliestDate: z.iso.date().optional(),
  latestDate: z.iso.date().optional(),
  totalDays: count,
  totalWorkouts: count,
  totalSleepNights: count,
  sources: z.array(AppleHealthSourceSummarySchema),
  importJob: AppleHealthImportJobStatusSchema.optional(),
});
export type AppleHealthOwnerStatus = z.infer<typeof AppleHealthOwnerStatusSchema>;

export const AppleHealthClearResponseSchema = z.strictObject({ ok: z.literal(true), ...clearState });
export type AppleHealthClearResponse = z.infer<typeof AppleHealthClearResponseSchema>;

/** The authenticated source receives its own cursor and the Hub's ingestion policy. */
export const AppleHealthSourceSyncStateSchema = z.strictObject({
  sourceDeviceId: nonempty,
  enabled: z.boolean(),
  allowedCategories: categories,
  ...clearState,
  retentionDays,
  lastSyncedAt: timestampMs.optional(),
});
export type AppleHealthSourceSyncState = z.infer<typeof AppleHealthSourceSyncStateSchema>;

export const AppleHealthDailyMetricInputSchema = z.strictObject({
  localDate: z.iso.date(),
  metric: AppleHealthDailyMetricKeySchema,
  category: AppleHealthCategorySchema.extract(["activity", "heart", "vitals"]),
  unit: nonempty,
  sum: z.number().optional(),
  avg: z.number().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  latest: z.number().optional(),
  sampleCount: count.optional(),
  empty: z.boolean().optional(),
  timezone: nonempty,
  computedAt: timestampMs,
})
  .refine((row) => row.category === APPLE_HEALTH_DAILY_METRIC_DEFINITIONS[row.metric].category,
    { path: ["category"], message: "Category must match the metric" })
  .refine((row) => row.unit === APPLE_HEALTH_DAILY_METRIC_DEFINITIONS[row.metric].unit,
    { path: ["unit"], message: "Unit must match the metric" });
export type AppleHealthDailyMetricInput = z.infer<typeof AppleHealthDailyMetricInputSchema>;

export const AppleHealthSleepSegmentInputSchema = z.strictObject({
  hkUuid: z.uuid(),
  startMs: timestampMs,
  endMs: timestampMs,
  stage: AppleHealthSleepStageSchema,
  timezone: nonempty,
  sourceName: nonempty.optional(),
  sourceBundleId: nonempty.optional(),
}).refine((row) => row.endMs >= row.startMs, { path: ["endMs"], message: "End precedes start" });
export type AppleHealthSleepSegmentInput = z.infer<typeof AppleHealthSleepSegmentInputSchema>;

export const AppleHealthWorkoutInputSchema = z.strictObject({
  hkUuid: z.uuid(),
  activityType: nonempty,
  startMs: timestampMs,
  endMs: timestampMs,
  durationSec: z.number().nonnegative(),
  timezone: nonempty,
  activeEnergyKcal: z.number().nonnegative().optional(),
  distanceM: z.number().nonnegative().optional(),
  avgHrBpm: z.number().nonnegative().optional(),
  maxHrBpm: z.number().nonnegative().optional(),
  isIndoor: z.boolean().optional(),
  sourceName: nonempty.optional(),
}).refine((row) => row.endMs >= row.startMs, { path: ["endMs"], message: "End precedes start" });
export type AppleHealthWorkoutInput = z.infer<typeof AppleHealthWorkoutInputSchema>;

export const AppleHealthBodySampleInputSchema = z.strictObject({
  hkUuid: z.uuid(),
  metric: AppleHealthBodyMetricSchema,
  value: z.number().nonnegative(),
  unit: z.enum(["kg", "pct"]),
  measuredAtMs: timestampMs,
  timezone: nonempty,
  sourceName: nonempty.optional(),
}).refine((row) => row.unit === (row.metric === "body_mass_kg" ? "kg" : "pct"),
  { path: ["unit"], message: "Unit must match the metric" });
export type AppleHealthBodySampleInput = z.infer<typeof AppleHealthBodySampleInputSchema>;

export const AppleHealthDeletedUuidInputSchema = z.strictObject({
  domain: z.enum(["sleep", "workouts", "body", "daily"]),
  hkUuid: z.uuid(),
  localDate: z.iso.date().optional(),
});
export type AppleHealthDeletedUuidInput = z.infer<typeof AppleHealthDeletedUuidInputSchema>;

/** Source identity is supplied by the authenticated connection. */
export const AppleHealthSyncBatchSchema = z.strictObject({
  batchId: z.uuid(),
  contentHash: nonempty,
  clearEpoch: count,
  sourceKind: AppleHealthIngestSourceKindSchema,
  deviceName: nonempty.optional(),
  platformVersion: nonempty.optional(),
  timezone: nonempty.optional(),
  enabledCategories: categories.optional(),
  syncedAt: timestampMs,
  dailyMetrics: z.array(AppleHealthDailyMetricInputSchema).optional(),
  sleepSegments: z.array(AppleHealthSleepSegmentInputSchema).optional(),
  workouts: z.array(AppleHealthWorkoutInputSchema).optional(),
  bodySamples: z.array(AppleHealthBodySampleInputSchema).optional(),
  deletedUuids: z.array(AppleHealthDeletedUuidInputSchema).optional(),
})
  .refine((batch) => {
    const samples = [batch.dailyMetrics, batch.sleepSegments, batch.workouts, batch.bodySamples, batch.deletedUuids];
    return samples.reduce((total, rows) => total + (rows?.length ?? 0), 0) <= APPLE_HEALTH_MAX_BATCH_SAMPLES;
  }, { message: "Too many samples in sync batch", abort: true })
  .refine((batch) => new TextEncoder().encode(JSON.stringify(batch)).byteLength <= APPLE_HEALTH_MAX_BATCH_BYTES,
    "Sync batch exceeds the UTF-8 byte limit");
export type AppleHealthSyncBatch = z.infer<typeof AppleHealthSyncBatchSchema>;

export const AppleHealthSyncBatchResponseSchema = z.strictObject({
  ok: z.literal(true),
  batchId: z.uuid(),
  duplicateBatch: z.boolean(),
  ...clearState,
  accepted: z.strictObject({
    dailyMetrics: count,
    sleepSegments: count,
    workouts: count,
    bodySamples: count,
    deleted: count,
  }),
  ignoredDisallowedCategoryCount: count,
  filteredBeforeClearedAtCount: count.optional(),
  serverTimeMs: timestampMs,
});
export type AppleHealthSyncBatchResponse = z.infer<typeof AppleHealthSyncBatchResponseSchema>;

export const AppleHealthClearEpochConflictSchema = z.strictObject({
  error: z.literal("clear_epoch_mismatch"),
  currentClearEpoch: count,
  clearedAt: timestampMs,
  message: z.string().optional(),
});
export type AppleHealthClearEpochConflict = z.infer<typeof AppleHealthClearEpochConflictSchema>;
