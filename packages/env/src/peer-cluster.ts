import type http from "node:http";
import {
  compareAuthorityTuples, FAILBACK_COMMIT_PATH, failbackClaim, type AuthorityTuple, type ClusterFailoverCandidate, type ClusterFailoverOffer,
  type ClusterNodeStatus, type ClusterSyncStatus, type ClusterTopology, type DevicePeerConfig,
} from "@kulo/protocol";
import { CLUSTER_AUTH_HEADER, type ClusterNonceGuard, createClusterAuthHeader } from "./cluster-security.js";
import type { DeviceRoleTransitions, PreparedDeviceRoleChange } from "./device-role-transitions.js";
import {
  CLUSTER_PROBE_TIMEOUT_MS, clusterHubUrls, type createPeerEndpointSelector,
  type ObservedClusterNode, type PeerRouteTarget,
} from "./endpoint-selector.js";
import { fetchPeerHub } from "./peer-config.js";
import { afterRes, errorReplyFields, hasProxyHdrs, httpErr, jsonReply, readBody } from "./peer-http-helpers.js";
import type { StandbyHostBridge } from "./peer.js";
import { tryJson } from "./platform-fs.js";

export const CLUSTER_STATUS_PATH = "/api/cluster/node/status";

export interface PeerClusterHost {
  readonly st: { readonly cfg: DevicePeerConfig; readonly hub: URL; readonly act: PeerRouteTarget; readonly closed: boolean; readonly resumeUntil: number; prom: boolean };
  readonly ep: ReturnType<typeof createPeerEndpointSelector>; readonly roles: DeviceRoleTransitions;
  readonly standby?: StandbyHostBridge; readonly nonceGuard: ClusterNonceGuard;
  readonly observed: Map<string, ObservedClusterNode>;
  readonly probeMs: number; readonly offMs: number; readonly minFails: number;
  isRegistered(): boolean; isStandby(): boolean; isOnline(): boolean; canUpgrade(): boolean;
  hasActiveExecution?(): boolean;
  curSync(): ClusterSyncStatus | undefined;
  switchPrimary(url: string, nodeId?: string): void;
  switchRouteOrigin(origin: string, spki?: string): void;
  probeConnection(): void;
}

