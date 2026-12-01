import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Agent, request, type RequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable, type Duplex } from "node:stream";
import tls from "node:tls";
import { isValidSpkiSha256 } from "@kulo/protocol";
import WebSocket from "ws";

const SERVER_AUTH = "1.3.6.1.5.5.7.3.1";
const HANDSHAKE_TIMEOUT_MS = 10_000;

function tlsError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

type PeerCertificate = Pick<tls.PeerCertificate, "raw" | "ext_key_usage"> | X509Certificate;

function invalidPin(): Error {
  return tlsError("kulo_spki_invalid", "Expected a 64-character lowercase hex SPKI SHA-256");
}

export function verifyPeerSpkiSha256(
  cert: PeerCertificate | null | undefined, expectedHex: string, nowMs = Date.now(),
): Error | undefined {
  if (!isValidSpkiSha256(expectedHex)) return invalidPin();
  if (!cert || !Buffer.isBuffer(cert.raw) || !cert.raw.length) {
    return tlsError("kulo_cert_missing", "Missing TLS peer certificate");
  }
  try {
    const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert.raw);
    if (!(nowMs >= x509.validFromDate.getTime() && nowMs <= x509.validToDate.getTime())) {
      return tlsError("kulo_cert_expired", "TLS peer certificate expired or not yet valid");
    }
    const usages = [x509.keyUsage, "ext_key_usage" in cert ? cert.ext_key_usage : undefined];
    if (usages.some(eku => eku?.length && !eku.includes(SERVER_AUTH))) {
      return tlsError("kulo_cert_eku", "TLS peer certificate does not permit serverAuth");
    }
    const spki = x509.publicKey.export({ type: "spki", format: "der" });
    const actual = createHash("sha256").update(spki).digest();
    const expected = Buffer.from(expectedHex, "hex");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return tlsError("kulo_spki_mismatch", "TLS SPKI fingerprint mismatch");
    }
  } catch (cause) {
    return new Error("Invalid TLS peer certificate", { cause });
  }
}

export interface PinnedHttpsAgentOptions {
  nodeId?: string;
  lookup?: LookupFunction;
  keepAlive?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

class PinnedHttpsAgent extends Agent {
  readonly #pending = new Set<(error: Error) => void>();

  constructor(private readonly pin: string, private readonly policy: PinnedHttpsAgentOptions) {
    super({ keepAlive: policy.keepAlive ?? false, maxCachedSessions: 0 });
  }

  override getName(options?: RequestOptions): string {
    return `${super.getName(options)}:${this.pin}:${this.policy.nodeId ?? ""}`;
  }

