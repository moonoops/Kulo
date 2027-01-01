import { loadOrInitDeviceState } from "../device-cluster-state.js";
import { DataProtection } from "../data-protection.js";
import { pauseRestoredAutomation, restorationScope } from "../data-restore-policy.js";
import { invalidatePriorApprovals } from "../restored-approvals.js";
import { syncContinuityHighwaterAfterCommit } from "../goal-convergence.js";
import { retireUnverifiedContexts } from "../topic-api-handover.js";
import { BUILTIN_MEMORY_FAILOVER_PAUSE_FILE } from "../cluster-sync-extras.js";
import { quarantineReplicaMemory } from "../native-memory-scope.js";
import { MainBrainStateDoc } from "../main-brain-state.js";
import { applySettingsWithPrimary, legacyAssistant, migrateWorkspaceModels } from "../topic-assistant.js";
import { migrateGroupRoles } from "../workspace-group-migration.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { Credential, CredentialStore, Models } from "@earendil-works/pi-ai";
import { Harness, ROOT_CONVERSATION_ID, createRegistry, type Conversation, type ConversationId, type HarnessOptions } from "@earendil-works/pi-durable";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { openDurableStorage } from "./durable-sqlite.js";
import { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { AgentConfigurationDoc, AgentConfigurationError, KuloAgentConfiguration, minimizeClientCommits } from "../agent-configuration.js";
import { AssistantDoc } from "../assistant-state.js";
import { migrateBackground } from "../specialist-models.js";
import type { SyncedProviderImageSource } from "../capabilities.js";
import { observeChatAttachmentGrants } from "../chat-attachment-deliveries.js";
import { withSpeechModels } from "../speech-stream.js";
import { closePendingSpeech } from "../speech-publication.js";
import { withKuloCompactionModels } from "../compaction-redaction.js";
import { buildAdaptiveCompactionPolicy, resolveHubConfig } from "../config.js";
import { LocalConnectionVault } from "../connection-vault.js";
import { KuloConnections } from "../connections.js";
import { syncAssistantDeviceConnections } from "../assistant-device-connections.js";
import { retireLegacyCompactionTasks } from "../context-compaction.js";
import { scrubStoredConversationSecrets, wrapRedactedStorage } from "../credential-redaction.js";
import type { ExternalClientAdminService } from "../external-agent-quotas.js";
import { modelFetch, retainEnvironmentProxy } from "../http-transport.js";
import { clearFailoverTrustGuard, hasFailoverTrustGuard, LiveSettingsStore } from "../hub-kernel-ports.js";
import { KuloIdentityFiles } from "../identity-files.js";
import { extractVideoAudioTrack } from "../media-transcode.js";
import { KuloModelConfiguration, ModelConfigurationDoc } from "../model-configuration.js";
import { resolveModelInputModalities, withNativeMediaModels } from "../model-native-media.js";
import { withRunawayGuardModels } from "../model-runaway.js";
import { withNativeToolsModels } from "../model-native-tools.js";
import { KULO_GATEWAY_PROVIDER_ID, KULO_PROVIDER_ID, modelsForCompaction, probeOpenAICompatibleGateway, withThinkingLevelModels } from "../models.js";
import { selectOrchestratorDefaultEnv } from "../env-routing-policy.js";
import { lazyProjectEnvironment } from "../projects.js";
import { assertProjectDataPolicy, KuloProjectsDoc, ProjectError, type KuloProjects } from "../projects.js";
import { API_KEY_ORIGIN_ENV, KuloProviderManager } from "../providers.js";
import * as RG from "../restart-gate.js";
import { ORCHESTRATOR_MAX_TURNS } from "../run-health-policy.js";
import { computeScrubSecretsDigest, recordScrubWatermark } from "../scrub-watermark.js";
import { SecureCredentialStore } from "../secure-provider-credentials.js";
import * as SA from "../settings-assistant.js";
import * as Settings from "../settings.js";
import { HubStateOwner } from "../state-owner.js";
import { prepareStateStorage } from "../state-storage.js";
import * as S from "../state.js";
import { cloneDurable } from "../ticket-card-view.js";
import { composeOrchestratorExtensions } from "../tool-surface.js";
import { canUseUploadSource, snapshotUploadScope } from "../upload-access.js";
import { KuloUploadStore } from "../uploads.js";
import type { SyncedVoiceModelCandidate } from "../voice-service.js";
import { VoiceInboxPolicy } from "../voice-delivery.js";
import { DEFAULT_SURFACE_IDLE_TTL_MS } from "../computer/computer-surfaces.js";
import { reconcileDispatchedConfirmations } from "./hub-confirmations.js";
import { buildHubExtensions, normalizeModelConfig, resolveAgentModelAndThinking, type KuloHubInitOptions } from "./hub-extensions.js";
import type { HubRuntime, HubRuntimeInit } from "./hub-runtime.js";
import { compact } from "./validation.js";

const BG = BACKGROUND_CONTEXT;

function buildHarnessEnvResolver(params: {
  envManager: EnvManager; mainWorkspaceDir: string; settingsStore: LiveSettingsStore; getProjects: () => KuloProjects;
}): NonNullable<HarnessOptions["env"]> {
  const { envManager: em, mainWorkspaceDir, settingsStore: ss, getProjects } = params;
  return async (target, ctx) => {
    const [sa, state] = await Promise.all([target.read.snapshot(SA.SettingsAssistantDoc, ctx), target.read.snapshot(S.KuloStateDoc, ctx)]);
    const activeSettings = SA.isActiveSettingsConversation(target.conversationId, sa);
    if (S.isOrchestratorConversation(target.conversationId, state) || activeSettings) {
      const topic = activeSettings ? undefined : state?.topics?.[state.conversationToTopic?.[String(target.conversationId)] ?? ""];
      if (topic?.deletedAt) throw new ProjectError(404, "topic_deleted", "会话已删除。");
      if (topic?.projectId) {
        const project = await getProjects().get(topic.projectId, ctx);
        return lazyProjectEnvironment(`kulo-project:${project.id}`, project.workspaceDir, async () => {
          if (!P.matchesTopicDirectory(topic, project.id, project.grantRevision)) {
            throw new ProjectError(409, "project_binding_changed", "目录授权已变更，请在话题设置中核对关联目录。");
          }
          const auth = await getProjects().ensureAuthorized(project.id, ctx);
          if (auth.grantRevision !== project.grantRevision) throw new ProjectError(409, "project_binding_changed", "目录授权已变更。");
          const envInfo = em.getEnvDescriptor(auth.deviceId), impl = auth.platform === "win32" ? path.win32 : path.posix;
          const baseScratch = auth.scratchRoot ?? impl.join(envInfo?.rootDir ?? impl.dirname(auth.workspaceDir), "scratch");
          const worker = em.createWorkerExecutionEnv(auth.deviceId, auth.workspaceDir, {
            scratchDir: impl.join(baseScratch, `reader-${Number(target.conversationId)}`),
            projectId: auth.id, grantRevision: auth.grantRevision, readOnly: activeSettings, executionKey: `orchestrator-topic:${topic.id}`,
          });
          if (worker.id !== P.workerEnvironmentId(auth.deviceId, worker.cwd)) {
            throw new ProjectError(409, "target_device_conflict", "当前执行设备与目录所在设备不一致，未执行。");
          }
          return worker;
        });
      }
      const sel = selectOrchestratorDefaultEnv({
        listEnvs: () => em.listEnvs(), localEnvId: em.localEnvId, isLocalEnv: (id) => em.isLocalEnv(id),
        pickDefaultEnvId: () => em.pickDefaultEnvId(),
        targetCwd: target.cwd, mainWorkspaceDir, topicTargetDeviceId: topic?.targetDeviceId, activeSettings, hubTrustMode: ss.getExecutionTrustMode(),
      });
      if (!sel) return undefined;
      // Prompt preparation must never start an execution backend. Pin this
      // default for callers without a tool task; chat tools bind at call time.
      const id = sel.activeEnvId ?? sel.candidateEnv.id;
      const expected = P.commandEnvironmentId(id, em.localEnvId);
      return lazyProjectEnvironment(expected, sel.cwd, async () => {
        const bound = em.createExecutionEnv(id, sel.cwd, activeSettings ? { sandboxed: true, readOnly: true } : {});
        if (bound.id !== expected) throw new ProjectError(409, "target_device_conflict", "执行设备已变化，未执行。");
        return bound;
      });
    }
    const scope = S.resolveTicketExecutionScope(state, target.conversationId), tk = scope?.ticket;
    if (!tk || tk.status !== "running" || tk.executionDomain === "android") return undefined;
    const stagedCwd = S.getActiveStagedCwd(tk);
    if (!tk.externalExecution && tk.workspaceStaging?.mode === "staged" && !stagedCwd) {
      throw new Error(`Isolated staged workspace for ticket '${tk.id}' is not prepared yet.`);
    }
    const frozen = state?.ticketExecutionModes?.[tk.id];
    return em.createWorkerExecutionEnv(tk.envId, stagedCwd ?? (target.cwd ?? tk.workspaceDir), {
      scratchDir: tk.scratchDir, projectId: tk.projectId, grantRevision: tk.grantRevision, readOnly: scope?.readOnly, executionKey: tk.id,
      ...(frozen?.runEpoch === tk.runEpoch ? { executionMode: frozen.mode } : {}),
      ...(stagedCwd && !tk.externalExecution ? { stagedTaskId: tk.id } : {}),
    });
  };
}

export function createConfigServices(d: {
  rt: HubRuntime; harness: Harness; envManager: EnvManager; credentialStore: CredentialStore;
  providerManager: KuloProviderManager | null; projects: KuloProjects;
  getExternalClientAdmin: () => ExternalClientAdminService; redact: (t: string) => string; rememberSecrets: (v: readonly string[]) => void;
}) {
  const { rt, harness, envManager: em, providerManager: pm, redact } = d;
  const settings = () => rt.getSettingsView(), providers = () => rt.listProviders(), bcastCaps = () => rt._broadcastCapabilities();
  const modelConfiguration = new KuloModelConfiguration({
    harness, settings, providers, redact, rememberSecrets: d.rememberSecrets,
    discover: (r) => rt.discoverProviderModels(r), probe: (r, s) => rt.probeModel(r, s),
    resolveMetadata: (r) => rt.resolveModelMetadata(r), onChanged: bcastCaps,
    hasSavedProviderKey: async (id, url) => Boolean(await pm?.resolveProbeApiKey(id, url)),
    saveProvider: async ({ provider, expectedSettingsRevision, defaultModelId, apiKey, operationKey, fingerprint, commit }) => {
      let prevCred: Credential | undefined, wroteCred = false;
      const origin = new URL(provider.baseUrl).origin;
      const nextDoc = await harness.commit(async (tx) => {
        const doc = await tx.doc(Settings.KuloSettingsDoc), ops = await tx.doc(ModelConfigurationDoc);
        const prior = ops.commits?.[operationKey];
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new Settings.SettingsUpdateError(409, "此模型保存标识已用于另一份配置。");
          return cloneDurable(doc) as Settings.KuloDurableSettings;
        }
        const model = {
          ...cloneDurable(doc.model), customProviders: [...(doc.model.customProviders ?? []).filter((i) => i.id !== provider.id), provider],
          ...(defaultModelId ? { defaultProvider: provider.id, defaultModel: defaultModelId, mainBrain: undefined } : {}),
        };
        await applySettingsWithPrimary(tx, doc, "model", expectedSettingsRevision, model);
        if (apiKey) {
          await d.credentialStore.modify(provider.id, async (cur) => {
            prevCred = cur;
            wroteCred = true;
            return { type: "api_key", key: apiKey, env: { ...(cur?.type === "api_key" ? cur.env : undefined), [API_KEY_ORIGIN_ENV]: origin } };
          });
        }
        if (!ops.commits) ops.commits = {};
        ops.commits[operationKey] = cloneDurable(commit);
        return cloneDurable(doc) as Settings.KuloDurableSettings;
      }, BG).catch(async (cause: unknown) => {
        if (wroteCred) {
          await d.credentialStore.modify(provider.id, async (cur) =>
            cur?.type === "api_key" && cur.key === apiKey && cur.env?.[API_KEY_ORIGIN_ENV] === origin ? prevCred : cur);
        }
        throw cause;
      });
      return rt._applyAndEmitSettings(nextDoc, BG);
    },
  });

  const agentConfiguration = new KuloAgentConfiguration({
    harness, settings, envs: () => em.listEnvs(), redact,
    projects: async () => (await d.projects.list(BG)).map((pr) => ({ id: pr.id, name: pr.name, envId: pr.deviceId })),
    request: (id, req) => id === P.HUB_REMOTE_ENV_ID ? rt.remoteAgents.request(req) : em.requestExternalAgent(id, req),
    verifyRoundtrip: (draft, nonce, guard) => d.getExternalClientAdmin().verifyRoundtrip(draft, nonce, guard),
    syncClientSettings: async () => {
      const doc = await harness.snapshot(Settings.KuloSettingsDoc, BG);
      if (doc && doc.revisions.roles !== rt._rt.settingsStore.get().revisions.roles) {
        await rt._applyAndEmitSettings(cloneDurable(doc) as Settings.KuloDurableSettings, BG);
      }
    },
    saveClient: async ({ client, expectedRevision, operationKey, fingerprint, commit, intent }) =>
      rt._applyAndEmitSettings(await harness.commit(async (tx) => {
        const doc = await tx.doc(Settings.KuloSettingsDoc), ops = await tx.doc(AgentConfigurationDoc);
        const prior = ops.clientCommits?.[operationKey];
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new Settings.SettingsUpdateError(409, "此保存标识已用于另一份客户端连接配置。");
          if (doc.revisions.roles !== prior.expectedRevision + 1) throw new AgentConfigurationError(409, "agent_settings_changed", "原连接验证记录已过期，请读取最新配置。");
        } else {
          Settings.applyExternalClientUpdate(doc, expectedRevision, client.id, client, "连接外部客户端（" + client.kind + "）");
          // Old v1 documents lack this bucket. Write through the document after initializing it.
          ops.clientCommits ??= {};
          ops.clientCommits[operationKey] = cloneDurable(commit);
          // Only the last committed revision can be recovered by a fresh command.
          ops.pendingClient = { key: operationKey, intent };
        }
        return cloneDurable(doc) as Settings.KuloDurableSettings;
      }, BG), BG),
  });
  return { modelConfiguration, agentConfiguration };
}

