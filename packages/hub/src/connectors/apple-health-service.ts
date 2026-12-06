import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  APPLE_HEALTH_BASELINE_METRICS, AppleHealthActivateResponseSchema, AppleHealthExtConfigSchema,
  AppleHealthExtConfigUpdateSchema, AppleHealthOwnerConfigSchema, AppleHealthOwnerConfigUpdateSchema,
  TrainingCategorySchema, TrainingEquipmentSchema, TrainingFileImportResponseSchema, TrainingLateralitySchema,
  TrainingMuscleGroupSchema, XunjiConfigInputSchema,
  type AppleHealthActivateRequest, type AppleHealthActivateResponse, type AppleHealthAllCategory,
  type AppleHealthBaselineMetric, type AppleHealthBaselines, type AppleHealthExtConfig, type AppleHealthExtConfigUpdate,
  type AppleHealthOwnerConfig, type AppleHealthOwnerConfigUpdate, type AppleHealthOwnerStatus,
  type AppleHealthProfile, type AppleHealthProfileActor, type AppleHealthProfilePatchRequest,
  type AppleHealthProfileRollbackRequest, type AppleHealthSourceSyncStateV2, type AppleHealthSyncBatch,
  type AppleHealthSyncBatchResponse, type AppleHealthSyncBatchResponseV2, type AppleHealthSyncBatchV2,
  type HealthTrainingLogCreate, type HealthTrainingLogsQuery, type HealthTrainingLogUpdate,
  type HealthTrainingSessionInput, type HealthWorkoutFusionRequest, type TrainingExtractJobStatus,
  type TrainingExtractRequest, type TrainingFileImportResponse, type XunjiConfigInput,
} from "@kulo/protocol";
import { defaultAppleHealthConfig, defaultAppleHealthExtConfig } from "../assistant-state.js";
import { SerialQueue } from "../core/json-store.js";
import {
  assessHealthRecovery, BASELINE_CATEGORY, buildDailyHealthDigest, queryHealthBaselines,
  recomputeBaselinesForDates, type DailyHealthDigest,
} from "./apple-health-baselines.js";
import { AppleHealthImportManager, type AppleHealthImportLimits } from "./apple-health-import.js";
import {
  readHealthProfile, refreshObjectiveProfile, rollbackSubjectiveProfile, updateSubjectiveProfile,
  type AppleHealthProfileReadOptions,
} from "./apple-health-profile.js";
import { hashCanonicalPayload, initHealthSchemaV2 } from "./apple-health-schema.js";
import {
  APPLE_HEALTH_EXPORT_SOURCE_ID, AppleHealthSchemaVersionError, AppleHealthStore, AppleHealthStoreError,
  type AppleHealthCommitSummary, type AppleHealthQueryAction, type AppleHealthQueryOptions,
} from "./apple-health-store.js";
import type { CommittedHealthWatchEvent } from "./health-watch-bridge.js";
import { classifyWorkoutActivityCategory, isActivityCompatibleForFusion } from "./health-activity-taxonomy.js";
import { parseTrainingImportFile, type ParseTrainingImportFileInput } from "./health-csv-import.js";
import { HealthTrainingExtractError, type HealthTrainingExtractManager, type StartExtractJobContext } from "./health-training-extract.js";
import {
  deleteTrainingSession, getTrainingSessionById, getTrainingSessionsForWorkout, queryTrainingLogs, readTrainingSyncState,
  toXunjiSyncStatus, updateTrainingSession, upsertTrainingSession, upsertTrainingSyncState, type TrainingSyncStatePatch,
} from "./health-training-store.js";
import { fuseTrainingSessionWithWorkouts, fuseWorkoutWithTrainingSessions, setManualWorkoutFusion } from "./health-workout-fusion.js";
import { XunjiConnectorError, type XunjiConnector, type XunjiParsedSession } from "./xunji-connector.js";

export const HEALTH_FAILOVER_PAUSE_FILE = "health.sqlite.failover-paused";
const ACTIVATION_INTENT = "source_activate_pending";

export interface AppleHealthServiceOptions {
  stateDir: string; identityDir: string; getIdentityDir?: () => string; canWrite: () => boolean;
  saveConfig: (config: AppleHealthOwnerConfig) => Promise<void>;
  saveExtConfig?: (ext: AppleHealthExtConfig) => Promise<void>;
  saveConfigs?: (config: AppleHealthOwnerConfig, ext: AppleHealthExtConfig) => Promise<void>;
  now?: () => number; importLimits?: Partial<AppleHealthImportLimits>; xunjiAlignTimeoutMs?: number;
}

type OwnerStatus = AppleHealthOwnerStatus & { ext: AppleHealthExtConfig; degraded?: boolean; degradedReason?: string; syncing?: boolean };
type ProfileWriteOptions = { actor?: AppleHealthProfileActor; expectedClearEpoch?: number };
type TrainingWriteOptions = ProfileWriteOptions & { idempotencyKey?: string; isBackfill?: boolean; suppressProactiveEvents?: boolean };
type TrainingOwner = { actor: "owner_web" | "owner_ios" };
type TrainingCommit = { kind: "training"; clearEpoch: number; isBackfill: boolean; suppressProactiveEvents: boolean };
type CommitListener = (events: readonly CommittedHealthWatchEvent[], summary: AppleHealthCommitSummary | TrainingCommit) => void | Promise<void>;
type Nonce = { sourceDeviceId: string; consentRevision: number; clearEpoch: number; expiresAt: number };

function refreshTrainingAndHealthStats(db: DatabaseSync, dates: string[], now: number) {
  const obs = "SELECT local_date FROM health_dates UNION SELECT local_date FROM health_timeseries_samples UNION SELECT local_date FROM health_training_sessions";
  const last = db.prepare(`SELECT MAX(local_date) AS d FROM (${obs})`).get()?.d;
  const latest = last == null ? undefined : String(last);
  if (dates.length) {
    const targets = db.prepare(`WITH changed(day) AS (SELECT DISTINCT value FROM json_each(?)),
      calendar AS (SELECT local_date AS day, NULL AS edit FROM (${obs} UNION SELECT local_date FROM health_baselines) UNION ALL SELECT day,day FROM changed),
      windows AS (SELECT day,MAX(edit) OVER (ORDER BY day) AS latest_edit FROM calendar)
      SELECT DISTINCT day FROM windows WHERE julianday(day)-julianday(latest_edit) BETWEEN 0 AND 90`).all(JSON.stringify(dates));
    recomputeBaselinesForDates(db, targets.map((r) => String(r.day)), now);
  }
  refreshObjectiveProfile(db, now, { asOfDate: latest });
  return latest;
}

