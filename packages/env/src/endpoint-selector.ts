import {
  CONNECTION_ROUTE_PRIORITY,
  classifyIpAddress,
  isConnectionRoute,
  isAuthorityHigher,
  isValidClusterOrigin,
  isValidSpkiSha256,
  validatePublicHost,
  type AuthorityTuple,
  type ClusterFailoverCandidate,
  type ClusterHubEndpoint,
  type ClusterNodeStatus,
  type ClusterTopology,
  type ConnectionRoute,
  type DevicePeerConfig,
  type PeerConnectionEndpoint,
} from "@kulo/protocol";
import { CLUSTER_AUTH_HEADER, createClusterAuthHeader } from "./cluster-security.js";
import { fetchPeerHub, normalizePeerHubUrl } from "./peer-config.js";

export const CLUSTER_PROBE_TIMEOUT_MS = 5_000;
const WAVE_STAGGER_MS = 150;
const ROUTE_COOLDOWN_MS = 30_000;

export interface ObservedClusterNode {
  status: ClusterNodeStatus;
  url: string;
  observedAt: number;
}

interface HubTarget {
  nodeId?: string;
  spkiSHA256?: string;
}

export interface PeerRouteTarget extends HubTarget, PeerConnectionEndpoint {}

type RouteProbe<T> = (target: PeerRouteTarget, signal: AbortSignal) => Promise<T>;

interface PeerEndpointState {
  readonly config: DevicePeerConfig;
  readonly activeHub: URL;
  readonly activeNodeId?: string;
}

interface ClusterProbeTarget extends HubTarget {
  /** The named standby has already accepted our promotion request. */
  promoted?: true;
}

interface ActiveHubSelection {
  currentAuthority: AuthorityTuple;
  otherHubs: ClusterHubEndpoint[];
  winningActive?: { url: string; status: ClusterNodeStatus; spkiSHA256?: string; authority: AuthorityTuple };
}

export function clusterHubUrls(hub?: ClusterHubEndpoint): string[] {
  return [...new Set([...(hub?.urls ?? []), ...(hub?.endpoints ?? []).map((endpoint) => endpoint.origin)])];
}

function hasOrigin(hub: ClusterHubEndpoint, origin: string): boolean {
  return hub.urls.includes(origin) || Boolean(hub.endpoints?.some((entry) => entry.origin === origin) ||
    hub.mobile?.candidates.some((entry) => entry.origin === origin));
}

function peerRouteContext(peer: PeerEndpointState) {
  const { config, activeHub, activeNodeId } = peer;
  const hubs = config.cluster?.hubs ?? [];
  const primary = hubs.find((hub) => hub.nodeId === config.cluster?.primaryNodeId);
  const matches = hubs.filter((hub) => hasOrigin(hub, config.hubUrl));
  // A relay can serve successive primary nodes at the very same origin.
  const pinned = config.hubSpkiSHA256 && (matches.length ? matches : hubs).find((hub) =>
    hub.spkiSHA256 === config.hubSpkiSHA256 || hub.mobile?.spkiSHA256 === config.hubSpkiSHA256);
  const saved = pinned || (matches.length === 1 ? matches[0] : primary);
  const currentNodeId = activeNodeId ?? saved?.nodeId ?? config.cluster?.primaryNodeId;
  const current = hubs.find((hub) => hub.nodeId === currentNodeId);
  const configIsCurrent = !saved || saved.nodeId === currentNodeId;
  const configured = configIsCurrent ? config.hubEndpoints ?? [] : [];
  const allAdvertised = [...(config.hubEndpoints ?? []), ...hubs.flatMap((hub) => [...(hub.endpoints ?? []), ...(hub.mobile?.candidates ?? [])])];
  const selfRelays = new Set(allAdvertised.filter((entry) => entry.relayNodeId === config.deviceId).map((entry) => entry.origin));
  const publicEndpoints = new Map(allAdvertised.filter((entry) => publicRoute(entry.route)).map((entry) => [entry.origin, entry]));
  return { config, activeOrigin: activeHub.origin, hubs, current, currentNodeId, configIsCurrent, configured, selfRelays, publicEndpoints };
}

