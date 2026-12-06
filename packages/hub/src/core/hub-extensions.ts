import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import { defineExtension, type ConversationId, type EntryRecord, type Extension, type HarnessOptions, type JsonObject, type Storage } from "@earendil-works/pi-durable";
import { FileError } from "@earendil-works/pi-durable/env";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createCodingTools, createReadTool } from "@earendil-works/pi-durable/tools";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { resolveAndroidToolAssets } from "../android-delivery.js";
import { createComputerMixedAndroidTierExtension, createReadOnlyAndroidTierExtension } from "../android-tool-tier.js";
import { createAssetPublisher } from "../asset-publication.js";
import { chatRoutingData } from "../chat-submissions.js";
import { createRedactedCompactionController } from "../compaction-redaction.js";
import { DEFAULT_COMPACTION_CONFIG, DEFAULT_CONTEXT_WINDOW, type KuloHubConfig, type KuloHubConfigOverrides, type KuloModelConfig } from "../config.js";
import type { LocalConnectionVault } from "../connection-vault.js";
import type { KuloConnections } from "../connections.js";
import { createContextCompactionController } from "../context-compaction.js";
import { createCredentialRedactionExtension } from "../credential-redaction.js";
import { createDiagramPublisher } from "../diagram-publication.js";
import * as ER from "../env-routing-policy.js";
import { createExtensionsExtension, type ExtensionPackageExecutor } from "../extensions.js";
import { createHubHealthExtensions } from "../health-wiring.js";
import { resolveHindsightSharedReadToken, resolveHindsightToken } from "../hindsight.js";
import { HubComputerController } from "../hub-computer-controller.js";
import type { composeWorkerExtensions, OrchestratorExtensionParts } from "../hub-extension-wiring.js";
import type { LiveSettingsStore } from "../hub-kernel-ports.js";
import { MediaNoticesDoc } from "../hub-media-delivery.js";
import { HubMemoryRuntime } from "../hub-memory-runtime.js";
import { isLoopbackHost } from "../mcp-presets.js";
import { executeMemoryForget } from "../memory-forget.js";
import { createMemoryLifecycleExtension } from "../memory-lifecycle.js";
import { createMemoryServiceExtension } from "../memory-service.js";
import { resolveModelThinkingSelection } from "../models.js";
import { createOrchestratorCodingGuardExtension } from "../orchestrator-coding-guard.js";
import { selectOrchestratorDefaultEnv } from "../orchestrator-env-cwd.js";
import { createOrchestratorToolOverflowExtension } from "../orchestrator-tool-overflow.js";
import { lazyProjectEnvironment } from "../project-env.js";
import { ProjectError, type KuloProjects } from "../projects.js";
import { createOrchestratorSections } from "../prompts.js";
import { createRunHealthController } from "../run-health-extension.js";
import type { ExternalTicketTelemetry } from "../scheduler-external-settle.js";
import { createWorkerTicketTask } from "../scheduler.js";
import * as SA from "../settings-assistant.js";
import { SettingsUpdateError } from "../settings.js";
import { detectReactWorkspace, SkillRuntimeError } from "../skill-runtime.js";
import { KuloStateDoc, getActiveStagedCwd, isOrchestratorConversation, isTicketUnfinished, resolveTicketExecutionScope, type KuloDurableState } from "../state.js";
import { createFailureRecoveryTask } from "../task-recovery.js";
import type { TicketBoardProjection } from "../ticket-board.js";
import { createSettingsTierExtension } from "../tool-surface.js";
import { createAgentConfigurationToolsExtension } from "../tools-agent-configuration.js";
import { createAndroidToolsExtension } from "../tools-android.js";
import { createAppearanceCustomizationToolsExtension } from "../tools-appearance-customization.js";
import { createAssistantToolsExtension } from "../tools-assistant.js";
import { createCapabilitySetupExtension } from "../tools-capability-setup.js";
import type { ConnectionToolController } from "../tools-connections.js";
import { createContentToolsExtension } from "../tools-content.js";
import { createCustomizationToolsExtension } from "../tools-customization.js";
import { DeviceJoinStaging, createDeviceToolsExtension } from "../tools-devices.js";
import { createExtensionSetupExtension } from "../tools-extensions.js";
import { createGlobalSettingsToolsExtension } from "../tools-global-settings.js";
import { createHistoryToolsExtension } from "../tools-history.js";
import type { HostActionController } from "../tools-host-action.js";
import { createMediaExportExtension } from "../tools-media-export.js";
import { createMediaToolsExtension } from "../tools-media.js";
import { createMemorySetupExtension } from "../tools-memory-setup.js";
import { createModelConfigurationToolsExtension } from "../tools-model-configuration.js";
import { createProjectToolsExtension } from "../tools-projects.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../tools-router.js";
import { createSkillToolsExtension } from "../tools-skills.js";
import { createVoiceToolsExtension } from "../tools-voice.js";
import { createWorkerExtension } from "../tools-worker.js";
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
  voiceAsr?: VoiceAsrEngine; voiceOpenLive?: KuloVoiceCallsOptions["openLive"];
  config?: KuloHubConfigOverrides; storage?: Storage; models?: Models; providerId?: string;
  watchdogCheckIntervalMs?: number; watchdogStallMsOverride?: number; orchestratorBrowserIdleMs?: number;
  connectionManager?: KuloConnections; connectionVault?: LocalConnectionVault;
  credentialStore?: CredentialStore; extensionPackages?: ExtensionPackageExecutor;
}

