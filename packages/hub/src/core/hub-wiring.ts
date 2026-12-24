import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type Conversation } from "@earendil-works/pi-durable";
import { canPiModelHandleNativeMedia } from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloActionConfirmations } from "../action-confirmations.js";
import { AmbientModelService } from "../ambient-model-service.js";
import { agentSelection, safeBackground, storeBackground } from "../specialist-models.js";
import { SpecialistServices } from "../specialist-services.js";
import { assertWorkspaceVoiceEnabled } from "../workspace-system-agents.js";
import { KuloAndroidNotifications } from "../android-notifications.js";
import { AssistantEchoSuppressor } from "../assistant-engine.js";
import { AssistantCoordinator, AssistantSorter } from "../assistant-engine.js";
import { AssistantLedger } from "../assistant-ledger.js";
import { AssistantProactiveWakeService } from "../assistant-proactive.js";
import { isCriticalSafetyAlert } from "../assistant-proactive-guard.js";
import {
  AssistantDoc, createWatchRuleInDoc, deleteWatchRuleInDoc, ensureAssistantState, isAssistantAppActive,
  listEffectiveWatchRules, setQuietHoursInDoc, updateWatchRuleInDoc, type AssistantDurableState,
} from "../assistant-state.js";
import { KuloCapabilities } from "../capabilities.js";
import type { AcpMainBrainRelayDispatch } from "../chat-control.js";
import { chatProjectScope } from "../chat-project-scope.js";
import { HaLanAudioRelay } from "../connectors/ha-lan-audio.js";
import { HomeAssistantService } from "../connectors/home-assistant.js";
import { LarkConnectorService } from "../connectors/lark-connector.js";
import { SparkMailService } from "../connectors/spark-mail-service.js";
import { HubContextGuard } from "../context-compaction.js";
import { historyRevocations } from "../history-revocations.js";
import { KuloConversationHistory } from "../conversation-history.js";
import type { KuloCustomizationService } from "../customization.js";
import { ExternalAgentQuotaService } from "../external-agent-quotas.js";
import { ExternalClientAdminService } from "../external-agent-quotas.js";
import { bindHubHealthWatchBridge, createHubAppleHealthService } from "../health-wiring.js";
import { HubChatPipeline } from "../hub-chat-pipeline.js";
import type { HubComputerController } from "../hub-computer-controller.js";
import { HubConnectionsBridge } from "../hub-connections-bridge.js";
import { HubDeliveryCoordinator } from "../hub-delivery-coordinator.js";
import { HubMessageProjection } from "../hub-display-projection.js";
import { HubHostActions } from "../hub-host-actions.js";
import { InlineDispatchWaiters, TurnContextReader, type HubRuntimeGates, type LiveSettingsStore } from "../hub-kernel-ports.js";
import { HubMediaDelivery } from "../hub-media-delivery.js";
import { HubTopicManager } from "../hub-topic-manager.js";
import { HubFailureRecovery, HubWatchdog } from "../restart-gate.js";
import { KuloImageConfiguration } from "../image-configuration.js";
import { createMainBrainWiring } from "../main-brain-wiring.js";
import { MainConversationArchiveService } from "../main-conversation-archive.js";
import { McpAppBridgeService } from "../mcp-app-bridge.js";
import { KuloMediaJobs } from "../media-jobs.js";
import {
  NATIVE_INLINE_MEDIA_MAX_BYTES, resolveModelInputModalities, resolveNativeAudioTransport, unwrapThinkingModelId,
} from "../model-native-media.js";
import { KuloPersonality } from "../personality.js";
import { capturePreferences, preferenceInstruction, preferenceMarkdown } from "../memory-preferences.js";
import { KuloProjects } from "../projects.js";
import type { KuloProviderManager } from "../providers.js";
import { createHubRemoteAgentsService } from "../remote-agents/wiring.js";
import type { BootGateStartResult } from "../restart-gate.js";
import { PROACTIVE_WAKE_MAX_TURNS } from "../run-health-policy.js";
import { ExternalTelemetryCache } from "../scheduler-external-settle.js";
import { KuloSearch } from "../search.js";
import { SettingsAssistant } from "../settings-assistant.js";
import { OngoingTasks } from "../ongoing-tasks.js";
import { planError, planProblem, reasonText, watchSources, type PlanAuthority } from "../ongoing-plan.js";
import { isAssistantAvailable, resolveConversationAssistant } from "../topic-assistant.js";
import { ticketReviewScope } from "../ticket-review.js";
import { canUseUploadSource } from "../upload-access.js";
import * as S from "../settings.js";
import { SideQuestionService } from "../side-questions.js";
import { stageProjectSkillSource } from "../skill-runtime.js";
import { KuloSkills } from "../skills.js";
import type { HubStateOwner } from "../state-owner.js";
import { KuloStateDoc, isTicketUnfinished, notifySlotWaiters } from "../state.js";
import { isSilentRecoveryFailure } from "../task-recovery.js";
import { TicketBoardProjection } from "../ticket-inspection.js";
import { TicketControlService } from "../ticket-control-service.js";
import { TicketDispatchService } from "../ticket-dispatch-service.js";
import { TicketExternalRuntime } from "../ticket-reconciler.js";
import { TicketInspectionService } from "../ticket-inspection.js";
import { TicketQuotaResumeService } from "../ticket-quota-pause.js";
import { TicketReconciler } from "../ticket-reconciler.js";
import { TicketStagedApplyService } from "../ticket-quota-pause.js";
import { resolveSettingsPreloadedTools } from "../tool-surface.js";
import type { AssistantWatchRuleHost } from "../tools-assistant.js";
import type { HubDeviceController } from "../tools-devices.js";
import type { SteerTicketParams } from "../tools-router.js";
import { KuloUiCards, UiCardError } from "../ui-cards.js";
import { LocalVoiceAsr } from "../voice-asr.js";
import { KuloVoiceCalls } from "../voice-calls.js";
import { createVoiceContext } from "../voice-context.js";
import { persistVoiceFact } from "../voice-facts.js";
import { conversationAcceptsVoiceImage, delegateVoiceRequest } from "../voice-delegation.js";
import { KuloVoiceService, VoiceError } from "../voice-service.js";
import { createConfigServices, migrateHubNativeSearchPlan } from "./hub-bootstrap.js";
import { createHubCapabilityAssembly, type HubCapabilityAssembly } from "./hub-capabilities-wiring.js";
import { executeAssistantPendingAction, handleExternalAgentPermission } from "./hub-confirmations.js";
import {
  isLoopbackEndpointUrl,
  resolveHubOrchestratorTargetEnvId, type HubEventListener, type HubExtensionsBundle,
} from "./hub-extensions.js";
import type { ClusterDirtyKind, HubServiceRegistry } from "./hub-kernel.js";
import type { HubRuntime, HubRuntimeInit } from "./hub-runtime.js";
import { recordBackgroundUsage } from "./hub-usage.js";
import { compact } from "./validation.js";

