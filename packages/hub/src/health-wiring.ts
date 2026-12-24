import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineExtension, defineTask, type ConversationId, type Harness } from "@earendil-works/pi-durable";
import { redactSensitiveText, type AppleHealthExtConfig, type AppleHealthOwnerConfig } from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantProactiveWakeService } from "./assistant-proactive.js";
import { AssistantDoc, ensureAssistantState, isAssistantSourceEnabled } from "./assistant-state.js";
import { AppleHealthService, hasDeliveredCanonicalSessionWake, type AppleHealthServiceOptions } from "./connectors/apple-health-service.js";
import { AppleHealthStoreError } from "./connectors/apple-health-store.js";
import {
  HealthTrainingExtractManager, TRAINING_EXTRACT_ALLOWED_MIMES, TRAINING_EXTRACT_MAX_IMAGE_BYTES,
  type HealthTrainingExtractManagerOptions,
} from "./connectors/health-training-extract.js";
import type { TrainingSyncStateRecord } from "./connectors/health-training-store.js";
import {
  createSqliteHealthEventLogPort, HealthWatchBridge, verifyHealthSourceEventsFromDb,
  type CommittedHealthWatchEvent, type HealthEventLogPort,
} from "./connectors/health-watch-bridge.js";
import { XunjiConnector, type XunjiConnectorOptions, type XunjiSyncStateRecord } from "./connectors/xunji-connector.js";
import { isRecord } from "./core/validation.js";
import { KeyedSerialQueue } from "./hub-delivery-coordinator.js";
import type { AcpMainBrainRelayDispatch } from "./chat-control.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import { createMainCheckinScheduler, KuloMainCheckinsDoc } from "./main-checkin-scheduler.js";
import { createMainCheckinToolsExtension } from "./tools-assistant.js";
import { createHealthToolsExtension } from "./tools-health.js";
import { createHealthWriteToolsExtension } from "./tools-health-write.js";
import type { KuloUploadStore } from "./uploads.js";

export type { MainCheckinScheduler } from "./main-checkin-scheduler.js";

export function createHubHealthConfigPersistence(harness: Harness, revokePlans?: () => Promise<void>) {
  const save = (config?: AppleHealthOwnerConfig, ext?: AppleHealthExtConfig) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      const before = isAssistantSourceEnabled(doc, "apple-health");
      const categories = [...(doc.appleHealth?.allowedCategories ?? [])];
      const extra = [...(doc.appleHealthExt?.extAllowedCategories ?? [])];
      if (config) doc.appleHealth = config;
      if (ext) doc.appleHealthExt = ext;
      doc.revision += 1;
      return before && (!isAssistantSourceEnabled(doc, "apple-health") ||
        categories.some((k) => !doc.appleHealth?.allowedCategories.includes(k)) ||
        extra.some((k) => !doc.appleHealthExt?.extAllowedCategories.includes(k)));
    }, BACKGROUND_CONTEXT).then(async (lost) => { if (lost) await revokePlans?.(); });
  return {
    saveConfig: (c: AppleHealthOwnerConfig) => save(c),
    saveExtConfig: (e: AppleHealthExtConfig) => save(undefined, e),
    saveConfigs: (c: AppleHealthOwnerConfig, e: AppleHealthExtConfig) => save(c, e),
  };
}

type HubXunjiOptions = Omit<XunjiConnectorOptions, "store" | "getClearEpoch" | "isEnabled" | "isWorkoutsAllowed">;
const AUTH_STATES = new Set(["unconfigured", "ok", "reauth_required", "origin_mismatch"]);

function toConnectorSyncState(rec: TrainingSyncStateRecord | null): XunjiSyncStateRecord | undefined {
  if (!rec) return undefined;
  const cfg = rec.config ?? {}, counts = cfg.schemaDriftCounts, auth = cfg.authStatus;
  const authStatus = typeof auth === "string" && AUTH_STATES.has(auth)
    ? auth as NonNullable<XunjiSyncStateRecord["config"]>["authStatus"]
    : rec.vaultRef ? "ok" : "unconfigured";
  const persisted = isRecord(counts)
    ? Object.entries(counts).filter((p): p is [string, number] => Number.isSafeInteger(p[1]) && (p[1] as number) > 0)
    : [];
  return {
    enabled: rec.enabled, vaultRef: rec.vaultRef ?? undefined, boundOrigin: rec.boundOrigin ?? undefined,
    lastSyncedDate: rec.lastSyncedDate ?? undefined, lastSyncAt: rec.lastSyncAt ?? undefined, lastError: rec.lastError ?? undefined,
    consecutiveAuthFails: rec.consecutiveAuthFails, schemaDriftCount: rec.schemaDriftCount,
    schemaDriftKeys: { ...Object.fromEntries(rec.schemaDriftKeys.map((k) => [k, 1])), ...Object.fromEntries(persisted) },
    config: {
      authStatus, baseUrl: typeof cfg.baseUrl === "string" ? cfg.baseUrl : undefined,
      timezone: typeof cfg.timezone === "string" ? cfg.timezone : undefined,
      backfillDays: typeof cfg.backfillDays === "number" ? cfg.backfillDays : undefined,
    },
  };
}

