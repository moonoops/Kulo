import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import {
  APNS_MAX_PAYLOAD_BYTES, PushRelayErrorResponseSchema, PushRelayOriginSchema, PushRelaySendRequestSchema,
  PushRelaySendResponseSchema, type PushRelaySendRequest,
} from "@kulo/protocol";
import { estimateRelayApnsBytes } from "./apns-e2ee.js";
import { isLoopbackHost } from "./net-policy.js";

export interface ApnsRelaySendOptions {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  tlsOptions?: Pick<tls.ConnectionOptions, "ca">;
  ioTimeoutMs?: number;
  endpointOverride?: string;
  allowInsecureEndpointForTest?: boolean;
}

export interface ApnsRelaySendInput {
  relayOrigin: string;
  request: PushRelaySendRequest;
  createdAt: number;
  generation?: number;
  proxyUrl?: string;
  shouldSend?: () => boolean;
}

export interface ApnsRelaySendResult {
  ok: boolean;
  status?: number;
  reason?: string;
  apnsId?: string;
  timestamp?: number;
  retryAfterMs?: number;
  uncertain?: true;
}

const EVENT_TTL = 300_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const retryStatuses = new Set([429, 500, 503]);
const gatewayStatuses = new Set([502, 504]);
// On a gateway failure, only an explicit APNs reason forwarded by the relay proves rejection.
const apnsRejectionReasons = new Set([
  "BadCertificate", "BadCertificateEnvironment", "BadCollapseId", "BadDeviceToken", "BadEnvironmentKeyIdInToken",
  "BadExpirationDate", "BadMessageId", "BadPath", "BadPriority", "BadTopic", "DeviceTokenNotForTopic",
  "DuplicateHeaders", "ExpiredProviderToken", "ExpiredToken", "Forbidden", "IdleTimeout", "InternalServerError",
  "InvalidProviderToken", "InvalidPushType", "MethodNotAllowed", "MissingDeviceToken", "MissingProviderToken",
  "MissingTopic", "PayloadEmpty", "PayloadTooLarge", "ServiceUnavailable", "Shutdown", "TooManyProviderTokenUpdates",
  "TooManyRequests", "TopicDisallowed", "Unregistered", "UnrelatedKeyIdInToken",
]);
const circuitReasons = new Set(["provider_circuit_open", "ProviderCircuitOpen", "apns_circuit_open"]);
const temporaryConnections = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);
const closedConnections = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE"]);

class RelayFailure extends Error {
  constructor(readonly reason: string, readonly retryable = false, readonly retryAfterMs?: number) { super(reason); }
}

function connectionFailure(error: unknown): RelayFailure {
  if (error instanceof RelayFailure) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return new RelayFailure("TlsVerificationFailed");
  if (code === "EPROTO" || /^ERR_(SSL|TLS)_/.test(code)) return new RelayFailure("TlsHandshakeFailed");
  if (code === "ETIMEDOUT") return new RelayFailure("RelayRequestTimeout", true);
  if (closedConnections.has(code)) return new RelayFailure("RelayConnectionClosed", true);
  return new RelayFailure("RelayConnectionFailed", temporaryConnections.has(code));
}

function endpoint(value: string, insecure: boolean): URL {
  if (PushRelayOriginSchema.safeParse(value).success) return new URL(value);
  if (insecure && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === "http:" && url.origin === value && url.port !== "0" && isLoopbackHost(url.hostname)) return url;
  }
  throw new RelayFailure("InvalidRelayEndpoint");
}

