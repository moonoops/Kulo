import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Agent, request, type RequestOptions } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable, type Duplex } from "node:stream";
import tls from "node:tls";
import { isValidSpkiSha256 } from "@kulo/protocol";
import WebSocket from "ws";

type PeerCert = Pick<tls.PeerCertificate, "raw" | "ext_key_usage"> | X509Certificate;
const tlsErr = (code: string, msg: string) => Object.assign(new Error(msg), { code });
const badPin = () => tlsErr("kulo_spki_invalid", "Expected 64-char lowercase hex SPKI SHA-256");

export function verifyPeerSpkiSha256(cert: PeerCert | null | undefined, expectedHex: string, now = Date.now()): Error | undefined {
  if (!isValidSpkiSha256(expectedHex)) return badPin();
  if (!cert || !Buffer.isBuffer(cert.raw) || !cert.raw.length) return tlsErr("kulo_cert_missing", "Missing TLS peer certificate");
  try {
    const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert.raw);
    if (now < x509.validFromDate.getTime() || now > x509.validToDate.getTime()) return tlsErr("kulo_cert_expired", "TLS certificate expired");
    if ([x509.keyUsage, "ext_key_usage" in cert ? cert.ext_key_usage : undefined].some((e) => e?.length && !e.includes("1.3.6.1.5.5.7.3.1"))) {
      return tlsErr("kulo_cert_eku", "TLS certificate missing serverAuth EKU");
    }
    const got = createHash("sha256").update(x509.publicKey.export({ type: "spki", format: "der" })).digest(), exp = Buffer.from(expectedHex, "hex");
    if (got.length !== exp.length || !timingSafeEqual(got, exp)) return tlsErr("kulo_spki_mismatch", "TLS SPKI fingerprint mismatch");
  } catch (cause) { return new Error("Invalid TLS certificate", { cause }); }
}

export interface PinnedHttpsAgentOptions { nodeId?: string; lookup?: LookupFunction; keepAlive?: boolean; timeoutMs?: number; signal?: AbortSignal; servername?: string }
export interface PinnedTlsOptions extends Omit<PinnedHttpsAgentOptions, "keepAlive"> { expectedSpkiSHA256: string }
export type PinnedFetchResponse = Response;
export interface PinnedWebSocketOptions extends PinnedTlsOptions,
  Pick<WebSocket.ClientOptions, "headers" | "handshakeTimeout" | "maxPayload" | "origin" | "perMessageDeflate"> { protocols?: string | string[] }

class PinnedHttpsAgent extends Agent {
  readonly #pending = new Set<(err: Error) => void>();
  constructor(private readonly pin: string, private readonly opts: PinnedHttpsAgentOptions) { super({ keepAlive: opts.keepAlive ?? false, maxCachedSessions: 0 }); }
  override getName(o?: RequestOptions) { return `${super.getName(o)}:${this.pin}:${this.opts.nodeId ?? ""}:${this.opts.servername ?? ""}`; }
  override destroy() {
    for (const fail of this.#pending) fail(tlsErr("kulo_tls_closed", "TLS agent closed"));
    super.destroy();
  }
  override createConnection(o: RequestOptions, onConn?: (err: Error | null, stream: Duplex) => void): undefined {
    if (!onConn) throw new TypeError("Pinned TLS requires a callback");
    const cb = onConn as (err: Error | null, stream?: Duplex) => void, { timeoutMs = 10_000, lookup = o.lookup, signal } = this.opts;
    const host = (o.hostname ?? o.host ?? "localhost").replace(/^\[|\]$/g, "");
    const dial = {
      host, port: Number(o.port ?? 443), servername: this.opts.servername ?? (isIP(host) ? undefined : host),
      rejectUnauthorized: false, ALPNProtocols: ["http/1.1"], signal, ...(lookup && { lookup, autoSelectFamily: false }),
    };
    let sock: tls.TLSSocket;
    try { sock = tls.connect(dial); } catch (e) { cb(e instanceof Error ? e : new Error("TLS failed", { cause: e })); return; }
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true; this.#pending.delete(finish); clearTimeout(timer);
      sock.off("secureConnect", onSecure).off("close", onClose);
      if (err) { sock.destroy(); cb(err); } else { sock.off("error", finish); cb(null, sock); }
    };
    const onSecure = () => finish(verifyPeerSpkiSha256(sock.getPeerCertificate(true), this.pin));
    const onClose = () => finish(tlsErr("kulo_tls_closed", "TLS closed before verification"));
    const timer = timeoutMs > 0 ? setTimeout(() => finish(tlsErr("kulo_tls_timeout", "TLS handshake timed out")), timeoutMs).unref() : undefined;
    this.#pending.add(finish);
    sock.once("error", finish).once("close", onClose).once("secureConnect", onSecure);
  }
}

