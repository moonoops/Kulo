import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { isPeerConnectionEndpoint, isValidSpkiSha256, type DevicePeerConfig } from "@kulo/protocol";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, createClusterAuthHeader, ID_RE, parseClusterAuthHeader } from "./cluster-security.js";
import { routeTier, type createPeerEndpointSelector, type PeerRouteTarget } from "./endpoint-selector.js";
import { fetchPeerHub, sha256Json } from "./peer-config.js";
import { fwdHeaders, jsonReply } from "./peer-http-helpers.js";
import { parseUploadCacheRoute, type OfflineMediaLimits, type PeerOfflineCache } from "./peer-offline-cache.js";
import { tryServeOfflineRest, tryServeOfflineUpload } from "./peer-offline-query.js";

const COOKIE = "kulo_media", ROUTES_PATH = "/api/devices/peer-routes";
const COOKIE_RE = /(?:^|;\s*)kulo_media=([a-f0-9]{48})(?:;|$)/, SET_COOKIE_RE = /^kulo_media=([a-f0-9]{48})(?:;|$)/;
const UPLOAD_RE = /^\/api\/uploads\/[^/?#]+(?:\/meta|\/preview|\/view)?$/;
const CLEAR_COOKIE = `${COOKIE}=; Path=/api/uploads/; HttpOnly; SameSite=Strict; Max-Age=0`;

interface MediaEntry { upstreamCookie: string; expiresAt: number; hubScope: string; gen: number; offlineOnly?: boolean }
export interface ResolvedPeerMediaRead { handle: string; upstreamCookie: string; offlineOnly?: boolean }
type PeerHubRoutes = Required<Pick<DevicePeerConfig, "hubId" | "hubSpkiSHA256" | "hubEndpoints">>;

const isLoopback = (o: string) => ["127.0.0.1", "::1", "[::1]", "localhost"].includes(new URL(o).hostname);
const needsPin = (a: PeerRouteTarget, pin?: string) => !isLoopback(a.origin) && (!a.origin.startsWith("https:") || a.spkiSHA256 !== pin);
const installedPin = (c: DevicePeerConfig) =>
  c.hubUrl.startsWith("https:") || c.hubEndpoints?.some((e) => e.origin.startsWith("https:")) ? c.hubSpkiSHA256 : undefined;

export const retainPairedPeerPin = (c: DevicePeerConfig, pin?: string): DevicePeerConfig =>
  !c.hubSpkiSHA256 || c.hubSpkiSHA256 === pin || (!pin && !installedPin(c)) ? c : { ...c, hubSpkiSHA256: c.cluster ? undefined : pin };

async function readBounded(res: Response, limit: number) {
  const r = res.body?.getReader(), chunks: Uint8Array[] = [];
  if (!r) return;
  let n = 0;
  try {
    for (let x = await r.read(); !x.done; x = await r.read()) {
      if ((n += x.value.byteLength) > limit) { await r.cancel(); return; }
      chunks.push(x.value);
    }
    return Buffer.concat(chunks, n);
  } finally { r.releaseLock(); }
}

export async function fetchPairedHubRoutes(
  cfg: DevicePeerConfig, active: PeerRouteTarget, guard: ClusterNonceGuard, signal: AbortSignal, after?: string,
): Promise<PeerHubRoutes | undefined> {
  const { deviceId, clientToken } = cfg, pq = after ? `${ROUTES_PATH}?after=${encodeURIComponent(after)}` : ROUTES_PATH;
  const { header, nonce } = createClusterAuthHeader({ secret: clientToken, nodeId: deviceId, method: "GET", pathWithQuery: pq });
  const res = await fetchPeerHub(new URL(pq, active.origin), {
    method: "GET", redirect: "error", headers: { [CLUSTER_AUTH_HEADER]: header },
    signal: AbortSignal.any([signal, AbortSignal.timeout(after ? 50_000 : 3_000)]),
  }, active.spkiSHA256, active.nodeId).catch(() => undefined);
  if (!res) return;
  const hv = res.headers.get(CLUSTER_AUTH_HEADER) ?? undefined, signed = parseClusterAuthHeader(hv);
  if (!res.ok || signed?.nodeId !== deviceId || signed.nonce !== nonce) { await res.body?.cancel().catch(() => {}); return; }
  const body = await readBounded(res, 256 * 1024).catch(() => undefined);
  if (!body || !guard.verifyAndConsume({ headerValue: hv, method: "RESPONSE", pathWithQuery: pq, body, resolveSecret: (id) => (id === deviceId ? clientToken : undefined) }).ok) return;
  let d: Partial<PeerHubRoutes> | null;
  try { d = JSON.parse(body.toString("utf8")); } catch { return; }
  const exp = cfg.hubId ?? cfg.cluster?.hubId;
  if (typeof d?.hubId !== "string" || !ID_RE.test(d.hubId) || (exp && d.hubId !== exp) ||
      !isValidSpkiSha256(d.hubSpkiSHA256) || !Array.isArray(d.hubEndpoints) || d.hubEndpoints.length > 64 ||
      !d.hubEndpoints.every((e) => isPeerConnectionEndpoint(e) && e.origin.startsWith("https:") && e.tlsPinned !== false)) return;
  return { hubId: d.hubId, hubSpkiSHA256: d.hubSpkiSHA256, hubEndpoints: d.hubEndpoints };
}

export function createPeerRouteWatch(guard: ClusterNonceGuard, wake: () => void) {
  let cur: { key: string; ac: AbortController } | undefined;
  const cancel = () => { cur?.ac.abort(); cur = undefined; };
  return {
    cancel,
    observe(cfg: DevicePeerConfig, active: PeerRouteTarget, routes: PeerHubRoutes) {
      const digest = sha256Json(routes), key = JSON.stringify([active.origin, active.spkiSHA256, digest]);
      if (cur?.key === key) return;
      cancel();
      const ac = new AbortController(); cur = { key, ac };
      void (async () => {
        while (!ac.signal.aborted) {
          const t0 = Date.now(), next = await fetchPairedHubRoutes(cfg, active, guard, ac.signal, digest);
          if (ac.signal.aborted || !next) return;
          if (sha256Json(next) !== digest) return wake();
          if (Date.now() - t0 < 1_000) return;
        }
      })().finally(() => { if (cur?.ac === ac) cur = undefined; });
    },
  };
}

export function createPeerSecureRouteSync(ep: ReturnType<typeof createPeerEndpointSelector>, guard: ClusterNonceGuard, peer: {
  readonly config: DevicePeerConfig; readonly active: PeerRouteTarget;
  available(): boolean; save(r: PeerHubRoutes): void; tryUpgrade(t: PeerRouteTarget): boolean;
}) {
  let pin = installedPin(peer.config), pendingPin: string | undefined, imm: AbortController | undefined;
  const watch = createPeerRouteWatch(guard, refresh);
  const needsSnap = (c: DevicePeerConfig, a: PeerRouteTarget) =>
    !c.cluster || pendingPin !== undefined || (pin === undefined ? !isLoopback(a.origin) : needsPin(a, pin));

  async function sync(signal: AbortSignal) {
    const prev = peer.active, ok = (c = saved) => !signal.aborted && peer.available() && prev === peer.active && c === peer.config;
    const saved = peer.config;
    if (!ok()) return;
    if (!needsSnap(saved, prev)) return prev;
    const routes = await fetchPairedHubRoutes(saved, prev, guard, signal);
    if (!ok()) return;
    if (routes) {
      pin = routes.hubSpkiSHA256; if (pendingPin === pin) pendingPin = undefined;
      peer.save(routes);
      if (needsSnap(saved, prev)) watch.observe(peer.config, prev, routes); else watch.cancel();
    }
    const cfg = peer.config;
    if (!signal.aborted && isValidSpkiSha256(pin) && needsPin(prev, pin)) {
      const secure = ep.currentPrimaryUrls().filter((o) => {
        const c = ep.primaryTargetForOrigin(o);
        return o.startsWith("https:") && Boolean(c) && c!.spkiSHA256 === pin && c!.tlsPinned !== false &&
          routeTier(c!) <= routeTier(prev) && !ep.cooldown.isCoolingDown(o);
      });
      const res = secure.length ? await ep.probeClusterNode(secure, cfg.clientToken, signal, { nodeId: prev.nodeId }).catch(() => undefined) : undefined;
      const target = res?.status.active ? ep.primaryTargetForOrigin(res.url) : undefined;
      if (!ok(cfg) || (target && peer.tryUpgrade(target))) return;
    } else if (!ok(cfg)) return;
    return prev;
  }

  function refresh(nextPin?: string) {
    if (nextPin !== undefined) pendingPin = nextPin === pin ? undefined : nextPin;
    if (!needsSnap(peer.config, peer.active)) return;
    imm?.abort(); imm = new AbortController(); void sync(imm.signal);
  }
  return { get pairedPushPin() { return pin; }, refresh, sync, cancel() { imm?.abort(); pendingPin = undefined; watch.cancel(); } };
}

export const getHubScope = (origin: string, hubId?: string, primaryId?: string): string => hubId ? `${hubId}:${primaryId ?? "single"}` : origin;

export class PeerMediaSessionStore {
  readonly #sessions = new Map<string, MediaEntry>();
  readonly #scopes = new Map<string, string>();
  #gen = 0;
  constructor(private readonly now: () => number = Date.now) {}
  get generation() { return this.#gen; }
  get size() { return this.#sessions.size; }
  evict(h: string) { this.#sessions.delete(h); }
  parseHandle(c?: string) { return c && c.length <= 8_192 ? COOKIE_RE.exec(c)?.[1] : undefined; }
  invalidateAll() { this.#sessions.clear(); this.#scopes.clear(); this.#gen += 1; }
  bindHubScope(prev: string, next: string) {
    if (prev === next) return;
    for (const [k, v] of this.#scopes) if (v === prev) this.#scopes.set(k, next);
    this.#scopes.delete(next); this.#scopes.set(prev, next);
  }
  resolveForRead(req: Pick<http.IncomingMessage, "method" | "headers">, p: string, origin: string, scope = origin): ResolvedPeerMediaRead | undefined {
    if ((req.method !== "GET" && req.method !== "HEAD") || !UPLOAD_RE.test(p) || p.includes("..")) return;
    const handle = this.parseHandle(req.headers.cookie), e = handle ? this.#sessions.get(handle) : undefined;
    if (!handle || !e) return;
    if (e.gen !== this.#gen || (this.#scopes.get(e.hubScope) ?? e.hubScope) !== scope || e.expiresAt <= this.now()) {
      this.#sessions.delete(handle); return;
    }
    return { handle, upstreamCookie: e.upstreamCookie, ...(e.offlineOnly ? { offlineOnly: true } : {}) };
  }
  mintOfflineSession({ hubOrigin, hubScope, expectedGeneration, ttlMs = 5 * 60_000 }: {
    hubOrigin: string; hubScope?: string; expectedGeneration: number; ttlMs?: number;
  }): { cookie: string; expiresAt: number } | undefined {
    if (expectedGeneration !== this.#gen) return;
    const now = this.now();
    const expiresAt = now + Math.max(10_000, Math.min(ttlMs, 30 * 60_000));
    for (const [id, e] of this.#sessions) if (e.expiresAt <= now || e.gen !== this.#gen) this.#sessions.delete(id);
    if (this.#sessions.size >= 256) { const old = this.#sessions.keys().next().value; if (old) this.#sessions.delete(old); }
    const handle = randomBytes(24).toString("hex");
    this.#sessions.set(handle, { upstreamCookie: "", expiresAt, hubScope: hubScope ?? hubOrigin, gen: this.#gen, offlineOnly: true });
    return {
      cookie: `${COOKIE}=${handle}; Path=/api/uploads/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(1, Math.floor((expiresAt - now) / 1_000))}`,
      expiresAt,
    };
  }
  mintFromUpstream({ setCookieHeader: sc, bodyJson: body, hubOrigin, hubScope, expectedGeneration }: {
    setCookieHeader: string | string[] | undefined; bodyJson: unknown; hubOrigin: string; hubScope?: string; expectedGeneration: number;
  }): string | undefined {
    if (expectedGeneration !== this.#gen) return;
    const list = sc ? (Array.isArray(sc) ? sc : [sc]) : [];
    const upId = list.map((r) => SET_COOKIE_RE.exec(r.split(";")[0]?.trim() ?? "")?.[1]).find(Boolean);
    if (!upId || !body || typeof body !== "object" || Array.isArray(body)) return;
    const rawExp = (body as { expiresAt?: unknown }).expiresAt, now = this.now();
    if (typeof rawExp !== "number" || !Number.isFinite(rawExp) || rawExp <= now + 1_000) return;
    const expiresAt = Math.min(rawExp, now + 86_400_000);
    for (const [id, e] of this.#sessions) if (e.expiresAt <= now || e.gen !== this.#gen) this.#sessions.delete(id);
    if (this.#sessions.size >= 256) { const old = this.#sessions.keys().next().value; if (old) this.#sessions.delete(old); }
    const handle = randomBytes(24).toString("hex");
    this.#sessions.set(handle, { upstreamCookie: `${COOKIE}=${upId}`, expiresAt, hubScope: hubScope ?? hubOrigin, gen: this.#gen });
    return `${COOKIE}=${handle}; Path=/api/uploads/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(1, Math.floor((expiresAt - now) / 1_000))}`;
  }
}

export interface ProxyPeerHttpOptions {
  request: http.IncomingMessage; response: http.ServerResponse; target: URL; activeHub: URL; hubScope?: string;
  clientToken: string; httpAgent: http.Agent; httpsAgent: https.Agent; activeSpkiSHA256?: string;
  pinnedHttpsRoute?: { origin: string; spkiSHA256?: string; agent: https.Agent };
  activeUpstreams: Set<http.ClientRequest>; proxyConnectTimeoutMs: number; mediaSessions: PeerMediaSessionStore; mediaRead?: ResolvedPeerMediaRead;
  offlineCache?: PeerOfflineCache; isUpstreamOnline?: () => boolean;
}

const MAX_UPLOAD_WRITE_THROUGH_BYTES = 16 * 1024 * 1024;
const MAX_REST_WRITE_THROUGH_BYTES = 8 * 1024 * 1024;
const TOPIC_HIST_RE = /^\/api\/topics\/([^/]+)\/messages$/;
const TOPIC_WIN_RE = /^\/api\/topics\/([^/]+)\/messages\/(\d+)$/;

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function proxyPeerHttpRequest(o: ProxyPeerHttpOptions): void {
  const { request: req, response: res, target, activeHub: hub, mediaSessions: media, mediaRead } = o, p = target.pathname;
  const offlineCache = req.headers["x-kulo-live-probe"] === "1" ? undefined : o.offlineCache;
  const pushMut = /^(?:PUT|POST|PATCH|DELETE)$/i.test(req.method ?? "") &&
    /^\/api\/(?:mobile\/push\/(?:config$|devices\/)|push\/channels(?:\/|$))/.test(p);
  const pr = o.pinnedHttpsRoute;
  const secureRoute = target.origin === hub.origin && !target.searchParams.has("token") && (target.protocol === "http:" || target.protocol === "https:") &&
    (isLoopback(target.origin) || (target.protocol === "https:" && isValidSpkiSha256(o.activeSpkiSHA256) &&
      pr?.origin === target.origin && pr.spkiSHA256 === o.activeSpkiSHA256 && o.httpsAgent instanceof https.Agent && pr.agent === o.httpsAgent));
  // Paired PC/Mac clients use this tunnel for data operations. Never send key bytes on an insecure route.
  if (p.startsWith("/api/data/") && (!secureRoute || target.search)) {
    return jsonReply(res, 403, { code: "data_secure_transport_required", error: "请通过安全连接接入主机，再备份或恢复数据。" });
  }
  if (pushMut && !secureRoute) {
    return jsonReply(res, 403, { code: "apns_secure_transport_required", error: "当前到主机的连接未启用端到端加密，已阻止发送推送凭据。" });
  }
  target.searchParams.delete("token");
  const isHttps = target.protocol === "https:", isMint = req.method === "POST" && p === "/api/media/session";
  const genBefore = media.generation, originBefore = hub.origin;
  const fail503 = () => { if (res.headersSent || res.destroyed) res.destroy(); else jsonReply(res, 503, { error: "无法连接主脑，请检查网络连接。" }); };
  const uploadRoute = (req.method === "GET" || req.method === "HEAD") ? parseUploadCacheRoute(p, target.searchParams) : undefined;
  const histMatch = req.method === "GET" ? TOPIC_HIST_RE.exec(p) : null;
  const winMatch = req.method === "GET" ? TOPIC_WIN_RE.exec(p) : null;

  const respondOfflineMediaSession = (): boolean => {
    if (!offlineCache || !offlineCache.canServeOffline() || res.headersSent || res.destroyed) return false;
    const minted = media.mintOfflineSession({ hubOrigin: originBefore, hubScope: o.hubScope, expectedGeneration: genBefore });
    if (!minted) return false;
    const raw = Buffer.from(JSON.stringify({ expiresAt: minted.expiresAt, limits: offlineCache.getMediaLimits(), offline: true }), "utf8");
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(raw.length),
      "cache-control": "no-store",
      "set-cookie": minted.cookie,
      "x-kulo-cache": "offline",
    }).end(raw);
    return true;
  };

  const tryOfflineFallback = (): void => {
    if (!offlineCache || res.headersSent || res.destroyed) return fail503();
    void offlineCache.ready.then(async () => {
      if (res.headersSent || res.destroyed) return;
      if (isMint) {
        if (!respondOfflineMediaSession()) fail503();
        return;
      }
      if (uploadRoute) {
        if (!(await tryServeOfflineUpload(offlineCache, req, res, target))) fail503();
        return;
      }
      if (req.method === "GET" && tryServeOfflineRest(offlineCache, req, res, target)) return;
      fail503();
    }, () => fail503());
  };

  // Offline-only cookies never touch upstream. Upgrade to a real session as soon as Hub is online.
  if (mediaRead?.offlineOnly) {
    if (o.isUpstreamOnline?.()) {
      media.evict(mediaRead.handle);
      res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": CLEAR_COOKIE })
        .end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    tryOfflineFallback();
    return;
  }

  // When the peer's reverse tunnel is already offline and local cache is ready,
  // serve cached read-only uploads & history immediately without waiting for a 15s TCP timeout.
  if (offlineCache && o.isUpstreamOnline && !o.isUpstreamOnline() && !isMint && (uploadRoute || req.method === "GET")) {
    if (offlineCache.canServeOffline()) {
      if (uploadRoute) {
        void offlineCache.ready.then(async () => {
          if (res.headersSent || res.destroyed) return;
          if (!(await tryServeOfflineUpload(offlineCache, req, res, target))) fail503();
        }, () => fail503());
        return;
      }
      if (req.method === "GET" && tryServeOfflineRest(offlineCache, req, res, target)) return;
    }
  }

  const headersOut = fwdHeaders(req.headers, hub, o.clientToken);
  if (mediaRead) { delete headersOut.authorization; headersOut.cookie = mediaRead.upstreamCookie; }
  let timer: NodeJS.Timeout | undefined;
  const clearT = () => { clearTimeout(timer); timer = undefined; };
  const connectTimeoutMs = isMint && offlineCache && o.isUpstreamOnline && !o.isUpstreamOnline()
    ? Math.min(o.proxyConnectTimeoutMs || 1_500, 1_500)
    : o.proxyConnectTimeoutMs;

  const up = (isHttps ? https : http).request(target, { method: req.method, headers: headersOut, agent: isHttps ? o.httpsAgent : o.httpAgent }, (upRes) => {
    clearT();
    const status = upRes.statusCode ?? 502, hdrs: http.OutgoingHttpHeaders = { ...upRes.headers }, rawSet = upRes.headers["set-cookie"];
    delete hdrs["set-cookie"];
    if (typeof hdrs.location === "string" && hdrs.location.startsWith(hub.origin)) {
      const loc = new URL(hdrs.location);
      if (loc.origin === hub.origin) hdrs.location = `${loc.pathname}${loc.search}${loc.hash}`;
    }
    if (mediaRead && status === 401) { media.evict(mediaRead.handle); hdrs["set-cookie"] = CLEAR_COOKIE; }
    if (offlineCache) {
      if (isMint && (status === 401 || status === 403)) offlineCache.invalidateAll("media_session_rejected");
      if (uploadRoute && (status === 401 || status === 403 || status === 404)) offlineCache.evictUpload(uploadRoute.assetId);
      const topicMatch = histMatch ?? winMatch;
      if (topicMatch && (status === 403 || status === 404)) {
        try { offlineCache.evictTopic(decodeURIComponent(topicMatch[1]!)); } catch {}
      }
    }
    if (!isMint || status !== 200) {
      const teeUpload = Boolean(
        offlineCache && uploadRoute && !uploadRoute.download && req.method === "GET" && status === 200 &&
        !req.headers.range && !upRes.headers["content-encoding"],
      );
      const teeTopic = !teeUpload && Boolean(
        offlineCache && (histMatch || winMatch) && status === 200 && !upRes.headers["content-encoding"],
      );
      if (teeUpload || teeTopic) {
        const limit = teeUpload ? MAX_UPLOAD_WRITE_THROUGH_BYTES : MAX_REST_WRITE_THROUGH_BYTES;
        const chunks: Buffer[] = [];
        let len = 0, overflow = false, aborted = false;
        upRes.on("data", (chunk: Buffer | string) => {
          if (overflow || aborted) return;
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if ((len += b.length) > limit) { overflow = true; chunks.length = 0; return; }
          chunks.push(b);
        });
        upRes.once("error", () => { aborted = true; chunks.length = 0; });
        upRes.once("aborted", () => { aborted = true; chunks.length = 0; });
        upRes.once("end", () => {
          if (overflow || aborted || !upRes.complete || !offlineCache) return;
          const body = Buffer.concat(chunks, len);
          if (teeUpload && uploadRoute) {
            void offlineCache.putUpload({
              assetId: uploadRoute.assetId,
              variant: uploadRoute.variant,
              body,
              contentType: firstHeader(upRes.headers["content-type"]) || "application/octet-stream",
              etag: firstHeader(upRes.headers.etag),
              contentDisposition: firstHeader(upRes.headers["content-disposition"]),
              csp: firstHeader(upRes.headers["content-security-policy"]),
              referrerPolicy: firstHeader(upRes.headers["referrer-policy"]),
              xContentTypeOptions: firstHeader(upRes.headers["x-content-type-options"]),
              corp: firstHeader(upRes.headers["cross-origin-resource-policy"]),
            });
          } else if (teeTopic) {
            const match = histMatch ?? winMatch;
            if (!match) return;
            try {
              const tid = decodeURIComponent(match[1]!);
              const parsed = JSON.parse(body.toString("utf8")) as { messages?: unknown[] };
              if (Array.isArray(parsed?.messages)) {
                offlineCache.observeRestPage(tid, parsed as never, histMatch ? "history" : "window");
              }
            } catch {}
          }
        });
      }
      res.writeHead(status, hdrs);
      upRes.pipe(res);
      return;
    }
    const chunks: Buffer[] = []; let len = 0, over = false;
    upRes.on("data", (c: Buffer | string) => {
      if (over) return;
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if ((len += b.length) > 64 * 1024) { over = true; upRes.destroy(); jsonReply(res, 502, { error: "主脑媒体会话响应过大。" }); return; }
      chunks.push(b);
    }).once("end", () => {
      if (over || res.headersSent || res.destroyed) return;
      if (genBefore !== media.generation) return jsonReply(res, 503, { error: "主脑已切换，请重试。" });
      const raw = Buffer.concat(chunks, len);
      let parsed: unknown; try { parsed = JSON.parse(raw.toString("utf8")); } catch {}
      if (parsed && typeof parsed === "object" && "limits" in parsed) {
        offlineCache?.recordMediaLimits((parsed as { limits?: OfflineMediaLimits }).limits);
      }
      const minted = media.mintFromUpstream({ setCookieHeader: rawSet, bodyJson: parsed, hubOrigin: originBefore, hubScope: o.hubScope, expectedGeneration: genBefore });
      if (minted) hdrs["set-cookie"] = minted;
      delete hdrs["transfer-encoding"]; hdrs["content-length"] = String(raw.length);
      res.writeHead(200, hdrs).end(raw);
    }).once("error", () => { if (!over) tryOfflineFallback(); });
  });

  o.activeUpstreams.add(up);
  const cleanup = () => { clearT(); o.activeUpstreams.delete(up); };
  up.once("close", cleanup).on("error", () => { cleanup(); tryOfflineFallback(); });
  if (connectTimeoutMs > 0) {
    up.once("socket", (s) => {
      if (!s.connecting) return;
      timer = setTimeout(() => { timer = undefined; up.destroy(new Error("Upstream connection timed out")); }, connectTimeoutMs).unref();
      s.once(isHttps ? "secureConnect" : "connect", clearT).once("error", clearT).once("close", clearT);
    });
  }
  req.on("aborted", () => up.destroy());
  res.on("close", () => { if (!res.writableEnded) up.destroy(); });
  req.pipe(up);
}
