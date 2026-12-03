import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  KULO_VERSION,
  compareAuthorityTuples,
  isClusterTopology,
  type AuthorityTuple,
  type ClusterFailoverCandidate,
  type ClusterFailoverOffer,
  type ClusterHandoverDirective,
  type ClusterHubEndpoint,
  type ClusterLocalStatusView,
  type ClusterNodeStatus,
  type ClusterSyncStatus,
  type ClusterTopology,
  type DeviceChatInvitation,
  type DeviceInterconnectionView,
  type DevicePeerConfig,
} from "@kulo/protocol";
import { DeviceRoleTransitions, type PreparedDeviceRoleChange } from "./device-role-transitions.js";
import {
  CLUSTER_PROBE_TIMEOUT_MS,
  appendRemoteFailoverCandidates,
  clusterHubUrls,
  createPeerEndpointSelector,
  type ObservedClusterNode,
  type PeerRouteTarget,
} from "./endpoint-selector.js";
import type { LocalInstanceOwner } from "./local-instance.js";
import { claimDevicePeer, DevicePeerInUseError, type DevicePeerOwner } from "./peer-runtime-owner.js";
import {
  authenticatedPeerHub,
  deviceHostUnreachable,
  fetchPeerHub,
  getPeerConfigPath,
  invalidDeviceInvitation,
  normalizePeerHubUrl,
  peerScopeHubId,
  readPeerConfig,
  saveNewRegisteredPeerConfig,
  updatePeerConfig,
  validatePeerConfig,
} from "./peer-config.js";
export { getPeerConfigPath, readPeerConfig, savePeerConfig, removePeerConfig, installDevicePeer, normalizePeerHubUrl, updatePeerConfig } from "./peer-config.js";
import { KuloEnvAgent } from "./agent.js";
import {
  CLUSTER_AUTH_HEADER,
  ClusterNonceGuard,
  createClusterAuthHeader,
  isLoopbackSocket,
} from "./cluster-security.js";
import {
  buildOfflineJoinedDeviceView,
  buildPeerLocalClusterStatus,
  drainPeerAgent, PeerBrowserSockets, peerWsUrl, startPeerUpgradeChecks, verifyPeerSharedUi,
  hasPeerProxyHeaders as hasProxyHeaders, isLocalPeerControl as isLocalControl, localPeerRequestTarget,
  readPeerBoundedBody as readBoundedBody,
  readPeerJoinRequest as readPeerJoin,
  schedulePeerAfterResponse as scheduleAfterResponse,
  startPeerAfterResponse as startAfterResponse,
} from "./peer-http-helpers.js";
import { createPeerSecureRouteSync, getHubScope, PeerMediaSessionStore, proxyPeerHttpRequest, retainPairedPeerPin } from "./peer-media-session.js";
import { createPinnedHttpsAgent } from "./pinned-tls.js";
import { PublicIngressManager } from "./public-ingress.js";
import { RelayServer, type WsRelayTarget } from "./relay-server.js";
import { tryServeLocalWebAsset } from "./peer-static.js";
import { createStandbyTlsRegistration, type StandbyHostBridge } from "./peer-standby.js";
export type { StandbyHostBridge } from "./peer-standby.js";

const DEFAULT_PROXY_CONNECT_TIMEOUT_MS = 15_000;
const CLUSTER_NODE_STATUS_PATH = "/api/cluster/node/status";
const ALLOWED_REMOTE_CLUSTER_ROUTES = new Set([
  `GET ${CLUSTER_NODE_STATUS_PATH}`,
  "GET /_kulo/cluster/status",
  "POST /_kulo/cluster/prepare-promote",
  "POST /_kulo/cluster/promote",
  "POST /_kulo/cluster/handover-accept",
]);

export interface DevicePeerRuntime {
  url: string;
  port: number;
  authToken: string;
  /** Initial Env registration and authenticated access to the shared conversation API. */
  ready: Promise<void>;
  /** Actively verify or recover the outbound Env and Hub connection (for example after OS wake from sleep). */
  probeConnection(): void;
  /** Switch cluster primary and retire sessions issued by the previous primary. */
  switchHub(nextHubUrl: string): void;
  switchRouteOrigin(nextOrigin: string, nextSpkiSHA256?: string): void;
  getActiveHubUrl(): string;
  probeUpgradeNow(): Promise<void>;
  close(): Promise<void>;
}

export interface StartDevicePeerOptions {
  runtimeOwner?: LocalInstanceOwner;
  publicIngress?: PublicIngressManager;
  port?: number;
  configPath?: string;
  authToken?: string;
  webDistDir?: string;
  protectedPaths?: string[];
  allowLeave?: boolean;
  onLeave?: () => Promise<void> | void;
  roleTransitions?: DeviceRoleTransitions;
  heartbeatIdleMs?: number;
  heartbeatTimeoutMs?: number;
  mobileSpkiSHA256?: string;
  getMobileSpkiSHA256?: () => string | undefined;
  upgradeCheckIntervalMs?: number;
  /** Optional warm-standby controller injected by full Desktop / CLI runtimes. */
  standbyHost?: StandbyHostBridge;
  /** Callback fired whenever local cluster topology or active Hub changes. */
  onClusterUpdate?: (config: DevicePeerConfig) => void;
  /** Override probe cadence and offline grace window for deterministic testing. */
  failoverProbeIntervalMs?: number;
  failoverOfflineThresholdMs?: number;
  failoverMinFailedRounds?: number;
  resumeGraceMs?: number;
  /** Pure TCP/TLS connect timeout for proxied upstream HTTP requests (default: 15_000ms). */
  proxyConnectTimeoutMs?: number;
  onLog?: (message: string) => void;
}

export async function startDevicePeer(configValue: DevicePeerConfig, options: StartDevicePeerOptions = {}): Promise<DevicePeerRuntime> {
  const config = validatePeerConfig(configValue);
  const resolvedConfigPath = path.resolve(options.configPath ?? getPeerConfigPath());
  const owner = claimDevicePeer(config, resolvedConfigPath, options.authToken);
  try { return await listenDevicePeer(config, resolvedConfigPath, owner, options); }
  catch (error) { owner.close(); throw error; }
}

