import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import * as P from "@kulo/protocol";
import { ARTIFACT_PREVIEW_CONCURRENCY, artifactPreviewError } from "./agent-artifact-preview.js";
import {
  buildAgentCoreProtectedPaths, buildAgentSandboxProtectedPaths, createLocalEnvServices,
  ownRuntimeProtectedPaths, prepareAgentDaemonSpawn, recoverLocalEnvServices, runAgentProjectRequest,
  type AgentStreamScope, type LocalEnvServices,
} from "./agent-stream-spawn.js";
import {
  AgentPreviewRelay, AgentTransportDialer, WsLivenessMonitor, buildPiEnvRegistration,
  notifyHubRegistration, probePublicEndpoint, type AgentHubRegistrationCallbacks,
  type AgentRegistrationOptions, type AgentTransportSelector, type AgentTransportTarget,
} from "./agent-transport.js";
import { invokeDeviceConnector } from "./connectors/device-connectors.js";
import { isSshOnboardingTarget, SshOnboardingTunnels } from "./connectors/ssh-onboarding-tunnel.js";
import type { ComputerUseService } from "./computer-use.js";
import { ModelCompletionTimeout } from "./model-completion-timeout.js";
import { type ExternalAgentService, isExternalAgentRequest, type ExternalAgentToolPayload } from "./external-agents.js";
import { canonicalExecutionPath, requireManagedWriteProtection, type WorkerSandbox } from "./isolation.js";
import {
  AbortableTaskMap, after, clearTimer, errMsg, HEX_32_RE, isOpenWs, mainScopeMeta,
  PendingRpcChannel, sendWsJson, SSH_PEER_RETIRED, tryCall, WsStreamMux, type HubMsg,
} from "./rpc-channel.js";

const IMMEDIATE_CLOSE = new Set([1000, 4001, 4002, 4003]);
const LEGACY_MODE = P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
interface AgentStreamMeta { child: ChildProcessWithoutNullStreams; scope: AgentStreamScope; sandbox?: WorkerSandbox; exited?: boolean; }

export interface KuloEnvAgentOptions extends AgentRegistrationOptions, AgentHubRegistrationCallbacks {
  hubUrl: string; spkiSHA256?: string; selectTransport?: AgentTransportSelector; rootDir: string;
  pairedDevice?: boolean;
  protectedPaths?: string[]; getBlockedEnvNames?: () => Iterable<string>;
  projectGrantFile?: string;
  computerUseService?: ComputerUseService; externalAgentService?: ExternalAgentService;
  notificationsDbPath?: string; reconnect?: boolean; streamResumeGraceMs?: number;
  handshakeTimeoutMs?: number; heartbeatIdleMs?: number; heartbeatTimeoutMs?: number;
  onSyncAvailable?: (notice: P.ClusterSyncAvailableNotification) => void;
  onStandbyWipe?: (reason: string) => void;
  onClusterHandover?: (directive: P.ClusterHandoverDirective) => void;
  onRemoteUpdate?: (
    request: P.RemoteDeviceUpdateRequest,
    ctx: { signal: AbortSignal; reportStatus: (status: P.RemoteDeviceUpdateStatusReport) => void },
  ) => Promise<P.RemoteDeviceUpdateResult>;
  onConnectionStateChange?: (registered: boolean, closeCode?: number) => void;
  onTransportFailure?: (wsUrl: string) => void;
  onVoiceEdgeOpen?: (msg: P.HubVoiceEdgeOpenMessage) => void;
  onVoiceEdgeCommand?: (msg: P.HubVoiceEdgeCommandMessage) => void;
  onVoiceEdgeClose?: (msg: P.HubVoiceEdgeCloseMessage) => void;
  onLog?: (msg: string) => void;
}

