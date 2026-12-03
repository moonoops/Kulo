import fs from "node:fs";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import http from "node:http";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { URL, fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CLUSTER_AUTH_HEADER,
  ClusterNonceGuard,
  DeviceRoleTransitions,
  PublicIngressManager,
  localListenerOrigin,
  parseClusterAuthHeader,
  saveClusterMembership,
  type ClusterNodeKeyMaterial,
  type LocalInstanceOwner,
} from "@kulo/env";
import {
  KULO_VERSION,
  type ClusterClientSummary,
  type ClusterNodeStatus,
  type ClusterTopology,
  type DeviceChatInvitation,
  type DevicePeerConfig,
  type ClientPresenceState,
  type ClientToHubMessage,
  type HubToClientMessage,
  type NativeAppPermissionKind,
} from "@kulo/protocol";
import type { ConnectionVaultKeyStore } from "./connection-vault.js";
import { ClusterSyncHttpError, ClusterSyncService, ensureLocalClusterKeys } from "./cluster-sync.js";
import { buildDemotedPeerConfig, syncTlsIdentityToVault } from "./cluster-tls-identity.js";
import {
  ClusterFenceMonitor,
  archiveDivergedHubForConflict,
  resolveClusterPaths,
  type ClusterPaths,
} from "./cluster-lifecycle.js";
import { openNativePermissionSettings } from "./connection-native-apps.js";
import { IdentityFilesError } from "./identity-files.js";
import { PersonalityError } from "./personality.js";
import { UsageCapsError } from "./usage-caps.js";
import { MEMORY_LLM_BRIDGE_PATH, MemoryLlmBridgeError } from "./memory-llm-bridge.js";
import { MemoryServiceError } from "./memory-service.js";
import { ExtensionError } from "./extensions.js";
import { ExtensionPackageError } from "./extension-packages.js";
import { VoiceError } from "./voice-service.js";
import { VoiceCallsError } from "./voice-calls.js";
import { SearchError } from "./search.js";
import { ConversationQueryError } from "./conversation-query.js";
import { SkillError } from "./skills.js";
import { CapabilityError } from "./capabilities.js";
import { AgentConfigurationError } from "./agent-configuration.js";
import type { KuloHub } from "./hub.js";
import { topicActivity } from "./topic-activity.js";
import { assertClientCommandAvailable, clientCommandAck, clientCommandError, clientCommandReference, dispatchClientCommand, isSharedClientCommand, type ClientCommandReceipt } from "./http/client-commands.js";
import { SettingsUpdateError } from "./settings.js";
import { createMediaHttpHandler } from "./media-http.js";
import { snapshotChatUploadScope } from "./chat-attachment-deliveries.js";
import { createPushWiring } from "./push-wiring.js";
import { createAssistantStream } from "./http/assistant-stream.js";
import { createClientBroadcast } from "./http/client-broadcast.js";
import { ClientEventStream } from "./http/client-event-stream.js";
import { createClientSnapshotPublisher } from "./http/client-snapshot.js";
import type { HubHttpRouteContext } from "./http/context.js";
import { hasProxyForwardingHeaders, isDirectLocalHttpRequest, isSameOriginHttpRequest, resolveHttpRequestOrigin, resolveHubRequestAuthority } from "./http/authority.js";
import { handleCapabilitiesRoutes } from "./http/capabilities-routes.js";
import { handleConnectionEntryRoutes } from "./http/connection-entry-routes.js";
import { createPeerRouteUpdates, handleDevicesAndClusterRoutes, handleMobileEntryRoutes } from "./http/devices-cluster-routes.js";
import { handlePublicAccessRoutes } from "./http/public-access-routes.js";
import { handleMcpAppRoutes } from "./http/mcp-app-routes.js";
import { handleMigrationRoutes } from "./http/migration-routes.js";
import { handleBatchWorkflowRoutes } from "./http/batch-workflow-routes.js";
import { handleProjectsRoutes } from "./http/projects-routes.js";
import { handleSettingsProvidersRoutes } from "./http/settings-providers-routes.js";
import { handleSideQuestionRoutes } from "./http/side-question-routes.js";
import { handleSystemPermissionsRoutes, handleUiCardRoutes } from "./http/system-ui-routes.js";
import { handleTicketResumeRoutes } from "./http/ticket-resume-routes.js";
import { handleVoiceAssistantConnectionsRoutes } from "./http/voice-assistant-connections-routes.js";
import { handleWorkspaceRoutes } from "./http/workspace-routes.js";
import { handleWatchClientRoutes } from "./http/watch-client-routes.js";
import { SideQuestionError } from "./side-questions.js";
import { MigrationError } from "./tools-migration.js";
import { BatchWorkflowError } from "./batch-workflow-service.js";
import { McpAppError } from "./mcp-app-bridge.js";
import { startMcpAppSandboxProxyServer, type McpAppSandboxProxyServer } from "./mcp-app-sandbox-proxy.js";
import { UiCardError } from "./ui-cards.js";
import { DeviceConnectionError, DeviceInterconnectionManager } from "./devices.js";
import { isTicketUnfinished } from "./state.js";
import { createDeviceSshRuntime } from "./http/device-ssh-routes.js";
import { ProjectError } from "./projects.js";
import { TaskDeliverableError } from "./task-deliverables.js";
import { MobileConnector, type MobileConnectorOptions } from "./mobile-connector.js";
import { PublicEndpointsService } from "./public-endpoints.js";
import { clusterEndpointCandidates } from "./public-endpoint-candidates.js";
import { RelayHubBridge } from "./relay-bridge.js";
import { attachComputerPreviewSocket } from "./computer-preview-socket.js";

export interface KuloHubServer {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly localUrl: string;
  readonly envWsUrl: string;
  readonly clientWsUrl: string;
  readonly mcpAppSandboxOrigin?: string;
  readonly mcpAppSandboxUrl?: string;
  /** Actively check cluster fence and peers (for example after OS wake from sleep). */
  probeConnection(): void;
  reloadPushFromDisk(): Promise<void>;
  reloadApnsFromDisk(): Promise<void>;
  close(): Promise<void>;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

function resolveDefaultWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../web/dist");
}

async function conversationQueryContext<T>(req: http.IncomingMessage, res: http.ServerResponse, run: (context: Context) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once("aborted", abort); res.once("close", abort);
  try { return await run(withAbortSignal(controller.signal, BACKGROUND_CONTEXT)); }
  finally { req.off("aborted", abort); res.off("close", abort); }
}

async function readRawBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw Object.assign(new Error("Request payload exceeds size limit"), { status: 413 });
    }
    chunks.push(buf);
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 256 * 1024): Promise<unknown> {
  const buf = await readRawBody(req, maxBytes);
  if (buf.byteLength === 0) return {};
  return JSON.parse(buf.toString("utf8"));
}

async function readJsonObject(req: http.IncomingMessage, maxBytes?: number): Promise<Record<string, unknown>> {
  let value: unknown;
  try { value = await readJsonBody(req, maxBytes); }
  catch (error) {
    if (error instanceof SyntaxError) throw new ProjectError(400, "invalid_request", "请求 JSON 格式无效。");
    throw error;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProjectError(400, "invalid_request", "请求参数必须是对象。");
  }
  return value as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded || res.destroyed) { if (!res.writableEnded && !res.destroyed) res.end(); return; }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