export interface HubInternals {
  ext: HubExtensionsBundle; providerId: string; models: Models; providerManager: KuloProviderManager | null;
  defaultIdentityDir: string; mainWorkspaceDir: string; settingsStore: LiveSettingsStore;
  releaseProxy: () => Promise<void>; stateOwner: HubStateOwner; bootGate: BootGateStartResult;
  bootWasFailover: boolean; kuloScrubDigest?: string; memScrubDigest?: string; hasCustomStorage: boolean;
  activeRootConversation: Conversation; listeners: Set<HubEventListener>; inlineWaiters: InlineDispatchWaiters;
  ticketBoard: TicketBoardProjection; externalTelemetry: ExternalTelemetryCache; delivery: HubDeliveryCoordinator;
  turnContext: TurnContextReader; computer: HubComputerController;
  voiceTranscriptions: Map<string, Promise<P.ChatAttachment>>;
  lanHttpEndpointProvider?: () => { lanReachable: boolean; port: number } | undefined;
  customizationService?: Promise<KuloCustomizationService>; customizationInstance?: KuloCustomizationService;
  ttsEnabled: boolean; webSearchAvailable: boolean; assistantActive: boolean;
  deviceController?: HubDeviceController; uploadCleanupTimer: ReturnType<typeof setInterval> | null;
  cleanupRetryTimer: ReturnType<typeof setTimeout> | null; cleanupRetryDelayMs: number;
  bootCompleted: boolean; recovering: boolean; acceptingNewWork: boolean; closed: boolean;
  closing?: Promise<void>; androidHubId: string;
  onClusterDirty?: (kind: ClusterDirtyKind, options?: { immediate?: boolean }) => void;
  hasRemoteStandbys?: () => boolean; clusterCloseHook?: () => Promise<void>;
  clusterHostContext?: { localNodeId: string; legacyLocalNodeId?: string };
  handoverBarrierActive: boolean; handoverBarrierTimer: ReturnType<typeof setTimeout> | null;
  runtimeGates: HubRuntimeGates; closeHealthBridge: () => Promise<void>;
  androidNotifications: KuloAndroidNotifications;
  capAssembly?: HubCapabilityAssembly;
  watchdog: HubWatchdog; failureRecovery: HubFailureRecovery; projection: HubMessageProjection;
  contextGuard: HubContextGuard; topics: HubTopicManager; chat: HubChatPipeline;
  connectionsBridge: HubConnectionsBridge; hostActions: HubHostActions; stagedApply: TicketStagedApplyService;
  ticketDispatch: TicketDispatchService; mediaDelivery: HubMediaDelivery; mainArchive: MainConversationArchiveService;
  ticketReconciler: TicketReconciler; ticketControl: TicketControlService; ticketQuotaResume: TicketQuotaResumeService;
  externalClientAdmin: ExternalClientAdminService; externalRuntime: TicketExternalRuntime;
  specialists: SpecialistServices;
  mainBrain: ReturnType<typeof createMainBrainWiring>; ticketInspection: TicketInspectionService;
}

export type HubWiredServices = Omit<HubServiceRegistry, "rootConversation"> & {
  appleHealth: ReturnType<typeof createHubAppleHealthService>;
  _rt: HubInternals;
};

const BG = BACKGROUND_CONTEXT;

