import net, { type Server, type Socket } from "node:net";
import type { PublicFirewallStatus } from "@kulo/protocol";
import { verifyPinnedTarget } from "./pinned-tls.js";
import { PublicFirewallManager, type PublicFirewallController } from "./public-firewall.js";

const SNIFF_LIMIT = 16 * 1024, DRAIN_MS = 15_000;

export interface PublicIngressConnection { clientSocket: Socket; initialBuffer: Buffer; remoteKey: string; release: () => void }
export type PublicIngressHandler = (connection: PublicIngressConnection) => void | Promise<void>;
export interface PublicIngressListenOptions { maxConnections?: number; maxPerIpConnections?: number }
export interface LocalHubTarget { port: number; expectedSpkiSHA256: string; listenPort?: number; skipVerify?: boolean; onForward?: (socket: Socket) => void }
export interface PublicIngressManagerOptions { stateDir?: string; firewall?: PublicFirewallController | false; onLog?: (message: string) => void }
type Route = { mode: "local-hub" | "relay"; handler: PublicIngressHandler; onRetire?: () => void };

function ipKey(raw = "unknown") {
  if (!raw.includes(":")) return raw;
  const ip = new URL(`http://[${raw.split("%")[0]}]`).hostname.slice(1, -1);
  const v4 = /^::ffff:([\da-f]+):([\da-f]+)$/u.exec(ip);
  if (v4) { const hi = parseInt(v4[1]!, 16), lo = parseInt(v4[2]!, 16); return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`; }
  const [l = "", r] = ip.split("::"), words = l ? l.split(":") : [];
  if (r !== undefined) { const t = r ? r.split(":") : []; words.push(...Array<string>(8 - words.length - t.length).fill("0"), ...t); }
  return `${words.slice(0, 4).join(":")}::/64`;
}
function manageSocket(s: Socket) {
  let half: NodeJS.Timeout | undefined;
  const die = () => { s.destroy(); };
  s.setKeepAlive(true, 30_000).setTimeout(180_000, die);
  s.once("end", () => { half = setTimeout(die, DRAIN_MS).unref(); }).once("close", () => clearTimeout(half)).on("error", die);
}
function sniff(conn: Omit<PublicIngressConnection, "initialBuffer">, handler: PublicIngressHandler) {
  const s = conn.clientSocket, die = () => { s.destroy(); }, t = setTimeout(die, 5_000).unref();
  const clean = () => { clearTimeout(t); s.off("readable", onRead).off("end", die).off("close", clean); };
  const onRead = async () => {
    const buf: Buffer | null = s.read(Math.max(6, Math.min(SNIFF_LIMIT, s.readableLength)));
    if (!buf) return;
    clean();
    const len = buf.length >= 6 ? buf.readUInt16BE(3) : 0;
    if (buf.length < 6 || buf[0] !== 0x16 || buf[1] !== 3 || buf[2]! < 1 || buf[2]! > 3 || buf[5] !== 1 || len < 1 || len > SNIFF_LIMIT) return die();
    s.pause();
    try { await handler({ ...conn, initialBuffer: buf }); } catch { die(); }
  };
  s.on("readable", onRead).once("end", die).once("close", clean);
}

export async function connectPublicIngress({ clientSocket: cli, initialBuffer }: PublicIngressConnection, target: { host: string; port: number; onForward?: (socket: Socket) => void }): Promise<void> {
  const err = (m: string) => new Error(`Ingress ${m}`);
  if (cli.destroyed) throw err("client closed");
  const up = net.connect({ host: target.host.replace(/^\[|\]$/gu, ""), port: target.port, allowHalfOpen: true });
  await new Promise<void>((resolve, reject) => {
    let st: "dial" | "up" | "end" = "dial";
    const fail = (e: Error) => { if (st === "up") cli.destroy(); if (st === "dial") reject(e); st = "end"; up.destroy(); };
    const t = setTimeout(() => fail(err("upstream timed out")), 5_000).unref();
    const onCli = (e: boolean) => { if (e || st === "dial" || !cli.readableEnded || !cli.writableFinished) fail(err("client closed")); };
    cli.once("error", fail).once("close", onCli);
    up.once("error", fail).once("close", (e: boolean) => {
      clearTimeout(t); cli.off("error", fail).off("close", onCli);
      if (st === "dial") reject(err("upstream closed"));
      if (st === "up" && (e || !up.readableEnded || !up.writableFinished)) cli.destroy();
      st = "end";
    }).once("connect", () => {
      clearTimeout(t);
      if (st !== "dial") return;
      if (cli.destroyed || up.destroyed) return fail(err("closed"));
      st = "up"; manageSocket(up);
      target.onForward?.(up);
      const go = () => { if (!cli.destroyed && !up.destroyed) cli.pipe(up); };
      if (up.write(initialBuffer)) go(); else up.once("drain", go);
      up.pipe(cli); resolve();
    });
  });
}

const closeSrv = (s: Server) => new Promise<void>((res, rej) => s.close((e) => (e ? rej(e) : res())));
const srvPort = (s?: Server) => { const a = s?.address(); return a && typeof a !== "string" ? a.port : undefined; };

export class PublicIngressManager {
  #srv?: Server; #reqPort?: number; #route?: Route; #owner?: PublicIngressHandler;
  readonly #clients = new Map<Socket, { route?: Route; drain?: NodeJS.Timeout }>();
  readonly #perIp = new Map<string, number>();
  readonly #changes = new Set<{ route?: Route; ac: AbortController }>();
  #maxConn = 64; #maxPerIp = 16; #q = Promise.resolve();
  readonly #fw?: PublicFirewallController; readonly #onLog?: (m: string) => void;
  #fwStatus?: PublicFirewallStatus; #fwPort: number | null | undefined;

  constructor(o: PublicIngressManagerOptions = {}) {
    this.#onLog = o.onLog;
    this.#fw = o.firewall === false ? undefined : o.firewall ?? (!process.env.VITEST ? new PublicFirewallManager({ stateDir: o.stateDir, onLog: o.onLog }) : undefined);
  }

  get mode(): "stopped" | "local-hub" | "relay" { return this.#route?.mode ?? "stopped"; }
  get listenPort() { return srvPort(this.#srv); }
  get firewallStatus() { return this.#fwStatus ? { ...this.#fwStatus } : undefined; }
  isListening() { return this.#srv?.listening === true; }
  ownsRelayHandler(h: PublicIngressHandler) { return this.#route?.mode === "relay" && this.#route.handler === h; }
  ensureListening(port: number, opts: PublicIngressListenOptions = {}) { return this.#configure(port, opts); }
  setRelayHandler(handler: PublicIngressHandler, opts: PublicIngressListenOptions & { listenPort?: number } = {}) { return this.#configure(opts.listenPort, opts, { mode: "relay", handler }); }
  clearTarget(owner?: PublicIngressHandler) { this.#detach(owner, false); }
  clearLocalHubTarget() { this.#detach("local-hub", false); }
  releaseIdleListener() { return this.#unbind("idle", true); }
  stopAccepting(owner: PublicIngressHandler, waitForDrain = false) { this.#detach(owner, true); return this.#unbind(owner, waitForDrain); }
  retainRelayForPromotion(h: PublicIngressHandler, onRetire: () => void) {
    if (this.#route?.mode !== "relay" || this.#route.handler !== h) return onRetire();
    this.#route.onRetire = onRetire; this.#owner = undefined;
  }
  setLocalHubTarget(t: LocalHubTarget) {
    const local = { host: "127.0.0.1", port: t.port, onForward: t.onForward };
    return this.#configure(t.listenPort, {}, { mode: "local-hub", handler: (inc) => connectPublicIngress(inc, local) },
      t.skipVerify ? undefined : (sig) => verifyPinnedTarget(local, t.expectedSpkiSHA256, sig));
  }
  stop(owner?: PublicIngressHandler) {
    this.clearTarget(owner);
    if (!owner) for (const c of this.#changes) c.ac.abort();
    return this.#unbind(owner, true);
  }

  #detach(owner: PublicIngressHandler | "local-hub" | undefined, drain: boolean) {
    const hit = (r?: Route) => !owner || (owner === "local-hub" ? r?.mode === "local-hub" : r?.handler === owner);
    for (const c of this.#changes) if (c.route && hit(c.route)) c.ac.abort();
    const prev = this.#route, clearing = hit(prev);
    if (clearing) { this.#route = undefined; prev?.onRetire?.(); }
    for (const [sock, adm] of this.#clients) {
      if (!hit(adm.route) && !(clearing && !adm.route)) continue;
      if (drain && adm.route) adm.drain ??= setTimeout(() => sock.destroy(), DRAIN_MS).unref(); else sock.destroy();
    }
  }

  async #syncFw(port: number | null) {
    if (!this.#fw || this.#fwStatus?.state === "unsupported") return;
    if (this.#fwPort === port && this.#fwStatus && this.#fwStatus.state !== "error") return;
    try {
      const st = await this.#fw.sync(port);
      this.#fwStatus = st; this.#fwPort = st.state === "error" ? undefined : port;
      if (st.state === "error" || st.state === "manual_required") this.#onLog?.(`[PublicFirewall] ${st.backend ?? "system"} (${st.state}): ${st.error ?? "unavailable"}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.#fwStatus = { state: "error", ...(port !== null && { port }), error: msg };
      this.#fwPort = undefined; this.#onLog?.(`[PublicFirewall] sync failed: ${msg}`);
    }
  }

  #enq(fn: () => void | Promise<void>) { const n = this.#q.then(fn); this.#q = n.then(() => {}, () => {}); return n; }

  async #unbind(owner: PublicIngressHandler | "idle" | undefined, wait: boolean) {
    let drained: Promise<void> | undefined;
    await this.#enq(async () => {
      if (owner === "idle" ? Boolean(this.#route || this.#changes.size) : Boolean(owner && this.#owner !== owner)) return;
      const srv = this.#srv;
      this.#srv = this.#reqPort = this.#owner = undefined;
      if (srv && wait) drained = closeSrv(srv); else srv?.close();
      await this.#syncFw(null);
    });
    await drained;
  }

  #configure(port: number | undefined, opts: PublicIngressListenOptions, route?: Route, verify?: (s: AbortSignal) => Promise<void>) {
    if (route) for (const c of this.#changes) if (c.route) c.ac.abort();
    const ch = { route, ac: new AbortController() }, { signal } = ch.ac;
    this.#changes.add(ch);
    return this.#enq(async () => {
      let staged: Server | undefined;
      try {
        signal.throwIfAborted();
        const { maxConnections: mc, maxPerIpConnections: mp } = opts;
        for (const n of [mc, mp]) if (n !== undefined && !(Number.isSafeInteger(n) && n > 0)) throw new RangeError("Invalid ingress limit");
        if (port !== undefined && (!this.isListening() || (port !== this.listenPort && port !== this.#reqPort))) staged = await this.#bind(port);
        signal.throwIfAborted();
        if (verify) { await verify(signal); signal.throwIfAborted(); }
        const nextPort = srvPort(staged) ?? this.listenPort;
        if (nextPort !== undefined) { await this.#syncFw(nextPort); signal.throwIfAborted(); }
        let prevSrv: Server | undefined;
        if (staged) { prevSrv = this.#srv; this.#srv = staged; this.#reqPort = port; staged = undefined; }
        if (mc !== undefined) this.#maxConn = mc;
        if (mp !== undefined) this.#maxPerIp = mp;
        if (route) { const prev = this.#route; this.#route = route; this.#owner = route.mode === "relay" ? route.handler : undefined; prev?.onRetire?.(); }
        prevSrv?.close();
      } finally { this.#changes.delete(ch); if (staged) await closeSrv(staged); }
    });
  }

  async #bind(port: number) {
    const srv = net.createServer({ allowHalfOpen: true }, (s) => { if (this.#srv === srv) this.#accept(s); else s.destroy(); });
    try {
      await new Promise<void>((res, rej) => {
        srv.once("error", rej).listen({ host: "0.0.0.0", port }, () => { srv.off("error", rej).on("error", (e) => console.error("[KuloEnv:public-ingress]", e.message)); res(); });
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw e;
      throw Object.assign(new Error("Public ingress port is already in use", { cause: e }), { code: "public_port_in_use" });
    }
    return srv;
  }

  #accept(s: Socket) {
    const key = ipKey(s.remoteAddress), n = this.#perIp.get(key) ?? 0;
    if (!this.#route || this.#clients.size >= this.#maxConn || n >= this.#maxPerIp || (!n && this.#perIp.size >= 4096)) { s.destroy(); return; }
    const adm: { route?: Route; drain?: NodeJS.Timeout } = {};
    this.#clients.set(s, adm); this.#perIp.set(key, n + 1);
    let closed = false;
    const release = () => {
      if (!closed || !this.#clients.delete(s)) return;
      clearTimeout(adm.drain);
      const rem = this.#perIp.get(key)! - 1;
      if (rem) this.#perIp.set(key, rem); else this.#perIp.delete(key);
    };
    s.once("close", () => { closed = true; release(); });
    manageSocket(s);
    sniff({ clientSocket: s, remoteKey: key, release }, (inc) => {
      const r = this.#route;
      if (!r || s.destroyed) { s.destroy(); return; }
      adm.route = r; return r.handler(inc);
    });
  }
}
