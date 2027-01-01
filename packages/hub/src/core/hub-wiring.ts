import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type Conversation } from "@earendil-works/pi-durable";
import { canPiModelHandleNativeMedia } from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloActionConfirmations } from "../action-confirmations.js";
import { SpecialistServices } from "../specialist-services.js";
import { assertWorkspaceVoiceEnabled } from "../workspace-system-agents.js";
import { AssistantEchoSuppressor } from "../assistant-engine.js";
import { AssistantDoc } from "../assistant-state.js";
import type { CheckBackRuntime } from "../check-back-runtime.js";
import { canonicalFingerprint } from "../capability-helpers.js";
import { KuloCapabilities } from "../capabilities.js";
import type { AcpMainBrainRelayDispatch } from "../chat-control.js";
import { chatProjectScope } from "../chat-project-scope.js";
import { HubContextGuard } from "../context-compaction.js";
import { historyRevocations } from "../history-revocations.js";
import { KuloConversationHistory } from "../conversation-history.js";
import type { KuloCustomizationService } from "../customization.js";
import { ExternalAgentQuotaService } from "../external-agent-quotas.js";
import { ExternalClientAdminService } from "../external-agent-quotas.js";
import type { createHubAppleHealthService } from "../health-wiring.js";
import { HubChatPipeline } from "../hub-chat-pipeline.js";
import type { HubComputerControl } from "../computer/computer-wiring.js";
import { getTelegramStatus } from "../push-telegram-status.js";
import { connectionPermitted, privateConnectionChat } from "../connection-access.js";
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
import { filterForgottenMarkdown, KuloPersonality } from "../personality.js";
import { capturePreferences, preferenceInstruction, preferenceMarkdown } from "../memory-preferences.js";
import { KuloProjects } from "../projects.js";
import type { KuloProviderManager } from "../providers.js";
import { createHubRemoteAgentsService } from "../remote-agents/wiring.js";
import type { BootGateStartResult } from "../restart-gate.js";
import { ExternalTelemetryCache } from "../scheduler-external-settle.js";
import { KuloSearch } from "../search.js";
import { SettingsAssistant } from "../settings-assistant.js";
import { settingsOwner } from "../settings-owner.js";
import { OngoingTasks } from "../ongoing-tasks.js";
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
import { isOnlineTicket } from "../ticket-dispatch.js";
import { TicketExternalRuntime } from "../ticket-reconciler.js";
import { TicketInspectionService } from "../ticket-inspection.js";
import { TicketQuotaResumeService } from "../ticket-quota-pause.js";
import { TicketReconciler } from "../ticket-reconciler.js";
import { TicketStagedApplyService } from "../ticket-quota-pause.js";
import { resolveSettingsPreloadedTools } from "../tool-surface.js";
import type { HubDeviceController } from "../tools-devices.js";
import type { SteerTicketParams } from "../tools-router.js";
import { KuloUiCards, UiCardError } from "../ui-cards.js";
import { LocalVoiceAsr } from "../voice-asr.js";
import { KuloVoiceCalls } from "../voice-calls.js";
import { createVoiceContext } from "../voice-context.js";
import { persistVoiceFact } from "../voice-facts.js";
import { conversationAcceptsVoiceImage, delegateVoiceRequest } from "../voice-delegation.js";
import { KuloVoiceService, VoiceError } from "../voice-service.js";
import { createHubAssistantAssembly } from "./hub-assistant-wiring.js";
import type { HubSuperagentAssembly } from "./hub-superagent-wiring.js";
import { mutateProactivePreferencesWithRevision, WorkContinuityDoc } from "../work-continuity.js";
import type { KuloBackstageWakeEvent, ReconcilePendingOwnerWakesResult } from "../work-handoff.js";
import { createConfigServices, migrateHubNativeSearchPlan } from "./hub-bootstrap.js";
import { createHubCapabilityAssembly, type HubCapabilityAssembly } from "./hub-capabilities-wiring.js";
import { customizationToolsHost, handleExternalAgentPermission } from "./hub-confirmations.js";
import {
  type HubEventListener, type HubExtensionsBundle,
} from "./hub-extensions.js";
import type { ClusterDirtyKind, HubServiceRegistry } from "./hub-kernel.js";
import type { HubRuntime, HubRuntimeInit } from "./hub-runtime.js";
import { compact } from "./validation.js";