type RouteContext = ReturnType<typeof peerRouteContext>;

function resolveTarget(ctx: RouteContext, origin: string, requested: ClusterProbeTarget) {
  const configuredOrigin = origin === ctx.activeOrigin ||
    (ctx.configIsCurrent && origin === ctx.config.hubUrl) || ctx.configured.some((endpoint) => endpoint.origin === origin);
  const matches = ctx.hubs.filter((hub) => hasOrigin(hub, origin));
  const belongsToCurrent = configuredOrigin || Boolean(ctx.current && matches.includes(ctx.current));
  const hub = requested.nodeId ? ctx.hubs.find((entry) => entry.nodeId === requested.nodeId)
    : belongsToCurrent ? ctx.current : matches[0];
  const nodeId = requested.nodeId ?? hub?.nodeId ?? (configuredOrigin ? ctx.currentNodeId : undefined);
  const paired = belongsToCurrent && nodeId === ctx.currentNodeId;
  const advertised = [...(hub?.endpoints ?? []), ...(paired ? ctx.configured : []), ...(hub?.mobile?.candidates ?? [])]
    .filter((endpoint) => endpoint.origin === origin);
  const mobilePin = hub?.mobile?.candidates.some((entry) => entry.origin === origin) ? hub.mobile.spkiSHA256 : undefined;
  const spkiSHA256 = requested.spkiSHA256 ?? (paired && ctx.configIsCurrent ? ctx.config.hubSpkiSHA256 : undefined) ??
    hub?.spkiSHA256 ?? mobilePin;
  const promoted = requested.promoted === true && hub !== undefined && hub.nodeId === requested.nodeId &&
    clusterHubUrls(hub).includes(origin) && (hub.spkiSHA256 === undefined || spkiSHA256 === hub.spkiSHA256);
  return { nodeId, spkiSHA256, paired, promoted, advertised };
}

function connectionRoute(host: string, endpoint?: PeerConnectionEndpoint): ConnectionRoute {
  if (endpoint?.route === "relay") return "relay";
  const ipClass = classifyIpAddress(host, [host]);
  if (ipClass === "public") return "public";
  if (endpoint) return endpoint.route;
  if (ipClass === "tailscale" || host.replace(/\.$/u, "").endsWith(".ts.net")) return "tailscale";
  return validatePublicHost(host).ok ? "public" : "lan";
}

function publicRoute(route: ConnectionRoute): boolean {
  return route === "public" || route === "relay";
}

function checkedRoute(origin: string, endpoint: PeerConnectionEndpoint | undefined, target: HubTarget): PeerRouteTarget | undefined {
  if (!isValidClusterOrigin(origin) || (endpoint && !isConnectionRoute(endpoint.route))) return;
  const url = new URL(origin);
  const route = connectionRoute(url.hostname, endpoint);
  if (publicRoute(route) && (url.protocol !== "https:" || !isValidSpkiSha256(target.spkiSHA256))) return;
  return { ...endpoint, origin, route, nodeId: target.nodeId, spkiSHA256: target.spkiSHA256 };
}

function safeRoute(ctx: RouteContext, origin: string, requested: ClusterProbeTarget): PeerRouteTarget | undefined {
  if (ctx.selfRelays.has(origin)) return;
  const target = resolveTarget(ctx, origin, requested);
  // A duplicate legacy or LAN entry must not relax the transport policy of an advertised public endpoint.
  const endpoint = target.advertised.find((entry) => publicRoute(entry.route)) ?? ctx.publicEndpoints.get(origin) ?? target.advertised[0];
  return checkedRoute(origin, endpoint, target);
}

