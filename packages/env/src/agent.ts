import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import * as P from "@kulo/protocol";
import {
  buildAgentCoreProtectedPaths, buildAgentSandboxProtectedPaths, createLocalEnvServices,
  ownRuntimeProtectedPaths, prepareAgentDaemonSpawn, runAgentProjectRequest,
  type AgentStreamScope, type LocalEnvServices,
} from "./agent-stream-spawn.js";
import {
  AgentPreviewRelay, AgentTransportDialer, WsLivenessMonitor, buildPiEnvRegistration,
  notifyHubRegistration, probePublicEndpoint, type AgentHubRegistrationCallbacks,
  type AgentRegistrationOptions, type AgentTransportSelector, type AgentTransportTarget,
} from "./agent-transport.js";
import type { FlowBrowserService } from "./browser.js";
import type { ComputerUseService } from "./computer-use.js";
import { type ExternalAgentService, isExternalAgentRequest, type ExternalAgentToolPayload } from "./external-agents.js";
import { canonicalExecutionPath, type WorkerSandbox } from "./isolation.js";
import { AbortableTaskMap, HEX_32_RE, PendingRpcChannel, errMsg, isOpenWs, sendWsJson, type HubMsg } from "./rpc-channel.js";
import { primeLoginShellPath } from "./trusted-execution.js";
import { cleanupRecordedExecutions } from "./worker-supervisor.js";
import { WsStreamMux } from "./ws-stream-mux.js";

const IMMEDIATE_CLOSE_CODES = new Set([1000, 4001, 4002, 4003]);
interface AgentStreamMeta { child: ChildProcessWithoutNullStreams; scope: AgentStreamScope; sandbox?: WorkerSandbox; exited?: boolean; }

export interface KuloEnvAgentOptions extends AgentRegistrationOptions, AgentHubRegistrationCallbacks {
  hubUrl: string; spkiSHA256?: string; selectTransport?: AgentTransportSelector; rootDir: string;
  protectedPaths?: string[]; projectGrantFile?: string; browserService?: FlowBrowserService;
  computerUseService?: ComputerUseService; externalAgentService?: ExternalAgentService;
  notificationsDbPath?: string; reconnect?: boolean; streamResumeGraceMs?: number;
  handshakeTimeoutMs?: number; heartbeatIdleMs?: number; heartbeatTimeoutMs?: number;
  onSyncAvailable?: (notice: P.ClusterSyncAvailableNotification) => void;
  onStandbyWipe?: (reason: string) => void;
  onClusterHandover?: (directive: P.ClusterHandoverDirective) => void;
  onConnectionStateChange?: (registered: boolean, closeCode?: number) => void;
  onTransportFailure?: (wsUrl: string) => void;
  onLog?: (msg: string) => void;
}

export class KuloEnvAgent {
  readonly #options: KuloEnvAgentOptions;
  readonly #transport: AgentTransportDialer;
  readonly #liveness: WsLivenessMonitor;
  readonly #previews = new AgentPreviewRelay();
  readonly #rootDir: string;
  readonly #launchProtected: string[];
  readonly #getCore: (privDir?: string) => string[];
  readonly #getSandbox: (privDir?: string) => string[];
  readonly #svc: LocalEnvServices;
  readonly #mux = new WsStreamMux<AgentStreamMeta>();
  readonly #cleaningStreams = new Map<number, Promise<boolean>>();
  readonly #externalTools = new PendingRpcChannel<unknown, ExternalAgentToolPayload>();
  readonly #computerTasks = new AbortableTaskMap();
  readonly #hostActionTasks = new AbortableTaskMap();
  readonly #externalQuotaTasks = new AbortableTaskMap();
  readonly #resumeGraceMs: number;
  readonly #handshakeTimeoutMs: number;

  #ws: WebSocket | null = null;
  #socketLifetime?: AbortController;
  #hubInstanceId?: string;
  #trustMode: P.ExecutionTrustMode = P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
  #connectorsOn = false;
  #resumeOn = false;
  #graceTimer: NodeJS.Timeout | null = null;
  #registered = false;
  #controlQueue: Promise<void> = Promise.resolve();
  #stopped = false;
  #reconnectAttempt = 0;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #connectStartedAt = 0;
  #waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];

