import { z } from "zod";

export const TRAINING_SOURCE_APPS = ["xunji", "keep_share", "manual", "csv_import", "json_import", "hevy", "strava"] as const;
export const TrainingSourceAppSchema = z.enum(TRAINING_SOURCE_APPS);
export type TrainingSourceApp = z.infer<typeof TrainingSourceAppSchema>;

export const TRAINING_CATEGORIES = ["strength", "cardio", "hiit", "mobility", "sport", "other"] as const;
export const TrainingCategorySchema = z.enum(TRAINING_CATEGORIES);
export type TrainingCategory = z.infer<typeof TrainingCategorySchema>;

export const TRAINING_SET_TYPES = ["warmup", "working", "dropset", "failure", "amrap"] as const;
export const TrainingSetTypeSchema = z.enum(TRAINING_SET_TYPES);
export type TrainingSetType = z.infer<typeof TrainingSetTypeSchema>;

export const TRAINING_INPUT_UNITS = ["kg", "lb", "bw"] as const;
export const TrainingInputUnitSchema = z.enum(TRAINING_INPUT_UNITS);
export type TrainingInputUnit = z.infer<typeof TrainingInputUnitSchema>;

export const TRAINING_MUSCLE_GROUPS = ["chest", "back", "legs", "shoulders", "arms", "core", "full_body", "other"] as const;
export const TrainingMuscleGroupSchema = z.enum(TRAINING_MUSCLE_GROUPS);
export type TrainingMuscleGroup = z.infer<typeof TrainingMuscleGroupSchema>;

export const TRAINING_EQUIPMENTS = ["barbell", "dumbbell", "machine", "cable", "bodyweight", "kettlebell", "band", "other"] as const;
export const TrainingEquipmentSchema = z.enum(TRAINING_EQUIPMENTS);
export type TrainingEquipment = z.infer<typeof TrainingEquipmentSchema>;

export const TRAINING_LATERALITIES = ["bilateral", "unilateral", "unknown"] as const;
export const TrainingLateralitySchema = z.enum(TRAINING_LATERALITIES);
export type TrainingLaterality = z.infer<typeof TrainingLateralitySchema>;

export const TRAINING_FUSION_METHODS = ["exact_overlap", "multi_segment_union", "same_day_window", "manual", "mirror_dedup"] as const;
export const TrainingFusionMethodSchema = z.enum(TRAINING_FUSION_METHODS);
export type TrainingFusionMethod = z.infer<typeof TrainingFusionMethodSchema>;

export const TRAINING_WORKOUT_LINK_ROLES = ["primary", "secondary"] as const;
export const TrainingWorkoutLinkRoleSchema = z.enum(TRAINING_WORKOUT_LINK_ROLES);
export type TrainingWorkoutLinkRole = z.infer<typeof TrainingWorkoutLinkRoleSchema>;

const nonempty = z.string().min(1);
const id = nonempty.max(128);
const count = z.int().nonnegative();
const timestampMs = z.int().nonnegative();
const localDate = z.iso.date();
const finite = z.number().finite();
const nonnegative = finite.nonnegative();
const effort = finite.min(0).max(10);
const confidence = finite.min(0).max(1);
const timezone = nonempty.max(128);
const rawMeta = z.record(z.string(), z.unknown()).nullable();
const idempotencyKey = nonempty.max(128).optional();

const setMeasures = z.strictObject({
  weightKg: nonnegative.nullable(),
  reps: count.nullable(),
  durationSec: count.nullable(),
  distanceM: nonnegative.nullable(),
  rpe: effort.nullable(),
  rir: effort.nullable(),
});

export const HealthTrainingSetInputSchema = z.strictObject({
  ...setMeasures.partial().shape,
  id: id.optional(),
  setIndex: count.optional(),
  setType: TrainingSetTypeSchema.default("working"),
  inputWeight: nonnegative.nullish(),
  inputUnit: TrainingInputUnitSchema.default("kg"),
  completed: z.boolean().default(true),
});
export type HealthTrainingSetInput = z.input<typeof HealthTrainingSetInputSchema>;

