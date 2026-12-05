// SPDX-License-Identifier: Apache-2.0
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import {
  connect as connectHttp2, constants, sensitiveHeaders, type ClientHttp2Session, type ClientHttp2Stream,
} from "node:http2";
import { connect as connectTcp, isIP } from "node:net";
import type { Duplex } from "node:stream";
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from "node:tls";
import { parseApnsResponse, type ApnsTransport } from "../core/apns.js";
import { APNS_MAX_PAYLOAD_BYTES, type PushRelaySendResponse } from "../core/schema.js";

type SendInput = Parameters<ApnsTransport["send"]>[0];
type Environment = SendInput["env"];
export type DialTcp = (hostname: string, port: number) => Duplex;
export type RelayTlsOptions = Pick<ConnectionOptions, "ca">;
export interface NodeApnsTransportOptions {
  endpoints?: Partial<Record<Environment, string | readonly string[]>>;
  proxyUrl?: string | null; tlsOptions?: RelayTlsOptions; dialTcp?: DialTcp;
  connectTimeoutMs?: number; requestTimeoutMs?: number; idleTimeoutMs?: number;
}

class ApnsConnError extends Error {
  constructor(readonly reason: string, readonly status = 502, readonly canTryNextPort = false) { super(reason); }
}

const PORT_FAILURES = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);
const noop = () => {};
const hostOf = (url: URL) => (url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname);
const checkTimeout = (v: number) => {
  if (!Number.isInteger(v) || v < 1 || v > 2 ** 31 - 1) throw new Error("Invalid APNs timeout");
  return v;
};

