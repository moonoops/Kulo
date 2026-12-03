import net, { type Server, type Socket } from "node:net";
import type { PublicFirewallStatus } from "@kulo/protocol";
import { verifyPinnedTarget } from "./pinned-tls.js";
import { PublicFirewallManager, type PublicFirewallController } from "./public-firewall.js";

const SNIFF_TIMEOUT_MS = 5_000;
const SNIFF_LIMIT = 16 * 1024;
const MAX_IP_BUCKETS = 4096;
const DRAIN_TIMEOUT_MS = 15_000;

export interface PublicIngressConnection {
  clientSocket: Socket;
  initialBuffer: Buffer;
  remoteKey: string;
  release: () => void;
}

export type PublicIngressHandler = (connection: PublicIngressConnection) => void | Promise<void>;
export interface PublicIngressListenOptions { maxConnections?: number; maxPerIpConnections?: number }
export interface LocalHubTarget {
  port: number;
  expectedSpkiSHA256: string;
  listenPort?: number;
  skipVerify?: boolean;
}

type Route = { mode: "local-hub" | "relay"; handler: PublicIngressHandler; onRetire?: () => void };
interface Change { route?: Route; controller: AbortController }
interface Admission { route?: Route; drain?: NodeJS.Timeout }
type Target = { host: string; port: number };

