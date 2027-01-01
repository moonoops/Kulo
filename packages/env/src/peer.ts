import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  KULO_VERSION, isClusterTopology, isValidSpkiSha256,
  type ClusterConflictBackupNotice, type ClusterLocalStatusView, type ClusterSyncAvailableNotification,
  type ClusterSyncStatus, type ClusterTopology, type DeviceChatInvitation, type DeviceInterconnectionView,
  type DevicePeerConfig, type DeviceUpdateMode, type HeadlessReleaseReceipt, type PersonalBotsWorkspaceSnapshot,
  type RemoteDeviceUpdateRequest, type RemoteDeviceUpdateResult, type RemoteDeviceUpdateStatusReport,
} from "@kulo/protocol";
import { KuloEnvAgent } from "./agent.js";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, ID_RE, isLoopbackSocket } from "./cluster-security.js";
import { DeviceRoleTransitions } from "./device-role-transitions.js";
import { clusterHubUrls, createPeerEndpointSelector, type ObservedClusterNode, type PeerRouteTarget } from "./endpoint-selector.js";
import type { LocalInstanceOwner } from "./local-instance.js";
import { CLUSTER_STATUS_PATH, createPeerClusterController } from "./peer-cluster.js";
import {
  authenticatedPeerHub, deviceHostUnreachable, fetchPeerHub, getPeerConfigPath,
  invalidDeviceInvitation, normalizePeerHubUrl, peerScopeHubId,
  saveNewRegisteredPeerConfig, updatePeerConfig, validatePeerConfig,
} from "./peer-config.js";
export { getPeerConfigPath, readPeerConfig, savePeerConfig, removePeerConfig, installDevicePeer, normalizePeerHubUrl, updatePeerConfig } from "./peer-config.js";
import {
  drainAgent, errorReplyFields, httpErr, isLocalCtrl, jsonReply, localClusterView, localTarget,
  NO_MANAGE, offlineDeviceView, PeerBrowserSockets, peerWsUrl, readBody, readJoinReq,
  startAfterRes, tryServeLocalWebAsset, upgradeChecks, verifyPeerSharedUi,
} from "./peer-http-helpers.js";
import { createPeerSecureRouteSync, getHubScope, PeerMediaSessionStore, proxyPeerHttpRequest, retainPairedPeerPin } from "./peer-media-session.js";
import { tryHandlePeerMuseBleRoute, type PeerMuseBleHubApi, type PeerMuseBlePairingBridge } from "./peer-muse-ble.js";
export type { PeerMuseBleHubApi, PeerMuseBlePairingBridge } from "./peer-muse-ble.js";
import { PeerOfflineCache, type PeerOfflineCacheKeyStore } from "./peer-offline-cache.js";
import { PeerOfflinePrefetcher } from "./peer-offline-prefetch.js";
import { buildOfflineSnapshotResponse } from "./peer-offline-query.js";
import { claimDevicePeer, DevicePeerInUseError, type DevicePeerOwner } from "./peer-runtime-owner.js";
import { createPinnedHttpsAgent } from "./pinned-tls.js";
import { closeServer, errMsg, listenServer, tryJson } from "./platform-fs.js";
import { PublicIngressManager } from "./public-ingress.js";
import { RelayServer, type WsRelayTarget } from "./relay-server.js";
import { SSH_PEER_RETIRED } from "./rpc-channel.js";
import { VoiceEdgeServer } from "./voice-edge-server.js";

const LOCAL_PATHS = new Set([
  "/api/devices/join", "/api/devices/leave", "/api/devices/role-transition",
  "/api/devices/cluster-status", "/api/devices/promote", "/api/devices/cluster-conflict-notice",
  "/api/devices/offline-cache",
]);
const WS_UPGRADE_RE = /^\/ws\/(?:client|computer-preview)$|^\/api\/voice\/calls\/[^/]+\/socket$/;
const bearer = (req: http.IncomingMessage) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
const reqTxId = (req: http.IncomingMessage) => {
  const h = req.headers["x-kulo-transition-id"];
  return typeof h === "string" && ID_RE.test(h) ? h : undefined;
};

interface SyncBase {
  primaryUrl: string; primaryNodeId: string; primarySpkiSHA256?: string;
  primaryIdentityPublicKey?: string; epoch: number; syncToken: string;
}
export interface StandbyHostBridge {
  getStandbyPublicKey(): string | undefined; getIdentityPublicKey(): string | undefined;
  ensureSyncKeys(): Promise<{ standbyPublicKey: string; identityPublicKey: string }>;
  ensureStandbyMobileIdentity?(hubId: string): Promise<string>;
  configureStandby(i: SyncBase & { hubId: string; nodeId: string; onStatus: (s: ClusterSyncStatus) => void; onRevoked: () => void }): void;
  notifySyncAvailable(n: ClusterSyncAvailableNotification): void;
  syncForHandover(i: SyncBase & { targetGeneration: number }): Promise<void>;
  getSyncStatus(): ClusterSyncStatus; canPromote(): boolean;
  resolveClusterClientSecret(id: string): string | undefined; resolveClusterSyncSecret(id: string): string | undefined;
  canManageStandby?(id: string): boolean;
  isRevokedDevice(id: string): boolean;
  preparePromotion(i: { targetEpoch: number; reason: "failover" | "handover" }): Promise<void>;
  readConflictNotice?(): ClusterConflictBackupNotice | null; clearConflictNotice?(): void;
  wipeStandby(reason: string): Promise<void>; close(): Promise<void>;
}
export interface DevicePeerRuntime {
  url: string; port: number; authToken: string; ready: Promise<void>;
  probeConnection(): void; switchHub(nextHubUrl: string): void;
  switchRouteOrigin(nextOrigin: string, nextSpkiSHA256?: string): void;
  getActiveHubUrl(): string; probeUpgradeNow(): Promise<void>; close(): Promise<void>;
}
export interface StartDevicePeerOptions {
  runtimeOwner?: LocalInstanceOwner; publicIngress?: PublicIngressManager;
  port?: number; configPath?: string; authToken?: string; webDistDir?: string;
  protectedPaths?: string[]; allowLeave?: boolean; onLeave?: () => Promise<void> | void;
  roleTransitions?: DeviceRoleTransitions; heartbeatIdleMs?: number; heartbeatTimeoutMs?: number;
  mobileSpkiSHA256?: string; getMobileSpkiSHA256?: () => string | undefined;
  upgradeCheckIntervalMs?: number; standbyHost?: StandbyHostBridge; onClusterUpdate?: (config: DevicePeerConfig) => void;
  failoverProbeIntervalMs?: number; failoverOfflineThresholdMs?: number; failoverMinFailedRounds?: number;
  resumeGraceMs?: number; proxyConnectTimeoutMs?: number; onLog?: (message: string) => void;
  updateMode?: DeviceUpdateMode;
  onStandbyRetired?: (error?: unknown) => void;
  headlessReceipt?: HeadlessReleaseReceipt;
  macInventoryHash?: string;
  offlineCacheKeyStore?: PeerOfflineCacheKeyStore;
  offlineCacheDir?: string;
  museBlePairing?: PeerMuseBlePairingBridge;
  onRemoteUpdate?: (
    request: RemoteDeviceUpdateRequest,
    ctx: {
      signal: AbortSignal; hubOrigin: string; clientToken: string; spkiSHA256?: string; nodeId?: string;
      configPath: string; reportStatus: (status: RemoteDeviceUpdateStatusReport) => void; closePeer: () => Promise<void>;
    },
  ) => Promise<RemoteDeviceUpdateResult>;
}

