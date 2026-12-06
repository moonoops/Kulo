import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, localDaemon } from "@earendil-works/pi-env";
import type { WebSocket } from "ws";
import * as P from "@kulo/protocol";
import { buildNodeCapabilities, createLocalEnvServices, executeLocalProjectAction, type LocalEnvServices } from "./agent-stream-spawn.js";
import type { FlowBrowserService } from "./browser.js";
import {
  createBridgeExecutionEnv, createBridgeWorkerExecutionEnv, invalidateAllWorkerConnections,
  pickBridgeDefaultWorkerEnvId, releaseBridgeWorkerEnv, retireIdleWorkerConnections,
  scopeHostActionForTarget, type BridgeExecutionContext, type WorkerConnectionEntry,
} from "./bridge-execution-env.js";
import { BridgeRelayControl, abortPeerStreamsIfOffline, attachBridgeRelaySocket, type RemoteWsPeer } from "./bridge-relay.js";
import {
  attachEnvWebSocket, cancelNotifications, dispatchConnectorBatch, displayDescriptor,
  endComputerPreview, failEnvChannels, isExclusiveCredential, teardownPeer,
  type BridgeRpcChannels, type BridgeState, type ConnectorHandlers,
  type EnvClusterHandlers, type NotificationClassifier, type PreviewSub, type ProjectResultValue,
} from "./bridge-ws.js";
import { type ComputerUseService, computerUseConfiguration } from "./computer-use.js";
import { executeComputerUseWithCompat } from "./computer-use-compat.js";
import { collectDeviceSystemInfo } from "./device-info.js";
import { isExternalAgentRequest, type ExternalAgentToolHandler, type MainBrainToolHandler } from "./external-agents.js";
import { canonicalExecutionPath, type WorkerExecutionOptions, type WorkerNetworkPolicy } from "./isolation.js";
import type { AuthorizeDirectoryInput } from "./project-directories.js";
import {
  AbortableTaskMap, BridgeConnectionLeases, ENV_ID_RE, PendingRpcChannel, PendingRpcRegistry,
  abortErr, codedErr, errMsg, isDesktopPlatform, isOpenWs, sameToken, sendWsJson, type DeviceConnectionLeaseOptions,
} from "./rpc-channel.js";
import { primeLoginShellPath } from "./trusted-execution.js";
import { cleanupRecordedExecutions } from "./worker-supervisor.js";

const STDIO_RELAY_PATH = fileURLToPath(new URL("../bin/stdio-relay.mjs", import.meta.url));
export const BRIDGE_EXTERNAL_AGENT_TOOL_ALLOWLIST: readonly P.ExternalAgentMcpToolName[] = P.EXTERNAL_AGENT_MCP_TOOL_NAMES;

type ProjReq<A extends P.ProjectEnvRequest["action"]> = Omit<Extract<P.ProjectEnvRequest, { action: A }>, "action">;

export interface EnvManagerOptions {
  enableLocal?: boolean; localEnvId?: string; localRootDir?: string; localName?: string;
  projectGrantFile?: string; browserService?: FlowBrowserService; computerUseService?: ComputerUseService;
  authToken?: string; envTokens?: Record<string, string>; workerEnvIds?: string[];
  workerNetwork?: WorkerNetworkPolicy; getProtectedPaths?: () => string[];
  getCoreProtectedPaths?: () => string[]; getBlockedEnvNames?: () => Iterable<string>;
  initialExecutionTrustMode?: P.ExecutionTrustMode; streamResumeGraceMs?: number;
  pingIntervalMs?: number; maxMissedPings?: number; hubId?: string;
  localNotificationsDbPath?: string; onChange?: (envs: P.EnvNodeDescriptor[]) => void;
}

export class EnvManager {
  readonly #options: EnvManagerOptions;
  readonly #computerConfig: ReturnType<typeof computerUseConfiguration> | undefined;
  readonly #bridgeSecret = randomBytes(24).toString("hex");
  readonly #s: BridgeState;
  readonly #workerConnections = new Map<string, WorkerConnectionEntry>();
  readonly #retiredWorkerConnections = new Set<WorkerConnectionEntry>();
  readonly #revokedProjects = new Set<string>();
  readonly #cleanupTasks = new Set<Promise<boolean>>();
  readonly #extraProtected = new Set<string>();
  #bridgeServer: net.Server | null = null;
  #bridgePort = 0;
  #localConnection: Connection | null = null;
  #localDescriptor: P.EnvNodeDescriptor | null = null;
  #local: LocalEnvServices | null = null;
  #trustModeHydrated: boolean;
  #pingTimer: NodeJS.Timeout | null = null;

