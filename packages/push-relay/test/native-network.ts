import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerHttp2Session } from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import tls from "node:tls";

const loopback = "127.0.0.1";
type Layer = Duplex | ServerHttp2Session;
const track = <T extends Layer>(set: Set<T>, x: T): T => set.add(x) && x.once("close", () => set.delete(x));
const destroyAll = (set: ReadonlySet<Layer>) =>
  Promise.all(Array.from(set, x => new Promise<void>(r => x.once("close", () => r()).on("error", () => {}).destroy())));
export function createLocalTlsIdentity() {
  const dir = mkdtempSync(join(tmpdir(), "push-relay-tls-"));
  const [key, cert] = [join(dir, "test.key"), join(dir, "test.crt")];
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ], { stdio: "ignore" });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally { rmSync(dir, { force: true, recursive: true }); }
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
    server.on("session", (s: ServerHttp2Session) => track(this.#sessions, s));
    server.on(server instanceof tls.Server ? "secureConnection" : "connection", (s: Duplex) =>
      track(server instanceof tls.Server ? this.#tlsSockets : this.#sockets, s as never),
    );
    if (!this.#streamsOnly) {
      try {
        await Promise.all([once(server, "listening"), server.listen(0, loopback)]);
        const port = (server.address() as net.AddressInfo).port;
        return (this.#servers.set(port, server), port);
      } catch (err) {
        if (!["EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
        this.#streamsOnly = true;
      }
    }
    const port = this.#nextPort++;
    this.#servers.set(port, server);
    server.emit("listening");
    return port;
  }
  readonly dial = (host: string, port: number): Duplex => {
    if (host !== loopback) throw new Error("Expected local test upstream");
    if (!this.#streamsOnly) return track(this.#sockets, net.connect({ host, port }));
    const [client, peer] = duplexPair();
    const srv = this.#servers.get(port);
    track(this.#sockets, client);
    for (const s of [client, peer]) Object.assign(s, { remoteAddress: loopback, remoteFamily: "IPv4" });
    client.once("close", () => peer.destroy());
    peer.once("close", () => client.destroy());
    queueMicrotask(() => srv ? (srv.emit("connection", peer), client.emit("connect"))
      : client.destroy(Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" })));
    return client;
  };
  async closePort(port: number): Promise<void> {
    const srv = this.#servers.get(port);
    if (!srv) return;
    this.#servers.delete(port);
    await new Promise<void>((res, rej) => srv.close(e =>
      !e || (this.#streamsOnly && (e as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING") ? res() : rej(e),
    ));
  }
  async close(): Promise<void> {
    const stopped = Promise.all([...this.#servers.keys()].map(p => this.closePort(p)));
    for (const set of [this.#sessions, this.#tlsSockets, this.#sockets]) await destroyAll(set);
    await stopped;
  }
}