function webUiContentSecurityPolicy(html: string, mcpAppSandboxOrigin?: string): string {
  const inlineHashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !/\bsrc\s*=/.test(match[1]!) && match[2]!.trim())
    .map((match) => `'sha256-${createHash("sha256").update(match[2]!).digest("base64")}'`);
  const frameSrc = mcpAppSandboxOrigin ? `frame-src 'self' about: ${mcpAppSandboxOrigin}` : "frame-src 'self' about:";
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${inlineHashes.length ? ` ${inlineHashes.join(" ")}` : ""}`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' data: blob: https: http:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
    frameSrc,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

function streamStaticFile(filePath: string, res: http.ServerResponse, headers: http.OutgoingHttpHeaders): void {
  const stream = fs.createReadStream(filePath);
  res.on("close", () => stream.destroy());
  stream.once("open", () => {
    if (!res.headersSent) res.writeHead(200, headers);
    stream.pipe(res);
  });
  stream.once("error", () => {
    if (!res.headersSent) {
      res.writeHead(500, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end("Internal Server Error");
    } else {
      res.destroy();
    }
  });
}

export interface KuloHubServerOptions {
  runtimeOwner?: LocalInstanceOwner;
  host?: string;
  port?: number;
  webDistDir?: string;
  mobileConnector?: MobileConnectorOptions;
  publicIngress?: PublicIngressManager;
  getSshConnectionHost?: (connectionId: string) => string | undefined;
  peerConfigPath?: string;
  peerRootDir?: string;
  onJoinPeer?: (config: DevicePeerConfig) => Promise<void> | void;
  roleTransitions?: DeviceRoleTransitions;
  openNativePermissionSettings?: (kind: NativeAppPermissionKind) => Promise<void>;
  clusterPaths?: ClusterPaths;
  clusterKeyStore?: ConnectionVaultKeyStore;
  clusterSyncDebounceMs?: number;
  clusterSyncMaxDelayMs?: number;
  clusterFenceIntervalMs?: number;
  enableMcpAppSandboxProxy?: boolean;
  mcpAppSandboxAllowedHostOrigins?: readonly string[];
}

export async function startKuloHubServer(
  hub: KuloHub,
  options: KuloHubServerOptions = {},
): Promise<KuloHubServer> {
  const roleTransitions = options.roleTransitions ?? new DeviceRoleTransitions({
    startPeer: options.onJoinPeer, configPath: options.peerConfigPath, rootDir: options.peerRootDir,
  });
  let host = options.host ?? hub.config.host;
  const requestedPort = options.port ?? hub.config.port;
  const authToken = hub.config.authToken;
  if (!authToken || /[^\x21-\x7e]/.test(authToken) || authToken.length > 8192) {
    throw new Error("启动 Hub 前必须配置有效的管理密钥 KULO_AUTH_TOKEN。");
  }
  if (Object.values(hub.config.envTokens ?? {}).some((token) => token === authToken)) {
    throw new Error("Env 节点密钥不能与 Hub 管理密钥相同。");
  }
  const webDistDir = options.webDistDir ?? resolveDefaultWebDistDir();
  const devices = new DeviceInterconnectionManager(hub.config.stateDir, hub.envManager, Object.keys(hub.config.envTokens).length > 0);
  const clusterPaths = options.clusterPaths ?? resolveClusterPaths(path.dirname(hub.config.stateDir), {
    hubStateDir: hub.config.stateDir,
    peerConfigPath: options.peerConfigPath,
  });
  if (devices.legacyLocalNodeId) {
    hub.uploads.setLegacyLocalPrincipal(devices.legacyLocalNodeId);
  }
  hub.setClusterHostContext({
    localNodeId: devices.localNodeId,
    legacyLocalNodeId: devices.legacyLocalNodeId,
  });
  hub.setAndroidHubIdentity(devices.hubId);
  if (devices.enabled && options.host === undefined) host = "0.0.0.0";
  let actualPort = requestedPort;
  let closing = false;
  let mcpAppSandboxProxy: McpAppSandboxProxyServer | undefined;
  let listenerTransition: Promise<void> = Promise.resolve();
  let clusterKeys: ClusterNodeKeyMaterial | null = null;
  const clusterNonceGuard = new ClusterNonceGuard();
  const peerRouteUpdates = createPeerRouteUpdates();

  const ensurePrimaryClusterKeys = async (): Promise<ClusterNodeKeyMaterial> => {
    if (!clusterKeys) {
      clusterKeys = await ensureLocalClusterKeys({
        dataDir: clusterPaths.dataDir,
        hubStateDir: clusterPaths.hubStateDir,
        standbyDir: clusterPaths.standbyDir,
        keyStore: options.clusterKeyStore,
      });
    }
    return clusterKeys;
  };

  const isClusterActive = (): boolean => devices.hasRemoteStandbys() || devices.localNodeId !== "local";

  const persistPrimaryClusterMembership = (origin = `http://127.0.0.1:${actualPort}`, topology?: ClusterTopology): void => {
    if (!isClusterActive() || devices.localNodeId === "local") return;
    const hubs = topology?.hubs ?? devices.buildClusterTopology(actualPort, origin).hubs;
    const selfRec = devices.getSelfDeviceRecord();
    try {
      saveClusterMembership(clusterPaths.clusterMembershipPath, {
        version: 1,
        hubId: devices.hubId,
        nodeId: devices.localNodeId,
        myRole: "primary",
        epoch: devices.clusterEpoch,
        primaryNodeId: devices.primaryNodeId,
        preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
        ...(selfRec?.syncToken
          ? { selfTokens: { envToken: selfRec.envToken, clientToken: selfRec.clientToken, syncToken: selfRec.syncToken } }
          : {}),
        hubs,
        updatedAt: Date.now(),
      });
    } catch (error) {
      console.error("[Cluster] persist cluster-membership failed:", error instanceof Error ? error.message : String(error));
    }
  };

  const clusterSync = new ClusterSyncService({
    stateDir: hub.config.stateDir,
    getHubId: () => devices.hubId,
    getPrimaryNodeId: () => devices.primaryNodeId,
    getClusterEpoch: () => devices.clusterEpoch,
    hasRemoteStandbys: () => devices.hasRemoteStandbys(),
    getEffectiveIdentityDir: () => hub.getEffectiveIdentityDir(),
    backupSqliteDb: (name, destPath) => hub.backupSyncSqlite(name, destPath),
    getBuiltinMemoryMeta: () => hub.memoryRuntime.builtinMemory.getClusterMeta(),
    getHealthMeta: () => hub.appleHealth.getClusterMeta(),
    readVaultEntries: async () => (await hub.connectionManager.localVault?.entries()) ?? [],
    getSenderKeys: () => {
      if (!clusterKeys) throw new ClusterSyncHttpError(503, "cluster_keys_unavailable", "主机同步密钥尚未就绪。");
      return clusterKeys;
    },
    resolveStandbyPublicKey: (nodeId) => devices.getStandbyRecord(nodeId)?.standbyPublicKey,
    notifySyncAvailable: (generation, vaultRevision) => {
      for (const standby of devices.listRemoteStandbys()) {
        hub.envManager.notifySyncAvailable(standby.id, {
          epoch: devices.clusterEpoch,
          generation,
          dbRevision: generation,
          ledgerRevision: generation,
          vaultRevision,
          filesRevision: generation,
          uploadsRevision: generation,
        });
      }
    },
    ...(options.clusterSyncDebounceMs !== undefined ? { debounceMs: options.clusterSyncDebounceMs } : {}),
    ...(options.clusterSyncMaxDelayMs !== undefined ? { maxDelayMs: options.clusterSyncMaxDelayMs } : {}),
  });

  hub.setOnClusterDirty((kind, opts) => clusterSync.markDirty(kind, opts), () => devices.hasRemoteStandbys());
  devices.setOnWrite(() => clusterSync.markDirty("files"));
  hub.setClusterCloseHook(() => clusterSync.close());

  const broadcastClusterTopology = () => {
    const topology = devices.buildClusterTopology(actualPort, `http://127.0.0.1:${actualPort}`);
    const primary = topology.hubs.find(node => node.nodeId === topology.primaryNodeId);
    if (primary) primary.endpoints = peerHubRoutes().hubEndpoints;
    persistPrimaryClusterMembership(undefined, topology);
    hub.envManager.broadcastClusterTopology(topology);
  };
  hub.envManager.setClusterHandlers({
    getRegistrationPayload: (envId) => {
      const paired = devices.isActivePairedPrincipal(envId);
      const clustered = isClusterActive();
      if (!paired && !clustered) return;
      const standbyRec = devices.getStandbyRecord(envId);
      return {
        ...(clustered && { cluster: devices.buildClusterTopology(actualPort, `http://127.0.0.1:${actualPort}`) }),
        ...(paired && { hubId: devices.hubId, ...peerHubRoutes() }),
        ...(standbyRec?.syncToken ? { standby: { enabled: true, syncToken: standbyRec.syncToken } } : {}),
      };
    },
    onSyncStatus: (envId, status) => {
      devices.updateStandbySyncStatus(envId, status); if (devices.hasRemoteStandbys() && devices.listRemoteStandbys().every((s) => { const st = devices.getStandbySyncStatus(s.id); return st?.state === "synced" && st.syncedGeneration !== undefined && clusterSync.getClearEpochForGeneration(st.syncedGeneration) >= hub.memoryRuntime.builtinMemory.getClusterMeta().clearTargetEpoch; })) hub.memoryRuntime.builtinMemory.setReplicaClearConfirmed(true);
    },
    onPeerRegistered: (envId, descriptor) => {
      devices.observeRegisteredEnv(descriptor);
      void publicEndpoints.onPeerRegistered(envId).catch(reportPublicAccessError);
      if (!isClusterActive()) return;
      broadcastClusterTopology();
      if (devices.getStandbyRecord(envId)) {
        void ensurePrimaryClusterKeys()
          .then(() => clusterSync.triggerBaseline())
          .catch((error) => console.error("[ClusterSync] standby connect baseline failed:", error instanceof Error ? error.message : String(error)));
      }
    },
    onRelayStatus: (id, report) => publicEndpoints.onRelayStatus(id, report),
  });

  const buildClusterClientSummary = (): ClusterClientSummary | undefined => {
    if (!isClusterActive()) return undefined;
    return {
      hubId: devices.hubId,
      epoch: devices.clusterEpoch,
      primaryNodeId: devices.primaryNodeId,
      preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
      isPreferredPrimary: devices.primaryNodeId === devices.preferredPrimaryNodeId,
      standbyCount: devices.listRemoteStandbys().length,
    };
  };

  const fenceMonitor = new ClusterFenceMonitor({
    getHubId: () => devices.hubId,
    getLocalNodeId: () => devices.localNodeId,
    getLocalEpoch: () => devices.clusterEpoch,
    getLocalPrimaryNodeId: () => devices.primaryNodeId,
    getPreferredPrimaryNodeId: () => devices.preferredPrimaryNodeId,
    getSelfClientToken: () => devices.getSelfDeviceRecord()?.clientToken,
    getRemoteClusterHubs: () => isClusterActive() ? devices.buildClusterTopology(actualPort, `http://127.0.0.1:${actualPort}`).hubs : [],
    onHigherAuthorityDetected: async ({ activePrimaryUrl, status }) => {
      if (closing || !roleTransitions.canJoin) return;
      const selfRec = devices.getSelfDeviceRecord();
      if (!selfRec?.syncToken) return;
      const primaryNodeId = status.primaryNodeId ?? status.nodeId;
      const preferredPrimaryNodeId = status.preferredPrimaryNodeId ?? devices.preferredPrimaryNodeId;
      hub.beginHandoverBarrier(null);
      syncTlsIdentityToVault(clusterPaths.hubStateDir, clusterPaths.dataDir, devices.hubId);
      archiveDivergedHubForConflict(clusterPaths, {
        remoteEpoch: status.epoch,
        remotePrimaryNodeId: primaryNodeId,
        remotePrimaryName: status.name,
      });
      const topology = devices.buildClusterTopology(actualPort, `http://127.0.0.1:${actualPort}`);
      const nextHubs = topology.hubs.map((h) => ({
        ...h,
        role: (h.nodeId === primaryNodeId ? "primary" : "standby") as "primary" | "standby",
        priority: h.nodeId === primaryNodeId ? 0 : Math.max(1, h.priority),
      }));
      const nextTopology = {
        ...topology,
        epoch: status.epoch,
        primaryNodeId,
        preferredPrimaryNodeId,
        updatedAt: Date.now(),
        hubs: nextHubs,
      };
      const selfTokens = { envToken: selfRec.envToken, clientToken: selfRec.clientToken, syncToken: selfRec.syncToken };
      const peerConfig = buildDemotedPeerConfig({
        deviceId: devices.localNodeId,
        name: selfRec.name,
        hubUrl: activePrimaryUrl,
        selfTokens,
        rootDir: selfRec.rootDir || options.peerRootDir || hub.config.localEnvRoot || hub.config.stateDir,
        cluster: nextTopology,
        publicAccess: devices.getNodePublicAccess(devices.localNodeId),
        standbyPublicKey: selfRec.standbyPublicKey,
        identityPublicKey: selfRec.identityPublicKey,
      });
      const change = roleTransitions.demoteToPeer(peerConfig);
      fenceMonitor.stop();
      try {
        saveClusterMembership(clusterPaths.clusterMembershipPath, {
          version: 1, hubId: devices.hubId, nodeId: devices.localNodeId, myRole: "standby", epoch: status.epoch,
          primaryNodeId, preferredPrimaryNodeId,
          selfTokens, hubs: nextHubs, updatedAt: Date.now(),
        });
        await clusterSync.close();
      } finally {
        void change.start();
      }
    },
    ...(options.clusterFenceIntervalMs !== undefined ? { intervalMs: options.clusterFenceIntervalMs } : {}),
  });
  const deviceClients = new Map<WebSocket, string>();
  const deviceManageClients = new WeakSet<WebSocket>();
  const sshDeviceRuntime = createDeviceSshRuntime({
    connections: hub.connectionManager, devices, hubPort: () => actualPort,
    ensureEnabled: async () => { await applyInterconnectionEnabled(true, false, false); },
    onJobUpdate: (job) => { const encoded = JSON.stringify({ type: "hub.device_ssh_job", job }); for (const ws of deviceClients.keys()) if (ws.readyState === ws.OPEN && deviceManageClients.has(ws)) ws.send(encoded); },
  });
  const sshDevices = sshDeviceRuntime.connector;
  hub.envManager.protectPaths([webDistDir]);

  const clientTopics = new Map<WebSocket, string>();
  const incrementalTicketClients = new WeakSet<WebSocket>();
  const settingsClients = new Map<WebSocket, string>();
  const clientWss = new WebSocketServer({ noServer: true });
  const envWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const mobileProbeWss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  const voiceWss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const voiceClients = new Map<WebSocket, { id: string; principal: string }>();
  const previewWss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const previewClients = new Map<WebSocket, { principal: string; dispose: () => void }>();
  let mobileHttpServer: http.Server | undefined;
  let mobileHttpStarting: Promise<string> | undefined;
  let mobileConnectorRestoreTimer: ReturnType<typeof setTimeout> | undefined;
  let mobileConnectorRestoreAttempt = 0;
  const nonRetryableMobileConnectorCodes = new Set([
    "connector_closed",
    "connector_not_built",
    "connector_listener_state_invalid",
    "connector_listener_changed",
  ]);
  const cancelMobileConnectorRestore = () => {
    clearTimeout(mobileConnectorRestoreTimer);
    mobileConnectorRestoreTimer = undefined;
    mobileConnectorRestoreAttempt = 0;
  };
  const scheduleMobileConnectorRestore = (delayMs?: number) => {
    if (!shouldRunMobileConnector() || mobileConnectorRestoreTimer) return;
    const waitMs = delayMs ?? Math.min(30_000, 2_000 * 2 ** Math.min(mobileConnectorRestoreAttempt, 4));
    mobileConnectorRestoreAttempt++;
    mobileConnectorRestoreTimer = setTimeout(() => {
      mobileConnectorRestoreTimer = undefined;
      restoreMobileConnector();
    }, waitMs);
    mobileConnectorRestoreTimer.unref?.();
  };
  const mobileConnector = new MobileConnector({ stateDir: hub.config.stateDir, hubId: devices.hubId,
    upstream: () => {
      if (closing) return Promise.reject(new DeviceConnectionError("Hub 正在关闭。", 503));
      if (mobileHttpStarting) return mobileHttpStarting;
      mobileHttpStarting = new Promise<string>((resolve, reject) => {
        mobileHttpServer = http.createServer(handleHttp);
        mobileHttpServer.on("upgrade", handleUpgrade);
        mobileHttpServer.once("error", (error) => { mobileHttpStarting = undefined; reject(error); });
        mobileHttpServer.listen(0, "127.0.0.1", () => {
          const address = mobileHttpServer!.address();
          if (!address || typeof address === "string") return reject(new Error("Mobile upstream unavailable"));
          resolve(`http://127.0.0.1:${address.port}`);
        });
      });
      return mobileHttpStarting;
    }, options: options.mobileConnector, onUnexpectedExit: () => scheduleMobileConnectorRestore(1_000),
    onEndpointsChanged: (status) => {
      if (closing || !devices.enabled) return;
      devices.recordLocalMobileSpkiSHA256(status.spkiSHA256, status.candidates);
      peerRouteUpdates.notify();
      if (isClusterActive()) broadcastClusterTopology();
      void Promise.all([publicEndpoints.syncLocalPublicIngress(status), publicEndpoints.syncAllRelays(status)]).catch(reportPublicAccessError);
    } });
  const publicIngress = options.publicIngress ?? new PublicIngressManager({ stateDir: hub.config.stateDir });
  const relayBridge = new RelayHubBridge({
    devices, getLocalConnectorPort: () => mobileConnector.activeListenPort,
    isRelayAllowed: (id) => {
      const config = devices.getNodePublicAccess(id);
      return !!config?.enabled && config.allowRelay !== false;
    },
  });
  const rawDeviceView = (origin = `http://127.0.0.1:${actualPort}`, id = devices.localNodeId) => devices.view(actualPort, origin, id);
  const publicEndpoints = new PublicEndpointsService({
    devices, env: hub.envManager, connector: mobileConnector, ingress: publicIngress, getDeviceView: rawDeviceView,
    getClusterTopology: () => isClusterActive() ? devices.buildClusterTopology(actualPort, `http://127.0.0.1:${actualPort}`) : undefined,
    getSshConnectionHost: options.getSshConnectionHost ?? ((id) => {
      const credential = hub.connectionManager.getConnectionRecord(id);
      return credential?.kind === "ssh" && credential.status === "verified" ? credential.host : undefined;
    }),
  });
  const reportPublicAccessError = (error: unknown) => console.error("[PublicAccess]", hub.connectionManager.redact(String(error)));
  const revokeRelay = (id: string) => {
    if (devices.isLocalPrincipal(id)) return;
    publicEndpoints.disableRelayNode(id);
    relayBridge.disconnectDevice(id);
  };
  let isCloudP2pEnabled = () => false;
  const shouldRunMobileConnector = () => !closing && devices.enabled &&
    (devices.hasMobileClients() || devices.hasPairedComputers() || devices.hasPublicOrRelayAccessConfigured() || relayBridge.hasConnectedRelays() || isCloudP2pEnabled());
  function peerHubRoutes(): Pick<DevicePeerConfig, "hubSpkiSHA256" | "hubEndpoints"> {
    const transport = mobileConnector.activeStatus ?? (shouldRunMobileConnector() ? devices.savedMobileConnectorTransport : undefined);
    if (!transport) return { hubSpkiSHA256: devices.localMobileSpkiSHA256, hubEndpoints: [] };
    const { spkiSHA256, candidates } = publicEndpoints.buildMobileMetadata(transport);
    return { hubSpkiSHA256: spkiSHA256, hubEndpoints: clusterEndpointCandidates(candidates) };
  }
  const restoreMobileConnector = () => {
    if (!shouldRunMobileConnector()) return;
    clearTimeout(mobileConnectorRestoreTimer);
    mobileConnectorRestoreTimer = undefined;
    return mobileConnector.ensure().then(() => {
      mobileConnectorRestoreAttempt = 0;
    }).catch((error: unknown) => {
      if (!shouldRunMobileConnector()) return;
      const code = error instanceof DeviceConnectionError ? error.code : undefined;
      console.error("恢复手机安全连接失败:", error instanceof Error ? error.message : String(error));
      if (!code || !nonRetryableMobileConnectorCodes.has(code)) {
        scheduleMobileConnectorRestore();
      }
    });
  };
  const isMobileConnector = (req: http.IncomingMessage): boolean => {
    const address = req.socket.remoteAddress;
    const supplied = req.headers["x-kulo-connector"] ?? req.headers["x-moco-connector"];
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "") || typeof supplied !== "string") return false;
    const actual = Buffer.from(supplied), expected = Buffer.from(mobileConnector.token);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const requireMobileConnector = (req: http.IncomingMessage) => {
    if (!isMobileConnector(req)) throw new DeviceConnectionError("请通过手机安全连接入口访问。", 403, "mobile_tls_required");
    if (!devices.enabled) throw new DeviceConnectionError("设备互联已关闭。", 403, "device_interconnection_disabled");
  };
  mobileProbeWss.on("connection", (ws) => {
    const timeout = setTimeout(() => ws.close(1000, "Probe timeout"), 10_000);
    ws.once("message", (data, binary) => {
      const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
      if (binary || bytes.byteLength > 1024) { ws.close(1003, "Invalid probe"); return; }
      ws.send(bytes.toString());
    });
    ws.once("close", () => clearTimeout(timeout));
  });

  const requestOrigin = (req: http.IncomingMessage) => resolveHttpRequestOrigin(req, isMobileConnector(req), `localhost:${actualPort}`);
  const transportRoute = (req: http.IncomingMessage) => {
    if (!isMobileConnector(req)) return;
    if (req.headers["x-kulo-connector-route"] === "p2p") return "p2p";
    const origin = requestOrigin(req);
    return mobileConnector.routeForOrigin(origin) ?? publicEndpoints.routeForOrigin(origin);
  };
  const requestAuthority = (req: http.IncomingMessage, parsedUrl: URL) => {
    const viaMobileConnector = isMobileConnector(req);
    const authority = resolveHubRequestAuthority({ req, parsedUrl, hubAdminToken: authToken, devices, requestOrigin, isMobileConnector: viaMobileConnector });
    if (authority.principalId && authority.isSameOrigin && !hasProxyForwardingHeaders(req, viaMobileConnector)) {
      if (viaMobileConnector && typeof req.headers["x-kulo-external-host"] === "string" &&
          req.headers["x-kulo-connector-route"] !== "p2p" && req.headers["x-kulo-external-host"].toLowerCase().split(":")[0] !== "p2p.kulo.internal") {
        publicEndpoints.noteExternalAuthenticatedTraffic(req.headers["x-kulo-external-host"]);
      }
      if (authority.isMobilePrincipal && (authority.isTrustedMobilePeer || authority.isDirectLoopback) &&
          authority.authSource === "bearer" && !parsedUrl.searchParams.has("token") &&
          parsedUrl.pathname.startsWith("/api/") && !req.headers.upgrade &&
          parsedUrl.pathname !== "/api/client/events" && parsedUrl.pathname !== "/api/mobile/presence") {
        devices.mobilePresence.recordActivity(authority.principalId, transportRoute(req));
      }
    }
    return authority;
  };
  const authenticatedDevice = (req: http.IncomingMessage, parsedUrl: URL) => requestAuthority(req, parsedUrl).principalId;

  const mediaHttp = createMediaHttpHandler({
    uploads: hub.uploads, thumbnailsDir: path.join(hub.config.stateDir, "cache", "thumbnails"),
    authenticate: authenticatedDevice,
    isMobileConnector,
    isPrincipalActive: (principal) => devices.isLocalPrincipal(principal) || devices.isActivePairedPrincipal(principal),
    resolveScopeChecker: () => snapshotChatUploadScope(hub.harness, BACKGROUND_CONTEXT),
  });

  const currentDevice = (req: http.IncomingMessage, url: URL): string => authenticatedDevice(req, url) ?? devices.localNodeId;
  const isDirectLocalRequest = isDirectLocalHttpRequest;
  const hasLocalDeviceControl = (req: http.IncomingMessage, url: URL) => requestAuthority(req, url).isHubLocalDisplay;
  const hasOwnerHubControl = (req: http.IncomingMessage, url: URL) => requestAuthority(req, url).hasOwnerHubControl;
  const publicDeviceView = (id: string, manage: boolean, origin?: string) => {
    const view = rawDeviceView(origin, id);
    const cards = view.devices.map((device) => {
      const status = publicEndpoints.getNodeStatus(device.id, view);
      if (!manage) {
        delete status.detectedPublicIps;
        if (status.state === "disabled") delete status.effectiveOrigin;
      }
      return { ...device, publicAccessStatus: status };
    });
    return { ...view, devices: cards, ...(manage && { discoverableRelays: publicEndpoints.discoverableRelays(view) }) };
  };
  const deviceView = (req: http.IncomingMessage, url: URL) => {
    const auth = requestAuthority(req, url);
    const id = auth.principalId ?? devices.localNodeId;
    const currentDeviceKnown = !devices.isLocalPrincipal(id) || isDirectLocalRequest(req);
    const canSwitchRole = roleTransitions.canJoin && devices.isLocalPrincipal(id) && currentDeviceKnown;
    return {
      ...publicDeviceView(id, auth.canManagePublicAccess, requestOrigin(req)),
      currentDeviceKnown,
      canSwitchRole,
      canManageHub: auth.canManageDevices,
      canManageStandby: auth.canManageStandby,
      canManagePublicAccess: auth.canManagePublicAccess,
    };
  };
  const guardRemoteTasks = async (ids: string[] | undefined, force: boolean) => {
    const board = await hub.getBoardSnapshot();
    const running = board.tickets.filter((t) => !devices.isLocalPrincipal(t.envId) && (!ids || ids.includes(t.envId)) && ["running", "queued", "blocked", "pausing", "waiting"].includes(t.status));
    if (running.length && !force) throw new DeviceConnectionError("这些设备上仍有任务，继续操作将中断任务。", 409, "remote_tasks_running");
    for (const task of running) await hub.stopTicket(task.id, "设备互联已关闭或设备已移除");
  };
  const scheduleListenerTransition = (desiredHost: string) => {
    if (desiredHost === host) return;
    listenerTransition = listenerTransition.then(async () => {
      if (closing || desiredHost === host) return;
      for (const client of clientWss.clients) client.terminate();
      clientEvents.disconnect();
      for (const client of envWss.clients) client.terminate();
      for (const [ws, client] of previewClients) { client.dispose(); ws.terminate(); }
      previewClients.clear();
      for (const client of voiceWss.clients) client.terminate();
      for (const client of mobileProbeWss.clients) client.terminate();
      for (const { id } of rawDeviceView().devices) relayBridge.disconnectDevice(id);
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      const previousHost = host;
      try {
        await listenOn(desiredHost, actualPort);
        host = desiredHost;
      } catch (error) {
        devices.setEnabled(false);
        peerRouteUpdates.notify();
        cancelMobileConnectorRestore();
        await publicEndpoints.syncLocalPublicIngress();
        await mobileConnector.stop();
        await listenOn(previousHost, actualPort);
        console.error("设备互联监听地址切换失败:", error instanceof Error ? error.message : String(error));
      }
    });
  };
  const applyInterconnectionEnabled = async (enabled: boolean, force: boolean, deferListener = false): Promise<{ changedListener: boolean }> => {
    if (enabled === devices.enabled) return { changedListener: false };
    if (!enabled) {
      await guardRemoteTasks(undefined, force);
      for (const { id } of rawDeviceView().devices) revokeRelay(id);
    }
    devices.setEnabled(enabled);
    if (!enabled) {
      peerRouteUpdates.notify();
      clientEvents.revoke(id => !devices.isLocalPrincipal(id));
      cancelMobileConnectorRestore();
      await publicEndpoints.syncLocalPublicIngress();
      mediaHttp.revoke();
      sshDevices.cancelPending();
      await Promise.all([...voiceClients.values()].filter((call) => !devices.isLocalPrincipal(call.principal)).map((call) => hub.voiceCalls.end(call.id, call.principal)));
      for (const [client, deviceId] of deviceClients) if (!devices.isLocalPrincipal(deviceId)) client.close(4003, "Device interconnection disabled");
      for (const client of mobileProbeWss.clients) client.close(4003, "Device interconnection disabled");
      await mobileConnector.stop();
    } else {
      void sshDevices.restore(devices.sshRecords).catch((error: unknown) => {
        console.error("恢复 SSH 设备失败:", error instanceof Error ? error.message : String(error));
      });
      restoreMobileConnector();
    }
    const desiredHost = options.host ?? (enabled ? "0.0.0.0" : hub.config.host);
    const changedListener = desiredHost !== host;
    if (changedListener && !deferListener) {
      setTimeout(() => scheduleListenerTransition(desiredHost), 20);
    }
    return { changedListener };
  };
  const setInterconnectionFromHttp = async (res: http.ServerResponse, enabled: boolean, force = false) => {
    const { changedListener } = await applyInterconnectionEnabled(enabled, force, true);
    if (!changedListener) return;
    const rebind = () => {
      res.off("finish", rebind);
      res.off("close", rebind);
      setTimeout(() => scheduleListenerTransition(options.host ?? (devices.enabled ? "0.0.0.0" : hub.config.host)), 10);
    };
    if (res.destroyed) { rebind(); return; }
    // Deliver the response before replacing the listener on this port.
    res.shouldKeepAlive = false;
    res.setHeader("Connection", "close");
    res.once("finish", rebind);
    res.once("close", rebind);
  };
  const performRemoveDevice = async (id: string, force: boolean): Promise<void> => {
    await guardRemoteTasks([id], force);
    revokeRelay(id);
    const wasStandby = Boolean(devices.getStandbyRecord(id));
    if (wasStandby) {
      hub.envManager.sendStandbyWipe(id, "device_removed");
    }
    const unlinkedWatches = new Set(rawDeviceView().devices.filter(device => device.companionDeviceId === id).map(device => device.id));
    devices.remove(id);
    peerRouteUpdates.notify(id);
    clientEvents.revoke(principal => principal === id || unlinkedWatches.has(principal));
    try { await pushWiring.onDeviceRemoved(id); }
    catch { console.warn("Push cleanup deferred after device removal."); }
    finally {
      if (isClusterActive()) broadcastClusterTopology();
      mediaHttp.revoke(id);
      sshDevices.remove(id);
      await Promise.all([...voiceClients.values()].filter((call) => call.principal === id).map((call) => hub.voiceCalls.end(call.id, call.principal)));
      for (const [client, deviceId] of deviceClients) if (deviceId === id) client.close(4001, "Device removed");
      for (const client of mobileProbeWss.clients) client.close(4001, "Device removed");
    }
  };
  const resolvePrincipalForClient = (clientId?: string): string => {
    if (!clientId) return devices.localNodeId;
    for (const [ws, registered] of settingsClients) {
      if (registered === clientId) return deviceClients.get(ws) ?? devices.localNodeId;
    }
    return devices.localNodeId;
  };
  const guardJoinTasks = async (stopConfirmedTasks: boolean) => {
    const board = await hub.getBoardSnapshot();
    const affected = board.tickets.filter(isTicketUnfinished);
    if (affected.length && !stopConfirmedTasks) {
      const titles = affected.slice(0, 3).map((ticket) => `「${hub.connectionManager.redact(ticket.title)}」`).join("、");
      const tasks = affected.length > 3 ? `${titles}等 ${affected.length} 个任务` : titles;
      throw new DeviceConnectionError(`接入后将停止${tasks}。`, 409, "local_tasks_running");
    }
    for (const ticket of affected) await hub.stopTicket(ticket.id, "本机已确认接入其他主机");
  };
  const prepareJoinPeer = async (input: DeviceChatInvitation, force: boolean, id?: string, rootDir?: string) => {
    if (!roleTransitions.canJoin) throw new DeviceConnectionError("当前运行模式不支持直接切换接入其他主机。", 409);
    const localView = devices.view(actualPort, `http://127.0.0.1:${actualPort}`);
    if (localView.hubUrls.includes(input.hubUrl) || input.hubUrl === `http://127.0.0.1:${actualPort}` || input.hubUrl === `http://localhost:${actualPort}`) {
      throw new DeviceConnectionError("这条邀请来自本机。请在要接入的另一台 Kulo 中发送。", 400, "device_self_join");
    }
    if (!force) await guardJoinTasks(false);
    return roleTransitions.join(input, () => guardJoinTasks(force), id, rootDir);
  };
  const controllerDeviceView = (clientId?: string) => {
    const principal = resolvePrincipalForClient(clientId);
    const isLocal = devices.isLocalPrincipal(principal);
    const hasControl = isLocal || devices.isActivePairedPrincipal(principal);
    const desktopControl = hasControl && !devices.isSshPrincipal(principal) && !devices.isMobilePrincipal(principal);
    return {
      ...publicDeviceView(principal, desktopControl),
      currentDeviceKnown: true,
      canSwitchRole: roleTransitions.canJoin && isLocal,
      canManageHub: hasControl,
      canManageStandby: desktopControl,
      canManagePublicAccess: desktopControl,
    };
  };
  hub.bindDeviceController({
    view: controllerDeviceView,
    setEnabled: async (enabled, force = false, clientId) => {
      await applyInterconnectionEnabled(enabled, force, false);
      return controllerDeviceView(clientId);
    },
    rename: async (deviceId, name, clientId) => {
      devices.rename(deviceId, name);
      return controllerDeviceView(clientId);
    },
    createInvitation: async ({ hubUrl, name }) => {
      if (!devices.enabled) await applyInterconnectionEnabled(true, false, false);
      const localView = devices.view(actualPort, `http://127.0.0.1:${actualPort}`, devices.localNodeId);
      const targetUrl = hubUrl?.trim() || localView.hubUrls[0];
      if (!targetUrl) throw new DeviceConnectionError("未找到其他设备可访问的本机网络地址。");
      const { invitation } = devices.createInvitation({ hubUrl: targetUrl, name });
      return { id: invitation.id, deviceId: invitation.deviceId, hubUrl: targetUrl, expiresAt: invitation.expiresAt };
    },
    inspectSshCredential: (connectionId) => sshDeviceRuntime.inspectSshCredential(connectionId),
    addSsh: (request) => sshDeviceRuntime.addSshFromController(request),
    removeDevice: async (deviceId, force = false) => {
      await performRemoveDevice(deviceId, force);
    },
    canSwitchRole: () => roleTransitions.canJoin,
    joinPeer: roleTransitions.canJoin ? prepareJoinPeer : undefined,
    roleStatus: (id) => roleTransitions.lookup(id),
    canResumeJoin: (id, hubUrl) => roleTransitions.canResumeJoin(id, hubUrl),
    resumeJoin: async (id, hubUrl, force) => {
      if (!force) await guardJoinTasks(false);
      return roleTransitions.resumeJoin(id, hubUrl, () => guardJoinTasks(force));
    },
  });

  const publishClientSnapshot = createClientSnapshotPublisher(hub, () => devices.hubId, buildClusterClientSummary,
    id => devices.isMobilePrincipal(id) ? devices.mobilePresence.readCursors(id) : undefined);
  const clientEvents = new ClientEventStream(publishClientSnapshot, hub, () => hub.connectionManager.redactionRevision);
  const { all: broadcastToAllClients, topic: broadcastTopicView, tickets: broadcastTickets } =
    createClientBroadcast(clientTopics, incrementalTicketClients, clientEvents);

  const lastTopicActivities = new Map<string, string>();
  const inspectedTickets = new Map<WebSocket, string>();
  const assistantStream = createAssistantStream();
  const pushWiring = createPushWiring({
    stateDir: hub.config.stateDir, hubId: devices.hubId, devices, connectionManager: hub.connectionManager,
    subscribe: (listener) => hub.subscribe(listener), getCurrentTicketBoard: () => hub.getCurrentTicketBoard(),
    listTopics: () => hub.listTopics(), getSettings: () => hub.getSettingsView(),
    isHandoverBarrierActive: () => hub.isHandoverBarrierActive, onPersist: info => clusterSync.markDirty(info?.vaultChanged ? "vault" : "files"),
    requireMobileConnector, getHubName: () => rawDeviceView().hubName,
    getInternalListeners: () => [actualPort, mobileHttpServer, mcpAppSandboxProxy?.port, publicIngress.listenPort,
      mobileConnector.activeListenPort ?? (shouldRunMobileConnector() ? () => mobileConnector.localListenPort : undefined)],
    broadcastPushConfigUpdated: event => broadcastToAllClients({ type: "hub.push_config_updated", ...event }),
    broadcastCloudP2pUpdated: event => broadcastToAllClients({ type: "hub.cloud_p2p_updated", ...event }),
    mobileConnector, ensureMobileConnector: restoreMobileConnector, getClusterEpoch: () => devices.clusterEpoch,
  });
  isCloudP2pEnabled = () => pushWiring.cloudP2p.enabled;

  const unsubscribeHub = hub.subscribe({
    onVoice: (snapshot) => broadcastToAllClients({ type: "hub.voice", snapshot }),
    onCapabilities: (snapshot) => broadcastToAllClients({ type: "hub.capabilities", snapshot: { ...snapshot, inputs: [] } }), onBuiltinMemory: (state) => broadcastToAllClients({ type: "hub.builtin_memory", state }),
    onUiCard: (card) => {
      const encoded = JSON.stringify({ type: "hub.ui_card", card });
      for (const [ws, topicId] of clientTopics) {
        if (ws.readyState === ws.OPEN && topicId === card.topicId) ws.send(encoded);
      }
      if (card.topicId?.startsWith("settings-")) {
        for (const ws of settingsClients.keys()) {
          if (ws.readyState === ws.OPEN) ws.send(encoded);
        }
      }
    },
    onTopicView: (topicId, messages, live, conversationId) => {
      const activity = topicActivity(messages, live);
      const signature = JSON.stringify(activity);
      if (lastTopicActivities.get(topicId) !== signature) {
        lastTopicActivities.set(topicId, signature);
        broadcastToAllClients({ type: "hub.topic_activity", topicId, activity });
      }
      const convField = conversationId === undefined ? {} : { conversationId };
      broadcastTopicView(topicId, { type: "hub.messages", topicId, ...convField, messages, historyBefore: hub.getTopicHistoryBefore(topicId) }, { type: "hub.live", topicId, ...convField, live });
    },
    onNotification: (event) => {
      broadcastToAllClients({ type: "hub.notification", event });
      if (event.kind === "assistant_alert" || event.urgency === "high" || event.urgency === "critical") assistantStream.broadcast("assistant_alert", { event });
    },
    onTopics: (topics) => {
      const existing = new Set(topics.map((topic) => topic.id));
      for (const topicId of lastTopicActivities.keys()) if (!existing.has(topicId)) lastTopicActivities.delete(topicId);
      broadcastToAllClients({ type: "hub.topics", topics });
      const proactive = topics.filter((topic) => topic.origin === "proactive" && !topic.deletedAt);
      if (proactive.length > 0) assistantStream.broadcast("proactive_topics", { topics: proactive });
    },
    onAssistantItems: (assistantRevision, items) => { broadcastToAllClients({ type: "hub.assistant_items", assistantRevision, items }); assistantStream.broadcast("assistant_items", { assistantRevision, items }); },
    onBatchWorkflows: (batches) => broadcastToAllClients({ type: "hub.batch_workflows", batches }),
    onProjects: (projects) => broadcastToAllClients({ type: "hub.projects", projects }),
    onTicketDelta: broadcastTickets,
    onTicketTelemetry: (telemetry) => {
      const encoded = JSON.stringify({
        type: "hub.ticket_telemetry",
        ticketId: telemetry.ticketId,
        runEpoch: telemetry.runEpoch,
        ...(telemetry.sessionId ? { sessionId: telemetry.sessionId } : {}),
        ...(telemetry.contextUsage ? { contextUsage: telemetry.contextUsage } : {}),
        ...(telemetry.activeSessionMode ? { activeSessionMode: telemetry.activeSessionMode } : {}),
      });
      for (const [ws, ticketId] of inspectedTickets.entries()) {
        if (ws.readyState === ws.OPEN && ticketId === telemetry.ticketId) ws.send(encoded);
      }
    },
    onEnvs: (envs) => {
      broadcastToAllClients({ type: "hub.envs", envs });
    },
    onExpression: (expression) => {
      broadcastToAllClients({ type: "hub.expression", expression });
    },
    onSettings: (settings) => {
      broadcastToAllClients({ type: "hub.settings", settings });
    },
    onSettingsAssistant: (snapshot) => {
      const encoded = JSON.stringify({ type: "hub.settings_assistant", snapshot });
      for (const ws of settingsClients.keys()) if (ws.readyState === ws.OPEN) ws.send(encoded);
    },
  });

  const closeStreams = async () => {
    closing = true;
    peerRouteUpdates.close();
    unsubscribeHub();
    pushWiring.close();
    assistantStream.close();
    clientEvents.close();
    hub.envManager.setClusterHandlers(undefined);
    relayBridge.close();
    await publicEndpoints.close();
    if (!options.publicIngress) await publicIngress.stop();
  };

  clientWss.on("connection", (ws, req) => {
    const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const initialTopic = parsedUrl.searchParams.get("topic")?.trim() || "root";
    if (parsedUrl.searchParams.get("ticketDeltas") === "1") incrementalTicketClients.add(ws);
    const initialVersion = Number(parsedUrl.searchParams.get("selectionVersion"));
    let selection = { topicId: initialTopic, version: Number.isSafeInteger(initialVersion) && initialVersion >= 0 ? initialVersion : 0 };
    let initialized = false;
    const wsAuthority = requestAuthority(req, parsedUrl);
    const principal = wsAuthority.principalId;
    if (!principal) { ws.close(1008, "Unauthorized"); return; }
    const isLocalDisplay = wsAuthority.isHubLocalDisplay;
    if (wsAuthority.canManageDevices) deviceManageClients.add(ws);
    const sourceDeviceKnown = !devices.isLocalPrincipal(principal) || isDirectLocalRequest(req);
    deviceClients.set(ws, principal);
    const initialPresence = parsedUrl.searchParams.get("presence") === "foreground" ? "foreground" : "background";
    const mobileConnection = wsAuthority.isMobilePrincipal
      ? devices.mobilePresence.openConnection(principal, initialPresence, initialTopic, transportRoute(req)) : undefined;
    const updateSocketPresence = (state: ClientPresenceState, topicId?: string, seq?: number) => {
      pushWiring.apnsRuntime.onClientPresence(ws, state, topicId, seq);
      mobileConnection?.setPresence(state, topicId, seq);
    };
    if (wsAuthority.isMobilePrincipal) {
      pushWiring.apnsRuntime.onSocketOpen(ws, principal, initialPresence);
      const recordActivity = () => { mobileConnection?.activity(); pushWiring.apnsRuntime.onSocketActivity(ws); };
      ws.on("ping", recordActivity).on("pong", recordActivity).on("message", recordActivity);
      ws.once("close", () => { mobileConnection?.close(); pushWiring.apnsRuntime.onSocketClose(ws); });
    }

    const send = (msg: HubToClientMessage) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(msg));
      }
    };

    const redactError = (message: string) => hub.connectionManager.redact(message);

    const isCurrent = (requested: typeof selection) => requested === selection && ws.readyState === ws.OPEN && !closing;
    const readAndSendSnapshot = async (): Promise<string | undefined> => {
      while (ws.readyState === ws.OPEN && !closing) {
        const requested = selection;
        let published: string | undefined;
        await publishClientSnapshot(requested.topicId, principal, requested.version, frame => {
          published = frame.activeTopicId;
          if (requested.topicId !== published) selection = { ...requested, topicId: published };
          clientTopics.set(ws, published);
          send(frame);
        }, { fallbackToRoot: true, isCurrent: () => isCurrent(requested) });
        if (published) return published;
      }
    };
    let snapshotInFlight: Promise<string | undefined> | undefined;
    const sendSnapshot = () => snapshotInFlight ??= readAndSendSnapshot().finally(() => { snapshotInFlight = undefined; });

    const selectTopic = async (msg: Extract<ClientToHubMessage, { type: "topic.select" }>) => {
      if (msg.selectionVersion !== undefined && msg.selectionVersion < selection.version) return;
      const requested = { topicId: msg.topicId, version: msg.selectionVersion ?? selection.version + 1 };
      selection = requested;
      try {
        await hub.getTopicView(requested.topicId);
        if (isCurrent(requested)) await hub.publishCurrentTopicView(requested.topicId, (view) => {
          if (!isCurrent(requested)) return;
          clientTopics.set(ws, view.topicId);
          send({ type: "hub.topic_activity", topicId: view.topicId, activity: topicActivity(view.messages, view.live) });
          send({ type: "hub.messages", topicId: view.topicId, conversationId: view.conversationId, messages: view.messages, historyBefore: view.historyBefore, selectionVersion: requested.version });
          send({ type: "hub.live", topicId: view.topicId, conversationId: view.conversationId, live: view.live, selectionVersion: requested.version });
        });
      } catch (error) {
        if (!isCurrent(requested)) return;
        selection = { ...requested, topicId: clientTopics.get(ws) ?? "root" };
        throw error;
      }
    };
    const noteTopicClient = (topicId: string) => {
      const clientId = settingsClients.get(ws);
      if (clientId) hub.settingsAssistant.noteTopicClient(topicId, clientId);
    };

    ws.on("message", async (raw) => {
      if (ws.readyState !== ws.OPEN || closing) return;
      let msg: ClientToHubMessage;
      try {
        msg = JSON.parse(raw.toString("utf8")) as ClientToHubMessage;
      } catch {
        send({
          type: "hub.error",
          code: "malformed_json",
          message: "Malformed JSON message",
        });
        return;
      }

      if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
        send({
          type: "hub.error",
          code: "invalid_message",
          message: "Invalid WebSocket message envelope",
        });
        return;
      }

      let reference = clientCommandReference(msg);
      const reqId = reference.requestId;
      const sendAck = (receipt?: ClientCommandReceipt) => {
        if (reqId || reference.commandId) send(clientCommandAck(reference, receipt));
      };

      try {
        // Other commands from older clients can arrive before their initial snapshot.
        if (msg.type !== "client.presence" && !initialized) await firstSnapshot;
        if (ws.readyState !== ws.OPEN || closing) return;
        if (!clientTopics.has(ws) && msg.type !== "state.sync" && msg.type !== "client.ping" && msg.type !== "client.presence") {
          throw new ProjectError(503, "client_snapshot_unavailable", "中枢会话尚未就绪，请稍后重试。");
        }
        reference = clientCommandReference(msg, selection.topicId);
        if (isSharedClientCommand(msg)) {
          sendAck(await dispatchClientCommand(hub, devices, {
            principalId: principal, sourceDeviceKnown, selectedTopic: selection.topicId, selectTopic,
            syncState: sendSnapshot, noteTopicClient,
            onPresence: frame => updateSocketPresence(frame.state, frame.activeTopicId, frame.seq),
          }, msg));
          return;
        }
        assertClientCommandAvailable(hub, msg.type);
        switch (msg.type) {
          case "settings.assistant.subscribe":
          case "settings.assistant.context": {
            const existingClient = settingsClients.get(ws);
            if (existingClient && existingClient !== msg.context.clientId) throw new Error("设置助手客户端标识不可更改。");
            hub.settingsAssistant.updateContext(msg.context, { isLocalDisplay, principalId: principal });
            settingsClients.set(ws, msg.context.clientId);
            if (msg.type === "settings.assistant.subscribe") send({ type: "hub.settings_assistant", snapshot: await hub.settingsAssistant.getSnapshot(), ...(reqId ? { requestId: reqId } : {}) });
            sendAck();
            break;
          }
          case "settings.assistant.send": {
            const existingClient = settingsClients.get(ws);
            if (existingClient && existingClient !== msg.context.clientId) throw new Error("设置助手客户端标识不可更改。");
            settingsClients.set(ws, msg.context.clientId);
            await hub.settingsAssistant.send(msg.content, msg.context, reqId, msg.attachments, deviceClients.get(ws) ?? devices.localNodeId, msg.expectedTopicId, { isLocalDisplay });
            sendAck();
            break;
          }
          case "settings.assistant.abort": {
            await hub.settingsAssistant.abort(msg.expectedTopicId);
            sendAck();
            break;
          }
          case "settings.assistant.new": {
            if (!settingsClients.has(ws)) throw new Error("请先连接设置助手。");
            await hub.settingsAssistant.newConversation(msg.expectedTopicId, reqId);
            sendAck();
            break;
          }
          case "settings.assistant.select": {
            if (!settingsClients.has(ws)) throw new Error("请先连接设置助手。");
            await hub.settingsAssistant.selectConversation(msg.topicId, msg.expectedTopicId, reqId);
            sendAck();
            break;
          }
          case "settings.assistant.delete": {
            if (!settingsClients.has(ws)) throw new Error("请先连接设置助手。");
            await hub.settingsAssistant.deleteConversation(msg.topicId, msg.expectedTopicId, reqId);
            sendAck();
            break;
          }
          case "settings.assistant.action": {
            if (settingsClients.get(ws) !== msg.clientId) throw new Error("请先连接设置助手。");
            await hub.settingsAssistant.decide(msg.actionId, msg.decision, msg.clientId, msg.error, msg.expectedTopicId);
            sendAck();
            break;
          }
          case "chat.retry": {
            const targetTopic = msg.topicId || selection.topicId;
            noteTopicClient(targetTopic);
            sendAck(await hub.deliverClientMessage({ ...msg, topicId: targetTopic }, deviceClients.get(ws) ?? devices.localNodeId));
            break;
          }
          case "ticket.retry":
          case "ticket.stop":
          case "schedule.stop":
          case "schedule.delete":
          case "assistant.item_action": {
            sendAck(await hub.deliverClientMessage(msg, deviceClients.get(ws) ?? devices.localNodeId));
            break;
          }
          case "ticket.inspect": {
            inspectedTickets.set(ws, msg.ticketId);
            const detail = await hub.inspectTicketDetail(msg.ticketId);
            send({ type: "hub.ticket_detail", ...detail });
            sendAck({ ticketId: msg.ticketId });
            break;
          }
          case "client.ping":
            sendAck();
            break;
          default:
            throw Object.assign(new Error("当前中枢不支持此操作，请更新并重新启动中枢。"), { code: "unsupported_action" });
        }
      } catch (err) {
        send(clientCommandError(err, redactError, reference));
      }
    });

    ws.once("close", () => {
      deviceClients.delete(ws);
      clientTopics.delete(ws);
      inspectedTickets.delete(ws);
      const clientId = settingsClients.get(ws);
      settingsClients.delete(ws);
      if (clientId && ![...settingsClients.values()].includes(clientId)) hub.settingsAssistant.forgetContext(clientId);
    });

    const firstSnapshot = sendSnapshot().catch((err: unknown) => {
      send({
        ...clientCommandError(err, redactError, { action: "state.sync" }),
        status: err instanceof Error && err.name === "SessionFailed" ? 503 : 500, retryable: true,
      });
    }).finally(() => { initialized = true; });
  });

  envWss.on("connection", (ws) => {
    hub.envManager.handleEnvWebSocket(ws);
  });

  const tryServeStaticAsset = (pathname: string, res: http.ServerResponse): boolean => {
    if (!fs.existsSync(webDistDir)) return false;
    const canonicalRoot = fs.realpathSync(webDistDir);
    const indexHtmlPath = path.join(canonicalRoot, "index.html");
    if (!fs.existsSync(indexHtmlPath)) return false;

    const relativeReq =
      pathname === "/"
        ? "index.html"
        : pathname === "/favicon.ico" && !fs.existsSync(path.join(canonicalRoot, "favicon.ico"))
          ? "favicon-32.png"
          : pathname.replace(/^\/+/, "");
    const candidate = path.resolve(canonicalRoot, relativeReq);
    const rel = path.relative(canonicalRoot, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return false;
    }

    let fileToServe = candidate;
    if (!fs.existsSync(fileToServe) || !fs.statSync(fileToServe).isFile()) {
      if (!path.extname(pathname)) {
        fileToServe = indexHtmlPath;
      } else {
        return false;
      }
    }

    const canonicalFile = fs.realpathSync(fileToServe);
    const canonicalRel = path.relative(canonicalRoot, canonicalFile);
    if (canonicalRel.startsWith("..") || path.isAbsolute(canonicalRel)) {
      return false;
    }

    const ext = path.extname(canonicalFile).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
    const cacheHeader =
      ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable";
    if (ext === ".html") {
      const html = fs.readFileSync(canonicalFile, "utf8");
      res.writeHead(200, {
        "content-type": mime,
        "cache-control": cacheHeader,
        "content-security-policy": webUiContentSecurityPolicy(html, mcpAppSandboxProxy?.origin),
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
      res.end(html);
      return true;
    }
    streamStaticFile(canonicalFile, res, {
      "content-type": mime,
      "cache-control": cacheHeader,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    return true;
  };

  const devicesClusterRouteDeps = {
    devices, sshDevices, sshJobs: sshDeviceRuntime.jobs, mobileConnector, cloudP2p: pushWiring.cloudP2p, roleTransitions, clusterSync, clusterNonceGuard, peerRouteUpdates, fenceMonitor, clusterPaths,
    peerRootDir: options.peerRootDir,
    getActualPort: () => actualPort,
    isClusterActive, ensurePrimaryClusterKeys, persistPrimaryClusterMembership,
    requireMobileConnector, publicEndpoints, deviceView, setInterconnectionFromHttp,
    prepareJoinPeer, performRemoveDevice,
  };
  const apiRouteHandlers: ReadonlyArray<(ctx: HubHttpRouteContext) => Promise<boolean>> = [
    handleSystemPermissionsRoutes,
    assistantStream.handleAssistantStreamRoute,
    pushWiring.handlePushRoutes,
    handleMigrationRoutes,
    handleMcpAppRoutes,
    handleBatchWorkflowRoutes,
    handleVoiceAssistantConnectionsRoutes,
    handleUiCardRoutes,
    handleSideQuestionRoutes,
    (ctx) => handlePublicAccessRoutes(ctx, { ...devicesClusterRouteDeps, getSandboxPort: () => mcpAppSandboxProxy?.port,
      disconnectRelay: (id) => relayBridge.disconnectDevice(id) }),
    (ctx) => handleDevicesAndClusterRoutes(ctx, devicesClusterRouteDeps),
    handleCapabilitiesRoutes,
    handleProjectsRoutes,
    handleTicketResumeRoutes,
    handleWorkspaceRoutes,
    handleSettingsProvidersRoutes,
  ];

  const handleHttp = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = parsedUrl.pathname;

    try {
      if (handleConnectionEntryRoutes(req, res, pathname, { devices, viaMobileConnector: isMobileConnector(req), streamStaticFile })) return;
      if (req.method === "GET" && pathname === "/_kulo/instance") {
        const verified = !closing && options.runtimeOwner?.proveLocalIdentity(req, res, authToken, { role: "hub" });
        res.writeHead(verified ? 200 : 403, { "cache-control": "no-store" }).end();
        return;
      }
      if (req.method === "GET" && pathname === "/api/health") {
        if (!closing) hub.localInstance.proveLocalIdentity(req, res, authToken);
        sendJson(res, 200, {
          ok: true,
          version: KULO_VERSION,
        });
        return;
      }

      if (req.method === "POST" && pathname === MEMORY_LLM_BRIDGE_PATH) {
        if (closing || !hub.memoryLlmBridge.authenticate(req)) {
          sendJson(res, 401, { error: { code: "bridge_unauthorized", message: "未授权的记忆模型桥接请求。", retryable: false } });
          return;
        }
        const abortController = new AbortController();
        const abortOnDisconnect = () => { if (!res.writableEnded) abortController.abort(); };
        res.once("close", abortOnDisconnect);
        try {
          const body = await readJsonBody(req, 4 * 1024 * 1024);
          const result = await hub.memoryLlmBridge.handleCall(body, abortController.signal);
          sendJson(res, 200, result);
        } catch (error) {
          if (error instanceof MemoryLlmBridgeError) {
            sendJson(res, error.status, { error: error.body });
          } else if (error instanceof SyntaxError) {
            sendJson(res, 400, { error: { code: "invalid_request", message: "请求 JSON 格式无效。", retryable: false } });
          } else {
            sendJson(res, 500, { error: { code: "upstream_error", message: hub.connectionManager.redact(error instanceof Error ? error.message : "记忆模型调用失败。"), retryable: true } });
          }
        } finally {
          res.off("close", abortOnDisconnect);
        }
        return;
      }

      if (await handleMobileEntryRoutes({ req, res, pathname, readJsonBody, sendJson, requestOrigin }, devicesClusterRouteDeps)) return;

      if (req.method === "POST" && pathname === "/api/devices/pair") {
        const body = await readJsonBody(req, 32 * 1024);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new DeviceConnectionError("配对请求无效。");
        const paired = devices.pair(body);
        await restoreMobileConnector();
        if (!devices.isActivePairedPrincipal(paired.deviceId)) throw new DeviceConnectionError("设备配对已撤销。", 403, "device_revoked");
        const cluster = isClusterActive() ? devices.buildClusterTopology(actualPort, requestOrigin(req)) : undefined;
        sendJson(res, 200, { ...paired, ...peerHubRoutes(), cluster });
        return;
      }

      if (req.method === "GET" && (pathname === "/api/cluster/node/status" || pathname === "/_kulo/cluster/status")) {
        const authHeader = typeof req.headers[CLUSTER_AUTH_HEADER] === "string" ? req.headers[CLUSTER_AUTH_HEADER] : undefined;
        const auth = clusterNonceGuard.verifyAndConsume({
          headerValue: authHeader,
          method: "GET",
          pathWithQuery: req.url ?? pathname,
          resolveSecret: (nodeId) => devices.resolveClientSecret(nodeId) ?? devices.resolveSyncSecret(nodeId),
        });
        if (!auth.ok) {
          sendJson(res, 401, { error: "Unauthorized", code: auth.reason });
          return;
        }
        const localView = devices.view(actualPort, requestOrigin(req));
        const status: ClusterNodeStatus = {
          version: 1,
          hubId: devices.hubId,
          nodeId: devices.localNodeId,
          name: localView.hubName,
          role: "primary",
          active: !closing,
          epoch: devices.clusterEpoch,
          primaryNodeId: devices.primaryNodeId,
          preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
          isPreferredPrimary: devices.primaryNodeId === devices.preferredPrimaryNodeId,
          syncedGeneration: clusterSync.currentGeneration,
          canPromote: false,
          handoverInProgress: hub.isHandoverBarrierActive,
          ...(devices.identityPublicKey ? { identityPublicKey: devices.identityPublicKey } : {}),
        };
        sendJson(res, 200, status);
        return;
      }

      if (pathname.startsWith("/api/cluster/sync/")) {
        const authHeader = typeof req.headers[CLUSTER_AUTH_HEADER] === "string" ? req.headers[CLUSTER_AUTH_HEADER] : undefined;
        const parsedAuth = parseClusterAuthHeader(authHeader);
        if (!parsedAuth) {
          sendJson(res, 401, { error: "Unauthorized", code: "invalid_auth_header" });
          return;
        }
        const rawBody = req.method === "POST" ? await readRawBody(req, 512 * 1024) : undefined;
        if (!devices.getStandbyRecord(parsedAuth.nodeId)) {
          sendJson(res, 403, { error: "该设备未获授权或已取消备用主机资格。", code: "standby_revoked" });
          return;
        }
        const auth = clusterNonceGuard.verifyAndConsume({
          headerValue: authHeader,
          method: req.method ?? "GET",
          pathWithQuery: req.url ?? pathname,
          body: rawBody,
          resolveSecret: (nodeId) => devices.resolveSyncSecret(nodeId),
        });
        if (!auth.ok) {
          sendJson(res, 401, { error: "Unauthorized", code: auth.reason });
          return;
        }
        await ensurePrimaryClusterKeys();
        if (pathname === "/api/cluster/sync/manifest" && req.method === "GET") {
          sendJson(res, 200, await clusterSync.serveManifest(auth.nodeId, auth.nonce));
          return;
        }
        if (pathname === "/api/cluster/sync/sqlite-pages" && req.method === "POST") {
          let body: { generation?: unknown; db?: unknown; pages?: unknown };
          try {
            body = rawBody && rawBody.byteLength > 0 ? JSON.parse(rawBody.toString("utf8")) : {};
          } catch {
            throw new ClusterSyncHttpError(400, "invalid_json", "同步页请求 JSON 无效。");
          }
          sendJson(res, 200, await clusterSync.serveSqlitePages(auth.nodeId, auth.nonce, body));
          return;
        }
        if (pathname === "/api/cluster/sync/file" && req.method === "GET") {
          const generation = Number(parsedUrl.searchParams.get("generation"));
          const relPath = parsedUrl.searchParams.get("path") ?? "";
          const rawOffset = parsedUrl.searchParams.get("offset");
          const rawLength = parsedUrl.searchParams.get("length");
          const offset = rawOffset !== null ? Number(rawOffset) : undefined;
          const length = rawLength !== null ? Number(rawLength) : undefined;
          sendJson(res, 200, await clusterSync.serveFile(auth.nodeId, auth.nonce, {
            generation,
            relPath,
            ...(offset !== undefined ? { offset } : {}),
            ...(length !== undefined ? { length } : {}),
          }));
          return;
        }
        if (pathname === "/api/cluster/sync/vault" && req.method === "GET") {
          const generation = Number(parsedUrl.searchParams.get("generation"));
          sendJson(res, 200, await clusterSync.serveVault(auth.nodeId, auth.nonce, generation));
          return;
        }
        sendJson(res, 404, { error: "同步接口不存在。" });
        return;
      }

      if (await mediaHttp(req, res, parsedUrl)) return;

      const haTtsRoute = /^\/_ha-tts\/([a-f0-9]{64})$/.exec(pathname);
      if (haTtsRoute) {
        hub.haLanAudio.handleRequest(req, res, haTtsRoute[1]!);
        return;
      }

      if (pathname.startsWith("/api/")) {
        const authority = requestAuthority(req, parsedUrl);
        const routeCtx: HubHttpRouteContext = {
          hub, req, res, parsedUrl, pathname, authority, readJsonObject, readJsonBody, sendJson,
          requestOrigin, currentDevice, hasLocalDeviceControl, hasOwnerHubControl, conversationQueryContext,
          isHubSecret: (candidate) => [authToken, ...Object.values(hub.config.envTokens ?? {})].some((token) => Boolean(token) && token === candidate.trim()),
          openNativePermissionSettings: (kind) => options.openNativePermissionSettings ? options.openNativePermissionSettings(kind) : openNativePermissionSettings(kind),
        };
        if (await handleWatchClientRoutes(routeCtx, { devices, clientEvents, apnsRuntime: pushWiring.apnsRuntime, publishClientSnapshot, transportRoute })) return;
        if (!authority.principalId) {
          const forbiddenQuery = isMobileConnector(req) && parsedUrl.searchParams.has("token") &&
            (pathname.startsWith("/api/mobile/push/") || pathname === "/api/push/channels" || req.method !== "GET" && req.method !== "HEAD");
          sendJson(res, forbiddenQuery ? 403 : 401, { error: forbiddenQuery ? "Forbidden" : "Unauthorized" });
          return;
        }
        if (
          hub.isHandoverBarrierActive &&
          ["POST", "PUT", "PATCH", "DELETE"].includes(req.method ?? "") &&
          !pathname.startsWith("/api/cluster/") &&
          pathname !== "/api/devices/cluster-status"
        ) {
          sendJson(res, 503, { error: "主机正在切换，请稍候。", code: "cluster_handover_in_progress" });
          return;
        }
        for (const handleRoute of apiRouteHandlers) {
          if (await handleRoute(routeCtx)) return;
        }

        sendJson(res, 404, { error: "API route not found" });
        return;
      }

      if (req.method === "GET") {
        if (tryServeStaticAsset(pathname, res)) {
          return;
        }
        if (pathname === "/") {
          res.writeHead(503, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
          });
          res.end("Kulo Web UI 尚未构建，请先在仓库根目录运行 `pnpm build`。");
          return;
        }
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      if (err instanceof SearchError) {
        sendJson(res, err.status, { error: err.message, code: err.code,
          ...(err.failure ? { failure: err.failure } : {}),
          ...(err.attempts ? { attempts: err.attempts } : {}) });
        return;
      }
      if (err instanceof TaskDeliverableError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      if (err instanceof ProjectError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...err.details });
        return;
      }
      if (err instanceof UiCardError) {
        sendJson(res, err.status, { error: err.message, code: err.code, ...(err.card ? { card: err.card } : {}) });
        return;
      }
      if (err instanceof SideQuestionError) {
        sendJson(res, err.status, { error: hub.connectionManager.redact(err.message), code: err.code });
        return;
      }
      if (err instanceof ClusterSyncHttpError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      if (err instanceof MigrationError) {
        sendJson(res, err.status, { error: hub.connectionManager.redact(err.message), code: err.code });
        return;
      }
      if (err instanceof BatchWorkflowError) {
        sendJson(res, err.status, { error: hub.connectionManager.redact(err.message), code: err.code });
        return;
      }
      if (err instanceof McpAppError) {
        sendJson(res, err.status, { error: hub.connectionManager.redact(err.message), code: err.code });
        return;
      }
      if (err instanceof DeviceConnectionError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      if (err instanceof IdentityFilesError || err instanceof PersonalityError || err instanceof UsageCapsError || err instanceof MemoryServiceError || err instanceof ExtensionError || err instanceof ExtensionPackageError || err instanceof VoiceError || err instanceof VoiceCallsError || err instanceof SkillError || err instanceof CapabilityError || err instanceof AgentConfigurationError || err instanceof ConversationQueryError) {
        sendJson(res, err.status, { error: err.message, code: err.code });
        return;
      }
      if (err instanceof SettingsUpdateError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      const sessionFailed = err instanceof Error && err.name === "SessionFailed";
      const status =
        typeof (err as { status?: unknown })?.status === "number"
          ? ((err as { status: number }).status)
          : sessionFailed ? 503 : 500;
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      const connectionCode = (pathname === "/api/connections" || pathname.startsWith("/api/connections/")) &&
        typeof code === "string" && /^connection_[a-z0-9_]+$/.test(code) ? code : undefined;
      const deviceCode = pathname === "/api/devices/join" && typeof code === "string" &&
        ["device_invitation_invalid", "device_host_unreachable", "local_tasks_running", "role_switch_busy"].includes(code) ? code : undefined;
      sendJson(res, status, {
        error: sessionFailed ? "本地会话存储连接异常，请重启 Kulo 后重试。" : hub.connectionManager.redact(err instanceof Error ? err.message : String(err)),
        ...(sessionFailed ? { code: "session_failed" } : connectionCode ? { code: connectionCode } : deviceCode ? { code: deviceCode } : {}),
      });
    }
  };
  const httpServer = http.createServer((req, res) => {
    void handleHttp(req, res).catch((err) => { console.error("[KuloHttp]", err instanceof Error ? err.message : String(err)); if (!res.writableEnded && !res.destroyed) res.end(); });
  });

  const handleUpgrade = (req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => {
    const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (parsedUrl.pathname === "/ws/relay") return relayBridge.handleUpgrade(req, socket, head);
    const voiceRoute = /^\/api\/voice\/calls\/([^/]+)\/socket$/.exec(parsedUrl.pathname);
    if (voiceRoute || parsedUrl.pathname === "/ws/client" || parsedUrl.pathname === "/ws/computer-preview") {
      if (hasProxyForwardingHeaders(req, isMobileConnector(req))) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return;
      }
      const principal = authenticatedDevice(req, parsedUrl);
      if (!principal || !isSameOriginHttpRequest(req, requestOrigin)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return;
      }
      if (parsedUrl.pathname === "/ws/client") {
        clientWss.handleUpgrade(req, socket, head, (ws) => clientWss.emit("connection", ws, req));
        return;
      }
      if (voiceRoute) {
        voiceWss.handleUpgrade(req, socket, head, (ws) => {
          const id = decodeURIComponent(voiceRoute[1]!);
          voiceClients.set(ws, { id, principal });
          ws.once("close", () => voiceClients.delete(ws));
          void hub.voiceCalls.attach(id, principal, ws).catch((error: unknown) => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "error", message: hub.connectionManager.redact(error instanceof Error ? error.message : "通话连接失败。") }));
            ws.close(1011, "Voice connection failed");
          });
        });
        return;
      }
      if (closing) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return; }
      const topicId = parsedUrl.searchParams.get("topicId") ?? "root";
      if (!topicId || topicId.length > 160 || /[\x00-\x20\x7f]/.test(topicId)) { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }
      if ([...previewClients.values()].filter((client) => client.principal === principal).length >= 4) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n"); socket.destroy(); return;
      }
      previewWss.handleUpgrade(req, socket, head, (ws) => {
        deviceClients.set(ws, principal);
        const dispose = attachComputerPreviewSocket(ws, hub, topicId, {
          isPrincipalActive: () => devices.isLocalPrincipal(principal) || (devices.enabled && devices.view(actualPort, `http://localhost:${actualPort}`).devices.some((device) => device.id === principal)),
        });
        previewClients.set(ws, { principal, dispose });
        ws.once("close", () => { dispose(); previewClients.delete(ws); deviceClients.delete(ws); });
      });
      return;
    }

    if (parsedUrl.pathname === "/ws/mobile-probe") {
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
      const role = parsedUrl.searchParams.get("role");
      const id = role === "env" ? devices.authenticateEnv(token) : role === "client" ? devices.authenticateClient(token) : undefined;
      if (!isMobileConnector(req) || !devices.enabled || !id) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return;
      }
      mobileProbeWss.handleUpgrade(req, socket, head, (ws) => mobileProbeWss.emit("connection", ws, req));
      return;
    }

    if (parsedUrl.pathname === "/ws/env") {
      envWss.handleUpgrade(req, socket, head, (ws) => {
        envWss.emit("connection", ws, req);
      });
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
  };
  httpServer.on("upgrade", handleUpgrade);

  async function listenOn(address: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(port, address, () => {
        httpServer.removeListener("error", reject);
        resolve();
      });
    });
    const bound = httpServer.address();
    if (bound && typeof bound !== "string") {
      const lanReachable = address === "0.0.0.0" || address === "::" || (address !== "127.0.0.1" && address !== "::1" && address !== "localhost");
      hub.setLanHttpEndpoint(() => ({ lanReachable, port: bound.port }));
      try {
        httpServer.once("close", () => hub.setLanHttpEndpoint(undefined));
        httpServer.once("close", hub.localInstance.publish(bound));
        httpServer.once("close", hub.memoryLlmBridge.publish(bound.port));
        if (options.runtimeOwner) httpServer.once("close", options.runtimeOwner.publish(bound));
      }
      catch (error) {
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        throw error;
      }
    }
  }
  await listenOn(host, requestedPort).catch(async (error) => { await closeStreams(); throw error; });

  const addr = httpServer.address();
  if (!addr || typeof addr === "string") {
    await closeStreams();
    throw new Error("Failed to resolve KuloHubServer listening port");
  }
  actualPort = addr.port;
  const advertised = new URL(localListenerOrigin({ address: host, port: actualPort }));
  if (options.enableMcpAppSandboxProxy !== false) {
    try {
      mcpAppSandboxProxy = await startMcpAppSandboxProxyServer({
        host: "127.0.0.1",
        port: 0,
        allowedHostOrigins: [
          advertised.origin,
          `http://127.0.0.1:${actualPort}`,
          `http://localhost:${actualPort}`,
          ...(options.mcpAppSandboxAllowedHostOrigins ?? []),
        ],
      });
      hub.mcpApps.setSandboxProxy(mcpAppSandboxProxy);
    } catch (error) {
      await closeStreams();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      throw error;
    }
  }
  if (!devices.enabled || !devices.isLocalPublicAccessEnabled()) await publicIngress.stop();
  if (devices.enabled) {
    void sshDevices.restore(devices.sshRecords).catch((error: unknown) => {
      console.error("恢复 SSH 设备失败:", error instanceof Error ? error.message : String(error));
    });
    restoreMobileConnector();
  }
  if (isClusterActive()) {
    persistPrimaryClusterMembership(advertised.origin);
    void ensurePrimaryClusterKeys()
      .then(() => clusterSync.start())
      .catch((error: unknown) => {
        console.error("[ClusterSync] init keys failed:", error instanceof Error ? error.message : String(error));
      });
    fenceMonitor.start();
  }

  return {
    get host() { return host; },
    port: actualPort,
    url: advertised.origin,
    localUrl: localListenerOrigin(addr),
    clientWsUrl: `ws://${advertised.host}/ws/client`,
    envWsUrl: `ws://${advertised.host}/ws/env`,
    ...(mcpAppSandboxProxy ? { mcpAppSandboxOrigin: mcpAppSandboxProxy.origin, mcpAppSandboxUrl: mcpAppSandboxProxy.url } : {}),
    probeConnection: () => {
      if (closing) return;
      void fenceMonitor.checkNow();
    },
    reloadPushFromDisk: pushWiring.reloadFromDisk,
    reloadApnsFromDisk: pushWiring.reloadFromDisk,
    close: async () => {
      await closeStreams();
      hub.mcpApps.setSandboxProxy(undefined);
      if (mcpAppSandboxProxy) { await mcpAppSandboxProxy.close().catch(() => {}); mcpAppSandboxProxy = undefined; }
      cancelMobileConnectorRestore();
      fenceMonitor.stop();
      hub.setOnClusterDirty(undefined);
      devices.setOnWrite(undefined);
      await clusterSync.close();
      hub.bindDeviceController(undefined);
      await mobileConnector.close();
      mediaHttp.close();
      await listenerTransition;
      sshDevices.close();
      for (const ws of clientWss.clients) {
        try {
          ws.close(1001, "Server closing");
        } catch {
          // ignore
        }
      }
      clientWss.close();
      for (const [ws, client] of previewClients) { client.dispose(); ws.terminate(); }
      previewClients.clear();
      previewWss.close();
      for (const ws of voiceWss.clients) ws.terminate();
      voiceWss.close();
      for (const ws of envWss.clients) ws.terminate();
      envWss.close();
      for (const ws of mobileProbeWss.clients) ws.terminate();
      mobileProbeWss.close();
      if (mobileHttpStarting) await mobileHttpStarting.catch(() => {});
      if (mobileHttpServer?.listening) {
        mobileHttpServer.closeAllConnections();
        await new Promise<void>((resolve) => mobileHttpServer!.close(() => resolve()));
      }
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
