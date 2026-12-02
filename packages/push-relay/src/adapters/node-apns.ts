// SPDX-License-Identifier: Apache-2.0
import { constants, sensitiveHeaders, type ClientHttp2Session, type ClientHttp2Stream } from "node:http2";
import { parseApnsResponse, type ApnsTransport } from "../core/apns-transport.js";
import { APNS_MAX_PAYLOAD_BYTES, type PushRelaySendResponse } from "../core/schema.js";
import {
  ApnsConnectionError, openApnsConnection, parseProxyUrl, type DialTcp, type RelayTlsOptions,
} from "./node-apns-connection.js";

type SendInput = Parameters<ApnsTransport["send"]>[0];
type Environment = SendInput["env"];

export interface NodeApnsTransportOptions {
  endpoints?: Partial<Record<Environment, string | readonly string[]>>;
  /** null explicitly connects directly even if a system proxy is configured. */
  proxyUrl?: string | null;
  tlsOptions?: RelayTlsOptions;
  dialTcp?: DialTcp;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
}

interface PoolSlot {
  ready: Promise<ClientHttp2Session>;
  users: number;
  idle?: NodeJS.Timeout;
  session?: ClientHttp2Session;
}

function origins(env: Environment, override?: string | readonly string[]): URL[] {
  const apple = env === "production" ? "api.push.apple.com" : "api.sandbox.push.apple.com";
  const values = override ?? [`https://${apple}`, `https://${apple}:2197`];
  if (!values.length) throw new Error("Missing APNs endpoint");
  return (typeof values === "string" ? [values] : values).map(value => {
    let url: URL;
    try { url = new URL(value); } catch { throw new Error("Invalid APNs endpoint"); }
    if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
      throw new Error("Invalid APNs endpoint");
    }
    return url;
  });
}

function timeout(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 2 ** 31 - 1) throw new Error("Invalid APNs timeout");
  return value;
}

function receive(stream: ClientHttp2Stream, body: string, timeoutMs: number): Promise<PushRelaySendResponse> {
  return new Promise((resolve, reject) => {
    let status: number | undefined;
    const headers = new Headers();
    const chunks: Buffer[] = [];
    let size = 0;
    const unknown = () => reject(new ApnsConnectionError("ApnsDeliveryUnknown"));
    const timer = setTimeout(() => {
      reject(new ApnsConnectionError("ApnsDeliveryUnknown", 504));
      stream.close(constants.NGHTTP2_CANCEL);
    }, timeoutMs);
    timer.unref();
    stream.once("response", reply => {
      status = Number(reply[":status"]);
      for (const key of ["apns-id", "retry-after"]) {
        const value = reply[key];
        if (typeof value === "string") headers.set(key, value);
      }
    });
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 8192) chunks.push(chunk);
      else { unknown(); stream.close(constants.NGHTTP2_CANCEL); }
    });
    stream.once("aborted", unknown);
    stream.once("error", unknown);
    stream.once("end", () => {
      if (!status || stream.rstCode !== constants.NGHTTP2_NO_ERROR || size > 8192) { unknown(); return; }
      resolve(parseApnsResponse(status, headers, Buffer.concat(chunks, size).toString("utf8")));
    });
    stream.once("close", () => { clearTimeout(timer); unknown(); });
    stream.end(body);
  });
}

export class NodeApnsTransport implements ApnsTransport {
  readonly #origins: Record<Environment, URL[]>;
  readonly #proxy: URL | undefined;
  readonly #tls: RelayTlsOptions;
  readonly #dial?: DialTcp;
  readonly #connectTimeout: number;
  readonly #requestTimeout: number;
  readonly #idleTimeout: number;
  readonly #shutdown = new AbortController();
  readonly #pool = new Map<Environment, PoolSlot>();
  readonly #sessions = new Set<ClientHttp2Session>();