export class KuloEnvAgent {
  readonly #o: KuloEnvAgentOptions;
  readonly #tr: AgentTransportDialer;
  readonly #lv: WsLivenessMonitor;
  readonly #previews = new AgentPreviewRelay();
  readonly #sshTunnels = new SshOnboardingTunnels();
  readonly #root: string;
  readonly #launchProt: string[];
  readonly #v: LocalEnvServices;
  readonly #m = new WsStreamMux<AgentStreamMeta>();
  readonly #cl = new Map<number, Promise<boolean>>();
  readonly #extTools = new PendingRpcChannel<unknown, ExternalAgentToolPayload>();
  readonly #t = {
    connector: new AbortableTaskMap(), computer: new AbortableTaskMap(), hostAction: new AbortableTaskMap(),
    quota: new AbortableTaskMap(), inference: new AbortableTaskMap(), artifactPreview: new AbortableTaskMap(),
  };
  readonly #w: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  readonly #s = {
    ws: null as WebSocket | null, life: undefined as AbortController | undefined, hubId: undefined as string | undefined,
    trustMode: LEGACY_MODE as P.ExecutionTrustMode, connOn: false, resumeOn: false,
    graceT: undefined as NodeJS.Timeout | undefined, reg: false, ctrlQ: Promise.resolve(),
    stopped: false, retryN: 0, retryT: undefined as NodeJS.Timeout | undefined, connAt: 0,
    remoteUpdateBusy: false, artifactPreviewOn: false,
  };

  get registered(): boolean { return this.#s.reg && isOpenWs(this.#s.ws); }
  get hasActiveExecution(): boolean {
    return [...this.#m.streams.values()].some((e) => !e.meta.exited) ||
      this.#v.externalAgents.hasActiveRuns || this.#v.artifactPreview.active || this.#t.hostAction.size > 0 || this.#t.computer.size > 0;
  }

  constructor(options: KuloEnvAgentOptions) {
    this.#o = options;
    this.#tr = new AgentTransportDialer({ wsUrl: options.hubUrl, spkiSHA256: options.spkiSHA256 }, options.selectTransport);
    this.#lv = new WsLivenessMonitor(
      options.heartbeatIdleMs ?? 25_000, options.heartbeatTimeoutMs ?? 10_000,
      (ws) => this.#isCur(ws), () => this.#s.reg, (m) => this.#log(m),
    );
    this.#root = path.resolve(options.rootDir);
    this.#launchProt = [path.resolve(".env"), path.resolve(process.env.KULO_PEER_CONFIG?.trim() || path.join(os.homedir(), ".kulo", "connection.json"))];
    fs.mkdirSync(this.#root, { recursive: true });
    const sendConn = (m: P.EnvToHubControlMessage) => this.#s.connOn && this.registered && this.#send(this.#s.ws!, m);
    this.#v = createLocalEnvServices({
      envId: options.envId, envName: options.name ?? `${options.envId} (${os.hostname()})`, rootDir: this.#root,
      projectGrantFile: options.projectGrantFile,
      getProtectedPaths: () => [...this.#launchProt, ...ownRuntimeProtectedPaths(), ...(options.protectedPaths ?? [])],
      getCoreProtectedPaths: () => this.#prot("core"), getHostActionProtectedPaths: (d) => this.#prot("sandbox", d),
      getExecutionTrustMode: () => this.#s.trustMode,
      getBlockedEnvNames: () => options.getBlockedEnvNames?.() ?? [],
      computerUseService: options.computerUseService, externalAgentService: options.externalAgentService,
      toolHandler: (inv) => this.#reqExtTool(inv), notificationsDbPath: options.notificationsDbPath,
      onServiceRoots: (c) => this.#launchProt.push(c),
      onNotificationStatus: (status) => sendConn({ type: "env.connector_status", status }),
      onNotificationBatch: (batch) => sendConn({ type: "env.connector_events", batch }),
    });
    this.#v.externalAgents.setStreamDeltaHandler((delta) => {
      if (this.registered && this.#s.ws) this.#send(this.#s.ws, { type: "env.external_agent_stream_delta", delta });
    });
  }

  #prot(kind: "core" | "sandbox", privDir?: string) {
    if (kind === "core" && (this.#o.updateMode === "headless-runtime" || this.#o.updateMode === "desktop")) {
      requireManagedWriteProtection();
    }
    const fallback = path.dirname(path.resolve(this.#o.projectGrantFile ?? path.join(this.#root, ".kulo-env", "project-grants.json")));
    const priv = privDir ?? this.#v?.projects.privateDirectory ?? fallback;
    return kind === "core"
      ? buildAgentCoreProtectedPaths(this.#root, priv, this.#o.protectedPaths)
      : buildAgentSandboxProtectedPaths(this.#root, priv, this.#launchProt, this.#o.protectedPaths);
  }
  #graceMs() { return this.#o.streamResumeGraceMs ?? P.STREAM_RESUME_GRACE_MS; }
  #hsMs() { return this.#o.handshakeTimeoutMs ?? 15_000; }

  async start(): Promise<void> {
    this.#s.stopped = false;
    await recoverLocalEnvServices(this.#v);
    if (this.#s.stopped) throw new Error("Env agent stopped");
    if (this.registered) return;
    return new Promise<void>((resolve, reject) => {
      this.#w.push({ resolve, reject });
      if (!this.#s.ws) this.#connect();
    });
  }
  async stop(): Promise<void> {
    this.#s.stopped = true;
    const { prev } = this.#resetConn(false, true);
    this.#tr.retire(prev, true);
    const drained = this.#tr.drained;
    for (const w of this.#w.splice(0)) w.reject(new Error("Env agent stopped"));
    Object.assign(this.#s, { graceT: clearTimer(this.#s.graceT), retryT: clearTimer(this.#s.retryT) });
    await this.#v.externalAgents.close();
    this.#v.notificationSensor?.close();
    await this.#killAll();
    const cleanup = Promise.allSettled([this.#v.artifactPreview.drain(), this.#v.computer.suspend(), this.#v.hostActions.suspend()]);
    await drained;
    if ((await cleanup).some((r) => r.status === "rejected")) throw new Error("Some owned browser or desktop sessions could not close");
  }

  switchHub(nextHubUrl: string, spkiSHA256: string | null = this.#tr.target.spkiSHA256 ?? null, force = false): void {
    const spki = spkiSHA256 ?? undefined;
    const ws = this.#s.ws;
    if (
      !force && this.#tr.target.wsUrl === nextHubUrl && this.#tr.target.spkiSHA256 === spki &&
      ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
    ) return;
    this.#replaceTransport({ wsUrl: nextHubUrl, spkiSHA256: spki }, true);
  }
  reconnectTransport(wsUrl: string, spkiSHA256?: string): void { this.#replaceTransport({ wsUrl, spkiSHA256 }, false); }
  sendSyncStatus(status: P.ClusterSyncStatus): void { if (this.registered) this.#send(this.#s.ws!, { type: "env.sync_status", status }); }
  sendRelayStatus(report: P.EnvRelayStatusReport): void { if (this.#s.ws && this.#isAct(this.#s.ws)) this.#send(this.#s.ws, { ...report, type: "env.relay_status" }); }
  sendVoiceEdgeReady(msg: Omit<P.EnvVoiceEdgeReadyMessage, "type">): void { if (this.#s.ws && this.#isAct(this.#s.ws)) this.#send(this.#s.ws, { ...msg, type: "env.voice_edge.ready" }); }
  sendVoiceEdgeEvent(msg: Omit<P.EnvVoiceEdgeEventMessage, "type">): void { if (this.#s.ws && this.#isAct(this.#s.ws)) this.#send(this.#s.ws, { ...msg, type: "env.voice_edge.event" }); }
  sendVoiceEdgeClosed(msg: Omit<P.EnvVoiceEdgeClosedMessage, "type">): void { if (this.#s.ws && this.#isAct(this.#s.ws)) this.#send(this.#s.ws, { ...msg, type: "env.voice_edge.closed" }); }
  sendRemoteUpdateStatus(status: P.RemoteDeviceUpdateStatusReport): void {
    if (status.state === "up-to-date" || status.state === "error") this.#s.remoteUpdateBusy = false;
    if (this.registered) this.#send(this.#s.ws!, { type: "env.remote_update_status", status });
  }
  addLocalProtectedPort(port: number): void { this.#v.computer.addLocalProtectedPort(port); }
  removeLocalProtectedPort(port: number): void { this.#v.computer.removeLocalProtectedPort(port); }

  #isCur(ws: WebSocket) { return ws === this.#s.ws && !this.#s.stopped; }
  #isAct(ws: WebSocket) { return this.#isCur(ws) && this.#s.reg; }
  #isLive(ws: WebSocket) { return this.#isAct(ws) && isOpenWs(ws); }

  #resetConn(resetTrust: boolean, abortLife: boolean) {
    const { ws: prev, reg: wasReg } = this.#s;
    Object.assign(this.#s, { ws: null, reg: false, connOn: false, ...(resetTrust ? { trustMode: LEGACY_MODE } : {}) });
    this.#lv.clear();
    this.#v.notificationSensor?.configure({ driverId: "macos-notifications", enabled: false, mutedApps: [] });
    if (abortLife) this.#s.life?.abort();
    return { prev, wasReg };
  }
  #replaceTransport(target: AgentTransportTarget, primary: boolean) {
    if (this.#s.stopped) return;
    this.#s.retryN = 0;
    const { prev, wasReg } = this.#resetConn(true, true);
    let cleanup: Promise<void> | undefined;
    if (primary) {
      Object.assign(this.#s, { hubId: undefined, resumeOn: false });
      cleanup = this.#suspend();
    } else if (wasReg && this.#s.resumeOn) {
      this.#startGrace();
    }
    this.#tr.retire(prev, primary, cleanup);
    this.#connect(target);
    if (wasReg) this.#o.onConnectionStateChange?.(false, primary ? 1000 : 1012);
  }
  probeConnection(): void {
    if (this.#s.stopped) return;
    const ws = this.#s.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      if (!this.#s.retryT && !this.#tr.selecting) return;
      this.#s.retryN = 0;
      return this.#connect();
    }
    if (ws.readyState === WebSocket.OPEN) {
      return this.#lv.sendProbe(ws, {
        forcePing: true, reason: this.#s.reg ? "Hub connection heartbeat timed out" : "Hub registration timed out",
      });
    }
    if (ws.readyState === WebSocket.CLOSING) return ws.terminate();
    if (ws.readyState !== WebSocket.CONNECTING) return;
    const elapsed = Date.now() - this.#s.connAt;
    const hs = this.#hsMs();
    if (elapsed < 0 || elapsed >= (hs > 0 ? Math.min(2_000, hs) : 2_000)) ws.terminate();
  }

  #connect(target?: AgentTransportTarget) {
    if (this.#s.stopped) return;
    this.#s.retryT = clearTimer(this.#s.retryT);
    void this.#tr.dial(target, this.#hsMs(), (ws) => this.#bindSocket(ws), (err) => this.#retry(err));
  }
  #canOnboardSsh(): boolean {
    return process.platform !== "win32" && this.#o.pairedDevice === true && Boolean(this.#o.authToken?.trim()) && isSshOnboardingTarget(this.#tr.target);
  }
  #bindSocket(ws: WebSocket) {
    const wsUrl = this.#tr.target.wsUrl;
    this.#lv.clear();
    const life = new AbortController();
    Object.assign(this.#s, { connAt: Date.now(), life, ws, reg: false, trustMode: LEGACY_MODE });
    life.signal.addEventListener("abort", () => {
      this.#previews.clearForWs(ws);
      for (const m of Object.values(this.#t)) m.abortAll(ws);
      this.#extTools.fail("Hub disconnected before task tool result was confirmed", ws);
    }, { once: true });
    ws.on("open", () => {
      if (!this.#isCur(ws)) return ws.terminate();
      this.#s.retryN = 0;
      this.#lv.startWatch(ws);
      this.#lv.armProbeTimeout(ws, "Hub registration timed out");
      const capabilities = (this.#o.capabilities ?? []).filter((c) => c !== P.DEVICE_SSH_ONBOARDING_CAPABILITY);
      if (this.#canOnboardSsh()) capabilities.push(P.DEVICE_SSH_ONBOARDING_CAPABILITY);
      const registration = buildPiEnvRegistration({ ...this.#o, capabilities, remoteUpdateCapable: Boolean(this.#o.onRemoteUpdate) }, {
        rootDir: this.#root, hubInstanceId: this.#s.hubId, activeStreams: this.#m.activeStates(),
        computerCapabilities: this.#v.computer.capabilities(),
      });
      this.#s.artifactPreviewOn = registration.capabilities.includes(P.ARTIFACT_PREVIEW_CAPABILITY);
      this.#send(ws, registration);
    });
    const rec = () => this.#lv.recordActivity(ws);
    ws.on("pong", rec).on("ping", rec).on("error", (e) => ws === this.#s.ws && this.#log(`WebSocket error: ${e.message}`));
    ws.on("message", (data, isBin) => {
      if (!this.#isCur(ws)) return;
      this.#lv.recordActivity(ws);
      if (isBin) {
        if (!this.#s.reg) return;
        return this.#m.handleBinary(data, this.#s.resumeOn, {
          canDeliver: (e) => !e.meta.exited && !e.meta.child.killed,
          deliver: (e, p) => { e.meta.child.stdin.write(p); },
          sendAck: (streamId, rxSeq) => this.registered && sendWsJson(this.#s.ws, { type: "env.stream_ack", streamId, rxSeq }),
          onGap: (e) => { void this.#stopStream(e.streamId, true).catch(() => {}); },
        });
      }
      const raw = data.toString("utf8");
      const msg = tryCall(() => JSON.parse(raw) as P.HubToEnvControlMessage);
      if (!msg || (!this.#s.reg && msg.type !== "hub.registered" && msg.type !== "hub.ping")) return;
      this.#dispatch(ws, msg, life.signal, Buffer.isBuffer(data) ? data.length : Buffer.byteLength(raw));
    });
    ws.on("close", (code, reasonBuf) => {
      life.abort();
      if (ws !== this.#s.ws) return;
      const { wasReg } = this.#resetConn(false, false);
      if (wasReg && code === SSH_PEER_RETIRED && this.#o.pairedDevice && this.#o.updateMode === "peer-bundle" && this.#o.onConnectionStateChange) {
        this.#s.stopped = true;
        this.#o.onConnectionStateChange(false, code);
        return;
      }
      if (this.#s.stopped || IMMEDIATE_CLOSE.has(code) || this.#o.reconnect === false || !this.#s.resumeOn || this.#graceMs() <= 0) void this.#suspend();
      else this.#startGrace();
      if (this.#s.stopped) return;
      const reason = reasonBuf.toString("utf8");
      if (code === 4001 || code === 4002) {
        const err = new Error(`Hub rejected env registration (${code}): ${reason}`);
        for (const w of this.#w.splice(0)) w.reject(err);
      } else {
        this.#retry(new Error(`Connection to Hub closed (${code}): ${reason}`));
      }
      if (code === 1006) this.#o.onTransportFailure?.(wsUrl);
      if (wasReg) this.#o.onConnectionStateChange?.(false, code);
    });
  }

  #dispatch(ws: WebSocket, msg: P.HubToEnvControlMessage, sig: AbortSignal, rawBytes: number) {
    const svc = this.#v;
    switch (msg.type) {
      case "hub.registered": return this.#onReg(ws, msg);
      case "hub.relay_config": {
        if (!this.#isAct(ws)) return;
        const { type: _t, ...dir } = msg;
        return void this.#o.onRelayConfig?.(dir);
      }
      case "hub.public_probe":
        return void (this.#isAct(ws) && probePublicEndpoint(msg, sig).then((res) => this.#isAct(ws) && this.#send(ws, { ...res, type: "env.public_probe_result" })));
      case "hub.voice_edge.open":
        if (!this.#isAct(ws)) return;
        if (!this.#o.onVoiceEdgeOpen) return this.sendVoiceEdgeReady({ callId: msg.callId, ok: false, error: "Voice Edge is not supported on this Env" });
        return void this.#o.onVoiceEdgeOpen(msg);
      case "hub.voice_edge.command":
        return void (this.#isAct(ws) && this.#o.onVoiceEdgeCommand?.(msg));
      case "hub.voice_edge.close":
        return void (this.#isAct(ws) && this.#o.onVoiceEdgeClose?.(msg));
      case "hub.execution_trust_mode": {
        const m = P.parseExecutionTrustMode(msg.mode);
        if (m) this.#s.trustMode = m;
        return;
      }
      case "hub.ping": return this.#send(ws, { type: "env.pong", ts: msg.ts });
      case "hub.open_stream": return this.#spawnStream(ws, msg);
      case "hub.stream_ack": return this.#m.ackOutgoing(msg.streamId, msg.rxSeq, false);
      case "hub.close_stream": return void this.#stopStream(msg.streamId, true).catch(this.#logClean);
      case "hub.model_completion_cancel":
        return void (this.#isAct(ws) && typeof msg.requestId === "string" && this.#t.inference.abort(msg.requestId, ws));
      case "hub.external_agent_request":
        return void this.#runTaskRpc(ws, msg.requestId, msg.request, {
          tasks: msg.request?.operation === "quota" ? this.#t.quota : msg.request?.operation === "model_complete" ? this.#t.inference : undefined,
          resultType: "env.external_agent_result", validateRequest: isExternalAgentRequest,
          execute: (req, _a, s) => svc.externalAgents.request(req, s),
          formatError: (e) => errMsg(e, "External agent request failed").slice(0, 2000),
          replyOnOk: (w) => this.#isAct(w), replyOnError: (w) => w === this.#s.ws,
        });
      case "hub.external_agent_tool_result": {
        const e = this.#extTools.match(msg.requestId, this.#o.envId, ws);
        if (!e || ws !== this.#s.ws) return;
        const s = e.meta;
        if (s.runId !== msg.runId || s.taskId !== msg.taskId || s.runEpoch !== msg.runEpoch ||
            ("scopeKind" in s && s.scopeKind === "main" && (msg.scopeKind !== "main" || msg.conversationId !== s.conversationId || msg.turnToken !== s.turnToken))) return;
        return this.#extTools.finish(msg.requestId, msg.error ? undefined : msg.result, msg.error ? new Error(msg.error.slice(0, 2000)) : undefined);
      }
      case "hub.project_request":
        this.#s.ctrlQ = this.#s.ctrlQ.then(async () => {
          if (ws !== this.#s.ws || !isOpenWs(ws)) return;
          this.#send(ws, await runAgentProjectRequest(msg.requestId, msg.request, svc, this.#scopeMap(), (id) => this.#stopStream(id)));
        }).catch((e: unknown) => this.#log(errMsg(e, "Project control request failed")));
        return;
      case "hub.artifact_preview_cancel":
        return void this.#t.artifactPreview.abort(msg.requestId, ws);
      case "hub.artifact_preview_request":
        return void this.#runTaskRpc(ws, msg.requestId, msg.request, {
          tasks: this.#t.artifactPreview, limit: ARTIFACT_PREVIEW_CONCURRENCY, resultType: "env.artifact_preview_result",
          invalidError: "artifact_preview_invalid_request", limitError: "artifact_preview_busy",
          validateRequest: (r): r is P.ArtifactPreviewRequest => this.#s.artifactPreviewOn && Object.keys(msg).length === 3 &&
            rawBytes <= P.ARTIFACT_PREVIEW_MAX_REQUEST && P.isArtifactPreviewRequest(r),
          validateResult: P.isArtifactPreviewResult, execute: (req, _active, signal) => svc.artifactPreview.render(req, signal!),
          formatError: artifactPreviewError,
        });
      case "hub.computer_request":
        return void this.#runTaskRpc(ws, msg.requestId, msg.request, {
          tasks: this.#t.computer, limit: 32, resultType: "env.computer_result", invalidError: "Invalid computer-use request",
          limitError: "Computer-use request limit reached", validateRequest: P.isComputerUseRequest, validateResult: P.isComputerUseResult,
          execute: (req, active, s) => svc.computer.request(req, active, s!),
          formatError: () => "Computer-use operation was not confirmed; observe the target before retrying",
        });
      case "hub.computer_cancel":
      case "hub.host_action_cancel":
        return void (this.#isAct(ws) && typeof msg.requestId === "string" && this.#t[msg.type === "hub.computer_cancel" ? "computer" : "hostAction"].abort(msg.requestId, ws));
      case "hub.computer_preview_subscribe": return this.#previews.subscribe(ws, msg.subscriptionId, msg.target, svc.computer, (w) => this.#isLive(w), (w, m) => this.#send(w, m), msg.quality);
      case "hub.computer_preview_quality": return void (this.#isAct(ws) && (msg.quality === "mini" || msg.quality === "interactive") && this.#previews.setQuality(ws, msg.subscriptionId, msg.quality, svc.computer));
      case "hub.computer_preview_unsubscribe": return this.#previews.unsubscribe(ws, msg.subscriptionId);
      case "hub.computer_preview_input": return void (this.#isAct(ws) && svc.computer.sendPreviewInput(msg.target, msg.event));
      case "hub.computer_protected_origins": return void (this.#isAct(ws) && P.isComputerProtectedOriginsConfig(msg.config) && svc.computer.setProtectedOrigins(msg.config));
      case "hub.host_action_request":
        return void this.#runTaskRpc(ws, msg.requestId, msg.request, {
          tasks: this.#t.hostAction, limit: 16, resultType: "env.host_action_result", invalidError: "Invalid host action request",
          limitError: "Host action request limit reached", validateRequest: P.isHostActionRequest, validateResult: P.isHostActionResult,
          execute: (req, _a, s) => svc.hostActions.execute(req, s!), formatError: (e) => errMsg(e, "Host action failed").slice(0, 2000),
        });
      case "hub.connector_config": return void (this.#s.connOn && P.isConnectorSourceConfig(msg.config) && svc.notificationSensor?.configure(msg.config));
      case "hub.connector_ack": return void (this.#s.connOn && msg.ack && svc.notificationSensor?.handleAck(msg.ack));
      case "hub.connector_cancel": return void this.#t.connector.abort(msg.requestId, ws);
      case "hub.connector_call": {
        const { requestId, request } = msg, tasks = this.#t.connector;
        if (!this.#s.connOn || typeof requestId !== "string" || requestId.length > 160 || tasks.has(requestId) || !P.isConnectorCallRequest(request)) return;
        const ctrl = tasks.start(requestId, ws, undefined);
        const onboarding = request.driverId === "ssh-onboarding" && this.#canOnboardSsh()
          ? { tunnels: this.#sshTunnels, target: this.#tr.target, lifetime: sig } : undefined;
        return void invokeDeviceConnector(svc, request, ctrl.signal, onboarding).then((result) => {
          if (!ctrl.signal.aborted && this.#isLive(ws)) this.#send(ws, { type: "env.connector_call_result", requestId, result });
        }).finally(() => tasks.release(requestId, ctrl));
      }
      case "hub.cluster_topology":
        if (!this.#s.reg || !P.isClusterTopology(msg.topology)) return;
        this.#o.onClusterTopology?.(msg.topology);
        return void (msg.standby && this.#isCur(ws) && this.#o.onStandbyAuth?.(msg.standby));
      case "hub.sync_available": return void this.#o.onSyncAvailable?.(msg.notice);
      case "hub.standby_wipe": return void this.#o.onStandbyWipe?.(msg.reason);
      case "hub.cluster_handover": return void this.#o.onClusterHandover?.(msg.directive);
      case "hub.remote_update_request": return void this.#handleRemoteUpdate(ws, msg, sig);
    }
  }

  async #handleRemoteUpdate(ws: WebSocket, msg: HubMsg<"hub.remote_update_request">, sig: AbortSignal) {
    if (!this.#isLive(ws)) return;
    const { requestId, request } = msg;
    if (typeof requestId !== "string" || !requestId || requestId.length > 160) return;
    const reply = (result: P.RemoteDeviceUpdateResult) => {
      if (this.#isLive(ws)) this.#send(ws, { type: "env.remote_update_result", requestId, result });
    };
    if (!P.isRemoteDeviceUpdateRequest(request) ||
        (request.expectedArchiveSha256 !== undefined && this.#o.updateMode !== "headless-runtime") ||
        (request.expectedMacHealth !== undefined && (this.#o.updateMode !== "desktop" || process.platform !== "darwin"))) {
      return reply({ status: "failed", errorCode: "update_unsupported", error: "远程升级请求参数无效。" });
    }
    if (!this.#o.onRemoteUpdate) {
      return reply({ status: "failed", errorCode: "update_unsupported", error: "当前节点不支持远程升级。" });
    }
    if (!request.force && this.hasActiveExecution) {
      return reply({ status: "failed", errorCode: "remote_tasks_running", error: "该设备上仍有任务正在执行，继续升级将中断任务。" });
    }
    if (this.#s.remoteUpdateBusy) {
      return reply({ status: "failed", errorCode: "update_in_progress", error: "该设备正在执行升级，请稍候。" });
    }
    this.#s.remoteUpdateBusy = true;
    try {
      const result = await this.#o.onRemoteUpdate(request, {
        signal: sig,
        reportStatus: (st) => this.sendRemoteUpdateStatus(st),
      });
      if (result.status !== "accepted") this.#s.remoteUpdateBusy = false;
      reply(result);
    } catch (err) {
      this.#s.remoteUpdateBusy = false;
      reply({ status: "failed", errorCode: "update_failed", error: errMsg(err, "远程升级失败。").slice(0, 2000) });
    }
  }

  #onReg(ws: WebSocket, msg: HubMsg<"hub.registered">) {
    if (msg.envId !== this.#o.envId || ws !== this.#s.ws) return;
    const restarted = Boolean(this.#s.hubId && msg.hubInstanceId && this.#s.hubId !== msg.hubInstanceId);
    Object.assign(this.#s, {
      graceT: clearTimer(this.#s.graceT), hubId: msg.hubInstanceId,
      trustMode: P.parseExecutionTrustMode(msg.executionTrustMode) ?? LEGACY_MODE,
      resumeOn: Boolean(msg.streamResumeSupported), connOn: Boolean(msg.connectorsSupported), reg: true,
    });
    const sensor = this.#v.notificationSensor;
    if (msg.protectedOrigins && P.isComputerProtectedOriginsConfig(msg.protectedOrigins)) {
      this.#v.computer.setProtectedOrigins(msg.protectedOrigins);
    }
    if (this.#s.connOn && sensor && msg.hubId) sensor.setHubIdentity(msg.hubId);
    this.#lv.clearProbe();
    if (this.#s.connOn && sensor) this.#send(ws, { type: "env.connector_status", status: sensor.status });
    if (restarted) {
      void this.#suspend(true);
    } else {
      const resumed = new Map((msg.resumedStreams ?? []).map((e) => [e.streamId, e.rxSeq]));
      const toClose = new Set<number>(msg.closeStreams ?? []);
      for (const [id, e] of this.#m.streams) if (!e.meta.exited && !resumed.has(id)) toClose.add(id);
      for (const id of toClose) void this.#stopStream(id, true).catch(this.#logClean);
      for (const [id, rx] of resumed) this.#m.replay(id, rx, ws);
    }
    this.#o.onConnectionStateChange?.(true);
    notifyHubRegistration(msg, this.#o, () => this.#isCur(ws));
    if (!this.#isCur(ws)) return;
    for (const w of this.#w.splice(0)) w.resolve();
    this.#log(`Registered env '${msg.envId}' -> ${this.#root}`);
  }

  #retry(error: Error) {
    if (this.#s.stopped) return;
    if (this.#o.reconnect === false) {
      for (const w of this.#w.splice(0)) w.reject(error);
      return;
    }
    clearTimer(this.#s.retryT);
    const attempt = this.#s.retryN++;
    const delayMs = attempt === 0 ? 300 : Math.min(15_000, 800 * 2 ** Math.min(attempt - 1, 4));
    this.#s.retryT = after(delayMs, () => {
      this.#s.retryT = undefined;
      this.#connect();
    });
    this.#log(`${error.message}. Reconnecting in ${delayMs}ms...`);
  }
  async #suspend(notifyClosed = false) {
    this.#s.graceT = clearTimer(this.#s.graceT);
    for (const r of await Promise.allSettled([this.#v.computer.suspend(), this.#killAll(notifyClosed)])) {
      if (r.status === "rejected") this.#log(errMsg(r.reason, "Env session cleanup failed"));
    }
  }
  #startGrace() {
    this.#s.graceT ??= after(this.#graceMs(), () => {
      this.#s.graceT = undefined;
      if (!this.registered) void this.#suspend();
    });
  }
  #scopeMap() { return new Map([...this.#m.streams].map(([id, e]) => [id, e.meta.scope])); }

  #spawnStream(ws: WebSocket, msg: HubMsg<"hub.open_stream">) {
    const { streamId, daemonToken } = msg;
    if (this.#m.streams.has(streamId)) return this.#send(ws, { type: "env.stream_closed", streamId, error: "Duplicate execution stream" });
    let prep: ReturnType<typeof prepareAgentDaemonSpawn>;
    try {
      prep = prepareAgentDaemonSpawn(msg, {
        rootDir: this.#root, projects: this.#v.projects, staged: this.#v.stagedWorkspaces, cleaning: this.#cl,
        scopes: this.#scopeMap(), trustMode: this.#s.trustMode, sandboxProt: () => this.#prot("sandbox"), coreProt: () => this.#prot("core"),
        blockedEnv: () => this.#o.getBlockedEnvNames?.() ?? [],
      });
    } catch (err) {
      return this.#send(ws, { type: "env.stream_closed", streamId, error: errMsg(err, String(err)) });
    }
    const [exe, ...args] = prep.command;
    const child = spawn(exe!, [...args, "serve", "--token", daemonToken], { cwd: prep.cwd, stdio: ["pipe", "pipe", "pipe"], env: prep.env });
    child.stdin.on("error", () => {});
    const seq = this.#s.resumeOn;
    const scope: AgentStreamScope = {
      workspaceDir: prep.workerSandbox?.workspaceDir, scratchDir: msg.scratchDir ? canonicalExecutionPath(msg.scratchDir) : undefined,
      projectId: msg.projectId, executionKey: msg.executionKey, controlDir: prep.workerSandbox?.controlDir,
    };
    const entry = this.#m.register(streamId, seq, { child, scope, sandbox: prep.workerSandbox });
    this.#send(ws, { type: "env.stream_ready", streamId });
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.#m.streams.get(streamId)?.meta.child !== child || entry.meta.exited || (seq && !entry.buffer)) return;
      const targetWs = seq ? (this.registered ? this.#s.ws : null) : (this.#s.ws === ws && this.registered ? this.#s.ws : null);
      this.#m.sendChunk(streamId, chunk, seq, targetWs, {
        onLimit: () => {
          this.#log(`[pi-env:${streamId}] Outgoing unacked buffer limit exceeded; stopping stream.`);
          void this.#stopStream(streamId, true).catch(() => {});
        },
      });
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => text.trim() && this.#log(`[pi-env:${streamId}] ${text.trim()}`));
    let streamError: Error | undefined;
    child.on("error", (err) => {
      if (this.#m.streams.get(streamId) !== entry || entry.meta.exited) return;
      streamError ??= err;
      this.#log(`[pi-env:${streamId}] ${err.message}`);
      // A failed signal can also emit error. Only close confirms the writer is gone.
      if (child.pid !== undefined) void this.#stopStream(streamId);
    });
    child.once("close", (code) => {
      if (this.#m.streams.get(streamId) !== entry) return;
      entry.meta.exited = true;
      void this.#stopStream(streamId);
      if (this.registered) this.#send(this.#s.ws!, { type: "env.stream_closed", streamId, code: streamError ? null : code, error: streamError?.message });
    });
  }

  async #runTaskRpc<Q, R>(
    ws: WebSocket, requestId: string, request: Q,
    c: {
      tasks?: AbortableTaskMap; limit?: number;
      resultType: "env.computer_result" | "env.host_action_result" | "env.external_agent_result" | "env.artifact_preview_result";
      invalidError?: string; limitError?: string; validateRequest: (r: unknown) => r is Q;
      validateResult?: (res: unknown, r: Q) => res is R; execute: (r: Q, active: () => boolean, sig?: AbortSignal) => Promise<R>;
      formatError: (err: unknown) => string; replyOnError?: (ws: WebSocket) => boolean; replyOnOk?: (ws: WebSocket) => boolean;
    },
  ) {
    if (!this.#isLive(ws)) return;
    const reply = (body: Record<string, unknown>) => this.#send(ws, { type: c.resultType, requestId, ...body } as P.EnvToHubControlMessage);
    const validId = typeof requestId === "string" && HEX_32_RE.test(requestId);
    if (!validId || !c.validateRequest(request)) return void (validId && c.invalidError && reply({ error: c.invalidError }));
    if (c.tasks?.has(requestId)) return;
    if (c.tasks && c.limit !== undefined && c.tasks.size >= c.limit) return reply({ error: c.limitError! });
    const ctrl = c.tasks?.start(requestId, ws, undefined);
    const active = () => this.#isLive(ws) && !ctrl?.signal.aborted;
    try {
      const result = await c.execute(request, active, ctrl?.signal);
      if (!(c.replyOnOk ? c.replyOnOk(ws) : active())) return;
      if (c.validateResult && !c.validateResult(result, request)) throw new Error("Invalid RPC result");
      reply({ result });
    } catch (err) {
      if (c.replyOnError ? c.replyOnError(ws) : active()) {
        if (err instanceof ModelCompletionTimeout && c.resultType === "env.external_agent_result") {
          reply({ error: err.message, modelTimeout: err.code, firstResponseMs: err.firstResponseMs });
        } else reply({ error: c.formatError(err) });
      }
    } finally {
      if (ctrl) c.tasks!.release(requestId, ctrl);
    }
  }
  #reqExtTool(scope: ExternalAgentToolPayload): Promise<unknown> {
    const ws = this.#s.ws;
    if (!ws || !this.#isLive(ws)) throw new Error("Hub is offline; task tool request was not sent");
    const { runId, taskId, runEpoch, cwd, allowSubagents, name, args } = scope;
    const isMainBrain = "scopeKind" in scope && scope.scopeKind === "main";
    const timeoutMs = isMainBrain || name === "kulo_dispatch" || name === "kulo_collab_call" ? 120_000 : 45_000;
    return this.#extTools.open({
      envId: this.#o.envId, ws, meta: scope, timeoutMs, limit: 32,
      limitError: "External task tool request limit reached", timeoutError: "Hub task tool request timed out; inspect task state before retrying",
      dispatch: (e) => this.#send(ws, {
        type: "env.external_agent_tool_request", requestId: e.id, ...mainScopeMeta(scope), runId, taskId, runEpoch, cwd, allowSubagents, name, args,
        inlineTextBytes: scope.inlineTextBytes,
        ...(name === "kulo_android" && scope.callId && { callId: scope.callId }),
      }),
    });
  }
  #stopStream(streamId: number, notifyClosed = false): Promise<boolean> {
    const existing = this.#cl.get(streamId);
    if (existing) return existing;
    const entry = this.#m.release(streamId);
    if (!entry) {
      if (notifyClosed && this.registered) this.#send(this.#s.ws!, { type: "env.stream_closed", streamId });
      return Promise.resolve(false);
    }
    // Register the shared stop before signalling. A late close resumes cleanup after a timeout.
    const cleanup = Promise.resolve().then(async () => {
      const { child, sandbox } = entry.meta;
      if (!entry.meta.exited && child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      if (!entry.meta.exited) {
        await new Promise<void>((resolve) => {
          const finish = () => { clearTimer(timer); child.off("close", finish); resolve(); };
          const timer = after(2_500, finish);
          child.once("close", finish);
        });
      }
      if (!entry.meta.exited) return true;
      if (sandbox && await sandbox.cleanup()) return true;
      if (this.#m.streams.get(streamId) === entry) this.#m.release(streamId, true);
      return false;
    });
    this.#cl.set(streamId, cleanup);
    void cleanup.finally(() => this.#cl.delete(streamId)).catch(this.#logClean);
    return cleanup;
  }
  async #killAll(notifyClosed = false) { await Promise.all([...this.#m.streams.keys()].map((id) => this.#stopStream(id, notifyClosed))); }
  #send(ws: WebSocket, msg: P.EnvToHubControlMessage) {
    if (!this.#isCur(ws)) return;
    if (msg.type === "env.external_agent_result" && msg.result?.type === "model_completion") {
      // Older Hubs strictly validate the nested result and ignore new envelope fields.
      const { firstResponseMs, ...result } = msg.result;
      sendWsJson(ws, { ...msg, result, firstResponseMs });
    } else sendWsJson(ws, msg);
  }
  #log(msg: string) { this.#o.onLog?.(msg); }
  readonly #logClean = (e: unknown) => this.#log(errMsg(e, "Worker cleanup failed"));
}
