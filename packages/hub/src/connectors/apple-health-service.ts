import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as P from "@kulo/protocol";
import { defaultAppleHealthConfig, defaultAppleHealthExtConfig } from "../assistant-state.js";
import { SerialQueue } from "../core/json-store.js";
import { BASELINE_CATEGORY, buildDailyHealthDigest, queryHealthBaselines, type DailyHealthDigest } from "./apple-health-baselines.js";
import { AppleHealthImportManager, type AppleHealthImportLimits } from "./apple-health-import.js";
import {
  commitXunjiBatch, finalizeTrainingWrite, hasDeliveredCanonicalSessionWake, importTrainingBatch,
  prevTrainingDates, readHealthProfile, refreshHealthDerived, rollbackSubjectiveProfile,
  updateSubjectiveProfile, type AppleHealthProfileReadOptions,
} from "./apple-health-profile.js";
import { DAY_MS, IN_JSON, dayStr, hashCanonicalPayload, parseJsonVal, upsertSql, withMemoryHealthDb } from "./apple-health-schema.js";
import {
  APPLE_HEALTH_EXPORT_SOURCE_ID, AppleHealthSchemaVersionError, AppleHealthStore, AppleHealthStoreError,
  type AppleHealthCommitSummary, type AppleHealthQueryAction, type AppleHealthQueryOptions,
} from "./apple-health-store.js";
import { isActivityCompatibleForFusion } from "./health-activity-taxonomy.js";
import { parseTrainingImportFile, type ParseTrainingImportFileInput } from "./health-csv-import.js";
import { HealthTrainingExtractError, type HealthTrainingExtractManager, type StartExtractJobContext } from "./health-training-extract.js";
import {
  deleteTrainingSession, getTrainingSessionById, getTrainingSessionsForWorkout, queryTrainingLogs, readTrainingSyncState,
  toXunjiSyncStatus, updateTrainingSession, upsertTrainingSession, upsertTrainingSyncState, type TrainingSyncStatePatch,
} from "./health-training-store.js";
import type { CommittedHealthWatchEvent } from "./health-watch-bridge.js";
import { setManualWorkoutFusion } from "./health-workout-fusion.js";
import { XunjiConnectorError, type XunjiConnector, type XunjiParsedSession } from "./xunji-connector.js";

export { hasDeliveredCanonicalSessionWake };
export const HEALTH_FAILOVER_PAUSE_FILE = "health.sqlite.failover-paused";
export interface AppleHealthServiceOptions {
  stateDir: string; identityDir: string; getIdentityDir?: () => string; canWrite: () => boolean;
  onSourceChange?: (sourceDeviceId?: string) => Promise<void>;
  saveConfig: (config: P.AppleHealthOwnerConfig) => Promise<void>;
  saveExtConfig?: (ext: P.AppleHealthExtConfig) => Promise<void>;
  saveConfigs?: (config: P.AppleHealthOwnerConfig, ext: P.AppleHealthExtConfig) => Promise<void>;
  now?: () => number; importLimits?: Partial<AppleHealthImportLimits>; xunjiAlignTimeoutMs?: number;
}
type OwnerStatus = P.AppleHealthOwnerStatus & { ext: P.AppleHealthExtConfig; degraded?: boolean; degradedReason?: string; syncing?: boolean };
type ProfileWriteOptions = { actor?: P.AppleHealthProfileActor; expectedClearEpoch?: number };
type TrainingWriteOptions = ProfileWriteOptions & { idempotencyKey?: string; isBackfill?: boolean; suppressProactiveEvents?: boolean };
type TrainingOwner = { actor: "owner_web" | "owner_ios" };
type TrainingCommit = { kind: "training"; clearEpoch: number; isBackfill: boolean; suppressProactiveEvents: boolean };
type CommitListener = (events: readonly CommittedHealthWatchEvent[], summary: AppleHealthCommitSummary | TrainingCommit) => void | Promise<void>;
type ActivationNonce = { sourceDeviceId: string; consentRevision: number; clearEpoch: number; expiresAt: number };

const ACTIVATION_INTENT = "source_activate_pending";
const ACTIVATE_SRC_SQL = upsertSql(
  "health_sources",
  "source_device_id,device_name,source_kind,platform_version,timezone,enabled_categories,last_synced_at,device_model,collector_version",
  "source_device_id",
  "device_name=excluded.device_name,source_kind=excluded.source_kind,platform_version=COALESCE(excluded.platform_version,health_sources.platform_version),"
  + "timezone=COALESCE(excluded.timezone,health_sources.timezone),device_model=COALESCE(excluded.device_model,health_sources.device_model)",
);
const storeErr = (status: number, error: string, message?: string) => new AppleHealthStoreError(status, message ? { error, message } : { error });