export function providerModelSourcesOf(m: Settings.KuloDurableSettings["model"]): SyncedProviderImageSource[] {
  const gw = m.gatewayDisabled !== true && m.baseUrl?.trim() && m.gatewayModels?.length
    ? [compact({ id: KULO_GATEWAY_PROVIDER_ID, name: "Kulo Gateway", baseUrl: m.baseUrl, api: m.apiMode, vertexProject: m.vertexProject, vertexLocation: m.vertexLocation, models: m.gatewayModels })]
    : [];
  return [...gw, ...(m.customProviders ?? []).map((cp) => compact({
    id: cp.id, name: cp.name, baseUrl: cp.baseUrl, api: cp.api, preset: cp.preset, vertexProject: cp.vertexProject, vertexLocation: cp.vertexLocation, models: cp.models,
  }))];
}

export async function syncHubProviderVoiceModels(rt: HubRuntime): Promise<void> {
  const pm = rt._rt.providerManager;
  if (!pm) return;
  const out: SyncedVoiceModelCandidate[] = [];
  for (const src of providerModelSourcesOf(rt._rt.settingsStore.get().model)) {
    const authenticated = Boolean(await pm.resolveProbeApiKey(src.id, src.baseUrl));
    for (const m of src.models as P.CustomModelConfig[]) {
      const purpose = P.inferModelPurpose(m);
      if (purpose !== "asr" && purpose !== "tts" && purpose !== "live") continue;
      out.push(compact({
        purpose, providerId: src.id, modelId: m.id, authenticated,
        protocolAdapter: m.protocolAdapter ?? P.defaultProtocolAdapterForModel(purpose, m.id, src.api as P.CustomProviderApi, src.preset),
        preset: src.preset, voices: m.voices?.length ? m.voices : undefined,
      }));
    }
  }
  await rt.voice.syncProviderModels(out);
  rt.memoryRuntime.builtinMemory.rawRag.onProvidersChanged();
}

