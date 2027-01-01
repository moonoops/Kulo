import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import type { KuloCapabilities } from "../capabilities.js";
import { submitAutomaticChatInputWithMeta, type AcpMainBrainRelayDispatch } from "../chat-control.js";
import type { ChatMessageSource } from "../chat-submissions.js";
import type { KuloConnections } from "../connections.js";
import { KuloHttpError } from "../core/errors.js";
import { compact } from "../core/validation.js";
import type { HubRuntimeGates } from "../hub-kernel-ports.js";
import type { HubMediaDelivery } from "../hub-media-delivery.js";
import { CoordinatorEventEntry, KuloStateDoc, isOrchestratorConversation, resolveTicketExecutionScope } from "../state.js";
import { createComputerUseExtension } from "../tools-computer-use.js";
import {
  ComputerPreviewController,
  type ComputerPreviewEnvPort, type PreviewInputOptions, type PreviewListOptions, type PreviewSubscribeOptions,
} from "./computer-preview.js";
import { ComputerService, type ComputerExecutionContext } from "./computer-service.js";
import {
  ComputerSurfaceRegistry, DEFAULT_SURFACE_IDLE_TTL_MS,
  type CompactSurfaceSummary, type ComputerSurfaceRecord,
} from "./computer-surfaces.js";

export type HubComputerEnvPort = ComputerPreviewEnvPort
  & Pick<EnvManager, "localEnvId" | "listEnvs" | "getExecutionTrustMode" | "requestComputerUse">
  & { setComputerProtectedOrigins?(config: P.ComputerProtectedOriginsConfig): void };

export interface HubComputerShellOptions {
  envManager: HubComputerEnvPort;
  surfaceIdleMs?: number;
}

export interface HubComputerRuntimeDeps {
  harness: Harness;
  capabilities: Pick<KuloCapabilities, "configureComputerUse">;
  connectionManager: Pick<KuloConnections, "redact">;
  runtimeGates: Pick<HubRuntimeGates, "isClosed" | "resumeIfNotRecovering">;
  mediaDelivery: Pick<HubMediaDelivery, "mediaSource" | "validateMediaSource">;
  resolveChatTurnSource: (conversationId: number, toolTaskId: number | undefined, context: Context) => Promise<{ topicId: string; source?: ChatMessageSource }>;
  reconfigureConversations: (context: Context) => Promise<void>;
  steerTicket: (params: { ticketId: string; commandId: string; text: string; systemFollowUp: true }, context: Context) => Promise<unknown>;
  onAcpMainBrainRelay?: (relay: AcpMainBrainRelayDispatch, context: Context) => Promise<unknown> | void;
  onComputerSurfacesChanged?: (topicId: string, surfaces: CompactSurfaceSummary[]) => void;
}

export interface ProtectedOriginsSources {
  origins?: readonly string[];
  localPorts?: readonly (number | undefined)[];
  hubHosts?: readonly string[];
  hubPorts?: readonly (number | undefined)[];
}

const VALID_PORT = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= 65535;

/**
 * Unified Hub computer-use control surface (settings, surfaces registry, execution service,
 * live preview controller, and I2 protected-origins synchronization).
 */
export class HubComputerControl {
  readonly #env: HubComputerEnvPort;
  readonly registry: ComputerSurfaceRegistry;
  readonly service: ComputerService;
  readonly preview: ComputerPreviewController;
  #settings: P.ComputerUseSettings = { browserEnabled: true, desktopEnabled: true };
  #runtime: HubComputerRuntimeDeps | null = null;
  #protectedRevision = 0;
  #lastProtectedDigest = "";