export function createHubXunjiConnector(appleHealth: AppleHealthService, options: HubXunjiOptions): XunjiConnector {
  const getClearEpoch = () => appleHealth.getClearState().clearEpoch;
  let readEpoch: number | undefined;
  return new XunjiConnector({
    ...options, getClearEpoch,
    isEnabled: () => !appleHealth.isDegraded() && appleHealth.getConfig().enabled && appleHealth.getExtConfig().sourceState === "receiving",
    isWorkoutsAllowed: () => appleHealth.getEffectiveAllowedCategories().includes("workouts"),
    store: {
      readSyncState() { readEpoch = getClearEpoch(); return toConnectorSyncState(appleHealth.readXunjiSyncState()); },
      async writeSyncState(s) {
        if (!s.vaultRef && !s.lastError && !s.config?.baseUrl && !appleHealth.readXunjiSyncState()) return;
        await appleHealth.writeXunjiSyncState({
          enabled: s.enabled, vaultRef: s.vaultRef ?? null, boundOrigin: s.boundOrigin ?? null,
          lastSyncedDate: s.lastSyncedDate ?? null, lastSyncAt: s.lastSyncAt ?? null, lastError: s.lastError ?? null,
          consecutiveAuthFails: s.consecutiveAuthFails, schemaDriftCount: s.schemaDriftCount,
          schemaDriftKeys: Object.keys(s.schemaDriftKeys), config: { ...s.config, schemaDriftCounts: s.schemaDriftKeys },
        }, readEpoch);
      },
      commitSessions: (input) => appleHealth.commitXunjiSessions(input),
    },
  });
}

type TrainingUploads = Pick<KuloUploadStore, "getUpload" | "readUploadBytes">;
type HubAppleHealthOptions = Omit<AppleHealthServiceOptions, "saveConfig" | "saveExtConfig" | "saveConfigs">
  & Pick<HubXunjiOptions, "rememberSecrets" | "redact"> & {
    vault?: HubXunjiOptions["vault"]; xunjiOptions?: Omit<HubXunjiOptions, "vault" | "canWrite" | "rememberSecrets" | "redact">;
    ambientModel?: Pick<AmbientModelService, "completeZeroToolMultimodalJson">;
    revokePlans?: () => Promise<void>;
    uploads?: TrainingUploads; resolveExtractAsset?: HealthTrainingExtractManagerOptions["resolveAsset"];
  };

export function createHubAppleHealthService(harness: Harness, options: HubAppleHealthOptions) {
  const {
    vault, rememberSecrets, redact, xunjiOptions, ambientModel, revokePlans,
    uploads, resolveExtractAsset, ...serviceOptions
  } = options;
  const service = new AppleHealthService({ ...serviceOptions, ...createHubHealthConfigPersistence(harness, revokePlans) });
  if (ambientModel) {
    const uploadResolver: HealthTrainingExtractManagerOptions["resolveAsset"] | undefined = uploads && ((assetId, signal) => {
      signal.throwIfAborted();
      const u = uploads.getUpload(assetId);
      if (!u || u.record.internalOnly || u.record.kind !== "image" || u.record.size > TRAINING_EXTRACT_MAX_IMAGE_BYTES) return null;
      const mimeType = TRAINING_EXTRACT_ALLOWED_MIMES.find((m) => m === u.record.mimeType);
      return mimeType ? { mimeType, data: uploads.readUploadBytes(u).toString("base64") } : null;
    });
    service.attachTrainingExtractor(new HealthTrainingExtractManager({
      // Only user-initiated extraction reaches here, after the manager's consent checks.
      completeMultimodalJson: (input) => {
        const { consentRevision } = service.getExtConfig();
        return ambientModel.completeZeroToolMultimodalJson(input, {
          canUseCloud: () => {
            const config = service.getConfig();
            return !service.isDegraded() && config.enabled && config.aiAccessEnabled &&
              service.getExtConfig().consentRevision === consentRevision;
          },
        });
      },
      resolveAsset: resolveExtractAsset ?? uploadResolver, now: serviceOptions.now,
    }));
  }
  if (vault) {
    service.attachXunjiConnector(createHubXunjiConnector(service, {
      now: serviceOptions.now, ...xunjiOptions, vault,
      canWrite: serviceOptions.canWrite, rememberSecrets, redact,
    }));
  }
  return service;
}

