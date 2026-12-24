import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { CONNECTION_ROUTE_PRIORITY as PRIO, isPeerConnectionEndpoint, isValidSpkiSha256, type DevicePeerConfig } from "@kulo/protocol";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, createClusterAuthHeader, ID_RE, parseClusterAuthHeader } from "./cluster-security.js";
import type { createPeerEndpointSelector, PeerRouteTarget } from "./endpoint-selector.js";
import { fetchPeerHub, sha256Json } from "./peer-config.js";
import { fwdHeaders, jsonReply } from "./peer-http-helpers.js";

const COOKIE = "kulo_media", ROUTES_PATH = "/api/devices/peer-routes";
const COOKIE_RE = /(?:^|;\s*)kulo_media=([a-f0-9]{48})(?:;|$)/, SET_COOKIE_RE = /^kulo_media=([a-f0-9]{48})(?:;|$)/;
const UPLOAD_RE = /^\/api\/uploads\/[^/?#]+(?:\/meta|\/preview|\/view)?$/;
const CLEAR_COOKIE = `${COOKIE}=; Path=/api/uploads/; HttpOnly; SameSite=Strict; Max-Age=0`;

interface MediaEntry { upstreamCookie: string; expiresAt: number; hubScope: string; gen: number }
export interface ResolvedPeerMediaRead { handle: string; upstreamCookie: string }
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
          PRIO[c!.route] <= PRIO[prev.route] && !ep.cooldown.isCoolingDown(o);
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
    return { handle, upstreamCookie: e.upstreamCookie };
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
}

export function proxyPeerHttpRequest(o: ProxyPeerHttpOptions): void {
  const { request: req, response: res, target, activeHub: hub, mediaSessions: media, mediaRead } = o, p = target.pathname;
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
  const headersOut = fwdHeaders(req.headers, hub, o.clientToken);
  if (mediaRead) { delete headersOut.authorization; headersOut.cookie = mediaRead.upstreamCookie; }
  const fail503 = () => { if (res.headersSent) res.destroy(); else jsonReply(res, 503, { error: "无法连接主脑，请检查网络连接。" }); };
  let timer: NodeJS.Timeout | undefined;
  const clearT = () => { clearTimeout(timer); timer = undefined; };

  const up = (isHttps ? https : http).request(target, { method: req.method, headers: headersOut, agent: isHttps ? o.httpsAgent : o.httpAgent }, (upRes) => {
    clearT();
    const status = upRes.statusCode ?? 502, hdrs: http.OutgoingHttpHeaders = { ...upRes.headers }, rawSet = upRes.headers["set-cookie"];
    delete hdrs["set-cookie"];
    if (typeof hdrs.location === "string" && hdrs.location.startsWith(hub.origin)) {
      const loc = new URL(hdrs.location);
      if (loc.origin === hub.origin) hdrs.location = `${loc.pathname}${loc.search}${loc.hash}`;
    }
    if (mediaRead && status === 401) { media.evict(mediaRead.handle); hdrs["set-cookie"] = CLEAR_COOKIE; }
    if (!isMint || status !== 200) { res.writeHead(status, hdrs); upRes.pipe(res); return; }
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
      const minted = media.mintFromUpstream({ setCookieHeader: rawSet, bodyJson: parsed, hubOrigin: originBefore, hubScope: o.hubScope, expectedGeneration: genBefore });
      if (minted) hdrs["set-cookie"] = minted;
      delete hdrs["transfer-encoding"]; hdrs["content-length"] = String(raw.length);
      res.writeHead(200, hdrs).end(raw);
    }).once("error", () => { if (!over) fail503(); });
  });

  o.activeUpstreams.add(up);
  const cleanup = () => { clearT(); o.activeUpstreams.delete(up); };
  up.once("close", cleanup).on("error", () => { cleanup(); fail503(); });
  if (o.proxyConnectTimeoutMs > 0) {
    up.once("socket", (s) => {
      if (!s.connecting) return;
      timer = setTimeout(() => { timer = undefined; up.destroy(new Error("Upstream connection timed out")); }, o.proxyConnectTimeoutMs).unref();
      s.once(isHttps ? "secureConnect" : "connect", clearT).once("error", clearT).once("close", clearT);
    });
  }
  req.on("aborted", () => up.destroy());
  res.on("close", () => { if (!res.writableEnded) up.destroy(); });
  req.pipe(up);
}
