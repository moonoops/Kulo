import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import {
  resolveEffectiveExecutionMode,
  type ComputerPreviewInputEvent, type ComputerPreviewSessionView, type ComputerPreviewUpdate,
  type ComputerUseConfigurationInput, type ComputerUseSettings, type ComputerUseTool,
  type ExecutionTrustMode, type InheritedBrowserSession, type TicketRecord,
} from "@kulo/protocol";
import {
  ActiveComputerHandoffTracker, BROWSER_SESSION_TRANSFERRED_ERROR, COMPUTER_HANDOFF_TTL_MS,
  TransferredBrowserSessionTombstones, buildComputerHandoffCard, computerHandoffFingerprint,
  extractBrowserProfileModeFromResult, formatComputerHandoffResumePrompt,
  type ActiveComputerHandoff, type BrowserProfileMode, type KuloActionConfirmations,
  type OrchestratorBrowserTransferCandidate,
} from "./action-confirmations.js";
import { sha256 as previewHash } from "./capability-helpers.js";
import type { KuloCapabilities } from "./capabilities.js";
import { submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch } from "./chat-control.js";
import type { KuloConnections } from "./connections.js";
import { compact } from "./core/validation.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import type { HubMediaDelivery } from "./hub-media-delivery.js";
import { CoordinatorEventEntry, KuloStateDoc, isOrchestratorConversation, resolveTicketExecutionScope } from "./state.js";
import { canDirectStopTicket } from "./ticket-stop.js";
import { computerUseSessionId, createComputerUseExtension } from "./tools-computer-use.js";

export interface HubComputerShellOptions {
  envManager: Pick<EnvManager, "getEnvDescriptor" | "getExecutionTrustMode" | "requestComputerUse" | "subscribeComputerPreview" | "sendComputerPreviewInput">;
  orchestratorBrowserIdleMs: number;
}
export interface HubComputerRuntimeDeps {
  harness: Harness; getRootConversationId: () => number;
  capabilities: Pick<KuloCapabilities, "configureComputerUse">; actionConfirmations: KuloActionConfirmations;
  connectionManager: Pick<KuloConnections, "redact">;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "broadcastTickets" | "resumeIfNotRecovering">;
  mediaDelivery: Pick<HubMediaDelivery, "mediaSource" | "validateMediaSource">;
  resolveOrchestratorTargetEnvId: (conversationId: number, toolTaskId: number | undefined, context: Context) => Promise<{ topicId: string; envId: string }>;
  reconfigureConversations: (context: Context) => Promise<void>;
  stopTicket: (ticketId: string, reason: string, context: Context, commandId: string) => Promise<unknown>;
  steerTicket: (params: { ticketId: string; commandId: string; text: string }, context: Context) => Promise<unknown>;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, context: Context) => Promise<unknown> | void;
}

type ToolKind = ComputerUseTool;
interface TrackedSession {
  ticketId: string; envId: string; tool: ToolKind; sessionId: string; conversationId?: number; runEpoch: number; app?: string;
}
interface OrchSession {
  topicId: string; conversationId: number; envId: string; tool: ToolKind;
  sessionId: string; profileMode?: BrowserProfileMode; app?: string; idleTimer: ReturnType<typeof setTimeout>;
}