export interface HubEventListener {
  onVoice?: (s: P.VoiceSnapshot) => void;
  onCapabilities?: (s: P.CapabilitiesWorkspaceSnapshot) => void;
  onBuiltinMemory?: (s: P.BuiltinMemoryStateView) => void;
  onTopicView?: (id: string, msgs: P.ChatDisplayItem[], live: P.LiveStreamState, cid?: number, o?: { messagesChanged?: boolean }) => void;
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
  onUiCard?: (card: P.UiCardSnapshot) => void;
  onNotification?: (e: P.MainSessionNotificationEvent) => void;
}

export interface BuildHubExtensionsParams {
  config: KuloHubConfig; mainWorkspaceDir: string; envManager: EnvManager;
  uploads: KuloUploadStore; connectionManager: KuloConnections; settingsStore: LiveSettingsStore;
  images: Awaited<ReturnType<typeof import("@earendil-works/pi-durable/images/node").createNodePhotonImages>>;
  orchestratorBrowserIdleMs: number; getHost: () => HubRuntime | null;
}

export interface HubExtensionsBundle {
  deviceJoinStaging: DeviceJoinStaging; connections: ConnectionToolController;
  hostActions: HostActionController; computerController: HubComputerController;
  memoryRuntime: HubMemoryRuntime; runHealth: ReturnType<typeof createRunHealthController>;
  healthWiring: ReturnType<typeof createHubHealthExtensions>;
  contextCompaction: ReturnType<typeof createContextCompactionController>;
  workerTicketTask: ReturnType<typeof createWorkerTicketTask>;
  failureRecoveryTask: ReturnType<typeof createFailureRecoveryTask>;
  redactionExt: ReturnType<typeof createCredentialRedactionExtension>;
  extensionsExt: ReturnType<typeof createExtensionsExtension>;
  memoryServiceExt: ReturnType<typeof createMemoryServiceExtension>;
  orchestratorParts: OrchestratorExtensionParts;
  workerParts: Parameters<typeof composeWorkerExtensions>[0];
  settingsParts: {
    extension: Extension; globalExtension: Extension; orchestratorExtensions: Extension[];
    settingsTierExtension: Extension; capabilityExtensions: Extension[]; memoryExtensions: Extension[];
    appearanceExtensions: Extension[]; modelExtensions: Extension[]; agentConfigurationExtensions: Extension[];
    deviceExtensions: Extension[]; securityExtensions: Extension[]; customizationExtensions: Extension[];
  };
  allExtensions: Extension[];
}

export const isLoopbackEndpointUrl = (rawUrl: string): boolean => {
  try { return isLoopbackHost(new URL(rawUrl).hostname); } catch { return false; }
};

export function assertMemoryIdentitySeparation(memory: P.HindsightMemoryConfig, config: KuloHubConfig, em?: EnvManager): void {
  const reserved = new Set([config.authToken, ...Object.values(config.envTokens ?? {})].filter(Boolean));
  const keys = [
    resolveHindsightToken(memory, "router"), resolveHindsightToken(memory, "worker"),
    resolveHindsightSharedReadToken(memory),
  ].filter((k): k is string => Boolean(k));
  if (new Set(keys).size !== keys.length || keys.some((k) => reserved.has(k) || em?.isNodeCredential(k))) {
    throw new SettingsUpdateError(400, "主脑、Worker、Hub 管理和执行节点必须使用独立密钥。");
  }
}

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
      if (methods?.has(prop)) {
        return (...args: unknown[]) => (get() as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[prop]!(...args);
      }
      const target = get();
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
    has(_t, prop) {
      return Boolean(ov && Object.hasOwn(ov, prop)) || Boolean(methods?.has(prop)) || Reflect.has(get(), prop);
    },
  });
}

const toSignals = (inputs: readonly EntryRecord[], topic?: { targetDeviceId?: string }): ER.ChatRoutingSignals[] =>
  inputs.map((inp) => {
    const r = chatRoutingData(inp);
    return {
      text: r.text, sourceDeviceId: r.source?.deviceId,
      targetDeviceId: ER.reconcileTopicRoutingTarget(r.targetDeviceId, topic?.targetDeviceId, Boolean(topic)),
    };
  });

async function readRoutingCtx(rt: HubRuntime, cid: number, tid: number | undefined, ctx: Context) {
  const st = await rt.harness.snapshot(KuloStateDoc, ctx);
  const topicId = st?.conversationToTopic?.[String(cid)] ?? "root";
  const topic = st?.topics?.[topicId];
  const inputs = topic && !topic.deletedAt ? await rt._rt.turnContext.currentControlInputs(cid, ctx, tid) : [];
  return { topicId, topic, inputs, routings: toSignals(inputs, topic), envs: rt.envManager.listEnvs() };
}

