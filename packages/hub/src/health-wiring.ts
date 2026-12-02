import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineExtension, defineTask, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { redactSensitiveText, type AppleHealthExtConfig, type AppleHealthOwnerConfig } from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantProactiveWakeService } from "./assistant-proactive-wake.js";
import { AssistantDoc, ensureAssistantState } from "./assistant-state.js";
import { AppleHealthService, hasDeliveredCanonicalSessionWake, type AppleHealthServiceOptions } from "./connectors/apple-health-service.js";
import { AppleHealthStoreError } from "./connectors/apple-health-store.js";
import {
  HealthTrainingExtractManager, TRAINING_EXTRACT_ALLOWED_MIMES, TRAINING_EXTRACT_MAX_IMAGE_BYTES,
  type HealthTrainingExtractManagerOptions,
} from "./connectors/health-training-extract.js";
import type { TrainingSyncStateRecord } from "./connectors/health-training-store.js";
import { createSqliteHealthEventLogPort, HealthWatchBridge, type CommittedHealthWatchEvent, type HealthEventLogPort } from "./connectors/health-watch-bridge.js";
import { XunjiConnector, type XunjiConnectorOptions, type XunjiSyncStateRecord } from "./connectors/xunji-connector.js";
import { KeyedSerialQueue } from "./hub-delivery-coordinator.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import { createMainCheckinScheduler, KuloMainCheckinsDoc } from "./main-checkin-scheduler.js";
import { createMainCheckinToolsExtension } from "./tools-assistant-watch.js";
import { createHealthToolsExtension } from "./tools-health.js";
import { createHealthWriteToolsExtension } from "./tools-health-write.js";
import type { KuloUploadStore } from "./uploads.js";

export type { MainCheckinScheduler } from "./main-checkin-scheduler.js";

export function createHubHealthConfigPersistence(harness: Harness) {
  async function save(config?: AppleHealthOwnerConfig, ext?: AppleHealthExtConfig): Promise<void> {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      if (config) doc.appleHealth = config;
      if (ext) doc.appleHealthExt = ext;
      doc.revision += 1;
    }, BACKGROUND_CONTEXT);
  }
  return {
    saveConfig: (config: AppleHealthOwnerConfig) => save(config),
    saveExtConfig: (ext: AppleHealthExtConfig) => save(undefined, ext),
    saveConfigs: (config: AppleHealthOwnerConfig, ext: AppleHealthExtConfig) => save(config, ext),
  };
}

type HubXunjiOptions = Omit<XunjiConnectorOptions, "store" | "getClearEpoch" | "isEnabled" | "isWorkoutsAllowed">;

function connectorSyncState(record: TrainingSyncStateRecord | null): XunjiSyncStateRecord | undefined {
  if (!record) return undefined;
  const config = record.config ?? {}, counts = config.schemaDriftCounts, auth = config.authStatus;
  const authStatus = auth === "unconfigured" || auth === "ok" || auth === "reauth_required" || auth === "origin_mismatch"
    ? auth : record.vaultRef ? "ok" : "unconfigured";
  // Older records only have the list of observed keys. New records retain each frequency.
  const schemaDriftKeys = Object.fromEntries(record.schemaDriftKeys.map(key => [key, 1]));
  const persistedCounts = counts && typeof counts === "object" && !Array.isArray(counts)
    ? Object.entries(counts).filter((pair): pair is [string, number] => Number.isSafeInteger(pair[1]) && pair[1] > 0) : [];
  return {
    enabled: record.enabled, vaultRef: record.vaultRef ?? undefined, boundOrigin: record.boundOrigin ?? undefined,
    lastSyncedDate: record.lastSyncedDate ?? undefined, lastSyncAt: record.lastSyncAt ?? undefined,
    lastError: record.lastError ?? undefined, consecutiveAuthFails: record.consecutiveAuthFails,
    schemaDriftCount: record.schemaDriftCount, schemaDriftKeys: { ...schemaDriftKeys, ...Object.fromEntries(persistedCounts) },
    config: { authStatus, baseUrl: typeof config.baseUrl === "string" ? config.baseUrl : undefined,
      timezone: typeof config.timezone === "string" ? config.timezone : undefined,
      backfillDays: typeof config.backfillDays === "number" ? config.backfillDays : undefined },
  };
}

