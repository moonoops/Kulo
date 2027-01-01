import { lookup as dnsLookup } from "node:dns/promises";
import type http from "node:http";
import { URL } from "node:url";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { ClusterFenceMonitor, archiveDivergedHubForConflict, type ClusterPaths } from "../cluster-lifecycle.js";
import { ClusterSyncHttpError, ClusterSyncService, ensureLocalClusterKeys } from "../cluster-sync.js";
import { syncTlsIdentityToVault } from "../cluster-tls-identity.js";
import { compact } from "../core/validation.js";
import { DeviceConnectionError, type DeviceInterconnectionManager } from "../devices.js";
import { deviceUpdateOwner } from "../device-update-owner.js";
import { DeviceUpdateCoordinator } from "../device-updates.js";
import { StandbyUpgrades } from "../standby-upgrade.js";
import type { KuloHub } from "../hub.js";
import { MobileConnector } from "../mobile-connector.js";
import { clusterEndpointCandidates, isDirectMobileEndpoint } from "../public-endpoint-candidates.js";
import { PublicEndpointsService, RelayHubBridge } from "../public-endpoints.js";
import { VoiceEdgeCoordinator } from "../voice-edge-coordinator.js";
import type { KuloHubServerOptions } from "../server.js";
import { isTicketUnfinished } from "../state.js";
import {
  hasProxyForwardingHeaders, isDirectLocalHttpRequest, isLoopbackSocketAddress,
  matchSecret, resolveHttpRequestOrigin, resolveHubRequestAuthority,
} from "./authority.js";
import { errMsg, onResponseClosed } from "./context.js";
import type { MobileTransportObservation } from "../mobile-presence.js";
import { ConnectorTransports } from "./connector-transport.js";
import * as clusterRoutes from "./devices-cluster-routes.js";
import { ClusterHandover, preparePrimaryDemotion } from "./cluster-handover.js";
import type { DeviceSshRuntime } from "./device-ssh-routes.js";

const NON_RETRYABLE = new Set(["connector_closed", "connector_not_built", "connector_listener_state_invalid", "connector_listener_changed"]);
const REMOTE_ACTIVE = new Set(["running", "queued", "blocked", "pausing", "waiting"]);

export interface HubServerState {
  host: string; port: number; closing: boolean; sshRuntime?: DeviceSshRuntime;
  isCloudP2pEnabled: () => boolean;
  resolvePrincipalForClient: (clientId?: string) => string;
  startMobileUpstream: () => Promise<string>;
  scheduleListenerTransition: (desiredHost: string) => void;
  onInterconnectionDisabled: () => Promise<void>;
  onDeviceRemoved: (id: string, unlinkedWatches: Set<string>) => Promise<void>;
}

