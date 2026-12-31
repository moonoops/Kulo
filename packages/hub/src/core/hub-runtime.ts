import { createHash } from "node:crypto";
import fs from "node:fs";
import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { Conversation, Extension, Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { isScopedWorkspace, workspaceToolConfig } from "../workspace-context.js";
import { evolverDraftBinding } from "../evolver-state.js";
import { workspaceSpeakerEnabled } from "../workspace-system-agents.js";
import { evaluateTicketAgentBlock } from "../agent-routing.js";
import { AssistantDoc, ensureAssistantState, hasMutedAssistantApp, muteAssistantAppInDoc, unmuteAssistantAppInDoc } from "../assistant-state.js";
import type { ChatVoiceTarget } from "../chat-attachment-deliveries.js";
import type { KuloHubConfig } from "../config.js";
import type { KuloConnections } from "../connections.js";
import { HubDeviceConnections } from "../hub-device-connections.js";
import { createDesktopCustomizationService, type CustomizationCaller, type KuloCustomizationService } from "../customization.js";
import type { DeliveryIntent } from "../delivery-receipts.js";
import type { createHubAppleHealthService } from "../health-wiring.js";
import type { MessageSubmissionOptions } from "../hub-chat-pipeline.js";
import type { LiveSettingsStore } from "../hub-kernel-ports.js";
import type { WatchedTopicCache } from "../hub-topic-manager.js";
import type { KuloIdentityFiles } from "../identity-files.js";
import { imageSetupIdentifier } from "../image-configuration.js";
import { ProjectError } from "../projects.js";
import { serializeProviderCatalogItem, type KuloProviderManager } from "../providers.js";
import type { BootGateStartResult } from "../restart-gate.js";
import { ORCHESTRATOR_MAX_TURNS } from "../run-health-policy.js";
import type { ExternalTicketTelemetry } from "../scheduler-external-settle.js";
import { SettingsAssistantDoc, isActiveSettingsConversation } from "../settings-assistant.js";
import * as Settings from "../settings.js";
import type { HubStateOwner } from "../state-owner.js";
import * as S from "../state.js";
import { appendTicketOutwardAction, isSilentRecoveryFailure } from "../task-recovery.js";
import { cloneDurable } from "../ticket-card-view.js";
import { areTicketDevicesOnline } from "../ticket-dispatch.js";
import * as TS from "../tool-surface.js";
import type { ApplyStagedChangesParams, CloseTicketParams, DispatchTicketParams, SteerTicketParams } from "../tools-router.js";
import type { KuloUploadStore } from "../uploads.js";
import * as VC from "../voice-call-summary.js";
import type { KuloVoiceCallsOptions, VoiceCallSummaryInput } from "../voice-calls.js";
import { VoiceError, type VoiceAsrEngine } from "../voice-service.js";
import { WorkContinuityDoc } from "../work-continuity.js";
import { closeHubRuntime, probeHubModel, providerModelSourcesOf, syncHubProviderVoiceModels } from "./hub-bootstrap.js";
import { submitUiAction, transcribeHubVoiceAsset } from "./hub-confirmations.js";
import { normalizeModelConfig, resolveAgentModelAndThinking, type HubEventListener, type HubExtensionsBundle } from "./hub-extensions.js";
import { createHubServices, type ClusterDirtyKind, type HubServiceRegistry, type HubServices } from "./hub-kernel.js";
import { projectRightRailAssistantItems } from "./hub-superagent-wiring.js";
import { wireHubServices, type HubInternals } from "./hub-wiring.js";
import { compact } from "./validation.js";

const BG = BACKGROUND_CONTEXT;
const CLOSED_CUSTOM_MSG = "Kulo 正在退出，暂时无法修改程序。";

export interface HubRuntimeInit {
  materialSelector?: import("../evaluation-materials.js").MaterialSelector;
  dataProtection?: import("../data-protection.js").DataProtection;
  releaseProxy: () => Promise<void>; stateOwner: HubStateOwner; config: KuloHubConfig;
  envManager: EnvManager; harness: Harness; rootConversation: Conversation;
  identityFiles: KuloIdentityFiles; uploads: KuloUploadStore; providerId: string; models: Models;
  providerManager: KuloProviderManager | null; defaultIdentityDir: string; mainWorkspaceDir: string;
  settingsStore: LiveSettingsStore; connectionManager: KuloConnections; credentialStore: CredentialStore;
  ext: HubExtensionsBundle;
  voiceAsr?: VoiceAsrEngine; voiceOpenLive?: KuloVoiceCallsOptions["openLive"];
  watchdogCheckIntervalMs: number; watchdogStallMsOverride?: number;
  remoteAgentFetch?: typeof fetch; remoteAgentAllowPrivateNetwork?: boolean;
  bootGate: BootGateStartResult; bootWasFailover: boolean; kuloScrubDigest?: string; hasCustomStorage?: boolean;
}

export interface HubRuntime extends HubServiceRegistry {}

export class HubRuntime {
  readonly appleHealth!: ReturnType<typeof createHubAppleHealthService>;
  readonly _rt!: HubInternals;
  readonly deviceConnections: HubDeviceConnections;
  #services?: HubServices;

  readonly dataProtection?: HubRuntimeInit["dataProtection"];
  protected constructor(p: HubRuntimeInit) {
    this.dataProtection = p.dataProtection;
    Object.assign(this, wireHubServices(this, p));
    this.deviceConnections = new HubDeviceConnections(this);
    this.identityFiles.setProactivePreferencesRevisionReader(async () =>
      (await this.harness.snapshot(WorkContinuityDoc, BG).catch(() => undefined))?.proactivePreferencesRevision ?? 0,
    );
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
  #emit(fn: (l: HubEventListener) => void) { this._rt.listeners.forEach(fn); }
  #redact(t: string) { return this.connectionManager.redact(t); }

  getSettingsView() { return Settings.toPublicSettingsView(this._liveSettings, this._rt.defaultIdentityDir); }
  async mediaSource(cid: number) { return this._rt.mediaDelivery.mediaSource(cid); }
  async skillAudience(cid: number): Promise<P.SkillAudience> {
    if (isActiveSettingsConversation(cid, await this.harness.snapshot(SettingsAssistantDoc, BG))) return "settings";
    return (await this.mediaSource(cid)).ticketId ? "worker" : "chat";
  }
  async patchTopic(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; targetDeviceId?: string | null } | P.TopicAssistantChange, c = BG) {
    if ("assistant" in patch) {
      const topic = await this._rt.delivery.queueChat(id, () => this._rt.topics.changeAssistant(id, patch, c));
      await this.ongoingTasks.revoke({ changedOwner: id });
      return topic;
    }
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
  ) {
    return this._rt.ticketControl.stopTicket(id, reason, c, cmdOrOrigin, origin, i);
  }
  async closeTicket(p: CloseTicketParams, c = BG, i?: DeliveryIntent) { return this._rt.ticketControl.closeTicket(p, c, i); }
  async inspectWorker(id: string, c = BG, origin?: number) { return this._rt.ticketInspection.inspectWorker(id, c, origin); }
  async respondExternalAgentPermission(tid: string, pid: string, cid: string, ep: number, c = BG, fingerprint?: string) {
    return this._rt.externalRuntime.respondPermission(tid, pid, cid, ep, c, fingerprint);
  }
  async inspectStagedDiff(tid: string, fp?: string, c = BG) { return this._rt.stagedApply.inspectStagedDiff(tid, fp, c); }
  async applyStagedChanges(p: ApplyStagedChangesParams, c = BG) { return this._rt.stagedApply.applyStagedChanges(p, c); }
  async resolveComputerHandoff(tid: string, act: "done" | "cancel" | "expired", man?: string, c = BG) {
    return this._rt.computer.resolveComputerHandoff(tid, act, man, c);
  }
  async getBoardSnapshot(c = BG, origin?: number) {
    c.abortSignal?.throwIfAborted();
    if (this._rt.closed) throw new Error("Hub is closed");
    this._refreshTicketState();
    return { ...this._rt.ticketBoard.snapshot(origin), envs: this.envManager.listEnvs() };
  }
  async readIdentityFiles(file?: P.IdentityFile): Promise<P.IdentityList | P.IdentityRead> {
    if (file === "SOUL.md") return this.personality.readSoul();
    return file ? this.identityFiles.read(file) : this.identityFiles.list();
  }
  proposeSoul(content: string, summary: string) { return this.personality.proposeSoul(content, summary); }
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
    const [caps, skills, jobs, inputs, search, imageSetup] = await Promise.all([
      this.capabilities.snapshot(), this.skills.snapshot(), this.mediaJobs.list(), this.capabilities.listInputs(clientId),
      this.search.snapshot(), this.imageConfiguration.workspace(clientId),
    ]);
    return { ...caps, skills: skills.skills, skillRevision: skills.revision, jobs, inputs, search, imageSetup };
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
    try {
      svc = await pending;
    } catch (err) {
      if (r.customizationService === pending) r.customizationService = undefined;
      throw err;
    }
    if (r.closed) {
      await svc.close();
      throw new Error(CLOSED_CUSTOM_MSG);
    }
    return (r.customizationInstance = svc);
  }
  submitUiAction(inp: P.UiActionInput, opts?: { approverPrincipalId?: string }) { return submitUiAction(this, inp, opts?.approverPrincipalId); }
  transcribeVoiceAsset(assetId: string, opts: ChatVoiceTarget, c = BG): Promise<P.ChatAttachment> {
    return transcribeHubVoiceAsset(this, assetId, opts, c);
  }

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
      mutedApps: snap?.mutedApps ? [...snap.mutedApps] : [],
      backgroundModel: (await this._rt.topics.collaboration.backgroundSettings(backgroundModel, c)).backgroundModel, advice: this.ambientModel.advise(),
      digestCount24h, spark, homeAssistant, lark,
    };
  }
  async #withAssistantRefresh<T>(c: Context, work: () => Promise<T>): Promise<T> {
    const prior = await this.harness.snapshot(AssistantDoc, c);
    const res = await work();
    const fresh = await this.harness.snapshot(AssistantDoc, c);
    if (fresh) {
      const missingEpochs: string[] = [];
      if (Boolean(prior?.enabled) !== Boolean(fresh.enabled) && (prior?.providerEpochs?.["macos-notifications"] ?? 0) === (fresh.providerEpochs?.["macos-notifications"] ?? 0)) {
        missingEpochs.push("macos-notifications");
      }
      if (Boolean(prior?.spark?.enabled) !== Boolean(fresh.spark?.enabled) && (prior?.providerEpochs?.spark ?? 0) === (fresh.providerEpochs?.spark ?? 0)) {
        missingEpochs.push("spark", "spark-mail");
      }
      if (Boolean(prior?.homeAssistant?.enabled) !== Boolean(fresh.homeAssistant?.enabled) && (prior?.providerEpochs?.["home-assistant"] ?? 0) === (fresh.providerEpochs?.["home-assistant"] ?? 0)) {
        missingEpochs.push("home-assistant");
      }
      const priorProfiles = [...(prior?.lark?.selectedProfiles ?? [])].sort(), freshProfiles = [...(fresh.lark?.selectedProfiles ?? [])].sort();
      if ((Boolean(prior?.lark?.enabled) !== Boolean(fresh.lark?.enabled) || JSON.stringify(priorProfiles) !== JSON.stringify(freshProfiles))
          && (prior?.providerEpochs?.lark ?? 0) === (fresh.providerEpochs?.lark ?? 0)) {
        missingEpochs.push("lark", ...[...new Set([...priorProfiles, ...freshProfiles])].map((p) => `lark:${p}`));
      }
      for (const norm of new Set([...(prior?.mutedApps ?? []), ...(fresh.mutedApps ?? [])].map((a) => a.trim().toLowerCase()).filter(Boolean))) {
        const raw = (fresh.mutedApps ?? prior?.mutedApps ?? []).find((a) => a.trim().toLowerCase() === norm)?.trim() ?? norm;
        if (hasMutedAssistantApp(prior?.mutedApps, norm) !== hasMutedAssistantApp(fresh.mutedApps, norm)
            && (prior?.providerEpochs?.[raw] ?? 0) === (fresh.providerEpochs?.[raw] ?? 0)
            && (prior?.providerEpochs?.[norm] ?? 0) === (fresh.providerEpochs?.[norm] ?? 0)) {
          missingEpochs.push(raw, norm);
          if (norm === "spark" || norm === "spark-mail") missingEpochs.push(norm === "spark" ? "spark-mail" : "spark");
        }
      }
      if (missingEpochs.length) {
        await this.harness.commit(async (tx) => {
          const doc = await tx.doc(AssistantDoc);
          doc.providerEpochs ??= {};
          for (const k of new Set(missingEpochs)) doc.providerEpochs[k] = (doc.providerEpochs[k] ?? 0) + 1;
        }, c);
      }
    }
    if (prior?.enabled && !fresh?.enabled) await this.ongoingTasks.revoke({ source: "macos-notifications" });
    if (prior?.spark?.enabled && !fresh?.spark?.enabled) await this.ongoingTasks.revoke({ source: "spark" });
    if (prior?.homeAssistant?.enabled && !fresh?.homeAssistant?.enabled) await this.ongoingTasks.revoke({ source: "home-assistant" });
    if (prior?.lark?.enabled) {
      const removed = prior.lark.selectedProfiles.filter(id => !fresh?.lark?.selectedProfiles.includes(id));
      if (!fresh?.lark?.enabled) await this.ongoingTasks.revoke({ source: "lark" });
      else if (removed.length) await this.ongoingTasks.revoke({ source: "lark", profiles: removed });
    }
    for (const mutedApp of fresh?.mutedApps ?? []) {
      if (!hasMutedAssistantApp(prior?.mutedApps, mutedApp)) await this.ongoingTasks.revoke({ mutedApp });
    }
    await this._rt.specialists.bindingChanged();
    await this._refreshAssistantActiveFlag(c);
    return res;
  }
  configureAssistantSpark(inp: { enabled: boolean }, c = BG) {
    return this.#withAssistantRefresh(c, async () => {
      await this.harness.commit(async (tx) => {
        const doc = await tx.doc(AssistantDoc);
        ensureAssistantState(doc);
        const nextEnabled = Boolean(inp.enabled);
        if (Boolean(doc.spark?.enabled) !== nextEnabled) {
          doc.providerEpochs ??= {};
          doc.providerEpochs.spark = (doc.providerEpochs.spark ?? 0) + 1;
          doc.providerEpochs["spark-mail"] = (doc.providerEpochs["spark-mail"] ?? 0) + 1;
        }
        doc.spark = { enabled: nextEnabled };
        doc.revision += 1;
      }, c);
      this.sparkMail.invalidateCache();
      return this.sparkMail.status({ force: true });
    });
  }
  configureAssistantHomeAssistant(inp: Parameters<HubRuntime["homeAssistant"]["configure"]>[0], c = BG) {
    return this.#withAssistantRefresh(c, () => this.homeAssistant.configure(inp));
  }
  configureAssistantLark(inp: { enabled?: boolean; selectedProfiles?: string[] }, c = BG) {
    return this.#withAssistantRefresh(c, () => this.larkConnector.configure(inp));
  }
  configureAssistantNotifications(inp: { enabled?: boolean; muteApp?: string; unmuteApp?: string }, c = BG) {
    return this.#withAssistantRefresh(c, async () => {
      const next = await this.harness.commit(async (tx) => {
        const doc = await tx.doc(AssistantDoc);
        ensureAssistantState(doc);
        const bump = (app: string) => {
          doc.providerEpochs ??= {};
          const low = app.trim().toLowerCase();
          for (const k of new Set([app, low])) doc.providerEpochs[k] = (doc.providerEpochs[k] ?? 0) + 1;
          if (low === "spark" || low === "spark-mail") {
            const twin = low === "spark" ? "spark-mail" : "spark";
            doc.providerEpochs[twin] = (doc.providerEpochs[twin] ?? 0) + 1;
          }
        };
        if (typeof inp.enabled === "boolean") doc.notificationDevicesBound = true;
        if (typeof inp.enabled === "boolean" && doc.enabled !== inp.enabled) {
          doc.enabled = inp.enabled;
          bump("macos-notifications");
        }
        const mute = inp.muteApp?.trim(), unmute = inp.unmuteApp?.trim();
        if (mute && mute.length <= 255 && muteAssistantAppInDoc(doc, mute, Date.now()).mutedAdded) bump(mute);
        if (unmute && unmuteAssistantAppInDoc(doc, unmute)) bump(unmute);
        doc.revision += 1;
        return { enabled: doc.enabled, mutedApps: [...doc.mutedApps], rev: doc.assistantRevision, items: cloneDurable(doc.items) };
      }, c);
      this.envManager.setConnectorConfig(this.deviceConnections.notificationConfig(next.enabled, next.mutedApps));
      this._emitAssistantItems(next.rev, next.items);
      return this.getAssistantWorkspace(c);
    });
  }
  async configureAssistantBackgroundModel(
    inp: { mode: P.AssistantBackgroundModelStatus["mode"]; engine?: P.AmbientLocalEngine; modelId?: string; providerId?: string; confirmed?: boolean },
    c = BG,
  ): Promise<{ requiresConfirmation?: boolean; proposal?: Record<string, unknown>; snapshot: P.AssistantWorkspaceSnapshot }> {
    if (inp.mode === "local-managed") {
      const adv = this.ambientModel.advise(), engine = inp.engine ?? adv.recommendedEngine ?? "omlx";
      const modelId = inp.modelId?.trim() || adv.recommendedModelId || "mlx-community/Qwen3-4B-Instruct-2507-4bit";
      if (!inp.confirmed) {
        return {
          requiresConfirmation: true,
          proposal: { host: adv.hostName, engine, modelId, estimatedRamGb: adv.estimatedRamGb, reason: adv.reason },
          snapshot: await this.getAssistantWorkspace(c),
        };
      }
      await this.ambientModel.deployLocalManaged({ engine, modelId });
    } else await this.ambientModel.configure({ mode: inp.mode, providerId: inp.providerId, modelId: inp.modelId });
    return { snapshot: await this.getAssistantWorkspace(c) };
  }

  async _customizationCaller(conversationId: unknown): Promise<CustomizationCaller> {
    const id = Number(conversationId);
    if (!Number.isSafeInteger(id) || id < 0) throw new Error("无法确认当前定制请求的会话。");
    const st = await this.harness.snapshot(S.KuloStateDoc, BG);
    const topic = st?.topics?.[st.conversationToTopic?.[String(id)] ?? ""];
    if (isScopedWorkspace(st, id)) {
      const draft = st && evolverDraftBinding(st, id);
      if (!draft) return { id: `conversation:${id}`, canModify: false };
      return { id: `conversation:${id}`, canModify: !!this.config.customization, evolverBinding: draft.binding,
        resolveTrial: trialId => this._rt.specialists.trials.completed(id, trialId) };
    }
    const main = S.isOrchestratorConversation(id, st) && (!topic || (!topic.deletedAt && !topic.archived));
    const sa = main ? undefined : await this.harness.snapshot(SettingsAssistantDoc, BG);
    return { id: `conversation:${id}`, canModify: Boolean(this.config.customization && (main || (sa?.conversationId === id && !sa.deletedConversationIds?.includes(id)))) };
  }
  _isTicketRunnable(tk: Readonly<P.TicketRecord>) {
    return !this._rt.recovering && !this._rt.closed && areTicketDevicesOnline(tk, (id) => this.envManager.getEnvDescriptor(id));
  }
  _ticketAgentBlock(tk: Readonly<P.TicketRecord>) {
    return evaluateTicketAgentBlock(tk, this._liveSettings.roles, this._liveSettings.externalClients, this._liveSettings.presentation.language, this._liveSettings.model);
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
    if (!r.closed && r.checkBackRuntime) {
      const [stSnap, contSnap] = await Promise.all([
        this.harness.snapshot(S.KuloStateDoc, BG).catch(() => undefined),
        this.harness.snapshot(WorkContinuityDoc, BG).catch(() => undefined),
      ]);
      const tk = stSnap?.tickets?.[tid];
      if (tk && (tk.status === "ready" || tk.latestReport?.state === "ready")) {
        const normTid = tid.trim().replace(/^ticket:/i, "");
        const matching = Object.values(contSnap?.checkBacks ?? {}).filter((cb) =>
          cb.status === "pending" && (
            cb.ticketId?.trim().replace(/^ticket:/i, "") === normTid
            || (!cb.ticketId && contSnap?.goals?.[cb.goalId]?.ticketId?.trim().replace(/^ticket:/i, "") === normTid)
          ),
        );
        if (matching.length > 0) {
          for (const cb of matching) {
            if (r.closed) break;
            await r.checkBackRuntime.onGoalWorkerSettled({
              goalId: cb.goalId, checkBackId: cb.id, ticketId: tid, runEpoch: tk.runEpoch, summary: tk.latestReport?.summary,
            }, BG).catch(() => {});
          }
        } else {
          await r.checkBackRuntime.onGoalWorkerSettled({
            ticketId: tid, runEpoch: tk.runEpoch, summary: tk.latestReport?.summary,
          }, BG).catch(() => {});
        }
      }
    }
  }
  _onExternalTelemetry(telemetry: ExternalTicketTelemetry) {
    if (this._rt.closed) return;
    const upd = this._rt.externalTelemetry.update(telemetry, (t) => this.#redact(t));
    if (upd.changed && upd.current) this.#emit((l) => l.onTicketTelemetry?.(upd.current!));
  }
  _onEnvsChanged(envs: P.EnvNodeDescriptor[]) {
    envs.filter((env) => !env.online).forEach((env) => void this._rt.computer.closeOrchestratorBrowserSessionsForEnv(env.id, false));
    this.#emit((l) => l.onEnvs?.(envs));
    S.notifySlotWaiters();
    void this._rt.ticketReconciler.queueEnvReconcile();
  }
  _notifyClusterDirty(kind: ClusterDirtyKind) {
    try {
      this._rt.onClusterDirty?.(kind);
    } catch { /* ignore */ }
  }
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
  _isLoopbackPaused(boundNodeId?: string) {
    const ctx = this._rt.clusterHostContext;
    if (!ctx || ctx.localNodeId === "local") return false;
    const owner = boundNodeId ?? ctx.legacyLocalNodeId;
    return Boolean(owner && owner !== ctx.localNodeId);
  }
  _resolveOrchestratorAgent(assistant?: P.TopicAssistant) {
    const current = this._liveSettings.model;
    const m = assistant && !assistant.mainBrain ? { ...current, defaultProvider: assistant.defaultProvider, defaultModel: assistant.defaultModel, thinkingLevel: assistant.thinkingLevel } : current;
    return resolveAgentModelAndThinking(this._rt.models, this._rt.providerId, m.defaultProvider, m.defaultModel, m.thinkingLevel, m);
  }
  _surfaceRuntimeState(audience: TS.ToolSurfaceAudience, extra: Partial<Omit<TS.ToolSurfaceRuntimeState, "audience">> = {}): TS.ToolSurfaceRuntimeState {
    const r = this._rt, bm = this.memoryRuntime.builtinMemory;
    return {
      audience, memoryEnabled: bm.isEffectiveActive(), sharedMemoryEnabled: bm.isSharedEffectiveActive(),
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
  _orchestratorExtensions(isRoot: boolean) { return TS.composeOrchestratorExtensions(this._rt.ext.orchestratorParts, { isRoot }); }
  _orchestratorTools(isRoot: boolean) {
    return this._resolveExtensionsTools(this._orchestratorExtensions(isRoot), this._surfaceRuntimeState("chat", { isRootTopic: isRoot }));
  }
  async _reconfigureAllConversations(c: Context) {
    await this._reconfigureOrchestratorConversations(c);
    await this.settingsAssistant.reconfigureActiveConversation(c);
  }
  async _reconfigureOrchestratorConversations(c: Context) {
    const r = this._rt;
    const configureOne = async (cache: WatchedTopicCache) => {
      const st = await this.harness.snapshot(S.KuloStateDoc, c), topic = st?.topics?.[cache.topicId];
      if (!topic || topic.deletedAt || topic.conversationId !== Number(cache.conversation.id) || !workspaceSpeakerEnabled(st, topic)) return;
      const isRoot = S.isActiveRootConversation(Number(cache.conversation.id), st);
      const cwd = topic.projectId ? (await this.projects.get(topic.projectId, c)).workspaceDir : r.mainWorkspaceDir;
      await cache.conversation.configure({
        ...this._resolveOrchestratorAgent(topic.assistant), extensions: this._orchestratorExtensions(isRoot),
        ...workspaceToolConfig(topic, this._orchestratorTools(isRoot)), cwd, maxTurns: ORCHESTRATOR_MAX_TURNS,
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
  async _applyAndEmitSettings(nextDoc: Settings.KuloDurableSettings, c: Context) {
    await this._applyLiveSettings(nextDoc, c);
    const view = this.getSettingsView();
    this._emitSettings(view);
    return view;
  }
  async _applyLiveSettings(nextDoc: Settings.KuloDurableSettings, c: Context) {
    const r = this._rt, upd = r.settingsStore.replace(nextDoc);
    if (!upd.applied) return;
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
    await r.specialists.checkBackgroundDestination();
    await r.topics.collaboration.refreshFollowingAgents(c);
    await this._reconfigureOrchestratorConversations(c);
    r.contextGuard.invalidateAll();
    r.topics.refreshAll();
    await this.settingsAssistant.reconfigureActiveConversation(c);
    if (r.mainBrain?.runner.isActiveForSettings()) {
      void r.mainBrain.runner.prewarm().catch(() => {});
    }
  }
  async _syncProviderImageCapabilities() {
    if (this._rt.providerManager) await this.capabilities.syncProviderImageModels(providerModelSourcesOf(this._liveSettings.model));
  }
  _syncProviderVoiceModels() { return syncHubProviderVoiceModels(this); }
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
  async _recordVoiceTranscript(topicId: string, event: Extract<P.VoiceCallEvent, { type: "transcript" }>, callId: string, cid?: number, projectScope?: string | null, callGroupId?: string, video?: boolean): Promise<boolean> {
    if (!event.final || !event.text.trim() || this._rt.closed) return false;
    const target = await this._resolveVoiceConversation(topicId, cid, true);
    if (!target) return false;
    return VC.persistVoiceTranscript({
      target, event, callId, callGroupId, video, projectScope, processUserText: async (t) => (await this.connectionManager.processText(t)).text,
      redact: (t) => this.#redact(t), refreshConversation: (id) => this._rt.topics.refreshByConversation(id),
      recordTopicActivity: (id, prev, convId) => this._rt.topics.recordTopicActivity(id, prev, convId),
    }, BG);
  }
  async _recordVoiceCallSummary(input: VoiceCallSummaryInput) {
    if (this._rt.closed || (input.turnCount < 1 && !input.facts?.length && !input.hadDelegations)) return;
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
  #storageWarningAt = -Infinity;
  async #recordEvents(envId: string, batch: P.ConnectorEventBatch) {
    try {
      return await this.assistantLedger.ingestBatch(envId, batch, (t) => this.#redact(P.redactSensitiveText(t)));
    } catch (e) {
      const now = Date.now();
      const code = e instanceof Error && "code" in e ? String(e.code) : "";
      if (/SQLITE_FULL|ENOSPC|database or disk is full|no space left on device/i.test(code + " " + String(e)) &&
          now - this.#storageWarningAt >= 60_000) {
        this.#storageWarningAt = now;
        void this._rt.quietDelivery.session({
          id: "assistant-storage-" + now, kind: "attention_required", topicId: "root", urgency: "high",
          dedupeKey: "assistant-storage", summary: "存储空间不足，未能保存新事件。请释放空间后重新同步。", createdAt: now,
        }, 0, false, false);
      }
      throw e;
    }
  }
  async _ingestInternalAssistantEvents(driverId: "home-assistant" | "lark-cli", events: P.RawConnectorEvent[], suffix: string = driverId, envId = this.envManager.localEnvId) {
    if (!events.length) return { inserted: 0, deduplicated: 0 };
    const shared = driverId === "lark-cli" && suffix.startsWith("lark-account:");
    const epoch = driverId === "home-assistant" ? (await this.harness.snapshot(AssistantDoc, BG))?.providerEpochs?.[driverId] : undefined;
    const batch: P.ConnectorEventBatch = {
      batchId: `${driverId}-${Date.now()}`, driverId, streamId: `${this._rt.androidHubId ?? "kulo-hub"}:${shared ? "account" : envId}:${suffix}`,
      sourceEpoch: epoch === undefined ? "v1" : "ha-" + epoch, cursorAfter: String(Date.now()), events,
    };
    const { inserted, deduplicatedCount } = await this.#recordEvents(envId, batch);
    if (inserted.length) {
      if (inserted.some((ev) => ev.direction === "outgoing")) {
        await this.assistantCoordinator.resolvePassiveCardsForOutgoingReply(inserted).catch(() => {});
      }
      this.assistantSorter.enqueue(inserted);
      await this._refreshAssistantActiveFlag(BG);
    }
    return { inserted: inserted.length, deduplicated: deduplicatedCount };
  }
  async _ingestConnectorBatch(envId: string, batch: P.ConnectorEventBatch): Promise<P.ConnectorBatchAck> {
    const base = { batchId: batch.batchId, driverId: batch.driverId, streamId: batch.streamId, sourceEpoch: batch.sourceEpoch, cursorAfter: batch.cursorAfter };
    if (batch.driverId === "android-notifications") {
      const env = this.envManager.getEnvDescriptor(envId);
      const android = env && P.hasAndroidNativeCapability(env) ? env.android : undefined;
      if (!env?.online || !android?.enabled || android.paused || !android.grants.includes("notifications") ||
          batch.streamId !== `android-notifications:${envId}` ||
          batch.events.some((ev) => ev.appId === "home-assistant" || ev.appId === "apple-health" || ev.appId.startsWith("lark:"))) {
        return { ...base, status: "rejected", code: "source_disabled" };
      }
      const snap = await this.harness.snapshot(AssistantDoc, BG);
      const muted = snap?.mutedApps ?? [];
      const filtered = batch.events.filter((ev) => !hasMutedAssistantApp(muted, ev.appId) && !P.isSensitiveNotificationPayload(ev));
      const { inserted } = await this.#recordEvents(envId, { ...batch, events: filtered });
      if (inserted.length) {
        if (!this._rt.assistantActive) {
          this._rt.assistantActive = true;
          void this._reconfigureOrchestratorConversations(BG).catch(() => {});
        }
        this.assistantSorter.enqueue(inserted);
      }
      return { ...base, status: "accepted" };
    }
    // Lark and Home Assistant batches originate on the Hub, never from an Env.
    if (batch.driverId !== "macos-notifications" || batch.events.some(ev =>
      ev.appId === "home-assistant" || ev.appId === "apple-health" || ev.appId.startsWith("lark:"))) {
      return { ...base, status: "rejected", code: "invalid_source" };
    }
    const snap = await this.harness.snapshot(AssistantDoc, BG);
    if (!snap?.enabled || !this.deviceConnections.acceptsNotification(envId, batch)) return { ...base, status: "rejected", code: "source_disabled" };
    const { inserted } = await this.#recordEvents(envId, { ...batch, events: batch.events.filter((ev) => !hasMutedAssistantApp(snap.mutedApps, ev.appId)) });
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
        const { originTopicId, latestReport } = tk;
        if (!this.voiceCalls.hasActiveOrPendingCallForTopic(originTopicId)) {
          this.voiceCalls.taskUpdated(originTopicId, id, "", tk.status);
          continue;
        }
        void VC.canAnnounceTicketUpdate(this.harness, tk).then((allowed) => {
          if (allowed && !r.closed) this.voiceCalls.taskUpdated(originTopicId, id, redact(latestReport.summary), tk.status);
        }).catch(() => { if (!r.closed) console.warn("Voice update authorization could not be verified."); });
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
  async discoverProviderModels(req: P.DiscoverModelsRequest) {
    return this._requireProviderManager("Current Models instance does not manage providers").discoverModels(req);
  }
  async resolveModelMetadata(req: P.ResolveModelMetadataRequest) {
    return this._requireProviderManager("Current Models instance does not manage providers").resolveModelMetadata(req);
  }
  async probeModel(draft?: P.ModelProbeRequest, signal?: AbortSignal): Promise<P.ModelProbeResult> { return probeHubModel(this, draft, signal); }
  _emitAssistantItems(rev: number, items: P.AssistantItemView[]) {
    const active = projectRightRailAssistantItems(items, Date.now());
    this.#emit((l) => l.onAssistantItems?.(rev, active));
  }
  _emitSettings(settings: P.KuloSettingsView) { this.#emit((l) => l.onSettings?.(settings)); }
  _emitPersonalBotsUpdated(accountId?: string) { this.#emit((l) => l.onPersonalBotsUpdated?.(accountId)); }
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