function remoteIpKey(raw = "unknown"): string {
  if (!raw.includes(":")) return raw;
  const ip = new URL("http://[" + raw.split("%")[0] + "]").hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/u.exec(ip);
  if (mapped) {
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  const [before = "", after] = ip.split("::");
  const words = before ? before.split(":") : [];
  if (after !== undefined) {
    const tail = after ? after.split(":") : [];
    words.push(...Array<string>(8 - words.length - tail.length).fill("0"), ...tail);
  }
  return words.slice(0, 4).join(":") + "::/64";
}

function manageSocket(socket: Socket): void {
  let halfClose: NodeJS.Timeout | undefined;
  const destroy = () => { socket.destroy(); };
  socket.setKeepAlive(true, 30_000);
  socket.setTimeout(180_000, destroy);
  socket.once("end", () => { halfClose = setTimeout(destroy, DRAIN_TIMEOUT_MS).unref(); });
  socket.once("close", () => clearTimeout(halfClose));
  socket.on("error", destroy);
}

function sniff(connection: Omit<PublicIngressConnection, "initialBuffer">, handler: PublicIngressHandler): void {
  const { clientSocket } = connection;
  const destroy = () => { clientSocket.destroy(); };
  const timer = setTimeout(destroy, SNIFF_TIMEOUT_MS).unref();
  const cleanup = () => {
    clearTimeout(timer);
    clientSocket.off("readable", onReadable).off("end", destroy).off("close", cleanup);
  };
  const onReadable = async () => {
    // read(n) leaves a fragmented prefix queued until complete, and any coalesced tail on the socket.
    const size = Math.max(6, Math.min(SNIFF_LIMIT, clientSocket.readableLength));
    const initialBuffer: Buffer | null = clientSocket.read(size);
    if (!initialBuffer) return;
    cleanup();
    if (initialBuffer.length < 6 || initialBuffer[0] !== 0x16 || initialBuffer[1] !== 3 ||
        initialBuffer[2]! < 1 || initialBuffer[2]! > 3 || initialBuffer[5] !== 1) return destroy();
    const recordLength = initialBuffer.readUInt16BE(3);
    if (recordLength < 1 || recordLength > SNIFF_LIMIT) return destroy();
    clientSocket.pause();
    try { await handler({ ...connection, initialBuffer }); }
    catch { destroy(); }
  };
  clientSocket.on("readable", onReadable).once("end", destroy).once("close", cleanup);
}

/** Only a failed dial can be retried with the same ClientHello. */
export async function connectPublicIngress(
  { clientSocket, initialBuffer }: PublicIngressConnection, target: Target,
): Promise<void> {
  if (clientSocket.destroyed) throw new Error("Ingress client closed");
  const host = target.host.replace(/^\[|\]$/gu, "");
  const upstream = net.connect({ host, port: target.port, allowHalfOpen: true });
  await new Promise<void>((resolve, reject) => {
    let state: "dialing" | "connected" | "closed" = "dialing";
    const fail = (error: Error) => {
      if (state === "connected") clientSocket.destroy();
      if (state === "dialing") reject(error);
      state = "closed";
      upstream.destroy();
    };
    const dialTimer = setTimeout(() => fail(new Error("Ingress upstream connection timed out")), 5_000).unref();
    const onClientClose = (hadError: boolean) => {
      if (hadError || state === "dialing" || !clientSocket.readableEnded || !clientSocket.writableFinished) {
        fail(new Error("Ingress client closed"));
      }
    };
    clientSocket.once("error", fail).once("close", onClientClose);
    upstream.once("error", fail).once("close", (hadError: boolean) => {
      clearTimeout(dialTimer);
      clientSocket.off("error", fail).off("close", onClientClose);
      if (state === "dialing") reject(new Error("Ingress upstream closed before connecting"));
      if (state === "connected" && (hadError || !upstream.readableEnded || !upstream.writableFinished)) clientSocket.destroy();
      state = "closed";
    });
    upstream.once("connect", () => {
      clearTimeout(dialTimer);
      if (state !== "dialing") return;
      if (clientSocket.destroyed || upstream.destroyed) return fail(new Error("Ingress connection closed"));
      state = "connected";
      manageSocket(upstream);
      const resume = () => { if (!clientSocket.destroyed && !upstream.destroyed) clientSocket.pipe(upstream); };
      if (upstream.write(initialBuffer)) resume();
      else upstream.once("drain", resume);
      upstream.pipe(clientSocket);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

export interface PublicIngressManagerOptions {
  stateDir?: string;
  firewall?: PublicFirewallController | false;
  onLog?: (message: string) => void;
}

export class PublicIngressManager {
  #server?: Server;
  #requestedPort?: number;
  #route?: Route;
  #listenerOwner?: PublicIngressHandler;
  #clients = new Map<Socket, Admission>();
  #perIp = new Map<string, number>();
  #maxConnections = 64;
  #maxPerIpConnections = 16;
  #changes = new Set<Change>();
  #queue = Promise.resolve();
  readonly #firewall?: PublicFirewallController;
  readonly #onLog?: (message: string) => void;
  #firewallStatus?: PublicFirewallStatus;
  #firewallSyncedPort: number | null | undefined = undefined;

  constructor(options: PublicIngressManagerOptions = {}) {
    this.#onLog = options.onLog;
    if (options.firewall === false) {
      this.#firewall = undefined;
    } else if (options.firewall) {
      this.#firewall = options.firewall;
    } else if (!process.env.VITEST) {
      this.#firewall = new PublicFirewallManager({ stateDir: options.stateDir, onLog: options.onLog });
    }
  }

  get mode(): "stopped" | "local-hub" | "relay" { return this.#route?.mode ?? "stopped"; }
  get listenPort(): number | undefined {
    const address = this.#server?.address();
    return address && typeof address !== "string" ? address.port : undefined;
  }
  get firewallStatus(): PublicFirewallStatus | undefined {
    return this.#firewallStatus ? { ...this.#firewallStatus } : undefined;
  }
  isListening(): boolean { return this.#server?.listening === true; }
  ownsRelayHandler(handler: PublicIngressHandler): boolean {
    return this.#route?.mode === "relay" && this.#route.handler === handler;
  }

  retainRelayForPromotion(handler: PublicIngressHandler, onRetire: () => void): void {
    const route = this.#route;
    if (route?.mode !== "relay" || route.handler !== handler) return onRetire();
    route.onRetire = onRetire;
    // The host now owns the bound port. The old lease can withdraw its route but cannot unbind it.
    this.#listenerOwner = undefined;
  }

  ensureListening(port: number, opts: PublicIngressListenOptions = {}): Promise<void> {
    return this.#configure(port, opts);
  }

  setLocalHubTarget(target: LocalHubTarget): Promise<void> {
    const local = { host: "127.0.0.1", port: target.port };
    const route: Route = { mode: "local-hub", handler: incoming => connectPublicIngress(incoming, local) };
    return this.#configure(target.listenPort, {}, route, target.skipVerify ? undefined :
      signal => verifyPinnedTarget(local, target.expectedSpkiSHA256, signal));
  }

  setRelayHandler(
    handler: PublicIngressHandler, opts: PublicIngressListenOptions & { listenPort?: number } = {},
  ): Promise<void> {
    return this.#configure(opts.listenPort, opts, { mode: "relay", handler });
  }

  clearTarget(owner?: PublicIngressHandler): void {
    this.#detach(owner, false);
  }

  clearLocalHubTarget(): void {
    this.#detach("local-hub", false);
  }

  /** A role handoff may already have queued the next target for this listener. */
  releaseIdleListener(): Promise<void> {
    return this.#unbind("idle", true);
  }

  /** Withdraw an expired lease while its already-dispatched streams finish. */
  stopAccepting(owner: PublicIngressHandler): Promise<void> {
    this.#detach(owner, true);
    return this.#unbind(owner, false);
  }

  #detach(owner: PublicIngressHandler | "local-hub" | undefined, drain: boolean): void {
    const matches = (route?: Route): boolean =>
      !owner || (owner === "local-hub" ? route?.mode === "local-hub" : route?.handler === owner);
    for (const { route, controller } of this.#changes) {
      if (route && matches(route)) controller.abort();
    }
    const previous = this.#route;
    const clearingRoute = matches(previous);
    if (clearingRoute) {
      this.#route = undefined;
      previous?.onRetire?.();
    }
    for (const [socket, admission] of this.#clients) {
      if (!matches(admission.route) && !(clearingRoute && !admission.route)) continue;
      if (drain && admission.route) {
        admission.drain ??= setTimeout(() => socket.destroy(), DRAIN_TIMEOUT_MS).unref();
      } else socket.destroy();
    }
  }

  stop(owner?: PublicIngressHandler): Promise<void> {
    this.clearTarget(owner);
    if (!owner) for (const change of this.#changes) change.controller.abort();
    return this.#unbind(owner, true);
  }

  async #syncFirewall(targetPort: number | null): Promise<void> {
    if (!this.#firewall) return;
    if (this.#firewallStatus?.state === "unsupported") return;
    if (this.#firewallSyncedPort === targetPort && this.#firewallStatus && this.#firewallStatus.state !== "error") return;
    try {
      const status = await this.#firewall.sync(targetPort);
      this.#firewallStatus = status;
      this.#firewallSyncedPort = status.state === "error" ? undefined : targetPort;
      if (status.state === "error" || status.state === "manual_required") {
        this.#onLog?.(`[PublicFirewall] ${status.backend ?? "system"} (${status.state}): ${status.error ?? "unavailable"}`);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.#firewallStatus = { state: "error", ...(targetPort !== null ? { port: targetPort } : {}), error: detail };
      this.#firewallSyncedPort = undefined;
      this.#onLog?.(`[PublicFirewall] sync failed: ${detail}`);
    }
  }

  async #unbind(owner: PublicIngressHandler | "idle" | undefined, waitForDrain: boolean): Promise<void> {
    // A queued promotion owns the listener once its verification commits.
    let drained: Promise<void> | undefined;
    await this.#enqueue(async () => {
      if (owner === "idle") {
        if (this.#route || this.#changes.size) return;
      } else if (owner && this.#listenerOwner !== owner) return;
      const server = this.#server;
      this.#server = undefined;
      this.#requestedPort = undefined;
      this.#listenerOwner = undefined;
      if (server && waitForDrain) drained = closeServer(server);
      else server?.close();
      await this.#syncFirewall(null);
    });
    await drained;
  }

  #enqueue(action: () => void | Promise<void>): Promise<void> {
    const next = this.#queue.then(action);
    this.#queue = next.then(() => {}, () => {});
    return next;
  }

  #configure(
    port: number | undefined, opts: PublicIngressListenOptions,
    route?: Route, verify?: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (route) for (const change of this.#changes) if (change.route) change.controller.abort();
    const change = { route, controller: new AbortController() };
    const { signal } = change.controller;
    this.#changes.add(change);
    return this.#enqueue(async () => {
      let staged: Server | undefined;
      try {
        signal.throwIfAborted();
        for (const n of [opts.maxConnections, opts.maxPerIpConnections]) {
          if (n !== undefined && !(Number.isSafeInteger(n) && n > 0)) throw new RangeError("Invalid ingress limit");
        }
        if (port !== undefined && (!this.isListening() || (port !== this.listenPort && port !== this.#requestedPort))) {
          staged = await this.#bind(port);
        }
        signal.throwIfAborted();
        if (verify) await verify(signal);
        signal.throwIfAborted();
        const stagedAddr = staged?.address();
        const nextPort = stagedAddr && typeof stagedAddr !== "string" ? stagedAddr.port : this.listenPort;
        if (nextPort !== undefined) await this.#syncFirewall(nextPort);
        signal.throwIfAborted();
        let previousServer: Server | undefined;
        if (staged) {
          previousServer = this.#server;
          this.#server = staged;
          this.#requestedPort = port;
          staged = undefined;
        }
        if (opts.maxConnections !== undefined) this.#maxConnections = opts.maxConnections;
        if (opts.maxPerIpConnections !== undefined) this.#maxPerIpConnections = opts.maxPerIpConnections;
        if (route) {
          const previous = this.#route;
          this.#route = route;
          this.#listenerOwner = route.mode === "relay" ? route.handler : undefined;
          previous?.onRetire?.();
        }
        previousServer?.close();
      } finally {
        this.#changes.delete(change);
        if (staged) await closeServer(staged);
      }
    });
  }

  async #bind(port: number): Promise<Server> {
    const server = net.createServer({ allowHalfOpen: true }, socket => {
      if (this.#server === server) this.#accept(socket);
      else socket.destroy();
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject).listen({ host: "0.0.0.0", port }, () => {
          server.off("error", reject);
          server.on("error", error => console.error("[KuloEnv:public-ingress]", error.message));
          resolve();
        });
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw error;
      throw Object.assign(new Error("Public ingress port is already in use", { cause: error }), {
        code: "public_port_in_use",
      });
    }
    return server;
  }

  #accept(clientSocket: Socket): void {
    const remoteKey = remoteIpKey(clientSocket.remoteAddress);
    const inUse = this.#perIp.get(remoteKey) ?? 0;
    if (!this.#route || this.#clients.size >= this.#maxConnections || inUse >= this.#maxPerIpConnections ||
        (!inUse && this.#perIp.size >= MAX_IP_BUCKETS)) {
      clientSocket.destroy();
      return;
    }
    const admission: Admission = {};
    this.#clients.set(clientSocket, admission);
    this.#perIp.set(remoteKey, inUse + 1);
    // The relay can release its stream when it requests destruction. Hold its TCP slot until the close event.
    let closed = false;
    const release = () => {
      if (!closed || !this.#clients.delete(clientSocket)) return;
      clearTimeout(admission.drain);
      const remaining = this.#perIp.get(remoteKey)! - 1;
      if (remaining) this.#perIp.set(remoteKey, remaining);
      else this.#perIp.delete(remoteKey);
    };
    clientSocket.once("close", () => { closed = true; release(); });
    manageSocket(clientSocket);
    sniff({ clientSocket, remoteKey, release }, incoming => {
      const route = this.#route;
      if (!route || clientSocket.destroyed) { clientSocket.destroy(); return; }
      admission.route = route;
      return route.handler(incoming);
    });
  }
}
