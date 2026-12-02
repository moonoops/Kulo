import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HealthTrainingLogCreateSchema, HealthTrainingLogsQuerySchema, HealthTrainingLogsResponseSchema,
  HealthTrainingLogUpdateSchema, HealthTrainingSessionSchema, HealthWorkoutFusionRequestSchema,
  TrainingExtractCandidateSchema, TrainingExtractJobStatusSchema, TrainingExtractRequestSchema,
  TrainingFileImportResponseSchema, XunjiConfigInputSchema, XunjiSyncStatusSchema,
  type HealthTrainingExerciseInput, type HealthTrainingSessionInput, type TrainingCategory,
} from "@kulo/protocol";
import { initHealthSchemaV2 } from "../packages/hub/src/connectors/apple-health-schema.js";
import {
  classifyWorkoutActivityCategory, computeEpleyE1rmKg, inferMuscleGroupsFromText,
  isActivityCompatibleForFusion, isHardSet, isSupportWorkoutForSession, kgToLb, lbToKg,
  matchesThirdPartySourceName, normalizeActivitySlug, normalizeExerciseName, resolveWeightKg,
} from "../packages/hub/src/connectors/health-activity-taxonomy.js";
import {
  deleteTrainingSession, getTrainingSessionById, getTrainingSessionsForWorkout, queryTrainingLogs,
  readTrainingSyncState, toXunjiSyncStatus, updateTrainingSession, upsertTrainingSession, upsertTrainingSyncState,
} from "../packages/hub/src/connectors/health-training-store.js";
import {
  computeDurationSimilarity, computeMultiIntervalIoU, computeSymmetricIoU, fuseTrainingSessionWithWorkouts,
  fuseWorkoutWithTrainingSessions, setManualWorkoutFusion,
} from "../packages/hub/src/connectors/health-workout-fusion.js";

const monday = "2026-11-30";
const midnight = Date.parse(monday + "T00:00:00Z");
const time = (minute: number) => midnight + minute * 60_000;
const dateAt = (minute: number) => new Date(time(minute)).toISOString().slice(0, 10);
const wireSession = { source: "xunji", localDate: monday, timezone: "UTC" } as const;

describe("training wire contracts", () => {
  it("defaults nested inputs, accepts nullable fields, and validates limits and interval order", () => {
    const input = { ...wireSession, exercises: [{ rawName: "卧推", sets: [{}] }] };
    expect(HealthTrainingLogCreateSchema.parse(input)).toMatchObject({
      category: "strength", autoFuse: true,
      exercises: [{ sets: [{ setType: "working", inputUnit: "kg", completed: true }] }],
    });
    expect(HealthTrainingLogCreateSchema.parse(wireSession).exercises).toEqual([]);
    for (const changes of [
      { localDate: "2026-02-30" }, { source: "unknown" }, { category: "arms" }, { timezone: "" },
      { rpe: 11 }, { durationSec: 1.5 }, { extra: true }, { notes: "x".repeat(4001) },
      { exercises: [{ rawName: "", sets: [] }] }, { exercises: Array(101).fill({ rawName: "A" }) },
      { exercises: [{ rawName: "A", sets: Array(201).fill({}) }] },
      ...[{ inputUnit: "oz" }, { reps: -1 }, { rir: 11 }, { inputWeight: -1 }, { distanceM: Infinity }]
        .map(set => ({ exercises: [{ rawName: "A", sets: [set] }] })),
    ]) expect(HealthTrainingLogCreateSchema.safeParse({ ...wireSession, ...changes }).success).toBe(false);
    for (const schema of [HealthTrainingLogCreateSchema, HealthTrainingLogUpdateSchema]) {
      const base = schema === HealthTrainingLogCreateSchema ? wireSession : {};
      const result = schema.safeParse({ ...base, startMs: 10, endMs: 9 });
      expect(result.error?.issues.map(issue => issue.path)).toContainEqual(["endMs"]);
      expect(schema.safeParse({ ...base, startMs: 10, endMs: null }).success).toBe(true);
    }
    expect(HealthTrainingLogUpdateSchema.parse({ title: null })).toEqual({ title: null });
    expect(HealthTrainingLogUpdateSchema.safeParse({ source: "hevy" }).success).toBe(false);
    expect(HealthTrainingLogsQuerySchema.parse({})).toMatchObject({
      includeMirrorDedup: false, includeSets: true, limit: 30, offset: 0,
    });
    for (const query of [{ fromDate: "2026-12-01", toDate: monday }, { days: 366 }, { limit: 201 }, { offset: -1 }]) {
      expect(HealthTrainingLogsQuerySchema.safeParse(query).success).toBe(false);
    }
    const link = { sessionId: "s", workoutHkUuid: "w", action: "link", role: "secondary" };
    expect(HealthWorkoutFusionRequestSchema.parse(link)).toEqual(link);
    expect(HealthWorkoutFusionRequestSchema.safeParse({ ...link, role: "automatic" }).success).toBe(false);
  });

  it("requires extraction content and enforces strict job, candidate and import contracts", () => {
    for (const bad of [{}, { images: [], assetIds: [], text: "  " }, { assetIds: [""] },
      { text: "x".repeat(20_001) }, { images: [{ data: "a", mimeType: "image/gif" }] },
      { images: [{ data: "a".repeat(4_000_001), mimeType: "image/webp" }] }, { assetIds: Array(6).fill("a") }]) {
      expect(TrainingExtractRequestSchema.safeParse(bad).success).toBe(false);
    }
    for (const good of [{ text: "卧推" }, { assetIds: ["asset"] },
      { images: [{ data: "c2V0", mimeType: "image/png" }], sourceAppHint: "keep_share" }]) {
      expect(TrainingExtractRequestSchema.parse(good)).toEqual(good);
    }
    const candidate = { confidence: 0.9, warnings: [], requiresConfirmation: true, session: wireSession };
    const job = { jobId: "j", status: "succeeded", candidate, createdAt: 1, updatedAt: 2, finishedAt: 2 };
    expect(TrainingExtractJobStatusSchema.parse(job).candidate?.session.category).toBe("strength");
    expect(TrainingExtractCandidateSchema.safeParse({ ...candidate, confidence: 1.1 }).success).toBe(false);
    expect(TrainingExtractJobStatusSchema.safeParse({ ...job, status: "finished" }).success).toBe(false);
    const imported = { ok: true, importId: "i", format: "csv", source: "csv_import", importedSessions: 1,
      updatedSessions: 0, skippedSessions: 1, fusedWorkouts: 0, sessionIds: ["s"],
      errors: [{ row: 2, field: "weight", code: "invalid_number", message: "Expected a number." }] };
    expect(TrainingFileImportResponseSchema.parse(imported)).toEqual(imported);
    expect(TrainingFileImportResponseSchema.safeParse({ ...imported, errors: [{ ...imported.errors[0], row: -1 }] }).success).toBe(false);
  });

  it("accepts credentials on configuration input and rejects them on public status", () => {
    const config = { apiKey: "test-credential", baseUrl: "https://example.invalid", enabled: true };
    expect(XunjiConfigInputSchema.parse(config)).toEqual(config);
    expect(XunjiConfigInputSchema.safeParse({ ...config, baseUrl: "invalid" }).success).toBe(false);
    const status = { source: "xunji", configured: false, enabled: false, authStatus: "unconfigured",
      consecutiveAuthFails: 0, backfillInProgress: false, schemaDriftCount: 0, schemaDriftKeys: [] };
    expect(XunjiSyncStatusSchema.parse(status)).toEqual(status);
    expect(XunjiSyncStatusSchema.safeParse({ ...status, apiKey: config.apiKey }).success).toBe(false);
  });
});

