import {
  CONNECTION_ROUTE_PRIORITY as PRIO, classifyIpAddress, isConnectionRoute, isAuthorityHigher,
  isValidClusterOrigin, isValidSpkiSha256, validatePublicHost,
  type AuthorityTuple, type ClusterFailoverCandidate, type ClusterHubEndpoint, type ClusterNodeStatus,
  type ClusterTopology, type ConnectionRoute, type DevicePeerConfig, type PeerConnectionEndpoint,
} from "@kulo/protocol";
import { CLUSTER_AUTH_HEADER, createClusterAuthHeader } from "./cluster-security.js";
import { fetchPeerHub, normalizePeerHubUrl } from "./peer-config.js";

export const CLUSTER_PROBE_TIMEOUT_MS = 5_000;
export interface ObservedClusterNode { status: ClusterNodeStatus; url: string; observedAt: number }
interface HubTarget { nodeId?: string; spkiSHA256?: string; promoted?: boolean }
export interface PeerRouteTarget extends Omit<HubTarget, "promoted">, PeerConnectionEndpoint {}
type RouteProbe<T> = (target: PeerRouteTarget, signal: AbortSignal) => Promise<T>;
interface PeerState { readonly config: DevicePeerConfig; readonly activeHub: URL; readonly activeNodeId?: string }

const isPub = (r: ConnectionRoute) => r === "public" || r === "relay";
const isIpv6Origin = (origin: string) => {
  try { return new URL(origin).hostname.startsWith("["); } catch { return false; }
};
const REMOTE_COMPETE_TIER = PRIO.relay * 10;
// Keep the wire order for older clients. Within direct public ingress, IPv6
// strictly outranks IPv4/domain (Happy Eyeballs stagger + steady-state upgrade).
// Pinned Tailscale endpoints race pinned relays in the shared remote tier.
export const routeTier = (t: PeerRouteTarget) => {
  if (t.route === "public") return PRIO.public * 10 + (isIpv6Origin(t.origin) ? 0 : 1);
  if (t.route === "tailscale" && t.origin.startsWith("https:") && t.tlsPinned !== false && isValidSpkiSha256(t.spkiSHA256)) {
    return REMOTE_COMPETE_TIER;
  }
  return PRIO[t.route] * 10;
};
const isUnsup = (s: number) => s === 404 || s === 405 || s === 501;
const httpErr = (s: number) => Object.assign(new Error(`HTTP ${s}`), { status: s });
const idErr = (m: string) => Object.assign(new Error(m), { code: "kulo_hub_identity_mismatch" });
const mobEps = (h?: ClusterHubEndpoint) => h?.mobile?.candidates ?? [];
const allEps = (h?: ClusterHubEndpoint) => [...(h?.endpoints ?? []), ...mobEps(h)];
const epOrigins = (es?: readonly PeerConnectionEndpoint[]) => (es ?? []).map((e) => e.origin);
export const clusterHubUrls = (h?: ClusterHubEndpoint): string[] => [...new Set([...(h?.urls ?? []), ...epOrigins(h?.endpoints)])];
const hasOrigin = (h: ClusterHubEndpoint, o: string) => h.urls.includes(o) || allEps(h).some((e) => e.origin === o);

function routeCtx(peer: PeerState) {
  const { config: cfg, activeHub, activeNodeId } = peer, cl = cfg.cluster, hubs = cl?.hubs ?? [], cfgEps = cfg.hubEndpoints ?? [];
  const pri = hubs.find((h) => h.nodeId === cl?.primaryNodeId), matches = hubs.filter((h) => hasOrigin(h, cfg.hubUrl));
  const pin = cfg.hubSpkiSHA256, pinned = pin && (matches.length ? matches : hubs).find((h) => h.spkiSHA256 === pin || h.mobile?.spkiSHA256 === pin);
  const saved = pinned || (matches.length === 1 ? matches[0] : pri), nodeId = activeNodeId ?? saved?.nodeId ?? cl?.primaryNodeId;
  const current = hubs.find((h) => h.nodeId === nodeId), isCur = !saved || saved.nodeId === nodeId, configured = isCur ? cfgEps : [];
  const adv = [...cfgEps, ...hubs.flatMap(allEps)];
  return {
    cfg, active: activeHub.origin, hubs, current, nodeId, isCur, configured,
    selfRelays: new Set(adv.filter((e) => e.relayNodeId === cfg.deviceId).map((e) => e.origin)),
    pubEps: new Map(adv.filter((e) => isPub(e.route)).map((e) => [e.origin, e])),
  };
}
type Ctx = ReturnType<typeof routeCtx>;

