import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import {
  resolveEffectiveExecutionMode,
  type ComputerPreviewInputEvent, type ComputerPreviewSessionView, type ComputerPreviewUpdate,
  type ComputerUseConfigurationInput, type ComputerUseSettings, type ExecutionTrustMode,
  type InheritedBrowserSession, type TicketRecord,
} from "@kulo/protocol";
import type { KuloActionConfirmations } from "./action-confirmations.js";
import type { KuloCapabilities } from "./capabilities.js";
import { submitAutomaticChatInput } from "./chat-control.js";
import {
  ActiveComputerHandoffTracker, COMPUTER_HANDOFF_TTL_MS, buildComputerHandoffCard,
  computerHandoffFingerprint, formatComputerHandoffResumePrompt, type ActiveComputerHandoff,
} from "./computer-handoff.js";
import {
  BROWSER_SESSION_TRANSFERRED_ERROR, TransferredBrowserSessionTombstones, extractBrowserProfileModeFromResult,
  type BrowserProfileMode, type OrchestratorBrowserTransferCandidate,
} from "./computer-session-transfer.js";
import type { KuloConnections } from "./connections.js";
import { compact } from "./core/validation.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import type { HubMediaDelivery } from "./hub-media-delivery.js";
import { CoordinatorEventEntry, KuloStateDoc, isOrchestratorConversation, resolveTicketExecutionScope } from "./state.js";
import { canDirectStopTicket } from "./ticket-stop.js";
import { computerUseSessionId, createComputerUseExtension } from "./tools-computer-use.js";

export interface HubComputerShellOptions {
  envManager: Pick<
    EnvManager,
    "getEnvDescriptor" | "getExecutionTrustMode" | "requestComputerUse" | "subscribeComputerPreview" | "sendComputerPreviewInput"
  >;
  orchestratorBrowserIdleMs: number;
}

export interface HubComputerRuntimeDeps {
  harness: Harness;
  getRootConversationId: () => number;
  capabilities: Pick<KuloCapabilities, "configureComputerUse">;
  actionConfirmations: KuloActionConfirmations;
  connectionManager: Pick<KuloConnections, "redact">;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "broadcastTickets" | "resumeIfNotRecovering">;
  mediaDelivery: Pick<HubMediaDelivery, "mediaSource" | "validateMediaSource">;
  resolveOrchestratorTargetEnvId: (conversationId: number, toolTaskId: number | undefined, context: Context) => Promise<{ topicId: string; envId: string }>;
  reconfigureConversations: (context: Context) => Promise<void>;
  stopTicket: (ticketId: string, reason: string, context: Context, commandId: string) => Promise<unknown>;
  steerTicket: (params: { ticketId: string; commandId: string; text: string }, context: Context) => Promise<unknown>;
}

type ToolKind = "browser" | "desktop";

interface TrackedSession {
  ticketId: string; envId: string; tool: ToolKind; sessionId: string;
  conversationId?: number; runEpoch: number; app?: string;
}

interface OrchSession {
  topicId: string; conversationId: number; envId: string; tool: ToolKind;
  sessionId: string; profileMode?: BrowserProfileMode; app?: string; idleTimer: ReturnType<typeof setTimeout>;
}

const previewHash = (key: string) => createHash("sha256").update(key).digest("hex");
const isChat = (ticketId: string) => ticketId.startsWith("chat:");
const chatTopic = (ticketId: string) => ticketId.split(":")[1] ?? "root";
const chatHandoffKey = (topicId: string, tool: ToolKind, envId: string) => `chat:${topicId}:${tool}:${envId}`;
const chatPreviewKey = (topicId: string, tool: ToolKind, sid: string) => `chat:${topicId}:${tool}:${sid}`;
const sessKey = (ticketId: string, tool: ToolKind, sid: string) => `${ticketId}:${tool}:${sid}`;

function formatHandoff(h: Readonly<ActiveComputerHandoff> | undefined, active: boolean, tool: ToolKind) {
  if (!active || !h) return undefined;
  return compact({
    requestId: h.requestId, cardId: h.cardId, reason: h.reason, target: h.tool,
    expiresAt: h.expiresAt, url: h.url, app: h.app, interactive: tool === "browser",
  });
}

/** Owns browser/desktop computer-use sessions, human handoff cards, live previews, and idle orchestrator sessions. */
export class HubComputerController {
  readonly #env: HubComputerShellOptions["envManager"];
  readonly #idleMs: number;
  readonly #sessions = new Map<string, TrackedSession>();
  readonly #handoffs = new ActiveComputerHandoffTracker();
  readonly #orch = new Map<string, OrchSession>();
  readonly #inFlight = new Map<string, number>();
  readonly #tombstones = new TransferredBrowserSessionTombstones();
  readonly #closed = new Set<string>();
  #hydratedRef: Readonly<Record<string, TicketRecord>> | undefined;
  #settings: ComputerUseSettings = { browserEnabled: true, desktopEnabled: true };
  #runtime: HubComputerRuntimeDeps | null = null;

