import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_HEALTH_SCHEMA_V1, AppleHealthSchemaVersionError, initHealthSchemaV2, migrateHealthSchemaV1ToV2,
} from "../packages/hub/src/connectors/apple-health-schema.js";
import {
  buildSnapshotExtras, manifestEnvelopeResource, parseHealthClusterMeta, requiredSnapshotCapabilities, validateSnapshotForStaging,
} from "../packages/hub/src/cluster-sync-extras.js";
import { CLUSTER_HEALTH_PROFILE_V2_CAPABILITY, SUPPORTED_STANDBY_SYNC_CAPABILITIES } from "../packages/hub/src/cluster-sync-paths.js";
import { hasRequiredStartupSecrets } from "../packages/hub/src/connection-vault.js";
import { isSafeMemoryText } from "../packages/hub/src/hindsight.js";

const clearedAt = 1_796_000_000_000;
const wakeTime = Date.parse("2026-12-01T07:00:00Z");
const workoutId = "00000000-0000-4000-8000-000000000003";
const v1ClearState = { id: 1, clear_epoch: 4, applied_clear_epoch: 4, cleared_at: clearedAt };
const newTables = [
  "health_sleep_night_sources", "health_timeseries_samples", "health_timeseries_tombstones", "health_workout_hr_samples",
  "health_activity_summaries", "health_characteristics", "health_profile", "health_profile_revisions", "health_baselines",
  "health_training_sessions", "health_training_workout_links", "health_training_exercises", "health_training_sets",
  "health_training_sync_state", "health_write_receipts", "health_event_log",
];
const newColumns = {
  health_sources: ["device_model", "metric_coverage_json", "collector_version"],
  health_sleep_nights: ["primary_timezone", "avg_hr_bpm", "min_hr_bpm", "avg_resp_rate", "avg_spo2_pct", "wrist_temp_c"],
  health_workouts: [
    "avg_pace_sec_per_km", "avg_cadence_spm", "avg_power_w", "avg_stride_length_m", "avg_gct_ms",
    "avg_vertical_osc_cm", "elevation_gain_m", "metadata_json",
  ],
};

function seedV1(db: DatabaseSync) {
  const sleepId = "00000000-0000-4000-8000-000000000001";
  const bodyId = "00000000-0000-4000-8000-000000000004";
  db.exec(APPLE_HEALTH_SCHEMA_V1);
  db.exec(`
    UPDATE sync_meta SET clear_epoch=4, applied_clear_epoch=4, cleared_at=${clearedAt} WHERE id=1;
    INSERT INTO health_sources (source_device_id, device_name, source_kind, timezone, enabled_categories, last_synced_at) VALUES
      ('phone', 'Phone', 'ios', 'UTC', '["sleep","workouts","body"]', ${wakeTime}),
      ('watch', 'Watch', 'watch', 'UTC', '["activity","sleep","workouts"]', ${wakeTime}),
      ('import', 'Export', 'mac_import', 'UTC', '["sleep","body"]', ${wakeTime});
    INSERT INTO health_daily_metrics
      (local_date, metric, source_device_id, category, unit, sum_value, timezone, source_kind, priority_kind,
       source_origin, computed_at, updated_at)
      VALUES ('2026-12-01', 'steps', 'watch', 'activity', 'count', 6300, 'UTC', 'watch', 'watch',
              'healthkit', ${wakeTime}, ${wakeTime});
    INSERT INTO health_sleep_segments (hk_uuid, local_wake_date, start_ms, end_ms, stage, timezone, source_device_id, source_origin)
      VALUES ('${sleepId}', '2026-12-01', ${wakeTime - 7_200_000}, ${wakeTime}, 'asleep_core', 'UTC', 'watch', 'healthkit'),
             ('00000000-0000-4000-8000-000000000002', '2026-12-01', ${wakeTime - 10_800_000}, ${wakeTime - 7_200_000},
              'asleep_deep', 'UTC', 'import', 'apple-health-export');
    INSERT INTO health_sleep_nights VALUES
      ('2026-12-01', ${wakeTime - 10_800_000}, ${wakeTime}, 10800, 10800, 7200, 3600, 0, 0, 0, 100);
    INSERT INTO health_workouts
      (hk_uuid, local_date, activity_type, start_ms, end_ms, duration_sec, timezone, content_fingerprint, source_device_id, source_origin)
      VALUES ('${workoutId}', '2026-12-01', 'running', ${wakeTime + 3_600_000}, ${wakeTime + 5_400_000}, 1800, 'UTC',
              'run-fingerprint', 'watch', 'healthkit');
    INSERT INTO health_body_samples
      (hk_uuid, local_date, metric, value, unit, measured_at_ms, timezone, content_fingerprint, source_device_id, source_origin)
      VALUES ('${bodyId}', '2026-12-01', 'body_mass_kg', 68.7, 'kg', ${wakeTime}, 'UTC', 'mass-fingerprint', 'phone', 'healthkit');
    INSERT INTO health_sample_sources VALUES
      ('sleep', '${sleepId}', 'watch'), ('sleep', '${sleepId}', 'phone'),
      ('workouts', '${workoutId}', 'watch'), ('workouts', '${workoutId}', 'phone'),
      ('body', '${bodyId}', 'phone'), ('body', '${bodyId}', 'import');
  `);
}

