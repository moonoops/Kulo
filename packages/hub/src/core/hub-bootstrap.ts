import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT, withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { Harness, ROOT_CONVERSATION_ID, createRegistry, type Conversation, type ConversationId } from "@earendil-works/pi-durable";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { EnvManager } from "@kulo/env";
import { AssistantDoc } from "../assistant-state.js";
import { observeChatAttachmentGrants } from "../chat-attachment-deliveries.js";
import { withKuloCompactionModels } from "../compaction-redaction.js";
import { buildAdaptiveCompactionPolicy, resolveHubConfig } from "../config.js";
import { LocalConnectionVault } from "../connection-vault.js";
import { KuloConnections } from "../connections.js";
import { scrubStoredConversationSecrets, wrapRedactedStorage } from "../credential-redaction.js";
import { modelFetch, retainEnvironmentProxy } from "../http-transport.js";
import { composeOrchestratorExtensions } from "../hub-extension-wiring.js";
import { clearFailoverTrustGuard, hasFailoverTrustGuard, LiveSettingsStore } from "../hub-kernel-ports.js";
import { KuloIdentityFiles } from "../identity-files.js";
import { withNativeToolsModels } from "../model-native-tools.js";
import { KULO_GATEWAY_PROVIDER_ID, KULO_PROVIDER_ID, withThinkingLevelModels } from "../models.js";
import { KuloProviderManager } from "../providers.js";
import * as RG from "../restart-gate.js";
import { ORCHESTRATOR_MAX_TURNS } from "../run-health-policy.js";
import { computeScrubSecretsDigest, recordScrubWatermark } from "../scrub-watermark.js";
import { SecureCredentialStore } from "../secure-provider-credentials.js";
import { KuloSettingsDoc, hydrateSettingsFromConfig, type KuloDurableSettings } from "../settings.js";
import { HubStateOwner } from "../state-owner.js";
import { prepareStateStorage } from "../state-storage.js";
import * as S from "../state.js";
import { cloneDurable } from "../ticket-card-view.js";
import { KuloUploadStore } from "../uploads.js";
import { withUsageMeterModels } from "../usage-caps.js";
import { reconcileDispatchedConfirmations } from "./hub-confirmations.js";
import {
  assertMemoryIdentitySeparation, buildHarnessEnvResolver, buildHubExtensions,
  normalizeModelConfig, resolveAgentModelAndThinking, type KuloHubInitOptions,
} from "./hub-extensions.js";
import type { HubRuntime, HubRuntimeInit } from "./hub-runtime.js";
import { compact } from "./validation.js";

const BG = BACKGROUND_CONTEXT;

function resolveProtectedRuntimePaths(): string[] {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const root = path.resolve(dir, "../../..");
  const kind = path.basename(dir);
  return [
    path.join(root, "node_modules"),
    ...["hub", "env", "cli", "protocol"].flatMap((n) => [path.join(root, "packages", n, kind), path.join(root, "packages", n, "node_modules")]),
    ...["hub/native", "env/native", "hub/scripts", "env/scripts", "hub/dist/kulo-native-applications"].map((p) => path.join(root, "packages", p)),
  ];
}

interface StartupOpts {
  rootConversation: Conversation; bootGate: RG.BootGateStartResult; bootWasFailover: boolean;
  activeRootConvId: number; hasCustomStorage: boolean;
  computeMemScrubDigest: () => Promise<string | undefined>; isKnownSecret: (t: string) => boolean;
}