  private constructor(options: HubComputerShellOptions) {
    this.#env = options.envManager;
    this.#idleMs = options.orchestratorBrowserIdleMs;
  }

  static createShell(options: HubComputerShellOptions) {
    const c = new HubComputerController(options);
    const extension = createComputerUseExtension({
      scope: (api, tool) => c.#resolveScope(api, tool ?? "browser"),
      execute: (envId, req, signal) => {
        if ((req.tool === "browser" && !c.#settings.browserEnabled) || (req.tool === "desktop" && !c.#settings.desktopEnabled)) {
          throw new Error(`${req.tool === "browser" ? "浏览器" : "桌面"}操控已关闭，请在「工具与技能 → 电脑操控」中开启。`);
        }
        return c.#env.requestComputerUse(envId, req, signal);
      },
      sessionOpened: (scope, tool, sid) => c.#onSessionOpened(scope, tool, sid),
      callStarted: (scope, tool) => {
        if (tool !== "browser" || !isChat(scope.ticketId)) return;
        const tid = chatTopic(scope.ticketId);
        c.#inFlight.set(tid, (c.#inFlight.get(tid) ?? 0) + 1);
      },
      callFinished: (scope, tool, sid, req, res) => {
        if (tool !== "browser" || !isChat(scope.ticketId)) return;
        const tid = chatTopic(scope.ticketId);
        const next = (c.#inFlight.get(tid) ?? 1) - 1;
        if (next <= 0) c.#inFlight.delete(tid);
        else c.#inFlight.set(tid, next);
        if (req.action === "open" && res?.ok) {
          const mode = extractBrowserProfileModeFromResult(res.data);
          const entry = c.#orch.get(`${tid}:browser`);
          if (mode && entry?.sessionId === sid) entry.profileMode = mode;
        }
      },
      sessionObserved: (scope, tool, sid, app) => {
        const entry = isChat(scope.ticketId)
          ? c.#orch.get(`${chatTopic(scope.ticketId)}:${tool}`)
          : c.#sessions.get(sessKey(scope.ticketId, tool, sid));
        if (entry?.sessionId === sid) entry.app = app;
      },
      sessionClosed: async (scope, tool, sid) => {
        if (isChat(scope.ticketId)) {
          c.#forgetOrch(chatTopic(scope.ticketId), tool, sid);
          return;
        }
        const key = sessKey(scope.ticketId, tool, sid);
        c.#sessions.delete(key);
        c.#closed.add(key);
        if (tool === "browser") await c.#clearPersistedInherited(scope.ticketId, sid);
      },
      requestHandoff: (scope, input, api, ctx) => c.#requestHandoff(scope, input, api, ctx),
    });
    return { controller: c, extension };
  }

  attachRuntime(deps: HubComputerRuntimeDeps): void { this.#runtime = deps; }
  get settings(): Readonly<ComputerUseSettings> { return this.#settings; }
  setInitialSettings(settings: ComputerUseSettings): void { this.#settings = { ...settings }; }
  clearHandoff(ticketId: string) { return this.#handoffs.clear(ticketId); }
  activeOrchestratorBrowserEnvId(topicId: string): string | undefined { return this.#orch.get(`${topicId}:browser`)?.envId; }

  #rt(): HubComputerRuntimeDeps {
    if (!this.#runtime) throw new Error("HubComputerController runtime not attached.");
    return this.#runtime;
  }

  #envWithCap(envId: string, tool: ToolKind) {
    const env = this.#env.getEnvDescriptor(envId);
    return env?.online && env.capabilities.includes(`agent-${tool}`) ? env : undefined;
  }

  #effectiveMode(envId: string, baseTrustMode?: ExecutionTrustMode) {
    const descriptor = this.#env.getEnvDescriptor(envId);
    return resolveEffectiveExecutionMode({
      hubTrustMode: baseTrustMode ?? this.#env.getExecutionTrustMode(),
      descriptor,
      isLocal: descriptor?.kind === "local",
    });
  }

  #trackSession(s: TrackedSession, clearClosed = true): void {
    const key = sessKey(s.ticketId, s.tool, s.sessionId);
    if (clearClosed) this.#closed.delete(key);
    this.#sessions.set(key, s);
  }

  inspectOrchestratorBrowserForTransfer(topicId: string, _targetEnvId?: string): OrchestratorBrowserTransferCandidate | undefined {
    const e = this.#orch.get(`${topicId}:browser`);
    if (!e) return undefined;
    const profileMode: BrowserProfileMode | undefined = e.profileMode ??
      (this.#env.getEnvDescriptor(e.envId)?.kind === "local" && process.env.KULO_BROWSER_AUTO_CONNECT === "1" ? "auto_connect" : undefined);
    return compact({
      topicId, envId: e.envId, sessionId: e.sessionId, profileMode,
      hasActiveHandoff: this.#handoffs.hasActiveHandoff(chatHandoffKey(topicId, "browser", e.envId), e.sessionId),
      hasInFlightCall: (this.#inFlight.get(topicId) ?? 0) > 0,
    });
  }

  commitOrchestratorBrowserTransferToTicket(input: {
    topicId: string; expectedSessionId: string; envId: string; ticketId: string; workerConversationId?: number; runEpoch: number;
  }): boolean {
    const orchKey = `${input.topicId}:browser`;
    const live = this.#orch.get(orchKey);
    if (!live || live.sessionId !== input.expectedSessionId || live.envId !== input.envId) return false;
    if (this.#handoffs.hasActiveHandoff(chatHandoffKey(input.topicId, "browser", input.envId), live.sessionId)) return false;
    if ((this.#inFlight.get(input.topicId) ?? 0) > 0) return false;
    clearTimeout(live.idleTimer);
    this.#orch.delete(orchKey);
    this.#trackSession(compact({
      ticketId: input.ticketId, envId: input.envId, tool: "browser" as const, sessionId: live.sessionId,
      conversationId: input.workerConversationId, runEpoch: input.runEpoch,
    }));
    this.#tombstones.mark(live.sessionId);
    return true;
  }

  async configureComputerUse(input: ComputerUseConfigurationInput): Promise<{ computerUse: ComputerUseSettings; revision: number }> {
    const rt = this.#rt();
    const result = await rt.capabilities.configureComputerUse(input);
    const prev = this.#settings;
    this.#settings = { ...result.computerUse };
    if (prev.browserEnabled && !result.computerUse.browserEnabled) await this.#closeOrch((e) => e.tool === "browser", false);
    if (prev.desktopEnabled && !result.computerUse.desktopEnabled) await this.#closeOrch((e) => e.tool === "desktop", false);
    await rt.reconfigureConversations(BACKGROUND_CONTEXT);
    return result;
  }

  async #resolveScope(api: { conversationId: ConversationId; taskId: unknown }, tool: ToolKind = "browser") {
    const rt = this.#rt();
    const convId = Number(api.conversationId);
    const state = await rt.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    if (isOrchestratorConversation(api.conversationId, state)) {
      const { topicId, envId } = await rt.resolveOrchestratorTargetEnvId(convId, Number(api.taskId), BACKGROUND_CONTEXT);
      const existing = this.#orch.get(`${topicId}:${tool}`);
      if (existing && existing.envId !== envId) await this.#closeOrchEntry(existing, false);
      else if (existing) this.#touchOrch(topicId, tool, convId, envId, existing.sessionId, existing.app);
      const executionMode = this.#effectiveMode(envId);
      const runEpoch = tool === "browser" ? (state?.topics?.[topicId]?.browserSessionEpoch ?? 1) : 1;
      const ticketId = chatHandoffKey(topicId, tool, envId);
      const preservedSessionId = existing?.envId === envId ? existing.sessionId : undefined;
      const effectiveSid = preservedSessionId ?? computerUseSessionId({ ticketId, conversationId: convId, runEpoch });
      return compact({
        ticketId, conversationId: convId, runEpoch, envId, readOnly: executionMode === "sandboxed", executionMode, preservedSessionId,
        assertActive: async () => {
          if (rt.runtimeGates.isClosed()) throw new Error("Hub 已关闭。");
          const topic = (await rt.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.topics?.[topicId];
          if (!topic || topic.deletedAt) throw new Error("会话已删除。");
          if (tool === "browser" && (this.#tombstones.has(effectiveSid) || (topic.browserSessionEpoch ?? 1) !== runEpoch)) {
            throw new Error(BROWSER_SESSION_TRANSFERRED_ERROR);
          }
          if (!this.#env.getEnvDescriptor(envId)?.online) throw new Error("目标电脑已离线，操作会话已停止。");
        },
      });
    }

    const source = await rt.mediaDelivery.mediaSource(convId);
    if (!source.ticketId || !source.envId || source.runEpoch === undefined) throw new Error("电脑操作需要有效的执行任务及目标设备。");
    const curState = await rt.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    const isSubagent = Boolean(resolveTicketExecutionScope(curState, api.conversationId)?.isSubagent);
    const retained = this.#hydrateWorkerSession(curState?.tickets?.[source.ticketId], source.ticketId, convId, source.envId, source.runEpoch, tool, isSubagent);
    const frozen = curState?.ticketExecutionModes?.[source.ticketId];
    return compact({
      ticketId: source.ticketId, conversationId: convId, runEpoch: source.runEpoch, envId: source.envId,
      readOnly: Boolean(source.readOnly),
      executionMode: this.#effectiveMode(source.envId, frozen?.runEpoch === source.runEpoch ? frozen.mode : undefined),
      isSubagent: isSubagent ? true : undefined, preservedSessionId: retained?.sessionId,
      assertActive: async () => {
        const cur = await rt.mediaDelivery.mediaSource(convId);
        if (cur.ticketId !== source.ticketId || cur.envId !== source.envId || cur.runEpoch !== source.runEpoch) {
          throw new Error("电脑操作的任务执行资格已失效。");
        }
        const scope = resolveTicketExecutionScope(await rt.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT), api.conversationId);
        if (scope?.subagent && scope.subagent.state !== "running") throw new Error("子任务已停止，不能继续操作设备。");
        await rt.mediaDelivery.validateMediaSource(source);
      },
    });
  }

  #hydrateWorkerSession(
    ticket: Readonly<TicketRecord> | undefined, ticketId: string, conversationId: number,
    envId: string, runEpoch: number, tool: ToolKind, isSubagent: boolean,
  ): TrackedSession | undefined {
    const retained = [...this.#sessions.values()].find((e) =>
      e.ticketId === ticketId && e.envId === envId && e.tool === tool &&
      (e.conversationId === conversationId || (!isSubagent && e.conversationId === undefined)));
    if (retained) {
      if (!isSubagent && retained.conversationId === undefined) retained.conversationId = conversationId;
      retained.runEpoch = runEpoch;
      return retained;
    }
    const inh = tool === "browser" && !isSubagent ? ticket?.inheritedBrowserSession : undefined;
    if (!inh || inh.envId !== envId || this.#closed.has(sessKey(ticketId, "browser", inh.sessionId))) return undefined;
    const entry: TrackedSession = { ticketId, envId: inh.envId, tool: "browser", sessionId: inh.sessionId, conversationId, runEpoch };
    this.#trackSession(entry, false);
    return entry;
  }

  async #onSessionOpened(scope: { ticketId: string; conversationId: number; runEpoch: number; envId: string }, tool: ToolKind, sid: string): Promise<void> {
    if (isChat(scope.ticketId)) {
      if (tool === "browser" && this.#tombstones.has(sid)) return;
      this.#touchOrch(chatTopic(scope.ticketId), tool, scope.conversationId, scope.envId, sid);
      return;
    }
    if (!this.#env.getEnvDescriptor(scope.envId)?.capabilities.includes(`agent-${tool}`)) return;
    const key = sessKey(scope.ticketId, tool, sid);
    this.#closed.delete(key);
    if (!this.#sessions.has(key)) {
      this.#sessions.set(key, { ticketId: scope.ticketId, envId: scope.envId, tool, sessionId: sid, conversationId: scope.conversationId, runEpoch: scope.runEpoch });
    }
    await this.#rt().harness.commit(async (tx) => {
      const ticket = (await tx.doc(KuloStateDoc)).tickets[scope.ticketId];
      if (ticket?.runEpoch === scope.runEpoch && !ticket.deviceStateTouched) ticket.deviceStateTouched = true;
    }, BACKGROUND_CONTEXT);
  }

  async listComputerPreviews(topicId: string): Promise<ComputerPreviewSessionView[]> {
    const rt = this.#rt();
    if (rt.runtimeGates.isClosed() || !topicId || topicId.length > 256) return [];
    const state = await rt.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT);
    const allTopics = topicId === "*";
    if (!allTopics && (!state?.topics?.[topicId] || state.topics[topicId]!.deletedAt)) return [];
    if (state?.tickets !== this.#hydratedRef) {
      this.#hydratedRef = state?.tickets;
      for (const t of Object.values(state?.tickets ?? {})) {
        const inh = t.inheritedBrowserSession;
        if (!inh || (t.status !== "running" && !(t.status === "waiting" && t.waiting?.reason === "user"))) continue;
        const k = sessKey(t.id, "browser", inh.sessionId);
        if (!this.#sessions.has(k) && !this.#closed.has(k)) {
          this.#sessions.set(k, { ticketId: t.id, envId: inh.envId, tool: "browser", sessionId: inh.sessionId, conversationId: t.workerConversationId, runEpoch: t.runEpoch });
        }
      }
    }
    if (!this.#sessions.size && !this.#orch.size) return [];
    const views: ComputerPreviewSessionView[] = [];
    for (const [key, s] of this.#sessions) {
      const scope = s.conversationId !== undefined ? resolveTicketExecutionScope(state, s.conversationId as ConversationId) : undefined;
      const ticket = scope?.ticket ?? state?.tickets[s.ticketId];
      const env = this.#envWithCap(s.envId, s.tool);
      const originTid = ticket ? (ticket.originTopicId ?? "root") : undefined;
      const originTopic = originTid ? state?.topics?.[originTid] : undefined;
      const h = this.#handoffs.get(s.ticketId);
      const active = Boolean(h?.sessionId === s.sessionId && ticket?.status === "waiting" && ticket.waiting?.reason === "user");
      if (
        !ticket || ticket.id !== s.ticketId || (!active && (ticket.status !== "running" || ticket.runEpoch !== s.runEpoch)) ||
        ticket.envId !== s.envId || !originTopic || originTopic.deletedAt || (!allTopics && originTid !== topicId) ||
        (!active && scope?.subagent && scope.subagent.state !== "running") || !env
      ) continue;
      views.push(compact({
        id: previewHash(key), ticketId: ticket.id, tool: s.tool, envId: env.id, deviceName: env.name,
        title: ticket.title, app: s.app, handoff: formatHandoff(h, active, s.tool),
      }));
    }
    for (const e of this.#orch.values()) {
      const topic = state?.topics?.[e.topicId];
      const env = this.#envWithCap(e.envId, e.tool);
      if (!topic || topic.deletedAt || (!allTopics && e.topicId !== topicId) || !env) continue;
      const hKey = chatHandoffKey(e.topicId, e.tool, e.envId);
      const h = this.#handoffs.get(hKey);
      views.push(compact({
        id: previewHash(chatPreviewKey(e.topicId, e.tool, e.sessionId)), ticketId: hKey, tool: e.tool, envId: env.id,
        deviceName: env.name, title: topic.title?.trim() || (e.tool === "browser" ? "主对话浏览器" : "主对话桌面"),
        app: e.app, handoff: formatHandoff(h, h?.sessionId === e.sessionId, e.tool),
      }));
    }
    return views.slice(0, 16);
  }

  #findPreviewTarget(id: string) {
    for (const [key, s] of this.#sessions) {
      if (previewHash(key) === id) return { handoffKey: s.ticketId, envId: s.envId, tool: s.tool, sessionId: s.sessionId };
    }
    for (const e of this.#orch.values()) {
      if (previewHash(chatPreviewKey(e.topicId, e.tool, e.sessionId)) === id) {
        return { handoffKey: chatHandoffKey(e.topicId, e.tool, e.envId), envId: e.envId, tool: e.tool, sessionId: e.sessionId };
      }
    }
    return undefined;
  }

  async subscribeComputerPreview(id: string, topicId: string, listener: (update: ComputerPreviewUpdate) => void): Promise<() => void> {
    const session = (await this.listComputerPreviews(topicId)).some((s) => s.id === id) ? this.#findPreviewTarget(id) : undefined;
    if (!session) throw new Error("操作预览已失效。");
    let closed = false;
    let checking = false;
    let latest: ComputerPreviewUpdate | undefined;
    let unsubscribe = () => {};
    const dispose = () => {
      if (closed) return;
      closed = true;
      latest = undefined;
      unsubscribe();
    };
    // Authorize each delivered frame against the current epoch, including subagent and task stops.
    const flush = async () => {
      checking = true;
      try {
        while (!closed && latest) {
          const authorized = (await this.listComputerPreviews(topicId)).some((v) => v.id === id);
          if (closed) break;
          if (!authorized) {
            listener({ state: "closed" });
            dispose();
            break;
          }
          const update = latest;
          latest = undefined;
          listener(update);
        }
      } catch {
        if (!closed) listener({ state: "unavailable", message: "操作预览暂不可用。" });
        dispose();
      } finally {
        checking = false;
      }
    };
    unsubscribe = this.#env.subscribeComputerPreview(session.envId, { tool: session.tool, sessionId: session.sessionId }, (update) => {
      if (closed) return;
      latest = update;
      if (!checking) void flush();
    });
    if (closed) unsubscribe();
    return dispose;
  }

  async sendComputerPreviewInput(id: string, topicId: string, event: ComputerPreviewInputEvent): Promise<boolean> {
    if (this.#rt().runtimeGates.isClosed()) return false;
    const view = (await this.listComputerPreviews(topicId)).find((i) => i.id === id);
    if (!view?.handoff?.interactive || view.tool !== "browser") return false;
    const session = this.#findPreviewTarget(id);
    if (!session || !this.#handoffs.hasActiveHandoff(session.handoffKey, session.sessionId)) return false;
    return this.#env.sendComputerPreviewInput(session.envId, { tool: "browser", sessionId: session.sessionId }, event);
  }

  async #requestHandoff(
    scope: { ticketId: string; conversationId: number; runEpoch: number; envId: string },
    input: { target: ToolKind; sessionId: string; reason: string; url?: string; app?: string },
    api: { callId: string },
    context: Context,
  ): Promise<{ requestId: string; cardId?: string; expiresAt: number }> {
    const rt = this.#rt();
    const state = await rt.harness.snapshot(KuloStateDoc, context);
    const chat = isChat(scope.ticketId);
    const now = Date.now();
    const expiresAt = now + COMPUTER_HANDOFF_TTL_MS;
    let topicId: string;
    let originConvId: number;

    if (chat) {
      if (input.target !== "browser") throw new Error("主对话桌面预览目前仅支持只读观看，不能发起交互式接管。");
      topicId = chatTopic(scope.ticketId);
      if (!state?.topics?.[topicId] || state.topics[topicId]!.deletedAt) throw new Error("当前会话已失效，无法发起人工接管。");
      originConvId = scope.conversationId;
    } else {
      const ticket = state?.tickets[scope.ticketId];
      if (!ticket || ticket.status !== "running" || ticket.runEpoch !== scope.runEpoch) {
        throw new Error("当前任务已不在运行中，无法发起人工接管。");
      }
      topicId = ticket.originTopicId ?? "root";
      originConvId = ticket.originConversationId ?? rt.getRootConversationId();
    }

    const envDesc = this.#envWithCap(scope.envId, input.target);
    if (!envDesc) throw new Error(chat ? "目标设备离线或未开启浏览器操控能力。" : "目标设备离线或未开启对应电脑操控能力。");
    if (chat) {
      this.#touchOrch(topicId, "browser", scope.conversationId, scope.envId, input.sessionId, undefined,
        Math.max(this.#idleMs, COMPUTER_HANDOFF_TTL_MS + 30_000));
    } else if (!this.#sessions.has(sessKey(scope.ticketId, input.target, input.sessionId))) {
      this.#trackSession(compact({
        ticketId: scope.ticketId, envId: scope.envId, tool: input.target, sessionId: input.sessionId,
        conversationId: scope.conversationId, runEpoch: scope.runEpoch, app: input.app,
      }), false);
    }

    const safeReason = rt.connectionManager.redact(input.reason);
    const appOpt = chat ? undefined : input.app;
    const built = buildComputerHandoffCard({ target: input.target, deviceName: envDesc.name, reason: safeReason, url: input.url, app: appOpt });
    const fingerprint = computerHandoffFingerprint({
      ticketId: scope.ticketId, runEpoch: scope.runEpoch, target: input.target, sessionId: input.sessionId, reason: safeReason,
    });
    const { confirmation } = await rt.actionConfirmations.ensurePendingCard({
      conversationId: originConvId, topicId, ticketId: scope.ticketId, callId: api.callId,
      kind: "computer_handoff", fingerprint, cardInput: built.input, logicalIds: built.logicalIds,
      payload: compact({
        kind: "computer_handoff" as const, ticketId: scope.ticketId, runEpoch: scope.runEpoch, envId: scope.envId,
        target: input.target, sessionId: input.sessionId, reason: safeReason, url: input.url, app: appOpt, expiresAt,
      }),
    }, context);
    this.#handoffs.register(compact({
      requestId: confirmation.id, cardId: confirmation.cardId, ticketId: scope.ticketId, runEpoch: scope.runEpoch,
      envId: scope.envId, tool: input.target, sessionId: input.sessionId, conversationId: scope.conversationId,
      originConversationId: originConvId, reason: safeReason, url: input.url, app: appOpt, expiresAt,
    }), async () => { await this.resolveComputerHandoff(scope.ticketId, "expired"); });