  private constructor(options: HubComputerShellOptions) {
    this.#env = options.envManager;
    this.registry = new ComputerSurfaceRegistry({
      getEnvDescriptor: (id) => this.#env.getEnvDescriptor(id),
      closeEnvSession: async (envId, tool, sessionId) => {
        await this.#env.requestComputerUse(envId, { tool, action: "close", sessionId });
      },
      persistTopicSurfaces: (topicId, surfaces) => this.#persistTopicSurfaces(topicId, surfaces),
      onSurfacesChanged: (topicId, _views, compactSummary) => {
        this.#runtime?.onComputerSurfacesChanged?.(topicId, compactSummary);
      },
      onResolveUserRequest: (surface, req) => this.#handleResolvedUserRequest(surface, req),
      idleTtlMs: options.surfaceIdleMs ?? DEFAULT_SURFACE_IDLE_TTL_MS,
    });
    this.service = new ComputerService({
      registry: this.registry,
      isEnabled: (tool) => this.isEnabled(tool),
      listEnvs: () => this.#env.listEnvs(),
      getEnvDescriptor: (id) => this.#env.getEnvDescriptor(id),
      localEnvId: this.#env.localEnvId,
      getHubTrustMode: () => this.#env.getExecutionTrustMode(),
      getTopicTargetDeviceId: async (topicId) => {
        const st = await this.#snap();
        return st?.topics?.[topicId]?.targetDeviceId;
      },
      requestComputerUse: (envId, req, sig) => this.#env.requestComputerUse(envId, req, sig),
      markTicketDeviceStateTouched: (ticketId, runEpoch) => this.#markTicketDeviceStateTouched(ticketId, runEpoch),
      redact: (t) => this.#runtime?.connectionManager.redact(t) ?? P.redactSensitiveText(t),
    });
    this.preview = new ComputerPreviewController({
      registry: this.registry,
      env: this.#env,
      isEnabled: (tool) => this.isEnabled(tool),
      isClosed: () => this.#runtime?.runtimeGates.isClosed() ?? false,
      isTopicActive: async (topicId) => {
        const st = await this.#snap();
        const topic = st?.topics?.[topicId];
        return Boolean(topic && !topic.deletedAt);
      },
    });
  }

  static createShell(options: HubComputerShellOptions) {
    const controller = new HubComputerControl(options);
    const extension = createComputerUseExtension({
      execute: async (tool, args, api, ctx) => {
        const execCtx = await controller.#buildPiContext(api, ctx);
        return controller.service.execute(tool, args, execCtx);
      },
    });
    return { controller, extension };
  }

  attachRuntime(deps: HubComputerRuntimeDeps): void {
    this.#runtime = deps;
  }

  get settings(): Readonly<P.ComputerUseSettings> {
    return this.#settings;
  }

  isEnabled(tool: P.ComputerUseTool): boolean {
    return tool === "browser" ? this.#settings.browserEnabled : this.#settings.desktopEnabled;
  }

  setInitialSettings(settings: P.ComputerUseSettings): void {
    this.#settings = { ...settings };
  }

  async hydratePersistedSurfaces(context: Context = BACKGROUND_CONTEXT): Promise<void> {
    const st = await this.#snap(context);
    if (!st?.topics) return;
    const byTopic: Record<string, readonly P.PersistedComputerSurface[] | undefined> = {};
    for (const [tid, topic] of Object.entries(st.topics)) {
      if (topic && !topic.deletedAt && topic.computerSurfaces?.length) {
        byTopic[tid] = topic.computerSurfaces;
      }
    }
    this.registry.hydrate(byTopic);
  }

  async configureComputerUse(input: P.ComputerUseConfigurationInput): Promise<{ computerUse: P.ComputerUseSettings; revision: number }> {
    const rt = this.#rt();
    const result = await rt.capabilities.configureComputerUse(input);
    const prev = this.#settings;
    this.#settings = { ...result.computerUse };
    if (prev.browserEnabled && !result.computerUse.browserEnabled) {
      await Promise.allSettled(this.registry.list("*").filter((s) => s.tool === "browser").map((s) => this.registry.close(s.id, { sendEnvClose: true })));
    }
    if (prev.desktopEnabled && !result.computerUse.desktopEnabled) {
      await Promise.allSettled(this.registry.list("*").filter((s) => s.tool === "desktop").map((s) => this.registry.close(s.id, { sendEnvClose: true })));
    }
    await rt.reconfigureConversations(BACKGROUND_CONTEXT);
    return result;
  }