interface HubHealthExtensionDeps {
  recurring?: import("./recurring-plan.js").RecurringHost;
  available?: import("./ongoing-plan.js").PlanAuthority;
  getAppleHealth(): AppleHealthService; getHarness(): Harness;
  getRuntimeGates(): Pick<HubRuntimeGates, "isClosed" | "isRecovering" | "isHandoverBarrierActive" | "resumeIfNotRecovering"> | undefined;
  queueChat<T>(topicId: string, work: () => Promise<T>): Promise<T>;
  inspectLark?: (since: number, until: number) => Promise<import("./connectors/lark-connector.js").LarkCheckinObservation | undefined>;
  resolveWatchedTopic(topicId: string, ctx: Context): Promise<{ conversation: { id: ConversationId } }>;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, ctx: Context) => Promise<unknown> | void;
  redact(text: string): string;
}

export function createHubHealthExtensions(deps: HubHealthExtensionDeps) {
  const mainCheckins = createMainCheckinScheduler({
    recurring: deps.recurring,
    get harness() { return deps.getHarness(); },
    isClosed: () => deps.getRuntimeGates()?.isClosed() ?? true,
    isRecovering: () => deps.getRuntimeGates()?.isRecovering() ?? true,
    canMutateState: () => deps.getRuntimeGates()?.isHandoverBarrierActive() === false,
    redact: (text) => deps.redact(redactSensitiveText(text)), queueChat: deps.queueChat, inspectLark: deps.inspectLark, available: deps.available,
    ensureConversationWatched: async (topicId, boundId, ctx) => {
      if (Number((await deps.resolveWatchedTopic(topicId, ctx)).conversation.id) !== boundId) throw new Error("The check-in topic binding changed.");
    },
    resumeIfNotRecovering: () => deps.getRuntimeGates()?.resumeIfNotRecovering(),
    onAcpMainBrainRelay: deps.onAcpMainBrainRelay,
  });
  const orchestratorExtensions = [
    createHealthToolsExtension(deps.getAppleHealth), createHealthWriteToolsExtension(deps.getAppleHealth, deps.redact),
    createMainCheckinToolsExtension(() => mainCheckins),
  ];
  const def = mainCheckins.task.definition;
  const guardedTask = defineTask({
    ...def,
    phases: {
      async wait(task, runtime, context) {
        if (deps.getRuntimeGates()?.isRecovering() === false && deps.getAppleHealth().isDegraded()) {
          const plan = (await runtime.snapshot(KuloMainCheckinsDoc, context))?.checkins[task.input.checkinId];
          if (plan?.domain === "health" && plan.enabled && plan.version === task.input.planVersion) {
            const { checkpoint } = task.state;
            await runtime.commit(() => ({ status: "sleeping", until: Math.max(checkpoint.scheduledAtMs, runtime.now() + 30_000), checkpoint }), context);
            return;
          }
        }
        await def.phases.wait(task, runtime, context);
      },
    },
  } satisfies typeof def);
  return {
    mainCheckins,
    orchestratorExtensions,
    registryExtensions: [...orchestratorExtensions, defineExtension({ ...mainCheckins.extension, tasks: [guardedTask, mainCheckins.pauses.task] })],
  };
}

interface StoreEventLog extends HealthEventLogPort { reset(): void; flush(): Promise<void> }