export class AppleHealthService {
  readonly store: AppleHealthStore;
  readonly #imports: AppleHealthImportManager;
  readonly #options: AppleHealthServiceOptions;
  readonly #now: () => number;
  readonly #configQueue = new SerialQueue();
  readonly #activationNonces = new Map<string, ActivationNonce>();
  readonly #commitListeners = new Set<CommitListener>();
  readonly #readyListeners = new Set<() => unknown>();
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
      if (summary.kind === "clear") {
        this.#activationNonces.clear();
        this.#trainingExtractor?.onClearAll(summary.clearEpoch);
      }
      const op = this.#operation.getStore();
      if (op) op.summary = summary;
      else this.#trackPostCommit(Promise.resolve().then(() => this.#postCommit(summary)));
    });
    this.#imports = new AppleHealthImportManager({
      stateDir: options.stateDir, identityDir: options.identityDir, getIdentityDir: options.getIdentityDir,
      limits: options.importLimits, getClearState: () => this.getClearState(),
      publish: (file, epoch, signal) => this.#withCommit(() => this.store.publishImport(file, epoch, () => this.#ingestPolicy(true), signal)),
    });
  }

  async start(persistedConfig?: P.AppleHealthOwnerConfig, persistedExtConfig?: P.AppleHealthExtConfig): Promise<void> {
    try {
      const cfg = P.AppleHealthOwnerConfigSchema.safeParse(persistedConfig ?? defaultAppleHealthConfig());
      const ext = P.AppleHealthExtConfigSchema.safeParse(persistedExtConfig ?? {});
      this.#config = cfg.success ? cfg.data : defaultAppleHealthConfig();
      this.#extConfig = ext.success ? ext.data : defaultAppleHealthExtConfig();
      if (lstatSync(path.join(this.#options.stateDir, HEALTH_FAILOVER_PAUSE_FILE), { throwIfNoEntry: false })) {
        return this.#degrade("failover_health_clear_floor_unverified");
      }
      await this.#imports.start();
      if (!cfg.success || !ext.success) return this.#degrade("invalid_health_configuration");
      this.#legacyImportPolicy = !this.#options.saveConfigs && !this.#options.saveExtConfig && persistedExtConfig === undefined;
      await this.#recoverActivation(persistedExtConfig !== undefined);
      if (persistedExtConfig === undefined) {
        const hasSources = this.store.withReadDb((db) => Boolean(db?.prepare("SELECT 1 FROM health_sources LIMIT 1").get()));
        const { enabled, aiAccessEnabled } = this.#config;
        this.#extConfig.sourceState = enabled ? "receiving" : hasSources ? "owner_paused" : "never_configured";
        this.#extConfig.aiAccessSetBy = aiAccessEnabled || enabled || hasSources ? "owner" : "unset";
        if (this.#extConfig.aiAccessSetBy === "owner" && this.#options.canWrite()) {
          await (this.#options.saveExtConfig ? this.#options.saveExtConfig(this.#extConfig) : this.#options.saveConfigs?.(this.#config, this.#extConfig));
        }
      }
      if (this.#options.canWrite()) {
        await this.store.migrateIfNeeded();
        await this.#maintain();
      }
      this.#degradedReason = undefined;
      for (const fn of this.#readyListeners) {
        await Promise.resolve().then(fn).catch(() => {});
      }
      await this.#xunji?.start();
      this.#timer = setInterval(() => {
        if (!this.#closed && !this.#erasure && !this.isDegraded() && this.#options.canWrite()) {
          void this.#maintain().catch(() => console.warn("[AppleHealth] Retention maintenance failed"));
        }
      }, DAY_MS).unref();
    } catch (err) {
      this.#degrade(err instanceof AppleHealthSchemaVersionError ? err.message : "health_startup_failed");
    }
  }

  async #maintain() {
    await this.store.prune(this.#config.retentionDays, this.#extConfig.hotTimeseriesDays);
    if (this.store.hasPendingPhysicalCleanup()) await this.store.runPendingPhysicalCleanup();
  }
  #degrade(reason: string) {
    this.#degradedReason = reason;
    this.#activationNonces.clear();
    console.warn("[AppleHealth] Health subsystem degraded:", reason);
  }
  isDegraded() { return this.#degradedReason !== undefined; }
  onReady(listener: () => unknown): () => void {
    this.#readyListeners.add(listener);
    return () => { this.#readyListeners.delete(listener); };
  }
  assertHealthy() { if (this.isDegraded()) throw storeErr(503, "health_subsystem_degraded", this.#degradedReason ?? "Health subsystem is degraded."); }
  #healthy<T>(fn: () => T): T {
    this.assertHealthy();
    return fn();
  }
  #withPolicy<T>(fn: () => T): T {
    this.#ingestPolicy();
    return fn();
  }
  // Projection is derived. A projection failure must not roll back consent or
  // report a committed activation or import as failed. Startup reconciles it.
  async #sourcesChanged(ingested?: string) {
    try { await this.#options.onSourceChange?.(ingested); }
    catch { console.warn("[AppleHealth] Failed to refresh source connections."); }
  }
  setOnWrite(hook: (() => void) | undefined) { this.store.setOnWrite(hook); }
  getClusterMeta() { return this.#healthy(() => this.store.getClusterMeta()); }
  backupTo(destPath: string) { return this.#healthy(() => this.store.backupTo(destPath)); }
  getClearState() { return this.#healthy(() => this.store.getClearState()); }
  getCoverage() { return this.#healthy(() => this.store.getCoverage(this.getEffectiveAllowedCategories())); }
  getImportJob(id: string) { return this.#healthy(() => this.#imports.get(id)); }
  startUpload(stream: Readable, filename?: string) { return this.#withPolicy(() => this.#imports.upload(stream, filename)); }
  startLocalImport(filePath: string) { return this.#withPolicy(() => this.#imports.local(filePath)); }
  getConfig(): P.AppleHealthOwnerConfig { return structuredClone(this.#config); }
  getExtConfig(): P.AppleHealthExtConfig { return structuredClone(this.#extConfig); }
  getEffectiveAllowedCategories(): P.AppleHealthAllCategory[] {
    return [...new Set([...this.#config.allowedCategories, ...this.#extConfig.extAllowedCategories])];
  }
  #currentEpoch(expected?: number) {
    const state = this.getClearState();
    if (expected !== undefined && expected !== state.clearEpoch) {
      throw new AppleHealthStoreError(409, { error: "clear_epoch_mismatch", currentClearEpoch: state.clearEpoch, clearedAt: state.clearedAt, message: "Health data was cleared. Refresh sync state." });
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
      } catch (err) {
        this.#degrade(err instanceof AppleHealthSchemaVersionError ? err.message : "health_status_unavailable");
      }
    }
    return {
      config: this.getConfig(), ext: this.getExtConfig(), clearEpoch: 0, clearedAt: 0,
      totalDays: 0, totalWorkouts: 0, totalSleepNights: 0, sources: [], degraded: true, degradedReason: this.#degradedReason,
    };
  }
  getMetricCoverage(opts: Pick<AppleHealthQueryOptions, "sourceDeviceId" | "date"> = {}) {
    const res = this.query("metric_coverage", opts);
    if (!("metrics" in res)) throw new Error("Invalid metric coverage result.");
    const items = res.metrics.map(({ observed30dDays: _d, observed30dCount: _c, ...item }) => item);
    const updatedAt = res.sources.reduce<number | undefined>((last, s) => Math.max(last ?? 0, s.lastSyncedAt) || undefined, undefined);
    return { items, ...(updatedAt !== undefined && { updatedAt }), ...(opts.sourceDeviceId !== undefined && { sourceDeviceId: opts.sourceDeviceId }) };
  }
  getSyncState(sourceDeviceId: string) {
    const state = this.#healthy(() => this.store.getSyncState(sourceDeviceId, this.getConfig()));
    if (state.lastSyncedAt === 0) delete state.lastSyncedAt;
    return state;
  }
  getSyncStateV2(sourceDeviceId: string): P.AppleHealthSourceSyncStateV2 {
    const { sourceState, aiAccessSetBy, consentRevision, hotTimeseriesDays, extAllowedCategories } = this.#extConfig;
    const base = { ...this.getSyncState(sourceDeviceId), protocolVersion: 2 as const, sourceState, aiAccessSetBy, consentRevision, hotTimeseriesDays, extAllowedCategories: [...extAllowedCategories] };
    if (sourceState === "owner_paused") return base;
    const now = this.#now(), expiresAt = now + 120_000;
    for (const [k, e] of this.#activationNonces) if (e.expiresAt < now) this.#activationNonces.delete(k);
    if (this.#activationNonces.size >= 128) this.#activationNonces.delete(this.#activationNonces.keys().next().value!);
    const activationNonce = randomBytes(24).toString("base64url");
    this.#activationNonces.set(activationNonce, { sourceDeviceId, consentRevision, clearEpoch: base.clearEpoch, expiresAt });
    return { ...base, activationNonce, activationNonceExpiresAt: expiresAt };
  }

  async #persist(config: P.AppleHealthOwnerConfig, ext: P.AppleHealthExtConfig) {
    if (this.#options.saveConfigs) return this.#options.saveConfigs(config, ext);
    await this.#options.saveConfig(config);
    try { await this.#options.saveExtConfig?.(ext); }
    catch (err) {
      try {
        await this.#options.saveConfig(this.#config);
        await this.#options.saveExtConfig?.(this.#extConfig);
      } catch {
        this.#degrade("health_consent_persistence_failed");
      }
      throw err;
    }
  }
  #removeActivationIntent(key: string) {
    return this.store.withWriteTransaction((db) => db.prepare("DELETE FROM health_write_receipts WHERE idempotency_key=? AND action=?").run(key, ACTIVATION_INTENT));
  }
  async #recoverActivation(hasPersistedExt: boolean) {
    const intents = this.store.withReadDb((db, v) =>
      v < 2 ? [] : db!.prepare("SELECT idempotency_key,result_json FROM health_write_receipts WHERE action=?").all(ACTIVATION_INTENT));
    for (const intent of intents) {
      if (!this.#options.canWrite()) throw new Error("Health activation recovery requires the primary writer.");
      const saved = parseJsonVal<{ config: unknown; ext: unknown; activatedAt: number; sourceDeviceId: string }>(intent.result_json);
      const config = P.AppleHealthOwnerConfigSchema.parse(saved.config), ext = P.AppleHealthExtConfigSchema.parse(saved.ext);
      const pending = this.#extConfig.consentRevision === ext.consentRevision + 1 && this.#extConfig.activatedAt === saved.activatedAt && this.#extConfig.activatedByDeviceId === saved.sourceDeviceId;
      if (pending || (!hasPersistedExt && this.#config.enabled && !config.enabled)) {
        await this.#persist(config, ext);
        this.#config = config;
        this.#extConfig = ext;
      }
      await this.#removeActivationIntent(String(intent.idempotency_key));
    }
  }
  #mutateOwnerConfig<T>(fn: (cfg: P.AppleHealthOwnerConfig, ext: P.AppleHealthExtConfig) => () => T) {
    return this.#configQueue.run(async () => {
      this.#assertWritable();
      const prev = this.#config, cfg = this.getConfig(), ext = this.getExtConfig(), pick = fn(cfg, ext);
      if (prev.enabled !== cfg.enabled || prev.aiAccessEnabled !== cfg.aiAccessEnabled
        || this.#extConfig.sourceState !== ext.sourceState || this.#extConfig.aiAccessSetBy !== ext.aiAccessSetBy) ext.consentRevision++;
      await this.#persist(cfg, ext);
      if (ext.consentRevision !== this.#extConfig.consentRevision) this.#activationNonces.clear();
      this.#config = cfg;
      this.#extConfig = ext;
      if (prev.retentionDays !== cfg.retentionDays && !this.isDegraded()) await this.store.prune(cfg.retentionDays, ext.hotTimeseriesDays);
      await this.#sourcesChanged();
      return pick();
    });
  }
  updateConfig(update: P.AppleHealthOwnerConfigUpdate) {
    const patch = P.AppleHealthOwnerConfigUpdateSchema.parse(update);
    return this.#mutateOwnerConfig((cfg, ext) => {
      Object.assign(cfg, patch, { allowedCategories: [...new Set(patch.allowedCategories ?? cfg.allowedCategories)] });
      if (patch.enabled !== undefined) ext.sourceState = patch.enabled ? "receiving" : "owner_paused";
      if (patch.aiAccessEnabled !== undefined) ext.aiAccessSetBy = "owner";
      return () => this.getConfig();
    });
  }
  updateExtConfig(update: P.AppleHealthExtConfigUpdate) {
    const patch = P.AppleHealthExtConfigUpdateSchema.parse(update);
    return this.#mutateOwnerConfig((cfg, ext) => {
      if (patch.extAllowedCategories) ext.extAllowedCategories = [...new Set(patch.extAllowedCategories)];
      if (patch.hotTimeseriesDays !== undefined) ext.hotTimeseriesDays = patch.hotTimeseriesDays;
      if (patch.sourceState !== undefined) {
        ext.sourceState = patch.sourceState;
        cfg.enabled = patch.sourceState === "receiving";
      }
      this.#legacyImportPolicy = false;
      return () => this.getExtConfig();
    });
  }

  activateSource(sourceDeviceId: string, request: P.AppleHealthActivateRequest, assertStillAuthenticated?: () => void): Promise<P.AppleHealthActivateResponse> {
    return this.#configQueue.run(async () => {
      this.#assertWritable();
      this.assertHealthy();
      assertStillAuthenticated?.();
      const idempotencyKey = `activate:${sourceDeviceId}:${request.idempotencyKey}`, payload = { sourceDeviceId, ...request }, action = "source_activate";
      const prior = this.store.withReadDb((db, v) =>
        v < 2 ? undefined : db?.prepare("SELECT action,payload_hash,result_json FROM health_write_receipts WHERE idempotency_key=?").get(idempotencyKey));
      if (prior) {
        if (prior.action !== action || prior.payload_hash !== hashCanonicalPayload(payload)) {
          throw storeErr(409, "idempotency_payload_mismatch", "Idempotency key already used with a different activation payload.");
        }
        return P.AppleHealthActivateResponseSchema.parse(parseJsonVal(prior.result_json));
      }
      const clear = this.#currentEpoch(request.clearEpoch), { sourceState, consentRevision } = this.#extConfig;
      const conflict = (error: string, message: string) => new AppleHealthStoreError(409, { error, message, sourceState, consentRevision } as { error: string; message: string });
      if (sourceState === "owner_paused") throw conflict("health_source_paused_by_owner", "Health sync was paused on the desktop Hub.");
      if (request.consentRevision !== consentRevision) throw conflict("stale_consent_revision", "Consent revision is stale.");
      const nonce = this.#activationNonces.get(request.activationNonce), now = this.#now();
      if (!nonce || nonce.expiresAt < now || nonce.sourceDeviceId !== sourceDeviceId || nonce.consentRevision !== consentRevision || nonce.clearEpoch !== clear.clearEpoch) {
        throw conflict("nonce_invalid", "Activation nonce is invalid or expired.");
      }
      this.#activationNonces.delete(request.activationNonce);
      assertStillAuthenticated?.();
      const alreadyActive = sourceState === "receiving" && this.#config.enabled, cfg = this.getConfig(), ext = this.getExtConfig();
      const intent = alreadyActive ? undefined : `pending-activate:${randomBytes(24).toString("base64url")}`;
      if (!alreadyActive) {
        cfg.enabled = true;
        if (ext.aiAccessSetBy === "unset" && request.enableAiByDefault) {
          cfg.aiAccessEnabled = true;
          ext.aiAccessSetBy = "phone_activate";
        }
        Object.assign(ext, { sourceState: "receiving", consentRevision: consentRevision + 1, activatedAt: now, activatedByDeviceId: sourceDeviceId });
      }
      let attemptedConsent = false;
      try {
        if (intent) {
          const snap = JSON.stringify({ config: this.#config, ext: this.#extConfig, activatedAt: now, sourceDeviceId });
          await this.store.withWriteTransaction((db, ctx) => db.prepare(
            "INSERT INTO health_write_receipts(idempotency_key,action,payload_hash,result_json,created_at) VALUES (?,?,'',?,?)",
          ).run(intent, ACTIVATION_INTENT, snap, ctx.now), { expectedClearEpoch: clear.clearEpoch });
          assertStillAuthenticated?.();
          attemptedConsent = true;
          await this.#persist(cfg, ext);
        }
        const entry = await this.store.executeIdempotentWrite({ idempotencyKey, action, payload, expectedClearEpoch: clear.clearEpoch }, (db) => {
          this.#assertWritable();
          assertStillAuthenticated?.();
          if (intent) db.prepare("DELETE FROM health_write_receipts WHERE idempotency_key=? AND action=?").run(intent, ACTIVATION_INTENT);
          db.prepare(ACTIVATE_SRC_SQL).run(sourceDeviceId, request.deviceName, "ios", request.platformVersion ?? null, request.timezone ?? null, "[]", 0, request.deviceModel ?? null, 2);
          return P.AppleHealthActivateResponseSchema.parse({
            ok: true, alreadyActive, sourceDeviceId, ...clear, allowedCategories: cfg.allowedCategories, retentionDays: cfg.retentionDays,
            protocolVersion: 2, sourceState: ext.sourceState, consentRevision: ext.consentRevision, aiAccessSetBy: ext.aiAccessSetBy,
            hotTimeseriesDays: ext.hotTimeseriesDays, extAllowedCategories: ext.extAllowedCategories, serverTimeMs: now,
          });
        });
        if (!alreadyActive) {
          this.#config = cfg;
          this.#extConfig = ext;
          this.#activationNonces.clear();
        }
        this.#legacyImportPolicy = false;
        await this.#sourcesChanged();
        return entry.result;
      } catch (err) {
        if (intent) {
          try {
            if (attemptedConsent) await this.#persist(this.#config, this.#extConfig);
            await this.#removeActivationIntent(intent);
          } catch {
            this.#degrade("health_consent_persistence_failed");
          }
        }
        throw err;
      }
    });
  }

  query(action: AppleHealthQueryAction, opts: AppleHealthQueryOptions = {}) {
    const res = this.#healthy(() => this.store.query(action, opts, this.getEffectiveAllowedCategories()));
    return action === "workout_detail" && "workout" in res && res.workout && opts.workoutId
      ? { ...res, trainingSessions: this.getTrainingSessionsForWorkout(opts.workoutId) } : res;
  }
  #readV2<T>(read: (db: DatabaseSync) => T): T {
    return this.#healthy(() => this.store.withReadDb((db, v) => (db && v >= 2 ? read(db) : withMemoryHealthDb(read))));
  }
  assertTrainingWrite(actor?: P.AppleHealthProfileActor) {
    this.#assertWritable();
    this.assertHealthy();
    if (actor === "agent" && (!this.#config.enabled || !this.#config.aiAccessEnabled || this.#extConfig.sourceState === "owner_paused")) {
      throw storeErr(403, "health_agent_access_disabled");
    }
  }
  #authorizedWrite<T>(opts: ProfileWriteOptions, write: (db: DatabaseSync, epoch: number) => T) {
    this.assertTrainingWrite(opts.actor);
    return this.store.withWriteTransaction((db, { clearEpoch }) => {
      this.assertTrainingWrite(opts.actor);
      return write(db, clearEpoch);
    }, { expectedClearEpoch: opts.expectedClearEpoch ?? this.getClearState().clearEpoch });
  }

  getProfile(opts?: AppleHealthProfileReadOptions): P.AppleHealthProfile { return this.#readV2((db) => readHealthProfile(db, opts)); }
  updateProfile(patch: P.AppleHealthProfilePatchRequest, opts: ProfileWriteOptions = {}) {
    return this.#authorizedWrite(opts, (db) => updateSubjectiveProfile(db, patch, { actor: opts.actor, now: this.#now() }));
  }
  rollbackProfile(request: P.AppleHealthProfileRollbackRequest, opts: ProfileWriteOptions = {}) {
    return this.#authorizedWrite(opts, (db) => rollbackSubjectiveProfile(db, request, { actor: opts.actor, now: this.#now() }));
  }
  #allowedBaselineMetrics(metrics: readonly P.AppleHealthBaselineMetric[] = P.APPLE_HEALTH_BASELINE_METRICS) {
    const cats = this.getEffectiveAllowedCategories();
    return metrics.filter((m) => cats.includes(BASELINE_CATEGORY[m]));
  }
  getBaselines(opts: { asOfDate?: string; metrics?: readonly P.AppleHealthBaselineMetric[]; days?: number } = {}): P.AppleHealthBaselines {
    return this.#readV2((db) => queryHealthBaselines(db, { ...opts, metrics: this.#allowedBaselineMetrics(opts.metrics) }));
  }
  getDigest(date?: string): DailyHealthDigest {
    const resolved = date ?? this.getCoverage().latestDate ?? dayStr(this.#now());
    return this.#readV2((db) => buildDailyHealthDigest(db, resolved, this.getEffectiveAllowedCategories()));
  }
  queryTrainingLogs(query?: P.HealthTrainingLogsQuery) { return this.#readV2((db) => queryTrainingLogs(db, query)); }
  getTrainingSession(id: string) { return this.#readV2((db) => getTrainingSessionById(db, id)); }
  getTrainingSessionsForWorkout(uuid: string) { return this.#readV2((db) => getTrainingSessionsForWorkout(db, uuid)); }

  #trainingWrite<T>(opts: TrainingWriteOptions, write: (db: DatabaseSync, now: number) => { result: T; dates: string[]; createdIds?: string[]; linkCount?: number }) {
    return this.#trackPostCommit(this.#authorizedWrite(opts, (db, clearEpoch) => {
      const now = this.#now();
      return finalizeTrainingWrite(db, opts, clearEpoch, now, write(db, now));
    }).then(({ result, clearEpoch, events }) => {
      if (events.length || (opts.isBackfill && opts.suppressProactiveEvents)) {
        this.#dispatch(events, { kind: "training", clearEpoch, isBackfill: !!opts.isBackfill, suppressProactiveEvents: !!opts.suppressProactiveEvents });
      }
      return result;
    }), false);
  }

  attachTrainingExtractor(extractor: HealthTrainingExtractManager, opts?: Pick<StartExtractJobContext, "canSendToModel">): void {
    if (this.#trainingExtractor !== extractor) this.#trainingExtractor?.cancelAll();
    this.#trainingExtractor = extractor;
    this.#canSendExtractToModel = opts?.canSendToModel;
  }
  #requireExtractor() {
    if (!this.#trainingExtractor) throw new HealthTrainingExtractError(503, "extract_unavailable", "Training extraction is not configured.");
    return this.#trainingExtractor;
  }
  async startTrainingExtract(input: P.TrainingExtractRequest): Promise<P.TrainingExtractJobStatus> {
    this.assertHealthy();
    const extractor = this.#requireExtractor(), lifetime = this.#extractLifetime, { consentRevision } = this.#extConfig;
    const getCurrentClearEpoch = () => {
      if (this.#closed || extractor !== this.#trainingExtractor) throw new HealthTrainingExtractError(503, "extract_unavailable");
      if (lifetime.clearing || lifetime !== this.#extractLifetime) throw new HealthTrainingExtractError(409, "health_cleared");
      return this.getClearState().clearEpoch;
    };
    return extractor.startExtractJob(input, {
      clearEpoch: getCurrentClearEpoch(), getCurrentClearEpoch, canSendToModel: this.#canSendExtractToModel,
      verifyConsent: () => ({
        enabled: !this.isDegraded() && this.#config.enabled,
        aiAccessEnabled: this.#config.aiAccessEnabled && consentRevision === this.#extConfig.consentRevision,
      }),
    });
  }
  getTrainingExtractJob(jobId: string): P.TrainingExtractJobStatus | null { return this.isDegraded() ? null : this.#trainingExtractor?.getJob(jobId) ?? null; }
  async confirmTrainingExtract(jobId: string, opts: TrainingOwner & { overrides?: Partial<P.HealthTrainingSessionInput>; idempotencyKey?: string }) {
    this.assertHealthy();
    this.#assertWritable();
    const extractor = this.#requireExtractor(), expectedClearEpoch = this.getClearState().clearEpoch;
    return extractor.confirmExtractJob({
      jobId, expectedClearEpoch, getCurrentClearEpoch: () => this.getClearState().clearEpoch, overrides: opts.overrides, idempotencyKey: opts.idempotencyKey,
      persist: (session, { idempotencyKey }) => this.createTrainingSession({ ...session, idempotencyKey }, { actor: opts.actor, expectedClearEpoch }),
    });
  }

  async importTrainingFile(input: ParseTrainingImportFileInput, principal: TrainingOwner): Promise<P.TrainingFileImportResponse> {
    this.assertHealthy();
    this.#assertWritable();
    const assertEnabled = () => { if (!this.#config.enabled) throw storeErr(409, "apple_health_disabled", "Apple Health 同步未启用。"); };
    assertEnabled();
    const parsed = parseTrainingImportFile(input), clearEpoch = this.getClearState().clearEpoch;
    const res: P.TrainingFileImportResponse = {
      ok: true, importId: parsed.importId, format: parsed.format, source: parsed.source, errors: parsed.errors,
      importedSessions: 0, updatedSessions: 0, skippedSessions: 0, fusedWorkouts: 0, sessionIds: [],
    };
    if (!parsed.sessions.length) return P.TrainingFileImportResponseSchema.parse(res);
    return this.#trainingWrite({ ...principal, expectedClearEpoch: clearEpoch, isBackfill: true, suppressProactiveEvents: true }, (db, now) => {
      assertEnabled();
      return importTrainingBatch(db, parsed, res, now);
    });
  }
  createTrainingSession(input: P.HealthTrainingLogCreate, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const dates = prevTrainingDates(db, input), result = upsertTrainingSession(db, input, { ...opts, now });
      return { result, dates: result.replayed ? [] : [...dates, result.session.localDate], createdIds: result.created ? [result.session.id] : [], linkCount: result.session.workoutLinks.length };
    });
  }
  updateTrainingSession(id: string, patch: P.HealthTrainingLogUpdate, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const dates = prevTrainingDates(db, { id }), result = updateTrainingSession(db, id, patch, { ...opts, now });
      return { result, dates: result.replayed ? [] : [...dates, result.session.localDate], linkCount: result.session.workoutLinks.length };
    });
  }
  deleteTrainingSession(id: string, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const result = deleteTrainingSession(db, id, { ...opts, now });
      return { result, dates: result.affectedDates };
    });
  }
  fuseWorkout(request: P.HealthWorkoutFusionRequest, opts: TrainingWriteOptions = {}) {
    return this.#trainingWrite(opts, (db, now) => {
      const result = setManualWorkoutFusion(db, { ...request, idempotencyKey: opts.idempotencyKey ?? request.idempotencyKey }, now);
      const dates = result.replayed ? []
        : db.prepare("SELECT local_date FROM health_training_sessions WHERE id=? UNION SELECT local_date FROM health_workouts WHERE hk_uuid=?")
            .all(request.sessionId, request.workoutHkUuid).map((r) => String(r.local_date));
      return { result, dates, linkCount: result.linkedWorkoutUuids.length };
    });
  }

  attachXunjiConnector(connector: XunjiConnector | undefined): void {
    if (this.#xunji === connector) return;
    const stopped = this.#xunji?.stop();
    this.#xunji = connector;
    this.#backfillProgressDays = 0;
    this.#retiringXunji = Promise.all([this.#retiringXunji, stopped]).then(async () => {
      if (!this.#closed && !this.isDegraded() && this.#xunji === connector) await connector?.start();
    }).catch(() => console.warn("[AppleHealth] Could not start training source."));
  }
  readXunjiSyncState() { return this.#readV2((db) => readTrainingSyncState(db, "xunji")); }
  writeXunjiSyncState(patch: TrainingSyncStatePatch, expectedClearEpoch = this.getClearState().clearEpoch) {
    return this.#authorizedWrite({ expectedClearEpoch }, (db) => upsertTrainingSyncState(db, "xunji", patch));
  }
  getXunjiStatus() {
    const rt = this.#xunji?.getStatus();
    return toXunjiSyncStatus(this.readXunjiSyncState(), {
      maskedKeyHint: rt?.maskedHint?.replace(/^xjllm_/i, ""), backfillInProgress: rt?.backfillRunning,
      ...(rt?.backfillRunning && { backfillProgressDays: this.#backfillProgressDays, backfillTotalDays: Math.max(0, (rt.config?.backfillDays ?? 30) - 1) }),
    });
  }
  async #requireXunji(actor?: P.AppleHealthProfileActor) {
    await this.#retiringXunji;
    this.assertTrainingWrite(actor);
    if (!this.#xunji) throw new XunjiConnectorError("xunji_read_only");
    return this.#xunji;
  }
  async #changeXunji(fn: (c: XunjiConnector) => Promise<unknown>) {
    const c = await this.#requireXunji();
    this.#backfillProgressDays = 0;
    await fn(c);
    return this.getXunjiStatus();
  }
  configureXunji(input: P.XunjiConfigInput) { return this.#changeXunji((c) => c.configureAndValidate(P.XunjiConfigInputSchema.parse(input))); }
  disconnectXunji() { return this.#changeXunji((c) => c.disconnect()); }
  async syncXunji(opts: ProfileWriteOptions & { localDate?: string; force?: boolean } = {}) {
    const c = await this.#requireXunji(opts.actor);
    this.#currentEpoch(opts.expectedClearEpoch);
    const r = opts.localDate ? await c.syncDateOnDemand(opts.localDate, { force: opts.force }) : await c.syncNow();
    return { ok: r.ok, skipped: !r.ok, reason: r.ok ? undefined : r.reason, sessionCount: r.ok ? r.sessionCount : 0, status: this.getXunjiStatus() };
  }
  async commitXunjiSessions(input: { localDate: string; sessions: readonly XunjiParsedSession[]; isBackfill: boolean; expectedClearEpoch: number }) {
    const result = await this.#trainingWrite({ ...input, suppressProactiveEvents: this.#watchAlignment.getStore() }, (db, now) => commitXunjiBatch(db, input.sessions, now));
    if (input.isBackfill) this.#backfillProgressDays++;
    return result;
  }

  onCommit(listener: CommitListener) {
    this.#commitListeners.add(listener);
    return () => { this.#commitListeners.delete(listener); };
  }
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
    await this.#sourcesChanged(summary.kind === "ingest" ? summary.sourceDeviceId : undefined);
    if (summary.kind === "ingest" && !summary.suppressProactiveEvents && !summary.isBackfill && summary.newWorkoutUuids.length && this.#xunji) {
      await this.#alignWatchWorkouts(this.#xunji, summary.newWorkoutUuids).catch(() => console.warn("[AppleHealth] Training alignment unavailable."));
    }
    const events = summary.kind === "clear" ? [] : await this.store.withWriteTransaction(
      (db) => refreshHealthDerived(db, summary, this.#now(), this.#allowedBaselineMetrics()),
      { expectedClearEpoch: summary.clearEpoch },
    );
    this.#dispatch(events, summary);
  }
  async #alignWatchWorkouts(connector: XunjiConnector, uuids: string[]) {
    const st = connector.getStatus();
    if (!st.enabled || !st.connected || !this.#config.enabled || this.#extConfig.sourceState !== "receiving"
      || !this.getEffectiveAllowedCategories().includes("workouts")) return;
    const rows = this.#readV2((db) => db.prepare(`SELECT local_date,activity_type FROM health_workouts WHERE hk_uuid IN ${IN_JSON} ORDER BY local_date DESC`).all(JSON.stringify(uuids)));
    const days = new Set(rows.filter((r) => isActivityCompatibleForFusion("strength", String(r.activity_type))).map((r) => String(r.local_date)));
    if (!days.size) return;
    const pull = this.#watchAlignment.run(true, () => Promise.allSettled([...days].slice(0, 3).map((d) => connector.syncDateOnDemand(d))));
    let timer: NodeJS.Timeout | undefined;
    try {
      const wait = new Promise<void>((r) => { timer = setTimeout(r, Math.min(90_000, this.#options.xunjiAlignTimeoutMs ?? 15_000)); });
      await Promise.race([pull, wait]);
    } finally {
      clearTimeout(timer);
    }
  }
  #withCommit<T>(write: () => Promise<T>): Promise<T> {
    const op: { summary?: AppleHealthCommitSummary } = {};
    return this.#trackPostCommit(this.#operation.run(op, write).then(async (res) => {
      if (op.summary) await this.#postCommit(op.summary);
      return res;
    }), false);
  }
  ingest(id: string, batch: P.AppleHealthSyncBatchV2, assertPairing?: () => void): Promise<P.AppleHealthSyncBatchResponseV2>;
  ingest(id: string, batch: P.AppleHealthSyncBatch, assertPairing?: () => void): Promise<P.AppleHealthSyncBatchResponse>;
  async ingest(id: string, batch: P.AppleHealthSyncBatch | P.AppleHealthSyncBatchV2, assertPairing?: () => void) {
    this.assertHealthy();
    const policy = () => (assertPairing?.(), this.#ingestPolicy());
    this.#activeIngests++;
    try { return await this.#withCommit(() => this.store.ingest(id, batch as P.AppleHealthSyncBatchV2, policy)); }
    finally { this.#activeIngests--; }
  }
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
    } finally {
      if (lifetime) lifetime.clearing = false;
    }
  }
  async deleteSource(sourceDeviceId: string) {
    this.#assertWritable();
    this.assertHealthy();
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
    } finally {
      this.#erasure = undefined;
    }
  }
  #assertWritable() {
    if (this.#degradedReason === "health_starting") this.assertHealthy();
    if (this.#closed || !this.#options.canWrite()) throw storeErr(503, "health_unavailable", "The Hub cannot currently modify health data.");
    if (this.#erasure) throw storeErr(409, "health_clear_in_progress");
  }
  #ingestPolicy(xmlImport = false) {
    this.#assertWritable();
    this.assertHealthy();
    if (!this.#config.enabled || this.#extConfig.sourceState !== "receiving") throw storeErr(409, "health_source_disabled");
    return xmlImport && this.#legacyImportPolicy ? this.#config : { ...this.#config, extAllowedCategories: this.#extConfig.extAllowedCategories };
  }
  async close() {
    this.#closed = true;
    this.#trainingExtractor?.cancelAll();
    clearInterval(this.#timer);
    try {
      await Promise.all([this.#xunji?.stop(), this.#retiringXunji]);
      await this.#erasure;
      await this.#imports.close();
      await this.#configQueue.drain();
      await this.drainPostCommit();
    } finally {
      await this.store.close();
    }
  }
}
