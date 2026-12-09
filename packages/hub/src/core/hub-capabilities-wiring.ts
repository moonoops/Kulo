import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { SharedBrowserPool, type EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloStateDoc } from "../state.js";
import { resolveAndroidToolAssets, resolveValidatedAndroidInput } from "../android-delivery.js";
import type { AmbientModelService } from "../ambient-model-service.js";
import { arbitrateCapabilities } from "../capability-arbitrator.js";
import { createCapabilityKernel, type CapabilityCallContext, type CapabilityKernel } from "../capability-kernel.js";
import type { AppleHealthService } from "../connectors/apple-health-service.js";
import type { AppleHealthQueryAction } from "../connectors/apple-health-store.js";
import { executeHindsightTool, isSafeMemoryText } from "../hindsight.js";
import type { HubComputerController } from "../hub-computer-controller.js";
import type { HubConnectionsBridge } from "../hub-connections-bridge.js";
import type { LiveSettingsStore } from "../hub-kernel-ports.js";
import type { HubMediaDelivery } from "../hub-media-delivery.js";
import type { HubMemoryRuntime } from "../hub-memory-runtime.js";
import { LivingSummaryService } from "../living-summary.js";
import type { MainBrainCapabilitiesDeps, MainBrainCapabilitySource } from "../main-brain-tools.js";
import type { KuloMediaJobs } from "../media-jobs.js";
import type { KuloPersonality } from "../personality.js";
import type { KuloSearch } from "../search.js";
import type { KuloSkills } from "../skills.js";
import type { ExternalCapabilityRuntime } from "../ticket-reconciler.js";
import { computerUseSessionId } from "../tools-computer-use.js";
import type { KuloUiCards } from "../ui-cards.js";
import type { KuloUploadStore } from "../uploads.js";
import type { KuloVoiceService } from "../voice-service.js";
import { compact, isRecord } from "./validation.js";

export interface HubCapabilityAssemblyDeps {
  stateDir: string;
  harness: Harness;
  envManager: EnvManager;
  computer: HubComputerController;
  settingsStore: LiveSettingsStore;
  ambientModel: AmbientModelService;
  memoryRuntime: HubMemoryRuntime;
  getEffectiveMemoryConfig: () => P.HindsightMemoryConfig;
  personality: KuloPersonality;
  skills: KuloSkills;
  search: KuloSearch;
  uploads: KuloUploadStore;
  uiCards: KuloUiCards;
  voice: KuloVoiceService;
  mediaJobs: KuloMediaJobs;
  appleHealth: AppleHealthService;
  connectionsBridge: HubConnectionsBridge;
  mediaDelivery?: Pick<HubMediaDelivery, "mediaSource" | "validateMediaInput" | "stageWorkerArtifact">;
  getAndroidHubId: () => string;
  getMainBrainPosture?: () => P.MainBrainPosture | undefined;
  redact: (text: string) => string;
}

export interface HubCapabilityAssembly {
  livingSummary: LivingSummaryService;
  sharedBrowserPool: SharedBrowserPool;
  capabilityKernel: CapabilityKernel;
  mainBrainCapabilities: MainBrainCapabilitiesDeps;
  externalWorkerCapabilities: ExternalCapabilityRuntime;
  resolveMainBrainMcpTools(opts: {
    kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints;
  }): string[];
  resolveExternalWorkerMcpTools(ticket: Readonly<P.TicketRecord>): string[];
  isExternalWorkerToolAllowed(ticket: Readonly<P.TicketRecord>, toolName: P.ExternalAgentMcpToolName): boolean;
  getSkillBundlePathsForAgent(kind: P.ExternalAgentKind): Promise<string[]>;
  getCapabilityFlags(): { browserPoolEnabled: boolean; desktopEnabled: boolean; androidAvailable: boolean };
  commitProposedFacts(
    ticket: Readonly<P.TicketRecord>, facts: NonNullable<P.WorkerReportRecord["proposedFacts"]>, context: Context,
  ): Promise<void>;
}

