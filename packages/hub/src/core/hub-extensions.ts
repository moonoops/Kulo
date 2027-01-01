import { builtinSpeech } from "../speech-builtin.js";
import { createBatchReadExtension } from "../batch-read.js";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import { defineExtension, section, type ConversationId, type Extension, type Harness, type JsonObject, type Storage } from "@earendil-works/pi-durable";
import { FileError } from "@earendil-works/pi-durable/env";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createReadTool, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { createKuloCodingTools, managedWriteProtectionAvailable, type EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { createTopicHandoverExtension } from "../topic-api-handover.js";
import { voiceFactContext } from "../voice-facts.js";
import { createAssetPublisher } from "../asset-publication.js";
import { createCompactionPolicy } from "../compaction-policy.js";
import { DEFAULT_COMPACTION_CONFIG, DEFAULT_CONTEXT_WINDOW, type KuloHubConfig, type KuloHubConfigOverrides, type KuloModelConfig } from "../config.js";
import { liveTicketConnections } from "../connection-access.js";
import type { LocalConnectionVault } from "../connection-vault.js";
import type { KuloConnections } from "../connections.js";
import { createContextCompactionController } from "../context-compaction.js";
import { createCredentialRedactionExtension } from "../credential-redaction.js";
import { createDiagramPublisher } from "../asset-publication.js";
import { reviewBuildProbe } from "../delivery-observation.js";
import * as ER from "../env-routing-policy.js";
import { createHubHealthExtensions } from "../health-wiring.js";
import { createEvolverExtension } from "../tools-evolver.js";
import { createSpecialistExtension } from "../tools-specialist.js";
import { HubComputerControl } from "../computer/computer-wiring.js";
import type { LiveSettingsStore } from "../hub-kernel-ports.js";
import { MediaNoticesDoc } from "../hub-media-delivery.js";
import { HubMemoryRuntime } from "../hub-memory-runtime.js";
import { createMemberExecutionExtension, memberToolNames } from "../member-execution-tools.js";
import { canPreviewArtifact, computerAccess, filterComputerCapabilities } from "../execution-capabilities.js";
import { isLoopbackHost } from "../mcp-presets.js";
import { executeMemoryForget } from "../personality.js";
import { preferenceMarkdown } from "../memory-preferences.js";
import { createMemoryLifecycleExtension } from "../memory-lifecycle.js";
import { createNativeMediaScopeExtension } from "../model-native-media.js";
import { resolveModelThinkingSelection } from "../models.js";
import { createOrchestratorCodingGuardExtension, type ChatToolBindingRequest } from "../orchestrator-coding-guard.js";
import { createOrchestratorToolOverflowExtension } from "../orchestrator-tool-overflow.js";
import { isScopedWorkspace, workspacePrompt } from "../workspace-context.js";
import { createTurnContext } from "../turn-context.js";
import { ProjectError } from "../projects.js";
import { findProviderConnection } from "../provider-connections.js";
import { createOrchestratorSections } from "../prompts/orchestrator.js";
import { createRemoteAgentsExtension } from "../remote-agents/wiring.js";
import { createRunHealthController } from "../run-health-extension.js";
import type { ExternalTicketTelemetry } from "../scheduler-external-settle.js";
import { createWorkerTicketTask } from "../scheduler.js";
import * as SA from "../settings-assistant.js";
import { KuloSettingsDoc } from "../settings.js";
import { isAssistantAvailable } from "../topic-assistant.js";
import { detectReactWorkspace, SkillRuntimeError } from "../skill-runtime.js";
import { KuloStateDoc, isOrchestratorConversation, isTicketUnfinished, resolveTicketExecutionScope, type KuloDurableState } from "../state.js";
import { inspectRuntime } from "../runtime-inspection.js";
import { createFailureRecoveryTask } from "../task-recovery.js";
import type { TicketBoardProjection } from "../ticket-inspection.js";
import { collectExecutionTools, composeOrchestratorExtensions, createSettingsTierExtension, isToolSurfaceAllowed, type OrchestratorExtensionParts } from "../tool-surface.js";
import { createAgentConfigurationToolsExtension, createGlobalSettingsToolsExtension, createModelConfigurationToolsExtension } from "../tools-agent-configuration.js";
import { createAssistantToolsExtension } from "../tools-assistant.js";
import {
  createAppearanceCustomizationToolsExtension, createCapabilitySetupExtension,
  createCustomizationToolsExtension, createProjectToolsExtension, createSkillToolsExtension,
} from "../tools-capability-setup.js";
import type { ConnectionToolController } from "../tools-connections.js";
import { createContentToolsExtension } from "../tools-content.js";
import { DeviceJoinStaging, createDeviceToolsExtension } from "../tools-devices.js";
import { createHistoryToolsExtension, toolOutputReadTool } from "../tools-history.js";
import type { HostActionController } from "../tools-host-action.js";
import { createMediaToolsExtension } from "../tools-media-export.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../tools-router.js";
import { createVoiceToolsExtension } from "../tools-voice.js";
import { memberWorkStatus } from "../workspace-work-status.js";
import { closeRetiredWorkerInputs, syncWorkerInputs } from "../native-input-cards.js";
import { ContentPublicationEntry, UiCardError, type ContentPublicationData } from "../ui-cards.js";
import type { KuloUploadStore } from "../uploads.js";
import type { KuloVoiceCallsOptions } from "../voice-calls.js";
import { VoiceError, type VoiceAsrEngine } from "../voice-service.js";
import * as C from "./hub-confirmations.js";
import type { HubRuntime } from "./hub-runtime.js";
import { compact } from "./validation.js";

const BG = BACKGROUND_CONTEXT;
const EMPTY_MEDIA = {
  revision: 1, connections: [], capabilities: [],
  imageRouting: { mode: "auto" as const, preference: "balanced" as const, rules: [], instructions: "" },
};

export interface KuloHubInitOptions {
  /** Only installed by the local evaluation host. Never accepted over HTTP. */
  materialSelector?: import("../evaluation-materials.js").MaterialSelector;
  /** Embedded hosts without execution nodes may omit the Env listener. This does not isolate the process. */
  startEnvBridge?: boolean;
  dataProtection?: true | import("../data-protection.js").DataProtectionOptions;
  voiceAsr?: VoiceAsrEngine; voiceOpenLive?: KuloVoiceCallsOptions["openLive"];
  config?: KuloHubConfigOverrides; storage?: Storage; models?: Models; providerId?: string;
  watchdogCheckIntervalMs?: number; watchdogStallMsOverride?: number; orchestratorBrowserIdleMs?: number;
  connectionManager?: KuloConnections; connectionVault?: LocalConnectionVault;
  credentialStore?: CredentialStore;
  remoteAgentFetch?: typeof fetch; remoteAgentAllowPrivateNetwork?: boolean;
}

export interface HubEventListener {
  onVoice?: (s: P.VoiceSnapshot) => void;
  onCapabilities?: (s: P.CapabilitiesWorkspaceSnapshot) => void;
  onBuiltinMemory?: (s: P.BuiltinMemoryStateView) => void;
  onTopicView?: import("../hub-topic-manager.js").TopicEventListener["onTopicView"];
  onRootView?: (msgs: P.ChatDisplayItem[], live: P.LiveStreamState) => void;
  onTopics?: (topics: P.TopicSummary[]) => void;
  onProjects?: (projects: P.ProjectView[]) => void;
  onTickets?: (tickets: P.TicketCardView[], slots: P.SlotSummary) => void;
  onTicketDelta?: (d: P.TicketBoardDelta, snap: () => ReturnType<TicketBoardProjection["snapshot"]>) => void;
  onTicketTelemetry?: (t: ExternalTicketTelemetry) => void;
  onAssistantItems?: (rev: number, items: P.AssistantItemView[]) => void;
  onEnvs?: (envs: P.EnvNodeDescriptor[]) => void;
  onExpression?: (e: P.AgentExpressionState | null) => void;
  onSettings?: (s: P.KuloSettingsView) => void;
  onSettingsAssistant?: (s: P.SettingsAssistantSnapshot) => void;
  onPersonalBotsUpdated?: (accountId?: string) => void;
  onUiCard?: (card: P.UiCardSnapshot) => void;
  onUrgentLocal?: (event: P.MainSessionNotificationEvent) => void;
  onUrgentPush?: (event: P.MainSessionNotificationEvent) => void;
  onQuietHours?: (q: P.EffectiveQuietHours) => void;
  onNotification?: (e: P.MainSessionNotificationEvent) => void;
  onComputerSurfaces?: (topicId: string, surfaces: import("../computer/computer-surfaces.js").CompactSurfaceSummary[]) => void;
}

export interface BuildHubExtensionsParams {
  config: KuloHubConfig; mainWorkspaceDir: string; envManager: EnvManager;
  uploads: KuloUploadStore; connectionManager: KuloConnections; settingsStore: LiveSettingsStore;
  images: ImageProcessor;
  orchestratorBrowserIdleMs: number; getHost: () => HubRuntime | null;
}

export type HubExtensionsBundle = ReturnType<typeof buildHubExtensions>;

export const isLoopbackEndpointUrl = (rawUrl: string): boolean => {
  try {
    return isLoopbackHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
};

export const normalizeModelConfig = (m: P.ModelGatewayConfig): KuloModelConfig => ({
  ...m, contextWindow: m.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
  compaction: m.compaction ?? { ...DEFAULT_COMPACTION_CONFIG }, customProviders: m.customProviders ?? [],
});

export function resolveAgentModelAndThinking(
  models: Models, fallbackPid: string, provOpt: string | undefined,
  modelId: string, thinking: P.ThinkingEffort, cfg: P.ModelGatewayConfig,
) {
  return resolveModelThinkingSelection(models, provOpt?.trim() || fallbackPid, modelId, thinking, normalizeModelConfig(cfg));
}

export function lazyProxy<T extends object>(get: () => T, overrides?: Partial<T>, methods?: ReadonlySet<PropertyKey>): T {
  const ov = overrides as Record<PropertyKey, unknown> | undefined;
  return new Proxy({} as T, {
    get(_t, prop) {
      if (ov && Object.hasOwn(ov, prop)) return ov[prop];
      if (methods?.has(prop)) return (...args: unknown[]) => (get() as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop]!(...args);
      const target = get(), val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
    has(_t, prop) {
      return Boolean(ov && Object.hasOwn(ov, prop)) || Boolean(methods?.has(prop)) || Reflect.has(get(), prop);
    },
  });
}

async function readRoutingCtx(rt: HubRuntime, cid: number, tid: number | undefined, ctx: Context) {
  const st = await rt.harness.snapshot(KuloStateDoc, ctx);
  const topicId = st?.conversationToTopic?.[String(cid)] ?? "root", topic = st?.topics?.[topicId];
  const turn = topic && !topic.deletedAt ? await rt._rt.turnContext.deviceContext(cid, ctx, tid, topic) : { routings: [], priorUserTurns: undefined };
  return { topicId, topic, ...turn, envs: rt.envManager.listEnvs() };
}

export async function resolveHubOrchestratorTargetEnvId(rt: HubRuntime, cid: number, tid: number | undefined, ctx: Context) {
  const { topicId, topic, priorUserTurns, routings, envs } = await readRoutingCtx(rt, cid, tid, ctx);
  if (!topic || topic.deletedAt) throw new Error("会话已删除。");
  const projectDeviceId = topic.projectId ? (await rt.projects.get(topic.projectId, ctx)).deviceId : undefined;
  const res = ER.planChatDevice({
    routings, priorUserTurns, envs, projectDeviceId, topicTargetDeviceId: topic.targetDeviceId,
    localEnvId: rt.envManager.localEnvId,
  });
  if (!res.ok) throw new ProjectError(409, res.code === "target_device_unavailable" ? "browser_device_unavailable" : res.code, res.message);
  return { topicId, envId: res.envId, descriptor: res.descriptor };
}

export async function resolveHubOrchestratorSkillTarget(
  rt: HubRuntime, cid: number, tid: number | undefined, ctx: Context, catalogOnly: boolean,
): Promise<{ platform?: string; capabilities: string[] }> {
  const fallback = async (errorCode?: "target_device_conflict" | "source_device_ambiguous") => {
    const { topic, routings, envs } = await readRoutingCtx(rt, cid, tid, ctx);
    if (!topic || topic.deletedAt) return { capabilities: [] };
    const projectDeviceId = topic.projectId ? await rt.projects.get(topic.projectId, ctx).then((p) => p.deviceId, () => undefined) : undefined;
    const base = { routings, topicTargetDeviceId: topic.targetDeviceId, projectDeviceId, envs, getEnvDescriptor: (id: string) => rt.envManager.getEnvDescriptor(id) };
    return errorCode ? ER.resolveOrchestratorConflictSkillTarget({ ...base, errorCode }) : ER.resolveOrchestratorCatalogSkillTarget(base);
  };
  if (catalogOnly) return fallback();
  try {
    const r = await resolveHubOrchestratorTargetEnvId(rt, cid, tid, ctx);
    return { platform: r.descriptor.platform, capabilities: [...r.descriptor.capabilities] };
  } catch (err) {
    if (!(err instanceof ProjectError) || (err.code !== "target_device_conflict" && err.code !== "source_device_ambiguous")) return { capabilities: [] };
    return fallback(err.code);
  }
}

async function chatToolPlan(
  rt: HubRuntime, cid: number, tid: number, ctx: Context,
  options: { topic?: { targetDeviceId?: string }; projectDeviceId?: string; activeSettings?: boolean; requestedEnvId?: string },
) {
  const { topic, projectDeviceId, activeSettings, requestedEnvId } = options;
  const turn = await rt._rt.turnContext.deviceContext(cid, ctx, tid, topic);
  const em = rt.envManager, envs = em.listEnvs();
  return ER.planChatDevice({
    ...turn, envs, localEnvId: em.localEnvId, projectDeviceId, topicTargetDeviceId: topic?.targetDeviceId,
    commandTrust: em.getExecutionTrustMode(), activeSettings, requestedEnvId,
  });
}

async function bindChatTool(rt: HubRuntime, request: ChatToolBindingRequest, ctx: Context) {
  const { cid, tid, environment, topic, operation, project, activeSettings } = request;
  const em = rt.envManager, localEnvId = em.localEnvId;
  if (project ? environment !== `kulo-project:${project.id}` : environment?.startsWith("kulo-project:")) {
    throw new ProjectError(409, "project_binding_changed", "目录授权已变更，请核对关联目录。");
  }
  const plan = await chatToolPlan(rt, cid, tid, ctx, { topic, projectDeviceId: project?.deviceId, activeSettings });
  if (!plan.ok) throw new ProjectError(409, plan.code, plan.message);
  const { envId, descriptor } = plan;
  const trusted = P.resolveEffectiveExecutionMode({
    hubTrustMode: em.getExecutionTrustMode(), descriptor, isLocal: em.isLocalEnv(envId), requireOsIsolation: activeSettings,
  }) === "trusted";
  if (project) return { trusted }; // Keep the project proxy's live grant and revision checks.
  // Check the very instance used for path checks, locks and execution. The
  // harness's default can be a different computer, and has no task context.
  const env = em.createExecutionEnv(envId, descriptor.rootDir, activeSettings ? { sandboxed: true, readOnly: true } : {});
  const verified = ER.verifyChatReadTargetEnv({ explicitTarget: envId, operation, environment: env.id, localEnvId });
  if (!verified.ok) throw new ProjectError(409, verified.code, verified.message,
    verified.guidance && { guidance: verified.guidance });
  return { env, trusted };
}

const voiceErr = (exp?: number) => new VoiceError(
  exp ? 409 : 404, exp ? "voice_speech_scope_changed" : "voice_topic_not_found",
  exp ? "语音所属会话已变更。" : "语音所属会话不可用。",
);

export function buildHubExtensions(params: BuildHubExtensionsParams) {
  const { config, mainWorkspaceDir, envManager: em, uploads, connectionManager: cm, settingsStore: ss, images, getHost: gh } = params;
  const h = (): HubRuntime => {
    const host = gh();
    if (!host) throw new Error("Hub runtime not initialized");
    return host;
  };
  const hr = () => h()._rt;
  const redact = (t: string) => cm.redact(t);
  const isKnownSecret = (t: string) => cm.containsKnownSecret(t);
  const envDesc = (id: string) => em.getEnvDescriptor(id);
  const cidOf = (api: { conversationId: unknown }) => Number(api.conversationId);
  const mSrc = (api: { conversationId: unknown }) => h().mediaSource(cidOf(api));
  const liveIdDir = () => ss.getIdentityDir();
  const pr = () => h().projects;
  const sa = () => h().settingsAssistant;
  const notifyTickets = () => {
    const host = gh();
    if (!host) return;
    void host._broadcastTickets(BG).catch((err) => console.error("[KuloTickets]", err));
    void host._rt.ticketReconciler.queueWaitReconcile();
    void closeRetiredWorkerInputs(host.uiCards, host.harness).catch((err) => console.error("[KuloInputs]", err));
  };

  const deviceJoinStaging = new DeviceJoinStaging();
  const archive = { stateDir: config.stateDir, nodeId: em.localEnvId, mcpAuthority: () => cm.mcpAuthority() };
  const overflow = createOrchestratorToolOverflowExtension({ ...archive, redact, isKnownSecret, getHarness: () => h().harness,
    redactArchive: text => P.redactSensitiveText(P.redactDeviceInvitationText(text), cm.knownSecrets, { toolArchive: true }) });
  const toolOverflowExt = defineExtension({ ...overflow, tools: [toolOutputReadTool(archive)] });
  const runHealth = createRunHealthController({ getHarness: () => gh()?.harness });
  const codingToolsExt = createKuloCodingTools({ images });
  const routerReadExt = defineExtension({ name: "kulo-router-read", tools: [createReadTool({ images })] });
  const orchestratorGuardExt = createOrchestratorCodingGuardExtension({
    getHarness: () => h().harness,
    stateDir: config.stateDir, mainWorkspaceDir, defaultIdentityDir: config.identityDir,
    extraProtectedPaths: managedWriteProtectionAvailable() ? config.extraProtectedPaths
      : [...(config.extraProtectedPaths ?? []), ...(config.managedProgramPaths ?? [])],
    getLiveIdentityDir: liveIdDir,
    getExecutionTrustMode: () => ss.getExecutionTrustMode(), envManager: em, redact,
    assertChatReadTarget: (...args) => bindChatTool(h(), ...args),
    getProject: (pid, ctx) => pr().get(pid, ctx),
  });
  const connections = lazyProxy<ConnectionToolController>(() => hr().connectionsBridge);
  const hostActions = lazyProxy<HostActionController>(() => hr().hostActions);
  const { controller: computerController, extension: computerUseExt } = HubComputerControl.createShell({
    envManager: em, surfaceIdleMs: params.orchestratorBrowserIdleMs,
  });

  const memoryRuntime = new HubMemoryRuntime({
    stateDir: config.stateDir, getHarness: () => h().harness, getRuntimeGates: () => hr().runtimeGates,
    ambient: () => h().ambientModel,
    foregroundBusy: () => h().voiceCalls.hasActiveCalls() || hr().topics.inspectBusyTopics().length > 0,
    onBuiltinMemoryModeChanged: (st) => gh()?._onBuiltinMemoryModeChanged(st),
    onBuiltinMemoryStoreWrite: () => gh()?._notifyClusterDirty("memory"),
    onPreferencesRevoked: target => h().ongoingTasks.revoke(target),
    purgeLegacyHistory: ids => h().history.purge(ids),
    isClusterStandbyActive: () => Boolean(gh()?._rt.hasRemoteStandbys?.()), redact,
    completeZeroToolJson: (inp) => h().ambientModel.completeZeroToolJson({ ...inp, diagnosticPurpose: "memory_flush" }),
    resolveProviderModel: async (pid, mid) => {
      const pm = gh()?._rt.providerManager;
      if (pm) return pm.resolveConfiguredModel(pid, mid);
      const cleanId = mid.trim();
      const conn = findProviderConnection(ss.get().model, pid);
      const model = conn?.models.find((m) => m.id === cleanId);
      if (!conn?.baseUrl || !conn.api || !model) return undefined;
      const protocolAdapter = model.protocolAdapter ?? P.defaultProtocolAdapterForModel(P.inferModelPurpose(model), cleanId, conn.api, conn.preset);
      return compact({
        providerId: pid, modelId: cleanId, baseUrl: conn.baseUrl, api: conn.api, preset: conn.preset,
        authMode: conn.authMode, vertexProject: conn.vertexProject, vertexLocation: conn.vertexLocation,
        model, protocolAdapter,
      });
    },
  });
  const bm = () => memoryRuntime.builtinMemory;
  const memoryLifecycleExt = createMemoryLifecycleExtension({
    getHarness: () => h().harness, getBuiltinMemory: bm, redact,
  });

  const publishAsset = createAssetPublisher({
    cards: () => h().uiCards, projects: pr, envManager: em, uploads,
    chatDevice: (...args) => chatToolPlan(h(), ...args),
    protectedPaths: () => [config.stateDir, liveIdDir()], redact, knownSecrets: () => cm.knownSecrets,
    profileAvatar: {
      stateDir: config.stateDir, getPresentation: () => ss.get().presentation,
      getWebDistDir: () => gh()?._rt.webDistDir ?? config.webDistDir,
    },
  });
  const publishDiagram = createDiagramPublisher({ cards: () => h().uiCards, uploads, redact });
  const contentExt = createContentToolsExtension({
    delivery: [() => h().harness, uploads], redact,
    get: () => h().uiCards, publishAsset, publishDiagram, inspectAsset: publishAsset.inspectAsset,
    scope: async (api) => {
      const st = await api.snapshot(KuloStateDoc, BG), cid = cidOf(api);
      if (isOrchestratorConversation(api.conversationId, st)) {
        const topicId = st?.conversationToTopic?.[String(cid)] ?? "root";
        if (st?.topics?.[topicId]?.deletedAt) throw new UiCardError("content_scope_denied", "当前对话已删除。", 403);
        return { conversationId: cid, callId: api.callId, toolCallId: api.callId, topicId };
      }
      if (SA.isActiveSettingsConversation(cid, await api.snapshot(SA.SettingsAssistantDoc, BG))) {
        return { conversationId: cid, callId: api.callId, toolCallId: api.callId, topicId: SA.settingsTopicId(cid) };
      }
      throw new UiCardError("content_scope_denied", "请由主对话发布交互卡片。", 403);
    },
  });

  const failureRecoveryTask = createFailureRecoveryTask({
    review: (tid, at, ctx) => hr().failureRecovery.review(tid, at, ctx),
    onChanged: (ctx) => h()._broadcastTickets(ctx),
  });
  const servicesExt = createSpecialistExtension(() => hr().specialists.requests);
  const memberRequests: import("../member-observation.js").MemberRequests = new WeakMap();
  const computerSurface = (tk: Readonly<P.TicketRecord>) => {
    const access = computerAccess(envDesc(tk.envId), computerController.settings, tk);
    return h()._surfaceRuntimeState("computer-worker", {
      readOnly: tk.readOnly, executionTrustMode: "sandboxed",
      artifactPreviewEnabled: canPreviewArtifact(envDesc(tk.envId), computerController.settings, tk),
      computerUseBrowserEnabled: access.browserEnabled, computerUseDesktopEnabled: access.desktopEnabled,
    });
  };
  const workerTicketTask = createWorkerTicketTask({
    services: { envManager: em, uploads, settings: ss, redact }, connectionManager: cm, recoveryTask: failureRecoveryTask,
    resolveMemberAgent: assistant => h()._resolveOrchestratorAgent(assistant),
    memberExtensions: (tk, sandboxed) => {
      const names = memberToolNames(tk, sandboxed, computerSurface);
      const extensions: Extension[] = [redactionExt, toolOverflowExt, contextCompaction.extension, memberExecutionExt,
        servicesExt, codingToolsExt, contentExt, runHealth.extension, workHandoffExt];
      for (const ext of executionProviders) {
        if (ext.tools?.some(tool => names.has(tool.name))) extensions.push(ext);
      }
      return { extensions, names };
    },
    prepareBuiltInStagedWorkspace: (tk, ctx) => hr().stagedApply.prepareBuiltInStagedWorkspace(tk, ctx),
    inspectBuiltInStagedDiff: tk => hr().stagedApply.inspectBuiltInStagedDiffSummary(tk),
    discardBuiltInStagedWorkspace: async tk => {
      if (await hr().stagedApply.discardTicketStagedWorkspace(tk)) throw new Error("暂存副本清理未完成。");
    },
    remoteAgents: {
      isRemoteTicket: (tk) => Boolean(gh()?.remoteAgents.isRemoteTicket(tk)),
      request: (req, ctx) => h().remoteAgents.request(req, ctx),
      onStreamDelta: (cb) => gh()?.remoteAgents.onStreamDelta(cb) ?? (() => {}),
    },
    isTicketRunnable: (tk) => Boolean(gh()?._isTicketRunnable(tk)),
    onTicketWaiting: (id, r) => gh()?._onTicketWaiting(id, r),
    resumeWaitingTicket: async (id, ctx) => void (await gh()?._rt.ticketReconciler.resumeWaitingTicket(id, ctx)),
    reconcileCancellation: (id, ctx) => h().projects.reconcileCancellations(ctx, id),
    prepareTicketRelease: (tk) => hr().ticketReconciler.releaseTicketExecution(tk, { park: Boolean(tk.waiting) && isTicketUnfinished(tk) }),
    ticketAgentBlock: (tk) => gh()?._ticketAgentBlock(tk),
    getProjectMeta: async (pid, ctx) => gh()?.projects.get(pid, ctx).then((p) => ({ id: p.id, name: p.name, workspaceDir: p.workspaceDir }), () => undefined),
    materializeExternalAttachments: (tk, ids, ctx) => gh()?._rt.externalRuntime.materializeAttachments(tk, ids, ctx) ?? Promise.resolve([]),
    recallExternalMemory: (tk, ctx) => memoryLifecycleExt.recallTicketMemory(tk, ctx),
    retainExternalMemory: (tk, rep, ctx) => memoryLifecycleExt.retainExternalTicketReport(tk, rep, ctx),
    outputBoundary: (tk, phase) => hr().externalRuntime.outputBoundary(tk, phase),
    consumeExternalPendingReports: (tk, reps, ctx) => gh()?._rt.externalRuntime.consumePendingReports(tk, reps, ctx) ?? Promise.resolve([]),
    hasTicketConnections: (tk) => liveTicketConnections(cm, tk).length > 0,
    connectionScopeCurrent: (tk) => !tk.connectionIds?.length || liveTicketConnections(cm, tk).length === tk.connectionIds.length,
    isExternalMemoryEnabled: () => bm().getExternalMemoryMode() !== "none",
    getExternalMemoryMode: () => bm().getExternalMemoryMode(),
    prepareWorkerCollaborationContext: (tk, ctx) => C.prepareWorkerCollaborationContext(h(), tk, ctx),
    getLivingSummary: async ({ projectId }) => projectId
      ? gh()?._rt.capAssembly?.livingSummary.readForScope({ scope: "worker_project", projectId })
      : undefined,
    getSkillBundlePaths: async (tk) => {
      const cap = gh()?._rt.capAssembly;
      if (!cap || !tk.externalExecution) return [];
      return cap.getSkillBundlePathsForAgent(tk.externalExecution.binding.kind, tk);
    },
    resolveEnabledMcpTools: async (tk) => gh()?._rt.capAssembly?.resolveExternalWorkerMcpTools(tk) ?? [],
    getCapabilityFlags: async (tk) => gh()?._rt.capAssembly?.getCapabilityFlags(tk) ?? {},
    commitProposedFacts: async (tk, facts, ctx) => void (await gh()?._rt.capAssembly?.commitProposedFacts(tk, facts, ctx)),
    onTicketsChanged: notifyTickets,
    onTicketRunning: (tid, cid, ep) => gh()?._onTicketRunning(tid, cid, ep),
    onTicketSettled: async (tid) => void (await gh()?._onTicketSettled(tid)),
    onTicketRelayCommitted: async (tid, key, ctx) => {
      await hr().stagedApply.requestUserReviewIfNeeded(tid, key, ctx).catch(err => {
        console.warn("[KuloStagedReview]", tid, redact(String(err)));
      });
      await memoryRuntime.onTicketSettled(tid, key, ctx);
    },
    onInlineCandidateSettled: (tid) => gh()?._rt.inlineWaiters.notify(tid),
    canReceiveInline: (t, result) => gh()?._rt.inlineWaiters.canReceive(t, result) ?? false,
    prepareMemberRelay: (tx, ticket) => gh()?._rt.chat.prepareMemberRelay(tx, ticket) ?? Promise.resolve("withheld" as const),
    onOriginConversationRelayed: async (cid, ctx) => void (await gh()?._rt.topics.ensureTopicWatchedByConversation(cid, ctx)),
    onAcpMainBrainRelay: async (relay, ctx) => {
      const host = gh();
      if (!host) return;
      await host._rt.topics?.ensureTopicWatchedByConversation(relay.conversationId, ctx).catch(() => {});
      await host._rt.mainBrain?.runner.enqueueRelay(relay, ctx);
    },
    syncWorkerInputs: (t, run) => syncWorkerInputs(h().uiCards, h().harness, em, t, run),
    onAcpExternalPermission: async (item, ctx) => {
      const host = gh();
      if (!host) return;
      const fallback = () => void C.ensureExternalPermissionUserFallback(host, item, BG).catch(() => {});
      const turn = item.relay ? await host._rt.mainBrain?.runner.enqueueRelay(item.relay, ctx).catch(() => undefined) : undefined;
      if (!turn) {
        await C.ensureExternalPermissionUserFallback(host, item, BG).catch(() => {});
        return;
      }
      void turn.done.finally(fallback);
    },
    onExternalAgentQuota: (b, q) => gh()?.externalClientQuotas.ingestPassiveQuota(b, q),
    onExternalTelemetry: (t) => gh()?._onExternalTelemetry(t),
    getWorkerModelContext: (tk) => {
      const member = tk.memberExecution?.assistant;
      if (member?.mainBrain) {
        const { provider, modelId, thinkingLevel } = member.mainBrain;
        return { defaultModel: { provider, modelId, thinkingLevel } };
      }
      if (member) {
        return { defaultModel: { provider: member.defaultProvider, modelId: member.defaultModel, thinkingLevel: member.thinkingLevel } };
      }
      const m = ss.getModel();
      return { rolePreset: ss.getRoles()[tk.role], defaultModel: { provider: m.defaultProvider, modelId: m.defaultModel, thinkingLevel: m.thinkingLevel } };
    },
  });
  const schedulerExt = defineExtension({ name: "kulo-scheduler", tasks: [workerTicketTask, failureRecoveryTask] });

  const orchMethods = new Set<PropertyKey>([
    "dispatchTicket", "dispatchTicketForModel", "steerTicket", "stopTicket", "closeTicket", "inspectWorker", "inspectGroupTask",
    "respondExternalAgentPermission", "inspectStagedDiff", "getBoardSnapshot",
    "readIdentityFiles", "proposeSoul", "setAgentExpression",
  ]);
  const controllerProxy = lazyProxy<OrchestratorController>(() => h() as unknown as OrchestratorController, {
    redact,
    getMemberSettings: () => ss.get(),
    conversationFacts: (cid, first, limit, ctx) => bm().history.conversationFacts(cid, first, limit, ctx),
    inspectRuntime: async (req, ctx) => {
      const root = (await h().harness.snapshot(KuloStateDoc, ctx))?.topics?.root;
      const projectId = root?.projectId;
      const commandPlan = req.toolTaskId === undefined ? undefined : await chatToolPlan(h(), req.cid, req.toolTaskId, ctx, {
        topic: root, projectDeviceId: projectId ? (await pr().get(projectId, ctx)).deviceId : undefined,
      });
      return inspectRuntime({
        harness: h().harness, localEnvId: em.localEnvId, customization: config.customization, commandPlan,
        inspectUpdate: hr().deviceController?.inspectUpdate, environments: em.listEnvs(),
        defaultExecutionMode: em.getExecutionTrustMode(), memoryActive: bm().isEffectiveActive(), background: () => h().ambientModel.status(),
      }, req, ctx);
    },
    getMemberWork: async (cid, tid, ctx) => {
      if (cid !== Number(h().rootConversation.id)) return;
      const inputs = await hr().turnContext.currentControlInputs(cid, ctx, tid);
      return h().harness.commit(tx => memberWorkStatus(tx, cid, inputs.map(e => Number(e.id)), redact), ctx);
    },
    connections, hostActions,
    webFetchContext: {
      getExecutionTrustMode: () => ss.getExecutionTrustMode(), getLocalEnvId: () => em.localEnvId, getEnvDescriptor: envDesc,
      getRemoteEnv: (id) => {
        const d = envDesc(id);
        return d ? em.createExecutionEnv(id, d.rootDir, { executionMode: "trusted" }) : undefined;
      },
      resolveOrchestratorTargetEnvId: (cid, tid, ctx) => resolveHubOrchestratorTargetEnvId(h(), cid, tid, ctx),
    },
    showDeviceInvitation: async (cid, callId) => {
      const dev = hr().deviceController?.view();
      if (!dev || dev.role !== "hub") throw new Error("本机主脑的设备互联服务暂不可用。");
      await h().uiCards.showDeviceInvitation(dev.hubId, redact(dev.hubName), { conversationId: cid, callId, toolCallId: callId });
    },
    handleExternalAgentPermission: (inp, src, ctx) => C.handleExternalAgentPermission(h(), inp, src, ctx),
    askUserForTicket: (p, src, ctx) => C.askUserForTicket(h(), p, src, ctx),
    applyStagedChangesFromTool: (p, src, ctx) => hr().stagedApply.applyStagedChangesFromTool(p, src, ctx),
    getForgottenTerms: (pid, source) => h().personality.getForgottenTerms(pid, source),
    forgetMemory: (term, reason, caller, signal) => executeMemoryForget({
      term, reason, caller, signal,
      host: {
        addForgottenTerm: (t, r) => h().personality.addForgottenTerm(t, r),
        forgetFromPersonalDocs: (t, r) => h().personality.forgetFromPersonalDocs(t, r),
        forgetFromWorkingMemory: (t, r) => memoryRuntime.forgetFromWorkingMemory(t, r),
        forgetFromBuiltinMemory: (t) => memoryRuntime.forgetFromBuiltinMemory(t),
      },
    }),
    handleBoardTool: (p, src, ctx) => C.handleBoardTool(h(), p, src, ctx),
    handleSuperagentTool: (inp, ctx) => hr().superagent.handleTool(inp, ctx),
    onCheckBackScheduleChanged: (ctx) => hr().checkBackRuntime.onScheduleChanged(ctx),
  }, orchMethods);

  const turns = createTurnContext({
    memberRequests, reviewBuild: reviewBuildProbe(config.customization), runtimeArtifact: config.customization?.runtimeArtifact,
    harness: () => h().harness, uploads, redact, mcpAuthority: () => cm.mcpAuthority(),
    getCompactionConfig: () => ss.getCompactionConfig(),
    wireRatio: (cid, model) => gh()?._rt.contextGuard?.wireRatio(cid, model) ?? 1,
    memoryActive: () => bm().isEffectiveActive(), sharedMemoryActive: () => bm().isSharedEffectiveActive(),
    receipt: (cid, state) => workspacePrompt(state, cid, ss.getAgentName(), "chat", bm().isEffectiveActive())
      .docs.find(doc => doc.file === "Member memory receipt")?.text,
  });
  const allSections = createOrchestratorSections({
    preparingTurn: turns.preparingTurn, turnQuery: turns.query, deviceContext: turns.deviceContext, localEnvId: em.localEnvId,
    getAgentName: () => ss.getAgentName(), getUserName: () => ss.getUserName(), getLanguage: () => ss.getLanguage(),
    getEnvs: () => em.listEnvs(),
    getExecutionTrustMode: () => ss.getExecutionTrustMode(), getIdentityDir: liveIdDir,
    getBuiltinMemoryState: () => ({ active: bm().isEffectiveActive(), sharedActive: bm().isSharedEffectiveActive() }),
    getMediaCapabilities: () => gh()?.capabilities.snapshot() ?? Promise.resolve(EMPTY_MEDIA),
    getPersonalityContext: pid => h().personality.context(pid),
    getPreferences: (conversationId, query) => preferenceMarkdown({ harness: h().harness, memory: bm(), redact }, { conversationId }, query),
  });
  allSections.push(section("kulo_voice_facts", ({ conversationId }, ctx) =>
    voiceFactContext({ harness: h().harness, conversationId: +conversationId, redact }, ctx)));
  const sections = allSections.map(turns.partition);
  const tailKeys = new Set(["kulo_envs", "kulo_projects", "kulo_voice_facts"]);
  const orchestratorExt = createOrchestratorToolsExtension(
    controllerProxy, sections.filter((s) => !tailKeys.has(s.key)),
    () => h().search, memoryRuntime.createBuiltinMemoryTools("private"),
  );
  const orchestratorTailExt = defineExtension({
    name: "kulo-orchestrator-tail", sections: sections.filter((s) => tailKeys.has(s.key)),
    hooks: [builtinSpeech(() => ({
      harness: h().harness, refresh: () => hr().topics.refreshTopic("root"), voice: () => h().personality.context(),
    }))],
  });

  const projectExt = createProjectToolsExtension({
    listProjects: (ctx, inc) => pr().list(ctx, inc), listProjectTopics: (pid, ctx, inc) => pr().listTopics(pid, ctx, inc),
    createProject: (inp, ctx) => pr().create(inp, ctx), patchProject: (id, inp, ctx) => pr().patch(id, inp, ctx),
    deleteProject: (id, inp, ctx) => pr().remove(id, inp, ctx), restoreProject: (id, ctx) => pr().restore(id, ctx),
    moveProjectTopic: (id, pid, ctx) => pr().moveTopic(id, pid, ctx), restoreProjectTopic: (id, ctx) => pr().restoreTopic(id, ctx),
    renameProjectTopic: (id, title, ctx) => SA.parseSettingsTopicConversationId(id) !== null ? sa().renameConversation(id, title) : h().patchTopic(id, { title }, ctx),
    searchProjectHistory: (id, q, ctx, tid) => pr().searchHistory(id, q, ctx, tid),
  });
  const globalSettingsExt = createGlobalSettingsToolsExtension(sa);
  const settingsAssistantExt = SA.createSettingsAssistantExtension(sa);
  const deviceToolsExt = createDeviceToolsExtension(sa);
  const customizationExt = config.customization ? createCustomizationToolsExtension(C.customizationToolsHost(h)) : undefined;
  const appearanceCustomizationExt = createAppearanceCustomizationToolsExtension({
    read: () => sa().readAppearanceCustomization(), propose: (c, cid) => sa().proposeAppearanceCustomization(c, cid),
  });
  const modelConfigurationExt = createModelConfigurationToolsExtension({
    service: lazyProxy(() => h().modelConfiguration), lookupMetadata: (inp) => sa().lookupModelMetadata(inp),
    calibrate: (u, t, cid) => sa().calibrateModels(u, t, cid), context: () => sa().configurationContext("models"),
  });
  const agentConfigurationExt = createAgentConfigurationToolsExtension({
    service: lazyProxy(() => h().agentConfiguration), context: (cid) => sa().configurationContext("workers", cid),
    propose: (...args) => sa().proposeAgentConnection(...args),
  });

  const skillExt = createSkillToolsExtension({
    contextWindow: ({ provider, modelId }) => hr().models.getModel(provider, modelId)?.contextWindow ?? ss.getModel().contextWindow,
    get: () => h().skills, audience: (api) => h().skillAudience(cidOf(api)),
    runtimeContext: async (api, ctx, req) => {
      const host = h(), st = await host.harness.snapshot(KuloStateDoc, ctx);
      const mediaKinds = async (isW: boolean): Promise<P.MediaKind[]> => !req.media ? [] : [...new Set(
        (await host.capabilities.snapshot()).capabilities.filter((c) => c.enabled && (!isW || c.allowTaskGeneration !== false)).map((c) => c.kind))];
      const isOrch = isOrchestratorConversation(api.conversationId, st);
      if (isOrch && isScopedWorkspace(st, cidOf(api))) {
        return { capabilities: [], reactWorkspace: false, mediaKinds: [], androidAvailable: false, customizationEnabled: false };
      }
      if (isOrch || SA.isActiveSettingsConversation(cidOf(api), await host.harness.snapshot(SA.SettingsAssistantDoc, ctx))) {
        const target = isOrch && req.targetDevice
          ? await resolveHubOrchestratorSkillTarget(host, cidOf(api), api.taskId !== undefined ? Number(api.taskId) : undefined, ctx, Boolean(req.catalogOnly))
          : { capabilities: [] as string[] };
        const chatState = isOrch ? host._surfaceRuntimeState("chat") : undefined;
        const capabilities = chatState
          ? filterComputerCapabilities(target.capabilities, computerController.settings).filter((c) =>
            (c !== "agent-browser" || isToolSurfaceAllowed("kulo_browser", chatState))
            && (c !== "agent-desktop" || isToolSurfaceAllowed("kulo_desktop", chatState)))
          : [];
        return {
          ...compact({ platform: target.platform }), capabilities, reactWorkspace: false,
          mediaKinds: await mediaKinds(false), androidAvailable: false,
          customizationEnabled: Boolean(config.customization),
        };
      }
      const scope = resolveTicketExecutionScope(st, api.conversationId);
      if (!scope || scope.ticket.status !== "running" || (scope.subagent && scope.subagent.state !== "running")) return undefined;
      if (scope.ticket.executionDomain === "android") return { capabilities: [], reactWorkspace: false, executionDomain: "android", androidAvailable: true };
      await hr().mediaDelivery.validateMediaSource(await mSrc(api));
      const dev = envDesc(scope.ticket.envId);
      // This member executor has no generation or native Android tools.
      const builtInMember = scope.ticket.memberExecution && !scope.ticket.externalExecution;
      const base = {
        ...compact({ platform: dev?.online ? dev.platform : undefined }),
        capabilities: computerAccess(dev, computerController.settings, scope.ticket).capabilities,
        executionDomain: "computer" as const, mediaKinds: builtInMember ? [] : await mediaKinds(true),
        androidAvailable: !builtInMember && Boolean(scope.ticket.androidDeviceIds?.length),
      };
      if (!req.reactWorkspace || !dev?.online) return { ...base, reactWorkspace: false };
      try {
        return { ...base, reactWorkspace: await detectReactWorkspace(api.env, ctx) };
      } catch (err) {
        ctx.abortSignal?.throwIfAborted();
        if (!(err instanceof FileError) && !(err instanceof SkillRuntimeError)) throw err;
        return { ...base, reactWorkspace: false, diagnostics: [`React 项目检测失败（${err.code}），前端预置 Skill 暂不可用。`] };
      }
    },
    executionScope: async (api) => {
      const src = await mSrc(api);
      const tk = src.ticketId ? (await h().harness.snapshot(KuloStateDoc, BG))?.tickets[src.ticketId] : undefined;
      if (!tk?.scratchDir) throw new Error("当前任务没有可用的临时目录。");
      return { scratchDir: tk.scratchDir, assertActive: () => hr().mediaDelivery.validateMediaSource(src) };
    },
  });

  const capabilitySetupExt = createCapabilitySetupExtension(h);
  const mediaExt = createMediaToolsExtension({ get: () => h().mediaJobs, capabilities: () => h().capabilities.snapshot(), scope: mSrc });
  const voiceExt = createVoiceToolsExtension({
    service: () => h().voice, uploads: () => uploads, scope: mSrc,
    assertActive: (src) => hr().mediaDelivery.validateMediaSource(src),
    onOutwardAction: (src, lbl) => src.ticketId ? h()._recordTicketOutwardAction(src.ticketId, undefined, "voice", lbl) : undefined,
    publish: async (asset, src, callId) => {
      const host = h();
      await hr().mediaDelivery.validateMediaSource(src);
      if (src.ticketId) return hr().mediaDelivery.stageWorkerArtifact(asset, src, `speech:${asset.id}`);
      const sCid = SA.parseSettingsTopicConversationId(src.topicId);
      const checkCid = (saDoc?: Parameters<typeof SA.isActiveSettingsConversation>[1], stDoc?: Readonly<KuloDurableState>, exp?: number) => {
        if (sCid !== null) {
          if (!SA.isActiveSettingsConversation(sCid, saDoc)) throw voiceErr(exp);
          return sCid;
        }
        const t = stDoc?.topics?.[src.topicId];
        if (!t || t.deletedAt || (exp !== undefined && t.conversationId !== exp)) throw voiceErr(exp);
        return t.conversationId;
      };
      const targetCid = checkCid(
        sCid !== null ? await host.harness.snapshot(SA.SettingsAssistantDoc, BG) : undefined,
        sCid === null ? await host.harness.snapshot(KuloStateDoc, BG) : undefined,
      );
      uploads.bindAttachments([asset], `conversation:${targetCid}`, `agent:${src.conversationId}`);
      await host.harness.commit(async (tx) => {
        checkCid(sCid !== null ? await tx.doc(SA.SettingsAssistantDoc) : undefined, sCid === null ? await tx.doc(KuloStateDoc) : undefined, targetCid);
        const notices = await tx.doc(MediaNoticesDoc), key = `speech:${asset.id}`;
        if (notices.notices[key]) return;
        await tx.appendEntry(ContentPublicationEntry, targetCid as ConversationId, {
          data: {
            parts: [{ partId: key, type: "audio", assetId: asset.id, asset }],
            fallbackText: "", createdAt: Date.now(), source: { conversationId: src.conversationId, callId },
          } as unknown as ContentPublicationData & JsonObject,
        });
        notices.notices[key] = true;
      }, BG);
      if (sCid !== null) await host.settingsAssistant.refreshIfConversation(sCid);
      else hr().topics.refreshTopic(src.topicId);
    },
  });
  const batchRead = createBatchReadExtension({
    archive, redact, blocked: runHealth.isBatchSubcallBlocked, record: runHealth.recordBatchSubcallTrajectory, protectBatch: turns.protectBatch,
    get harness() { return h().harness; }, get ledger() { return h().assistantLedger; },
    get memory() { return bm(); }, get health() { return h().appleHealth; },
  });
  const historyExt = createHistoryToolsExtension(() => h().history, () => bm().history);
  const healthWiring = createHubHealthExtensions({
    recurring: {
      grant: (tx, plan, id) => hr().specialists.recurring.grant(tx, plan, id),
      handoffGrant: tx => hr().specialists.recurring.handoffGrant!(tx),
      handoff: input => hr().specialists.recurring.handoff!(input),
      execute: input => hr().specialists.recurring.execute(input),
      get lark() { return h().larkConnector; },
      onPublished: tid => hr().topics.refreshTopic(tid),
    },
    getAppleHealth: () => h().appleHealth, getHarness: () => h().harness, getRuntimeGates: () => gh()?._rt.runtimeGates,
    inspectLark: (since, until) => h().larkConnector.inspectCheckin(since, until),
    available: async (tx, topic) => !topic.assistant || isAssistantAvailable(topic.assistant, await tx.doc(KuloSettingsDoc), em.listEnvs()),
    redact, queueChat: (tid, work) => hr().delivery.queueChat(tid, work), resolveWatchedTopic: (tid, ctx) => hr().topics.resolveWatchedTopic(tid, ctx),
    onAcpMainBrainRelay: async (relay, ctx) => {
      const host = gh();
      if (!host) return;
      await host._rt.topics?.ensureTopicWatchedByConversation(relay.conversationId, ctx);
      return host._rt.mainBrain?.runner.enqueueRelay(relay, ctx);
    },
  });
  const assistantToolsExt = createAssistantToolsExtension(() => {
    const host = h();
    return {
      ledger: host.assistantLedger, sparkMail: host.sparkMail, homeAssistant: host.homeAssistant,
      larkConnector: host.larkConnector, watchRules: host.assistantWatchRules,
      isConversationInProactiveWake: (cid) => host.assistantProactiveWake.isConversationInProactiveWake(cid),
      redact: (t) => redact(P.redactSensitiveText(t)), workspaceSnapshot: () => host.getAssistantWorkspace(),
      configureNotifications: (i) => host.configureAssistantNotifications(i), configureSpark: (i) => host.configureAssistantSpark(i),
      configureHomeAssistant: (i) => host.configureAssistantHomeAssistant(i), configureLark: (i) => host.configureAssistantLark(i),
      proposeDecisionCard: (i) => host.assistantCoordinator.proposeDecisionCard(i),
    };
  });
  const toolSearchExt = createToolSearchExtension();
  const settingsTierExt = createSettingsTierExtension();
  const policy = createCompactionPolicy({
    getHarness: () => h().harness, redact, isKnownSecret, mcpAuthority: archive.mcpAuthority,
    getCompactionConfig: () => ss.getCompactionConfig(), baselines: turns.baselines,
    wireRatio: (cid, model) => gh()?._rt.contextGuard?.wireRatio(cid, model) ?? 1,
    admit: (...args) => hr().contextGuard.admitCompaction(...args),
    audit: input => h().ambientModel.completeDedicatedBackgroundJson(input),
    onDeclined: cid => gh()?._rt.contextGuard.recordCompactionDeclined(cid, "summary_unavailable"),
  });
  const contextCompaction = createContextCompactionController({
    getHarness: () => h().harness,
    getContextGuard: () => gh()?._rt.contextGuard, authorizeBaseline: policy.authorizeBaseline,
    onCompactionBaseline: async (cid, firstKept, ctx) => {
      const host = gh();
      if (!host) return;
      await host._rt.projection.pruneCompactedConversationTools(cid, firstKept, ctx);
      void memoryRuntime.onCompactionCommitted(cid, firstKept, BG).catch(() => {});
    },
  });
  const redactionExt = createCredentialRedactionExtension(redact, {
    isKnownSecret, getRedactionRevision: () => cm.redactionRevision, guardBaseline: policy.guardBaseline,
    redactedCompactionTask: policy.task, beforeCompact: policy.beforeCompact,
  });
  const mediaScope = createNativeMediaScopeExtension();
  const handover = createTopicHandoverExtension(redact, () => h().harness, policy.summaryHandoverId);
  const nativeMediaScopeExt = defineExtension({ ...mediaScope, hooks: [turns.finish, ...mediaScope.hooks ?? []] });
  const handoverExt = defineExtension({ ...handover, sections: [turns.marker], hooks: [...handover.hooks ?? [], turns.begin, turns.dispatch] });
  // Retain the persisted extension names for conversations created before the unified projection.
  const proactiveDeliveryExt = defineExtension({ name: "kulo-proactive-delivery-continuity" });
  const workHandoffExt = defineExtension({ name: "kulo-work-handoff-mailbox" });

  const customizationExtensions = customizationExt ? [customizationExt] : [];
  const orchestratorParts: OrchestratorExtensionParts = {
    handoverExt, nativeMediaScopeExt,
    redactionExt, toolOverflowExt, orchestratorExt, codingToolsExt, orchestratorGuardExt, computerUseExt,
    toolSearchExt, contentExt, projectExt, skillExt, orchestratorTailExt,
    builtinMemoryRecallExt: memoryRuntime.builtinMemoryRecallExt,
    healthOrchestratorExts: [...healthWiring.orchestratorExtensions, batchRead, servicesExt, createEvolverExtension(() => hr().specialists.evolver), proactiveDeliveryExt, workHandoffExt],
    runHealthExt: runHealth.extension,
    mediaExt, voiceExt, historyExt, assistantToolsExt,
    globalSettingsExt, customizationExtensions, contextCompactionExt: contextCompaction.extension,
  };
  const sharedTools = collectExecutionTools(composeOrchestratorExtensions(orchestratorParts));
  // Pi requires the provider to be active too. Keep worker-safe providers
  // intact and project just the shared tools from chat-only providers.
  const executionProviders = [skillExt, toolSearchExt, computerUseExt];
  const provided = new Set(executionProviders.flatMap(ext => ext.tools ?? []));
  const memberExecutionExt = createMemberExecutionExtension({
    protectedPaths: () => [config.stateDir, liveIdDir()],
    execution: (t, name, args, id, ctx) => hr().ticketDispatch.executionAction(t, name, args, id, bm().isEffectiveActive(), ctx),
    requests: memberRequests, computerSurface, sharedTools: sharedTools.filter(tool => !provided.has(tool)),
    uploads, connections, envManager: em, projects: pr, ticketAgentBlock: tk => h()._ticketAgentBlock(tk),
    connectionScopeCurrent: tk => !tk.connectionIds?.length || liveTicketConnections(cm, tk).length === tk.connectionIds.length,
    harness: () => h().harness, publishAsset: contentExt.publishAsset, redact, notifyTickets,
  });
  const settingsParts = {
    extension: settingsAssistantExt, globalExtension: globalSettingsExt,
    orchestratorExtensions: [
      orchestratorExt, routerReadExt, orchestratorGuardExt, toolSearchExt, contentExt, projectExt,
      skillExt, orchestratorTailExt, memoryRuntime.builtinMemoryRecallExt, mediaExt, voiceExt,
      historyExt, assistantToolsExt, contextCompaction.extension,
    ],
    settingsTierExtension: settingsTierExt, capabilityExtensions: [capabilitySetupExt],
    appearanceExtensions: [appearanceCustomizationExt],
    modelExtensions: [modelConfigurationExt], agentConfigurationExtensions: [agentConfigurationExt],
    deviceExtensions: [deviceToolsExt], securityExtensions: [redactionExt, nativeMediaScopeExt], customizationExtensions,
  };
  const remoteAgentsExt = createRemoteAgentsExtension();
  const allExtensions = [...new Set<Extension>([
    ...healthWiring.registryExtensions, remoteAgentsExt, memoryLifecycleExt, memoryRuntime.memoryFlushExt, memoryRuntime.builtinMemoryRecallExt,
    schedulerExt, memberExecutionExt, routerReadExt, settingsAssistantExt, settingsTierExt, capabilitySetupExt,
    appearanceCustomizationExt, modelConfigurationExt, agentConfigurationExt, deviceToolsExt,
    ...Object.values(orchestratorParts).flat(),
  ])];
  return {
    deviceJoinStaging, connections, hostActions, computerController, memoryRuntime, runHealth, healthWiring,
    contextCompaction, projectTools: overflow.projectTools, workerTicketTask, failureRecoveryTask, redactionExt,
    orchestratorParts, settingsParts, allExtensions, turns,
    revalidateArchives(harness: Harness) {
      overflow.revalidate(harness);
      gh()?._rt?.externalRuntime?.revalidateOutputs();
      gh()?._rt?.mainBrain?.runner.revalidateOutputs();
    },
  };
}