export const HealthTrainingSetSchema = z.strictObject({
  ...setMeasures.shape,
  id,
  exerciseId: id,
  setIndex: count,
  setType: TrainingSetTypeSchema,
  inputUnit: TrainingInputUnitSchema,
  completed: z.boolean(),
  e1rmKg: nonnegative.nullable(),
});
export type HealthTrainingSet = z.infer<typeof HealthTrainingSetSchema>;

const exerciseDetails = z.strictObject({
  canonicalName: nonempty.max(120).nullable(),
  muscleGroup: TrainingMuscleGroupSchema.nullable(),
  equipment: TrainingEquipmentSchema.nullable(),
  laterality: TrainingLateralitySchema.nullable(),
  supersetGroup: nonempty.max(32).nullable(),
  notes: z.string().max(1000).nullable(),
});
const rawName = nonempty.max(200);
export const HealthTrainingExerciseInputSchema = z.strictObject({
  ...exerciseDetails.partial().shape,
  id: id.optional(),
  orderIndex: count.optional(),
  rawName,
  sets: z.array(HealthTrainingSetInputSchema).max(200).default([]),
});
export type HealthTrainingExerciseInput = z.input<typeof HealthTrainingExerciseInputSchema>;

export const HealthTrainingExerciseSchema = z.strictObject({
  ...exerciseDetails.shape,
  id,
  sessionId: id,
  orderIndex: count,
  rawName,
  sets: z.array(HealthTrainingSetSchema),
});
export type HealthTrainingExercise = z.infer<typeof HealthTrainingExerciseSchema>;

export const HealthTrainingWorkoutLinkSchema = z.strictObject({
  sessionId: id,
  workoutHkUuid: id,
  iouScore: confidence,
  fusionMethod: TrainingFusionMethodSchema,
  role: TrainingWorkoutLinkRoleSchema,
  createdAt: timestampMs,
  activityType: nonempty.optional(),
  startMs: timestampMs.optional(),
  endMs: timestampMs.optional(),
  durationSec: nonnegative.optional(),
  avgHrBpm: nonnegative.nullish(),
  maxHrBpm: nonnegative.nullish(),
  activeEnergyKcal: nonnegative.nullish(),
  sourceName: z.string().nullish(),
});
export type HealthTrainingWorkoutLink = z.infer<typeof HealthTrainingWorkoutLinkSchema>;

const sessionDetails = z.strictObject({
  startMs: timestampMs.nullable(),
  endMs: timestampMs.nullable(),
  durationSec: count.nullable(),
  title: z.string().max(200).nullable(),
  rpe: effort.nullable(),
  notes: z.string().max(4000).nullable(),
  rawMeta,
});
const inputExercises = z.array(HealthTrainingExerciseInputSchema).max(100);
const sessionInput = z.strictObject({
  ...sessionDetails.partial().shape,
  id: id.optional(),
  source: TrainingSourceAppSchema,
  externalId: nonempty.max(256).nullish(),
  localDate,
  timezone,
  category: TrainingCategorySchema.default("strength"),
  exercises: inputExercises.default([]),
});

function checkSessionInterval(session: { startMs?: number | null; endMs?: number | null }, ctx: z.RefinementCtx) {
  if (session.startMs != null && session.endMs != null && session.endMs < session.startMs) {
    ctx.addIssue({ code: "custom", path: ["endMs"], message: "Session end must be at or after its start." });
  }
}

export const HealthTrainingSessionInputSchema = sessionInput.superRefine(checkSessionInterval);
export type HealthTrainingSessionInput = z.input<typeof HealthTrainingSessionInputSchema>;

export const HealthTrainingSessionSchema = z.strictObject({
  ...sessionDetails.shape,
  id,
  canonicalSessionId: id,
  contentRevision: z.int().min(1),
  source: TrainingSourceAppSchema,
  externalId: z.string().nullable(),
  localDate,
  timezone,
  title: z.string().nullable(),
  category: TrainingCategorySchema,
  totalVolumeKg: nonnegative.nullable(),
  totalHardSets: count.nullable(),
  notes: z.string().nullable(),
  fusedWorkoutHkUuid: z.string().nullable(),
  fusionConfidence: confidence.nullable(),
  fusionMethod: TrainingFusionMethodSchema.nullable(),
  createdAt: timestampMs,
  updatedAt: timestampMs,
  exercises: z.array(HealthTrainingExerciseSchema),
  workoutLinks: z.array(HealthTrainingWorkoutLinkSchema),
});
export type HealthTrainingSession = z.infer<typeof HealthTrainingSessionSchema>;