export async function migrateHubNativeSearchPlan(rt: HubRuntime, plan: { providerId: string; modelId: string; enabled: boolean }): Promise<boolean> {
  let available = true;
  const next = await rt.harness.commit(async (tx) => {
    const doc = await tx.doc(Settings.KuloSettingsDoc);
    const model = cloneDurable(doc.model) as Settings.KuloDurableSettings["model"];
    let list = plan.providerId === KULO_GATEWAY_PROVIDER_ID ? model.gatewayModels
      : model.subscriptionModels?.[plan.providerId] ?? model.customProviders?.find((p) => p.id === plan.providerId)?.models;
    let sel = list?.find((i) => i.id === plan.modelId);
    if (sel?.nativeTools?.webSearch !== undefined) return undefined;
    if (!sel) {
      const reg = rt._rt.models.getModel(plan.providerId, plan.modelId);
      if (!reg) {
        available = false;
        return undefined;
      }
      sel = compact({
        id: reg.id, name: reg.name, reasoning: reg.reasoning, contextWindow: reg.contextWindow,
        maxInputTokens: (reg as { maxInputTokens?: number }).maxInputTokens,
        maxTokens: reg.maxTokens, thinkingLevelMap: reg.thinkingLevelMap ? { ...reg.thinkingLevelMap } : undefined,
      });
      if (!list) {
        if (plan.providerId === KULO_GATEWAY_PROVIDER_ID) {
          if (!model.gatewayModels) model.gatewayModels = [];
          list = model.gatewayModels;
        } else {
          if (!model.subscriptionModels) model.subscriptionModels = {};
          if (!model.subscriptionModels[plan.providerId]) model.subscriptionModels[plan.providerId] = [];
          list = model.subscriptionModels[plan.providerId]!;
        }
      }
      list.push(sel);
    }
    sel.nativeTools = { ...sel.nativeTools, webSearch: plan.enabled };
    Settings.applySettingsBlockUpdate(doc, "model", doc.revisions.model, model);
    return cloneDurable(doc) as Settings.KuloDurableSettings;
  }, BG);
  if (next) await rt._applyLiveSettings(next, BG);
  return available;
}

export async function probeHubModel(rt: HubRuntime, draft?: P.ModelProbeRequest, signal?: AbortSignal): Promise<P.ModelProbeResult> {
  const saved = normalizeModelConfig(rt._rt.settingsStore.get().model), pid = draft?.providerId?.trim();
  if (!pid) return probeOpenAICompatibleGateway(saved, draft, signal);
  const custom = saved.customProviders.find((p) => p.id === pid), gw = pid === KULO_GATEWAY_PROVIDER_ID;
  if (!gw && !custom) throw new Settings.SettingsUpdateError(400, "未找到要检测的 API 连接。");
  const conn = custom ?? { baseUrl: saved.baseUrl, api: saved.apiMode, vertexProject: saved.vertexProject, vertexLocation: saved.vertexLocation };
  const apiKey = draft?.apiKey?.trim() ? undefined : await rt._rt.providerManager?.resolveProbeApiKey(pid, draft?.baseUrl?.trim() || conn.baseUrl);
  return probeOpenAICompatibleGateway(saved, draft, signal, {
    baseUrl: conn.baseUrl, api: conn.api, apiKey,
    model: gw ? saved.defaultModel : custom?.models[0]?.id || (saved.defaultProvider === pid ? saved.defaultModel : ""),
    vertexProject: conn.vertexProject, vertexLocation: conn.vertexLocation,
  });
}