  /** Collects Hub & listener origins/ports and pushes I2 protected-origin config to local & remote Envs. */
  syncProtectedOrigins(sources: ProtectedOriginsSources): void {
    if (typeof this.#env.setComputerProtectedOrigins !== "function") return;
    const origins = new Set<string>();
    const localPorts = new Set<number>();
    const hubHosts = new Set<string>();
    const hubPorts = new Set<number>();

    for (const port of sources.localPorts ?? []) if (VALID_PORT(port)) localPorts.add(port);
    for (const port of sources.hubPorts ?? []) {
      if (!VALID_PORT(port)) continue;
      hubPorts.add(port);
      localPorts.add(port);
      origins.add(`http://127.0.0.1:${port}`);
      origins.add(`http://localhost:${port}`);
    }
    for (const raw of sources.origins ?? []) {
      const trimmed = raw?.trim();
      if (!trimmed) continue;
      try {
        const u = new URL(trimmed);
        if (u.protocol !== "http:" && u.protocol !== "https:") continue;
        origins.add(u.origin);
        if (u.hostname) hubHosts.add(u.hostname.replace(/^\[|\]$/g, "").toLowerCase());
        const port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
        if (VALID_PORT(port)) hubPorts.add(port);
      } catch { /* ignore malformed URL */ }
    }
    for (const host of sources.hubHosts ?? []) {
      const h = host?.trim().replace(/^\[|\]$/g, "").toLowerCase();
      if (h && h.length <= 256) hubHosts.add(h);
    }

    const base = {
      origins: [...origins].sort().slice(0, 128),
      localPorts: [...localPorts].sort((a, b) => a - b).slice(0, 64),
      hubHosts: [...hubHosts].sort().slice(0, 64),
      hubPorts: [...hubPorts].sort((a, b) => a - b).slice(0, 16),
    };
    const digest = JSON.stringify(base);
    if (digest === this.#lastProtectedDigest) return;
    this.#lastProtectedDigest = digest;
    const config: P.ComputerProtectedOriginsConfig = { ...base, revision: ++this.#protectedRevision };
    if (P.isComputerProtectedOriginsConfig(config)) {
      this.#env.setComputerProtectedOrigins(config);
    }
  }

  // --- Preview & Surface REST APIs ---

  listComputerPreviews(topicId: string, opts?: PreviewListOptions) {
    return this.preview.listComputerPreviews(topicId, opts);
  }
  subscribeComputerPreview(id: string, topicId: string, listener: (u: P.ComputerPreviewUpdate) => void, opts?: PreviewSubscribeOptions) {
    return this.preview.subscribeComputerPreview(id, topicId, listener, opts);
  }
  setComputerPreviewQuality(id: string, topicId: string, quality: P.ComputerPreviewQuality) {
    return this.preview.setComputerPreviewQuality(id, topicId, quality);
  }
  sendComputerPreviewInput(id: string, topicId: string, ev: P.ComputerPreviewInputEvent, opts?: PreviewInputOptions) {
    return this.preview.sendComputerPreviewInput(id, topicId, ev, opts);
  }

  async completeUserRequest(surfaceId: string, topicId: string): Promise<{ ok: true }> {
    const res = await this.registry.resolveUserRequest(surfaceId, topicId);
    if (!res.ok) throw new KuloHttpError(404, "surface_not_found", "未找到对应的电脑操作画面。");
    return { ok: true };
  }

  async closeSurface(surfaceId: string, topicId: string): Promise<{ ok: true }> {
    const ok = await this.registry.close(surfaceId, { topicId, sendEnvClose: true });
    if (!ok) throw new KuloHttpError(404, "surface_not_found", "未找到对应的电脑操作画面。");
    return { ok: true };
  }

  // --- Lifecycle hooks ---

  onTicketEnded(ticketId: string, opts?: { park?: boolean }) {
    return this.registry.onTicketEnded(ticketId, opts);
  }
  onEnvOffline(envId: string) {
    this.registry.onEnvOffline(envId);
  }
  closeTopic(topicId: string, sendEnvClose = true) {
    return this.registry.closeTopic(topicId, sendEnvClose);
  }
  closeByConversation(conversationId: number, sendEnvClose = true) {
    return this.registry.closeByConversation(conversationId, sendEnvClose);
  }
  closeAll(sendEnvClose = true) {
    return this.registry.closeAll(sendEnvClose);
  }

  // --- Internals ---

  #rt() {
    if (!this.#runtime) throw new Error("HubComputerControl runtime not attached.");
    return this.#runtime;
  }

  #snap(ctx: Context = BACKGROUND_CONTEXT) {
    return this.#runtime ? this.#runtime.harness.snapshot(KuloStateDoc, ctx) : Promise.resolve(undefined);
  }

  async #persistTopicSurfaces(topicId: string, surfaces: P.PersistedComputerSurface[]): Promise<void> {
    const rt = this.#runtime;
    if (!rt || rt.runtimeGates.isClosed()) return;
    await rt.harness.commit(async (tx) => {
      const topic = (await tx.doc(KuloStateDoc)).topics?.[topicId];
      if (!topic || topic.deletedAt) return;
      if (surfaces.length) topic.computerSurfaces = surfaces;
      else delete topic.computerSurfaces;
    }, BACKGROUND_CONTEXT).catch(() => {});
  }

  async #markTicketDeviceStateTouched(ticketId: string, runEpoch?: number): Promise<void> {
    const rt = this.#runtime;
    if (!rt || rt.runtimeGates.isClosed()) return;
    await rt.harness.commit(async (tx) => {
      const ticket = (await tx.doc(KuloStateDoc)).tickets[ticketId];
      if (ticket && (runEpoch === undefined || ticket.runEpoch === runEpoch) && !ticket.deviceStateTouched) {
        ticket.deviceStateTouched = true;
      }
    }, BACKGROUND_CONTEXT).catch(() => {});
  }

