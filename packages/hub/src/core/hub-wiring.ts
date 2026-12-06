import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Credential, Models } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloActionConfirmations } from "../action-confirmations.js";
import { AgentConfigurationDoc, KuloAgentConfiguration } from "../agent-configuration.js";
import { KuloAndroidNotifications } from "../android-notifications.js";
import { AssistantEchoSuppressor } from "../assistant-echo.js";
import { AssistantLedger } from "../assistant-ledger.js";
import { AssistantDoc, ensureAssistantState } from "../assistant-state.js";
import { createHubAppleHealthWiring, createHubAssistantRuntime, createHubAssistantServices } from "../assistant-wiring.js";
import { KuloCapabilities } from "../capabilities.js";
import { HaLanAudioRelay } from "../connectors/ha-lan-audio.js";
import { HomeAssistantService } from "../connectors/home-assistant.js";
import { HubContextGuard } from "../context-guard.js";
import { KuloConversationHistory } from "../conversation-history.js";
import type { KuloCustomizationService } from "../customization.js";
import type { LoadedBillionContextPackage } from "../extension-packages.js";
import { ExternalAgentQuotaService } from "../external-agent-quotas.js";
import { ExternalClientAdminService } from "../external-client-admin.js";
import { KuloExtensions } from "../extensions.js";
import { bindHubHealthWatchBridge } from "../health-wiring.js";
import { HindsightLocalService } from "../hindsight-service.js";
import { HubChatPipeline } from "../hub-chat-pipeline.js";
import type { HubComputerController } from "../hub-computer-controller.js";
import { HubConnectionsBridge } from "../hub-connections-bridge.js";
import { HubDeliveryCoordinator } from "../hub-delivery-coordinator.js";
import { HubMessageProjection } from "../hub-display-projection.js";
import { HubHostActions } from "../hub-host-actions.js";
import { InlineDispatchWaiters, TurnContextReader, type HubRuntimeGates, type LiveSettingsStore } from "../hub-kernel-ports.js";
import { HubMediaDelivery } from "../hub-media-delivery.js";
import { HubTopicManager } from "../hub-topic-manager.js";
import { HubFailureRecovery, HubWatchdog } from "../hub-watchdog.js";
import { KuloImageConfiguration } from "../image-configuration.js";
import { isPrivateLocalModelEndpoint } from "../local-model-endpoint.js";
import { createMainBrainWiring } from "../main-brain-wiring.js";
import { MainConversationArchiveService } from "../main-conversation-archive.js";
import { McpAppBridgeService } from "../mcp-app-bridge.js";
import { KuloMediaJobs } from "../media-jobs.js";
import { MemoryLlmBridge } from "../memory-llm-bridge.js";
import { KuloMemoryService } from "../memory-service.js";
import { KuloModelConfiguration, ModelConfigurationDoc } from "../model-configuration.js";
import { KuloPersonality } from "../personality.js";
import { KuloProjects } from "../projects.js";
import { API_KEY_ORIGIN_ENV, type KuloProviderManager } from "../providers.js";
import { collectRelationshipInput } from "../relationship-evidence.js";
import type { BootGateStartResult } from "../restart-gate.js";
import { PROACTIVE_WAKE_MAX_TURNS } from "../run-health-policy.js";
import { ExternalTelemetryCache } from "../scheduler-external-settle.js";
import { KuloSearch } from "../search.js";
import { SettingsAssistant } from "../settings-assistant.js";
import * as S from "../settings.js";
import { SideQuestionService } from "../side-questions.js";
import { stageProjectSkillSource } from "../skill-source-env.js";
import { KuloSkills } from "../skills.js";
import type { HubStateOwner } from "../state-owner.js";
import { KuloStateDoc, isTicketUnfinished, notifySlotWaiters } from "../state.js";
import { KuloSubagentRunner } from "../subagent-runner.js";
import { isSilentRecoveryFailure } from "../task-recovery.js";
import { TicketBoardProjection } from "../ticket-board.js";
import { cloneDurable } from "../ticket-card-view.js";
import { TicketControlService } from "../ticket-control-service.js";
import { TicketDispatchService } from "../ticket-dispatch-service.js";
import { androidTargetsOf } from "../ticket-dispatch.js";
import { TicketExternalRuntime } from "../ticket-external-runtime.js";
import { TicketInspectionService } from "../ticket-inspection.js";
import { TicketQuotaResumeService } from "../ticket-quota-pause.js";
import { TicketReconciler } from "../ticket-reconciler.js";
import { TicketStagedApplyService } from "../ticket-staged-apply.js";
import { resolveSettingsPreloadedTools } from "../tool-surface.js";
import type { HubDeviceController } from "../tools-devices.js";
import type { SteerTicketParams } from "../tools-router.js";
import { KuloUiCards, UiCardError } from "../ui-cards.js";
import { KuloUsageCaps } from "../usage-caps.js";
import { LocalVoiceAsr } from "../voice-asr.js";
import { KuloVoiceCalls } from "../voice-calls.js";
import { createVoiceContext } from "../voice-context.js";
import { KuloVoiceService, VoiceError } from "../voice-service.js";
import { canReviewRelationship, reviewRelationship } from "./hub-confirmations.js";
import {
  assertMemoryIdentitySeparation, isLoopbackEndpointUrl, resolveAgentModelAndThinking,
  resolveHubOrchestratorTargetEnvId, type HubEventListener, type HubExtensionsBundle,
} from "./hub-extensions.js";
import type { ClusterDirtyKind, HubServiceRegistry } from "./hub-kernel.js";
import type { HubRuntime, HubRuntimeInit } from "./hub-runtime.js";
import { compact } from "./validation.js";

