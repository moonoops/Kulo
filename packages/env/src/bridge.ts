import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, localDaemon } from "@earendil-works/pi-env";
import type { WebSocket } from "ws";
import * as P from "@kulo/protocol";
import { buildNodeCapabilities, createLocalEnvServices, executeLocalProjectAction, recoverLocalEnvServices, type LocalEnvServices } from "./agent-stream-spawn.js";
import type { FlowBrowserService } from "./browser.js";
import {
  createBridgeExecutionEnv, createBridgeWorkerExecutionEnv, invalidateAllWorkerConnections,
  pickBridgeDefaultWorkerEnvId, releaseBridgeWorkerEnv, retireIdleWorkerConnections, scopeHostActionForTarget,
} from "./bridge-execution-env.js";
import {
  abortPeerStreamsIfOffline, attachBridgeRelaySocket, attachEnvWebSocket, BridgeRelayControl, cancelNotifications,
  dispatchConnectorBatch, displayDescriptor, endComputerPreview, failEnvChannels, isExclusiveCredential, teardownPeer,
  type BridgeRpcChannels, type BridgeState, type ConnectorHandlers, type EnvClusterHandlers,
  type NotificationClassifier, type PreviewSub, type ProjectResultValue, type RemoteWsPeer,
} from "./bridge-ws.js";
import { type ComputerUseService, computerUseConfiguration } from "./computer-use.js";
import { executeComputerUseWithCompat } from "./computer-browser-batch.js";
import { collectDeviceSystemInfo } from "./device-info.js";
import { isExternalAgentRequest, type ExternalAgentToolHandler, type MainBrainToolHandler } from "./external-agents.js";
import { canonicalExecutionPath as canon, type WorkerExecutionOptions, type WorkerNetworkPolicy } from "./isolation.js";
import { closeServer, listenServer } from "./platform-fs.js";
import type { AuthorizeDirectoryInput } from "./project-directories.js";
import {
  AbortableTaskMap, abortErr, BridgeConnectionLeases, clearTimer, closeWs, codedErr, ENV_ID_RE, errMsg, failRpcMap,
  isDesktopPlatform, isOpenWs, PendingRpcChannel, sameToken, sendWsJson, tryCall, type DeviceConnectionLeaseOptions,
} from "./rpc-channel.js";
import { cleanupRecordedExecutions } from "./worker-supervisor.js";

