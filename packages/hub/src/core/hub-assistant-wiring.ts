import { affectedScheduleCount } from "../schedule-quiet.js";
import { assertQuietToolTurn, effectiveQuietHours, QuietPolicyError, saveQuietHours } from "../quiet-policy.js";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AmbientModelService } from "../ambient-model-service.js";
import { AssistantCoordinator, AssistantEchoSuppressor, AssistantSorter } from "../assistant-engine.js";
import { homeAssistantActionBinding, syncAssistantDeviceConnections } from "../assistant-device-connections.js";
import { KuloHttpError } from "./errors.js";
import { AssistantLedger } from "../assistant-ledger.js";
import { AssistantProactiveWakeService, submitWakeOrContextOnly } from "../assistant-proactive.js";
import { isCriticalSafetyAlert } from "../assistant-proactive-guard.js";
import {
  AssistantDoc, createWatchRuleInDoc, deleteWatchRuleInDoc, ensureAssistantState, isAssistantAppActive,
  listEffectiveWatchRules,  updateWatchRuleInDoc, type AssistantDurableState,
} from "../assistant-state.js";
import { BackstageBudgetDoc } from "../backstage-review.js";
import type { AcpMainBrainRelayDispatch, AcpMainBrainRelayTurnHandle } from "../chat-control.js";
import { CheckBackRuntime } from "../check-back-runtime.js";
import { HaLanAudioRelay } from "../connectors/ha-lan-audio.js";
import { GoalConvergenceDoc } from "../goal-convergence.js";
import { HomeAssistantService } from "../connectors/home-assistant.js";
import { LarkDeviceRouter } from "../connectors/lark-devices.js";
import { LarkConnectorService } from "../connectors/lark-connector.js";
import { SparkMailService } from "../connectors/spark-mail-service.js";
import { bindHubHealthWatchBridge, createHubAppleHealthService } from "../health-wiring.js";
import type { HubDeliveryCoordinator } from "../hub-delivery-coordinator.js";
import type { HubRuntimeGates } from "../hub-kernel-ports.js";
import type { HubTopicManager } from "../hub-topic-manager.js";
import { planError, planProblem, reasonText, watchSources, type PlanAuthority } from "../ongoing-plan.js";
import type { OngoingTasks } from "../ongoing-tasks.js";
import { PROACTIVE_WAKE_MAX_TURNS } from "../run-health-policy.js";
import { resolveScheduleCallerFromState, scheduleAuthorityDenied } from "../schedule-authority.js";
import * as S from "../settings.js";
import { storeBackground } from "../specialist-models.js";
import { authorizedBackground, subconsciousChoice } from "../subconscious-model.js";
import type { SpecialistServices } from "../specialist-services.js";
import { KuloStateDoc } from "../state.js";
import { SubconsciousTendingDoc } from "../subconscious-tending.js";
import type { AssistantWatchRuleHost } from "../tools-assistant.js";
import { isAssistantAvailable, resolveConversationAssistant } from "../topic-assistant.js";
import type { KuloVoiceCalls } from "../voice-calls.js";
import type { KuloVoiceService } from "../voice-service.js";
import {
  ensureWorkContinuityState, lookupProactivePreferencesCommand,
  reconcileProactivePreferencesPendingRecord, WorkContinuityDoc,
} from "../work-continuity.js";
import {
  ensureWorkHandoffState, executeWorkHandoff, lookupGrantAlias, MAX_MAINTENANCE_LOG,
  reconcilePendingOwnerWakes, validateAndVoidPendingWakeInDocs, WorkHandoffDoc,
  type KuloBackstageWakeEvent, type MemberImmediateWakeInstruction, type OwnerWakeCallbackResult, type ReconcilePendingOwnerWakesResult,
} from "../work-handoff.js";
import { executeAssistantPendingAction } from "./hub-confirmations.js";
import { isLoopbackEndpointUrl, type HubEventListener } from "./hub-extensions.js";
import type { ClusterDirtyKind } from "./hub-kernel.js";
import type { HubRuntime, HubRuntimeInit } from "./hub-runtime.js";
import { createHubSuperagentAssembly, type HubSuperagentAssembly } from "./hub-superagent-wiring.js";
import { recordBackgroundUsage } from "./hub-usage.js";
import { compact } from "./validation.js";

const BG = BACKGROUND_CONTEXT;

export interface HubAssistantWiringState {
  readonly quietDelivery: import("../quiet-delivery.js").HubQuietDelivery;
  readonly activeRootConversation: Conversation;
  readonly closed: boolean;
  readonly recovering: boolean;
  readonly acceptingNewWork: boolean;
  readonly handoverBarrierActive: boolean;
  readonly clusterHostContext?: { localNodeId: string; legacyLocalNodeId?: string };
  readonly lanHttpEndpointProvider?: () => { lanReachable: boolean; port: number } | undefined;
  readonly specialists?: SpecialistServices;
}

export interface HubAssistantWiringDeps {
  rt: HubRuntime;
  init: HubRuntimeInit;
  state: HubAssistantWiringState;
  delivery: HubDeliveryCoordinator;
  runtimeGates: HubRuntimeGates;
  assistantEchoSuppressor: AssistantEchoSuppressor;
  acpRelay: (relay: AcpMainBrainRelayDispatch, ctx: Context) => Promise<AcpMainBrainRelayTurnHandle | undefined>;
  emit: (fn: (l: HubEventListener) => void) => void;
  hasNotificationListeners: () => boolean;
  lazy: {
    topics: () => HubTopicManager;
    voice: () => KuloVoiceService;
    voiceCalls: () => KuloVoiceCalls;
    ongoingTasks: () => OngoingTasks;
  };
}