export function createSqliteStoreHealthEventLogPort(appleHealth: AppleHealthService): StoreEventLog {
  const { store } = appleHealth, publishing = new Map<string, { epoch: number; revision: number }>(), pending = new Set<Promise<void>>();
  return {
    isEpochCurrent: (epoch) => !appleHealth.isDegraded() && store.getClearState().clearEpoch <= epoch,
    hasDelivered(eventKey, minRevision) {
      appleHealth.assertHealthy();
      const cached = publishing.get(eventKey);
      if (cached && cached.epoch === store.getClearState().clearEpoch && cached.revision >= minRevision) return true;
      return store.withReadDb((db, v) => Boolean(db && v >= 2 && createSqliteHealthEventLogPort(() => db).hasDelivered(eventKey, minRevision)));
    },
    recordDelivered(entry) {
      if (appleHealth.isDegraded() || store.getClearState().clearEpoch !== entry.clearEpoch) return;
      const prior = publishing.get(entry.eventKey);
      if (prior && prior.epoch === entry.clearEpoch && prior.revision >= entry.notifiedRevision) return;
      const receipt = { epoch: entry.clearEpoch, revision: entry.notifiedRevision };
      publishing.set(entry.eventKey, receipt);
      const write = store
        .withWriteTransaction((db) => createSqliteHealthEventLogPort(() => db).recordDelivered(entry), { expectedClearEpoch: entry.clearEpoch })
        .catch((err: unknown) => {
          if (!(err instanceof AppleHealthStoreError && err.body.error === "clear_epoch_mismatch")) {
            console.warn("[AppleHealth] Could not persist a watch notification receipt.");
          }
        })
        .finally(() => { if (publishing.get(entry.eventKey) === receipt) publishing.delete(entry.eventKey); pending.delete(write); });
      pending.add(write);
    },
    reset: () => publishing.clear(),
    async flush() { await Promise.all(pending); },
  };
}

export function bindHubHealthWatchBridge(deps: {
  appleHealth: AppleHealthService; harness: Harness;
  proactiveWake: Pick<AssistantProactiveWakeService, "executeWake"> & Partial<Pick<AssistantProactiveWakeService, "reconcilePendingDeliveries">>;
}) {
  const { appleHealth } = deps, eventLog = createSqliteStoreHealthEventLogPort(appleHealth), workoutDeliveries = new KeyedSerialQueue();
  const bridge = new HealthWatchBridge({ harness: deps.harness, eventLog, executeWake: (input) => deps.proactiveWake.executeWake(input) });
  const deliver = (event: CommittedHealthWatchEvent) => {
    if (!("canonicalSessionId" in event)) return bridge.handleCommittedEvent(event);
    const { clearEpoch, canonicalSessionId } = event;
    return workoutDeliveries.enqueue(`${clearEpoch}:${canonicalSessionId}`, async () => {
      if (appleHealth.isDegraded() || appleHealth.getClearState().clearEpoch !== clearEpoch) return;
      if (appleHealth.store.withReadDb((db, v) => db && v >= 2 && hasDeliveredCanonicalSessionWake(db, clearEpoch, canonicalSessionId))) return;
      try { await bridge.handleCommittedEvent(event); } finally { await eventLog.flush(); }
    });
  };
  const unsubscribe = appleHealth.onCommit((events, summary) => {
    if (summary.kind === "clear") { eventLog.reset(); return; }
    if (summary.suppressProactiveEvents || summary.isBackfill || appleHealth.isDegraded()) return;
    return Promise
      .all(events.map((e) => deliver(e).catch(() => console.warn("[AppleHealth] Could not deliver a committed watch event."))))
      .then(() => eventLog.flush());
  });
  const unsubReady = appleHealth.onReady(() =>
    deps.proactiveWake.reconcilePendingDeliveries?.().catch(() => {}),
  );
  return {
    bridge,
    verifySourceEvents: async (
      ids: readonly string[],
      versions?: Readonly<Record<string, string>>,
      context?: { situationKey?: string; ruleIds?: readonly string[]; sourceEpochs?: Readonly<Record<string, string>> },
    ): Promise<"alive" | "deleted" | "unavailable"> => {
      await eventLog.flush();
      if (appleHealth.isDegraded()) return "unavailable";
      let currentEpoch: number;
      try {
        currentEpoch = appleHealth.getClearState().clearEpoch;
      } catch {
        return "unavailable";
      }
      return appleHealth.store.withReadDb((db, v) => {
        if (!db) return "unavailable";
        return verifyHealthSourceEventsFromDb(db, v, currentEpoch, ids, versions, context) ? "alive" : "deleted";
      }) ?? "unavailable";
    },
    async close() { unsubReady(); await appleHealth.drainPostCommit(); unsubscribe(); await eventLog.flush(); },
  };
}