import { HubQuietDelivery } from "../quiet-delivery.js";

export interface HubInternals {
  quietDelivery: HubQuietDelivery;
  ext: HubExtensionsBundle; providerId: string; models: Models; providerManager: KuloProviderManager | null;
  defaultIdentityDir: string; mainWorkspaceDir: string; webDistDir?: string; settingsStore: LiveSettingsStore;
  releaseProxy: () => Promise<void>; stateOwner: HubStateOwner; bootGate: BootGateStartResult;
  bootWasFailover: boolean; kuloScrubDigest?: string; memScrubDigest?: string; hasCustomStorage: boolean;
  activeRootConversation: Conversation; listeners: Set<HubEventListener>; inlineWaiters: InlineDispatchWaiters;
  ticketBoard: TicketBoardProjection; externalTelemetry: ExternalTelemetryCache; delivery: HubDeliveryCoordinator;
  turnContext: TurnContextReader; computer: HubComputerControl;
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
  checkBackRuntime: CheckBackRuntime;
  superagent: HubSuperagentAssembly;
  reconcileOwnerWakes: (ctx?: Context) => Promise<ReconcilePendingOwnerWakesResult>;
  setBackstageWakeHandler: (handler: ((ev: KuloBackstageWakeEvent) => boolean | void | Promise<boolean | void>) | undefined) => void;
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

  let onNotifSubscriberAdded: (() => void) | undefined;
  const listeners = new (class extends Set<HubEventListener> {
    override add(l: HubEventListener): this {
      super.add(l);
      if (typeof l?.onNotification === "function") onNotifSubscriberAdded?.();
      return this;
    }
  })();
  const hasNotificationListeners = () => {
    for (const l of listeners) if (typeof l.onNotification === "function") return true;
    return false;
  };
  const emit = (fn: (l: HubEventListener) => void) => listeners.forEach(fn);
  const inlineWaiters = new InlineDispatchWaiters();
  const ticketBoard = new TicketBoardProjection();
  const externalTelemetry = new ExternalTelemetryCache();
  const delivery = new HubDeliveryCoordinator(harness);
  const turnContext = new TurnContextReader(harness);
  const computer = ext.computerController, mr = ext.memoryRuntime, bm = mr.builtinMemory;
  const assistantEchoSuppressor = new AssistantEchoSuppressor();

  const _rt = {
    ext, providerId, models, providerManager: pm, defaultIdentityDir, mainWorkspaceDir, webDistDir: config.webDistDir, settingsStore: ss,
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
    resumeIfNotRecovering: () => { if (!_rt.recovering && _rt.bootCompleted && !_rt.closed) harness.resume(); },
    broadcastTickets: (ctx) => rt._broadcastTickets(ctx),
    recordTicketOutwardAction: (tid, ep, k, lbl, ctx) => rt._recordTicketOutwardAction(tid, ep, k, lbl, ctx),
  };