describe("HealthKit activities, exercise normalization and set measures", () => {
  const categories: Record<TrainingCategory, string> = {
    strength: "traditional_strength_training functional_strength_training core_training strength_training weight_training powerlifting bodybuilding olympic_lifting calisthenics strength",
    cardio: "running walking cycling swimming hiking rowing elliptical stair_climbing stairs jump_rope mixed_cardio mixed_metabolic_cardio_training skating skating_sports snowboarding skiing downhill_skiing cross_country_skiing dance cardio_dance social_dance dance_inspired_training cardio",
    hiit: "hiit high_intensity_interval_training cross_training kickboxing boxing martial_arts circuit_training",
    mobility: "yoga pilates cooldown flexibility mind_and_body stretching tai_chi mobility",
    sport: "badminton tennis basketball soccer football volleyball table_tennis squash golf baseball climbing sport",
    other: "other unrecognized",
  };
  it.each(Object.entries(categories))("classifies Swift slugs and XML activity names for %s", (category, names) => {
    for (const slug of names.split(" ")) {
      const xml = "HKWorkoutActivityType" + slug.split("_").map(word => word[0]!.toUpperCase() + word.slice(1)).join("");
      expect(classifyWorkoutActivityCategory(slug), slug).toBe(category);
      expect(classifyWorkoutActivityCategory(xml), xml).toBe(category);
    }
    expect(normalizeActivitySlug("  hkWorkoutActivityTypeMixed-Cardio Training ")).toBe("mixed_cardio_training");
  });

  it("distinguishes permitted primary activities from support segments", () => {
    for (const activity of ["cross_training", "circuit_training", "core_training", "strength"]) {
      expect(isActivityCompatibleForFusion("strength", activity)).toBe(true);
    }
    for (const activity of ["running", "walking", "cycling", "swimming", "yoga", "badminton"]) {
      expect(isActivityCompatibleForFusion("strength", activity)).toBe(false);
    }
    for (const activity of ["mixed_cardio", "mixed_metabolic_cardio_training", "functional_strength_training"]) {
      expect(isActivityCompatibleForFusion("hiit", activity)).toBe(true);
    }
    for (const activity of ["running", "walking", "elliptical", "rowing", "cycling", "jump_rope", "cooldown", "flexibility", "mobility", "core_training"]) {
      expect(isSupportWorkoutForSession("strength", activity)).toBe(true);
    }
    expect(isActivityCompatibleForFusion("other", "unrecognized")).toBe(true);
    expect(isActivityCompatibleForFusion("other", "badminton")).toBe(false);
  });

  it.each([
    ["barbell_bench_press", "chest", ["杠铃卧推", "平板卧推", "平板杠铃卧推", "卧推", " Bench-Press ", "Barbell Bench Press", "Flat Bench Press"]],
    ["incline_barbell_bench_press", "chest", ["上斜杠铃卧推", "上斜卧推", "Incline Bench Press"]],
    ["dumbbell_bench_press", "chest", ["哑铃卧推", "Dumbbell Bench Press"]],
    ["incline_dumbbell_bench_press", "chest", ["上斜哑铃卧推", "Incline Dumbbell Press"]],
    ["barbell_back_squat", "legs", ["杠铃深蹲", "颈后深蹲", "深蹲", "Squat", "Barbell Squat", "Back Squat"]],
    ["barbell_deadlift", "back", ["传统硬拉", "硬拉", "Deadlift", "Barbell Deadlift", "Conventional Deadlift"]],
    ["sumo_deadlift", "legs", ["相扑硬拉", "Sumo Deadlift"]],
    ["pull_up", "back", ["引体向上", "正手引体向上", "负重引体", "Pull-up", "Pullup", "Pull Up"]],
    ["barbell_overhead_press", "shoulders", ["推举", "军事推举", "过头推举", "OHP", "Overhead Press", "Military Press"]],
  ] as const)("normalizes aliases for %s", (canonicalName, muscleGroup, aliases) => {
    for (const raw of aliases) expect(normalizeExerciseName(raw), raw).toMatchObject({ canonicalName, muscleGroup });
  });

  it("recognizes paired movement aliases, fallback equipment, muscle hints and source attribution", () => {
    for (const [cn, en] of [["划船", "Row"], ["杠铃划船", "Bent Over Row"], ["单臂哑铃划船", "Dumbbell Row"],
      ["保加利亚分腿蹲", "Bulgarian Split Squat"], ["罗马尼亚硬拉", "RDL"], ["臀推", "Hip Thrust"],
      ["俯卧撑", "Push-up"], ["绳索夹胸", "Cable Fly"], ["平板支撑", "Plank"], ["悬垂举腿", "Hanging Leg Raise"]]) {
      const name = normalizeExerciseName(en!).canonicalName;
      expect(name, en).toBeTruthy();
      expect(normalizeExerciseName(cn!).canonicalName, cn).toBe(name);
    }
    expect(normalizeExerciseName("卧推")).toMatchObject({
      secondaryMuscleGroups: ["shoulders", "arms"], equipment: "barbell", laterality: "bilateral",
    });
    expect(normalizeExerciseName("单臂哑铃胸部练习")).toMatchObject({ muscleGroup: "chest", equipment: "dumbbell", laterality: "unilateral" });
    for (const [text, muscle] of [["Morning Chest", "chest"], ["练胸", "chest"], ["Leg Day", "legs"],
      ["练腿", "legs"], ["Push", "chest"], ["Pull", "back"], ["背", "back"], ["肩", "shoulders"], ["手臂", "arms"], ["核心", "core"]]) {
      expect(inferMuscleGroupsFromText(text!), text).toContain(muscle);
    }
    for (const [source, label] of [["xunji", "训记"], ["xunji", "Xunji"], ["keep_share", "Keep"],
      ["hevy", "Hevy"], ["strava", "STRAVA"]]) expect(matchesThirdPartySourceName(source!, label)).toBe(true);
    expect(matchesThirdPartySourceName("manual", "manual")).toBe(false);
    expect(matchesThirdPartySourceName("xunji", "Apple Watch")).toBe(false);
  });

  it("converts raw pounds once and computes Epley only on eligible completed sets", () => {
    expect(lbToKg(100)).toBeCloseTo(45.359237, 9);
    expect(kgToLb(lbToKg(225))).toBeCloseTo(225, 7);
    expect(resolveWeightKg(100, 225, "lb")).toBe(100);
    expect(resolveWeightKg(undefined, 100, "lb")).toBeCloseTo(45.359237, 9);
    expect(resolveWeightKg(undefined, undefined, "kg")).toBeNull();
    const set = { completed: true, setType: "working", weightKg: 95, reps: 1 } as const;
    expect(computeEpleyE1rmKg(set)).toBe(95);
    for (const setType of ["working", "failure", "amrap"] as const) {
      for (let reps = 2; reps <= 15; reps++) {
        expect(computeEpleyE1rmKg({ ...set, reps, setType })).toBe(Math.round(95 * (1 + reps / 30) * 100) / 100);
      }
    }
    for (const changes of [{ completed: false }, { setType: "warmup" }, { setType: "dropset" }, { reps: 0 },
      { reps: 16 }, { reps: 2.2 }, { reps: null }, { weightKg: Infinity }, { weightKg: 0 }, { weightKg: -1 }] as const) {
      expect(computeEpleyE1rmKg({ ...set, ...changes })).toBeNull();
    }
    expect(isHardSet({ completed: true, setType: "dropset" })).toBe(true);
    expect(isHardSet({ completed: false, setType: "failure" })).toBe(false);
    expect(isHardSet({ completed: true, setType: "warmup" })).toBe(false);
  });

  it("computes symmetric IoU and merges overlapping segments without counting gaps or overlaps twice", () => {
    expect(computeSymmetricIoU(0, 70, 0, 10)).toBeCloseTo(1 / 7, 9);
    expect(computeSymmetricIoU(0, 10, 0, 70)).toBeCloseTo(1 / 7, 9);
    for (const [start, end] of [[8, 5], [4, 4], [100, 110], [NaN, 10], [0, Infinity]] as const) {
      expect(computeSymmetricIoU(0, 70, start, end)).toBe(0);
    }
    const segments = [{ startMs: 30, endMs: 50 }, { startMs: -10, endMs: 20 }, { startMs: 10, endMs: 25 }];
    expect(computeMultiIntervalIoU(0, 60, segments)).toBeCloseTo(45 / 70, 9);
    expect(computeMultiIntervalIoU(0, 60, [])).toBe(0);
    expect(computeDurationSimilarity(80, 100)).toBe(0.8);
    expect(computeDurationSimilarity(100, 80)).toBe(0.8);
  });
});

