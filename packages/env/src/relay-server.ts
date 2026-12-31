import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  ipFamilyOf, KULO_RELAY_SUBPROTOCOL, RELAY_MAX_DIRECT_FORWARDS, isValidSpkiSha256, normalizeIp,
  type EnvRelayStatusReport, type HubRelayConfigDirective as RelayDir, type RelayDirectForward, type RelayDirectTarget,
} from "@kulo/protocol";
import type WebSocket from "ws";
import { hasSystemTailscaleInterface } from "./device-network.js";
import { verifyPinnedTarget } from "./pinned-tls.js";
import { connectPublicIngress, type PublicIngressConnection, type PublicIngressHandler, type PublicIngressManager } from "./public-ingress.js";
import { openRelayTunnel, RelayMux, type WsRelayTarget } from "./relay-mux.js";
import type { VoiceEdgeServer } from "./voice-edge-server.js";
export type { WsRelayTarget } from "./relay-mux.js";

export interface RelayServerOptions {
  publicIngress: PublicIngressManager;
  getWsRelayTarget(): WsRelayTarget | null;
  onStatusChange(report: EnvRelayStatusReport): void;
  voiceEdge?: VoiceEdgeServer;
}
interface Binding { cfg: RelayDir; bh: RelayBackhaul; handle: PublicIngressHandler; ready: Promise<void>; leaseT?: NodeJS.Timeout }

const posInt = (n: number) => Number.isSafeInteger(n) && n > 0;
const portOk = (p: number, min = 1) => Number.isInteger(p) && p >= min && p <= 65535;
const wantsRelay = (d: RelayDir) => d.allowRelay !== false;
const wantsVoiceEdge = (d: RelayDir) => d.allowVoiceEdge === true;
const sameBh = (a: RelayDir, b: RelayDir) => a.hubId === b.hubId && a.expectedSpkiSHA256 === b.expectedSpkiSHA256 && isDeepStrictEqual(a.directTargets, b.directTargets);
const sameCfg = (a: RelayDir, b: RelayDir) => a.listenPort === b.listenPort && a.maxConnections === b.maxConnections && a.maxPerIpConnections === b.maxPerIpConnections && sameBh(a, b);
const validDir = (d: RelayDir) => {
  const relayOn = wantsRelay(d), edgeOn = wantsVoiceEdge(d);
  if (!relayOn && !edgeOn) return false;
  if (typeof d.hubId !== "string" || d.hubId.length === 0 || d.wsRelayPath !== "/ws/relay") return false;
  if (!posInt(d.maxConnections) || !posInt(d.maxPerIpConnections) || !portOk(d.listenPort, 0)) return false;
  if (!relayOn) return true;
  return isValidSpkiSha256(d.expectedSpkiSHA256) &&
    Array.isArray(d.directTargets) && d.directTargets.every((t) => t && (t.transport === "lan" || t.transport === "tailscale") && typeof t.host === "string" && t.host.length > 0 && portOk(t.port));
};

class RelayBackhaul {
  readonly #ac = new AbortController();
  readonly #socks = new Set<Socket>();
  readonly #forwards = new Map<Socket, RelayDirectForward>();
  readonly #wait = new Map<PublicIngressConnection, NodeJS.Timeout>();
  #direct?: RelayDirectTarget; #fails = 0; #probeT?: NodeJS.Timeout;
  #ws?: WebSocket; #target?: WsRelayTarget; #mux?: RelayMux;
  #retryT?: NodeJS.Timeout; #delay = 1_000; #wsFail = false;