function resolveTarget(c: Ctx, origin: string, req: HubTarget) {
  const cfgMatch = origin === c.active || (c.isCur && origin === c.cfg.hubUrl) || c.configured.some((e) => e.origin === origin);
  const matches = c.hubs.filter((h) => hasOrigin(h, origin)), belongs = cfgMatch || Boolean(c.current && matches.includes(c.current));
  const hub = req.nodeId ? c.hubs.find((h) => h.nodeId === req.nodeId) : belongs ? c.current : matches[0];
  const nodeId = req.nodeId ?? hub?.nodeId ?? (cfgMatch ? c.nodeId : undefined), paired = belongs && nodeId === c.nodeId;
  const eps = [...allEps(hub), ...(paired ? c.configured : [])].filter((e) => e.origin === origin);
  const mobPin = mobEps(hub).some((e) => e.origin === origin) ? hub?.mobile?.spkiSHA256 : undefined;
  const spkiSHA256 = req.spkiSHA256 ?? (paired && c.isCur ? c.cfg.hubSpkiSHA256 : undefined) ?? hub?.spkiSHA256 ?? mobPin;
  const promoted = req.promoted === true && Boolean(hub) && hub!.nodeId === req.nodeId && clusterHubUrls(hub).includes(origin) && (!hub!.spkiSHA256 || spkiSHA256 === hub!.spkiSHA256);
  return { nodeId, spkiSHA256, paired, promoted, eps };
}

function checkedRoute(origin: string, ep: PeerConnectionEndpoint | undefined, t: HubTarget): PeerRouteTarget | undefined {
  if (!isValidClusterOrigin(origin) || (ep && !isConnectionRoute(ep.route))) return;
  const u = new URL(origin), cls = classifyIpAddress(u.hostname, [u.hostname]);
  const route: ConnectionRoute = ep?.route === "relay" ? "relay" : cls === "public" ? "public" : ep ? ep.route
    : cls === "tailscale" || u.hostname.replace(/\.$/u, "").endsWith(".ts.net") ? "tailscale"
    : validatePublicHost(u.hostname).ok ? "public" : "lan";
  if (isPub(route) && (u.protocol !== "https:" || !isValidSpkiSha256(t.spkiSHA256))) return;
  return { ...ep, origin, route, nodeId: t.nodeId, spkiSHA256: t.spkiSHA256 };
}

function safeRoute(c: Ctx, origin: string, req: HubTarget) {
  if (c.selfRelays.has(origin)) return;
  const t = resolveTarget(c, origin, req);
  return checkedRoute(origin, t.eps.find((e) => isPub(e.route)) ?? c.pubEps.get(origin) ?? t.eps[0], t);
}

function primaryRoutes(c: Ctx, req?: { origin: string; spkiSHA256?: string }) {
  if (req?.spkiSHA256 !== undefined && !isValidSpkiSha256(req.spkiSHA256)) return [];
  const origins = new Set([...clusterHubUrls(c.current), ...epOrigins(c.configured), ...epOrigins(mobEps(c.current))]);
  if (c.isCur) origins.add(c.cfg.hubUrl);
  const list = origins.has(c.active) ? [...origins] : [c.active, ...origins];
  return list.flatMap((o) => {
    if (req && req.origin !== o) return [];
    const owners = c.hubs.filter((h) => hasOrigin(h, o));
    if (owners.length && !owners.some((h) => h.nodeId === c.nodeId)) return [];
    const t = safeRoute(c, o, { nodeId: c.nodeId, spkiSHA256: req?.spkiSHA256 });
    return t ? [t] : [];
  });
}

