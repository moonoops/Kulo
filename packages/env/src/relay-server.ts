import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  KULO_RELAY_SUBPROTOCOL, isValidSpkiSha256,
  type EnvRelayStatusReport, type HubRelayConfigDirective, type RelayDirectTarget,
} from "@kulo/protocol";
import type WebSocket from "ws";
import { hasSystemTailscaleInterface } from "./device-network.js";
import { verifyPinnedTarget } from "./pinned-tls.js";
import { connectPublicIngress, type PublicIngressConnection, type PublicIngressHandler, type PublicIngressManager } from "./public-ingress.js";
import { openRelayTunnel, RelayMux, type WsRelayTarget } from "./relay-mux.js";
export type { WsRelayTarget } from "./relay-mux.js";

export interface RelayServerOptions {
  publicIngress: PublicIngressManager;
  getWsRelayTarget(): WsRelayTarget | null;
  onStatusChange(report: EnvRelayStatusReport): void;
}

const CONNECT_TIMEOUT = 5_000;
const DIRECT_RECHECK = 30_000;

function sameBackhaul(a: HubRelayConfigDirective, b: HubRelayConfigDirective): boolean {
  return a.hubId === b.hubId && a.expectedSpkiSHA256 === b.expectedSpkiSHA256 &&
    isDeepStrictEqual(a.directTargets, b.directTargets);
}

function sameSettings(a: HubRelayConfigDirective, b: HubRelayConfigDirective): boolean {
  return a.listenPort === b.listenPort && a.maxConnections === b.maxConnections &&
    a.maxPerIpConnections === b.maxPerIpConnections && sameBackhaul(a, b);
}

interface RelayBinding {
  config: HubRelayConfigDirective;
  backhaul: RelayBackhaul;
  handle: PublicIngressHandler;
  ready: Promise<void>;
  leaseTimer?: NodeJS.Timeout;
}

class RelayBackhaul {
  readonly #abort = new AbortController();
  readonly #sockets = new Set<Socket>();
  readonly #waiting = new Map<PublicIngressConnection, NodeJS.Timeout>();
  #direct?: RelayDirectTarget;
  #dialFailures = 0;
  #probeTimer?: NodeJS.Timeout;
  #ws?: WebSocket;
  #target?: WsRelayTarget;
  #mux?: RelayMux;
  #retryTimer?: NodeJS.Timeout;
  #retryDelay = 1_000;
  #wsFailed = false;

  constructor(private readonly config: HubRelayConfigDirective, private readonly options: RelayServerOptions,
    private readonly authorized: (backhaul: RelayBackhaul) => boolean, private readonly changed: () => void) {}