function resolveTarget(input: ApnsRelaySendInput, options: ApnsRelaySendOptions) {
  if (process.env.NODE_ENV === "production" &&
      (options.endpointOverride !== undefined || options.allowInsecureEndpointForTest || options.tlsOptions?.ca !== undefined)) {
    throw new RelayFailure("InvalidRelayEndpoint");
  }
  const insecure = options.allowInsecureEndpointForTest === true;
  const origin = endpoint(input.relayOrigin, insecure);
  const url = options.endpointOverride === undefined ? origin : endpoint(options.endpointOverride, insecure);
  let proxy: URL | undefined;
  try {
    proxy = input.proxyUrl === undefined ? resolveHttpProxyUrlForTarget(url) : new URL(input.proxyUrl);
  } catch (error) {
    const unsupported = error instanceof Error && error.message.startsWith("Unsupported proxy protocol");
    throw new RelayFailure(unsupported ? "UnsupportedProxyProtocol" : "InvalidProxyUrl");
  }
  if (proxy && !["http:", "https:"].includes(proxy.protocol)) throw new RelayFailure("UnsupportedProxyProtocol");
  if (proxy && (proxy.pathname !== "/" || proxy.search || proxy.hash || proxy.port === "0")) throw new RelayFailure("InvalidProxyUrl");
  if (url.protocol === "http:" && proxy && !isLoopbackHost(proxy.hostname)) throw new RelayFailure("InvalidRelayEndpoint");
  return { url, proxy };
}

function retryAfter(value: string | undefined, now: number): number | undefined {
  if (!value) return;
  const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  if (!Number.isNaN(ms)) return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(ms)));
}

function readReply(raw: Buffer, response: http.IncomingMessage, now: number): ApnsRelaySendResult {
  let json: unknown;
  try { json = JSON.parse(raw.toString("utf8")); } catch { /* An intermediary may return plain text. */ }
  const receipt = PushRelaySendResponseSchema.safeParse(json);
  let result: ApnsRelaySendResult;
  if (receipt.success) {
    const { ok, status, reason } = receipt.data;
    result = receipt.data;
    if (!ok && (reason === "ApnsDeliveryUnknown" || (gatewayStatuses.has(status) && !apnsRejectionReasons.has(reason ?? "")))) {
      result.uncertain = true;
    }
  } else {
    const status = response.statusCode!;
    const error = PushRelayErrorResponseSchema.safeParse(json);
    result = error.success ? { ok: false, status, reason: error.data.code, retryAfterMs: error.data.retryAfterMs }
      : { ok: false, status, reason: "RelayRejected", ...(status >= 200 && status < 300 && { uncertain: true }) };
    if (gatewayStatuses.has(status) && error.success && error.data.code === "apns_transport_error") result.uncertain = true;
  }
  const header = retryAfter(response.headers["retry-after"], now);
  if (header !== undefined) result.retryAfterMs = Math.max(result.retryAfterMs ?? 0, header);
  return result;
}

function socketAddress(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return { host, port: Number(url.port || (url.protocol === "https:" ? 443 : 80)), servername: net.isIP(host) ? "" : host };
}

function connectTunnel(proxy: URL, url: URL, ca: tls.ConnectionOptions["ca"], now: () => number,
  ready: (socket: net.Socket) => void, fail: (error: unknown) => void): http.ClientRequest {
  const authority = `${url.hostname}:${socketAddress(url).port}`;
  const headers: Record<string, string> = { host: authority };
  if (proxy.username || proxy.password) {
    try {
      const credentials = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
      headers["proxy-authorization"] = "Basic " + Buffer.from(credentials).toString("base64");
    } catch { throw new RelayFailure("InvalidProxyUrl"); }
  }
  const client = proxy.protocol === "https:" ? https : http;
  const request = client.request({
    ...socketAddress(proxy), method: "CONNECT", path: authority, headers, agent: false,
    ca, rejectUnauthorized: true, maxHeaderSize: MAX_RESPONSE_BYTES,
  });
  request.on("error", fail);
  request.once("connect", (response, socket, head) => {
    if (response.statusCode !== 200) {
      socket.destroy();
      const temporary = [502, 503, 504].includes(response.statusCode!);
      fail(new RelayFailure(response.statusCode === 407 ? "ProxyAuthenticationRequired" : "ProxyConnectFailed",
        temporary, retryAfter(response.headers["retry-after"], now())));
      return;
    }
    if (head.length) socket.unshift(head);
    ready(socket);
  });
  request.end();
  return request;
}