const STDIO_RELAY_PATH = fileURLToPath(new URL("../bin/stdio-relay.mjs", import.meta.url));
export const BRIDGE_EXTERNAL_AGENT_TOOL_ALLOWLIST: readonly P.ExternalAgentMcpToolName[] = P.EXTERNAL_AGENT_MCP_TOOL_NAMES;
type ProjReq<A extends P.ProjectEnvRequest["action"]> = Omit<Extract<P.ProjectEnvRequest, { action: A }>, "action">;
const hasTrusted = P.hasTrustedHostExecutionCapability;
const RPC_NAMES = ["android", "androidControl", "externalAgent", "project", "browser", "computer", "hostAction", "connector"] as const;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const hasTyped = (r: object, k: string, t: string) => k in r && typeof (r as Record<string, unknown>)[k] === t;
function moveKey<V>(m: Map<string, V>, from: string, to: string, overwrite = true) {
  const v = m.get(from);
  if (v === undefined) return;
  m.delete(from);
  if (overwrite || !m.has(to)) m.set(to, v);
}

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
  readonly #o: EnvManagerOptions;
  readonly #compCfg: ReturnType<typeof computerUseConfiguration> | undefined;
  readonly #s: BridgeState;
  readonly #xp = new Set<string>();
  readonly #streamDeltas = new Set<(delta: P.ExternalAgentStreamDelta) => void>();
  #srv: net.Server | null = null;
  #l: LocalEnvServices | null = null;
  #hydrated: boolean;
  #pingT?: NodeJS.Timeout;

  constructor(options: EnvManagerOptions = {}) {
    const tokens = Object.values(options.envTokens ?? {});
    if (tokens.some((t) => typeof t !== "string" || !t.trim()) || new Set(tokens).size !== tokens.length) {
      throw new Error("Each Env identity requires a non-empty, unique node credential");
    }
    this.#o = options;
    this.#hydrated = options.initialExecutionTrustMode !== undefined;
    const rawId = options.localEnvId?.trim();
    const localEnvId = rawId && ENV_ID_RE.test(rawId) ? rawId : "local";
    this.#compCfg = options.computerUseService ? undefined : computerUseConfiguration();
    const rpc = Object.fromEntries(RPC_NAMES.map((k) => [k, new PendingRpcChannel()])) as BridgeRpcChannels;
    const peers = new Map<string, RemoteWsPeer>();
    const leases = new BridgeConnectionLeases();
    const revoked = new Set<string>();
    const relay = new BridgeRelayControl(
      (id) => {
        const p = peers.get(id);
        if (this.#s.closed || !this.#s.remoteOn || revoked.has(id) || p?.state !== "online" ||
            !p.descriptor.online || !isOpenWs(p.ws) || p.descriptor.executionKind !== "pi-env" ||
            !p.descriptor.capabilities.includes(P.PUBLIC_RELAY_CAPABILITY)) return;
        if (leases.acceptsActive(id, p.lease)) return p.ws;
      },
      (id, st) => this.#s.cluster?.onRelayStatus?.(id, st),
    );
    this.#s = {
      closed: false, remoteOn: true, hubId: options.hubId?.trim() || "kulo-hub", localEnvId,
      localDescriptor: undefined, localConnection: null, localProjects: null, localStagedWorkspaces: null,
      bridgePort: 0, bridgeSecret: randomBytes(24).toString("hex"), stdioRelayPath: STDIO_RELAY_PATH,
      workerEnvIds: options.workerEnvIds, workerNetwork: options.workerNetwork,
      hubInstanceId: randomBytes(16).toString("hex"), resumeGraceMs: options.streamResumeGraceMs ?? P.STREAM_RESUME_GRACE_MS,
      options, executionTrustMode: options.initialExecutionTrustMode ?? P.LEGACY_MIGRATION_EXECUTION_TRUST_MODE,
      trustRev: 1, cCfg: { driverId: "macos-notifications", enabled: false, mutedApps: [] },
      peers, deviceTokens: new Map(), names: new Map(), revoked, revokedProjects: new Set(),
      workerConnections: new Map(), retiredWorkerConnections: new Set(), cleanupTasks: new Set(),
      pRev: new Map(), cStat: new Map(), tReqs: new Map(), previews: new Map(),
      leases, relay, rpc, nTasks: new AbortableTaskMap(),
      isLocalEnv: (id) => this.isLocalEnv(id), assertPiEnv: (id) => this.#assertPiEnv(id),
      getEnvDescriptor: (id) => this.getEnvDescriptor(id), hasWsPeer: (id) => peers.has(id),
      getWsPeerDescriptor: (id) => peers.get(id)?.descriptor,
      getWsPeerConnection: (id, mode) => {
        const p = peers.get(id);
        if (!p) return null;
        if (!hasTrusted(p.descriptor.capabilities)) return p.conn;
        return p.modeConns.get(mode) ?? p.modeConns.set(mode, this.#relayConn(id, { executionMode: mode })).get(mode)!;
      },
      getSandboxProtectedPaths: () => this.#protPaths(options.getProtectedPaths),
      getCoreProtectedPaths: () => this.#protPaths(options.getCoreProtectedPaths),
      getBlockedEnvNames: () => options.getBlockedEnvNames?.() ?? [],
      abortRemoteStreams: (id, cwd, sDir, key) => abortPeerStreamsIfOffline(
        peers.get(id), (m) => m.workspaceDir === cwd && (!sDir || m.scratchDir === sDir) && (!key || m.executionKey === key), "Worker stopped during disconnect",
      ),
      requestRemoteCleanup: async (id, cwd, sDir, key) => {
        const p = peers.get(id);
        const supportsKey = Boolean(p && hasTrusted(p.descriptor.capabilities));
        const res = await this.#projReq(id, {
          action: "cleanup", workspaceDir: cwd,
          ...(sDir ? { scratchDir: sDir } : {}), ...(supportsKey && key ? { executionKey: key } : {}),
        });
        if (!hasTyped(res, "cleanupPending", "boolean")) throw new Error("Invalid Worker cleanup response");
        return { cleanupPending: (res as { cleanupPending: boolean }).cleanupPending };
      },
      makeRelayConn: (id) => this.#relayConn(id),
      revokeProjectDirectory: (id, pid) => this.revokeProjectDirectory(id, pid),
      onExternalAgentStreamDelta: (delta) => this.#emitStreamDelta(delta),
      notifyChange: () => this.#notify(),
    };
  }

  getExecutionTrustMode(): P.ExecutionTrustMode { return this.#s.executionTrustMode; }
  getExecutionTrustModeRevision(): number { return this.#s.trustRev; }
  get localEnvId(): string { return this.#s.localEnvId; }
  get hubInstanceId(): string { return this.#s.hubInstanceId; }
  isLocalEnv(id: string): boolean { return id === this.#s.localEnvId; }
  handleEnvWebSocket(ws: WebSocket): void { attachEnvWebSocket(ws, this.#s); }
  setClusterHandlers(h?: EnvClusterHandlers): void { this.#s.cluster = h; }
  setConnectorHandlers(h?: ConnectorHandlers): void { this.#s.connectors = h; }
  sendRelayConfig(id: string, d: P.HubRelayConfigDirective): boolean { return this.#s.relay.sendConfig(id, d); }
  requestPublicProbe(id: string, req: P.HubPublicProbeRequest): Promise<P.EnvPublicProbeResult> { return this.#s.relay.requestProbe(id, req); }
  setExternalAgentToolHandler(h: ExternalAgentToolHandler | undefined): void {
    this.#s.extTool = h;
    this.#l?.externalAgents.setToolHandler(h);
  }
  setMainBrainToolHandler(h: MainBrainToolHandler | undefined): void {
    this.#s.mainTool = h;
    this.#l?.externalAgents.setMainBrainToolHandler(h);
  }
  onExternalAgentStreamDelta(listener: (delta: P.ExternalAgentStreamDelta) => void): () => void {
    this.#streamDeltas.add(listener);
    return () => { this.#streamDeltas.delete(listener); };
  }
  setAndroidNotificationClassifier(h: NotificationClassifier | undefined): void {
    this.#s.classifier = h;
    if (!h) this.#s.nTasks.abortAll();
  }
  retireIdleWorkerEnvironments(): void { retireIdleWorkerConnections(this.#s.workerConnections, this.#s.retiredWorkerConnections, this.#s.cleanupTasks); }
  invalidateWorkerEnvironments(): void { invalidateAllWorkerConnections(this.#s.workerConnections, this.#s.cleanupTasks, undefined, this.#s.retiredWorkerConnections); }
  pickDefaultWorkerEnvId(): string { return pickBridgeDefaultWorkerEnvId(this.#s); }
  createWorkerExecutionEnv(id: string, cwd: string, opts: WorkerExecutionOptions = {}): ExecutionEnv { return createBridgeWorkerExecutionEnv(this.#s, id, cwd, opts); }
  createExecutionEnv(id: string, cwd: string, opts?: { sandboxed?: boolean; readOnly?: boolean; offline?: boolean; executionMode?: P.ExecutionTrustMode }): ExecutionEnv {
    return createBridgeExecutionEnv(this.#s, id, cwd, opts);
  }
  releaseWorkerExecutionEnv(id: string, cwd: string, opts?: { scratchDir?: string; executionMode?: P.ExecutionTrustMode; executionKey?: string }): Promise<{ cleanupPending: boolean }> {
    return releaseBridgeWorkerEnv(this.#s, id, cwd, opts);
  }

  setExecutionTrustMode(mode: P.ExecutionTrustMode, revision?: number): void {
    const s = this.#s;
    const changed = s.executionTrustMode !== mode;
    s.executionTrustMode = mode;
    if (revision !== undefined && Number.isSafeInteger(revision) && revision >= 1) s.trustRev = revision;
    else if (changed) s.trustRev += 1;
    this.#hydrated = true;
    if (changed) this.retireIdleWorkerEnvironments();
    this.#broadcastPi(
      (p) => hasTrusted(p.descriptor.capabilities),
      () => ({ type: "hub.execution_trust_mode", mode: s.executionTrustMode, revision: s.trustRev }),
    );
    if (changed) this.#notify();
  }

  setLocalEnvId(nextId: string): void {
    const s = this.#s;
    const clean = nextId.trim();
    if (!ENV_ID_RE.test(clean) || clean === s.localEnvId) return;
    const prev = s.localEnvId;
    s.localEnvId = clean;
    if (s.localDescriptor) s.localDescriptor = { ...s.localDescriptor, id: clean };
    moveKey(s.names, prev, clean, false);
    moveKey(s.cStat, `${prev}:macos-notifications`, `${clean}:macos-notifications`);
    for (const e of s.workerConnections.values()) if (e.envId === prev) e.envId = clean;
    this.#notify();
  }

  #assertOpen() { if (this.#s.closed) throw new Error("Env manager is closed"); }
  #assertPiEnv(id: string) {
    if (this.getEnvDescriptor(id)?.executionKind === "native-device") {
      throw new Error(`Native device '${id}' does not support Pi Env execution`);
    }
  }
  #openPi(id: string) {
    this.#assertOpen();
    this.#assertPiEnv(id);
  }
  #isDesktop(d?: P.EnvNodeDescriptor) { return Boolean(d && d.executionKind !== "native-device" && isDesktopPlatform(d.platform)); }
  #protPaths(base?: () => string[]) { return [...new Set([...(base?.() ?? []), ...this.#xp])]; }
  #relayConn(id: string, scope?: Record<string, unknown>) {
    return new Connection({ command: [process.execPath, STDIO_RELAY_PATH, String(this.#s.bridgePort), id, this.#s.bridgeSecret, ...(scope ? [JSON.stringify(scope)] : [])] });
  }
  #broadcastPi(filter: (p: RemoteWsPeer) => boolean, build: (p: RemoteWsPeer) => P.HubToEnvControlMessage) {
    for (const p of this.#s.peers.values()) {
      if (p.state === "online" && isOpenWs(p.ws) && p.descriptor.executionKind === "pi-env" && filter(p)) sendWsJson(p.ws, build(p));
    }
  }
  #sendOnline(id: string, msg: P.HubToEnvControlMessage) {
    const p = this.#s.peers.get(id);
    return Boolean(p && p.state === "online" && sendWsJson(p.ws, msg));
  }
  #targetWs(id: string, hasLocal: boolean, connErr: string, leaseErr: string, opts: { leaseFirst?: boolean; checkAuth?: boolean } = {}): WebSocket | undefined {
    if (this.isLocalEnv(id)) {
      if (!hasLocal) throw new Error(connErr);
      return undefined;
    }
    const s = this.#s;
    const p = s.peers.get(id);
    const check = () => { if (p && ((opts.checkAuth && (s.revoked.has(id) || !s.remoteOn)) || !s.leases.acceptsActive(id, p.lease))) throw new Error(leaseErr); };
    if (opts.leaseFirst) check();
    if (!isOpenWs(p?.ws)) throw new Error(connErr);
    if (!opts.leaseFirst) check();
    return p.ws;
  }

  broadcastClusterTopology(topology: P.ClusterTopology): void {
    this.#broadcastPi(() => true, (p) => {
      const standby = this.#s.cluster?.getRegistrationPayload?.(p.descriptor.id)?.standby;
      return { type: "hub.cluster_topology", topology, ...(standby ? { standby } : {}) };
    });
  }
  notifySyncAvailable(id: string, notice: P.ClusterSyncAvailableNotification): boolean { return this.#sendOnline(id, { type: "hub.sync_available", notice }); }
  sendStandbyWipe(id: string, reason: string): boolean { return this.#sendOnline(id, { type: "hub.standby_wipe", reason }); }
  broadcastClusterHandover(directive: P.ClusterHandoverDirective): void { this.#broadcastPi(() => true, () => ({ type: "hub.cluster_handover", directive })); }
  setHubId(hubId: string): void {
    const c = hubId.trim();
    if (!c) return;
    this.#s.hubId = c;
    this.#l?.notificationSensor?.setHubIdentity(c);
  }
  setConnectorConfig(cfg: P.ConnectorSourceConfig): void {
    const s = this.#s;
    s.cCfg = { driverId: cfg.driverId, enabled: Boolean(cfg.enabled), mutedApps: [...new Set(cfg.mutedApps.map((i) => i.trim()).filter(Boolean))].slice(0, 256) };
    this.#l?.notificationSensor?.configure(s.cCfg);
    this.#broadcastPi((p) => p.descriptor.capabilities.includes(P.CONNECTORS_CAPABILITY), () => ({ type: "hub.connector_config", config: s.cCfg }));
  }
  getConnectorStatuses(): P.ConnectorSourceStatus[] {
    const out: P.ConnectorSourceStatus[] = this.#l?.notificationSensor ? [this.#l.notificationSensor.status] : [];
    for (const [id, p] of this.#s.peers) {
      const st = p.state === "online" ? this.#s.cStat.get(`${id}:macos-notifications`) : undefined;
      if (st) out.push(st);
    }
    return out;
  }
  async callConnector(id: string, request: P.ConnectorCallRequest, timeoutMs = 20_000): Promise<P.ConnectorCallResult> {
    const fail = (code: string, error: string) => ({ ok: false as const, code, error });
    if (!P.isConnectorCallRequest(request)) return fail("invalid_request", "连接器请求格式无效");
    if (this.isLocalEnv(id)) return this.#s.localDescriptor && this.#l ? this.#l.sparkConnector.invoke(request) : fail("env_unavailable", "本机执行环境未启用");
    const p = this.#s.peers.get(id);
    if (!p || p.state !== "online" || !p.ws || p.descriptor.executionKind !== "pi-env") return fail("env_offline", `设备 ${id} 当前不在线`);
    if (!p.descriptor.capabilities.includes(P.CONNECTORS_CAPABILITY)) return fail("connectors_unsupported", `设备 ${p.descriptor.name} 需要更新至新版 Kulo`);
    return this.#s.rpc.connector.send(p.ws, "hub.connector_call", { request }, {
      id: `cc-${randomBytes(8).toString("hex")}`, envId: id, meta: undefined, timeoutMs,
      timeoutError: () => codedErr("连接器调用超时", "timeout"),
      wrapDispatchError: () => codedErr("发送连接器调用失败", "send_failed"),
    }).catch((err: unknown) => fail((err as { code?: string })?.code ?? "env_disconnected", errMsg(err, "发送连接器调用失败")));
  }
  getConnectionState(id: string): "online" | "reconnecting" | "offline" {
    return this.isLocalEnv(id) ? (this.#s.localDescriptor?.online ? "online" : "offline") : (this.#s.peers.get(id)?.state ?? "offline");
  }

  async start(): Promise<void> {
    if (this.#srv) return;
    const s = this.#s;
    const srv = net.createServer((sock) => attachBridgeRelaySocket(sock, s.bridgeSecret, (id) => s.peers.get(id)));
    await listenServer(srv, { port: 0, host: "127.0.0.1" });
    const addr = srv.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind internal EnvManager loopback bridge");
    this.#srv = srv;
    s.bridgePort = addr.port;
    if (this.#o.enableLocal !== false) {
      const rootDir = path.resolve(this.#o.localRootDir ?? process.cwd());
      const localName = this.#o.localName ?? (os.hostname() || "Local");
      const local = createLocalEnvServices({
        envId: s.localEnvId, envName: localName, rootDir, projectGrantFile: this.#o.projectGrantFile,
        getProtectedPaths: () => this.#protPaths(this.#o.getProtectedPaths),
        getCoreProtectedPaths: () => this.#protPaths(this.#o.getCoreProtectedPaths),
        getExecutionTrustMode: () => s.executionTrustMode, getBlockedEnvNames: () => this.#o.getBlockedEnvNames?.() ?? [],
        browserService: this.#o.browserService, computerUseService: this.#o.computerUseService,
        computerConfig: this.#compCfg, toolHandler: s.extTool, mainBrainToolHandler: s.mainTool,
        notificationsDbPath: this.#o.localNotificationsDbPath,
        onServiceRoots: (b, c) => { this.#xp.add(b).add(c); },
        onNotificationStatus: (st) => {
          s.cStat.set(`${s.localEnvId}:${st.driverId}`, st);
          s.connectors?.onStatus?.(s.localEnvId, st);
        },
        onNotificationBatch: (b, sensor) => { void dispatchConnectorBatch(s, s.localEnvId, b).then((ack) => sensor.handleAck(ack)); },
      });
      this.#l = local;
      local.externalAgents.setStreamDeltaHandler((delta) => this.#emitStreamDelta(delta));
      await recoverLocalEnvServices(local);
      const now = Date.now();
      Object.assign(s, {
        localProjects: local.projects, localStagedWorkspaces: local.stagedWorkspaces,
        localConnection: new Connection({ command: [localDaemon()] }),
        localDescriptor: {
          id: s.localEnvId, name: localName, kind: "local", online: true, platform: process.platform, arch: process.arch,
          rootDir, executionKind: "pi-env", connectedAt: now, lastSeenAt: now, info: collectDeviceSystemInfo(),
          capabilities: buildNodeCapabilities({ macosCap: "macos-local", browserAvailable: local.browser.available, computerCapabilities: local.computer.capabilities() }),
        } as P.EnvNodeDescriptor,
      });
      if (local.notificationSensor) {
        local.notificationSensor.setHubIdentity(s.hubId);
        s.cStat.set(`${s.localEnvId}:macos-notifications`, local.notificationSensor.status);
        if (s.cCfg.enabled) local.notificationSensor.configure(s.cCfg);
      }
    }
    const maxMissed = this.#o.maxMissedPings ?? 3;
    this.#pingT = setInterval(() => {
      const now = Date.now();
      for (const p of s.peers.values()) {
        if (!isOpenWs(p.ws)) continue;
        if (maxMissed > 0 && p.missed >= maxMissed) {
          p.ws.terminate();
          continue;
        }
        p.missed += 1;
        sendWsJson(p.ws, { type: "hub.ping", ts: now });
      }
    }, this.#o.pingIntervalMs ?? 15_000).unref();
  }

  setDeviceCredential(id: string, token: string): void {
    const s = this.#s;
    if (!ENV_ID_RE.test(id) || id === "local" || this.isLocalEnv(id) || /\s/.test(token) || !isExclusiveCredential(s, id, token)) throw new Error("Invalid device credential");
    const prev = s.deviceTokens.get(id) ?? this.#o.envTokens?.[id];
    s.deviceTokens.set(id, token);
    if (prev === undefined || sameToken(prev, token)) return;
    failEnvChannels(s, id, "credential");
    const p = s.peers.get(id);
    if (!p) return;
    s.relay.disconnect(p.ws, "Device credential changed");
    p.descriptor.online = false;
    closeWs(p.ws, 4001, "Device credential changed");
  }
  isNodeCredential(token: string): boolean {
    return [...Object.values(this.#o.envTokens ?? {}), ...this.#s.deviceTokens.values()].some((c) => sameToken(token, c));
  }
  setDeviceConnectionLease(id: string, lease: string, opts: DeviceConnectionLeaseOptions = {}): void {
    this.#assertOpen();
    if (id === "local" || this.isLocalEnv(id)) throw new Error("Invalid device connection lease");
    const s = this.#s;
    const p = s.peers.get(id);
    s.leases.issue(id, lease, opts, p ? { connectionLease: p.lease } : undefined);
    if (opts.mode === "staged" || s.leases.acceptsActive(id, p?.lease)) return;
    s.relay.disconnect(p?.ws, "Device connection lease changed");
    cancelNotifications(s, id);
    failEnvChannels(s, id, "lease");
    closeWs(p?.ws, 4009, "Stale connection lease");
  }
  setRemoteConnectionsEnabled(enabled: boolean): void {
    const s = this.#s;
    s.remoteOn = enabled;
    if (enabled) return;
    s.relay.close("Device interconnection disabled");
    this.invalidateWorkerEnvironments();
    for (const p of s.peers.values()) {
      cancelNotifications(s, p.descriptor.id);
      failEnvChannels(s, p.descriptor.id, "disabled");
      teardownPeer(p, "Device interconnection disabled", true, [4003, "Device interconnection disabled"]);
    }
    this.#notify();
  }
  removeDevice(id: string): void {
    const s = this.#s;
    cancelNotifications(s, id);
    failEnvChannels(s, id, "removed");
    for (const m of [s.deviceTokens, s.leases, s.names] as const) m.delete(id);
    s.revoked.add(id);
    const p = s.peers.get(id);
    if (p) {
      s.relay.disconnect(p.ws, "Device removed");
      s.peers.delete(id);
      teardownPeer(p, "Device removed", true, [4001, "Device removed"]);
    }
    this.invalidateWorkerEnvironments();
    this.#notify();
  }

  #onlinePeer(id: string, offlineMsg: string): RemoteWsPeer & { ws: WebSocket } {
    const p = this.#s.peers.get(id);
    if (!p?.descriptor.online || !isOpenWs(p.ws)) throw new Error(offlineMsg);
    return p as RemoteWsPeer & { ws: WebSocket };
  }
  #androidPeer(id: string): RemoteWsPeer & { ws: WebSocket } {
    this.#assertOpen();
    const s = this.#s;
    if (!s.remoteOn || s.revoked.has(id)) throw new Error("Android device authorization has been revoked");
    const p = s.peers.get(id);
    if (!p || !P.hasAndroidNativeCapability(p.descriptor)) throw new Error("Android operations require a native Android device");
    if (!s.leases.acceptsActive(id, p.lease)) throw new Error("Android device connection lease changed");
    return this.#onlinePeer(id, "Android device is offline");
  }
  async requestAndroid(id: string, input: P.AndroidRequest, signal?: AbortSignal): Promise<P.AndroidResult> {
    if (!P.isAndroidRequest(input) || input.deviceId !== id) throw new Error("Invalid Android operation request");
    if (signal?.aborted) throw abortErr("Android operation cancelled");
    const request = clone(input);
    const p = this.#androidPeer(id);
    if (!p.descriptor.android?.capabilities.some((c) => c.action === request.action)) {
      throw new Error("Android capability is not ready on this device");
    }
    const rem = Math.floor(request.deadline - Date.now());
    if (rem <= 0 || rem > 120_000) throw new Error("Android operation deadline is invalid or expired");
    return this.#s.rpc.android.open({
      envId: id, ws: p.ws, meta: request, timeoutMs: rem, signal, limit: 32,
      limitError: "Android operation limit reached",
      abortError: () => abortErr("Android operation cancelled; its outcome must be reconciled before retrying"),
      timeoutError: "Android operation was not confirmed before its deadline; do not repeat a modifying action",
      onCancel: (e) => {
        if (this.#s.peers.get(e.envId)?.ws !== e.ws) return;
        const hash = createHash("sha256").update(JSON.stringify([e.meta.ticketId, e.meta.runEpoch, e.meta.operationId])).digest("hex");
        void this.cancelAndroid(e.envId, {
          version: 1, controlId: `cancel-${hash}`, ticketId: e.meta.ticketId,
          runEpoch: e.meta.runEpoch, reason: "Operation cancelled or deadline expired",
        }).catch(() => {});
      },
      wrapDispatchError: (err) => (
        err instanceof Error && err.message.includes("deadline")
          ? err
          : new Error("Android operation could not be sent; its outcome is unconfirmed")
      ),
      dispatch: (e) => {
        const budgetMs = Math.floor(request.deadline - Date.now());
        if (budgetMs < 1 || budgetMs > 120_000) throw new Error("Android operation deadline is invalid or expired");
        sendWsJson(p.ws, { type: "hub.android_request", requestId: e.id, request, budgetMs });
      },
    });
  }
  async cancelAndroid(id: string, input: P.AndroidCancel, timeoutMs = 5_000): Promise<P.AndroidControlResult> {
    if (!P.isAndroidCancel(input) || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
      throw new Error("Invalid Android stop request");
    }
    const request = clone(input);
    return this.#s.rpc.androidControl.send(this.#androidPeer(id).ws, "hub.android_cancel", { request }, {
      envId: id, meta: request, timeoutMs, limit: 32, limitError: "Android stop request limit reached",
      timeoutError: "Android stop has not confirmed that native work is quiescent",
      wrapDispatchError: () => new Error("Android stop could not be sent"),
    });
  }
  async requestExternalAgent(id: string, request: P.ExternalAgentRequest, signal?: AbortSignal): Promise<P.ExternalAgentResponse> {
    this.#openPi(id);
    if (!isExternalAgentRequest(request) || JSON.stringify(request).length > 300_000) {
      throw new Error("Invalid external agent control request");
    }
    const bound = request.operation === "run" || request.operation === "probe" || request.operation === "quota" || request.operation === "prewarm";
    if (bound && request.binding.envId !== id) throw new Error("External agent binding belongs to another device");
    if (bound && !this.isLocalEnv(id) && !this.#o.workerEnvIds?.includes(id) && !this.#s.deviceTokens.has(id)) {
      throw new Error(`Env '${id}' has not been approved for isolated Worker execution`);
    }
    if (signal?.aborted) throw new Error("External agent request was aborted");
    if (this.isLocalEnv(id)) {
      if (!this.#l?.externalAgents) throw new Error("Local external agent runtime is not enabled");
      return this.#l.externalAgents.request(request, signal);
    }
    const p = this.#onlinePeer(id, `External agent device '${id}' is offline`);
    const needCap = (cap: string, what: string) => {
      if (!p.descriptor.capabilities.includes(cap)) throw new Error(`The selected device must update its Kulo Env before ${what}`);
    };
    needCap("external-agents", "connecting external agents");
    if (request.operation === "quota") needCap(P.EXTERNAL_AGENT_QUOTA_CAPABILITY, "checking external agent quotas");
    if (request.operation === "run" && (request.developerInstructions !== undefined || request.attachments !== undefined)) {
      needCap(P.EXTERNAL_AGENT_STRUCTURED_DISPATCH_CAPABILITY, "using structured external agent dispatch");
    }
    return this.#s.rpc.externalAgent.send(p.ws, "hub.external_agent_request", { request }, {
      envId: id, meta: request, signal, limit: 32, limitError: "External agent control request limit reached",
      timeoutMs: request.operation === "probe" || request.operation === "detect" || request.operation === "prewarm" ? 60_000 : 15_000,
      abortError: "External agent control request aborted; inspect the existing run before retrying",
      timeoutError: "External agent control acknowledgement timed out; inspect the existing run before retrying",
    });
  }
  #projReq(id: string, request: P.ProjectEnvRequest): Promise<ProjectResultValue> {
    this.#openPi(id);
    const p = this.#onlinePeer(id, `Project device '${id}' is offline`);
    return this.#s.rpc.project.send(p.ws, "hub.project_request", { request }, {
      envId: id, meta: undefined, timeoutMs: request.action.startsWith("staged_") ? 60_000 : 15_000,
      timeoutError: "Project device did not confirm the operation in time",
    });
  }
  async requestBrowser(id: string, request: P.BrowserRequest): Promise<P.BrowserResult> {
    this.#openPi(id);
    if (
      !request || typeof request.profileRef !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(request.profileRef) ||
      JSON.stringify(request).length > 2 * 1024 * 1024
    ) throw new Error("Invalid browser control request");
    if ("takeover" in request && (request.action !== "check" || typeof request.takeover !== "boolean")) {
      throw new Error("Invalid Flow browser takeover");
    }
    const desc = this.getEnvDescriptor(id);
    if (!desc?.online) throw new Error("Flow browser device is offline");
    if (!desc.capabilities.includes("flow-browser")) throw new Error("This device has no Flow browser capability");
    if (this.isLocalEnv(id)) {
      if (!this.#l?.browser) throw new Error("Local Flow browser is unavailable");
      return this.#l.browser.request(request, () => !this.#s.closed);
    }
    const p = this.#s.peers.get(id);
    if (!isOpenWs(p?.ws)) throw new Error("Flow requires an authenticated browser Env connection");
    return this.#s.rpc.browser.send(p.ws, "hub.browser_request", { request }, {
      envId: id, meta: { profileRef: request.profileRef, ...("jobId" in request ? { jobId: request.jobId } : {}) },
      timeoutMs: 60_000, timeoutError: "Flow browser did not confirm the operation; check the original job before retrying",
    });
  }
  #runRpc<Q, R>(
    ch: PendingRpcChannel<R, Q>, envId: string, ws: WebSocket | undefined, request: Q,
    c: {
      timeoutMs: number; signal?: AbortSignal; limit: number; limitError: string; abortMsg: string; timeoutMsg: string;
      reqType: "hub.computer_request" | "hub.host_action_request"; cancelType: "hub.computer_cancel" | "hub.host_action_cancel";
      invalidMsg: string; localRun: (active: () => boolean, sig: AbortSignal) => Promise<R>; validate: (r: unknown, q: Q) => r is R; mapLocalErr: (e: unknown) => Error;
    },
  ) {
    return ch.open({
      envId, ws, meta: request, timeoutMs: c.timeoutMs, signal: c.signal, limit: c.limit, limitError: c.limitError,
      abortError: () => abortErr(c.abortMsg), timeoutError: c.timeoutMsg,
      onError: (e) => { if (e.ws) tryCall(() => sendWsJson(e.ws, { type: c.cancelType, requestId: e.id })); },
      dispatch: (e, isActive) => {
        if (e.ws) return void sendWsJson(e.ws, { type: c.reqType, requestId: e.id, request });
        const active = () => !this.#s.closed && isActive();
        void Promise.resolve().then(() => (active() ? c.localRun(active, e.controller.signal) : Promise.reject(new Error(c.abortMsg)))).then(
          (res) => {
            if (!active()) return;
            const ok = c.validate(res, request);
            ch.finish(e.id, ok ? res : undefined, ok ? undefined : new Error(c.invalidMsg));
          },
          (err) => ch.finish(e.id, undefined, c.mapLocalErr(err)),
        );
      },
    });
  }
  async requestComputerUse(id: string, request: P.ComputerUseRequest, signal?: AbortSignal): Promise<P.ComputerUseResult> {
    return executeComputerUseWithCompat({
      closed: this.#s.closed, descriptor: this.getEnvDescriptor(id), request, targetMode: this.#s.executionTrustMode, isLocal: this.isLocalEnv(id), signal,
      sendRpc: (scoped, timeoutMs, rpcSignal) => {
        this.#assertOpen();
        if (rpcSignal?.aborted) throw abortErr("Computer-use operation cancelled");
        const ws = this.#targetWs(
          id, Boolean(this.#l?.computer),
          "Computer use requires the target device's authenticated Env connection",
          "Computer-use device connection lease changed", { leaseFirst: true },
        );
        return this.#runRpc(this.#s.rpc.computer, id, ws, scoped, {
          timeoutMs, signal: rpcSignal, limit: 32, limitError: "Computer-use request limit reached",
          abortMsg: "Computer-use operation cancelled; observe the target before retrying",
          timeoutMsg: "Computer-use operation was not confirmed in time; observe the target before retrying",
          reqType: "hub.computer_request", cancelType: "hub.computer_cancel", invalidMsg: "Invalid computer-use response",
          localRun: (active, sig) => this.#l!.computer.request(scoped, active, sig), validate: P.isComputerUseResult,
          mapLocalErr: () => new Error("Computer-use device could not confirm the operation; observe the target before retrying"),
        });
      },
    });
  }
  async requestHostAction(id: string, request: P.HostActionRequest, signal?: AbortSignal): Promise<P.HostActionResult> {
    this.#assertOpen();
    if (!P.isHostActionRequest(request)) throw new Error("Invalid host action request");
    if (signal?.aborted) throw abortErr("Host action cancelled");
    const desc = this.getEnvDescriptor(id);
    if (!desc?.online) throw new Error(`目标设备 '${id}' 当前离线`);
    if (!this.#isDesktop(desc)) throw new Error("当前设备不支持本机诊断或运维操作");
    if (!desc.capabilities.includes("host-actions")) throw new Error("目标设备端版本尚未支持本机诊断或运维操作，请更新该设备上的 Kulo 客户端");
    const ws = this.#targetWs(id, Boolean(this.#l?.hostActions), "本机操作需要目标设备的有效节点连接", "Device connection lease changed");
    const scoped = scopeHostActionForTarget(request, this.#s.executionTrustMode, desc.capabilities, this.isLocalEnv(id));
    return this.#runRpc(this.#s.rpc.hostAction, id, ws, scoped, {
      timeoutMs: scoped.kind === "run" ? Math.min((scoped.timeoutMs ?? 120_000) + 15_000, 620_000) : 20_000,
      signal, limit: 16, limitError: "Host action request limit reached", abortMsg: "本机操作已取消", timeoutMsg: "本机操作超时未响应",
      reqType: "hub.host_action_request", cancelType: "hub.host_action_cancel", invalidMsg: "Invalid host action response",
      localRun: (_a, sig) => this.#l!.hostActions.execute(scoped, sig), validate: P.isHostActionResult,
      mapLocalErr: (e) => (e instanceof Error ? e : new Error("本机操作执行失败")),
    });
  }
  subscribeComputerPreview(id: string, target: P.ComputerPreviewTarget, listener: (u: P.ComputerPreviewUpdate) => void): () => void {
    this.#assertOpen();
    if (!P.isComputerPreviewTarget(target)) throw new Error("Invalid computer preview target");
    const d = this.getEnvDescriptor(id);
    if (!d?.online || !this.#isDesktop(d)) throw new Error("Computer preview device is unavailable");
    if (!d.capabilities.includes(`agent-${target.tool}`)) throw new Error("Computer preview capability is disabled");
    const s = this.#s;
    if (s.previews.size >= 16) throw new Error("Computer preview subscription limit reached");
    const ws = this.#targetWs(id, Boolean(this.#l?.computer), "Computer preview requires an authenticated Env connection", "Computer preview device authorization changed", { checkAuth: true });
    const subId = randomBytes(16).toString("hex");
    const preview: PreviewSub = { envId: id, ...(ws ? { ws, lease: s.peers.get(id)?.lease } : {}), listener };
    s.previews.set(subId, preview);
    try {
      if (ws) sendWsJson(ws, { type: "hub.computer_preview_subscribe", subscriptionId: subId, target });
      else preview.stop = this.#l!.computer.subscribePreview(target, (u) => s.previews.get(subId) === preview && P.isComputerPreviewUpdate(u) && listener(u));
    } catch (err) {
      endComputerPreview(s, subId);
      throw err;
    }
    return () => endComputerPreview(s, subId);
  }
  sendComputerPreviewInput(id: string, target: P.ComputerPreviewTarget, event: P.ComputerPreviewInputEvent): boolean {
    const s = this.#s;
    const d = s.closed || !P.isComputerPreviewTarget(target) || !P.isComputerPreviewInputEvent(event) || target.tool !== "browser" ? undefined : this.getEnvDescriptor(id);
    if (!d?.online || !d.capabilities.includes("agent-browser")) return false;
    if (this.isLocalEnv(id)) return this.#l?.computer.sendPreviewInput(target, event) ?? false;
    const p = s.peers.get(id);
    if (!isOpenWs(p?.ws) || s.revoked.has(id) || !s.remoteOn || !s.leases.acceptsActive(id, p.lease)) return false;
    return tryCall(() => sendWsJson(p.ws, { type: "hub.computer_preview_input", target, event }), () => false);
  }

  async #project<T extends ProjectResultValue>(id: string, req: Exclude<P.ProjectEnvRequest, { action: "revoke" | "cleanup" }>, ok: (r: ProjectResultValue) => boolean, label: string): Promise<T> {
    this.#assertPiEnv(id);
    if (this.isLocalEnv(id)) {
      if (this.#l) return executeLocalProjectAction(this.#l, req, this.#s.localEnvId) as T;
      if (req.action === "staged_discard") return { discarded: false } as unknown as T;
      throw new Error(req.action.startsWith("staged_") ? "Local staged workspace service is not enabled" : "Local project environment is not enabled");
    }
    const res = await this.#projReq(id, req);
    if (!ok(res)) throw new Error(`Project device returned an invalid ${label}`);
    return res as T;
  }
  listProjectDirectories(id: string, directory?: string): Promise<P.ProjectDirectoryListing> {
    return this.#project(id, { action: "list", ...(directory ? { path: directory } : {}) }, (r) => "entries" in r && r.deviceId === id && Array.isArray(r.entries), "directory list");
  }
  async authorizeProjectDirectory(id: string, input: AuthorizeDirectoryInput): Promise<P.ProjectDirectoryGrant> {
    const grant = await this.#project<P.ProjectDirectoryGrant>(
      id, { action: "authorize", ...input },
      (r) => "directoryId" in r && r.projectId === input.projectId && Boolean(r.workspaceDir) && Number.isSafeInteger(r.revision),
      "directory grant",
    );
    this.#s.revokedProjects.delete(JSON.stringify([id, input.projectId]));
    return grant;
  }
  prepareStagedWorkspace(id: string, input: ProjReq<"staged_prepare">): Promise<P.StagedWorkspacePrepareResult> {
    return this.#project(id, { action: "staged_prepare", ...input }, (r) => hasTyped(r, "stagedCwd", "string"), "staged prepare result");
  }
  inspectStagedWorkspaceDiff(id: string, taskId: string, filePath?: string): Promise<P.StagedWorkspaceDiffDetail> {
    return this.#project(id, { action: "staged_diff", taskId, ...(filePath?.trim() ? { filePath: filePath.trim() } : {}) }, (r) => hasTyped(r, "diff", "string"), "staged diff result");
  }
  applyStagedWorkspaceChanges(id: string, input: ProjReq<"staged_apply">): Promise<P.StagedWorkspaceApplyResult> {
    return this.#project(id, { action: "staged_apply", ...input }, (r) => hasTyped(r, "cleanedUp", "boolean"), "staged apply result");
  }
  discardStagedWorkspace(id: string, taskId: string, projectId?: string): Promise<{ discarded: boolean }> {
    return this.#project(id, { action: "staged_discard", taskId, ...(projectId ? { projectId } : {}) }, (r) => hasTyped(r, "discarded", "boolean"), "staged discard result");
  }
  async revokeProjectDirectory(id: string, projectId: string): Promise<{ cleanupPending: boolean }> {
    this.#assertPiEnv(id);
    const s = this.#s;
    s.revokedProjects.add(JSON.stringify([id, projectId]));
    if (this.isLocalEnv(id)) {
      this.#l?.projects.revoke(projectId);
      this.#l?.stagedWorkspaces.discardProject(projectId);
      const ext = await this.#l?.externalAgents.stopProject(projectId);
      const res = await Promise.all([...s.workerConnections.values()].filter((e) => e.envId === id && e.projectId === projectId).map((e) => this.releaseWorkerExecutionEnv(id, e.cwd)));
      const rec = this.#l ? await cleanupRecordedExecutions(path.join(this.#l.projects.privateDirectory, "executions"), { projectId }) : false;
      return { cleanupPending: Boolean(ext || res.some((r) => r.cleanupPending) || rec) };
    }
    const ids = s.pRev.get(id) ?? new Set<string>();
    s.pRev.set(id, ids);
    ids.add(projectId);
    if (abortPeerStreamsIfOffline(s.peers.get(id), (m) => m.projectId === projectId, "Project execution revoked during disconnect")) return { cleanupPending: true };
    const result = await this.#projReq(id, { action: "revoke", projectId });
    if (!hasTyped(result, "cleanupPending", "boolean")) throw new Error("Invalid project revocation response");
    if (!(result as { cleanupPending: boolean }).cleanupPending) ids.delete(projectId);
    return result as { cleanupPending: boolean };
  }

  listEnvs(): P.EnvNodeDescriptor[] {
    return [...(this.#s.localDescriptor ? [this.#s.localDescriptor] : []), ...[...this.#s.peers.values()].map((p) => p.descriptor)].map((d) => displayDescriptor(this.#s, d));
  }
  getEnvDescriptor(id: string): P.EnvNodeDescriptor | undefined {
    const d = this.isLocalEnv(id) ? this.#s.localDescriptor : this.#s.peers.get(id)?.descriptor;
    return d ? displayDescriptor(this.#s, d) : undefined;
  }
  setDeviceDisplayName(id: string, name: string | undefined): void {
    const s = this.#s;
    const key = id === "local" ? s.localEnvId : id;
    if (s.names.get(key) === name) return;
    if (name === undefined) s.names.delete(key);
    else s.names.set(key, name);
    this.#notify();
  }
  pickDefaultEnvId(): string {
    const pi = [...this.#s.peers.values()].filter((p) => p.descriptor.executionKind !== "native-device");
    const found = (this.#s.localDescriptor?.online ? this.#s.localEnvId : undefined)
      ?? pi.find((p) => p.descriptor.online)?.descriptor.id
      ?? (this.#s.localDescriptor ? this.#s.localEnvId : undefined)
      ?? pi[0]?.descriptor.id;
    if (!found) throw new Error("No execution environment (kulo-env) is currently registered with Hub");
    return found;
  }
  protectPaths(paths: readonly string[]): void {
    const prev = this.#xp.size;
    for (const p of paths.map(canon)) this.#xp.add(p);
    if (this.#xp.size === prev) return;
    invalidateAllWorkerConnections(this.#s.workerConnections, this.#s.cleanupTasks, (e) => e.executionMode === "sandboxed", this.#s.retiredWorkerConnections);
    this.retireIdleWorkerEnvironments();
  }

  async close(): Promise<void> {
    const s = this.#s;
    if (s.closed) return;
    s.closed = true;
    s.relay.close("Env manager closed");
    for (const id of s.previews.keys()) endComputerPreview(s, id, { state: "closed" });
    s.leases.clear();
    this.setAndroidNotificationClassifier(undefined);
    this.setConnectorHandlers(undefined);
    this.#l?.notificationSensor?.close();
    const before = (w: string) => `Env manager closed before ${w}`;
    failRpcMap(s.rpc, {
      android: before("Android operation completed"), androidControl: before("Android stop was confirmed"),
      computer: before("computer-use operation completed"), hostAction: before("host action completed"),
      browser: before("browser operation completed"), externalAgent: "Env manager closed; inspect existing external runs before retrying",
      connector: () => codedErr("Env manager closed", "env_manager_closed"),
    });
    const localCleanup = Promise.allSettled([this.#l?.browser.close(), this.#l?.computer.close(), this.#l?.hostActions.suspend(), this.#l?.externalAgents.close()]);
    this.invalidateWorkerEnvironments();
    await Promise.all(s.cleanupTasks);
    s.rpc.project.fail(before("project operation completed"));
    this.#pingT = clearTimer(this.#pingT);
    s.localConnection?.close();
    s.localConnection = null;
    for (const p of s.peers.values()) teardownPeer(p, "Hub shutting down", true, [1001, "Hub shutting down"]);
    const srv = this.#srv;
    this.#srv = null;
    if (srv) await closeServer(srv).catch(() => {});
    if ((await localCleanup).some((r) => r.status === "rejected")) throw new Error("Some owned browser or desktop sessions could not close");
  }
  #notify() { this.#o.onChange?.(this.listEnvs()); }
  #emitStreamDelta(delta: P.ExternalAgentStreamDelta) {
    if (this.#s.closed) return;
    for (const listener of [...this.#streamDeltas]) tryCall(() => listener(delta));
  }
}