  constructor(options: EnvManagerOptions = {}) {
    const tokens = Object.values(options.envTokens ?? {});
    if (tokens.some((t) => typeof t !== "string" || !t.trim()) || new Set(tokens).size !== tokens.length) {
      throw new Error("Each Env identity requires a non-empty, unique node credential");
    }
    this.#options = options;
    this.#trustModeHydrated = options.initialExecutionTrustMode !== undefined;
    const id = options.localEnvId?.trim();
    const localEnvId = id && ENV_ID_RE.test(id) ? id : "local";
    this.#computerConfig = options.computerUseService ? undefined : computerUseConfiguration();
    const rpc = new PendingRpcRegistry<BridgeRpcChannels>({
      android: new PendingRpcChannel(), androidControl: new PendingRpcChannel(), externalAgent: new PendingRpcChannel(),
      project: new PendingRpcChannel(), browser: new PendingRpcChannel(), computer: new PendingRpcChannel(),
      hostAction: new PendingRpcChannel(), connector: new PendingRpcChannel(),
    });
    const peers = new Map<string, RemoteWsPeer>(), leases = new BridgeConnectionLeases(), revoked = new Set<string>();
    const relay = new BridgeRelayControl(
      (envId) => {
        const p = peers.get(envId);
        if (this.#s.closed || !this.#s.remoteOn || revoked.has(envId) || p?.connectionState !== "online" ||
            !p.descriptor.online || !isOpenWs(p.ws) || p.descriptor.executionKind !== "pi-env" ||
            !p.descriptor.capabilities.includes(P.PUBLIC_RELAY_CAPABILITY)) return;
        if (leases.acceptsActive(envId, p.connectionLease)) return p.ws;
      },
      (envId, status) => this.#s.cluster?.onRelayStatus?.(envId, status),
    );
    this.#s = {
      closed: false, remoteOn: true, hubId: options.hubId?.trim() || "kulo-hub", localEnvId,
      hubInstanceId: randomBytes(16).toString("hex"), resumeGraceMs: options.streamResumeGraceMs ?? P.STREAM_RESUME_GRACE_MS,
      options, trustMode: options.initialExecutionTrustMode ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE,
      trustRev: 1, connConfig: { driverId: "macos-notifications", enabled: false, mutedApps: [] },
      peers, tokens: new Map(), names: new Map(), revoked, pendingRev: new Map(), connStatus: new Map(),
      toolReqs: new Map(), previews: new Map(), leases, relay, rpc, notifyTasks: new AbortableTaskMap(),
      makeRelayConn: (envId) => this.#relayConn(envId), revokeProjectDirectory: (envId, pid) => this.revokeProjectDirectory(envId, pid),
      notifyChange: () => this.#notifyChange(),
    };
  }

  getExecutionTrustMode(): P.ExecutionTrustMode { return this.#s.trustMode; }
  getExecutionTrustModeRevision(): number { return this.#s.trustRev; }
  isTrustModeHydrated(): boolean { return this.#trustModeHydrated; }
  get localEnvId(): string { return this.#s.localEnvId; }
  get hubInstanceId(): string { return this.#s.hubInstanceId; }
  isLocalEnv(envId: string): boolean { return envId === this.#s.localEnvId; }
  handleEnvWebSocket(ws: WebSocket): void { attachEnvWebSocket(ws, this.#s); }
  setClusterHandlers(h?: EnvClusterHandlers): void { this.#s.cluster = h; }
  setConnectorHandlers(h?: ConnectorHandlers): void { this.#s.connectors = h; }
  sendRelayConfig(envId: string, d: P.HubRelayConfigDirective): boolean { return this.#s.relay.sendConfig(envId, d); }
  requestPublicProbe(envId: string, req: P.HubPublicProbeRequest): Promise<P.EnvPublicProbeResult> {
    return this.#s.relay.requestProbe(envId, req);
  }
  setExternalAgentToolHandler(h: ExternalAgentToolHandler | undefined): void {
    this.#s.extTool = h; this.#local?.externalAgents.setToolHandler(h);
  }
  setMainBrainToolHandler(h: MainBrainToolHandler | undefined): void {
    this.#s.mainTool = h; this.#local?.externalAgents.setMainBrainToolHandler(h);
  }
  setAndroidNotificationClassifier(h: NotificationClassifier | undefined): void {
    this.#s.classifier = h; if (!h) this.#s.notifyTasks.abortAll();
  }
  retireIdleWorkerEnvironments(): void {
    retireIdleWorkerConnections(this.#workerConnections, this.#retiredWorkerConnections, this.#cleanupTasks);
  }
  invalidateWorkerEnvironments(): void {
    invalidateAllWorkerConnections(this.#workerConnections, this.#cleanupTasks, undefined, this.#retiredWorkerConnections);
  }
  pickDefaultWorkerEnvId(): string { return pickBridgeDefaultWorkerEnvId(this.#executionContext()); }
  createWorkerExecutionEnv(envId: string, cwd: string, options: WorkerExecutionOptions = {}): ExecutionEnv {
    return createBridgeWorkerExecutionEnv(this.#executionContext(), envId, cwd, options);
  }
  createExecutionEnv(
    envId: string, cwd: string,
    options?: { sandboxed?: boolean; readOnly?: boolean; offline?: boolean; executionMode?: P.ExecutionTrustMode },
  ): ExecutionEnv {
    return createBridgeExecutionEnv(this.#executionContext(), envId, cwd, options);
  }
  releaseWorkerExecutionEnv(
    envId: string, cwd: string,
    options?: { scratchDir?: string; executionMode?: P.ExecutionTrustMode; executionKey?: string },
  ): Promise<{ cleanupPending: boolean }> {
    return releaseBridgeWorkerEnv(this.#executionContext(), envId, cwd, options);
  }

  setExecutionTrustMode(mode: P.ExecutionTrustMode, revision?: number): void {
    const s = this.#s, changed = s.trustMode !== mode;
    s.trustMode = mode;
    if (revision !== undefined && Number.isSafeInteger(revision) && revision >= 1) s.trustRev = revision;
    else if (changed) s.trustRev += 1;
    this.#trustModeHydrated = true;
    if (changed) this.retireIdleWorkerEnvironments();
    this.#broadcastPiPeers((p) => P.hasTrustedHostExecutionCapability(p.descriptor.capabilities),
      () => ({ type: "hub.execution_trust_mode", mode: s.trustMode, revision: s.trustRev }));
    if (changed) this.#notifyChange();
  }

  setLocalEnvId(nextId: string): void {
    const s = this.#s, clean = nextId.trim();
    if (!ENV_ID_RE.test(clean) || clean === s.localEnvId) return;
    const prev = s.localEnvId; s.localEnvId = clean;
    if (this.#localDescriptor) this.#localDescriptor = { ...this.#localDescriptor, id: clean };
    const prevName = s.names.get(prev);
    if (prevName !== undefined) { s.names.delete(prev); if (!s.names.has(clean)) s.names.set(clean, prevName); }
    const prevStatus = s.connStatus.get(`${prev}:macos-notifications`);
    if (prevStatus) { s.connStatus.delete(`${prev}:macos-notifications`); s.connStatus.set(`${clean}:macos-notifications`, prevStatus); }
    for (const e of this.#workerConnections.values()) if (e.envId === prev) e.envId = clean;
    this.#notifyChange();
  }

  #assertOpen(): void { if (this.#s.closed) throw new Error("Env manager is closed"); }
  #assertPiEnv(envId: string): void {
    if (this.getEnvDescriptor(envId)?.executionKind === "native-device") {
      throw new Error(`Native device '${envId}' does not support Pi Env execution`);
    }
  }
  #isDesktop(d?: P.EnvNodeDescriptor): boolean {
    return Boolean(d && d.executionKind !== "native-device" && isDesktopPlatform(d.platform));
  }
  #protectedPaths(base?: () => string[]): string[] {
    return [...new Set([...(base?.() ?? []), ...this.#extraProtected])];
  }
  #relayConn(envId: string, scope?: Record<string, unknown>): Connection {
    const args = [process.execPath, STDIO_RELAY_PATH, String(this.#bridgePort), envId, this.#bridgeSecret];
    if (scope) args.push(JSON.stringify(scope));
    return new Connection({ command: args });
  }
  #broadcastPiPeers(filter: (p: RemoteWsPeer) => boolean, build: (p: RemoteWsPeer) => P.HubToEnvControlMessage): void {
    for (const p of this.#s.peers.values()) {
      if (p.connectionState === "online" && isOpenWs(p.ws) && p.descriptor.executionKind === "pi-env" && filter(p)) {
        sendWsJson(p.ws, build(p));
      }
    }
  }
  #sendOnline(envId: string, msg: P.HubToEnvControlMessage): boolean {
    const p = this.#s.peers.get(envId); return Boolean(p && p.connectionState === "online" && sendWsJson(p.ws, msg));
  }
  #targetWs(
    envId: string, hasLocal: boolean, connErr: string, leaseErr: string,
    opts: { leaseFirst?: boolean; checkAuth?: boolean } = {},
  ): WebSocket | undefined {
    if (this.isLocalEnv(envId)) { if (!hasLocal) throw new Error(connErr); return undefined; }
    const s = this.#s, peer = s.peers.get(envId);
    const checkLease = () => {
      if (peer && ((opts.checkAuth && (s.revoked.has(envId) || !s.remoteOn)) || !s.leases.acceptsActive(envId, peer.connectionLease))) {
        throw new Error(leaseErr);
      }
    };
    if (opts.leaseFirst) checkLease();
    if (!isOpenWs(peer?.ws)) throw new Error(connErr);
    if (!opts.leaseFirst) checkLease();
    return peer.ws;
  }

  broadcastClusterTopology(topology: P.ClusterTopology): void {
    this.#broadcastPiPeers(() => true, (p) => {
      const standby = this.#s.cluster?.getRegistrationPayload?.(p.descriptor.id)?.standby;
      return { type: "hub.cluster_topology", topology, ...(standby ? { standby } : {}) };
    });
  }
  notifySyncAvailable(envId: string, notice: P.ClusterSyncAvailableNotification): boolean { return this.#sendOnline(envId, { type: "hub.sync_available", notice }); }
  sendStandbyWipe(envId: string, reason: string): boolean { return this.#sendOnline(envId, { type: "hub.standby_wipe", reason }); }
  broadcastClusterHandover(directive: P.ClusterHandoverDirective): void { this.#broadcastPiPeers(() => true, () => ({ type: "hub.cluster_handover", directive })); }

  setHubId(hubId: string): void { const c = hubId.trim(); if (c) { this.#s.hubId = c; this.#local?.notificationSensor?.setHubIdentity(c); } }

  setConnectorConfig(config: P.ConnectorSourceConfig): void {
    const s = this.#s;
    s.connConfig = { driverId: config.driverId, enabled: Boolean(config.enabled), mutedApps: [...new Set(config.mutedApps.map((i) => i.trim()).filter(Boolean))].slice(0, 256) };
    this.#local?.notificationSensor?.configure(s.connConfig);
    this.#broadcastPiPeers((p) => p.descriptor.capabilities.includes(P.CONNECTORS_CAPABILITY), () => ({ type: "hub.connector_config", config: s.connConfig }));
  }

  getConnectorStatuses(): P.ConnectorSourceStatus[] {
    const out: P.ConnectorSourceStatus[] = this.#local?.notificationSensor ? [this.#local.notificationSensor.status] : [];
    for (const [envId, p] of this.#s.peers) {
      const st = p.connectionState === "online" ? this.#s.connStatus.get(`${envId}:macos-notifications`) : undefined;
      if (st) out.push(st);
    }
    return out;
  }

  async callConnector(envId: string, request: P.ConnectorCallRequest, timeoutMs = 20_000): Promise<P.ConnectorCallResult> {
    if (!P.isConnectorCallRequest(request)) return { ok: false, code: "invalid_request", error: "连接器请求格式无效" };
    if (this.isLocalEnv(envId)) {
      return this.#localDescriptor && this.#local ? this.#local.sparkConnector.invoke(request) : { ok: false, code: "env_unavailable", error: "本机执行环境未启用" };
    }
    const peer = this.#s.peers.get(envId);
    if (!peer || peer.connectionState !== "online" || !peer.ws || peer.descriptor.executionKind !== "pi-env") {
      return { ok: false, code: "env_offline", error: `设备 ${envId} 当前不在线` };
    }
    if (!peer.descriptor.capabilities.includes(P.CONNECTORS_CAPABILITY)) {
      return { ok: false, code: "connectors_unsupported", error: `设备 ${peer.descriptor.name} 需要更新至新版 Kulo` };
    }
    return this.#s.rpc.channels.connector.send(peer.ws, "hub.connector_call", { request }, {
      id: `cc-${randomBytes(8).toString("hex")}`, envId, meta: undefined, timeoutMs,
      timeoutError: () => codedErr("连接器调用超时", "timeout"),
      wrapDispatchError: () => codedErr("发送连接器调用失败", "send_failed"),
    }).catch((err: unknown) => ({
      ok: false as const, code: (err as { code?: string })?.code ?? "env_disconnected",
      error: errMsg(err, "发送连接器调用失败"),
    }));
  }

  getConnectionState(envId: string): "online" | "reconnecting" | "offline" {
    if (this.isLocalEnv(envId)) return this.#localDescriptor?.online ? "online" : "offline";
    return this.#s.peers.get(envId)?.connectionState ?? "offline";
  }

  async start(): Promise<void> {
    if (this.#bridgeServer) return;
    const s = this.#s;
    const server = net.createServer((socket) => attachBridgeRelaySocket(socket, this.#bridgeSecret, (id) => s.peers.get(id)));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind internal EnvManager loopback bridge");
    this.#bridgeServer = server; this.#bridgePort = addr.port;

    if (this.#options.enableLocal !== false) {
      void primeLoginShellPath();
      const rootDir = path.resolve(this.#options.localRootDir ?? process.cwd()), localName = this.#options.localName ?? (os.hostname() || "Local");
      this.#local = createLocalEnvServices({
        envId: s.localEnvId, envName: localName, rootDir, projectGrantFile: this.#options.projectGrantFile,
        getProtectedPaths: () => this.#protectedPaths(this.#options.getProtectedPaths),
        getCoreProtectedPaths: () => this.#protectedPaths(this.#options.getCoreProtectedPaths),
        getExecutionTrustMode: () => s.trustMode, getBlockedEnvNames: () => this.#options.getBlockedEnvNames?.() ?? [],
        browserService: this.#options.browserService, computerUseService: this.#options.computerUseService,
        computerConfig: this.#computerConfig, toolHandler: s.extTool, mainBrainToolHandler: s.mainTool,
        notificationsDbPath: this.#options.localNotificationsDbPath,
        onServiceRoots: (b, c) => { this.#extraProtected.add(b); this.#extraProtected.add(c); },
        onNotificationStatus: (st) => { s.connStatus.set(`${s.localEnvId}:${st.driverId}`, st); s.connectors?.onStatus?.(s.localEnvId, st); },
        onNotificationBatch: (b, sensor) => { void dispatchConnectorBatch(s, s.localEnvId, b).then((ack) => sensor.handleAck(ack)); },
      });
      await this.#local.externalAgents.recover();
      await cleanupRecordedExecutions(path.join(this.#local.projects.privateDirectory, "executions"));
      this.#localConnection = new Connection({ command: [localDaemon()] });
      const now = Date.now();
      this.#localDescriptor = {
        id: s.localEnvId, name: localName, kind: "local", online: true, platform: process.platform, arch: process.arch,
        rootDir, executionKind: "pi-env", connectedAt: now, lastSeenAt: now, info: collectDeviceSystemInfo(),
        capabilities: buildNodeCapabilities({ macosCap: "macos-local", browserAvailable: this.#local.browser.available, computerCapabilities: this.#local.computer.capabilities() }),
      };
      if (this.#local.notificationSensor) {
        this.#local.notificationSensor.setHubIdentity(s.hubId);
        s.connStatus.set(`${s.localEnvId}:macos-notifications`, this.#local.notificationSensor.status);
        if (s.connConfig.enabled) this.#local.notificationSensor.configure(s.connConfig);
      }
    }

    const pingMs = this.#options.pingIntervalMs ?? 15_000, maxMissed = this.#options.maxMissedPings ?? 3;
    this.#pingTimer = setInterval(() => {
      const now = Date.now();
      for (const peer of s.peers.values()) {
        if (!isOpenWs(peer.ws)) continue;
        if (maxMissed > 0 && peer.missedPings >= maxMissed) { peer.ws.terminate(); continue; }
        peer.missedPings += 1; sendWsJson(peer.ws, { type: "hub.ping", ts: now });
      }
    }, pingMs).unref();
  }

  setDeviceCredential(id: string, token: string): void {
    const s = this.#s;
    if (!ENV_ID_RE.test(id) || id === "local" || this.isLocalEnv(id) || /\s/.test(token) || !isExclusiveCredential(s, id, token)) {
      throw new Error("Invalid device credential");
    }
    const prev = s.tokens.get(id) ?? this.#options.envTokens?.[id];
    s.tokens.set(id, token);
    if (prev !== undefined && !sameToken(prev, token)) {
      failEnvChannels(s, id, "credential");
      const peer = s.peers.get(id);
      if (peer) { s.relay.disconnect(peer.ws, "Device credential changed"); peer.descriptor.online = false; peer.ws?.close(4001, "Device credential changed"); }
    }
  }

  isNodeCredential(token: string): boolean {
    return [...Object.values(this.#options.envTokens ?? {}), ...this.#s.tokens.values()].some((c) => sameToken(token, c));
  }

  setDeviceConnectionLease(envId: string, lease: string, options: DeviceConnectionLeaseOptions = {}): void {
    this.#assertOpen();
    if (envId === "local" || this.isLocalEnv(envId)) throw new Error("Invalid device connection lease");
    const s = this.#s, peer = s.peers.get(envId);
    s.leases.issue(envId, lease, options, peer);
    if (options.mode !== "staged" && !s.leases.acceptsActive(envId, peer?.connectionLease)) {
      s.relay.disconnect(peer?.ws, "Device connection lease changed");
      cancelNotifications(s, envId); failEnvChannels(s, envId, "lease"); peer?.ws?.close(4009, "Stale connection lease");
    }
  }

  setRemoteConnectionsEnabled(enabled: boolean): void {
    const s = this.#s; s.remoteOn = enabled;
    if (enabled) return;
    s.relay.close("Device interconnection disabled");
    this.invalidateWorkerEnvironments();
    for (const peer of s.peers.values()) {
      cancelNotifications(s, peer.descriptor.id); failEnvChannels(s, peer.descriptor.id, "disabled");
      teardownPeer(peer, "Device interconnection disabled", true, [4003, "Device interconnection disabled"]);
    }
    this.#notifyChange();
  }

  removeDevice(id: string): void {
    const s = this.#s;
    cancelNotifications(s, id); failEnvChannels(s, id, "removed");
    s.tokens.delete(id); s.leases.delete(id); s.names.delete(id); s.revoked.add(id);
    const peer = s.peers.get(id);
    if (peer) { s.relay.disconnect(peer.ws, "Device removed"); s.peers.delete(id); teardownPeer(peer, "Device removed", true, [4001, "Device removed"]); }
    this.invalidateWorkerEnvironments(); this.#notifyChange();
  }

  #androidPeer(envId: string): RemoteWsPeer & { ws: WebSocket } {
    this.#assertOpen();
    const s = this.#s;
    if (!s.remoteOn || s.revoked.has(envId)) throw new Error("Android device authorization has been revoked");
    const peer = s.peers.get(envId);
    if (!peer || !P.hasAndroidNativeCapability(peer.descriptor)) throw new Error("Android operations require a native Android device");
    if (!s.leases.acceptsActive(envId, peer.connectionLease)) throw new Error("Android device connection lease changed");
    if (!peer.descriptor.online || !isOpenWs(peer.ws)) throw new Error("Android device is offline");
    return peer as RemoteWsPeer & { ws: WebSocket };
  }

  async requestAndroid(envId: string, input: P.AndroidRequest, signal?: AbortSignal): Promise<P.AndroidResult> {
    if (!P.isAndroidRequest(input) || input.deviceId !== envId) throw new Error("Invalid Android operation request");
    if (signal?.aborted) throw abortErr("Android operation cancelled");
    const request: P.AndroidRequest = JSON.parse(JSON.stringify(input)), peer = this.#androidPeer(envId);
    if (!peer.descriptor.android?.capabilities.some((c) => c.action === request.action)) throw new Error("Android capability is not ready on this device");
    const remaining = Math.floor(request.deadline - Date.now());
    if (remaining <= 0 || remaining > 120_000) throw new Error("Android operation deadline is invalid or expired");
    return this.#s.rpc.channels.android.open({
      envId, ws: peer.ws, meta: request, timeoutMs: remaining, signal, limit: 32, limitError: "Android operation limit reached",
      abortError: () => abortErr("Android operation cancelled; its outcome must be reconciled before retrying"),
      timeoutError: "Android operation was not confirmed before its deadline; do not repeat a modifying action",
      onCancel: (e) => {
        if (this.#s.peers.get(e.envId)?.ws !== e.ws) return;
        const hash = createHash("sha256").update(JSON.stringify([e.meta.ticketId, e.meta.runEpoch, e.meta.operationId])).digest("hex");
        void this.cancelAndroid(e.envId, {
          version: 1, controlId: `cancel-${hash}`, ticketId: e.meta.ticketId, runEpoch: e.meta.runEpoch, reason: "Operation cancelled or deadline expired",
        }).catch(() => {});
      },
      wrapDispatchError: (err) => (err instanceof Error && err.message.includes("deadline") ? err : new Error("Android operation could not be sent; its outcome is unconfirmed")),
      dispatch: (e) => {
        const budgetMs = Math.floor(request.deadline - Date.now());
        if (budgetMs < 1 || budgetMs > 120_000) throw new Error("Android operation deadline is invalid or expired");
        sendWsJson(peer.ws, { type: "hub.android_request", requestId: e.id, request, budgetMs });
      },
    });
  }

  async cancelAndroid(envId: string, input: P.AndroidCancel, timeoutMs = 5_000): Promise<P.AndroidControlResult> {
    if (!P.isAndroidCancel(input) || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error("Invalid Android stop request");
    const request: P.AndroidCancel = JSON.parse(JSON.stringify(input)), peer = this.#androidPeer(envId);
    return this.#s.rpc.channels.androidControl.send(peer.ws, "hub.android_cancel", { request }, {
      envId, meta: request, timeoutMs, limit: 32, limitError: "Android stop request limit reached",
      timeoutError: "Android stop has not confirmed that native work is quiescent", wrapDispatchError: () => new Error("Android stop could not be sent"),
    });
  }

  async requestExternalAgent(envId: string, request: P.ExternalAgentRequest, signal?: AbortSignal): Promise<P.ExternalAgentResponse> {
    this.#assertOpen(); this.#assertPiEnv(envId);
    if (!isExternalAgentRequest(request) || JSON.stringify(request).length > 300_000) throw new Error("Invalid external agent control request");
    const boundOp = request.operation === "run" || request.operation === "probe" || request.operation === "quota";
    if (boundOp && request.binding.envId !== envId) throw new Error("External agent binding belongs to another device");
    if (boundOp && !this.isLocalEnv(envId) && !this.#options.workerEnvIds?.includes(envId) && !this.#s.tokens.has(envId)) {
      throw new Error(`Env '${envId}' has not been approved for isolated Worker execution`);
    }
    if (signal?.aborted) throw new Error("External agent request was aborted");
    if (this.isLocalEnv(envId)) {
      if (!this.#local?.externalAgents) throw new Error("Local external agent runtime is not enabled");
      return this.#local.externalAgents.request(request, signal);
    }
    const peer = this.#s.peers.get(envId);
    if (!peer?.descriptor.online || !isOpenWs(peer.ws)) throw new Error(`External agent device '${envId}' is offline`);
    const caps = peer.descriptor.capabilities;
    if (!caps.includes("external-agents")) throw new Error("The selected device must update its Kulo Env before connecting external agents");
    if (request.operation === "quota" && !caps.includes(P.EXTERNAL_AGENT_QUOTA_CAPABILITY)) {
      throw new Error("The selected device must update its Kulo Env before checking external agent quotas");
    }
    if (request.operation === "run" && (request.developerInstructions !== undefined || request.attachments !== undefined) &&
        !caps.includes(P.EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY)) {
      throw new Error("The selected device must update its Kulo Env before using structured external agent dispatch");
    }
    return this.#s.rpc.channels.externalAgent.send(peer.ws, "hub.external_agent_request", { request }, {
      envId, meta: request, signal, limit: 32, limitError: "External agent control request limit reached",
      timeoutMs: request.operation === "probe" || request.operation === "detect" ? 60_000 : 15_000,
      abortError: "External agent control request aborted; inspect the existing run before retrying",
      timeoutError: "External agent control acknowledgement timed out; inspect the existing run before retrying",
    });
  }

  #projectRequest(envId: string, request: P.ProjectEnvRequest): Promise<ProjectResultValue> {
    this.#assertOpen(); this.#assertPiEnv(envId);
    const peer = this.#s.peers.get(envId);
    if (!peer?.descriptor.online || !isOpenWs(peer.ws)) throw new Error(`Project device '${envId}' is offline`);
    return this.#s.rpc.channels.project.send(peer.ws, "hub.project_request", { request }, {
      envId, meta: undefined, timeoutMs: request.action.startsWith("staged_") ? 60_000 : 15_000,
      timeoutError: "Project device did not confirm the operation in time",
    });
  }

  async requestBrowser(envId: string, request: P.BrowserRequest): Promise<P.BrowserResult> {
    this.#assertOpen(); this.#assertPiEnv(envId);
    if (!request || typeof request.profileRef !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(request.profileRef) ||
        JSON.stringify(request).length > 2 * 1024 * 1024) throw new Error("Invalid browser control request");
    if ("takeover" in request && (request.action !== "check" || typeof request.takeover !== "boolean")) throw new Error("Invalid Flow browser takeover");
    const desc = this.getEnvDescriptor(envId);
    if (!desc?.online) throw new Error("Flow browser device is offline");
    if (!desc.capabilities.includes("flow-browser")) throw new Error("This device has no Flow browser capability");
    if (this.isLocalEnv(envId)) {
      if (!this.#local?.browser) throw new Error("Local Flow browser is unavailable");
      return this.#local.browser.request(request, () => !this.#s.closed);
    }
    const peer = this.#s.peers.get(envId);
    if (!isOpenWs(peer?.ws)) throw new Error("Flow requires an authenticated browser Env connection");
    return this.#s.rpc.channels.browser.send(peer.ws, "hub.browser_request", { request }, {
      envId, meta: { profileRef: request.profileRef, ...("jobId" in request ? { jobId: request.jobId } : {}) },
      timeoutMs: 60_000, timeoutError: "Flow browser did not confirm the operation; check the original job before retrying",
    });
  }

  #runLocalOrRemoteRpc<TReq, TRes>(
    channel: PendingRpcChannel<TRes, TReq>, envId: string, ws: WebSocket | undefined, request: TReq,
    cfg: {
      timeoutMs: number; signal?: AbortSignal; limit: number; limitError: string; abortMsg: string; timeoutMsg: string;
      reqType: "hub.computer_request" | "hub.host_action_request"; cancelType: "hub.computer_cancel" | "hub.host_action_cancel";
      invalidMsg: string; localRun: (active: () => boolean, signal: AbortSignal) => Promise<TRes>;
      validate: (res: unknown, req: TReq) => res is TRes; mapLocalErr: (err: unknown) => Error;
    },
  ): Promise<TRes> {
    return channel.open({
      envId, ws, meta: request, timeoutMs: cfg.timeoutMs, signal: cfg.signal, limit: cfg.limit,
      limitError: cfg.limitError, abortError: () => abortErr(cfg.abortMsg), timeoutError: cfg.timeoutMsg,
      onError: (e) => { if (e.ws) try { sendWsJson(e.ws, { type: cfg.cancelType, requestId: e.id }); } catch { /* ignore */ } },
      dispatch: (e, isActive) => {
        if (e.ws) { sendWsJson(e.ws, { type: cfg.reqType, requestId: e.id, request }); return; }
        const active = () => !this.#s.closed && isActive();
        void Promise.resolve().then(() => { if (!active()) throw new Error(cfg.abortMsg); return cfg.localRun(active, e.controller.signal); })
          .then(
            (res) => { if (active()) { const ok = cfg.validate(res, request); channel.finish(e.id, ok ? res : undefined, ok ? undefined : new Error(cfg.invalidMsg)); } },
            (err) => channel.finish(e.id, undefined, cfg.mapLocalErr(err)),
          );
      },
    });
  }

  async requestComputerUse(envId: string, request: P.ComputerUseRequest, signal?: AbortSignal): Promise<P.ComputerUseResult> {
    return executeComputerUseWithCompat({
      closed: this.#s.closed, descriptor: this.getEnvDescriptor(envId), request,
      targetMode: this.#s.trustMode, isLocal: this.isLocalEnv(envId), signal,
      sendRpc: (scoped, timeoutMs, rpcSignal) => {
        this.#assertOpen();
        if (rpcSignal?.aborted) throw abortErr("Computer-use operation cancelled");
        const ws = this.#targetWs(envId, Boolean(this.#local?.computer),
          "Computer use requires the target device's authenticated Env connection", "Computer-use device connection lease changed", { leaseFirst: true });
        return this.#runLocalOrRemoteRpc(this.#s.rpc.channels.computer, envId, ws, scoped, {
          timeoutMs, signal: rpcSignal, limit: 32, limitError: "Computer-use request limit reached",
          abortMsg: "Computer-use operation cancelled; observe the target before retrying",
          timeoutMsg: "Computer-use operation was not confirmed in time; observe the target before retrying",
          reqType: "hub.computer_request", cancelType: "hub.computer_cancel", invalidMsg: "Invalid computer-use response",
          localRun: (active, sig) => this.#local!.computer.request(scoped, active, sig), validate: P.isComputerUseResult,
          mapLocalErr: () => new Error("Computer-use device could not confirm the operation; observe the target before retrying"),
        });
      },
    });
  }

  async requestHostAction(envId: string, request: P.HostActionRequest, signal?: AbortSignal): Promise<P.HostActionResult> {
    this.#assertOpen();
    if (!P.isHostActionRequest(request)) throw new Error("Invalid host action request");
    if (signal?.aborted) throw abortErr("Host action cancelled");
    const desc = this.getEnvDescriptor(envId);
    if (!desc?.online) throw new Error(`目标设备 '${envId}' 当前离线`);
    if (!this.#isDesktop(desc)) throw new Error("当前设备不支持本机诊断或运维操作");
    if (!desc.capabilities.includes("host-actions")) throw new Error("目标设备端版本尚未支持本机诊断或运维操作，请更新该设备上的 Kulo 客户端");
    const ws = this.#targetWs(envId, Boolean(this.#local?.hostActions), "本机操作需要目标设备的有效节点连接", "Device connection lease changed");
    const scoped = scopeHostActionForTarget(request, this.#s.trustMode, desc.capabilities, this.isLocalEnv(envId));
    return this.#runLocalOrRemoteRpc(this.#s.rpc.channels.hostAction, envId, ws, scoped, {
      timeoutMs: scoped.kind === "run" ? Math.min((scoped.timeoutMs ?? 120_000) + 15_000, 620_000) : 20_000,
      signal, limit: 16, limitError: "Host action request limit reached", abortMsg: "本机操作已取消", timeoutMsg: "本机操作超时未响应",
      reqType: "hub.host_action_request", cancelType: "hub.host_action_cancel", invalidMsg: "Invalid host action response",
      localRun: (_active, sig) => this.#local!.hostActions.execute(scoped, sig), validate: P.isHostActionResult,
      mapLocalErr: (err) => (err instanceof Error ? err : new Error("本机操作执行失败")),
    });
  }

  async closeComputerUseSession(envId: string, sessionId: string): Promise<void> {
    const desc = this.getEnvDescriptor(envId);
    if (!desc?.online || this.#s.closed) return;
    await Promise.all((["browser", "desktop"] as const).filter((t) => desc.capabilities.includes(`agent-${t}`))
      .map((tool) => this.requestComputerUse(envId, { tool, action: "close", sessionId })));
  }

  subscribeComputerPreview(envId: string, target: P.ComputerPreviewTarget, listener: (u: P.ComputerPreviewUpdate) => void): () => void {
    this.#assertOpen();
    if (!P.isComputerPreviewTarget(target)) throw new Error("Invalid computer preview target");
    const desc = this.getEnvDescriptor(envId);
    if (!desc?.online || !this.#isDesktop(desc)) throw new Error("Computer preview device is unavailable");
    if (!desc.capabilities.includes(`agent-${target.tool}`)) throw new Error("Computer preview capability is disabled");
    const s = this.#s;
    if (s.previews.size >= 16) throw new Error("Computer preview subscription limit reached");
    const ws = this.#targetWs(envId, Boolean(this.#local?.computer),
      "Computer preview requires an authenticated Env connection", "Computer preview device authorization changed", { checkAuth: true });
    const subscriptionId = randomBytes(16).toString("hex");
    const preview: PreviewSub = { envId, ...(ws ? { ws, lease: s.peers.get(envId)?.connectionLease } : {}), listener };
    s.previews.set(subscriptionId, preview);
    try {
      if (ws) sendWsJson(ws, { type: "hub.computer_preview_subscribe", subscriptionId, target });
      else preview.stop = this.#local!.computer.subscribePreview(target, (u) => {
        if (s.previews.get(subscriptionId) === preview && P.isComputerPreviewUpdate(u)) listener(u);
      });
    } catch (err) { endComputerPreview(s, subscriptionId); throw err; }
    return () => endComputerPreview(s, subscriptionId);
  }

  sendComputerPreviewInput(envId: string, target: P.ComputerPreviewTarget, event: P.ComputerPreviewInputEvent): boolean {
    const s = this.#s;
    if (s.closed || !P.isComputerPreviewTarget(target) || !P.isComputerPreviewInputEvent(event) || target.tool !== "browser") return false;
    const desc = this.getEnvDescriptor(envId);
    if (!desc?.online || !desc.capabilities.includes("agent-browser")) return false;
    if (this.isLocalEnv(envId)) return this.#local?.computer.sendPreviewInput(target, event) ?? false;
    const peer = s.peers.get(envId);
    if (!isOpenWs(peer?.ws) || s.revoked.has(envId) || !s.remoteOn || !s.leases.acceptsActive(envId, peer.connectionLease)) return false;
    try { return sendWsJson(peer.ws, { type: "hub.computer_preview_input", target, event }); } catch { return false; }
  }

  async #project<T extends ProjectResultValue>(
    envId: string, req: Exclude<P.ProjectEnvRequest, { action: "revoke" | "cleanup" }>, ok: (r: ProjectResultValue) => boolean, label: string,
  ): Promise<T> {
    this.#assertPiEnv(envId);
    if (this.isLocalEnv(envId)) {
      if (!this.#local) {
        if (req.action === "staged_discard") return { discarded: false } as unknown as T;
        throw new Error(req.action.startsWith("staged_") ? "Local staged workspace service is not enabled" : "Local project environment is not enabled");
      }
      return executeLocalProjectAction(this.#local, req, this.#s.localEnvId) as T;
    }
    const res = await this.#projectRequest(envId, req);
    if (!ok(res)) throw new Error(`Project device returned an invalid ${label}`);
    return res as T;
  }

  listProjectDirectories(envId: string, directory?: string): Promise<P.ProjectDirectoryListing> {
    return this.#project(envId, { action: "list", ...(directory ? { path: directory } : {}) },
      (r) => "entries" in r && r.deviceId === envId && Array.isArray(r.entries), "directory list");
  }
  async authorizeProjectDirectory(envId: string, input: AuthorizeDirectoryInput): Promise<P.ProjectDirectoryGrant> {
    const grant = await this.#project<P.ProjectDirectoryGrant>(envId, { action: "authorize", ...input },
      (r) => "directoryId" in r && r.projectId === input.projectId && Boolean(r.workspaceDir) && Number.isSafeInteger(r.revision), "directory grant");
    this.#revokedProjects.delete(JSON.stringify([envId, input.projectId]));
    return grant;
  }
  prepareStagedWorkspace(envId: string, input: ProjReq<"staged_prepare">): Promise<P.StagedWorkspacePrepareResult> {
    return this.#project(envId, { action: "staged_prepare", ...input }, (r) => "stagedCwd" in r && typeof r.stagedCwd === "string", "staged prepare result");
  }
  inspectStagedWorkspaceDiff(envId: string, taskId: string, filePath?: string): Promise<P.StagedWorkspaceDiffDetail> {
    return this.#project(envId, { action: "staged_diff", taskId, ...(filePath?.trim() ? { filePath: filePath.trim() } : {}) },
      (r) => "diff" in r && typeof r.diff === "string", "staged diff result");
  }
  applyStagedWorkspaceChanges(envId: string, input: ProjReq<"staged_apply">): Promise<P.StagedWorkspaceApplyResult> {
    return this.#project(envId, { action: "staged_apply", ...input }, (r) => "cleanedUp" in r && typeof r.cleanedUp === "boolean", "staged apply result");
  }
  discardStagedWorkspace(envId: string, taskId: string, projectId?: string): Promise<{ discarded: boolean }> {
    return this.#project(envId, { action: "staged_discard", taskId, ...(projectId ? { projectId } : {}) },
      (r) => "discarded" in r && typeof r.discarded === "boolean", "staged discard result");
  }

  async revokeProjectDirectory(envId: string, projectId: string): Promise<{ cleanupPending: boolean }> {
    this.#assertPiEnv(envId);
    this.#revokedProjects.add(JSON.stringify([envId, projectId]));
    if (this.isLocalEnv(envId)) {
      this.#local?.projects.revoke(projectId); this.#local?.stagedWorkspaces.discardProject(projectId);
      const ext = await this.#local?.externalAgents.stopProject(projectId);
      const res = await Promise.all([...this.#workerConnections.values()]
        .filter((e) => e.envId === envId && e.projectId === projectId).map((e) => this.releaseWorkerExecutionEnv(envId, e.cwd)));
      const rec = this.#local ? await cleanupRecordedExecutions(path.join(this.#local.projects.privateDirectory, "executions"), { projectId }) : false;
      return { cleanupPending: Boolean(ext || res.some((r) => r.cleanupPending) || rec) };
    }
    const s = this.#s;
    let ids = s.pendingRev.get(envId);
    if (!ids) s.pendingRev.set(envId, ids = new Set());
    ids.add(projectId);
    if (abortPeerStreamsIfOffline(s.peers.get(envId), (m) => m.projectId === projectId, "Project execution revoked during disconnect")) {
      return { cleanupPending: true };
    }
    const result = await this.#projectRequest(envId, { action: "revoke", projectId });
    if (!("cleanupPending" in result) || typeof result.cleanupPending !== "boolean") throw new Error("Invalid project revocation response");
    if (!result.cleanupPending) ids.delete(projectId);
    return result;
  }

  #executionContext(): BridgeExecutionContext {
    const s = this.#s;
    return {
      closed: s.closed, localEnvId: s.localEnvId, localDescriptor: this.#localDescriptor ?? undefined,
      localConnection: this.#localConnection, localProjects: this.#local?.projects ?? null,
      localStagedWorkspaces: this.#local?.stagedWorkspaces ?? null, bridgePort: this.#bridgePort,
      bridgeSecret: this.#bridgeSecret, stdioRelayPath: STDIO_RELAY_PATH, workerEnvIds: this.#options.workerEnvIds,
      workerNetwork: this.#options.workerNetwork, deviceTokens: s.tokens, revokedProjects: this.#revokedProjects,
      workerConnections: this.#workerConnections, retiredWorkerConnections: this.#retiredWorkerConnections,
      cleanupTasks: this.#cleanupTasks, executionTrustMode: s.trustMode,
      isLocalEnv: (id) => this.isLocalEnv(id), assertPiEnv: (id) => this.#assertPiEnv(id),
      getEnvDescriptor: (id) => this.getEnvDescriptor(id), hasWsPeer: (id) => s.peers.has(id),
      getWsPeerDescriptor: (id) => s.peers.get(id)?.descriptor,
      getWsPeerConnection: (id, mode) => {
        const peer = s.peers.get(id);
        if (!peer) return null;
        if (!P.hasTrustedHostExecutionCapability(peer.descriptor.capabilities)) return peer.connection;
        let conn = peer.connectionsByMode.get(mode);
        if (!conn) peer.connectionsByMode.set(mode, conn = this.#relayConn(id, { executionMode: mode }));
        return conn;
      },
      getSandboxProtectedPaths: () => this.#protectedPaths(this.#options.getProtectedPaths),
      getCoreProtectedPaths: () => this.#protectedPaths(this.#options.getCoreProtectedPaths),
      getBlockedEnvNames: () => this.#options.getBlockedEnvNames?.() ?? [],
      abortRemoteStreams: (id, cwd, scratchDir, executionKey) => abortPeerStreamsIfOffline(
        s.peers.get(id),
        (m) => m.workspaceDir === cwd && (!scratchDir || m.scratchDir === scratchDir) && (!executionKey || m.executionKey === executionKey),
        "Worker stopped during disconnect",
      ),
      requestRemoteCleanup: async (id, cwd, scratchDir, executionKey) => {
        const peer = s.peers.get(id), supportsKey = Boolean(peer && P.hasTrustedHostExecutionCapability(peer.descriptor.capabilities));
        const res = await this.#projectRequest(id, {
          action: "cleanup", workspaceDir: cwd,
          ...(scratchDir ? { scratchDir } : {}), ...(supportsKey && executionKey ? { executionKey } : {}),
        });
        if (!("cleanupPending" in res) || typeof res.cleanupPending !== "boolean") throw new Error("Invalid Worker cleanup response");
        return { cleanupPending: res.cleanupPending };
      },
    };
  }

  listEnvs(): P.EnvNodeDescriptor[] {
    const out = this.#localDescriptor ? [displayDescriptor(this.#s, this.#localDescriptor)] : [];
    for (const p of this.#s.peers.values()) out.push(displayDescriptor(this.#s, p.descriptor));
    return out;
  }
  getEnvDescriptor(envId: string): P.EnvNodeDescriptor | undefined {
    if (this.isLocalEnv(envId) && this.#localDescriptor) return displayDescriptor(this.#s, this.#localDescriptor);
    const peer = this.#s.peers.get(envId);
    return peer ? displayDescriptor(this.#s, peer.descriptor) : undefined;
  }
  setDeviceDisplayName(id: string, name: string | undefined): void {
    const s = this.#s, resolved = id === "local" ? s.localEnvId : id;
    if (s.names.get(resolved) === name) return;
    if (name === undefined) s.names.delete(resolved); else s.names.set(resolved, name);
    this.#notifyChange();
  }
  pickDefaultEnvId(): string {
    if (this.#localDescriptor?.online) return this.#s.localEnvId;
    for (const p of this.#s.peers.values()) if (p.descriptor.online && p.descriptor.executionKind !== "native-device") return p.descriptor.id;
    if (this.#localDescriptor) return this.#s.localEnvId;
    for (const p of this.#s.peers.values()) if (p.descriptor.executionKind !== "native-device") return p.descriptor.id;
    throw new Error("No execution environment (kulo-env) is currently registered with Hub");
  }
  protectPaths(paths: readonly string[]): void {
    let changed = false;
    for (const p of paths.map(canonicalExecutionPath)) if (!this.#extraProtected.has(p)) { this.#extraProtected.add(p); changed = true; }
    if (changed) {
      invalidateAllWorkerConnections(this.#workerConnections, this.#cleanupTasks, (e) => e.executionMode === "sandboxed", this.#retiredWorkerConnections);
      this.retireIdleWorkerEnvironments();
    }
  }

  async close(): Promise<void> {
    const s = this.#s;
    if (s.closed) return;
    s.closed = true;
    s.relay.close("Env manager closed");
    for (const id of s.previews.keys()) endComputerPreview(s, id, { state: "closed" });
    s.leases.clear(); this.setAndroidNotificationClassifier(undefined); this.setConnectorHandlers(undefined);
    this.#local?.notificationSensor?.close();
    const closedBefore = (what: string) => `Env manager closed before ${what}`;
    s.rpc.failAll({
      android: closedBefore("Android operation completed"), androidControl: closedBefore("Android stop was confirmed"),
      computer: closedBefore("computer-use operation completed"), hostAction: closedBefore("host action completed"),
      browser: closedBefore("browser operation completed"), externalAgent: "Env manager closed; inspect existing external runs before retrying",
      connector: () => codedErr("Env manager closed", "env_manager_closed"),
    });
    const localCleanup = Promise.allSettled([
      this.#local?.browser.close(), this.#local?.computer.close(), this.#local?.hostActions.suspend(), this.#local?.externalAgents.close(),
    ]);
    this.invalidateWorkerEnvironments(); await Promise.all(this.#cleanupTasks);
    s.rpc.channels.project.failAll(closedBefore("project operation completed"));
    if (this.#pingTimer) { clearInterval(this.#pingTimer); this.#pingTimer = null; }
    this.#localConnection?.close(); this.#localConnection = null;
    for (const peer of s.peers.values()) teardownPeer(peer, "Hub shutting down", true, [1001, "Hub shutting down"]);
    if (this.#bridgeServer) { const srv = this.#bridgeServer; this.#bridgeServer = null; await new Promise<void>((r) => srv.close(() => r())); }
    if ((await localCleanup).some((r) => r.status === "rejected")) throw new Error("Some owned browser or desktop sessions could not close");
  }

  #notifyChange(): void { this.#options.onChange?.(this.listEnvs()); }
}