function resolveProtectedRuntimePaths(): string[] {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), root = path.resolve(dir, "../../.."), kind = path.basename(dir);
  return [
    path.join(root, "node_modules"),
    ...["hub", "env", "cli", "protocol"].flatMap((n) => [path.join(root, "packages", n, kind), path.join(root, "packages", n, "node_modules")]),
    ...["hub/native", "env/native", "hub/scripts", "env/scripts", "hub/dist/kulo-native-applications"].map((p) => path.join(root, "packages", p)),
  ];
}

interface StartupOpts {
  voiceInbox: VoiceInboxPolicy;
  rootConversation: Conversation; bootGate: RG.BootGateStartResult; bootWasFailover: boolean; unverifiedRestore?: boolean;
  activeRootConvId: number; hasCustomStorage: boolean;
  computeMemScrubDigest: () => Promise<string | undefined>; isKnownSecret: (t: string) => boolean;
}

async function completeStartup(hub: HubRuntime, ctx: Context, o: StartupOpts): Promise<void> {
  const rt = hub._rt, redact = (t: string) => hub.connectionManager.redact(t);
  const [asst, hasLedger] = await Promise.all([
    hub.harness.snapshot(AssistantDoc, ctx), hub.assistantLedger.hasAnyRecords(), observeChatAttachmentGrants(hub.harness, hub.uploads, ctx),
    rt.ticketBoard.open(hub.harness, () => {
      if (rt.closed) return;
      try {
        hub._refreshTicketState();
      } catch (e) {
        console.error("[KuloTickets]", redact(e instanceof Error ? e.message : String(e)));
      }
    }, ctx),
    hub.skills.initialize(),
    hub.capabilities.initialize().then(async () => {
      rt.computer.setInitialSettings((await hub.capabilities.computerUseSettings()).computerUse);
      await rt.computer.hydratePersistedSurfaces(ctx);
      await hub._syncProviderImageCapabilities();
    }),
    hub.search.initialize().then(async () => {
      rt.webSearchAvailable = (await hub.search.snapshot()).plans.some((p) => p.enabled && p.status !== "needs_auth");
    }),
    hub.voice.initialize({ prepareAsr: false }).then(async () => {
      await syncHubProviderVoiceModels(hub);
      rt.ttsEnabled = (await hub.voice.snapshot()).tts.enabled;
    }),
  ]);
  rt.assistantActive = Boolean(asst?.enabled || asst?.spark?.enabled || asst?.homeAssistant?.enabled || asst?.lark?.enabled || hasLedger);
  await rt.specialists.start();
  await hub.larkConnector.start();
  [hub.ambientModel.start(), hub.homeAssistant.start(), hub.remoteAgents.start(), hub.assistantSorter.recoverUndigested(), hub.assistantLedger.pruneExpiredBodies()]
    .forEach((bg) => void bg.catch(() => {}));
  await hub.deviceConnections.migrateNotifications(Boolean(asst?.enabled), asst?.mutedApps ?? [], asst?.notificationDevicesBound);
  await rt.topics.ensureTopicWatched("root", o.rootConversation, ctx);
  await rt.mainArchive.finalizeMainArchive(ctx).catch((e: unknown) => console.warn("[KuloMainArchive] Startup finalize deferred", e));

  const [unfinished, st] = await Promise.all([hub.harness.inspect(ctx), hub.harness.snapshot(S.KuloStateDoc, ctx)]);
  await o.voiceInbox.observe(hub.harness, new Set(unfinished.submissions.filter(s => s.status === "queued").map(s => s.conversationId)), ctx);
  const activeConvs = new Set(unfinished.submissions.map((s) => Number(s.conversationId)));
  for (const topic of Object.values(st?.topics ?? {})) {
    if (!topic.deletedAt && topic.title) rt.topics.setCachedTitle(topic.id, topic.title);
    if (topic.deletedAt || !activeConvs.has(topic.conversationId) || rt.topics.hasCache(topic.id)) continue;
    const conv = await hub.harness.conversation(topic.conversationId as ConversationId, ctx);
    if (conv) await rt.topics.ensureTopicWatched(topic.id, conv, ctx);
  }
  await hub._reconfigureOrchestratorConversations(ctx);

  const inspections = await RG.inspectBuiltInTicketsForRestartGate(hub.harness, st, ctx);
  await hub.harness.commit(async (tx) => {
    const state = await tx.doc(S.KuloStateDoc);
    for (const tk of Object.values(state.tickets)) {
      if (tk.deliveryClaim === "inline_waiting") tk.deliveryClaim = "escalated";
      if (tk.status !== "running" && tk.status !== "pausing") continue;
      if (tk.externalExecution) {
        if (!state.slots.holders.includes(tk.id)) state.slots.holders.push(tk.id);
        continue;
      }
      const insp = inspections.get(tk.id), now = Date.now();
      const dec = RG.evaluateTicketRestartAutoResume({
        ticket: tk, oldEpoch: tk.runEpoch, wasGracefulRestart: o.bootGate.wasGracefulRestart, bootWasFailover: o.bootWasFailover,
        crashLoopTripped: o.bootGate.crashLoopTripped, executedTools: insp?.executedTools,
        historyVerified: insp?.historyVerified ?? false, hasActiveSubagents: insp?.hasActiveSubagents ?? false, redact,
      });
      tk.runEpoch++;
      S.transitionTicketStatus(tk, "pausing", now);
      RG.applyTicketRestartDecision(tk, dec, now, redact);
      tk.cleanupPending = true;
      if (!state.slots.holders.includes(tk.id)) state.slots.holders.push(tk.id);
    }
  }, ctx);
  await RG.preAbortFencedWorkerTasks(hub.harness, st, unfinished, inspections, ctx);
  if (o.bootWasFailover || o.bootGate.crashLoopTripped) {
    await RG.abortActiveOrchestratorConversationsBeforeResume(hub.harness, st, unfinished, o.activeRootConvId, ctx);
    await hub.sideQuestions.interruptActiveOnFailover(ctx);
  }
  await Promise.all([
    hub.projects.reconcileCancellations(ctx).then(() => rt.ticketReconciler.queueWaitReconcile()),
    retireLegacyCompactionTasks(hub.harness, ctx), rt.chat.recoverChatAttachments(ctx), hub.assistantCoordinator.start(ctx),
  ]);
  rt.recovering = false;
  // Recovery fence is lifted while the harness is still paused: wake pending
  // media and Env waits now so run epochs advance before boot returns without
  // racing callers that attach Env handlers immediately after openHubRuntime.
  await rt.ticketReconciler.queueWaitReconcile();
  await rt.ticketReconciler.queueEnvReconcile();
  await rt.quietDelivery.start(Boolean(o.unverifiedRestore));
  await rt.chat.inputWindow.recover(Boolean(o.unverifiedRestore || o.bootWasFailover || o.bootGate.crashLoopTripped));
  await rt.chat.members.recover(o.bootWasFailover || o.bootGate.crashLoopTripped);
  await rt.chat.inbox.recover(o.bootWasFailover || o.bootGate.crashLoopTripped);
  await rt.superagent.reconcileStartup({ unverifiedReplica: o.unverifiedRestore }, ctx);
  // `appleHealth.start` runs after `rt.recovering = false` (`canWrite()`) and its `onReady` hook reconciles pending health reminders once ready.
  await Promise.all([
    hub.appleHealth.start(asst?.appleHealth, asst?.appleHealthExt), hub.mainCheckins.reconcile(ctx),
    rt.checkBackRuntime.start(ctx), rt.reconcileOwnerWakes(ctx),
    reconcileDispatchedConfirmations(hub, ctx), rt.failureRecovery.startLegacyRecovery(ctx),
    hub.mediaJobs.start(), hub.personality.start(),
  ]);
  await syncAssistantDeviceConnections(hub);
  await rt.capAssembly?.livingSummary.migrateLegacy();
  const memDigest = await o.computeMemScrubDigest();
  rt.memScrubDigest = memDigest;
  await Promise.all([
    rt.topics.startTitles(ctx), hub.settingsAssistant.start(), rt.mediaDelivery.reconcilePendingRelays(),
    rt.topics.archiveInactiveTopics(ctx), hub.sideQuestions.start(ctx),
    hub.memoryRuntime.start({ hasCustomStorage: o.hasCustomStorage, isKnownSecret: o.isKnownSecret, ...(memDigest ? { watermark: { secretsDigest: memDigest } } : {}) }),
  ]);
  await rt.superagent.startPersonalFollowups(Boolean(o.unverifiedRestore));
  rt.topics.startAutoArchive();
  if (!rt.uploadCleanupTimer && !rt.closed) {
    rt.uploadCleanupTimer = setInterval(() => {
      if (!rt.closed) void hub.uploads.cleanupAllAsync().catch((e) => console.warn("[KuloUploads] Periodic upload cleanup failed", e));
    }, 60 * 60_000);
    rt.uploadCleanupTimer.unref?.();
  }
  rt.watchdog.start();
  rt.bootCompleted = true;
  hub.harness.resume();
}