    if (!chat) {
      // Silent park (`waiting.reason = "user"` WITHOUT `latestReport.state = "blocked"`) avoids duplicate coordinator card.
      await rt.harness.commit(async (tx) => {
        const live = (await tx.doc(KuloStateDoc)).tickets[scope.ticketId];
        if (!live || live.status !== "running" || live.runEpoch !== scope.runEpoch) return;
        live.waiting = compact({
          reason: "user" as const, since: now, detail: safeReason,
          waitToken: `computer-handoff:${confirmation.cardId ?? confirmation.id}`,
          cardId: confirmation.cardId, requestId: confirmation.id,
          options: [
            { id: "confirm", label: "已完成，请继续", tone: "primary" as const },
            { id: "cancel", label: "跳过并停止", tone: "secondary" as const, action: "stop" as const },
          ],
        });
        live.updatedAt = now;
      }, context);
      await rt.runtimeGates.broadcastTickets(context);
    }
    return compact({ requestId: confirmation.id, cardId: confirmation.cardId, expiresAt });
  }

  async resolveComputerHandoff(
    ticketId: string, action: "done" | "cancel" | "expired", manualInstruction?: string, context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ ok: boolean; status: string }> {
    const rt = this.#rt();
    const active = this.#handoffs.clear(ticketId);
    const label = action === "done" ? "已完成人工接管" : action === "cancel" ? "已跳过人工接管" : "人工接管已超时";
    const settlePending = async (reqId?: string) => {
      const pending = reqId ? await rt.actionConfirmations.getById(reqId, context) : undefined;
      const wasPending = Boolean(pending && (pending.status === "pending" || pending.status === "pending_orchestrator"));
      if (wasPending && pending) {
        await rt.actionConfirmations.resolveProgrammatically(pending.id, {
          status: action === "done" ? "approved" : "denied",
          selectedChoiceId: action === "done" ? "confirm" : "cancel",
          resultSummary: label, markExecuted: true,
        }, context);
      }
      return { pending, wasPending };
    };

    if (isChat(ticketId)) {
      const [, topicId = "root", rawTool] = ticketId.split(":");
      const tool: ToolKind = rawTool === "desktop" ? "desktop" : "browser";
      const { pending, wasPending } = await settlePending(active?.requestId);
      const existing = this.#orch.get(`${topicId}:${tool}`);
      if (existing) {
        if (action === "done") this.#touchOrch(topicId, tool, existing.conversationId, existing.envId, existing.sessionId, existing.app);
        else await this.#closeOrchEntry(existing, false);
      }
      const wakeConvId = active?.conversationId ?? pending?.conversationId ?? existing?.conversationId;
      if (wasPending && pending && wakeConvId !== undefined) {
        const conv = await rt.harness.conversation(wakeConvId as ConversationId, context);
        if (conv) {
          const note = manualInstruction?.trim() ? rt.connectionManager.redact(manualInstruction.trim()) : undefined;
          const content = formatComputerHandoffResumePrompt({ action, target: tool, reason: active?.reason ?? "人工接管操作", manualInstruction: note });
          await rt.harness.commit((tx) => submitAutomaticChatInput(tx, conv, {
            type: "input", requestId: `computer-handoff:${pending.id}:${action}`, content,
            entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "user_task_instruction", createdAt: Date.now() } as unknown as JsonObject },
          }), context);
          rt.runtimeGates.resumeIfNotRecovering();
        }
      }
      return { ok: true, status: action };
    }

    const ticket = (await rt.harness.snapshot(KuloStateDoc, context))?.tickets[ticketId];
    const requestId = active?.requestId ?? ticket?.waiting?.requestId;
    if (action === "cancel") {
      if (ticket && canDirectStopTicket(ticket)) {
        await rt.stopTicket(ticketId, "用户跳过人工接管并停止任务", context, `computer-handoff:${requestId ?? ticketId}:cancel`);
      } else {
        await rt.actionConfirmations.settlePendingForTicket(ticketId, "已跳过人工接管", undefined, context);
        await this.#forceCloseTicketSessions(ticketId);
      }
      return { ok: true, status: action };
    }
    const { pending } = await settlePending(requestId);
    const payload = pending?.payload.kind === "computer_handoff" ? pending.payload : undefined;
    if (action !== "done") await this.#forceCloseTicketSessions(ticketId);
    if (ticket?.status === "waiting") {
      const text = formatComputerHandoffResumePrompt({
        action, target: active?.tool ?? payload?.target ?? "browser", reason: active?.reason ?? payload?.reason ?? "人工接管操作", manualInstruction,
      });
      await rt.steerTicket({ ticketId, commandId: `computer-handoff:${requestId ?? ticketId}:${action}`, text }, context).catch(() => {});
    }
    return { ok: true, status: action };
  }

  async #clearPersistedInherited(ticketId: string, sessionId: string): Promise<void> {
    const rt = this.#runtime;
    if (!rt || rt.runtimeGates.isClosed()) return;
    await rt.harness.commit(async (tx) => {
      const ticket = (await tx.doc(KuloStateDoc)).tickets[ticketId];
      if (ticket?.inheritedBrowserSession?.sessionId === sessionId) delete ticket.inheritedBrowserSession;
    }, BACKGROUND_CONTEXT).catch(() => {});
  }

  async #readPersistedInherited(ticketId: string): Promise<InheritedBrowserSession | undefined> {
    if (!this.#runtime) return undefined;
    return (await this.#runtime.harness.snapshot(KuloStateDoc, BACKGROUND_CONTEXT))?.tickets[ticketId]?.inheritedBrowserSession;
  }

  async #closeTicketSession(ticketId: string, key: string, envId: string, tool: ToolKind, sessionId: string, strict: boolean): Promise<void> {
    if (!strict) {
      this.#sessions.delete(key);
      this.#closed.add(key);
      await this.#env.requestComputerUse(envId, { tool, action: "close", sessionId }).catch(() => {});
    } else {
      const res = await this.#env.requestComputerUse(envId, { tool, action: "close", sessionId });
      if (!res.ok) throw new Error("任务的电脑操作会话尚未关闭。");
      this.#sessions.delete(key);
      this.#closed.add(key);
    }
    if (tool === "browser") await this.#clearPersistedInherited(ticketId, sessionId);
  }

  async #forceCloseTicketSessions(ticketId: string): Promise<void> {
    const seen = new Set<string>();
    for (const [key, s] of [...this.#sessions].filter(([, v]) => v.ticketId === ticketId)) {
      seen.add(key);
      await this.#closeTicketSession(ticketId, key, s.envId, s.tool, s.sessionId, false);
    }
    const inh = await this.#readPersistedInherited(ticketId);
    const key = inh ? sessKey(ticketId, "browser", inh.sessionId) : "";
    if (inh && !seen.has(key) && !this.#closed.has(key)) {
      await this.#closeTicketSession(ticketId, key, inh.envId, "browser", inh.sessionId, false);
    }
  }

  buildTicketSessionCleanupTasks(
    ticketId: string, options: { park?: boolean; inheritedBrowserSession?: InheritedBrowserSession } = {},
  ): Array<Promise<void>> {
    if (!options.park) this.#handoffs.clear(ticketId);
    const sessions = [...this.#sessions].filter(([, s]) =>
      s.ticketId === ticketId && !(options.park && this.#handoffs.hasActiveHandoff(ticketId, s.sessionId)));
    const matched = new Set(sessions.map(([k]) => k));
    const closeInherited = async (inh: InheritedBrowserSession) => {
      const key = sessKey(ticketId, "browser", inh.sessionId);
      if (matched.has(key) || this.#closed.has(key)) return;
      if (options.park && this.#handoffs.hasActiveHandoff(ticketId, inh.sessionId)) return;
      await this.#closeTicketSession(ticketId, key, inh.envId, "browser", inh.sessionId, true);
    };
    const tasks = sessions.map(([k, s]) => this.#closeTicketSession(ticketId, k, s.envId, s.tool, s.sessionId, true));
    if (options.inheritedBrowserSession) tasks.push(closeInherited(options.inheritedBrowserSession));
    else if (!("inheritedBrowserSession" in options) && this.#runtime) {
      tasks.push(this.#readPersistedInherited(ticketId).then((inh) => (inh ? closeInherited(inh) : undefined)));
    }
    return tasks;
  }

  #touchOrch(topicId: string, tool: ToolKind, conversationId: number, envId: string, sessionId: string, app?: string, idleMs = this.#idleMs): void {
    const key = `${topicId}:${tool}`;
    const prev = this.#orch.get(key);
    if (prev) clearTimeout(prev.idleTimer);
    const profileMode = prev?.sessionId === sessionId && prev.envId === envId ? prev.profileMode : undefined;
    const hKey = chatHandoffKey(topicId, tool, envId);
    const idleTimer = setTimeout(() => {
      if (this.#runtime?.runtimeGates.isClosed() || this.#handoffs.hasActiveHandoff(hKey, sessionId)) return;
      const live = this.#orch.get(key);
      if (live?.sessionId === sessionId) void this.#closeOrchEntry(live, false);
    }, idleMs);
    idleTimer.unref?.();
    this.#orch.set(key, compact({ topicId, conversationId, envId, tool, sessionId, profileMode, app: app ?? prev?.app, idleTimer }));
  }

  #forgetOrch(topicId: string, tool: ToolKind, sessionId?: string): void {
    const key = `${topicId}:${tool}`;
    const existing = this.#orch.get(key);
    if (!existing || (sessionId && existing.sessionId !== sessionId)) return;
    clearTimeout(existing.idleTimer);
    this.#orch.delete(key);
    this.#handoffs.clear(chatHandoffKey(topicId, tool, existing.envId));
  }

  async #closeOrchEntry(e: OrchSession, allowDuringClose: boolean, sendClose = true): Promise<void> {
    const key = `${e.topicId}:${e.tool}`;
    if (this.#orch.get(key) === e) this.#orch.delete(key);
    clearTimeout(e.idleTimer);
    this.#handoffs.clear(chatHandoffKey(e.topicId, e.tool, e.envId));
    const isClosed = this.#runtime?.runtimeGates.isClosed() ?? false;
    if (sendClose && (!isClosed || allowDuringClose) && this.#env.getEnvDescriptor(e.envId)?.online) {
      await this.#env.requestComputerUse(e.envId, { tool: e.tool, action: "close", sessionId: e.sessionId }).catch(() => {});
    }
  }

  async #closeOrch(pred: (e: OrchSession) => boolean, allowDuringClose: boolean, sendClose = true): Promise<void> {
    for (const entry of [...this.#orch.values()].filter(pred)) {
      await this.#closeOrchEntry(entry, allowDuringClose, sendClose);
    }
  }

  closeOrchestratorBrowserSession(topicId: string, allowDuringClose = false): Promise<void> {
    return this.#closeOrch((s) => s.topicId === topicId, allowDuringClose);
  }
  closeOrchestratorBrowserSessionByConversation(conversationId: number, allowDuringClose = false): Promise<void> {
    return this.#closeOrch((s) => s.conversationId === conversationId, allowDuringClose);
  }
  closeOrchestratorBrowserSessionsForEnv(envId: string, sendClose = true): Promise<void> {
    return this.#closeOrch((s) => s.envId === envId, false, sendClose);
  }
  closeAllOrchestratorBrowserSessions(): Promise<void> {
    return this.#closeOrch(() => true, true);
  }
  closeAllHandoffs(): void {
    this.#handoffs.closeAll();
    this.#tombstones.clear();
  }
}
