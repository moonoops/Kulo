import { createHash } from "node:crypto";
import fs from "node:fs";
import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, Extension, Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { evaluateTicketAgentBlock } from "../agent-routing.js";
import { AssistantDoc, ensureAssistantState, muteAssistantAppInDoc, selectActiveAssistantItems } from "../assistant-state.js";
import type { createHubAppleHealthWiring } from "../assistant-wiring.js";
import type { SyncedProviderImageSource } from "../capabilities.js";
import type { KuloHubConfig } from "../config.js";
import type { KuloConnections } from "../connections.js";
import { ContextCompactionDoc, validateBillionKernel, type BillionKernelRuntime } from "../context-compaction.js";
import { createDesktopCustomizationService } from "../customization-host.js";
import type { KuloCustomizationService } from "../customization.js";
import type { DeliveryIntent } from "../delivery-receipts.js";
import type { ExtensionPackageExecutor } from "../extensions.js";
import type { MessageSubmissionOptions } from "../hub-chat-pipeline.js";
import { composeOrchestratorExtensions, composeWorkerExtensions } from "../hub-extension-wiring.js";
import type { LiveSettingsStore } from "../hub-kernel-ports.js";
import type { WatchedTopicCache } from "../hub-topic-manager.js";
import type { KuloIdentityFiles } from "../identity-files.js";
import { imageSetupIdentifier } from "../image-configuration.js";
import { KULO_GATEWAY_PROVIDER_ID, probeOpenAICompatibleGateway } from "../models.js";
import { ProjectError } from "../projects.js";
import { serializeProviderCatalogItem, type KuloProviderManager } from "../providers.js";
import type { BootGateStartResult } from "../restart-gate.js";
import { ORCHESTRATOR_MAX_TURNS, SUBAGENT_MAX_TURNS, WORKER_MAX_TURNS } from "../run-health-policy.js";
import type { ExternalTicketTelemetry } from "../scheduler-external-settle.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "../settings-assistant.js";
import * as Settings from "../settings.js";
import type { HubStateOwner } from "../state-owner.js";
import * as S from "../state.js";
import { appendTicketOutwardAction, isSilentRecoveryFailure } from "../task-recovery.js";
import { cloneDurable } from "../ticket-card-view.js";
import { androidTargetsOf, areTicketDevicesOnline } from "../ticket-dispatch.js";
import { resolveWorkerEffectiveModel } from "../ticket-model-arbiter.js";
import * as TS from "../tool-surface.js";
import type { ApplyStagedChangesParams, CloseTicketParams, DispatchTicketParams, SteerTicketParams } from "../tools-router.js";
import type { KuloUploadStore } from "../uploads.js";
import * as VC from "../voice-call-summary.js";
import type { KuloVoiceCallsOptions, VoiceCallSummaryInput } from "../voice-calls.js";
import { VoiceError, type SyncedVoiceModelCandidate, type VoiceAsrEngine } from "../voice-service.js";
import { closeHubRuntime } from "./hub-bootstrap.js";
import { confirmMemoryServiceOperation, submitUiAction, waitBrieflyForMemoryJob } from "./hub-confirmations.js";
import { isLoopbackEndpointUrl, normalizeModelConfig, resolveAgentModelAndThinking, type HubEventListener, type HubExtensionsBundle } from "./hub-extensions.js";
import { createHubServices, type ClusterDirtyKind, type HubServiceRegistry, type HubServices } from "./hub-kernel.js";
import { wireHubServices, type HubInternals } from "./hub-wiring.js";
import { compact } from "./validation.js";

const BG = BACKGROUND_CONTEXT;
const CLOSED_CUSTOM_MSG = "Kulo 正在退出，暂时无法修改程序。";

type WorkerToolOpts = {
  executionDomain: "computer" | "android" | undefined;
  androidTargetIds: readonly string[];
  allowSubagents: boolean;
  isSubagent?: boolean;
  readOnly?: boolean;
  hasProject?: boolean;
};

export interface HubRuntimeInit {
  releaseProxy: () => Promise<void>; stateOwner: HubStateOwner; config: KuloHubConfig;
  envManager: EnvManager; harness: Harness; rootConversation: Conversation;
  identityFiles: KuloIdentityFiles; uploads: KuloUploadStore; providerId: string; models: Models;
  providerManager: KuloProviderManager | null; defaultIdentityDir: string; mainWorkspaceDir: string;
  settingsStore: LiveSettingsStore; connectionManager: KuloConnections; credentialStore: CredentialStore;
  ext: HubExtensionsBundle; extensionPackages?: ExtensionPackageExecutor;
  voiceAsr?: VoiceAsrEngine; voiceOpenLive?: KuloVoiceCallsOptions["openLive"];
  watchdogCheckIntervalMs: number; watchdogStallMsOverride?: number;
  bootGate: BootGateStartResult; bootWasFailover: boolean; kuloScrubDigest?: string; hasCustomStorage?: boolean;
}

export interface HubRuntime extends HubServiceRegistry {}

export class HubRuntime {
  readonly appleHealth!: ReturnType<typeof createHubAppleHealthWiring>;
  readonly _rt!: HubInternals;
  #services?: HubServices;

  protected constructor(p: HubRuntimeInit) {
    Object.assign(this, wireHubServices(this, p));
  }

