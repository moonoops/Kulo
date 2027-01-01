import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import http from "node:http";
import path from "node:path";
import { URL, fileURLToPath } from "node:url";
import { DeviceRoleTransitions, PublicIngressManager, localListenerOrigin, type LocalInstanceOwner } from "@kulo/env";
import { KULO_VERSION, PERSONAL_BRIDGE_BASE_PATH, type DevicePeerConfig, type NativeAppPermissionKind } from "@kulo/protocol";
import { resolveClusterPaths, type ClusterPaths } from "./cluster-lifecycle.js";
import { mediaUploadAccess } from "./upload-access.js";
import { openNativePermissionSettings } from "./connection-applications.js";
import type { ConnectionVaultKeyStore } from "./connection-vault.js";
import { readJsonBody, readJsonObject } from "./core/http-router.js";
import { DeviceConnectionError, DeviceInterconnectionManager } from "./devices.js";
import type { KuloHub } from "./hub.js";
import { startMcpAppSandboxProxyServer, type McpAppSandboxProxyServer } from "./mcp-app-sandbox-proxy.js";
import type { MobileConnectorOptions } from "./mobile-connector.js";
import { createPushWiring } from "./push-wiring.js";
import { handleAppRoutes } from "./http/app-routes.js";
import { handleDataRoutes } from "./http/data-routes.js";
import { handleCollaborationRoutes } from "./http/collaboration-routes.js";
import { createAvatarCatalogRoutes } from "./http/avatar-catalog-routes.js";
import { handlePersonalBridgeRoutes, handleRemoteAgentApiRoutes } from "./http/agent-bridge-routes.js";
import { handleWatchClientRoutes } from "./http/client-commands.js";
import { createClusterServerRuntime, type HubServerState } from "./http/cluster-server.js";
import { closeHttpServer, errMsg, sendHubHttpError, writeResponse, type HubHttpRouteContext } from "./http/context.js";
import { createDeviceSshRuntime } from "./http/device-ssh-routes.js";
import {
  handleConnectionEntryRoutes, handleDevicesAndClusterRoutes,
  handleMobileEntryRoutes, handlePreAuthClusterAndPairRoutes,
} from "./http/devices-cluster-routes.js";
import { createMediaHttpHandler } from "./http/media-routes.js";
import { handlePublicAccessRoutes } from "./http/public-access-routes.js";
import { handleLiveApproval } from "./http/push-routes.js";
import { handleSettingsProvidersRoutes } from "./http/settings-providers-routes.js";
import { createStaticAssetHandler, sendJson, streamStaticFile } from "./http/static-assets.js";
import { handleVoiceAssistantConnectionsRoutes } from "./http/voice-assistant-connections-routes.js";
import { createHubWsHub } from "./http/ws-hub.js";