function primaryRoutes(ctx: RouteContext, requested?: { origin: string; spkiSHA256?: string }): PeerRouteTarget[] {
  if (requested?.spkiSHA256 !== undefined && !isValidSpkiSha256(requested.spkiSHA256)) return [];
  const origins = new Set([...clusterHubUrls(ctx.current), ...ctx.configured.map((endpoint) => endpoint.origin),
    ...(ctx.current?.mobile?.candidates.map((endpoint) => endpoint.origin) ?? [])]);
  if (ctx.configIsCurrent) origins.add(ctx.config.hubUrl);
  const ordered = origins.has(ctx.activeOrigin) ? [...origins] : [ctx.activeOrigin, ...origins];
  return ordered.flatMap((origin) => {
    if (requested && requested.origin !== origin) return [];
    const owners = ctx.hubs.filter((hub) => hasOrigin(hub, origin));
    if (owners.length && !owners.some((hub) => hub.nodeId === ctx.currentNodeId)) return [];
    const target = safeRoute(ctx, origin, { nodeId: ctx.currentNodeId, spkiSHA256: requested?.spkiSHA256 });
    return target ? [target] : [];
  });
}

function unsupportedRoute(status: number): boolean {
  return status === 404 || status === 405 || status === 501;
}

function httpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

function identityError(message: string): Error {
  return Object.assign(new Error(message), { code: "kulo_hub_identity_mismatch" });
}

function probeFailureKind(error: unknown): "network" | "identity" | "other" {
  if (error instanceof SyntaxError) return "identity";
  if (error instanceof Error && error.name === "AbortError") return "other";
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  if (code === "kulo_primary_inactive") return "other";
  if (typeof code === "string" && /^(kulo_spki_|kulo_cert_|kulo_hub_identity_mismatch$)/u.test(code)) return "identity";
  return "network";
}

async function requestClusterStatus(
  config: DevicePeerConfig, origin: string, secret: string, signal: AbortSignal,
  target: ReturnType<typeof resolveTarget>,
): Promise<{ response: Response; usedLegacyPath: boolean }> {
  const get = (pathWithQuery: string, withBearer: boolean) => {
    signal.throwIfAborted();
    const { header } = createClusterAuthHeader({ secret, nodeId: config.deviceId, method: "GET", pathWithQuery });
    return fetchPeerHub(new URL(pathWithQuery, origin), {
      method: "GET", redirect: "error", signal,
      headers: { [CLUSTER_AUTH_HEADER]: header, ...(withBearer ? { authorization: `Bearer ${config.clientToken}` } : {}) },
    }, target.spkiSHA256, target.nodeId);
  };
  // Older Hubs authenticate /api/* before returning 404. An ordinary standby probe only sends its path-bound HMAC.
  const response = await get("/api/cluster/node/status", (target.paired || target.promoted) && secret === config.clientToken);
  if (!unsupportedRoute(response.status)) return { response, usedLegacyPath: false };
  await response.body?.cancel();
  return { response: await get("/_kulo/cluster/status", false), usedLegacyPath: true };
}

async function readClusterStatus(response: Response, expectedHubId?: string, expectedNodeId?: string): Promise<ClusterNodeStatus> {
  if (!response.ok) {
    await response.body?.cancel();
    throw httpError(response.status);
  }
  const status = await response.json() as ClusterNodeStatus;
  if (!status || status.version !== 1 || typeof status.nodeId !== "string" || !Number.isSafeInteger(status.epoch) ||
      typeof status.active !== "boolean") throw identityError("Invalid cluster status payload");
  if (expectedHubId && status.hubId !== expectedHubId) throw identityError("Cluster hubId mismatch");
  if (expectedNodeId && status.nodeId !== expectedNodeId) throw identityError("Cluster nodeId mismatch");
  return status;
}