  get rootConversation() { return this._rt.activeRootConversation; }
  get localInstance(): Pick<HubStateOwner, "publish" | "proveLocalIdentity"> { return this._rt.stateOwner; }
  get bootGate(): Readonly<BootGateStartResult & { bootWasFailover: boolean }> {
    return { ...this._rt.bootGate, bootWasFailover: this._rt.bootWasFailover };
  }
  get isHandoverBarrierActive() { return this._rt.handoverBarrierActive; }
  get defaultIdentityDir() { return this._rt.defaultIdentityDir; }
  get services(): HubServices {
    return (this.#services ??= createHubServices(this, {
      settings: this._rt.settingsStore, runtimeGates: this._rt.runtimeGates, turnContext: this._rt.turnContext,
      inlineWaiters: this._rt.inlineWaiters, notifyClusterDirty: (k) => this._notifyClusterDirty(k),
    }));
  }
  protected get _liveSettings() { return this._rt.settingsStore.get(); }
  #emit(fn: (l: HubEventListener) => void) { for (const l of this._rt.listeners) fn(l); }
  #redact(t: string) { return this.connectionManager.redact(t); }

  // --- Core Public Methods ---
  getSettingsView() { return Settings.toPublicSettingsView(this._liveSettings, this._rt.defaultIdentityDir); }
  async mediaSource(cid: number) { return this._rt.mediaDelivery.mediaSource(cid); }
  async skillAudience(cid: number): Promise<P.SkillAudience> {
    if (isActiveSettingsConversation(cid, await this.harness.snapshot(SettingsAssistantDoc, BG))) return "settings";
    return (await this.mediaSource(cid)).ticketId ? "worker" : "chat";
  }
  async patchTopic(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; targetDeviceId?: string | null }, c = BG) {
    return this._rt.topics.patchTopic(id, patch, c);
  }
  async sendUserMessage(content: string, opts: MessageSubmissionOptions = {}, c = BG) {
    if ((!this._rt.acceptingNewWork && !opts.voiceDelegation) || this._rt.closed) {
      throw new ProjectError(503, "hub_closing", "中枢正在退出，请稍后重试。");
    }
    return this._rt.chat.sendUserMessage(content, opts, c);
  }
  async dispatchTicket(p: DispatchTicketParams, c = BG) { return this._rt.ticketDispatch.dispatchTicket(p, c); }
  async dispatchTicketForModel(p: DispatchTicketParams, c = BG) { return this._rt.ticketDispatch.dispatchTicketForModel(p, c); }
  async steerTicket(p: SteerTicketParams, c = BG, i?: DeliveryIntent) { return this._rt.ticketControl.steerTicket(p, c, i); }
  async stopTicket(
    id: string, reason: string | undefined, c = BG,
    cmdOrOrigin?: string | { conversationId: number; toolTaskId: number },
    origin?: { conversationId: number; toolTaskId: number }, i?: DeliveryIntent,
  ) { return this._rt.ticketControl.stopTicket(id, reason, c, cmdOrOrigin, origin, i); }
  async closeTicket(p: CloseTicketParams, c = BG, i?: DeliveryIntent) { return this._rt.ticketControl.closeTicket(p, c, i); }
  async inspectWorker(id: string, c = BG) { return this._rt.ticketInspection.inspectWorker(id, c); }
  async respondExternalAgentPermission(tid: string, pid: string, cid: string, ep: number, c = BG) {
    return this._rt.externalRuntime.respondPermission(tid, pid, cid, ep, c);
  }
  async inspectStagedDiff(tid: string, fp?: string, c = BG) { return this._rt.stagedApply.inspectStagedDiff(tid, fp, c); }
  async applyStagedChanges(p: ApplyStagedChangesParams, c = BG) { return this._rt.stagedApply.applyStagedChanges(p, c); }
  async resolveComputerHandoff(tid: string, act: "done" | "cancel" | "expired", man?: string, c = BG) {
    return this._rt.computer.resolveComputerHandoff(tid, act, man, c);
  }
  async getBoardSnapshot(c = BG) {
    c.abortSignal?.throwIfAborted();
    if (this._rt.closed) throw new Error("Hub is closed");
    this._refreshTicketState();
    return { ...this._rt.ticketBoard.snapshot(), envs: this.envManager.listEnvs() };
  }
  async readIdentityFiles(file?: P.IdentityFile): Promise<P.IdentityList | P.IdentityRead> {
    if (file === "identity-agreement.md") return this.personality.readIdentity();
    return file ? this.identityFiles.read(file) : this.identityFiles.list();
  }
  proposeIdentity(content: string, summary: string) { return this.personality.proposeIdentity(content, summary); }
  updateRelationship(req: P.RelationshipWriteRequest) { return this.personality.saveRelationship(req); }
  async setAgentExpression(face: P.AgentFace | "auto", cue: string | undefined, c = BG): Promise<P.AgentExpressionState | null> {
    const now = Date.now();
    const expr: P.AgentExpressionState | null = face === "auto" ? null : {
      face, ...compact({ cue: cue?.trim() ? cue.trim().slice(0, 24) : undefined }),
      updatedAt: now, expiresAt: now + (face === "thinking" || face === "working" ? 60_000 : 20_000),
    };
    const next = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(Settings.KuloSettingsDoc);
      doc.expression = expr;
      return cloneDurable(doc) as Settings.KuloDurableSettings;
    }, c);
    this._rt.settingsStore.setExpression(next.expression);
    this.#emit((l) => l.onExpression?.(expr));
    return expr;
  }
  async getCapabilitiesSnapshot(clientId?: string): Promise<P.CapabilitiesWorkspaceSnapshot> {
    const [caps, skills, jobs, inputs, search, extensions, imageSetup] = await Promise.all([
      this.capabilities.snapshot(), this.skills.snapshot(), this.mediaJobs.list(), this.capabilities.listInputs(clientId),
      this.search.snapshot(), this.extensions.snapshot(clientId), this.imageConfiguration.workspace(clientId),
    ]);
    return { ...caps, skills: skills.skills, skillRevision: skills.revision, jobs, inputs, search, extensions, imageSetup };
  }
  async listProviders(): Promise<P.ProviderCatalogItem[]> {
    const r = this._rt;
    if (r.providerManager) return r.providerManager.listCatalog();
    const custom = new Map((this._liveSettings.model.customProviders ?? []).map((c) => [c.id, c]));
    return r.models.getProviders().map((p) => {
      const c = custom.get(p.id);
      return serializeProviderCatalogItem(p, r.models, { builtin: !c, ...compact({ api: c?.api }), authenticated: true });
    });
  }
  async customizationService(): Promise<KuloCustomizationService> {
    const r = this._rt;
    if (r.closed) throw new Error(CLOSED_CUSTOM_MSG);
    const pending = (r.customizationService ??= createDesktopCustomizationService(this.config, (t) => this.#redact(t)));
    let svc: KuloCustomizationService;
    try { svc = await pending; } catch (err) {
      if (r.customizationService === pending) r.customizationService = undefined;
      throw err;
    }
    if (r.closed) {
      await svc.close();
      throw new Error(CLOSED_CUSTOM_MSG);
    }
    r.customizationInstance = svc;
    return svc;
  }
  submitUiAction(inp: P.UiActionInput, _opts?: { approverPrincipalId?: string }) { return submitUiAction(this, inp); }
  async executeMemoryServiceJob(inp: { jobId: string; clientId: string }) {
    await this.memoryService.decide(inp.jobId, inp.clientId, "confirm");
    await waitBrieflyForMemoryJob(this.harness, inp.jobId, 4_000);
    return this.memoryService.snapshot(inp.clientId);
  }
  confirmMemoryServiceOperation(inp: { conversationId: number; callId: string; job: P.MemoryServiceJob }) {
    return confirmMemoryServiceOperation(this, inp);
  }
  async transcribeVoiceAsset(assetId: string, opts: { topicId?: string; principalId: string }, c = BG): Promise<P.ChatAttachment> {
    const cache = await this._voiceTopic(opts.topicId || "root", true);
    const loaded = this.uploads.getUpload(assetId);
    if (!loaded || loaded.record.kind !== "audio") throw new VoiceError(404, "voice_asset_not_found", "语音资源不存在。");
    if (!this.uploads.canReadUpload(assetId, opts.principalId, (s) => s === `conversation:${Number(cache.conversation.id)}`)) {
      throw new VoiceError(403, "voice_asset_forbidden", "无权读取这段语音。");
    }
    if (loaded.record.transcript?.text && loaded.record.transcript.status !== "failed") return this.uploads.toChatAttachment(loaded.record);
    if (!(await this.voice.snapshot()).asr.enabled) throw new VoiceError(409, "voice_asr_disabled", "请先开启语音转文本。");
    const existing = this._rt.voiceTranscriptions.get(assetId);
    if (existing) return existing;
    const job = (async () => {
      c.abortSignal?.throwIfAborted();
      const text = (await this.connectionManager.processText(await this.voice.transcribe(loaded.filePath, c.abortSignal))).text;
      const att = this.uploads.saveTranscript(assetId, { text, status: "ready" });
      this._rt.topics.refreshAll();
      return att;
    })();
    this._rt.voiceTranscriptions.set(assetId, job);
    try { return await job; } finally { this._rt.voiceTranscriptions.delete(assetId); }
  }

  // --- Assistant Configuration ---
  async getAssistantWorkspace(c = BG): Promise<P.AssistantWorkspaceSnapshot> {
    const [snap, backgroundModel, digestCount24h, spark, homeAssistant, lark] = await Promise.all([
      this.harness.snapshot(AssistantDoc, c), this.ambientModel.status(),
      this.assistantLedger.countDigestsSince(Date.now() - 24 * 3_600_000),
      this.sparkMail.status().catch(() => ({ enabled: false, available: false })),
      this.homeAssistant.status().catch(() => ({ enabled: false, connected: false, hasToken: false })),
      this.larkConnector.status().catch(() => ({ enabled: false, cliAvailable: false, profiles: [], selectedProfiles: [] })),
    ]);
    return {
      revision: snap?.revision ?? 1, enabled: Boolean(snap?.enabled), sources: this.envManager.getConnectorStatuses(),
      mutedApps: snap?.mutedApps ? [...snap.mutedApps] : [], backgroundModel, advice: this.ambientModel.advise(),
      digestCount24h, spark, homeAssistant, lark,
    };
  }
  async #withAssistantRefresh<T>(c: Context, work: () => Promise<T>): Promise<T> {
    const res = await work();
    await this._refreshAssistantActiveFlag(c);
    return res;
  }
  configureAssistantSpark(inp: { enabled: boolean }, c = BG) {
    return this.#withAssistantRefresh(c, async () => {
      await this.harness.commit(async (tx) => {
        const doc = await tx.doc(AssistantDoc);
        ensureAssistantState(doc);
        doc.spark = { enabled: Boolean(inp.enabled) };
        doc.revision += 1;
      }, c);
      this.sparkMail.invalidateCache();
      return this.sparkMail.status({ force: true });
    });
  }
  configureAssistantHomeAssistant(
    inp: Parameters<HubRuntime["homeAssistant"]["configure"]>[0], c = BG,
  ) { return this.#withAssistantRefresh(c, () => this.homeAssistant.configure(inp)); }
  configureAssistantLark(inp: { enabled?: boolean; selectedProfiles?: string[] }, c = BG) {
    return this.#withAssistantRefresh(c, () => this.larkConnector.configure(inp));
  }
  configureAssistantNotifications(inp: { enabled?: boolean; muteApp?: string; unmuteApp?: string }, c = BG) {
    return this.#withAssistantRefresh(c, async () => {
      const next = await this.harness.commit(async (tx) => {
        const doc = await tx.doc(AssistantDoc);
        ensureAssistantState(doc);
        if (typeof inp.enabled === "boolean") doc.enabled = inp.enabled;
        const mute = inp.muteApp?.trim();
        if (mute && mute.length <= 255) muteAssistantAppInDoc(doc, mute, Date.now());
        const unmute = inp.unmuteApp?.trim();
        if (unmute) doc.mutedApps = doc.mutedApps.filter((a) => a !== unmute);
        doc.revision += 1;
        return { enabled: doc.enabled, mutedApps: [...doc.mutedApps], rev: doc.assistantRevision, items: cloneDurable(doc.items) };
      }, c);
      this.envManager.setConnectorConfig({ driverId: "macos-notifications", enabled: next.enabled, mutedApps: next.mutedApps });
      this._emitAssistantItems(next.rev, next.items);
      return this.getAssistantWorkspace(c);
    });
  }
  async configureAssistantBackgroundModel(
    inp: { mode: "auto" | "local-managed" | "kulo-provider"; engine?: P.AmbientLocalEngine; modelId?: string; providerId?: string; confirmed?: boolean },
    c = BG,
  ): Promise<{ requiresConfirmation?: boolean; proposal?: Record<string, unknown>; snapshot: P.AssistantWorkspaceSnapshot }> {
    if (inp.mode === "local-managed") {
      const adv = this.ambientModel.advise();
      const engine = inp.engine ?? adv.recommendedEngine ?? "omlx";
      const modelId = inp.modelId?.trim() || adv.recommendedModelId || "mlx-community/Qwen3-4B-Instruct-2507-4bit";
      if (!inp.confirmed) {
        return {
          requiresConfirmation: true,
          proposal: { host: adv.hostName, engine, modelId, estimatedRamGb: adv.estimatedRamGb, reason: adv.reason },
          snapshot: await this.getAssistantWorkspace(c),
        };
      }
      await this.ambientModel.deployLocalManaged({ engine, modelId });
    } else {
      await this.ambientModel.configureAutoOrProvider({ mode: inp.mode, providerId: inp.providerId, modelId: inp.modelId });
    }
    return { snapshot: await this.getAssistantWorkspace(c) };
  }

  // --- Internal Runtime Engine ---
  async _customizationCaller(conversationId: unknown) {
    const id = Number(conversationId);
    if (!Number.isSafeInteger(id) || id < 0) throw new Error("无法确认当前定制请求的会话。");
    const st = await this.harness.snapshot(S.KuloStateDoc, BG);
    const topic = st?.topics?.[st.conversationToTopic?.[String(id)] ?? ""];
    const main = S.isOrchestratorConversation(id, st) && (!topic || (!topic.deletedAt && !topic.archived));
    const sa = main ? undefined : await this.harness.snapshot(SettingsAssistantDoc, BG);
    const activeSa = sa?.conversationId === id && !sa.deletedConversationIds?.includes(id);
    return { id: `conversation:${id}`, canModify: Boolean(this.config.customization && (main || activeSa)) };
  }
  _isTicketRunnable(tk: Readonly<P.TicketRecord>) {
    return !this._rt.recovering && !this._rt.closed && areTicketDevicesOnline(tk, (id) => this.envManager.getEnvDescriptor(id));
  }
  _ticketAgentBlock(tk: Readonly<P.TicketRecord>) {
    return evaluateTicketAgentBlock(tk, this._liveSettings.roles, this._liveSettings.externalClients, this._liveSettings.presentation.language);
  }
  _onTicketWaiting(id: string, reason: string) {
    const r = this._rt;
    const log = (tag: string, fb: string) => (e: unknown) => console.error(tag, this.#redact(e instanceof Error ? e.message : fb));
    if (reason !== "user" && reason !== "coordinator") r.inlineWaiters.notify(id);
    if (reason === "env") void r.ticketReconciler.queueEnvReconcile();
    if (reason === "connection") void r.ticketReconciler.relayConnectionRequest(id).catch(log("[KuloConnectionRequest]", "连接申请转交失败"));
    if (reason === "coordinator") void r.hostActions.relayRequest(id).catch(log("[KuloHostActionRequest]", "本机操作审批转交失败"));
  }
  _onTicketRunning(tid: string, cid: number, ep: number) {
    void this._rt.watchdog.trackRunning(tid, cid, ep).catch((e) => {
      if (!this._rt.closed) console.error("[KuloWorkerTracking]", this.#redact(e instanceof Error ? e.message : String(e)));
    });
  }
  async _onTicketSettled(tid: string) {
    const r = this._rt;
    r.externalTelemetry.clear(tid);
    r.watchdog.untrack(tid);
    await r.ext.runHealth.onTicketSettled(tid);
    await r.ticketControl.settleStaleTicketConfirmations(tid);
    void this.memoryRuntime.onTicketSettled(tid).catch(() => {});
  }
  _onExternalTelemetry(telemetry: ExternalTicketTelemetry) {
    if (this._rt.closed) return;
    const upd = this._rt.externalTelemetry.update(telemetry, (t) => this.#redact(t));
    if (upd.changed && upd.current) this.#emit((l) => l.onTicketTelemetry?.(upd.current!));
  }
  _onEnvsChanged(envs: P.EnvNodeDescriptor[]) {
    for (const env of envs) if (!env.online) void this._rt.computer.closeOrchestratorBrowserSessionsForEnv(env.id, false);
    this.#emit((l) => l.onEnvs?.(envs));
    S.notifySlotWaiters();
    void this._rt.ticketReconciler.queueEnvReconcile();
  }
  _notifyClusterDirty(kind: ClusterDirtyKind) { try { this._rt.onClusterDirty?.(kind); } catch { /* ignore */ } }
  async _onBuiltinMemoryModeChanged(st: P.BuiltinMemoryStateView) {
    if (this._rt.closed) return;
    await this._reconfigureAllConversations(BG);
    this.#emit((l) => l.onBuiltinMemory?.(st));
  }
  async _recordTicketOutwardAction(tid: string, runEpoch: number | undefined, kind: P.TicketOutwardAction["kind"], label: string, c = BG) {
    await this.harness.commit(async (tx) => {
      const live = (await tx.doc(S.KuloStateDoc)).tickets[tid];
      if (!live || live.status === "closed" || live.status === "stopped") return;
      const ep = runEpoch ?? live.runEpoch;
      if (live.runEpoch === ep) appendTicketOutwardAction(live, { runEpoch: ep, kind, label, at: Date.now() });
    }, withoutAbortSignal(c));
  }
  async _getContextKernel(): Promise<BillionKernelRuntime | null> {
    const r = this._rt;
    if (!r.contextPackage) {
      r.contextPackageLoad ??= this.extensions.loadPackage();
      try { r.contextPackage = await r.contextPackageLoad; } finally { r.contextPackageLoad = null; }
    }
    return r.contextPackage ? { version: r.contextPackage.info.version, kernel: validateBillionKernel(r.contextPackage.kernel) } : null;
  }
  async _mainConversationIds(includeDeleted = false): Promise<ConversationId[]> {
    const st = await this.harness.snapshot(S.KuloStateDoc, BG);
    return [...new Set([
      Number(this.rootConversation.id),
      ...Object.values(st?.topics ?? {}).filter((t) => includeDeleted || t.deletedAt === undefined).map((t) => t.conversationId),
    ])] as ConversationId[];
  }
  _alignContextCompaction(cid: ConversationId, c: Context): Promise<void> {
    const r = this._rt;
    if (!r.contextEnabled) return Promise.resolve();
    const upd: Promise<void> = (async () => {
      const cur = await this.harness.snapshot(ContextCompactionDoc, cid, c);
      if (!r.contextEnabled || cur?.enabled) return;
      await r.ext.contextCompaction.setEnabled(cid, true, c);
      if (!r.contextEnabled) await r.ext.contextCompaction.setEnabled(cid, false, c);
    })().finally(() => r.contextPreferenceUpdates.delete(upd));
    r.contextPreferenceUpdates.add(upd);
    return upd;
  }
  async _enableContextExtension() {
    try {
      if (!await this._getContextKernel()) throw new Error("请先安装 Billion Context 上下文压缩。");
      this._rt.contextEnabled = true;
      for (const id of await this._mainConversationIds()) await this._rt.ext.contextCompaction.setEnabled(id, true);
    } catch (err) {
      await this._stopContextExtension();
      throw err;
    }
  }
  async _stopContextExtension() {
    const r = this._rt;
    r.contextEnabled = false;
    await Promise.allSettled(r.contextPreferenceUpdates);
    for (const id of await this._mainConversationIds(true)) await r.ext.contextCompaction.setEnabled(id, false);
    const loaded = r.contextPackage;
    r.contextPackage = null;
    if (loaded) await loaded.close();
  }
  _isLoopbackPaused(boundNodeId?: string) {
    const ctx = this._rt.clusterHostContext;
    if (!ctx || ctx.localNodeId === "local") return false;
    const owner = boundNodeId ?? ctx.legacyLocalNodeId;
    return Boolean(owner && owner !== ctx.localNodeId);
  }
  _effectiveMemoryConfig(mem: Settings.KuloDurableSettings["memory"]): Settings.KuloDurableSettings["memory"] {
    if (mem.enabled && isLoopbackEndpointUrl(mem.endpoint) && this._isLoopbackPaused((mem as { boundNodeId?: string }).boundNodeId)) {
      return { ...mem, enabled: false };
    }
    return mem;
  }
  _resolveOrchestratorAgent() {
    const m = this._liveSettings.model;
    return resolveAgentModelAndThinking(this._rt.models, this._rt.providerId, m.defaultProvider, m.defaultModel, m.thinkingLevel, m);
  }
  _surfaceRuntimeState(audience: TS.ToolSurfaceAudience, extra: Partial<Omit<TS.ToolSurfaceRuntimeState, "audience">> = {}): TS.ToolSurfaceRuntimeState {
    const r = this._rt;
    const mem = this._effectiveMemoryConfig(this._liveSettings.memory);
    const bm = this.memoryRuntime.builtinMemory;
    return {
      audience, memoryEnabled: mem.enabled, sharedMemoryEnabled: mem.enabled && mem.accessMode !== "private-only",
      builtinMemoryEnabled: bm.isEffectiveActive(), builtinSharedMemoryEnabled: bm.isSharedEffectiveActive(),
      ttsEnabled: r.ttsEnabled, webSearchAvailable: r.webSearchAvailable, customizationEnabled: Boolean(this.config.customization),
      deviceInviteAvailable: r.deviceController?.view()?.role === "hub",
      computerUseBrowserEnabled: r.computer.settings.browserEnabled, computerUseDesktopEnabled: r.computer.settings.desktopEnabled,
      executionTrustMode: r.settingsStore.getExecutionTrustMode(), hasStagedDeviceJoin: Boolean(this.deviceJoinStaging.hasActive),
      assistantActive: r.assistantActive, ...extra,
    };
  }
  _resolveExtensionsTools(exts: readonly Extension[], st: TS.ToolSurfaceRuntimeState) {
    TS.assertUniqueExtensionTools(exts);
    return TS.resolveSurfaceTools(exts.flatMap((e) => e.tools ?? []), st);
  }
  _orchestratorExtensions(isRoot: boolean) { return composeOrchestratorExtensions(this._rt.ext.orchestratorParts, { isRoot }); }
  _orchestratorTools(isRoot: boolean) {
    return this._resolveExtensionsTools(this._orchestratorExtensions(isRoot), this._surfaceRuntimeState("chat", { isRootTopic: isRoot }));
  }
  _workerTools(o: WorkerToolOpts) {
    const extensions = composeWorkerExtensions(this._rt.ext.workerParts, {
      executionDomain: o.executionDomain, androidTargetIds: o.androidTargetIds, readOnly: Boolean(o.readOnly),
    });
    const audience: TS.ToolSurfaceAudience = o.executionDomain === "android"
      ? (o.isSubagent ? "android-subagent" : "android-worker") : (o.isSubagent ? "computer-subagent" : "computer-worker");
    const androidTargets = o.androidTargetIds.map((id) => this.envManager.getEnvDescriptor(id)).filter((d): d is P.EnvNodeDescriptor => Boolean(d));
    const tools = this._resolveExtensionsTools(extensions, this._surfaceRuntimeState(audience, {
      allowSubagents: o.allowSubagents, readOnly: o.readOnly, androidTargets,
      ...(o.hasProject ? {} : { sharedMemoryEnabled: false, builtinSharedMemoryEnabled: false }),
    }));
    return { extensions, tools };
  }
  async _reconfigureAllConversations(c: Context) {
    await this._reconfigureOrchestratorConversations(c);
    await this.settingsAssistant.reconfigureActiveConversation(c);
    await this._reconfigureWorkerConversations(c);
  }
  async _reconfigureOrchestratorConversations(c: Context) {
    const r = this._rt;
    const agent = this._resolveOrchestratorAgent();
    const configureOne = async (cache: WatchedTopicCache) => {
      const st = await this.harness.snapshot(S.KuloStateDoc, c);
      const topic = st?.topics?.[cache.topicId];
      if (!topic || topic.deletedAt || topic.conversationId !== Number(cache.conversation.id)) return;
      const isRoot = S.isActiveRootConversation(Number(cache.conversation.id), st);
      const cwd = topic.projectId ? (await this.projects.get(topic.projectId, c)).workspaceDir : r.mainWorkspaceDir;
      await cache.conversation.configure({
        ...agent, extensions: this._orchestratorExtensions(isRoot), tools: this._orchestratorTools(isRoot), cwd, maxTurns: ORCHESTRATOR_MAX_TURNS,
      }, c);
    };
    for (const cache of r.topics.listWatchedCaches()) {
      if (cache.topicId === "root") {
        await r.delivery.queueChat("root", async () => {
          const liveRoot = r.topics.getCache("root");
          if (liveRoot) await configureOne(liveRoot);
        });
      } else await configureOne(cache);
    }
  }
  async _syncSingleWorkerConversation(tk: Readonly<P.TicketRecord>, c: Context) {
    if (tk.externalExecution) return;
    const conv = await this.harness.conversation(tk.workerConversationId as ConversationId, c);
    if (!conv) return;
    const preset = this._liveSettings.roles[tk.role];
    const m = this._liveSettings.model;
    const eff = resolveWorkerEffectiveModel({
      ticket: tk, rolePreset: preset,
      defaultModel: { provider: m.defaultProvider, modelId: m.defaultModel, thinkingLevel: m.thinkingLevel },
    });
    await this.#cfgWorker(conv, tk, {
      prov: eff.provider, mid: eff.modelId, th: eff.thinkingLevel, explicitTh: eff.explicitThinking,
      allowSubagents: Boolean(preset?.allowSubagents), isSubagent: false, readOnly: Boolean(tk.readOnly), maxTurns: WORKER_MAX_TURNS,
    }, c);
  }
  async _syncSingleSubagentConversation(conv: Conversation, tk: Readonly<P.TicketRecord>, sub: Readonly<P.SubagentRecord>, c: Context) {
    if (tk.externalExecution) return;
    const { preset } = P.resolveRolePresetFromPool(this._liveSettings.roles, sub.role, "scout");
    const m = this._liveSettings.model;
    const th: P.ThinkingEffort = preset?.thinkingLevel && preset.thinkingLevel !== "auto" ? preset.thinkingLevel : m.thinkingLevel;
    await this.#cfgWorker(conv, tk, {
      prov: preset?.provider?.trim() || m.defaultProvider, mid: preset?.modelId?.trim() || m.defaultModel, th,
      explicitTh: preset?.thinkingLevel !== "auto", allowSubagents: false, isSubagent: true,
      readOnly: Boolean(tk.readOnly || sub.readOnly), maxTurns: SUBAGENT_MAX_TURNS,
    }, c);
  }
  async #cfgWorker(
    conv: Conversation, tk: Readonly<P.TicketRecord>,
    o: { prov?: string; mid: string; th: P.ThinkingEffort; explicitTh: boolean; allowSubagents: boolean; isSubagent: boolean; readOnly: boolean; maxTurns: number },
    c: Context,
  ) {
    const agent = resolveAgentModelAndThinking(this._rt.models, this._rt.providerId, o.prov, o.mid, o.th, this._liveSettings.model);
    const wt = this._workerTools({
      executionDomain: tk.executionDomain, androidTargetIds: androidTargetsOf(tk),
      allowSubagents: o.allowSubagents, isSubagent: o.isSubagent, readOnly: o.readOnly, hasProject: Boolean(tk.projectId),
    });
    await conv.configure({
      model: agent.model, ...(o.explicitTh ? { thinkingLevel: agent.thinkingLevel } : {}), ...wt,
      ...(tk.executionDomain !== "android" ? { cwd: S.getEffectiveWorkspaceDir(tk) } : {}), maxTurns: o.maxTurns,
    }, c);
  }
  async _reconfigureWorkerConversations(c: Context) {
    const st = await this.harness.snapshot(S.KuloStateDoc, c);
    if (!st) return;
    for (const tk of Object.values(st.tickets ?? {})) {
      if (!tk.externalExecution && tk.status !== "stopped" && tk.status !== "closed") await this._syncSingleWorkerConversation(tk, c);
    }
    for (const sub of Object.values(st.subagents ?? {})) {
      const parent = st.tickets?.[sub.ticketId];
      if (!parent || parent.externalExecution || parent.status === "stopped" || parent.status === "closed" || sub.state === "stopped") continue;
      const conv = await this.harness.conversation(sub.conversationId as ConversationId, c);
      if (conv) await this._syncSingleSubagentConversation(conv, parent, sub, c);
    }
  }
  async _applyAndEmitSettings(nextDoc: Settings.KuloDurableSettings, c: Context) {
    await this._applyLiveSettings(nextDoc, c);
    const view = this.getSettingsView();
    this._emitSettings(view);
    return view;
  }
  async _applyLiveSettings(nextDoc: Settings.KuloDurableSettings, c: Context) {
    const r = this._rt;
    const prevEff = this._effectiveMemoryConfig(this._liveSettings.memory).enabled;
    const prevRaw = this._liveSettings.memory;
    const upd = r.settingsStore.replace(nextDoc);
    if (!upd.applied) return;
    const curMem = this._liveSettings.memory;
    if (prevEff !== this._effectiveMemoryConfig(curMem).enabled || prevRaw.enabled !== curMem.enabled || prevRaw.accessMode !== curMem.accessMode) {
      await this.memoryRuntime.builtinMemory.onExternalEngineChanged(c);
    }
    this.externalClientQuotas.reconcileFromSettings(this._liveSettings.roles, this._liveSettings.externalClients);
    if (upd.protectedPathsChanged) this.envManager.retireIdleWorkerEnvironments();
    if (upd.executionTrustModeChanged) {
      this.envManager.setExecutionTrustMode(upd.newExecutionTrustMode, upd.executionTrustModeRevision);
      void this.connectionManager.invalidateStdioMcpConnections().catch(() => {});
      if (upd.tightenedTrustMode) r.onClusterDirty?.("sqlite", { immediate: true });
    }
    if (upd.newIdentityDir === r.defaultIdentityDir) fs.mkdirSync(upd.newIdentityDir, { recursive: true, mode: 0o700 });
    if (r.providerManager) {
      r.providerManager.syncProviders(normalizeModelConfig(this._liveSettings.model), this._liveSettings.roles);
      await this._syncProviderImageCapabilities();
      await this._syncProviderVoiceModels();
      void this._broadcastVoice().catch(() => {});
    }
    await this._reconfigureOrchestratorConversations(c);
    r.contextGuard.invalidateAll();
    r.topics.refreshAll();
    await this.settingsAssistant.reconfigureActiveConversation(c);
    await this._reconfigureWorkerConversations(c);
  }
  _providerModelSources(): SyncedProviderImageSource[] {
    const m = this._liveSettings.model;
    const gw = m.gatewayDisabled !== true && m.baseUrl?.trim() && m.gatewayModels?.length
      ? [compact({
        id: KULO_GATEWAY_PROVIDER_ID, name: "Kulo Gateway", baseUrl: m.baseUrl, api: m.apiMode,
        vertexProject: m.vertexProject, vertexLocation: m.vertexLocation, models: m.gatewayModels,
      })]
      : [];
    const custom = (m.customProviders ?? []).map((cp) => compact({
      id: cp.id, name: cp.name, baseUrl: cp.baseUrl, api: cp.api, preset: cp.preset,
      vertexProject: cp.vertexProject, vertexLocation: cp.vertexLocation, models: cp.models,
    }));
    return [...gw, ...custom];
  }
  async _syncProviderImageCapabilities() {
    if (this._rt.providerManager) await this.capabilities.syncProviderImageModels(this._providerModelSources());
  }
  async _syncProviderVoiceModels() {
    const pm = this._rt.providerManager;
    if (!pm) return;
    const out: SyncedVoiceModelCandidate[] = [];
    for (const src of this._providerModelSources()) {
      const authenticated = Boolean(await pm.resolveProbeApiKey(src.id, src.baseUrl));
      for (const m of src.models as P.CustomModelConfig[]) {
        const purpose = P.inferModelPurpose(m);
        if (purpose !== "asr" && purpose !== "tts" && purpose !== "live") continue;
        const adapter = m.protocolAdapter ?? P.defaultProtocolAdapterForModel(purpose, m.id, src.api as P.CustomProviderApi, src.preset);
        out.push(compact({
          purpose, providerId: src.id, modelId: m.id, authenticated,
          protocolAdapter: adapter, preset: src.preset, voices: m.voices?.length ? m.voices : undefined,
        }));
      }
    }
    await this.voice.syncProviderModels(out);
  }
  async _migrateNativeSearchPlan(plan: { providerId: string; modelId: string; enabled: boolean }): Promise<boolean> {
    let available = true;
    const next = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(Settings.KuloSettingsDoc);
      const model = cloneDurable(doc.model) as Settings.KuloDurableSettings["model"];
      let list = plan.providerId === KULO_GATEWAY_PROVIDER_ID ? model.gatewayModels
        : model.subscriptionModels?.[plan.providerId] ?? model.customProviders?.find((p) => p.id === plan.providerId)?.models;
      let sel = list?.find((i) => i.id === plan.modelId);
      if (sel?.nativeTools?.webSearch !== undefined) return undefined;
      if (!sel) {
        const reg = this._rt.models.getModel(plan.providerId, plan.modelId);
        if (!reg) {
          available = false;
          return undefined;
        }
        sel = compact({
          id: reg.id, name: reg.name, reasoning: reg.reasoning, contextWindow: reg.contextWindow,
          maxTokens: reg.maxTokens, thinkingLevelMap: reg.thinkingLevelMap ? { ...reg.thinkingLevelMap } : undefined,
        });
        if (!list) {
          if (plan.providerId === KULO_GATEWAY_PROVIDER_ID) list = model.gatewayModels ??= [];
          else {
            model.subscriptionModels ??= {};
            list = model.subscriptionModels[plan.providerId] ??= [];
          }
        }
        list.push(sel);
      }
      sel.nativeTools = { ...sel.nativeTools, webSearch: plan.enabled };
      Settings.applySettingsBlockUpdate(doc, "model", doc.revisions.model, model);
      return cloneDurable(doc) as Settings.KuloDurableSettings;
    }, BG);
    if (next) await this._applyLiveSettings(next, BG);
    return available;
  }
  async _broadcastCapabilities() {
    if (this._rt.closed) return;
    const snap = await this.getCapabilitiesSnapshot();
    const nextSearch = Boolean(snap.search?.plans.some((p) => p.enabled && p.status !== "needs_auth"));
    if (nextSearch !== this._rt.webSearchAvailable) {
      this._rt.webSearchAvailable = nextSearch;
      await this._reconfigureAllConversations(BG);
    }
    this.#emit((l) => l.onCapabilities?.(snap));
  }
  async _broadcastVoice() {
    if (this._rt.closed) return;
    const snap = await this.voice.snapshot();
    if (snap.tts.enabled !== this._rt.ttsEnabled) {
      this._rt.ttsEnabled = snap.tts.enabled;
      await this._reconfigureAllConversations(BG);
    }
    this.#emit((l) => l.onVoice?.(snap));
  }
  async _broadcastProjects() {
    if (this._rt.closed) return;
    const [projects, topics] = await Promise.all([this.projects.list(), this._rt.topics.listTopics()]);
    this.#emit((l) => l.onProjects?.(projects));
    this._rt.topics.emitTopics(topics);
    await this._rt.topics.unwatchDeletedTopics(await this.harness.snapshot(S.KuloStateDoc, BG), BG);
  }
  async _voiceTopic(topicId: string, allowArchived = false): Promise<WatchedTopicCache> {
    const st = await this.harness.snapshot(S.KuloStateDoc, BG);
    const topic = st?.topics && Object.hasOwn(st.topics, topicId) ? st.topics[topicId] : undefined;
    if (!topic || topic.deletedAt) throw new VoiceError(404, "voice_topic_not_found", "通话所属会话不存在或已删除。");
    if (!allowArchived && topic.archived) throw new VoiceError(409, "topic_archived", "会话已归档，请还原后再发起语音通话。");
    if (topic.projectId) await this.projects.ensureAuthorized(topic.projectId, BG);
    return this._rt.topics.resolveWatchedTopic(topicId, BG);
  }
  async _resolveVoiceConversation(topicId: string, cid?: number, allowArchived = true): Promise<VC.ResolvedVoiceConversation | undefined> {
    if (cid !== undefined) return VC.resolveBoundVoiceConversation(this.harness, cid, allowArchived, BG);
    const cache = await this._voiceTopic(topicId, allowArchived);
    return { conversation: cache.conversation, conversationId: Number(cache.conversation.id), topicId: cache.topicId, archived: false };
  }
  async _recordVoiceTranscript(topicId: string, event: Extract<P.VoiceCallEvent, { type: "transcript" }>, callId: string, cid?: number): Promise<boolean> {
    if (!event.final || !event.text.trim() || this._rt.closed) return false;
    const target = await this._resolveVoiceConversation(topicId, cid, true);
    if (!target) return false;
    return VC.persistVoiceTranscript({
      target, event, callId, processUserText: async (t) => (await this.connectionManager.processText(t)).text,
      redact: (t) => this.#redact(t), refreshConversation: (id) => this._rt.topics.refreshByConversation(id),
      recordTopicActivity: (id, prev, convId) => this._rt.topics.recordTopicActivity(id, prev, convId),
    }, BG);
  }
  async _recordVoiceCallSummary(input: VoiceCallSummaryInput) {
    if (this._rt.closed || input.turnCount < 1) return;
    const target = await this._resolveVoiceConversation(input.topicId, input.conversationId, true);
    if (!target) return;
    await VC.persistVoiceCallSummary({
      harness: this.harness, target, input, redact: (t) => this.#redact(t),
      refreshConversation: (id) => this._rt.topics.refreshByConversation(id),
    }, BG);
  }
  async _refreshAssistantActiveFlag(c: Context) {
    const s = await this.harness.snapshot(AssistantDoc, c);
    const active = Boolean(s?.enabled || s?.spark?.enabled || s?.homeAssistant?.enabled || s?.lark?.enabled || (await this.assistantLedger.hasAnyRecords()));
    if (active !== this._rt.assistantActive) {
      this._rt.assistantActive = active;
      await this._reconfigureOrchestratorConversations(c);
    }
  }
  async _ingestInternalAssistantEvents(driverId: "home-assistant" | "lark-cli", events: P.RawConnectorEvent[], suffix: string = driverId) {
    if (!events.length) return { inserted: 0, deduplicated: 0 };
    const batch: P.ConnectorEventBatch = {
      batchId: `${driverId}-${Date.now()}`, driverId, streamId: `${this._rt.androidHubId ?? "kulo-hub"}:local:${suffix}`,
      sourceEpoch: "v1", cursorAfter: String(Date.now()), events,
    };
    const { inserted, deduplicatedCount } = await this.assistantLedger.ingestBatch(
      this.envManager.localEnvId, batch, (t) => this.#redact(P.redactSensitiveText(t)),
    );
    if (inserted.length) {
      this.assistantSorter.enqueue(inserted);
      if (inserted.some((ev) => ev.direction === "outgoing")) void this.assistantCoordinator.resolvePassiveCardsForOutgoingReply(inserted).catch(() => {});
      await this._refreshAssistantActiveFlag(BG);
    }
    return { inserted: inserted.length, deduplicated: deduplicatedCount };
  }
  async _ingestConnectorBatch(envId: string, batch: P.ConnectorEventBatch): Promise<P.ConnectorBatchAck> {
    const base = { batchId: batch.batchId, driverId: batch.driverId, streamId: batch.streamId, sourceEpoch: batch.sourceEpoch, cursorAfter: batch.cursorAfter };
    const snap = await this.harness.snapshot(AssistantDoc, BG);
    if (!snap?.enabled) return { ...base, status: "rejected", code: "source_disabled" };
    const muted = new Set(snap.mutedApps ?? []);
    const { inserted } = await this.assistantLedger.ingestBatch(
      envId, { ...batch, events: batch.events.filter((ev) => !muted.has(ev.appId)) },
      (t) => this.#redact(P.redactSensitiveText(t)),
    );
    if (inserted.length) {
      if (!this._rt.assistantActive) {
        this._rt.assistantActive = true;
        void this._reconfigureOrchestratorConversations(BG).catch(() => {});
      }
      this.assistantSorter.enqueue(inserted);
    }
    return { ...base, status: "accepted" };
  }
  _refreshTicketState(notifyFull = false) {
    const r = this._rt;
    if (r.closed) return;
    const redact = (t: string) => this.#redact(t);
    const { state, delta, voiceChanges } = r.ticketBoard.refresh(
      this._liveSettings.roles, this._liveSettings.executor.maxConcurrentWorkers,
      () => this.connectionManager.redactionRevision, redact, this._liveSettings.externalClients,
    );
    const pendingCleanup = [...r.ticketBoard.cleanupCandidates].some(
      (id) => !state.slots.holders.includes(id) && this.envManager.getEnvDescriptor(state.tickets[id]!.envId)?.online,
    );
    if (!pendingCleanup) {
      if (r.cleanupRetryTimer) clearTimeout(r.cleanupRetryTimer);
      r.cleanupRetryTimer = null;
      r.cleanupRetryDelayMs = 500;
    } else if (!r.cleanupRetryTimer) {
      r.cleanupRetryTimer = setTimeout(() => {
        r.cleanupRetryTimer = null;
        if (!r.closed) void r.ticketReconciler.queueEnvReconcile();
      }, r.cleanupRetryDelayMs);
      r.cleanupRetryTimer.unref?.();
      r.cleanupRetryDelayMs = Math.min(r.cleanupRetryDelayMs * 2, 10_000);
    }
    for (const id of voiceChanges) {
      const tk = state.tickets[id];
      if (tk?.originTopicId && tk.latestReport?.summary && !isSilentRecoveryFailure(state, tk, (p) => r.ticketBoard.replacementsOf(p))) {
        this.voiceCalls.taskUpdated(tk.originTopicId, id, redact(tk.latestReport.summary), tk.status);
      }
    }
    this.#emit((l) => {
      if (delta) l.onTicketDelta?.(structuredClone(delta), () => r.ticketBoard.snapshot());
      if ((delta || notifyFull) && l.onTickets) {
        const { tickets, slots } = r.ticketBoard.snapshot();
        l.onTickets(tickets, slots);
      }
    });
  }
  async _broadcastTickets(c: Context) {
    c.abortSignal?.throwIfAborted();
    this._refreshTicketState(true);
  }
  _requireProviderManager(msg: string): KuloProviderManager {
    if (!this._rt.providerManager) throw new Error(msg);
    return this._rt.providerManager;
  }
  _discoverProviderModels(req: P.DiscoverModelsRequest) {
    return this._requireProviderManager("Current Models instance does not manage providers").discoverModels(req);
  }
  _resolveModelMetadata(req: P.ResolveModelMetadataRequest) {
    return this._requireProviderManager("Current Models instance does not manage providers").resolveModelMetadata(req);
  }
  async _probeModel(draft?: P.ModelProbeRequest, signal?: AbortSignal): Promise<P.ModelProbeResult> {
    const saved = normalizeModelConfig(this._liveSettings.model);
    const pid = draft?.providerId?.trim();
    if (!pid) return probeOpenAICompatibleGateway(saved, draft, signal);
    const custom = saved.customProviders.find((p) => p.id === pid);
    const gw = pid === KULO_GATEWAY_PROVIDER_ID;
    if (!gw && !custom) throw new Settings.SettingsUpdateError(400, "未找到要检测的 API 连接。");
    const conn = custom ?? { baseUrl: saved.baseUrl, api: saved.apiMode, vertexProject: saved.vertexProject, vertexLocation: saved.vertexLocation };
    const apiKey = draft?.apiKey?.trim() ? undefined : await this._rt.providerManager?.resolveProbeApiKey(pid, draft?.baseUrl?.trim() || conn.baseUrl);
    return probeOpenAICompatibleGateway(saved, draft, signal, {
      baseUrl: conn.baseUrl, api: conn.api, apiKey,
      model: gw ? saved.defaultModel : custom?.models[0]?.id || (saved.defaultProvider === pid ? saved.defaultModel : ""),
      vertexProject: conn.vertexProject, vertexLocation: conn.vertexLocation,
    });
  }
  _emitAssistantItems(rev: number, items: P.AssistantItemView[]) {
    const active = selectActiveAssistantItems(items, Date.now());
    this.#emit((l) => l.onAssistantItems?.(rev, active));
  }
  _emitSettings(settings: P.KuloSettingsView) { this.#emit((l) => l.onSettings?.(settings)); }
  releaseHandoverBarrier(): void {
    this._rt.handoverBarrierActive = false;
    if (this._rt.handoverBarrierTimer) {
      clearTimeout(this._rt.handoverBarrierTimer);
      this._rt.handoverBarrierTimer = null;
    }
  }
  close(context: Context = BG): Promise<void> { return (this._rt.closing ??= closeHubRuntime(this, context)); }
}

export const buildImageTestOperationId = (clientId: string, commandId: string) =>
  `image-test:${createHash("sha256").update(JSON.stringify([imageSetupIdentifier(clientId, "窗口标识"), imageSetupIdentifier(commandId, "操作标识")])).digest("hex")}`;
export const DEFAULT_IMAGE_TEST_PROMPT = P.DEFAULT_IMAGE_TEST_PROMPT;