async function completeStartup(hub: HubRuntime, ctx: Context, o: StartupOpts): Promise<void> {
  const rt = hub._rt;
  const redact = (t: string) => hub.connectionManager.redact(t);
  const [asst, hasLedger] = await Promise.all([
    hub.harness.snapshot(AssistantDoc, ctx), hub.assistantLedger.hasAnyRecords(),
    observeChatAttachmentGrants(hub.harness, hub.uploads, ctx),
    rt.ticketBoard.open(hub.harness, () => {
      if (rt.closed) return;
      try { hub._refreshTicketState(); } catch (e) { console.error("[KuloTickets]", redact(e instanceof Error ? e.message : String(e))); }
    }, ctx),
    hub.skills.initialize(),
    hub.capabilities.initialize().then(async () => {
      rt.computer.setInitialSettings((await hub.capabilities.computerUseSettings()).computerUse);
      await hub._syncProviderImageCapabilities();
    }),
    hub.search.initialize().then(async () => {
      rt.webSearchAvailable = (await hub.search.snapshot()).plans.some((p) => p.enabled && p.status !== "needs_auth");
    }),
    hub.voice.initialize({ prepareAsr: false }).then(async () => {
      await hub._syncProviderVoiceModels();
      rt.ttsEnabled = (await hub.voice.snapshot()).tts.enabled;
    }),
  ]);
  rt.assistantActive = Boolean(asst?.enabled || asst?.spark?.enabled || asst?.homeAssistant?.enabled || asst?.lark?.enabled || hasLedger);
  const bgTasks = [
    hub.ambientModel.start(), hub.homeAssistant.start(), hub.larkConnector.start(),
    hub.assistantSorter.recoverUndigested(), hub.assistantLedger.pruneExpiredBodies(),
  ];
  for (const bg of bgTasks) void bg.catch(() => {});
  if (asst?.enabled) hub.envManager.setConnectorConfig({ driverId: "macos-notifications", enabled: true, mutedApps: asst.mutedApps ?? [] });
  await rt.topics.ensureTopicWatched("root", o.rootConversation, ctx);
  await rt.mainArchive.finalizeMainArchive(ctx).catch((e: unknown) => console.warn("[KuloMainArchive] Startup finalize deferred", e));

  const [unfinished, st] = await Promise.all([hub.harness.inspect(ctx), hub.harness.snapshot(S.KuloStateDoc, ctx)]);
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
      const insp = inspections.get(tk.id);
      const dec = RG.evaluateTicketRestartAutoResume({
        ticket: tk, oldEpoch: tk.runEpoch, wasGracefulRestart: o.bootGate.wasGracefulRestart, bootWasFailover: o.bootWasFailover,
        crashLoopTripped: o.bootGate.crashLoopTripped, executedTools: insp?.executedTools,
        historyVerified: insp?.historyVerified ?? false, hasActiveSubagents: insp?.hasActiveSubagents ?? false, redact,
      });
      const now = Date.now();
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
    hub.projects.reconcileCancellations(ctx).then(() => rt.ticketReconciler.queueWaitReconcile()).then(() => rt.ticketReconciler.queueEnvReconcile()),
    hub.extensions.initialize(), rt.chat.recoverChatAttachments(ctx), hub.assistantCoordinator.start(ctx),
  ]);
  rt.recovering = false;
  await Promise.all([
    hub.appleHealth.start(asst?.appleHealth, asst?.appleHealthExt), hub.mainCheckins.reconcile(ctx),
    reconcileDispatchedConfirmations(hub, ctx), rt.failureRecovery.startLegacyRecovery(ctx),
    hub.mediaJobs.start(), hub.usageCaps.start(), hub.personality.start(),
  ]);
  rt.watchdog.start();
  hub.harness.resume();
  const memDigest = await o.computeMemScrubDigest();
  rt.memScrubDigest = memDigest;
  await Promise.all([
    rt.topics.startTitles(ctx), hub.settingsAssistant.start(), rt.mediaDelivery.reconcilePendingRelays(),
    rt.topics.archiveInactiveTopics(ctx), hub.sideQuestions.start(ctx),
    hub.memoryRuntime.start({
      hasCustomStorage: o.hasCustomStorage, isKnownSecret: o.isKnownSecret,
      ...(memDigest ? { watermark: { secretsDigest: memDigest } } : {}),
    }),
  ]);
  rt.topics.startAutoArchive();
  if (!rt.uploadCleanupTimer && !rt.closed) {
    rt.uploadCleanupTimer = setInterval(() => {
      if (!rt.closed) void hub.uploads.cleanupAllAsync().catch((e) => console.warn("[KuloUploads] Periodic upload cleanup failed", e));
    }, 60 * 60_000);
    rt.uploadCleanupTimer.unref?.();
  }
  rt.bootCompleted = true;
}