async function listenDevicePeer(
  initialConfig: DevicePeerConfig,
  resolvedConfigPath: string,
  owner: DevicePeerOwner,
  options: StartDevicePeerOptions,
): Promise<DevicePeerRuntime> {
  const roleTransitions = options.roleTransitions ?? new DeviceRoleTransitions({ configPath: resolvedConfigPath, startHub: options.onLeave });
  const canSwitchRole = roleTransitions.canLeave;
  let currentConfig: DevicePeerConfig = initialConfig;
  let createProfileOnRegistration = options.configPath !== undefined && !existsSync(resolvedConfigPath);
  let activeHub = new URL(initialConfig.hubUrl);
  let activeTarget: PeerRouteTarget;
  const endpoints = createPeerEndpointSelector({
    get config() { return currentConfig; },
    get activeHub() { return activeHub; },
    get activeNodeId() { return activeTarget?.nodeId; },
  });
  let dialGeneration = endpoints.cooldown.networkGeneration;
  const initialUrls = endpoints.currentPrimaryUrls();
  const initialOrigin = initialUrls.includes(activeHub.origin) ? activeHub.origin : initialUrls[0];
  if (!initialOrigin) throw new Error("没有可安全连接的主脑地址。");
  activeTarget = endpoints.eligibleTarget(initialOrigin)!;
  activeHub = new URL(initialOrigin);
  const hubScope = () => getHubScope(activeHub.origin, peerScopeHubId(currentConfig), activeTarget.nodeId);
  let publicIngress = options.publicIngress;
  const publicAccess = initialConfig.publicAccess;
  if (!publicAccess?.enabled || publicAccess.allowRelay === false) {
    await publicIngress?.stop();
  }
  let relay: RelayServer | undefined;
  const logRelayError = (error: unknown) => options.onLog?.(`Public relay: ${error instanceof Error ? error.message : String(error)}`);
  const getWsRelayTarget = (): WsRelayTarget | null => {
    const target = endpoints.relayControlTarget(activeTarget.nodeId);
    if (!target) return null;
    return { url: peerWsUrl(target.origin, "/ws/relay"), deviceId: currentConfig.deviceId, envToken: currentConfig.envToken, spkiSHA256: target.spkiSHA256 };
  };
  const standbyHost = options.standbyHost;
  const nonceGuard = new ClusterNonceGuard(60_000, 10_000);
  const secureRoutes = createPeerSecureRouteSync(endpoints, nonceGuard, {
    get config() { return currentConfig; }, get active() { return activeTarget; },
    available: () => !closed && !promoting && agent.registered,
    save: routes => applyPeerUpdate(() => persistConfigUpdate(prev => ({ ...prev, ...routes }))),
    tryUpgrade,
  });

  // Pre-warm standby keypair if host runtime supports warm standby so env.register advertises public keys.
  if (standbyHost) {
    await standbyHost.ensureSyncKeys().catch((error: unknown) => {
      options.onLog?.(`Standby sync key init deferred: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  const browserSockets = new PeerBrowserSockets();
  const sockets = new Set<Socket>();
  const activeUpstreams = new Set<http.ClientRequest>();
  const mediaSessions = new PeerMediaSessionStore();
  const proxyConnectTimeoutMs = options.proxyConnectTimeoutMs ?? DEFAULT_PROXY_CONNECT_TIMEOUT_MS;
  const makeHttpsRoute = () => {
    const spkiSHA256 = activeHub.protocol === "https:" ? activeTarget.spkiSHA256 : undefined;
    const agent = spkiSHA256 ? createPinnedHttpsAgent(spkiSHA256, { nodeId: activeTarget.nodeId, keepAlive: true, timeoutMs: proxyConnectTimeoutMs })
      : new https.Agent({ keepAlive: true });
    return { origin: activeHub.origin, spkiSHA256, agent };
  };
  let httpAgent = new http.Agent({ keepAlive: true });
  let httpsRoute = makeHttpsRoute();
  let port = 0;
  let listenHost: "127.0.0.1" | "0.0.0.0" = Boolean(standbyHost && currentConfig.standby?.enabled) ? "0.0.0.0" : "127.0.0.1";
  let listenerTransition: Promise<void> = Promise.resolve();
  let initiallyReady = false;
  let readinessError: string | undefined;
  let readinessRetry: NodeJS.Timeout | undefined;
  let readinessProbe: Promise<void> | undefined;
  let retryAttempt = 0;
  let closed = false;
  let promoting = false;

  // Mutual-exclusion lease for concurrent promotion across multiple standbys.
  let promoteLease: { holder: AuthorityTuple; expiresAt: number } | undefined;

  // Awake-time consecutive failure tracking (P1-2: immune to OS sleep wall-clock jumps).
  const probeIntervalMs = options.failoverProbeIntervalMs ?? 5_000;
  const offlineThresholdMs = options.failoverOfflineThresholdMs ?? 30_000;
  const minFailedRounds = options.failoverMinFailedRounds ?? 3;
  const resumeGraceMs = options.resumeGraceMs ?? 8_000;

  let lastTickAt = Date.now();
  let resumeGraceUntil = 0;
  let consecutivePrimaryProbeFailures = 0;
  let awakeOfflineSince: number | undefined;
  let probeInFlight: Promise<void> | undefined;
  const observedClusterNodes = new Map<string, ObservedClusterNode>();
  let failoverOffer: ClusterFailoverOffer | undefined;
  let standbySyncStatus: ClusterSyncStatus | undefined = standbyHost?.getSyncStatus();

  const isStandbyEnabled = (): boolean => Boolean(standbyHost && currentConfig.standby?.enabled);
  let lastRegistrationPin: string | undefined;
  const standbyTls = createStandbyTlsRegistration(standbyHost,
    () => !closed && isStandbyEnabled() ? peerScopeHubId(currentConfig) : undefined,
    refreshStandbyRegistration, options.onLog);

  const isAuthorizedLocalBearer = (request: http.IncomingMessage): boolean => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    return owner.acceptsToken(bearer);
  };
  const isAuthorizedLocal = (request: http.IncomingMessage, parsed: URL): boolean => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    return owner.acceptsToken(bearer ?? parsed.searchParams.get("token") ?? undefined);
  };
  const myAuthorityTuple = (epochOverride?: number): AuthorityTuple => {
    const cluster = currentConfig.cluster;
    return {
      epoch: epochOverride ?? cluster?.epoch ?? 1,
      isPreferredPrimary: Boolean(cluster && cluster.preferredPrimaryNodeId === currentConfig.deviceId),
      nodeId: currentConfig.deviceId,
    };
  };

  const buildLocalNodeStatus = (): ClusterNodeStatus => {
    const cluster = currentConfig.cluster;
    const syncStatus = standbyHost?.getSyncStatus() ?? standbySyncStatus;
    const role = isStandbyEnabled() ? "standby" : "peer";
    return {
      version: 1,
      hubId: cluster?.hubId ?? currentConfig.hubId ?? activeHub.origin,
      nodeId: currentConfig.deviceId,
      name: currentConfig.name,
      role,
      active: false,
      epoch: cluster?.epoch ?? 1,
      primaryNodeId: cluster?.primaryNodeId ?? "local",
      preferredPrimaryNodeId: cluster?.preferredPrimaryNodeId ?? cluster?.primaryNodeId ?? "local",
      isPreferredPrimary: Boolean(cluster && cluster.preferredPrimaryNodeId === currentConfig.deviceId),
      ...(syncStatus?.syncedAt !== undefined ? { syncedAt: syncStatus.syncedAt } : {}),
      ...(syncStatus?.syncedGeneration !== undefined ? { syncedGeneration: syncStatus.syncedGeneration } : {}),
      ...(syncStatus?.state ? { syncState: syncStatus.state } : {}),
      canPromote: Boolean(isStandbyEnabled() && standbyHost?.canPromote() && !promoting && roleTransitions.canLeave),
      handoverInProgress: promoting,
      ...(standbyHost?.getIdentityPublicKey() ? { identityPublicKey: standbyHost.getIdentityPublicKey() } : {}),
    };
  };

  const persistConfigUpdate = (mutator: (prev: DevicePeerConfig) => DevicePeerConfig): void => {
    const checked = (prev: DevicePeerConfig) => retainPairedPeerPin(mutator(prev), secureRoutes.pairedPushPin);
    const next = checked(currentConfig);
    if (isDeepStrictEqual(next, currentConfig)) return;
    owner.updateConfig(next);
    currentConfig = next;
    try {
      updatePeerConfig(checked, resolvedConfigPath, initialConfig);
    } catch (error) {
      options.onLog?.(`保存设备配置失败：${error instanceof Error ? error.message : String(error)}`);
    }
    options.onClusterUpdate?.(currentConfig);
  };

  const applyPeerUpdate = (update: () => void): void => {
    if (closed) return;
    try { update(); }
    catch (error) {
      recordReadinessError(error);
      // Another legacy peer learned the same v2 identity first. Retire only this contender.
      if (error instanceof DevicePeerInUseError) void closePeer().catch(recordReadinessError);
    }
  };

  const buildStandbyConfigForBridge = () => {
    if (!standbyHost || !currentConfig.standby?.enabled) return;
    void standbyTls.prepare();
    if (!currentConfig.cluster) return;
    const cluster = currentConfig.cluster;
    if (activeTarget.nodeId && cluster.primaryNodeId !== activeTarget.nodeId) return;
    const primaryHub = cluster.hubs.find((entry) => entry.nodeId === cluster.primaryNodeId);
    standbyHost.configureStandby({
      hubId: cluster.hubId,
      nodeId: currentConfig.deviceId,
      primaryUrl: activeHub.origin,
      primaryNodeId: cluster.primaryNodeId,
      primarySpkiSHA256: activeTarget.spkiSHA256,
      ...(primaryHub?.identityPublicKey ? { primaryIdentityPublicKey: primaryHub.identityPublicKey } : {}),
      epoch: cluster.epoch,
      syncToken: currentConfig.standby.syncToken,
      onStatus: (status) => {
        standbySyncStatus = status;
        agent?.sendSyncStatus(status);
      },
      onRevoked: () => {
        void revokeLocalStandby("standby_revoked_by_primary");
      },
    });
  };

  let agent: KuloEnvAgent;
  const canUpgrade = () => !closed && !promoting && agent.registered && !agent.hasActiveExecution && !browserSockets.hasInteractiveConnections;
  function refreshStandbyRegistration(): void {
    const pin = standbyTls.getMobileSpkiSHA256();
    if (pin && pin !== lastRegistrationPin && canUpgrade()) {
      agent.reconnectTransport(peerWsUrl(activeHub.origin, "/ws/env"), activeTarget.spkiSHA256);
    }
  }

  const scheduleRebindListener = (desiredHost: "127.0.0.1" | "0.0.0.0") => {
    if (desiredHost === listenHost || closed || !port) return;
    listenerTransition = listenerTransition.then(async () => {
      if (closed || desiredHost === listenHost || !port) return;
      browserSockets.disconnect();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(port, desiredHost, () => {
            server.removeListener("error", reject);
            resolve();
          });
        });
        listenHost = desiredHost;
      } catch (error) {
        options.onLog?.(`监听地址切换失败（${desiredHost}:${port}）: ${error instanceof Error ? error.message : String(error)}`);
        await new Promise<void>((resolve) => server.listen(port, listenHost, () => resolve()));
      }
    });
  };

  const revokeLocalStandby = async (reason: string): Promise<void> => {
    standbySyncStatus = undefined;
    if (currentConfig.standby) {
      persistConfigUpdate((prev) => {
        const next = { ...prev };
        delete next.standby;
        return next;
      });
    }
    await standbyHost?.wipeStandby(reason).catch(() => {});
    scheduleRebindListener("127.0.0.1");
  };

  const installRoute = (next: PeerRouteTarget, changePrimary = false): void => {
    const previousScope = hubScope();
    const changed = next.origin !== activeHub.origin || next.spkiSHA256 !== activeTarget.spkiSHA256;
    if (changePrimary || currentConfig.hubUrl !== next.origin || currentConfig.hubSpkiSHA256 !== next.spkiSHA256) {
      const node = currentConfig.cluster?.hubs.find((entry) => entry.nodeId === next.nodeId);
      persistConfigUpdate((prev) => ({
        ...prev, hubUrl: next.origin, hubSpkiSHA256: next.spkiSHA256,
        ...(changePrimary ? { hubEndpoints: node?.endpoints } : {}),
      }));
    }
    if (!isDeepStrictEqual(activeTarget, next)) activeTarget = next;
    activeHub = new URL(next.origin);
    if (!changePrimary) mediaSessions.bindHubScope(previousScope, hubScope());
    if (changed || changePrimary) {
      if (changePrimary) httpsRoute.agent.destroy();
      else drainPeerAgent(httpsRoute.agent);
      httpsRoute = makeHttpsRoute();
      buildStandbyConfigForBridge();
      if (!changePrimary) relay?.refreshControlTarget();
    }
  };

  const switchRouteOrigin = (nextOrigin: string, nextSpkiSHA256?: string): void => {
    if (closed) return;
    const next = endpoints.primaryTargetForOrigin(normalizePeerHubUrl(nextOrigin), nextSpkiSHA256);
    if (!next) return;
    const transportChanged = next.origin !== activeHub.origin || (activeHub.protocol === "https:" && next.spkiSHA256 !== activeTarget.spkiSHA256);
    installRoute(next);
    if (transportChanged) {
      dialGeneration = endpoints.cooldown.networkGeneration;
      agent.reconnectTransport(peerWsUrl(next.origin, "/ws/env"), next.spkiSHA256);
    }
  };

  function tryUpgrade(next: PeerRouteTarget): boolean {
    if (!canUpgrade()) return false;
    const previous = activeTarget;
    applyPeerUpdate(() => switchRouteOrigin(next.origin, next.spkiSHA256));
    return activeTarget !== previous;
  }

  const switchPrimaryNode = (nextHubUrl: string, nodeId?: string): void => {
    if (closed) return;
    const origin = normalizePeerHubUrl(nextHubUrl);
    const resolvedNodeId = nodeId ?? endpoints.targetForOrigin(origin).nodeId;
    if (resolvedNodeId === activeTarget.nodeId && endpoints.primaryTargetForOrigin(origin)) return switchRouteOrigin(origin);
    const next = endpoints.eligibleTarget(origin, resolvedNodeId, resolvedNodeId ? undefined : activeTarget.spkiSHA256);
    if (!next) return;
    if (origin === activeHub.origin && next.nodeId === activeTarget.nodeId && next.spkiSHA256 === activeTarget.spkiSHA256) return;
    installRoute(next, true);
    mediaSessions.invalidateAll();
    for (const req of activeUpstreams) req.destroy(new Error("Cluster primary changed"));
    httpAgent.destroy();
    httpAgent = new http.Agent({ keepAlive: true });
    browserSockets.disconnect("Cluster primary changed");
    const previousRelay = relay;
    relay = undefined;
    void previousRelay?.close().catch(logRelayError);
    consecutivePrimaryProbeFailures = 0;
    awakeOfflineSince = undefined;
    failoverOffer = undefined;
    readinessError = undefined;
    retryAttempt = 0;
    dialGeneration = endpoints.cooldown.networkGeneration;
    agent.switchHub(peerWsUrl(origin, "/ws/env"), next.spkiSHA256 ?? null, true);
    void probeSharedUi();
  };

  const refreshRegisteredRoute = (announcedPin?: string): void => {
    // Apply the registration and its topology together before changing the socket again.
    const previous = activeTarget;
    queueMicrotask(() => {
      if (closed || previous !== activeTarget) return;
      // Authenticate an announced rotation over the current pinned route before replacing it.
      if (activeHub.protocol === "https:" && previous.spkiSHA256 === secureRoutes.pairedPushPin &&
          announcedPin && announcedPin !== secureRoutes.pairedPushPin) return secureRoutes.refresh(announcedPin);
      const target = endpoints.primaryTargetForOrigin(activeHub.origin);
      const origin = target?.origin ?? endpoints.currentPrimaryUrls()[0];
      if (origin) applyPeerUpdate(() => switchRouteOrigin(origin, target?.spkiSHA256));
      secureRoutes.refresh(announcedPin);
    });
  };

  const applyClusterTopology = (topology: ClusterTopology): void => {
    const existing = currentConfig.cluster;
    const expectedHubId = peerScopeHubId(currentConfig);
    if ((expectedHubId && expectedHubId !== topology.hubId) ||
        (existing && existing.hubId === topology.hubId && topology.epoch < existing.epoch)) return;
    secureRoutes.cancel();
    const selfInHubs = topology.hubs.find((entry) => entry.nodeId === currentConfig.deviceId);
    const wasStandby = Boolean(currentConfig.standby?.enabled);
    const primary = topology.hubs.find((entry) => entry.nodeId === topology.primaryNodeId);
    const changedPrimary = activeTarget.nodeId !== undefined && activeTarget.nodeId !== topology.primaryNodeId;
    const previousScope = hubScope();
    persistConfigUpdate((prev) => ({
      ...prev, cluster: topology, hubId: topology.hubId,
      ...(primary?.endpoints && !changedPrimary ? { hubEndpoints: primary.endpoints } : {}),
      ...(primary?.spkiSHA256 && !changedPrimary ? { hubSpkiSHA256: primary.spkiSHA256 } : {}),
    }));
    if (changedPrimary) {
      const origin = clusterHubUrls(primary).find(url => endpoints.eligibleTarget(url, topology.primaryNodeId, primary?.spkiSHA256));
      if (origin) switchPrimaryNode(origin, topology.primaryNodeId);
    } else {
      activeTarget = { ...activeTarget, nodeId: topology.primaryNodeId };
      mediaSessions.bindHubScope(previousScope, hubScope());
      refreshRegisteredRoute(primary?.spkiSHA256);
    }
    if (wasStandby && (!selfInHubs || selfInHubs.role !== "standby")) {
      void revokeLocalStandby("removed_from_cluster_standbys");
      return;
    }
    buildStandbyConfigForBridge();
    if (isStandbyEnabled()) scheduleRebindListener("0.0.0.0");
  };

  const handleClusterHandoverDirective = (directive: ClusterHandoverDirective): void => {
    if (currentConfig.cluster?.hubId && directive.hubId !== currentConfig.cluster.hubId) return;
    if (currentConfig.cluster && directive.epoch <= currentConfig.cluster.epoch) return;
    const urls = directive.newPrimaryUrls.filter(Boolean);
    if (!urls.length) return;
    const nodeId = directive.newPrimaryNodeId;
    void endpoints.probeClusterNode(urls, currentConfig.clientToken, undefined, { nodeId })
      .then(({ url }) => switchPrimaryNode(url, nodeId))
      .catch(() => {
        switchPrimaryNode(urls[0]!, nodeId);
      });
  };

  // Choose the transport with read-only requests before sending a state-changing promotion once.
  const standbyRoute = async (hub: ClusterHubEndpoint): Promise<PeerRouteTarget> => {
    const urls = clusterHubUrls(hub).filter(url => endpoints.eligibleTarget(url, hub.nodeId));
    const url = urls.length === 1 ? urls[0]! :
      (await endpoints.probeClusterNode(urls, currentConfig.clientToken, undefined, hub)).url;
    return endpoints.eligibleTarget(url, hub.nodeId)!;
  };

  const acquirePromotionConsensus = async (targetEpoch: number): Promise<void> => {
    const cluster = currentConfig.cluster;
    if (!cluster || !currentConfig.standby?.syncToken) return;
    const candidateTuple = myAuthorityTuple(targetEpoch);
    const otherStandbys = cluster.hubs.filter(
      (entry) => entry.nodeId !== currentConfig.deviceId && entry.nodeId !== cluster.primaryNodeId && clusterHubUrls(entry).length > 0,
    );
    await Promise.all(otherStandbys.map(async (peerHub) => {
      try {
        const body = JSON.stringify({
          hubId: cluster.hubId,
          epoch: targetEpoch,
          nodeId: currentConfig.deviceId,
          isPreferredPrimary: candidateTuple.isPreferredPrimary,
          leaseMs: 10_000,
        });
        const { origin, spkiSHA256 } = await standbyRoute(peerHub);
        const pathWithQuery = "/_kulo/cluster/prepare-promote";
        const { header } = createClusterAuthHeader({
          secret: currentConfig.standby!.syncToken,
          nodeId: currentConfig.deviceId,
          method: "POST",
          pathWithQuery,
          body,
        });
        const res = await fetchPeerHub(`${origin}${pathWithQuery}`, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json", [CLUSTER_AUTH_HEADER]: header },
          body,
          signal: AbortSignal.timeout(CLUSTER_PROBE_TIMEOUT_MS),
        }, spkiSHA256, peerHub.nodeId);
        if (res.status === 409) {
          const payload = await res.json().catch(() => ({})) as { error?: string; activeUrl?: string };
          if (payload.activeUrl) switchPrimaryNode(payload.activeUrl);
          throw Object.assign(new Error(payload.error ?? "另一台备用主机正在切换为主机。"), { status: 409, code: "promote_conflict" });
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "promote_conflict") throw error;
        // Unreachable sibling standbys do not block explicit user-confirmed failover.
      }
    }));
  };

  const executeLocalPromotion = async (input: {
    targetEpoch?: number;
    reason: "failover" | "handover";
    requestedId?: string;
    requirePrimaryOffline?: boolean;
  }): Promise<PreparedDeviceRoleChange> => {
    if (!isStandbyEnabled() || !standbyHost) {
      throw Object.assign(new Error("当前设备未启用备用主机。"), { status: 409, code: "standby_not_enabled" });
    }
    if (!standbyHost.canPromote()) {
      throw Object.assign(new Error("备用主机数据尚未同步就绪，请稍后再试。"), { status: 409, code: "standby_not_ready" });
    }
    if (promoting) {
      throw Object.assign(new Error("正在切换为主机，请稍候。"), { status: 409, code: "role_switch_busy" });
    }
    if (input.requirePrimaryOffline && await endpoints.isPrimaryCurrentlyReachable()) {
      throw Object.assign(new Error("当前主设备仍在线，无需切换。请检查发起设备的网络连接。"), { status: 409, code: "primary_still_reachable" });
    }
    const baseEpoch = currentConfig.cluster?.epoch ?? 1;
    const targetEpoch = input.targetEpoch && input.targetEpoch > baseEpoch ? input.targetEpoch : baseEpoch + 1;
    if (input.reason === "failover") {
      await acquirePromotionConsensus(targetEpoch);
    }
    promoting = true;
    const change = roleTransitions.promote(
      currentConfig,
      async () => {
        try {
          await standbyHost.preparePromotion({ targetEpoch, reason: input.reason });
        } catch (error) {
          promoting = false;
          throw error;
        }
      },
      input.requestedId,
    );
    return change;
  };

  const executeRemotePromotion = async (targetNodeId: string): Promise<{ epoch: number; url: string }> => {
    const cluster = currentConfig.cluster;
    const target = cluster?.hubs.find((entry) => entry.nodeId === targetNodeId && entry.role === "standby");
    const urls = clusterHubUrls(target);
    if (!cluster || !target || !urls.length) {
      throw Object.assign(new Error("找不到指定的备用主机。"), { status: 404, code: "standby_not_found" });
    }
    const body = JSON.stringify({ hubId: cluster.hubId, requestedBy: currentConfig.deviceId });
    const { origin: url, spkiSHA256 } = await standbyRoute(target);
    const pathWithQuery = "/_kulo/cluster/promote";
    const { header } = createClusterAuthHeader({
      secret: currentConfig.clientToken,
      nodeId: currentConfig.deviceId,
      method: "POST",
      pathWithQuery,
      body,
    });
    const res = await fetchPeerHub(`${url}${pathWithQuery}`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", [CLUSTER_AUTH_HEADER]: header },
      body,
      signal: AbortSignal.timeout(20_000),
    }, spkiSHA256, target.nodeId);
    const payload = await res.json().catch(() => ({})) as { error?: string; code?: string; epoch?: number; status?: string };
    if (!res.ok) {
      throw Object.assign(new Error(payload.error ?? `备用主机拒绝切换（HTTP ${res.status}）。`), {
        status: res.status,
        code: payload.code ?? "remote_promote_failed",
      });
    }

    // Wait briefly for the promoted Standby to finish restarting as Active Hub, then hot-switch.
    const deadline = Date.now() + 25_000;
    const expectedEpoch = typeof payload.epoch === "number" ? payload.epoch : cluster.epoch + 1;
    while (Date.now() < deadline && !closed) {
      try {
        const probed = await endpoints.probeClusterNode(urls, currentConfig.clientToken, undefined, { ...target, promoted: true });
        if (probed.status.active && probed.status.epoch >= expectedEpoch) {
          switchPrimaryNode(probed.url, target.nodeId);
          return { epoch: probed.status.epoch, url: probed.url };
        }
      } catch {
        // Still restarting listener on the promoted host.
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    switchPrimaryNode(url, target.nodeId);
    return { epoch: expectedEpoch, url };
  };

  const buildLocalClusterStatus = (): ClusterLocalStatusView =>
    buildPeerLocalClusterStatus({
      currentConfig,
      activeHub,
      standbyEnabled: isStandbyEnabled(),
      primaryOnline: agent.registered && !readinessError,
      failoverOffer,
      syncStatus: standbyHost?.getSyncStatus() ?? standbySyncStatus,
      conflictBackupNotice: standbyHost?.readConflictNotice?.() ?? null,
    });

  const offlineJoinedView = (reason: string, local: boolean): DeviceInterconnectionView =>
    buildOfflineJoinedDeviceView({
      currentConfig,
      activeHub,
      standbyEnabled: isStandbyEnabled(),
      hasStandbyHost: Boolean(standbyHost),
      syncStatus: standbyHost?.getSyncStatus() ?? standbySyncStatus,
      observedClusterNodes,
      reason,
      local,
      canSwitchRole,
      primaryUrls: endpoints.currentPrimaryUrls(),
      failoverOffer,
    });

  const runClusterMonitorSweep = async (): Promise<void> => {
    if (closed || promoting) return;
    const now = Date.now();
    // A missed tick after sleep starts a fresh network generation, just like an explicit wake.
    if (now - lastTickAt > probeIntervalMs + 5_000) {
      probeConnection();
      return;
    }
    lastTickAt = now;

    if (agent.registered && !readinessError) {
      consecutivePrimaryProbeFailures = 0;
      awakeOfflineSince = undefined;
      failoverOffer = undefined;
      return;
    }
    if (now < resumeGraceUntil) return;

    const cluster = currentConfig.cluster;
    if (!cluster || cluster.hubs.length === 0) return;
    const previous = activeTarget;
    const generation = endpoints.cooldown.networkGeneration;
    const superseded = () => closed || promoting || generation !== endpoints.cooldown.networkGeneration ||
      cluster !== currentConfig.cluster || previous !== activeTarget || (agent.registered && !readinessError);

    // Recover the current primary before considering another node's authority.
    const primaryUrls = endpoints.currentPrimaryUrls();
    try {
      const { url, status } = await endpoints.probeClusterNode(primaryUrls, currentConfig.clientToken, undefined, { nodeId: activeTarget.nodeId ?? cluster.primaryNodeId });
      if (superseded()) return;
      if (status.active) {
        if (activeTarget.nodeId !== status.nodeId) switchPrimaryNode(url, status.nodeId);
        else if (url !== activeHub.origin && (!agent.registered || canUpgrade())) switchRouteOrigin(url);
        consecutivePrimaryProbeFailures = 0;
        awakeOfflineSince = undefined;
        failoverOffer = undefined;
        return;
      }
    } catch {
      // Primary unreachable on all known URLs.
    }

    if (superseded()) return;
    const selection = endpoints.createActiveHubSelection(cluster);
    await Promise.all(selection.otherHubs.map((candidate) => endpoints.probeOtherClusterHub(candidate, observedClusterNodes, selection)));
    if (superseded()) return;

    if (selection.winningActive) {
      switchPrimaryNode(selection.winningActive.url, selection.winningActive.status.nodeId);
      return;
    }

    // 3. Increment awake consecutive failure tracking; surface manual failover offer only after threshold.
    consecutivePrimaryProbeFailures += 1;
    if (awakeOfflineSince === undefined) awakeOfflineSince = now;
    if (consecutivePrimaryProbeFailures < minFailedRounds || now - awakeOfflineSince < offlineThresholdMs) {
      return;
    }

    const candidates: ClusterFailoverCandidate[] = [];
    if (isStandbyEnabled() && standbyHost) {
      const selfSync = standbyHost.getSyncStatus();
      candidates.push({
        nodeId: currentConfig.deviceId,
        name: currentConfig.name,
        urls: [],
        syncedAt: selfSync.syncedAt,
        syncedGeneration: selfSync.syncedGeneration,
        syncState: selfSync.state,
        reachable: true,
        isSelf: true,
        canPromote: standbyHost.canPromote() && !promoting && roleTransitions.canLeave,
      });
    }
    appendRemoteFailoverCandidates(candidates, selection.otherHubs, observedClusterNodes);

    const promotable = candidates.filter((entry) => entry.reachable && entry.canPromote);
    if (promotable.length > 0) {
      const primaryEntry = cluster.hubs.find((entry) => entry.nodeId === cluster.primaryNodeId);
      failoverOffer = {
        offlinePrimaryNodeId: cluster.primaryNodeId,
        offlinePrimaryName: primaryEntry?.name ?? activeHub.host,
        offlineSince: awakeOfflineSince,
        candidates,
      };
    } else {
      failoverOffer = undefined;
    }
  };

  const handleRemoteClusterRequest = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const rawUrl = request.url ?? "";
    if ((!rawUrl.startsWith("/_kulo/cluster/") && rawUrl !== CLUSTER_NODE_STATUS_PATH) || rawUrl.includes("\\") || rawUrl.includes("?")) {
      response.writeHead(403, { connection: "close" }).end("Forbidden");
      return;
    }
    // Reject browser cross-site / cookie / proxy-forwarded requests on non-loopback cluster RPCs.
    if (
      request.headers.origin ||
      request.headers.cookie ||
      hasProxyHeaders(request) ||
      request.headers["sec-fetch-site"] === "cross-site"
    ) {
      response.writeHead(403, { connection: "close" }).end("Forbidden");
      return;
    }
    const routeKey = `${request.method ?? ""} ${rawUrl}`;
    if (!ALLOWED_REMOTE_CLUSTER_ROUTES.has(routeKey)) {
      response.writeHead(403, { connection: "close" }).end("Forbidden");
      return;
    }
    if (!isStandbyEnabled() || !standbyHost) {
      response.writeHead(403, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      response.end(JSON.stringify({ error: "当前设备未启用备用主机。", code: "standby_disabled" }));
      return;
    }
    const bodyBuf = request.method === "POST" ? await readBoundedBody(request, 64 * 1024) : Buffer.alloc(0);
    const authHeader = typeof request.headers[CLUSTER_AUTH_HEADER] === "string" ? request.headers[CLUSTER_AUTH_HEADER] : undefined;

    if (routeKey === "GET /_kulo/cluster/status" || routeKey === `GET ${CLUSTER_NODE_STATUS_PATH}`) {
      const auth = nonceGuard.verifyAndConsume({
        headerValue: authHeader,
        method: "GET",
        pathWithQuery: rawUrl,
        resolveSecret: (nodeId) => {
          if (standbyHost.isRevokedDevice(nodeId)) return undefined;
          return standbyHost.resolveClusterClientSecret(nodeId) ?? standbyHost.resolveClusterSyncSecret(nodeId);
        },
      });
      if (!auth.ok) {
        response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ error: "Unauthorized", code: auth.reason }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      response.end(JSON.stringify(buildLocalNodeStatus()));
      return;
    }

    if (routeKey === "POST /_kulo/cluster/prepare-promote") {
      const auth = nonceGuard.verifyAndConsume({
        headerValue: authHeader,
        method: "POST",
        pathWithQuery: rawUrl,
        body: bodyBuf,
        resolveSecret: (nodeId) => {
          if (standbyHost.isRevokedDevice(nodeId)) return undefined;
          return standbyHost.resolveClusterSyncSecret(nodeId);
        },
      });
      if (!auth.ok) {
        response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ error: "Unauthorized", code: auth.reason }));
        return;
      }
      let payload: { hubId?: string; epoch?: number; nodeId?: string; isPreferredPrimary?: boolean; leaseMs?: number };
      try { payload = JSON.parse(bodyBuf.toString("utf8")); }
      catch {
        response.writeHead(400, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify({ error: "无效的切主租约请求。" }));
        return;
      }
      if (!payload.hubId || payload.hubId !== currentConfig.cluster?.hubId || typeof payload.epoch !== "number" || payload.nodeId !== auth.nodeId) {
        response.writeHead(400, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify({ error: "切主租约参数不匹配。" }));
        return;
      }
      const requester: AuthorityTuple = {
        epoch: payload.epoch,
        isPreferredPrimary: payload.isPreferredPrimary === true,
        nodeId: auth.nodeId,
      };
      const now = Date.now();
      if (promoting) {
        const localTuple = myAuthorityTuple((currentConfig.cluster?.epoch ?? 1) + 1);
        if (compareAuthorityTuples(localTuple, requester) >= 0) {
          response.writeHead(409, { "content-type": "application/json", connection: "close" });
          response.end(JSON.stringify({ error: "本机具有更高优先级且正在切换为主机。", code: "promote_conflict" }));
          return;
        }
      }
      if (promoteLease && promoteLease.expiresAt > now && compareAuthorityTuples(promoteLease.holder, requester) > 0) {
        response.writeHead(409, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify({ error: "另一台更高优先级的备用主机已取得切主租约。", code: "promote_conflict" }));
        return;
      }
      promoteLease = { holder: requester, expiresAt: now + Math.min(Math.max(payload.leaseMs ?? 10_000, 2_000), 20_000) };
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      response.end(JSON.stringify({ granted: true, expiresAt: promoteLease.expiresAt }));
      return;
    }

    if (routeKey === "POST /_kulo/cluster/promote") {
      const auth = nonceGuard.verifyAndConsume({
        headerValue: authHeader,
        method: "POST",
        pathWithQuery: rawUrl,
        body: bodyBuf,
        resolveSecret: (nodeId) => {
          if (standbyHost.isRevokedDevice(nodeId)) return undefined;
          return standbyHost.resolveClusterClientSecret(nodeId);
        },
      });
      if (!auth.ok) {
        response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ error: "Unauthorized", code: auth.reason }));
        return;
      }
      try {
        const nextEpoch = (currentConfig.cluster?.epoch ?? 1) + 1;
        const change = await executeLocalPromotion({
          targetEpoch: nextEpoch,
          reason: "failover",
          requirePrimaryOffline: true,
        });
        scheduleAfterResponse(response, change.start);
        response.writeHead(202, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ ...change.receipt, epoch: nextEpoch }));
      } catch (error) {
        const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : 500;
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "promote_failed";
        response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : "切换为主机失败。", code }));
      }
      return;
    }

    if (routeKey === "POST /_kulo/cluster/handover-accept") {
      const auth = nonceGuard.verifyAndConsume({
        headerValue: authHeader,
        method: "POST",
        pathWithQuery: rawUrl,
        body: bodyBuf,
        resolveSecret: (nodeId) => {
          if (nodeId !== currentConfig.cluster?.primaryNodeId) return undefined;
          return currentConfig.standby?.syncToken;
        },
      });
      if (!auth.ok) {
        response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ error: "Unauthorized", code: auth.reason }));
        return;
      }
      let payload: { hubId?: string; targetEpoch?: number; finalGeneration?: number; primaryUrl?: string };
      try { payload = JSON.parse(bodyBuf.toString("utf8")); }
      catch {
        response.writeHead(400, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify({ error: "无效的交接请求。" }));
        return;
      }
      if (
        !currentConfig.cluster ||
        payload.hubId !== currentConfig.cluster.hubId ||
        typeof payload.targetEpoch !== "number" ||
        payload.targetEpoch <= currentConfig.cluster.epoch ||
        typeof payload.finalGeneration !== "number" ||
        !currentConfig.standby?.syncToken
      ) {
        response.writeHead(400, { "content-type": "application/json", connection: "close" });
        response.end(JSON.stringify({ error: "交接参数无效或纪元过期。" }));
        return;
      }
      try {
        const primaryNodeId = currentConfig.cluster.primaryNodeId;
        const primaryHub = currentConfig.cluster.hubs.find((entry) => entry.nodeId === primaryNodeId);
        const route = endpoints.handoverTarget(primaryNodeId, payload.primaryUrl);
        if (!route) throw new Error("没有可安全连接的主脑交接地址。");
        await standbyHost.syncForHandover({
          primaryUrl: route.origin,
          primaryNodeId,
          primarySpkiSHA256: route.spkiSHA256,
          ...(primaryHub?.identityPublicKey ? { primaryIdentityPublicKey: primaryHub.identityPublicKey } : {}),
          epoch: currentConfig.cluster.epoch,
          targetGeneration: payload.finalGeneration,
          syncToken: currentConfig.standby.syncToken,
        });
        const change = await executeLocalPromotion({
          targetEpoch: payload.targetEpoch,
          reason: "handover",
          requirePrimaryOffline: false,
        });
        // Await actual Hub startup completion before replying 200 so old primary only demotes once new primary is live!
        // Close listener response after replying 202 OR confirm activation; because startHub swaps this same server port,
        // reply 202 first and let old primary verify new primary is active on /_kulo/cluster/status.
        scheduleAfterResponse(response, change.start);
        response.writeHead(202, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ accepted: true, targetEpoch: payload.targetEpoch, transitionId: change.receipt.id }));
      } catch (error) {
        const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : 500;
        response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : "备用主机无法完成交接。" }));
      }
    }
  };

  const isSameHub = async (input: DeviceChatInvitation): Promise<boolean> => {
    if (input.spkiSHA256 !== undefined && input.spkiSHA256 !== activeTarget.spkiSHA256) return false;
    const sameOrigin = input.hubUrl === activeHub.origin;
    if (!sameOrigin && (!input.hubId || !agent.registered)) return false;
    let identity: Awaited<ReturnType<typeof authenticatedPeerHub>>;
    try { identity = await authenticatedPeerHub({ ...currentConfig, hubUrl: activeHub.origin }, sameOrigin ? 8_000 : 2_000, activeTarget.spkiSHA256); }
    catch (error) {
      if (!sameOrigin || (error && typeof error === "object" && "code" in error && error.code === "device_invitation_invalid")) return false;
      throw error;
    }
    if (sameOrigin && input.hubId && input.hubId !== identity.hubId) throw invalidDeviceInvitation();
    if (!sameOrigin && (identity.hubId !== input.hubId || !identity.hubUrls.includes(input.hubUrl))) return false;
    await probeSharedUi().catch(() => { throw deviceHostUnreachable(); });
    if (!agent.registered) throw deviceHostUnreachable();
    return true;
  };

  const server = http.createServer((request, response) => {
    // Hard socket-level boundary for non-loopback traffic (P0-9): never expose UI, static assets, or proxy routes.
    if (!isLoopbackSocket(request.socket.remoteAddress)) {
      void handleRemoteClusterRequest(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500, { connection: "close" }).end();
        else response.destroy();
      });
      return;
    }

    // Loopback cluster status / RPC also allowed when local loopback probes cluster endpoints directly (e.g. same-host tests).
    if ((request.url?.startsWith("/_kulo/cluster/") || request.url === CLUSTER_NODE_STATUS_PATH) && request.headers[CLUSTER_AUTH_HEADER]) {
      void handleRemoteClusterRequest(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500, { connection: "close" }).end();
        else response.destroy();
      });
      return;
    }

    const target = localPeerRequestTarget(request, port, activeHub);
    if (!target) {
      const permissions = request.url?.split("?", 1)[0] === "/api/devices"
        ? { canManageHub: false, canManageStandby: false, canManagePublicAccess: false, canSwitchRole: false } : {};
      response.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify({ error: "Forbidden", ...permissions }));
      return;
    }
    if (!target.pathname.startsWith("/api/") && !target.pathname.startsWith("/_kulo/") && !target.pathname.startsWith("/ws/") && !target.pathname.startsWith("/connect/")) {
      if (tryServeLocalWebAsset(options.webDistDir, target.pathname, request.method, response)) return;
    }
    if (request.method === "GET" && target.pathname === "/_kulo/peer-status") {
      if (!isAuthorizedLocal(request, target)) {
        response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({
        deviceId: currentConfig.deviceId,
        hubUrl: activeHub.origin,
        ready: initiallyReady && agent.registered && !readinessError,
        error: readinessError,
        pid: process.pid,
        cluster: buildLocalClusterStatus(),
      }));
      return;
    }
    if (request.method === "GET" && target.pathname === "/_kulo/instance") {
      const status = { role: "joined" as const, hubUrl: activeHub.origin, ready: initiallyReady && agent.registered && !readinessError, error: readinessError };
      const verified = !closed && (owner.proveLocalIdentity(request, response, status) ||
        options.runtimeOwner?.proveLocalIdentity(request, response, owner.authToken, status));
      response.writeHead(verified ? 200 : 403, { "cache-control": "no-store" }).end();
      return;
    }
    if (request.method === "GET" && target.pathname === "/api/health") {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ ok: true, version: KULO_VERSION }));
      return;
    }
    const isMediaSessionPost = request.method === "POST" && target.pathname === "/api/media/session";
    const localAuthorized = isMediaSessionPost
      ? isAuthorizedLocalBearer(request) && isLocalControl(request)
      : isAuthorizedLocal(request, target);
    const mediaRead = !localAuthorized ? mediaSessions.resolveForRead(request, target.pathname, activeHub.origin, hubScope()) : undefined;
    if (target.pathname.startsWith("/api/") && !localAuthorized && !mediaRead) {
      response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if (["/api/devices/join", "/api/devices/leave", "/api/devices/role-transition", "/api/devices/cluster-status", "/api/devices/promote"].includes(target.pathname) && !isLocalControl(request)) {
      response.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ error: "请在本机操作设备连接。" }));
      return;
    }
    if (request.method === "GET" && target.pathname === "/api/devices/cluster-status") {
      const localStatus = buildLocalClusterStatus();
      if (!localStatus.primaryOnline) {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify(localStatus));
        return;
      }
      void (async () => {
        let merged = localStatus;
        try {
          const upstreamRes = await fetchPeerHub(new URL("/api/devices/cluster-status", activeHub), {
            method: "GET",
            redirect: "error",
            headers: { authorization: `Bearer ${currentConfig.clientToken}` },
            signal: AbortSignal.timeout(3_000),
          }, activeTarget.spkiSHA256, activeTarget.nodeId);
          if (upstreamRes.ok) {
            const upstream = await upstreamRes.json() as Partial<ClusterLocalStatusView>;
            merged = {
              ...localStatus,
              ...(upstream.failbackOffer ? { failbackOffer: upstream.failbackOffer } : {}),
              ...(!localStatus.conflictBackupNotice && upstream.conflictBackupNotice
                ? { conflictBackupNotice: upstream.conflictBackupNotice }
                : {}),
            };
          }
        } catch {
          // Non-fatal: keep local status view if upstream status probe fails.
        }
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify(merged));
      })();
      return;
    }
    if (request.method === "DELETE" && target.pathname === "/api/devices/cluster-conflict-notice") {
      if (!isLocalControl(request)) {
        response.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: "请在本机操作设备连接。" }));
        return;
      }
      standbyHost?.clearConflictNotice?.();
      if (!agent.registered || readinessError) {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      // Fall through to proxy DELETE to upstream Hub so Hub's notice is also cleared.
    }
    if (request.method === "POST" && target.pathname === "/api/devices/promote") {
      void (async () => {
        const raw = await readBoundedBody(request, 32 * 1024);
        let body: { targetNodeId?: unknown } = {};
        if (raw.length > 0) {
          try { body = JSON.parse(raw.toString("utf8")); }
          catch { throw Object.assign(new Error("切换请求格式无效。"), { status: 400 }); }
        }
        const targetNodeId = typeof body.targetNodeId === "string" && body.targetNodeId.trim()
          ? body.targetNodeId.trim()
          : currentConfig.deviceId;
        if (targetNodeId === currentConfig.deviceId) {
          const header = request.headers["x-kulo-transition-id"];
          const transitionId = typeof header === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(header) ? header : undefined;
          const change = await executeLocalPromotion({
            reason: "failover",
            requestedId: transitionId,
            requirePrimaryOffline: false,
          });
          startAfterResponse(response, change);
          return;
        }
        const switched = await executeRemotePromotion(targetNodeId);
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ delegated: true, targetNodeId, status: "ready", targetRole: "joined", epoch: switched.epoch, hubUrl: switched.url }));
      })().catch((error: unknown) => {
        const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : 500;
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
        response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : "切换主机失败。", code }));
      });
      return;
    }
    if (request.method === "GET" && target.pathname === "/api/devices/role-transition") {
      const change = roleTransitions.lookup(target.searchParams.get("id") ?? "");
      response.writeHead(change ? 200 : 404, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(change ?? { error: "未找到这次运行模式切换。" }));
      return;
    }
    if (request.method === "POST" && target.pathname === "/api/devices/leave") {
      if (!canSwitchRole) {
        response.writeHead(409, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: "当前运行模式不支持在线退出主机。" }));
        return;
      }
      try {
        const header = request.headers["x-kulo-transition-id"];
        const change = roleTransitions.leave(currentConfig, typeof header === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(header) ? header : undefined);
        mediaSessions.invalidateAll();
        startAfterResponse(response, change);
      } catch (error) {
        response.writeHead(409, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : "当前无法切换运行模式。" }));
      }
      return;
    }
    if (request.method === "POST" && target.pathname === "/api/devices/join") {
      void (async () => {
        const { input, force, rootDir } = await readPeerJoin(request);
        if ([`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(input.hubUrl)) {
          throw Object.assign(new Error("无法将设备接入自己的本机入口。"), { status: 400 });
        }
        const header = request.headers["x-kulo-transition-id"];
        const id = typeof header === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(header) ? header : undefined;
        const checkTasks = async () => {
          if (!force && agent.hasActiveExecution) throw Object.assign(new Error("本机正在执行任务，切换主机会中断执行。"), { code: "local_tasks_running" });
        };
        const change = roleTransitions.join(input, checkTasks, id, rootDir ?? currentConfig.rootDir, { config: currentConfig, isSameHub: () => isSameHub(input) });
        mediaSessions.invalidateAll();
        startAfterResponse(response, change);
      })().catch((error: unknown) => {
        const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : 500;
        const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
        response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: status < 500 && error instanceof Error ? error.message : "无法处理设备接入请求。", code }));
      });
      return;
    }
    if (request.method === "GET" && target.pathname === "/api/devices") {
      const local = isLocalControl(request);
      const upstreamUrl = new URL(target.toString());
      upstreamUrl.searchParams.delete("token");
      void (async () => {
        try {
          const upstreamRes = await fetchPeerHub(upstreamUrl, {
            method: "GET",
            redirect: "error",
            headers: { authorization: `Bearer ${currentConfig.clientToken}` },
            signal: AbortSignal.timeout(5_000),
          }, activeTarget.spkiSHA256, activeTarget.nodeId);
          if (upstreamRes.ok) {
            const data = await upstreamRes.json() as DeviceInterconnectionView;
            response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
            response.end(JSON.stringify({
              ...data,
              currentDeviceKnown: local,
              canSwitchRole: canSwitchRole && local,
              canManageHub: Boolean(data.canManageHub) && local,
              canManageStandby: Boolean(data.canManageStandby) && local,
              canManagePublicAccess: Boolean(data.canManagePublicAccess) && local,
            }));
            return;
          }
          if (upstreamRes.status === 401 || upstreamRes.status === 403) {
            mediaSessions.invalidateAll();
            response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
            response.end(JSON.stringify(offlineJoinedView("主机已移除此设备或已关闭设备互联，请断开连接以恢复独立运行。", local)));
            return;
          }
          response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          response.end(JSON.stringify(offlineJoinedView(`主机响应异常（HTTP ${upstreamRes.status}），可重试或断开连接恢复独立运行。`, local)));
        } catch {
          response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          response.end(JSON.stringify(offlineJoinedView(readinessError ?? `无法连接主机 ${activeHub.origin}，请检查主机是否在线或断开连接恢复独立运行。`, local)));
        }
      })();
      return;
    }
    proxyPeerHttpRequest({
      request,
      response,
      target,
      activeHub,
      clientToken: currentConfig.clientToken,
      httpAgent,
      httpsAgent: httpsRoute.agent, pinnedHttpsRoute: httpsRoute,
      activeSpkiSHA256: activeTarget.spkiSHA256 === currentConfig.hubSpkiSHA256 ? secureRoutes.pairedPushPin : undefined,
      activeUpstreams,
      hubScope: hubScope(),
      proxyConnectTimeoutMs,
      mediaSessions,
      mediaRead,
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  server.on("upgrade", (request, socket, head) => {
    // Hard socket-level boundary (P0-9): Standby never accepts remote WebSocket upgrades.
    if (!isLoopbackSocket(request.socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    const target = localPeerRequestTarget(request, port, activeHub);
    const allowedSocketPath = target && (
      target.pathname === "/ws/client" ||
      target.pathname === "/ws/computer-preview" ||
      /^\/api\/voice\/calls\/[^/]+\/socket$/.test(target.pathname)
    );
    if (!target || !allowedSocketPath) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!isAuthorizedLocal(request, target)) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }
    browserSockets.forward(request, socket, head, target, currentConfig.clientToken,
      target.protocol === "https:" && activeTarget.spkiSHA256 ? httpsRoute.agent : undefined);
  });

  const protectedPaths = Array.from(new Set([
    path.dirname(resolvedConfigPath),
    ...(options.protectedPaths ?? []).map((entry) => path.resolve(entry)),
  ]));

  // Construct KuloEnvAgent before binding the port so invalid workspace configs never leak a listening socket;
  // `agent.start()` runs only AFTER `server.listen()` resolves so `getListenPort()` always reports the bound port.
  agent = new KuloEnvAgent({
    hubUrl: peerWsUrl(activeHub.origin, "/ws/env"),
    spkiSHA256: activeTarget.spkiSHA256,
    getMobileSpkiSHA256: () => {
      lastRegistrationPin = standbyTls.getMobileSpkiSHA256() ??
        (options.getMobileSpkiSHA256 ? options.getMobileSpkiSHA256() : options.mobileSpkiSHA256);
      return lastRegistrationPin;
    },
    selectTransport: async (signal) => {
      await standbyTls.prepare();
      signal.throwIfAborted();
      const target = await endpoints.selectPrimaryRoute(signal);
      signal.throwIfAborted();
      installRoute(target);
      dialGeneration = endpoints.cooldown.networkGeneration;
      return { wsUrl: peerWsUrl(target.origin, "/ws/env"), spkiSHA256: target.spkiSHA256 };
    },
    onTransportFailure: (wsUrl) => {
      if (dialGeneration === endpoints.cooldown.networkGeneration && wsUrl === peerWsUrl(activeHub.origin, "/ws/env")) {
        endpoints.cooldown.recordFailure(activeHub.origin);
      }
    },
    envId: currentConfig.deviceId,
    name: currentConfig.name,
    rootDir: currentConfig.rootDir,
    authToken: currentConfig.envToken,
    protectedPaths,
    getListenPort: () => (port > 0 ? port : undefined),
    warmStandbyCapable: Boolean(standbyHost),
    getClusterEpoch: () => currentConfig.cluster?.epoch,
    getStandbyPublicKey: () => standbyHost?.getStandbyPublicKey(),
    getIdentityPublicKey: () => standbyHost?.getIdentityPublicKey(),
    onHubRegistration: (metadata) => applyPeerUpdate(() => {
      const previousScope = hubScope();
      const expectedHubId = peerScopeHubId(currentConfig);
      if (metadata.hubId && expectedHubId && metadata.hubId !== expectedHubId) return;
      persistConfigUpdate((prev) => ({ ...prev, ...metadata }));
      if (createProfileOnRegistration) {
        saveNewRegisteredPeerConfig(currentConfig, resolvedConfigPath);
        createProfileOnRegistration = false;
      }
      mediaSessions.bindHubScope(previousScope, hubScope());
      refreshRegisteredRoute(metadata.hubSpkiSHA256);
    }),
    onRelayConfig: (directive) => {
      if (closed) return;
      if (!relay) {
        if (!directive.enabled) {
          void publicIngress?.releaseIdleListener().catch(logRelayError);
          agent.sendRelayStatus({ configRevision: directive.configRevision, state: "stopped", activeConnections: 0 });
          return;
        }
        publicIngress ??= new PublicIngressManager({ stateDir: path.dirname(resolvedConfigPath), onLog: options.onLog });
        const server: RelayServer = new RelayServer({
          publicIngress, getWsRelayTarget,
          onStatusChange: (report) => { if (!closed && relay === server) agent.sendRelayStatus(report); },
        });
        relay = server;
      }
      void relay.applyConfig(directive).catch(logRelayError);
      if (directive.enabled) queueMicrotask(() => {
        const next = endpoints.relayControlTarget(activeTarget.nodeId);
        if (next && next.origin !== activeHub.origin) applyPeerUpdate(() => switchRouteOrigin(next.origin, next.spkiSHA256));
      });
    },
    onClusterTopology: (topology) => {
      if (isClusterTopology(topology)) applyPeerUpdate(() => applyClusterTopology(topology));
    },
    onStandbyAuth: (standby) => {
      if (!standbyHost) return;
      if (!standby.enabled) {
        void revokeLocalStandby("standby_disabled");
        return;
      }
      const activate = (pub: string, idPub?: string) => {
        persistConfigUpdate((prev) => ({
          ...prev,
          standby: {
            enabled: true,
            syncToken: standby.syncToken,
            publicKey: pub,
            ...(idPub ? { identityPublicKey: idPub } : {}),
          },
        }));
        scheduleRebindListener("0.0.0.0");
        buildStandbyConfigForBridge();
      };
      const cachedPub = standbyHost.getStandbyPublicKey();
      if (cachedPub) {
        activate(cachedPub, standbyHost.getIdentityPublicKey());
      } else {
        void standbyHost.ensureSyncKeys()
          .then(({ standbyPublicKey, identityPublicKey }) => activate(standbyPublicKey, identityPublicKey))
          .catch(() => { /* retry on next register */ });
      }
    },
    onSyncAvailable: (notice) => {
      if (isStandbyEnabled()) standbyHost?.notifySyncAvailable(notice);
    },
    onStandbyWipe: (reason) => {
      void revokeLocalStandby(reason);
    },
    onClusterHandover: (directive) => {
      handleClusterHandoverDirective(directive);
    },
    onConnectionStateChange: (registered) => {
      if (registered) {
        consecutivePrimaryProbeFailures = 0;
        awakeOfflineSince = undefined;
        failoverOffer = undefined;
      } else secureRoutes.cancel();
    },
    ...(options.heartbeatIdleMs !== undefined ? { heartbeatIdleMs: options.heartbeatIdleMs } : {}),
    ...(options.heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs: options.heartbeatTimeoutMs } : {}),
    onLog: options.onLog,
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? currentConfig.localPort ?? 7788, listenHost, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法启动本机 Kulo 访问入口。");
  port = address.port;
  // A standby rebinds this same loopback port. Its discovery markers belong to the peer lifetime.
  let unpublishRuntime: (() => void) | undefined;
  try {
    owner.publish(address);
    unpublishRuntime = options.runtimeOwner?.publish(address);
  } catch (error) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }

  if (standbyHost) {
    try {
      await standbyHost.ensureSyncKeys();
    } catch {
      // Keychain may be temporarily locked; keys will be loaded when unlocked
    }
  }
  if (isStandbyEnabled()) {
    buildStandbyConfigForBridge();
  }

  const recordReadinessError = (error: unknown) => {
    const message = error instanceof Error ? error.message : "设备连接失败。";
    if (readinessError !== message) options.onLog?.(message);
    readinessError = message;
  };
  const probeSharedUi = (): Promise<void> => {
    if (readinessProbe) return readinessProbe;
    const probe = verifyPeerSharedUi(port, owner.authToken);
    readinessProbe = probe;
    void probe.then(() => {
      readinessProbe = undefined;
      initiallyReady = true;
      readinessError = undefined;
      retryAttempt = 0;
    }, (error: unknown) => {
      readinessProbe = undefined;
      recordReadinessError(error);
      if (closed) return;
      const delay = Math.min(15_000, 1_000 * 2 ** Math.min(retryAttempt++, 4));
      readinessRetry = setTimeout(() => {
        readinessRetry = undefined;
        void probeSharedUi();
      }, delay);
      readinessRetry.unref();
    });
    return probe;
  };

  const upgrades = startPeerUpgradeChecks(async (signal) => {
    const previous = await secureRoutes.sync(signal);
    if (!previous || signal.aborted || activeTarget !== previous) return;
    const next = await endpoints.probeBetterRoute(signal);
    if (!signal.aborted && activeTarget === previous && (!next || !tryUpgrade(next))) refreshStandbyRegistration();
  }, options.upgradeCheckIntervalMs);
  const clusterMonitorTimer = setInterval(() => {
    if (closed || probeInFlight) return;
    probeInFlight = runClusterMonitorSweep().finally(() => { probeInFlight = undefined; });
  }, probeIntervalMs);
  clusterMonitorTimer.unref();

  const ready = agent.start().then(probeSharedUi);
  ready.catch((error: unknown) => {
    if (!closed) recordReadinessError(error);
  });

  let closing: Promise<void> | undefined;
  function closePeer(): Promise<void> {
    closing ??= (async () => {
      closed = true;
      secureRoutes.cancel();
      mediaSessions.invalidateAll();
      upgrades.close();
      clearInterval(clusterMonitorTimer);
      if (readinessRetry) clearTimeout(readinessRetry);
      await listenerTransition.catch(() => {});
      for (const req of [...activeUpstreams]) req.destroy();
      httpAgent.destroy();
      httpsRoute.agent.destroy();
      browserSockets.close();
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      const results = await Promise.allSettled([
        standbyHost?.close(),
        standbyTls.pending,
        (async () => {
          if (promoting && options.publicIngress) await relay?.handOffToHub();
          else await relay?.close({ keepListening: true });
          if (!options.publicIngress) await publicIngress?.stop();
        })(),
        agent.stop(),
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
      ]);
      try { unpublishRuntime?.(); } finally { owner.close(); }
      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    })();
    return closing;
  }

  function probeConnection(): void {
    if (closed) return;
    const now = Date.now();
    resumeGraceUntil = Math.max(resumeGraceUntil, now + resumeGraceMs);
    lastTickAt = now;
    consecutivePrimaryProbeFailures = 0;
    awakeOfflineSince = undefined;
    failoverOffer = undefined;
    endpoints.networkChanged();
    agent.probeConnection();
    void upgrades.probe(true);
    if (!initiallyReady || readinessError) {
      if (readinessRetry) {
        clearTimeout(readinessRetry);
        readinessRetry = undefined;
      }
      retryAttempt = 0;
      void probeSharedUi();
    }
  }

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    get authToken() { return owner.authToken; },
    ready,
    probeConnection,
    switchHub: switchPrimaryNode,
    switchRouteOrigin,
    getActiveHubUrl: () => activeHub.origin,
    probeUpgradeNow: () => upgrades.probe(),
    close: closePeer,
  };
}

export async function runInstalledPeer(configPath = getPeerConfigPath()): Promise<DevicePeerRuntime> {
  const config = readPeerConfig(configPath);
  if (!config) throw new Error("尚未加入主脑，请先运行设备接入命令。");
  return startDevicePeer(config, { configPath, onLog: (message) => console.log(message) });
}

export { renderPeerInstaller } from "./peer-installer.js";