export function createHubXunjiConnector(appleHealth: AppleHealthService, options: HubXunjiOptions): XunjiConnector {
  const getClearEpoch = () => appleHealth.getClearState().clearEpoch;
  // The connector serializes reads and writes. Keep the read epoch across awaits so a reset
  // cannot publish the pre-clear cursor or credentials metadata into the new generation.
  let readEpoch: number | undefined;
  return new XunjiConnector({ ...options, getClearEpoch,
    isEnabled: () => !appleHealth.isDegraded() && appleHealth.getConfig().enabled && appleHealth.getExtConfig().sourceState === "receiving",
    isWorkoutsAllowed: () => appleHealth.getEffectiveAllowedCategories().includes("workouts"),
    store: {
      readSyncState() {
        readEpoch = getClearEpoch();
        return connectorSyncState(appleHealth.readXunjiSyncState());
      },
      async writeSyncState(state) {
        // onClearAll resets its in-memory cursor even when erasure removed the entire table row.
        if (!state.vaultRef && !state.lastError && !state.config?.baseUrl && !appleHealth.readXunjiSyncState()) return;
        await appleHealth.writeXunjiSyncState({
          enabled: state.enabled, vaultRef: state.vaultRef ?? null, boundOrigin: state.boundOrigin ?? null,
          lastSyncedDate: state.lastSyncedDate ?? null, lastSyncAt: state.lastSyncAt ?? null, lastError: state.lastError ?? null,
          consecutiveAuthFails: state.consecutiveAuthFails, schemaDriftCount: state.schemaDriftCount,
          schemaDriftKeys: Object.keys(state.schemaDriftKeys), config: { ...state.config, schemaDriftCounts: state.schemaDriftKeys },
        }, readEpoch);
      },
      commitSessions: (input) => appleHealth.commitXunjiSessions(input),
    },
  });
}

type TrainingUploads = Pick<KuloUploadStore, "getUpload" | "readUploadBytes">;

function trainingUploadResolver(uploads: TrainingUploads): NonNullable<HealthTrainingExtractManagerOptions["resolveAsset"]> {
  return (assetId, signal) => {
    signal.throwIfAborted();
    const upload = uploads.getUpload(assetId);
    if (!upload || upload.record.internalOnly || upload.record.kind !== "image" || upload.record.size > TRAINING_EXTRACT_MAX_IMAGE_BYTES) return null;
    const mimeType = TRAINING_EXTRACT_ALLOWED_MIMES.find(mime => mime === upload.record.mimeType);
    if (!mimeType) return null;
    return { mimeType, data: uploads.readUploadBytes(upload).toString("base64") };
  };
}

type HubAppleHealthOptions = Omit<AppleHealthServiceOptions, "saveConfig" | "saveExtConfig" | "saveConfigs">
  & Pick<HubXunjiOptions, "rememberSecrets" | "redact"> & {
    vault?: HubXunjiOptions["vault"];
    xunjiOptions?: Omit<HubXunjiOptions, "vault" | "canWrite" | "rememberSecrets" | "redact">;
    ambientModel?: Pick<AmbientModelService, "completeZeroToolMultimodalJson">;
    uploads?: TrainingUploads;
    resolveExtractAsset?: HealthTrainingExtractManagerOptions["resolveAsset"];
    isAssistantCloudCapped?: () => boolean;
  };