let db: DatabaseSync;
function workout(id: string, start: number, end: number, options: {
  activity?: string; date?: string; source?: string; metadata?: Record<string, unknown>; hr?: number;
} = {}) {
  db.prepare(`INSERT INTO health_workouts (hk_uuid, local_date, activity_type, start_ms, end_ms, duration_sec,
    timezone, content_fingerprint, source_device_id, source_origin, source_name, metadata_json, avg_hr_bpm,
    max_hr_bpm, active_energy_kcal) VALUES (?, ?, ?, ?, ?, ?, 'UTC', ?, 'watch', 'healthkit', ?, ?, ?, 170, 300)`)
    .run(id, options.date ?? dateAt(start), options.activity ?? "traditional_strength_training", time(start), time(end),
      (end - start) * 60, id, options.source ?? "Apple Watch", options.metadata ? JSON.stringify(options.metadata) : null, options.hr ?? null);
}
function log(id: string, changes: Partial<HealthTrainingSessionInput> = {}): HealthTrainingSessionInput {
  return { ...wireSession, id, startMs: time(0), endMs: time(60), ...changes };
}
function strengthSet(rawName: string, weightKg = 100, reps = 5): HealthTrainingExerciseInput {
  return { rawName, sets: [{ weightKg, reps }] };
}
const untimed = { startMs: null, endMs: null };
function current(id: string) {
  const value = getTrainingSessionById(db, id);
  if (!value) throw new Error("Missing fixture session " + id);
  return value;
}
const conflict = expect.objectContaining({ status: 409, body: expect.objectContaining({ error: "idempotency_payload_mismatch" }) });