export interface HubInternals {
  ext: HubExtensionsBundle; providerId: string; models: Models; providerManager: KuloProviderManager | null;
  defaultIdentityDir: string; mainWorkspaceDir: string; settingsStore: LiveSettingsStore;
  releaseProxy: () => Promise<void>; stateOwner: HubStateOwner; bootGate: BootGateStartResult;
  bootWasFailover: boolean; kuloScrubDigest?: string; memScrubDigest?: string; hasCustomStorage: boolean;
  activeRootConversation: Conversation; listeners: Set<HubEventListener>; inlineWaiters: InlineDispatchWaiters;
  ticketBoard: TicketBoardProjection; externalTelemetry: ExternalTelemetryCache; delivery: HubDeliveryCoordinator;
  turnContext: TurnContextReader; computer: HubComputerController;
  voiceTranscriptions: Map<string, Promise<P.ChatAttachment>>; contextPreferenceUpdates: Set<Promise<void>>;
  lanHttpEndpointProvider?: () => { lanReachable: boolean; port: number } | undefined;
  customizationService?: Promise<KuloCustomizationService>; customizationInstance?: KuloCustomizationService;
  contextPackage: LoadedBillionContextPackage | null; contextPackageLoad: Promise<LoadedBillionContextPackage | null> | null;
  contextEnabled: boolean; ttsEnabled: boolean; webSearchAvailable: boolean; assistantActive: boolean;
  deviceController?: HubDeviceController; uploadCleanupTimer: ReturnType<typeof setInterval> | null;
  cleanupRetryTimer: ReturnType<typeof setTimeout> | null; cleanupRetryDelayMs: number;
  bootCompleted: boolean; recovering: boolean; acceptingNewWork: boolean; closed: boolean;
  closing?: Promise<void>; androidHubId: string;
  onClusterDirty?: (kind: ClusterDirtyKind, options?: { immediate?: boolean }) => void;
  hasRemoteStandbys?: () => boolean; clusterCloseHook?: () => Promise<void>;
  clusterHostContext?: { localNodeId: string; legacyLocalNodeId?: string };
  handoverBarrierActive: boolean; handoverBarrierTimer: ReturnType<typeof setTimeout> | null;
  runtimeGates: HubRuntimeGates; closeHealthBridge: () => Promise<void>;
  androidNotifications: KuloAndroidNotifications; subagentRunner: KuloSubagentRunner;
  watchdog: HubWatchdog; failureRecovery: HubFailureRecovery; projection: HubMessageProjection;
  contextGuard: HubContextGuard; topics: HubTopicManager; chat: HubChatPipeline;
  connectionsBridge: HubConnectionsBridge; hostActions: HubHostActions; stagedApply: TicketStagedApplyService;
  ticketDispatch: TicketDispatchService; mediaDelivery: HubMediaDelivery; mainArchive: MainConversationArchiveService;
  ticketReconciler: TicketReconciler; ticketControl: TicketControlService; ticketQuotaResume: TicketQuotaResumeService;
  externalClientAdmin: ExternalClientAdminService; externalRuntime: TicketExternalRuntime;
  mainBrain: ReturnType<typeof createMainBrainWiring>; ticketInspection: TicketInspectionService;
}

export type HubWiredServices = Omit<HubServiceRegistry, "rootConversation"> & {
  appleHealth: ReturnType<typeof createHubAppleHealthWiring>; _rt: HubInternals;
};

const BG = BACKGROUND_CONTEXT;
const DEFAULT_MEM_URLS = {
  openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com", groq: "https://api.groq.com/openai/v1",
  ollama: "http://127.0.0.1:11434",
} as const;

const extClientIdOf = (role?: P.RolePreset) =>
  role?.external ? role.externalClientId?.trim() || P.externalClientConnectionId(role.external) : undefined;
const hasRoleWithClient = (roles: Record<string, P.RolePreset>, cid: string) =>
  Object.values(roles).some((r) => extClientIdOf(r) === cid);