  get activeConnections(): number { return this.#sockets.size; }
  get mode(): EnvRelayStatusReport["backhaulMode"] {
    if (this.#direct) return "direct-tcp";
    if (this.#mux) return "ws-relay";
  }
  get unavailable(): boolean { return !this.mode && this.#wsFailed; }

  #live(): boolean { return !this.#abort.signal.aborted && this.authorized(this); }

  async probe(): Promise<void> {
    let tailscale: boolean | undefined;
    for (const target of this.config.directTargets) {
      if (!this.#live()) return;
      if (target.transport === "tailscale" && !(tailscale ??= hasSystemTailscaleInterface())) continue;
      try {
        await verifyPinnedTarget(target, this.config.expectedSpkiSHA256, this.#abort.signal);
      } catch {
        continue;
      }
      if (!this.#live()) return;
      this.#direct = target;
      this.#dialFailures = 0;
      this.changed();
      return;
    }
    if (!this.#live()) return;
    this.#ensureTunnel();
    this.#scheduleProbe();
  }

  #scheduleProbe(): void {
    if (this.#probeTimer || !this.config.directTargets.length) return;
    this.#probeTimer = setTimeout(() => {
      this.#probeTimer = undefined;
      void this.probe();
    }, DIRECT_RECHECK).unref();
  }

  async accept(incoming: PublicIngressConnection): Promise<void> {
    const { clientSocket } = incoming;
    if (!this.#live() || clientSocket.destroyed) { clientSocket.destroy(); return; }
    this.#sockets.add(clientSocket);
    clientSocket.once("close", () => {
      clearTimeout(this.#waiting.get(incoming));
      this.#waiting.delete(incoming);
      if (this.#sockets.delete(clientSocket)) this.changed();
    });
    this.changed();
    const target = this.#direct;
    if (target) {
      try {
        await connectPublicIngress(incoming, target);
        if (this.#direct === target) this.#dialFailures = 0;
        return;
      } catch {
        if (!this.#live() || clientSocket.destroyed) { clientSocket.destroy(); return; }
        if (this.#direct === target && ++this.#dialFailures >= 2) {
          this.#direct = undefined;
          this.#scheduleProbe();
          this.changed();
        }
      }
    }
    if (this.#mux) { this.#mux.accept(incoming); return; }
    // A failed TCP dial has emitted no client bytes. Keep the ClientHello paused until the tunnel opens.
    this.#waiting.set(incoming, setTimeout(() => clientSocket.destroy(), CONNECT_TIMEOUT).unref());
    this.#ensureTunnel();
  }

  refreshTunnel(): void {
    if (!this.#ws && !this.#retryTimer) return;
    if (this.#ws && isDeepStrictEqual(this.#target, this.options.getWsRelayTarget())) return;
    this.#dropTunnel();
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    if (!this.#direct || this.#waiting.size) this.#ensureTunnel();
  }

  #ensureTunnel(): void {
    if (!this.#live() || this.#ws || this.#retryTimer) return;
    let ws: WebSocket;
    try {
      const target = this.options.getWsRelayTarget();
      if (!target) throw new Error("Relay control route unavailable");
      ws = openRelayTunnel(target);
      this.#target = { ...target };
    } catch {
      this.#retry();
      return;
    }
    this.#ws = ws;
    ws.once("open", () => {
      if (this.#ws !== ws || !this.#live() || ws.protocol !== KULO_RELAY_SUBPROTOCOL) return ws.terminate();
      this.#retryDelay = 1_000;
      this.#wsFailed = false;
      this.#mux = new RelayMux(ws);
      for (const [incoming, timer] of this.#waiting) {
        clearTimeout(timer);
        if (!incoming.clientSocket.destroyed) this.#mux.accept(incoming);
      }
      this.#waiting.clear();
      this.changed();
    });
    ws.on("error", () => ws.terminate());
    ws.once("close", () => {
      if (this.#ws !== ws) return;
      this.#dropTunnel();
      this.#retry();
    });
  }

  #retry(): void {
    if (!this.#live()) return;
    this.#wsFailed = true;
    this.changed();
    if (this.#direct && !this.#waiting.size) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (!this.#direct || this.#waiting.size) this.#ensureTunnel();
    }, this.#retryDelay).unref();
    this.#retryDelay = Math.min(30_000, this.#retryDelay * 2);
  }

  #dropTunnel(): void {
    const ws = this.#ws;
    this.#ws = undefined;
    this.#target = undefined;
    this.#mux?.close();
    this.#mux = undefined;
    ws?.terminate();
  }

  stopNewStreams(): void {
    this.#abort.abort();
    clearTimeout(this.#probeTimer);
    clearTimeout(this.#retryTimer);
    for (const [incoming, timer] of this.#waiting) {
      clearTimeout(timer);
      incoming.clientSocket.destroy();
    }
    this.#waiting.clear();
  }

  close(): void {
    this.stopNewStreams();
    this.#dropTunnel();
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }
}

export class RelayServer {
  readonly #options: RelayServerOptions;
  #latest?: HubRelayConfigDirective;
  #active?: RelayBinding;
  #pending?: RelayBinding;
  readonly #draining = new Map<RelayBackhaul, NodeJS.Timeout>();
  #closed = false;
  #bindError?: Pick<EnvRelayStatusReport, "errorCode" | "error">;
  #lastReport?: string;

  constructor(options: RelayServerOptions) { this.#options = options; }

  refreshControlTarget(): void { this.#active?.backhaul.refreshTunnel(); }

  async applyConfig(directive: HubRelayConfigDirective | null): Promise<void> {
    if (this.#closed) return;
    const last = this.#latest;
    if (directive) {
      if (!Number.isSafeInteger(directive.configRevision) || directive.configRevision < 0) return;
      if (last && (directive.configRevision < last.configRevision ||
        (directive.configRevision === last.configRevision && directive.enabled &&
          (!last.enabled || directive.leaseExpiresAt < last.leaseExpiresAt)))) return;
      this.#latest = directive;
    } else if (last) {
      this.#latest = { ...last, enabled: false };
    }
    this.#bindError = undefined;
    if (directive?.enabled !== true || !Number.isSafeInteger(directive.leaseExpiresAt) ||
      directive.leaseExpiresAt <= Date.now()) return this.#stop(false);
    const valid = typeof directive.hubId === "string" && directive.hubId.length > 0 &&
      isValidSpkiSha256(directive.expectedSpkiSHA256) && directive.wsRelayPath === "/ws/relay" &&
      [directive.maxConnections, directive.maxPerIpConnections].every(n => Number.isSafeInteger(n) && n > 0) &&
      Number.isInteger(directive.listenPort) && directive.listenPort >= 0 && directive.listenPort <= 65535 &&
      Array.isArray(directive.directTargets) && directive.directTargets.every(t => t &&
        (t.transport === "lan" || t.transport === "tailscale") && typeof t.host === "string" && t.host.length > 0 &&
        Number.isInteger(t.port) && t.port > 0 && t.port <= 65535);
    const pending = this.#pending;
    if (pending && valid && sameSettings(pending.config, directive)) {
      this.#renew(pending, directive);
      return pending.ready;
    }
    if (pending) {
      this.#pending = undefined;
      this.#release(pending);
      this.#options.publicIngress.clearTarget(pending.handle);
    }
    if (!valid) {
      this.#bindError = { errorCode: "relay_error", error: "Invalid relay configuration" };
      this.#report(true);
      return;
    }
    const active = this.#active;
    const reusable = active && this.#authorized(active.backhaul) && sameBackhaul(active.config, directive) ? active : undefined;
    if (reusable && sameSettings(reusable.config, directive)) {
      this.#renew(reusable, directive);
      reusable.backhaul.refreshTunnel();
      this.#report(true);
      return reusable.ready;
    }
    const backhaul = reusable?.backhaul ?? new RelayBackhaul(directive, this.#options, this.#authorized, () => this.#report());
    // A distinct handler lets a failed or cancelled prebind leave the old binding and its lease intact.
    const next = { config: directive, backhaul, handle: incoming => backhaul.accept(incoming), ready: Promise.resolve() } satisfies RelayBinding;
    this.#pending = next;
    this.#renew(next, directive);
    next.ready = this.#bind(next);
    return next.ready;
  }

  readonly #authorized = (backhaul: RelayBackhaul): boolean => {
    const active = this.#active;
    return active?.backhaul === backhaul && active.config.leaseExpiresAt > Date.now() &&
      this.#options.publicIngress.ownsRelayHandler(active.handle);
  };

  #release(binding: RelayBinding, drain = false): void {
    clearTimeout(binding.leaseTimer);
    const backhaul = binding.backhaul;
    if (backhaul === this.#active?.backhaul || backhaul === this.#pending?.backhaul) return;
    backhaul.stopNewStreams();
    if (drain && backhaul.activeConnections) {
      this.#draining.set(backhaul, setTimeout(() => {
        this.#finishDrain(backhaul);
        this.#report();
      }, 15_000).unref());
    } else this.#finishDrain(backhaul);
  }

  #finishDrain(backhaul: RelayBackhaul): void {
    clearTimeout(this.#draining.get(backhaul));
    this.#draining.delete(backhaul);
    backhaul.close();
  }

  async #bind(next: RelayBinding): Promise<void> {
    const { listenPort, maxConnections, maxPerIpConnections } = next.config;
    try {
      await this.#options.publicIngress.setRelayHandler(next.handle, { listenPort, maxConnections, maxPerIpConnections });
    } catch (error) {
      if (this.#pending !== next) return;
      this.#pending = undefined;
      this.#release(next);
      const code = (error as NodeJS.ErrnoException)?.code;
      this.#bindError = code === "EADDRINUSE" || code === "public_port_in_use"
        ? { errorCode: "public_port_in_use", error: "Public port is in use" }
        : { errorCode: "relay_error", error: "Unable to install public relay listener" };
      this.#report(true);
      return;
    }
    if (this.#pending !== next) return;
    if (next.config.leaseExpiresAt <= Date.now()) { await this.#expire(next); return; }
    this.#pending = undefined;
    const previous = this.#active;
    this.#active = next;
    if (previous) {
      this.#release(previous);
      if (previous.backhaul !== next.backhaul) this.#options.publicIngress.clearTarget(previous.handle);
    }
    this.#report(true);
    if (previous?.backhaul === next.backhaul) next.backhaul.refreshTunnel();
    else await next.backhaul.probe();
  }

  #renew(binding: RelayBinding, config: HubRelayConfigDirective): void {
    binding.config = config;
    clearTimeout(binding.leaseTimer);
    const delay = Math.min(0x7fff_ffff, Math.max(0, config.leaseExpiresAt - Date.now()));
    binding.leaseTimer = setTimeout(() => {
      if (Date.now() >= binding.config.leaseExpiresAt) void this.#expire(binding);
      else this.#renew(binding, binding.config);
    }, delay).unref();
  }

  async #expire(binding: RelayBinding): Promise<void> {
    if (this.#active !== binding && this.#pending !== binding) return;
    if (this.#active === binding) this.#active = undefined;
    if (this.#pending === binding) this.#pending = undefined;
    this.#bindError = undefined;
    this.#release(binding, true);
    const stopped = this.#options.publicIngress.stopAccepting(binding.handle);
    this.#report();
    await stopped;
  }

  /** Leave the authorized backhaul serving P until its lease expires or the new Hub verifies its connector. */
  handOffToHub(): Promise<void> {
    this.#closed = true;
    const ingress = this.#options.publicIngress;
    const pending = this.#pending;
    if (pending && !ingress.ownsRelayHandler(pending.handle)) {
      this.#pending = undefined;
      this.#release(pending);
      ingress.clearTarget(pending.handle);
    }
    const binding = this.#pending ?? this.#active;
    if (!binding) return this.#stop(true);
    ingress.retainRelayForPromotion(binding.handle, () => {
      // An expired lease has already started its bounded drain.
      if (this.#active === binding || this.#pending === binding) void this.#stop(true);
    });
    return Promise.resolve();
  }

  close({ keepListening = false }: { keepListening?: boolean } = {}): Promise<void> {
    this.#closed = true;
    return this.#stop(keepListening);
  }

  async #stop(keepListening: boolean): Promise<void> {
    const bindings = [this.#pending, this.#active];
    this.#pending = this.#active = undefined;
    this.#bindError = undefined;
    for (const backhaul of this.#draining.keys()) this.#finishDrain(backhaul);
    const stops = [];
    for (const binding of bindings) {
      if (!binding) continue;
      this.#release(binding);
      if (keepListening) this.#options.publicIngress.clearTarget(binding.handle);
      else stops.push(this.#options.publicIngress.stop(binding.handle));
    }
    this.#report(true);
    await Promise.all(stops);
  }

  #report(force = false): void {
    let draining = 0;
    for (const backhaul of this.#draining.keys()) {
      if (!backhaul.activeConnections) this.#finishDrain(backhaul);
      else draining += backhaul.activeConnections;
    }
    const binding = this.#active;
    const active = binding && this.#options.publicIngress.ownsRelayHandler(binding.handle) ? binding : undefined;
    if (!this.#bindError && !active && this.#pending) return;
    const firewall = active ? this.#options.publicIngress.firewallStatus : undefined;
    const report: EnvRelayStatusReport = {
      configRevision: (!this.#bindError && active ? active.config : this.#latest)?.configRevision ?? 0,
      activeConnections: (active?.backhaul.activeConnections ?? 0) + draining,
      state: active ? "listening" : "stopped",
      ...(active && { listenPort: this.#options.publicIngress.listenPort }),
      ...(active?.backhaul.mode && { backhaulMode: active.backhaul.mode }),
      ...(firewall && { firewall }),
    };
    if (this.#bindError) Object.assign(report, { state: "error", ...this.#bindError });
    else if (active?.backhaul.unavailable) Object.assign(report, {
      state: "error", errorCode: "backhaul_unavailable", error: "Relay backhaul is unavailable",
    });
    const encoded = JSON.stringify(report);
    if (!force && this.#lastReport === encoded) return;
    this.#lastReport = encoded;
    this.#options.onStatusChange(report);
  }
}