  override destroy(): void {
    // Sockets awaiting verification have not entered the parent Agent's pool.
    for (const fail of this.#pending) fail(tlsError("kulo_tls_closed", "TLS agent closed before verification"));
    super.destroy();
  }

  override createConnection(
    options: RequestOptions, onConnection?: (error: Error | null, stream: Duplex) => void,
  ): undefined {
    if (!onConnection) throw new TypeError("Pinned TLS requires a connection callback");
    // Node omits the stream on error; its declaration describes the two-argument success call.
    const callback = onConnection as (error: Error | null, stream?: Duplex) => void;
    const host = (options.hostname ?? options.host ?? "localhost").replace(/^\[|\]$/g, "");
    const lookup = this.policy.lookup ?? options.lookup;
    const dial = {
      host, port: Number(options.port ?? 443), servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false, ALPNProtocols: ["http/1.1"], signal: this.policy.signal,
      ...(lookup ? { lookup, autoSelectFamily: false } : {}),
    };
    let socket: tls.TLSSocket;
    try {
      socket = tls.connect(dial);
    } catch (error) {
      callback(error instanceof Error ? error : new Error("TLS connection failed", { cause: error }));
      return undefined;
    }
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      this.#pending.delete(finish);
      clearTimeout(timer);
      socket.off("secureConnect", onSecure);
      socket.off("close", onClose);
      if (error) {
        socket.destroy();
        callback(error);
      } else {
        socket.off("error", finish);
        callback(null, socket);
      }
    };
    const onSecure = () => finish(verifyPeerSpkiSha256(socket.getPeerCertificate(true), this.pin));
    const onClose = () => finish(tlsError("kulo_tls_closed", "TLS connection closed before verification"));
    const timeoutMs = this.policy.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const timer = timeoutMs > 0 ? setTimeout(
      () => finish(tlsError("kulo_tls_timeout", "TLS handshake timed out")),
      timeoutMs,
    ).unref() : undefined;
    this.#pending.add(finish);
    socket.once("error", finish).once("close", onClose).once("secureConnect", onSecure);
    // Node assigns any synchronously returned socket to the HTTP request immediately.
    return undefined;
  }
}

export function createPinnedHttpsAgent(expectedSpkiHex: string, opts: PinnedHttpsAgentOptions = {}): Agent {
  if (!isValidSpkiSha256(expectedSpkiHex)) throw invalidPin();
  return new PinnedHttpsAgent(expectedSpkiHex, { ...opts });
}

export async function verifyPinnedTarget(
  target: { host: string; port: number }, expectedSpkiSHA256: string, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const agent = createPinnedHttpsAgent(expectedSpkiSHA256, { timeoutMs: 5_000, signal });
  await new Promise<void>((resolve, reject) => {
    agent.createConnection(target, (error, socket) => {
      if (error) return reject(error);
      socket.destroy();
      resolve();
    });
  });
}

export interface PinnedTlsOptions extends Omit<PinnedHttpsAgentOptions, "keepAlive"> {
  expectedSpkiSHA256: string;
}

export type PinnedFetchResponse = Response;

export async function pinnedFetch(
  url: string | URL, init: RequestInit | undefined, opts: PinnedTlsOptions,
): Promise<PinnedFetchResponse> {
  const target = new URL(url);
  if (target.protocol !== "https:") throw new TypeError("Pinned requests require HTTPS");
  const body = init?.body;
  if (body != null && typeof body !== "string" && !(body instanceof Uint8Array)) {
    throw new TypeError("Pinned requests support string, Buffer or Uint8Array bodies");
  }
  const signals = [opts.signal, init?.signal].filter((s): s is AbortSignal => s != null);
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) signals.push(AbortSignal.timeout(opts.timeoutMs));
  const signal = AbortSignal.any(signals);
  signal.throwIfAborted();
  const agent = createPinnedHttpsAgent(opts.expectedSpkiSHA256, { ...opts, signal });
  const method = init?.method?.toUpperCase() ?? "GET";
  const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(target, { method, headers: Object.fromEntries(new Headers(init?.headers)), agent, signal }, resolve);
    const rejectUpgrade = (_response: IncomingMessage, socket: Duplex) => {
      socket.destroy();
      reject(new Error("Pinned HTTP requests cannot switch protocols"));
    };
    req.once("upgrade", rejectUpgrade).once("connect", rejectUpgrade);
    req.once("error", error => reject(signal.aborted ? signal.reason : error));
    req.end(body ?? undefined);
  });
  try {
    const status = incoming.statusCode!;
    if (status >= 300 && status < 400 && init?.redirect !== "manual") {
      throw tlsError("kulo_tls_redirect", `Pinned request rejected HTTP ${status} redirect`);
    }
    const headers = new Headers();
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
    }
    const noBody = method === "HEAD" || [204, 205, 304].includes(status);
    if (noBody) incoming.resume();
    const stream = noBody ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
    return new Response(stream, { status, statusText: incoming.statusMessage, headers });
  } catch (error) {
    incoming.destroy();
    throw error;
  }
}

export interface PinnedWebSocketOptions extends PinnedTlsOptions,
  Pick<WebSocket.ClientOptions, "headers" | "handshakeTimeout" | "maxPayload" | "origin" | "perMessageDeflate"> {
  protocols?: string | string[];
}

export function createPinnedWebSocket(url: string | URL, opts: PinnedWebSocketOptions): WebSocket {
  const target = new URL(url);
  if (target.protocol !== "wss:") throw new TypeError("Pinned WebSockets require WSS");
  const { expectedSpkiSHA256, nodeId, lookup, timeoutMs, protocols, ...clientOptions } = opts;
  const handshakeTimeout = clientOptions.handshakeTimeout ?? timeoutMs;
  const agent = createPinnedHttpsAgent(expectedSpkiSHA256, {
    nodeId, lookup, timeoutMs: timeoutMs ?? handshakeTimeout, signal: opts.signal,
  });
  const socket = new WebSocket(target, protocols, { ...clientOptions, handshakeTimeout, agent, followRedirects: false });
  socket.once("close", () => agent.destroy());
  return socket;
}
