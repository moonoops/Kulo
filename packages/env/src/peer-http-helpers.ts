import fs from "node:fs";
import type http from "node:http";
import type https from "node:https";
import path from "node:path";
import type { Duplex } from "node:stream";
import { createHash, timingSafeEqual } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import {
  parseDeviceJoinInput, type ClusterConflictBackupNotice, type ClusterFailoverOffer,
  type ClusterLocalStatusView, type ClusterNodeStatus, type ClusterSyncStatus,
  type DeviceChatInvitation, type DeviceInterconnectionView, type DevicePeerConfig, type InterconnectedDevice,
} from "@kulo/protocol";
import { collectDeviceSystemInfo } from "./device-info.js";
import type { PreparedDeviceRoleChange } from "./device-role-transitions.js";
import { isLoopbackSocket } from "./cluster-security.js";
import { invalidDeviceInvitation } from "./peer-config.js";
import { isWithinCanonicalDir } from "./platform-fs.js";

const PROXY_HDRS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"];
const STRIP_HDRS = ["authorization", "cookie", "proxy-authorization", "proxy-connection", "x-forwarded-host", "x-forwarded-proto", "x-kulo-live-probe"];
const UTF = "; charset=utf-8", MIME: Record<string, string> = {
  ".html": `text/html${UTF}`, ".js": `application/javascript${UTF}`, ".mjs": `application/javascript${UTF}`,
  ".css": `text/css${UTF}`, ".json": `application/json${UTF}`, ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".wasm": "application/wasm",
};
export const NO_MANAGE = { canManageHub: false, canManageStandby: false, canManagePublicAccess: false } as const;

export const errMsg = (e: unknown, fb?: string) => (e instanceof Error ? e.message : fb ?? String(e));
export const httpErr = (msg: string, status: number, code?: string) => Object.assign(new Error(msg), { status, ...(code && { code }) });
export function jsonReply(res: http.ServerResponse, status: number, body: unknown, close = false) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...(close && { connection: "close" }) }).end(JSON.stringify(body));
}
export function errorReplyFields(err: unknown, fb: string, defaultCode?: string, onlyClient = false) {
  const o = err && typeof err === "object" ? (err as { status?: unknown; code?: unknown }) : undefined;
  const status = typeof o?.status === "number" ? o.status : 500, code = typeof o?.code === "string" ? o.code : defaultCode;
  const msg = (!onlyClient || status < 500) && err instanceof Error ? err.message : fb;
  return { status, body: code !== undefined ? { error: msg, code } : { error: msg } };
}
export function peerWsUrl(origin: string, p: "/ws/env" | "/ws/relay") {
  const u = new URL(p, origin); u.protocol = u.protocol === "https:" ? "wss:" : "ws:"; return u.href;
}
export function drainAgent(a: http.Agent) {
  a.keepSocketAlive = () => false;
  for (const list of Object.values(a.freeSockets)) for (const s of list ?? []) s.destroy();
}

export interface PeerBrowserSocketHooks {
  onUpstreamTextMessage?: (raw: string) => void;
  onUpstreamClose?: (code: number) => void;
}