function failKind(err: unknown) {
  if (err instanceof SyntaxError) return "identity";
  if (err instanceof Error && err.name === "AbortError") return "other";
  const code = (err as { code?: unknown })?.code;
  if (code === "kulo_primary_inactive") return "other";
  return typeof code === "string" && /^(kulo_spki_|kulo_cert_|kulo_hub_identity_mismatch$)/u.test(code) ? "identity" : "network";
}

async function queryStatus(
  cfg: DevicePeerConfig, origin: string, secret: string, signal: AbortSignal,
  t: ReturnType<typeof resolveTarget>, legacyMode?: "selection" | "failover",
) {
  const auth = { authorization: `Bearer ${cfg.clientToken}` };
  const drop = (r: Response) => r.body?.cancel();
  const req = (pq: string, headers: Record<string, string>) => {
    signal.throwIfAborted();
    return fetchPeerHub(new URL(pq, origin), { method: "GET", redirect: "error", signal, headers }, t.spkiSHA256, t.nodeId);
  };
  const signed = (pq: string, bearer: boolean) => req(pq, {
    [CLUSTER_AUTH_HEADER]: createClusterAuthHeader({ secret, nodeId: cfg.deviceId, method: "GET", pathWithQuery: pq }).header, ...(bearer && auth),
  });
  let res = await signed("/api/cluster/node/status", (t.paired || t.promoted) && secret === cfg.clientToken), legacy = false;
  if (isUnsup(res.status)) { await drop(res); res = await signed("/_kulo/cluster/status", false); legacy = true; }
  const hubId = cfg.hubId ?? cfg.cluster?.hubId;
  if (legacyMode && legacy && t.paired && (isUnsup(res.status) || res.status === 401 || res.status === 403)) {
    await drop(res);
    const leg = await req("/api/devices", auth);
    if (!leg.ok) { await drop(leg); throw httpErr(leg.status); }
    if (legacyMode === "failover") { await drop(leg); return; }
    const v = await leg.json() as { role?: string; currentDeviceId?: string; hubId?: string } | null;
    if (v?.role !== "joined" || v.currentDeviceId !== cfg.deviceId || typeof v.hubId !== "string" || (hubId && v.hubId !== hubId)) throw idErr("Paired Hub identity mismatch");
    return;
  }
  if (!res.ok) { await drop(res); throw httpErr(res.status); }
  const s = await res.json() as ClusterNodeStatus;
  if (!s || s.version !== 1 || typeof s.nodeId !== "string" || !Number.isSafeInteger(s.epoch) || typeof s.active !== "boolean") throw idErr("Invalid cluster status payload");
  if (hubId && s.hubId !== hubId) throw idErr("Cluster hubId mismatch");
  if (t.nodeId && s.nodeId !== t.nodeId) throw idErr("Cluster nodeId mismatch");
  return s;
}

async function boundedProbe<T>(target: PeerRouteTarget, probe: RouteProbe<T>, stop: AbortSignal, ms: number) {
  stop.throwIfAborted();
  const branch = new AbortController(), { signal } = branch, cancel = () => branch.abort(stop.reason);
  stop.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => branch.abort(new DOMException("Endpoint probe timed out", "TimeoutError")), ms).unref();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, rej) => { onAbort = () => rej(signal.reason); signal.addEventListener("abort", onAbort, { once: true }); });
  try { return await Promise.race([probe(target, signal), aborted]); }
  finally { clearTimeout(timer); stop.removeEventListener("abort", cancel); signal.removeEventListener("abort", onAbort); }
}

