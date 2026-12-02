import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerHttp2Session } from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import tls from "node:tls";

const loopback = "127.0.0.1";

type NetworkLayer = Duplex | ServerHttp2Session;

function track<T extends NetworkLayer>(layers: Set<T>, layer: T): T {
  layers.add(layer);
  layer.once("close", () => layers.delete(layer));
  return layer;
}

function destroyLayers(layers: ReadonlySet<NetworkLayer>): Promise<void[]> {
  return Promise.all(Array.from(layers, layer => new Promise<void>(resolve => {
    layer.once("close", () => resolve());
    // Teardown can flush a pending reset from a peer that has already closed.
    layer.on("error", () => {});
    layer.destroy();
  })));
}

export function createLocalTlsIdentity() {
  const directory = mkdtempSync(join(tmpdir(), "push-relay-tls-"));
  const key = join(directory, "test.key");
  const cert = join(directory, "test.crt");
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ], { stdio: "ignore" });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally { rmSync(directory, { force: true, recursive: true }); }
}

/** Use real TCP when permitted. Only the byte carrier changes on hosts that forbid listen(). */
export class NativeTestNetwork {
  #streamsOnly = false;
  #nextPort = 24_000;
  #servers = new Map<number, net.Server>();
  #sockets = new Set<Duplex>();
  #tlsSockets = new Set<tls.TLSSocket>();
  #sessions = new Set<ServerHttp2Session>();

  async listen(server: net.Server): Promise<number> {
    server.on("session", (session: ServerHttp2Session) => track(this.#sessions, session));
    if (server instanceof tls.Server) {
      // The server owns its accepted TCP socket even before secureConnection. A failed
      // handshake ends when the dialer closes, without destroying the socket under TLS.
      server.on("secureConnection", socket => track(this.#tlsSockets, socket));
    } else {
      server.on("connection", socket => track(this.#sockets, socket));
    }
    let port: number;
    if (!this.#streamsOnly) {
      try {
        const listening = once(server, "listening");
        server.listen(0, loopback);
        await listening;
        port = (server.address() as net.AddressInfo).port;
        this.#servers.set(port, server);
        return port;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EACCES") throw error;
        this.#streamsOnly = true;
      }
    }
    port = this.#nextPort++;
    this.#servers.set(port, server);
    server.emit("listening");
    return port;
  }

  readonly dial = (host: string, port: number): Duplex => {
    if (host !== loopback) throw new Error("Expected local test upstream");
    if (!this.#streamsOnly) return track(this.#sockets, net.connect({ host, port }));
    const [client, peer] = duplexPair();
    const server = this.#servers.get(port);
    track(this.#sockets, client);
    for (const side of [client, peer]) Object.assign(side, { remoteAddress: loopback, remoteFamily: "IPv4" });
    client.once("close", () => peer.destroy());
    peer.once("close", () => client.destroy());
    if (server) {
      queueMicrotask(() => {
        server.emit("connection", peer);
        client.emit("connect");
      });
    } else {
      queueMicrotask(() => client.destroy(Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" })));
    }
    return client;
  };

  async closePort(port: number): Promise<void> {
    const server = this.#servers.get(port);
    if (!server) return;
    this.#servers.delete(port);
    await new Promise<void>((resolve, reject) => server.close(error => {
      if (!error || (this.#streamsOnly && (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING")) resolve();
      else reject(error);
    }));
  }

  async close(): Promise<void> {
    const stopped = Promise.all([...this.#servers.keys()].map(port => this.closePort(port)));
    await destroyLayers(this.#sessions);
    await destroyLayers(this.#tlsSockets);
    await destroyLayers(this.#sockets);
    await stopped;
  }
}