export const HealthTrainingLogCreateSchema = sessionInput.extend({
  idempotencyKey,
  autoFuse: z.boolean().default(true),
}).superRefine(checkSessionInterval);
export type HealthTrainingLogCreate = z.input<typeof HealthTrainingLogCreateSchema>;

export const HealthTrainingLogUpdateSchema = z.strictObject({
  ...sessionDetails.partial().shape,
  sessionId: id.optional(),
  localDate: localDate.optional(),
  timezone: timezone.optional(),
  category: TrainingCategorySchema.optional(),
  exercises: inputExercises.optional(),
  recomputeFusion: z.boolean().optional(),
  idempotencyKey,
}).superRefine(checkSessionInterval);
export type HealthTrainingLogUpdate = z.input<typeof HealthTrainingLogUpdateSchema>;

export const HealthWorkoutFusionRequestSchema = z.strictObject({
  sessionId: id,
  workoutHkUuid: id,
  action: z.enum(["link", "unlink"]),
  role: TrainingWorkoutLinkRoleSchema.optional(),
  idempotencyKey,
});
export type HealthWorkoutFusionRequest = z.input<typeof HealthWorkoutFusionRequestSchema>;

export const HealthTrainingLogsQuerySchema = z.strictObject({
  fromDate: localDate.optional(),
  toDate: localDate.optional(),
  days: z.int().min(1).max(365).optional(),
  source: TrainingSourceAppSchema.optional(),
  category: TrainingCategorySchema.optional(),
  muscleGroup: TrainingMuscleGroupSchema.optional(),
  exercise: nonempty.max(120).optional(),
  includeMirrorDedup: z.boolean().default(false),
  includeSets: z.boolean().default(true),
  limit: z.int().min(1).max(200).default(30),
  offset: count.default(0),
}).refine(query => !query.fromDate || !query.toDate || query.fromDate <= query.toDate, {
  path: ["toDate"], message: "End date must be at or after the start date.",
});
export type HealthTrainingLogsQuery = z.input<typeof HealthTrainingLogsQuerySchema>;

export const HealthTrainingE1rmPointSchema = z.strictObject({
  localDate,
  e1rmKg: nonnegative,
  weightKg: nonnegative,
  reps: z.int().positive(),
  sessionId: id,
});
export type HealthTrainingE1rmPoint = z.infer<typeof HealthTrainingE1rmPointSchema>;

export const HealthTrainingE1rmSeriesSchema = z.strictObject({
  canonicalName: nonempty.max(120),
  displayName: nonempty.max(200),
  muscleGroup: TrainingMuscleGroupSchema.nullable(),
  bestE1rmKg: nonnegative,
  bestDate: localDate,
  latestE1rmKg: nonnegative,
  latestDate: localDate,
  points: z.array(HealthTrainingE1rmPointSchema),
});
export type HealthTrainingE1rmSeries = z.infer<typeof HealthTrainingE1rmSeriesSchema>;

export const HealthTrainingWeeklyMuscleSetsSchema = z.strictObject({
  weekStart: localDate,
  setsByMuscle: z.record(z.string(), count),
  totalHardSets: count,
  totalVolumeKg: nonnegative,
});
export type HealthTrainingWeeklyMuscleSets = z.infer<typeof HealthTrainingWeeklyMuscleSetsSchema>;

export const HealthTrainingLogsSummarySchema = z.strictObject({
  sessionCount: count,
  totalVolumeKg: nonnegative,
  totalHardSets: count,
  weeklyHardSetsByMuscle: z.record(z.string(), nonnegative),
  weeklyBreakdown: z.array(HealthTrainingWeeklyMuscleSetsSchema),
  e1rmProgression: z.array(HealthTrainingE1rmSeriesSchema),
});
export type HealthTrainingLogsSummary = z.infer<typeof HealthTrainingLogsSummarySchema>;

export const HealthTrainingLogsResponseSchema = z.strictObject({
  fromDate: localDate,
  toDate: localDate,
  totalSessions: count,
  sessions: z.array(HealthTrainingSessionSchema),
  summary: HealthTrainingLogsSummarySchema,
});
export type HealthTrainingLogsResponse = z.infer<typeof HealthTrainingLogsResponseSchema>;