export function hasDeliveredCanonicalSessionWake(db: DatabaseSync, clearEpoch: number, ...ids: string[]) {
  const encoded = new Set(ids.map(encodeURIComponent));
  for (const row of db.prepare(
    "SELECT event_key FROM health_event_log WHERE clear_epoch=? AND event_type IN ('workout_synced','training_synced')",
  ).iterate(clearEpoch)) {
    if (encoded.has(String(row.event_key).split(":")[3] ?? "")) return true;
  }
  return false;
}

function appendWorkoutWake(db: DatabaseSync, events: CommittedHealthWatchEvent[], clearEpoch: number,
  canonicalSessionId: string, localDate: string, category: string, workoutIds: string[]) {
  if (events.some((e) => e.type === "workout_synced" && e.canonicalSessionId === canonicalSessionId)) return;
  if (hasDeliveredCanonicalSessionWake(db, clearEpoch, canonicalSessionId, ...workoutIds)) return;
  events.push({ type: "workout_synced", canonicalSessionId, localDate, category, clearEpoch, isBackfill: false, revision: 1 });
}

function refreshDerived(db: DatabaseSync, summary: AppleHealthCommitSummary, now: number, metrics: AppleHealthBaselineMetric[]) {
  const dates = JSON.stringify(summary.workoutDates), each = "(SELECT value FROM json_each(?))";
  if (summary.newWorkoutUuids.length || summary.workoutDates.length) {
    const workouts = db.prepare(
      `SELECT hk_uuid FROM health_workouts WHERE hk_uuid IN ${each} OR local_date IN ${each}`,
    ).all(JSON.stringify(summary.newWorkoutUuids), dates);
    const reconciled = new Set<string>();
    for (const { hk_uuid } of workouts) {
      for (const m of fuseWorkoutWithTrainingSessions(db, String(hk_uuid), now).results) reconciled.add(m.sessionId);
    }
    const sessions = db.prepare(`SELECT id FROM health_training_sessions WHERE local_date IN ${each}
      OR (fused_workout_hk_uuid IS NULL AND fusion_method IS NOT NULL AND fusion_method!='mirror_dedup')`).all(dates);
    for (const { id } of sessions) if (!reconciled.has(String(id))) fuseTrainingSessionWithWorkouts(db, String(id), now);
  }
  const latest = refreshTrainingAndHealthStats(db, summary.affectedDates, now);
  const events: CommittedHealthWatchEvent[] = [];
  if (summary.suppressProactiveEvents || summary.isBackfill) return events;
  const base = { clearEpoch: summary.clearEpoch, isBackfill: false };
  const sleep = db.prepare("SELECT 1 FROM health_sleep_nights WHERE local_wake_date=? AND total_asleep_sec>0");
  for (const localDate of summary.affectedSleepDates) if (sleep.get(localDate)) events.push({ ...base, type: "sleep_synced", localDate });
  const workout = db.prepare("SELECT local_date,activity_type FROM health_workouts WHERE hk_uuid=?");
  const linked = db.prepare(`SELECT s.canonical_session_id FROM health_training_sessions s WHERE COALESCE(s.fusion_method,'')!='mirror_dedup'
    AND (s.fused_workout_hk_uuid=? OR EXISTS (SELECT 1 FROM health_training_workout_links l WHERE l.session_id=s.id AND l.workout_hk_uuid=?))
    ORDER BY (s.fused_workout_hk_uuid=?) DESC,s.id LIMIT 1`);
  for (const uuid of summary.newWorkoutUuids) {
    const r = workout.get(uuid);
    if (r) {
      const canonical = String(linked.get(uuid, uuid, uuid)?.canonical_session_id ?? uuid);
      appendWorkoutWake(db, events, summary.clearEpoch, canonical, String(r.local_date), String(r.activity_type), [uuid]);
    }
  }
  if (latest) {
    const rec = assessHealthRecovery(db, latest, metrics);
    if (!rec.tzGraceActive && rec.anomalies.length) {
      events.push({ ...base, type: "baseline_anomaly", localDate: latest, anomalyMetrics: rec.anomalies.map((a) => a.metric), tzGraceActive: false });
    }
  }
  return events;
}

function xunjiTrainingLog(s: XunjiParsedSession): HealthTrainingLogCreate {
  const cls = classifyWorkoutActivityCategory(s.category);
  return {
    ...s, category: TrainingCategorySchema.safeParse(s.category).data ?? (cls === "other" ? "strength" : cls), autoFuse: true,
    exercises: s.exercises.map((e) => ({
      ...e, muscleGroup: TrainingMuscleGroupSchema.safeParse(e.muscleGroup).data,
      equipment: TrainingEquipmentSchema.safeParse(e.equipment).data, laterality: TrainingLateralitySchema.safeParse(e.laterality).data,
    })),
  };
}

const previousTrainingDates = (db: DatabaseSync, inp: Partial<Pick<HealthTrainingLogCreate, "source" | "id" | "externalId">>) =>
  db.prepare("SELECT local_date FROM health_training_sessions WHERE (source=? AND external_id=?) OR (? IS NULL AND id=?)")
    .all(inp.source ?? null, inp.externalId ?? null, inp.externalId ?? null, inp.id ?? null).map((r) => String(r.local_date));

function saveAgentLinkCount(db: DatabaseSync, write: { replayed: boolean; receipt: object }, opts: TrainingWriteOptions, count: number) {
  if (opts.actor !== "agent" || !opts.idempotencyKey || write.replayed) return;
  Object.assign(write.receipt, { linkedWorkoutCount: count });
  db.prepare("UPDATE health_write_receipts SET result_json=? WHERE idempotency_key=?").run(JSON.stringify(write.receipt), opts.idempotencyKey);
}

export class AppleHealthService {
  readonly store: AppleHealthStore;
  readonly #imports: AppleHealthImportManager;
  readonly #options: AppleHealthServiceOptions;
  readonly #now: () => number;
  readonly #configQueue = new SerialQueue();
  readonly #activationNonces = new Map<string, Nonce>();
  readonly #commitListeners = new Set<CommitListener>();
  readonly #pendingPostCommit = new Set<Promise<void>>();
  readonly #operation = new AsyncLocalStorage<{ summary?: AppleHealthCommitSummary }>();
  readonly #watchAlignment = new AsyncLocalStorage<boolean>();
  #trainingExtractor?: HealthTrainingExtractManager;
  #canSendExtractToModel?: StartExtractJobContext["canSendToModel"];
  #extractLifetime = { clearing: false };
  #xunji?: XunjiConnector;
  #retiringXunji: Promise<void> = Promise.resolve();
  #backfillProgressDays = 0;
  #config = defaultAppleHealthConfig();
  #extConfig = defaultAppleHealthExtConfig();
  #timer?: ReturnType<typeof setInterval>;
  #erasure?: Promise<void>;
  #degradedReason: string | undefined = "health_starting";
  #legacyImportPolicy = false;
  #activeIngests = 0;
  #closed = false;