interface Attempt {
  result: ApnsRelaySendResult;
  retryable: boolean;
}

function post(target: ReturnType<typeof resolveTarget>, body: Buffer, options: ApnsRelaySendOptions,
  signal: AbortSignal, gate: () => string | undefined, now: () => number, deadline: number): Promise<Attempt> {
  return new Promise(resolve => {
    let tunnel: net.Socket | undefined;
    let socket: net.Socket | undefined;
    let request: http.ClientRequest | undefined;
    let received: http.IncomingMessage | undefined;
    let baseline: number | undefined;
    let wrote = false;
    let settled = false;
    const { url, proxy } = target;
    const secure = url.protocol === "https:";
    const ca = options.tlsOptions?.ca;
    function finish(result: ApnsRelaySendResult, retryable = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      request?.destroy();
      socket?.destroy();
      tunnel?.destroy();
      resolve({ result, retryable });
    }
    function fail(error: unknown) {
      const failure = connectionFailure(error);
      const uncertain = wrote || (baseline !== undefined && socket !== undefined && socket.bytesWritten > baseline);
      finish({
        ok: false, reason: failure.reason, ...(uncertain && { uncertain: true }),
        ...(failure.retryAfterMs !== undefined && { retryAfterMs: failure.retryAfterMs }),
      }, !uncertain && failure.retryable);
    }
    const closed = () => fail(new RelayFailure("RelayConnectionClosed", true));
    const abort = () => fail(new RelayFailure("DispatchSuppressed"));
    const ioTimeout = options.ioTimeoutMs ?? 10_000;
    const timer = setTimeout(() => fail(now() > deadline
      ? new RelayFailure("EventExpired") : new RelayFailure("RelayRequestTimeout", true)), ioTimeout);
    timer.unref();

    function handleResponse(response: http.IncomingMessage) {
      received = response;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", fail).once("aborted", closed);
      if (Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) { fail(new RelayFailure("RelayRejected")); return; }
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) fail(new RelayFailure("RelayRejected"));
        else chunks.push(chunk);
      });
      response.once("end", () => {
        if (!response.complete) { closed(); return; }
        const result = readReply(Buffer.concat(chunks), response, now());
        finish(result, !result.ok && !result.uncertain && retryStatuses.has(result.status!));
      });
    }
    function sendPost() {
      if (settled) return;
      const destination = socket!;
      try {
        const message = (secure ? https : http).request(new URL("/v1/push", url), {
          method: "POST", maxHeaderSize: MAX_RESPONSE_BYTES, createConnection: () => destination,
          headers: { host: url.host, accept: "application/json", "content-type": "application/json; charset=utf-8", "content-length": body.length },
        }, handleResponse);
        request = message;
        message.on("error", fail);
        message.once("close", () => { if (!received?.complete) closed(); });
        message.once("finish", () => { wrote = true; });
        message.once("socket", () => {
          if (settled) return;
          try {
            const stopped = gate();
            if (stopped) { fail(new RelayFailure(stopped)); return; }
            if (destination.destroyed || !destination.writable) { closed(); return; }
            if (!secure && destination.remoteAddress && !isLoopbackHost(destination.remoteAddress)) {
              fail(new RelayFailure("InvalidRelayEndpoint")); return;
            }
            // Measure only on the verified destination stream, after CONNECT and the TLS handshake.
            baseline = destination.bytesWritten;
            message.end(body);
            wrote ||= destination.bytesWritten > baseline;
          } catch (error) { fail(error); }
        });
      } catch (error) { fail(error); }
    }
    function connectTarget(upstream?: net.Socket) {
      if (settled) { upstream?.destroy(); return; }
      tunnel = upstream;
      try {
        const address = socketAddress(url);
        socket = secure ? tls.connect({ ...address, socket: upstream, ca, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] })
          : upstream ?? net.connect(address);
        socket.on("error", fail);
        if (!secure && upstream) { sendPost(); return; }
        socket.once("close", closed);
        socket.once(secure ? "secureConnect" : "connect", () => {
          socket!.off("close", closed);
          sendPost();
        });
      } catch (error) { fail(error); }
    }
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    try {
      if (proxy) request = connectTunnel(proxy, url, ca, now, connectTarget, fail);
      else connectTarget();
    } catch (error) { fail(error); }
  });
}