  get registered(): boolean { return this.#registered && isOpenWs(this.#ws); }
  get hasActiveExecution(): boolean {
    return [...this.#mux.streams.values()].some((e) => !e.meta.exited) ||
      this.#svc.externalAgents.hasActiveRuns || this.#hostActionTasks.size > 0 || this.#computerTasks.size > 0;
  }

  constructor(options: KuloEnvAgentOptions) {
    this.#options = options;
    this.#transport = new AgentTransportDialer({ wsUrl: options.hubUrl, spkiSHA256: options.spkiSHA256 }, options.selectTransport);
    this.#resumeGraceMs = options.streamResumeGraceMs ?? P.STREAM_RESUME_GRACE_MS;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
    this.#liveness = new WsLivenessMonitor(
      options.heartbeatIdleMs ?? 25_000, options.heartbeatTimeoutMs ?? 10_000,
      (ws) => this.#isCurrent(ws), () => this.#registered, (m) => this.#log(m),
    );
    this.#rootDir = path.resolve(options.rootDir);
    this.#launchProtected = [
      path.resolve(".env"), path.resolve(process.env.KULO_PEER_CONFIG?.trim() || path.join(os.homedir(), ".kulo", "connection.json")),
    ];
    fs.mkdirSync(this.#rootDir, { recursive: true });
    const privFallback = path.dirname(path.resolve(options.projectGrantFile ?? path.join(this.#rootDir, ".kulo-env", "project-grants.json")));
    const priv = (d?: string) => d ?? this.#svc?.projects.privateDirectory ?? privFallback;
    this.#getCore = (d) => buildAgentCoreProtectedPaths({ rootDir: this.#rootDir, privateDirectory: priv(d), extraProtectedPaths: options.protectedPaths });
    this.#getSandbox = (d) => buildAgentSandboxProtectedPaths({
      rootDir: this.#rootDir, privateDirectory: priv(d), launchProtectedPaths: this.#launchProtected, extraProtectedPaths: options.protectedPaths,
    });
    this.#svc = createLocalEnvServices({
      envId: options.envId, envName: options.name ?? `${options.envId} (${os.hostname()})`, rootDir: this.#rootDir,
      projectGrantFile: options.projectGrantFile,
      getProtectedPaths: () => [...this.#launchProtected, ...ownRuntimeProtectedPaths(), ...(options.protectedPaths ?? [])],
      getCoreProtectedPaths: () => this.#getCore(), getHostActionProtectedPaths: (d) => this.#getSandbox(d),
      getExecutionTrustMode: () => this.#trustMode, browserService: options.browserService,
      computerUseService: options.computerUseService, externalAgentService: options.externalAgentService,
      toolHandler: (inv) => this.#requestExternalTool(inv), notificationsDbPath: options.notificationsDbPath,
      onServiceRoots: (b, c) => this.#launchProtected.push(b, c),
      onNotificationStatus: (status) => { if (this.#connectorsOn && this.registered) this.#send(this.#ws!, { type: "env.connector_status", status }); },
      onNotificationBatch: (batch) => { if (this.#connectorsOn && this.registered) this.#send(this.#ws!, { type: "env.connector_events", batch }); },
    });
  }

  async start(): Promise<void> {
    this.#stopped = false;
    void primeLoginShellPath();
    await cleanupRecordedExecutions(path.join(this.#svc.projects.privateDirectory, "executions"));
    await this.#svc.externalAgents.recover?.();
    if (this.#stopped) throw new Error("Env agent stopped");
    if (this.registered) return;
    return new Promise<void>((resolve, reject) => { this.#waiters.push({ resolve, reject }); if (!this.#ws) this.#connect(); });
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    const { prev } = this.#resetConn(false, true);
    this.#transport.retire(prev, true);
    const drained = this.#transport.drained;
    for (const w of this.#waiters.splice(0)) w.reject(new Error("Env agent stopped"));
    if (this.#graceTimer) { clearTimeout(this.#graceTimer); this.#graceTimer = null; }
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; }
    await this.#svc.externalAgents.close();
    this.#svc.notificationSensor?.close();
    await this.#killAllDaemons();
    const cleanup = Promise.allSettled([this.#svc.browser.suspend(), this.#svc.computer.suspend(), this.#svc.hostActions.suspend()]);
    await drained;
    if ((await cleanup).some((r) => r.status === "rejected")) throw new Error("Some owned browser or desktop sessions could not close");
  }

  switchHub(nextHubUrl: string, spkiSHA256: string | null = this.#transport.target.spkiSHA256 ?? null, force = false): void {
    const spki = spkiSHA256 ?? undefined;
    if (!force && this.#transport.target.wsUrl === nextHubUrl && this.#transport.target.spkiSHA256 === spki &&
        this.#ws && (this.#ws.readyState === WebSocket.OPEN || this.#ws.readyState === WebSocket.CONNECTING)) return;
    this.#replaceTransport({ wsUrl: nextHubUrl, spkiSHA256: spki }, true);
  }
  reconnectTransport(nextWsUrl: string, nextSpkiSHA256?: string): void { this.#replaceTransport({ wsUrl: nextWsUrl, spkiSHA256: nextSpkiSHA256 }, false); }
  sendSyncStatus(status: P.ClusterSyncStatus): void { if (this.registered) this.#send(this.#ws!, { type: "env.sync_status", status }); }
  sendRelayStatus(report: P.EnvRelayStatusReport): void { if (this.#ws && this.#isActive(this.#ws)) this.#send(this.#ws, { ...report, type: "env.relay_status" }); }

  #isCurrent(ws: WebSocket): boolean { return ws === this.#ws && !this.#stopped; }
  #isActive(ws: WebSocket): boolean { return this.#isCurrent(ws) && this.#registered; }
  #isLive(ws: WebSocket): boolean { return this.#isActive(ws) && isOpenWs(ws); }

  #resetConn(resetTrust: boolean, abortLifetime: boolean): { prev: WebSocket | null; wasReg: boolean } {
    const prev = this.#ws, wasReg = this.#registered;
    this.#ws = null; this.#registered = false; this.#connectorsOn = false;
    if (resetTrust) this.#trustMode = P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
    this.#liveness.clear();
    if (abortLifetime) this.#socketLifetime?.abort();
    return { prev, wasReg };
  }

  #replaceTransport(target: AgentTransportTarget, switchingPrimary: boolean): void {
    if (this.#stopped) return;
    this.#reconnectAttempt = 0;
    const { prev, wasReg } = this.#resetConn(true, true);
    let cleanup: Promise<void> | undefined;
    if (switchingPrimary) { this.#hubInstanceId = undefined; this.#resumeOn = false; cleanup = this.#suspendSessions(); }
    else if (wasReg && this.#resumeOn) this.#startResumeWindow();
    this.#transport.retire(prev, switchingPrimary, cleanup);
    this.#connect(target);
    if (wasReg) this.#options.onConnectionStateChange?.(false, switchingPrimary ? 1000 : 1012);
  }

  probeConnection(): void {
    if (this.#stopped) return;
    const ws = this.#ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      if (this.#reconnectTimer || this.#transport.selecting) { this.#reconnectAttempt = 0; this.#connect(); }
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      this.#liveness.sendProbe(ws, { forcePing: true, reason: this.#registered ? "Hub connection heartbeat timed out" : "Hub registration timed out" });
    } else if (ws.readyState === WebSocket.CLOSING) ws.terminate();
    else if (ws.readyState === WebSocket.CONNECTING) {
      const elapsed = Date.now() - this.#connectStartedAt;
      if (elapsed < 0 || elapsed >= (this.#handshakeTimeoutMs > 0 ? Math.min(2_000, this.#handshakeTimeoutMs) : 2_000)) ws.terminate();
    }
  }

  #connect(target?: AgentTransportTarget): void {
    if (this.#stopped) return;
    if (this.#reconnectTimer) { clearTimeout(this.#reconnectTimer); this.#reconnectTimer = null; }
    void this.#transport.dial(target, this.#handshakeTimeoutMs, (ws) => this.#bindSocket(ws), (err) => this.#retryConnection(err));
  }

  #bindSocket(ws: WebSocket): void {
    const wsUrl = this.#transport.target.wsUrl;
    this.#liveness.clear(); this.#connectStartedAt = Date.now();
    const lifetime = new AbortController();
    this.#socketLifetime = lifetime;
    lifetime.signal.addEventListener("abort", () => {
      this.#previews.clearForWs(ws);
      this.#computerTasks.abortAll(ws); this.#hostActionTasks.abortAll(ws); this.#externalQuotaTasks.abortAll(ws);
      this.#externalTools.failForWs(ws, "Hub disconnected before task tool result was confirmed");
    }, { once: true });
    this.#ws = ws; this.#registered = false; this.#trustMode = P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;

    ws.on("open", () => {
      if (!this.#isCurrent(ws)) { ws.terminate(); return; }
      this.#reconnectAttempt = 0;
      this.#liveness.startWatch(ws); this.#liveness.armProbeTimeout(ws, "Hub registration timed out");
      this.#send(ws, buildPiEnvRegistration(this.#options, {
        rootDir: this.#rootDir, hubInstanceId: this.#hubInstanceId, activeStreams: this.#mux.activeStates(),
        browserAvailable: this.#svc.browser.available, computerCapabilities: this.#svc.computer.capabilities(),
      }));
    });
    const record = () => this.#liveness.recordActivity(ws);
    ws.on("pong", record); ws.on("ping", record);
    ws.on("message", (data, isBinary) => {
      if (!this.#isCurrent(ws)) return;
      this.#liveness.recordActivity(ws);
      if (isBinary) {
        if (!this.#registered) return;
        this.#mux.handleBinary(data, this.#resumeOn, {
          canDeliver: (e) => !e.meta.exited && !e.meta.child.killed,
          deliver: (e, payload) => { e.meta.child.stdin.write(payload); },
          sendAck: (streamId, rxSeq) => this.registered && sendWsJson(this.#ws, { type: "env.stream_ack", streamId, rxSeq }),
          onGap: (e) => { void this.#stopStream(e.streamId, true).catch(() => {}); },
        });
        return;
      }
      let msg: P.HubToEnvControlMessage;
      try { msg = JSON.parse(data.toString("utf8")) as P.HubToEnvControlMessage; } catch { return; }
      if (!msg || (!this.#registered && msg.type !== "hub.registered" && msg.type !== "hub.ping")) return;
      this.#dispatchHubMessage(ws, msg, lifetime.signal);
    });
    ws.on("close", (code, reasonBuf) => {
      lifetime.abort();
      if (ws !== this.#ws) return;
      const { wasReg } = this.#resetConn(false, false);
      const immediate = this.#stopped || IMMEDIATE_CLOSE_CODES.has(code) || this.#options.reconnect === false ||
        !this.#resumeOn || this.#resumeGraceMs <= 0;
      if (immediate) void this.#suspendSessions(); else this.#startResumeWindow();
      if (this.#stopped) return;
      const reason = reasonBuf.toString("utf8");
      if (code === 4001 || code === 4002) {
        const err = new Error(`Hub rejected env registration (${code}): ${reason}`);
        for (const w of this.#waiters.splice(0)) w.reject(err);
      } else this.#retryConnection(new Error(`Connection to Hub closed (${code}): ${reason}`));
      if (code === 1006) this.#options.onTransportFailure?.(wsUrl);
      if (wasReg) this.#options.onConnectionStateChange?.(false, code);
    });
    ws.on("error", (err) => { if (ws === this.#ws) this.#log(`WebSocket error: ${err.message}`); });
  }

  #dispatchHubMessage(ws: WebSocket, msg: P.HubToEnvControlMessage, socketSignal: AbortSignal): void {
    const svc = this.#svc;
    switch (msg.type) {
      case "hub.registered": this.#handleRegistered(ws, msg); return;
      case "hub.relay_config": if (this.#isActive(ws)) { const { type: _t, ...dir } = msg; this.#options.onRelayConfig?.(dir); } return;
      case "hub.public_probe":
        if (this.#isActive(ws)) void probePublicEndpoint(msg, socketSignal).then((res) => { if (this.#isActive(ws)) this.#send(ws, { ...res, type: "env.public_probe_result" }); });
        return;
      case "hub.execution_trust_mode": { const m = P.parseExecutionTrustMode(msg.mode); if (m) this.#trustMode = m; return; }
      case "hub.ping": this.#send(ws, { type: "env.pong", ts: msg.ts }); return;
      case "hub.open_stream": this.#spawnDaemonStream(ws, msg); return;
      case "hub.stream_ack": this.#mux.ackOutgoing(msg.streamId, msg.rxSeq, false); return;
      case "hub.close_stream": void this.#stopStream(msg.streamId, true).catch((e: unknown) => this.#log(errMsg(e, "Worker cleanup failed"))); return;
      case "hub.external_agent_request": void this.#handleExternalAgentRequest(ws, msg); return;
      case "hub.external_agent_tool_result": {
        const e = this.#externalTools.match(msg.requestId, this.#options.envId, ws);
        if (!e || ws !== this.#ws) return;
        const s = e.meta;
        if (s.runId !== msg.runId || s.taskId !== msg.taskId || s.runEpoch !== msg.runEpoch ||
            ("scopeKind" in s && s.scopeKind === "main" &&
              (msg.scopeKind !== "main" || msg.conversationId !== s.conversationId || msg.turnToken !== s.turnToken))) return;
        this.#externalTools.finish(msg.requestId, msg.error ? undefined : msg.result, msg.error ? new Error(msg.error.slice(0, 2000)) : undefined);
        return;
      }
      case "hub.project_request":
        this.#controlQueue = this.#controlQueue.then(async () => {
          if (ws === this.#ws && isOpenWs(ws)) {
            this.#send(ws, await runAgentProjectRequest(msg.requestId, msg.request, svc, this.#scopeMap(), (id) => this.#stopStream(id)));
          }
        }).catch((e: unknown) => this.#log(errMsg(e, "Project control request failed")));
        return;
      case "hub.browser_request":
        if (this.#isLive(ws)) {
          void svc.browser.request(msg.request, () => this.#isLive(ws)).then(
            (result) => this.#send(ws, { type: "env.browser_result", requestId: msg.requestId, result }),
            () => this.#send(ws, { type: "env.browser_result", requestId: msg.requestId, error: "Flow browser operation failed; check the original job before retrying" }),
          );
        }
        return;
      case "hub.computer_request":
        void this.#runAbortableRpc(ws, msg.requestId, msg.request, {
          tasks: this.#computerTasks, limit: 32, resultType: "env.computer_result",
          invalidError: "Invalid computer-use request", limitError: "Computer-use request limit reached",
          validateRequest: P.isComputerUseRequest, validateResult: P.isComputerUseResult,
          execute: (req, active, sig) => svc.computer.request(req, active, sig),
          formatError: () => "Computer-use operation was not confirmed; observe the target before retrying",
        }); return;
      case "hub.computer_cancel": if (this.#isActive(ws) && typeof msg.requestId === "string") this.#computerTasks.abort(msg.requestId, ws); return;
      case "hub.computer_preview_subscribe":
        this.#previews.subscribe(ws, msg.subscriptionId, msg.target, svc.computer, (w) => this.#isLive(w), (w, m) => this.#send(w, m)); return;
      case "hub.computer_preview_unsubscribe": this.#previews.unsubscribe(ws, msg.subscriptionId); return;
      case "hub.computer_preview_input": if (this.#isActive(ws)) svc.computer.sendPreviewInput(msg.target, msg.event); return;
      case "hub.host_action_request":
        void this.#runAbortableRpc(ws, msg.requestId, msg.request, {
          tasks: this.#hostActionTasks, limit: 16, resultType: "env.host_action_result",
          invalidError: "Invalid host action request", limitError: "Host action request limit reached",
          validateRequest: P.isHostActionRequest, validateResult: P.isHostActionResult,
          execute: (req, _a, sig) => svc.hostActions.execute(req, sig), formatError: (e) => errMsg(e, "Host action failed").slice(0, 2000),
        }); return;
      case "hub.host_action_cancel": if (this.#isActive(ws) && typeof msg.requestId === "string") this.#hostActionTasks.abort(msg.requestId, ws); return;
      case "hub.connector_config": if (this.#connectorsOn && P.isConnectorSourceConfig(msg.config)) svc.notificationSensor?.configure(msg.config); return;
      case "hub.connector_ack": if (this.#connectorsOn && msg.ack) svc.notificationSensor?.handleAck(msg.ack); return;
      case "hub.connector_call":
        if (!this.#connectorsOn || typeof msg.requestId !== "string" || !P.isConnectorCallRequest(msg.request)) return;
        void svc.sparkConnector.invoke(msg.request).then(
          (result) => { if (ws === this.#ws) sendWsJson(ws, { type: "env.connector_call_result", requestId: msg.requestId, result }); },
          (err: unknown) => { if (ws === this.#ws) sendWsJson(ws, { type: "env.connector_call_result", requestId: msg.requestId, result: { ok: false, code: "internal_error", error: errMsg(err, "连接器执行失败") } }); },
        ); return;
      case "hub.cluster_topology":
        if (!this.#registered || !P.isClusterTopology(msg.topology)) return;
        this.#options.onClusterTopology?.(msg.topology);
        if (msg.standby && this.#isCurrent(ws)) this.#options.onStandbyAuth?.(msg.standby);
        return;
      case "hub.sync_available": this.#options.onSyncAvailable?.(msg.notice); return;
      case "hub.standby_wipe": this.#options.onStandbyWipe?.(msg.reason); return;
      case "hub.cluster_handover": this.#options.onClusterHandover?.(msg.directive); return;
    }
  }

  #handleRegistered(ws: WebSocket, msg: HubMsg<"hub.registered">): void {
    if (msg.envId !== this.#options.envId || ws !== this.#ws) return;
    if (this.#graceTimer) { clearTimeout(this.#graceTimer); this.#graceTimer = null; }
    const hubRestarted = Boolean(this.#hubInstanceId && msg.hubInstanceId && this.#hubInstanceId !== msg.hubInstanceId);
    this.#hubInstanceId = msg.hubInstanceId;
    this.#trustMode = P.parseExecutionTrustMode(msg.executionTrustMode) ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
    this.#resumeOn = Boolean(msg.streamResumeSupported); this.#connectorsOn = Boolean(msg.connectorsSupported);
    const sensor = this.#svc.notificationSensor;
    if (this.#connectorsOn && sensor && msg.hubId) sensor.setHubIdentity(msg.hubId);
    this.#registered = true; this.#liveness.clearProbe();
    if (this.#connectorsOn && sensor) this.#send(ws, { type: "env.connector_status", status: sensor.status });
    if (hubRestarted) void this.#suspendSessions(true);
    else {
      const resumed = new Map((msg.resumedStreams ?? []).map((e) => [e.streamId, e.rxSeq]));
      const toClose = new Set<number>(msg.closeStreams ?? []);
      for (const [id, e] of this.#mux.streams) if (!e.meta.exited && !resumed.has(id)) toClose.add(id);
      for (const id of toClose) void this.#stopStream(id, true).catch((e: unknown) => this.#log(errMsg(e, "Worker cleanup failed")));
      for (const [id, rxSeq] of resumed) this.#mux.replay(id, rxSeq, ws);
    }
    this.#options.onConnectionStateChange?.(true);
    notifyHubRegistration(msg, this.#options, () => this.#isCurrent(ws));
    if (this.#isCurrent(ws)) { for (const w of this.#waiters.splice(0)) w.resolve(); this.#log(`Registered env '${msg.envId}' -> ${this.#rootDir}`); }
  }

  #retryConnection(error: Error): void {
    if (this.#stopped) return;
    if (this.#options.reconnect === false) { for (const w of this.#waiters.splice(0)) w.reject(error); return; }
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    const attempt = this.#reconnectAttempt++;
    const delayMs = attempt === 0 ? 300 : Math.min(15_000, 800 * 2 ** Math.min(attempt - 1, 4));
    this.#reconnectTimer = setTimeout(() => { this.#reconnectTimer = null; this.#connect(); }, delayMs).unref();
    this.#log(`${error.message}. Reconnecting in ${delayMs}ms...`);
  }

  async #suspendSessions(notifyClosed = false): Promise<void> {
    if (this.#graceTimer) { clearTimeout(this.#graceTimer); this.#graceTimer = null; }
    for (const r of await Promise.allSettled([this.#svc.browser.suspend(), this.#svc.computer.suspend(), this.#killAllDaemons(notifyClosed)])) {
      if (r.status === "rejected") this.#log(errMsg(r.reason, "Env session cleanup failed"));
    }
  }

  #startResumeWindow(): void {
    if (!this.#graceTimer) this.#graceTimer = setTimeout(() => { this.#graceTimer = null; if (!this.registered) void this.#suspendSessions(); }, this.#resumeGraceMs).unref();
  }

  #scopeMap(): Map<number, AgentStreamScope> { return new Map([...this.#mux.streams].map(([id, e]) => [id, e.meta.scope])); }

  #spawnDaemonStream(ws: WebSocket, message: HubMsg<"hub.open_stream">): void {
    const { streamId, daemonToken } = message;
    if (this.#mux.streams.has(streamId)) { this.#send(ws, { type: "env.stream_closed", streamId, error: "Duplicate execution stream" }); return; }
    let prepared: ReturnType<typeof prepareAgentDaemonSpawn>;
    try {
      prepared = prepareAgentDaemonSpawn(message, {
        rootDir: this.#rootDir, projectDirectories: this.#svc.projects, stagedWorkspaces: this.#svc.stagedWorkspaces,
        cleaningStreams: this.#cleaningStreams, streamScopes: this.#scopeMap(), executionTrustMode: this.#trustMode,
        sandboxProtectedPaths: () => this.#getSandbox(), coreProtectedPaths: () => this.#getCore(),
      });
    } catch (err) { this.#send(ws, { type: "env.stream_closed", streamId, error: errMsg(err, String(err)) }); return; }
    const [exe, ...args] = prepared.command;
    const child = spawn(exe!, [...args, "serve", "--token", daemonToken], { cwd: prepared.cwd, stdio: ["pipe", "pipe", "pipe"], env: prepared.env });
    child.stdin.on("error", () => {});
    const sequenced = this.#resumeOn;
    const scope: AgentStreamScope = {
      workspaceDir: prepared.workerSandbox?.workspaceDir, scratchDir: message.scratchDir ? canonicalExecutionPath(message.scratchDir) : undefined,
      projectId: message.projectId, executionKey: message.executionKey, controlDir: prepared.workerSandbox?.controlDir,
    };
    const entry = this.#mux.register(streamId, sequenced, { child, scope, sandbox: prepared.workerSandbox });
    this.#send(ws, { type: "env.stream_ready", streamId });

    child.stdout.on("data", (chunk: Buffer) => {
      if (this.#mux.streams.get(streamId)?.meta.child !== child || entry.meta.exited || (sequenced && !entry.buffer)) return;
      const targetWs = sequenced ? (this.registered ? this.#ws : null) : (this.#ws === ws && this.registered ? this.#ws : null);
      this.#mux.sendChunk(streamId, chunk, sequenced, targetWs, {
        onLimit: () => {
          this.#log(`[pi-env:${streamId}] Outgoing unacked buffer limit exceeded; stopping stream.`);
          void this.#stopStream(streamId, true).catch(() => {});
        },
      });
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => { const t = text.trim(); if (t) this.#log(`[pi-env:${streamId}] ${t}`); });

    const onExit = (code: number | null, err?: Error) => {
      if (this.#mux.streams.get(streamId)?.meta.child !== child || entry.meta.exited) return;
      entry.meta.exited = true; this.#mux.releaseBuffer(streamId);
      if (entry.meta.sandbox) {
        void entry.meta.sandbox.cleanup().then((p) => { if (!p) this.#mux.remove(streamId); })
          .catch((e: unknown) => this.#log(errMsg(e, "Worker cleanup failed")));
      } else this.#mux.remove(streamId);
      if (this.registered) this.#send(this.#ws!, { type: "env.stream_closed", streamId, code, error: err?.message });
    };
    child.on("error", (err) => onExit(null, err)); child.on("close", (code) => onExit(code));
  }

  async #handleExternalAgentRequest(ws: WebSocket, msg: HubMsg<"hub.external_agent_request">): Promise<void> {
    if (!this.#isLive(ws) || !HEX_32_RE.test(msg.requestId) || !isExternalAgentRequest(msg.request)) return;
    const ctrl = msg.request.operation === "quota" ? this.#externalQuotaTasks.start(msg.requestId, ws, undefined) : undefined;
    try {
      const result = await this.#svc.externalAgents.request(msg.request, ctrl?.signal);
      if (this.#isActive(ws)) this.#send(ws, { type: "env.external_agent_result", requestId: msg.requestId, result });
    } catch (err) {
      if (ws === this.#ws) this.#send(ws, { type: "env.external_agent_result", requestId: msg.requestId, error: errMsg(err, "External agent request failed").slice(0, 2000) });
    } finally { if (ctrl) this.#externalQuotaTasks.release(msg.requestId, ctrl); }
  }

  #requestExternalTool(scope: ExternalAgentToolPayload): Promise<unknown> {
    const ws = this.#ws;
    if (!ws || !this.#isLive(ws)) throw new Error("Hub is offline; task tool request was not sent");
    const main = "scopeKind" in scope && scope.scopeKind === "main"
      ? { scopeKind: "main" as const, conversationId: scope.conversationId, turnToken: scope.turnToken } : {};
    const { runId, taskId, runEpoch, cwd, allowSubagents, name, args } = scope;
    return this.#externalTools.open({
      envId: this.#options.envId, ws, meta: scope, timeoutMs: 45_000, limit: 32,
      limitError: "External task tool request limit reached", timeoutError: "Hub task tool request timed out; inspect task state before retrying",
      dispatch: (e) => this.#send(ws, { type: "env.external_agent_tool_request", requestId: e.id, ...main, runId, taskId, runEpoch, cwd, allowSubagents, name, args }),
    });
  }

  async #runAbortableRpc<TReq, TRes>(
    ws: WebSocket, requestId: string, request: TReq,
    cfg: {
      tasks: AbortableTaskMap; limit: number; resultType: "env.computer_result" | "env.host_action_result";
      invalidError: string; limitError: string; validateRequest: (r: unknown) => r is TReq;
      validateResult: (res: unknown, r: TReq) => res is TRes;
      execute: (r: TReq, active: () => boolean, sig: AbortSignal) => Promise<TRes>; formatError: (err: unknown) => string;
    },
  ): Promise<void> {
    if (!this.#isLive(ws)) return;
    const validId = typeof requestId === "string" && HEX_32_RE.test(requestId);
    if (!validId || !cfg.validateRequest(request)) {
      if (validId) this.#send(ws, { type: cfg.resultType, requestId, error: cfg.invalidError } as P.EnvToHubControlMessage);
      return;
    }
    if (cfg.tasks.has(requestId)) return;
    if (cfg.tasks.size >= cfg.limit) { this.#send(ws, { type: cfg.resultType, requestId, error: cfg.limitError } as P.EnvToHubControlMessage); return; }
    const ctrl = cfg.tasks.start(requestId, ws, undefined), active = () => this.#isLive(ws) && !ctrl.signal.aborted;
    try {
      const result = await cfg.execute(request, active, ctrl.signal);
      if (!active()) return;
      if (!cfg.validateResult(result, request)) throw new Error("Invalid RPC result");
      this.#send(ws, { type: cfg.resultType, requestId, result } as P.EnvToHubControlMessage);
    } catch (err) {
      if (active()) this.#send(ws, { type: cfg.resultType, requestId, error: cfg.formatError(err) } as P.EnvToHubControlMessage);
    } finally { cfg.tasks.release(requestId, ctrl); }
  }

  #stopStream(streamId: number, notifyClosed = false): Promise<boolean> {
    const existing = this.#cleaningStreams.get(streamId);
    if (existing) return existing;
    const cleanup = (async () => {
      this.#mux.releaseBuffer(streamId);
      const entry = this.#mux.streams.get(streamId), child = entry?.meta.child;
      const alive = () => Boolean(child && child.exitCode === null && child.signalCode === null);
      if (alive()) child!.kill("SIGTERM");
      const pending = entry?.meta.sandbox ? await entry.meta.sandbox.cleanup() : false;
      if (alive()) {
        await Promise.race([new Promise<void>((r) => child!.once("close", () => r())), new Promise<void>((r) => { setTimeout(r, 2_500).unref(); })]);
      }
      const childPending = alive();
      if (!pending && !childPending) {
        this.#mux.remove(streamId);
        if (notifyClosed && this.registered) this.#send(this.#ws!, { type: "env.stream_closed", streamId });
      }
      return pending || childPending;
    })();
    this.#cleaningStreams.set(streamId, cleanup);
    void cleanup.finally(() => this.#cleaningStreams.delete(streamId)).catch((e: unknown) => this.#log(errMsg(e, "Worker cleanup failed")));
    return cleanup;
  }

  async #killAllDaemons(notifyClosed = false): Promise<void> { await Promise.all([...this.#mux.streams.keys()].map((id) => this.#stopStream(id, notifyClosed))); }
  #send(ws: WebSocket, msg: P.EnvToHubControlMessage): void { if (this.#isCurrent(ws)) sendWsJson(ws, msg); }
  #log(msg: string): void { this.#options.onLog?.(msg); }
}