export function wireHubServices(rt: HubRuntime, p: HubRuntimeInit): HubWiredServices {
  const {
    config, envManager: em, harness, connectionManager: cm, uploads, identityFiles, models,
    providerId, providerManager: pm, defaultIdentityDir, mainWorkspaceDir, settingsStore: ss, ext,
  } = p;
  const redact = (t: string) => cm.redact(t);
  const redactAsst = (t: string) => redact(P.redactSensitiveText(t));
  const live = () => ss.get();
  const dirty = (k: ClusterDirtyKind) => rt._notifyClusterDirty(k);
  const bcastCaps = () => rt._broadcastCapabilities();
  const bcastVoice = () => rt._broadcastVoice();
  const steer = (req: SteerTicketParams, ctx?: Context) => rt.steerTicket(req, ctx);
  const orchAgent = () => rt._resolveOrchestratorAgent();
  const effMem = () => rt._effectiveMemoryConfig(live().memory);
  const settingsView = () => rt.getSettingsView();
  const providers = () => rt.listProviders();
  const envs = () => em.listEnvs();
  const logErr = (tag: string) => (e: unknown) => console.error(tag, redact(e instanceof Error ? e.message : String(e)));

  const listeners = new Set<HubEventListener>();
  const inlineWaiters = new InlineDispatchWaiters();
  const ticketBoard = new TicketBoardProjection();
  const externalTelemetry = new ExternalTelemetryCache();
  const delivery = new HubDeliveryCoordinator(harness);
  const turnContext = new TurnContextReader(harness);
  const computer = ext.computerController;
  const mr = ext.memoryRuntime;
  const bm = mr.builtinMemory;
  const assistantEchoSuppressor = new AssistantEchoSuppressor();

  const _rt = {
    ext, providerId, models, providerManager: pm, defaultIdentityDir, mainWorkspaceDir, settingsStore: ss,
    releaseProxy: p.releaseProxy, stateOwner: p.stateOwner, bootGate: p.bootGate,
    bootWasFailover: p.bootWasFailover, kuloScrubDigest: p.kuloScrubDigest,
    hasCustomStorage: Boolean(p.hasCustomStorage), activeRootConversation: p.rootConversation,
    listeners, inlineWaiters, ticketBoard, externalTelemetry, delivery, turnContext, computer,
    voiceTranscriptions: new Map<string, Promise<P.ChatAttachment>>(),
    contextPreferenceUpdates: new Set<Promise<void>>(),
    contextPackage: null, contextPackageLoad: null,
    contextEnabled: false, ttsEnabled: false, webSearchAvailable: true, assistantActive: false,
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

  const usageCaps = new KuloUsageCaps({ harness });
  const personality = new KuloPersonality({
    harness, identityFiles, collectRelationshipInput: (since) => collectRelationshipInput(harness, since),
    canReviewRelationship: () => canReviewRelationship(rt),
    isUsageCapped: () => usageCaps.isCappedFor("personality").capped,
    reviewRelationship: (inp) => reviewRelationship(rt, inp),
    onError: (e) => console.error("[KuloPersonality]", e),
  });
  const androidNotifications = new KuloAndroidNotifications({
    stateDir: config.stateDir, models, agent: orchAgent, hubId: () => _rt.androidHubId, redact,
    completeBackgroundJson: (inp) => rt.ambientModel?.completeDedicatedBackgroundJson(inp),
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

  const subagentRunner = new KuloSubagentRunner({
    harness, envManager: em, isClosed: () => _rt.closed,
    getRoles: () => live().roles, getMaxSubagentsPerTicket: () => live().executor.maxSubagentsPerTicket ?? 4,
    resolveSubagentAgent: (sub, reqTh) => {
      const m = live().model;
      const th: P.ThinkingEffort = sub?.thinkingLevel === "auto" ? reqTh ?? m.thinkingLevel : sub?.thinkingLevel ?? reqTh ?? m.thinkingLevel;
      return resolveAgentModelAndThinking(models, providerId, sub?.provider?.trim() || m.defaultProvider, sub?.modelId?.trim() || m.defaultModel, th, m);
    },
    buildSubagentTools: (tk, readOnly) => rt._workerTools({
      executionDomain: tk.executionDomain, androidTargetIds: androidTargetsOf(tk),
      allowSubagents: false, isSubagent: true, readOnly, hasProject: Boolean(tk.projectId),
    }),
    syncSubagentConversation: (conv, tk, sub, ctx) => rt._syncSingleSubagentConversation(conv, tk, sub, ctx),
    touchParentActivity: (tid) => watchdog.touchActivity(tid),
  });
  const watchdog = new HubWatchdog({
    harness, getRootConversation: () => _rt.activeRootConversation,
    revokeTicketConnections: (tid) => { void cm.revoke(tid); },
    isClosed: () => _rt.closed, isHandoverBarrierActive: () => _rt.handoverBarrierActive,
    getWatchdogMinutes: () => live().executor.watchdogMinutes ?? 0,
    checkIntervalMs: p.watchdogCheckIntervalMs, ...compact({ stallMsOverride: p.watchdogStallMsOverride }),
  });
  const failureRecovery = new HubFailureRecovery({
    harness, getRootConversation: () => _rt.activeRootConversation, failureRecoveryTask: ext.failureRecoveryTask,
    isClosed: () => _rt.closed, isRecovering: () => _rt.recovering,
    isExecutorPaused: () => live().executor.paused, broadcastTickets: (ctx) => rt._broadcastTickets(ctx),
  });

  const history = new KuloConversationHistory({ harness, stateDir: config.stateDir });
  const assistantLedger = new AssistantLedger({ stateDir: config.stateDir });
  assistantLedger.setOnWrite(() => dirty("assistant"));
  const { ambientModel, sparkMail, larkConnector } = createHubAssistantServices({
    harness, envManager: em, ledger: assistantLedger, redact: redactAsst,
    model: { stateDir: config.stateDir, models, defaultModel: () => orchAgent().model, modelConfig: () => live().model },
    onLarkEvents: (prof, evs) => rt._ingestInternalAssistantEvents("lark-cli", evs, `lark:${prof}`),
  });
  const appleHealth = createHubAppleHealthWiring(harness, {
    stateDir: config.stateDir, identityDir: config.identityDir,
    getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir),
    ambientModel, uploads, isAssistantCloudCapped: () => usageCaps.isCappedFor("assistant").capped,
    canWrite: () => _rt.acceptingNewWork && !_rt.recovering && !_rt.handoverBarrierActive,
    vault: cm.localVault, rememberSecrets: (vals) => cm.rememberSecrets(vals), redact: redactAsst,
  });
  appleHealth.setOnWrite(() => dirty("memory"));
  const haLanAudio = new HaLanAudioRelay();
  const homeAssistant = new HomeAssistantService({
    vault: cm.localVault, ledger: assistantLedger, stateDir: config.stateDir, lanAudioRelay: haLanAudio, redact: redactAsst,
    persistedConfig: async () => {
      const raw = (await harness.snapshot(AssistantDoc, BG))?.homeAssistant ?? { enabled: false };
      if (raw.enabled && raw.baseUrl && isLoopbackEndpointUrl(raw.baseUrl) && rt._isLoopbackPaused((raw as { boundNodeId?: string }).boundNodeId)) {
        return { ...raw, enabled: false };
      }
      return raw;
    },
    saveConfig: async (next) => {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(AssistantDoc);
        ensureAssistantState(doc);
        const hc = _rt.clusterHostContext;
        const boundNodeId = next.baseUrl && isLoopbackEndpointUrl(next.baseUrl) && hc && hc.localNodeId !== "local" ? hc.localNodeId : undefined;
        doc.homeAssistant = compact({
          enabled: next.enabled, baseUrl: next.baseUrl || undefined,
          sentinel: next.sentinel, announce: next.announce, boundNodeId,
        }) as typeof doc.homeAssistant;
        doc.revision += 1;
      }, BG);
    },
    onAlertEvent: (ev) => { void rt._ingestInternalAssistantEvents("home-assistant", [ev]).catch(() => {}); },
    onSituationResolved: (key) => { void assistantRuntime.coordinator.resolveSituationByKey(key).catch(() => {}); },
    synthesizeTts: (text) => voice.synthesize(text).then((o) => ({ bytes: o.bytes, mimeType: o.mimeType }), () => undefined),
    lanHttpEndpoint: () => _rt.lanHttpEndpointProvider?.(),
    completeVisionJson: (inp) => ambientModel.completeZeroToolVisionJson(inp),
  });
  if (homeAssistant.sentinel) em.protectPaths([homeAssistant.sentinel.snapshotDir]);

  const assistantRuntime = createHubAssistantRuntime({
    harness, ledger: assistantLedger, ambientModel, echoSuppressor: assistantEchoSuppressor,
    envManager: em, uploads, sparkMail, homeAssistant, larkConnector, redact: redactAsst,
    agentName: () => live().presentation.agentName,
    isForegroundBusy: () => voiceCalls.hasActiveCalls() || topics.inspectBusyTopics().length > 0,
    isVoiceCallActive: () => voiceCalls.hasActiveCalls(),
    canMutateState: () => !_rt.closed && !_rt.recovering && !_rt.handoverBarrierActive,
    isAssistantCloudCapped: () => usageCaps.isCappedFor("assistant").capped,
    isMainModelLocal: () => {
      const a = orchAgent();
      const m = models.getModel(a.model.provider, a.model.modelId);
      return Boolean(m?.baseUrl && isPrivateLocalModelEndpoint(m.baseUrl));
    },
    createDetachedOrchestratorConversation: async (ctx) => ({
      id: (await harness.createConversation({
        ownership: { kind: "ownerless" },
        agent: {
          ...orchAgent(), extensions: rt._orchestratorExtensions(false),
          tools: rt._orchestratorTools(false), cwd: mainWorkspaceDir, maxTurns: PROACTIVE_WAKE_MAX_TURNS,
        },
      }, ctx)).id,
    }),
    queueChat: (tid, fn) => delivery.queueChat(tid, fn),
    resolveWatchedTopic: (tid, ctx) => topics.resolveWatchedTopic(tid, ctx),
    resumeIfNotRecovering: () => runtimeGates.resumeIfNotRecovering(),
    onItemsChanged: (rev, items) => rt._emitAssistantItems(rev, items),
    onTopicsChanged: (ts) => topics.emitTopics(ts),
    onTopicContentChanged: (tid) => topics.refreshTopic(tid),
    emitNotification: (ev) => { for (const l of listeners) l.onNotification?.(ev); },
  });
  const closeHealthBridge = bindHubHealthWatchBridge({ appleHealth, harness, proactiveWake: assistantRuntime.proactiveWake }).close;
  em.setConnectorHandlers({ onEvents: (envId, batch) => rt._ingestConnectorBatch(envId, batch) });

  const extensions = new KuloExtensions({
    harness, stateDir: config.stateDir, operationTask: ext.extensionsExt.operationTask, packages: p.extensionPackages,
    compaction: { enable: () => rt._enableContextExtension(), stop: () => rt._stopContextExtension() },
    onChange: () => { void bcastCaps().catch(logErr("[KuloExtensions]")); },
  });
  const memoryLlmBridge = new MemoryLlmBridge({ stateDir: config.stateDir, models, redact });
  const memoryService = new KuloMemoryService({
    harness, operationTask: ext.memoryServiceExt.operationTask,
    local: new HindsightLocalService({ stateDir: config.stateDir, bridgeFile: memoryLlmBridge.descriptorPath }),
    credentials: p.credentialStore, settings: settingsView, memory: () => live().memory,
    validateMemory: (mem) => assertMemoryIdentitySeparation(mem, config, em),
    applied: async (doc) => { await rt._applyAndEmitSettings(doc, BG); },
    validateKuloModel: async (cid, mid) => {
      const prov = (await providers()).find((i) => i.id === cid);
      if (!prov) return { ok: false, error: `未找到模型连接 ${cid}，请先在「模型」设置添加。` };
      if (!prov.authenticated) return { ok: false, error: `模型连接「${prov.name}」尚未配置凭据或未登录，请先在「模型」设置完成授权。` };
      if (!models.getModel(cid, mid)) return { ok: false, error: `模型连接「${prov.name}」下未找到对话模型 ${mid}。` };
      return { ok: true };
    },
    resolveModelCredential: async (m) => m.provider === "kulo" || !m.connectionId ? undefined
      : pm?.resolveServiceApiKey(m.connectionId, m.model, m.baseUrl ?? DEFAULT_MEM_URLS[m.provider]),
    resolveServiceCredential: async (cid, mid, url) => pm?.resolveProbeApiKey(cid, url) ?? pm?.resolveServiceApiKey(cid, mid, url),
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
    harness, credentials: p.credentialStore, envs, browser: (id, req) => em.requestBrowser(id, req), onChanged: bcastCaps,
    resolveProviderApiKey: (pid, url) => pm?.resolveProbeApiKey(pid, url) ?? Promise.resolve(undefined),
  });
  const imageConfiguration = new KuloImageConfiguration({
    harness, capabilities, providers, discover: (req) => rt._discoverProviderModels(req), onChanged: bcastCaps,
  });

  const commitAgentOp = async <T extends object>(
    bucket: "commits" | "clientCommits" | "removals", opKey: string, fp: string, commit: T, conflictMsg: string,
    apply: (doc: S.KuloDurableSettings, tx: Parameters<Parameters<typeof harness.commit>[0]>[0]) => Promise<void> | void,
  ) => rt._applyAndEmitSettings(await harness.commit(async (tx) => {
    const doc = await tx.doc(S.KuloSettingsDoc);
    const ops = await tx.doc(AgentConfigurationDoc);
    const prior = (ops[bucket] as Record<string, { fingerprint: string }> | undefined)?.[opKey];
    if (prior) {
      if (prior.fingerprint !== fp) throw new S.SettingsUpdateError(409, conflictMsg);
      return cloneDurable(doc) as S.KuloDurableSettings;
    }
    await apply(doc, tx);
    if (!ops[bucket]) ops[bucket] = {};
    (ops[bucket] as Record<string, unknown>)[opKey] = cloneDurable(commit);
    return cloneDurable(doc) as S.KuloDurableSettings;
  }, BG), BG);

  const modelConfiguration = new KuloModelConfiguration({
    harness, settings: settingsView, providers, redact, rememberSecrets: (v) => cm.rememberSecrets(v),
    discover: (r) => rt._discoverProviderModels(r), probe: (r, s) => rt._probeModel(r, s),
    resolveMetadata: (r) => rt._resolveModelMetadata(r), onChanged: bcastCaps,
    hasSavedProviderKey: async (id, url) => Boolean(await pm?.resolveProbeApiKey(id, url)),
    saveProvider: async ({ provider, expectedSettingsRevision, defaultModelId, apiKey, operationKey, fingerprint, commit }) => {
      let prevCred: Credential | undefined;
      let wroteCred = false;
      const origin = new URL(provider.baseUrl).origin;
      const nextDoc = await harness.commit(async (tx) => {
        const doc = await tx.doc(S.KuloSettingsDoc);
        const ops = await tx.doc(ModelConfigurationDoc);
        const prior = ops.commits?.[operationKey];
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new S.SettingsUpdateError(409, "此模型保存标识已用于另一份配置。");
          return cloneDurable(doc) as S.KuloDurableSettings;
        }
        const model = {
          ...cloneDurable(doc.model), customProviders: [...(doc.model.customProviders ?? []).filter((i) => i.id !== provider.id), provider],
          ...(defaultModelId ? { defaultProvider: provider.id, defaultModel: defaultModelId, mainBrain: undefined } : {}),
        };
        S.applySettingsBlockUpdate(doc, "model", expectedSettingsRevision, model);
        if (apiKey) {
          await p.credentialStore.modify(provider.id, async (cur) => {
            prevCred = cur;
            wroteCred = true;
            return { type: "api_key", key: apiKey, env: { ...(cur?.type === "api_key" ? cur.env : undefined), [API_KEY_ORIGIN_ENV]: origin } };
          });
        }
        ops.commits ??= {};
        ops.commits[operationKey] = cloneDurable(commit);
        return cloneDurable(doc) as S.KuloDurableSettings;
      }, BG).catch(async (cause: unknown) => {
        if (wroteCred) {
          await p.credentialStore.modify(provider.id, async (cur) =>
            cur?.type === "api_key" && cur.key === apiKey && cur.env?.[API_KEY_ORIGIN_ENV] === origin ? prevCred : cur);
        }
        throw cause;
      });
      return rt._applyAndEmitSettings(nextDoc, BG);
    },
  });
  const externalClientQuotas = new ExternalAgentQuotaService({
    getClients: () => P.deriveConnectedExternalClients(live().roles, live().externalClients),
    getEnvDescriptor: (id) => em.getEnvDescriptor(id), getEnvConnectionState: (id) => em.getConnectionState(id),
    requestQuota: (id, binding, sig) => em.requestExternalAgent(id, { operation: "quota", binding }, sig), redact,
  });
  const agentConfiguration = new KuloAgentConfiguration({
    harness, settings: settingsView, envs, redact,
    projects: async () => (await projects.list(BG)).map((pr) => ({ id: pr.id, name: pr.name, envId: pr.deviceId })),
    request: (id, req) => em.requestExternalAgent(id, req),
    verifyRoundtrip: (draft, nonce) => externalClientAdmin.verifyRoundtrip(draft, nonce),
    saveRole: ({ role, models: roleModels, expectedRevision, operationKey, fingerprint, commit }) =>
      commitAgentOp("commits", operationKey, fingerprint, commit, "此保存标识已用于其他智能体配置。", (doc) => {
        const cid = role.externalClientId;
        const oldCid = extClientIdOf(doc.roles[role.id]);
        const nextRoles = { ...cloneDurable(doc.roles), [role.id]: role };
        const removeIds = oldCid && oldCid !== cid && !hasRoleWithClient(nextRoles, oldCid) ? [oldCid] : undefined;
        S.applySettingsBlockUpdate(doc, "roles", expectedRevision, nextRoles, compact({
          externalAgents: true, clientModels: cid && roleModels ? { [cid]: roleModels } : undefined, removeClientIds: removeIds,
        }));
      }),
    saveClient: ({ client, expectedRevision, operationKey, fingerprint, commit }) =>
      commitAgentOp("clientCommits", operationKey, fingerprint, commit, "此保存标识已用于另一份客户端连接配置。", (doc) => {
        S.syncExternalClientsInSettings(doc);
        const wasVerified = Boolean(doc.externalClients?.[client.id]?.verifiedAt);
        const nextRoles = cloneDurable(doc.roles);
        const binding = S.bindingFromExternalClient(client);
        for (const r of Object.values(nextRoles)) {
          if (extClientIdOf(r) !== client.id) continue;
          r.externalClientId = client.id;
          r.external = cloneDurable(binding);
          if (!wasVerified && client.verifiedAt && P.isSupportedExternalAgentKind(client.kind) && r.enabled === false) r.enabled = true;
          else if (!client.verifiedAt || !P.isSupportedExternalAgentKind(client.kind)) r.enabled = false;
        }
        S.applySettingsBlockUpdate(doc, "roles", expectedRevision, nextRoles, {
          externalAgents: true, upsertClients: { [client.id]: cloneDurable(client) }, summaryOverride: `连接外部客户端（${client.kind}）`,
        });
      }),
    removeRole: ({ agentId, expectedRevision, operationKey, fingerprint, commit }) =>
      commitAgentOp("removals", operationKey, fingerprint, commit, "此移除标识已用于另一项操作。", async (doc, tx) => {
        const oldCid = extClientIdOf(doc.roles[agentId]);
        if (!oldCid) throw new S.SettingsUpdateError(400, "外部智能体不存在。");
        if (Object.values((await tx.doc(KuloStateDoc)).tickets).some((tk) => tk.role === agentId && isTicketUnfinished(tk))) {
          throw new S.SettingsUpdateError(409, "请先停止或完成该智能体的未结束任务。");
        }
        const roles = { ...cloneDurable(doc.roles) };
        delete roles[agentId];
        S.applySettingsBlockUpdate(doc, "roles", expectedRevision, roles, compact({
          externalAgents: true, removeClientIds: !hasRoleWithClient(roles, oldCid) ? [oldCid] : undefined,
        }));
      }),
  });

  const search = new KuloSearch({
    harness, stateDir: config.stateDir, credentials: p.credentialStore,
    migrateNativePlan: (plan) => rt._migrateNativeSearchPlan(plan), onChanged: bcastCaps,
  });
  const voice = new KuloVoiceService({
    harness, credentials: p.credentialStore, onChanged: bcastVoice,
    resolveModel: (pid, mid) => pm?.resolveConfiguredModel(pid, mid) ?? Promise.resolve(undefined),
    asr: p.voiceAsr ?? new LocalVoiceAsr({ stateDir: config.stateDir, onStatus: () => { void bcastVoice().catch(logErr("[KuloVoice]")); } }),
  });
  const voiceCalls = new KuloVoiceCalls({
    voice, openLive: p.voiceOpenLive,
    canCreateCall: async (topicId) => {
      if (!_rt.acceptingNewWork || _rt.closed) throw new VoiceError(503, "voice_calls_closed", "语音服务已关闭。");
      if (topicId === "root" && mainArchive?.isArchivingRoot()) throw new VoiceError(409, "main_archive_in_progress", "主对话正在归档，请稍后再发起语音通话。");
      const st = await harness.snapshot(KuloStateDoc, BG);
      const topic = st?.topics && Object.hasOwn(st.topics, topicId) ? st.topics[topicId] : undefined;
      if (!topic || topic.deletedAt) throw new VoiceError(404, "voice_topic_not_found", "通话所属会话不存在或已删除。");
      if (topic.archived) throw new VoiceError(409, "topic_archived", "会话已归档，请还原后再发起语音通话。");
    },
    context: async (topicId) => {
      const cache = await rt._voiceTopic(topicId);
      const st = await harness.snapshot(KuloStateDoc, BG);
      for (const tk of Object.values(st?.tickets ?? {})) {
        if (tk.originTopicId === topicId && tk.latestReport?.summary && !isSilentRecoveryFailure(st!, tk)) {
          voiceCalls.taskUpdated(topicId, tk.id, redact(tk.latestReport.summary), tk.status);
        }
      }
      const vc = await createVoiceContext({
        conversation: cache.conversation, harness, state: st, memory: effMem(), agentName: live().presentation.agentName,
        builtinMemoryRecall: bm.isEffectiveActive() ? (inp, ctx) => bm.recallForVoice(inp, ctx) : undefined, redact,
      }, BG);
      return { ...vc, conversationId: Number(cache.conversation.id), ...(cache.live.runFailure ? { priorFailureTaskId: cache.live.runFailure.taskId ?? "router" } : {}) };
    },
    transcript: (tid, ev, cid, convId) => rt._recordVoiceTranscript(tid, ev, cid, convId),
    delegate: async ({ topicId, conversationId, principalId, callId, delegationId, text }) => {
      const target = await rt._resolveVoiceConversation(topicId, conversationId, false);
      if (!target || target.archived) return;
      const prompt = `[Voice Call Request]\n${text}\nFulfill this spoken request in the active conversation context `
        + "(delegate complex work via kulo_dispatch, or update existing work via kulo_steer). "
        + "Publish full deliverables to this chat and reply with concise, verified facts and status suitable for spoken summary.";
      await rt.sendUserMessage(
        prompt,
        { topicId: target.topicId, expectedConversationId: target.conversationId, principalId, requestId: `voice:${callId}:${delegationId}`, voiceDelegation: true },
      );
    },
    summary: (inp) => rt._recordVoiceCallSummary(inp),
  });
  const mediaJobs: KuloMediaJobs = new KuloMediaJobs({
    harness, capabilities, uploads, browser: (id, req) => em.requestBrowser(id, req), onChanged: bcastCaps,
    validateSource: (src, job) => mediaDelivery.validateMediaSource(src, job),
    validateInput: (id, src) => mediaDelivery.validateMediaInput(id, src),
    onCreated: (j) => j.source.ticketId ? rt._recordTicketOutwardAction(j.source.ticketId, undefined, "media", `media:${j.kind}:${j.modelId}`) : undefined,
    onCompleted: (j) => mediaDelivery.onMediaCompleted(j), onSettled: (j) => mediaDelivery.onMediaSettled(j),
  });
  const projects = new KuloProjects({
    harness, envManager: em, stopTicket: (id, r) => rt.stopTicket(id, r),
    onChanged: () => { void rt._broadcastProjects().catch((e) => console.error("[KuloProjects]", e)); },
    onProjectDeleted: (id, cids, ctx) => mr.onProjectDeleted(id, cids, ctx),
    onTopicMoved: (id, pid, ctx) => mr.onTopicMoved(id, pid, ctx),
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
      for (const l of listeners) l.onUiCard?.(card);
      topics.refreshByConversation(card.originConversationId);
      void settingsAssistant.refreshIfConversation(card.originConversationId);
    },
    isAcpMainBrainActive: () => mainBrain?.runner.isActiveForSettings() ?? false,
    onAcpMainBrainCardTurn: (inp) => { mainBrain?.runner.enqueueTurn(inp); },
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
    harness, cwd: mainWorkspaceDir, ...ext.settingsParts, connections: cm, settings: settingsView, providers, envs, agent: orchAgent,
    registerLocalModel: (inp, sig) => modelConfiguration.registerLocalProvider(inp, sig),
    processText: async (text, reqId) => cm.processText(ext.deviceJoinStaging.sealText(text, (v) => cm.rememberSecrets(v)).text, { requestId: reqId }),
    prepareInput: (text, atts, pid) => {
      for (const att of atts) {
        const loaded = typeof att?.id === "string" ? uploads.getUpload(att.id) : null;
        if (!loaded) throw Object.assign(new Error("附件不存在或已失效，请重新上传后再发送。"), { code: "attachment_not_found" });
        if (loaded.record.internalOnly || !uploads.canReadUpload(att.id, pid)) {
          throw Object.assign(new Error("无权引用此附件。"), { code: "attachment_forbidden", status: 403 });
        }
      }
      return uploads.buildMultimodalContent(text, atts);
    },
    bindAttachments: (atts, cid, pid) => uploads.bindAttachments(atts, `conversation:${cid}`, pid),
    workspaceRead: (cid) => rt.getCapabilitiesSnapshot(cid), extensionsRead: (cid) => extensions.snapshot(cid),
    scheduledTasks: async () => (await rt.getBoardSnapshot(BG)).tickets.filter((t) => t.schedule && t.schedule.deletedAt === undefined),
    applyWorkspaceOperation: async (op) => {
      if (op.kind === "extension-remove") {
        return extensions.request({ id: op.id, operation: "remove", expectedRevision: op.expectedRevision, commandId: op.commandId });
      }
      if (op.kind === "capability-remove") return capabilities.remove(op.id, op.expectedRevision, op.commandId);
      if (op.kind === "capability-restore") return capabilities.restorePreferences(op);
      const action = op.kind === "skill-enabled" ? (op.enabled ? "enable" : "disable") : "remove";
      return skills.manage({ action, id: op.id, expectedRevision: op.expectedRevision, commandId: op.commandId });
    },
    deviceController: () => _rt.deviceController, joinStaging: ext.deviceJoinStaging,
    hasRunningLocalTasks: async () => Object.values((await harness.snapshot(KuloStateDoc, BG))?.tickets ?? {}).some(isTicketUnfinished),
    resolveModelMetadata: (r) => rt._resolveModelMetadata(r),
    refreshModelMetadata: async (force) => pm ? pm.metadataRegistry.refresh({ force }) : { updated: false, fromCache: true, source: "bundled" },
    isOfficialNativeSearchAllowed: (pid) => pm?.isOfficialNativeSearchAllowed(pid) ?? false,
    tools: (ctx, exts) => rt._resolveExtensionsTools(exts ?? [], saSurface(ctx)),
    preloadedToolNames: (ctx) => resolveSettingsPreloadedTools(saSurface(ctx)),
    removeProviderAuth: async (pid) => { if (pm) await pm.logout(pid); else await models.logout(pid); },
    hydrateConversation: (cid) => projection.hydrateCards(cid), display: (v, cid) => projection.projectSettingsDisplay(v, cid),
    applied: async (doc) => {
      await rt._applyLiveSettings(doc, BG);
      notifySlotWaiters();
      rt._emitSettings(settingsView());
      await rt._broadcastTickets(BG);
    },
    emit: (snap) => { for (const l of listeners) l.onSettingsAssistant?.(snap); },
  });

  const core = {
    harness, envManager: em, projects, uploads, connectionManager: cm, actionConfirmations, uiCards,
    settingsStore: ss, liveSettings: ss, delivery, runtimeGates, turnContext, inlineWaiters,
  };
  const rootId = () => Number(_rt.activeRootConversation.id);
  const contextGuard: HubContextGuard = new HubContextGuard({
    ...core, models, isArchivingRoot: () => mainArchive?.isArchivingRoot() ?? false,
    onContextUpdated: (cid) => topics?.refreshByConversation(cid),
  });
  const topics: HubTopicManager = new HubTopicManager({
    ...core, listeners, voiceCalls,
    contextCompaction: {
      align: (cid, ctx) => rt._alignContextCompaction(cid, ctx),
      pruneCommittedBaseline: (cid, ctx, f) => ext.contextCompaction.pruneCommittedBaseline(cid, ctx, f),
    },
    onTopicIdle: (tid, cid, lv, val) => {
      if (!mainBrain?.runner.isActiveForSettings()) void contextGuard.maybeTriggerEarlyCompaction(tid, cid, lv.context, val, BG).catch(() => {});
      mediaDelivery?.onConversationIdle(cid);
    },
    isMainBrainBusy: (cid) => mainBrain?.runner.isBusy(cid) ?? false,
    hasPendingMediaRelay: (cid) => mediaDelivery?.hasPendingRelay(cid) ?? false,
    decorateNotification: (ev, entries, maxId) => {
      const dec = assistantRuntime.proactiveWake.decorateTopicNotification(ev, entries, maxId);
      if (dec) assistantEchoSuppressor.recordSelfNotification(dec.summary);
      return dec;
    },
    orchestrator: {
      resolveAgent: orchAgent, extensions: (r) => rt._orchestratorExtensions(r),
      tools: (r) => rt._orchestratorTools(r), redactionExt: ext.redactionExt, mainWorkspaceDir,
    },
    completeBackgroundTitle: (inp) => ambientModel.completeDedicatedBackgroundJson({ ...inp, maxTokens: 160 }),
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
  const chat = new HubChatPipeline({
    ...core, topics, getMainBrainRunner: () => mainBrain?.runner,
    transcribeVoiceAsset: (aid, opts, ctx) => rt.transcribeVoiceAsset(aid, opts, ctx),
    pruneCompactionBaseline: (cid, ctx, f) => ext.contextCompaction.pruneCommittedBaseline(cid, ctx, f),
  });
  const connectionsBridge = new HubConnectionsBridge({ ...core, mcpApps, settingsAssistant, steerTicket: steer });
  const hostActions = new HubHostActions({ ...core, steerTicket: steer });
  const stagedApply = new TicketStagedApplyService({ ...core, workerTicketTask: ext.workerTicketTask });
  const sharedTicketPorts = { watchdog, computer, hostActions, stagedApply, mediaJobs: () => mediaJobs, workerTicketTask: ext.workerTicketTask };
  const ticketDispatch = new TicketDispatchService({
    ...core, getRootConversation: () => _rt.activeRootConversation, inlineDispatchWaitMs: config.inlineDispatchWaitMs ?? 0,
    computerTransfer: computer,
    workerOps: {
      workerTicketTask: ext.workerTicketTask, workerTools: (o) => rt._workerTools(o),
      resolveWorkerAgent: (prov, mid, th) => resolveAgentModelAndThinking(models, providerId, prov, mid, th, live().model),
      discardTicketStagedWorkspace: (tk) => stagedApply.discardTicketStagedWorkspace(tk),
    },
  });
  const mediaDelivery: HubMediaDelivery = new HubMediaDelivery({
    ...core, getRootConversationId: rootId, mediaJobs: () => mediaJobs, capabilities, redact, settingsAssistant, topics,
    ticketWaitPort: {
      queueWaitReconcile: () => ticketReconciler.queueWaitReconcile(),
      resumeWaitingTicket: (tid, ctx) => ticketReconciler.resumeWaitingTicket(tid, ctx),
    },
  });
  computer.attachRuntime({
    ...core, getRootConversationId: rootId, capabilities, mediaDelivery, steerTicket: steer,
    resolveOrchestratorTargetEnvId: (cid, tid, ctx) => resolveHubOrchestratorTargetEnvId(rt, cid, tid, ctx),
    reconfigureConversations: (ctx) => rt._reconfigureAllConversations(ctx),
    stopTicket: (tid, r, ctx, cid) => rt.stopTicket(tid, r, ctx, cid),
  });
  const mainArchive: MainConversationArchiveService = new MainConversationArchiveService({
    ...core, topics, voiceCalls, contextGuard, memoryRuntime: mr,
    orchestrator: {
      resolveAgent: orchAgent, extensions: (r) => rt._orchestratorExtensions(r), tools: (r) => rt._orchestratorTools(r),
      mainWorkspaceDir, alignContextCompaction: (cid, ctx) => rt._alignContextCompaction(cid, ctx),
    },
    hooks: {
      getAgentName: () => live().presentation.agentName,
      isLongTermMemoryActive: () => Boolean(effMem().enabled || bm.isEffectiveActive()),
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
    ...core, usageCaps,
    ports: {
      ...sharedTicketPorts, connectionsBridge, notifyInlineWaiters: (tid) => inlineWaiters.notify(tid),
      ensureTopicWatchedByConversation: (cid, ctx) => topics.ensureTopicWatchedByConversation(cid, ctx),
      broadcastProjects: () => rt._broadcastProjects(), steerTicket: steer,
    },
  });
  const ticketControl = new TicketControlService({
    ...core,
    ports: {
      ...sharedTicketPorts, turnContext, reconciler: ticketReconciler, ticketDispatch,
      transcribeVoiceAsset: (aid, opts, ctx) => rt.transcribeVoiceAsset(aid, opts, ctx),
    },
  });
  const ticketQuotaResume = new TicketQuotaResumeService({
    ...core, models, usageCaps,
    ports: {
      redact, fallbackProviderId: providerId, workerTicketTask: ext.workerTicketTask, reconciler: ticketReconciler,
      syncWorkerConversation: (tk, ctx) => rt._syncSingleWorkerConversation(tk, ctx),
      refreshExternalQuota: (cid) => { void externalClientQuotas.refresh({ clientId: cid, force: false }).catch(() => {}); },
    },
  });
  const externalClientAdmin = new ExternalClientAdminService({
    ...core, applyLiveSettings: (doc, ctx) => rt._applyLiveSettings(doc, ctx),
    getSettingsView: settingsView, emitSettings: (v) => rt._emitSettings(v),
  });
  const externalRuntime = new TicketExternalRuntime({
    ...core, stateDir: config.stateDir, defaultIdentityDir, getEffectiveMemoryConfig: effMem, getBuiltinMemory: () => bm,
    ports: {
      connectionsBridge, stageWorkerArtifact: (a, m, cid) => mediaDelivery.stageWorkerArtifact(a, m, cid),
      dispatchTicket: (r, ctx) => rt.dispatchTicket(r, ctx), inspectWorker: (tid, ctx) => rt.inspectWorker(tid, ctx),
    },
  });
  em.setExternalAgentToolHandler(externalRuntime.createToolHandler());
  const mainBrain: ReturnType<typeof createMainBrainWiring> = createMainBrainWiring({
    ...core, getSettings: live, getIdentityDir: () => S.resolveEffectiveIdentityDir(live(), defaultIdentityDir), ambientModel,
    memory: { getEffectiveConfig: effMem, builtinMemory: bm, getForgottenTerms: () => personality.getForgottenTerms() },
    history, tickets: { dispatch: ticketDispatch, stop: ticketControl },
    onLiveChange: (tid) => topics.refreshTopicLive(tid), redact,
  });
  const ticketInspection = new TicketInspectionService({
    ...core, watchdog, stateDir: config.stateDir, defaultIdentityDir,
    hydrateMessages: (es, cid, opts) => projection.hydrateMessages(es, cid, opts),
    getExternalTelemetry: (tk) => externalTelemetry.get(tk.id, compact({ envId: tk.envId, runEpoch: tk.runEpoch, sessionId: tk.externalExecution?.sessionId })),
  });

  Object.assign(_rt, {
    runtimeGates, closeHealthBridge, androidNotifications, subagentRunner, watchdog, failureRecovery,
    projection, contextGuard, topics, chat, connectionsBridge, hostActions, stagedApply, ticketDispatch,
    mediaDelivery, mainArchive, ticketReconciler, ticketControl, ticketQuotaResume, externalClientAdmin,
    externalRuntime, mainBrain, ticketInspection,
  });
  return {
    config, envManager: em, harness, identityFiles, personality, uploads, settingsAssistant, sideQuestions,
    uiCards, actionConfirmations, projects, skills, capabilities, imageConfiguration, modelConfiguration,
    agentConfiguration, externalClientQuotas, usageCaps, search, voice, voiceCalls, mediaJobs, memoryLlmBridge,
    memoryService, memoryRuntime: mr, extensions, history, assistantLedger, ambientModel, appleHealth,
    mainCheckins: ext.healthWiring.mainCheckins, assistantProactiveWake: assistantRuntime.proactiveWake,
    assistantWatchRules: assistantRuntime.watchRules, assistantSorter: assistantRuntime.sorter,
    assistantCoordinator: assistantRuntime.coordinator, sparkMail, haLanAudio, homeAssistant, larkConnector,
    connectionManager: cm, mcpApps, connections: ext.connections, deviceJoinStaging: ext.deviceJoinStaging,
    assistantEchoSuppressor, _rt,
  };
}