export function createClusterServerRuntime(
  hub: KuloHub, devices: DeviceInterconnectionManager, authToken: string, clusterPaths: ClusterPaths,
  roleTransitions: E.DeviceRoleTransitions, publicIngress: E.PublicIngressManager,
  serverOptions: KuloHubServerOptions, state: HubServerState,
  onProtectedOriginsChanged?: () => void,
) {
  let clusterKeys: E.ClusterNodeKeyMaterial | null = null;
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  let restoreAttempt = 0;

  const clusterNonceGuard = new E.ClusterNonceGuard();
  const peerRouteUpdates = clusterRoutes.createPeerRouteUpdates();
  const isClusterActive = () => devices.hasRemoteStandbys() || devices.localNodeId !== "local";
  const localOrigin = () => `http://127.0.0.1:${state.port}`;
  const buildTopology = (origin = localOrigin()) => devices.buildClusterTopology(state.port, origin);
  const reportPublicError = (e: unknown) => console.error("[PublicAccess]", hub.connectionManager.redact(String(e)));

  const ensurePrimaryClusterKeys = async () => (clusterKeys ??= await ensureLocalClusterKeys({
    dataDir: clusterPaths.dataDir, hubStateDir: clusterPaths.hubStateDir,
    standbyDir: clusterPaths.standbyDir, keyStore: serverOptions.clusterKeyStore,
  }));

  const persistPrimaryClusterMembership = (origin = localOrigin(), topology?: P.ClusterTopology) => {
    if (!isClusterActive() || devices.localNodeId === "local") return;
    const selfRec = devices.getSelfDeviceRecord();
    try {
      E.saveClusterMembership(clusterPaths.clusterMembershipPath, compact({
        version: 1 as const, hubId: devices.hubId, nodeId: devices.localNodeId, myRole: "primary" as const,
        epoch: devices.clusterEpoch, primaryNodeId: devices.primaryNodeId, preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
        selfTokens: selfRec?.syncToken ? { envToken: selfRec.envToken, clientToken: selfRec.clientToken, syncToken: selfRec.syncToken } : undefined,
        hubs: topology?.hubs ?? buildTopology(origin).hubs, updatedAt: Date.now(),
      }));
    } catch (error) {
      console.error("[Cluster] persist cluster-membership failed:", errMsg(error));
    }
  };

  const clusterSync = new ClusterSyncService({
    stateDir: hub.config.stateDir, getHubId: () => devices.hubId,
    getPrimaryNodeId: () => devices.primaryNodeId, getClusterEpoch: () => devices.clusterEpoch,
    hasRemoteStandbys: () => devices.hasRemoteStandbys(), getEffectiveIdentityDir: () => hub.getEffectiveIdentityDir(),
    backupSqliteDb: (name, dest) => hub.backupSyncSqlite(name, dest),
    getBuiltinMemoryMeta: () => hub.memoryRuntime.builtinMemory.getClusterMeta(),
    getHealthMeta: () => hub.appleHealth.getClusterMeta(),
    readVaultEntries: async () => (await hub.connectionManager.localVault?.entries()) ?? [],
    getSenderKeys: () => {
      if (!clusterKeys) throw new ClusterSyncHttpError(503, "cluster_keys_unavailable", "主机同步密钥尚未就绪。");
      return clusterKeys;
    },
    resolveStandbyPublicKey: (id) => devices.getStandbyRecord(id)?.standbyPublicKey,
    notifySyncAvailable: (generation, vaultRevision) => {
      const p = { epoch: devices.clusterEpoch, generation, dbRevision: generation, ledgerRevision: generation, vaultRevision, filesRevision: generation, uploadsRevision: generation };
      for (const s of devices.listRemoteStandbys()) hub.envManager.notifySyncAvailable(s.id, p);
    },
    ...compact({ debounceMs: serverOptions.clusterSyncDebounceMs, maxDelayMs: serverOptions.clusterSyncMaxDelayMs }),
  });
  hub.setOnClusterDirty((kind, opts) => clusterSync.markDirty(kind, opts), () => devices.hasRemoteStandbys());
  devices.setOnWrite(() => {
    clusterSync.markDirty("files");
    onProtectedOriginsChanged?.();
  });
  hub.setClusterCloseHook(() => clusterSync.close());

  const cancelMobileConnectorRestore = () => {
    clearTimeout(restoreTimer);
    restoreTimer = undefined;
    restoreAttempt = 0;
  };
  let publicEndpoints!: PublicEndpointsService;
  const shouldRunMobileConnector = () => !state.closing && devices.enabled && (
    devices.hasMobileClients() || devices.hasPairedComputers() || devices.hasPublicOrRelayAccessConfigured() ||
    Boolean(publicEndpoints?.isLocalAutoIpv6Eligible()) ||
    relayBridge.hasConnectedRelays() || state.isCloudP2pEnabled()
  );
  const scheduleMobileConnectorRestore = (delayMs?: number) => {
    if (!shouldRunMobileConnector() || restoreTimer) return;
    const waitMs = delayMs ?? Math.min(30_000, 2_000 * 2 ** Math.min(restoreAttempt, 4));
    restoreAttempt++;
    restoreTimer = setTimeout(() => {
      restoreTimer = undefined;
      restoreMobileConnector();
    }, waitMs);
    restoreTimer.unref?.();
  };
  const restoreMobileConnector = () => {
    if (!shouldRunMobileConnector()) return;
    clearTimeout(restoreTimer);
    restoreTimer = undefined;
    return mobileConnector.ensure()
      .then(() => { restoreAttempt = 0; })
      .catch((error: unknown) => {
        if (!shouldRunMobileConnector()) return;
        const code = error instanceof DeviceConnectionError ? error.code : undefined;
        console.error("恢复手机安全连接失败:", errMsg(error));
        if (!code || !NON_RETRYABLE.has(code)) scheduleMobileConnectorRestore();
      });
  };

  const mobileConnector = new MobileConnector({
    stateDir: hub.config.stateDir, hubId: devices.hubId, upstream: state.startMobileUpstream,
    options: serverOptions.mobileConnector, onUnexpectedExit: () => scheduleMobileConnectorRestore(1_000),
    onEndpointsChanged: (status) => {
      if (state.closing || !devices.enabled) return;
      devices.recordLocalMobileSpkiSHA256(status.spkiSHA256, status.candidates);
      onProtectedOriginsChanged?.();
      peerRouteUpdates.notify();
      if (isClusterActive()) broadcastClusterTopology();
      void Promise.all([publicEndpoints.syncLocalPublicIngress(status), publicEndpoints.syncAllRelays(status)]).catch(reportPublicError);
    },
  });

  const transports = new ConnectorTransports();
  const sshHostIpFamilies = new Map<string, P.IpFamily>();
  const sshHostPending = new Set<string>();
  const observeSshIpFamily = (host: string | undefined): P.IpFamily | undefined => {
    if (!host) return undefined;
    const direct = P.ipFamilyOf(host);
    if (direct) return direct;
    const cached = sshHostIpFamilies.get(host);
    if (cached) return cached;
    if (!sshHostPending.has(host)) {
      sshHostPending.add(host);
      void dnsLookup(host).then((res) => {
        const fam: P.IpFamily | undefined = res.family === 6 ? "ipv6" : res.family === 4 ? "ipv4" : undefined;
        if (fam) sshHostIpFamilies.set(host, fam);
      }).catch(() => {}).finally(() => { sshHostPending.delete(host); });
    }
    return undefined;
  };
  const relayBridge = new RelayHubBridge({
    onRelayForward: (socket, id, meta) => transports.track(socket, id, meta?.ipFamily, meta?.relayIpFamily),
    getRelayBackhaulIpFamily: (req) => {
      if (isMobileConnector(req)) return transportEvidence(req).ipFamily;
      const norm = req.socket?.remoteAddress ? P.normalizeIp(req.socket.remoteAddress) : undefined;
      return norm && norm !== "127.0.0.1" && norm !== "::1" ? P.ipFamilyOf(norm) : undefined;
    },
    devices, getLocalConnectorPort: () => mobileConnector.activeListenPort,
    isRelayAllowed: (id) => {
      const cfg = devices.getNodePublicAccess(id);
      return Boolean(cfg?.enabled) && cfg?.allowRelay !== false;
    },
  });

  const rawDeviceView = (origin = localOrigin(), id = devices.localNodeId) => {
    const view = devices.view(state.port, origin, id);
    if (!view.enabled) return view;
    // Recognize pinned invitations from this Hub without starting a listener on reads.
    for (const entry of mobileConnector.activeStatus?.candidates ?? []) {
      if (entry.route !== "lan" || !isDirectMobileEndpoint(entry) || view.hubUrls.includes(entry.origin)) continue;
      if (P.classifyIpAddress(new URL(entry.origin).hostname) === "lan") view.hubUrls.push(entry.origin);
    }
    return view;
  };
  publicEndpoints = new PublicEndpointsService({
    onPublicForward: (socket, meta) => transports.track(socket, undefined, meta?.clientIpFamily, undefined, meta?.clientAddress),
    devices, env: hub.envManager, connector: mobileConnector, ingress: publicIngress, getDeviceView: rawDeviceView,
    getClusterTopology: () => (isClusterActive() ? buildTopology() : undefined),
    getSshConnectionHost: serverOptions.getSshConnectionHost ?? ((id) => {
      const cred = hub.connectionManager.getConnectionRecord(id);
      return cred?.kind === "ssh" && cred.status === "verified" ? cred.host : undefined;
    }),
    getLocalSshHost: (deviceId) => devices.findSshResolvedHost(deviceId),
  });
  const voiceEdge = new VoiceEdgeCoordinator({
    env: hub.envManager,
    listCandidates: () => publicEndpoints.listVoiceEdgeCandidates(),
  });
  hub.envManager.setVoiceEdgeHandlers(voiceEdge.envHandlers);
  hub.voiceCalls.setVoiceEdgeCoordinator(voiceEdge);

  const remoteRelay = (ip: string, port: number) => publicEndpoints.relayForwardForSocket(ip, port);
  const peerHubRoutes = (): Pick<P.DevicePeerConfig, "hubSpkiSHA256" | "hubEndpoints"> => {
    const transport = mobileConnector.activeStatus ?? (shouldRunMobileConnector() ? devices.savedMobileConnectorTransport : undefined);
    if (!transport) return { hubSpkiSHA256: devices.localMobileSpkiSHA256, hubEndpoints: [] };
    const { spkiSHA256, candidates } = publicEndpoints.buildMobileMetadata(transport);
    return { hubSpkiSHA256: spkiSHA256, hubEndpoints: clusterEndpointCandidates(candidates) };
  };

  const broadcastClusterTopology = () => {
    const topology = buildTopology();
    const primary = topology.hubs.find((n) => n.nodeId === topology.primaryNodeId);
    if (primary) primary.endpoints = peerHubRoutes().hubEndpoints;
    persistPrimaryClusterMembership(undefined, topology);
    hub.envManager.broadcastClusterTopology(topology);
  };

  hub.envManager.setClusterHandlers({
    getRegistrationPayload: (envId) => {
      const paired = devices.isActivePairedPrincipal(envId);
      const clustered = isClusterActive();
      if (!paired && !clustered) return;
      const standby = devices.getStandbyRecord(envId);
      return compact({
        cluster: clustered ? buildTopology() : undefined,
        ...(paired ? { hubId: devices.hubId, ...peerHubRoutes() } : {}),
        standby: standby?.syncToken ? { enabled: true as const, syncToken: standby.syncToken } : undefined,
      });
    },
    onSyncStatus: (envId, status) => {
      devices.updateStandbySyncStatus(envId, status);
      handover.observe(envId, status);
      const target = hub.memoryRuntime.builtinMemory.getClusterMeta().clearTargetEpoch;
      const ok = devices.hasRemoteStandbys() && devices.listRemoteStandbys().every((s) => {
        const st = devices.getStandbySyncStatus(s.id);
        return st?.state === "synced" && st.syncedGeneration !== undefined && clusterSync.getClearEpochForGeneration(st.syncedGeneration) >= target;
      });
      if (ok) hub.memoryRuntime.builtinMemory.setReplicaClearConfirmed(true);
    },
    onPeerRegistered: (envId, descriptor) => {
      handover.observe(envId);
      if (devices.getStandbyRecord(envId)) {
        const prior = devices.getStandbySyncStatus(envId);
        devices.updateStandbySyncStatus(envId, { state: "pending", syncedAt: prior?.syncedAt, canPromote: false });
      }
      devices.observeRegisteredEnv(descriptor);
      deviceUpdates.observePeerRegistered(envId, descriptor);
      void publicEndpoints.onPeerRegistered(envId).catch(reportPublicError);
      if (!isClusterActive()) return;
      broadcastClusterTopology();
      if (devices.getStandbyRecord(envId)) {
        void ensurePrimaryClusterKeys().then(() => clusterSync.triggerBaseline()).catch((e) => console.error("[ClusterSync] standby connect baseline failed:", errMsg(e)));
      }
    },
    onRelayStatus: (id, report) => {
      const forwards = publicEndpoints.onRelayStatus(id, report);
      if (forwards?.length) transports.confirmRelays(forwards, remoteRelay);
    },
    onRemoteUpdateStatus: (envId, status) => deviceUpdates.observeRemoteUpdateStatus(envId, status),
  });

  const buildClusterClientSummary = (): P.ClusterClientSummary | undefined => !isClusterActive() ? undefined : {
    hubId: devices.hubId, epoch: devices.clusterEpoch, primaryNodeId: devices.primaryNodeId,
    preferredPrimaryNodeId: devices.preferredPrimaryNodeId,
    isPreferredPrimary: devices.primaryNodeId === devices.preferredPrimaryNodeId,
    standbyCount: devices.listRemoteStandbys().length,
  };

  const fenceInterval = serverOptions.clusterFenceIntervalMs ?? 15_000;
  const fenceMonitor: ClusterFenceMonitor = new ClusterFenceMonitor(compact({
    getHubId: () => devices.hubId, getLocalNodeId: () => devices.localNodeId, getLocalEpoch: () => devices.clusterEpoch,
    getLocalPrimaryNodeId: () => devices.primaryNodeId, getPreferredPrimaryNodeId: () => devices.preferredPrimaryNodeId,
    getSelfClientToken: () => devices.getSelfDeviceRecord()?.clientToken,
    getRemoteClusterHubs: () => (isClusterActive() ? buildTopology().hubs : []),
    onPrimaryCheck: () => handover.checkFailback(fenceInterval),
    onHigherAuthorityDetected: async ({ activePrimaryUrl, status }: { activePrimaryUrl: string; status: P.ClusterNodeStatus }) => {
      if (state.closing || !roleTransitions.canJoin) return;
      const primaryNodeId = status.primaryNodeId ?? status.nodeId;
      const demotion = preparePrimaryDemotion({
        devices, hub, roleTransitions, clusterPaths, topology: buildTopology(), epoch: status.epoch, primaryNodeId,
        preferredPrimaryNodeId: status.preferredPrimaryNodeId ?? devices.preferredPrimaryNodeId,
        primaryUrl: activePrimaryUrl, peerRootDir: serverOptions.peerRootDir,
      });
      if (!demotion) return;
      hub.beginHandoverBarrier(null);
      syncTlsIdentityToVault(clusterPaths.hubStateDir, clusterPaths.dataDir, devices.hubId);
      archiveDivergedHubForConflict(clusterPaths, { remoteEpoch: status.epoch, remotePrimaryNodeId: primaryNodeId, remotePrimaryName: status.name });
      fenceMonitor.stop();
      try {
        demotion.saveMembership();
        await clusterSync.close();
      } finally {
        void demotion.change.start();
      }
    },
    intervalMs: fenceInterval,
  }));

  const isMobileConnector = (req: http.IncomingMessage): boolean => {
    const supplied = req.headers["x-kulo-connector"] ?? req.headers["x-moco-connector"];
    return isLoopbackSocketAddress(req.socket.remoteAddress) && typeof supplied === "string" && matchSecret(supplied, mobileConnector.token);
  };
  const requireMobileConnector = (req: http.IncomingMessage) => {
    if (!isMobileConnector(req)) throw new DeviceConnectionError("请通过手机安全连接入口访问。", 403, "mobile_tls_required");
    if (!devices.enabled) throw new DeviceConnectionError("设备互联已关闭。", 403, "device_interconnection_disabled");
  };
  const requestOrigin = (req: http.IncomingMessage) => resolveHttpRequestOrigin(req, isMobileConnector(req), `localhost:${state.port}`);
  const transportEvidence = (req: http.IncomingMessage): MobileTransportObservation => {
    if (!isMobileConnector(req)) return {};
    if (req.headers["x-kulo-connector-route"] === undefined) {
      const origin = requestOrigin(req);
      return { legacyRoute: mobileConnector.routeForOrigin(origin) ?? publicEndpoints.routeForOrigin(origin) };
    }
    const result = transports.read(req.headers, remoteRelay);
    // The last hop of a relay's direct TCP backhaul may itself be LAN or Tailscale.
    // With an older relay or a late report, don't mistake that hop for the caller.
    if ((result.transportRoute === "lan" || result.transportRoute === "tailscale") &&
        publicEndpoints.routeForOrigin(requestOrigin(req)) === "relay") return { legacyRoute: "relay" };
    return result;
  };
  const requestAuthority = (req: http.IncomingMessage, parsedUrl: URL) => {
    const via = isMobileConnector(req);
    const auth = resolveHubRequestAuthority({ req, parsedUrl, hubAdminToken: authToken, devices, requestOrigin, isMobileConnector: via });
    if (auth.principalId && auth.isSameOrigin && !hasProxyForwardingHeaders(req, via)) {
      const extHost = req.headers["x-kulo-external-host"];
      const observed = via ? transportEvidence(req) : {};
      const legacyConnector = via && req.headers["x-kulo-connector-route"] === undefined;
      if (typeof extHost === "string" && (observed.transportRoute === "public" || legacyConnector) && extHost.toLowerCase().split(":")[0] !== "p2p.kulo.internal") {
        publicEndpoints.noteExternalAuthenticatedTraffic(extHost, via ? transports.readPublicClientAddress(req.headers) : undefined);
      }
      if (auth.isMobilePrincipal && (auth.isTrustedMobilePeer || auth.isDirectLoopback) && auth.authSource === "bearer" &&
          !parsedUrl.searchParams.has("token") && parsedUrl.pathname.startsWith("/api/") && !req.headers.upgrade &&
          parsedUrl.pathname !== "/api/client/events" && parsedUrl.pathname !== "/api/mobile/presence") {
        devices.mobilePresence.recordActivity(auth.principalId, observed);
      }
    }
    return auth;
  };

  const buildView = (id: string, p: { manage: boolean; known: boolean; canManageHub: boolean; canManageStandby: boolean; origin?: string }) => {
    const view = rawDeviceView(p.origin, id);
    const cards = view.devices.map((device) => {
      const status = publicEndpoints.getNodeStatus(device.id, view);
      if (!p.manage) {
        delete status.detectedPublicIps;
        if (status.state === "disabled") delete status.effectiveOrigin;
      }
      const isComputer = !device.deviceKind || device.deviceKind === "computer";
      const updateStatus = isComputer ? deviceUpdates.getDeviceStatus(device.id) : undefined;
      const sshIpFamily = device.kind === "ssh" && device.status === "online" && !device.ipFamily
        ? observeSshIpFamily(
            device.sshConnectionId
              ? (serverOptions.getSshConnectionHost?.(device.sshConnectionId) ?? hub.connectionManager.getConnectionRecord(device.sshConnectionId)?.host)
              : devices.findSshResolvedHost(device.id),
          )
        : undefined;
      return { ...device, ...(sshIpFamily ? { ipFamily: sshIpFamily } : {}), publicAccessStatus: status, ...(updateStatus ? { updateStatus } : {}),
        ...(isComputer && p.canManageStandby && standbyUpgrades.view(device)) };
    });
    const latestRelease = deviceUpdates.getLatestRelease();
    return {
      ...compact({
        ...view, devices: cards, hubVersion: view.devices.find((d) => d.kind === "local")?.kuloVersion,
        latestRelease, discoverableRelays: p.manage ? publicEndpoints.discoverableRelays(view) : undefined,
      }),
      currentDeviceKnown: p.known, canSwitchRole: roleTransitions.canJoin && devices.isLocalPrincipal(id) && p.known,
      canManageHub: p.canManageHub, canManageStandby: p.canManageStandby, canManagePublicAccess: p.manage,
    };
  };
  const deviceView = (req: http.IncomingMessage, url: URL) => {
    const a = requestAuthority(req, url);
    const id = a.principalId ?? devices.localNodeId;
    return buildView(id, {
      manage: a.canManagePublicAccess, known: !devices.isLocalPrincipal(id) || isDirectLocalHttpRequest(req),
      canManageHub: a.canManageDevices, canManageStandby: a.canManageStandby, origin: requestOrigin(req),
    });
  };
  const controllerView = (clientId?: string) => {
    // Root tool configuration reads the local view before the WebSocket
    // registry finishes opening. Only client-specific lookups need it.
    const id = clientId ? state.resolvePrincipalForClient(clientId) : devices.localNodeId;
    const hasControl = !devices.isSshPrincipal(id) && (devices.isLocalPrincipal(id) || devices.isActivePairedPrincipal(id));
    const desktop = hasControl && !devices.isSshPrincipal(id) && !devices.isMobilePrincipal(id);
    return buildView(id, { manage: desktop, known: true, canManageHub: hasControl, canManageStandby: desktop });
  };

  type BoardTicket = Awaited<ReturnType<KuloHub["getBoardSnapshot"]>>["tickets"][number];
  const stopTickets = async (pred: (t: BoardTicket) => boolean, force: boolean, code: string, reason: string, formatMsg: (list: BoardTicket[]) => string) => {
    const list = (await hub.getBoardSnapshot()).tickets.filter(pred);
    if (list.length && !force) throw new DeviceConnectionError(formatMsg(list), 409, code);
    for (const t of list) await hub.stopTicket(t.id, reason);
  };
  const guardRemote = (ids: string[] | undefined, force: boolean) => stopTickets(
    (t) => !devices.isLocalPrincipal(t.envId) && (!ids || ids.includes(t.envId)) && REMOTE_ACTIVE.has(t.status),
    force, "remote_tasks_running", "设备互联已关闭或设备已移除", () => "这些设备上仍有任务，继续操作将中断任务。",
  );
  const guardJoin = (force: boolean) => stopTickets(
    isTicketUnfinished, force, "local_tasks_running", "本机已确认接入其他主机",
    (list) => {
      const titles = list.slice(0, 3).map((t) => `「${hub.connectionManager.redact(t.title)}」`).join("、");
      return `接入后将停止${list.length > 3 ? `${titles}等 ${list.length} 个任务` : titles}。`;
    },
  );
  const guardLocalUpdate = (force: boolean) => stopTickets(
    (t) => devices.isLocalPrincipal(t.envId) && REMOTE_ACTIVE.has(t.status),
    force, "local_tasks_running", "本机正在重启升级", () => "本机仍有任务正在执行，继续升级将中断任务。",
  );
  const deviceUpdates = new DeviceUpdateCoordinator({
    devices, env: hub.envManager, getSshConnector: () => state.sshRuntime?.connector,
    updateStateDir: hub.config.stateDir,
    reviewInstall: deviceUpdateOwner(hub.config),
    guardLocalTasks: guardLocalUpdate,
    guardRemoteTasks: (id, force) => guardRemote([id], force),
    updateTrustDir: serverOptions.updateTrustDir ?? hub.config.customization?.trustedRoot ?? hub.config.customization?.appRoot,
    allowLocalUpdateHttp: serverOptions.allowLocalUpdateHttp,
    updateFetch: serverOptions.updateFetch,
    localHeadlessInstall: serverOptions.localHeadlessInstall,
    onLocalDesktopUpdate: serverOptions.onLocalDesktopUpdate,
    localMac: hub.config.customization?.macInventoryHash ? { inventoryHash: hub.config.customization.macInventoryHash, arch: process.arch } : undefined,
  });
  const standbyUpgrades = new StandbyUpgrades({
    stateDir: hub.config.stateDir, devices, env: hub.envManager, updates: deviceUpdates,
    ssh: () => state.sshRuntime?.connector, routes: peerHubRoutes,
    ensureDirect: () => mobileConnector.ensure(),
    canChange: () => !state.closing && !hub.isHandoverBarrierActive,
    guardTasks: id => guardRemote([id], false),
    boot: async () => {
      const keys = await ensurePrimaryClusterKeys();
      return {
        nodeId: devices.localNodeId === "local" ? E.readOrCreateNodeIdentity(clusterPaths.nodeIdentityPath) : devices.localNodeId,
        standbyPublicKey: keys.x25519PublicKey, identityPublicKey: keys.ed25519PublicKey,
        listenPort: state.port, origin: localOrigin(),
      };
    },
    activated: async legacy => {
      await hub.migrateLegacyLocalNode(legacy);
      hub.setClusterHostContext({ localNodeId: devices.localNodeId, legacyLocalNodeId: devices.legacyLocalNodeId });
      persistPrimaryClusterMembership();
      clusterSync.start();
      fenceMonitor.start();
    },
    refresh: () => {
      broadcastClusterTopology();
      if (devices.hasRemoteStandbys()) void clusterSync.triggerBaseline().catch(e => console.error("[ClusterSync] standby upgrade:", errMsg(e)));
    },
  });
  const handover = new ClusterHandover({
    hub, devices, roleTransitions, clusterSync, clusterPaths, fenceMonitor, standbyUpgrades, ensurePrimaryClusterKeys,
    getActualPort: () => state.port, isClosing: () => state.closing, peerRootDir: serverOptions.peerRootDir,
  });
  const revokeRelay = (id: string) => {
    if (devices.isLocalPrincipal(id)) return;
    publicEndpoints.disableRelayNode(id);
    relayBridge.disconnectDevice(id);
  };
  const stopInterconnectionTransport = async (withCallbacks = false) => {
    voiceEdge.cancelAll("interconnection_disabled");
    peerRouteUpdates.notify();
    cancelMobileConnectorRestore();
    await publicEndpoints.syncLocalPublicIngress();
    if (withCallbacks) await state.onInterconnectionDisabled();
    await mobileConnector.stop();
  };
  const desiredHostFor = (enabled: boolean) => serverOptions.host ?? (enabled ? "0.0.0.0" : hub.config.host);
  const applyInterconnectionEnabled = async (enabled: boolean, force: boolean, deferListener = false) => {
    if (enabled === devices.enabled) return { changedListener: false };
    if (!enabled) {
      standbyUpgrades.guard();
      await guardRemote(undefined, force);
      standbyUpgrades.guard();
      for (const { id } of rawDeviceView().devices) revokeRelay(id);
    }
    devices.setEnabled(enabled);
    if (!enabled) await stopInterconnectionTransport(true);
    else {
      void state.sshRuntime?.connector.restore(devices.sshRecords).catch((e: unknown) => console.error("恢复 SSH 设备失败:", errMsg(e)));
      restoreMobileConnector();
    }
    const desiredHost = desiredHostFor(enabled);
    const changedListener = desiredHost !== state.host;
    if (changedListener && !deferListener) setTimeout(() => state.scheduleListenerTransition(desiredHost), 20);
    return { changedListener };
  };
  const setInterconnectionFromHttp = async (res: http.ServerResponse, enabled: boolean, force = false) => {
    const { changedListener } = await applyInterconnectionEnabled(enabled, force, true);
    if (!changedListener) return;
    const rebind = onResponseClosed(res, () => setTimeout(() => state.scheduleListenerTransition(desiredHostFor(devices.enabled)), 10));
    if (res.destroyed) rebind();
  };
  const performRemoveDevice = async (id: string, force: boolean) => {
    standbyUpgrades.guard(id);
    await guardRemote([id], force);
    standbyUpgrades.guard(id);
    revokeRelay(id);
    if (devices.getStandbyRecord(id)) hub.envManager.sendStandbyWipe(id, "device_removed");
    const unlinkedWatches = new Set(rawDeviceView().devices.filter((d) => d.companionDeviceId === id).map((d) => d.id));
    devices.remove(id);
    peerRouteUpdates.notify(id);
    try {
      await state.onDeviceRemoved(id, unlinkedWatches);
    } finally {
      if (isClusterActive()) broadcastClusterTopology();
    }
  };
  const prepareJoinPeer = async (input: P.DeviceChatInvitation, force: boolean, id?: string, rootDir?: string) => {
    standbyUpgrades.guard();
    if (!roleTransitions.canJoin) throw new DeviceConnectionError("当前运行模式不支持直接切换接入其他主机。", 409);
    if (rawDeviceView().hubUrls.includes(input.hubUrl) || input.hubUrl === localOrigin() || input.hubUrl === `http://localhost:${state.port}`) {
      throw new DeviceConnectionError("这条邀请来自本机。请在要接入的另一台 Kulo 中发送。", 400, "device_self_join");
    }
    if (!force) await guardJoin(false);
    return roleTransitions.join(input, () => guardJoin(force), id, rootDir);
  };

  hub.bindDeviceController({
    view: controllerView,
    inspectUpdate: id => deviceUpdates.inspectUpdate(id),
    setEnabled: async (enabled, force = false, cid) => {
      await applyInterconnectionEnabled(enabled, force, false);
      return controllerView(cid);
    },
    rename: async (deviceId, name, cid) => {
      devices.rename(deviceId, name);
      return controllerView(cid);
    },
    createInvitation: async ({ hubUrl, name }) => {
      if (!devices.enabled) await applyInterconnectionEnabled(true, false, false);
      const targetUrl = hubUrl?.trim() || rawDeviceView().hubUrls[0];
      if (!targetUrl) throw new DeviceConnectionError("未找到其他设备可访问的本机网络地址。");
      const { id, deviceId, expiresAt } = devices.createInvitation({ hubUrl: targetUrl, name }).invitation;
      return { id, deviceId, hubUrl: targetUrl, expiresAt };
    },
    inspectSshCredential: (id) => state.sshRuntime!.inspectSshCredential(id),
    addSsh: (req) => state.sshRuntime!.addSshFromController(req),
    removeDevice: (id, force = false) => performRemoveDevice(id, force),
    canSwitchRole: () => roleTransitions.canJoin,
    joinPeer: roleTransitions.canJoin ? prepareJoinPeer : undefined,
    roleStatus: (id) => roleTransitions.lookup(id),
    canResumeJoin: (id, hubUrl) => roleTransitions.canResumeJoin(id, hubUrl),
    resumeJoin: async (id, hubUrl, force) => {
      if (!force) await guardJoin(false);
      return roleTransitions.resumeJoin(id, hubUrl, () => guardJoin(force));
    },
  });

  return {
    devices, deviceUpdates, standbyUpgrades, handover, roleTransitions, clusterPaths, peerRootDir: serverOptions.peerRootDir,
    clusterNonceGuard, peerRouteUpdates, clusterSync, fenceMonitor, mobileConnector, relayBridge, publicEndpoints, voiceEdge, transports,
    getActualPort: () => state.port, isClusterActive, ensurePrimaryClusterKeys, persistPrimaryClusterMembership,
    shouldRunMobileConnector, cancelMobileConnectorRestore, restoreMobileConnector, stopInterconnectionTransport,
    peerHubRoutes, buildClusterClientSummary, isMobileConnector, requireMobileConnector, requestOrigin, transportEvidence,
    requestAuthority, rawDeviceView, deviceView, applyInterconnectionEnabled, setInterconnectionFromHttp,
    performRemoveDevice, prepareJoinPeer,
  };
}
