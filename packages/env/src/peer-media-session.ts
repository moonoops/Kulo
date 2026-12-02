import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { CONNECTION_ROUTE_PRIORITY, isPeerConnectionEndpoint, isValidSpkiSha256, type DevicePeerConfig } from "@kulo/protocol";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, createClusterAuthHeader, parseClusterAuthHeader } from "./cluster-security.js";
import type { createPeerEndpointSelector, PeerRouteTarget } from "./endpoint-selector.js";
import { fetchPeerHub } from "./peer-config.js";
import { forwardPeerRequestHeaders } from "./peer-http-helpers.js";

const COOKIE_NAME = "kulo_media";
const COOKIE_ID_RE = new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([a-f0-9]{48})(?:;|$)`);
const SET_COOKIE_ID_RE = new RegExp(`^${COOKIE_NAME}=([a-f0-9]{48})(?:;|$)`);
const READABLE_UPLOAD_PATH_RE = /^\/api\/uploads\/[^/?#]+(?:\/meta|\/preview|\/view)?$/;
const MAX_MEDIA_SESSIONS = 256;
const MAX_SESSION_BODY_BYTES = 64 * 1024;
const CLEAR_MEDIA_COOKIE = `${COOKIE_NAME}=; Path=/api/uploads/; HttpOnly; SameSite=Strict; Max-Age=0`;

interface PeerMediaSessionEntry {
  upstreamCookie: string;
  expiresAt: number;
  hubScope: string;
  generation: number;
}

export interface ResolvedPeerMediaRead {
  handle: string;
  upstreamCookie: string;
}

type PeerHubRoutes = Required<Pick<DevicePeerConfig, "hubId" | "hubSpkiSHA256" | "hubEndpoints">>;
const PEER_ROUTES_PATH = "/api/devices/peer-routes";
const MAX_PEER_ROUTES_BYTES = 256 * 1024;

export function installedPeerPushPin(config: DevicePeerConfig): string | undefined {
  return config.hubUrl.startsWith("https:") || config.hubEndpoints?.some(endpoint => endpoint.origin.startsWith("https:"))
    ? config.hubSpkiSHA256 : undefined;
}

export function retainPairedPeerPin(config: DevicePeerConfig, pairedPin: string | undefined): DevicePeerConfig {
  if (!config.hubSpkiSHA256 || config.hubSpkiSHA256 === pairedPin || (!pairedPin && !installedPeerPushPin(config))) return config;
  // Unverified registration metadata must not become an installed push trust anchor after restart.
  // A new cluster primary still has its own transport pin in its topology, pending a signed route snapshot.
  return { ...config, hubSpkiSHA256: config.cluster ? undefined : pairedPin };
}

async function readRouteSnapshot(response: Response): Promise<Buffer | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > MAX_PEER_ROUTES_BYTES) { await reader.cancel(); return; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
}

export async function fetchPairedHubRoutes(config: DevicePeerConfig, active: PeerRouteTarget, guard: ClusterNonceGuard,
  signal: AbortSignal, after?: string): Promise<PeerHubRoutes | undefined> {
  const { deviceId, clientToken } = config;
  const pathWithQuery = after ? PEER_ROUTES_PATH + "?after=" + encodeURIComponent(after) : PEER_ROUTES_PATH;
  const { header, nonce } = createClusterAuthHeader({ secret: clientToken, nodeId: deviceId, method: "GET", pathWithQuery });
  // Discovery may run over a legacy plaintext LAN route. Only the path-bound MAC crosses it.
  const response = await fetchPeerHub(new URL(pathWithQuery, active.origin), {
    method: "GET", redirect: "error", headers: { [CLUSTER_AUTH_HEADER]: header },
    signal: AbortSignal.any([signal, AbortSignal.timeout(after ? 50_000 : 3_000)]),
  }, active.spkiSHA256, active.nodeId).catch(() => undefined);
  if (!response) return;
  const headerValue = response.headers.get(CLUSTER_AUTH_HEADER) ?? undefined;
  const signed = parseClusterAuthHeader(headerValue);
  if (!response.ok || signed?.nodeId !== deviceId || signed.nonce !== nonce) {
    // Aborted or reset responses can already have an errored body.
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  const body = await readRouteSnapshot(response).catch(() => undefined);
  if (!body || !guard.verifyAndConsume({ headerValue, method: "RESPONSE", pathWithQuery, body,
    resolveSecret: id => id === deviceId ? clientToken : undefined }).ok) return;
  let data: Partial<PeerHubRoutes> | null;
  try { data = JSON.parse(body.toString("utf8")); } catch { return; }
  const expectedHubId = config.hubId ?? config.cluster?.hubId;
  if (typeof data?.hubId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(data.hubId) || (expectedHubId && data.hubId !== expectedHubId) ||
      !isValidSpkiSha256(data.hubSpkiSHA256) || !Array.isArray(data.hubEndpoints) || data.hubEndpoints.length > 64 ||
      !data.hubEndpoints.every(endpoint => isPeerConnectionEndpoint(endpoint) && endpoint.origin.startsWith("https:") && endpoint.tlsPinned !== false)) return;
  return { hubId: data.hubId, hubSpkiSHA256: data.hubSpkiSHA256, hubEndpoints: data.hubEndpoints };
}

function peerRouteDigest(routes: PeerHubRoutes): string {
  return crypto.createHash("sha256").update(JSON.stringify(routes)).digest("hex");
}

export function createPeerRouteWatch(guard: ClusterNonceGuard, wake: () => void) {
  let pending: { key: string; controller: AbortController } | undefined;
  const cancel = () => { pending?.controller.abort(); pending = undefined; };
  return {
    cancel,
    observe(config: DevicePeerConfig, active: PeerRouteTarget, routes: PeerHubRoutes) {
      const digest = peerRouteDigest(routes);
      const key = JSON.stringify([active.origin, active.spkiSHA256, digest]);
      if (pending?.key === key) return;
      cancel();
      const controller = new AbortController();
      pending = { key, controller };
      const listen = async () => {
        while (!controller.signal.aborted) {
          const startedAt = Date.now();
          const updated = await fetchPairedHubRoutes(config, active, guard, controller.signal, digest);
          if (controller.signal.aborted || !updated) return;
          if (peerRouteDigest(updated) !== digest) { wake(); return; }
          // A replaced waiter or an older host may return the same snapshot immediately.
          if (Date.now() - startedAt < 1_000) return;
        }
      };
      void listen().finally(() => { if (pending?.controller === controller) pending = undefined; });
    },
  };
}

function isLoopbackOrigin(origin: string): boolean {
  return ["127.0.0.1", "::1", "[::1]", "localhost"].includes(new URL(origin).hostname);
}

function needsPinnedRoute(active: PeerRouteTarget, pin: string | undefined): boolean {
  return !isLoopbackOrigin(active.origin) && (!active.origin.startsWith("https:") || active.spkiSHA256 !== pin);
}

export async function probeSecurePeerUpgrade(endpoints: ReturnType<typeof createPeerEndpointSelector>, config: DevicePeerConfig,
  active: PeerRouteTarget, pairedPushPin: string | undefined, signal: AbortSignal): Promise<PeerRouteTarget | undefined> {
  if (signal.aborted || !isValidSpkiSha256(pairedPushPin) || !needsPinnedRoute(active, pairedPushPin)) return;
  const secure = endpoints.currentPrimaryUrls().filter(origin => {
    const candidate = endpoints.primaryTargetForOrigin(origin);
    return origin.startsWith("https:") && candidate?.spkiSHA256 === pairedPushPin && candidate.tlsPinned !== false &&
      CONNECTION_ROUTE_PRIORITY[candidate.route] <= CONNECTION_ROUTE_PRIORITY[active.route] && !endpoints.cooldown.isCoolingDown(origin);
  });
  if (!secure.length) return;
  const result = await endpoints.probeClusterNode(secure, config.clientToken, signal, { nodeId: active.nodeId }).catch(() => undefined);
  if (result?.status.active) return endpoints.primaryTargetForOrigin(result.url);
}

export function createPeerSecureRouteSync(endpoints: ReturnType<typeof createPeerEndpointSelector>, guard: ClusterNonceGuard, peer: {
  readonly config: DevicePeerConfig;
  readonly active: PeerRouteTarget;
  available(): boolean;
  save(routes: PeerHubRoutes): void;
  tryUpgrade(target: PeerRouteTarget): boolean;
}) {
  let pairedPushPin = installedPeerPushPin(peer.config);
  let pendingPin: string | undefined;
  let immediate: AbortController | undefined;
  const watch = createPeerRouteWatch(guard, refresh);
  const needsSnapshot = (config: DevicePeerConfig, active: PeerRouteTarget) => !config.cluster || pendingPin !== undefined ||
    (pairedPushPin === undefined ? !isLoopbackOrigin(active.origin) : needsPinnedRoute(active, pairedPushPin));

  // Return the original route only while a periodic check can still consider its ordinary alternatives.
  async function sync(signal: AbortSignal): Promise<PeerRouteTarget | undefined> {
    const previous = peer.active;
    const current = () => !signal.aborted && peer.available() && previous === peer.active;
    if (!current()) return;
    const saved = peer.config;
    if (!needsSnapshot(saved, previous)) return previous;
    const routes = await fetchPairedHubRoutes(saved, previous, guard, signal);
    if (!current() || saved !== peer.config) return;
    if (routes) {
      pairedPushPin = routes.hubSpkiSHA256;
      if (pendingPin === pairedPushPin) pendingPin = undefined;
      peer.save(routes);
      if (needsSnapshot(saved, previous)) watch.observe(peer.config, previous, routes);
      else watch.cancel();
    }
    const config = peer.config;
    const secure = await probeSecurePeerUpgrade(endpoints, config, previous, pairedPushPin, signal);
    if (!current() || config !== peer.config || (secure && peer.tryUpgrade(secure))) return;
    return previous;
  }

  function refresh(pin?: string): void {
    if (pin !== undefined) pendingPin = pin === pairedPushPin ? undefined : pin;
    if (!needsSnapshot(peer.config, peer.active)) return;
    immediate?.abort();
    immediate = new AbortController();
    void sync(immediate.signal);
  }
  return {
    get pairedPushPin() { return pairedPushPin; },
    refresh, sync,
    cancel() { immediate?.abort(); pendingPin = undefined; watch.cancel(); },
  };
}

export function getHubScope(hubOrigin: string, hubId?: string, primaryNodeId?: string): string {
  return hubId ? `${hubId}:${primaryNodeId ?? "single"}` : hubOrigin;
}

export function isReadableMediaUploadRoute(method: string | undefined, pathname: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (!READABLE_UPLOAD_PATH_RE.test(pathname) || pathname.includes("..")) return false;
  return true;
}

export function forwardPeerMediaCookieHeaders(
  headers: http.IncomingHttpHeaders,
  hub: URL,
  upstreamCookie: string,
): http.OutgoingHttpHeaders {
  const forwarded = forwardPeerRequestHeaders(headers, hub, "placeholder");
  delete forwarded.authorization;
  forwarded.cookie = upstreamCookie;
  return forwarded;
}

function extractUpstreamMediaCookieId(setCookieHeader: string | string[] | undefined): string | undefined {
  if (!setCookieHeader) return undefined;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    const firstPart = raw.split(";")[0]?.trim() ?? "";
    const match = SET_COOKIE_ID_RE.exec(firstPart);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export class PeerMediaSessionStore {
  readonly #sessions = new Map<string, PeerMediaSessionEntry>();
  readonly #boundScopes = new Map<string, string>();
  readonly #now: () => number;
  #generation = 0;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get generation(): number {
    return this.#generation;
  }

  get size(): number {
    return this.#sessions.size;
  }

  invalidateAll(): void {
    this.#sessions.clear();
    this.#boundScopes.clear();
    this.#generation += 1;
  }

  /** The caller has verified both scopes refer to the same primary. */
  bindHubScope(previousScope: string, newScope: string): void {
    if (previousScope === newScope) return;
    // Keep earlier scopes for mint requests that were already in flight when identity was learned.
    for (const [alias, scope] of this.#boundScopes) {
      if (scope === previousScope) this.#boundScopes.set(alias, newScope);
    }
    this.#boundScopes.delete(newScope);
    this.#boundScopes.set(previousScope, newScope);
  }

  evict(handle: string): void {
    this.#sessions.delete(handle);
  }

  parseHandle(cookieHeader: string | undefined): string | undefined {
    if (!cookieHeader || cookieHeader.length > 8_192) return undefined;
    return COOKIE_ID_RE.exec(cookieHeader)?.[1];
  }

  resolveForRead(
    request: Pick<http.IncomingMessage, "method" | "headers">,
    pathname: string,
    activeHubOrigin: string,
    hubScope: string = activeHubOrigin,
  ): ResolvedPeerMediaRead | undefined {
    if (!isReadableMediaUploadRoute(request.method, pathname)) return undefined;
    const handle = this.parseHandle(request.headers.cookie);
    if (!handle) return undefined;
    const entry = this.#sessions.get(handle);
    if (!entry) return undefined;
    if (
      entry.generation !== this.#generation ||
      (this.#boundScopes.get(entry.hubScope) ?? entry.hubScope) !== hubScope ||
      entry.expiresAt <= this.#now()
    ) {
      this.#sessions.delete(handle);
      return undefined;
    }
    return { handle, upstreamCookie: entry.upstreamCookie };
  }

  mintFromUpstream(input: {
    setCookieHeader: string | string[] | undefined;
    bodyJson: unknown;
    hubOrigin: string;
    hubScope?: string;
    expectedGeneration: number;
  }): string | undefined {
    if (input.expectedGeneration !== this.#generation) return undefined;
    const upstreamId = extractUpstreamMediaCookieId(input.setCookieHeader);
    if (!upstreamId) return undefined;
    if (!input.bodyJson || typeof input.bodyJson !== "object" || Array.isArray(input.bodyJson)) return undefined;
    const rawExpires = (input.bodyJson as { expiresAt?: unknown }).expiresAt;
    const now = this.#now();
    if (typeof rawExpires !== "number" || !Number.isFinite(rawExpires) || rawExpires <= now + 1_000) {
      return undefined;
    }
    const maxExpires = now + 24 * 60 * 60 * 1_000;
    const expiresAt = Math.min(rawExpires, maxExpires);

    for (const [id, entry] of this.#sessions) {
      if (entry.expiresAt <= now || entry.generation !== this.#generation) {
        this.#sessions.delete(id);
      }
    }
    if (this.#sessions.size >= MAX_MEDIA_SESSIONS) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest) this.#sessions.delete(oldest);
    }

    const handle = crypto.randomBytes(24).toString("hex");
    const ttlSec = Math.max(1, Math.floor((expiresAt - now) / 1_000));
    this.#sessions.set(handle, {
      upstreamCookie: `${COOKIE_NAME}=${upstreamId}`,
      expiresAt,
      hubScope: input.hubScope ?? input.hubOrigin,
      generation: this.#generation,
    });
    return `${COOKIE_NAME}=${handle}; Path=/api/uploads/; HttpOnly; SameSite=Strict; Max-Age=${ttlSec}`;
  }
}

export interface ProxyPeerHttpOptions {
  request: http.IncomingMessage;
  response: http.ServerResponse;
  target: URL;
  activeHub: URL;
  hubScope?: string;
  clientToken: string;
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
  activeSpkiSHA256?: string;
  pinnedHttpsRoute?: { origin: string; spkiSHA256?: string; agent: https.Agent };
  activeUpstreams: Set<http.ClientRequest>;
  proxyConnectTimeoutMs: number;
  mediaSessions: PeerMediaSessionStore;
  mediaRead?: ResolvedPeerMediaRead;
}

export function isPushCredentialMutationPath(method: string | undefined, pathname: string): boolean {
  return /^(?:PUT|POST|PATCH|DELETE)$/i.test(method ?? "") &&
    (pathname === "/api/mobile/push/config" || pathname.startsWith("/api/mobile/push/devices/") ||
     pathname === "/api/push/channels" || pathname.startsWith("/api/push/channels/"));
}

function canForwardPushMutation(options: ProxyPeerHttpOptions): boolean {
  const { target, activeHub, activeSpkiSHA256, pinnedHttpsRoute } = options;
  if (target.origin !== activeHub.origin || target.searchParams.has("token") ||
      (target.protocol !== "http:" && target.protocol !== "https:")) return false;
  if (isLoopbackOrigin(target.origin)) return true;
  return target.protocol === "https:" && isValidSpkiSha256(activeSpkiSHA256) &&
    pinnedHttpsRoute?.origin === target.origin && pinnedHttpsRoute.spkiSHA256 === activeSpkiSHA256 &&
    options.httpsAgent instanceof https.Agent && pinnedHttpsRoute.agent === options.httpsAgent;
}

export function proxyPeerHttpRequest(options: ProxyPeerHttpOptions): void {
  const {
    request,
    response,
    target,
    activeHub,
    hubScope,
    clientToken,
    httpAgent,
    httpsAgent,
    activeUpstreams,
    proxyConnectTimeoutMs,
    mediaSessions,
    mediaRead,
  } = options;

  if (isPushCredentialMutationPath(request.method, target.pathname) && !canForwardPushMutation(options)) {
    response.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ code: "apns_secure_transport_required", error: "当前到主机的连接未启用端到端加密，已阻止发送推送凭据。" }));
    return;
  }
  target.searchParams.delete("token");
  const isHttps = target.protocol === "https:";
  const transport = isHttps ? https : http;
  const agentForRequest = isHttps ? httpsAgent : httpAgent;
  const isMediaSessionMint = request.method === "POST" && target.pathname === "/api/media/session";
  const generationBefore = mediaSessions.generation;
  const hubOriginBefore = activeHub.origin;

  const outgoingHeaders = mediaRead
    ? forwardPeerMediaCookieHeaders(request.headers, activeHub, mediaRead.upstreamCookie)
    : forwardPeerRequestHeaders(request.headers, activeHub, clientToken);

  let connectTimer: NodeJS.Timeout | undefined;
  const clearConnectTimer = () => {
    if (connectTimer) {
      clearTimeout(connectTimer);
      connectTimer = undefined;
    }
  };

  const upstream = transport.request(
    target,
    {
      method: request.method,
      headers: outgoingHeaders,
      agent: agentForRequest,
    },
    (upstreamResponse) => {
      clearConnectTimer();
      const status = upstreamResponse.statusCode ?? 502;
      const headers: http.OutgoingHttpHeaders = { ...upstreamResponse.headers };
      const rawSetCookie = upstreamResponse.headers["set-cookie"];
      delete headers["set-cookie"];
      if (typeof headers.location === "string" && headers.location.startsWith(activeHub.origin)) {
        const location = new URL(headers.location);
        if (location.origin === activeHub.origin) {
          headers.location = `${location.pathname}${location.search}${location.hash}`;
        }
      }

      if (mediaRead && status === 401) {
        mediaSessions.evict(mediaRead.handle);
        headers["set-cookie"] = CLEAR_MEDIA_COOKIE;
      }

      if (isMediaSessionMint && status === 200) {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflowed = false;
        upstreamResponse.on("data", (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > MAX_SESSION_BODY_BYTES) {
            overflowed = true;
            upstreamResponse.destroy();
            return;
          }
          chunks.push(buf);
        });
        upstreamResponse.on("end", () => {
          if (overflowed || response.headersSent || response.destroyed) {
            if (!response.headersSent && !response.destroyed) {
              response.writeHead(502, { "content-type": "application/json", "cache-control": "no-store" });
              response.end(JSON.stringify({ error: "主脑媒体会话响应过大。" }));
            }
            return;
          }
          if (generationBefore !== mediaSessions.generation) {
            response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
            response.end(JSON.stringify({ error: "主脑已切换，请重试媒体会话。" }));
            return;
          }
          const rawBody = Buffer.concat(chunks);
          let parsedBody: unknown;
          try {
            parsedBody = JSON.parse(rawBody.toString("utf8"));
          } catch {
            parsedBody = undefined;
          }
          const mintedCookie = mediaSessions.mintFromUpstream({
            setCookieHeader: rawSetCookie,
            bodyJson: parsedBody,
            hubOrigin: hubOriginBefore,
            hubScope,
            expectedGeneration: generationBefore,
          });
          if (mintedCookie) {
            headers["set-cookie"] = mintedCookie;
          }
          delete headers["transfer-encoding"];
          headers["content-length"] = String(rawBody.length);
          response.writeHead(200, headers);
          response.end(rawBody);
        });
        upstreamResponse.on("error", () => {
          if (!response.headersSent && !response.destroyed) {
            response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
            response.end(JSON.stringify({ error: "无法连接主脑，请检查主脑及网络连接。" }));
          }
        });
        return;
      }

      response.writeHead(status, headers);
      upstreamResponse.pipe(response);
    },
  );

  activeUpstreams.add(upstream);
  const cleanupUpstream = () => {
    clearConnectTimer();
    activeUpstreams.delete(upstream);
  };
  upstream.once("close", cleanupUpstream);
  if (proxyConnectTimeoutMs > 0) {
    upstream.once("socket", (socket) => {
      if (!socket.connecting) return;
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        upstream.destroy(new Error("Upstream connection timed out"));
      }, proxyConnectTimeoutMs);
      connectTimer.unref();
      const connectedEvent = isHttps ? "secureConnect" : "connect";
      socket.once(connectedEvent, clearConnectTimer);
      socket.once("error", clearConnectTimer);
      socket.once("close", clearConnectTimer);
    });
  }
  upstream.on("error", () => {
    cleanupUpstream();
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ error: "无法连接主脑，请检查主脑及网络连接。" }));
  });
  request.on("aborted", () => upstream.destroy());
  response.on("close", () => { if (!response.writableEnded) upstream.destroy(); });
  request.pipe(upstream);
}