export function wireHubServices(rt: HubRuntime, p: HubRuntimeInit): HubWiredServices {
  const {
    config, envManager: em, harness, connectionManager: cm, uploads, identityFiles, models,
    providerId, providerManager: pm, defaultIdentityDir, mainWorkspaceDir, settingsStore: ss, ext,
  } = p;
  const redact = (t: string) => cm.redact(t), redactAsst = (t: string) => redact(P.redactSensitiveText(t));
  const live = () => ss.get(), dirty = (k: ClusterDirtyKind) => rt._notifyClusterDirty(k);
  const bcastCaps = () => rt._broadcastCapabilities(), bcastVoice = () => rt._broadcastVoice();
  const steer = (req: SteerTicketParams, ctx?: Context) => rt.steerTicket(req, ctx);
  const orchAgent = () => rt._resolveOrchestratorAgent();
  const settingsView = () => rt.getSettingsView(), providers = () => rt.listProviders(), envs = () => em.listEnvs();
  const logErr = (tag: string) => (e: unknown) => console.error(tag, redact(e instanceof Error ? e.message : String(e)));

  const listeners = new Set<HubEventListener>();
  const emit = (fn: (l: HubEventListener) => void) => listeners.forEach(fn);
  const inlineWaiters = new InlineDispatchWaiters();
  const ticketBoard = new TicketBoardProjection();
  const externalTelemetry = new ExternalTelemetryCache();
  const delivery = new HubDeliveryCoordinator(harness);
  const turnContext = new TurnContextReader(harness);
  const computer = ext.computerController, mr = ext.memoryRuntime, bm = mr.builtinMemory;
  const assistantEchoSuppressor = new AssistantEchoSuppressor();

  const _rt = {
    ext, providerId, models, providerManager: pm, defaultIdentityDir, mainWorkspaceDir, settingsStore: ss,
    releaseProxy: p.releaseProxy, stateOwner: p.stateOwner, bootGate: p.bootGate,
    bootWasFailover: p.bootWasFailover, kuloScrubDigest: p.kuloScrubDigest,
    hasCustomStorage: Boolean(p.hasCustomStorage), activeRootConversation: p.rootConversation,
    listeners, inlineWaiters, ticketBoard, externalTelemetry, delivery, turnContext, computer,
    voiceTranscriptions: new Map<string, Promise<P.ChatAttachment>>(),
    ttsEnabled: false, webSearchAvailable: true, assistantActive: false,
    uploadCleanupTimer: null, cleanupRetryTimer: null, cleanupRetryDelayMs: 500,
    bootCompleted: false, recovering: true, acceptingNewWork: true, closed: false, androidHubId: "",
    handoverBarrierActive: false, handoverBarrierTimer: null,
  } as unknown as HubInternals;

  const runtimeGates: HubRuntimeGates = {
    isClosed: () => _rt.closed, isRecovering: () => _rt.recovering, isHandoverBarrierActive: () => _rt.handoverBarrierActive,
    resumeIfNotRecovering: () => { if (!_rt.recovering && !_rt.closed) harness.resume(); },
    broadcastTickets: (ctx) => rt._broadcastTickets(ctx),
    recordTicketOutwardAction: (tid, ep, k, lbl, ctx) => rt._recordTicketOutwardAction(tid, ep, k, lbl, ctx),
  };

  const personality = new KuloPersonality({ harness, identityFiles });
  const androidNotifications = new KuloAndroidNotifications({
    stateDir: config.stateDir, hubId: () => _rt.androidHubId, redact,
    completeBackgroundJson: (inp) => rt.ambientModel.completeDedicatedBackgroundJson(inp),
  });
  androidNotifications.setOnWrite(() => dirty("files"));
  uploads.setOnWrite(() => dirty("uploads"));
  identityFiles.setOnWrite(() => dirty("files"));
  const mcpApps = new McpAppBridgeService({ connections: cm });
  cm.setOnPersist(() => {
    dirty("files");
    mcpApps.reconcileConnections();
  });
  cm.localVault?.setOnChange(() => dirty("vault"));
  em.setAndroidNotificationClassifier((req, sig) => androidNotifications.classify(req, sig));

  const acpRelay = async (relay: AcpMainBrainRelayDispatch, ctx: Context) => {
    await _rt.topics?.ensureTopicWatchedByConversation(relay.conversationId, ctx);
    return _rt.mainBrain?.runner.enqueueRelay(relay, ctx);
  };
  const watchdog = new HubWatchdog({
    harness, getRootConversation: () => _rt.activeRootConversation,
    revokeTicketConnections: (tid) => void cm.revoke(tid),
    isClosed: () => _rt.closed, isHandoverBarrierActive: () => _rt.handoverBarrierActive,
    getWatchdogMinutes: () => live().executor.watchdogMinutes ?? 0,
    checkIntervalMs: p.watchdogCheckIntervalMs, ...compact({ stallMsOverride: p.watchdogStallMsOverride }),
    onAcpMainBrainRelay: acpRelay,
  });
  const failureRecovery = new HubFailureRecovery({
    harness, getRootConversation: () => _rt.activeRootConversation, failureRecoveryTask: ext.failureRecoveryTask,
    isClosed: () => _rt.closed, isRecovering: () => _rt.recovering,
    isExecutorPaused: () => live().executor.paused, broadcastTickets: (ctx) => rt._broadcastTickets(ctx),
    onAcpMainBrainRelay: acpRelay,
  });

  const history = new KuloConversationHistory({ harness, stateDir: config.stateDir, revocations: x => historyRevocations(harness, x) });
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
    persistedConfig: async () => safeBackground(live(), (await snapAsst())?.backgroundModel),
    orchestrator: async () => {
      const state = await harness.snapshot(KuloStateDoc, BG);
      return state && agentSelection(state, live(), "orchestrator");
    },
    onNeedsConsent: () => _rt.specialists?.offerBackground(),
    onUsage: (usage) => recordBackgroundUsage(harness, usage, models.getProvider(usage.provider)?.name).catch(logErr("[KuloUsage]")),
    saveConfig: async (next) => {
      await harness.commit(tx => storeBackground(tx, next), BG);
      await _rt.specialists?.bindingChanged();
    },
  });
  const sparkMail = new SparkMailService({
    listOnlineEnvs: envs, callConnector: (envId, req, timeoutMs) => em.callConnector(envId, req, timeoutMs),
    isEnabled: async () => Boolean((await snapAsst())?.spark?.enabled), redact: redactAsst,
  });
  const larkConnector = new LarkConnectorService({
    persistedConfig: async () => (await snapAsst())?.lark ?? { enabled: false, selectedProfiles: [] },
    saveConfig: (next) => patchAsst((doc) => {
      doc.lark = { enabled: next.enabled, selectedProfiles: [...next.selectedProfiles] };
    }),
    cursorStore: assistantLedger.larkCursorStore(), redact: redactAsst,
    onEvents: (prof, evs) => rt._ingestInternalAssistantEvents("lark-cli", evs, `lark:${prof}`),
  });
  const appleHealth = createHubAppleHealthService(harness, {
    revokePlans: async () => { await ongoingTasks.revoke({ source: "apple-health" }); },
    stateDir: config.stateDir, identityDir: config.identityDir,
    getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir),
    ambientModel, uploads,
    canWrite: () => _rt.acceptingNewWork && !_rt.recovering && !_rt.handoverBarrierActive,
    vault: cm.localVault, rememberSecrets: (vals) => cm.rememberSecrets(vals), redact: redactAsst,
  });
  appleHealth.setOnWrite(() => dirty("memory"));
  const haLanAudio = new HaLanAudioRelay();
  const homeAssistant = new HomeAssistantService({
    vault: cm.localVault, ledger: assistantLedger, stateDir: config.stateDir, lanAudioRelay: haLanAudio, redact: redactAsst,
    persistedConfig: async () => {
      const raw = (await snapAsst())?.homeAssistant ?? { enabled: false };
      return raw.enabled && raw.baseUrl && isLoopbackEndpointUrl(raw.baseUrl) && rt._isLoopbackPaused((raw as { boundNodeId?: string }).boundNodeId)
        ? { ...raw, enabled: false } : raw;
    },
    saveConfig: (next) => patchAsst((doc) => {
      const hc = _rt.clusterHostContext;
      const boundNodeId = next.baseUrl && isLoopbackEndpointUrl(next.baseUrl) && hc && hc.localNodeId !== "local" ? hc.localNodeId : undefined;
      doc.homeAssistant = compact({
        enabled: next.enabled, baseUrl: next.baseUrl || undefined, sentinel: next.sentinel, announce: next.announce, boundNodeId,
      }) as typeof doc.homeAssistant;
    }),
    onAlertEvent: (ev) => void rt._ingestInternalAssistantEvents("home-assistant", [ev]).catch(logErr("[Kulo HA ingest]")),
    onSituationResolved: (key) => void assistantCoordinator.resolveSituationByKey(key).catch(() => {}),
    synthesizeTts: (text) => voice.synthesize(text).then((o) => ({ bytes: o.bytes, mimeType: o.mimeType }), () => undefined),
    lanHttpEndpoint: () => _rt.lanHttpEndpointProvider?.(),
    completeVisionJson: (inp) => ambientModel.completeZeroToolVisionJson(inp),
  });
  if (homeAssistant.sentinel) em.protectPaths([homeAssistant.sentinel.snapshotDir]);

  const available: PlanAuthority = async (tx, topic) =>
    !topic.assistant || isAssistantAvailable(topic.assistant, await tx.doc(S.KuloSettingsDoc), envs());
  const asstShared = {
    available,
    harness, redact: redactAsst, agentName: () => live().presentation.agentName,
    canMutateState: () => !_rt.closed && !_rt.recovering && !_rt.handoverBarrierActive,
    isVoiceCallActive: () => voiceCalls.hasActiveCalls(),
    queueChat: <T>(tid: string, fn: () => Promise<T>) => delivery.queueChat(tid, fn),
    resolveWatchedTopic: (tid: string, ctx: Context) => topics.resolveWatchedTopic(tid, ctx),
    resumeIfNotRecovering: () => runtimeGates.resumeIfNotRecovering(),
    onItemsChanged: (rev: number, items: P.AssistantItemView[]) => rt._emitAssistantItems(rev, items),
    onTopicsChanged: (ts: P.TopicSummary[]) => topics.emitTopics(ts),
    emitNotification: (ev: P.MainSessionNotificationEvent) => emit((l) => l.onNotification?.(ev)),
  };
  const assistantProactiveWake = new AssistantProactiveWakeService({
    ...asstShared,
    recordSelfNotification: (body) => assistantEchoSuppressor.recordSelfNotification(body),
    onAcpMainBrainRelay: acpRelay,
  });
  const assistantCoordinator = new AssistantCoordinator({
    ...asstShared, ledger: assistantLedger, ambientModel,
    isForegroundBusy: () => voiceCalls.hasActiveCalls() || topics.inspectBusyTopics().length > 0,
    onTopicContentChanged: (tid) => topics.refreshTopic(tid),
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
    executeProactiveWake: (input) => assistantProactiveWake.executeWake(input),
    onCardAlertNotification: (input) => assistantProactiveWake.emitCardAlertNotification(input),
    onAlertSurfaced: (ev) => {
      const text = ev.summary.includes(ev.title) ? ev.summary : `${ev.title}：${ev.summary}`;
      void homeAssistant.announce({ text, urgency: ev.urgency, critical: isCriticalSafetyAlert(ev), situationId: ev.situationId }).catch(() => {});
    },
    onMutedAppsChanged: (mutedApps) =>
      void snapAsst().then((s) => em.setConnectorConfig({ driverId: "macos-notifications", enabled: Boolean(s?.enabled), mutedApps })).catch(() => {}),
    executePendingAction: (action) => executeAssistantPendingAction(rt, action),
  });
  const assistantSorter = new AssistantSorter({
    getSorterPolicy: appId => _rt.specialists.evolver.getSorterPolicy(appId),
    ledger: assistantLedger, ambientModel, echoSuppressor: assistantEchoSuppressor, redact: redactAsst,
    getWatchConfig: async () => {
      const s = await snapAsst();
      return compact({ rules: listEffectiveWatchRules(s?.watchRules), quietHours: s?.quietHours,
        isAppActive: (appId: string) => isAssistantAppActive(s, appId) });
    },
    onNotifyBrain: (payload) => assistantCoordinator.enqueueEscalation(payload),
    onAnalyzed: (events) => assistantCoordinator.clearUnanalyzed(events),
    onUnanalyzed: (events, rules) => assistantCoordinator.noteUnanalyzed(events, rules),
  });
  const assistantWatchRules: AssistantWatchRuleHost = {
    list: async () => {
      const s = await snapAsst();
      return compact({ rules: listEffectiveWatchRules(s?.watchRules), quietHours: s?.quietHours, mutedApps: s?.mutedApps ? [...s.mutedApps] : [] });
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
    setQuietHours: (qh) => commitAsst((doc) => setQuietHoursInDoc(doc, qh)),
  };
  const closeHealthBridge = bindHubHealthWatchBridge({ appleHealth, harness, proactiveWake: assistantProactiveWake }).close;
  em.setConnectorHandlers({ onEvents: (envId, batch) => rt._ingestConnectorBatch(envId, batch) });

  const projects = new KuloProjects({
    harness, envManager: em, stopTicket: (id, r) => rt.stopTicket(id, r),
    searchAuthorizedHistory: (tid, pid, query, ctx) => bm.history.projectSearch(tid, pid, query, ctx),
    onChanged: async () => {
      await voiceCalls.recheckTargets();
      void rt._broadcastProjects().catch((e) => console.error("[KuloProjects]", e));
    },
    onProjectDeleted: (id, cids, ctx) => mr.onProjectDeleted(id, cids, ctx),
    onTopicMoved: (id, pid, ctx) => mr.onTopicMoved(id, pid, ctx),
  });
  const skills = new KuloSkills({
    harness, stateDir: config.stateDir,
    onChanged: () => {
      dirty("files");
      return bcastCaps();
    },
    resolveLocalSource: (src) => stageProjectSkillSource({ stateDir: config.stateDir, projects, envManager: em }, src),
  });
  const capabilities = new KuloCapabilities({
    harness, credentials: p.credentialStore, envs, onChanged: bcastCaps,
    resolveProviderApiKey: (pid, url) => pm?.resolveProbeApiKey(pid, url) ?? Promise.resolve(undefined),
  });
  const imageConfiguration = new KuloImageConfiguration({
    harness, capabilities, providers, discover: (req) => rt.discoverProviderModels(req), onChanged: bcastCaps,
  });
  const externalClientQuotas = new ExternalAgentQuotaService({
    getClients: () => Object.values(live().externalClients ?? {}),
    getEnvDescriptor: (id) => em.getEnvDescriptor(id), getEnvConnectionState: (id) => em.getConnectionState(id),
    requestQuota: (id, binding, sig) => em.requestExternalAgent(id, { operation: "quota", binding }, sig), redact,
  });
  const { modelConfiguration, agentConfiguration } = createConfigServices({
    rt, harness, envManager: em, credentialStore: p.credentialStore, providerManager: pm, projects,
    getExternalClientAdmin: () => externalClientAdmin, redact, rememberSecrets: (v) => cm.rememberSecrets(v),
  });
  const search = new KuloSearch({
    harness, stateDir: config.stateDir, credentials: p.credentialStore,
    migrateNativePlan: (plan) => migrateHubNativeSearchPlan(rt, plan), onChanged: bcastCaps,
  });
  const voice = new KuloVoiceService({
    harness, credentials: p.credentialStore, onChanged: bcastVoice,
    resolveModel: (pid, mid) => pm?.resolveConfiguredModel(pid, mid) ?? Promise.resolve(undefined),
    asr: p.voiceAsr ?? new LocalVoiceAsr({ stateDir: config.stateDir, onStatus: () => void bcastVoice().catch(logErr("[KuloVoice]")) }),
  });
  const checkVoiceTarget = (topicId: string, conversationId: number | undefined, expected?: string | null) =>
    harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), topic = st.topics?.[topicId];
      if (!topic || topic.conversationId !== conversationId || topic.archived || topic.deletedAt) {
        throw new VoiceError(409, "voice_topic_changed", "通话所属会话已变更。");
      }
      assertWorkspaceVoiceEnabled(st, topic);
      return chatProjectScope(tx, topic, undefined, expected);
    }, BG);
  const voiceCalls = new KuloVoiceCalls({
    voice, openLive: p.voiceOpenLive,
    canCreateCall: async (topicId) => {
      if (!_rt.acceptingNewWork || _rt.closed) throw new VoiceError(503, "voice_calls_closed", "语音服务已关闭。");
      if (topicId === "root" && mainArchive?.isArchivingRoot()) throw new VoiceError(409, "main_archive_in_progress", "主对话正在归档，请稍后再发起语音通话。");
      const st = await harness.snapshot(KuloStateDoc, BG);
      const topic = st?.topics && Object.hasOwn(st.topics, topicId) ? st.topics[topicId] : undefined;
      if (!topic || topic.deletedAt) throw new VoiceError(404, "voice_topic_not_found", "通话所属会话不存在或已删除。");
      if (topic.archived) throw new VoiceError(409, "topic_archived", "会话已归档，请还原后再发起语音通话。");
      assertWorkspaceVoiceEnabled(st, topic);
    },
    redact,
    checkTarget: async t => { await checkVoiceTarget(t.topicId, t.conversationId, t.projectScope); },
    acceptsImage: (t) => t.conversationId !== undefined
      ? conversationAcceptsVoiceImage({ harness, models, providerId, envs }, t.conversationId)
      : Promise.resolve(true),
    context: async (topicId, _principalId, resumeCallId, callGroupId) => {
      const cache = await rt._voiceTopic(topicId), st = await harness.snapshot(KuloStateDoc, BG);
      const conversationId = Number(cache.conversation.id);
      const projectScope = await checkVoiceTarget(topicId, conversationId);
      for (const tk of Object.values(st?.tickets ?? {})) {
        if (tk.originTopicId === topicId && tk.latestReport?.summary && !isSilentRecoveryFailure(st!, tk)) {
          voiceCalls.taskUpdated(topicId, tk.id, redact(tk.latestReport.summary), tk.status);
        }
      }
      const settings = live();
      let connTimer: ReturnType<typeof setTimeout> | undefined;
      const connectedApps = await Promise.race([
        cm.snapshot().then(
          (snap) => snap.connections
            .filter((c) => ((c.kind === "app" && c.status === "verified")
              || (c.kind === "mcp" && !c.mcpDisabled && c.status === "verified"
                && !(c.mcpTransport === "http" && (c.mcpAuthMode ?? "oauth") === "oauth" && !c.mcpOAuthAuthorized)))
              && Boolean(c.name.trim()))
            .map((c) => c.name.trim()),
          () => [] as string[],
        ),
        new Promise<string[]>((resolve) => { connTimer = setTimeout(() => resolve([]), 250); connTimer.unref?.(); }),
      ]).finally(() => { if (connTimer) clearTimeout(connTimer); });
      const vc = await createVoiceContext({
        conversation: cache.conversation, harness, state: st,
        agentName: settings.presentation.agentName, userName: settings.presentation.userName,
        projectScope, resumeCallId, callGroupId,
        envs: envs(), localEnvId: em.localEnvId,
        executionTrustMode: ss.getExecutionTrustMode(),
        webSearchAvailable: _rt.webSearchAvailable, connectedApps,
        builtinMemoryRecall: bm.isEffectiveActive() ? (inp, ctx) => bm.recallForVoice(inp, ctx) : undefined, redact,
      }, BG);
      return { ...vc, projectScope, conversationId, ...(cache.live.runFailure ? { priorFailureTaskId: cache.live.runFailure.taskId ?? "router" } : {}) };
    },
    transcript: (tid, ev, cid, convId, scope, groupId) => rt._recordVoiceTranscript(tid, ev, cid, convId, scope, groupId),
    remember: async ({ topicId, conversationId, callId, text, projectScope }) => {
      const { conversation } = await rt._voiceTopic(topicId);
      if (conversationId !== Number(conversation.id)) return;
      return persistVoiceFact({
        harness, target: { topicId, conversationId, conversation, archived: false }, callId, text, projectScope,
        redact, refreshConversation: id => topics.refreshByConversation(id),
      }, BG);
    },
    delegate: input => delegateVoiceRequest({
      harness, uploads, models, providerId, envs, sendUserMessage: (text, opts) => rt.sendUserMessage(text, opts),
    }, input),
    summary: (inp) => rt._recordVoiceCallSummary(inp),
  });
  const mediaJobs: KuloMediaJobs = new KuloMediaJobs({
    harness, capabilities, uploads, onChanged: bcastCaps,
    validateSource: (src, job) => mediaDelivery.validateMediaSource(src, job),
    validateInput: (id, src) => mediaDelivery.validateMediaInput(id, src),
    onCreated: (j) => j.source.ticketId ? rt._recordTicketOutwardAction(j.source.ticketId, undefined, "media", `media:${j.kind}:${j.modelId}`) : undefined,
    onCompleted: (j) => mediaDelivery.onMediaCompleted(j), onSettled: (j) => mediaDelivery.onMediaSettled(j),
  });
  const uiCards = new KuloUiCards({
    harness,
    validateAssetReferences: (spec) => {
      for (const el of Object.values(spec.elements)) {
        if (el.type !== "Media") continue;
        const loaded = uploads.getUpload(String(el.props.assetId));
        if (!loaded || (loaded.record.ownerId !== undefined && !loaded.record.referenceScopes?.length)) {
          throw new UiCardError("asset_reference_forbidden", "卡片只能引用已经发布的资源。", 403);
        }
      }
    },
    onChange: (card) => {
      projection.rememberCard(card);
      emit((l) => l.onUiCard?.(card));
      topics.refreshByConversation(card.originConversationId);
      void settingsAssistant.refreshIfConversation(card.originConversationId);
    },
    isAcpMainBrainActive: () => mainBrain?.runner.isActiveForSettings() ?? false,
    onAcpMainBrainCardTurn: (inp) => mainBrain?.runner.enqueueTurn(inp),
  });
  const actionConfirmations = new KuloActionConfirmations({ harness, uiCards });
  const saSurface = (tc?: P.SettingsAssistantContext | null) =>
    rt._surfaceRuntimeState("settings", { settingsModule: tc?.module, settingsActive: tc?.active });
  const projection: HubMessageProjection = new HubMessageProjection({
    harness, uploads, uiCards, connectionManager: cm, actionConfirmations,
    getContextGuard: () => contextGuard, hasPendingMediaRelay: (cid) => mediaDelivery.hasPendingRelay(cid),
    getMainBrainLiveOverlay: (cid) => mainBrain?.runner.getLiveOverlay(cid), getSettingsSurfaceState: saSurface,
  });
  const settingsAssistant: SettingsAssistant = new SettingsAssistant({
    completeBackgroundTitle: (input) => ambientModel.completeZeroToolJson(input),
    harness, cwd: mainWorkspaceDir, ...ext.settingsParts, connections: cm, settings: settingsView, providers, envs, agent: orchAgent,
    registerLocalModel: (inp, sig) => modelConfiguration.registerLocalProvider(inp, sig),
    processText: async (text, reqId) => cm.processText(ext.deviceJoinStaging.sealText(text, (v) => cm.rememberSecrets(v)).text, { requestId: reqId }),
    prepareInput: async (text, atts, pid, tx) => {
      const scope = atts.length ? await ticketReviewScope(tx) : undefined;
      const forbidden = () => Object.assign(new Error("无权引用此附件。"), { code: "attachment_forbidden", status: 403 });
      for (const att of atts) {
        const loaded = typeof att?.id === "string" ? uploads.getUpload(att.id, (r) => {
          if (r.internalOnly || !scope || canUseUploadSource(scope, r) === false) throw forbidden();
        }) : null;
        if (!loaded) throw Object.assign(new Error("附件不存在或已失效，请重新上传后再发送。"), { code: "attachment_not_found" });
        if (!uploads.canReadUpload(att.id, pid)) throw forbidden();
      }
      return uploads.buildMultimodalContent(text, atts);
    },
    bindAttachments: (atts, cid, pid) => uploads.bindAttachments(atts, `conversation:${cid}`, pid),
    workspaceRead: (cid) => rt.getCapabilitiesSnapshot(cid),
    scheduledTasks: async () => (await ongoingTasks.list()).tasks,
    applyWorkspaceOperation: async (op) => {
      if (op.kind === "capability-remove") return capabilities.remove(op.id, op.expectedRevision, op.commandId);
      if (op.kind === "capability-restore") return capabilities.restorePreferences(op);
      const action = op.kind === "skill-enabled" ? (op.enabled ? "enable" : "disable") : "remove";
      return skills.manage({ action, id: op.id, expectedRevision: op.expectedRevision, commandId: op.commandId });
    },
    deviceController: () => _rt.deviceController, joinStaging: ext.deviceJoinStaging,
    hasRunningLocalTasks: async () => Object.values((await harness.snapshot(KuloStateDoc, BG))?.tickets ?? {}).some(isTicketUnfinished),
    resolveModelMetadata: (r) => rt.resolveModelMetadata(r),
    refreshModelMetadata: async (force) => pm ? pm.metadataRegistry.refresh({ force }) : { updated: false, fromCache: true, source: "bundled" },
    isOfficialNativeSearchAllowed: (pid) => pm?.isOfficialNativeSearchAllowed(pid) ?? false,
    tools: (ctx, exts) => rt._resolveExtensionsTools(exts ?? [], saSurface(ctx)),
    preloadedToolNames: (ctx) => resolveSettingsPreloadedTools(saSurface(ctx)),
    removeProviderAuth: async (pid) => {
      if (pm) await pm.logout(pid);
      else await models.logout(pid);
    },
    hydrateConversation: (cid) => projection.hydrateCards(cid), display: (v, cid) => projection.projectSettingsDisplay(v, cid),
    applied: async (doc) => {
      await rt._applyAndEmitSettings(doc, BG);
      notifySlotWaiters();
      await rt._broadcastTickets(BG);
    },
    emit: (snap) => emit((l) => l.onSettingsAssistant?.(snap)),
  });

  const core = {
    harness, envManager: em, projects, uploads, connectionManager: cm, actionConfirmations, uiCards,
    settingsStore: ss, liveSettings: ss, delivery, runtimeGates, turnContext, inlineWaiters,
    checkAssistantModel: pm ? async (providerId: string, modelId: string) => {
      const provider = models.getProvider(providerId);
      if (!provider) return false;
      if (!provider.auth.oauth) return undefined;
      // Live subscription models need not be saved as custom models. Check
      // only this account, including after logout or a catalog refresh.
      return Boolean(models.getModel(providerId, modelId) && (await models.checkAuth(providerId))?.type === "oauth");
    } : undefined,
  };
  const rootId = () => Number(_rt.activeRootConversation.id);
  const contextGuard: HubContextGuard = new HubContextGuard({
    ...core, models, isArchivingRoot: () => mainArchive?.isArchivingRoot() ?? false,
    onContextUpdated: (cid) => topics?.refreshByConversation(cid),
  });
  const topics: HubTopicManager = new HubTopicManager({
    ...core, listeners, voiceCalls,
    contextCompaction: {
      isCompacting: cid => contextGuard.isCompacting(cid),
      pruneCommittedBaseline: (cid, ctx, f) => ext.contextCompaction.pruneCommittedBaseline(cid, ctx, f),
    },
    onTopicIdle: (tid, cid, lv, val) => {
      bm.history.schedule(Number(cid));
      if (lv.author && !lv.runFailure) void chat.resumeWorkspaceReplies(tid, cid);
      void contextGuard.maybeTriggerEarlyCompaction(tid, cid, lv.context, val, BG).catch(() => {});
      mediaDelivery?.onConversationIdle(cid);
    },
    isMainBrainBusy: (cid) => mainBrain?.runner.isBusy(cid) ?? false,
    abortMainBrain: cid => mainBrain.runner.abortConversation(cid),
    hasPendingMediaRelay: (cid) => mediaDelivery?.hasPendingRelay(cid) ?? false,
    decorateNotification: (ev, entries, maxId) => {
      const dec = assistantProactiveWake.decorateTopicNotification(ev, entries, maxId);
      if (dec) assistantEchoSuppressor.recordSelfNotification(dec.summary);
      return dec;
    },
    orchestrator: {
      resolveAgent: (assistant) => rt._resolveOrchestratorAgent(assistant), extensions: (r) => rt._orchestratorExtensions(r),
      tools: (r) => rt._orchestratorTools(r), mainWorkspaceDir,
    },
    completeBackgroundTitle: (input) => ambientModel.completeZeroToolJson(input),
    projection: {
      hydrateMessages: (es, cid, ctx) => projection.hydrateMessages(es, cid, undefined, ctx),
      projectTopicMessages: (val, cid) => projection.projectTopicMessages(val, cid),
      projectTopicLiveState: (val, cid, conv) => projection.projectTopicLiveState(val, cid, conv),
    },
    cleanup: {
      closeOrchestratorBrowserSession: (tid) => computer.closeOrchestratorBrowserSession(tid),
      discardTicketStagedWorkspace: (tk) => stagedApply.discardTicketStagedWorkspace(tk),
      onTopicDeleted: async (tid, cid, ctx) => {
        await mr.onTopicDeleted(tid, cid, ctx);
        await mediaDelivery?.onConversationDeleted(cid);
      },
    },
  });
  const chat: HubChatPipeline = new HubChatPipeline({
    steerWorkspaceReply: (p, ctx) => ticketControl.steerTicket(p, ctx),
    resolveWorkspaceAgent: assistant => rt._resolveOrchestratorAgent(assistant),
    completeBackgroundJson: input => ambientModel.completeDedicatedBackgroundJson(input),
    ...core, topics, getMainBrainRunner: () => mainBrain?.runner,
    transcribeVoiceAsset: (aid, opts, ctx) => rt.transcribeVoiceAsset(aid, opts, ctx),
    canHandleNativeAudio: (assistant, record) => {
      if (record.kind !== "audio") return false;
      if (assistant.mainBrain) {
        if (record.size > NATIVE_INLINE_MEDIA_MAX_BYTES || !P.normalizeExternalAudioMimeType(record.mimeType)) return false;
        const kind = P.parseMainBrainProviderId(assistant.mainBrain.provider);
        if (!kind) return false;
        const clients = Object.values(live().externalClients ?? {}).filter(
          (c) => c.kind === kind && P.canUseExternalChat(c) && Boolean(em.getEnvDescriptor(c.envId)?.online),
        );
        const chosen = assistant.mainBrain.clientId
          ? clients.find((c) => P.verifiedChatModel(c, assistant.mainBrain!))
          : clients.find((c) => c.envId === em.localEnvId) ?? clients[0];
        if (!chosen) return false;
        if (chosen.kind === "pi") return canPiModelHandleNativeMedia("pi", assistant.mainBrain.modelId, record);
        return Boolean(chosen.capabilityHints?.audioInput);
      }
      const model = models.getModel(assistant.defaultProvider?.trim() || providerId, unwrapThinkingModelId(assistant.defaultModel));
      if (!model) return false;
      const modalities = resolveModelInputModalities({
        providerId: model.provider, modelId: model.id, api: model.api, fallbackInput: model.input,
        modelConfig: ss.getModel(), lookupMetadata: (id, hints) => pm?.metadataRegistry.lookup(id, hints),
      });
      return Boolean(resolveNativeAudioTransport(model, modalities, record));
    },
    backgroundTranscribeVoiceAsset: (aid, target) => {
      void voice.snapshot().then((snap) => snap.asr.enabled ? rt.transcribeVoiceAsset(aid, target, BG) : undefined).catch(() => {});
    },
    pruneCompactionBaseline: (cid, ctx, f) => ext.contextCompaction.pruneCommittedBaseline(cid, ctx, f),
  });
  const connectionsBridge = new HubConnectionsBridge({ ...core, mcpApps, settingsAssistant, steerTicket: steer });
  const hostActions = new HubHostActions({ ...core, steerTicket: steer, onAcpMainBrainRelay: acpRelay });
  const stagedApply = new TicketStagedApplyService({ ...core, workerTicketTask: ext.workerTicketTask });
  const remoteAgents = createHubRemoteAgentsService({
    harness, connectionManager: cm, uploads, providerManager: pm,
    hubId: () => _rt.androidHubId || config.localEnvId || "kulo-hub",
    broadcastTickets: (ctx) => rt._broadcastTickets(ctx),
    resumeIfNotRecovering: () => runtimeGates.resumeIfNotRecovering(),
    ensureTopicWatchedByConversation: (cid, ctx) => topics.ensureTopicWatchedByConversation(cid, ctx),
    onAcpMainBrainRelay: acpRelay,
    onTicketSettled: (tid) => rt._onTicketSettled(tid),
    onPersonalBotsChanged: (accountId) => rt._emitPersonalBotsUpdated(accountId),
    baseFetch: p.remoteAgentFetch,
    allowPrivateNetwork: p.remoteAgentAllowPrivateNetwork,
  });
  const sharedTicketPorts = { watchdog, computer, hostActions, stagedApply, remoteAgents, mediaJobs: () => mediaJobs, workerTicketTask: ext.workerTicketTask };
  const ticketDispatch = new TicketDispatchService({
    materialSelector: p.materialSelector,
    ...core, getRootConversation: () => _rt.activeRootConversation, inlineDispatchWaitMs: config.inlineDispatchWaitMs ?? 0,
    computerTransfer: computer,
    workerOps: {
      workerTicketTask: ext.workerTicketTask,
      discardTicketStagedWorkspace: (tk) => stagedApply.discardTicketStagedWorkspace(tk),
    },
  });
  const mediaDelivery: HubMediaDelivery = new HubMediaDelivery({
    ...core, getRootConversationId: rootId, mediaJobs: () => mediaJobs, capabilities, redact, settingsAssistant, topics,
    ticketWaitPort: {
      queueWaitReconcile: () => ticketReconciler.queueWaitReconcile(),
      resumeWaitingTicket: (tid, ctx) => ticketReconciler.resumeWaitingTicket(tid, ctx),
    },
    onAcpMainBrainRelay: acpRelay,
  });
  computer.attachRuntime({
    ...core, getRootConversationId: rootId, capabilities, mediaDelivery, steerTicket: steer,
    resolveOrchestratorTargetEnvId: (cid, tid, ctx) => resolveHubOrchestratorTargetEnvId(rt, cid, tid, ctx),
    reconfigureConversations: (ctx) => rt._reconfigureAllConversations(ctx),
    stopTicket: (tid, r, ctx, cid) => rt.stopTicket(tid, r, ctx, cid),
    onAcpMainBrainRelay: acpRelay,
  });
  const mainArchive: MainConversationArchiveService = new MainConversationArchiveService({
    ...core, topics, voiceCalls, contextGuard, memoryRuntime: mr,
    orchestrator: {
      resolveAgent: (assistant) => rt._resolveOrchestratorAgent(assistant), extensions: (r) => rt._orchestratorExtensions(r), tools: (r) => rt._orchestratorTools(r),
      mainWorkspaceDir,
    },
    hooks: {
      getAgentName: () => live().presentation.agentName,
      isLongTermMemoryActive: () => bm.isEffectiveActive(),
      closeOrchestratorBrowserSessionByConversation: (cid) => computer.closeOrchestratorBrowserSessionByConversation(cid),
      onActiveRootChanged: (conv) => { _rt.activeRootConversation = conv; },
      broadcastTicketsAndBoards: (ctx) => rt._broadcastTickets(ctx),
    },
  });
  const sideQuestions = new SideQuestionService({
    ...core, redactionExt: ext.redactionExt, isArchivingRoot: () => mainArchive.isArchivingRoot(),
    resolveOrchestratorAgent: orchAgent, redact,
  });
  const ticketReconciler: TicketReconciler = new TicketReconciler({
    ...core,
    ports: {
      rescheduleStopped: (id, epoch) => ongoingTasks.rescheduleStopped(id, epoch),
      ...sharedTicketPorts, connectionsBridge, notifyInlineWaiters: (tid) => inlineWaiters.notify(tid),
      ensureTopicWatchedByConversation: (cid, ctx) => topics.ensureTopicWatchedByConversation(cid, ctx),
      broadcastProjects: () => rt._broadcastProjects(), steerTicket: steer, onAcpMainBrainRelay: acpRelay,
    },
  });
  const ticketControl = new TicketControlService({
    ...core,
    ports: {
      ...sharedTicketPorts, turnContext, reconciler: ticketReconciler, ticketDispatch,
      onWorkspaceTaskEnded: (tid, cid) => { void chat.resumeWorkspaceReplies(tid, cid); },
      transcribeVoiceAsset: (aid, opts, ctx) => rt.transcribeVoiceAsset(aid, opts, ctx),
      onAcpMainBrainRelay: acpRelay,
    },
  });
  const ticketQuotaResume = new TicketQuotaResumeService({
    ...core, models,
    ports: {
      redact, fallbackProviderId: providerId, workerTicketTask: ext.workerTicketTask, reconciler: ticketReconciler,
      refreshExternalQuota: (cid) => void externalClientQuotas.refresh({ clientId: cid, force: false }).catch(() => {}),
    },
  });
  const capAssembly = createHubCapabilityAssembly({
    stateDir: config.stateDir, harness, envManager: em, computer, settingsStore: ss, ambientModel,
    memoryRuntime: mr, personality, skills, search, uploads, uiCards,
    voice, mediaJobs, appleHealth, connectionsBridge, mediaDelivery, getAndroidHubId: () => _rt.androidHubId, redact,
  });
  _rt.capAssembly = capAssembly;
  const externalClientAdmin = new ExternalClientAdminService({
    ...core, remoteAgents, applyLiveSettings: (doc, ctx) => rt._applyLiveSettings(doc, ctx),
    getSettingsView: settingsView, emitSettings: (v) => rt._emitSettings(v),
  });
  const externalRuntime = new TicketExternalRuntime({
    service: (t, args) => _rt.specialists.requests.call({
      conversationId: t.workerConversationId, ticket: { id: t.id, runEpoch: t.runEpoch },
    }, args),
    ...core, stateDir: config.stateDir, defaultIdentityDir, getBuiltinMemory: () => bm,
    capabilities: capAssembly.externalWorkerCapabilities,
    isCapabilityToolAllowed: (tk, toolName) => capAssembly.isExternalWorkerToolAllowed(tk, toolName),
    resolveEnabledMcpTools: (tk) => capAssembly.resolveExternalWorkerMcpTools(tk),
    ports: {
      connectionsBridge, stageWorkerArtifact: (a, m, cid) => mediaDelivery.stageWorkerArtifact(a, m, cid),
      inspectWorker: (tid, ctx) => rt.inspectWorker(tid, ctx),
    },
  });
  em.setExternalAgentToolHandler(externalRuntime.createToolHandler());
  const mainBrain: ReturnType<typeof createMainBrainWiring> = createMainBrainWiring({
    service: (conversationId, sourceEntryId, args) => _rt.specialists.requests.call({ conversationId, sourceEntryId }, args),
    evolve: (cid, source, input) => _rt.specialists.evolver.propose(cid, source, input),
    ...core, uiCards, getSettings: live, getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir), ambientModel,
    onConversationIdle: (tid, cid) => { void chat.resumeWorkspaceReplies(tid, cid); },
    memory: { builtinMemory: bm, getForgottenTerms: (pid, source) => personality.getForgottenTerms(pid, source) },
    history,
    capabilities: capAssembly.mainBrainCapabilities,
    getPreferences: (pid, query) => preferenceMarkdown({ harness, memory: bm, redact }, { projectId: pid }, query),
    getLivingSummary: pid => capAssembly.livingSummary.readForScope({ scope: "main", projectId: pid }),
    updateLivingSummary: async (inp) => {
      if (inp.privateHealth || inp.containsSensitiveHealth) return;
      if (inp.conversationId && inp.inputEntryIds?.length) {
        await inp.assertAccess?.();
        await capturePreferences({ harness, memory: bm, redact }, inp.conversationId, inp.inputEntryIds);
        if (preferenceInstruction(inp.userText)) return;
      }
      await capAssembly.livingSummary.updateFromTurn(inp);
    },
    getSkillBundlePaths: (kind) => capAssembly.getSkillBundlePathsForAgent(kind),
    resolveEnabledMcpTools: (o) => capAssembly.resolveMainBrainMcpTools(o),
    tickets: {
      dispatch: ticketDispatch, stop: ticketControl,
      steer: (params, ctx) => ticketControl.steerTicket(params, ctx),
      inspect: async (convId, taskId, ctx = BG) => {
        const tk = (await harness.snapshot(KuloStateDoc, ctx))?.tickets?.[taskId];
        if (!tk) throw new Error(`未找到任务 ${taskId}。`);
        if ((tk.originConversationId ?? Number(ROOT_CONVERSATION_ID)) !== convId) throw new Error("该任务不属于当前会话。");
        return ticketInspection.inspectWorker(taskId, ctx, convId);
      },
      inspectStagedDiff: async (convId, taskId, filePath, ctx = BG) => {
        const tk = (await harness.snapshot(KuloStateDoc, ctx))?.tickets?.[taskId];
        if (!tk) throw new Error(`未找到任务 ${taskId}。`);
        if ((tk.originConversationId ?? Number(ROOT_CONVERSATION_ID)) !== convId) throw new Error("该任务不属于当前会话。");
        return stagedApply.inspectStagedDiff(taskId, filePath, ctx);
      },
      applyStagedChanges: async (inp, src, ctx = BG) => {
        const tk = (await harness.snapshot(KuloStateDoc, ctx))?.tickets?.[inp.ticketId];
        if (!tk) throw new Error(`未找到任务 ${inp.ticketId}。`);
        if ((tk.originConversationId ?? Number(ROOT_CONVERSATION_ID)) !== src.conversationId) throw new Error("该任务不属于当前会话。");
        return stagedApply.applyStagedChangesFromTool(inp, src, ctx);
      },
      handleExternalPermission: async (inp, src, ctx = BG) => {
        const tk = (await harness.snapshot(KuloStateDoc, ctx))?.tickets?.[inp.ticketId];
        if (!tk) throw new Error(`未找到任务 ${inp.ticketId}。`);
        if ((tk.originConversationId ?? Number(ROOT_CONVERSATION_ID)) !== src.conversationId) throw new Error("该任务不属于当前会话。");
        return handleExternalAgentPermission(rt, inp, src, ctx);
      },
      decideHostAction: (inp, src, ctx) => hostActions.decide({ kind: "orchestrator", conversationId: src.conversationId, callId: src.callId }, inp, ctx ?? BG),
    },
    messages: {
      ledger: assistantLedger, larkConnector, sparkMail,
      proposeDecisionCard: (i) => assistantCoordinator.proposeDecisionCard(i),
      isConversationInProactiveWake: (cid) => assistantProactiveWake.isConversationInProactiveWake(cid),
      redact: redactAsst,
    },
    schedule: {
      mainCheckins: ext.healthWiring.mainCheckins, watchRules: assistantWatchRules,
      workspaceSnapshot: () => rt.getAssistantWorkspace(),
      assistantDocSnapshot: (ctx = BG) => harness.snapshot(AssistantDoc, ctx),
      redact: redactAsst,
    },
    onLiveChange: (tid) => topics.refreshTopicLive(tid), redact,
  });
  const ticketInspection = new TicketInspectionService({
    ...core, watchdog, stateDir: config.stateDir, defaultIdentityDir,
    hydrateMessages: (es, cid, opts) => projection.hydrateMessages(es, cid, opts),
    getExternalTelemetry: (tk) => externalTelemetry.get(tk.id, compact({ envId: tk.envId, runEpoch: tk.runEpoch, sessionId: tk.externalExecution?.sessionId })),
  });

  const ongoingTasks = new OngoingTasks({
    harness, scheduler: ext.healthWiring.mainCheckins, workerTask: ext.workerTicketTask, redact,
    canMutate: asstShared.canMutateState, stopDeps: () => ticketControl.finalizeTicketStopDeps(),
    available,
    isRelayPending: (cid, id) => mainBrain.runner.isRelayPending(cid, id),
    suppressWake: (id) => assistantProactiveWake.markWakeNotified(id),
    abortRelay: (cid, id) => mainBrain.runner.abortRelay(cid, id),
    changed: async () => { runtimeGates.resumeIfNotRecovering(); await rt._broadcastTickets(BG); },
  });
  Object.assign(_rt, {
    runtimeGates, closeHealthBridge, androidNotifications, capAssembly, watchdog, failureRecovery,
    projection, contextGuard, topics, chat, connectionsBridge, hostActions, stagedApply, ticketDispatch,
    mediaDelivery, mainArchive, ticketReconciler, ticketControl, ticketQuotaResume, externalClientAdmin,
    externalRuntime, mainBrain, ticketInspection, specialists: new SpecialistServices(rt, harness, ambientModel, assistantLedger, redactAsst),
  });
  return {
    config, envManager: em, harness, identityFiles, personality, uploads, settingsAssistant, sideQuestions,
    uiCards, actionConfirmations, projects, skills, capabilities, imageConfiguration, modelConfiguration,
    agentConfiguration, externalClientQuotas, search, voice, voiceCalls, mediaJobs,
    memoryRuntime: mr, history, assistantLedger, ambientModel, appleHealth,
    mainCheckins: ext.healthWiring.mainCheckins, ongoingTasks, assistantProactiveWake, assistantWatchRules, assistantSorter,
    assistantCoordinator, sparkMail, haLanAudio, homeAssistant, larkConnector, connectionManager: cm,
    mcpApps, connections: ext.connections, deviceJoinStaging: ext.deviceJoinStaging, assistantEchoSuppressor, remoteAgents, _rt,
  };
}