function parseProxyUrl(value?: string | null): URL | undefined {
  if (!value) return;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid APNs proxy URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("APNs proxy must use HTTP or HTTPS");
  if (!url.hostname || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid APNs proxy URL");
  try { decodeURIComponent(url.username); decodeURIComponent(url.password); } catch { throw new Error("Invalid APNs proxy credentials"); }
  return url;
}

function classifyFailure(error: unknown): ApnsConnError {
  if (error instanceof ApnsConnError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (PORT_FAILURES.has(code)) return new ApnsConnError("ApnsConnectionFailed", 502, true);
  if (/CERT|ISSUER|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return new ApnsConnError("ApnsTlsVerificationFailed");
  return new ApnsConnError("ApnsConnectionFailed");
}

function secureSocket(raw: Duplex, target: URL, protocol: string, tls: RelayTlsOptions): TLSSocket {
  const host = hostOf(target);
  return connectTls({
    socket: raw, host, servername: isIP(host) ? undefined : host, ca: tls.ca,
    rejectUnauthorized: true, minVersion: "TLSv1.2", ALPNProtocols: [protocol],
  });
}

async function proxyTunnel(wire: Duplex, proxy: URL, target: URL, signal: AbortSignal): Promise<Duplex> {
  const authority = `${target.hostname}:${target.port || 443}`;
  const headers: Record<string, string> = { host: authority };
  if (proxy.username || proxy.password) {
    const info = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    headers["proxy-authorization"] = `Basic ${Buffer.from(info).toString("base64")}`;
  }
  const req = httpRequest({ method: "CONNECT", path: authority, headers, createConnection: () => wire, maxHeaderSize: 8192 });
  try {
    const connected = once(req, "connect", { signal });
    req.end();
    const [res, tunnel, head] = await connected;
    if (res.statusCode !== 200) {
      throw new ApnsConnError(res.statusCode === 407 ? "ProxyAuthenticationRequired" : "ProxyConnectFailed", 502, [502, 503, 504].includes(res.statusCode));
    }
    if (head.length) throw new ApnsConnError("InvalidProxyResponse");
    return tunnel;
  } catch (err) { req.on("error", noop); req.destroy(); throw err; }
}

async function openApnsConnection(
  target: URL, opts: { proxy?: URL; tls: RelayTlsOptions; dialTcp?: DialTcp; timeoutMs: number; shutdown: AbortSignal },
): Promise<ClientHttp2Session> {
  const aborted = new AbortController();
  const signal = AbortSignal.any([aborted.signal, opts.shutdown]);
  const timer = setTimeout(() => aborted.abort(new ApnsConnError("ApnsConnectionTimeout", 504, true)), opts.timeoutMs);
  timer.unref();
  const layers: Duplex[] = [];
  let session: ClientHttp2Session | undefined;
  const fail = (err: Error) => aborted.abort(classifyFailure(err));
  const closed = () => aborted.abort(new ApnsConnError("ApnsConnectionClosed"));
  const own = <T extends Duplex>(s: T): T => layers.includes(s) ? s : (layers.push(s), s.on("error", fail).once("close", closed));
  try {
    signal.throwIfAborted();
    const first = opts.proxy ?? target;
    const dial = opts.dialTcp ?? ((host, p) => connectTcp({ host, port: p }));
    let wire = own(dial(hostOf(first), Number(first.port || (first.protocol === "https:" ? 443 : 80))));
    if (opts.proxy) {
      if (opts.proxy.protocol === "https:") {
        const secureProxy = own(secureSocket(wire, opts.proxy, "http/1.1", opts.tls));
        await once(secureProxy, "secureConnect", { signal });
        wire = secureProxy;
      }
      wire = own(await proxyTunnel(wire, opts.proxy, target, signal));
    }
    const secureTarget = own(secureSocket(wire, target, "h2", opts.tls));
    await once(secureTarget, "secureConnect", { signal });
    if (secureTarget.alpnProtocol !== "h2") throw new ApnsConnError("Http2Required");
    session = connectHttp2(target.origin, { createConnection: () => secureTarget });
    const opening = session, retire = () => opening.destroy();
    session.on("error", err => { fail(err); retire(); }).once("close", closed);
    await once(session, "remoteSettings", { signal });
    session.off("close", closed);
    for (const s of layers) s.on("error", retire);
    return session;
  } catch (err) {
    session?.destroy();
    for (let i = layers.length - 1; i >= 0; i--) { layers[i]!.on("error", noop); layers[i]!.destroy(); }
    throw classifyFailure(signal.aborted ? signal.reason : err);
  } finally { clearTimeout(timer); for (const s of layers) s.off("error", fail).off("close", closed); }
}

function parseOrigins(env: Environment, override?: string | readonly string[]): URL[] {
  const apple = env === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
  const values = override ?? [`https://${apple}`, `https://${apple}:2197`];
  if (!values.length) throw new Error("Missing APNs endpoint");
  return (typeof values === "string" ? [values] : values).map(v => {
    let url: URL;
    try { url = new URL(v); } catch { throw new Error("Invalid APNs endpoint"); }
    if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      throw new Error("Invalid APNs endpoint");
    }
    return url;
  });
}

function receiveStream(stream: ClientHttp2Stream, body: string, timeoutMs: number): Promise<PushRelaySendResponse> {
  return new Promise((resolve, reject) => {
    let status: number | undefined, size = 0;
    const headers = new Headers(), chunks: Buffer[] = [];
    const unknown = () => reject(new ApnsConnError("ApnsDeliveryUnknown"));
    const timer = setTimeout(() => { reject(new ApnsConnError("ApnsDeliveryUnknown", 504)); stream.close(constants.NGHTTP2_CANCEL); }, timeoutMs);
    timer.unref();
    stream.once("response", reply => {
      status = Number(reply[":status"]);
      for (const k of ["apns-id", "retry-after"]) if (typeof reply[k] === "string") headers.set(k, reply[k]);
    });
    stream.on("data", (c: Buffer) => { size += c.length; if (size <= 8192) chunks.push(c); else { unknown(); stream.close(constants.NGHTTP2_CANCEL); } });
    stream.once("aborted", unknown).once("error", unknown);
    stream.once("end", () => {
      if (!status || stream.rstCode !== constants.NGHTTP2_NO_ERROR || size > 8192) { unknown(); return; }
      resolve(parseApnsResponse(status, headers, Buffer.concat(chunks, size).toString("utf8")));
    });
    stream.once("close", () => { clearTimeout(timer); unknown(); });
    stream.end(body);
  });
}

interface PoolSlot { ready: Promise<ClientHttp2Session>; users: number; idle?: NodeJS.Timeout; session?: ClientHttp2Session }

export class NodeApnsTransport implements ApnsTransport {
  readonly #origins: Record<Environment, URL[]>;
  readonly #proxy: URL | undefined;
  readonly #tls: RelayTlsOptions;
  readonly #dial?: DialTcp;
  readonly #connectMs: number;
  readonly #requestMs: number;
  readonly #idleMs: number;
  readonly #shutdown = new AbortController();
  readonly #pool = new Map<Environment, PoolSlot>();
  readonly #sessions = new Set<ClientHttp2Session>();

  constructor(options: NodeApnsTransportOptions = {}) {
    this.#origins = { sandbox: parseOrigins("sandbox", options.endpoints?.sandbox), production: parseOrigins("production", options.endpoints?.production) };
    const ambient = process.env.APNS_PROXY_URL ?? process.env.HTTPS_PROXY ?? process.env.https_proxy;
    this.#proxy = parseProxyUrl(options.proxyUrl === undefined ? ambient : options.proxyUrl);
    this.#tls = { ca: options.tlsOptions?.ca };
    this.#dial = options.dialTcp;
    this.#connectMs = checkTimeout(options.connectTimeoutMs ?? 5000);
    this.#requestMs = checkTimeout(options.requestTimeoutMs ?? 10_000);
    this.#idleMs = checkTimeout(options.idleTimeoutMs ?? 180_000);
  }

  #retire(env: Environment, slot: PoolSlot): void { clearTimeout(slot.idle); if (this.#pool.get(env) === slot) this.#pool.delete(env); }

  async #connect(env: Environment): Promise<ClientHttp2Session> {
    let lastError: ApnsConnError | undefined;
    for (const url of this.#origins[env]) {
      try { return await openApnsConnection(url, { proxy: this.#proxy, tls: this.#tls, dialTcp: this.#dial, timeoutMs: this.#connectMs, shutdown: this.#shutdown.signal }); }
      catch (err) { if (!(err instanceof ApnsConnError) || !err.canTryNextPort) throw err; lastError = err; }
    }
    throw lastError;
  }

  #acquire(env: Environment): PoolSlot {
    const pooled = this.#pool.get(env);
    if (pooled && !pooled.session?.closed && !pooled.session?.destroyed) return pooled;
    if (pooled) this.#retire(env, pooled);
    const slot: PoolSlot = {
      users: 0,
      ready: this.#connect(env).then(session => {
        if (this.#shutdown.signal.aborted) { session.destroy(); throw this.#shutdown.signal.reason; }
        slot.session = session;
        this.#sessions.add(session);
        session.on("goaway", () => { this.#retire(env, slot); session.close(); });
        session.once("close", () => { this.#retire(env, slot); this.#sessions.delete(session); });
        return session;
      }).catch(err => { this.#retire(env, slot); throw err; }),
    };
    this.#pool.set(env, slot);
    return slot;
  }

  async send(input: SendInput): Promise<PushRelaySendResponse> {
    if (this.#shutdown.signal.aborted) return { ok: false, status: 503, reason: "TransportClosed" };
    if (!/^(?:[0-9a-f]{2}){32,128}$/.test(input.apnsToken)) return { ok: false, status: 400, reason: "BadDeviceToken" };
    const body = JSON.stringify(input.payload);
    if (Buffer.byteLength(body) > APNS_MAX_PAYLOAD_BYTES) return { ok: false, status: 413, reason: "PayloadTooLarge" };
    for (let attempt = 0; ; attempt++) {
      const slot = this.#acquire(input.env);
      const reused = slot.session !== undefined;
      if (slot.users >= 128) return { ok: false, status: 503, reason: "ApnsBusy" };
      clearTimeout(slot.idle);
      slot.users++;
      try {
        const session = await slot.ready;
        this.#shutdown.signal.throwIfAborted();
        const headers = Object.fromEntries(Object.entries(input.headers).filter(([k]) => k.startsWith("apns-")));
        let stream: ClientHttp2Stream;
        try {
          if (session.closed || session.destroyed) throw new ApnsConnError("ApnsConnectionClosed");
          stream = session.request({
            ...headers, ":method": "POST", ":path": `/3/device/${input.apnsToken}`, authorization: `bearer ${input.jwt}`,
            "content-type": "application/json", [sensitiveHeaders]: ["authorization", ":path"],
          });
        } catch (err) {
          this.#retire(input.env, slot);
          if (!session.closed && !session.destroyed) session.close();
          if (reused && attempt === 0 && !this.#shutdown.signal.aborted) continue;
          throw err;
        }
        return await receiveStream(stream, body, this.#requestMs);
      } catch (err) {
        if (err instanceof ApnsConnError && err.status === 504 && slot.session) { this.#retire(input.env, slot); slot.session.destroy(); }
        const failure = err instanceof ApnsConnError ? err : new ApnsConnError("ApnsConnectionFailed");
        return { ok: false, status: failure.status, reason: failure.reason };
      } finally {
        slot.users--;
        if (!slot.users && this.#pool.get(input.env) === slot) {
          slot.idle = setTimeout(() => { this.#retire(input.env, slot); slot.session?.close(); }, this.#idleMs);
          slot.idle.unref();
        }
      }
    }
  }

  close(): void {
    this.#shutdown.abort(new ApnsConnError("TransportClosed", 503));
    for (const slot of this.#pool.values()) clearTimeout(slot.idle);
    this.#pool.clear();
    for (const session of this.#sessions) session.destroy();
  }
}