export async function closeHubRuntime(hub: HubRuntime, ctx: Context): Promise<void> {
  const rt = hub._rt, errors: unknown[] = [];
  rt.acceptingNewWork = false;
  const finish = async (work: () => unknown) => {
    try {
      await work();
    } catch (e) {
      errors.push(e);
    }
  };
  rt.quietDelivery.close(); rt.chat.inputWindow.close(); rt.chat.inbox.close(); await rt.chat.members.close(); closePendingSpeech(hub.harness);
  await finish(() => hub.voiceCalls.close());
  rt.closed = true;
  rt.ext.runHealth.close();
  hub.externalClientQuotas.close();
  rt.externalClientAdmin.clearReceipts();
  hub.releaseHandoverBarrier();
  await finish(() => rt.clusterCloseHook?.());
  rt.inlineWaiters.notifyAll();
  await rt.computer.closeAll(true);
  if (rt.cleanupRetryTimer) clearTimeout(rt.cleanupRetryTimer);
  rt.cleanupRetryTimer = null;
  rt.watchdog.stopTimer();
  rt.topics.stopAutoArchiveTimer();
  if (rt.uploadCleanupTimer) clearInterval(rt.uploadCleanupTimer);
  rt.uploadCleanupTimer = null;
  const closeables: Array<{ close: () => unknown } | undefined> = [
    rt.ticketBoard, hub.sideQuestions, rt.mainBrain, hub.memoryRuntime, rt.specialists, hub.mainCheckins, rt.superagent, rt.checkBackRuntime, hub.appleHealth,
    rt.customizationInstance, hub.voice, hub.mcpApps, hub.larkConnector, hub.homeAssistant, hub.assistantSorter,
    hub.assistantCoordinator, hub.assistantProactiveWake, hub.ambientModel, hub.assistantLedger,
    hub.personality, hub.mediaJobs, rt.mediaDelivery, hub.remoteAgents,
  ];
  for (const svc of closeables) {
    if (svc) await finish(() => svc.close());
  }
  const teardownSteps = [
    rt.closeHealthBridge, () => hub.connectionManager.closeAsync(),
    () => hub.envManager.setConnectorHandlers(undefined), () => hub.haLanAudio.clear(), () => rt.topics.closeTitles(),
    () => rt.topics.drainPendingActivity(), ...rt.watchdog.drainDetachers(),
    () => hub.settingsAssistant.close(),
  ];
  for (const step of teardownSteps) {
    await finish(step);
  }
  await rt.topics.stopAllWatches(finish);
  await finish(() => rt.delivery.close());
  await finish(() => syncContinuityHighwaterAfterCommit(hub.harness, hub.config.stateDir, Date.now(), withoutAbortSignal(ctx)));
  await finish(() => hub.dataProtection?.captureLatestScope(() => hub.harness.commit(restorationScope, withoutAbortSignal(ctx))));
  await finish(() => hub.harness.close(withoutAbortSignal(ctx)));
  for (const tail of [() => hub.history.close(), () => hub.envManager.close(), () => hub.search.close(), () => rt.releaseProxy()]) {
    await finish(tail);
  }
  if (rt.bootCompleted && errors.length === 0) {
    if (!rt.hasCustomStorage) {
      const kuloDb = path.join(hub.config.stateDir, "kulo.sqlite");
      const memDb = hub.memoryRuntime.isScrubClean() ? path.join(hub.config.stateDir, "memory.sqlite") : undefined;
      if (rt.kuloScrubDigest && rt.kuloScrubDigest === rt.memScrubDigest && memDb) recordScrubWatermark(hub.config.stateDir, [kuloDb, memDb], rt.kuloScrubDigest);
      else {
        if (rt.kuloScrubDigest) recordScrubWatermark(hub.config.stateDir, [kuloDb], rt.kuloScrubDigest);
        if (rt.memScrubDigest && memDb) recordScrubWatermark(hub.config.stateDir, [memDb], rt.memScrubDigest);
      }
    }
    const hc = rt.clusterHostContext;
    const nodeId = hc?.localNodeId && hc.localNodeId !== "local" ? hc.localNodeId : RG.resolveBootGateLocalNodeId(hub.config.stateDir, hub.config.localEnvId);
    await finish(() => RG.recordGracefulShutdown(hub.config.stateDir, nodeId, rt.bootGate.bootId));
  }
  await finish(() => hub.dataProtection?.close());
  await finish(() => rt.stateOwner.close());
  if (errors.length) throw new AggregateError(errors, "关闭 Kulo 时部分资源未能正常退出。");
}