const DEFAULT_HINTS_BY_KIND: Partial<Record<P.ExternalAgentKind, P.AgentCapabilityHints>> = {
  "claude-code": { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  codex: { nativeWebSearch: true, imageInput: true, nativeBrowser: false },
  hermes: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  openclaw: { nativeWebSearch: true, imageInput: true, nativeBrowser: true, posture: "federated_os" },
  dsh: { nativeWebSearch: false, imageInput: false, nativeBrowser: false },
};

function capCtxFromMain(src: MainBrainCapabilitySource): CapabilityCallContext {
  return compact({
    scope: "main" as const, conversationId: src.conversationId, topicId: src.topicId,
    envId: src.envId, ownerId: `main:${src.conversationId}`, callId: src.callId, audience: "chat" as const,
  });
}

function capCtxFromWorker(
  s: { envId: string; runId: string; taskId: string; runEpoch: number },
  t: Readonly<P.TicketRecord> | undefined,
): CapabilityCallContext {
  return compact({
    scope: "worker" as const, conversationId: t?.originConversationId ?? t?.workerConversationId,
    workerConversationId: t?.workerConversationId,
    topicId: t?.originTopicId, ticketId: s.taskId, taskId: s.taskId, runId: s.runId, runEpoch: s.runEpoch,
    envId: t?.inheritedBrowserSession?.envId ?? s.envId, projectId: t?.projectId,
    readOnly: t ? P.isEffectiveExternalReadOnly(t) : true,
    ownerId: `ticket:${s.taskId}`, audience: "worker" as const, androidDeviceIds: t?.androidDeviceIds,
    browserSessionId: t?.inheritedBrowserSession?.sessionId,
  });
}

/** Assembles 0.2.0 unified capabilities, Living Summary, SharedBrowserPool, and MCP arbitration. */
export function createHubCapabilityAssembly(d: HubCapabilityAssemblyDeps): HubCapabilityAssembly {
  const livingSummary = new LivingSummaryService({
    stateDir: d.stateDir, redact: d.redact, getForgottenTerms: () => d.personality.getForgottenTerms(),
    ambientSummarize: async ({ scope, projectId, existing, userText, assistantText }) => {
      if (existing.length <= 1000 && (userText.trim().length + assistantText.trim().length) < 160) return undefined;
      if (await d.ambientModel.willUseCloudModel(false).catch(() => true)) return undefined;
      const res = await d.ambientModel.completeDedicatedBackgroundJson({
        systemPrompt: "Summarize non-private durable user preferences and project milestones in concise Markdown (<=1600 bytes). Omit credentials and private health telemetry.",
        userContent: JSON.stringify({ scope, projectId, existing, userText, assistantText }),
        maxTokens: 500,
        localOnly: true,
      }).catch(() => undefined);
      const txt = typeof res === "string" ? res.trim() : "";
      if (!txt) return undefined;
      try {
        const parsed = JSON.parse(txt) as { summary?: string };
        return typeof parsed.summary === "string" ? parsed.summary : txt;
      } catch {
        return txt;
      }
    },
  });

  const sharedBrowserPool = new SharedBrowserPool({
    port: {
      request: (req: P.ComputerUseRequest, sig?: AbortSignal) =>
        d.envManager.requestComputerUse(d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId, req, sig),
    },
  });
  const browserPoolsByEnv = new Map<string, SharedBrowserPool>();
  const poolForEnv = (envId?: string): SharedBrowserPool => {
    const defaultEnvId = d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId;
    const targetEnvId = envId?.trim() || defaultEnvId;
    if (targetEnvId === defaultEnvId) return sharedBrowserPool;
    let pool = browserPoolsByEnv.get(targetEnvId);
    if (!pool) {
      pool = new SharedBrowserPool({
        port: { request: (req: P.ComputerUseRequest, sig?: AbortSignal) => d.envManager.requestComputerUse(targetEnvId, req, sig) },
      });
      browserPoolsByEnv.set(targetEnvId, pool);
    }
    return pool;
  };

  const listOnlineAndroids = () => d.envManager.listEnvs()
    .filter((e) => P.hasAndroidNativeCapability(e) && e.online && e.android?.enabled !== false && !e.android?.paused)
    .map((e) => e.id);

  const assertAndroidActive = async (ctx: CapabilityCallContext) => {
    if (!ctx.ticketId || ctx.runEpoch === undefined) return;
    const t = (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[ctx.ticketId];
    if (!t || t.status !== "running" || t.runEpoch !== ctx.runEpoch) {
      throw new Error("Android 操作对应的任务执行资格已失效。");
    }
  };

  const capKernel = createCapabilityKernel({
    browserPool: sharedBrowserPool,
    resolveBrowserPool: (ctx) => poolForEnv(ctx.envId),
    browserSessionExecute: async (envId, req, ctx) => {
      if (ctx.ticketId && ctx.browserSessionId && ctx.runEpoch !== undefined) {
        const snap = await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT).catch(() => undefined);
        const ticket = snap?.tickets[ctx.ticketId];
        if (ticket) d.computer.ensureTicketBrowserSession(ticket, ctx.runEpoch, ctx.browserSessionId, envId);
      }
      const res = await d.envManager.requestComputerUse(envId, req, ctx.signal);
      if (req.action === "close" && res.ok && ctx.ticketId && ctx.browserSessionId) {
        await d.computer.markTicketBrowserClosed(ctx.ticketId, ctx.browserSessionId);
      }
      return res;
    },
    isBrowserEnabled: () => d.computer.settings.browserEnabled,
    onHandoffCard: async ({ ctx, target, profileRef, reason, url, app }) => {
      if (ctx.ticketId && ctx.runEpoch !== undefined) {
        const envId = ctx.envId ?? d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId;
        const sessionId = ctx.browserSessionId
          ?? (target === "browser" ? poolForEnv(envId).getLease(profileRef)?.sessionId : ctx.desktopSessionId)
          ?? computerUseSessionId({ ticketId: ctx.ticketId, conversationId: ctx.conversationId ?? 0, runEpoch: ctx.runEpoch });
        return d.computer.requestExternalTicketHandoff(
          { ticketId: ctx.ticketId, runEpoch: ctx.runEpoch, envId },
          { target, sessionId, reason, url, app },
          ctx.callId ?? "handoff",
          BACKGROUND_CONTEXT,
        );
      }
      if (!ctx.conversationId) return undefined;
      const card = await d.uiCards.show({
        title: target === "browser" ? "需要人工完成浏览器操作" : "需要人工完成桌面操作",
        spec: {
          root: "handoff",
          elements: {
            handoff: { type: "Card", props: { title: "需要人工接管", subtitle: reason } },
            meta: { type: "Text", props: { text: [url, app].filter(Boolean).join(" · ") || "完成后点击继续。" } },
          },
        },
        actions: [{ id: "resumed", label: "我已完成，继续", kind: "submit" }, { id: "cancel", label: "取消", kind: "cancel" }],
        fallbackText: reason,
      }, { conversationId: ctx.conversationId, topicId: ctx.topicId ?? "root", callId: ctx.callId ?? "handoff", toolCallId: ctx.callId ?? "handoff" }).catch(() => undefined);
      return card ? { cardId: card.cardId } : undefined;
    },
    computerUse: {
      execute: (envId, req, sig) => d.envManager.requestComputerUse(envId, req, sig),
      isEnabled: () => d.computer.settings.desktopEnabled,
      defaultEnvId: () => d.envManager.pickDefaultWorkerEnvId() ?? d.envManager.localEnvId,
    },
    android: {
      hubId: d.getAndroidHubId,
      execute: (deviceId, req, sig) => d.envManager.requestAndroid(deviceId, req, sig),
      listDevices: () => d.envManager.listEnvs().filter((e) => P.hasAndroidNativeCapability(e)).map((e) => ({
        id: e.id, name: e.name, online: e.online, paused: Boolean(e.android?.paused), grants: e.android?.grants ?? [],
      })),
      grantedDeviceIds: (ctx) => ctx.androidDeviceIds ?? listOnlineAndroids(),
      resolveInput: ({ ctx, deviceId }, action, args) => {
        if (!d.mediaDelivery) throw new Error("音频附件需要当前Hub验证资源归属，不能直接访问文件路径。");
        return resolveValidatedAndroidInput(
          {
            uploads: d.uploads,
            mediaSource: (cid) => d.mediaDelivery!.mediaSource(cid),
            validateMediaInput: (id, src) => d.mediaDelivery!.validateMediaInput(id, src),
          },
          {
            ticketId: ctx.ticketId,
            conversationId: ctx.ticketId ? (ctx.workerConversationId ?? ctx.conversationId ?? 0) : (ctx.conversationId ?? 0),
            runEpoch: ctx.runEpoch,
            deviceId,
            assertActive: () => assertAndroidActive(ctx),
          },
          action,
          args,
        );
      },
      resolveAssets: async ({ ctx, deviceId, stageForUser }, res) => {
        if (ctx.ticketId && ctx.runEpoch !== undefined && d.mediaDelivery) {
          const resolved = await resolveAndroidToolAssets(
            {
              uploads: d.uploads,
              snapshotState: () => d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT),
              stageWorkerArtifact: (att, src, callId) => d.mediaDelivery!.stageWorkerArtifact(att, src, callId),
            },
            {
              ticketId: ctx.ticketId,
              conversationId: ctx.workerConversationId ?? ctx.conversationId ?? 0,
              runEpoch: ctx.runEpoch,
              deviceIds: ctx.androidDeviceIds ?? [],
              readOnly: Boolean(ctx.readOnly),
              deviceId,
              supportsImages: false,
              stageForUser,
              assertActive: () => assertAndroidActive(ctx),
            },
            res,
          );
          return { stagedAssets: resolved.stagedAssets };
        }
        if (isRecord(res.data)) {
          const assets = [
            ...(res.data.attachment ? [res.data.attachment] : []),
            ...(Array.isArray(res.data.attachments) ? res.data.attachments : []),
          ];
          if (assets.length > 8) throw new Error("手机返回的资源数量过多。");
          for (const a of assets) {
            if (!isRecord(a) || typeof a.id !== "string") throw new Error("手机资源引用无效。");
            const loaded = d.uploads.getUpload(a.id);
            if (!loaded || loaded.record.ownerId !== deviceId) throw new Error("手机资源不属于本次操作的目标设备。");
            if (ctx.conversationId !== undefined) {
              d.uploads.bindAttachments([a.id], `conversation:${ctx.conversationId}`, loaded.record.ownerId);
            }
          }
        }
        return { stagedAssets: [] };
      },
    },
    skills: d.skills, search: d.search,
    allowPrivateWebFetch: () => d.settingsStore.getExecutionTrustMode() === "trusted",
    readLivingSummary: (inp) => livingSummary.readForScope(inp),
    presentation: {
      uiShow: (ctx, a) => ctx.conversationId
        ? d.uiCards.show({
          title: String(a.title ?? ""), spec: typeof a.spec_json === "string" ? JSON.parse(a.spec_json) : {},
          actions: [], fallbackText: typeof a.fallback_text === "string" ? a.fallback_text : String(a.title ?? ""),
        }, { conversationId: ctx.conversationId, topicId: ctx.topicId ?? "root", callId: ctx.callId ?? "ui_show", toolCallId: ctx.callId ?? "ui_show" })
        : Promise.resolve({ ok: false, message: "缺少会话上下文。" }),
      uiUpdate: (ctx, a) => ctx.conversationId
        ? d.uiCards.update({
          cardId: String(a.card_id ?? ""), revision: Number(a.revision ?? 1),
          title: String(a.title ?? ""), spec: typeof a.spec_json === "string" ? JSON.parse(a.spec_json) : {},
          actions: [], fallbackText: typeof a.fallback_text === "string" ? a.fallback_text : String(a.title ?? ""),
        }, { conversationId: ctx.conversationId, topicId: ctx.topicId ?? "root", callId: ctx.callId ?? "ui_update", toolCallId: ctx.callId ?? "ui_update" })
        : Promise.resolve({ ok: false, message: "缺少会话上下文。" }),
      inspectAsset: (_ctx, a) => {
        const up = typeof a.asset_id === "string" ? d.uploads.getUpload(a.asset_id) : undefined;
        return Promise.resolve(up ? { asset: up.record } : { ok: false, message: "未找到资产。" });
      },
      synthesizeSpeech: async (_ctx, a) => d.voice.synthesize(String(a.text ?? "")),
      mediaStatus: (_ctx, a) => a.job_id ? d.mediaJobs.get(String(a.job_id)) : Promise.resolve({ ok: true }),
    },
  });

  const connCaller = (src: MainBrainCapabilitySource) => ({
    kind: "orchestrator" as const, conversationId: src.conversationId, isSettings: false,
  });

  const mainBrainCapabilities: MainBrainCapabilitiesDeps = {
    browser: (src, args) => capKernel.browser(capCtxFromMain(src), args),
    desktop: (src, args) => capKernel.desktop(capCtxFromMain(src), args),
    android: (src, args) => capKernel.android(capCtxFromMain(src), args),
    skill: (src, args) => capKernel.skill(capCtxFromMain(src), args),
    web: (src, args) => capKernel.web(capCtxFromMain(src), args),
    present: (src, args) => capKernel.present(capCtxFromMain(src), args),
    connections: async (src, args) => {
      const act = String(args.action ?? "list");
      const caller = connCaller(src);
      if (act === "list") return d.connectionsBridge.list(caller, BACKGROUND_CONTEXT);
      if (act === "describe") return d.connectionsBridge.describe(caller, { id: String(args.connection_id ?? ""), expectedRevision: Number(args.expected_revision ?? 0) }, BACKGROUND_CONTEXT);
      if (act === "decide") return d.connectionsBridge.decide(caller, { requestId: String(args.request_id ?? ""), decision: args.decision === "reject" ? "reject" : "approve" }, BACKGROUND_CONTEXT);
      if (act === "grant") return d.connectionsBridge.grant(caller, { ticketId: String(args.ticket_id ?? ""), connectionIds: Array.isArray(args.connection_ids) ? args.connection_ids.map(String) : [] }, BACKGROUND_CONTEXT);
      if (act === "use") return d.connectionsBridge.use(caller, { connectionId: String(args.connection_id ?? ""), operation: JSON.parse(JSON.stringify(args)) }, BACKGROUND_CONTEXT);
      throw new Error(`Unsupported connections action: ${act}`);
    },
    life: async (src, args) => {
      const act = String(args.action ?? "health_status");
      if (act.startsWith("health_")) {
        src.markPrivateHealth();
        if (d.appleHealth.isDegraded() || !d.appleHealth.getConfig().enabled || !d.appleHealth.getConfig().aiAccessEnabled) {
          return { enabled: false, reason: "apple_health_unavailable" };
        }
        const q = act.slice(7);
        if (q === "status") return d.appleHealth.getStatus();
        if (q === "profile_get") return d.appleHealth.getProfile({ includeRevisions: true, includeRevisionSnapshots: false });
        if (q === "digest") return d.appleHealth.getDigest(typeof args.date === "string" ? args.date : undefined);
        if (q === "baselines") return d.appleHealth.getBaselines({ asOfDate: typeof args.date === "string" ? args.date : undefined });
        if (q === "training_logs") return d.appleHealth.queryTrainingLogs({ days: typeof args.days === "number" ? args.days : undefined });
        return d.appleHealth.query(q as AppleHealthQueryAction, { date: typeof args.date === "string" ? args.date : undefined, days: typeof args.days === "number" ? args.days : undefined });
      }
      return { ok: true, action: act };
    },
  };

  const getCapabilityFlags = () => ({
    browserPoolEnabled: d.computer.settings.browserEnabled,
    desktopEnabled: d.computer.settings.desktopEnabled,
    androidAvailable: listOnlineAndroids().length > 0,
  });

  const externalWorkerCapabilities: ExternalCapabilityRuntime = {
    browser: async (s, args) => capKernel.browser(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    desktop: async (s, args) => capKernel.desktop(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    android: async (s, args) => capKernel.android(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    skill: async (s, args) => capKernel.skill(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    web: async (s, args) => capKernel.web(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
    livingSummary: async (s, args) => capKernel.livingSummary(capCtxFromWorker(s, (await d.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[s.taskId]), args),
  };

  const resolveMainBrainMcpTools = (opts: {
    kind: P.ExternalAgentKind; posture: P.MainBrainPosture; capabilityHints?: P.AgentCapabilityHints;
  }) => {
    const flags = getCapabilityFlags(), mem = d.getEffectiveMemoryConfig();
    const hints = opts.capabilityHints ?? DEFAULT_HINTS_BY_KIND[opts.kind];
    return arbitrateCapabilities({
      kind: opts.kind, posture: opts.posture, scope: "main",
      nativeWebSearch: hints?.nativeWebSearch,
      nativeBrowser: hints?.nativeBrowser,
      promptCapabilities: hints?.imageInput === false ? { image: false } : { image: true },
      host: {
        browserEnabled: flags.browserPoolEnabled, desktopEnabled: flags.desktopEnabled, androidOnline: flags.androidAvailable,
        memoryEnabled: Boolean(mem.enabled || d.memoryRuntime.builtinMemory.isEffectiveActive()),
        hasConnections: true, allowCollab: false, hasSkills: true,
      },
    }).enabledMcpTools;
  };

  const resolveExternalWorkerMcpTools = (ticket: Readonly<P.TicketRecord>) => {
    const kind = ticket.externalExecution?.binding.kind ?? "acp";
    const hints = DEFAULT_HINTS_BY_KIND[kind];
    const flags = getCapabilityFlags(), mem = d.getEffectiveMemoryConfig();
    const role = d.settingsStore.getRoles()[ticket.role];
    const isAndroidDomain = ticket.executionDomain === "android";
    return arbitrateCapabilities({
      kind, posture: P.mainBrainPostureForKind(kind),
      scope: ticket.projectId ? "worker_project" : "worker_ephemeral",
      nativeWebSearch: hints?.nativeWebSearch,
      nativeBrowser: ticket.inheritedBrowserSession ? false : hints?.nativeBrowser,
      promptCapabilities: hints?.imageInput === false ? { image: false } : { image: true },
      host: {
        browserEnabled: !isAndroidDomain && flags.browserPoolEnabled,
        desktopEnabled: !isAndroidDomain && flags.desktopEnabled,
        androidOnline: Boolean(ticket.androidDeviceIds?.length || flags.androidAvailable),
        memoryEnabled: Boolean(mem.enabled || d.memoryRuntime.builtinMemory.isSharedEffectiveActive()),
        hasConnections: Boolean(ticket.connectionIds?.length),
        allowCollab: Boolean(ticket.externalExecution?.allowSubagents && role?.allowSubagents),
        hasSkills: true,
      },
    }).enabledMcpTools;
  };

  const isExternalWorkerToolAllowed = (ticket: Readonly<P.TicketRecord>, toolName: P.ExternalAgentMcpToolName) =>
    resolveExternalWorkerMcpTools(ticket).includes(toolName);

  const getSkillBundlePathsForAgent = async (kind: P.ExternalAgentKind) => {
    const bundles = await d.skills.listProjectableSkillBundles();
    if (bundles.length) void d.skills.recordSyncedAgents(bundles.map((b) => b.id), [kind]).catch(() => {});
    return bundles.map((b) => b.sourceDir);
  };

  const commitProposedFacts = async (
    ticket: Readonly<P.TicketRecord>, facts: NonNullable<P.WorkerReportRecord["proposedFacts"]>, context: Context,
  ) => {
    if (!ticket.projectId || !facts.length) return;
    const mem = d.getEffectiveMemoryConfig(), bm = d.memoryRuntime.builtinMemory;
    for (const fact of facts) {
      const content = d.redact(P.redactSensitiveText(fact.content)).trim();
      if (!content || !isSafeMemoryText(content)) continue;
      const title = fact.title ? d.redact(P.redactSensitiveText(fact.title)).trim().slice(0, 240) : `${ticket.title} · Fact`;
      if (mem.enabled && mem.accessMode !== "private-only") {
        await executeHindsightTool({
          config: mem, bank: "shared", toolName: "hindsight_retain",
          args: { title, content, ...(fact.category ? { category: fact.category } : {}) },
          caller: { role: "worker", conversationId: String(ticket.workerConversationId), ticketId: ticket.id, runEpoch: ticket.runEpoch, projectId: ticket.projectId, workerRole: ticket.role, sourceId: `proposed-fact:${ticket.id}:${ticket.runEpoch}` },
        }).catch(() => {});
      } else if (bm.isSharedEffectiveActive()) {
        await bm.retainExternalMcpMemory({ ticket, runId: ticket.externalExecution?.runId ?? ticket.id, title, content }, context).catch(() => {});
      }
    }
  };

  return {
    livingSummary, sharedBrowserPool, capabilityKernel: capKernel, mainBrainCapabilities, externalWorkerCapabilities,
    resolveMainBrainMcpTools, resolveExternalWorkerMcpTools, isExternalWorkerToolAllowed,
    getSkillBundlePathsForAgent, getCapabilityFlags, commitProposedFacts,
  };
}