async function probePrimary(
  ctx: RouteContext, candidate: PeerRouteTarget, signal: AbortSignal, purpose: "selection" | "failover",
): Promise<void> {
  const { config } = ctx;
  const target = resolveTarget(ctx, candidate.origin, candidate);
  const { response, usedLegacyPath } = await requestClusterStatus(config, candidate.origin, config.clientToken, signal, target);
  const hubId = config.hubId ?? config.cluster?.hubId;
  // A pre-cluster Hub can authenticate all unknown paths before returning 404. Only the paired primary may receive the bearer.
  if (usedLegacyPath && target.paired && (unsupportedRoute(response.status) || response.status === 401 || response.status === 403)) {
    await response.body?.cancel();
    signal.throwIfAborted();
    const legacy = await fetchPeerHub(new URL("/api/devices", candidate.origin), {
      redirect: "error", headers: { authorization: `Bearer ${config.clientToken}` }, signal,
    }, target.spkiSHA256, target.nodeId);
    if (!legacy.ok) {
      await legacy.body?.cancel();
      throw httpError(legacy.status);
    }
    if (purpose === "failover") {
      // Older authenticated views need not expose identity fields to veto promotion of a second primary.
      await legacy.body?.cancel();
      return;
    }
    const view = await legacy.json() as { role?: string; currentDeviceId?: string; hubId?: string } | null;
    if (view?.role !== "joined" || view.currentDeviceId !== config.deviceId || typeof view.hubId !== "string" ||
        (hubId !== undefined && view.hubId !== hubId)) throw identityError("Paired Hub identity mismatch");
    return;
  }
  const status = await readClusterStatus(response, hubId, target.nodeId);
  if (!status.active) throw Object.assign(new Error("Cluster primary inactive"), { code: "kulo_primary_inactive" });
}

async function boundedProbe<T>(target: PeerRouteTarget, probe: RouteProbe<T>, stop: AbortSignal, timeoutMs: number): Promise<T> {
  stop.throwIfAborted();
  const branch = new AbortController();
  const { signal } = branch;
  const cancelBranch = () => branch.abort(stop.reason);
  stop.addEventListener("abort", cancelBranch, { once: true });
  const timer = setTimeout(() => branch.abort(new DOMException("Endpoint probe timed out", "TimeoutError")), timeoutMs).unref();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([probe(target, signal), aborted]);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", cancelBranch);
    signal.removeEventListener("abort", onAbort);
  }
}