export const XunjiConfigInputSchema = z.strictObject({
  apiKey: nonempty.max(512),
  baseUrl: z.url().max(512).optional(),
  enabled: z.boolean().optional(),
});
export type XunjiConfigInput = z.input<typeof XunjiConfigInputSchema>;

export const XunjiSyncStatusSchema = z.strictObject({
  source: z.literal("xunji"),
  configured: z.boolean(),
  enabled: z.boolean(),
  authStatus: z.enum(["unconfigured", "ok", "reauth_required", "error"]),
  maskedKeyHint: nonempty.max(32).optional(),
  boundOrigin: nonempty.max(256).optional(),
  lastSyncedDate: localDate.optional(),
  lastSyncAt: timestampMs.optional(),
  lastError: z.string().max(500).optional(),
  consecutiveAuthFails: count,
  backfillInProgress: z.boolean(),
  backfillProgressDays: count.optional(),
  backfillTotalDays: count.optional(),
  schemaDriftCount: count,
  schemaDriftKeys: z.array(nonempty.max(128)).max(100),
});
export type XunjiSyncStatus = z.infer<typeof XunjiSyncStatusSchema>;

export const TrainingExtractImageInputSchema = z.strictObject({
  data: nonempty.max(5_600_000).refine(value => value.replace(/[\t-\r ]+/g, "").length % 4 === 0, {
    message: "Expected complete base64 image data.",
  }),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
});
export type TrainingExtractImageInput = z.input<typeof TrainingExtractImageInputSchema>;

export const TrainingExtractRequestSchema = z.strictObject({
  images: z.array(TrainingExtractImageInputSchema).max(5).optional(),
  assetIds: z.array(id).max(5).optional(),
  text: z.string().max(20_000).optional(),
  sourceAppHint: TrainingSourceAppSchema.optional(),
  localDateHint: localDate.optional(),
  timezone: timezone.optional(),
  idempotencyKey,
}).refine(request => Boolean(request.images?.length || request.assetIds?.length || request.text?.trim()), {
  message: "Provide an image, an asset ID, or nonempty text.",
});
export type TrainingExtractRequest = z.input<typeof TrainingExtractRequestSchema>;

export const TrainingExtractConfirmRequestSchema = z.strictObject({
  // Omitted overrides must retain the candidate's category and exercises.
  overrides: sessionInput.extend({ category: TrainingCategorySchema, exercises: inputExercises })
    .partial().superRefine(checkSessionInterval).optional(),
  idempotencyKey,
});

export const TrainingExtractCandidateSchema = z.strictObject({
  confidence,
  warnings: z.array(z.string().max(300)).max(50),
  requiresConfirmation: z.boolean(),
  session: HealthTrainingSessionInputSchema,
});
export type TrainingExtractCandidate = z.infer<typeof TrainingExtractCandidateSchema>;

export const TrainingExtractJobStatusSchema = z.strictObject({
  jobId: id,
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  sourceAppHint: TrainingSourceAppSchema.optional(),
  candidate: TrainingExtractCandidateSchema.optional(),
  error: z.string().max(500).optional(),
  createdAt: timestampMs,
  updatedAt: timestampMs,
  finishedAt: timestampMs.optional(),
});
export type TrainingExtractJobStatus = z.infer<typeof TrainingExtractJobStatusSchema>;

export const TrainingFileImportErrorSchema = z.strictObject({
  row: count.optional(),
  field: nonempty.max(128).optional(),
  code: nonempty.max(64),
  message: z.string().max(500),
});
export type TrainingFileImportError = z.infer<typeof TrainingFileImportErrorSchema>;

export const TrainingFileImportResponseSchema = z.strictObject({
  ok: z.boolean(),
  importId: id,
  format: z.enum(["csv", "json"]),
  source: TrainingSourceAppSchema,
  importedSessions: count,
  updatedSessions: count,
  skippedSessions: count,
  fusedWorkouts: count,
  sessionIds: z.array(id),
  errors: z.array(TrainingFileImportErrorSchema),
});
export type TrainingFileImportResponse = z.infer<typeof TrainingFileImportResponseSchema>;