function opensCircuit(result: ApnsRelaySendResult): boolean {
  return (result.status === 403 && (result.reason === "InvalidProviderToken" || result.reason === "MissingProviderToken")) ||
    (result.status === 503 && circuitReasons.has(result.reason ?? ""));
}

async function backoff(ms: number, signal: AbortSignal, sleep?: ApnsRelaySendOptions["sleep"]) {
  if (!sleep) { await delay(ms, undefined, { signal, ref: false }); return; }
  signal.throwIfAborted();
  let abort!: () => void;
  const canceled = new Promise<void>(resolve => { abort = resolve; });
  signal.addEventListener("abort", abort, { once: true });
  try { await Promise.race([canceled, sleep(ms, signal)]); }
  finally { signal.removeEventListener("abort", abort); }
}

export class ApnsRelaySender {
  readonly #options: ApnsRelaySendOptions;
  readonly #now: () => number;
  #active = new AbortController();
  #generation = 0;
  #breakerUntil = 0;
  #closed = false;

  constructor(options: ApnsRelaySendOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  rotate(generation: number): void {
    if (this.#closed || generation <= this.#generation) return;
    this.#generation = generation;
    this.#breakerUntil = 0;
    const previous = this.#active;
    this.#active = new AbortController();
    previous.abort();
  }

  close(): void {
    this.#closed = true;
    this.#active.abort();
  }

  async send(input: ApnsRelaySendInput): Promise<ApnsRelaySendResult> {
    const generation = input.generation ?? this.#generation;
    this.rotate(generation);
    const signal = this.#active.signal;
    const deadline = Math.min(this.#now(), input.createdAt) + EVENT_TTL;
    const gate = () => {
      if (this.#closed || signal.aborted || generation !== this.#generation || input.shouldSend?.() === false) return "DispatchSuppressed";
      if (this.#now() > deadline) return "EventExpired";
      if (this.#now() < this.#breakerUntil) return "RelayCircuitOpen";
    };
    try {
      const stopped = gate();
      if (stopped) return { ok: false, reason: stopped };
      const target = resolveTarget(input, this.#options);
      const parsed = PushRelaySendRequestSchema.safeParse(input.request);
      if (!parsed.success || !Number.isFinite(input.createdAt)) return { ok: false, reason: "InvalidRelayRequest" };
      if (estimateRelayApnsBytes(parsed.data, parsed.data.enc) > APNS_MAX_PAYLOAD_BYTES) return { ok: false, reason: "PayloadTooLarge" };
      const body = Buffer.from(JSON.stringify(parsed.data));
      for (let retry = 0; ; retry++) {
        const { result, retryable } = await post(target, body, this.#options, signal, gate, this.#now, deadline);
        if (opensCircuit(result)) {
          if (!signal.aborted && generation === this.#generation) this.#breakerUntil = this.#now() + 60_000;
          return result;
        }
        if (!retryable || retry >= 2) return result;
        const wait = Math.max((result.status === 429 ? 2000 : 1000) * 4 ** retry, result.retryAfterMs ?? 0);
        const canceled = gate();
        if (canceled) return { ok: false, reason: canceled };
        if (this.#now() + wait > deadline) return { ok: false, reason: "EventExpired" };
        await backoff(wait, signal, this.#options.sleep);
        const next = gate();
        if (next) return { ok: false, reason: next };
      }
    } catch (error) {
      return { ok: false, reason: signal.aborted ? "DispatchSuppressed" : error instanceof RelayFailure ? error.reason : "RelaySendFailed" };
    }
  }
}