/** A peer shares one tracker across reconnects and background probes until its network changes. */
export class EndpointCooldownTracker {
  #generation = 0;
  #controller = new AbortController();
  readonly #failedUntil = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  get networkGeneration(): number { return this.#generation; }
  get generationSignal(): AbortSignal { return this.#controller.signal; }

  bumpNetworkGeneration(): void {
    const previous = this.#controller;
    this.#generation++;
    this.#controller = new AbortController();
    this.#failedUntil.clear();
    previous.abort(new DOMException("Peer network changed", "AbortError"));
  }

  isCoolingDown(origin: string): boolean {
    return (this.#failedUntil.get(origin) ?? -Infinity) > this.now();
  }

  recordFailure(origin: string): void {
    const now = this.now();
    for (const [key, expiry] of this.#failedUntil) if (expiry <= now) this.#failedUntil.delete(key);
    this.#failedUntil.set(origin, now + ROUTE_COOLDOWN_MS);
  }

  recordSuccess(origin: string): void { this.#failedUntil.delete(origin); }
}

function endpointWaves(candidates: readonly PeerRouteTarget[], cooldown: EndpointCooldownTracker, selfDeviceId?: string): PeerRouteTarget[][] {
  const selfRelays = new Set(candidates.filter((target) => selfDeviceId !== undefined && target.relayNodeId === selfDeviceId)
    .map((target) => target.origin));
  const unique = new Map<string, PeerRouteTarget>();
  for (const target of candidates) {
    if (selfRelays.has(target.origin)) continue;
    const previous = unique.get(target.origin);
    if (!previous || (!publicRoute(previous.route) && publicRoute(target.route))) unique.set(target.origin, target);
  }
  const targets = [...unique.values()].flatMap((target) => {
    const safe = checkedRoute(target.origin, target, target);
    return safe ? [safe] : [];
  }).sort((a, b) => CONNECTION_ROUTE_PRIORITY[a.route] - CONNECTION_ROUTE_PRIORITY[b.route] ||
    (a.priority ?? 0) - (b.priority ?? 0));
  const fresh = new Map<ConnectionRoute, PeerRouteTarget[]>();
  const cooling: PeerRouteTarget[] = [];
  for (const target of targets) {
    if (cooldown.isCoolingDown(target.origin)) {
      cooling.push(target);
    } else {
      const tier = fresh.get(target.route);
      if (tier) tier.push(target);
      else fresh.set(target.route, [target]);
    }
  }
  const waves = [...fresh.values()];
  if (cooling.length) waves.push(cooling);
  return waves;
}

/** Resolve a probe with a fully verified result to win the race. Reject it when its endpoint cannot serve the request. */
export async function selectBestEndpoint<T>(candidates: readonly PeerRouteTarget[], options: {
  probe: RouteProbe<T>;
  cooldown?: EndpointCooldownTracker;
  selfDeviceId?: string;
  signal?: AbortSignal;
  now?: () => number;
  timeoutMs?: number;
}): Promise<{ target: PeerRouteTarget; value: T }> {
  const cooldown = options.cooldown ?? new EndpointCooldownTracker(options.now);
  const parent = cooldown.generationSignal;
  const stop = options.signal ? AbortSignal.any([parent, options.signal]) : parent;
  stop.throwIfAborted();
  const waves = endpointWaves(candidates, cooldown, options.selfDeviceId);
  if (!waves.length) throw new Error("没有可探测的主机地址。");
  const winnerAbortController = new AbortController();
  const branchStop = AbortSignal.any([stop, winnerAbortController.signal]);
  return new Promise((resolve, reject) => {
    let settled = false;
    let remaining = waves.reduce((count, wave) => count + wave.length, 0);
    let identityFailure: unknown;
    const timers: NodeJS.Timeout[] = [];
    const finish = () => {
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      stop.removeEventListener("abort", onStop);
      winnerAbortController.abort();
    };
    const onStop = () => {
      finish();
      reject(stop.reason);
    };
    const launch = (wave: readonly PeerRouteTarget[]) => {
      if (settled) return;
      for (const target of wave) {
        void boundedProbe(target, options.probe, branchStop, options.timeoutMs ?? CLUSTER_PROBE_TIMEOUT_MS).then((value) => {
          if (settled) return;
          cooldown.recordSuccess(target.origin);
          finish();
          resolve({ target, value });
        }, (error: unknown) => {
          if (settled || winnerAbortController.signal.aborted || stop.aborted) return;
          const kind = probeFailureKind(error);
          if (kind === "identity") identityFailure = error;
          if (kind === "network") cooldown.recordFailure(target.origin);
          if (--remaining === 0) {
            finish();
            reject(identityFailure ?? error);
          }
        });
      }
    };
    stop.addEventListener("abort", onStop, { once: true });
    for (let index = 1; index < waves.length; index++) {
      timers.push(setTimeout(launch, WAVE_STAGGER_MS * index, waves[index]!).unref());
    }
    launch(waves[0]!);
  });
}

export function appendRemoteFailoverCandidates(
  candidates: ClusterFailoverCandidate[],
  otherHubs: readonly ClusterHubEndpoint[],
  observedClusterNodes: ReadonlyMap<string, ObservedClusterNode>,
): void {
  for (const hubEntry of otherHubs) {
    const observed = observedClusterNodes.get(hubEntry.nodeId);
    const fresh = Boolean(observed && Date.now() - observed.observedAt < 20_000);
    candidates.push({
      nodeId: hubEntry.nodeId,
      name: hubEntry.name,
      urls: clusterHubUrls(hubEntry),
      syncedAt: observed?.status.syncedAt ?? hubEntry.lastSyncedAt,
      syncedGeneration: observed?.status.syncedGeneration ?? hubEntry.syncedGeneration,
      syncState: observed?.status.syncState ?? hubEntry.syncState,
      reachable: fresh,
      isSelf: false,
      canPromote: Boolean(fresh && observed?.status.canPromote),
    });
  }
}

export function createPeerEndpointSelector(peer: PeerEndpointState, options: {
  now?: () => number;
  probe?: RouteProbe<void>;
} = {}) {
  const now = options.now ?? Date.now;
  const cooldown = new EndpointCooldownTracker(now);
  const targetForOrigin = (origin: string, nodeId?: string): HubTarget => {
    const target = resolveTarget(peerRouteContext(peer), origin, { nodeId });
    return { nodeId: target.nodeId, spkiSHA256: target.spkiSHA256 };
  };

  const eligibleTarget = (origin: string, nodeId?: string, spkiSHA256?: string) =>
    safeRoute(peerRouteContext(peer), origin, { nodeId, spkiSHA256 });

  const handoverTarget = (primaryNodeId: string, advertisedUrl?: string) => {
    // The primary may advertise a LAN address that its connected standby cannot reach.
    const connected = peer.activeNodeId === primaryNodeId ? eligibleTarget(peer.activeHub.origin, primaryNodeId) : undefined;
    return connected ?? (advertisedUrl ? eligibleTarget(normalizePeerHubUrl(advertisedUrl), primaryNodeId) : undefined);
  };

  const withoutSelfRelay = (origins: readonly string[]): string[] => {
    const { selfRelays } = peerRouteContext(peer);
    return origins.filter((origin) => !selfRelays.has(origin));
  };

  const nodeRoutes = (ctx: RouteContext, urls: readonly string[], target: HubTarget) =>
    [...new Set(urls)].flatMap((origin) => {
      const candidate = safeRoute(ctx, origin, target);
      return candidate ? [candidate] : [];
    });

  const relayControlTarget = (nodeId = targetForOrigin(peer.activeHub.origin).nodeId) => {
    const ctx = peerRouteContext(peer);
    if (nodeId === ctx.config.deviceId) return;
    const hub = ctx.hubs.find((entry) => entry.nodeId === nodeId);
    const candidates = nodeId === ctx.currentNodeId ? primaryRoutes(ctx)
      : nodeRoutes(ctx, [...clusterHubUrls(hub), ...(hub?.mobile?.candidates.map((entry) => entry.origin) ?? [])], { nodeId });
    const target = candidates.find((entry) => entry.origin === ctx.activeOrigin) ?? candidates[0];
    if (target) return { origin: target.origin, spkiSHA256: target.spkiSHA256 };
  };

  const probeClusterNode = async (
    urls: readonly string[],
    secret: string,
    signal?: AbortSignal,
    target: ClusterProbeTarget = {},
  ): Promise<{ url: string; status: ClusterNodeStatus; spkiSHA256?: string }> => {
    const ctx = peerRouteContext(peer);
    const { config } = ctx;
    const result = await selectBestEndpoint(nodeRoutes(ctx, urls, target), {
      cooldown, signal,
      probe: async (candidate, attemptSignal) => {
        const resolved = resolveTarget(ctx, candidate.origin, target);
        const { response } = await requestClusterStatus(config, candidate.origin, secret, attemptSignal, resolved);
        return readClusterStatus(response, config.hubId ?? config.cluster?.hubId, resolved.nodeId);
      },
    });
    return { url: result.target.origin, status: result.value, spkiSHA256: result.target.spkiSHA256 };
  };

  const currentPrimaryUrls = () => primaryRoutes(peerRouteContext(peer)).map((entry) => entry.origin);
  const primaryTargetForOrigin = (origin: string, spkiSHA256?: string) =>
    primaryRoutes(peerRouteContext(peer), { origin, spkiSHA256 })[0];

  const probeRoutes = (ctx: RouteContext, targets: PeerRouteTarget[], signal?: AbortSignal, purpose: "selection" | "failover" = "selection") =>
    selectBestEndpoint(targets, { cooldown, signal, probe: options.probe ?? ((target, branch) => probePrimary(ctx, target, branch, purpose)) });

  const selectPrimaryRoute = async (signal?: AbortSignal): Promise<PeerRouteTarget> => {
    signal?.throwIfAborted();
    const ctx = peerRouteContext(peer);
    const targets = primaryRoutes(ctx);
    // With no alternate route the WebSocket registration is the probe, including for pre-cluster Hubs.
    if (targets.length === 1) return targets[0]!;
    return (await probeRoutes(ctx, targets, signal)).target;
  };

  const probeBetterRoute = async (signal?: AbortSignal): Promise<PeerRouteTarget | undefined> => {
    const ctx = peerRouteContext(peer);
    const active = safeRoute(ctx, ctx.activeOrigin, { nodeId: ctx.currentNodeId });
    const currentRank = active ? CONNECTION_ROUTE_PRIORITY[active.route] : Infinity;
    const better = primaryRoutes(ctx).filter((target) => CONNECTION_ROUTE_PRIORITY[target.route] < currentRank && !cooldown.isCoolingDown(target.origin));
    if (!better.length) return;
    try {
      // The existing path is healthy. Its alternatives can wait out their actual failures.
      return (await probeRoutes(ctx, better, signal)).target;
    } catch {
      return undefined;
    }
  };

  const isPrimaryCurrentlyReachable = async (): Promise<boolean> => {
    const ctx = peerRouteContext(peer);
    try {
      await probeRoutes(ctx, primaryRoutes(ctx), undefined, "failover");
      return true;
    } catch {
      return false;
    }
  };

  const createActiveHubSelection = (cluster: ClusterTopology): ActiveHubSelection => ({
    currentAuthority: {
      epoch: cluster.epoch,
      isPreferredPrimary: cluster.primaryNodeId === cluster.preferredPrimaryNodeId,
      nodeId: cluster.primaryNodeId,
    },
    otherHubs: cluster.hubs.filter((entry) => entry.nodeId !== cluster.primaryNodeId && entry.nodeId !== peer.config.deviceId),
  });

  const probeOtherClusterHub = async (
    candidate: ClusterHubEndpoint,
    observedClusterNodes: Map<string, ObservedClusterNode>,
    selection: ActiveHubSelection,
  ): Promise<void> => {
    const urls = clusterHubUrls(candidate);
    if (!urls.length) return;
    try {
      const probed = await probeClusterNode(urls, peer.config.clientToken, undefined, candidate);
      observedClusterNodes.set(candidate.nodeId, { status: probed.status, url: probed.url, observedAt: now() });
      if (probed.status.active) {
        const authority: AuthorityTuple = {
          epoch: probed.status.epoch,
          isPreferredPrimary: probed.status.isPreferredPrimary,
          nodeId: probed.status.nodeId,
        };
        if (isAuthorityHigher(authority, selection.currentAuthority)) {
          if (!selection.winningActive || isAuthorityHigher(authority, selection.winningActive.authority)) {
            selection.winningActive = { ...probed, authority };
          }
        }
      }
    } catch {
      // Candidate unreachable.
    }
  };

  return {
    targetForOrigin, eligibleTarget, handoverTarget, primaryTargetForOrigin, relayControlTarget, withoutSelfRelay, probeClusterNode,
    currentPrimaryUrls, selectPrimaryRoute, probeBetterRoute, cooldown, networkChanged: () => cooldown.bumpNetworkGeneration(),
    isPrimaryCurrentlyReachable, createActiveHubSelection, probeOtherClusterHub,
  };
}