function columnNames(db: DatabaseSync, table: string) {
  return db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(table).map(row => row.name);
}

describe("Apple Health SQLite v1 to v2", () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    seedV1(db);
  });
  afterEach(() => db.close());

  it("adds the v2 schema while preserving legacy samples and the applied clear", () => {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'");
    const v1Tables = new Set(tables.all().map(row => row.name));
    expect(migrateHealthSchemaV1ToV2(db)).toEqual({ migrated: true, fromVersion: 1, toVersion: 2 });
    expect(db.prepare("SELECT * FROM sync_meta").all()).toEqual([{ ...v1ClearState, schema_version: 2 }]);
    expect(tables.all().map(row => row.name).filter(name => !v1Tables.has(name)).sort()).toEqual([...newTables].sort());
    for (const [table, columns] of Object.entries(newColumns)) {
      expect(columnNames(db, table)).toEqual(expect.arrayContaining(columns));
    }
    const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type='index'").all().map(row => row.name);
    expect(indexes).toEqual(expect.arrayContaining([
      "idx_sleep_night_sources_dev", "idx_ts_metric_date", "idx_ts_date_prune", "idx_ts_hk_uuid", "idx_workout_hr_date",
      "idx_baselines_metric_date", "idx_training_source_ext", "idx_training_date", "idx_training_canonical",
      "idx_training_fused_workout", "idx_training_ex_session", "idx_training_ex_canonical", "idx_training_sets_ex", "idx_write_receipts_created",
    ]));
    expect(db.prepare("SELECT collector_version FROM health_sources WHERE source_device_id='watch'").get()).toEqual({ collector_version: 1 });
    expect(db.prepare("SELECT sum_value FROM health_daily_metrics").get()).toEqual({ sum_value: 6300 });
    expect(db.prepare("SELECT deep_sec FROM health_sleep_nights").get()).toEqual({ deep_sec: 3600 });
    expect(db.prepare("SELECT value FROM health_body_samples").get()).toEqual({ value: 68.7 });
    expect(db.prepare("SELECT duration_sec FROM health_workouts").get()).toEqual({ duration_sec: 1800 });
    expect(db.prepare("SELECT * FROM health_profile").all()).toEqual([{
      id: 1, subjective_json: "{}", objective_json: "{}", subjective_version: 0, objective_version: 0, updated_at: 0, updated_by: "system",
    }]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("retains all real sleep owners after hot pruning and includes daily, workout, body and ring sources", () => {
    migrateHealthSchemaV1ToV2(db);
    const owners = db.prepare("SELECT * FROM health_sleep_night_sources ORDER BY source_device_id").all();
    expect(owners).toEqual(["import", "phone", "watch"].map(source_device_id => ({ local_wake_date: "2026-12-01", source_device_id })));
    db.exec(`DELETE FROM health_sleep_segments;
      DELETE FROM health_sample_sources WHERE domain='sleep';
      INSERT INTO health_activity_summaries (source_device_id, local_date, computed_at) VALUES ('watch', '2026-12-02', ${wakeTime + 86_400_000});`);
    const dates = db.prepare("SELECT local_date, category, source_device_id FROM health_dates ORDER BY 1, 2, 3").all();
    expect(dates.map(row => [row.local_date, row.category, row.source_device_id])).toEqual([
      ["2026-12-01", "activity", "watch"], ["2026-12-01", "body", "import"], ["2026-12-01", "body", "phone"],
      ["2026-12-01", "sleep", "import"], ["2026-12-01", "sleep", "phone"], ["2026-12-01", "sleep", "watch"],
      ["2026-12-01", "workouts", "phone"], ["2026-12-01", "workouts", "watch"], ["2026-12-02", "activity", "watch"],
    ]);
  });

  it("cascades curve, link, exercise and set deletion on their respective parents", () => {
    migrateHealthSchemaV1ToV2(db);
    db.exec(`
      INSERT INTO health_workout_hr_samples (workout_hk_uuid, local_date, offset_sec, hr_bpm)
        VALUES ('${workoutId}', '2026-12-01', 30, 129);
      INSERT INTO health_training_sessions (id, canonical_session_id, source, local_date, timezone, fused_workout_hk_uuid, created_at, updated_at)
        VALUES ('session', 'session', 'csv_import', '2026-12-01', 'UTC', '${workoutId}', ${wakeTime}, ${wakeTime});
      INSERT INTO health_training_workout_links (session_id, workout_hk_uuid, iou_score, fusion_method, created_at)
        VALUES ('session', '${workoutId}', 1, 'exact_overlap', ${wakeTime});
      INSERT INTO health_training_exercises (id, session_id, order_index, raw_name) VALUES ('exercise', 'session', 0, 'Squat');
      INSERT INTO health_training_sets (id, exercise_id, set_index, reps, weight_kg) VALUES ('set', 'exercise', 0, 8, 60);
      SAVEPOINT before_workout_delete;
      DELETE FROM health_workouts WHERE hk_uuid='${workoutId}';
    `);
    expect(db.prepare("SELECT * FROM health_workout_hr_samples").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM health_training_workout_links").all()).toEqual([]);
    expect(db.prepare("SELECT fused_workout_hk_uuid FROM health_training_sessions").all()).toEqual([{ fused_workout_hk_uuid: null }]);
    db.exec("ROLLBACK TO before_workout_delete; RELEASE before_workout_delete; DELETE FROM health_training_sessions WHERE id='session';");
    expect(db.prepare("SELECT * FROM health_training_workout_links").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM health_training_exercises").all()).toEqual([]);
    expect(db.prepare("SELECT * FROM health_training_sets").all()).toEqual([]);
    expect(db.prepare("SELECT hr_bpm FROM health_workout_hr_samples").all()).toEqual([{ hr_bpm: 129 }]);
  });

  it("fills missing columns on a partially altered v1 and performs no writes when retried on v2", () => {
    db.exec(`ALTER TABLE health_sources ADD COLUMN device_model TEXT;
      ALTER TABLE health_sleep_nights ADD COLUMN primary_timezone TEXT;
      ALTER TABLE health_workouts ADD COLUMN avg_power_w REAL;
      UPDATE health_workouts SET avg_power_w=180;`);
    expect(migrateHealthSchemaV1ToV2(db)).toEqual({ migrated: true, fromVersion: 1, toVersion: 2 });
    for (const [table, columns] of Object.entries(newColumns)) {
      expect(columnNames(db, table)).toEqual(expect.arrayContaining(columns));
    }
    db.exec("UPDATE health_profile SET subjective_version=1, updated_by='owner_ios';");
    const changes = db.prepare("SELECT total_changes() AS n");
    const before = changes.get();
    expect(migrateHealthSchemaV1ToV2(db)).toEqual({ migrated: false, fromVersion: 2, toVersion: 2 });
    expect(changes.get()).toEqual(before);
    expect(db.prepare("SELECT avg_power_w FROM health_workouts").get()).toEqual({ avg_power_w: 180 });
    expect(db.prepare("SELECT subjective_version, updated_by FROM health_profile").get()).toEqual({ subjective_version: 1, updated_by: "owner_ios" });
  });

  it("rolls back schema changes and backfill together when the foreign-key audit fails, allowing repair and retry", () => {
    db.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE legacy_link(workout TEXT REFERENCES health_workouts(hk_uuid));
      INSERT INTO legacy_link VALUES ('missing-workout');`);
    const schema = db.prepare("SELECT * FROM sqlite_schema ORDER BY type, name");
    const originalSchema = schema.all();
    expect(() => migrateHealthSchemaV1ToV2(db)).toThrow();
    expect(schema.all()).toEqual(originalSchema);
    expect(db.prepare("SELECT * FROM sync_meta").get()).toEqual({ ...v1ClearState, schema_version: 1 });
    db.exec("DELETE FROM legacy_link");
    expect(migrateHealthSchemaV1ToV2(db)).toEqual({ migrated: true, fromVersion: 1, toVersion: 2 });
  });

  it("refuses a future database or missing version row before changing its schema", () => {
    db.exec("UPDATE sync_meta SET schema_version=3");
    const migrate = () => migrateHealthSchemaV1ToV2(db);
    expect(migrate).toThrow(AppleHealthSchemaVersionError);
    expect(migrate).toThrow(expect.objectContaining({ foundVersion: 3, maxSupportedVersion: 2 }));
    expect(db.prepare("SELECT * FROM sync_meta").get()).toEqual({ ...v1ClearState, schema_version: 3 });
    db.exec("DELETE FROM sync_meta");
    expect(migrate).toThrow(AppleHealthSchemaVersionError);
    expect(columnNames(db, "health_sources")).not.toContain("device_model");
  });
});

it("initializes an empty health database directly to v2", () => {
  const db = new DatabaseSync(":memory:");
  try {
    initHealthSchemaV2(db);
    expect(db.prepare("SELECT * FROM sync_meta").get()).toEqual({ id: 1, clear_epoch: 0, applied_clear_epoch: 0, cleared_at: 0, schema_version: 2 });
    expect(db.prepare("SELECT id FROM health_profile").all()).toEqual([{ id: 1 }]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  } finally {
    db.close();
  }
});

describe("health snapshot capabilities", () => {
  const healthMeta = { clearTargetEpoch: 4, appliedClearEpoch: 4, clearedAt, sha256: "a".repeat(64) };

  it("advertises v2 and accepts exactly the two supported health schema versions", () => {
    expect(CLUSTER_HEALTH_PROFILE_V2_CAPABILITY).toBe("health-profile-v2");
    expect(SUPPORTED_STANDBY_SYNC_CAPABILITIES.has("health-profile-v2")).toBe(true);
    for (const schemaVersion of [1, 2]) {
      const meta = { ...healthMeta, schemaVersion };
      expect(parseHealthClusterMeta(meta)).toEqual(meta);
    }
    for (const schemaVersion of [0, 3]) {
      expect(() => parseHealthClusterMeta({ ...healthMeta, schemaVersion })).toThrow();
    }
    expect(requiredSnapshotCapabilities({ sqlite: [], files: [{ path: "apns-config.json" }], healthMeta: { schemaVersion: 2 } }))
      .toEqual(["apns-health-v1"]);
  });

  it.each([1, 2])("derives requirements from the online v%i backup and keeps the legacy envelope", async version => {
    const dir = mkdtempSync(path.join(tmpdir(), "kulo-health-snapshot-"));
    const live = new DatabaseSync(":memory:");
    try {
      seedV1(live);
      if (version === 2) migrateHealthSchemaV1ToV2(live);
      const snapshotFile = path.join(dir, "health.sqlite");
      await backup(live, snapshotFile);
      const sha256 = createHash("sha256").update(readFileSync(snapshotFile)).digest("hex");
      const inventory = { sqlite: [{ name: "health.sqlite" as const, sha256 }], files: [] };
      const extras = buildSnapshotExtras(dir, inventory.sqlite, inventory.files);
      const expected = version === 2 ? ["apns-health-v1", "health-profile-v2"] : ["apns-health-v1"];
      expect(extras).toEqual({
        requiredCapabilities: expected, requiredDbs: ["health.sqlite"], healthMeta: { ...healthMeta, sha256, schemaVersion: version },
      });
      expect(manifestEnvelopeResource(inventory)).toBe("manifest:apns-health-v1");
      const manifest = { ...inventory, ...extras, requiredCapabilities: [] };
      expect(() => validateSnapshotForStaging(manifest)).not.toThrow();
      const v1Standby = new Set(["apns-health-v1"]);
      if (version === 2) {
        expect(() => validateSnapshotForStaging(manifest, v1Standby)).toThrow(/health-profile-v2/);
      } else {
        expect(() => validateSnapshotForStaging(manifest, v1Standby)).not.toThrow();
      }
      expect(requiredSnapshotCapabilities({ ...manifest, sqlite: [...inventory.sqlite, { name: "memory.sqlite", sha256 }] }))
        .toEqual(["builtin-memory-v1", ...expected]);
      const laterGeneration = { ...healthMeta, clearTargetEpoch: 5, appliedClearEpoch: 5, schemaVersion: version };
      expect(() => buildSnapshotExtras(dir, inventory.sqlite, [], () => laterGeneration)).toThrow(/清除状态/);
    } finally {
      live.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("health connector secrets", () => {
  it("rejects a Xunji key in Hindsight text and accepts ordinary text", () => {
    expect(isSafeMemoryText("training source uses xjllm_test-Key_01.")).toBe(false);
    expect(isSafeMemoryText("The training source is connected.")).toBe(true);
  });

  it("defers health and APNs without unlocking a vault that contains only those refs", async () => {
    const refs = vi.fn(async () => { throw new Error("vault is locked"); });
    await expect(hasRequiredStartupSecrets({ storedRefs: async () => ["health:xunji", "health:other", "apns:auth-key"], refs })).resolves.toBe(false);
    expect(refs).not.toHaveBeenCalled();
    await expect(hasRequiredStartupSecrets({ refs: async () => ["apns:auth-key", "health:xunji", "connection:ssh"] })).resolves.toBe(true);
    await expect(hasRequiredStartupSecrets({ storedRefs: async () => ["healthcare:other", "apns:other"] })).resolves.toBe(true);
  });
});