  constructor(private readonly cfg: RelayDir, private readonly opts: RelayServerOptions, private readonly auth: (b: RelayBackhaul) => boolean, private readonly onChange: () => void) {}
  get activeConnections() { return this.#socks.size; }
  get directForwards() { return this.#forwards.size ? [...this.#forwards.values()] : undefined; }
  get mode(): EnvRelayStatusReport["backhaulMode"] { return this.#direct ? "direct-tcp" : this.#mux ? "ws-relay" : undefined; }
  get unavailable() { return !this.mode && this.#wsFail; }
  #live = () => !this.#ac.signal.aborted && this.auth(this);

  async probe() {
    let ts: boolean | undefined;
    for (const t of this.cfg.directTargets) {
      if (!this.#live()) return;
      if (t.transport === "tailscale" && !(ts ??= hasSystemTailscaleInterface())) continue;
      try { await verifyPinnedTarget(t, this.cfg.expectedSpkiSHA256, this.#ac.signal); } catch { continue; }
      if (!this.#live()) return;
      this.#direct = t; this.#fails = 0; this.onChange(); return;
    }
    if (this.#live()) { this.#openWs(); this.#schedProbe(); }
  }
  #schedProbe() { if (!this.#probeT && this.cfg.directTargets.length) this.#probeT = setTimeout(() => { this.#probeT = undefined; void this.probe(); }, 30_000).unref(); }

  async accept(inc: PublicIngressConnection) {
    const s = inc.clientSocket;
    if (!this.#live() || s.destroyed) { s.destroy(); return; }
    this.#socks.add(s);
    const closed = () => {
      clearTimeout(this.#wait.get(inc)); this.#wait.delete(inc); this.#forwards.delete(s);
      if (this.#socks.delete(s)) this.onChange();
    };
    s.once("close", closed);
    const t = this.#direct;
    if (t) {
      try {
        await connectPublicIngress(inc, { ...t, onForward: (up, meta) => {
          // Publish one snapshot with the actual TCP source before forwarding ClientHello.
          const address = up.localAddress && normalizeIp(up.localAddress), port = up.localPort;
          const clientIpFamily = meta?.clientIpFamily ?? ipFamilyOf(s.remoteAddress);
          const backhaulIpFamily = ipFamilyOf(up.localAddress) ?? ipFamilyOf(up.remoteAddress) ?? ipFamilyOf(address);
          if (address && port && this.#forwards.size < RELAY_MAX_DIRECT_FORWARDS) {
            this.#forwards.set(s, {
              address, port,
              ...(clientIpFamily ? { clientIpFamily } : {}),
              ...(backhaulIpFamily ? { backhaulIpFamily } : {}),
            });
            up.once("close", closed);
          }
          this.onChange();
        } });
        if (this.#direct === t) this.#fails = 0;
        return;
      }
      catch {
        if (!this.#live() || s.destroyed) { s.destroy(); return; }
        if (this.#direct === t && ++this.#fails >= 2) { this.#direct = undefined; this.#schedProbe(); }
      }
    }
    this.onChange();
    if (this.#mux) { this.#mux.accept(inc); return; }
    this.#wait.set(inc, setTimeout(() => s.destroy(), 5_000).unref()); this.#openWs();
  }

  refreshTunnel() {
    if ((!this.#ws && !this.#retryT) || (this.#ws && isDeepStrictEqual(this.#target, this.opts.getWsRelayTarget()))) return;
    this.#dropWs(); clearTimeout(this.#retryT); this.#retryT = undefined;
    if (!this.#direct || this.#wait.size) this.#openWs();
  }
  #openWs() {
    if (!this.#live() || this.#ws || this.#retryT) return;
    let ws: WebSocket;
    try {
      const target = this.opts.getWsRelayTarget();
      if (!target) throw new Error("No relay control route");
      ws = openRelayTunnel(target); this.#target = { ...target };
    } catch { this.#retry(); return; }
    this.#ws = ws;
    ws.once("open", () => {
      if (this.#ws !== ws || !this.#live() || ws.protocol !== KULO_RELAY_SUBPROTOCOL) return ws.terminate();
      this.#delay = 1_000; this.#wsFail = false; this.#mux = new RelayMux(ws);
      for (const [inc, t] of this.#wait) { clearTimeout(t); if (!inc.clientSocket.destroyed) this.#mux.accept(inc); }
      this.#wait.clear(); this.onChange();
    }).on("error", () => ws.terminate()).once("close", () => { if (this.#ws === ws) { this.#dropWs(); this.#retry(); } });
  }
  #retry() {
    if (!this.#live()) return;
    this.#wsFail = true; this.onChange();
    if (this.#direct && !this.#wait.size) return;
    this.#retryT = setTimeout(() => { this.#retryT = undefined; if (!this.#direct || this.#wait.size) this.#openWs(); }, this.#delay).unref();
    this.#delay = Math.min(30_000, this.#delay * 2);
  }
  #dropWs() { const ws = this.#ws; this.#ws = this.#target = undefined; this.#mux?.close(); this.#mux = undefined; ws?.terminate(); }
  stopNew() {
    this.#ac.abort(); clearTimeout(this.#probeT); clearTimeout(this.#retryT);
    for (const [inc, t] of this.#wait) { clearTimeout(t); inc.clientSocket.destroy(); }
    this.#wait.clear();
  }
  close() { this.stopNew(); this.#dropWs(); for (const s of this.#socks) s.destroy(); this.#socks.clear(); this.#forwards.clear(); }
}

export class RelayServer {
  readonly #ing: PublicIngressManager;
  #latest?: RelayDir; #active?: Binding; #pending?: Binding;
  #edgeCfg?: RelayDir; #edgeLeaseT?: NodeJS.Timeout;
  readonly #draining = new Map<RelayBackhaul, NodeJS.Timeout>();
  #closed = false; #bindErr?: Pick<EnvRelayStatusReport, "errorCode" | "error">; #lastJson?: string;

  constructor(private readonly opts: RelayServerOptions) { this.#ing = opts.publicIngress; }
  refreshControlTarget(): void { this.#active?.bh.refreshTunnel(); }

  async applyConfig(dir: RelayDir | null): Promise<void> {
    if (this.#closed) return;
    const last = this.#latest;
    if (dir) {
      const { configRevision: rev, leaseExpiresAt: exp } = dir;
      if (!Number.isSafeInteger(rev) || rev < 0) return;
      if (last && (rev < last.configRevision || (rev === last.configRevision && dir.enabled && (!last.enabled || exp < last.leaseExpiresAt)))) return;
      this.#latest = dir;
    } else if (last) this.#latest = { ...last, enabled: false };
    this.#bindErr = undefined;
    if (dir?.enabled !== true || !Number.isSafeInteger(dir.leaseExpiresAt) || dir.leaseExpiresAt <= Date.now()) return this.#stop(false);
    const ok = validDir(dir);
    if (!ok) {
      this.#clearPending();
      await this.#disableVoiceEdge();
      this.#bindErr = { errorCode: "relay_error", error: "Invalid relay config" };
      this.#report(true);
      return;
    }
    const relayOn = wantsRelay(dir), edgeOn = wantsVoiceEdge(dir);
    if (edgeOn && this.opts.voiceEdge) {
      try {
        await this.opts.voiceEdge.enable(dir.listenPort, { maxConnections: dir.maxConnections, maxPerIpConnections: dir.maxPerIpConnections });
        this.#edgeCfg = dir;
        this.#renewEdge(dir);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        this.#bindErr = code === "EADDRINUSE" || code === "public_port_in_use"
          ? { errorCode: "public_port_in_use", error: "Public port in use" } : { errorCode: "relay_error", error: "Voice edge listener failed" };
        this.#report(true);
        return;
      }
    } else {
      await this.#disableVoiceEdge();
    }
    if (!relayOn) {
      await this.#stopRelayOnly();
      this.#report(true);
      return;
    }
    const pend = this.#pending;
    if (pend && sameCfg(pend.cfg, dir)) { this.#renew(pend, dir); return pend.ready; }
    this.#clearPending();
    const act = this.#active, reuse = act && this.#auth(act.bh) && sameBh(act.cfg, dir) ? act : undefined;
    if (reuse && sameCfg(reuse.cfg, dir)) { this.#renew(reuse, dir); reuse.bh.refreshTunnel(); this.#report(true); return reuse.ready; }
    const bh = reuse?.bh ?? new RelayBackhaul(dir, this.opts, this.#auth, () => this.#report());
    const next: Binding = { cfg: dir, bh, handle: (inc) => bh.accept(inc), ready: Promise.resolve() };
    this.#pending = next; this.#renew(next, dir);
    return (next.ready = this.#bind(next));
  }

  #renewEdge(cfg: RelayDir) {
    clearTimeout(this.#edgeLeaseT);
    this.#edgeLeaseT = setTimeout(() => {
      if (this.#edgeCfg === cfg && Date.now() >= cfg.leaseExpiresAt) {
        void this.#disableVoiceEdge().then(() => this.#report(true));
      } else if (this.#edgeCfg === cfg) {
        this.#renewEdge(cfg);
      }
    }, Math.min(0x7fff_ffff, Math.max(0, cfg.leaseExpiresAt - Date.now()))).unref();
  }

  async #disableVoiceEdge() {
    clearTimeout(this.#edgeLeaseT);
    this.#edgeLeaseT = undefined;
    this.#edgeCfg = undefined;
    if (this.opts.voiceEdge?.enabled) await this.opts.voiceEdge.disable();
  }

  async #stopRelayOnly() {
    const list = [this.#pending, this.#active];
    this.#pending = this.#active = undefined;
    for (const b of this.#draining.keys()) this.#endDrain(b);
    const stops: Array<Promise<void>> = [];
    for (const b of list) {
      if (!b) continue;
      this.#release(b);
      stops.push(this.#ing.stop(b.handle));
    }
    await Promise.all(stops);
  }

  readonly #auth = (b: RelayBackhaul) => this.#active?.bh === b && this.#active.cfg.leaseExpiresAt > Date.now() && this.#ing.ownsRelayHandler(this.#active.handle);
  #clearPending() {
    const p = this.#pending;
    if (!p) return;
    this.#pending = undefined; this.#release(p); this.#ing.clearTarget(p.handle);
  }
  #release(b: Binding, drain = false) {
    clearTimeout(b.leaseT);
    if (b.bh === this.#active?.bh || b.bh === this.#pending?.bh) return;
    b.bh.stopNew();
    if (drain && b.bh.activeConnections) this.#draining.set(b.bh, setTimeout(() => { this.#endDrain(b.bh); this.#report(); }, 15_000).unref());
    else this.#endDrain(b.bh);
  }
  #endDrain(b: RelayBackhaul) { clearTimeout(this.#draining.get(b)); this.#draining.delete(b); b.close(); }

  async #bind(next: Binding) {
    const { listenPort, maxConnections, maxPerIpConnections } = next.cfg;
    try { await this.#ing.setRelayHandler(next.handle, { listenPort, maxConnections, maxPerIpConnections }); }
    catch (e) {
      if (this.#pending !== next) return;
      this.#pending = undefined; this.#release(next);
      const code = (e as NodeJS.ErrnoException)?.code;
      this.#bindErr = code === "EADDRINUSE" || code === "public_port_in_use"
        ? { errorCode: "public_port_in_use", error: "Public port in use" } : { errorCode: "relay_error", error: "Relay listener failed" };
      this.#report(true); return;
    }
    if (this.#pending !== next) return;
    if (next.cfg.leaseExpiresAt <= Date.now()) { await this.#expire(next); return; }
    this.#pending = undefined;
    const prev = this.#active; this.#active = next;
    if (prev) { this.#release(prev); if (prev.bh !== next.bh) this.#ing.clearTarget(prev.handle); }
    this.#report(true);
    if (prev?.bh === next.bh) next.bh.refreshTunnel(); else await next.bh.probe();
  }
  #renew(b: Binding, cfg: RelayDir) {
    b.cfg = cfg; clearTimeout(b.leaseT);
    b.leaseT = setTimeout(() => { if (Date.now() >= b.cfg.leaseExpiresAt) void this.#expire(b); else this.#renew(b, b.cfg); }, Math.min(0x7fff_ffff, Math.max(0, cfg.leaseExpiresAt - Date.now()))).unref();
  }
  async #expire(b: Binding) {
    if (this.#active !== b && this.#pending !== b) return;
    if (this.#active === b) this.#active = undefined;
    if (this.#pending === b) this.#pending = undefined;
    this.#bindErr = undefined; this.#release(b, true);
    const stopped = this.#ing.stopAccepting(b.handle);
    this.#report(); await stopped;
  }

  handOffToHub(): Promise<void> {
    this.#closed = true;
    if (this.#pending && !this.#ing.ownsRelayHandler(this.#pending.handle)) this.#clearPending();
    const b = this.#pending ?? this.#active;
    if (!b) return this.#stop(true);
    this.#ing.retainRelayForPromotion(b.handle, () => { if (this.#active === b || this.#pending === b) void this.#stop(true); });
    return Promise.resolve();
  }
  /** Release the port for another process while draining any clients that
   * arrived between the last idle report and the retirement frame. */
  async retireForStandby(): Promise<void> {
    this.#closed = true;
    this.#clearPending();
    const b = this.#active;
    if (!b) return this.#stop(false);
    this.#active = undefined;
    this.#release(b, true);
    await this.#ing.stopAccepting(b.handle, true);
    for (const bh of this.#draining.keys()) this.#endDrain(bh);
  }
  close({ keepListening = false }: { keepListening?: boolean } = {}): Promise<void> { this.#closed = true; return this.#stop(keepListening); }

  async #stop(keep: boolean) {
    await this.#disableVoiceEdge();
    const list = [this.#pending, this.#active];
    this.#pending = this.#active = this.#bindErr = undefined;
    for (const b of this.#draining.keys()) this.#endDrain(b);
    const stops: Array<Promise<void>> = [];
    for (const b of list) {
      if (!b) continue;
      this.#release(b);
      if (keep) this.#ing.clearTarget(b.handle); else stops.push(this.#ing.stop(b.handle));
    }
    this.#report(true); await Promise.all(stops);
  }
  #report(force = false) {
    let draining = 0;
    for (const b of this.#draining.keys()) if (!b.activeConnections) this.#endDrain(b); else draining += b.activeConnections;
    const act = this.#active && this.#ing.ownsRelayHandler(this.#active.handle) ? this.#active : undefined;
    const edgeOn = Boolean(this.opts.voiceEdge?.enabled && this.#edgeCfg && this.#edgeCfg.leaseExpiresAt > Date.now() && this.#ing.isListening());
    if (!this.#bindErr && !act && !edgeOn && this.#pending) return;
    const listening = Boolean(act || edgeOn);
    const fw = listening ? this.#ing.firewallStatus : undefined;
    const edgeSpki = edgeOn ? this.opts.voiceEdge?.spkiSHA256 : undefined;
    const rep: EnvRelayStatusReport = {
      configRevision: (!this.#bindErr && (act?.cfg ?? (edgeOn ? this.#edgeCfg : undefined)) ? (act?.cfg ?? this.#edgeCfg)! : this.#latest)?.configRevision ?? 0,
      activeConnections: (act?.bh.activeConnections ?? 0) + draining + (edgeOn ? (this.opts.voiceEdge?.activeSessionCount ?? 0) : 0),
      state: listening ? "listening" : "stopped",
      ...(listening && { listenPort: this.#ing.listenPort }),
      ...(act?.bh.mode && { backhaulMode: act.bh.mode }),
      ...(fw && { firewall: fw }),
      ...(edgeOn && edgeSpki ? { voiceEdgeReady: true, voiceEdgeSpkiSHA256: edgeSpki } : {}),
    };
    if (this.#bindErr) Object.assign(rep, { state: "error", ...this.#bindErr });
    else if (act?.bh.unavailable) Object.assign(rep, { state: "error", errorCode: "backhaul_unavailable", error: "Relay backhaul unavailable" });
    const directForwards = act?.bh.directForwards;
    if (rep.state === "listening" && directForwards) rep.directForwards = directForwards;
    const raw = JSON.stringify(rep);
    if (!force && this.#lastJson === raw) return;
    this.#lastJson = raw; this.opts.onStatusChange(rep);
  }
}