export interface HubAssistantAssembly {
  quietLarkBinding: (profile: string) => { deviceId: string; accountFingerprint: string; epoch: string } | undefined;
  assistantLedger: AssistantLedger;
  ambientModel: AmbientModelService;
  sparkMail: SparkMailService;
  larkConnector: LarkConnectorService;
  appleHealth: ReturnType<typeof createHubAppleHealthService>;
  haLanAudio: HaLanAudioRelay;
  homeAssistant: HomeAssistantService;
  available: PlanAuthority;
  asstShared: { canMutateState: () => boolean };
  assistantProactiveWake: AssistantProactiveWakeService;
  assistantCoordinator: AssistantCoordinator;
  assistantSorter: AssistantSorter;
  assistantWatchRules: AssistantWatchRuleHost;
  checkBackRuntime: CheckBackRuntime;
  superagent: HubSuperagentAssembly;
  reconcileOwnerWakes: (ctx?: Context) => Promise<ReconcilePendingOwnerWakesResult>;
  setBackstageWakeHandler: (handler: ((ev: KuloBackstageWakeEvent) => OwnerWakeCallbackResult) | undefined) => void;
  closeHealthBridge: () => Promise<void>;
}

export function createHubAssistantAssembly(deps: HubAssistantWiringDeps): HubAssistantAssembly {
  const { rt, init: p, state: _rt, delivery, runtimeGates, assistantEchoSuppressor, acpRelay, emit, lazy } = deps;
  const {
    config, envManager: em, harness, connectionManager: cm, uploads, models,
    providerId, defaultIdentityDir, mainWorkspaceDir, settingsStore: ss,
  } = p;
  const redact = (t: string) => cm.redact(t);
  const redactAsst = (t: string) => redact(P.redactSensitiveText(t));
  const live = () => ss.get();
  const dirty = (k: ClusterDirtyKind) => rt._notifyClusterDirty(k);
  const envs = () => em.listEnvs();
  const orchAgent = () => rt._resolveOrchestratorAgent();
  const logErr = (tag: string) => (e: unknown) => console.error(tag, redact(e instanceof Error ? e.message : String(e)));

  const assistantLedger = new AssistantLedger({ stateDir: config.stateDir });
  assistantLedger.setOnWrite(() => dirty("assistant"));
  const snapAsst = () => harness.snapshot(AssistantDoc, BG);
  assistantLedger.setHistoryAccess(async () => {
    const s = await snapAsst();
    return appId => isAssistantAppActive(s, appId);
  });
  const commitAsst = <T>(fn: (doc: AssistantDurableState) => T): Promise<T> =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      ensureAssistantState(doc);
      return fn(doc);
    }, BG);
  const patchAsst = (mutate: (doc: AssistantDurableState) => void) =>
    commitAsst((doc) => {
      mutate(doc);
      doc.revision += 1;
    });

  const ambientModel = new AmbientModelService({
    installed: { env: em, clients: () => live().externalClients },
    stateDir: config.stateDir, models, modelConfig: () => live().model, redact: redactAsst,
    defaultModel: async () => {
      // Use the same saved account as a new message in Kulo's current conversation.
      // An ACP selection cannot authorize a provider-based extraction.
      const main = await harness.commit(tx => resolveConversationAssistant(tx, Number(_rt.activeRootConversation.id)), BG);
      if (main.mainBrain || !main.defaultModel) return undefined;
      return { provider: main.defaultProvider?.trim() || providerId, modelId: main.defaultModel };
    },
    persistedConfig: async () => {
      const [st, doc] = await Promise.all([harness.snapshot(KuloStateDoc, BG), snapAsst()]);
      return st ? authorizedBackground(st, live(), doc?.backgroundModel) : { mode: "off", revision: doc?.backgroundModel.revision ?? 1 };
    },
    orchestrator: async () => {
      const state = await harness.snapshot(KuloStateDoc, BG);
      return state && subconsciousChoice(state, live());
    },
    onNeedsConsent: () => _rt.specialists?.offerBackground(),
    onUsage: (usage) => recordBackgroundUsage(harness, usage, models.getProvider(usage.provider)?.name).catch(logErr("[KuloUsage]")),
    saveConfig: async (next) => {
      await harness.commit(tx => storeBackground(tx, next, selection => rt._rt.topics.collaboration.pinLegacyBackground(tx, selection)), BG);
      await _rt.specialists?.bindingChanged();
    },
  });

  const sparkMail = new SparkMailService({
    sessionFor: id => rt.deviceConnections.sessionFor(id),
    listOnlineEnvs: envs, connections: () => cm.listDeviceConnections(), callConnector: (envId, req, timeoutMs, signal) => em.callConnector(envId, req, timeoutMs, signal),
    isEnabled: async () => Boolean((await snapAsst())?.spark?.enabled), redact: redactAsst,
  });
  const larkConfig = async () => (await snapAsst())?.lark ?? { enabled: false, selectedProfiles: [] };
  const devices = new LarkDeviceRouter({
    list: () => cm.listDeviceConnections(), register: (input) => cm.registerDevice(input), config: larkConfig,
    sessionFor: id => rt.deviceConnections.sessionFor(id),
    localDeviceId: () => rt._isLoopbackPaused() ? undefined : em.localEnvId, name: (id) => em.getEnvDescriptor(id)?.name,
    invoke: (id, request, timeout, signal) => em.callConnector(id, request, timeout, signal),
    ingest: (id, suffix, events) => rt._ingestInternalAssistantEvents("lark-cli", events, suffix, id),
  });
  const larkConnector = new LarkConnectorService({
    devices, runner: devices.runner, persistedConfig: larkConfig,
    saveConfig: (next) => patchAsst((doc) => {
      const prev = doc.lark;
      const prevSet = new Set(prev?.selectedProfiles ?? []), nextSet = new Set(next.selectedProfiles);
      const enabledChanged = Boolean(prev?.enabled) !== Boolean(next.enabled);
      const changed = new Set<string>();
      if (enabledChanged) {
        for (const prof of prevSet) changed.add(prof);
        for (const prof of nextSet) changed.add(prof);
      } else {
        for (const prof of prevSet) if (!nextSet.has(prof)) changed.add(prof);
        for (const prof of nextSet) if (!prevSet.has(prof)) changed.add(prof);
      }
      if (enabledChanged || changed.size > 0) {
        doc.providerEpochs ??= {};
        doc.providerEpochs.lark = (doc.providerEpochs.lark ?? 0) + 1;
        for (const prof of changed) {
          const key = `lark:${prof}`;
          doc.providerEpochs[key] = (doc.providerEpochs[key] ?? 0) + 1;
        }
      }
      doc.lark = { enabled: next.enabled, selectedProfiles: [...next.selectedProfiles] };
    }),
    cursorStore: assistantLedger.larkCursorStore(), redact: redactAsst,
    onEvents: (prof, evs, epoch) => devices.ingest(prof, evs, epoch),
  });
  const appleHealth = createHubAppleHealthService(harness, {
    onSourceChange: async ingested => {
      if (ingested && cm.listDeviceConnections().some(c => c.driverId === "apple-health" && c.deviceId === ingested)) return;
      await syncAssistantDeviceConnections(rt, "apple-health");
    },
    revokePlans: async () => { await lazy.ongoingTasks().revoke({ source: "apple-health" }); },
    stateDir: config.stateDir, identityDir: config.identityDir,
    getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir),
    ambientModel, uploads,
    canWrite: () => _rt.acceptingNewWork && !_rt.recovering && !_rt.handoverBarrierActive,
    vault: cm.localVault, rememberSecrets: (vals) => cm.rememberSecrets(vals), redact: redactAsst,
  });
  appleHealth.setOnWrite(() => dirty("memory"));

  const haLanAudio = new HaLanAudioRelay();
  const homeAssistant = new HomeAssistantService({
    canAnnounce: () => _rt.quietDelivery.canAlert(), prepareDeviceAlert: input => _rt.quietDelivery.prepareDeviceAlert(input),
    vault: cm.localVault, ledger: assistantLedger, stateDir: config.stateDir, lanAudioRelay: haLanAudio, redact: redactAsst,
    rememberToken: token => cm.rememberSecrets([token]),
    actionBinding: () => homeAssistantActionBinding(rt),
    onStatusChanged: () => syncAssistantDeviceConnections(rt, "home-assistant"),
    persistedConfig: async () => {
      const raw = (await snapAsst())?.homeAssistant ?? { enabled: false };
      return raw.enabled && raw.baseUrl && isLoopbackEndpointUrl(raw.baseUrl) && rt._isLoopbackPaused(raw.boundNodeId)
        ? { ...raw, enabled: false } : raw;
    },
    saveConfig: (next) => patchAsst((doc) => {
      const hc = _rt.clusterHostContext;
      const prev = doc.homeAssistant;
      const loopback = next.baseUrl && isLoopbackEndpointUrl(next.baseUrl);
      const paused = loopback && prev?.bindingId === next.bindingId && rt._isLoopbackPaused(prev?.boundNodeId);
      if (paused && next.enabled) throw new KuloHttpError(409, "ha_token_required", "请在当前主机重新绑定 Home Assistant 令牌。");
      const boundNodeId = paused ? prev?.boundNodeId : loopback && hc && hc.localNodeId !== "local" ? hc.localNodeId : undefined;
      if (Boolean(prev?.enabled) !== Boolean(next.enabled) || prev?.baseUrl !== next.baseUrl || prev?.bindingId !== next.bindingId) {
        doc.providerEpochs ??= {};
        doc.providerEpochs["home-assistant"] = (doc.providerEpochs["home-assistant"] ?? 0) + 1;
      }
      doc.homeAssistant = compact({
        enabled: next.enabled, baseUrl: next.baseUrl || undefined, bindingId: next.bindingId, sentinel: next.sentinel, announce: next.announce, boundNodeId,
      }) as typeof doc.homeAssistant;
    }),
    onAlertEvent: (ev) => void rt._ingestInternalAssistantEvents("home-assistant", [ev]).catch(logErr("[Kulo HA ingest]")),
    onSituationResolved: (key) => void assistantCoordinator.resolveSituationByKey(key).catch(() => {}),
    synthesizeTts: (text) => lazy.voice().synthesize(text).then((o) => ({ bytes: o.bytes, mimeType: o.mimeType }), () => undefined),
    lanHttpEndpoint: () => _rt.lanHttpEndpointProvider?.(),
    completeVisionJson: (inp) => ambientModel.completeZeroToolVisionJson({ ...inp, diagnosticPurpose: "ha_snapshot" }),
  });
  if (homeAssistant.sentinel) em.protectPaths([homeAssistant.sentinel.snapshotDir]);

  const available: PlanAuthority = async (tx, topic) =>
    !topic.assistant || isAssistantAvailable(topic.assistant, await tx.doc(S.KuloSettingsDoc), envs());
  const asstShared = {
    available,
    harness, redact: redactAsst, agentName: () => live().presentation.agentName,
    canMutateState: () => !_rt.closed && !_rt.recovering && !_rt.handoverBarrierActive,
    isVoiceCallActive: () => lazy.voiceCalls().hasActiveCalls(),
    queueChat: <T>(tid: string, fn: () => Promise<T>) => delivery.queueChat(tid, fn),
    resolveWatchedTopic: (tid: string, ctx: Context) => lazy.topics().resolveWatchedTopic(tid, ctx),
    resumeIfNotRecovering: () => runtimeGates.resumeIfNotRecovering(),
    onItemsChanged: (rev: number, items: P.AssistantItemView[]) => rt._emitAssistantItems(rev, items),
    onTopicsChanged: (ts: P.TopicSummary[]) => lazy.topics().emitTopics(ts),
    canEmitNotification: () => deps.hasNotificationListeners(),
    emitNotification: (ev: P.MainSessionNotificationEvent): boolean => {
      if (!_rt.quietDelivery.allowsLocal()) return false;
      let delivered = false;
      emit((l) => {
        if (typeof l.onNotification === "function") {
          l.onNotification(ev);
          delivered = true;
        }
      });
      return delivered;
    },
  };
  const getProactivePreferencesText = () =>
    p.identityFiles.read("proactive-preferences.md").then((r) => (r.exists ? r.content : ""), () => undefined);
  p.identityFiles.setProactivePreferencesRevisionReader(() =>
    harness.snapshot(WorkContinuityDoc, BG).then((s) => s?.proactivePreferencesRevision ?? 0, () => 0),
  );
  p.identityFiles.setProactivePreferencesPendingReconciler((rec) =>
    reconcileProactivePreferencesPendingRecord(harness, rec, BG),
  );
  p.identityFiles.setProactivePreferencesCommandLookup((q) =>
    lookupProactivePreferencesCommand(harness, q, BG),
  );
  p.identityFiles.setOnProactivePreferencesChange(async (info) => {
    if (_rt.closed) return;
    const clean = info.content.trim().slice(0, 16_000);
    const snap = await harness.snapshot(WorkContinuityDoc, BG);
    if ((snap?.proactivePreferencesRevision ?? 0) >= info.revision && (snap?.proactivePreferencesSnapshot ?? "") === clean) return;
    await harness.commit(async (tx) => {
      const cont = await tx.doc(WorkContinuityDoc);
      ensureWorkContinuityState(cont);
      if (info.revision > (cont.proactivePreferencesRevision ?? 0)) {
        cont.proactivePreferencesRevision = info.revision;
        if (clean) cont.proactivePreferencesSnapshot = clean; else delete cont.proactivePreferencesSnapshot;
        cont.revision++;
      } else if ((cont.proactivePreferencesSnapshot ?? "") !== clean) {
        if (clean) cont.proactivePreferencesSnapshot = clean; else delete cont.proactivePreferencesSnapshot;
        cont.revision++;
      }
    }, BG);
  });
  let verifyHealthSourceEvents: ((
    ids: readonly string[],
    versions?: Readonly<Record<string, string>>,
    ctx?: { situationKey?: string; ruleIds?: readonly string[]; sourceEpochs?: Readonly<Record<string, string>> },
  ) => Promise<"alive" | "deleted" | "unavailable">) | undefined;
  const assistantProactiveWake = new AssistantProactiveWakeService({
    ...asstShared,
    ledgerDbPath: assistantLedger.dbPath,
    getProactivePreferencesText,
    recordSelfNotification: (body) => assistantEchoSuppressor.recordSelfNotification(body),
    onAcpMainBrainRelay: acpRelay,
    verifySourceEvents: (ids, versions, ctx) => {
      if (ctx?.sourceApp === "apple-health" || ctx?.sourceApp === "com.apple.Health"
          || (ids.length > 0 && ids.every((id) => id.startsWith("health:")))) {
        return verifyHealthSourceEvents ? verifyHealthSourceEvents(ids, versions, ctx) : Promise.resolve("unavailable" as const);
      }
      return assistantLedger.verifySourceEvents(ids, versions);
    },
  });
  const assistantCoordinator = new AssistantCoordinator({
    ...asstShared, ledger: assistantLedger, ambientModel, getProactivePreferencesText,
    isForegroundBusy: () => lazy.voiceCalls().hasActiveCalls() || lazy.topics().inspectBusyTopics().length > 0,
    onTopicContentChanged: (tid) => lazy.topics().refreshTopic(tid),
    createDetachedOrchestratorConversation: async (ctx) => ({
      id: (await harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          ...orchAgent(), extensions: rt._orchestratorExtensions(false),
          tools: rt._orchestratorTools(false), cwd: mainWorkspaceDir, maxTurns: PROACTIVE_WAKE_MAX_TURNS,
        },
      }, ctx)).id,
    }),
    envDisplayName: (envId) => em.getEnvDescriptor(envId)?.name,
    materializeSnapshot: async (snapshotRef, convId) => {
      const s = homeAssistant.sentinel?.readTemporarySnapshot(snapshotRef);
      if (!s) return undefined;
      const asset = uploads.saveUpload({
        name: s.fileName, mimeType: s.mimeType, bytes: s.bytes,
        ownerId: "assistant:home-assistant", idempotencyKey: `ha-snapshot:${snapshotRef}`,
      });
      uploads.bindAttachments([asset], `conversation:${convId}`, "assistant:home-assistant");
      return asset;
    },
    considerUrgency: (id, target, ids, needsRule, approved) => _rt.quietDelivery.consider(id, target, ids, needsRule, approved),
    executeProactiveWake: (input) => superagent.executeCoordinatorWake(input),
    onBackgroundActivitySettled: (tid) => superagent.maybeScheduleQuietTending(tid),
    reconcileProactiveDeliveries: (ctx) => assistantProactiveWake.reconcilePendingDeliveries(ctx).then(() => {}),
    onCardAlertNotification: (input) => assistantProactiveWake.emitCardAlertNotification(input),
    onAlertSurfaced: (ev) => {
      const text = ev.summary.includes(ev.title) ? ev.summary : `${ev.title}：${ev.summary}`;
      void homeAssistant.announce({ text, urgency: ev.urgency, critical: isCriticalSafetyAlert(ev), situationId: ev.situationId }).catch(() => {});
    },
    onMutedAppsChanged: (mutedApps) =>
      void snapAsst().then((s) => em.setConnectorConfig(rt.deviceConnections.notificationConfig(Boolean(s?.enabled), mutedApps))).catch(logErr("[Kulo Notifications]")),
    executePendingAction: (action) => executeAssistantPendingAction(rt, action),
  });
  const assistantSorter = new AssistantSorter({
    getSorterPolicy: appId => _rt.specialists!.evolver.getSorterPolicy(appId),
    ledger: assistantLedger, ambientModel, echoSuppressor: assistantEchoSuppressor, redact: redactAsst,
    getWatchConfig: async () => {
      const s = await snapAsst();
      return compact({
        rules: listEffectiveWatchRules(s?.watchRules), quietHours: s?.quietHours,
        isAppActive: (appId: string) => isAssistantAppActive(s, appId),
      });
    },
    onNotifyBrain: (payload) => assistantCoordinator.enqueueEscalation(payload),
    onAnalyzed: (events) => assistantCoordinator.clearUnanalyzed(events),
    onUnanalyzed: (events, rules) => assistantCoordinator.noteUnanalyzed(events, rules),
  });
  const assistantWatchRules: AssistantWatchRuleHost = {
    list: async () => {
      const s = await snapAsst();
      return compact({ rules: listEffectiveWatchRules(s?.watchRules), quietHours: effectiveQuietHours(s?.quietHours), mutedApps: s?.mutedApps ? [...s.mutedApps] : [] });
    },
    create: (draft) => harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      const topic = (await tx.doc(KuloStateDoc)).topics?.[draft.targetTopicId ?? "root"];
      const issue = await planProblem(tx, topic, draft.plan, [], doc, available);
      if (issue) throw planError(reasonText[issue]);
      return createWatchRuleInDoc(doc, { ...draft, plan: { ...draft.plan, revision: 1, assistantRevision: topic?.assistantRevision ?? 0 } }, Date.now());
    }, BG),
    update: (ruleId, patch) => harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc), rule = updateWatchRuleInDoc(doc, ruleId, patch, Date.now());
      if (rule && rule.status === "active") {
        const topic = (await tx.doc(KuloStateDoc)).topics?.[rule.targetTopicId ?? "root"];
        const issue = await planProblem(tx, topic, rule.plan, patch.status === "active" ? watchSources(rule) : [], doc, available);
        if (issue) throw planError(reasonText[issue]);
      }
      return rule;
    }, BG),
    remove: (ruleId) => commitAsst((doc) => deleteWatchRuleInDoc(doc, ruleId)),
    setQuietHours: async (qh, turn) => {
      const { next, affectedSchedules } = await harness.commit(async tx => {
        if (!asstShared.canMutateState()) throw new QuietPolicyError(409, "quiet_busy", "Hub 正在切换，请稍后重试。");
        const doc = await tx.doc(AssistantDoc);
        if (turn) await assertQuietToolTurn(tx, turn, qh, doc.quietHours);
        const next = saveQuietHours(doc, qh);
        return { next, affectedSchedules: await affectedScheduleCount(tx, next) };
      }, BG);
      _rt.quietDelivery.changed(next);
      emit(l => l.onQuietHours?.(next));
      if (asstShared.canMutateState()) {
        await assistantProactiveWake.reconcilePendingDeliveries(BG).catch(e => console.warn("[QuietHours] reconcile", e instanceof Error ? e.name : "error"));
      }
      return { ...next, affectedSchedules };
    },
  };

  const validateTargetLiveOrVoidInTx = async (
    tx: Parameters<Parameters<typeof harness.commit>[0]>[0],
    guard: {
      idempotencyKey?: string; ownerId: string; wakeKey?: string;
      targetKey?: string; targetKind?: "ticket" | "goal" | "topic";
      topicId?: string; conversationId?: number; authEpoch?: string;
    },
    now: number,
  ): Promise<boolean> => {
    if (!guard.targetKey && !guard.authEpoch && !guard.wakeKey && guard.ownerId === "kulo") return true;
    const [doc, state, asst, cont] = await Promise.all([
      tx.doc(WorkHandoffDoc), tx.doc(KuloStateDoc), tx.doc(AssistantDoc), tx.doc(WorkContinuityDoc),
    ]);
    ensureWorkHandoffState(doc); ensureWorkContinuityState(cont);
    return validateAndVoidPendingWakeInDocs(doc, state, asst, cont, guard, now);
  };

  const dispatchOwnerWakeToTopic = async (
    topicId: string,
    requestId: string,
    content: string,
    entryData: JsonObject,
    guard?: { idempotencyKey?: string; wakeKey?: string; targetAgentId?: string; targetKey?: string; targetKind?: "ticket" | "goal" | "topic"; authEpoch?: string },
    ctx: Context = BG,
  ): Promise<boolean> => {
    if (!asstShared.canMutateState()) return false;
    return delivery.queueChat(topicId, async () => {
      if (!asstShared.canMutateState()) return false;
      const watched = await lazy.topics().resolveWatchedTopic(topicId, ctx).catch(() => undefined);
      let conv = watched?.conversation;
      if (!conv) {
        const snap = await harness.snapshot(KuloStateDoc, ctx);
        const cid = topicId === "root"
          ? (snap?.topics?.root?.conversationId ?? Number(_rt.activeRootConversation.id))
          : snap?.topics?.[topicId]?.conversationId;
        if (cid !== undefined) conv = await harness.conversation(cid as ConversationId, ctx).catch(() => undefined);
      }
      if (!conv) return false;
      const resolvedConv = conv;
      const submitted = await harness.commit(async (tx) => {
        if (!asstShared.canMutateState()) return { ok: false as const };
        const nowTs = Date.now();
        if (guard) {
          const liveOk = await validateTargetLiveOrVoidInTx(tx, {
            idempotencyKey: guard.idempotencyKey,
            ownerId: guard.targetAgentId ?? "kulo",
            wakeKey: guard.wakeKey,
            targetKey: guard.targetKey,
            targetKind: guard.targetKind,
            topicId,
            conversationId: Number(resolvedConv.id),
            authEpoch: guard.authEpoch,
          }, nowTs);
          if (!liveOk) return { ok: false as const, cancelled: true as const };
        }
        const state = await tx.doc(KuloStateDoc);
        const tp = topicId === "root" ? (state.topics?.root ?? { id: "root", conversationId: Number(_rt.activeRootConversation.id) }) : state.topics?.[topicId];
        if (!tp || Number(resolvedConv.id) !== tp.conversationId
            || ("deletedAt" in tp && tp.deletedAt !== undefined)
            || ("archived" in tp && tp.archived)
            || ("archivedFromRoot" in tp && tp.archivedFromRoot)) {
          return { ok: false as const };
        }
        if (guard?.targetAgentId && guard.targetAgentId !== "kulo") {
          const ag = state.workspaceAgents?.[guard.targetAgentId];
          if (!ag || ag.enabled === false || ("collaboration" in tp && tp.collaboration && !tp.collaboration.members.includes(guard.targetAgentId))) {
            return { ok: false as const };
          }
        }
        const existingSub = await tx.submissionByRequest(resolvedConv.id, requestId);
        if (existingSub) {
          if (existingSub.type === "write") {
            const ck = String(resolvedConv.id);
            if (state.pausedChats?.[ck]) return { ok: false as const };
            const answered = await tx.submissionByRequest(resolvedConv.id, `acp:${Number(resolvedConv.id)}:${requestId}`);
            if (answered) return { ok: true as const, contextOnly: true as const, alreadyAnswered: true as const };
            return {
              ok: true as const,
              contextOnly: true as const,
              submissionId: existingSub.id,
              acpRelay: {
                topicId: state.conversationToTopic?.[ck] ?? topicId,
                conversationId: Number(resolvedConv.id),
                submissionId: Number(existingSub.id),
                promptText: content,
                requestId,
                receivedAt: Date.now(),
              },
            };
          }
          return { ok: true as const, contextOnly: false as const, alreadySubmitted: true as const, submissionId: existingSub.id };
        }
        const sub = await submitWakeOrContextOnly(tx, resolvedConv, state, { requestId, content, now: Date.now(), entryData });
        if (sub.submissionId === undefined) return { ok: false as const };
        return { ok: true as const, ...sub };
      }, ctx);
      if (!submitted.ok) return false;
      if (submitted.contextOnly) {
        if ("alreadyAnswered" in submitted && submitted.alreadyAnswered) return true;
        if (!("acpRelay" in submitted) || !submitted.acpRelay) return false;
        try {
          const handle = await acpRelay(submitted.acpRelay, ctx);
          return handle !== undefined && handle !== null;
        } catch {
          return false;
        }
      }
      if ("submissionId" in submitted && submitted.submissionId !== undefined) runtimeGates.resumeIfNotRecovering();
      return true;
    });
  };

  let backstageWakeHandler: ((ev: KuloBackstageWakeEvent) => OwnerWakeCallbackResult) | undefined;
  const setBackstageWakeHandler = (handler: ((ev: KuloBackstageWakeEvent) => OwnerWakeCallbackResult) | undefined) => {
    backstageWakeHandler = handler;
  };

  // Decision 2-A (§4.2): Kulo-owned `wake_owner` ONLY triggers isolated backstage review / internal bookkeeping
  // and MUST NEVER write entries or submit automatic turns into the foreground `"root"` conversation.
  const onKuloBackstageWake = async (ev: KuloBackstageWakeEvent): Promise<boolean> => {
    if (!asstShared.canMutateState()) return false;
    const idemp = ev.idempotencyKey ?? `${ev.key}:${ev.generation ?? 1}`;
    const entryId = `backstage-wake:${idemp}`;
    const prechecked = await harness.commit(async (tx) => {
      if (!asstShared.canMutateState()) return { ok: false as const };
      const [handoffDoc, convDoc] = await Promise.all([tx.doc(WorkHandoffDoc), tx.doc(GoalConvergenceDoc)]);
      ensureWorkHandoffState(handoffDoc);
      const pw = handoffDoc.pendingWakes?.[idemp] as { backupFrozen?: boolean } | undefined;
      if ((ev as { backupFrozen?: boolean }).backupFrozen || pw?.backupFrozen || Boolean(convDoc.frozenPendingWakes?.[idemp])) {
        return { ok: false as const };
      }
      const liveOk = await validateTargetLiveOrVoidInTx(tx, {
        idempotencyKey: idemp, ownerId: "kulo", wakeKey: ev.key,
        targetKey: ev.targetKey, targetKind: ev.targetKind, authEpoch: ev.authEpoch,
      }, Date.now());
      if (!liveOk) return { ok: false as const, cancelled: true as const };
      if (backstageWakeHandler) return { ok: true as const, useHandler: true as const };
      const doc = await tx.doc(WorkHandoffDoc);
      ensureWorkHandoffState(doc);
      const entry = {
        id: entryId,
        key: idemp,
        summary: redactAsst(ev.summary).slice(0, 800),
        disposition: "record" as const,
        at: ev.at,
      };
      doc.maintenanceLog = [...doc.maintenanceLog.filter((e) => e.id !== entryId), entry].slice(-MAX_MAINTENANCE_LOG);
      return { ok: true as const, useHandler: false as const };
    }, BG);
    if (!prechecked.ok) return false;
    if (prechecked.useHandler && backstageWakeHandler) {
      const res = await backstageWakeHandler(ev);
      if (res !== false) return true;
      const isPlainOrReceipt = !ev.key.startsWith("checkback:") || ev.summary.startsWith("单次复查提前达成");
      if (!isPlainOrReceipt) return false;
      const fallbackRecorded = await harness.commit(async (tx) => {
        if (!asstShared.canMutateState()) return false;
        const [tending, budget, asst] = await Promise.all([tx.doc(SubconsciousTendingDoc), tx.doc(BackstageBudgetDoc), tx.doc(AssistantDoc)]);
        const optedIn = tending.mode === "active" || budget.subscriptionGrant?.consent === "granted" || budget.directApiGrant?.consent === "granted";
        const declined = asst.backgroundModel.consent === "declined" || budget.subscriptionGrant?.consent === "declined" || budget.directApiGrant?.consent === "declined";
        if (optedIn || declined) return false;
        const liveOk = await validateTargetLiveOrVoidInTx(tx, {
          idempotencyKey: idemp, ownerId: "kulo", wakeKey: ev.key, targetKey: ev.targetKey, targetKind: ev.targetKind, authEpoch: ev.authEpoch,
        }, Date.now());
        if (!liveOk) return false;
        const doc = await tx.doc(WorkHandoffDoc); ensureWorkHandoffState(doc);
        const entry = { id: entryId, key: idemp, summary: redactAsst(ev.summary).slice(0, 800), disposition: "record" as const, at: ev.at };
        doc.maintenanceLog = [...doc.maintenanceLog.filter((e) => e.id !== entryId), entry].slice(-MAX_MAINTENANCE_LOG);
        return true;
      }, BG);
      return fallbackRecorded;
    }
    return true;
  };

  const onMemberImmediateWake = async (inst: MemberImmediateWakeInstruction): Promise<boolean> => {
    if (!asstShared.canMutateState()) return false;
    if (!inst.topicId || inst.topicId === "root") {
      throw scheduleAuthorityDenied("严禁将工作空间成员的高优唤醒投递到主会话 root。");
    }
    const idemp = inst.idempotencyKey ?? `${inst.key ?? "wake"}:${inst.generation ?? 1}`;
    const [handoffSnap, convSnap] = await Promise.all([harness.snapshot(WorkHandoffDoc, BG), harness.snapshot(GoalConvergenceDoc, BG)]);
    const pw = handoffSnap?.pendingWakes?.[idemp] as { backupFrozen?: boolean } | undefined;
    if ((inst as { backupFrozen?: boolean }).backupFrozen || pw?.backupFrozen || Boolean(convSnap?.frozenPendingWakes?.[idemp])) {
      return false;
    }
    const digest = createHash("sha256")
      .update(`${idemp}\0${inst.targetAgentId}\0${inst.topicId}\0${inst.authEpoch}`)
      .digest("hex")
      .slice(0, 24);
    return dispatchOwnerWakeToTopic(
      inst.topicId,
      `kulo:member-wake:${digest}`,
      `[KULO_MEMBER_WAKE]\n${P.escapeUntrustedText(redactAsst(inst.summary))}`,
      {
        eventKind: "work_member_wake",
        idempotencyKey: idemp,
        ownerId: inst.targetAgentId,
        fromAgentId: inst.fromAgentId,
        priority: true,
        authEpoch: inst.authEpoch,
        createdAt: Date.now(),
      },
      {
        idempotencyKey: idemp,
        wakeKey: inst.key,
        targetAgentId: inst.targetAgentId,
        targetKey: inst.targetKey,
        targetKind: inst.targetKind,
        authEpoch: inst.authEpoch,
      },
    );
  };

  const reconcileOwnerWakes = (ctx: Context = BG) =>
    reconcilePendingOwnerWakes(harness, { onKuloBackstageWake, onMemberImmediateWake }, ctx);

  const checkBackRuntime = new CheckBackRuntime({
    harness,
    canRun: asstShared.canMutateState,
    executeCheckBack: async ({ record, earlySettlement }) => {
      if (!asstShared.canMutateState()) {
        throw new Error("Runtime state mutation gate closed; deferring check-back execution.");
      }
      const [contSnap, stateSnap, handoffSnap] = await Promise.all([
        harness.snapshot(WorkContinuityDoc, BG),
        harness.snapshot(KuloStateDoc, BG),
        harness.snapshot(WorkHandoffDoc, BG),
      ]);
      const goal = contSnap?.goals[record.goalId];
      const grant = handoffSnap && goal ? lookupGrantAlias(handoffSnap, `goal:${goal.id}`, "goal")?.grant : undefined;
      const ownerId = grant?.ownerId ?? goal?.owner ?? "kulo";
      const claimedGen = record.pendingExecution?.claimedGeneration ?? record.generation;
      const summary = earlySettlement?.summary
        ? `单次复查提前达成（${record.title}）：${earlySettlement.summary}`
        : `单次复查到期（${record.title}）：请核验停止条件「${record.stopCondition}」`;
      const ownerTopicId = ownerId === "kulo" ? "root" : stateSnap?.workspaceAgents?.[ownerId]?.topicId;
      if (ownerId !== "kulo" && !ownerTopicId) {
        throw scheduleAuthorityDenied("单次复查当前负责人会话不存在或不可用。");
      }
      const ownerConvId = (ownerTopicId ? stateSnap?.topics?.[ownerTopicId]?.conversationId : undefined) ?? record.conversationId;
      const caller = ownerId === "kulo"
        ? undefined
        : resolveScheduleCallerFromState(stateSnap, { conversationId: ownerConvId, topicId: ownerTopicId, isAutomaticTurn: false });
      const res = await executeWorkHandoff(harness, {
        disposition: "wake_owner",
        key: `checkback:${record.id}:${claimedGen}`,
        ownerId,
        targetKey: goal ? `goal:${goal.id}` : undefined,
        targetKind: goal ? "goal" : undefined,
        expectedGeneration: record.goalGeneration ?? goal?.generation,
        expectedAuthEpoch: record.goalAuthEpoch ?? goal?.authEpoch,
        topicId: ownerId === "kulo" ? undefined : ownerTopicId,
        caller,
        priority: true,
        summary,
        redact: redactAsst,
        onKuloBackstageWake,
        onMemberImmediateWake,
      }, BG);
      if (!res.woke && !res.alreadyDispatched) {
        throw new Error(`Check-back wake '${res.idempotencyKey ?? record.id}' remained undispatched.`);
      }
      return {
        outcome: res.dispatchedSummary
          ?? (earlySettlement?.summary ? `提前回执完成：${earlySettlement.summary}` : `已完成复查：${record.title}`),
      };
    },
  });

  const healthBridgeBinding = bindHubHealthWatchBridge({ appleHealth, harness, proactiveWake: assistantProactiveWake });
  verifyHealthSourceEvents = healthBridgeBinding.verifySourceEvents;
  const closeHealthBridge = healthBridgeBinding.close;
  em.setConnectorHandlers({ onEvents: (envId, batch) => rt._ingestConnectorBatch(envId, batch) });

  const isSourceLive = async (source: string): Promise<boolean> => {
    const clean = source.trim();
    if (!clean) return false;
    if (/^(?:env|device):/i.test(clean)) {
      const envId = clean.replace(/^(?:env|device):/i, "").trim();
      return Boolean(envId && em.getEnvDescriptor(envId)?.online);
    }
    const asstSnap = await snapAsst();
    const low = clean.toLowerCase(), base = low.split(":")[0]!;
    if (asstSnap?.mutedApps?.some((m) => m.toLowerCase() === low || m.toLowerCase() === base)) return false;
    if (base === "lark") {
      if (!asstSnap?.lark?.enabled || !isAssistantAppActive(asstSnap, clean)) return false;
      const requestedProfile = clean.length > 5 && clean[4] === ":" ? clean.slice(5).trim() : undefined;
      if (clean.length >= 5 && clean[4] === ":" && !requestedProfile) return false;
      const persistedSelected = asstSnap.lark.selectedProfiles;
      if (Array.isArray(persistedSelected) && persistedSelected.length > 0 && requestedProfile && !persistedSelected.includes(requestedProfile)) {
        return false;
      }
      return larkConnector.isProfileLive(requestedProfile, { force: true });
    }
    if (base === "spark" || base === "spark-mail") {
      if (!isAssistantAppActive(asstSnap, "spark")) return false;
      const sources = cm.listDeviceConnections().filter(c => c.driverId === "spark-mail");
      if (!sources.length) return !envs().length; // Legacy ledger-only hosts do not run a device service.
      const target = clean.slice(base.length + 1).trim();
      const bound = sources.filter(c => !target || c.deviceId === target || c.id === target);
      return (await Promise.all(bound.map(c => sparkMail.status({ envId: c.deviceId, force: true })))).some(s => s.available);
    }
    if (base === "home-assistant" || base === "ha") {
      if (!isAssistantAppActive(asstSnap, "home-assistant")) return false;
      const raw = asstSnap?.homeAssistant;
      if (raw?.baseUrl && isLoopbackEndpointUrl(raw.baseUrl) && rt._isLoopbackPaused(raw.boundNodeId)) {
        return false;
      }
      return true;
    }
    if (base === "apple-health" || low === "com.apple.health" || base === "health") {
      return isAssistantAppActive(asstSnap, "apple-health");
    }
    if (/^com\.[a-z0-9._-]+$/i.test(clean)) return isAssistantAppActive(asstSnap, clean);
    return true;
  };

  const superagent = createHubSuperagentAssembly({
    stateDir: config.stateDir, defaultProviderId: providerId, harness, ambientModel, assistantLedger, identityFiles: p.identityFiles, uploads,
    proactiveWake: assistantProactiveWake, checkBackRuntime, redactAsst,
    available,
    canEmitNotification: asstShared.canEmitNotification,
    isSourceLive,
    reconcileOwnerWakes: (ctx) => reconcileOwnerWakes(ctx),
    canMutateState: asstShared.canMutateState,
    sleepActive: () => rt.memoryRuntime.builtinMemory.sleepActive,
    memoryActive: () => rt.memoryRuntime.builtinMemory.isEffectiveActive(),
    isForegroundBusy: () => lazy.voiceCalls().hasActiveCalls() || lazy.topics().inspectBusyTopics().length > 0,
    isVoiceCallActive: asstShared.isVoiceCallActive,
    getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir),
    getAgentName: asstShared.agentName,
    getUserName: () => live().presentation.userName,
    getLanguage: () => live().presentation.language,
    getRootConversationId: () => Number(_rt.activeRootConversation.id),
    refreshTopic: (tid) => lazy.topics().refreshTopic(tid),
    onItemsChanged: asstShared.onItemsChanged,
    validateWakeTargetLiveInTx: (tx, guard) => validateTargetLiveOrVoidInTx(tx, guard, Date.now()),
  });
  setBackstageWakeHandler((ev) => superagent.handleKuloBackstageWake(ev));

  return {
    assistantLedger, ambientModel, sparkMail, larkConnector, appleHealth, haLanAudio, homeAssistant,
    quietLarkBinding(profile) {
      const binding = devices.get(profile), epoch = devices.epoch(profile);
      return binding && epoch ? { deviceId: binding.deviceId, accountFingerprint: binding.accountFingerprint, epoch } : undefined;
    },
    available, asstShared, assistantProactiveWake, assistantCoordinator, assistantSorter,
    assistantWatchRules, checkBackRuntime, superagent, reconcileOwnerWakes, setBackstageWakeHandler, closeHealthBridge,
  };
}