export async function openHubRuntime<T extends HubRuntime>(init: KuloHubInitOptions, ctx: Context, createRuntime: (p: HubRuntimeInit) => T): Promise<T> {
  const releaseProxy = retainEnvironmentProxy();
  let dataProtection: DataProtection | undefined;
  let stateOwner: HubStateOwner | undefined, hostRef: T | null = null;
  let partialEnv: EnvManager | undefined, partialCm: KuloConnections | undefined, closePartialStorage: (() => Promise<void>) | undefined;
  try {
    const config = resolveHubConfig(init.config);
    if (init.startEnvBridge === false && config.enableLocalEnv) throw new Error("启用本地执行时需要 Env 连接。");
    stateOwner = HubStateOwner.acquire(config.stateDir);
    if (!init.storage) dataProtection = await DataProtection.open(config.stateDir, init.dataProtection);
    const bootGate = RG.recordBootStart(config.stateDir, RG.resolveBootGateLocalNodeId(config.stateDir, config.localEnvId));
    if (!init.storage) await prepareStateStorage(config.stateDir);

    const vault = init.connectionVault ?? init.connectionManager?.localVault ?? new LocalConnectionVault({
      stateDir: config.stateDir, keyStore: init.dataProtection !== true ? init.dataProtection?.keyStore : undefined,
    });
    const cm = init.connectionManager ?? new KuloConnections({ stateDir: config.stateDir, vault });
    partialCm = cm;
    await cm.initialize();

    const credStore = init.credentialStore ?? new SecureCredentialStore({
      vault, legacyPath: path.join(config.stateDir, "credentials.json"), onSecrets: (v) => cm.rememberSecrets(v),
    });
    if (credStore instanceof SecureCredentialStore) await credStore.initialize();

    const redact = (t: string) => cm.redact(t), isKnownSecret = (t: string) => cm.containsKnownSecret(t);
    const sealing = { vault, rememberSecrets: (v: readonly string[]) => cm.rememberSecrets(v), isKnownSecret };
    const scrubDigest = !init.storage ? await computeScrubSecretsDigest(cm.knownSecrets, vault) : undefined;
    if (!init.storage) {
      await scrubStoredConversationSecrets(config.stateDir, redact, {
        ...sealing, ...(scrubDigest ? { watermark: { secretsDigest: scrubDigest } } : {}),
        processUserText: (t, rid) => cm.processText(t, { requestId: rid }),
      });
    }

    const mainWorkspaceDir = path.resolve(config.localEnvRoot ?? path.join(config.stateDir, "workspace"));
    const defaultIdentityDir = path.resolve(config.identityDir), protectedRuntime = resolveProtectedRuntimePaths();
    const uploads = new KuloUploadStore(path.join(config.stateDir, "uploads"));
    uploads.cleanupAll();
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.mkdirSync(mainWorkspaceDir, { recursive: true });
    fs.mkdirSync(defaultIdentityDir, { recursive: true, mode: 0o700 });

    const ss = new LiveSettingsStore(config, defaultIdentityDir);
    const em = new EnvManager({
      enableLocal: config.enableLocalEnv, ...compact({ localEnvId: config.localEnvId }),
      localRootDir: mainWorkspaceDir, localName: config.localEnvName, authToken: config.authToken,
      envTokens: config.envTokens, workerEnvIds: config.workerEnvIds,
      getProtectedPaths: () => [
        config.stateDir, config.identityDir, ...(config.extraProtectedPaths ?? []), ...(config.managedProgramPaths ?? []), ...protectedRuntime,
        ...ss.getProtectedSettingsPaths(), path.resolve(".env"),
      ],
      managedInstallation: Boolean(config.managedProgramPaths?.length),
      getCoreProtectedPaths: () => ss.getCoreProtectedPaths(), getBlockedEnvNames: () => ss.getBlockedSecretEnvNames(),
      onChange: (envs) => hostRef?._onEnvsChanged(envs),
    });
    partialEnv = em;

    const pm = init.models ? null : new KuloProviderManager({ stateDir: config.stateDir, credentials: credStore });
    await Promise.all([init.startEnvBridge === false ? undefined : em.start(), pm?.restoreOfflineCache()]);
    const providerId = init.providerId ?? (init.models ? KULO_PROVIDER_ID : KULO_GATEWAY_PROVIDER_ID);
    const authorizeNativeMedia = async (assetId: string, cid: number | undefined) => {
      if (cid === undefined || !hostRef) return null;
      const loaded = uploads.getUpload(assetId);
      if (!loaded || loaded.record.internalOnly || !loaded.record.referenceScopes?.includes(`conversation:${cid}`)) return null;
      try {
        const scope = await snapshotUploadScope(hostRef.harness, BG);
        return canUseUploadSource(scope, loaded.record) === false ? null : loaded;
      } catch {
        return null;
      }
    };
    const images = await createNodePiImages();
    const identityFiles = new KuloIdentityFiles(
      () => ({ directory: ss.getIdentityDir(), directoryRevision: ss.getIdentityDirectoryRevision() }),
      { getLanguage: () => ss.getLanguage(), managedDirectory: defaultIdentityDir },
    );

    const ext = buildHubExtensions({
      config, mainWorkspaceDir, envManager: em, uploads, connectionManager: cm, settingsStore: ss, images,
      orchestratorBrowserIdleMs: init.orchestratorBrowserIdleMs ?? DEFAULT_SURFACE_IDLE_TTL_MS, getHost: () => hostRef,
    });
    const turns = ext.turns;
    const getNativeTools = (prov: string, id: string) => {
      if (pm && !pm.isOfficialNativeSearchAllowed(prov)) return undefined;
      const mc = ss.getModel();
      return (prov === KULO_GATEWAY_PROVIDER_ID ? mc.gatewayModels?.find((m) => m.id === id)
        : mc.subscriptionModels?.[prov]?.find((m) => m.id === id) ?? mc.customProviders?.find((p) => p.id === prov)?.models.find((m) => m.id === id))?.nativeTools;
    };
    const nativeModels: Models = withNativeMediaModels(
      withNativeToolsModels(
        withThinkingLevelModels(turns.models(init.models ?? pm!.models)),
        {
          fetch: modelFetch,
          getNativeTools,
        },
      ),
      {
        uploads, fetch: modelFetch,
        getModalities: (model) => resolveModelInputModalities({
          providerId: model.provider, modelId: model.id, api: model.api, fallbackInput: model.input,
          modelConfig: ss.getModel(), lookupMetadata: (id, hints) => pm?.metadataRegistry.lookup(id, hints),
        }),
        authorizeAttachment: authorizeNativeMedia,
        resolveUploadApiKey: (model) => pm?.resolveProbeApiKey(model.provider, model.baseUrl),
        transcribeAudioFallback: async (assetId, cid, signal) => {
          const loaded = await authorizeNativeMedia(assetId, cid);
          if (!loaded || !hostRef) return undefined;
          const asr = (await hostRef.voice.snapshot()).asr;
          if (!asr.enabled) return undefined;
          if (loaded.record.kind === "video" && asr.source !== "provider" && asr.status !== "ready") return undefined;
          let targetPath = loaded.filePath;
          let tmpPath: string | undefined;
          if (loaded.record.kind === "video") {
            const track = await extractVideoAudioTrack(loaded.filePath, {
              signal, cacheKey: loaded.record.sha256 || `${loaded.record.id}:${loaded.record.size}`,
            });
            if (!track) return undefined;
            tmpPath = path.join(os.tmpdir(), `kulo-video-asr-${randomUUID()}.mp3`);
            fs.writeFileSync(tmpPath, track.bytes, { mode: 0o600 });
            targetPath = tmpPath;
          }
          try {
            const raw = await hostRef.voice.transcribe(targetPath, signal);
            const text = (await cm.processText(raw)).text.trim();
            if (!text) return undefined;
            if (loaded.record.kind === "audio") {
              uploads.saveTranscript(assetId, { text, status: "ready" });
              hostRef._rt.topics.refreshAll();
            }
            return text;
          } finally {
            if (tmpPath) fs.rmSync(tmpPath, { force: true });
          }
        },
      },
    );
    const models = withRunawayGuardModels(nativeModels, {
      redact, linkAttempt: turns.linkAttempt, nativeToolsEnabled: model => !!getNativeTools(model.provider, model.id)?.webSearch,
    });
    pm?.syncProviders(config.model, config.roles);

    const rawStorage = init.storage ?? (await openDurableStorage(path.join(config.stateDir, "kulo.sqlite")));
    closePartialStorage = () => rawStorage.close(BG);
    const storage = wrapRedactedStorage(rawStorage, redact, { ...sealing, onCommit: () => {
      dataProtection?.invalidateLatestScope();
      if (hostRef) ext.revalidateArchives(hostRef.harness);
      hostRef?._notifyClusterDirty("sqlite");
    } });
    const registry = createRegistry();
    ext.allExtensions.forEach((e) => registry.install(e));

    const voiceInbox = new VoiceInboxPolicy();
    const harness = await Harness.open(storage, {
      models: withKuloCompactionModels(withSpeechModels(models), redact, true), registry, identity: { attribution: null },
      settings: () => ({
        toolExecution: "parallel", steeringMode: "all", followUpMode: voiceInbox.followUpMode,
        compaction: buildAdaptiveCompactionPolicy(ss.getCompactionConfig(), modelsForCompaction(models, ss.getModel())),
        progress: { partialIntervalMs: 80, outputIntervalMs: 120, persistWithinMs: 1_000 },
      }),
      env: buildHarnessEnvResolver({ envManager: em, mainWorkspaceDir, settingsStore: ss, getProjects: () => hostRef!.projects }),
      onReport: (r) => {
        if (r.kind === "storage_failed" || r.kind === "task_faulted" || r.kind === "extension_error" || r.kind === "host_error") {
          console.error(`[KuloHub:${r.kind}]`, redact(r.error instanceof Error ? r.error.message : String(r.error)));
        }
      },
    }, ctx);
    closePartialStorage = () => harness.close(BG);
    // A future or restored database may require guarantees this Hub cannot offer.
    // Stop before resuming jobs, creating a replica or exposing an older client to private data.
    const projects = await harness.snapshot(KuloProjectsDoc, ctx);
    for (const p of Object.values(projects?.projects ?? {})) assertProjectDataPolicy(p.dataPolicy);

    const hasGwCred = Boolean(await credStore.read(KULO_GATEWAY_PROVIDER_ID)), failover = hasFailoverTrustGuard(config.stateDir);
    let unverifiedRestore = false;
    let legacySorter: P.TopicAssistant | undefined;
    const hydrated = await harness.commit(async (tx) => {
      const stateDoc = await tx.doc(S.KuloStateDoc), doc = await tx.doc(Settings.KuloSettingsDoc);
      const existing = Boolean(doc.initialized);
      if (dataProtection?.restored) unverifiedRestore = !dataProtection.latestScope || dataProtection.latestScope !== await restorationScope(tx);
      Settings.hydrateSettingsFromConfig(doc, config, { hasGatewayCredential: hasGwCred });
      if (dataProtection?.restored) await pauseRestoredAutomation(tx, unverifiedRestore);
      if (failover || dataProtection?.restored) await invalidatePriorApprovals(tx, dataProtection?.restored ? "restore" : "failover");
      if ((failover || dataProtection?.restored) && doc.executor.executionTrustMode === "trusted") {
        doc.executor.executionTrustMode = "sandboxed";
        doc.executionTrustModeRevision = (doc.executionTrustModeRevision ?? 1) + 1;
      }
      S.ensureDefaultRootTopic(stateDoc, doc.presentation.agentName);
      await migrateGroupRoles(tx, stateDoc, doc, config.stateDir);
      const bindings = await tx.doc(MainBrainStateDoc);
      for (const [cid, binding] of Object.entries(bindings.sessions ?? {})) {
        const topic = stateDoc.topics?.[stateDoc.conversationToTopic?.[cid] ?? ""];
        if (!topic || topic.deletedAt || topic.conversationId !== Number(cid)) continue;
        const current = topic.assistant?.mainBrain;
        if (topic.assistant && (!current || current.clientId)) continue;
        const prior = legacyAssistant(binding, doc);
        if (current) {
          if (prior?.mainBrain?.provider === current.provider) current.clientId = binding.clientId;
        } else {
          // An unresolved native session cannot safely inherit a different provider.
          topic.assistant = prior ? cloneDurable(prior) : { defaultModel: "", thinkingLevel: "off" };
        }
      }
      if (existing) minimizeClientCommits(await tx.doc(AgentConfigurationDoc));
      migrateWorkspaceModels(stateDoc, doc, existing);
      legacySorter = await migrateBackground(tx, doc, unverifiedRestore || failover);
      const paused = await quarantineReplicaMemory(tx, unverifiedRestore || fs.existsSync(path.join(config.stateDir, BUILTIN_MEMORY_FAILOVER_PAUSE_FILE)));
      ext.memoryRuntime.builtinMemory.setFailoverPaused(paused);
      if (unverifiedRestore) await retireUnverifiedContexts(tx);
      return cloneDurable(doc) as Settings.KuloDurableSettings;
    }, ctx);
    if (failover) clearFailoverTrustGuard(config.stateDir);

    ss.hydrate(hydrated);
    em.setExecutionTrustMode(ss.getExecutionTrustMode(), ss.getExecutionTrustModeRevision());
    cm.setExecutionTrustModeProvider(() => ss.getExecutionTrustMode(), () => ss.getBlockedSecretEnvNames());
    try {
      fs.mkdirSync(ss.getIdentityDir(), { recursive: true, mode: 0o700 });
    } catch { /* optional external dir */ }
    if (pm) {
      await pm.bindLegacyApiKeyOrigins(normalizeModelConfig(hydrated.model));
      pm.syncProviders(normalizeModelConfig(hydrated.model), hydrated.roles);
    }

    const m = hydrated.model;
    const rootState = await harness.snapshot(S.KuloStateDoc, ctx);
    const chosen = rootState?.topics?.root?.assistant;
    const apiModel = chosen && !chosen.mainBrain ? chosen : m;
    const orchAgent = resolveAgentModelAndThinking(models, providerId, apiModel.defaultProvider, apiModel.defaultModel, apiModel.thinkingLevel, m);
    const activeRootConvId = S.resolveActiveRootConversationId(rootState);
    const rootAgent = { ...orchAgent, extensions: composeOrchestratorExtensions(ext.orchestratorParts, { isRoot: true }), cwd: mainWorkspaceDir, maxTurns: ORCHESTRATOR_MAX_TURNS };
    const initRoot = await harness.root(ctx, activeRootConvId === Number(ROOT_CONVERSATION_ID) ? { agent: rootAgent } : undefined);
    const rootConversation = activeRootConvId === Number(ROOT_CONVERSATION_ID) ? initRoot : (await harness.conversation(activeRootConvId as ConversationId, ctx)) ?? initRoot;
    await rootConversation.configure(rootAgent, ctx);

    const runtime = createRuntime({
      releaseProxy, stateOwner, dataProtection, config, envManager: em, harness, rootConversation, identityFiles, uploads,
      providerId, models, providerManager: pm, defaultIdentityDir, mainWorkspaceDir, settingsStore: ss,
      connectionManager: cm, credentialStore: credStore, ext,
      voiceAsr: init.voiceAsr, voiceOpenLive: init.voiceOpenLive, watchdogCheckIntervalMs: init.watchdogCheckIntervalMs ?? 30_000,
      ...compact({
        watchdogStallMsOverride: init.watchdogStallMsOverride,
        materialSelector: init.materialSelector,
        remoteAgentFetch: init.remoteAgentFetch,
        remoteAgentAllowPrivateNetwork: init.remoteAgentAllowPrivateNetwork,
      }), bootGate, bootWasFailover: failover,
      kuloScrubDigest: scrubDigest, hasCustomStorage: Boolean(init.storage),
    });
    hostRef = runtime;
    // Background sources start before the HTTP server constructs the device
    // manager. Resolve the existing, validated cluster identity before any
    // loopback credential can be used on a promoted standby.
    if (bootGate.localNodeId !== "local") {
      const deviceFile = path.join(config.stateDir, "devices.json");
      if (fs.existsSync(deviceFile)) {
        const { localNodeId, legacyLocalNodeId } = loadOrInitDeviceState(deviceFile, false);
        if (localNodeId) {
          em.setLocalEnvId(localNodeId);
          runtime._rt.clusterHostContext = { localNodeId, legacyLocalNodeId };
          cm.setClusterHostContext(runtime._rt.clusterHostContext);
        }
      }
    }
    await runtime._rt.topics.collaboration.ensureSystemAgents(ctx, legacySorter);
    await runtime._rt.topics.collaboration.migrateLegacyProjects(ctx);
    runtime._rt.specialists.bind();
    if (failover || dataProtection?.restored) {
      await runtime._rt.specialists.evolver.invalidateGrants();
      await runtime._rt.specialists.cards.invalidateGrants();
    }
    await runtime._rt.topics.collaboration.refreshFollowingAgents(ctx);
    await completeStartup(runtime, ctx, {
      voiceInbox,
      rootConversation, bootGate, bootWasFailover: failover || unverifiedRestore, unverifiedRestore, activeRootConvId, hasCustomStorage: Boolean(init.storage), isKnownSecret,
      computeMemScrubDigest: async () => !init.storage ? computeScrubSecretsDigest(cm.knownSecrets, vault) : undefined,
    });
    if (runtime._rt.mainBrain?.runner.isActiveForSettings()) {
      void runtime._rt.mainBrain.runner.prewarm().catch(() => {});
    }
    dataProtection?.ready();
    return runtime;
  } catch (error) {
    const cleanup = hostRef ? [() => hostRef!.close(BG)] : [closePartialStorage, () => partialEnv?.close(), () => partialCm?.close(), releaseProxy, () => dataProtection?.close(), () => stateOwner?.close()];
    const failures = [error];
    for (const action of cleanup) {
      try {
        await action?.();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Kulo 启动失败，关闭部分资源时也遇到了错误。", { cause: error });
    throw error;
  }
}
