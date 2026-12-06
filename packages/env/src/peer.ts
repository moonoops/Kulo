import { existsSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  KULO_VERSION, compareAuthorityTuples, isClusterTopology, isValidSpkiSha256,
  type AuthorityTuple, type ClusterConflictBackupNotice, type ClusterFailoverCandidate, type ClusterFailoverOffer,
  type ClusterLocalStatusView, type ClusterNodeStatus, type ClusterSyncAvailableNotification, type ClusterSyncStatus,
  type ClusterTopology, type DeviceChatInvitation, type DeviceInterconnectionView, type DevicePeerConfig,
} from "@kulo/protocol";
import { KuloEnvAgent } from "./agent.js";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, createClusterAuthHeader, ID_RE, isLoopbackSocket } from "./cluster-security.js";
import { DeviceRoleTransitions, type PreparedDeviceRoleChange } from "./device-role-transitions.js";
import { CLUSTER_PROBE_TIMEOUT_MS, clusterHubUrls, createPeerEndpointSelector, type ObservedClusterNode, type PeerRouteTarget } from "./endpoint-selector.js";
import type { LocalInstanceOwner } from "./local-instance.js";
import {
  authenticatedPeerHub, deviceHostUnreachable, fetchPeerHub, getPeerConfigPath,
  invalidDeviceInvitation, normalizePeerHubUrl, peerScopeHubId, readPeerConfig,
  saveNewRegisteredPeerConfig, updatePeerConfig, validatePeerConfig,
} from "./peer-config.js";
export { getPeerConfigPath, readPeerConfig, savePeerConfig, removePeerConfig, installDevicePeer, normalizePeerHubUrl, updatePeerConfig } from "./peer-config.js";
import {
  afterRes, drainAgent, errMsg, errorReplyFields, hasProxyHdrs, httpErr, isLocalCtrl, jsonReply,
  localClusterView, localTarget, NO_MANAGE, offlineDeviceView, PeerBrowserSockets, peerWsUrl,
  readBody, readJoinReq, startAfterRes, tryServeLocalWebAsset, upgradeChecks, verifyPeerSharedUi,
} from "./peer-http-helpers.js";
import { createPeerSecureRouteSync, getHubScope, PeerMediaSessionStore, proxyPeerHttpRequest, retainPairedPeerPin } from "./peer-media-session.js";
import { claimDevicePeer, DevicePeerInUseError, type DevicePeerOwner } from "./peer-runtime-owner.js";
import { createPinnedHttpsAgent } from "./pinned-tls.js";
import { PublicIngressManager } from "./public-ingress.js";
import { RelayServer, type WsRelayTarget } from "./relay-server.js";

const CLUSTER_STATUS_PATH = "/api/cluster/node/status";
const REMOTE_ROUTES = new Set([
  `GET ${CLUSTER_STATUS_PATH}`, "GET /_kulo/cluster/status",
  "POST /_kulo/cluster/prepare-promote", "POST /_kulo/cluster/promote", "POST /_kulo/cluster/handover-accept",
]);
const LOCAL_PATHS = new Set([
  "/api/devices/join", "/api/devices/leave", "/api/devices/role-transition",
  "/api/devices/cluster-status", "/api/devices/promote", "/api/devices/cluster-conflict-notice",
]);
const reqTxId = (req: http.IncomingMessage) => { const h = req.headers["x-kulo-transition-id"]; return typeof h === "string" && ID_RE.test(h) ? h : undefined; };
const listenSrv = (s: http.Server, p: number, h: string) => new Promise<void>((ok, rej) => { s.once("error", rej).listen(p, h, () => { s.off("error", rej); ok(); }); });

interface SyncBase { primaryUrl: string; primaryNodeId: string; primarySpkiSHA256?: string; primaryIdentityPublicKey?: string; epoch: number; syncToken: string }
export interface StandbyHostBridge {
  getStandbyPublicKey(): string | undefined; getIdentityPublicKey(): string | undefined;
  ensureSyncKeys(): Promise<{ standbyPublicKey: string; identityPublicKey: string }>;
  ensureStandbyMobileIdentity?(hubId: string): Promise<string>;
  configureStandby(i: SyncBase & { hubId: string; nodeId: string; onStatus: (s: ClusterSyncStatus) => void; onRevoked: () => void }): void;
  notifySyncAvailable(n: ClusterSyncAvailableNotification): void;
  syncForHandover(i: SyncBase & { targetGeneration: number }): Promise<void>;
  getSyncStatus(): ClusterSyncStatus; canPromote(): boolean;
  resolveClusterClientSecret(id: string): string | undefined; resolveClusterSyncSecret(id: string): string | undefined;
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
}

export async function startDevicePeer(cfgVal: DevicePeerConfig, options: StartDevicePeerOptions = {}): Promise<DevicePeerRuntime> {
  const cfg = validatePeerConfig(cfgVal), cfgPath = path.resolve(options.configPath ?? getPeerConfigPath());
  const owner = claimDevicePeer(cfg, cfgPath, options.authToken);
  try { return await listenDevicePeer(cfg, cfgPath, owner, options); }
  catch (e) { owner.close(); throw e; }
}