export async function closeHubRuntime(hub: HubRuntime, ctx: Context): Promise<void> {
  const rt = hub._rt;
  rt.acceptingNewWork = false;
  const errors: unknown[] = [];
  const finish = async (work: () => unknown) => { try { await work(); } catch (e) { errors.push(e); } };
  await finish(() => hub.voiceCalls.close());
  rt.closed = true;
  rt.ext.runHealth.close();
  hub.externalClientQuotas.close();
  rt.externalClientAdmin.clearReceipts();
  hub.releaseHandoverBarrier();
  await finish(() => rt.clusterCloseHook?.());
  rt.inlineWaiters.notifyAll();
  await rt.computer.closeAllOrchestratorBrowserSessions();
  if (rt.cleanupRetryTimer) clearTimeout(rt.cleanupRetryTimer);
  rt.cleanupRetryTimer = null;
  rt.watchdog.stopTimer();
  rt.topics.stopAutoArchiveTimer();
  if (rt.uploadCleanupTimer) clearInterval(rt.uploadCleanupTimer);
  rt.uploadCleanupTimer = null;
  const closeables: Array<{ close: () => unknown } | undefined> = [
    rt.ticketBoard, hub.sideQuestions, rt.mainBrain, hub.memoryRuntime, hub.mainCheckins, hub.appleHealth,
    rt.customizationInstance, hub.voice, hub.mcpApps, hub.larkConnector, hub.homeAssistant, hub.assistantSorter,
    hub.assistantCoordinator, hub.assistantProactiveWake, hub.ambientModel, hub.assistantLedger,
    rt.androidNotifications, hub.personality, hub.usageCaps, hub.mediaJobs, rt.mediaDelivery, hub.extensions,
  ];
  for (const svc of closeables) if (svc) await finish(() => svc.close());
  for (const step of [
    rt.closeHealthBridge, () => hub.connectionManager.closeAsync(), () => hub.envManager.setAndroidNotificationClassifier(undefined),
    () => hub.envManager.setConnectorHandlers(undefined), () => hub.haLanAudio.clear(), () => rt.topics.closeTitles(),
    () => rt.computer.closeAllHandoffs(), () => rt.topics.drainPendingActivity(),
  ]) await finish(step);
  for (const detach of rt.watchdog.drainDetachers()) await finish(detach);
  await finish(() => hub.settingsAssistant.close());
  await rt.topics.stopAllWatches(finish);
  await finish(() => rt.delivery.close());
  await finish(() => hub.harness.close(withoutAbortSignal(ctx)));
  const pkg = rt.contextPackage;
  rt.contextPackage = null;
  if (pkg) await finish(() => pkg.close());
  for (const tail of [() => hub.history.close(), () => hub.envManager.close(), () => hub.search.close(), () => rt.releaseProxy()]) await finish(tail);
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
  await finish(() => rt.stateOwner.close());
  if (errors.length) throw new AggregateError(errors, "关闭 Kulo 时部分资源未能正常退出。");
}