  constructor(options: NodeApnsTransportOptions = {}) {
    this.#origins = {
      sandbox: origins("sandbox", options.endpoints?.sandbox),
      production: origins("production", options.endpoints?.production),
    };
    const ambientProxy = process.env.APNS_PROXY_URL ?? process.env.HTTPS_PROXY ?? process.env.https_proxy;
    this.#proxy = parseProxyUrl(options.proxyUrl === undefined ? ambientProxy : options.proxyUrl);
    this.#tls = { ca: options.tlsOptions?.ca };
    this.#dial = options.dialTcp;
    this.#connectTimeout = timeout(options.connectTimeoutMs ?? 5000);
    this.#requestTimeout = timeout(options.requestTimeoutMs ?? 10_000);
    this.#idleTimeout = timeout(options.idleTimeoutMs ?? 180_000);
  }

  #retire(env: Environment, slot: PoolSlot): void {
    clearTimeout(slot.idle);
    if (this.#pool.get(env) === slot) this.#pool.delete(env);
  }

  async #connect(env: Environment): Promise<ClientHttp2Session> {
    let lastError: ApnsConnectionError | undefined;
    for (const url of this.#origins[env]) {
      try {
        return await openApnsConnection(url, {
          proxy: this.#proxy, tls: this.#tls, dialTcp: this.#dial,
          timeoutMs: this.#connectTimeout, shutdown: this.#shutdown.signal,
        });
      } catch (error) {
        if (!(error instanceof ApnsConnectionError) || !error.canTryNextPort) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  #acquire(env: Environment): PoolSlot {
    const pooled = this.#pool.get(env);
    if (pooled && !pooled.session?.closed && !pooled.session?.destroyed) return pooled;
    if (pooled) this.#retire(env, pooled);
    const slot: PoolSlot = { users: 0, ready: this.#connect(env).then(session => {
      if (this.#shutdown.signal.aborted) { session.destroy(); throw this.#shutdown.signal.reason; }
      slot.session = session;
      this.#sessions.add(session);
      session.on("goaway", () => { this.#retire(env, slot); session.close(); });
      session.once("close", () => { this.#retire(env, slot); this.#sessions.delete(session); });
      return session;
    }).catch(error => { this.#retire(env, slot); throw error; }) };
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
        const headers = Object.fromEntries(Object.entries(input.headers).filter(([name]) => name.startsWith("apns-")));
        let stream: ClientHttp2Stream;
        try {
          if (session.closed || session.destroyed) throw new ApnsConnectionError("ApnsConnectionClosed");
          stream = session.request({
            ...headers, ":method": "POST", ":path": "/3/device/" + input.apnsToken, authorization: "bearer " + input.jwt,
            "content-type": "application/json", [sensitiveHeaders]: ["authorization", ":path"],
          });
        } catch (error) {
          this.#retire(input.env, slot);
          if (!session.closed && !session.destroyed) session.close();
          // Only a failure before stream creation proves that APNs received no request.
          if (reused && attempt === 0 && !this.#shutdown.signal.aborted) continue;
          throw error;
        }
        return await receive(stream, body, this.#requestTimeout);
      } catch (error) {
        if (error instanceof ApnsConnectionError && error.status === 504 && slot.session) {
          this.#retire(input.env, slot);
          slot.session.destroy();
        }
        const failure = error instanceof ApnsConnectionError ? error : new ApnsConnectionError("ApnsConnectionFailed");
        return { ok: false, status: failure.status, reason: failure.reason };
      } finally {
        slot.users--;
        if (!slot.users && this.#pool.get(input.env) === slot) {
          slot.idle = setTimeout(() => { this.#retire(input.env, slot); slot.session?.close(); }, this.#idleTimeout);
          slot.idle.unref();
        }
      }
    }
  }

  close(): void {
    this.#shutdown.abort(new ApnsConnectionError("TransportClosed", 503));
    for (const slot of this.#pool.values()) clearTimeout(slot.idle);
    this.#pool.clear();
    for (const session of this.#sessions) session.destroy();
  }
}