  constructor(options: AppleHealthServiceOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.store = new AppleHealthStore(options.stateDir);
    this.store.setOnCommit((summary) => {
      if (summary.kind === "clear") { this.#activationNonces.clear(); this.#trainingExtractor?.onClearAll(summary.clearEpoch); }
      const op = this.#operation.getStore();
      if (op) op.summary = summary;
      else this.#trackPostCommit(Promise.resolve().then(() => this.#postCommit(summary)));
    });
    this.#imports = new AppleHealthImportManager({
      stateDir: options.stateDir, identityDir: options.identityDir, getIdentityDir: options.getIdentityDir, limits: options.importLimits,
      getClearState: () => this.getClearState(),
      publish: (file, epoch, signal) => this.#withCommit(() => this.store.publishImport(file, epoch, () => this.#ingestPolicy(true), signal)),
    });
  }

  async start(persistedConfig?: AppleHealthOwnerConfig, persistedExtConfig?: AppleHealthExtConfig): Promise<void> {
    try {
      const cfg = AppleHealthOwnerConfigSchema.safeParse(persistedConfig === undefined ? defaultAppleHealthConfig() : persistedConfig);
      const ext = AppleHealthExtConfigSchema.safeParse(persistedExtConfig === undefined ? {} : persistedExtConfig);
      this.#config = cfg.success ? cfg.data : defaultAppleHealthConfig();
      this.#extConfig = ext.success ? ext.data : defaultAppleHealthExtConfig();
      if (lstatSync(path.join(this.#options.stateDir, HEALTH_FAILOVER_PAUSE_FILE), { throwIfNoEntry: false })) {
        return this.#degrade("failover_health_clear_floor_unverified");
      }
      await this.#imports.start();
      if (!cfg.success || !ext.success) return this.#degrade("invalid_health_configuration");
      this.#legacyImportPolicy = !this.#options.saveConfigs && !this.#options.saveExtConfig && persistedExtConfig === undefined;
      await this.#recoverActivation(persistedExtConfig !== undefined);
      const hasSources = this.store.withReadDb((db) => Boolean(db?.prepare("SELECT 1 FROM health_sources LIMIT 1").get()));
      if (persistedExtConfig === undefined) {
        const { enabled, aiAccessEnabled } = this.#config;
        this.#extConfig.sourceState = enabled ? "receiving" : hasSources ? "owner_paused" : "never_configured";
        this.#extConfig.aiAccessSetBy = aiAccessEnabled || enabled || hasSources ? "owner" : "unset";
        if (this.#extConfig.aiAccessSetBy === "owner" && this.#options.canWrite()) {
          if (this.#options.saveExtConfig) await this.#options.saveExtConfig(this.#extConfig);
          else if (this.#options.saveConfigs) await this.#options.saveConfigs(this.#config, this.#extConfig);
        }
      }
      if (this.#options.canWrite()) { await this.store.migrateIfNeeded(); await this.#maintain(); }
      this.#degradedReason = undefined;
      await this.#xunji?.start();
      this.#timer = setInterval(() => {
        if (!this.#closed && !this.#erasure && !this.isDegraded() && this.#options.canWrite()) {
          void this.#maintain().catch(() => console.warn("[AppleHealth] Retention maintenance failed"));
        }
      }, 86_400_000).unref();
    } catch (err) { this.#degrade(err instanceof AppleHealthSchemaVersionError ? err.message : "health_startup_failed"); }
  }

  async #maintain() {
    await this.store.prune(this.#config.retentionDays, this.#extConfig.hotTimeseriesDays);
    if (this.store.hasPendingPhysicalCleanup()) await this.store.runPendingPhysicalCleanup();
  }
  #degrade(reason: string) { this.#degradedReason = reason; this.#activationNonces.clear(); console.warn("[AppleHealth] Health subsystem degraded:", reason); }
  isDegraded() { return this.#degradedReason !== undefined; }
  getDegradedReason() { return this.#degradedReason; }
  assertHealthy(): void {
    if (this.isDegraded()) {
      throw new AppleHealthStoreError(503, {
        error: "health_subsystem_degraded",
        message: this.#degradedReason ?? "Health subsystem is degraded.",
      });
    }
  }
  setOnWrite(hook: (() => void) | undefined) { this.store.setOnWrite(hook); }
  getClusterMeta() { this.assertHealthy(); return this.store.getClusterMeta(); }
  async backupTo(destPath: string) { this.assertHealthy(); return this.store.backupTo(destPath); }
  getClearState() { this.assertHealthy(); return this.store.getClearState(); }
  getConfig(): AppleHealthOwnerConfig { return structuredClone(this.#config); }
  getExtConfig(): AppleHealthExtConfig { return structuredClone(this.#extConfig); }
  getEffectiveAllowedCategories(): AppleHealthAllCategory[] { return [...new Set([...this.#config.allowedCategories, ...this.#extConfig.extAllowedCategories])]; }

  #currentEpoch(expected?: number) {
    const state = this.getClearState();
    if (expected !== undefined && expected !== state.clearEpoch) {
      throw new AppleHealthStoreError(409, {
        error: "clear_epoch_mismatch", currentClearEpoch: state.clearEpoch, clearedAt: state.clearedAt,
        message: "Health data was cleared. Refresh sync state.",
      });
    }
    return state;
  }

  getStatus(): OwnerStatus {
    if (!this.isDegraded()) {
      try {
        const status = this.store.getStatus(this.getConfig()), importJob = this.#imports.latest();
        if (status.lastSyncedAt === 0) delete status.lastSyncedAt;
        for (const s of status.sources) if (s.lastSyncedAt === 0) delete s.lastSyncedAt;
        const syncing = this.#activeIngests > 0 || importJob?.status === "queued" || importJob?.status === "running";
        return { ...status, ext: this.getExtConfig(), ...(importJob && { importJob }), ...(syncing && { syncing: true }) };
      } catch (err) { this.#degrade(err instanceof AppleHealthSchemaVersionError ? err.message : "health_status_unavailable"); }
    }
    return {
      config: this.getConfig(), ext: this.getExtConfig(), clearEpoch: 0, clearedAt: 0,
      totalDays: 0, totalWorkouts: 0, totalSleepNights: 0, sources: [], degraded: true, degradedReason: this.#degradedReason,
    };
  }

  getCoverage() { this.assertHealthy(); return this.store.getCoverage(this.getEffectiveAllowedCategories()); }
  getMetricCoverage(opts: Pick<AppleHealthQueryOptions, "sourceDeviceId" | "date"> = {}) {
    const res = this.query("metric_coverage", opts);
    if (!("metrics" in res)) throw new Error("Invalid metric coverage result.");
    const items = res.metrics.map(({ observed30dDays: _d, observed30dCount: _c, ...item }) => item);
    const updatedAt = res.sources.reduce<number | undefined>((last, s) => Math.max(last ?? 0, s.lastSyncedAt) || undefined, undefined);
    return { items, ...(updatedAt !== undefined && { updatedAt }), ...(opts.sourceDeviceId !== undefined && { sourceDeviceId: opts.sourceDeviceId }) };
  }

  getSyncState(sourceDeviceId: string) {
    this.assertHealthy();
    const state = this.store.getSyncState(sourceDeviceId, this.getConfig());
    if (state.lastSyncedAt === 0) delete state.lastSyncedAt;
    return state;
  }

  getSyncStateV2(sourceDeviceId: string): AppleHealthSourceSyncStateV2 {
    const { sourceState, aiAccessSetBy, consentRevision, hotTimeseriesDays, extAllowedCategories } = this.#extConfig;
    const base = {
      ...this.getSyncState(sourceDeviceId), protocolVersion: 2 as const,
      sourceState, aiAccessSetBy, consentRevision, hotTimeseriesDays, extAllowedCategories: [...extAllowedCategories],
    };
    if (sourceState === "owner_paused") return base;
    const now = this.#now(), expiresAt = now + 120_000;
    for (const [k, e] of this.#activationNonces) if (e.expiresAt < now) this.#activationNonces.delete(k);
    if (this.#activationNonces.size >= 128) this.#activationNonces.delete(this.#activationNonces.keys().next().value!);
    const activationNonce = randomBytes(24).toString("base64url");
    this.#activationNonces.set(activationNonce, { sourceDeviceId, consentRevision, clearEpoch: base.clearEpoch, expiresAt });
    return { ...base, activationNonce, activationNonceExpiresAt: expiresAt };
  }

  async #persist(config: AppleHealthOwnerConfig, ext: AppleHealthExtConfig) {
    if (this.#options.saveConfigs) return this.#options.saveConfigs(config, ext);
    await this.#options.saveConfig(config);
    try { await this.#options.saveExtConfig?.(ext); }
    catch (err) {
      try { await this.#options.saveConfig(this.#config); await this.#options.saveExtConfig?.(this.#extConfig); }
      catch { this.#degrade("health_consent_persistence_failed"); }
      throw err;
    }
  }

  async #recoverActivation(hasPersistedExt: boolean) {
    const intents = this.store.withReadDb((db, v) =>
      v < 2 ? [] : db!.prepare("SELECT idempotency_key,result_json FROM health_write_receipts WHERE action=?").all(ACTIVATION_INTENT),
    );
    for (const intent of intents) {
      if (!this.#options.canWrite()) throw new Error("Health activation recovery requires the primary writer.");
      const saved = JSON.parse(String(intent.result_json));
      const config = AppleHealthOwnerConfigSchema.parse(saved.config), ext = AppleHealthExtConfigSchema.parse(saved.ext);
      const pending = this.#extConfig.consentRevision === ext.consentRevision + 1
        && this.#extConfig.activatedAt === saved.activatedAt && this.#extConfig.activatedByDeviceId === saved.sourceDeviceId;
      if (pending || (!hasPersistedExt && this.#config.enabled && !config.enabled)) {
        await this.#persist(config, ext); this.#config = config; this.#extConfig = ext;
      }
      await this.#removeActivationIntent(String(intent.idempotency_key));
    }
  }
  #removeActivationIntent(key: string) {
    return this.store.withWriteTransaction((db) => db.prepare("DELETE FROM health_write_receipts WHERE idempotency_key=? AND action=?").run(key, ACTIVATION_INTENT));
  }

  async #applyOwnerConfig(config: AppleHealthOwnerConfig, ext: AppleHealthExtConfig) {
    const prev = this.#config;
    if (prev.enabled !== config.enabled || prev.aiAccessEnabled !== config.aiAccessEnabled
      || this.#extConfig.sourceState !== ext.sourceState || this.#extConfig.aiAccessSetBy !== ext.aiAccessSetBy) ext.consentRevision++;
    await this.#persist(config, ext);
    if (ext.consentRevision !== this.#extConfig.consentRevision) this.#activationNonces.clear();
    this.#config = config; this.#extConfig = ext;
    if (prev.retentionDays !== config.retentionDays && !this.isDegraded()) await this.store.prune(config.retentionDays, ext.hotTimeseriesDays);
  }

  updateConfig(update: AppleHealthOwnerConfigUpdate) {
    const patch = AppleHealthOwnerConfigUpdateSchema.parse(update);
    return this.#configQueue.run(async () => {
      this.#assertWritable();
      const ext = this.getExtConfig(), cfg = { ...this.#config, ...patch };
      cfg.allowedCategories = [...new Set(cfg.allowedCategories)];
      if (patch.enabled !== undefined) ext.sourceState = patch.enabled ? "receiving" : "owner_paused";
      if (patch.aiAccessEnabled !== undefined) ext.aiAccessSetBy = "owner";
      await this.#applyOwnerConfig(cfg, ext);
      return this.getConfig();
    });
  }

  updateExtConfig(update: AppleHealthExtConfigUpdate) {
    const patch = AppleHealthExtConfigUpdateSchema.parse(update);
    return this.#configQueue.run(async () => {
      this.#assertWritable();
      const ext = this.getExtConfig(), cfg = this.getConfig();
      if (patch.extAllowedCategories) ext.extAllowedCategories = [...new Set(patch.extAllowedCategories)];
      if (patch.hotTimeseriesDays !== undefined) ext.hotTimeseriesDays = patch.hotTimeseriesDays;
      if (patch.sourceState !== undefined) { ext.sourceState = patch.sourceState; cfg.enabled = patch.sourceState === "receiving"; }
      await this.#applyOwnerConfig(cfg, ext);
      this.#legacyImportPolicy = false;
      return this.getExtConfig();
    });
  }

  activateSource(sourceDeviceId: string, request: AppleHealthActivateRequest, assertStillAuthenticated?: () => void): Promise<AppleHealthActivateResponse> {
    return this.#configQueue.run(async () => {
      this.#assertWritable(); this.assertHealthy(); assertStillAuthenticated?.();
      const idempotencyKey = `activate:${sourceDeviceId}:${request.idempotencyKey}`, payload = { sourceDeviceId, ...request }, action = "source_activate";
      const prior = this.store.withReadDb((db, v) =>
        v < 2 ? undefined : db?.prepare("SELECT action,payload_hash,result_json FROM health_write_receipts WHERE idempotency_key=?").get(idempotencyKey),
      );
      if (prior) {
        if (prior.action !== action || prior.payload_hash !== hashCanonicalPayload(payload)) {
          throw new AppleHealthStoreError(409, {
            error: "idempotency_payload_mismatch",
            message: "Idempotency key already used with a different activation payload.",
          });
        }
        return AppleHealthActivateResponseSchema.parse(JSON.parse(String(prior.result_json)));
      }
      const clear = this.#currentEpoch(request.clearEpoch), { sourceState, consentRevision } = this.#extConfig;
      const conflict = (error: string, message: string) =>
        new AppleHealthStoreError(409, { error, message, sourceState, consentRevision } as { error: string; message: string });
      if (sourceState === "owner_paused") throw conflict("health_source_paused_by_owner", "Health sync was paused on the desktop Hub.");
      if (request.consentRevision !== consentRevision) throw conflict("stale_consent_revision", "Consent revision is stale.");
      const nonce = this.#activationNonces.get(request.activationNonce), now = this.#now();
      if (
        !nonce || nonce.expiresAt < now || nonce.sourceDeviceId !== sourceDeviceId
        || nonce.consentRevision !== consentRevision || nonce.clearEpoch !== clear.clearEpoch
      ) {
        throw conflict("nonce_invalid", "Activation nonce is invalid or expired.");
      }
      this.#activationNonces.delete(request.activationNonce);
      assertStillAuthenticated?.();
      const alreadyActive = sourceState === "receiving" && this.#config.enabled;
      const cfg = this.getConfig(), ext = this.getExtConfig();
      const intent = !alreadyActive ? `pending-activate:${randomBytes(24).toString("base64url")}` : undefined;
      if (!alreadyActive) {
        cfg.enabled = true;
        if (ext.aiAccessSetBy === "unset" && request.enableAiByDefault) { cfg.aiAccessEnabled = true; ext.aiAccessSetBy = "phone_activate"; }
        Object.assign(ext, { sourceState: "receiving", consentRevision: consentRevision + 1, activatedAt: now, activatedByDeviceId: sourceDeviceId });
      }
      let attemptedConsent = false;
      try {
        if (intent) {
          const snapshot = JSON.stringify({ config: this.#config, ext: this.#extConfig, activatedAt: now, sourceDeviceId });
          await this.store.withWriteTransaction((db, ctx) => db.prepare(
            "INSERT INTO health_write_receipts(idempotency_key,action,payload_hash,result_json,created_at) VALUES (?,?,'',?,?)",
          ).run(intent, ACTIVATION_INTENT, snapshot, ctx.now), { expectedClearEpoch: clear.clearEpoch });
          assertStillAuthenticated?.(); attemptedConsent = true;
          await this.#persist(cfg, ext);
        }
        const entry = await this.store.executeIdempotentWrite({ idempotencyKey, action, payload, expectedClearEpoch: clear.clearEpoch }, (db) => {
          this.#assertWritable(); assertStillAuthenticated?.();
          if (intent) db.prepare("DELETE FROM health_write_receipts WHERE idempotency_key=? AND action=?").run(intent, ACTIVATION_INTENT);
          db.prepare(`INSERT INTO health_sources(
            source_device_id,device_name,source_kind,platform_version,timezone,
            enabled_categories,last_synced_at,device_model,collector_version
          )
            VALUES (?,?,'ios',?,?,'[]',0,?,2) ON CONFLICT(source_device_id) DO UPDATE SET device_name=excluded.device_name, source_kind=excluded.source_kind,
            platform_version=COALESCE(excluded.platform_version,health_sources.platform_version), timezone=COALESCE(excluded.timezone,health_sources.timezone),
            device_model=COALESCE(excluded.device_model,health_sources.device_model)`)
            .run(sourceDeviceId, request.deviceName, request.platformVersion ?? null, request.timezone ?? null, request.deviceModel ?? null);
          return AppleHealthActivateResponseSchema.parse({
            ok: true, alreadyActive, sourceDeviceId, ...clear, allowedCategories: cfg.allowedCategories, retentionDays: cfg.retentionDays,
            protocolVersion: 2, sourceState: ext.sourceState, consentRevision: ext.consentRevision, aiAccessSetBy: ext.aiAccessSetBy,
            hotTimeseriesDays: ext.hotTimeseriesDays, extAllowedCategories: ext.extAllowedCategories, serverTimeMs: now,
          });
        });
        if (!alreadyActive) { this.#config = cfg; this.#extConfig = ext; this.#activationNonces.clear(); }
        this.#legacyImportPolicy = false;
        return entry.result;
      } catch (err) {
        if (intent) {
          try { if (attemptedConsent) await this.#persist(this.#config, this.#extConfig); await this.#removeActivationIntent(intent); }
          catch { this.#degrade("health_consent_persistence_failed"); }
        }
        throw err;
      }
    });
  }

  query(action: AppleHealthQueryAction, opts: AppleHealthQueryOptions = {}) {
    this.assertHealthy();
    const res = this.store.query(action, opts, this.getEffectiveAllowedCategories());
    return action === "workout_detail" && "workout" in res && res.workout && opts.workoutId
      ? { ...res, trainingSessions: this.getTrainingSessionsForWorkout(opts.workoutId) } : res;
  }

  #readV2<T>(read: (db: DatabaseSync) => T): T {
    this.assertHealthy();
    return this.store.withReadDb((db, v) => {
      if (db && v >= 2) return read(db);
      const empty = new DatabaseSync(":memory:");
      try { initHealthSchemaV2(empty); return read(empty); } finally { empty.close(); }
    });
  }

  assertTrainingWrite(actor?: AppleHealthProfileActor) {
    this.#assertWritable(); this.assertHealthy();
    if (actor === "agent" && (!this.#config.enabled || !this.#config.aiAccessEnabled || this.#extConfig.sourceState === "owner_paused")) {
      throw new AppleHealthStoreError(403, { error: "health_agent_access_disabled" });
    }
  }
  #authorizedWrite<T>(opts: ProfileWriteOptions, write: (db: DatabaseSync, epoch: number) => T) {
    this.assertTrainingWrite(opts.actor);
    return this.store.withWriteTransaction((db, { clearEpoch }) => {
      this.assertTrainingWrite(opts.actor);
      return write(db, clearEpoch);
    }, { expectedClearEpoch: opts.expectedClearEpoch ?? this.getClearState().clearEpoch });
  }
  getProfile(opts?: AppleHealthProfileReadOptions): AppleHealthProfile { return this.#readV2((db) => readHealthProfile(db, opts)); }
  updateProfile(patch: AppleHealthProfilePatchRequest, opts: ProfileWriteOptions = {}) {
    return this.#authorizedWrite(opts, (db) => updateSubjectiveProfile(db, patch, { actor: opts.actor, now: this.#now() }));
  }
  rollbackProfile(request: AppleHealthProfileRollbackRequest, opts: ProfileWriteOptions = {}) {
    return this.#authorizedWrite(opts, (db) => rollbackSubjectiveProfile(db, request, { actor: opts.actor, now: this.#now() }));
  }
  #allowedBaselineMetrics(metrics: readonly AppleHealthBaselineMetric[] = APPLE_HEALTH_BASELINE_METRICS) {
    const cats = this.getEffectiveAllowedCategories();
    return metrics.filter((m) => cats.includes(BASELINE_CATEGORY[m]));
  }
  getBaselines(opts: { asOfDate?: string; metrics?: readonly AppleHealthBaselineMetric[]; days?: number } = {}): AppleHealthBaselines {
    return this.#readV2((db) => queryHealthBaselines(db, { ...opts, metrics: this.#allowedBaselineMetrics(opts.metrics) }));
  }
  getDigest(date?: string): DailyHealthDigest {
    const resolved = date ?? this.getCoverage().latestDate ?? new Date(this.#now()).toISOString().slice(0, 10);
    return this.#readV2((db) => buildDailyHealthDigest(db, resolved, this.getEffectiveAllowedCategories()));
  }
  queryTrainingLogs(query?: HealthTrainingLogsQuery) { return this.#readV2((db) => queryTrainingLogs(db, query)); }
  getTrainingSession(id: string) { return this.#readV2((db) => getTrainingSessionById(db, id)); }
  getTrainingSessionsForWorkout(uuid: string) { return this.#readV2((db) => getTrainingSessionsForWorkout(db, uuid)); }

  #trainingWrite<T>(opts: TrainingWriteOptions, write: (db: DatabaseSync, now: number) => { result: T; dates: string[]; createdIds?: string[] }) {
    return this.#trackPostCommit(this.#authorizedWrite(opts, (db, clearEpoch) => {
      const now = this.#now(), { result, dates, createdIds } = write(db, now);
      if (dates.length) refreshTrainingAndHealthStats(db, dates, now);
      const events: CommittedHealthWatchEvent[] = [];
      if (!opts.isBackfill && !opts.suppressProactiveEvents && opts.actor !== "agent") {
        for (const id of new Set(createdIds)) {
          const s = getTrainingSessionById(db, id);
          if (s && s.fusionMethod !== "mirror_dedup") {
            appendWorkoutWake(db, events, clearEpoch, s.canonicalSessionId, s.localDate, s.category,
              [...s.workoutLinks.map((l) => l.workoutHkUuid), ...(s.fusedWorkoutHkUuid ? [s.fusedWorkoutHkUuid] : [])]);
          }
        }
      }
      return { result, clearEpoch, events };
    }).then(({ result, clearEpoch, events }) => {
      if (events.length || (opts.isBackfill && opts.suppressProactiveEvents)) {
        this.#dispatch(events, { kind: "training", clearEpoch, isBackfill: !!opts.isBackfill, suppressProactiveEvents: !!opts.suppressProactiveEvents });
      }
      return result;
    }), false);
  }

  attachTrainingExtractor(extractor: HealthTrainingExtractManager, opts?: Pick<StartExtractJobContext, "canSendToModel">): void {
    if (this.#trainingExtractor !== extractor) this.#trainingExtractor?.cancelAll();
    this.#trainingExtractor = extractor; this.#canSendExtractToModel = opts?.canSendToModel;
  }
  #requireExtractor() {
    if (!this.#trainingExtractor) throw new HealthTrainingExtractError(503, "extract_unavailable", "Training extraction is not configured.");
    return this.#trainingExtractor;
  }
  async startTrainingExtract(input: TrainingExtractRequest): Promise<TrainingExtractJobStatus> {
    this.assertHealthy();
    const extractor = this.#requireExtractor(), lifetime = this.#extractLifetime;
    const getCurrentClearEpoch = () => {
      if (this.#closed || extractor !== this.#trainingExtractor) throw new HealthTrainingExtractError(503, "extract_unavailable");
      if (lifetime.clearing || lifetime !== this.#extractLifetime) throw new HealthTrainingExtractError(409, "health_cleared");
      return this.getClearState().clearEpoch;
    };
    return extractor.startExtractJob(input, {
      clearEpoch: getCurrentClearEpoch(), getCurrentClearEpoch, canSendToModel: this.#canSendExtractToModel,
      verifyConsent: () => ({ enabled: !this.isDegraded() && this.#config.enabled, aiAccessEnabled: this.#config.aiAccessEnabled }),
    });
  }
  getTrainingExtractJob(jobId: string): TrainingExtractJobStatus | null { return this.isDegraded() ? null : this.#trainingExtractor?.getJob(jobId) ?? null; }
  async confirmTrainingExtract(jobId: string, opts: TrainingOwner & { overrides?: Partial<HealthTrainingSessionInput>; idempotencyKey?: string }) {
    this.assertHealthy(); this.#assertWritable();
    const extractor = this.#requireExtractor(), expectedClearEpoch = this.getClearState().clearEpoch;
    return extractor.confirmExtractJob({
      jobId, expectedClearEpoch, getCurrentClearEpoch: () => this.getClearState().clearEpoch, overrides: opts.overrides, idempotencyKey: opts.idempotencyKey,
      persist: (session, { idempotencyKey }) => this.createTrainingSession({ ...session, idempotencyKey }, { actor: opts.actor, expectedClearEpoch }),
    });
  }

  #assertTrainingImportEnabled() {
    if (!this.#config.enabled) throw new AppleHealthStoreError(409, { error: "apple_health_disabled", message: "Apple Health 同步未启用。" });
  }
  async importTrainingFile(input: ParseTrainingImportFileInput, principal: TrainingOwner): Promise<TrainingFileImportResponse> {
    this.assertHealthy(); this.#assertWritable(); this.#assertTrainingImportEnabled();
    const parsed = parseTrainingImportFile(input), clearEpoch = this.getClearState().clearEpoch;
    const response: TrainingFileImportResponse = {
      ok: true, importId: parsed.importId, format: parsed.format, source: parsed.source, errors: parsed.errors,
      importedSessions: 0, updatedSessions: 0, skippedSessions: 0, fusedWorkouts: 0, sessionIds: [],
    };
    if (!parsed.sessions.length) return TrainingFileImportResponseSchema.parse(response);
    return this.#trainingWrite({ ...principal, expectedClearEpoch: clearEpoch, isBackfill: true, suppressProactiveEvents: true }, (db, now) => {
      this.#assertTrainingImportEnabled();
      const dates = new Set<string>();
      for (const item of parsed.sessions) {
        const log = { ...item.session, externalId: item.externalId };
        for (const d of previousTrainingDates(db, log)) dates.add(d);
        const { session, created } = upsertTrainingSession(db, log, { now, autoFuse: true });
        dates.add(session.localDate); response.sessionIds.push(session.id);
        if (created) response.importedSessions++; else response.updatedSessions++;
      }
      const fusedRow = db.prepare(
        "SELECT COUNT(DISTINCT workout_hk_uuid) AS n FROM health_training_workout_links WHERE session_id IN (SELECT value FROM json_each(?))",
      )
        .get(JSON.stringify(response.sessionIds));
      response.fusedWorkouts = Number(fusedRow!.n);
      return { result: TrainingFileImportResponseSchema.parse(response), dates: [...dates] };
    });
  }

  createTrainingSession(input: HealthTrainingLogCreate, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const dates = previousTrainingDates(db, input), result = upsertTrainingSession(db, input, { ...opts, now });
      saveAgentLinkCount(db, result, opts, result.session.workoutLinks.length);
      return { result, dates: result.replayed ? [] : [...dates, result.session.localDate], createdIds: result.created ? [result.session.id] : [] };
    });
  }
  updateTrainingSession(id: string, patch: HealthTrainingLogUpdate, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const dates = previousTrainingDates(db, { id }), result = updateTrainingSession(db, id, patch, { ...opts, now });
      saveAgentLinkCount(db, result, opts, result.session.workoutLinks.length);
      return { result, dates: result.replayed ? [] : [...dates, result.session.localDate] };
    });
  }
  deleteTrainingSession(id: string, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const result = deleteTrainingSession(db, id, { ...opts, now });
      return { result, dates: result.affectedDates };
    });
  }
  fuseWorkout(request: HealthWorkoutFusionRequest, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const result = setManualWorkoutFusion(db, { ...request, idempotencyKey: opts.idempotencyKey ?? request.idempotencyKey }, now);
      saveAgentLinkCount(db, result, opts, result.linkedWorkoutUuids.length);
      const dates = result.replayed ? []
        : db.prepare("SELECT local_date FROM health_training_sessions WHERE id=? UNION SELECT local_date FROM health_workouts WHERE hk_uuid=?")
            .all(request.sessionId, request.workoutHkUuid);
      return { result, dates: dates.map((r) => String(r.local_date)) };
    });
  }

  attachXunjiConnector(connector: XunjiConnector | undefined): void {
    if (this.#xunji === connector) return;
    const stopped = this.#xunji?.stop();
    this.#xunji = connector; this.#backfillProgressDays = 0;
    this.#retiringXunji = Promise.all([this.#retiringXunji, stopped]).then(async () => {
      if (!this.#closed && !this.isDegraded() && this.#xunji === connector) await connector?.start();
    }).catch(() => console.warn("[AppleHealth] Could not start training source."));
  }
  getXunjiConnector() { return this.#xunji; }
  readXunjiSyncState() { return this.#readV2((db) => readTrainingSyncState(db, "xunji")); }
  writeXunjiSyncState(patch: TrainingSyncStatePatch, expectedClearEpoch = this.getClearState().clearEpoch) {
    return this.#authorizedWrite({ expectedClearEpoch }, (db) => upsertTrainingSyncState(db, "xunji", patch));
  }
  getXunjiStatus() {
    const state = this.readXunjiSyncState(), rt = this.#xunji?.getStatus();
    const status = toXunjiSyncStatus(state, {
      maskedKeyHint: rt?.maskedHint?.replace(/^xjllm_/i, ""), backfillInProgress: rt?.backfillRunning,
      ...(rt?.backfillRunning && { backfillProgressDays: this.#backfillProgressDays, backfillTotalDays: Math.max(0, (rt.config?.backfillDays ?? 30) - 1) }),
    });
    if (status.lastError) status.lastError = status.lastError.replace(/xjllm_[\w-]*/gi, "••••");
    if (status.boundOrigin && /xjllm_/i.test(status.boundOrigin)) delete status.boundOrigin;
    status.schemaDriftKeys = status.schemaDriftKeys.filter((k) => !/xjllm_/i.test(k));
    return status;
  }
  async #requireXunji(actor?: AppleHealthProfileActor) {
    await this.#retiringXunji; this.assertTrainingWrite(actor);
    if (!this.#xunji) throw new XunjiConnectorError("xunji_read_only");
    return this.#xunji;
  }
  async #changeXunji(fn: (c: XunjiConnector) => Promise<unknown>) {
    const c = await this.#requireXunji(); this.#backfillProgressDays = 0; await fn(c); return this.getXunjiStatus();
  }
  configureXunji(input: XunjiConfigInput) { const parsed = XunjiConfigInputSchema.parse(input); return this.#changeXunji((c) => c.configureAndValidate(parsed)); }
  disconnectXunji() { return this.#changeXunji((c) => c.disconnect()); }
  async syncXunji(opts: ProfileWriteOptions & { localDate?: string; force?: boolean } = {}) {
    const c = await this.#requireXunji(opts.actor);
    this.#currentEpoch(opts.expectedClearEpoch);
    const r = opts.localDate ? await c.syncDateOnDemand(opts.localDate, { force: opts.force }) : await c.syncNow();
    return { ok: r.ok, skipped: !r.ok, reason: r.ok ? undefined : r.reason, sessionCount: r.ok ? r.sessionCount : 0, status: this.getXunjiStatus() };
  }
  async commitXunjiSessions(input: { localDate: string; sessions: readonly XunjiParsedSession[]; isBackfill: boolean; expectedClearEpoch: number }) {
    const result = await this.#trainingWrite({ ...input, suppressProactiveEvents: this.#watchAlignment.getStore() }, (db, now) => {
      const dates: string[] = [], createdIds: string[] = [];
      for (const parsed of input.sessions) {
        const log = xunjiTrainingLog(parsed);
        dates.push(...previousTrainingDates(db, log), log.localDate);
        const { created, session } = upsertTrainingSession(db, log, { now, autoFuse: true });
        if (created) createdIds.push(session.id);
      }
      return { result: { committed: true, sessionCount: input.sessions.length }, dates, createdIds };
    });
    if (input.isBackfill) this.#backfillProgressDays++;
    return result;
  }

  onCommit(listener: CommitListener) { this.#commitListeners.add(listener); return () => { this.#commitListeners.delete(listener); }; }
  #trackPostCommit<T>(p: Promise<T>, warn = true) {
    const s = p.then(() => {}, () => { if (warn) console.warn("[AppleHealth] Post-commit processing failed"); });
    this.#pendingPostCommit.add(s);
    void s.then(() => this.#pendingPostCommit.delete(s));
    return p;
  }
  async drainPostCommit(): Promise<void> { while (this.#pendingPostCommit.size) await Promise.allSettled([...this.#pendingPostCommit]); }
  #dispatch(events: CommittedHealthWatchEvent[], summary: AppleHealthCommitSummary | TrainingCommit) {
    for (const listener of this.#commitListeners) this.#trackPostCommit(nextTurn().then(() => listener(events, summary)));
  }
  async #postCommit(summary: AppleHealthCommitSummary) {
    if (summary.kind === "ingest" && !summary.suppressProactiveEvents && !summary.isBackfill && summary.newWorkoutUuids.length && this.#xunji) {
      await this.#alignWatchWorkouts(this.#xunji, summary.newWorkoutUuids).catch(() => console.warn("[AppleHealth] Training alignment unavailable."));
    }
    const events = summary.kind === "clear" ? [] : await this.store.withWriteTransaction(
      (db) => refreshDerived(db, summary, this.#now(), this.#allowedBaselineMetrics()), { expectedClearEpoch: summary.clearEpoch });
    this.#dispatch(events, summary);
  }
  async #alignWatchWorkouts(connector: XunjiConnector, uuids: string[]) {
    const st = connector.getStatus();
    if (!st.enabled || !st.connected || !this.#config.enabled || this.#extConfig.sourceState !== "receiving"
      || !this.getEffectiveAllowedCategories().includes("workouts")) return;
    const rows = this.#readV2((db) => db.prepare(
      "SELECT local_date,activity_type FROM health_workouts WHERE hk_uuid IN (SELECT value FROM json_each(?)) ORDER BY local_date DESC",
    ).all(JSON.stringify(uuids)));
    const days = new Set(rows.filter((r) => isActivityCompatibleForFusion("strength", String(r.activity_type))).map((r) => String(r.local_date)));
    if (!days.size) return;
    const pull = this.#watchAlignment.run(true, () => Promise.allSettled([...days].slice(0, 3).map((d) => connector.syncDateOnDemand(d))));
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([pull, new Promise<void>((r) => { timer = setTimeout(r, Math.min(90_000, this.#options.xunjiAlignTimeoutMs ?? 15_000)); })]); }
    finally { clearTimeout(timer); }
  }
  #withCommit<T>(write: () => Promise<T>): Promise<T> {
    const op: { summary?: AppleHealthCommitSummary } = {};
    return this.#trackPostCommit(this.#operation.run(op, write).then(async (res) => { if (op.summary) await this.#postCommit(op.summary); return res; }), false);
  }

  ingest(id: string, batch: AppleHealthSyncBatchV2, assertPairing?: () => void): Promise<AppleHealthSyncBatchResponseV2>;
  ingest(id: string, batch: AppleHealthSyncBatch, assertPairing?: () => void): Promise<AppleHealthSyncBatchResponse>;
  async ingest(id: string, batch: AppleHealthSyncBatch | AppleHealthSyncBatchV2, assertPairing?: () => void) {
    this.assertHealthy();
    const policy = () => { assertPairing?.(); return this.#ingestPolicy(); };
    this.#activeIngests++;
    try { return await this.#withCommit(() => ("protocolVersion" in batch ? this.store.ingest(id, batch, policy) : this.store.ingest(id, batch, policy))); }
    finally { this.#activeIngests--; }
  }
  startUpload(stream: Readable, filename?: string) { this.#ingestPolicy(); return this.#imports.upload(stream, filename); }
  startLocalImport(filePath: string) { this.#ingestPolicy(); return this.#imports.local(filePath); }
  getImportJob(id: string) { this.assertHealthy(); return this.#imports.get(id); }

  async clearAll(expectedClearEpoch?: number) {
    let lifetime: { clearing: boolean } | undefined;
    const revoke = (epoch: number) => {
      if (lifetime) return;
      lifetime = { clearing: true };
      this.#extractLifetime = lifetime;
      this.#trainingExtractor?.onClearAll(epoch);
    };
    if (this.#trainingExtractor && !this.isDegraded() && !this.#closed && this.#options.canWrite()) {
      const { clearEpoch } = this.getClearState();
      if (expectedClearEpoch === undefined || expectedClearEpoch === clearEpoch) revoke(clearEpoch);
    }
    try {
      return await this.#configQueue.run(async () => {
        this.#assertWritable();
        const { clearEpoch } = this.#currentEpoch(expectedClearEpoch);
        revoke(clearEpoch);
        return this.#cancelImportsAndErase(async () => {
          const resets = this.#xunji?.onClearAll(clearEpoch + 1);
          const [erased] = await Promise.allSettled([this.#withCommit(() => this.store.clearAll(expectedClearEpoch)), resets] as const);
          if (erased.status === "rejected") throw erased.reason;
          this.#backfillProgressDays = 0;
          await this.#xunji?.onClearAll(erased.value.clearEpoch);
          return erased.value;
        });
      });
    } finally { if (lifetime) lifetime.clearing = false; }
  }

  async deleteSource(sourceDeviceId: string) {
    this.#assertWritable(); this.assertHealthy();
    const erase = () => this.#withCommit(() => this.store.deleteSource(sourceDeviceId));
    return sourceDeviceId === APPLE_HEALTH_EXPORT_SOURCE_ID ? this.#cancelImportsAndErase(erase) : erase();
  }

  async #cancelImportsAndErase<T>(erase: () => Promise<T>): Promise<T> {
    const work = Promise.allSettled([this.#imports.cancelAll(), erase()] as const);
    this.#erasure = work.then(() => undefined);
    try {
      const [cleanup, write] = await work;
      if (write.status === "rejected") throw write.reason;
      if (cleanup.status === "rejected") throw cleanup.reason;
      return write.value;
    } finally { this.#erasure = undefined; }
  }

  #assertWritable() {
    if (this.#degradedReason === "health_starting") this.assertHealthy();
    if (this.#closed || !this.#options.canWrite()) {
      throw new AppleHealthStoreError(503, { error: "health_unavailable", message: "The Hub cannot currently modify health data." });
    }
    if (this.#erasure) throw new AppleHealthStoreError(409, { error: "health_clear_in_progress" });
  }
  #ingestPolicy(xmlImport = false) {
    this.#assertWritable(); this.assertHealthy();
    if (!this.#config.enabled || this.#extConfig.sourceState !== "receiving") throw new AppleHealthStoreError(409, { error: "health_source_disabled" });
    return xmlImport && this.#legacyImportPolicy ? this.#config : { ...this.#config, extAllowedCategories: this.#extConfig.extAllowedCategories };
  }

  async close() {
    this.#closed = true; this.#trainingExtractor?.cancelAll(); clearInterval(this.#timer);
    try {
      await Promise.all([this.#xunji?.stop(), this.#retiringXunji]);
      await this.#erasure; await this.#imports.close(); await this.#configQueue.drain(); await this.drainPostCommit();
    } finally { await this.store.close(); }
  }
}