export async function openHubRuntime<T extends HubRuntime>(
  init: KuloHubInitOptions, ctx: Context, createRuntime: (p: HubRuntimeInit) => T,
): Promise<T> {
  const releaseProxy = retainEnvironmentProxy();
  let stateOwner: HubStateOwner | undefined;
  let hostRef: T | null = null;
  let partialEnv: EnvManager | undefined;
  let partialCm: KuloConnections | undefined;
  let closePartialStorage: (() => Promise<void>) | undefined;
  try {
    const config = resolveHubConfig(init.config);
    stateOwner = HubStateOwner.acquire(config.stateDir);
    const bootGate = RG.recordBootStart(config.stateDir, RG.resolveBootGateLocalNodeId(config.stateDir, config.localEnvId));
    if (!init.storage) await prepareStateStorage(config.stateDir);

    const vault = init.connectionVault ?? init.connectionManager?.localVault ?? new LocalConnectionVault({ stateDir: config.stateDir });
    const cm = init.connectionManager ?? new KuloConnections({ stateDir: config.stateDir, vault });
    partialCm = cm;
    await cm.initialize();

    const credStore = init.credentialStore ?? new SecureCredentialStore({
      vault, legacyPath: path.join(config.stateDir, "credentials.json"), onSecrets: (v) => cm.rememberSecrets(v),
    });
    if (credStore instanceof SecureCredentialStore) await credStore.initialize();

    const redact = (t: string) => cm.redact(t);
    const isKnownSecret = (t: string) => cm.containsKnownSecret(t);
    const sealing = { vault, rememberSecrets: (v: readonly string[]) => cm.rememberSecrets(v), isKnownSecret };
    const scrubDigest = !init.storage ? await computeScrubSecretsDigest(cm.knownSecrets, vault) : undefined;
    if (!init.storage) {
      await scrubStoredConversationSecrets(config.stateDir, redact, {
        ...sealing, ...(scrubDigest ? { watermark: { secretsDigest: scrubDigest } } : {}),
        processUserText: (t, rid) => cm.processText(t, { requestId: rid }),
      });
    }

    const mainWorkspaceDir = path.resolve(config.localEnvRoot ?? path.join(config.stateDir, "workspace"));
    const defaultIdentityDir = path.resolve(config.identityDir);
    const protectedRuntime = resolveProtectedRuntimePaths();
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
        config.stateDir, config.identityDir, ...(config.extraProtectedPaths ?? []), ...protectedRuntime,
        ...ss.getProtectedSettingsPaths(), path.resolve(".env"),
        ...(config.memory.authFile ? [path.resolve(config.memory.authFile)] : []),
      ],
      getCoreProtectedPaths: () => ss.getCoreProtectedPaths(),
      getBlockedEnvNames: () => ss.getBlockedSecretEnvNames(),
      onChange: (envs) => { hostRef?._onEnvsChanged(envs); },
    });
    partialEnv = em;

    const pm = init.models ? null : new KuloProviderManager({ stateDir: config.stateDir, credentials: credStore });
    await Promise.all([em.start(), pm?.restoreOfflineCache()]);
    const providerId = init.providerId ?? (init.models ? KULO_PROVIDER_ID : KULO_GATEWAY_PROVIDER_ID);
    const models: Models = withNativeToolsModels(
      withUsageMeterModels(withThinkingLevelModels(init.models ?? pm!.models), () => hostRef?.usageCaps),
      {
        fetch: modelFetch,
        getNativeTools: (prov, id) => {
          if (pm && !pm.isOfficialNativeSearchAllowed(prov)) return undefined;
          const mc = ss.getModel();
          return (prov === KULO_GATEWAY_PROVIDER_ID
            ? mc.gatewayModels?.find((m) => m.id === id)
            : mc.subscriptionModels?.[prov]?.find((m) => m.id === id) ?? mc.customProviders?.find((p) => p.id === prov)?.models.find((m) => m.id === id)
          )?.nativeTools;
        },
      },
    );
    pm?.syncProviders(config.model, config.roles);

    const rawStorage = init.storage ?? (await openNodeSqliteStorage(path.join(config.stateDir, "kulo.sqlite")));
    closePartialStorage = () => rawStorage.close(BG);
    const storage = wrapRedactedStorage(rawStorage, redact, { ...sealing, onCommit: () => { hostRef?._notifyClusterDirty("sqlite"); } });
    const images = await createNodePhotonImages();
    const identityFiles = new KuloIdentityFiles(
      () => ({ directory: ss.getIdentityDir(), directoryRevision: ss.getIdentityDirectoryRevision() }),
      { getLanguage: () => ss.getLanguage(), managedDirectory: defaultIdentityDir },
    );

    const ext = buildHubExtensions({
      config, mainWorkspaceDir, envManager: em, uploads, connectionManager: cm, settingsStore: ss, images,
      orchestratorBrowserIdleMs: init.orchestratorBrowserIdleMs ?? 60_000, getHost: () => hostRef,
    });
    const registry = createRegistry();
    for (const e of ext.allExtensions) registry.install(e);

    const harness = await Harness.open(storage, {
      models: withKuloCompactionModels(models, redact), registry, identity: { attribution: null },
      settings: () => ({
        toolExecution: "parallel", steeringMode: "all", followUpMode: "all",
        compaction: buildAdaptiveCompactionPolicy(ss.getCompactionConfig(), models.getModels()),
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

    const hasGwCred = Boolean(await credStore.read(KULO_GATEWAY_PROVIDER_ID));
    const failover = hasFailoverTrustGuard(config.stateDir);
    const hydrated = await harness.commit(async (tx) => {
      const stateDoc = await tx.doc(S.KuloStateDoc);
      const doc = await tx.doc(KuloSettingsDoc);
      hydrateSettingsFromConfig(doc, config, { hasGatewayCredential: hasGwCred });
      if (failover && doc.executor.executionTrustMode === "trusted") {
        doc.executor.executionTrustMode = "sandboxed";
        doc.executionTrustModeRevision = (doc.executionTrustModeRevision ?? 1) + 1;
      }
      assertMemoryIdentitySeparation(doc.memory, config, em);
      S.ensureDefaultRootTopic(stateDoc, doc.presentation.agentName);
      return cloneDurable(doc) as KuloDurableSettings;
    }, ctx);
    if (failover) clearFailoverTrustGuard(config.stateDir);

    ss.hydrate(hydrated);
    em.setExecutionTrustMode(ss.getExecutionTrustMode(), ss.getExecutionTrustModeRevision());
    cm.setExecutionTrustModeProvider(() => ss.getExecutionTrustMode(), () => ss.getBlockedSecretEnvNames());
    try { fs.mkdirSync(ss.getIdentityDir(), { recursive: true, mode: 0o700 }); } catch { /* optional external dir */ }
    if (pm) {
      await pm.bindLegacyApiKeyOrigins(normalizeModelConfig(hydrated.model));
      pm.syncProviders(normalizeModelConfig(hydrated.model), hydrated.roles);
    }

    const m = hydrated.model;
    const orchAgent = resolveAgentModelAndThinking(models, providerId, m.defaultProvider, m.defaultModel, m.thinkingLevel, m);
    const activeRootConvId = S.resolveActiveRootConversationId(await harness.snapshot(S.KuloStateDoc, ctx));
    const rootAgent = {
      ...orchAgent, extensions: composeOrchestratorExtensions(ext.orchestratorParts, { isRoot: true }),
      cwd: mainWorkspaceDir, maxTurns: ORCHESTRATOR_MAX_TURNS,
    };
    const initRoot = await harness.root(ctx, activeRootConvId === Number(ROOT_CONVERSATION_ID) ? { agent: rootAgent } : undefined);
    const rootConversation = activeRootConvId === Number(ROOT_CONVERSATION_ID)
      ? initRoot : (await harness.conversation(activeRootConvId as ConversationId, ctx)) ?? initRoot;
    await rootConversation.configure(rootAgent, ctx);

    const runtime = createRuntime({
      releaseProxy, stateOwner, config, envManager: em, harness, rootConversation, identityFiles, uploads,
      providerId, models, providerManager: pm, defaultIdentityDir, mainWorkspaceDir, settingsStore: ss,
      connectionManager: cm, credentialStore: credStore, ext, extensionPackages: init.extensionPackages,
      voiceAsr: init.voiceAsr, voiceOpenLive: init.voiceOpenLive,
      watchdogCheckIntervalMs: init.watchdogCheckIntervalMs ?? 30_000,
      ...compact({ watchdogStallMsOverride: init.watchdogStallMsOverride }),
      bootGate, bootWasFailover: failover, kuloScrubDigest: scrubDigest, hasCustomStorage: Boolean(init.storage),
    });
    hostRef = runtime;
    await completeStartup(runtime, ctx, {
      rootConversation, bootGate, bootWasFailover: failover, activeRootConvId,
      hasCustomStorage: Boolean(init.storage), isKnownSecret,
      computeMemScrubDigest: async () => !init.storage ? computeScrubSecretsDigest(cm.knownSecrets, vault) : undefined,
    });
    return runtime;
  } catch (error) {
    const cleanup = hostRef
      ? [() => hostRef!.close(BG)]
      : [closePartialStorage, () => partialEnv?.close(), () => partialCm?.close(), releaseProxy, () => stateOwner?.close()];
    const failures = [error];
    for (const action of cleanup) {
      try { await action?.(); } catch (failure) { failures.push(failure); }
    }
    if (failures.length > 1) throw new AggregateError(failures, "Kulo 启动失败，关闭部分资源时也遇到了错误。", { cause: error });
    throw error;
  }
}