export async function resolveHubOrchestratorTargetEnvId(rt: HubRuntime, cid: number, tid: number | undefined, ctx: Context) {
  const { topicId, topic, inputs, routings, envs } = await readRoutingCtx(rt, cid, tid, ctx);
  if (!topic || topic.deletedAt) throw new Error("会话已删除。");
  const pre = ER.preflightOrchestratorTargetEnv({ routings, topicTargetDeviceId: topic.targetDeviceId, envs });
  if (!pre.ok) throw new ProjectError(409, pre.code, pre.message);
  const projectDeviceId = topic.projectId ? (await rt.projects.get(topic.projectId, ctx)).deviceId : undefined;
  const priorContextualComputerId = !projectDeviceId && !pre.explicitTarget
    ? ER.resolvePriorContextualComputerId({
      currentText: routings[0]?.text,
      priorUserTurns: await rt._rt.turnContext.recentPriorUserTurns(cid, ctx, tid, new Set(inputs.map((e) => e.id)), 12),
      envs,
    })
    : undefined;
  const em = rt.envManager;
  const res = ER.resolveOrchestratorTargetEnv({
    explicitTarget: pre.explicitTarget, sourceId: pre.sourceId, projectDeviceId, priorContextualComputerId,
    activeTopicBrowserEnvId: rt._rt.computer.activeOrchestratorBrowserEnvId(topicId),
    getEnvDescriptor: (id) => em.getEnvDescriptor(id), isLocalEnv: (id) => em.isLocalEnv(id),
    localEnvId: em.localEnvId, pickDefaultEnvId: () => em.pickDefaultEnvId(),
  });
  if (!res.ok) throw new ProjectError(409, res.code, res.message);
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

export async function assertHubChatReadTarget(
  rt: HubRuntime, cid: number, tid: number, environment: string | undefined, ctx: Context, topic?: { targetDeviceId?: string },
): Promise<void> {
  const inputs = await rt._rt.turnContext.currentControlInputs(cid, ctx, tid);
  const em = rt.envManager;
  const envs = em.listEnvs();
  const localEnvId = em.localEnvId;
  const pre = ER.inspectChatReadTarget({ routings: toSignals(inputs, topic), topicTargetDeviceId: topic?.targetDeviceId, envs, environment, localEnvId });
  if (pre.status === "error") throw new ProjectError(409, pre.code, pre.message);
  if (pre.status === "project") {
    if (pre.explicitTarget && (await rt.projects.get(pre.projectId, ctx)).deviceId !== pre.explicitTarget) {
      throw new ProjectError(409, "target_device_conflict", "所选设备与项目所在设备不同，请确认要读取哪个设备上的文件。");
    }
    return;
  }
  const priorUserTurns = !pre.explicitTarget && pre.envTargetId
    ? await rt._rt.turnContext.recentPriorUserTurns(cid, ctx, tid, new Set(inputs.map((e) => e.id)), 12) : undefined;
  const verified = ER.verifyChatReadTargetEnv({
    ...pre, priorUserTurns, envs, localEnvId, isLocalEnv: (id) => em.isLocalEnv(id),
    hasLocalEnv: Boolean(em.getEnvDescriptor(localEnvId)), environment,
  });
  if (!verified.ok) throw new ProjectError(409, verified.code, verified.message);
}

export function buildHubExtensions(params: BuildHubExtensionsParams): HubExtensionsBundle {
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
  const liveMem = () => gh()?._effectiveMemoryConfig(ss.getMemory()) ?? ss.getMemory();
  const liveIdDir = () => ss.getIdentityDir();
  const notifyTickets = () => {
    const host = gh();
    if (!host) return;
    void host._broadcastTickets(BG).catch((err) => console.error("[KuloTickets]", err));
    void host._rt.ticketReconciler.queueWaitReconcile();
  };

  const deviceJoinStaging = new DeviceJoinStaging();
  const toolOverflowExt = createOrchestratorToolOverflowExtension({ uploads, redact, isKnownSecret });
  const runHealth = createRunHealthController({ getHarness: () => gh()?.harness });
  const codingToolsExt = createCodingTools({ images });
  const routerReadExt = defineExtension({ name: "kulo-router-read", tools: [createReadTool({ images })] });
  const orchestratorGuardExt = createOrchestratorCodingGuardExtension({
    stateDir: config.stateDir, mainWorkspaceDir, defaultIdentityDir: config.identityDir,
    defaultMemoryAuthFile: config.memory.authFile, extraProtectedPaths: config.extraProtectedPaths,
    getLiveIdentityDir: liveIdDir, getLiveMemoryAuthFile: () => liveMem().authFile,
    getExecutionTrustMode: () => ss.getExecutionTrustMode(), envManager: em, redact,
    assertChatReadTarget: (cid, tid, envId, ctx, topic) => assertHubChatReadTarget(h(), cid, tid, envId, ctx, topic),
    getProject: (pid, ctx) => h().projects.get(pid, ctx),
  });
  const connections = lazyProxy<ConnectionToolController>(() => hr().connectionsBridge);
  const hostActions = lazyProxy<HostActionController>(() => hr().hostActions);
  const { controller: computerController, extension: computerUseExt } = HubComputerController.createShell({
    envManager: em, orchestratorBrowserIdleMs: params.orchestratorBrowserIdleMs,
  });

  const memoryRuntime = new HubMemoryRuntime({
    stateDir: config.stateDir, getHarness: () => h().harness, getRuntimeGates: () => hr().runtimeGates,
    getMemoryLifecycle: () => memoryLifecycleExt, getEffectiveMemoryConfig: liveMem,
    getRawMemoryConfig: () => ss.get().memory,
    onBuiltinMemoryModeChanged: (st) => gh()?._onBuiltinMemoryModeChanged(st),
    onBuiltinMemoryStoreWrite: () => gh()?._notifyClusterDirty("memory"),
    isClusterStandbyActive: () => Boolean(gh()?._rt.hasRemoteStandbys?.()), redact,
    isPersonalityCapped: () => {
      const c = h().usageCaps.isCappedFor("personality");
      return compact({ capped: c.capped, resetAt: c.resetAt ?? undefined });
    },
    willUseCloudModel: () => h().ambientModel.willUseCloudModel(false),
    completeZeroToolJson: (inp) => h().ambientModel.completeZeroToolJson(inp),
  });
  const bm = () => memoryRuntime.builtinMemory;
  const memoryLifecycleExt = createMemoryLifecycleExtension({
    getHarness: () => h().harness, getMemoryConfig: liveMem, getBuiltinMemory: bm, redact,
  });

  const publishAsset = createAssetPublisher({
    cards: () => h().uiCards, projects: () => h().projects, envManager: em, uploads, mainWorkspaceDir,
    protectedPaths: () => [config.stateDir, liveIdDir()], redact,
  });
  const publishDiagram = createDiagramPublisher({ cards: () => h().uiCards, uploads, redact });
  const contentExt = createContentToolsExtension({
    get: () => h().uiCards, publishAsset, publishDiagram, inspectAsset: publishAsset.inspectAsset,
    scope: async (api) => {
      const st = await api.snapshot(KuloStateDoc, BG);
      const cid = cidOf(api);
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

  const workerExt = createWorkerExtension({
    connections, hostActions, uploads, search: () => h().search,
    getLocalEnvId: () => em.localEnvId, getEnvDescriptor: envDesc,
    publishAsset: (inp, api, ctx) => contentExt.publishAsset(inp, api, ctx), onStateChanged: notifyTickets,
    onOutwardAction: (tid, ep, lbl) => gh()?._recordTicketOutwardAction(tid, ep, "shell", lbl),
    getIdentityDir: liveIdDir, getStateDir: () => config.stateDir, getMainWorkspaceDir: () => mainWorkspaceDir,
    getCoreProtectedPaths: () => ss.getCoreProtectedPaths(), getExecutionTrustMode: () => ss.getExecutionTrustMode(),
    getMemoryConfig: liveMem, getSharedMemoryMode: () => bm().getExternalMemoryMode(),
    builtinMemoryTools: memoryRuntime.createBuiltinMemoryTools("shared"),
    getRoles: () => ss.getRoles(), getLanguage: () => ss.getLanguage(),
    getMaxSubagentsPerTicket: () => ss.getMaxSubagentsPerTicket(),
    getMediaCapabilities: () => gh()?.capabilities.snapshot() ?? Promise.resolve(EMPTY_MEDIA),
    runSubagents: (req, ctx) => hr().subagentRunner.runSubagents(req, ctx),
    mediaJob: async (id, cid) => {
      const src = await h().mediaSource(cid);
      const job = await h().mediaJobs.get(id);
      if (!src.ticketId || job.source.ticketId !== src.ticketId) throw new Error("不能等待其他任务的媒体作业。");
      return job;
    },
  });

  const failureRecoveryTask = createFailureRecoveryTask({
    review: (tid, at, ctx) => hr().failureRecovery.review(tid, at, ctx),
    onChanged: (ctx) => h()._broadcastTickets(ctx),
  });
  const workerTicketTask = createWorkerTicketTask({
    services: { envManager: em, uploads, settings: ss, redact }, recoveryTask: failureRecoveryTask,
    isTicketRunnable: (tk) => Boolean(gh()?._isTicketRunnable(tk)),
    onTicketWaiting: (id, r) => gh()?._onTicketWaiting(id, r),
    resumeWaitingTicket: async (id, ctx) => { await gh()?._rt.ticketReconciler.resumeWaitingTicket(id, ctx); },
    scheduledWakeDeferUntil: (tk, now) => gh()?._rt.ticketReconciler.scheduledWakeDeferUntil(tk, now) ?? null,
    prepareTicketRelease: (tk) => hr().ticketReconciler.releaseTicketExecution(tk, { park: Boolean(tk.waiting) && isTicketUnfinished(tk) }),
    ticketAgentBlock: (tk) => gh()?._ticketAgentBlock(tk),
    getProjectMeta: async (pid, ctx) => gh()?.projects.get(pid, ctx).then((p) => ({ id: p.id, name: p.name, workspaceDir: p.workspaceDir }), () => undefined),
    materializeExternalAttachments: (tk, ids, ctx) => gh()?._rt.externalRuntime.materializeAttachments(tk, ids, ctx) ?? Promise.resolve([]),
    recallExternalMemory: (tk, ctx) => memoryLifecycleExt.recallTicketMemory(tk, ctx),
    retainExternalMemory: (tk, rep, ctx) => memoryLifecycleExt.retainExternalTicketReport(tk, rep, ctx),
    consumeExternalPendingReports: (tk, reps, ctx) => gh()?._rt.externalRuntime.consumePendingReports(tk, reps, ctx) ?? Promise.resolve([]),
    hasTicketConnections: (tk) => Boolean(tk.connectionIds?.length),
    isExternalMemoryEnabled: () => bm().getExternalMemoryMode() !== "none",
    getExternalMemoryMode: () => bm().getExternalMemoryMode(),
    syncWorkerConversation: async (tk, ctx) => { await gh()?._syncSingleWorkerConversation(tk, ctx); },
    prepareBuiltInStagedWorkspace: (tk, ctx) => hr().stagedApply.prepareBuiltInStagedWorkspace(tk, ctx),
    prepareWorkerCollaborationContext: (tk, ctx) => C.prepareWorkerCollaborationContext(h(), tk, ctx),
    inspectBuiltInStagedDiff: (tk) => hr().stagedApply.inspectBuiltInStagedDiffSummary(tk),
    discardBuiltInStagedWorkspace: (tk) => hr().stagedApply.discardTicketStagedWorkspace(tk).then(() => undefined),
    onTicketsChanged: notifyTickets,
    onTicketRunning: (tid, cid, ep) => gh()?._onTicketRunning(tid, cid, ep),
    onTicketSettled: async (tid) => { await gh()?._onTicketSettled(tid); },
    onInlineCandidateSettled: (tid) => gh()?._rt.inlineWaiters.notify(tid),
    onOriginConversationRelayed: async (cid, ctx) => { await gh()?._rt.topics.ensureTopicWatchedByConversation(cid, ctx); },
    onExternalAgentQuota: (b, q) => gh()?.externalClientQuotas.ingestPassiveQuota(b, q),
    onExternalTelemetry: (t) => gh()?._onExternalTelemetry(t),
    getWorkerModelContext: (tk) => {
      const m = ss.getModel();
      return { rolePreset: ss.getRoles()[tk.role], defaultModel: { provider: m.defaultProvider, modelId: m.defaultModel, thinkingLevel: m.thinkingLevel } };
    },
  });
  const schedulerExt = defineExtension({ name: "kulo-scheduler", tasks: [workerTicketTask, failureRecoveryTask] });

  const orchMethods = new Set<PropertyKey>([
    "dispatchTicket", "dispatchTicketForModel", "steerTicket", "stopTicket", "closeTicket", "inspectWorker",
    "respondExternalAgentPermission", "inspectStagedDiff", "applyStagedChanges", "getBoardSnapshot",
    "readIdentityFiles", "proposeIdentity", "updateRelationship", "setAgentExpression",
  ]);
  const controllerProxy = lazyProxy<OrchestratorController>(() => h() as unknown as OrchestratorController, {
    connections, hostActions,
    webFetchContext: {
      getExecutionTrustMode: () => ss.getExecutionTrustMode(), getLocalEnvId: () => em.localEnvId,
      getEnvDescriptor: envDesc,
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
    getForgottenTerms: () => h().personality.getForgottenTerms(),
    forgetMemory: (term, reason, caller, signal) => executeMemoryForget({
      term, reason, caller, signal,
      host: {
        addForgottenTerm: (t, r) => h().personality.addForgottenTerm(t, r),
        forgetFromRelationship: (t, r) => h().personality.forgetFromRelationship(t, r),
        forgetFromWorkingMemory: (t, r) => memoryRuntime.forgetFromWorkingMemory(t, r),
        forgetFromBuiltinMemory: (t) => memoryRuntime.forgetFromBuiltinMemory(t),
        getMemoryConfig: liveMem,
      },
    }),
    handleBoardTool: (p, src, ctx) => C.handleBoardTool(h(), p, src, ctx),
  }, orchMethods);

  const allSections = createOrchestratorSections({
    getAgentName: () => ss.getAgentName(), getLanguage: () => ss.getLanguage(), getRoles: () => ss.getRoles(),
    getExternalClients: () => ss.getExternalClients(), getEnvs: () => em.listEnvs(),
    getExecutionTrustMode: () => ss.getExecutionTrustMode(), getIdentityDir: liveIdDir, getMemoryConfig: liveMem,
    getBuiltinMemoryState: () => ({ active: bm().isEffectiveActive(), sharedActive: bm().isSharedEffectiveActive() }),
    getMediaCapabilities: () => gh()?.capabilities.snapshot() ?? Promise.resolve(EMPTY_MEDIA),
    getPersonalityContext: () => h().personality.context(),
  });
  const tailKeys = new Set(["kulo_envs", "kulo_projects"]);
  const orchestratorExt = createOrchestratorToolsExtension(
    controllerProxy, allSections.filter((s) => !tailKeys.has(s.key)), liveMem,
    () => h().search, memoryRuntime.createBuiltinMemoryTools("private"),
  );
  const orchestratorTailExt = defineExtension({ name: "kulo-orchestrator-tail", sections: allSections.filter((s) => tailKeys.has(s.key)) });

  const pr = () => h().projects;
  const sa = () => h().settingsAssistant;
  const projectExt = createProjectToolsExtension({
    listProjects: (ctx, inc) => pr().list(ctx, inc), listProjectTopics: (pid, ctx, inc) => pr().listTopics(pid, ctx, inc),
    createProject: (inp, ctx) => pr().create(inp, ctx), patchProject: (id, inp, ctx) => pr().patch(id, inp, ctx),
    deleteProject: (id, inp, ctx) => pr().remove(id, inp, ctx), restoreProject: (id, ctx) => pr().restore(id, ctx),
    moveProjectTopic: (id, pid, ctx) => pr().moveTopic(id, pid, ctx), restoreProjectTopic: (id, ctx) => pr().restoreTopic(id, ctx),
    renameProjectTopic: (id, title, ctx) => SA.parseSettingsTopicConversationId(id) !== null ? sa().renameConversation(id, title) : h().patchTopic(id, { title }, ctx),
    searchProjectHistory: (id, q, ctx) => pr().searchHistory(id, q, ctx),
  });
  const globalSettingsExt = createGlobalSettingsToolsExtension(sa);
  const settingsAssistantExt = SA.createSettingsAssistantExtension(sa);
  const deviceToolsExt = createDeviceToolsExtension(sa);
  const customizationExt = config.customization ? createCustomizationToolsExtension({
    service: () => h().customizationService(), caller: (api) => h()._customizationCaller(api.conversationId),
    confirmValidate: (sid, api, caller, svc) => C.confirmCustomizationValidate(h(), sid, api, caller, svc),
  }) : undefined;
  const appearanceCustomizationExt = createAppearanceCustomizationToolsExtension({
    read: () => sa().readAppearanceCustomization(), propose: (c, cid) => sa().proposeAppearanceCustomization(c, cid),
  });
  const modelConfigurationExt = createModelConfigurationToolsExtension({
    service: lazyProxy(() => h().modelConfiguration), lookupMetadata: (inp) => sa().lookupModelMetadata(inp),
    calibrate: (u, t, cid) => sa().calibrateModels(u, t, cid), context: () => sa().configurationContext("models"),
  });
  const agentConfigurationExt = createAgentConfigurationToolsExtension({
    service: lazyProxy(() => h().agentConfiguration), context: (cid) => sa().configurationContext("workers", cid),
  });

  const filterCaps = (caps: readonly string[]) => caps.filter((c) =>
    (c !== "agent-browser" || computerController.settings.browserEnabled) && (c !== "agent-desktop" || computerController.settings.desktopEnabled));
  const skillExt = createSkillToolsExtension({
    get: () => h().skills, audience: (api) => h().skillAudience(cidOf(api)),
    runtimeContext: async (api, ctx, req) => {
      const host = h();
      const st = await host.harness.snapshot(KuloStateDoc, ctx);
      const mediaKinds = async (isW: boolean): Promise<P.MediaKind[]> => !req.media ? [] : [...new Set(
        (await host.capabilities.snapshot()).capabilities.filter((c) => c.enabled && (!isW || c.allowTaskGeneration !== false)).map((c) => c.kind))];
      const androidChat = () => req.android && em.listEnvs().some((e) =>
        P.hasAndroidNativeCapability(e) && e.android?.enabled !== false && (req.catalogOnly || (e.online && !e.android?.paused)));
      const mem = ss.getMemory();
      const memChat = mem.enabled && Boolean(mem.knowledgeGuidanceEnabled);
      const isOrch = isOrchestratorConversation(api.conversationId, st);
      if (isOrch || SA.isActiveSettingsConversation(cidOf(api), await host.harness.snapshot(SA.SettingsAssistantDoc, ctx))) {
        const target = isOrch && req.targetDevice
          ? await resolveHubOrchestratorSkillTarget(host, cidOf(api), api.taskId !== undefined ? Number(api.taskId) : undefined, ctx, Boolean(req.catalogOnly))
          : { capabilities: [] as string[] };
        return {
          ...compact({ platform: target.platform }), capabilities: filterCaps(target.capabilities), reactWorkspace: false,
          mediaKinds: await mediaKinds(false), androidAvailable: androidChat(),
          customizationEnabled: Boolean(config.customization), memoryKnowledgeEnabled: memChat,
        };
      }
      const scope = resolveTicketExecutionScope(st, api.conversationId);
      if (!scope || scope.ticket.status !== "running" || (scope.subagent && scope.subagent.state !== "running")) return undefined;
      if (scope.ticket.executionDomain === "android") return { capabilities: [], reactWorkspace: false, executionDomain: "android", androidAvailable: true };
      await hr().mediaDelivery.validateMediaSource(await mSrc(api));
      const dev = envDesc(scope.ticket.envId);
      const base = {
        ...(dev?.online ? { platform: dev.platform, capabilities: filterCaps(dev.capabilities) } : { capabilities: [] as string[] }),
        executionDomain: "computer" as const, mediaKinds: await mediaKinds(true),
        androidAvailable: Boolean(scope.ticket.androidDeviceIds?.length),
        memoryKnowledgeEnabled: Boolean(scope.ticket.projectId) && memChat && mem.accessMode !== "private-only",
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
  const voiceErr = (exp?: number) => new VoiceError(
    exp ? 409 : 404, exp ? "voice_speech_scope_changed" : "voice_topic_not_found",
    exp ? "语音所属会话已变更。" : "语音所属会话不可用。",
  );
  const voiceExt = createVoiceToolsExtension({
    service: () => h().voice, uploads: () => uploads, scope: mSrc,
    assertActive: (src) => hr().mediaDelivery.validateMediaSource(src),
    onOutwardAction: (src, lbl) => src.ticketId ? h()._recordTicketOutwardAction(src.ticketId, undefined, "voice", lbl) : undefined,
    publish: async (asset, src, callId) => {
      const host = h();
      await hr().mediaDelivery.validateMediaSource(src);
      if (src.ticketId) {
        await hr().mediaDelivery.stageWorkerArtifact(asset, src, `speech:${asset.id}`);
        return;
      }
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
        const notices = await tx.doc(MediaNoticesDoc);
        const key = `speech:${asset.id}`;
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
  const mediaExportExt = createMediaExportExtension({
    harness: () => h().harness, uploads: () => uploads, scope: mSrc,
    validateInput: (id, src) => hr().mediaDelivery.validateMediaInput(id, src),
    assertActive: (src) => hr().mediaDelivery.validateMediaSource(src),
  });
  const memoryServiceExt = createMemoryServiceExtension(() => h().memoryService);
  const memorySetupExt = createMemorySetupExtension(h);
  const extensionsExt = createExtensionsExtension(() => h().extensions);
  const extensionSetupExt = createExtensionSetupExtension(h);
  const historyExt = createHistoryToolsExtension(() => h().history);
  const healthWiring = createHubHealthExtensions({
    getAppleHealth: () => h().appleHealth, getHarness: () => h().harness, getRuntimeGates: () => gh()?._rt.runtimeGates,
    redact, queueChat: (tid, work) => hr().delivery.queueChat(tid, work), resolveWatchedTopic: (tid, ctx) => hr().topics.resolveWatchedTopic(tid, ctx),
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
      configureBackgroundModel: (i) => host.configureAssistantBackgroundModel(i),
    };
  });
  const toolSearchExt = createToolSearchExtension();
  const androidExt = createAndroidToolsExtension({
    hubId: () => {
      const id = hr().androidHubId;
      if (!id) throw new Error("手机执行入口尚未绑定主脑身份。");
      return id;
    },
    scope: async (api) => {
      const readActive = async () => {
        const ex = resolveTicketExecutionScope(await h().harness.snapshot(KuloStateDoc, BG), api.conversationId);
        return ex && ex.ticket.status === "running" && (!ex.subagent || ex.subagent.state === "running") ? ex : undefined;
      };
      const exec = await readActive();
      if (!exec) throw new Error("手机操作需要有效的运行中任务。");
      const tk = exec.ticket;
      const deviceIds = [...(tk.androidDeviceIds ?? (tk.executionDomain === "android" ? [tk.envId] : []))];
      if (!deviceIds.length) throw new Error("此任务未获准操作手机。");
      const assertActive = async () => {
        const cur = await readActive();
        if (!cur || cur.ticket.id !== tk.id || cur.ticket.runEpoch !== tk.runEpoch
          || deviceIds.some((id) => !cur.ticket.androidDeviceIds?.includes(id) && !(cur.ticket.executionDomain === "android" && cur.ticket.envId === id))) {
          throw new Error("手机操作的任务范围已失效。");
        }
      };
      return { ticketId: tk.id, conversationId: cidOf(api), runEpoch: tk.runEpoch, deviceIds, readOnly: exec.readOnly, assertActive };
    },
    execute: (envId, req, sig) => em.requestAndroid(envId, req, sig),
    resolveInput: (scope, action, args) => C.resolveAndroidInput(h(), scope, action, args),
    resolveAssets: (scope, result) => resolveAndroidToolAssets({
      uploads, snapshotState: () => h().harness.snapshot(KuloStateDoc, BG),
      stageWorkerArtifact: (asset, src, callId) => hr().mediaDelivery.stageWorkerArtifact(asset, src, callId),
    }, scope, result),
  });
  const settingsTierExt = createSettingsTierExtension();
  const computerMixedAndroidTierExt = createComputerMixedAndroidTierExtension();
  const readOnlyAndroidTierExt = createReadOnlyAndroidTierExtension();
  const contextCompaction = createContextCompactionController({
    getHarness: () => h().harness, getKernel: () => h()._getContextKernel(),
    isActive: () => Boolean(gh()?._rt.contextEnabled),
    getReserveTokens: () => ss.getCompactionConfig().reserveTokens, redact, isKnownSecret,
    onCompactionBaseline: async (cid, firstKept, ctx) => {
      const host = gh();
      if (!host) return;
      await host._rt.projection.pruneCompactedConversationTools(cid, firstKept, ctx);
      void memoryRuntime.onCompactionCommitted(cid, firstKept, BG).catch(() => {});
    },
  });
  const redactedCompaction = createRedactedCompactionController({
    getHarness: () => gh()?.harness, redact, getReserveTokens: () => ss.getCompactionConfig().reserveTokens,
    tryCustomCompaction: (safeInput, api, ctx) => contextCompaction.tryCompact(safeInput, api, ctx),
  });
  const redactionExt = createCredentialRedactionExtension(redact, {
    isKnownSecret, getRedactionRevision: () => cm.redactionRevision,
    redactedCompactionTask: redactedCompaction.task, summarizeRedacted: redactedCompaction.summarize,
    onCompactionDeclined: (cid, reason) => gh()?._rt.contextGuard.recordCompactionDeclined(cid, reason),
  });

  const customizationExtensions = customizationExt ? [customizationExt] : [];
  const orchestratorParts: OrchestratorExtensionParts = {
    redactionExt, toolOverflowExt, orchestratorExt, codingToolsExt, orchestratorGuardExt, computerUseExt,
    toolSearchExt, contentExt, projectExt, skillExt, orchestratorTailExt,
    healthOrchestratorExts: healthWiring.orchestratorExtensions, runHealthExt: runHealth.extension,
    mediaExt, voiceExt, memoryServiceExt, memorySetupExt, historyExt, assistantToolsExt,
    globalSettingsExt, customizationExtensions, contextCompactionExt: contextCompaction.extension,
  };
  const workerParts = {
    redactionExt, codingToolsExt, computerUseExt, toolSearchExt, workerExt, contentExt, skillExt,
    mediaExt, voiceExt, mediaExportExt, memoryLifecycleExt, androidExt, computerMixedAndroidTierExt,
    readOnlyAndroidTierExt, runHealthExt: runHealth.extension, contextCompactionExt: contextCompaction.extension,
  };
  const settingsParts = {
    extension: settingsAssistantExt, globalExtension: globalSettingsExt,
    orchestratorExtensions: [
      orchestratorExt, routerReadExt, orchestratorGuardExt, toolSearchExt, contentExt, projectExt,
      skillExt, orchestratorTailExt, memoryRuntime.builtinMemoryRecallExt, mediaExt, voiceExt,
      memoryServiceExt, historyExt, assistantToolsExt, contextCompaction.extension,
    ],
    settingsTierExtension: settingsTierExt, capabilityExtensions: [capabilitySetupExt, extensionSetupExt],
    memoryExtensions: [memorySetupExt], appearanceExtensions: [appearanceCustomizationExt],
    modelExtensions: [modelConfigurationExt], agentConfigurationExtensions: [agentConfigurationExt],
    deviceExtensions: [deviceToolsExt], securityExtensions: [redactionExt], customizationExtensions,
  };
  const allExtensions = [...new Set<Extension>([
    ...healthWiring.registryExtensions, memoryRuntime.memoryFlushExt, memoryRuntime.builtinMemoryRecallExt,
    schedulerExt, routerReadExt, settingsAssistantExt, settingsTierExt, capabilitySetupExt, extensionSetupExt,
    appearanceCustomizationExt, modelConfigurationExt, agentConfigurationExt, deviceToolsExt, extensionsExt,
    ...Object.values(workerParts), ...Object.values(orchestratorParts).flat(),
  ])];
  return {
    deviceJoinStaging, connections, hostActions, computerController, memoryRuntime, runHealth, healthWiring,
    contextCompaction, workerTicketTask, failureRecoveryTask, redactionExt, extensionsExt, memoryServiceExt,
    orchestratorParts, workerParts, settingsParts, allExtensions,
  };
}

export function buildHarnessEnvResolver(params: {
  envManager: EnvManager; mainWorkspaceDir: string; settingsStore: LiveSettingsStore; getProjects: () => KuloProjects;
}): NonNullable<HarnessOptions["env"]> {
  const { envManager: em, mainWorkspaceDir, settingsStore: ss, getProjects } = params;
  return async (target, ctx) => {
    const [sa, state] = await Promise.all([target.read.snapshot(SA.SettingsAssistantDoc, ctx), target.read.snapshot(KuloStateDoc, ctx)]);
    const activeSettings = SA.isActiveSettingsConversation(target.conversationId, sa);
    if (isOrchestratorConversation(target.conversationId, state) || activeSettings) {
      const topic = activeSettings ? undefined : state?.topics?.[state.conversationToTopic?.[String(target.conversationId)] ?? ""];
      if (topic?.deletedAt) throw new ProjectError(404, "topic_deleted", "会话已删除。");
      if (topic?.projectId) {
        const project = await getProjects().get(topic.projectId, ctx);
        return lazyProjectEnvironment(`kulo-project:${project.id}`, project.workspaceDir, async () => {
          const auth = await getProjects().ensureAuthorized(project.id, ctx);
          const envInfo = em.getEnvDescriptor(auth.deviceId);
          const impl = auth.platform === "win32" ? path.win32 : path.posix;
          const baseScratch = auth.scratchRoot ?? impl.join(envInfo?.rootDir ?? impl.dirname(auth.workspaceDir), "scratch");
          const scratchDir = impl.join(baseScratch, `reader-${Number(target.conversationId)}`);
          return em.createWorkerExecutionEnv(auth.deviceId, auth.workspaceDir, {
            scratchDir, projectId: auth.id, grantRevision: auth.grantRevision, readOnly: activeSettings, executionKey: `orchestrator-topic:${topic.id}`,
          });
        });
      }
      const sel = selectOrchestratorDefaultEnv({
        listEnvs: () => em.listEnvs(), localEnvId: em.localEnvId, isLocalEnv: (id) => em.isLocalEnv(id),
        getEnvDescriptor: (id) => em.getEnvDescriptor(id), pickDefaultEnvId: () => em.pickDefaultEnvId(),
        targetCwd: target.cwd, mainWorkspaceDir, topicTargetDeviceId: topic?.targetDeviceId, activeSettings, hubTrustMode: ss.getExecutionTrustMode(),
      });
      if (!sel) return undefined;
      const execOpts = { ...(activeSettings ? { sandboxed: true, readOnly: true } : {}), offline: false };
      if (sel.activeEnvId) return em.createExecutionEnv(sel.activeEnvId, sel.cwd, execOpts);
      return lazyProjectEnvironment(`kulo-env:${sel.candidateEnv.id}`, sel.cwd, async () => {
        const lazy = sel.resolveLazy(ss.getExecutionTrustMode());
        return em.createExecutionEnv(lazy.envId, lazy.cwd, execOpts);
      });
    }
    const scope = resolveTicketExecutionScope(state, target.conversationId);
    const tk = scope?.ticket;
    if (!tk || tk.status !== "running" || tk.executionDomain === "android") return undefined;
    const stagedCwd = getActiveStagedCwd(tk);
    if (!tk.externalExecution && tk.workspaceStaging?.mode === "staged" && !stagedCwd) {
      throw new Error(`Isolated staged workspace for ticket '${tk.id}' is not prepared yet.`);
    }
    const frozen = state?.ticketExecutionModes?.[tk.id];
    return em.createWorkerExecutionEnv(tk.envId, stagedCwd ?? (target.cwd ?? tk.workspaceDir), {
      scratchDir: tk.scratchDir, projectId: tk.projectId, grantRevision: tk.grantRevision,
      readOnly: scope?.readOnly, executionKey: tk.id,
      ...(frozen?.runEpoch === tk.runEpoch ? { executionMode: frozen.mode } : {}),
      ...(stagedCwd && !tk.externalExecution ? { stagedTaskId: tk.id } : {}),
    });
  };
}