export class PeerBrowserSockets {
  readonly #srv = new WebSocketServer({ noServer: true });
  readonly #all = new Set<WebSocket>();
  readonly #active = new Set<WebSocket>();
  get hasInteractiveConnections() { return this.#active.size > 0; }
  forward(req: http.IncomingMessage, sock: Duplex, head: Buffer, target: URL, tok: string, agent?: https.Agent, hooks?: PeerBrowserSocketHooks) {
    const origin = target.origin;
    target.protocol = target.protocol === "https:" ? "wss:" : "ws:"; target.searchParams.delete("token");
    const up = new WebSocket(target, { headers: { authorization: `Bearer ${tok}`, origin }, agent });
    this.#all.add(up);
    if (target.pathname !== "/ws/client") this.#active.add(up);
    const t = setTimeout(() => { up.terminate(); sock.destroy(); }, 10_000), die = () => { clearTimeout(t); sock.destroy(); };
    up.once("open", () => {
      clearTimeout(t);
      this.#srv.handleUpgrade(req, sock, head, (c) => {
        this.#all.add(c);
        c.on("message", (d, binary) => { if (up.readyState === WebSocket.OPEN) up.send(d, { binary }); });
        up.on("message", (d, binary) => {
          if (!binary && hooks?.onUpstreamTextMessage) {
            try { hooks.onUpstreamTextMessage(typeof d === "string" ? d : d.toString("utf8")); } catch {}
          }
          if (c.readyState === WebSocket.OPEN) c.send(d, { binary });
        });
        c.once("close", () => { this.#all.delete(c); up.close(); }).on("error", () => up.terminate());
        up.once("close", (code) => {
          try { hooks?.onUpstreamClose?.(code); } catch {}
          c.close(code === 4001 ? 4001 : 1001);
        });
      });
    }).on("error", die).once("close", (code) => {
      if (code === 4001) { try { hooks?.onUpstreamClose?.(code); } catch {} }
      this.#all.delete(up); this.#active.delete(up); die();
    });
    sock.once("close", () => up.terminate());
  }
  disconnect(reason?: string) {
    for (const ws of this.#all) if (reason && ws.readyState === WebSocket.OPEN) ws.close(1001, reason); else ws.terminate();
  }
  close() { this.disconnect(); this.#srv.close(); }
}

export function upgradeChecks(check: (s: AbortSignal) => Promise<void>, ms = 60_000) {
  let cur: { ac: AbortController; done: Promise<void> } | undefined, closed = false;
  const probe = (wake = false) => {
    if (closed) return Promise.resolve();
    if (cur && !wake) return cur.done;
    cur?.ac.abort();
    const ac = new AbortController(), done = check(ac.signal).finally(() => { if (cur?.ac === ac) cur = undefined; });
    return (cur = { ac, done }).done;
  };
  const t = setInterval(() => { void probe(); }, ms).unref();
  return { probe, close() { closed = true; clearInterval(t); cur?.ac.abort(); } };
}

export const hasProxyHdrs = (req: http.IncomingMessage) => PROXY_HDRS.some((h) => req.headers[h] !== undefined);
export const isLocalCtrl = (req: http.IncomingMessage) => isLoopbackSocket(req.socket.remoteAddress) && !hasProxyHdrs(req);
export function localTarget(req: http.IncomingMessage, port: number, hub: URL): URL | null {
  const u = req.url, h = req.headers;
  if (!isLocalCtrl(req) || !u?.startsWith("/") || u.startsWith("//") || u.includes("\\")) return null;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(h.host ?? "") || h["sec-fetch-site"] === "cross-site") return null;
  if (h.origin && !hosts.some((x) => h.origin === `http://${x}`)) return null;
  try { const t = new URL(u, hub); return t.origin === hub.origin ? t : null; } catch { return null; }
}

export async function verifyPeerSharedUi(port: number, token: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/topics`, {
    redirect: "error", headers: { authorization: `Bearer ${token}`, "x-kulo-live-probe": "1" }, signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw new Error("执行端已连接，但无法访问主脑对话。"); });
  if (!res.ok) throw new Error(`执行端已连接，但主脑拒绝了界面访问（HTTP ${res.status}）。`);
  const d: unknown = await res.json().catch(() => { throw new Error("主脑对话数据无效。"); });
  if (!d || typeof d !== "object" || !Array.isArray((d as { items?: unknown }).items)) throw new Error("主脑对话数据无效。");
}

export function eqToken(actual: string | undefined, expected: string) {
  if (!actual) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function readBody(req: http.IncomingMessage, max = 256 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = []; let len = 0;
  for await (const c of req) {
    const b = Buffer.from(c);
    if ((len += b.length) > max) { req.destroy(); throw httpErr("请求体过长。", 413); }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

export async function readJoinReq(req: http.IncomingMessage) {
  const raw = await readBody(req), inv = () => Object.assign(invalidDeviceInvitation(), { status: 400 });
  let b: Record<string, unknown>;
  try { b = JSON.parse(raw.toString("utf8")); } catch { throw httpErr("接入请求格式无效。", 400); }
  if (!b || typeof b.input !== "string") throw inv();
  const rd = b.rootDir;
  if (rd !== undefined && (typeof rd !== "string" || !rd.trim() || rd.length > 4096 || /[\x00-\x1f]/.test(rd))) throw httpErr("工作目录无效。", 400);
  let input: DeviceChatInvitation;
  try { input = parseDeviceJoinInput(b.input, typeof b.token === "string" ? b.token : undefined); } catch { throw inv(); }
  return { input, force: b.force === true, rootDir: rd };
}

export function afterRes(res: http.ServerResponse, start: () => unknown) {
  let done = false;
  const run = () => { if (done) return; done = true; res.off("finish", run).off("close", run); setTimeout(() => { void start(); }, 25); };
  res.shouldKeepAlive = false; res.once("finish", run).once("close", run);
  if (res.destroyed) run();
}
export function startAfterRes(res: http.ServerResponse, ch: PreparedDeviceRoleChange) {
  afterRes(res, ch.start); jsonReply(res, 202, ch.receipt, true);
}

export function fwdHeaders(hdrs: http.IncomingHttpHeaders, hub: URL, tok: string): http.OutgoingHttpHeaders {
  const out = { ...hdrs };
  for (const n of STRIP_HDRS) delete out[n];
  if (PROXY_HDRS.some((h) => Boolean(hdrs[h])) && !out["x-forwarded-for"]) out["x-forwarded-for"] = "127.0.0.1";
  out.host = hub.host; out.authorization = `Bearer ${tok}`;
  if (out.origin) out.origin = hub.origin;
  return out;
}

const priName = (cfg: DevicePeerConfig, hub: URL) => cfg.cluster?.hubs.find((e) => e.nodeId === cfg.cluster?.primaryNodeId)?.name ?? hub.host;

export function localClusterView(
  cfg: DevicePeerConfig, hub: URL, standby: boolean, online: boolean,
  failover?: ClusterFailoverOffer, sync?: ClusterSyncStatus, conflict?: ClusterConflictBackupNotice | null,
): ClusterLocalStatusView {
  const cl = cfg.cluster, enabled = Boolean(cl || standby);
  return {
    enabled, ...(cl?.hubId && { hubId: cl.hubId }), nodeId: cfg.deviceId, role: standby ? "standby" : "peer",
    epoch: cl?.epoch ?? 1, primaryNodeId: cl?.primaryNodeId, preferredPrimaryNodeId: cl?.preferredPrimaryNodeId, primaryOnline: online,
    ...(enabled && { primaryName: priName(cfg, hub) }), ...(!online && failover && { failoverOffer: failover }),
    ...(standby && sync && { syncStatus: sync }), ...(conflict && { conflictBackupNotice: conflict }),
  };
}

export function offlineDeviceView(
  cfg: DevicePeerConfig, hub: URL, reason: string, local: boolean,
  o: {
    standby: boolean; hasStandby: boolean; sync?: ClusterSyncStatus; canSwitch: boolean; urls: string[];
    obs: ReadonlyMap<string, { status: ClusterNodeStatus; url: string; observedAt: number }>; failover?: ClusterFailoverOffer;
  },
): DeviceInterconnectionView {
  const cl = cfg.cluster, info = collectDeviceSystemInfo(), devId = cfg.deviceId;
  const selfDev = (status: "online" | "offline", cap?: boolean): InterconnectedDevice => ({
    id: devId, name: cfg.name, kind: "reverse-ws", status, rootDir: cfg.rootDir,
    info, clusterRole: "peer", ...(cap !== undefined && { warmStandbyCapable: cap }),
  });
  const devices: InterconnectedDevice[] = cl ? cl.hubs.map((h) => {
    const self = h.nodeId === devId, seen = o.obs.get(h.nodeId), ss = seen?.status;
    const online = self || Boolean(seen && Date.now() - seen.observedAt < 30_000);
    const ds = self && o.standby ? o.sync
      : ss?.syncState ? {
        state: ss.syncState, syncedAt: ss.syncedAt, syncedGeneration: ss.syncedGeneration,
        canPromote: online && ss.canPromote === true && !ss.handoverInProgress && ss.role === "standby" &&
          ss.nodeId === h.nodeId && ss.hubId === cl.hubId && ss.epoch === cl.epoch && ss.primaryNodeId === cl.primaryNodeId,
      }
      : h.syncState ? { state: h.syncState, syncedAt: h.lastSyncedAt, syncedGeneration: h.syncedGeneration, error: h.syncError } : undefined;
    return {
      id: h.nodeId, name: h.name, kind: h.role === "primary" ? "local" : "reverse-ws",
      status: online ? "online" : "offline",
      ...(!self && seen && { lastSeenAt: seen.observedAt }),
      rootDir: self ? cfg.rootDir : "", ...(self && { info }),
      clusterRole: h.role, isPreferredPrimary: h.nodeId === cl.preferredPrimaryNodeId, warmStandbyCapable: true, ...(ds && { syncStatus: ds }),
    };
  }) : [{ id: "hub", name: hub.host, kind: "local", status: "offline", rootDir: "", clusterRole: "primary" }, selfDev("offline")];
  if (cl && !devices.some((e) => e.id === devId)) devices.push(selfDev("online", o.hasStandby));
  return {
    enabled: true, role: "joined", hubId: cfg.hubId ?? cl?.hubId ?? hub.origin, hubName: priName(cfg, hub),
    currentDeviceId: devId, currentDeviceKnown: local, canSwitchRole: o.canSwitch && local, ...NO_MANAGE,
    primaryNodeId: cl?.primaryNodeId, preferredPrimaryNodeId: cl?.preferredPrimaryNodeId,
    clusterEpoch: cl?.epoch, hubError: reason, hubUrls: o.urls, devices, ...(o.failover && { failoverOffer: o.failover }),
  };
}

export function tryServeLocalWebAsset(dir: string | undefined, p: string, method: string | undefined, res: http.ServerResponse): boolean {
  const exists = fs.existsSync, realp = fs.realpathSync;
  if (!dir || (method !== "GET" && method !== "HEAD") || !exists(dir)) return false;
  const root = realp(dir), idx = path.join(root, "index.html");
  if (!exists(idx)) return false;
  const rel = p === "/" ? "index.html" : p === "/favicon.ico" && !exists(path.join(root, "favicon.ico")) ? "favicon-32.png" : p.replace(/^\/+/, "");
  let file = path.resolve(root, rel);
  if (!isWithinCanonicalDir(file, root)) return false;
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) { if (!path.extname(p)) file = idx; else return false; }
  const real = realp(file);
  if (!isWithinCanonicalDir(real, root)) return false;
  const ext = path.extname(real).toLowerCase();
  const hdrs = (ct: string, len: number, cc: string, extra?: Record<string, string>) =>
    ({ "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "content-type": ct, "content-length": String(len), "cache-control": cc, ...extra });
  if (ext === ".html") {
    const html = fs.readFileSync(real, "utf8"), s = "'self'";
    const hashes = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
      .filter((m) => !/\bsrc\s*=/.test(m[1]!) && m[2]!.trim()).map((m) => ` 'sha256-${createHash("sha256").update(m[2]!).digest("base64")}'`).join("");
    const csp = `default-src ${s}; script-src ${s} 'wasm-unsafe-eval'${hashes}; script-src-attr 'none'; style-src ${s} 'unsafe-inline'; ` +
      `font-src ${s} data:; img-src ${s} data: blob: https: http:; media-src ${s} data: blob: https: http:; ` +
      `connect-src ${s} ws: wss:; worker-src ${s} blob:; frame-src ${s} about:; object-src 'none'; base-uri 'none'; form-action ${s}`;
    res.writeHead(200, hdrs(MIME[ext]!, Buffer.byteLength(html), "no-cache", { "content-security-policy": csp })).end(method === "HEAD" ? undefined : html);
    return true;
  }
  res.writeHead(200, hdrs(MIME[ext] ?? "application/octet-stream", fs.statSync(real).size, "public, max-age=31536000, immutable"));
  if (method === "HEAD") { res.end(); return true; }
  const s = fs.createReadStream(real).on("error", () => { if (!res.headersSent) res.writeHead(500).end(); else res.destroy(); });
  res.on("close", () => s.destroy()); s.pipe(res);
  return true;
}