  async #handleResolvedUserRequest(surface: Readonly<ComputerSurfaceRecord>, req: P.ComputerSurfaceUserRequest): Promise<void> {
    const rt = this.#runtime;
    if (!rt || rt.runtimeGates.isClosed()) return;
    const reason = rt.connectionManager.redact(req.reason);
    if (req.requestedBy.scope === "worker" && req.requestedBy.ticketId) {
      const ticketId = req.requestedBy.ticketId;
      const verify = surface.tool === "browser"
        ? "请先调用 kulo_browser(action='snapshot') 或 get-url 核实当前页面状态，再基于最新元素引用继续。"
        : "请先调用 kulo_desktop(action='snapshot') 核实当前窗口状态后再继续。";
      await rt.steerTicket({
        ticketId,
        commandId: `computer-user-req:${surface.id}:${req.at}`, systemFollowUp: true,
        text: `用户已完成操作（「${reason}」）。${verify}`,
      }, BACKGROUND_CONTEXT).catch(() => {});
      return;
    }
    const state = await this.#snap();
    const convId = surface.conversationId ?? state?.topics?.[surface.topicId]?.conversationId;
    if (convId === undefined) return;
    const conv = await rt.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
    if (!conv) return;
    const submitted = await rt.harness.commit((tx) => submitAutomaticChatInputWithMeta(tx, conv, {
      type: "input",
      requestId: `computer-user-req:${surface.id}:${req.at}`,
      content: `已完成：${reason}`,
      entry: { kind: CoordinatorEventEntry.kind, data: { eventKind: "user_task_instruction", createdAt: Date.now() } as unknown as JsonObject },
    }), BACKGROUND_CONTEXT);
    if (submitted.acpRelay && rt.onAcpMainBrainRelay) {
      await Promise.resolve(rt.onAcpMainBrainRelay(submitted.acpRelay, BACKGROUND_CONTEXT)).catch(() => {});
    } else {
      rt.runtimeGates.resumeIfNotRecovering();
    }
  }

  async #buildPiContext(
    api: { conversationId: ConversationId; taskId: unknown },
    ctx: Context,
  ): Promise<ComputerExecutionContext> {
    const rt = this.#rt();
    const convId = Number(api.conversationId);
    const state = await this.#snap(ctx);
    if (isOrchestratorConversation(api.conversationId, state)) {
      const { topicId, source } = await rt.resolveChatTurnSource(convId, Number(api.taskId), ctx);
      return compact({
        scope: "main" as const,
        topicId,
        conversationId: convId,
        source,
        actorId: `main:${convId}`,
        signal: ctx.abortSignal,
        assertActive: async () => {
          if (rt.runtimeGates.isClosed()) throw new Error("Hub 已关闭。");
          const topic = (await this.#snap())?.topics?.[topicId];
          if (!topic || topic.deletedAt) throw new Error("会话已删除。");
        },
      });
    }
    const source = await rt.mediaDelivery.mediaSource(convId);
    if (!source.ticketId || !source.envId || source.runEpoch === undefined) {
      throw new Error("电脑操作需要有效的执行任务及目标设备。");
    }
    const tk = state?.tickets?.[source.ticketId];
    const frozen = state?.ticketExecutionModes?.[source.ticketId];
    return compact({
      scope: "worker" as const,
      topicId: tk?.originTopicId ?? "root",
      conversationId: convId,
      ticketId: source.ticketId,
      runEpoch: source.runEpoch,
      workerDefaultEnvId: source.envId,
      readOnly: Boolean(source.readOnly),
      workerFrozenMode: frozen?.runEpoch === source.runEpoch ? frozen.mode : undefined,
      actorId: `ticket:${source.ticketId}`,
      signal: ctx.abortSignal,
      assertActive: async () => {
        const cur = await rt.mediaDelivery.mediaSource(convId);
        if (cur.ticketId !== source.ticketId || cur.envId !== source.envId || cur.runEpoch !== source.runEpoch) {
          throw new Error("电脑操作的任务执行资格已失效。");
        }
        const scope = resolveTicketExecutionScope(await this.#snap(), api.conversationId);
        if (scope?.subagent && scope.subagent.state !== "running") {
          throw new Error("子任务已停止，不能继续操作设备。");
        }
        await rt.mediaDelivery.validateMediaSource(source);
      },
    });
  }
}