export function createHubAppleHealthService(harness: Harness, options: HubAppleHealthOptions) {
  const { vault, rememberSecrets, redact, xunjiOptions, ambientModel, uploads, resolveExtractAsset, isAssistantCloudCapped, ...serviceOptions } = options;
  const service = new AppleHealthService({ ...serviceOptions, ...createHubHealthConfigPersistence(harness) });
  if (ambientModel) {
    const extractor = new HealthTrainingExtractManager({
      completeMultimodalJson: input => ambientModel.completeZeroToolMultimodalJson(input),
      resolveAsset: resolveExtractAsset ?? (uploads && trainingUploadResolver(uploads)),
      now: serviceOptions.now,
    });
    service.attachTrainingExtractor(extractor, {
      canSendToModel: () => ({ allowed: true, allowCloudFallback: !(isAssistantCloudCapped?.() ?? false) }),
    });
  }
  if (vault) service.attachXunjiConnector(createHubXunjiConnector(service, {
    now: serviceOptions.now, ...xunjiOptions, vault, canWrite: serviceOptions.canWrite, rememberSecrets, redact,
  }));
  return service;
}

interface HubHealthExtensionDeps {
  getAppleHealth(): AppleHealthService;
  getHarness(): Harness;
  getRuntimeGates(): Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive" | "resumeIfNotRecovering"> | undefined;
  queueChat<T>(topicId: string, work: () => Promise<T>): Promise<T>;
  resolveWatchedTopic(topicId: string, ctx: Context): Promise<{ conversation: { id: ConversationId } }>;
  redact(text: string): string;
}

export function createHubHealthExtensions(deps: HubHealthExtensionDeps) {
  // The scheduler task must be in the registry before opening its own Harness.
  const mainCheckins = createMainCheckinScheduler({
    get harness() { return deps.getHarness(); },
    isClosed: () => deps.getRuntimeGates()?.isClosed() ?? true,
    isRecovering: () => deps.getRuntimeGates()?.isRecovering() ?? true,
    canMutateState: () => deps.getRuntimeGates()?.isHandoverBarrierActive() === false,
    redact: (text) => deps.redact(redactSensitiveText(text)),
    queueChat: deps.queueChat,
    ensureConversationWatched: async (topicId, boundId, ctx) => {
      const watched = await deps.resolveWatchedTopic(topicId, ctx);
      if (Number(watched.conversation.id) !== boundId) throw new Error("The check-in topic binding changed.");
    },
    resumeIfNotRecovering: () => deps.getRuntimeGates()?.resumeIfNotRecovering(),
  });
  const orchestratorExtensions = [
    createHealthToolsExtension(deps.getAppleHealth),
    createHealthWriteToolsExtension(deps.getAppleHealth, deps.redact),
    createMainCheckinToolsExtension(() => mainCheckins),
  ];
  // Keep general schedules and plan management available while the private health store is quarantined.
  // Durable resolves executable phases by task name, including tasks created before promotion.
  const definition = mainCheckins.task.definition;
  const guardedTask = defineTask({
    ...definition,
    phases: {
      async wait(task, runtime, context) {
        if (deps.getRuntimeGates()?.isRecovering() === false && deps.getAppleHealth().isDegraded()) {
          const plans = await runtime.snapshot(KuloMainCheckinsDoc, context);
          const plan = plans?.checkins[task.input.checkinId];
          if (plan?.domain === "health" && plan.enabled && plan.version === task.input.planVersion) {
            const checkpoint = task.state.checkpoint;
            const until = Math.max(checkpoint.scheduledAtMs, runtime.now() + 30_000);
            await runtime.commit(() => ({ status: "sleeping", until, checkpoint }), context);
            return;
          }
        }
        await definition.phases.wait(task, runtime, context);
      },
    },
  } satisfies typeof definition);
  const schedulerExtension = defineExtension({ ...mainCheckins.extension, tasks: [guardedTask] });
  return { mainCheckins, orchestratorExtensions, registryExtensions: [...orchestratorExtensions, schedulerExtension] };
}

interface StoreEventLog extends HealthEventLogPort {
  reset(): void;
  flush(): Promise<void>;
}

