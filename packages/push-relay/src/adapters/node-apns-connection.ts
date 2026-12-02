// SPDX-License-Identifier: Apache-2.0
import { once } from "node:events";
import { request } from "node:http";
import { connect as connectHttp2, type ClientHttp2Session } from "node:http2";
import { connect as connectTcp, isIP } from "node:net";
import type { Duplex } from "node:stream";
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from "node:tls";

export type DialTcp = (hostname: string, port: number) => Duplex;
export type RelayTlsOptions = Pick<ConnectionOptions, "ca">;

export class ApnsConnectionError extends Error {
  constructor(readonly reason: string, readonly status = 502, readonly canTryNextPort = false) {
    super(reason);
  }
}

export function parseProxyUrl(value?: string | null): URL | undefined {
  if (!value) return;
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("Invalid APNs proxy URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("APNs proxy must use HTTP or HTTPS");
  if (!url.hostname || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid APNs proxy URL");
  try {
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch { throw new Error("Invalid APNs proxy credentials"); }
  return url;
}

const portFailures = new Set(["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"]);

function classifyFailure(error: unknown): ApnsConnectionError {
  if (error instanceof ApnsConnectionError) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (portFailures.has(code)) return new ApnsConnectionError("ApnsConnectionFailed", 502, true);
  if (/CERT|ISSUER|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return new ApnsConnectionError("ApnsTlsVerificationFailed");
  return new ApnsConnectionError("ApnsConnectionFailed");
}

function hostname(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
}

function secureSocket(raw: Duplex, target: URL, protocol: string, tls: RelayTlsOptions): TLSSocket {
  const host = hostname(target);
  return connectTls({
    socket: raw, host, servername: isIP(host) ? undefined : host, ca: tls.ca,
    rejectUnauthorized: true, minVersion: "TLSv1.2", ALPNProtocols: [protocol],
  });
}

// A destroyed request or carrier can still emit a queued error after its failure was reported.
const ignoreAfterDestroy = () => {};

/** The native HTTP parser bounds the CONNECT response headers before handing over the tunnel. */
async function proxyTunnel(wire: Duplex, proxy: URL, target: URL, signal: AbortSignal): Promise<Duplex> {
  const authority = `${target.hostname}:${target.port || 443}`;
  const headers: Record<string, string> = { host: authority };
  if (proxy.username || proxy.password) {
    const userinfo = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
    headers["proxy-authorization"] = "Basic " + Buffer.from(userinfo).toString("base64");
  }
  const connect = request({
    method: "CONNECT", path: authority, headers, createConnection: () => wire, maxHeaderSize: 8192,
  });
  try {
    const connected = once(connect, "connect", { signal });
    connect.end();
    const [response, tunnel, head] = await connected;
    if (response.statusCode !== 200) {
      const temporary = [502, 503, 504].includes(response.statusCode);
      throw new ApnsConnectionError(response.statusCode === 407 ? "ProxyAuthenticationRequired" : "ProxyConnectFailed", 502, temporary);
    }
    // No TLS ClientHello has been sent yet. There is no valid target response to pre-read.
    if (head.length) throw new ApnsConnectionError("InvalidProxyResponse");
    return tunnel;
  } catch (error) {
    connect.on("error", ignoreAfterDestroy);
    connect.destroy();
    throw error;
  }
}

export interface ApnsConnectionOptions {
  proxy?: URL;
  tls: RelayTlsOptions;
  dialTcp?: DialTcp;
  timeoutMs: number;
  shutdown: AbortSignal;
}

export async function openApnsConnection(target: URL, options: ApnsConnectionOptions): Promise<ClientHttp2Session> {
  const { proxy, tls, shutdown } = options;
  const aborted = new AbortController();
  const signal = AbortSignal.any([aborted.signal, shutdown]);
  const timer = setTimeout(() => aborted.abort(new ApnsConnectionError("ApnsConnectionTimeout", 504, true)), options.timeoutMs);
  timer.unref();
  const layers: Duplex[] = [];
  let session: ClientHttp2Session | undefined;
  // During negotiation, an error or close in any underlying layer must release the dial promptly.
  const fail = (error: Error) => aborted.abort(classifyFailure(error));
  // TLS verification can close the underlying carrier before it emits the certificate error.
  // Only an explicit reachability failure justifies trying the next port.
  const closed = () => aborted.abort(new ApnsConnectionError("ApnsConnectionClosed"));
  function own<T extends Duplex>(stream: T): T {
    // CONNECT hands back its carrier, which is already owned on both HTTP and HTTPS proxies.
    if (layers.includes(stream)) return stream;
    layers.push(stream);
    return stream.on("error", fail).once("close", closed);
  }
  try {
    signal.throwIfAborted();
    const first = proxy ?? target;
    const port = Number(first.port || (first.protocol === "https:" ? 443 : 80));
    const dial = options.dialTcp ?? ((host, port) => connectTcp({ host, port }));
    let wire = own(dial(hostname(first), port));
    if (proxy) {
      if (proxy.protocol === "https:") {
        const secureProxy = own(secureSocket(wire, proxy, "http/1.1", tls));
        await once(secureProxy, "secureConnect", { signal });
        wire = secureProxy;
      }
      wire = own(await proxyTunnel(wire, proxy, target, signal));
    }
    const secureTarget = own(secureSocket(wire, target, "h2", tls));
    await once(secureTarget, "secureConnect", { signal });
    if (secureTarget.alpnProtocol !== "h2") throw new ApnsConnectionError("Http2Required");

    session = connectHttp2(target.origin, { createConnection: () => secureTarget });
    const opening = session;
    const retire = () => opening.destroy();
    session.on("error", error => { fail(error); retire(); });
    session.once("close", closed);
    await once(session, "remoteSettings", { signal });
    session.off("close", closed);
    for (const stream of layers) stream.on("error", retire);
    return session;
  } catch (error) {
    session?.destroy();
    // Each TLS wrapper must release its native handle before its carrier is destroyed.
    for (let i = layers.length - 1; i >= 0; i--) {
      const stream = layers[i]!;
      stream.on("error", ignoreAfterDestroy);
      stream.destroy();
    }
    throw classifyFailure(signal.aborted ? signal.reason : error);
  } finally {
    clearTimeout(timer);
    for (const stream of layers) stream.off("error", fail).off("close", closed);
  }
}