  const personality = new KuloPersonality({ harness, identityFiles });
  uploads.setOnWrite(() => dirty("uploads"));
  identityFiles.setOnWrite(() => dirty("files"));
  const mcpApps = new McpAppBridgeService({ connections: cm });
  cm.setOnPersist(() => {
    dirty("files");
    mcpApps.reconcileConnections();
    ext.revalidateArchives(harness);
  });
  cm.localVault?.setOnChange(() => dirty("vault"));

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
  const {
    assistantLedger, ambientModel, sparkMail, larkConnector, appleHealth, haLanAudio, homeAssistant, quietLarkBinding,
    available, asstShared, assistantProactiveWake, assistantCoordinator, assistantSorter,
    assistantWatchRules, checkBackRuntime, superagent, reconcileOwnerWakes, setBackstageWakeHandler, closeHealthBridge,
  } = createHubAssistantAssembly({
    rt, init: p, state: _rt, delivery, runtimeGates, assistantEchoSuppressor, acpRelay, emit, hasNotificationListeners,
    lazy: {
      topics: () => topics,
      voice: () => voice,
      voiceCalls: () => voiceCalls,
      ongoingTasks: () => ongoingTasks,
    },
  });
  _rt.quietDelivery = new HubQuietDelivery({
    harness, ledger: assistantLedger, ambientModel, defaultProviderId: providerId, redact,
    getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir),
    larkBinding: quietLarkBinding, hubId: () => _rt.androidHubId || config.localEnvId || "kulo-hub",
    hasListener: hasNotificationListeners, isBlocked: () => _rt.closed || _rt.recovering || _rt.handoverBarrierActive,
    emit: e => emit(l => l.onNotification?.(e)), emitUrgent: e => emit(l => l.onUrgentPush?.(e)),
    emitLocalUrgent: e => emit(l => l.onUrgentLocal?.(e)),
  });
  let pendingNotifReconcile: ReturnType<typeof setImmediate> | null = null;
  onNotifSubscriberAdded = () => {
    _rt.quietDelivery.sync();
    if (_rt.closed || pendingNotifReconcile) return;
    pendingNotifReconcile = setImmediate(() => {
      pendingNotifReconcile = null;
      if (!_rt.closed && !_rt.recovering) {
        void assistantProactiveWake.reconcilePendingDeliveries(BG).catch(() => {});
      }
    });
    pendingNotifReconcile.unref?.();
  };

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
    harness, credentials: p.credentialStore, stateDir: config.stateDir, onChanged: bcastVoice,
    resolveModel: (pid, mid) => pm?.resolveConfiguredModel(pid, mid) ?? Promise.resolve(undefined),
    asr: p.voiceAsr ?? new LocalVoiceAsr({ stateDir: config.stateDir, onStatus: () => void bcastVoice().catch(logErr("[KuloVoice]")) }),
  });
  const checkVoiceTarget = (topicId: string, conversationId: number | undefined, expected?: string | null, target?: P.VoiceCallTargetSelection) =>
    harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc), topic = st.topics?.[topicId];
      if (!topic || topic.conversationId !== conversationId || st.conversationToTopic?.[String(conversationId)] !== topicId ||
          topic.archived || topic.deletedAt != null) {
        throw new VoiceError(409, "voice_topic_changed", "通话所属会话已变更。");
      }
      assertWorkspaceVoiceEnabled(st, topic, target);
      return chatProjectScope(tx, topic, undefined, expected);
    }, BG);
  const voiceCalls = new KuloVoiceCalls({
    voice, openLive: p.voiceOpenLive,
    canCreateCall: async (topicId, target) => {
      if (!_rt.acceptingNewWork || _rt.closed) throw new VoiceError(503, "voice_calls_closed", "语音服务已关闭。");
      if (topicId === "root" && mainArchive?.isArchivingRoot()) throw new VoiceError(409, "main_archive_in_progress", "主对话正在归档，请稍后再发起语音通话。");
      const st = await harness.snapshot(KuloStateDoc, BG);
      const topic = st?.topics && Object.hasOwn(st.topics, topicId) ? st.topics[topicId] : undefined;
      if (!topic || topic.deletedAt) throw new VoiceError(404, "voice_topic_not_found", "通话所属会话不存在或已删除。");
      if (topic.archived) throw new VoiceError(409, "topic_archived", "会话已归档，请还原后再发起语音通话。");
      assertWorkspaceVoiceEnabled(st, topic, target);
    },
    redact,
    checkTarget: async t => { await checkVoiceTarget(t.topicId, t.conversationId, t.projectScope, t); },
    acceptsImage: (t) => t.conversationId !== undefined
      ? conversationAcceptsVoiceImage({ harness, models, providerId, envs }, t.conversationId, t)
      : Promise.resolve(true),
    context: async (topicId, _principalId, resumeCallId, callGroupId, voiceTarget) => {
      const cache = await rt._voiceTopic(topicId), st = await harness.snapshot(KuloStateDoc, BG);
      const conversationId = Number(cache.conversation.id);
      const projectScope = await checkVoiceTarget(topicId, conversationId, undefined, voiceTarget);
      for (const tk of Object.values(st?.tickets ?? {})) {
        if (tk.originTopicId === topicId && tk.latestReport?.summary && !isSilentRecoveryFailure(st!, tk)) {
          voiceCalls.taskUpdated(topicId, tk.id, redact(tk.latestReport.summary), tk.status);
        }
      }
      const settings = live();
      const privilegedVoice = privateConnectionChat(st, conversationId, true, voiceTarget?.targetAgentId);
      const connectedApps = cm.listConnectionRecords()
        .filter(c => connectionPermitted(c, privilegedVoice) && !c.deviceStatus && c.status === "verified" && c.name.trim() &&
          (c.kind === "app" || c.kind === "connector" || (c.kind === "mcp" && !c.mcpDisabled &&
            !(c.mcpTransport === "http" && (c.mcpAuthMode ?? "oauth") === "oauth" && !c.mcpOAuthAuthorized))))
        .map(c => c.name.trim());
      const vc = await createVoiceContext({
        conversation: cache.conversation, harness, state: st,
        agentName: settings.presentation.agentName, userName: settings.presentation.userName,
        projectScope, resumeCallId, callGroupId, voiceTarget,
        envs: envs(), localEnvId: em.localEnvId,
        executionTrustMode: ss.getExecutionTrustMode(),
        webSearchAvailable: _rt.webSearchAvailable, connectedApps,
        builtinMemoryRecall: bm.isEffectiveActive() ? (inp, ctx) => bm.recallForVoice(inp, ctx) : undefined, redact,
      }, BG);
      return { ...vc, projectScope, conversationId, ...(cache.live.runFailure ? { priorFailureTaskId: cache.live.runFailure.taskId ?? "router" } : {}) };
    },
    transcript: (tid, ev, cid, convId, scope, groupId, video) => rt._recordVoiceTranscript(tid, ev, cid, convId, scope, groupId, video),
    remember: async (voiceTarget) => {
      const { topicId, conversationId, callId, text, projectScope } = voiceTarget;
      const { conversation } = await rt._voiceTopic(topicId);
      if (conversationId !== Number(conversation.id)) return;
      return persistVoiceFact({
        harness, target: { topicId, conversationId, conversation, archived: false }, callId, text, projectScope, voiceTarget,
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
  const owner = settingsOwner(config, text => cm.redact(text));
  const settingsAssistant: SettingsAssistant = new SettingsAssistant({
    owner,
    completeBackgroundTitle: (input) => ambientModel.completeZeroToolJson({ ...input, diagnosticPurpose: "settings_title" }),
    harness, cwd: mainWorkspaceDir, ...ext.settingsParts, connections: cm, settings: settingsView, providers, envs, agent: orchAgent,
    actionConfirmations, registerLocalModel: (inp, sig, rev) => modelConfiguration.registerLocalProvider(inp, sig, rev),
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
    workspaceRead: (cid) => rt.getCapabilitiesSnapshot(cid), skills,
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
    ...core, models, projectTools: ext.projectTools, isArchivingRoot: () => mainArchive?.isArchivingRoot() ?? false,
    onContextUpdated: (cid) => topics?.refreshByConversation(cid),
  });
  const topics: HubTopicManager = new HubTopicManager({
    ...core, listeners, voiceCalls, quietDelivery: _rt.quietDelivery, markWakeNotified: id => assistantProactiveWake.markWakeNotified(id),
    contextCompaction: {
      isCompacting: cid => contextGuard.isCompacting(cid),
      pruneCommittedBaseline: (cid, ctx, f) => ext.contextCompaction.pruneCommittedBaseline(cid, ctx, f),
    },
    onTopicIdle: (tid, cid, lv, val) => {
      superagent.noteForegroundActivity();
      superagent.maybeScheduleQuietTending(tid);
      bm.history.schedule(Number(cid));
      if (lv.author) chat.members.idle(tid, cid);
      if (lv.author || lv.runFailure) void chat.resumeWorkspaceReplies(tid, cid);
      else chat.inbox.kick(tid, cid);
      void contextGuard.maybeTriggerEarlyCompaction(tid, cid, lv.context, val, BG).catch(logErr("[KuloCompaction:idle]"));
      mediaDelivery?.onConversationIdle(cid);
    },
    isMainBrainBusy: (cid) => mainBrain?.runner.isBusy(cid) ?? false,
    abortMainBrain: cid => mainBrain.runner.abortConversation(cid),
    hasPendingMediaRelay: (cid) => mediaDelivery?.hasPendingRelay(cid) ?? false,
    decorateNotification: (ev, entries, maxId) => {
      const dec = assistantProactiveWake.decorateTopicNotification(ev, entries, maxId, true);
      if (dec) assistantEchoSuppressor.recordSelfNotification(dec.summary);
      return dec;
    },
    orchestrator: {
      resolveAgent: (assistant) => rt._resolveOrchestratorAgent(assistant), extensions: (r) => rt._orchestratorExtensions(r),
      tools: (r) => rt._orchestratorTools(r), mainWorkspaceDir,
    },
    completeBackgroundTitle: (input) => ambientModel.completeZeroToolJson({ ...input, diagnosticPurpose: "topic_title" }),
    projection: {
      hydrateMessages: (es, cid, ctx) => projection.hydrateMessages(es, cid, undefined, ctx),
      externalRun: cid => mainBrain?.runner.getProjectionRun(cid),
      voiceReplies: (val, cid) => projection.voiceReplies(val, cid),
      projectTopicMessages: (val, cid) => projection.projectTopicMessages(val, cid),
      projectTopicLiveState: (val, cid, conv) => chat.inbox.overlay(cid, chat.members.overlay(cid, projection.projectTopicLiveState(val, cid, conv))),
    },
    cleanup: {
      closeOrchestratorBrowserSession: (tid) => computer.closeTopic(tid),
      discardTicketStagedWorkspace: (tk) => stagedApply.discardTicketStagedWorkspace(tk),
      onParticipantsChanged: ctx => chat.members.reconcile(ctx),
      onTopicDeleted: async (tid, cid, ctx) => {
        await chat.members.reconcile(ctx);
        chat.inbox.cancel(cid);
        await mr.onTopicDeleted(tid, cid, ctx);
        await mediaDelivery?.onConversationDeleted(cid);
      },
    },
  });
  uploads.setOnChatScopeRevoked(() => topics.refreshAll());
  const chat: HubChatPipeline = new HubChatPipeline({
    memberLive: (v, cid, conv) => projection.projectTopicLiveState(v, cid, conv),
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
  const connectionsBridge = new HubConnectionsBridge({ ...core, mcpApps, settingsAssistant, steerTicket: steer,
    telegramStatus: privileged => getTelegramStatus(harness, privileged) });
  const hostActions = new HubHostActions({ ...core, steerTicket: steer, onAcpMainBrainRelay: acpRelay });
  const stagedApply = new TicketStagedApplyService({ ...core, workerTicketTask: ext.workerTicketTask });
  const remoteAgents = createHubRemoteAgentsService({
    harness, stateDir: config.stateDir, connectionManager: cm, uploads, providerManager: pm,
    memberWake: {workerTask: ext.workerTicketTask, online: t => isOnlineTicket(em, t)},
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
    workerOps: {
      workerTicketTask: ext.workerTicketTask,
      discardTicketStagedWorkspace: (tk) => stagedApply.discardTicketStagedWorkspace(tk),
    },
  });
  const mediaDelivery: HubMediaDelivery = new HubMediaDelivery({
    ...core, getRootConversationId: rootId, mediaJobs: () => mediaJobs, capabilities, redact, settingsAssistant, topics,
    ticketWaitPort: {
      queueWaitReconcile: delivery => ticketReconciler.queueWaitReconcile(delivery),
    },
    onAcpMainBrainRelay: acpRelay,
  });
  computer.attachRuntime({
    ...core, capabilities, mediaDelivery, steerTicket: steer,
    resolveChatTurnSource: async (cid, tid, ctx) => {
      const st = await harness.snapshot(KuloStateDoc, ctx);
      const topicId = st?.conversationToTopic?.[String(cid)] ?? "root";
      const topic = st?.topics?.[topicId];
      if (!topic || topic.deletedAt) throw new Error("会话已删除。");
      const turn = await turnContext.deviceContext(cid, ctx, tid, topic);
      const r0 = turn.routings[0];
      const devId = r0?.sourceDeviceId;
      const source = devId
        ? { deviceId: devId, name: em.getEnvDescriptor(devId)?.name ?? devId, kind: r0?.sourceKind ?? "computer" as const }
        : undefined;
      return { topicId, source };
    },
    reconfigureConversations: (ctx) => rt._reconfigureAllConversations(ctx),
    onAcpMainBrainRelay: acpRelay,
    onComputerSurfacesChanged: (tid, surfaces) => emit((l) => l.onComputerSurfaces?.(tid, surfaces)),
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
      closeOrchestratorBrowserSessionByConversation: (cid) => computer.closeByConversation(cid),
      onActiveRootChanged: (conv) => { _rt.activeRootConversation = conv; },
      broadcastTicketsAndBoards: (ctx) => rt._broadcastTickets(ctx),
    },
  });
  const sideQuestions = new SideQuestionService({
    ...core, redactionExt: ext.redactionExt, isArchivingRoot: () => mainArchive.isArchivingRoot(),
    resolveOrchestratorAgent: orchAgent, redact,
  });
  const ticketReconciler: TicketReconciler = new TicketReconciler({
    ...core, config,
    ports: {
      discardOutput: id => externalRuntime.discardOutput(id),
      rescheduleStopped: (id, epoch) => ongoingTasks.rescheduleStopped(id, epoch),
      ...sharedTicketPorts, connectionsBridge, notifyInlineWaiters: (tid) => inlineWaiters.notify(tid),
      ensureTopicWatchedByConversation: (cid, ctx) => topics.ensureTopicWatchedByConversation(cid, ctx),
      broadcastProjects: () => rt._broadcastProjects(), steerTicket: steer, onAcpMainBrainRelay: acpRelay,
    },
  });
  topics.collaboration.onAgentDisabled = id => ticketReconciler.parkDisabledMember(id);
  const ticketControl = new TicketControlService({
    ...core,
    ports: {
      ...sharedTicketPorts, turnContext, reconciler: ticketReconciler, ticketDispatch,
      onWorkspaceTaskEnded: (tid, cid) => { chat.members.idle(tid, cid); void chat.resumeWorkspaceReplies(tid, cid); },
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
    customizationEnabled: !!config.customization,
    stateDir: config.stateDir, getWebDistDir: () => _rt.webDistDir, harness, envManager: em, computer, settingsStore: ss, ambientModel,
    memoryRuntime: mr, personality, skills, search, uploads, uiCards,
    proposeSkill: (cid, input) => settingsAssistant.proposeMainSkillChange(cid, input),
    voice, mediaJobs, appleHealth, connectionsBridge, mediaDelivery, getAndroidHubId: () => _rt.androidHubId, redact, knownSecrets: () => cm.knownSecrets,
    prepareDeviceAlert: input => _rt.quietDelivery.prepareDeviceAlert(input),
    canNotify: () => _rt.quietDelivery.canAlert(), permitsAlert: () => _rt.quietDelivery.allowsLocal(),
  });
  _rt.capAssembly = capAssembly;
  const externalClientAdmin = new ExternalClientAdminService({
    ...core, remoteAgents, applyLiveSettings: (doc, ctx) => rt._applyLiveSettings(doc, ctx),
    getSettingsView: settingsView, emitSettings: (v) => rt._emitSettings(v),
  });
  const externalRuntime = new TicketExternalRuntime({
    execution: (t, name, args, id, ctx, bytes) => ticketDispatch.executionAction(t, name, args, id, bm.isSharedEffectiveActive(), ctx, bytes),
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
    customization: config.customization,
    inspectUpdate: id => _rt.deviceController?.inspectUpdate?.(id),
    customizationTools: config.customization ? customizationToolsHost(() => rt) : undefined,
    memberConnectionScope: () => canonicalFingerprint([
      cm.listConnectionRecords().filter(r => r.allAgentsAvailable === true).map(r => [r.id, r.revision, r.deviceStatus]),
      getTelegramStatus(harness, false).map(c => [c.id, c.deviceId, c.accountLabel, c.remark]),
    ]),
    archive: { stateDir: config.stateDir, nodeId: em.localEnvId, mcpAuthority: () => cm.mcpAuthority(),
      redact: text => P.redactSensitiveText(P.redactDeviceInvitationText(text), cm.knownSecrets, { toolArchive: true }) },
    service: (conversationId, sourceEntryId, args) => _rt.specialists.requests.call({ conversationId, sourceEntryId }, args),
    evolve: (cid, source, input, signal) => _rt.specialists.evolver.propose(cid, source, input, signal),
    ...core, uiCards, getSettings: live, getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir), ambientModel,
    onConversationIdle: (tid, cid) => { chat.members.idle(tid, cid); void chat.resumeWorkspaceReplies(tid, cid); },
    memory: { builtinMemory: bm, getForgottenTerms: (pid, source) => personality.getForgottenTerms(pid, source) },
    history,
    capabilities: capAssembly.mainBrainCapabilities,
    listComputerSurfaces: (tid) => computer.registry.listViews(tid),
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
      inspectGroupTask: (taskId, convId, ctx = BG, assistant) => ticketInspection.inspectGroupTask(taskId, convId, ctx, assistant),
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
      service: (conversationId, sourceEntryId, args) => _rt.specialists.requests.call({ conversationId, sourceEntryId }, args),
      readProactivePreferences: async (projectId) => {
        const [data, terms] = await Promise.all([
          identityFiles.read("proactive-preferences.md", {
            readRevisionFloor: async () => (await harness.snapshot(WorkContinuityDoc, BG))?.proactivePreferencesRevision ?? 0,
          }),
          personality.getForgottenTerms(projectId, "personal"),
        ]);
        const authPrefsRev = data.version.preferencesRevision ?? 0;
        return {
          file: data.file,
          exists: data.exists,
          version: { ...data.version, preferencesRevision: authPrefsRev },
          lastBackupId: data.lastBackup?.backupId ?? null,
          lastBackup: null,
          proactivePreferencesRevision: authPrefsRev,
          content: filterForgottenMarkdown(data.content, terms),
        };
      },
      writeProactivePreferences: async (req) => {
        const saved = await mutateProactivePreferencesWithRevision(
          harness, identityFiles, { ...req, userEntryId: req.sourceEntryId }, BG,
        );
        return {
          file: saved.file,
          version: saved.version,
          backupId: saved.backupId,
          unchanged: saved.unchanged,
          metadata: saved.metadata,
          proactivePreferencesRevision: saved.proactivePreferencesRevision,
        };
      },
      redact: redactAsst,
    },
    onLiveChange: (tid, cid) => { chat.members.refresh(cid); topics.refreshTopicLive(tid); }, redact,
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
    changed: async () => {
      runtimeGates.resumeIfNotRecovering();
      await checkBackRuntime.onScheduleChanged(BG).catch(() => {});
      await rt._broadcastTickets(BG);
    },
  });
  Object.assign(_rt, {
    runtimeGates, closeHealthBridge, checkBackRuntime, superagent, reconcileOwnerWakes, setBackstageWakeHandler, capAssembly, watchdog, failureRecovery,
    projection, contextGuard, topics, chat, connectionsBridge, hostActions, stagedApply, ticketDispatch,
    mediaDelivery, mainArchive, ticketReconciler, ticketControl, ticketQuotaResume, externalClientAdmin,
    externalRuntime, mainBrain, ticketInspection, specialists: new SpecialistServices(rt, harness, ambientModel, assistantLedger, redactAsst, owner?.confirm),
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