export class EndpointCooldownTracker {
  #gen = 0; #ac = new AbortController(); readonly #until = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  get networkGeneration(): number { return this.#gen; }
  get generationSignal(): AbortSignal { return this.#ac.signal; }
  bumpNetworkGeneration(): void {
    const prev = this.#ac; this.#gen++; this.#ac = new AbortController(); this.#until.clear();
    prev.abort(new DOMException("Peer network changed", "AbortError"));
  }
  isCoolingDown = (o: string) => (this.#until.get(o) ?? -Infinity) > this.now();
  recordSuccess = (o: string) => { this.#until.delete(o); };
  recordFailure(o: string): void {
    const now = this.now();
    for (const [k, exp] of this.#until) if (exp <= now) this.#until.delete(k);
    this.#until.set(o, now + 30_000);
  }
}

function buildWaves(cands: readonly PeerRouteTarget[], cd: EndpointCooldownTracker, selfId?: string) {
  const selfRelays = new Set(cands.filter((t) => selfId && t.relayNodeId === selfId).map((t) => t.origin)), uniq = new Map<string, PeerRouteTarget>();
  for (const t of cands) {
    if (selfRelays.has(t.origin)) continue;
    const prev = uniq.get(t.origin);
    if (!prev || (!isPub(prev.route) && isPub(t.route))) uniq.set(t.origin, t);
  }
  const fresh = new Map<number, PeerRouteTarget[]>(), cool: PeerRouteTarget[] = [];
  const valid = [...uniq.values()].flatMap((x) => { const s = checkedRoute(x.origin, x, x); return s ? [s] : []; })
    .sort((a, b) => routeTier(a) - routeTier(b) || PRIO[a.route] - PRIO[b.route] || (a.priority ?? 0) - (b.priority ?? 0));
  for (const t of valid) {
    const tier = routeTier(t);
    (cd.isCoolingDown(t.origin) ? cool : (fresh.get(tier) ?? fresh.set(tier, []).get(tier)!)).push(t);
  }
  return cool.length ? [...fresh.values(), cool] : [...fresh.values()];
}

export async function selectBestEndpoint<T>(candidates: readonly PeerRouteTarget[], o: {
  probe: RouteProbe<T>; cooldown?: EndpointCooldownTracker; selfDeviceId?: string; signal?: AbortSignal; now?: () => number; timeoutMs?: number;
}): Promise<{ target: PeerRouteTarget; value: T }> {
  const cd = o.cooldown ?? new EndpointCooldownTracker(o.now);
  const stop = o.signal ? AbortSignal.any([cd.generationSignal, o.signal]) : cd.generationSignal;
  stop.throwIfAborted();
  const waves = buildWaves(candidates, cd, o.selfDeviceId);
  if (!waves.length) throw new Error("没有可探测的主机地址。");
  const win = new AbortController(), branchStop = AbortSignal.any([stop, win.signal]);
  return new Promise((resolve, reject) => {
    let settled = false, rem = waves.reduce((n, w) => n + w.length, 0), idFail: unknown;
    const timers: NodeJS.Timeout[] = [];
    const finish = () => { settled = true; timers.forEach(clearTimeout); stop.removeEventListener("abort", onStop); win.abort(); };
    const onStop = () => { finish(); reject(stop.reason); };
    const launch = (wave: readonly PeerRouteTarget[]) => {
      if (settled) return;
      for (const target of wave) {
        void boundedProbe(target, o.probe, branchStop, o.timeoutMs ?? CLUSTER_PROBE_TIMEOUT_MS).then((value) => {
          if (settled) return; cd.recordSuccess(target.origin); finish(); resolve({ target, value });
        }, (err: unknown) => {
          if (settled || win.signal.aborted || stop.aborted) return;
          const k = failKind(err);
          if (k === "identity") idFail = err;
          if (k === "network") cd.recordFailure(target.origin);
          if (--rem === 0) { finish(); reject(idFail ?? err); }
        });
      }
    };
    stop.addEventListener("abort", onStop, { once: true });
    for (let i = 1; i < waves.length; i++) timers.push(setTimeout(launch, 150 * i, waves[i]!).unref());
    launch(waves[0]!);
  });
}

const routeIdentity = (t: PeerRouteTarget) =>
  JSON.stringify([t.origin, t.route, t.nodeId, t.spkiSHA256, t.relayNodeId, t.tlsPinned !== false]);

// Only voluntary changes need hysteresis. A failed connection always enters
// the normal reconnect race, including the existing per-origin cooldowns.
class RemoteRouteHistory {
  private winner?: string;
  private wins = 0;
  private last?: number;
  constructor(private readonly installedAt: number) {}

  clear() { this.winner = undefined; this.wins = 0; }

  begin(now: number) {
    if (now - this.installedAt < 60_000 || (this.last !== undefined && now - this.last < 10_000)) return false;
    if (this.last !== undefined && now - this.last > 120_000) this.clear();
    this.last = now;
    return true;
  }

  observe(active: PeerRouteTarget, currentMs: number, candidate: PeerRouteTarget, candidateMs: number) {
    if (currentMs - candidateMs < 50 || candidateMs > currentMs * 0.75) {
      this.clear();
      return;
    }
    const key = routeIdentity(active) + routeIdentity(candidate);
    this.wins = this.winner === key ? this.wins + 1 : 1;
    this.winner = key;
    if (this.wins >= 3) return candidate;
  }
}

export function createPeerEndpointSelector(peer: PeerState, o: { now?: () => number; probe?: RouteProbe<void> } = {}) {
  const now = o.now ?? Date.now, cooldown = new EndpointCooldownTracker(now), ctx = () => routeCtx(peer);
  const clock = o.now ?? (() => performance.now());
  let history = new RemoteRouteHistory(clock());
  const routeInstalled = () => { history = new RemoteRouteHistory(clock()); };
  const eligibleTarget = (origin: string, nodeId?: string, spkiSHA256?: string) => safeRoute(ctx(), origin, { nodeId, spkiSHA256 });
  const targetForOrigin = (origin: string, nodeId?: string) => { const t = resolveTarget(ctx(), origin, { nodeId }); return { nodeId: t.nodeId, spkiSHA256: t.spkiSHA256 }; };
  const nodeRoutes = (c: Ctx, urls: readonly string[], t: HubTarget) => [...new Set(urls)].flatMap((u) => { const r = safeRoute(c, u, t); return r ? [r] : []; });
  const probeRoutes = (c: Ctx, targets: PeerRouteTarget[], signal?: AbortSignal, mode: "selection" | "failover" = "selection") =>
    selectBestEndpoint(targets, {
      cooldown, signal, probe: o.probe ?? (async (cand, s) => {
        const st = await queryStatus(c.cfg, cand.origin, c.cfg.clientToken, s, resolveTarget(c, cand.origin, cand), mode);
        if (st && !st.active) throw Object.assign(new Error("Cluster primary inactive"), { code: "kulo_primary_inactive" });
      }),
    });

  const probeClusterNode = async (urls: readonly string[], secret: string, signal?: AbortSignal, t: HubTarget = {}) => {
    const c = ctx();
    const { target, value } = await selectBestEndpoint(nodeRoutes(c, urls, t), {
      cooldown, signal, probe: async (cand, s) => (await queryStatus(c.cfg, cand.origin, secret, s, resolveTarget(c, cand.origin, t)))!,
    });
    return { url: target.origin, status: value, spkiSHA256: target.spkiSHA256 };
  };

  async function probeBetterRoute(signal?: AbortSignal) {
    const c = ctx(), active = safeRoute(c, c.active, { nodeId: c.nodeId });
    const rank = active ? routeTier(active) : Infinity;
    const available = primaryRoutes(c).filter((t) => !cooldown.isCoolingDown(t.origin));
    const better = available.filter((t) => routeTier(t) < rank);
    const round = history;
    if (better.length) {
      const first = await probeRoutes(c, better, signal).catch(() => undefined);
      if (signal?.aborted || round !== history) return;
      if (first) { round.clear(); return first.target; }
    }
    if (!active || rank !== REMOTE_COMPETE_TIER || signal?.aborted) return;
    const activeId = routeIdentity(active);
    const others = available.filter((t) => routeTier(t) === rank && routeIdentity(t) !== activeId);
    if (!others.length) { round.clear(); return; }
    if (!round.begin(clock())) return;

    // Measure a fresh, verified Hub request on each path. A cached response
    // on the live WebSocket would give it an unfair advantage over a new dial.
    const measure = async (targets: PeerRouteTarget[]) => {
      const start = clock();
      const { target } = await probeRoutes(c, targets, signal);
      return { target, ms: clock() - start };
    };
    const [current, challenger] = await Promise.allSettled([measure([active]), measure(others)]);
    if (round !== history) return;
    if (signal?.aborted || peer.activeHub.origin !== c.active || challenger.status === "rejected" ||
        (current.status === "rejected" && failKind(current.reason) !== "network")) {
      round.clear();
      return;
    }
    const { target, ms } = challenger.value;
    // Either response can arrive after an endpoint refresh or pin rotation.
    // Match the verified identities again before counting this observation.
    const latest = new Set(primaryRoutes(ctx()).map(routeIdentity));
    if (!latest.has(routeIdentity(active)) || !latest.has(routeIdentity(target)) || cooldown.isCoolingDown(target.origin)) {
      round.clear();
      return;
    }
    return round.observe(active, current.status === "fulfilled" ? current.value.ms : Infinity, target, ms);
  }

  return {
    targetForOrigin, eligibleTarget, probeClusterNode, cooldown, probeBetterRoute, routeInstalled,
    networkChanged: () => { cooldown.bumpNetworkGeneration(); routeInstalled(); },
    primaryTargetForOrigin: (origin: string, spkiSHA256?: string) => primaryRoutes(ctx(), { origin, spkiSHA256 })[0],
    currentPrimaryUrls: () => primaryRoutes(ctx()).map((e) => e.origin),
    handoverTarget: (id: string, url?: string) =>
      (peer.activeNodeId === id ? eligibleTarget(peer.activeHub.origin, id) : undefined) ??
      (url ? eligibleTarget(normalizePeerHubUrl(url), id) : undefined),
    relayControlTarget: (nodeId = targetForOrigin(peer.activeHub.origin).nodeId) => {
      const c = ctx();
      if (nodeId === c.cfg.deviceId) return;
      const h = c.hubs.find((e) => e.nodeId === nodeId);
      const list = nodeId === c.nodeId ? primaryRoutes(c) : nodeRoutes(c, [...clusterHubUrls(h), ...epOrigins(mobEps(h))], { nodeId });
      const t = list.find((e) => e.origin === c.active) ?? list[0];
      return t && { origin: t.origin, spkiSHA256: t.spkiSHA256 };
    },
    selectPrimaryRoute: async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      const c = ctx(), list = primaryRoutes(c);
      return list.length === 1 ? list[0]! : (await probeRoutes(c, list, signal)).target;
    },
    isPrimaryCurrentlyReachable: async () => {
      const c = ctx();
      return probeRoutes(c, primaryRoutes(c), undefined, "failover").then(() => true, () => false);
    },
    async probeOtherHubs(cl: ClusterTopology, observed: Map<string, ObservedClusterNode>) {
      const curAuth: AuthorityTuple = { epoch: cl.epoch, isPreferredPrimary: cl.primaryNodeId === cl.preferredPrimaryNodeId, nodeId: cl.primaryNodeId };
      const others = cl.hubs.filter((e) => e.nodeId !== cl.primaryNodeId && e.nodeId !== peer.config.deviceId);
      let winner: { url: string; nodeId: string; auth: AuthorityTuple } | undefined;
      await Promise.all(others.map(async (h) => {
        const urls = clusterHubUrls(h);
        if (!urls.length) return;
        try {
          const { url, status: s } = await probeClusterNode(urls, peer.config.clientToken, undefined, h);
          observed.set(h.nodeId, { status: s, url, observedAt: now() });
          if (!s.active) return;
          const auth: AuthorityTuple = { epoch: s.epoch, isPreferredPrimary: s.isPreferredPrimary, nodeId: s.nodeId };
          if (isAuthorityHigher(auth, curAuth) && (!winner || isAuthorityHigher(auth, winner.auth))) winner = { url, nodeId: s.nodeId, auth };
        } catch {}
      }));
      return {
        winner,
        candidates: (): ClusterFailoverCandidate[] => others.map((h) => {
          const obs = observed.get(h.nodeId), s = obs?.status, fresh = Boolean(obs && Date.now() - obs.observedAt < 20_000);
          return {
            nodeId: h.nodeId, name: h.name, urls: clusterHubUrls(h), syncedAt: s?.syncedAt ?? h.lastSyncedAt,
            syncedGeneration: s?.syncedGeneration ?? h.syncedGeneration, syncState: s?.syncState ?? h.syncState,
            reachable: fresh, isSelf: false, canPromote: Boolean(fresh && s?.canPromote),
          };
        }),
      };
    },
  };
}