export function createPeerClusterController(h: PeerClusterHost) {
  const { st } = h;
  let lastTick = Date.now();
  let failState: { fails: number; offAt?: number; offer?: ClusterFailoverOffer } = { fails: 0 };
  let lease: { holder: AuthorityTuple; expiresAt: number } | undefined;

  const findHub = (id?: string) => st.cfg.cluster?.hubs.find((e) => e.nodeId === id);
  const myTuple = (epoch?: number): AuthorityTuple => ({
    epoch: epoch ?? st.cfg.cluster?.epoch ?? 1,
    isPreferredPrimary: Boolean(st.cfg.cluster?.preferredPrimaryNodeId === st.cfg.deviceId),
    nodeId: st.cfg.deviceId,
  });
  const resetFail = () => { failState = { fails: 0 }; };
  const canRequestPromotion = (id: string) => h.standby?.canManageStandby?.(id) === true;
  const canRequestLocal = () => !h.isStandby() || canRequestPromotion(st.cfg.deviceId);

  const buildNodeStatus = (): ClusterNodeStatus => {
    const cl = st.cfg.cluster;
    const s = h.curSync();
    const idPub = h.standby?.getIdentityPublicKey();
    const pri = cl?.primaryNodeId ?? "local";
    const pref = cl?.preferredPrimaryNodeId ?? pri;
    return {
      version: 1, hubId: cl?.hubId ?? st.cfg.hubId ?? st.hub.origin, nodeId: st.cfg.deviceId, name: st.cfg.name,
      role: h.isStandby() ? "standby" : "peer", active: false, epoch: cl?.epoch ?? 1, primaryNodeId: pri,
      preferredPrimaryNodeId: pref, isPreferredPrimary: pref === st.cfg.deviceId && Boolean(cl?.preferredPrimaryNodeId),
      ...(s?.syncedAt !== undefined && { syncedAt: s.syncedAt }), ...(s?.syncedGeneration !== undefined && { syncedGeneration: s.syncedGeneration }),
      ...(s?.state && { syncState: s.state }), canPromote: Boolean(h.isStandby() && h.standby?.canPromote() && !st.prom && h.roles.canLeave),
      handoverInProgress: st.prom, ...(idPub && { identityPublicKey: idPub }),
    };
  };

  const postRpc = async (entry: ClusterTopology["hubs"][number], pq: string, secret: string, payload: unknown, ms: number) => {
    const list = clusterHubUrls(entry).map((u) => h.ep.eligibleTarget(u, entry.nodeId)).filter((t): t is PeerRouteTarget => Boolean(t));
    const chosen = list.length === 1 ? list[0]! : h.ep.eligibleTarget((await h.ep.probeClusterNode(list.map((t) => t.origin), st.cfg.clientToken, undefined, entry)).url, entry.nodeId)!;
    const body = JSON.stringify(payload);
    const { header } = createClusterAuthHeader({ secret, nodeId: st.cfg.deviceId, method: "POST", pathWithQuery: pq, body });
    const res = await fetchPeerHub(`${chosen.origin}${pq}`, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json", [CLUSTER_AUTH_HEADER]: header }, body, signal: AbortSignal.timeout(ms),
    }, chosen.spkiSHA256, entry.nodeId);
    return { origin: chosen.origin, res };
  };

  // A lost reply is ambiguous. Repeat only the same decision, with a fresh
  // request nonce, and require a signed receipt bound to that exact attempt.
  async function confirmFailback(route: PeerRouteTarget, pid: string, secret: string, body: string) {
    const pathWithQuery = FAILBACK_COMMIT_PATH;
    for (let attempt = 0; ; attempt++) {
      const { header, nonce } = createClusterAuthHeader({ secret, nodeId: st.cfg.deviceId, method: "POST", pathWithQuery, body });
      try {
        const r = await fetchPeerHub(route.origin + pathWithQuery, {
          method: "POST", redirect: "error", headers: { [CLUSTER_AUTH_HEADER]: header }, body, signal: AbortSignal.timeout(3_000),
        }, route.spkiSHA256, pid);
        if (r.status === 409) { await r.body?.cancel(); break; }
        const receipt = r.ok && (await r.json() as { receipt?: string }).receipt;
        if (!receipt || !h.nonceGuard.verifyAndConsume({
          headerValue: receipt, method: "ACK", pathWithQuery, body: nonce + body, resolveSecret: id => id === pid ? secret : undefined,
        }).ok) throw new Error("未确认原主机交接决定。");
        return;
      } catch (e) {
        if (st.closed || attempt >= 2) throw e;
        await new Promise(r => setTimeout(r, 250));
      }
    }
    throw new Error("回切请求已失效。");
  }

  const executeLocalPromotion = async (i: { targetEpoch?: number; reason: "failover" | "handover"; requestedId?: string; requirePrimaryOffline?: boolean }, requester = st.cfg.deviceId) => {
    if (!h.isStandby() || !h.standby) throw httpErr("未启用备用主机。", 409, "standby_not_enabled");
    if (i.reason === "failover" && !canRequestPromotion(requester)) {
      throw httpErr("请通过已配对的电脑发起主机切换。", 403, "standby_control_required");
    }
    if (!h.standby.canPromote()) throw httpErr("备用主机尚未同步就绪。", 409, "standby_not_ready");
    if (st.prom) throw httpErr("正在切换为主机，请稍候。", 409, "role_switch_busy");
    if (i.requirePrimaryOffline && await h.ep.isPrimaryCurrentlyReachable()) throw httpErr("主设备仍在线。", 409, "primary_still_reachable");
    const cl = st.cfg.cluster;
    const base = cl?.epoch ?? 1;
    const targetEpoch = i.targetEpoch && i.targetEpoch > base ? i.targetEpoch : base + 1;
    if (i.reason === "failover" && cl && st.cfg.standby?.syncToken) {
      const tuple = myTuple(targetEpoch);
      const sibs = cl.hubs.filter((e) => e.nodeId !== st.cfg.deviceId && e.nodeId !== cl.primaryNodeId && clusterHubUrls(e).length > 0);
      await Promise.all(sibs.map(async (entry) => {
        try {
          const { res } = await postRpc(entry, "/_kulo/cluster/prepare-promote", st.cfg.standby!.syncToken, {
            hubId: cl.hubId, epoch: targetEpoch, nodeId: st.cfg.deviceId, isPreferredPrimary: tuple.isPreferredPrimary, leaseMs: 10_000,
          }, CLUSTER_PROBE_TIMEOUT_MS);
          if (res.status === 409) {
            const p = await res.json().catch(() => ({})) as { error?: string; activeUrl?: string };
            if (p.activeUrl) h.switchPrimary(p.activeUrl);
            throw httpErr(p.error ?? "另一台备用主机正在切主。", 409, "promote_conflict");
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
        } catch (e) {
          if ((e as { code?: unknown })?.code === "promote_conflict") throw e;
        }
      }));
    }
    st.prom = true;
    return h.roles.promote(st.cfg, async () => {
      try {
        await h.standby!.preparePromotion({ targetEpoch, reason: i.reason });
      } catch (e) {
        st.prom = false;
        throw e;
      }
    }, i.requestedId);
  };

  const executeRemotePromotion = async (tid: string) => {
    if (!canRequestLocal()) throw httpErr("请通过已配对的电脑发起主机切换。", 403, "standby_control_required");
    const cl = st.cfg.cluster;
    const target = findHub(tid);
    const urls = clusterHubUrls(target);
    if (!cl || target?.role !== "standby" || !urls.length) throw httpErr("找不到备用主机。", 404, "standby_not_found");
    const { origin: url, res } = await postRpc(target, "/_kulo/cluster/promote", st.cfg.clientToken, { hubId: cl.hubId, requestedBy: st.cfg.deviceId }, 20_000);
    const p = await res.json().catch(() => ({})) as { error?: string; code?: string; epoch?: number };
    if (!res.ok) throw httpErr(p.error ?? `备用主机拒绝切换（HTTP ${res.status}）。`, res.status, p.code ?? "remote_promote_failed");
    const dl = Date.now() + 25_000;
    const expE = typeof p.epoch === "number" ? p.epoch : cl.epoch + 1;
    while (Date.now() < dl && !st.closed) {
      const pr = await h.ep.probeClusterNode(urls, st.cfg.clientToken, undefined, { ...target, promoted: true }).catch(() => undefined);
      if (pr?.status.active && pr.status.epoch >= expE) {
        h.switchPrimary(pr.url, target.nodeId);
        return { epoch: pr.status.epoch, url: pr.url };
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    h.switchPrimary(url, target.nodeId);
    return { epoch: expE, url };
  };

  const runSweep = async () => {
    if (st.closed || st.prom) return;
    const now = Date.now();
    if (now - lastTick > h.probeMs + 5_000) return h.probeConnection();
    lastTick = now;
    if (h.isOnline()) return resetFail();
    if (now < st.resumeUntil || !st.cfg.cluster?.hubs.length) return;
    const cl = st.cfg.cluster;
    const prev = st.act;
    const gen = h.ep.cooldown.networkGeneration;
    const stale = () => st.closed || st.prom || gen !== h.ep.cooldown.networkGeneration || cl !== st.cfg.cluster || prev !== st.act || h.isOnline();
    const pri = await h.ep.probeClusterNode(h.ep.currentPrimaryUrls(), st.cfg.clientToken, undefined, { nodeId: prev.nodeId ?? cl.primaryNodeId }).catch(() => undefined);
    if (stale()) return;
    if (pri?.status.active) {
      if (st.act.nodeId !== pri.status.nodeId) h.switchPrimary(pri.url, pri.status.nodeId);
      else if (pri.url !== st.hub.origin && (!h.isRegistered() || h.canUpgrade())) h.switchRouteOrigin(pri.url);
      return resetFail();
    }
    const { winner, candidates: remoteCands } = await h.ep.probeOtherHubs(cl, h.observed);
    if (stale()) return;
    if (winner) return h.switchPrimary(winner.url, winner.nodeId);
    if (!canRequestLocal()) return resetFail();
    failState.fails += 1;
    failState.offAt ??= now;
    if (failState.fails < h.minFails || now - failState.offAt < h.offMs) return;
    const s = h.isStandby() && h.standby ? h.standby.getSyncStatus() : undefined;
    const cands: ClusterFailoverCandidate[] = [
      ...(s ? [{ nodeId: st.cfg.deviceId, name: st.cfg.name, urls: [], syncedAt: s.syncedAt, syncedGeneration: s.syncedGeneration, syncState: s.state, reachable: true, isSelf: true, canPromote: h.standby!.canPromote() && !st.prom && h.roles.canLeave }] : []),
      ...remoteCands(),
    ];
    failState.offer = cands.some((e) => e.reachable && e.canPromote)
      ? { offlinePrimaryNodeId: cl.primaryNodeId, offlinePrimaryName: findHub(cl.primaryNodeId)?.name ?? st.hub.host, offlineSince: failState.offAt, candidates: cands } : undefined;
  };

  const handleRemoteCluster = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const rawUrl = req.url ?? "";
    const reply = (s: number, b: unknown) => jsonReply(res, s, b, true);
    const verify = (fn: (id: string) => string | undefined, checkRevoked = true) => {
      const a = h.nonceGuard.verifyAndConsume({
        headerValue: typeof req.headers[CLUSTER_AUTH_HEADER] === "string" ? req.headers[CLUSTER_AUTH_HEADER] : undefined,
        method: req.method ?? "GET", pathWithQuery: rawUrl, body: req.method === "POST" ? body : undefined,
        resolveSecret: checkRevoked ? (id) => (h.standby!.isRevokedDevice(id) ? undefined : fn(id)) : fn,
      });
      if (!a.ok) reply(401, { error: "Unauthorized", code: a.reason });
      return a.ok ? a : null;
    };
    const parse = <T>(msg: string) => {
      const v = tryJson<T>(body.toString("utf8"));
      if (v === undefined) reply(400, { error: msg });
      return v ?? null;
    };
    const runProm = async (fn: () => Promise<{ change: PreparedDeviceRoleChange; body: unknown }>, fb: string, code?: string) => {
      try {
        const o = await fn();
        afterRes(res, o.change.start);
        reply(202, o.body);
      } catch (e) {
        const r = errorReplyFields(e, fb, code);
        reply(r.status, r.body);
      }
    };
    const statusRoute = () => {
      if (verify((id) => h.standby!.resolveClusterClientSecret(id) ?? h.standby!.resolveClusterSyncSecret(id))) reply(200, buildNodeStatus());
    };
    const cl = st.cfg.cluster;
    const routes: Record<string, () => void | Promise<void>> = {
      [`GET ${CLUSTER_STATUS_PATH}`]: statusRoute,
      "GET /_kulo/cluster/status": statusRoute,
      "POST /_kulo/cluster/prepare-promote": () => {
        const auth = verify((id) => h.standby!.resolveClusterSyncSecret(id));
        const p = auth && parse<{ hubId?: string; epoch?: number; nodeId?: string; isPreferredPrimary?: boolean; leaseMs?: number }>("租约请求无效。");
        if (!auth || !p) return;
        const validLeaseMs = p.leaseMs === undefined || (typeof p.leaseMs === "number" && Number.isFinite(p.leaseMs) && p.leaseMs > 0);
        if (
          !p.hubId || p.hubId !== cl?.hubId || typeof p.epoch !== "number"
          || !Number.isSafeInteger(p.epoch) || p.epoch < 1 || !validLeaseMs || p.nodeId !== auth.nodeId
        ) {
          return reply(400, { error: "租约参数不匹配。" });
        }
        const reqT: AuthorityTuple = { epoch: p.epoch, isPreferredPrimary: p.isPreferredPrimary === true, nodeId: auth.nodeId };
        const now = Date.now();
        if ((st.prom && compareAuthorityTuples(myTuple((cl?.epoch ?? 1) + 1), reqT) >= 0) || (lease && lease.expiresAt > now && compareAuthorityTuples(lease.holder, reqT) > 0)) {
          return reply(409, { error: "更高优先级备用主机正在切主。", code: "promote_conflict" });
        }
        lease = { holder: reqT, expiresAt: now + Math.min(Math.max(p.leaseMs ?? 10_000, 2_000), 20_000) };
        reply(200, { granted: true, expiresAt: lease.expiresAt });
      },
      "POST /_kulo/cluster/promote": () => {
        const auth = verify((id) => h.standby!.resolveClusterClientSecret(id));
        if (!auth) return;
        return runProm(async () => {
          const epoch = (cl?.epoch ?? 1) + 1;
          const change = await executeLocalPromotion({ targetEpoch: epoch, reason: "failover", requirePrimaryOffline: true }, auth.nodeId);
          return { change, body: { ...change.receipt, epoch } };
        }, "切主失败。", "promote_failed");
      },
      "POST /_kulo/cluster/handover-accept": () => {
        const syncToken = st.cfg.standby?.syncToken;
        if (!verify((id) => (id === cl?.primaryNodeId ? syncToken : undefined), false)) return;
        const automatic = rawUrl === "/_kulo/cluster/failback-accept";
        const p = parse<{ hubId?: string; targetEpoch?: number; finalGeneration?: number; primaryUrl?: string; decisionId?: string }>("交接请求无效。");
        if (!p) return;
        if (
          !cl || !syncToken || p.hubId !== cl.hubId
          || typeof p.targetEpoch !== "number" || !Number.isSafeInteger(p.targetEpoch) || p.targetEpoch <= cl.epoch
          || (automatic && (p.targetEpoch !== cl.epoch + 1 || typeof p.decisionId !== "string" || !/^[a-f0-9-]{36}$/.test(p.decisionId)))
          || typeof p.finalGeneration !== "number" || !Number.isSafeInteger(p.finalGeneration) || p.finalGeneration < 0
        ) {
          return reply(400, { error: "交接参数无效或纪元过期。" });
        }
        return runProm(async () => {
          const pid = cl.primaryNodeId;
          const route = h.ep.handoverTarget(pid, p.primaryUrl);
          if (!route) throw new Error("无安全交接地址。");
          const idKey = findHub(pid)?.identityPublicKey;
          await h.standby!.syncForHandover({
            primaryUrl: route.origin, primaryNodeId: pid, primarySpkiSHA256: route.spkiSHA256,
            ...(idKey && { primaryIdentityPublicKey: idKey }), epoch: cl.epoch, targetGeneration: p.finalGeneration!, syncToken,
          });
          if (automatic && (st.closed || cl.epoch !== st.cfg.cluster?.epoch || pid !== st.cfg.cluster.primaryNodeId ||
              cl.hubId !== st.cfg.cluster.hubId || syncToken !== st.cfg.standby?.syncToken)) throw new Error("回切期间主机已变更。");
          if (automatic && h.hasActiveExecution?.()) throw new Error("设备仍有正在运行的任务。");
          const change = await executeLocalPromotion({ targetEpoch: p.targetEpoch, reason: "handover", requirePrimaryOffline: false });
          if (automatic) {
            // A timeout before the old writer commits cancels this reservation.
            // Never start the new writer without the old host's persisted demotion.
            try {
              const claim = failbackClaim(cl.hubId, st.cfg.deviceId, p.targetEpoch!, p.finalGeneration!, p.decisionId!);
              await confirmFailback(route, pid, syncToken, claim);
            } catch (error) {
              change.cancel();
              st.prom = false;
              throw error;
            }
          }
          return { change, body: { accepted: true, targetEpoch: p.targetEpoch, transitionId: change.receipt.id } };
        }, "备用主机交接失败。");
      },
    };
    routes["POST /_kulo/cluster/failback-accept"] = routes["POST /_kulo/cluster/handover-accept"]!;
    const routeKey = `${req.method ?? ""} ${rawUrl}`;
    const handler = Object.hasOwn(routes, routeKey) ? routes[routeKey] : undefined;
    if (!handler || req.headers.origin || req.headers.cookie || hasProxyHdrs(req) || req.headers["sec-fetch-site"] === "cross-site") {
      return void res.writeHead(403, { connection: "close" }).end("Forbidden");
    }
    if (!h.isStandby() || !h.standby) return reply(403, { error: "未启用备用主机。", code: "standby_disabled" });
    const body = req.method === "POST" ? await readBody(req, 64 * 1024) : Buffer.alloc(0);
    await handler();
  };

  return {
    get offer() { return failState.offer; },
    resetFail,
    touchTick: (now: number) => { lastTick = now; },
    executeLocalPromotion,
    executeRemotePromotion,
    runSweep,
    handleRemoteCluster,
  };
}