export async function startDevicePeer(cfgVal: DevicePeerConfig, options: StartDevicePeerOptions = {}): Promise<DevicePeerRuntime> {
  const cfg = validatePeerConfig(cfgVal);
  const cfgPath = path.resolve(options.configPath ?? getPeerConfigPath());
  const owner = claimDevicePeer(cfg, cfgPath, options.authToken);
  try {
    return await listenDevicePeer(cfg, cfgPath, owner, options);
  } catch (e) {
    options.museBlePairing?.close();
    owner.close();
    throw e;
  }
}

async function listenDevicePeer(
  initCfg: DevicePeerConfig, cfgPath: string, owner: DevicePeerOwner, opts: StartDevicePeerOptions,
): Promise<DevicePeerRuntime> {
  const roles = opts.roleTransitions ?? new DeviceRoleTransitions({ configPath: cfgPath, startHub: opts.onLeave });
  const standby = opts.standbyHost;
  const log = (m: string) => opts.onLog?.(m);
  const {
    failoverProbeIntervalMs: probeMs = 5_000, failoverOfflineThresholdMs: offMs = 30_000,
    failoverMinFailedRounds: minFails = 3, resumeGraceMs: graceMs = 8_000, proxyConnectTimeoutMs: proxyMs = 15_000,
  } = opts;
  const st = {
    cfg: initCfg, hub: new URL(initCfg.hubUrl), act: undefined as unknown as PeerRouteTarget,
    createOnReg: opts.configPath !== undefined && !existsSync(cfgPath),
    ingress: opts.publicIngress, relay: undefined as RelayServer | undefined, voiceEdge: undefined as VoiceEdgeServer | undefined,
    httpAgent: new http.Agent({ keepAlive: true }),
    httpsRoute: undefined as unknown as { origin: string; spkiSHA256?: string; agent: https.Agent },
    dialGen: 0, port: 0, listenHost: (standby && initCfg.standby?.enabled ? "0.0.0.0" : "127.0.0.1") as "127.0.0.1" | "0.0.0.0",
    rebindQ: Promise.resolve(), initReady: false, closed: false, prom: false, retiring: false,
    rErr: undefined as string | undefined, retryT: undefined as NodeJS.Timeout | undefined,
    readyProbe: undefined as Promise<void> | undefined, retries: 0, resumeUntil: 0,
    probeInFlight: undefined as Promise<void> | undefined, syncSt: standby?.getSyncStatus(),
    lastRegPin: undefined as string | undefined, stPin: undefined as { hubId: string; pin: string } | undefined,
    stPending: undefined as Promise<void> | undefined, closing: undefined as Promise<void> | undefined,
  };
  const ep = createPeerEndpointSelector({
    get config() { return st.cfg; },
    get activeHub() { return st.hub; },
    get activeNodeId() { return st.act?.nodeId; },
  });
  const initUrls = ep.currentPrimaryUrls();
  const initOrigin = initUrls.includes(st.hub.origin) ? st.hub.origin : initUrls[0];
  if (!initOrigin) throw new Error("无安全主脑地址。");
  st.act = ep.eligibleTarget(initOrigin)!;
  st.hub = new URL(initOrigin);
  st.dialGen = ep.cooldown.networkGeneration;

  const scope = () => getHubScope(st.hub.origin, peerScopeHubId(st.cfg), st.act.nodeId);
  const envWs = (o = st.hub.origin) => peerWsUrl(o, "/ws/env");
  const findHub = (id?: string) => st.cfg.cluster?.hubs.find((e) => e.nodeId === id);
  const isStandby = () => Boolean(standby && st.cfg.standby?.enabled);
  const curSync = () => standby?.getSyncStatus() ?? st.syncSt;
  const withReadiness = (s: ClusterSyncStatus): ClusterSyncStatus => ({
    ...s, canPromote: Boolean(isStandby() && !st.closed && !st.prom && roles.canLeave &&
      findHub(st.cfg.deviceId)?.role === "standby" && (!st.act.nodeId || st.act.nodeId === st.cfg.cluster?.primaryNodeId) &&
      standby?.canPromote()),
  });
  const localSync = () => {
    const s = curSync();
    return s && withReadiness(s);
  };
  const isOnline = () => agent.registered && !st.rErr;
  const makeHttps = () => {
    const pin = st.hub.protocol === "https:" ? st.act.spkiSHA256 : undefined;
    const agentObj = pin ? createPinnedHttpsAgent(pin, { nodeId: st.act.nodeId, keepAlive: true, timeoutMs: proxyMs }) : new https.Agent({ keepAlive: true });
    return { origin: st.hub.origin, spkiSHA256: pin, agent: agentObj };
  };
  st.httpsRoute = makeHttps();

  if (!initCfg.publicAccess?.enabled || (initCfg.publicAccess.allowRelay === false && initCfg.publicAccess.allowVoiceEdge !== true)) await st.ingress?.stop();
  const logRelay = (e: unknown) => log(`Public relay: ${errMsg(e)}`);
  const getWsRelayTarget = (): WsRelayTarget | null => {
    const t = ep.relayControlTarget(st.act.nodeId);
    return t ? { url: peerWsUrl(t.origin, "/ws/relay"), deviceId: st.cfg.deviceId, envToken: st.cfg.envToken, spkiSHA256: t.spkiSHA256 } : null;
  };
  const nonceGuard = new ClusterNonceGuard(60_000, 10_000);
  const sec = createPeerSecureRouteSync(ep, nonceGuard, {
    get config() { return st.cfg; },
    get active() { return st.act; },
    available: () => !st.closed && !st.prom && agent.registered,
    save: (r) => applyUpd(() => persist((p) => ({ ...p, ...r }))),
    tryUpgrade,
  });
  await standby?.ensureSyncKeys().catch((e: unknown) => log(`Standby sync key deferred: ${errMsg(e)}`));

  const browserWs = new PeerBrowserSockets();
  const sockets = new Set<Socket>();
  const upstreams = new Set<http.ClientRequest>();
  const media = new PeerMediaSessionStore();
  const observed = new Map<string, ObservedClusterNode>();
  let agent!: KuloEnvAgent;
  let prefetcher!: PeerOfflinePrefetcher;
  const offlineCache = new PeerOfflineCache({
    cacheDir: opts.offlineCacheDir ?? path.join(path.dirname(cfgPath), "offline-cache"),
    expectedHubId: () => peerScopeHubId(st.cfg),
    expectedPrincipalId: () => st.cfg.deviceId,
    keyStore: opts.offlineCacheKeyStore,
    onLog: log,
    onMessagesObserved: (_topicId, msgs) => prefetcher?.enqueueMessages(msgs),
    onTopicsObserved: (topics, activities) => prefetcher?.enqueueSidebarTopics(topics, activities),
  });
  prefetcher = new PeerOfflinePrefetcher({
    cache: offlineCache,
    isOnline: () => Boolean(!st.closed && agent?.registered && !st.rErr),
    getTarget: () => (st.closed ? undefined : {
      origin: st.hub.origin, clientToken: st.cfg.clientToken, spkiSHA256: st.act.spkiSHA256, nodeId: st.act.nodeId,
    }),
  });

  const stHubId = () => (!st.closed && isStandby() ? peerScopeHubId(st.cfg) : undefined);
  const getStPin = () => (st.stPin && st.stPin.hubId === stHubId() ? st.stPin.pin : undefined);
  const isAuthLocal = (req: http.IncomingMessage, u: URL) => owner.acceptsToken(bearer(req) ?? u.searchParams.get("token") ?? undefined);
  const canUpgrade = () => !st.closed && !st.prom && agent.registered && !agent.hasActiveExecution && !browserWs.hasInteractiveConnections;
  function refreshStandbyReg() {
    const pin = getStPin();
    if (pin && pin !== st.lastRegPin && canUpgrade()) agent.reconnectTransport(envWs(), st.act.spkiSHA256);
  }
  const prepareStTls = (): Promise<void> => {
    const hubId = stHubId();
    if (!hubId || !standby?.ensureStandbyMobileIdentity || st.stPin?.hubId === hubId) return Promise.resolve();
    return (st.stPending ??= standby.ensureStandbyMobileIdentity(hubId).then((pin) => {
      if (hubId !== stHubId()) return;
      if (!isValidSpkiSha256(pin)) throw new Error("Invalid standby TLS pin");
      st.stPin = { hubId, pin };
      refreshStandbyReg();
    }).catch((e: unknown) => log(`Standby TLS unavailable: ${errMsg(e)}`)).finally(() => { st.stPending = undefined; }));
  };
  const persist = (fn: (p: DevicePeerConfig) => DevicePeerConfig) => {
    const checked = (p: DevicePeerConfig) => retainPairedPeerPin(fn(p), sec.pairedPushPin);
    const next = checked(st.cfg);
    if (isDeepStrictEqual(next, st.cfg)) return;
    owner.updateConfig(next);
    st.cfg = next;
    try {
      updatePeerConfig(checked, cfgPath, initCfg);
    } catch (e) {
      log(`保存配置失败：${errMsg(e)}`);
    }
    opts.onClusterUpdate?.(st.cfg);
  };
  const applyUpd = (fn: () => void) => {
    if (st.closed) return;
    try {
      fn();
    } catch (e) {
      recordErr(e);
      if (e instanceof DevicePeerInUseError) void closePeer().catch(recordErr);
    }
  };
  const configureStandby = () => {
    if (!standby || !st.cfg.standby?.enabled) return;
    void prepareStTls();
    const cl = st.cfg.cluster;
    if (!cl || (st.act.nodeId && cl.primaryNodeId !== st.act.nodeId)) return;
    const pri = findHub(cl.primaryNodeId);
    const syncToken = st.cfg.standby.syncToken;
    standby.configureStandby({
      hubId: cl.hubId, nodeId: st.cfg.deviceId, primaryUrl: st.hub.origin, primaryNodeId: cl.primaryNodeId,
      primarySpkiSHA256: st.act.spkiSHA256, ...(pri?.identityPublicKey && { primaryIdentityPublicKey: pri.identityPublicKey }),
      epoch: cl.epoch, syncToken,
      onStatus: (s) => {
        const current = st.cfg.cluster;
        if (st.closed || !isStandby() || st.cfg.standby?.syncToken !== syncToken ||
            current?.hubId !== cl.hubId || current.epoch !== cl.epoch || current.primaryNodeId !== cl.primaryNodeId) return;
        st.syncSt = s;
        agent.sendSyncStatus(withReadiness(s));
      },
      onRevoked: () => void revokeStandby("standby_revoked_by_primary"),
    });
  };
  const rebind = (host: "127.0.0.1" | "0.0.0.0") => {
    if (host === st.listenHost || st.closed || !st.port) return;
    st.rebindQ = st.rebindQ.then(async () => {
      if (st.closed || host === st.listenHost || !st.port) return;
      browserWs.disconnect();
      for (const s of sockets) s.destroy();
      sockets.clear();
      await closeServer(server).catch(() => {});
      try {
        await listenServer(server, { port: st.port, host });
        st.listenHost = host;
      } catch (e) {
        log(`监听切换失败（${host}:${st.port}）: ${errMsg(e)}`);
        await listenServer(server, { port: st.port, host: st.listenHost });
      }
    });
  };
  const revokeStandby = async (reason: string) => {
    st.syncSt = undefined;
    if (st.cfg.standby) persist(({ standby: _s, ...rest }) => rest);
    await standby?.wipeStandby(reason).catch(() => {});
    rebind("127.0.0.1");
  };
  const installRoute = (next: PeerRouteTarget, changePri = false) => {
    const prevS = scope();
    const changed = next.origin !== st.hub.origin || next.spkiSHA256 !== st.act.spkiSHA256;
    if (changePri || st.cfg.hubUrl !== next.origin || st.cfg.hubSpkiSHA256 !== next.spkiSHA256) {
      persist((p) => ({
        ...p, hubUrl: next.origin, hubSpkiSHA256: next.spkiSHA256,
        ...(changePri && { hubEndpoints: findHub(next.nodeId)?.endpoints }),
      }));
    }
    if (!isDeepStrictEqual(st.act, next)) st.act = next;
    st.hub = new URL(next.origin);
    if (!changePri) media.bindHubScope(prevS, scope());
    if (!changed && !changePri) return;
    if (changePri) st.httpsRoute.agent.destroy();
    else drainAgent(st.httpsRoute.agent);
    st.httpsRoute = makeHttps();
    configureStandby();
    if (!changePri) st.relay?.refreshControlTarget();
  };
  const switchRouteOrigin = (o: string, spki?: string) => {
    if (st.closed) return;
    const next = ep.primaryTargetForOrigin(normalizePeerHubUrl(o), spki);
    if (!next) return;
    const changed = next.origin !== st.hub.origin || (st.hub.protocol === "https:" && next.spkiSHA256 !== st.act.spkiSHA256);
    installRoute(next);
    if (changed) {
      st.dialGen = ep.cooldown.networkGeneration;
      agent.reconnectTransport(envWs(next.origin), next.spkiSHA256);
    }
  };
  function tryUpgrade(next: PeerRouteTarget) {
    if (!canUpgrade()) return false;
    const prev = st.act;
    applyUpd(() => switchRouteOrigin(next.origin, next.spkiSHA256));
    return st.act !== prev;
  }
  const switchPrimary = (url: string, nodeId?: string) => {
    if (st.closed) return;
    const o = normalizePeerHubUrl(url);
    const id = nodeId ?? ep.targetForOrigin(o).nodeId;
    if (id === st.act.nodeId && ep.primaryTargetForOrigin(o)) return switchRouteOrigin(o);
    const next = ep.eligibleTarget(o, id, id ? undefined : st.act.spkiSHA256);
    if (!next || (o === st.hub.origin && next.nodeId === st.act.nodeId && next.spkiSHA256 === st.act.spkiSHA256)) return;
    installRoute(next, true);
    opts.museBlePairing?.close();
    media.invalidateAll();
    prefetcher.reset();
    if (!st.cfg.cluster) offlineCache.invalidateAll("hub_switched");
    for (const r of upstreams) r.destroy(new Error("Cluster primary changed"));
    st.httpAgent.destroy();
    st.httpAgent = new http.Agent({ keepAlive: true });
    browserWs.disconnect("Cluster primary changed");
    const prevR = st.relay;
    st.relay = undefined;
    st.voiceEdge?.closeAllSessions("hub_switched", false);
    void prevR?.close().catch(logRelay);
    clusterCtrl.resetFail();
    st.rErr = undefined;
    st.retries = 0;
    st.dialGen = ep.cooldown.networkGeneration;
    agent.switchHub(envWs(o), next.spkiSHA256 ?? null, true);
    void probeSharedUi();
  };
  const refreshRoute = (pin?: string) => {
    const prev = st.act;
    queueMicrotask(() => {
      if (st.closed || prev !== st.act) return;
      if (st.hub.protocol === "https:" && prev.spkiSHA256 === sec.pairedPushPin && pin && pin !== sec.pairedPushPin) return sec.refresh(pin);
      const t = ep.primaryTargetForOrigin(st.hub.origin);
      const o = t?.origin ?? ep.currentPrimaryUrls()[0];
      if (o) applyUpd(() => switchRouteOrigin(o, t?.spkiSHA256));
      sec.refresh(pin);
    });
  };
  const applyTopology = (cl: ClusterTopology) => {
    const cur = st.cfg.cluster;
    const expHub = peerScopeHubId(st.cfg);
    const { hubId, epoch, primaryNodeId: pid, hubs } = cl;
    if ((expHub && expHub !== hubId) || (cur && cur.hubId === hubId && epoch < cur.epoch)) return;
    sec.cancel();
    const self = hubs.find((e) => e.nodeId === st.cfg.deviceId);
    const wasSt = Boolean(st.cfg.standby?.enabled);
    const pri = hubs.find((e) => e.nodeId === pid);
    const chPri = st.act.nodeId !== undefined && st.act.nodeId !== pid;
    const prevS = scope();
    persist((p) => ({
      ...p, cluster: cl, hubId,
      ...(pri?.endpoints && !chPri && { hubEndpoints: pri.endpoints }),
      ...(pri?.spkiSHA256 && !chPri && { hubSpkiSHA256: pri.spkiSHA256 }),
    }));
    if (chPri) {
      const o = clusterHubUrls(pri).find((u) => ep.eligibleTarget(u, pid, pri?.spkiSHA256));
      if (o) switchPrimary(o, pid);
    } else {
      st.act = { ...st.act, nodeId: pid };
      media.bindHubScope(prevS, scope());
      refreshRoute(pri?.spkiSHA256);
    }
    if (wasSt && (!self || self.role !== "standby")) return void revokeStandby("removed_from_cluster_standbys");
    configureStandby();
    if (isStandby()) rebind("0.0.0.0");
  };

  const clusterCtrl = createPeerClusterController({
    st, ep, roles, standby, nonceGuard, observed, probeMs, offMs, minFails,
    isRegistered: () => agent.registered, isStandby, isOnline, canUpgrade, curSync,
    hasActiveExecution: () => agent.hasActiveExecution,
    switchPrimary, switchRouteOrigin, probeConnection,
  });
  const localClusterStatus = () => localClusterView(st.cfg, st.hub, isStandby(), isOnline(), clusterCtrl.offer, localSync(), standby?.readConflictNotice?.() ?? null);
  const offlineView = (reason: string, local: boolean) => offlineDeviceView(st.cfg, st.hub, reason, local, {
    standby: isStandby(), hasStandby: Boolean(standby), sync: localSync(), obs: observed, canSwitch: roles.canLeave, urls: ep.currentPrimaryUrls(), failover: clusterCtrl.offer,
  });

  const isSameHub = async (input: DeviceChatInvitation) => {
    if (input.spkiSHA256 !== undefined && input.spkiSHA256 !== st.act.spkiSHA256) return false;
    const sameO = input.hubUrl === st.hub.origin;
    if (!sameO && (!input.hubId || !agent.registered)) return false;
    let id: Awaited<ReturnType<typeof authenticatedPeerHub>>;
    try {
      id = await authenticatedPeerHub({ ...st.cfg, hubUrl: st.hub.origin }, sameO ? 8_000 : 2_000, st.act.spkiSHA256);
    } catch (e) {
      if (!sameO || (e as { code?: unknown })?.code === "device_invitation_invalid") return false;
      throw e;
    }
    if (sameO && input.hubId && input.hubId !== id.hubId) throw invalidDeviceInvitation();
    if (!sameO && (id.hubId !== input.hubId || !id.hubUrls.includes(input.hubUrl))) return false;
    await probeSharedUi().catch(() => { throw deviceHostUnreachable(); });
    if (!agent.registered) throw deviceHostUnreachable();
    return true;
  };

  const fetchHub = (u: URL, ms: number) => fetchPeerHub(u, { method: "GET", redirect: "error", headers: { authorization: `Bearer ${st.cfg.clientToken}` }, signal: AbortSignal.timeout(ms) }, st.act.spkiSHA256, st.act.nodeId);
  const museBleHubApi: PeerMuseBleHubApi = {
    async getPersonalBots() {
      let up: Response;
      try {
        up = await fetchHub(new URL("/api/remote-agents/bots", st.hub), 8_000);
      } catch {
        throw httpErr(`无法连接主脑 ${st.hub.origin}，请确认主脑在线后重试。`, 503, "hub_unreachable");
      }
      if (!up.ok) throw httpErr(`无法读取主脑个人助理状态（HTTP ${up.status}）。`, up.status === 401 || up.status === 403 ? up.status : 502);
      return await up.json() as PersonalBotsWorkspaceSnapshot;
    },
    async commitMusePairing(accountId, patch) {
      let up: Response;
      try {
        up = await fetchPeerHub(
          new URL(`/api/remote-agents/bots/${encodeURIComponent(accountId)}`, st.hub),
          {
            method: "PATCH",
            redirect: "error",
            headers: {
              authorization: `Bearer ${st.cfg.clientToken}`,
              "content-type": "application/json",
              origin: st.hub.origin,
            },
            body: JSON.stringify(patch),
            signal: AbortSignal.timeout(15_000),
          },
          st.act.spkiSHA256,
          st.act.nodeId,
        );
      } catch {
        throw httpErr(`无法连接主脑 ${st.hub.origin} 保存配对凭据。`, 503, "hub_unreachable");
      }
      if (!up.ok) {
        const detail = await up.json().catch(() => undefined) as { error?: unknown } | undefined;
        const msg = typeof detail?.error === "string" && detail.error.trim()
          ? detail.error.trim()
          : `主脑保存配对凭据失败（HTTP ${up.status}）。`;
        throw httpErr(msg, up.status >= 400 && up.status < 600 ? up.status : 502);
      }
    },
  };
  const ok = (res: http.ServerResponse, b: unknown) => jsonReply(res, 200, b);
  const deny = (res: http.ServerResponse, s: number, error: string) => jsonReply(res, s, { error });
  const runAsync = (res: http.ServerResponse, fn: () => Promise<void>, fb: string, onlyClient = false) => {
    void fn().catch((e: unknown) => {
      const r = errorReplyFields(e, fb, undefined, onlyClient);
      jsonReply(res, r.status, r.body);
    });
  };

  const deviceApi: Record<string, (req: http.IncomingMessage, res: http.ServerResponse, t: URL) => void> = {
    "GET /api/devices/cluster-status": (_req, res) => {
      const local = localClusterStatus();
      if (!local.primaryOnline) return ok(res, local);
      runAsync(res, async () => {
        const up = await fetchHub(new URL("/api/devices/cluster-status", st.hub), 3_000).catch(() => undefined);
        const ext = up?.ok ? await up.json().catch(() => ({})) as Partial<ClusterLocalStatusView> : {};
        ok(res, { ...local, ...(ext.failbackOffer && { failbackOffer: ext.failbackOffer }), ...(!local.conflictBackupNotice && ext.conflictBackupNotice && { conflictBackupNotice: ext.conflictBackupNotice }) });
      }, "获取集群状态失败。");
    },
    "POST /api/devices/promote": (req, res) => runAsync(res, async () => {
      const raw = await readBody(req, 32 * 1024);
      const b = raw.length ? tryJson<{ targetNodeId?: unknown }>(raw.toString("utf8")) : {};
      if (!b) throw httpErr("切换请求无效。", 400);
      const tid = typeof b.targetNodeId === "string" && b.targetNodeId.trim() ? b.targetNodeId.trim() : st.cfg.deviceId;
      if (tid === st.cfg.deviceId) return startAfterRes(res, await clusterCtrl.executeLocalPromotion({ reason: "failover", requestedId: reqTxId(req), requirePrimaryOffline: false }));
      const sw = await clusterCtrl.executeRemotePromotion(tid);
      ok(res, { delegated: true, targetNodeId: tid, status: "ready", targetRole: "joined", epoch: sw.epoch, hubUrl: sw.url });
    }, "切换主机失败。"),
    "GET /api/devices/role-transition": (_req, res, t) => {
      const ch = roles.lookup(t.searchParams.get("id") ?? "");
      return ch ? ok(res, ch) : deny(res, 404, "未找到切换记录。");
    },
    "GET /api/devices/offline-cache": (_req, res, t) => runAsync(res, async () => {
      await offlineCache.ready;
      ok(res, buildOfflineSnapshotResponse(offlineCache, t.searchParams.get("topic") ?? undefined));
    }, "读取离线缓存失败。"),
    "POST /api/devices/leave": (req, res) => {
      if (!roles.canLeave) return deny(res, 409, "不支持在线退出主机。");
      try {
        const ch = roles.leave(st.cfg, reqTxId(req));
        opts.museBlePairing?.close();
        media.invalidateAll();
        prefetcher.reset();
        offlineCache.invalidateAll("left_hub");
        startAfterRes(res, ch);
      } catch (e) { deny(res, 409, errMsg(e, "无法切换模式。")); }
    },
    "POST /api/devices/join": (req, res) => runAsync(res, async () => {
      const { input, force, rootDir } = await readJoinReq(req);
      if ([`http://127.0.0.1:${st.port}`, `http://localhost:${st.port}`].includes(input.hubUrl)) throw httpErr("无法接入本机入口。", 400);
      const checkTasks = async () => { if (!force && agent.hasActiveExecution) throw httpErr("本机正在执行任务。", 409, "local_tasks_running"); };
      const ch = roles.join(input, checkTasks, reqTxId(req), rootDir ?? st.cfg.rootDir, { config: st.cfg, isSameHub: () => isSameHub(input) });
      opts.museBlePairing?.close();
      media.invalidateAll();
      prefetcher.reset();
      offlineCache.invalidateAll("joined_new_hub");
      startAfterRes(res, ch);
    }, "无法处理接入请求。", true),
    "GET /api/devices": (req, res, t) => {
      const local = isLocalCtrl(req);
      const upUrl = new URL(t.toString());
      upUrl.searchParams.delete("token");
      runAsync(res, async () => {
        try {
          const up = await fetchHub(upUrl, 5_000);
          if (up.ok) {
            const d = await up.json() as DeviceInterconnectionView;
            const flag = (v?: boolean) => Boolean(v) && local;
            return ok(res, { ...d, currentDeviceKnown: local, canSwitchRole: roles.canLeave && local, canManageHub: flag(d.canManageHub), canManageStandby: flag(d.canManageStandby), canManagePublicAccess: flag(d.canManagePublicAccess) });
          }
          if (up.status === 401 || up.status === 403) {
            media.invalidateAll();
            prefetcher.reset();
            offlineCache.invalidateAll("device_revoked");
            return ok(res, offlineView("主机已移除此设备或已关闭互联。", local));
          }
          ok(res, offlineView(`主机响应异常（HTTP ${up.status}）。`, local));
        } catch { ok(res, offlineView(st.rErr ?? `无法连接主机 ${st.hub.origin}。`, local)); }
      }, "读取设备列表失败。");
    },
  };

  const server = http.createServer((req, res) => {
    if (!isLoopbackSocket(req.socket.remoteAddress) || ((req.url?.startsWith("/_kulo/cluster/") || req.url === CLUSTER_STATUS_PATH) && req.headers[CLUSTER_AUTH_HEADER])) {
      return void clusterCtrl.handleRemoteCluster(req, res).catch(() => (res.headersSent ? res.destroy() : res.writeHead(500, { connection: "close" }).end()));
    }
    const target = localTarget(req, st.port, st.hub);
    if (!target) {
      const perms = req.url?.split("?", 1)[0] === "/api/devices" ? { ...NO_MANAGE, canSwitchRole: false } : {};
      return jsonReply(res, 403, { error: "Forbidden", ...perms });
    }
    const { pathname } = target;
    const method = req.method ?? "";
    if (!/^\/(?:api|_kulo|ws|connect)\//.test(pathname) && tryServeLocalWebAsset(opts.webDistDir, pathname, method, res)) return;
    if (method === "GET" && pathname === "/_kulo/peer-status") {
      return isAuthLocal(req, target) ? ok(res, { deviceId: st.cfg.deviceId, hubUrl: st.hub.origin, ready: st.initReady && isOnline(), error: st.rErr, pid: process.pid, cluster: localClusterStatus() }) : deny(res, 401, "Unauthorized");
    }
    if (method === "GET" && pathname === "/_kulo/instance") {
      const info = { role: "joined" as const, hubUrl: st.hub.origin, ready: st.initReady && isOnline(), error: st.rErr };
      const valid = !st.closed && (owner.proveLocalIdentity(req, res, info) || opts.runtimeOwner?.proveLocalIdentity(req, res, owner.authToken, info));
      return void res.writeHead(valid ? 200 : 403, { "cache-control": "no-store" }).end();
    }
    if (method === "GET" && pathname === "/api/health") return ok(res, { ok: true, version: KULO_VERSION });
    const localAuth = method === "POST" && pathname === "/api/media/session" ? owner.acceptsToken(bearer(req)) && isLocalCtrl(req) : isAuthLocal(req, target);
    const mediaRead = !localAuth ? media.resolveForRead(req, pathname, st.hub.origin, scope()) : undefined;
    if (pathname.startsWith("/api/") && !localAuth && !mediaRead) return deny(res, 401, "Unauthorized");
    if (LOCAL_PATHS.has(pathname) && !isLocalCtrl(req)) return deny(res, 403, "请在本机操作。");
    if (method === "DELETE" && pathname === "/api/devices/cluster-conflict-notice") {
      standby?.clearConflictNotice?.();
      if (!isOnline()) return ok(res, { ok: true });
    }
    const handler = deviceApi[`${method} ${pathname}`];
    if (handler) return handler(req, res, target);
    if (localAuth && opts.museBlePairing && tryHandlePeerMuseBleRoute(req, res, pathname, opts.museBlePairing, museBleHubApi)) return;
    proxyPeerHttpRequest({
      request: req, response: res, target, activeHub: st.hub, clientToken: st.cfg.clientToken, httpAgent: st.httpAgent,
      httpsAgent: st.httpsRoute.agent, pinnedHttpsRoute: st.httpsRoute,
      activeSpkiSHA256: st.act.spkiSHA256 === st.cfg.hubSpkiSHA256 ? sec.pairedPushPin : undefined,
      activeUpstreams: upstreams, hubScope: scope(), proxyConnectTimeoutMs: proxyMs, mediaSessions: media, mediaRead,
      offlineCache, isUpstreamOnline: isOnline,
    });
  });

  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  server.on("upgrade", (req, sock, head) => {
    if (!isLoopbackSocket(req.socket.remoteAddress)) return void sock.destroy();
    const target = localTarget(req, st.port, st.hub);
    const end = (s: string) => sock.end(`HTTP/1.1 ${s}\r\nConnection: close\r\n\r\n`);
    if (!target || !WS_UPGRADE_RE.test(target.pathname)) return void end("403 Forbidden");
    if (!isAuthLocal(req, target)) return void end("401 Unauthorized");
    const wsHooks = target.pathname === "/ws/client" ? {
      onUpstreamTextMessage: (raw: string) => offlineCache.observeWsFrame(raw),
      onUpstreamClose: (code: number) => {
        if (code === 4001) {
          media.invalidateAll();
          prefetcher.reset();
          offlineCache.invalidateAll("ws_unauthorized");
        }
      },
    } : undefined;
    browserWs.forward(req, sock, head, target, st.cfg.clientToken, target.protocol === "https:" && st.act.spkiSHA256 ? st.httpsRoute.agent : undefined, wsHooks);
  });

  const protectedPaths = [...new Set([path.dirname(cfgPath), ...(opts.protectedPaths ?? []).map((e) => path.resolve(e))])];
  agent = new KuloEnvAgent({
    hubUrl: envWs(), spkiSHA256: st.act.spkiSHA256, pairedDevice: true,
    getMobileSpkiSHA256: () => (st.lastRegPin = getStPin() ?? opts.getMobileSpkiSHA256?.() ?? opts.mobileSpkiSHA256),
    selectTransport: async (signal) => {
      await prepareStTls();
      signal.throwIfAborted();
      const t = await ep.selectPrimaryRoute(signal);
      signal.throwIfAborted();
      installRoute(t);
      st.dialGen = ep.cooldown.networkGeneration;
      return { wsUrl: envWs(t.origin), spkiSHA256: t.spkiSHA256 };
    },
    onTransportFailure: (wsUrl) => {
      if (st.dialGen === ep.cooldown.networkGeneration && wsUrl === envWs()) ep.cooldown.recordFailure(st.hub.origin);
    },
    envId: st.cfg.deviceId, name: st.cfg.name, rootDir: st.cfg.rootDir, authToken: st.cfg.envToken, protectedPaths,
    getListenPort: () => (st.port > 0 ? st.port : undefined), warmStandbyCapable: Boolean(standby),
    getClusterEpoch: () => st.cfg.cluster?.epoch, getStandbyPublicKey: () => standby?.getStandbyPublicKey(), getIdentityPublicKey: () => standby?.getIdentityPublicKey(),
    onHubRegistration: (meta) => applyUpd(() => {
      const prevS = scope();
      const expHub = peerScopeHubId(st.cfg);
      if (meta.hubId && expHub && meta.hubId !== expHub) return;
      ep.routeInstalled();
      persist((p) => ({ ...p, ...meta }));
      if (st.createOnReg) {
        saveNewRegisteredPeerConfig(st.cfg, cfgPath);
        st.createOnReg = false;
      }
      media.bindHubScope(prevS, scope());
      refreshRoute(meta.hubSpkiSHA256);
    }),
    onRelayConfig: (dir) => {
      if (st.closed) return;
      if (!st.relay) {
        if (!dir.enabled) {
          void st.ingress?.releaseIdleListener().catch(logRelay);
          return agent.sendRelayStatus({ configRevision: dir.configRevision, state: "stopped", activeConnections: 0 });
        }
        st.ingress ??= new PublicIngressManager({ stateDir: path.dirname(cfgPath), onLog: opts.onLog });
        const ve = new VoiceEdgeServer({
          publicIngress: st.ingress,
          onReady: (m) => { if (!st.closed && st.voiceEdge === ve) agent.sendVoiceEdgeReady(m); },
          onEvent: (m) => { if (!st.closed && st.voiceEdge === ve) agent.sendVoiceEdgeEvent(m); },
          onClosed: (m) => { if (!st.closed && st.voiceEdge === ve) agent.sendVoiceEdgeClosed(m); },
        });
        st.voiceEdge = ve;
        const rs: RelayServer = new RelayServer({
          publicIngress: st.ingress, getWsRelayTarget, voiceEdge: ve,
          onStatusChange: (rep) => { if (!st.closed && st.relay === rs) agent.sendRelayStatus(rep); },
        });
        st.relay = rs;
      }
      void st.relay.applyConfig(dir).catch(logRelay);
      if (dir.enabled && dir.allowRelay !== false) {
        queueMicrotask(() => {
          const n = ep.relayControlTarget(st.act.nodeId);
          if (n && n.origin !== st.hub.origin) applyUpd(() => switchRouteOrigin(n.origin, n.spkiSHA256));
        });
      }
    },
    onVoiceEdgeOpen: (msg) => {
      if (st.closed || !st.voiceEdge?.enabled) {
        return agent.sendVoiceEdgeReady({ callId: msg.callId, ok: false, error: "Voice Edge is disabled on this Env" });
      }
      st.voiceEdge.openSession(msg);
    },
    onVoiceEdgeCommand: (msg) => { if (!st.closed) st.voiceEdge?.handleCommand(msg); },
    onVoiceEdgeClose: (msg) => { if (!st.closed) st.voiceEdge?.closeSession(msg); },
    onClusterTopology: (t) => { if (isClusterTopology(t)) applyUpd(() => applyTopology(t)); },
    onStandbyAuth: (auth) => {
      if (!standby) return;
      if (!auth.enabled) return void revokeStandby("standby_disabled");
      const pub = standby.getStandbyPublicKey();
      void (async () => {
        const keys = pub ? { standbyPublicKey: pub, identityPublicKey: standby.getIdentityPublicKey() } : await standby.ensureSyncKeys();
        persist((p) => ({ ...p, standby: { enabled: true, syncToken: auth.syncToken, publicKey: keys.standbyPublicKey, ...(keys.identityPublicKey && { identityPublicKey: keys.identityPublicKey }) } }));
        rebind("0.0.0.0");
        configureStandby();
      })().catch(() => {});
    },
    onSyncAvailable: (n) => { if (isStandby()) standby?.notifySyncAvailable(n); },
    onStandbyWipe: (r) => void revokeStandby(r),
    onClusterHandover: ({ hubId, epoch, newPrimaryUrls, newPrimaryNodeId: nid }) => {
      if ((st.cfg.cluster?.hubId && hubId !== st.cfg.cluster.hubId) || (st.cfg.cluster && epoch <= st.cfg.cluster.epoch)) return;
      const urls = newPrimaryUrls.filter(Boolean);
      if (urls.length) void ep.probeClusterNode(urls, st.cfg.clientToken, undefined, { nodeId: nid }).then(({ url }) => switchPrimary(url, nid), () => switchPrimary(urls[0]!, nid));
    },
    onConnectionStateChange: (reg, code) => {
      if (reg) return clusterCtrl.resetFail();
      sec.cancel();
      prefetcher.reset();
      st.voiceEdge?.closeAllSessions("hub_disconnected", false);
      if (code !== SSH_PEER_RETIRED || opts.updateMode !== "peer-bundle" || st.closed) return;
      st.retiring = true;
      void closePeer().then(() => opts.onStandbyRetired?.(), (e) => {
        log(errMsg(e, "原设备服务未能完整关闭。"));
        opts.onStandbyRetired?.(e);
      });
    },
    ...(opts.updateMode !== undefined && { updateMode: opts.updateMode }),
    ...(opts.headlessReceipt && { headlessReceipt: opts.headlessReceipt }),
    ...(opts.macInventoryHash && { macInventoryHash: opts.macInventoryHash }),
    ...(opts.onRemoteUpdate && {
      onRemoteUpdate: (request, ctx) => opts.onRemoteUpdate!(request, {
        ...ctx, hubOrigin: st.hub.origin, clientToken: st.cfg.clientToken,
        spkiSHA256: st.act.spkiSHA256, nodeId: st.act.nodeId, configPath: cfgPath, closePeer,
      }),
    }),
    ...(opts.heartbeatIdleMs !== undefined && { heartbeatIdleMs: opts.heartbeatIdleMs }),
    ...(opts.heartbeatTimeoutMs !== undefined && { heartbeatTimeoutMs: opts.heartbeatTimeoutMs }),
    onLog: opts.onLog,
  });

  await listenServer(server, { port: opts.port ?? st.cfg.localPort ?? 7788, host: st.listenHost });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法启动本机访问入口。");
  st.port = address.port;
  agent.addLocalProtectedPort(st.port);
  let unpubRt: (() => void) | undefined;
  try {
    owner.publish(address);
    unpubRt = opts.runtimeOwner?.publish(address);
  } catch (e) {
    await closeServer(server).catch(() => {});
    throw e;
  }
  if (isStandby()) configureStandby();

  const recordErr = (e: unknown) => {
    const m = errMsg(e, "设备连接失败。");
    if (st.rErr !== m) log(m);
    st.rErr = m;
  };
  const probeSharedUi = (): Promise<void> => {
    if (st.readyProbe) return st.readyProbe;
    const p = verifyPeerSharedUi(st.port, owner.authToken);
    st.readyProbe = p;
    void p.then(() => {
      st.readyProbe = undefined;
      st.initReady = true;
      st.rErr = undefined;
      st.retries = 0;
    }, (e: unknown) => {
      st.readyProbe = undefined;
      recordErr(e);
      if (!st.closed) {
        st.retryT = setTimeout(() => {
          st.retryT = undefined;
          void probeSharedUi();
        }, Math.min(15_000, 1_000 * 2 ** Math.min(st.retries++, 4))).unref();
      }
    });
    return p;
  };
  const upgrades = upgradeChecks(async (signal) => {
    const prev = await sec.sync(signal);
    if (!prev || signal.aborted || st.act !== prev) return;
    const next = await ep.probeBetterRoute(signal);
    if (!signal.aborted && st.act === prev && (!next || !tryUpgrade(next))) refreshStandbyReg();
  }, opts.upgradeCheckIntervalMs);
  const clusterT = setInterval(() => {
    if (!st.closed && !st.probeInFlight) st.probeInFlight = clusterCtrl.runSweep().finally(() => { st.probeInFlight = undefined; });
  }, probeMs).unref();
  const ready = agent.start().then(probeSharedUi);
  ready.catch((e: unknown) => { if (!st.closed) recordErr(e); });

  const closeRelay = async () => {
    await st.voiceEdge?.close().catch(logRelay);
    if (st.retiring) await st.relay?.retireForStandby();
    else if (st.prom && opts.publicIngress) await st.relay?.handOffToHub();
    else await st.relay?.close({ keepListening: true });
    if (!opts.publicIngress) await st.ingress?.stop();
  };
  const closePeer = () => (st.closing ??= (async () => {
    st.closed = true;
    opts.museBlePairing?.close();
    sec.cancel();
    media.invalidateAll();
    prefetcher.close();
    upgrades.close();
    clearInterval(clusterT);
    clearTimeout(st.retryT);
    await st.rebindQ.catch(() => {});
    for (const r of [...upstreams]) r.destroy();
    st.httpAgent.destroy();
    st.httpsRoute.agent.destroy();
    browserWs.close();
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    const res = await Promise.allSettled([
      offlineCache.close(), standby?.close(), st.stPending, closeRelay(), agent.stop(), closeServer(server),
    ]);
    try {
      unpubRt?.();
    } finally {
      owner.close();
    }
    const fail = res.find((r) => r.status === "rejected");
    if (fail) throw fail.reason;
  })());

  function probeConnection() {
    if (st.closed) return;
    const now = Date.now();
    st.resumeUntil = Math.max(st.resumeUntil, now + graceMs);
    clusterCtrl.touchTick(now);
    clusterCtrl.resetFail();
    ep.networkChanged();
    agent.probeConnection();
    void upgrades.probe(true);
    if (!st.initReady || st.rErr) {
      clearTimeout(st.retryT);
      st.retryT = undefined;
      st.retries = 0;
      void probeSharedUi();
    }
  }

  return {
    url: `http://127.0.0.1:${st.port}`, port: st.port, get authToken() { return owner.authToken; },
    ready, probeConnection, switchHub: switchPrimary, switchRouteOrigin,
    getActiveHubUrl: () => st.hub.origin, probeUpgradeNow: () => upgrades.probe(), close: closePeer,
  };
}

export { renderPeerInstaller } from "./peer-installer.js";