export interface KuloHubServer {
  readonly port: number; readonly host: string; readonly url: string; readonly localUrl: string;
  readonly envWsUrl: string; readonly clientWsUrl: string;
  readonly mcpAppSandboxOrigin?: string; readonly mcpAppSandboxUrl?: string;
  probeConnection(): void; reloadPushFromDisk(): Promise<void>; reloadApnsFromDisk(): Promise<void>; close(): Promise<void>;
}
export interface KuloHubServerOptions {
  dataRestart?: import("./data-protection.js").DataRestart;
  runtimeOwner?: LocalInstanceOwner; host?: string; port?: number; webDistDir?: string;
  mobileConnector?: MobileConnectorOptions; publicIngress?: PublicIngressManager;
  getSshConnectionHost?: (connectionId: string) => string | undefined;
  peerConfigPath?: string; peerRootDir?: string;
  onJoinPeer?: (config: DevicePeerConfig) => Promise<void> | void;
  roleTransitions?: DeviceRoleTransitions;
  openNativePermissionSettings?: (kind: NativeAppPermissionKind) => Promise<void>;
  clusterPaths?: ClusterPaths; clusterKeyStore?: ConnectionVaultKeyStore;
  clusterSyncDebounceMs?: number; clusterSyncMaxDelayMs?: number; clusterFenceIntervalMs?: number;
  enableMcpAppSandboxProxy?: boolean; mcpAppSandboxAllowedHostOrigins?: readonly string[];
  updateTrustDir?: string; allowLocalUpdateHttp?: boolean; localUpdateMode?: import("@kulo/protocol").DeviceUpdateMode;
  updateFetch?: typeof fetch;
  localHeadlessInstall?: import("./device-updates.js").LocalHeadlessInstallConfig;
  onLocalDesktopUpdate?: import("./device-updates.js").DeviceUpdateCoordinatorOptions["onLocalDesktopUpdate"];
}

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function startKuloHubServer(hub: KuloHub, options: KuloHubServerOptions = {}): Promise<KuloHubServer> {
  const roleTransitions = options.roleTransitions ?? new DeviceRoleTransitions({
    startPeer: options.onJoinPeer, configPath: options.peerConfigPath, rootDir: options.peerRootDir,
  });
  const authToken = hub.config.authToken;
  if (!authToken || /[^\x21-\x7e]/.test(authToken) || authToken.length > 8192) throw new Error("启动 Hub 前必须配置有效的管理密钥 KULO_AUTH_TOKEN。");
  if (Object.values(hub.config.envTokens ?? {}).some((t) => t === authToken)) throw new Error("Env 节点密钥不能与 Hub 管理密钥相同。");

  const webDistDir = options.webDistDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../web/dist");
  hub._rt.webDistDir = webDistDir;
  const devices = new DeviceInterconnectionManager(hub.config.stateDir, hub.envManager, Object.keys(hub.config.envTokens).length > 0);
  const clusterPaths = options.clusterPaths ?? resolveClusterPaths(path.dirname(hub.config.stateDir), {
    hubStateDir: hub.config.stateDir, peerConfigPath: options.peerConfigPath,
  });
  if (devices.legacyLocalNodeId) hub.uploads.setLegacyLocalPrincipal(devices.legacyLocalNodeId);
  hub.setClusterHostContext({ localNodeId: devices.localNodeId, legacyLocalNodeId: devices.legacyLocalNodeId });
  hub.setAndroidHubIdentity(devices.hubId);
  if (options.localUpdateMode) hub.envManager.setLocalUpdateMode(options.localUpdateMode);
  hub.envManager.protectPaths([webDistDir]);

  const requestedPort = options.port ?? hub.config.port;
  let mcpAppSandboxProxy: McpAppSandboxProxyServer | undefined;
  let listenerTransition: Promise<void> = Promise.resolve();
  let mobileHttpServer: http.Server | undefined;
  let mobileHttpPort: number | undefined;
  let mobileHttpStarting: Promise<string> | undefined;
  const publicIngress = options.publicIngress ?? new PublicIngressManager({ stateDir: hub.config.stateDir });
  let syncProtectedOrigins = () => {};

  const dispatchHttp = (req: http.IncomingMessage, res: http.ServerResponse) => {
    void handleHttp(req, res).catch((err) => {
      console.error("[KuloHttp]", errMsg(err));
      if (!res.writableEnded && !res.destroyed) res.end();
    });
  };

  const state: HubServerState = {
    host: devices.enabled && options.host === undefined ? "0.0.0.0" : (options.host ?? hub.config.host),
    port: requestedPort, closing: false,
    isCloudP2pEnabled: () => pushWiring.cloudP2p.hasActiveTransportNeed(),
    resolvePrincipalForClient: (clientId) => wsHub.resolvePrincipalForClient(clientId),
    startMobileUpstream: () => {
      if (state.closing) return Promise.reject(new DeviceConnectionError("Hub 正在关闭。", 503));
      return (mobileHttpStarting ??= new Promise<string>((resolve, reject) => {
        mobileHttpServer = http.createServer(dispatchHttp).on("upgrade", wsHub.handleUpgrade);
        mobileHttpServer.once("error", (err) => {
          mobileHttpStarting = undefined;
          reject(err);
        });
        mobileHttpServer.listen(0, "127.0.0.1", () => {
          const address = mobileHttpServer!.address();
          if (!address || typeof address === "string") return reject(new Error("Mobile upstream unavailable"));
          mobileHttpPort = address.port;
          syncProtectedOrigins();
          resolve(`http://127.0.0.1:${address.port}`);
        });
      }));
    },
    scheduleListenerTransition: (desiredHost) => {
      if (desiredHost === state.host) return;
      listenerTransition = listenerTransition.then(async () => {
        if (state.closing || desiredHost === state.host) return;
        wsHub.terminateAllForRebind();
        for (const { id } of cluster.rawDeviceView().devices) cluster.relayBridge.disconnectDevice(id);
        await closeHttpServer(httpServer);
        const previousHost = state.host;
        try {
          await listenOn(desiredHost, state.port);
          state.host = desiredHost;
          syncProtectedOrigins();
        } catch (error) {
          devices.setEnabled(false);
          await cluster.stopInterconnectionTransport();
          await listenOn(previousHost, state.port);
          console.error("设备互联监听地址切换失败:", errMsg(error));
        }
      });
    },
    onInterconnectionDisabled: async () => {
      mediaHttp.revoke();
      sshRuntime.connector.cancelPending();
      await wsHub.revokeInterconnectionDisabled();
    },
    onDeviceRemoved: async (id, unlinkedWatches) => {
      wsHub.clientEvents.revoke((p) => p === id || unlinkedWatches.has(p));
      await pushWiring.onDeviceRemoved(id).catch(() => console.warn("Push cleanup deferred after device removal."));
      mediaHttp.revoke(id);
      sshRuntime.connector.remove(id);
      await wsHub.revokeDevice(id);
    },
  };

  const cluster = createClusterServerRuntime(hub, devices, authToken, clusterPaths, roleTransitions, publicIngress, options, state, () => syncProtectedOrigins());
  syncProtectedOrigins = () => {
    if (state.closing || !state.port) return;
    const view = cluster.rawDeviceView();
    const mobileOrigins = (cluster.mobileConnector.activeStatus?.candidates ?? []).map((c) => c.origin);
    const localAccess = devices.getNodePublicAccess(devices.localNodeId);
    const configuredOrigins: string[] = [];
    const configuredHosts: string[] = [];
    if (localAccess?.enabled && localAccess.customHost?.trim()) {
      const host = localAccess.customHost.trim();
      configuredHosts.push(host);
      const portSuffix = localAccess.externalPort ? `:${localAccess.externalPort}` : "";
      configuredOrigins.push(`https://${host}${portSuffix}`, `http://${host}${portSuffix}`);
    }
    hub.syncComputerProtectedOrigins({
      hubPorts: [state.port],
      hubHosts: configuredHosts,
      localPorts: [
        state.port,
        mobileHttpPort,
        mcpAppSandboxProxy?.port,
        publicIngress.listenPort,
        localAccess?.enabled ? localAccess.port : undefined,
        localAccess?.enabled ? localAccess.externalPort : undefined,
        cluster.mobileConnector.activeListenPort,
      ],
      origins: [
        localListenerOrigin({ address: state.host, port: state.port }),
        ...view.hubUrls,
        ...mobileOrigins,
        ...configuredOrigins,
      ],
    });
  };
  const authenticatedDevice = (req: http.IncomingMessage, url: URL) => cluster.requestAuthority(req, url).principalId;
  const mediaHttp = createMediaHttpHandler({
    uploads: hub.uploads, thumbnailsDir: path.join(hub.config.stateDir, "cache", "thumbnails"),
    authenticate: authenticatedDevice, requestAuthority: cluster.requestAuthority,
    isMobileConnector: cluster.isMobileConnector, transportEvidence: cluster.transportEvidence,
    isPrincipalActive: (p) => devices.isLocalPrincipal(p) || devices.isActivePairedPrincipal(p),
    ...mediaUploadAccess(hub.harness, hub.uploads, BACKGROUND_CONTEXT),
  });
  const wsHub = await createHubWsHub(hub, cluster, state, () => pushWiring);
  const pushWiring = createPushWiring({
    authorizeQuiet: hub._rt.quietDelivery.authorizeQuiet, onQuietOutcome: hub._rt.quietDelivery.onQuietOutcome,
    stateDir: hub.config.stateDir, hubId: devices.hubId, devices, connectionManager: hub.connectionManager, harness: hub.harness,
    subscribe: (l) => hub.subscribe(l), getCurrentTicketBoard: () => hub.getCurrentTicketBoard(), liveTaskDelivery: wsHub.liveTaskDelivery,
    listTopics: () => hub.listTopics(), getSettings: () => hub.getSettingsView(),
    isHandoverBarrierActive: () => hub.isHandoverBarrierActive,
    onPersist: (info) => {
      if (info?.vaultChanged) cluster.clusterSync.markDirty("vault");
      cluster.clusterSync.markDirty("files");
    },
    requireMobileConnector: cluster.requireMobileConnector,
    getInternalListeners: () => [
      state.port, mobileHttpServer, mcpAppSandboxProxy?.port, publicIngress.listenPort,
      cluster.mobileConnector.activeListenPort ?? (cluster.shouldRunMobileConnector() ? () => cluster.mobileConnector.localListenPort : undefined),
    ],
    getHubName: () => cluster.rawDeviceView().hubName,
    broadcastPushConfigUpdated: (e) => wsHub.broadcastToAllClients({ type: "hub.push_config_updated", ...e }),
    broadcastCloudP2pUpdated: (e) => wsHub.broadcastToAllClients({ type: "hub.cloud_p2p_updated", ...e }),
    mobileConnector: cluster.mobileConnector, ensureMobileConnector: cluster.restoreMobileConnector,
    getClusterEpoch: () => devices.clusterEpoch,
  });
  const sshRuntime = createDeviceSshRuntime({
    stateDir: hub.config.stateDir,
    envManager: hub.envManager, isServing: () => !state.closing && !hub.isHandoverBarrierActive,
    connections: hub.connectionManager, devices, hubPort: () => state.port,
    ensureEnabled: async () => {
      await cluster.applyInterconnectionEnabled(true, false, false);
    },
    onJobUpdate: (job) => wsHub.broadcastSshJobUpdate(job),
  });
  state.sshRuntime = sshRuntime;

  const tryServeStaticAsset = createStaticAssetHandler({ webDistDir, getMcpAppSandboxOrigin: () => mcpAppSandboxProxy?.origin });
  const avatarRoutes = createAvatarCatalogRoutes({ webDistDir, stateDir: hub.config.stateDir });
  const deviceRouteDeps = { ...cluster, sshDevices: sshRuntime.connector, sshJobs: sshRuntime.jobs, localSshHosts: sshRuntime.localHosts, cloudP2p: pushWiring.cloudP2p };
  const apiHandlers: ReadonlyArray<(ctx: HubHttpRouteContext) => Promise<boolean>> = [
    wsHub.handleAssistantStreamRoute, pushWiring.handlePushRoutes, handleVoiceAssistantConnectionsRoutes,
    (ctx) => handleLiveApproval(ctx, devices, pushWiring.privacyTracker),
    (ctx) => handlePublicAccessRoutes(ctx, { ...cluster, getSandboxPort: () => mcpAppSandboxProxy?.port, disconnectRelay: (id) => cluster.relayBridge.disconnectDevice(id) }),
    (ctx) => handleDevicesAndClusterRoutes(ctx, deviceRouteDeps),
    handleRemoteAgentApiRoutes,
    avatarRoutes.handleCatalogRoute,
    (ctx) => handleDataRoutes(ctx, options.dataRestart), (ctx) => handleCollaborationRoutes(ctx, devices), handleAppRoutes, handleSettingsProvidersRoutes,
  ];

  const handleHttp = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const parsedUrl = URL.parse(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (!parsedUrl) return sendJson(res, 400, { error: "Bad Request" });
    const { pathname } = parsedUrl;
    try {
      if (handleConnectionEntryRoutes(req, res, pathname, { devices, viaMobileConnector: cluster.isMobileConnector(req), streamStaticFile })) return;
      if (req.method === "GET" && pathname === "/_kulo/instance") {
        const verified = !state.closing && options.runtimeOwner?.proveLocalIdentity(req, res, authToken, { role: "hub" });
        return void writeResponse(res, verified ? 200 : 403, { "cache-control": "no-store" });
      }
      if (req.method === "GET" && pathname === "/api/health") {
        if (!state.closing) hub.localInstance.proveLocalIdentity(req, res, authToken);
        return sendJson(res, 200, { ok: true, version: KULO_VERSION });
      }
      const preCtx = { req, res, parsedUrl, pathname, readJsonBody, sendJson, requestOrigin: cluster.requestOrigin };
      if (await handleMobileEntryRoutes(preCtx, deviceRouteDeps)) return;
      if (await handlePreAuthClusterAndPairRoutes(preCtx, { ...cluster, hub, isClosing: () => state.closing })) return;
      if (await mediaHttp(req, res, parsedUrl)) return;
      if (await avatarRoutes.handleAssetRoute(req, res, pathname)) return;
      const haTts = /^\/_ha-tts\/([a-f0-9]{64})$/.exec(pathname);
      if (haTts) return void hub.haLanAudio.handleRequest(req, res, haTts[1]!);
      if (await handlePersonalBridgeRoutes(req, res, parsedUrl, pathname, {
        bridge: hub.remoteAgents.bridge,
        oauth: hub.remoteAgents.oauth,
        publicBaseUrl: () => hub.remoteAgents.ingress.getBridgeEndpointBase() || `${cluster.requestOrigin(req)}${PERSONAL_BRIDGE_BASE_PATH}`,
        redact: (text) => hub.connectionManager.redact(text),
        isClosing: () => state.closing,
      })) return;
      if (pathname.startsWith("/api/")) {
        const authority = cluster.requestAuthority(req, parsedUrl);
        const routeCtx: HubHttpRouteContext = {
          hub, req, res, parsedUrl, pathname, authority, readJsonObject, readJsonBody, sendJson,
          requestAuthority: cluster.requestAuthority, transportEvidence: cluster.transportEvidence,
          requestOrigin: cluster.requestOrigin, currentDevice: (r, u) => authenticatedDevice(r, u) ?? devices.localNodeId,
          isHubSecret: (c) => [authToken, ...Object.values(hub.config.envTokens ?? {})].some((t) => Boolean(t) && t === c.trim()),
          openNativePermissionSettings: (k) => (options.openNativePermissionSettings ?? openNativePermissionSettings)(k),
        };
        if (await handleWatchClientRoutes(routeCtx, {
          devices, clientEvents: wsHub.clientEvents, writeTopicReads: wsHub.writeTopicReads, apnsRuntime: pushWiring.apnsRuntime,
          publishClientSnapshot: wsHub.publishClientSnapshot, transportEvidence: cluster.transportEvidence,
        })) return;
        if (!authority.principalId) {
          const forbidden = cluster.isMobileConnector(req) && parsedUrl.searchParams.has("token") &&
            (pathname.startsWith("/api/mobile/push/") || pathname === "/api/push/channels" || (req.method !== "GET" && req.method !== "HEAD"));
          return sendJson(res, forbidden ? 403 : 401, { error: forbidden ? "Forbidden" : "Unauthorized" });
        }
        if (hub.isHandoverBarrierActive && MUTATION_METHODS.has(req.method ?? "") && !pathname.startsWith("/api/cluster/") && pathname !== "/api/devices/cluster-status") {
          return sendJson(res, 503, { error: "主机正在切换，请稍候。", code: "cluster_handover_in_progress" });
        }
        for (const handle of apiHandlers) if (await handle(routeCtx)) return;
        return sendJson(res, 404, { error: "API route not found" });
      }
      if (req.method === "GET") {
        if (tryServeStaticAsset(pathname, req, res)) return;
        if (pathname === "/") {
          writeResponse(res, 503, {
            "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
            "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
          }, "Kulo Web UI 尚未构建，请先在仓库根目录运行 `pnpm build`。");
          return;
        }
      }
      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      sendHubHttpError(res, pathname, err, (text) => hub.connectionManager.redact(text));
    }
  };

  const httpServer = http.createServer(dispatchHttp).on("upgrade", wsHub.handleUpgrade);

  const closeStreams = async () => {
    state.closing = true;
    cluster.peerRouteUpdates.close();
    cluster.standbyUpgrades.close();
    wsHub.closeStreams();
    pushWiring.close();
    hub.envManager.setClusterHandlers(undefined);
    hub.envManager.setVoiceEdgeHandlers(undefined);
    hub.voiceCalls.setVoiceEdgeCoordinator(undefined);
    cluster.voiceEdge.close();
    cluster.relayBridge.close();
    await cluster.publicEndpoints.close();
    if (!options.publicIngress) await publicIngress.stop();
  };

  async function listenOn(address: string, port: number) {
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject).listen(port, address, () => {
        httpServer.removeListener("error", reject);
        resolve();
      });
    });
    const bound = httpServer.address();
    if (!bound || typeof bound === "string") throw new Error("Failed to resolve KuloHubServer listening port");
    const lanReachable = address === "0.0.0.0" || address === "::" || !["127.0.0.1", "::1", "localhost"].includes(address);
    hub.setLanHttpEndpoint(() => ({ lanReachable, port: bound.port }));
    try {
      httpServer.once("close", () => hub.setLanHttpEndpoint(undefined));
      httpServer.once("close", hub.localInstance.publish(bound));
      if (options.runtimeOwner) httpServer.once("close", options.runtimeOwner.publish(bound));
    } catch (error) {
      await closeHttpServer(httpServer);
      throw error;
    }
    return bound;
  }

  const addr = await listenOn(state.host, requestedPort).catch(async (error) => {
    await closeStreams();
    throw error;
  });
  state.port = addr.port;
  const advertised = new URL(localListenerOrigin({ address: state.host, port: state.port }));
  syncProtectedOrigins();

  if (options.enableMcpAppSandboxProxy !== false) {
    try {
      mcpAppSandboxProxy = await startMcpAppSandboxProxyServer({
        host: "127.0.0.1", port: 0,
        allowedHostOrigins: [advertised.origin, `http://127.0.0.1:${state.port}`, `http://localhost:${state.port}`, ...(options.mcpAppSandboxAllowedHostOrigins ?? [])],
      });
      hub.mcpApps.setSandboxProxy(mcpAppSandboxProxy);
      syncProtectedOrigins();
    } catch (error) {
      await closeStreams();
      await closeHttpServer(httpServer);
      throw error;
    }
  }

  if (!devices.enabled || !devices.isLocalPublicAccessEnabled()) await publicIngress.stop();
  if (devices.enabled) {
    void sshRuntime.connector.restore(devices.sshRecords).catch((e: unknown) => console.error("恢复 SSH 设备失败:", errMsg(e)));
    cluster.restoreMobileConnector();
  }
  if (cluster.isClusterActive()) {
    cluster.persistPrimaryClusterMembership(advertised.origin);
    void cluster.ensurePrimaryClusterKeys().then(() => cluster.clusterSync.start()).catch((e: unknown) => console.error("[ClusterSync] init keys failed:", errMsg(e)));
    cluster.fenceMonitor.start();
  }

  return {
    get host() { return state.host; },
    port: state.port, url: advertised.origin, localUrl: localListenerOrigin(addr),
    clientWsUrl: `ws://${advertised.host}/ws/client`, envWsUrl: `ws://${advertised.host}/ws/env`,
    ...(mcpAppSandboxProxy ? { mcpAppSandboxOrigin: mcpAppSandboxProxy.origin, mcpAppSandboxUrl: mcpAppSandboxProxy.url } : {}),
    probeConnection: () => { if (!state.closing) void cluster.fenceMonitor.checkNow(); },
    reloadPushFromDisk: pushWiring.reloadFromDisk, reloadApnsFromDisk: pushWiring.reloadFromDisk,
    close: async () => {
      await closeStreams();
      hub.mcpApps.setSandboxProxy(undefined);
      await mcpAppSandboxProxy?.close().catch(() => {});
      mcpAppSandboxProxy = undefined;
      cluster.cancelMobileConnectorRestore();
      cluster.fenceMonitor.stop();
      hub.setOnClusterDirty(undefined);
      devices.setOnWrite(undefined);
      await cluster.clusterSync.close();
      hub.bindDeviceController(undefined);
      await cluster.mobileConnector.close();
      mediaHttp.close();
      await listenerTransition;
      sshRuntime.connector.close();
      wsHub.closeSockets();
      await mobileHttpStarting?.catch(() => {});
      if (mobileHttpServer?.listening) await closeHttpServer(mobileHttpServer);
      await closeHttpServer(httpServer);
    },
  };
}