describe("v2 training persistence and bidirectional workout matching", () => {
  beforeEach(() => { db = new DatabaseSync(":memory:"); initHealthSchemaV2(db); });
  afterEach(() => db.close());

  it.each([
    [70, 10, "running"], [70, 10, "core_training"], [60, 60, "running"],
  ] as const)("leaves a %i-min strength session separate from a %i-min %s workout", (sessionMins, workoutMins, activity) => {
    workout("w", 0, workoutMins, { activity });
    const { session } = upsertTrainingSession(db, log("s", { endMs: time(sessionMins) }));
    expect(session).toMatchObject({ fusedWorkoutHkUuid: null, fusionMethod: null, canonicalSessionId: "s", workoutLinks: [] });
    expect(getTrainingSessionsForWorkout(db, "w")).toEqual([]);
  });

  it("chooses the closer duration when two single-workout IoUs differ by less than 0.02", () => {
    workout("short", 10, 90);  // IoU 0.8; duration similarity 0.8.
    workout("equal-duration", 12, 112); // IoU 88/112; duration similarity 1.
    const { session } = upsertTrainingSession(db, log("s", { endMs: time(100) }));
    expect(session).toMatchObject({ fusedWorkoutHkUuid: "equal-duration", fusionMethod: "exact_overlap" });
    expect(session.workoutLinks).toHaveLength(1);
    expect(session.workoutLinks[0]!.iouScore).toBeCloseTo(88 / 112, 9);
  });

  it("uses UUID order to resolve an otherwise exact tie independently of insertion order", () => {
    workout("z-later-in-sort", 0, 60);
    workout("a-first-in-sort", 0, 60);
    expect(upsertTrainingSession(db, log("s")).session.fusedWorkoutHkUuid).toBe("a-first-in-sort");
  });

  it("attaches an overlapping running warmup only alongside a qualifying strength anchor", () => {
    workout("warmup", 0, 10, { activity: "running" });
    workout("strength", 10, 65, { hr: 135 });
    const { session } = upsertTrainingSession(db, log("s", { endMs: time(70), exercises: [strengthSet("卧推")] }));
    expect(session.fusedWorkoutHkUuid).toBe("strength");
    expect(session.workoutLinks).toMatchObject([
      { workoutHkUuid: "strength", role: "primary", activityType: "traditional_strength_training",
        avgHrBpm: 135, maxHrBpm: 170, activeEnergyKcal: 300 },
      { workoutHkUuid: "warmup", role: "secondary", fusionMethod: "multi_segment_union" },
    ]);
    for (const id of ["warmup", "strength"]) expect(getTrainingSessionsForWorkout(db, id)).toEqual([session]);
    expect(HealthTrainingSessionSchema.parse(session)).toEqual(session);
  });

  it("cannot use support intervals to lift an otherwise ineligible primary above the threshold", () => {
    workout("warmup", 0, 20, { activity: "running" });
    workout("short-lift", 20, 45);
    expect(upsertTrainingSession(db, log("s", { endMs: time(70) })).session.workoutLinks).toEqual([]);
  });

  it("joins two individually subthreshold strength segments on the union of their time", () => {
    workout("first", 0, 30);
    workout("second", 35, 65, { activity: "functional_strength_training" });
    const { session } = upsertTrainingSession(db, log("s", { endMs: time(70) }));
    expect(session).toMatchObject({ fusedWorkoutHkUuid: "first", fusionMethod: "multi_segment_union" });
    expect(session.workoutLinks).toMatchObject([
      { workoutHkUuid: "first", role: "primary", fusionMethod: "multi_segment_union" },
      { workoutHkUuid: "second", role: "secondary", fusionMethod: "multi_segment_union" },
    ]);
  });

  it("releases an uncontested segment for the next viable split session when its original plan loses an anchor", () => {
    workout("a", 0, 35);
    workout("b", 50, 85);
    workout("c", 100, 140);
    upsertTrainingSession(db, log("first", { endMs: time(100) }));
    upsertTrainingSession(db, log("second", { startMs: time(50), endMs: time(160) }));
    upsertTrainingSession(db, log("exact", { endMs: time(35) }));
    expect(current("exact").fusedWorkoutHkUuid).toBe("a");
    expect(current("first").workoutLinks).toEqual([]);
    expect(current("second").workoutLinks.map(l => l.workoutHkUuid).sort()).toEqual(["b", "c"]);
  });

  it("keeps an untimed run's primary workout when the same recording could support a strength session", () => {
    workout("run", 0, 10, { activity: "running" });
    workout("lift", 10, 65);
    const running = upsertTrainingSession(db, log("running", { ...untimed, category: "cardio", title: "Morning Run" }));
    expect(running.session).toMatchObject({ fusedWorkoutHkUuid: "run", fusionMethod: "same_day_window" });
    const lifting = upsertTrainingSession(db, log("lifting", { endMs: time(70) }));
    expect(lifting.session.workoutLinks.map(l => l.workoutHkUuid)).toEqual(["lift"]);
    expect(current("running")).toMatchObject({ fusedWorkoutHkUuid: "run", fusionMethod: "same_day_window" });
  });

  it.each(["workout-first", "session-first"] as const)("keeps one canonical identity across midnight, %s", order => {
    const session = log("s", { startMs: time(1400), endMs: time(1470) }); // 23:20 to 00:30.
    if (order === "session-first") expect(upsertTrainingSession(db, session).session.canonicalSessionId).toBe("s");
    workout("w", 1405, 1470, { date: dateAt(1470) }); // Recorded against the following local date.
    if (order === "workout-first") upsertTrainingSession(db, session);
    const expectedId = order === "workout-first" ? "w" : "s";
    const reverse = fuseWorkoutWithTrainingSessions(db, "w");
    expect(reverse).toMatchObject({ workoutHkUuid: "w", fusedSessionIds: ["s"], canonicalSessionId: expectedId });
    expect(current("s")).toMatchObject({ fusedWorkoutHkUuid: "w", canonicalSessionId: expectedId, fusionMethod: "exact_overlap" });
    fuseTrainingSessionWithWorkouts(db, "s");
    expect(current("s").canonicalSessionId).toBe(expectedId);
  });

  it("finds a qualifying segment starting on the next date and unions genuine cross-midnight splits", () => {
    workout("after-midnight", 1440, 1480);
    const { session } = upsertTrainingSession(db, log("s", { startMs: time(1410), endMs: time(1480) }));
    expect(session.fusedWorkoutHkUuid).toBe("after-midnight"); // 40/70 across calendar dates.
    updateTrainingSession(db, "s", { startMs: time(1400), endMs: time(1470) });
    expect(current("s").fusedWorkoutHkUuid).toBeNull(); // 30/80 at the original 23:20 start.
    workout("before-midnight", 1405, 1438);
    fuseWorkoutWithTrainingSessions(db, "before-midnight");
    expect(current("s").workoutLinks.map(l => l.workoutHkUuid).sort()).toEqual(["after-midnight", "before-midnight"]);
  });

  it("leaves untimed leg training unfused when morning chest and evening legs are both on the same date", () => {
    workout("chest", 480, 540, { metadata: { title: "Morning Chest" } });
    workout("legs", 1080, 1150, { metadata: { title: "Leg Day" } });
    const { session } = upsertTrainingSession(db, log("s", { ...untimed, title: "练腿", exercises: [strengthSet("深蹲")] }));
    expect(session.workoutLinks).toEqual([]);
  });

  it("still treats an already owned same-category workout as evidence of an ambiguous day", () => {
    workout("morning", 0, 60);
    upsertTrainingSession(db, log("timed"));
    workout("evening", 1080, 1140);
    expect(upsertTrainingSession(db, log("untimed", untimed)).session.workoutLinks).toEqual([]);
    expect(current("timed").fusedWorkoutHkUuid).toBe("morning");
  });

  it.each([{ startMs: null }, { endMs: null }, { startMs: time(60), endMs: time(60) }])(
    "uses the date fallback when a valid nonzero timing interval is missing", timing => {
      workout("w", 600, 660);
      expect(upsertTrainingSession(db, log("s", timing)).session).toMatchObject({
        fusedWorkoutHkUuid: "w", fusionMethod: "same_day_window",
      });
    });

  it.each([
    [{ title: "Morning Chest" }, "Leg Day", []], [{ notes: "练胸" }, null, [strengthSet("深蹲")]],
  ] as const)("declines explicit disagreement between workout and untimed session muscle hints", (metadata, title, exercises) => {
    workout("w", 480, 540, { metadata });
    const { session } = upsertTrainingSession(db, log("s", { ...untimed, title, exercises: [...exercises] }));
    expect(session.fusedWorkoutHkUuid).toBeNull();
  });

  it.each([
    ["cardio", "游泳训练", "running"], ["cardio", "Evening swimming", "running"], ["sport", "羽毛球", "tennis"],
  ] as const)("declines an explicitly different %s activity (%s vs %s)", (category, title, activity) => {
    workout("w", 480, 540, { activity });
    expect(upsertTrainingSession(db, log("s", { ...untimed, category, title })).session.workoutLinks).toEqual([]);
  });

  it("matches one plausible untimed session and clears that weak link when another compatible workout arrives", () => {
    workout("chest", 480, 540, { metadata: { muscleGroup: "chest" } });
    workout("other-category", 620, 640, { activity: "running" });
    const { session } = upsertTrainingSession(db, log("s", { ...untimed, exercises: [strengthSet("卧推")] }));
    expect(session).toMatchObject({ fusionMethod: "same_day_window", fusedWorkoutHkUuid: "chest" });
    expect(session.fusionConfidence).toBeGreaterThanOrEqual(0.5);
    expect(session.fusionConfidence).toBeLessThanOrEqual(0.65);
    workout("evening", 1080, 1150);
    fuseWorkoutWithTrainingSessions(db, "evening");
    expect(current("s")).toMatchObject({ fusedWorkoutHkUuid: null, fusionMethod: null, workoutLinks: [] });
    expect(getTrainingSessionsForWorkout(db, "chest")).toEqual([]);
  });

  it("does not award the only same-day workout to either of two competing untimed sessions", () => {
    upsertTrainingSession(db, log("morning", untimed));
    upsertTrainingSession(db, log("evening", { ...untimed, source: "hevy" }));
    workout("w", 0, 60);
    expect(fuseWorkoutWithTrainingSessions(db, "w")).toMatchObject({ fusedSessionIds: [], canonicalSessionId: null });
    expect(getTrainingSessionsForWorkout(db, "w")).toEqual([]);
  });

  it.each(["delete", "move"] as const)("rechecks the old date after a competing untimed session is removed by %s", action => {
    workout("w", 0, 60);
    upsertTrainingSession(db, log("remaining", untimed));
    upsertTrainingSession(db, log("away", { ...untimed, source: "hevy" }));
    expect(getTrainingSessionsForWorkout(db, "w")).toEqual([]);
    if (action === "delete") deleteTrainingSession(db, "away");
    else updateTrainingSession(db, "away", { localDate: "2026-12-01" });
    expect(current("remaining")).toMatchObject({ fusedWorkoutHkUuid: "w", fusionMethod: "same_day_window" });
  });

  it("transfers weak same-day ownership to a newly arrived timed session", () => {
    workout("w", 0, 60);
    expect(upsertTrainingSession(db, log("weak", untimed)).session.fusionMethod).toBe("same_day_window");
    const strong = upsertTrainingSession(db, log("strong"));
    expect(strong.session).toMatchObject({ fusedWorkoutHkUuid: "w", fusionMethod: "exact_overlap" });
    expect(current("weak")).toMatchObject({ fusedWorkoutHkUuid: null, fusionMethod: null, workoutLinks: [] });
    expect(getTrainingSessionsForWorkout(db, "w").map(s => s.id)).toEqual(["strong"]);
  });

  it("keeps canonical identities distinct when a session-first weak match is displaced by a strong timed match", () => {
    upsertTrainingSession(db, log("old", untimed));
    workout("w", 0, 60);
    expect(fuseWorkoutWithTrainingSessions(db, "w")).toMatchObject({ canonicalSessionId: "old", fusedSessionIds: ["old"] });
    const strong = upsertTrainingSession(db, log("timed")).session;
    expect(strong).toMatchObject({ fusedWorkoutHkUuid: "w", fusionMethod: "exact_overlap" });
    expect(current("old")).toMatchObject({ fusedWorkoutHkUuid: null, canonicalSessionId: "old" });
    expect(strong.canonicalSessionId).not.toBe(current("old").canonicalSessionId);
    expect(fuseWorkoutWithTrainingSessions(db, "w")).toMatchObject({ canonicalSessionId: strong.canonicalSessionId });
  });

  it("records manual unlinks, reassigns the freed workout, and suppresses both forward and reverse relinking", () => {
    workout("w", 0, 60);
    upsertTrainingSession(db, log("owner"));
    upsertTrainingSession(db, log("waiting", { startMs: time(10), source: "hevy" }));
    const unlink = { sessionId: "owner", workoutHkUuid: "w", action: "unlink", idempotencyKey: "unlink" } as const;
    expect(setManualWorkoutFusion(db, unlink, 10).replayed).toBe(false);
    expect(current("waiting")).toMatchObject({ fusedWorkoutHkUuid: "w", fusionMethod: "exact_overlap" });
    const owner = current("owner");
    expect(owner).toMatchObject({ fusedWorkoutHkUuid: null, canonicalSessionId: "owner", workoutLinks: [],
      rawMeta: { _fusionAudit: { manualUnlinkedWorkouts: ["w"] } } });
    expect(setManualWorkoutFusion(db, unlink, 20).replayed).toBe(true);
    expect(current("owner")).toEqual(owner);
    expect(() => setManualWorkoutFusion(db, { ...unlink, action: "link" })).toThrow(conflict);
    updateTrainingSession(db, "owner", { rawMeta: null });
    fuseTrainingSessionWithWorkouts(db, "owner");
    fuseWorkoutWithTrainingSessions(db, "w");
    expect(current("owner").fusedWorkoutHkUuid).toBeNull();
    expect(current("waiting").fusedWorkoutHkUuid).toBe("w");
  });

  it("keeps a manual primary and secondary intact across automatic fusion and raw metadata replacement", () => {
    workout("auto", 0, 60);
    workout("manual-primary", 640, 650, { activity: "running" });
    workout("manual-secondary", 820, 825, { activity: "yoga" });
    const input = log("s", { externalId: "entry", rawMeta: { page: 1 } });
    upsertTrainingSession(db, input);
    const primary = { sessionId: "s", workoutHkUuid: "manual-primary", action: "link", idempotencyKey: "link" } as const;
    expect(setManualWorkoutFusion(db, primary).replayed).toBe(false);
    expect(setManualWorkoutFusion(db, primary).replayed).toBe(true);
    setManualWorkoutFusion(db, { sessionId: "s", workoutHkUuid: "manual-secondary", role: "secondary", action: "link" });
    updateTrainingSession(db, "s", { startMs: time(1), rawMeta: { page: 2, _fusionAudit: { manualPrimaryWorkout: "auto" } } });
    upsertTrainingSession(db, { ...input, rawMeta: { page: 3 } });
    fuseWorkoutWithTrainingSessions(db, "auto");
    const result = current("s");
    expect(result).toMatchObject({ fusedWorkoutHkUuid: "manual-primary", fusionMethod: "manual", rawMeta: {
      page: 3, _fusionAudit: { manualPrimaryWorkout: "manual-primary", manualLinkedWorkouts: expect.arrayContaining(["manual-primary", "manual-secondary"]) },
    } });
    expect(result.workoutLinks[0]).toMatchObject({ workoutHkUuid: "manual-primary", role: "primary", fusionMethod: "manual" });
    expect(result.workoutLinks).toContainEqual(expect.objectContaining({ workoutHkUuid: "manual-secondary", role: "secondary", fusionMethod: "manual" }));
    expect(() => setManualWorkoutFusion(db, { ...primary, idempotencyKey: undefined, sessionId: "missing" })).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => setManualWorkoutFusion(db, { ...primary, idempotencyKey: undefined, workoutHkUuid: "missing" })).toThrow(expect.objectContaining({ status: 404 }));
  });

  it("replays the neutral manual receipt after a later unlink or deletion without restoring a link", () => {
    workout("w", 0, 60);
    upsertTrainingSession(db, log("s", { notes: "private" }), { autoFuse: false });
    const request = { sessionId: "s", workoutHkUuid: "w", action: "link", idempotencyKey: "manual-receipt" } as const;
    const linked = setManualWorkoutFusion(db, request, 20);
    const saved = db.prepare("SELECT result_json FROM health_write_receipts WHERE idempotency_key=?").get(request.idempotencyKey);
    expect(JSON.parse(String(saved?.result_json))).toEqual({
      ok: true, action: "workout_fusion", sessionId: "s", canonicalSessionId: "w", contentRevision: 1, updatedAt: 20,
    });
    setManualWorkoutFusion(db, { ...request, action: "unlink", idempotencyKey: undefined }, 30);
    expect(setManualWorkoutFusion(db, request, 40)).toMatchObject({ receipt: linked.receipt, replayed: true, fusedWorkoutHkUuid: null });
    deleteTrainingSession(db, "s");
    expect(setManualWorkoutFusion(db, request, 50)).toMatchObject({ receipt: linked.receipt, replayed: true, linkedWorkoutUuids: [] });
    expect(getTrainingSessionById(db, "s")).toBeNull();
  });

  it("makes a manual secondary the primary when it is the first link and promotes a retained link after unlink", () => {
    workout("one", 300, 310, { activity: "yoga" });
    workout("two", 400, 410, { activity: "running" });
    upsertTrainingSession(db, log("s"));
    const secondary = { sessionId: "s", action: "link", role: "secondary" } as const;
    setManualWorkoutFusion(db, { ...secondary, workoutHkUuid: "one" });
    setManualWorkoutFusion(db, { ...secondary, workoutHkUuid: "two" });
    expect(current("s").fusedWorkoutHkUuid).toBe("one");
    setManualWorkoutFusion(db, { sessionId: "s", workoutHkUuid: "one", action: "unlink" });
    expect(current("s")).toMatchObject({ fusedWorkoutHkUuid: "two", fusionMethod: "manual",
      workoutLinks: [{ workoutHkUuid: "two", role: "primary", fusionMethod: "manual" }] });
    upsertTrainingSession(db, log("competing", { category: "cardio", startMs: time(400), endMs: time(410) }));
    expect(current("competing").workoutLinks).toEqual([]);
  });

  it.each(["timed", "untimed"] as const)("keeps the existing %s primary when a new compatible workout is explicitly linked as secondary", timing => {
    workout("original", 0, 45);
    const { session } = upsertTrainingSession(db, log("s", timing === "untimed" ? untimed : {}));
    expect(session.fusedWorkoutHkUuid).toBe("original");
    workout("new", 0, 60);
    setManualWorkoutFusion(db, { sessionId: "s", workoutHkUuid: "new", action: "link", role: "secondary" });
    const expected = { fusedWorkoutHkUuid: "original", canonicalSessionId: session.canonicalSessionId,
      workoutLinks: [
        { workoutHkUuid: "original", role: "primary" }, { workoutHkUuid: "new", role: "secondary", fusionMethod: "manual" },
      ] };
    expect(current("s")).toMatchObject(expected);
    fuseWorkoutWithTrainingSessions(db, "new");
    expect(current("s")).toMatchObject(expected);
  });

  it("promotes the retained split workout when the owner unlinks the primary segment", () => {
    workout("first", 0, 30);
    workout("second", 35, 65);
    const { session } = upsertTrainingSession(db, log("s", { endMs: time(70) }));
    expect(session).toMatchObject({ fusedWorkoutHkUuid: "first", fusionMethod: "multi_segment_union" });
    setManualWorkoutFusion(db, { sessionId: "s", workoutHkUuid: "first", action: "unlink" });
    expect(current("s")).toMatchObject({ fusedWorkoutHkUuid: "second",
      workoutLinks: [{ workoutHkUuid: "second", role: "primary" }],
      rawMeta: { _fusionAudit: { manualUnlinkedWorkouts: ["first"] } } });
    fuseTrainingSessionWithWorkouts(db, "s");
    expect(current("s").fusedWorkoutHkUuid).toBe("second");
  });

  it("adopts the existing group's stable session identity on an additional manual link to its workout", () => {
    upsertTrainingSession(db, log("early"));
    workout("w", 0, 60);
    fuseWorkoutWithTrainingSessions(db, "w");
    expect(current("early").canonicalSessionId).toBe("early");
    upsertTrainingSession(db, log("other", { source: "manual", category: "sport" }));
    setManualWorkoutFusion(db, { action: "link", sessionId: "other", workoutHkUuid: "w" });
    expect(current("other")).toMatchObject({ canonicalSessionId: "early", fusedWorkoutHkUuid: "w", fusionMethod: "manual" });
  });

  it("does not suppress a concurrent empty session solely on overlap with a Watch or rich training log", () => {
    workout("w", 0, 60);
    upsertTrainingSession(db, log("rich", { title: "Strength", exercises: [strengthSet("卧推")] }));
    const empty = upsertTrainingSession(db, log("empty", { title: "Strength", source: "hevy",
      rawMeta: { sourceName: "Apple Watch" } })).session;
    expect(empty.fusionMethod).not.toBe("mirror_dedup");
    expect(queryTrainingLogs(db).summary.sessionCount).toBe(2);
  });

  it("requires agreeing activities and normalized exercise evidence before suppressing a second detailed log", () => {
    upsertTrainingSession(db, log("bench", { exercises: [strengthSet("Bench Press")] }));
    upsertTrainingSession(db, log("squat", { source: "hevy", exercises: [strengthSet("深蹲")] }));
    upsertTrainingSession(db, log("wrong-category", { category: "sport", source: "csv_import", exercises: [strengthSet("平板卧推")] }));
    for (const id of ["bench", "squat", "wrong-category"]) expect(current(id).fusionMethod).not.toBe("mirror_dedup");
    expect(queryTrainingLogs(db).summary.totalHardSets).toBe(3);
  });

  it.each(["rich-first", "duplicate-first"] as const)("counts only the higher-detail log from two apps, %s", order => {
    const rich = log("rich", { exercises: [{ rawName: "杠铃卧推", sets: [{ weightKg: 100, reps: 5 }, { weightKg: 90, reps: 5 }] },
      strengthSet("深蹲", 50, 2)] });
    const duplicate = log("duplicate", { source: "hevy", exercises: [strengthSet("Flat Bench Press", 200, 5)] });
    workout("w", 0, 60);
    for (const input of order === "rich-first" ? [rich, duplicate] : [duplicate, rich]) upsertTrainingSession(db, input);
    expect(current("duplicate")).toMatchObject({ fusionMethod: "mirror_dedup", canonicalSessionId: current("rich").canonicalSessionId });
    expect(current("rich")).toMatchObject({ fusedWorkoutHkUuid: "w" });
    expect(current("rich").fusionMethod).not.toBe("mirror_dedup");
    const canonical = queryTrainingLogs(db, { days: 7 });
    const all = queryTrainingLogs(db, { days: 7, includeMirrorDedup: true });
    expect(canonical.sessions.map(s => s.id)).toEqual(["rich"]);
    expect(all.sessions.map(s => s.id).sort()).toEqual(["duplicate", "rich"]);
    expect(all.totalSessions).toBe(2);
    expect(all.summary).toEqual(canonical.summary);
    expect(all.summary).toMatchObject({ sessionCount: 1, totalHardSets: 3, totalVolumeKg: 1050,
      weeklyHardSetsByMuscle: { chest: 2, legs: 1 }, weeklyBreakdown: [
        { weekStart: monday, totalHardSets: 3, totalVolumeKg: 1050, setsByMuscle: { chest: 2, legs: 1 } },
      ] });
    expect(all.summary.e1rmProgression.find(s => s.canonicalName === "barbell_bench_press")).toMatchObject({
      bestE1rmKg: 116.67, latestE1rmKg: 116.67, points: [{ sessionId: "rich", e1rmKg: 116.67 }],
    });
    const deletion = deleteTrainingSession(db, "rich", { idempotencyKey: "remove-rich" });
    expect(deletion).toMatchObject({ deleted: true, affectedDates: [monday], reEvaluatedWorkoutUuids: ["w"] });
    expect(current("duplicate")).toMatchObject({ fusedWorkoutHkUuid: "w", fusionMethod: "exact_overlap" });
    expect(queryTrainingLogs(db).summary).toMatchObject({ sessionCount: 1, totalVolumeKg: 1000, totalHardSets: 1 });
    expect(deleteTrainingSession(db, "rich", { idempotencyKey: "remove-rich" })).toMatchObject({ replayed: true, receipt: deletion.receipt });
  });

  it("accepts explicit source attribution on a zero-set import and restores its own identity when the rich session is deleted", () => {
    upsertTrainingSession(db, log("mirror", { source: "json_import", rawMeta: { mirroredFrom: "训记" } }));
    upsertTrainingSession(db, log("primary", { exercises: [strengthSet("深蹲")] }));
    expect(current("mirror")).toMatchObject({ fusionMethod: "mirror_dedup", canonicalSessionId: "primary" });
    deleteTrainingSession(db, "primary");
    expect(current("mirror")).toMatchObject({ canonicalSessionId: "mirror", fusionMethod: null });
  });

  it("keeps measured reps and weight from the richer mirror when both logs have the same completed set count", () => {
    upsertTrainingSession(db, log("unmeasured", { source: "hevy", exercises: [{ rawName: "Bench Press", sets: [{ completed: true }] }] }), { now: 1 });
    upsertTrainingSession(db, log("measured", { exercises: [strengthSet("卧推")] }), { now: 2 });
    expect(current("unmeasured")).toMatchObject({ fusionMethod: "mirror_dedup", canonicalSessionId: current("measured").canonicalSessionId });
    expect(queryTrainingLogs(db).summary).toMatchObject({ sessionCount: 1, totalHardSets: 1, totalVolumeKg: 500,
      e1rmProgression: [{ points: [{ sessionId: "measured", weightKg: 100, reps: 5 }] }],
    });
  });

  it("preserves an explicit manual relationship when a detailed overlapping log could otherwise suppress its owner", () => {
    workout("manual-workout", 600, 615, { activity: "running" });
    upsertTrainingSession(db, log("owner", { source: "hevy", exercises: [strengthSet("Bench Press")] }));
    setManualWorkoutFusion(db, { sessionId: "owner", workoutHkUuid: "manual-workout", action: "link" });
    upsertTrainingSession(db, log("later", { exercises: [{ rawName: "卧推", sets: [{ weightKg: 50, reps: 5 }, { weightKg: 60, reps: 5 }] }] }));
    fuseTrainingSessionWithWorkouts(db, "owner");
    expect(current("owner")).toMatchObject({ fusionMethod: "manual", fusedWorkoutHkUuid: "manual-workout" });
  });

  it("chooses a Watch HR recording over a higher-IoU HKWorkout mirror without suppressing the training log", () => {
    workout("mirror", 0, 60, { source: "训记" });
    workout("watch", 2, 58, { hr: 142 });
    const { session } = upsertTrainingSession(db, log("s", { exercises: [strengthSet("深蹲")] }));
    expect(session.fusedWorkoutHkUuid).toBe("watch");
    expect(session.fusionMethod).not.toBe("mirror_dedup");
    expect(session.workoutLinks).toMatchObject([
      { workoutHkUuid: "watch", role: "primary", avgHrBpm: 142 },
      { workoutHkUuid: "mirror", role: "secondary", fusionMethod: "mirror_dedup" },
    ]);
    expect(queryTrainingLogs(db).summary).toMatchObject({ sessionCount: 1, totalHardSets: 1, totalVolumeKg: 500 });
  });

  it("persists kg, normalized lift details, explicit overrides, and all set indices in order", () => {
    const { session } = upsertTrainingSession(db, log("s", { exercises: [
      { id: "squat", rawName: "Squat", orderIndex: 9, canonicalName: null, equipment: "machine", muscleGroup: "core", laterality: "unilateral" },
      { id: "bench", rawName: "卧推", orderIndex: 1, sets: [
        { id: "warmup", setIndex: 2, setType: "warmup", weightKg: 50, reps: 10 },
        { id: "work", setIndex: 0, inputWeight: 100, inputUnit: "lb", reps: 5 },
        { id: "incomplete", setIndex: 1, weightKg: 500, reps: 5, completed: false },
      ] },
    ] }));
    expect(session.exercises.map(e => e.id)).toEqual(["bench", "squat"]);
    expect(session.exercises[0]).toMatchObject({ sessionId: "s", canonicalName: "barbell_bench_press", muscleGroup: "chest", sets: [
      { id: "work", exerciseId: "bench", inputUnit: "lb", reps: 5, e1rmKg: 52.92 },
      { id: "incomplete", completed: false, e1rmKg: null }, { id: "warmup", e1rmKg: null },
    ] });
    expect(session.exercises[0]!.sets[0]!.weightKg).toBeCloseTo(45.359237, 6);
    expect(session.exercises[1]).toMatchObject({ canonicalName: null, equipment: "machine", muscleGroup: "core", laterality: "unilateral" });
    expect(session.totalHardSets).toBe(1);
    expect(session.totalVolumeKg).toBeCloseTo(45.359237 * 5, 2);
  });

  it("groups whole-window totals by ISO Monday and selects one valid e1RM per session before pagination", () => {
    const week2 = "2026-12-07", end = "2026-12-13";
    upsertTrainingSession(db, log("week2", { ...untimed, localDate: week2, exercises: [strengthSet("平板卧推", 80, 10)] }));
    upsertTrainingSession(db, log("week1", { ...untimed, exercises: [{ rawName: "Bench Press", sets: [
      { weightKg: 100, reps: 5 }, { weightKg: 90, reps: 5 }, { setType: "dropset", weightKg: 40, reps: 10 },
      { weightKg: 1000, reps: 1, setType: "warmup" }, { weightKg: 1000, reps: 1, completed: false },
      { weightKg: 5, reps: 16 }, { weightKg: 0, reps: 5 },
    ] }] }));
    db.exec(`UPDATE health_training_sets SET e1rm_kg=5000 WHERE set_type IN ('warmup','dropset')
      OR completed=0 OR reps>15 OR weight_kg=0`); // Ineligible cached estimates from an older writer.
    upsertTrainingSession(db, log("unrelated", { ...untimed, source: "manual", category: "other",
      exercises: [{ rawName: "Custom Exercise", canonicalName: null, muscleGroup: "back", sets: [] }] }));
    const filters = { fromDate: monday, toDate: end, source: "xunji", category: "strength", muscleGroup: "chest" } as const;
    const found = queryTrainingLogs(db, { ...filters, includeSets: false, limit: 1, exercise: "杠铃卧推" });
    expect(HealthTrainingLogsResponseSchema.parse(found)).toEqual(found);
    expect(found).toMatchObject({ fromDate: monday, toDate: end, totalSessions: 2, sessions: [
      { exercises: [{ canonicalName: "barbell_bench_press", sets: [] }] },
    ], summary: {
      sessionCount: 2, totalVolumeKg: 2230, totalHardSets: 6, weeklyHardSetsByMuscle: { chest: 3 },
      weeklyBreakdown: [
        { weekStart: monday, totalHardSets: 5, setsByMuscle: { chest: 5 }, totalVolumeKg: 1430 },
        { weekStart: week2, totalHardSets: 1, setsByMuscle: { chest: 1 }, totalVolumeKg: 800 },
      ],
      e1rmProgression: [{
        canonicalName: "barbell_bench_press", muscleGroup: "chest", bestE1rmKg: 116.67, bestDate: monday,
        latestE1rmKg: 106.67, latestDate: week2,
        points: [
          { localDate: monday, sessionId: "week1", e1rmKg: 116.67, weightKg: 100, reps: 5 },
          { localDate: week2, sessionId: "week2", e1rmKg: 106.67, weightKg: 80, reps: 10 },
        ],
      }],
    } });
    const second = queryTrainingLogs(db, { ...filters, limit: 1, offset: 1, exercise: "barbell_bench_press" });
    expect(second.sessions[0]!.id).not.toEqual(found.sessions[0]!.id);
    expect(second.summary).toEqual(found.summary);
    expect(queryTrainingLogs(db, { exercise: "cUsToM eXeRcIsE" }).sessions.map(s => s.id)).toEqual(["unrelated"]);
    expect(queryTrainingLogs(db)).toMatchObject({ toDate: week2, fromDate: "2026-11-08", totalSessions: 3 });
    expect(queryTrainingLogs(db, { toDate: monday, days: 1 })).toMatchObject({ fromDate: monday, toDate: monday, totalSessions: 2 });
  });

  it("replays matching requests, rejects key collisions across actions, and stores only neutral receipts", () => {
    workout("w", 0, 60);
    const input = { ...log("original", { externalId: "ext", notes: "PRIVATE_NOTES", rawMeta: { a: "PRIVATE_META", b: 2 },
      exercises: [strengthSet("Bench Press")] }), idempotencyKey: "create" };
    const created = upsertTrainingSession(db, input, { now: 100 });
    expect(created).toMatchObject({ created: true, replayed: false, session: { id: "original", contentRevision: 1, canonicalSessionId: "w" } });
    const replay = upsertTrainingSession(db, { ...input, rawMeta: { b: 2, a: "PRIVATE_META" } }, { now: 150 });
    expect(replay).toMatchObject({ replayed: true, receipt: created.receipt, session: { contentRevision: 1, updatedAt: 100 } });
    expect(() => upsertTrainingSession(db, { ...input, title: "different" })).toThrow(conflict);
    expect(() => updateTrainingSession(db, "original", { idempotencyKey: "create", notes: null })).toThrow(conflict);
    expect(() => setManualWorkoutFusion(db, { sessionId: "original", workoutHkUuid: "w", action: "unlink", idempotencyKey: "create" })).toThrow(conflict);
    const updated = upsertTrainingSession(db, {
      ...input, id: "ignored-new-id", idempotencyKey: "revision", exercises: [strengthSet("深蹲")],
    }, { now: 200 });
    expect(updated).toMatchObject({ created: false, replayed: false,
      session: { id: "original", canonicalSessionId: "w", contentRevision: 2, createdAt: 100, updatedAt: 200,
        exercises: [{ rawName: "深蹲", sets: [{ reps: 5 }] }] } });
    expect(getTrainingSessionById(db, "ignored-new-id")).toBeNull();
    const patch = { timezone: "Asia/Shanghai", notes: "PRIVATE_NOTE_UPDATE", idempotencyKey: "patch" };
    const changed = updateTrainingSession(db, "original", patch, { now: 250 });
    expect(changed.session).toMatchObject({ contentRevision: 3, exercises: [{ rawName: "深蹲" }] });
    expect(updateTrainingSession(db, "original", patch, { now: 300 })).toMatchObject({ replayed: true, receipt: changed.receipt });
    expect(() => deleteTrainingSession(db, "original", { idempotencyKey: "patch" })).toThrow(conflict);
    const receipts = db.prepare("SELECT result_json, payload_hash FROM health_write_receipts ORDER BY created_at").all();
    expect(receipts).toHaveLength(3);
    for (const row of receipts) {
      const json = String(row.result_json);
      expect(Object.keys(JSON.parse(json)).sort()).toEqual(["action", "canonicalSessionId", "contentRevision", "ok", "sessionId", "updatedAt"]);
      expect(json).not.toMatch(/PRIVATE_|Bench Press|深蹲/);
      expect(String(row.payload_hash)).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it("retains old sets on patch omissions, validates merged bounds, and deletes children when explicitly cleared", () => {
    const before = upsertTrainingSession(db, log("s", { exercises: [strengthSet("Squat")] })).session;
    expect(() => updateTrainingSession(db, "s", { endMs: time(-1), notes: "invalid" })).toThrow(expect.objectContaining({ status: 400 }));
    expect(current("s")).toEqual(before);
    expect(() => updateTrainingSession(db, "absent", { title: null })).toThrow(expect.objectContaining({
      status: 404, body: expect.objectContaining({ error: "training_session_not_found" }),
    }));
    expect(updateTrainingSession(db, "s", { notes: "text" }).session.exercises).toEqual(before.exercises);
    expect(updateTrainingSession(db, "s", { exercises: [] }).session).toMatchObject({ exercises: [], totalHardSets: 0, totalVolumeKg: 0 });
    expect(db.prepare("SELECT COUNT(*) n FROM health_training_sets").get()?.n).toBe(0);
  });

  it("keeps a write receipt available when its session was subsequently erased", () => {
    const input = { ...log("gone"), idempotencyKey: "before-delete" };
    const { receipt } = upsertTrainingSession(db, input);
    deleteTrainingSession(db, "gone");
    expect(() => upsertTrainingSession(db, input)).toThrow(expect.objectContaining({ status: 404,
      body: { error: "training_session_not_found", replayed: true, receipt } }));
    expect(queryTrainingLogs(db).totalSessions).toBe(0);
  });

  it("does not replace another session's descendants when a supplied set ID collides mid-update", () => {
    const owner = upsertTrainingSession(db, log("a", { exercises: [{ rawName: "Squat", sets: [{ id: "owned", weightKg: 50, reps: 5 }] }] })).session;
    const edited = upsertTrainingSession(db, log("b", { exercises: [strengthSet("Bench Press")] })).session;
    expect(() => updateTrainingSession(db, "b", { exercises: [{ rawName: "OHP", sets: [{ id: "owned" }] }], idempotencyKey: "collision" })).toThrow();
    expect(current("a")).toEqual(owner);
    expect(current("b")).toEqual(edited);
    expect(db.prepare("SELECT COUNT(*) n FROM health_write_receipts").get()?.n).toBe(0);
  });

  it("rolls a failed write back to its savepoint and respects the caller's outer transaction", () => {
    workout("w", 0, 60);
    const original = upsertTrainingSession(db, log("s", { exercises: [strengthSet("Squat")] })).session;
    db.exec(`CREATE TEMP TRIGGER reject_test_receipt BEFORE INSERT ON health_write_receipts
      WHEN NEW.idempotency_key='failed' BEGIN SELECT RAISE(ABORT, 'synthetic receipt failure'); END`);
    db.exec("BEGIN IMMEDIATE");
    const patch = { title: "changed", startMs: time(200), endMs: time(240), exercises: [strengthSet("OHP")] };
    expect(() => updateTrainingSession(db, "s", { ...patch, idempotencyKey: "failed" })).toThrow();
    expect(db.isTransaction).toBe(true);
    expect(current("s")).toEqual(original);
    expect(db.prepare("SELECT COUNT(*) n FROM health_write_receipts").get()?.n).toBe(0);
    updateTrainingSession(db, "s", { ...patch, idempotencyKey: "successful" });
    expect(current("s")).toMatchObject({ contentRevision: 2, fusedWorkoutHkUuid: null, exercises: [{ rawName: "OHP" }] });
    db.exec("ROLLBACK");
    expect(current("s")).toEqual(original);
    expect(db.prepare("SELECT COUNT(*) n FROM health_write_receipts").get()?.n).toBe(0);
  });

  it("preserves sync cursors through partial updates and projects only safe public Xunji status", () => {
    expect(readTrainingSyncState(db, "xunji")).toBeNull();
    expect(toXunjiSyncStatus(null)).toMatchObject({ authStatus: "unconfigured", configured: false, enabled: false });
    const first = upsertTrainingSyncState(db, "xunji", { enabled: true, vaultRef: "health:xunji",
      boundOrigin: "https://example.invalid", lastSyncedDate: monday, lastSyncAt: 100, schemaDriftCount: 1,
      schemaDriftKeys: ["unknown_field"], config: { backfillDays: 30, privateOption: "INTERNAL_CONFIG_VALUE" } });
    expect(readTrainingSyncState(db, "xunji")).toEqual(first);
    const status = toXunjiSyncStatus(first, { maskedKeyHint: "****abcd", backfillInProgress: true, backfillProgressDays: 2, backfillTotalDays: 30 });
    expect(XunjiSyncStatusSchema.parse(status)).toMatchObject({ authStatus: "ok", source: "xunji", configured: true, enabled: true,
      lastSyncedDate: monday, lastSyncAt: 100, schemaDriftKeys: ["unknown_field"], maskedKeyHint: "****abcd",
      backfillInProgress: true, backfillProgressDays: 2, backfillTotalDays: 30 });
    expect(JSON.stringify(status)).not.toMatch(/health:xunji|INTERNAL_CONFIG_VALUE|privateOption|vaultRef/);
    const failure = upsertTrainingSyncState(db, "xunji", { consecutiveAuthFails: 3, lastError: "HTTP 401" });
    expect(toXunjiSyncStatus(failure)).toMatchObject({ authStatus: "reauth_required", lastSyncedDate: monday, consecutiveAuthFails: 3 });
    const secret = "xjllm_" + "a".repeat(24);
    db.prepare("UPDATE health_training_sync_state SET last_error=? WHERE source='xunji'").run("Bearer " + secret);
    const diagnostic = toXunjiSyncStatus(readTrainingSyncState(db, "xunji"), { maskedKeyHint: secret });
    expect(JSON.stringify(diagnostic)).not.toContain(secret);
    const labeled = upsertTrainingSyncState(db, "xunji", { lastError: "upstream returned apiKey=SYNTHETIC_CANARY_VALUE" });
    expect(toXunjiSyncStatus(labeled).lastError).not.toContain("SYNTHETIC_CANARY_VALUE");
  });
});