const isChat = (ticketId: string) => ticketId.startsWith("chat:");
const chatTopic = (ticketId: string) => ticketId.split(":")[1] ?? "root";
const chatHandoffKey = (topicId: string, tool: ToolKind, envId: string) => `chat:${topicId}:${tool}:${envId}`;
const sessKey = (ticketId: string, tool: ToolKind, sid: string) => `${ticketId}:${tool}:${sid}`;
const chatPreviewKey = (topicId: string, tool: ToolKind, sid: string) => sessKey(`chat:${topicId}`, tool, sid);
const HANDOFF_OPTIONS = [
  { id: "confirm", label: "已完成，请继续", tone: "primary" as const },
  { id: "cancel", label: "跳过并停止", tone: "secondary" as const, action: "stop" as const },
];
const formatHandoff = (h: Readonly<ActiveComputerHandoff> | undefined) =>
  h && compact({ requestId: h.requestId, cardId: h.cardId, reason: h.reason, target: h.tool, expiresAt: h.expiresAt, url: h.url, app: h.app, interactive: h.tool === "browser" });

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
        c.#assertEnabled(req.tool);
        return c.#env.requestComputerUse(envId, req, signal);
      },
      sessionOpened: (scope, tool, sid) => c.#onSessionOpened(scope, tool, sid),
      callStarted: (scope, tool) => c.#bumpInFlight(scope.ticketId, tool, 1),
      callFinished: (scope, tool, sid, req, res) => {
        if (!c.#bumpInFlight(scope.ticketId, tool, -1) || req.action !== "open" || !res?.ok) return;
        const mode = extractBrowserProfileModeFromResult(res.data);
        const entry = c.#orch.get(`${chatTopic(scope.ticketId)}:browser`);
        if (mode && entry?.sessionId === sid) entry.profileMode = mode;
      },
      sessionObserved: (scope, tool, sid, app) => {
        const entry = isChat(scope.ticketId) ? c.#orch.get(`${chatTopic(scope.ticketId)}:${tool}`) : c.#sessions.get(sessKey(scope.ticketId, tool, sid));
        if (entry?.sessionId === sid) entry.app = app;
      },
      sessionClosed: async (scope, tool, sid) => {
        if (isChat(scope.ticketId)) return c.#forgetOrch(chatTopic(scope.ticketId), tool, sid);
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

  #rt() {
    if (!this.#runtime) throw new Error("HubComputerController runtime not attached.");
    return this.#runtime;
  }
  #snap(ctx: Context = BACKGROUND_CONTEXT) { return this.#rt().harness.snapshot(KuloStateDoc, ctx); }
  #bumpInFlight(ticketId: string, tool: ToolKind, delta: 1 | -1) {
    if (tool !== "browser" || !isChat(ticketId)) return false;
    const tid = chatTopic(ticketId);
    const next = (this.#inFlight.get(tid) ?? 0) + delta;
    if (next <= 0) this.#inFlight.delete(tid);
    else this.#inFlight.set(tid, next);
    return true;
  }
  #enabled(tool: ToolKind) {
    return tool === "browser" ? this.#settings.browserEnabled : this.#settings.desktopEnabled;
  }
  #assertEnabled(tool: ToolKind) {
    if (!this.#enabled(tool)) throw new Error(`${tool === "browser" ? "浏览器" : "桌面"}操控已关闭，请在「工具与技能 → 电脑操控」中开启。`);
  }
  #envWithCap(envId: string, tool: ToolKind) {
    if (!this.#enabled(tool)) return;
    const env = this.#env.getEnvDescriptor(envId);
    return env?.online && env.capabilities.includes(`agent-${tool}`) ? env : undefined;
  }
  #effectiveMode(envId: string, baseTrustMode?: ExecutionTrustMode) {
    const descriptor = this.#env.getEnvDescriptor(envId);
    return resolveEffectiveExecutionMode({ hubTrustMode: baseTrustMode ?? this.#env.getExecutionTrustMode(), descriptor, isLocal: descriptor?.kind === "local" });
  }
  #trackSession(s: TrackedSession, clearClosed = true) {
    const key = sessKey(s.ticketId, s.tool, s.sessionId);
    if (clearClosed) this.#closed.delete(key);
    this.#sessions.set(key, s);
  }
  #hydrateInherited(t: Readonly<TicketRecord>, conversationId?: number) {
    const inh = t.inheritedBrowserSession;
    if (!inh) return undefined;
    const k = sessKey(t.id, "browser", inh.sessionId);
    if (this.#sessions.has(k) || this.#closed.has(k)) return this.#sessions.get(k);
    const entry: TrackedSession = { ticketId: t.id, envId: inh.envId, tool: "browser", sessionId: inh.sessionId, conversationId: conversationId ?? t.workerConversationId, runEpoch: t.runEpoch };
    this.#sessions.set(k, entry);
    return entry;
  }

  inspectOrchestratorBrowserForTransfer(topicId: string, _targetEnvId?: string): OrchestratorBrowserTransferCandidate | undefined {
    const e = this.#orch.get(`${topicId}:browser`);
    if (!e) return undefined;
    const autoConn = this.#env.getEnvDescriptor(e.envId)?.kind === "local" && process.env.KULO_BROWSER_AUTO_CONNECT === "1";
    return compact({
      topicId, envId: e.envId, sessionId: e.sessionId,
      profileMode: e.profileMode ?? (autoConn ? ("auto_connect" as const) : undefined),
      hasActiveHandoff: this.#handoffs.hasActiveHandoff(chatHandoffKey(topicId, "browser", e.envId), e.sessionId),
      hasInFlightCall: (this.#inFlight.get(topicId) ?? 0) > 0,
    });
  }

  commitOrchestratorBrowserTransferToTicket(i: {
    topicId: string; expectedSessionId: string; envId: string; ticketId: string; workerConversationId?: number; runEpoch: number;
  }): boolean {
    const orchKey = `${i.topicId}:browser`;
    const live = this.#orch.get(orchKey);
    if (
      !live || live.sessionId !== i.expectedSessionId || live.envId !== i.envId ||
      this.#handoffs.hasActiveHandoff(chatHandoffKey(i.topicId, "browser", i.envId), live.sessionId) ||
      (this.#inFlight.get(i.topicId) ?? 0) > 0
    ) return false;
    clearTimeout(live.idleTimer);
    this.#orch.delete(orchKey);
    this.#trackSession(compact({ ticketId: i.ticketId, envId: i.envId, tool: "browser" as const, sessionId: live.sessionId, conversationId: i.workerConversationId, runEpoch: i.runEpoch }));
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
    const state = await this.#snap();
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
          const topic = (await this.#snap())?.topics?.[topicId];
          if (!topic || topic.deletedAt) throw new Error("会话已删除。");
          if (tool === "browser" && (this.#tombstones.has(effectiveSid) || (topic.browserSessionEpoch ?? 1) !== runEpoch)) throw new Error(BROWSER_SESSION_TRANSFERRED_ERROR);
          if (!this.#env.getEnvDescriptor(envId)?.online) throw new Error("目标电脑已离线，操作会话已停止。");
        },
      });
    }
    const source = await rt.mediaDelivery.mediaSource(convId);
    if (!source.ticketId || !source.envId || source.runEpoch === undefined) throw new Error("电脑操作需要有效的执行任务及目标设备。");
    const curState = await this.#snap();
    const isSubagent = Boolean(resolveTicketExecutionScope(curState, api.conversationId)?.isSubagent);
    const retained = this.#hydrateWorkerSession(curState?.tickets?.[source.ticketId], source.ticketId, convId, source.envId, source.runEpoch, tool, isSubagent);
    const frozen = curState?.ticketExecutionModes?.[source.ticketId];
    return compact({
      ticketId: source.ticketId, conversationId: convId, runEpoch: source.runEpoch, envId: source.envId, readOnly: Boolean(source.readOnly),
      executionMode: this.#effectiveMode(source.envId, frozen?.runEpoch === source.runEpoch ? frozen.mode : undefined),
      isSubagent: isSubagent ? true : undefined, preservedSessionId: retained?.sessionId,
      assertActive: async () => {
        const cur = await rt.mediaDelivery.mediaSource(convId);
        if (cur.ticketId !== source.ticketId || cur.envId !== source.envId || cur.runEpoch !== source.runEpoch) throw new Error("电脑操作的任务执行资格已失效。");
        const scope = resolveTicketExecutionScope(await this.#snap(), api.conversationId);
        if (scope?.subagent && scope.subagent.state !== "running") throw new Error("子任务已停止，不能继续操作设备。");
        await rt.mediaDelivery.validateMediaSource(source);
      },
    });
  }

  #hydrateWorkerSession(
    ticket: Readonly<TicketRecord> | undefined, ticketId: string, conversationId: number,
    envId: string, runEpoch: number, tool: ToolKind, isSubagent: boolean,
  ) {
    const retained = [...this.#sessions.values()].find((e) =>
      e.ticketId === ticketId && e.envId === envId && e.tool === tool && (e.conversationId === conversationId || (!isSubagent && e.conversationId === undefined)));
    if (retained) {
      if (!isSubagent && retained.conversationId === undefined) retained.conversationId = conversationId;
      retained.runEpoch = runEpoch;
      return retained;
    }
    if (tool !== "browser" || isSubagent || !ticket || ticket.inheritedBrowserSession?.envId !== envId) return undefined;
    const entry = this.#hydrateInherited(ticket, conversationId);
    if (entry) entry.runEpoch = runEpoch;
    return entry;
  }

  async #onSessionOpened(scope: { ticketId: string; conversationId: number; runEpoch: number; envId: string }, tool: ToolKind, sid: string) {
    if (isChat(scope.ticketId)) {
      if (tool !== "browser" || !this.#tombstones.has(sid)) this.#touchOrch(chatTopic(scope.ticketId), tool, scope.conversationId, scope.envId, sid);
      return;
    }
    if (!this.#env.getEnvDescriptor(scope.envId)?.capabilities.includes(`agent-${tool}`)) return;
    const key = sessKey(scope.ticketId, tool, sid);
    this.#closed.delete(key);
    if (!this.#sessions.has(key)) this.#sessions.set(key, { ticketId: scope.ticketId, envId: scope.envId, tool, sessionId: sid, conversationId: scope.conversationId, runEpoch: scope.runEpoch });
    await this.#rt().harness.commit(async (tx) => {
      const ticket = (await tx.doc(KuloStateDoc)).tickets[scope.ticketId];
      if (ticket?.runEpoch === scope.runEpoch && !ticket.deviceStateTouched) ticket.deviceStateTouched = true;
    }, BACKGROUND_CONTEXT);
  }

  async listComputerPreviews(topicId: string): Promise<ComputerPreviewSessionView[]> {
    const rt = this.#rt();
    if (rt.runtimeGates.isClosed() || !topicId || topicId.length > 256) return [];
    const state = await this.#snap();
    const all = topicId === "*";
    if (!all && (!state?.topics?.[topicId] || state.topics[topicId]!.deletedAt)) return [];
    if (state?.tickets !== this.#hydratedRef) {
      this.#hydratedRef = state?.tickets;
      for (const t of Object.values(state?.tickets ?? {})) {
        if (t.status === "running" || (t.status === "waiting" && t.waiting?.reason === "user")) this.#hydrateInherited(t);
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
      const handoff = ticket?.status === "waiting" && ticket.waiting?.reason === "user" ? this.#handoffs.get(s.ticketId, s) : undefined;
      if (
        !ticket || ticket.id !== s.ticketId || ticket.envId !== s.envId || !originTopic || originTopic.deletedAt ||
        (!all && originTid !== topicId) || !env ||
        (!handoff && (ticket.status !== "running" || ticket.runEpoch !== s.runEpoch || (scope?.subagent && scope.subagent.state !== "running")))
      ) continue;
      views.push(compact({ id: previewHash(key), ticketId: ticket.id, tool: s.tool, envId: env.id, deviceName: env.name, title: ticket.title, app: s.app, handoff: formatHandoff(handoff) }));
    }
    for (const e of this.#orch.values()) {
      const topic = state?.topics?.[e.topicId];
      const env = this.#envWithCap(e.envId, e.tool);
      if (!topic || topic.deletedAt || (!all && e.topicId !== topicId) || !env) continue;
      const hKey = chatHandoffKey(e.topicId, e.tool, e.envId);
      const h = this.#handoffs.get(hKey, e);
      views.push(compact({
        id: previewHash(chatPreviewKey(e.topicId, e.tool, e.sessionId)), ticketId: hKey, tool: e.tool, envId: env.id,
        deviceName: env.name, title: topic.title?.trim() || (e.tool === "browser" ? "主对话浏览器" : "主对话桌面"),
        app: e.app, handoff: formatHandoff(h),
      }));
    }
    return views.slice(0, 16);
  }

  #findPreviewTarget(id: string) {
    for (const [key, s] of this.#sessions) if (previewHash(key) === id) return { handoffKey: s.ticketId, envId: s.envId, tool: s.tool, sessionId: s.sessionId };
    for (const e of this.#orch.values()) {
      if (previewHash(chatPreviewKey(e.topicId, e.tool, e.sessionId)) === id) return { handoffKey: chatHandoffKey(e.topicId, e.tool, e.envId), envId: e.envId, tool: e.tool, sessionId: e.sessionId };
    }
    return undefined;
  }

  async subscribeComputerPreview(id: string, topicId: string, listener: (update: ComputerPreviewUpdate) => void): Promise<() => void> {
    const session = (await this.listComputerPreviews(topicId)).some((s) => s.id === id) ? this.#findPreviewTarget(id) : undefined;
    if (!session) throw new Error("操作预览已失效。");
    let closed = false;
    let checking = false;
    let latest: ComputerPreviewUpdate | undefined;
    let unsub = () => {};
    const dispose = () => {
      if (closed) return;
      closed = true;
      latest = undefined;
      unsub();
    };
    const flush = async () => {
      checking = true;
      try {
        while (!closed && latest) {
          if (!(await this.listComputerPreviews(topicId)).some((v) => v.id === id)) {
            if (!closed) listener({ state: "closed" });
            return dispose();
          }
          if (closed) break;
          const update = latest;
          latest = undefined;
          listener(update);
        }
      } catch {
        if (!closed) listener({ state: "unavailable", message: "操作预览暂不可用。" });
        dispose();
      } finally { checking = false; }
    };
    unsub = this.#env.subscribeComputerPreview(session.envId, { tool: session.tool, sessionId: session.sessionId }, (update) => {
      if (closed) return;
      latest = update;
      if (!checking) void flush();
    });
    if (closed) unsub();
    return dispose;
  }

  async sendComputerPreviewInput(id: string, topicId: string, event: ComputerPreviewInputEvent): Promise<boolean> {
    if (this.#rt().runtimeGates.isClosed()) return false;
    const view = (await this.listComputerPreviews(topicId)).find((i) => i.id === id);
    if (!view?.handoff?.interactive || view.tool !== "browser") return false;
    const s = this.#findPreviewTarget(id);
    if (s?.tool !== "browser" || !this.#settings.browserEnabled || !this.#handoffs.get(s.handoffKey, s)) return false;
    return this.#env.sendComputerPreviewInput(s.envId, { tool: "browser", sessionId: s.sessionId }, event);
  }

  async #requestHandoff(
    scope: { ticketId: string; conversationId: number; runEpoch: number; envId: string },
    input: { target: ToolKind; sessionId: string; reason: string; url?: string; app?: string },
    api: { callId: string }, context: Context,
  ) {
    const rt = this.#rt();
    const state = await this.#snap(context);
    const chat = isChat(scope.ticketId);
    const now = Date.now();
    const expiresAt = now + COMPUTER_HANDOFF_TTL_MS;
    const ticket = chat ? undefined : state?.tickets[scope.ticketId];
    if (chat) {
      if (input.target !== "browser") throw new Error("主对话桌面预览目前仅支持只读观看，不能发起交互式接管。");
      const t = state?.topics?.[chatTopic(scope.ticketId)];
      if (!t || t.deletedAt) throw new Error("当前会话已失效，无法发起人工接管。");
    } else if (!ticket || ticket.status !== "running" || ticket.runEpoch !== scope.runEpoch) {
      throw new Error("当前任务已不在运行中，无法发起人工接管。");
    }
    const topicId = chat ? chatTopic(scope.ticketId) : (ticket!.originTopicId ?? "root");
    const originConvId = chat ? scope.conversationId : (ticket!.originConversationId ?? rt.getRootConversationId());
    this.#assertEnabled(input.target);
    const envDesc = this.#envWithCap(scope.envId, input.target);
    if (!envDesc) throw new Error(chat ? "目标设备离线或未开启浏览器操控能力。" : "目标设备离线或未开启对应电脑操控能力。");
    if (chat) {
      this.#touchOrch(topicId, "browser", scope.conversationId, scope.envId, input.sessionId, undefined, Math.max(this.#idleMs, COMPUTER_HANDOFF_TTL_MS + 30_000));
    } else if (!this.#sessions.has(sessKey(scope.ticketId, input.target, input.sessionId))) {
      this.#trackSession(compact({ ticketId: scope.ticketId, envId: scope.envId, tool: input.target, sessionId: input.sessionId, conversationId: scope.conversationId, runEpoch: scope.runEpoch, app: input.app }), false);
    }
    const reason = rt.connectionManager.redact(input.reason);
    const app = chat ? undefined : input.app;
    const base = compact({ ticketId: scope.ticketId, runEpoch: scope.runEpoch, envId: scope.envId, sessionId: input.sessionId, reason, url: input.url, app, expiresAt });
    const built = buildComputerHandoffCard({ target: input.target, deviceName: envDesc.name, reason, url: input.url, app });
    const { confirmation } = await rt.actionConfirmations.ensurePendingCard({
      conversationId: originConvId, topicId, ticketId: scope.ticketId, callId: api.callId,
      kind: "computer_handoff", cardInput: built.input, logicalIds: built.logicalIds,
      fingerprint: computerHandoffFingerprint({ ticketId: scope.ticketId, runEpoch: scope.runEpoch, target: input.target, sessionId: input.sessionId, reason }),
      payload: { kind: "computer_handoff" as const, target: input.target, ...base },
    }, context);
    this.#handoffs.register(
      compact({ requestId: confirmation.id, cardId: confirmation.cardId, tool: input.target, conversationId: scope.conversationId, originConversationId: originConvId, ...base }),
      () => this.resolveComputerHandoff(scope.ticketId, "expired").then(() => undefined),
    );
    if (!chat) {
      await rt.harness.commit(async (tx) => {
        const live = (await tx.doc(KuloStateDoc)).tickets[scope.ticketId];
        if (!live || live.status !== "running" || live.runEpoch !== scope.runEpoch) return;
        live.waiting = compact({ reason: "user" as const, since: now, detail: reason, options: HANDOFF_OPTIONS, waitToken: `computer-handoff:${confirmation.cardId ?? confirmation.id}`, cardId: confirmation.cardId, requestId: confirmation.id });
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
          status: action === "done" ? "approved" : "denied", selectedChoiceId: action === "done" ? "confirm" : "cancel", resultSummary: label, markExecuted: true,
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
      const conv = wasPending && pending && wakeConvId !== undefined ? await rt.harness.conversation(wakeConvId as ConversationId, context) : undefined;
      if (conv && pending) {
        const note = manualInstruction?.trim() ? rt.connectionManager.redact(manualInstruction.trim()) : undefined;
        const submitted = await rt.harness.commit((tx) => submitAutomaticChatInputWithMeta(tx, conv, {
          type: "input", requestId: `computer-handoff:${pending.id}:${action}`,
          content: formatComputerHandoffResumePrompt({ action, target: tool, reason: active?.reason ?? "人工接管操作", manualInstruction: note }),
          entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "user_task_instruction", createdAt: Date.now() } as unknown as JsonObject },
        }), context);
        if (submitted.acpRelay && rt.onAcpMainBrainRelay) {
          await Promise.resolve(rt.onAcpMainBrainRelay(submitted.acpRelay, context)).catch(() => {});
        } else {
          rt.runtimeGates.resumeIfNotRecovering();
        }
      }
      return { ok: true, status: action };
    }
    const ticket = (await this.#snap(context))?.tickets[ticketId];
    const requestId = active?.requestId ?? ticket?.waiting?.requestId;
    const commandId = `computer-handoff:${requestId ?? ticketId}:${action}`;
    if (action === "cancel") {
      if (ticket && canDirectStopTicket(ticket)) await rt.stopTicket(ticketId, "用户跳过人工接管并停止任务", context, commandId);
      else {
        await rt.actionConfirmations.settlePendingForTicket(ticketId, "已跳过人工接管", undefined, context);
        await this.#forceCloseTicketSessions(ticketId);
      }
      return { ok: true, status: action };
    }
    const { pending } = await settlePending(requestId);
    const payload = pending?.payload.kind === "computer_handoff" ? pending.payload : undefined;
    if (action !== "done") await this.#forceCloseTicketSessions(ticketId);
    if (ticket?.status === "waiting") {
      const text = formatComputerHandoffResumePrompt({ action, target: active?.tool ?? payload?.target ?? "browser", reason: active?.reason ?? payload?.reason ?? "人工接管操作", manualInstruction });
      await rt.steerTicket({ ticketId, commandId, text }, context).catch(() => {});
    }
    return { ok: true, status: action };
  }

  async #clearPersistedInherited(ticketId: string, sessionId: string) {
    const rt = this.#runtime;
    if (!rt || rt.runtimeGates.isClosed()) return;
    await rt.harness.commit(async (tx) => {
      const ticket = (await tx.doc(KuloStateDoc)).tickets[ticketId];
      if (ticket?.inheritedBrowserSession?.sessionId === sessionId) delete ticket.inheritedBrowserSession;
    }, BACKGROUND_CONTEXT).catch(() => {});
  }

  async #closeTicketSession(ticketId: string, key: string, envId: string, tool: ToolKind, sessionId: string, strict: boolean) {
    if (strict) {
      const res = await this.#env.requestComputerUse(envId, { tool, action: "close", sessionId });
      if (!res.ok) throw new Error("任务的电脑操作会话尚未关闭。");
    }
    this.#sessions.delete(key);
    this.#closed.add(key);
    if (!strict) await this.#env.requestComputerUse(envId, { tool, action: "close", sessionId }).catch(() => {});
    if (tool === "browser") await this.#clearPersistedInherited(ticketId, sessionId);
  }

  #ticketCloseTasks(ticketId: string, strict: boolean, options: { park?: boolean; inheritedBrowserSession?: InheritedBrowserSession } = {}) {
    if (!options.park) this.#handoffs.clear(ticketId);
    const sessions = [...this.#sessions].filter(([, s]) => s.ticketId === ticketId && !(options.park && this.#handoffs.get(ticketId, s)));
    const matched = new Set(sessions.map(([k]) => k));
    const closeInherited = async (inh: InheritedBrowserSession) => {
      const key = sessKey(ticketId, "browser", inh.sessionId);
      if (matched.has(key) || this.#closed.has(key) || (options.park && this.#handoffs.get(ticketId, { tool: "browser", sessionId: inh.sessionId }))) return;
      await this.#closeTicketSession(ticketId, key, inh.envId, "browser", inh.sessionId, strict);
    };
    const tasks = sessions.map(([k, s]) => this.#closeTicketSession(ticketId, k, s.envId, s.tool, s.sessionId, strict));
    if (options.inheritedBrowserSession) tasks.push(closeInherited(options.inheritedBrowserSession));
    else if (!("inheritedBrowserSession" in options) && this.#runtime) {
      tasks.push(this.#snap().then((s) => s?.tickets[ticketId]?.inheritedBrowserSession).then((inh) => (inh ? closeInherited(inh) : undefined)));
    }
    return tasks;
  }

  async #forceCloseTicketSessions(ticketId: string) { for (const t of this.#ticketCloseTasks(ticketId, false)) await t; }
  buildTicketSessionCleanupTasks(ticketId: string, options: { park?: boolean; inheritedBrowserSession?: InheritedBrowserSession } = {}): Array<Promise<void>> {
    return this.#ticketCloseTasks(ticketId, true, options);
  }

  #touchOrch(topicId: string, tool: ToolKind, conversationId: number, envId: string, sessionId: string, app?: string, idleMs = this.#idleMs) {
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

  #dropOrch(e: OrchSession) {
    const key = `${e.topicId}:${e.tool}`;
    if (this.#orch.get(key) === e) this.#orch.delete(key);
    clearTimeout(e.idleTimer);
    this.#handoffs.clear(chatHandoffKey(e.topicId, e.tool, e.envId));
  }
  #forgetOrch(topicId: string, tool: ToolKind, sessionId?: string) {
    const existing = this.#orch.get(`${topicId}:${tool}`);
    if (existing && (!sessionId || existing.sessionId === sessionId)) this.#dropOrch(existing);
  }
  async #closeOrchEntry(e: OrchSession, allowDuringClose: boolean, sendClose = true) {
    this.#dropOrch(e);
    const isClosed = this.#runtime?.runtimeGates.isClosed() ?? false;
    if (sendClose && (!isClosed || allowDuringClose) && this.#env.getEnvDescriptor(e.envId)?.online) {
      await this.#env.requestComputerUse(e.envId, { tool: e.tool, action: "close", sessionId: e.sessionId }).catch(() => {});
    }
  }
  async #closeOrch(pred: (e: OrchSession) => boolean, allowDuringClose: boolean, sendClose = true) {
    for (const entry of [...this.#orch.values()].filter(pred)) await this.#closeOrchEntry(entry, allowDuringClose, sendClose);
  }

  closeOrchestratorBrowserSession(topicId: string, allowDuringClose = false): Promise<void> { return this.#closeOrch((s) => s.topicId === topicId, allowDuringClose); }
  closeOrchestratorBrowserSessionByConversation(conversationId: number, allowDuringClose = false): Promise<void> { return this.#closeOrch((s) => s.conversationId === conversationId, allowDuringClose); }
  closeOrchestratorBrowserSessionsForEnv(envId: string, sendClose = true): Promise<void> { return this.#closeOrch((s) => s.envId === envId, false, sendClose); }
  closeAllOrchestratorBrowserSessions(): Promise<void> { return this.#closeOrch(() => true, true); }
  closeAllHandoffs(): void {
    this.#handoffs.closeAll();
    this.#tombstones.clear();
  }

  /** Bind external calls to the same preview, handoff and cleanup lifecycle as built-in tasks. */
  ensureTicketSession(ticket: Readonly<TicketRecord>, tool: ToolKind, sessionId: string, app?: string): void {
    if (tool === "browser" && ticket.inheritedBrowserSession?.sessionId === sessionId) {
      const entry = this.#hydrateInherited(ticket, ticket.workerConversationId);
      if (entry) entry.runEpoch = ticket.runEpoch;
      return;
    }
    const previous = this.#sessions.get(sessKey(ticket.id, tool, sessionId));
    this.#trackSession(compact({
      ticketId: ticket.id, envId: ticket.envId, tool, sessionId, app: app ?? previous?.app,
      conversationId: ticket.workerConversationId, runEpoch: ticket.runEpoch,
    }));
  }

  async markTicketSessionClosed(ticketId: string, tool: ToolKind, sessionId: string): Promise<void> {
    const key = sessKey(ticketId, tool, sessionId);
    this.#sessions.delete(key);
    this.#closed.add(key);
    if (tool === "browser") await this.#clearPersistedInherited(ticketId, sessionId);
  }

  /** Requests an interactive human handoff card and waits on a worker-scoped ticket session. */
  async requestExternalTicketHandoff(
    scope: { ticketId: string; runEpoch: number; envId: string },
    input: { target: ToolKind; sessionId: string; reason: string; url?: string; app?: string },
    callId: string, context: Context = BACKGROUND_CONTEXT,
  ): Promise<{ requestId: string; cardId?: string; expiresAt: number }> {
    const ticket = (await this.#snap(context))?.tickets[scope.ticketId];
    return this.#requestHandoff({ ...scope, conversationId: ticket?.workerConversationId ?? 0 }, input, { callId }, context);
  }
}