async function listenDevicePeer(initCfg: DevicePeerConfig, cfgPath: string, owner: DevicePeerOwner, opts: StartDevicePeerOptions): Promise<DevicePeerRuntime> {
  const roles = opts.roleTransitions ?? new DeviceRoleTransitions({ configPath: cfgPath, startHub: opts.onLeave });
  const canSwitch = roles.canLeave, standby = opts.standbyHost, log = (m: string) => opts.onLog?.(m);
  let cfg = initCfg, createOnReg = opts.configPath !== undefined && !existsSync(cfgPath);
  let hub = new URL(initCfg.hubUrl), act: PeerRouteTarget;
  const ep = createPeerEndpointSelector({ get config() { return cfg; }, get activeHub() { return hub; }, get activeNodeId() { return act?.nodeId; } });
  const netGen = () => ep.cooldown.networkGeneration;
  let dialGen = netGen();
  const initUrls = ep.currentPrimaryUrls(), initOrigin = initUrls.includes(hub.origin) ? hub.origin : initUrls[0];
  if (!initOrigin) throw new Error("无安全主脑地址。");
  act = ep.eligibleTarget(initOrigin)!; hub = new URL(initOrigin);
  const scope = () => getHubScope(hub.origin, peerScopeHubId(cfg), act.nodeId);
  const envWs = (o = hub.origin) => peerWsUrl(o, "/ws/env");
  const findHub = (id?: string) => cfg.cluster?.hubs.find((e) => e.nodeId === id);

  let ingress = opts.publicIngress, relay: RelayServer | undefined;
  if (!initCfg.publicAccess?.enabled || initCfg.publicAccess.allowRelay === false) await ingress?.stop();
  const logRelay = (e: unknown) => log(`Public relay: ${errMsg(e)}`);
  const getWsRelayTarget = (): WsRelayTarget | null => {
    const t = ep.relayControlTarget(act.nodeId);
    return t ? { url: peerWsUrl(t.origin, "/ws/relay"), deviceId: cfg.deviceId, envToken: cfg.envToken, spkiSHA256: t.spkiSHA256 } : null;
  };
  const nonceGuard = new ClusterNonceGuard(60_000, 10_000);
  const sec = createPeerSecureRouteSync(ep, nonceGuard, {
    get config() { return cfg; }, get active() { return act; },
    available: () => !closed && !prom && agent.registered,
    save: (r) => applyUpd(() => persist((p) => ({ ...p, ...r }))),
    tryUpgrade,
  });
  await standby?.ensureSyncKeys().catch((e: unknown) => log(`Standby sync key deferred: ${errMsg(e)}`));

  const { failoverProbeIntervalMs: probeMs = 5_000, failoverOfflineThresholdMs: offMs = 30_000, failoverMinFailedRounds: minFails = 3, resumeGraceMs: graceMs = 8_000, proxyConnectTimeoutMs: proxyMs = 15_000 } = opts;
  const browserWs = new PeerBrowserSockets(), sockets = new Set<Socket>(), upstreams = new Set<http.ClientRequest>(), media = new PeerMediaSessionStore();
  const makeHttps = () => {
    const pin = hub.protocol === "https:" ? act.spkiSHA256 : undefined;
    return {
      origin: hub.origin, spkiSHA256: pin,
      agent: pin ? createPinnedHttpsAgent(pin, { nodeId: act.nodeId, keepAlive: true, timeoutMs: proxyMs }) : new https.Agent({ keepAlive: true }),
    };
  };
  let httpAgent = new http.Agent({ keepAlive: true }), httpsRoute = makeHttps();
  let port = 0, listenHost: "127.0.0.1" | "0.0.0.0" = Boolean(standby && cfg.standby?.enabled) ? "0.0.0.0" : "127.0.0.1";
  let rebindQ = Promise.resolve(), initReady = false, closed = false, prom = false;
  let rErr: string | undefined, retryT: NodeJS.Timeout | undefined, readyProbe: Promise<void> | undefined;
  let retries = 0, lastTick = Date.now(), resumeUntil = 0, fails = 0;
  let offAt: number | undefined, probeInFlight: Promise<void> | undefined, offer: ClusterFailoverOffer | undefined;
  const observed = new Map<string, ObservedClusterNode>();
  let syncSt = standby?.getSyncStatus(), lastRegPin: string | undefined;

  const isStandby = () => Boolean(standby && cfg.standby?.enabled);
  const resetFail = () => { fails = 0; offAt = offer = undefined; };
  let stPin: { hubId: string; pin: string } | undefined, stPending: Promise<void> | undefined;
  const stHubId = () => (!closed && isStandby() ? peerScopeHubId(cfg) : undefined);
  const getStPin = () => (stPin && stPin.hubId === stHubId() ? stPin.pin : undefined);
  const prepareStTls = (): Promise<void> => {
    const hubId = stHubId();
    if (!hubId || !standby?.ensureStandbyMobileIdentity || stPin?.hubId === hubId) return Promise.resolve();
    return stPending ??= standby.ensureStandbyMobileIdentity(hubId).then((pin) => {
      if (hubId !== stHubId()) return;
      if (!isValidSpkiSha256(pin)) throw new Error("Invalid standby TLS pin");
      stPin = { hubId, pin }; refreshStandbyReg();
    }).catch((e: unknown) => log(`Standby TLS unavailable: ${errMsg(e)}`)).finally(() => { stPending = undefined; });
  };
  const bearer = (req: http.IncomingMessage) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const isAuthLocal = (req: http.IncomingMessage, u: URL) => owner.acceptsToken(bearer(req) ?? u.searchParams.get("token") ?? undefined);
  const myTuple = (epoch?: number): AuthorityTuple => ({ epoch: epoch ?? cfg.cluster?.epoch ?? 1, isPreferredPrimary: Boolean(cfg.cluster?.preferredPrimaryNodeId === cfg.deviceId), nodeId: cfg.deviceId });
  const curSync = () => standby?.getSyncStatus() ?? syncSt;
  const isOnline = () => agent.registered && !rErr;
  const closeSrv = () => new Promise<void>((ok, rej) => server.close((e) => (e ? rej(e) : ok())));

  const buildNodeStatus = (): ClusterNodeStatus => {
    const cl = cfg.cluster, s = curSync(), idPub = standby?.getIdentityPublicKey();
    const pri = cl?.primaryNodeId ?? "local", pref = cl?.preferredPrimaryNodeId ?? pri;
    return {
      version: 1, hubId: cl?.hubId ?? cfg.hubId ?? hub.origin, nodeId: cfg.deviceId, name: cfg.name,
      role: isStandby() ? "standby" : "peer", active: false, epoch: cl?.epoch ?? 1, primaryNodeId: pri, preferredPrimaryNodeId: pref,
      isPreferredPrimary: pref === cfg.deviceId && Boolean(cl?.preferredPrimaryNodeId),
      ...(s?.syncedAt !== undefined && { syncedAt: s.syncedAt }), ...(s?.syncedGeneration !== undefined && { syncedGeneration: s.syncedGeneration }),
      ...(s?.state && { syncState: s.state }), canPromote: Boolean(isStandby() && standby?.canPromote() && !prom && canSwitch),
      handoverInProgress: prom, ...(idPub && { identityPublicKey: idPub }),
    };
  };

  const persist = (fn: (p: DevicePeerConfig) => DevicePeerConfig) => {
    const checked = (p: DevicePeerConfig) => retainPairedPeerPin(fn(p), sec.pairedPushPin), next = checked(cfg);
    if (isDeepStrictEqual(next, cfg)) return;
    owner.updateConfig(next); cfg = next;
    try { updatePeerConfig(checked, cfgPath, initCfg); } catch (e) { log(`保存配置失败：${errMsg(e)}`); }
    opts.onClusterUpdate?.(cfg);
  };
  const applyUpd = (fn: () => void) => {
    if (closed) return;
    try { fn(); } catch (e) { recordErr(e); if (e instanceof DevicePeerInUseError) void closePeer().catch(recordErr); }
  };

  const configureStandby = () => {
    if (!standby || !cfg.standby?.enabled) return;
    void prepareStTls();
    const cl = cfg.cluster;
    if (!cl || (act.nodeId && cl.primaryNodeId !== act.nodeId)) return;
    const pri = findHub(cl.primaryNodeId);
    standby.configureStandby({
      hubId: cl.hubId, nodeId: cfg.deviceId, primaryUrl: hub.origin, primaryNodeId: cl.primaryNodeId,
      primarySpkiSHA256: act.spkiSHA256, ...(pri?.identityPublicKey && { primaryIdentityPublicKey: pri.identityPublicKey }),
      epoch: cl.epoch, syncToken: cfg.standby.syncToken,
      onStatus: (s) => { syncSt = s; agent?.sendSyncStatus(s); },
      onRevoked: () => { void revokeStandby("standby_revoked_by_primary"); },
    });
  };

  let agent: KuloEnvAgent;
  const canUpgrade = () => !closed && !prom && agent.registered && !agent.hasActiveExecution && !browserWs.hasInteractiveConnections;
  function refreshStandbyReg() {
    const pin = getStPin();
    if (pin && pin !== lastRegPin && canUpgrade()) agent.reconnectTransport(envWs(), act.spkiSHA256);
  }
  const rebind = (host: "127.0.0.1" | "0.0.0.0") => {
    if (host === listenHost || closed || !port) return;
    rebindQ = rebindQ.then(async () => {
      if (closed || host === listenHost || !port) return;
      browserWs.disconnect(); for (const s of sockets) s.destroy(); sockets.clear();
      await closeSrv().catch(() => {});
      try { await listenSrv(server, port, host); listenHost = host; }
      catch (e) { log(`监听切换失败（${host}:${port}）: ${errMsg(e)}`); await listenSrv(server, port, listenHost); }
    });
  };
  const revokeStandby = async (reason: string) => {
    syncSt = undefined;
    if (cfg.standby) persist((p) => { const n = { ...p }; delete n.standby; return n; });
    await standby?.wipeStandby(reason).catch(() => {}); rebind("127.0.0.1");
  };

  const installRoute = (next: PeerRouteTarget, changePri = false) => {
    const prevS = scope(), changed = next.origin !== hub.origin || next.spkiSHA256 !== act.spkiSHA256;
    if (changePri || cfg.hubUrl !== next.origin || cfg.hubSpkiSHA256 !== next.spkiSHA256) {
      persist((p) => ({ ...p, hubUrl: next.origin, hubSpkiSHA256: next.spkiSHA256, ...(changePri && { hubEndpoints: findHub(next.nodeId)?.endpoints }) }));
    }
    if (!isDeepStrictEqual(act, next)) act = next;
    hub = new URL(next.origin);
    if (!changePri) media.bindHubScope(prevS, scope());
    if (changed || changePri) {
      if (changePri) httpsRoute.agent.destroy(); else drainAgent(httpsRoute.agent);
      httpsRoute = makeHttps(); configureStandby();
      if (!changePri) relay?.refreshControlTarget();
    }
  };
  const switchRouteOrigin = (o: string, spki?: string) => {
    if (closed) return;
    const next = ep.primaryTargetForOrigin(normalizePeerHubUrl(o), spki);
    if (!next) return;
    const changed = next.origin !== hub.origin || (hub.protocol === "https:" && next.spkiSHA256 !== act.spkiSHA256);
    installRoute(next);
    if (changed) { dialGen = netGen(); agent.reconnectTransport(envWs(next.origin), next.spkiSHA256); }
  };
  function tryUpgrade(next: PeerRouteTarget) {
    if (!canUpgrade()) return false;
    const prev = act; applyUpd(() => switchRouteOrigin(next.origin, next.spkiSHA256));
    return act !== prev;
  }
  const switchPrimary = (url: string, nodeId?: string) => {
    if (closed) return;
    const o = normalizePeerHubUrl(url), id = nodeId ?? ep.targetForOrigin(o).nodeId;
    if (id === act.nodeId && ep.primaryTargetForOrigin(o)) return switchRouteOrigin(o);
    const next = ep.eligibleTarget(o, id, id ? undefined : act.spkiSHA256);
    if (!next || (o === hub.origin && next.nodeId === act.nodeId && next.spkiSHA256 === act.spkiSHA256)) return;
    installRoute(next, true); media.invalidateAll();
    for (const r of upstreams) r.destroy(new Error("Cluster primary changed"));
    httpAgent.destroy(); httpAgent = new http.Agent({ keepAlive: true });
    browserWs.disconnect("Cluster primary changed");
    const prevR = relay; relay = undefined; void prevR?.close().catch(logRelay);
    resetFail(); rErr = undefined; retries = 0; dialGen = netGen();
    agent.switchHub(envWs(o), next.spkiSHA256 ?? null, true); void probeSharedUi();
  };
  const refreshRoute = (pin?: string) => {
    const prev = act;
    queueMicrotask(() => {
      if (closed || prev !== act) return;
      if (hub.protocol === "https:" && prev.spkiSHA256 === sec.pairedPushPin && pin && pin !== sec.pairedPushPin) return sec.refresh(pin);
      const t = ep.primaryTargetForOrigin(hub.origin), o = t?.origin ?? ep.currentPrimaryUrls()[0];
      if (o) applyUpd(() => switchRouteOrigin(o, t?.spkiSHA256));
      sec.refresh(pin);
    });
  };
  const applyTopology = (cl: ClusterTopology) => {
    const cur = cfg.cluster, expHub = peerScopeHubId(cfg), { hubId, epoch, primaryNodeId: pid, hubs } = cl;
    if ((expHub && expHub !== hubId) || (cur && cur.hubId === hubId && epoch < cur.epoch)) return;
    sec.cancel();
    const self = hubs.find((e) => e.nodeId === cfg.deviceId), wasSt = Boolean(cfg.standby?.enabled);
    const pri = hubs.find((e) => e.nodeId === pid), chPri = act.nodeId !== undefined && act.nodeId !== pid, prevS = scope();
    persist((p) => ({ ...p, cluster: cl, hubId, ...(pri?.endpoints && !chPri && { hubEndpoints: pri.endpoints }), ...(pri?.spkiSHA256 && !chPri && { hubSpkiSHA256: pri.spkiSHA256 }) }));
    if (chPri) {
      const o = clusterHubUrls(pri).find((u) => ep.eligibleTarget(u, pid, pri?.spkiSHA256));
      if (o) switchPrimary(o, pid);
    } else { act = { ...act, nodeId: pid }; media.bindHubScope(prevS, scope()); refreshRoute(pri?.spkiSHA256); }
    if (wasSt && (!self || self.role !== "standby")) { void revokeStandby("removed_from_cluster_standbys"); return; }
    configureStandby(); if (isStandby()) rebind("0.0.0.0");
  };

  const postRpc = async (h: ClusterTopology["hubs"][number], pq: string, secret: string, payload: unknown, ms: number) => {
    const list = clusterHubUrls(h).flatMap((u) => { const t = ep.eligibleTarget(u, h.nodeId); return t ? [t] : []; });
    const chosen = list.length === 1 ? list[0]! : ep.eligibleTarget((await ep.probeClusterNode(list.map((t) => t.origin), cfg.clientToken, undefined, h)).url, h.nodeId)!;
    const body = JSON.stringify(payload), { header } = createClusterAuthHeader({ secret, nodeId: cfg.deviceId, method: "POST", pathWithQuery: pq, body });
    const res = await fetchPeerHub(`${chosen.origin}${pq}`, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json", [CLUSTER_AUTH_HEADER]: header }, body, signal: AbortSignal.timeout(ms),
    }, chosen.spkiSHA256, h.nodeId);
    return { origin: chosen.origin, res };
  };

  const executeLocalPromotion = async (i: { targetEpoch?: number; reason: "failover" | "handover"; requestedId?: string; requirePrimaryOffline?: boolean }) => {
    if (!isStandby() || !standby) throw httpErr("未启用备用主机。", 409, "standby_not_enabled");
    if (!standby.canPromote()) throw httpErr("备用主机尚未同步就绪。", 409, "standby_not_ready");
    if (prom) throw httpErr("正在切换为主机，请稍候。", 409, "role_switch_busy");
    if (i.requirePrimaryOffline && await ep.isPrimaryCurrentlyReachable()) throw httpErr("主设备仍在线。", 409, "primary_still_reachable");
    const cl = cfg.cluster, base = cl?.epoch ?? 1, targetEpoch = i.targetEpoch && i.targetEpoch > base ? i.targetEpoch : base + 1;
    if (i.reason === "failover" && cl && cfg.standby?.syncToken) {
      const tuple = myTuple(targetEpoch), sibs = cl.hubs.filter((e) => e.nodeId !== cfg.deviceId && e.nodeId !== cl.primaryNodeId && clusterHubUrls(e).length > 0);
      await Promise.all(sibs.map(async (h) => {
        try {
          const { res } = await postRpc(h, "/_kulo/cluster/prepare-promote", cfg.standby!.syncToken, {
            hubId: cl.hubId, epoch: targetEpoch, nodeId: cfg.deviceId, isPreferredPrimary: tuple.isPreferredPrimary, leaseMs: 10_000,
          }, CLUSTER_PROBE_TIMEOUT_MS);
          if (res.status === 409) {
            const p = await res.json().catch(() => ({})) as { error?: string; activeUrl?: string };
            if (p.activeUrl) switchPrimary(p.activeUrl);
            throw httpErr(p.error ?? "另一台备用主机正在切主。", 409, "promote_conflict");
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
        } catch (e) { if ((e as { code?: unknown })?.code === "promote_conflict") throw e; }
      }));
    }
    prom = true;
    return roles.promote(cfg, async () => { try { await standby.preparePromotion({ targetEpoch, reason: i.reason }); } catch (e) { prom = false; throw e; } }, i.requestedId);
  };

  const executeRemotePromotion = async (tid: string) => {
    const cl = cfg.cluster, target = findHub(tid), urls = clusterHubUrls(target);
    if (!cl || target?.role !== "standby" || !urls.length) throw httpErr("找不到备用主机。", 404, "standby_not_found");
    const { origin: url, res } = await postRpc(target, "/_kulo/cluster/promote", cfg.clientToken, { hubId: cl.hubId, requestedBy: cfg.deviceId }, 20_000);
    const p = await res.json().catch(() => ({})) as { error?: string; code?: string; epoch?: number };
    if (!res.ok) throw httpErr(p.error ?? `备用主机拒绝切换（HTTP ${res.status}）。`, res.status, p.code ?? "remote_promote_failed");
    const dl = Date.now() + 25_000, expE = typeof p.epoch === "number" ? p.epoch : cl.epoch + 1;
    while (Date.now() < dl && !closed) {
      try {
        const pr = await ep.probeClusterNode(urls, cfg.clientToken, undefined, { ...target, promoted: true });
        if (pr.status.active && pr.status.epoch >= expE) { switchPrimary(pr.url, target.nodeId); return { epoch: pr.status.epoch, url: pr.url }; }
      } catch {}
      await new Promise((r) => setTimeout(r, 400));
    }
    switchPrimary(url, target.nodeId); return { epoch: expE, url };
  };

  const localClusterStatus = () => localClusterView(cfg, hub, isStandby(), isOnline(), offer, curSync(), standby?.readConflictNotice?.() ?? null);
  const offlineView = (reason: string, local: boolean) => offlineDeviceView(cfg, hub, reason, local, {
    standby: isStandby(), hasStandby: Boolean(standby), sync: curSync(), obs: observed, canSwitch, urls: ep.currentPrimaryUrls(), failover: offer,
  });

  const runSweep = async () => {
    if (closed || prom) return;
    const now = Date.now();
    if (now - lastTick > probeMs + 5_000) { probeConnection(); return; }
    lastTick = now;
    if (isOnline()) { resetFail(); return; }
    if (now < resumeUntil || !cfg.cluster?.hubs.length) return;
    const cl = cfg.cluster, prev = act, gen = netGen();
    const stale = () => closed || prom || gen !== netGen() || cl !== cfg.cluster || prev !== act || isOnline();
    try {
      const { url, status } = await ep.probeClusterNode(ep.currentPrimaryUrls(), cfg.clientToken, undefined, { nodeId: act.nodeId ?? cl.primaryNodeId });
      if (stale()) return;
      if (status.active) {
        if (act.nodeId !== status.nodeId) switchPrimary(url, status.nodeId);
        else if (url !== hub.origin && (!agent.registered || canUpgrade())) switchRouteOrigin(url);
        resetFail(); return;
      }
    } catch {}
    if (stale()) return;
    const { winner, candidates: remoteCands } = await ep.probeOtherHubs(cl, observed);
    if (stale()) return;
    if (winner) { switchPrimary(winner.url, winner.nodeId); return; }
    fails += 1; offAt ??= now;
    if (fails < minFails || now - offAt < offMs) return;
    const s = isStandby() && standby ? standby.getSyncStatus() : undefined;
    const cands: ClusterFailoverCandidate[] = [
      ...(s ? [{
        nodeId: cfg.deviceId, name: cfg.name, urls: [], syncedAt: s.syncedAt, syncedGeneration: s.syncedGeneration,
        syncState: s.state, reachable: true, isSelf: true, canPromote: standby!.canPromote() && !prom && canSwitch,
      }] : []),
      ...remoteCands(),
    ];
    offer = cands.some((e) => e.reachable && e.canPromote)
      ? { offlinePrimaryNodeId: cl.primaryNodeId, offlinePrimaryName: findHub(cl.primaryNodeId)?.name ?? hub.host, offlineSince: offAt, candidates: cands } : undefined;
  };

  let lease: { holder: AuthorityTuple; expiresAt: number } | undefined;
  const handleRemoteCluster = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const rawUrl = req.url ?? "", key = `${req.method ?? ""} ${rawUrl}`, reply = (s: number, b: unknown) => jsonReply(res, s, b, true);
    if ((!rawUrl.startsWith("/_kulo/cluster/") && rawUrl !== CLUSTER_STATUS_PATH) ||
        rawUrl.includes("\\") || rawUrl.includes("?") || req.headers.origin || req.headers.cookie ||
        hasProxyHdrs(req) || req.headers["sec-fetch-site"] === "cross-site" || !REMOTE_ROUTES.has(key)) {
      res.writeHead(403, { connection: "close" }).end("Forbidden"); return;
    }
    if (!isStandby() || !standby) return reply(403, { error: "未启用备用主机。", code: "standby_disabled" });
    const body = req.method === "POST" ? await readBody(req, 64 * 1024) : Buffer.alloc(0);
    const hdr = typeof req.headers[CLUSTER_AUTH_HEADER] === "string" ? req.headers[CLUSTER_AUTH_HEADER] : undefined;
    const verify = (fn: (id: string) => string | undefined, checkRevoked = true) => {
      const a = nonceGuard.verifyAndConsume({
        headerValue: hdr, method: req.method ?? "GET", pathWithQuery: rawUrl, body: req.method === "POST" ? body : undefined,
        resolveSecret: checkRevoked ? (id) => (standby.isRevokedDevice(id) ? undefined : fn(id)) : fn,
      });
      if (!a.ok) { reply(401, { error: "Unauthorized", code: a.reason }); return null; }
      return a;
    };
    const parse = <T>(msg: string) => { try { return JSON.parse(body.toString("utf8")) as T; } catch { reply(400, { error: msg }); return null; } };
    const runProm = async (fn: () => Promise<{ change: PreparedDeviceRoleChange; body: unknown }>, fb: string, code?: string) => {
      try { const o = await fn(); afterRes(res, o.change.start); reply(202, o.body); }
      catch (e) { const r = errorReplyFields(e, fb, code); reply(r.status, r.body); }
    };
    const cl = cfg.cluster, cliSec = (id: string) => standby.resolveClusterClientSecret(id), syncSec = (id: string) => standby.resolveClusterSyncSecret(id);
    if (key === "GET /_kulo/cluster/status" || key === `GET ${CLUSTER_STATUS_PATH}`) {
      if (verify((id) => cliSec(id) ?? syncSec(id))) reply(200, buildNodeStatus());
      return;
    }
    if (key === "POST /_kulo/cluster/prepare-promote") {
      const auth = verify(syncSec);
      const p = auth && parse<{ hubId?: string; epoch?: number; nodeId?: string; isPreferredPrimary?: boolean; leaseMs?: number }>("租约请求无效。");
      if (!auth || !p) return;
      if (!p.hubId || p.hubId !== cl?.hubId || typeof p.epoch !== "number" || p.nodeId !== auth.nodeId) return reply(400, { error: "租约参数不匹配。" });
      const reqT: AuthorityTuple = { epoch: p.epoch, isPreferredPrimary: p.isPreferredPrimary === true, nodeId: auth.nodeId }, now = Date.now();
      if ((prom && compareAuthorityTuples(myTuple((cl?.epoch ?? 1) + 1), reqT) >= 0) ||
          (lease && lease.expiresAt > now && compareAuthorityTuples(lease.holder, reqT) > 0)) {
        return reply(409, { error: "更高优先级备用主机正在切主。", code: "promote_conflict" });
      }
      lease = { holder: reqT, expiresAt: now + Math.min(Math.max(p.leaseMs ?? 10_000, 2_000), 20_000) };
      return reply(200, { granted: true, expiresAt: lease.expiresAt });
    }
    if (key === "POST /_kulo/cluster/promote") {
      if (!verify(cliSec)) return;
      return runProm(async () => {
        const epoch = (cl?.epoch ?? 1) + 1, change = await executeLocalPromotion({ targetEpoch: epoch, reason: "failover", requirePrimaryOffline: true });
        return { change, body: { ...change.receipt, epoch } };
      }, "切主失败。", "promote_failed");
    }
    if (key === "POST /_kulo/cluster/handover-accept") {
      const syncToken = cfg.standby?.syncToken;
      if (!verify((id) => (id === cl?.primaryNodeId ? syncToken : undefined), false)) return;
      const p = parse<{ hubId?: string; targetEpoch?: number; finalGeneration?: number; primaryUrl?: string }>("交接请求无效。");
      if (!p) return;
      if (!cl || !syncToken || p.hubId !== cl.hubId || typeof p.targetEpoch !== "number" || p.targetEpoch <= cl.epoch || typeof p.finalGeneration !== "number") {
        return reply(400, { error: "交接参数无效或纪元过期。" });
      }
      return runProm(async () => {
        const pid = cl.primaryNodeId, h = findHub(pid), route = ep.handoverTarget(pid, p.primaryUrl);
        if (!route) throw new Error("无安全交接地址。");
        await standby.syncForHandover({
          primaryUrl: route.origin, primaryNodeId: pid, primarySpkiSHA256: route.spkiSHA256,
          ...(h?.identityPublicKey && { primaryIdentityPublicKey: h.identityPublicKey }),
          epoch: cl.epoch, targetGeneration: p.finalGeneration!, syncToken,
        });
        const change = await executeLocalPromotion({ targetEpoch: p.targetEpoch, reason: "handover", requirePrimaryOffline: false });
        return { change, body: { accepted: true, targetEpoch: p.targetEpoch, transitionId: change.receipt.id } };
      }, "备用主机交接失败。");
    }
  };

  const isSameHub = async (input: DeviceChatInvitation) => {
    if (input.spkiSHA256 !== undefined && input.spkiSHA256 !== act.spkiSHA256) return false;
    const sameO = input.hubUrl === hub.origin;
    if (!sameO && (!input.hubId || !agent.registered)) return false;
    let id: Awaited<ReturnType<typeof authenticatedPeerHub>>;
    try { id = await authenticatedPeerHub({ ...cfg, hubUrl: hub.origin }, sameO ? 8_000 : 2_000, act.spkiSHA256); }
    catch (e) { if (!sameO || (e as { code?: unknown })?.code === "device_invitation_invalid") return false; throw e; }
    if (sameO && input.hubId && input.hubId !== id.hubId) throw invalidDeviceInvitation();
    if (!sameO && (id.hubId !== input.hubId || !id.hubUrls.includes(input.hubUrl))) return false;
    await probeSharedUi().catch(() => { throw deviceHostUnreachable(); });
    if (!agent.registered) throw deviceHostUnreachable();
    return true;
  };

  const fetchHub = (u: URL, ms: number) => fetchPeerHub(u, { method: "GET", redirect: "error", headers: { authorization: `Bearer ${cfg.clientToken}` }, signal: AbortSignal.timeout(ms) }, act.spkiSHA256, act.nodeId);
  const ok = (res: http.ServerResponse, b: unknown) => jsonReply(res, 200, b);
  const deny = (res: http.ServerResponse, s: number, error: string) => jsonReply(res, s, { error });
  const runAsync = (res: http.ServerResponse, fn: () => Promise<void>, fb: string, onlyClient = false) => {
    void fn().catch((e: unknown) => { const r = errorReplyFields(e, fb, undefined, onlyClient); jsonReply(res, r.status, r.body); });
  };

  const deviceApi: Record<string, (req: http.IncomingMessage, res: http.ServerResponse, t: URL) => void> = {
    "GET /api/devices/cluster-status": (_req, res) => {
      const local = localClusterStatus();
      if (!local.primaryOnline) return ok(res, local);
      runAsync(res, async () => {
        let m = local;
        try {
          const up = await fetchHub(new URL("/api/devices/cluster-status", hub), 3_000);
          if (up.ok) {
            const { failbackOffer, conflictBackupNotice } = await up.json() as Partial<ClusterLocalStatusView>;
            m = { ...local, ...(failbackOffer && { failbackOffer }), ...(!local.conflictBackupNotice && conflictBackupNotice && { conflictBackupNotice }) };
          }
        } catch {}
        ok(res, m);
      }, "获取集群状态失败。");
    },
    "POST /api/devices/promote": (req, res) => runAsync(res, async () => {
      const raw = await readBody(req, 32 * 1024);
      let b: { targetNodeId?: unknown } = {};
      if (raw.length) { try { b = JSON.parse(raw.toString("utf8")); } catch { throw httpErr("切换请求无效。", 400); } }
      const tid = typeof b.targetNodeId === "string" && b.targetNodeId.trim() ? b.targetNodeId.trim() : cfg.deviceId;
      if (tid === cfg.deviceId) return startAfterRes(res, await executeLocalPromotion({ reason: "failover", requestedId: reqTxId(req), requirePrimaryOffline: false }));
      const sw = await executeRemotePromotion(tid);
      ok(res, { delegated: true, targetNodeId: tid, status: "ready", targetRole: "joined", epoch: sw.epoch, hubUrl: sw.url });
    }, "切换主机失败。"),
    "GET /api/devices/role-transition": (_req, res, t) => { const ch = roles.lookup(t.searchParams.get("id") ?? ""); if (ch) ok(res, ch); else deny(res, 404, "未找到切换记录。"); },
    "POST /api/devices/leave": (req, res) => {
      if (!canSwitch) return deny(res, 409, "不支持在线退出主机。");
      try { const ch = roles.leave(cfg, reqTxId(req)); media.invalidateAll(); startAfterRes(res, ch); }
      catch (e) { deny(res, 409, errMsg(e, "无法切换模式。")); }
    },
    "POST /api/devices/join": (req, res) => runAsync(res, async () => {
      const { input, force, rootDir } = await readJoinReq(req);
      if ([`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(input.hubUrl)) throw httpErr("无法接入本机入口。", 400);
      const checkTasks = async () => { if (!force && agent.hasActiveExecution) throw httpErr("本机正在执行任务。", 409, "local_tasks_running"); };
      const ch = roles.join(input, checkTasks, reqTxId(req), rootDir ?? cfg.rootDir, { config: cfg, isSameHub: () => isSameHub(input) });
      media.invalidateAll(); startAfterRes(res, ch);
    }, "无法处理接入请求。", true),
    "GET /api/devices": (req, res, t) => {
      const local = isLocalCtrl(req), upUrl = new URL(t.toString()); upUrl.searchParams.delete("token");
      runAsync(res, async () => {
        try {
          const up = await fetchHub(upUrl, 5_000);
          if (up.ok) {
            const d = await up.json() as DeviceInterconnectionView, f = (v?: boolean) => Boolean(v) && local;
            const { canManageHub: mh, canManageStandby: ms, canManagePublicAccess: mp } = d;
            return ok(res, { ...d, currentDeviceKnown: local, canSwitchRole: canSwitch && local, canManageHub: f(mh), canManageStandby: f(ms), canManagePublicAccess: f(mp) });
          }
          if (up.status === 401 || up.status === 403) { media.invalidateAll(); return ok(res, offlineView("主机已移除此设备或已关闭互联。", local)); }
          ok(res, offlineView(`主机响应异常（HTTP ${up.status}）。`, local));
        } catch { ok(res, offlineView(rErr ?? `无法连接主机 ${hub.origin}。`, local)); }
      }, "读取设备列表失败。");
    },
  };

  const server = http.createServer((req, res) => {
    if (!isLoopbackSocket(req.socket.remoteAddress) || ((req.url?.startsWith("/_kulo/cluster/") || req.url === CLUSTER_STATUS_PATH) && req.headers[CLUSTER_AUTH_HEADER])) {
      void handleRemoteCluster(req, res).catch(() => { if (!res.headersSent) res.writeHead(500, { connection: "close" }).end(); else res.destroy(); });
      return;
    }
    const target = localTarget(req, port, hub);
    if (!target) {
      const perms = req.url?.split("?", 1)[0] === "/api/devices" ? { ...NO_MANAGE, canSwitchRole: false } : {};
      return jsonReply(res, 403, { error: "Forbidden", ...perms });
    }
    const { pathname } = target, method = req.method ?? "";
    if (!/^\/(?:api|_kulo|ws|connect)\//.test(pathname) && tryServeLocalWebAsset(opts.webDistDir, pathname, method, res)) return;
    if (method === "GET" && pathname === "/_kulo/peer-status")
      return isAuthLocal(req, target) ? ok(res, { deviceId: cfg.deviceId, hubUrl: hub.origin, ready: initReady && isOnline(), error: rErr, pid: process.pid, cluster: localClusterStatus() }) : deny(res, 401, "Unauthorized");
    if (method === "GET" && pathname === "/_kulo/instance") {
      const st = { role: "joined" as const, hubUrl: hub.origin, ready: initReady && isOnline(), error: rErr };
      const valid = !closed && (owner.proveLocalIdentity(req, res, st) || opts.runtimeOwner?.proveLocalIdentity(req, res, owner.authToken, st));
      res.writeHead(valid ? 200 : 403, { "cache-control": "no-store" }).end(); return;
    }
    if (method === "GET" && pathname === "/api/health") return ok(res, { ok: true, version: KULO_VERSION });

    const localAuth = method === "POST" && pathname === "/api/media/session" ? owner.acceptsToken(bearer(req)) && isLocalCtrl(req) : isAuthLocal(req, target);
    const mediaRead = !localAuth ? media.resolveForRead(req, pathname, hub.origin, scope()) : undefined;
    if (pathname.startsWith("/api/") && !localAuth && !mediaRead) return deny(res, 401, "Unauthorized");
    if (LOCAL_PATHS.has(pathname) && !isLocalCtrl(req)) return deny(res, 403, "请在本机操作。");
    if (method === "DELETE" && pathname === "/api/devices/cluster-conflict-notice") {
      standby?.clearConflictNotice?.();
      if (!isOnline()) return ok(res, { ok: true });
    }
    const handler = deviceApi[`${method} ${pathname}`];
    if (handler) return handler(req, res, target);

    proxyPeerHttpRequest({
      request: req, response: res, target, activeHub: hub, clientToken: cfg.clientToken, httpAgent,
      httpsAgent: httpsRoute.agent, pinnedHttpsRoute: httpsRoute,
      activeSpkiSHA256: act.spkiSHA256 === cfg.hubSpkiSHA256 ? sec.pairedPushPin : undefined,
      activeUpstreams: upstreams, hubScope: scope(), proxyConnectTimeoutMs: proxyMs, mediaSessions: media, mediaRead,
    });
  });

  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  server.on("upgrade", (req, sock, head) => {
    if (!isLoopbackSocket(req.socket.remoteAddress)) { sock.destroy(); return; }
    const target = localTarget(req, port, hub), end = (s: string) => { sock.end(`HTTP/1.1 ${s}\r\nConnection: close\r\n\r\n`); };
    if (!target || !(/^\/ws\/(?:client|computer-preview)$|^\/api\/voice\/calls\/[^/]+\/socket$/.test(target.pathname))) return end("403 Forbidden");
    if (!isAuthLocal(req, target)) return end("401 Unauthorized");
    browserWs.forward(req, sock, head, target, cfg.clientToken, target.protocol === "https:" && act.spkiSHA256 ? httpsRoute.agent : undefined);
  });

  const protectedPaths = [...new Set([path.dirname(cfgPath), ...(opts.protectedPaths ?? []).map((e) => path.resolve(e))])];
  agent = new KuloEnvAgent({
    hubUrl: envWs(), spkiSHA256: act.spkiSHA256,
    getMobileSpkiSHA256: () => (lastRegPin = getStPin() ?? opts.getMobileSpkiSHA256?.() ?? opts.mobileSpkiSHA256),
    selectTransport: async (signal) => {
      await prepareStTls(); signal.throwIfAborted();
      const t = await ep.selectPrimaryRoute(signal); signal.throwIfAborted();
      installRoute(t); dialGen = netGen();
      return { wsUrl: envWs(t.origin), spkiSHA256: t.spkiSHA256 };
    },
    onTransportFailure: (wsUrl) => { if (dialGen === netGen() && wsUrl === envWs()) ep.cooldown.recordFailure(hub.origin); },
    envId: cfg.deviceId, name: cfg.name, rootDir: cfg.rootDir, authToken: cfg.envToken, protectedPaths,
    getListenPort: () => (port > 0 ? port : undefined), warmStandbyCapable: Boolean(standby),
    getClusterEpoch: () => cfg.cluster?.epoch, getStandbyPublicKey: () => standby?.getStandbyPublicKey(), getIdentityPublicKey: () => standby?.getIdentityPublicKey(),
    onHubRegistration: (meta) => applyUpd(() => {
      const prevS = scope(), expHub = peerScopeHubId(cfg);
      if (meta.hubId && expHub && meta.hubId !== expHub) return;
      persist((p) => ({ ...p, ...meta }));
      if (createOnReg) { saveNewRegisteredPeerConfig(cfg, cfgPath); createOnReg = false; }
      media.bindHubScope(prevS, scope()); refreshRoute(meta.hubSpkiSHA256);
    }),
    onRelayConfig: (dir) => {
      if (closed) return;
      if (!relay) {
        if (!dir.enabled) { void ingress?.releaseIdleListener().catch(logRelay); agent.sendRelayStatus({ configRevision: dir.configRevision, state: "stopped", activeConnections: 0 }); return; }
        ingress ??= new PublicIngressManager({ stateDir: path.dirname(cfgPath), onLog: opts.onLog });
        const rs: RelayServer = new RelayServer({ publicIngress: ingress, getWsRelayTarget, onStatusChange: (rep) => { if (!closed && relay === rs) agent.sendRelayStatus(rep); } });
        relay = rs;
      }
      void relay.applyConfig(dir).catch(logRelay);
      if (dir.enabled) queueMicrotask(() => { const n = ep.relayControlTarget(act.nodeId); if (n && n.origin !== hub.origin) applyUpd(() => switchRouteOrigin(n.origin, n.spkiSHA256)); });
    },
    onClusterTopology: (t) => { if (isClusterTopology(t)) applyUpd(() => applyTopology(t)); },
    onStandbyAuth: (st) => {
      if (!standby) return;
      if (!st.enabled) return void revokeStandby("standby_disabled");
      const pub = standby.getStandbyPublicKey();
      void (async () => {
        const { standbyPublicKey: publicKey, identityPublicKey } = pub ? { standbyPublicKey: pub, identityPublicKey: standby.getIdentityPublicKey() } : await standby.ensureSyncKeys();
        persist((p) => ({ ...p, standby: { enabled: true, syncToken: st.syncToken, publicKey, ...(identityPublicKey && { identityPublicKey }) } }));
        rebind("0.0.0.0"); configureStandby();
      })().catch(() => {});
    },
    onSyncAvailable: (n) => { if (isStandby()) standby?.notifySyncAvailable(n); },
    onStandbyWipe: (r) => void revokeStandby(r),
    onClusterHandover: ({ hubId, epoch, newPrimaryUrls, newPrimaryNodeId: nid }) => {
      if ((cfg.cluster?.hubId && hubId !== cfg.cluster.hubId) || (cfg.cluster && epoch <= cfg.cluster.epoch)) return;
      const urls = newPrimaryUrls.filter(Boolean);
      if (urls.length) void ep.probeClusterNode(urls, cfg.clientToken, undefined, { nodeId: nid }).then(({ url }) => switchPrimary(url, nid), () => switchPrimary(urls[0]!, nid));
    },
    onConnectionStateChange: (reg) => { if (reg) resetFail(); else sec.cancel(); },
    ...(opts.heartbeatIdleMs !== undefined && { heartbeatIdleMs: opts.heartbeatIdleMs }),
    ...(opts.heartbeatTimeoutMs !== undefined && { heartbeatTimeoutMs: opts.heartbeatTimeoutMs }),
    onLog: opts.onLog,
  });

  await listenSrv(server, opts.port ?? cfg.localPort ?? 7788, listenHost);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法启动本机访问入口。");
  port = address.port;
  let unpubRt: (() => void) | undefined;
  try { owner.publish(address); unpubRt = opts.runtimeOwner?.publish(address); }
  catch (e) { await closeSrv().catch(() => {}); throw e; }
  if (isStandby()) configureStandby();

  const recordErr = (e: unknown) => { const m = errMsg(e, "设备连接失败。"); if (rErr !== m) log(m); rErr = m; };
  const probeSharedUi = (): Promise<void> => {
    if (readyProbe) return readyProbe;
    const p = (readyProbe = verifyPeerSharedUi(port, owner.authToken));
    void p.then(() => { readyProbe = undefined; initReady = true; rErr = undefined; retries = 0; }, (e: unknown) => {
      readyProbe = undefined; recordErr(e);
      if (!closed) retryT = setTimeout(() => { retryT = undefined; void probeSharedUi(); }, Math.min(15_000, 1_000 * 2 ** Math.min(retries++, 4))).unref();
    });
    return p;
  };

  const upgrades = upgradeChecks(async (signal) => {
    const prev = await sec.sync(signal);
    if (!prev || signal.aborted || act !== prev) return;
    const next = await ep.probeBetterRoute(signal);
    if (!signal.aborted && act === prev && (!next || !tryUpgrade(next))) refreshStandbyReg();
  }, opts.upgradeCheckIntervalMs);
  const clusterT = setInterval(() => { if (!closed && !probeInFlight) probeInFlight = runSweep().finally(() => { probeInFlight = undefined; }); }, probeMs).unref();
  const ready = agent.start().then(probeSharedUi);
  ready.catch((e: unknown) => { if (!closed) recordErr(e); });

  let closing: Promise<void> | undefined;
  const closePeer = () => (closing ??= (async () => {
    closed = true; sec.cancel(); media.invalidateAll(); upgrades.close(); clearInterval(clusterT); clearTimeout(retryT);
    await rebindQ.catch(() => {});
    for (const r of [...upstreams]) r.destroy();
    httpAgent.destroy(); httpsRoute.agent.destroy(); browserWs.close(); for (const s of sockets) s.destroy(); server.closeAllConnections?.();
    const res = await Promise.allSettled([
      standby?.close(), stPending,
      Promise.resolve(prom && opts.publicIngress ? relay?.handOffToHub() : relay?.close({ keepListening: true })).then(() => (!opts.publicIngress ? ingress?.stop() : undefined)),
      agent.stop(), closeSrv(),
    ]);
    try { unpubRt?.(); } finally { owner.close(); }
    const fail = res.find((r) => r.status === "rejected");
    if (fail) throw fail.reason;
  })());

  function probeConnection() {
    if (closed) return;
    const now = Date.now();
    resumeUntil = Math.max(resumeUntil, now + graceMs); lastTick = now; resetFail();
    ep.networkChanged(); agent.probeConnection(); void upgrades.probe(true);
    if (!initReady || rErr) { clearTimeout(retryT); retryT = undefined; retries = 0; void probeSharedUi(); }
  }

  return {
    url: `http://127.0.0.1:${port}`, port, get authToken() { return owner.authToken; },
    ready, probeConnection, switchHub: switchPrimary, switchRouteOrigin,
    getActiveHubUrl: () => hub.origin, probeUpgradeNow: () => upgrades.probe(), close: closePeer,
  };
}

export async function runInstalledPeer(configPath = getPeerConfigPath()): Promise<DevicePeerRuntime> {
  const cfg = readPeerConfig(configPath);
  if (!cfg) throw new Error("尚未加入主脑，请先运行设备接入命令。");
  return startDevicePeer(cfg, { configPath, onLog: console.log });
}
export { renderPeerInstaller } from "./peer-installer.js";