export function createSqliteStoreHealthEventLogPort(appleHealth: AppleHealthService): StoreEventLog {
  const { store } = appleHealth;
  const publishing = new Map<string, { epoch: number; revision: number }>();
  const pending = new Set<Promise<void>>();
  return {
    isEpochCurrent: (epoch) => !appleHealth.isDegraded() && store.getClearState().clearEpoch <= epoch,
    hasDelivered(eventKey, minRevision) {
      appleHealth.assertHealthy();
      const cached = publishing.get(eventKey);
      if (cached && cached.epoch === store.getClearState().clearEpoch && cached.revision >= minRevision) return true;
      return store.withReadDb((db, version) => Boolean(db && version >= 2 && createSqliteHealthEventLogPort(() => db).hasDelivered(eventKey, minRevision)));
    },
    recordDelivered(entry) {
      if (appleHealth.isDegraded() || store.getClearState().clearEpoch !== entry.clearEpoch) return;
      const prior = publishing.get(entry.eventKey);
      if (prior && prior.epoch === entry.clearEpoch && prior.revision >= entry.notifiedRevision) return;
      const receipt = { epoch: entry.clearEpoch, revision: entry.notifiedRevision };
      publishing.set(entry.eventKey, receipt);
      const write = store.withWriteTransaction((db) => {
        createSqliteHealthEventLogPort(() => db).recordDelivered(entry);
      }, { expectedClearEpoch: entry.clearEpoch }).catch((error: unknown) => {
        if (!(error instanceof AppleHealthStoreError && error.body.error === "clear_epoch_mismatch")) {
          console.warn("[AppleHealth] Could not persist a watch notification receipt.");
        }
      }).finally(() => {
        if (publishing.get(entry.eventKey) === receipt) publishing.delete(entry.eventKey);
        pending.delete(write);
      });
      pending.add(write);
    },
    reset: () => publishing.clear(),
    async flush() { await Promise.all(pending); },
  };
}

export function bindHubHealthWatchBridge(deps: {
  appleHealth: AppleHealthService;
  harness: Harness;
  proactiveWake: Pick<AssistantProactiveWakeService, "executeWake">;
}) {
  const { appleHealth } = deps;
  const eventLog = createSqliteStoreHealthEventLogPort(appleHealth);
  const workoutDeliveries = new KeyedSerialQueue();
  const bridge = new HealthWatchBridge({
    harness: deps.harness, eventLog, executeWake: (input) => deps.proactiveWake.executeWake(input),
  });
  function deliver(event: CommittedHealthWatchEvent) {
    if (!("canonicalSessionId" in event)) return bridge.handleCommittedEvent(event);
    const { clearEpoch, canonicalSessionId } = event;
    // Two sources can commit the same session under different local dates before either wake has a receipt.
    return workoutDeliveries.enqueue(`${clearEpoch}:${canonicalSessionId}`, async () => {
      if (appleHealth.isDegraded() || appleHealth.getClearState().clearEpoch !== clearEpoch) return;
      const delivered = appleHealth.store.withReadDb((db, version) =>
        db && version >= 2 && hasDeliveredCanonicalSessionWake(db, clearEpoch, canonicalSessionId));
      if (delivered) return;
      try { await bridge.handleCommittedEvent(event); }
      finally { await eventLog.flush(); }
    });
  }
  const unsubscribe = appleHealth.onCommit((events, summary) => {
    if (summary.kind === "clear") { eventLog.reset(); return; }
    if (summary.suppressProactiveEvents || summary.isBackfill || appleHealth.isDegraded()) return;
    return Promise.all(events.map((event) => deliver(event).catch(() => {
      console.warn("[AppleHealth] Could not deliver a committed watch event.");
    }))).then(() => eventLog.flush());
  });
  return {
    bridge,
    async close() {
      await appleHealth.drainPostCommit();
      unsubscribe();
      await eventLog.flush();
    },
  };
}