export function createPinnedHttpsAgent(pin: string, opts: PinnedHttpsAgentOptions = {}): Agent {
  if (!isValidSpkiSha256(pin)) throw badPin();
  return new PinnedHttpsAgent(pin, { ...opts });
}
export async function verifyPinnedTarget(
  target: { host: string; port: number },
  pin: string,
  signal?: AbortSignal,
  opts?: Pick<PinnedHttpsAgentOptions, "servername" | "lookup" | "timeoutMs">,
) {
  signal?.throwIfAborted();
  const ag = createPinnedHttpsAgent(pin, {
    timeoutMs: opts?.timeoutMs ?? 5_000,
    signal,
    servername: opts?.servername,
    lookup: opts?.lookup,
  });
  try {
    await new Promise<void>((res, rej) => ag.createConnection(target, (err, s) => { if (err) return rej(err); s.destroy(); res(); }));
  } finally {
    ag.destroy();
  }
}
export async function pinnedFetch(url: string | URL, init: RequestInit | undefined, opts: PinnedTlsOptions): Promise<PinnedFetchResponse> {
  const target = new URL(url), body = init?.body, { expectedSpkiSHA256: pin, timeoutMs } = opts;
  if (target.protocol !== "https:") throw new TypeError("Pinned requests require HTTPS");
  if (body != null && typeof body !== "string" && !(body instanceof Uint8Array)) throw new TypeError("Unsupported body");
  const sigs = [opts.signal, init?.signal].filter((s): s is AbortSignal => s != null);
  if (timeoutMs && timeoutMs > 0) sigs.push(AbortSignal.timeout(timeoutMs));
  const signal = AbortSignal.any(sigs); signal.throwIfAborted();
  const agent = createPinnedHttpsAgent(pin, { ...opts, signal }), method = init?.method?.toUpperCase() ?? "GET";
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(target, { method, headers: Object.fromEntries(new Headers(init?.headers)), agent, signal }, resolve);
    const noSwitch = (_r: IncomingMessage, s: Duplex) => { s.destroy(); reject(new Error("Protocol switch rejected")); };
    req.once("upgrade", noSwitch).once("connect", noSwitch).once("error", (e) => reject(signal.aborted ? signal.reason : e)).end(body ?? undefined);
  });
  try {
    const status = res.statusCode!;
    if (status >= 300 && status < 400 && init?.redirect !== "manual") throw tlsErr("kulo_tls_redirect", `Rejected HTTP ${status} redirect`);
    const headers = new Headers();
    for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
    const empty = method === "HEAD" || status === 204 || status === 205 || status === 304;
    if (empty) res.resume();
    return new Response(empty ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>, { status, statusText: res.statusMessage, headers });
  } catch (e) { res.destroy(); throw e; }
}
export function createPinnedWebSocket(url: string | URL, opts: PinnedWebSocketOptions): WebSocket {
  const target = new URL(url);
  if (target.protocol !== "wss:") throw new TypeError("Pinned WebSockets require WSS");
  const { expectedSpkiSHA256: pin, nodeId, lookup, timeoutMs, protocols, servername, ...rest } = opts, ht = rest.handshakeTimeout ?? timeoutMs;
  const agent = createPinnedHttpsAgent(pin, { nodeId, lookup, timeoutMs: timeoutMs ?? ht, signal: opts.signal, servername });
  const ws = new WebSocket(target, protocols, { ...rest, handshakeTimeout: ht, agent, followRedirects: false });
  ws.once("close", () => agent.destroy());
  return ws;
}
