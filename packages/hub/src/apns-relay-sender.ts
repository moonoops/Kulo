import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import {
  APNS_MAX_PAYLOAD_BYTES, PushRelayErrorResponseSchema, PushRelayOriginSchema,
  PushRelaySendRequestSchema, PushRelaySendResponseSchema, type PushRelaySendRequest,
} from "@kulo/protocol";
import { estimateRelayApnsBytes } from "./apns-e2ee.js";
import { compact } from "./core/validation.js";
import { isLoopbackHost } from "./net-policy.js";
import { proxyBasicAuth, raceAbort, stripBrackets } from "./push-vault-store.js";

export interface ApnsRelaySendOptions {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  tlsOptions?: Pick<tls.ConnectionOptions, "ca">;
  ioTimeoutMs?: number;
  endpointOverride?: string;
  allowInsecureEndpointForTest?: boolean;
}
export interface ApnsRelaySendInput {
  relayOrigin: string; request: PushRelaySendRequest; createdAt: number;
  generation?: number; proxyUrl?: string; shouldSend?: () => boolean;
}
export interface ApnsRelaySendResult {
  ok: boolean; status?: number; reason?: string; apnsId?: string;
  timestamp?: number; retryAfterMs?: number; uncertain?: true;
}

const EVENT_TTL = 300_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const RETRY_STATUSES = new Set([429, 500, 503]);
const GATEWAY_STATUSES = new Set([502, 504]);
const APNS_REJECTIONS = new Set([
  "BadCertificate", "BadCertificateEnvironment", "BadCollapseId", "BadDeviceToken", "BadEnvironmentKeyIdInToken",
  "BadExpirationDate", "BadMessageId", "BadPath", "BadPriority", "BadTopic", "DeviceTokenNotForTopic",
  "DuplicateHeaders", "ExpiredProviderToken", "ExpiredToken", "Forbidden", "IdleTimeout", "InternalServerError",
  "InvalidProviderToken", "InvalidPushType", "MethodNotAllowed", "MissingDeviceToken", "MissingProviderToken",
  "MissingTopic", "PayloadEmpty", "PayloadTooLarge", "ServiceUnavailable", "Shutdown", "TooManyProviderTokenUpdates",
  "TooManyRequests", "TopicDisallowed", "Unregistered", "UnrelatedKeyIdInToken",
]);
const CIRCUIT_REASONS = new Set(["provider_circuit_open", "ProviderCircuitOpen", "apns_circuit_open"]);
const TEMP_NET = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);
const CLOSED_NET = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE"]);

class RelayFailure extends Error {
  constructor(readonly reason: string, readonly retryable = false, readonly retryAfterMs?: number) { super(reason); }
}

function classifyError(error: unknown): RelayFailure {
  if (error instanceof RelayFailure) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return new RelayFailure("TlsVerificationFailed");
  if (code === "EPROTO" || /^ERR_(SSL|TLS)_/.test(code)) return new RelayFailure("TlsHandshakeFailed");
  if (code === "ETIMEDOUT") return new RelayFailure("RelayRequestTimeout", true);
  if (CLOSED_NET.has(code)) return new RelayFailure("RelayConnectionClosed", true);
  return new RelayFailure("RelayConnectionFailed", TEMP_NET.has(code));
}

function parseEndpoint(value: string, insecure: boolean): URL {
  if (PushRelayOriginSchema.safeParse(value).success) return new URL(value);
  if (insecure && URL.canParse(value)) {
    const u = new URL(value);
    if (u.protocol === "http:" && u.origin === value && u.port !== "0" && isLoopbackHost(u.hostname)) return u;
  }
  throw new RelayFailure("InvalidRelayEndpoint");
}

function resolveTarget(input: ApnsRelaySendInput, opts: ApnsRelaySendOptions) {
  if (process.env.NODE_ENV === "production" &&
      (opts.endpointOverride !== undefined || opts.allowInsecureEndpointForTest || opts.tlsOptions?.ca !== undefined)) {
    throw new RelayFailure("InvalidRelayEndpoint");
  }
  const insecure = opts.allowInsecureEndpointForTest === true;
  const origin = parseEndpoint(input.relayOrigin, insecure);
  const url = opts.endpointOverride === undefined ? origin : parseEndpoint(opts.endpointOverride, insecure);
  let proxy: URL | undefined;
  try { proxy = input.proxyUrl === undefined ? resolveHttpProxyUrlForTarget(url) : new URL(input.proxyUrl); }
  catch (err) {
    throw new RelayFailure(err instanceof Error && err.message.startsWith("Unsupported proxy protocol")
      ? "UnsupportedProxyProtocol" : "InvalidProxyUrl");
  }
  if (proxy && !["http:", "https:"].includes(proxy.protocol)) throw new RelayFailure("UnsupportedProxyProtocol");
  if (proxy && (proxy.pathname !== "/" || proxy.search || proxy.hash || proxy.port === "0")) throw new RelayFailure("InvalidProxyUrl");
  if (url.protocol === "http:" && proxy && !isLoopbackHost(proxy.hostname)) throw new RelayFailure("InvalidRelayEndpoint");
  return { url, proxy };
}

function parseRetryAfter(val: string | undefined, now: number): number | undefined {
  if (!val) return;
  const ms = /^\d+(?:\.\d+)?$/.test(val) ? Number(val) * 1000 : Date.parse(val) - now;
  if (!Number.isNaN(ms)) return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(ms)));
}

function readReply(raw: Buffer, res: http.IncomingMessage, now: number): ApnsRelaySendResult {
  let json: unknown;
  try { json = JSON.parse(raw.toString("utf8")); } catch { /* Plain text intermediary response. */ }
  const receipt = PushRelaySendResponseSchema.safeParse(json);
  let result: ApnsRelaySendResult;
  if (receipt.success) {
    result = receipt.data;
    if (!result.ok && (result.reason === "ApnsDeliveryUnknown" ||
        (GATEWAY_STATUSES.has(result.status!) && !APNS_REJECTIONS.has(result.reason ?? "")))) result.uncertain = true;
  } else {
    const status = res.statusCode!, err = PushRelayErrorResponseSchema.safeParse(json);
    result = err.success
      ? { ok: false, status, reason: err.data.code, retryAfterMs: err.data.retryAfterMs }
      : compact({ ok: false as const, status, reason: "RelayRejected", uncertain: status >= 200 && status < 300 ? (true as const) : undefined });
    if (GATEWAY_STATUSES.has(status) && err.success && err.data.code === "apns_transport_error") result.uncertain = true;
  }
  const hdr = parseRetryAfter(res.headers["retry-after"], now);
  if (hdr !== undefined) result.retryAfterMs = Math.max(result.retryAfterMs ?? 0, hdr);
  return result;
}

const socketAddr = (u: URL) => {
  const host = stripBrackets(u.hostname);
  return { host, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)), servername: net.isIP(host) ? "" : host };
};

function connectTunnel(
  proxy: URL, url: URL, ca: tls.ConnectionOptions["ca"], now: () => number,
  ready: (s: net.Socket) => void, fail: (e: unknown) => void,
): http.ClientRequest {
  const authority = `${url.hostname}:${socketAddr(url).port}`;
  const headers: Record<string, string> = { host: authority };
  try { const auth = proxyBasicAuth(proxy); if (auth) headers["proxy-authorization"] = auth; }
  catch { throw new RelayFailure("InvalidProxyUrl"); }
  const req = (proxy.protocol === "https:" ? https : http).request({
    ...socketAddr(proxy), method: "CONNECT", path: authority, headers, agent: false,
    ca, rejectUnauthorized: true, maxHeaderSize: MAX_RESPONSE_BYTES,
  });
  req.on("error", fail).once("connect", (res, sock, head) => {
    if (res.statusCode !== 200) {
      sock.destroy();
      fail(new RelayFailure(res.statusCode === 407 ? "ProxyAuthenticationRequired" : "ProxyConnectFailed",
        [502, 503, 504].includes(res.statusCode!), parseRetryAfter(res.headers["retry-after"], now())));
      return;
    }
    if (head.length) sock.unshift(head);
    ready(sock);
  });
  req.end();
  return req;
}

function postRelay(
  target: ReturnType<typeof resolveTarget>, body: Buffer, opts: ApnsRelaySendOptions,
  signal: AbortSignal, gate: () => string | undefined, now: () => number, deadline: number,
): Promise<{ result: ApnsRelaySendResult; retryable: boolean }> {
  return new Promise((resolve) => {
    let tunnel: net.Socket | undefined, socket: net.Socket | undefined, req: http.ClientRequest | undefined;
    let received: http.IncomingMessage | undefined, baseline: number | undefined, wrote = false, settled = false;
    const { url, proxy } = target, secure = url.protocol === "https:", ca = opts.tlsOptions?.ca;
    const finish = (result: ApnsRelaySendResult, retryable = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener("abort", onAbort);
      req?.destroy(); socket?.destroy(); tunnel?.destroy();
      resolve({ result, retryable });
    };
    const fail = (err: unknown) => {
      const f = classifyError(err);
      const uncertain = wrote || (baseline !== undefined && socket !== undefined && socket.bytesWritten > baseline);
      finish(compact({ ok: false as const, reason: f.reason, uncertain: uncertain ? (true as const) : undefined, retryAfterMs: f.retryAfterMs }), !uncertain && f.retryable);
    };
    const closed = () => fail(new RelayFailure("RelayConnectionClosed", true));
    const onAbort = () => fail(new RelayFailure("DispatchSuppressed"));
    const timer = setTimeout(() => fail(new RelayFailure(now() > deadline ? "EventExpired" : "RelayRequestTimeout", now() <= deadline)), opts.ioTimeoutMs ?? 10_000);
    timer.unref();

    const onResponse = (res: http.IncomingMessage) => {
      received = res; const chunks: Buffer[] = []; let size = 0;
      res.on("error", fail).once("aborted", closed);
      if (Number(res.headers["content-length"]) > MAX_RESPONSE_BYTES) return fail(new RelayFailure("RelayRejected"));
      res.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > MAX_RESPONSE_BYTES) fail(new RelayFailure("RelayRejected"));
        else chunks.push(chunk);
      }).once("end", () => {
        if (!res.complete) return closed();
        const result = readReply(Buffer.concat(chunks), res, now());
        finish(result, !result.ok && !result.uncertain && RETRY_STATUSES.has(result.status!));
      });
    };

    const sendPost = () => {
      if (settled) return;
      const dst = socket!;
      try {
        const msg = (secure ? https : http).request(new URL("/v1/push", url), {
          method: "POST", maxHeaderSize: MAX_RESPONSE_BYTES, createConnection: () => dst,
          headers: { host: url.host, accept: "application/json", "content-type": "application/json; charset=utf-8", "content-length": body.length },
        }, onResponse);
        req = msg;
        msg.on("error", fail).once("close", () => { if (!received?.complete) closed(); }).once("finish", () => { wrote = true; });
        msg.once("socket", () => {
          if (settled) return;
          try {
            const stopped = gate();
            if (stopped) return fail(new RelayFailure(stopped));
            if (dst.destroyed || !dst.writable) return closed();
            if (!secure && dst.remoteAddress && !isLoopbackHost(dst.remoteAddress)) return fail(new RelayFailure("InvalidRelayEndpoint"));
            baseline = dst.bytesWritten;
            msg.end(body);
            wrote ||= dst.bytesWritten > baseline;
          } catch (err) { fail(err); }
        });
      } catch (err) { fail(err); }
    };

    const connectTarget = (upstream?: net.Socket) => {
      if (settled) { upstream?.destroy(); return; }
      tunnel = upstream;
      try {
        const addr = socketAddr(url);
        socket = secure ? tls.connect({ ...addr, socket: upstream, ca, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] }) : (upstream ?? net.connect(addr));
        socket.on("error", fail);
        if (!secure && upstream) return sendPost();
        socket.once("close", closed).once(secure ? "secureConnect" : "connect", () => { socket!.off("close", closed); sendPost(); });
      } catch (err) { fail(err); }
    };

    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) return onAbort();
    try { if (proxy) req = connectTunnel(proxy, url, ca, now, connectTarget, fail); else connectTarget(); }
    catch (err) { fail(err); }
  });
}

const sleepAbortable = (ms: number, signal: AbortSignal, sleep?: ApnsRelaySendOptions["sleep"]): Promise<void> =>
  sleep ? raceAbort(() => sleep(ms, signal), signal, () => undefined) : delay(ms, undefined, { signal, ref: false });

export class ApnsRelaySender {
  readonly #options: ApnsRelaySendOptions;
  readonly #now: () => number;
  #active = new AbortController();
  #generation = 0;
  #breakerUntil = 0;
  #closed = false;

  constructor(options: ApnsRelaySendOptions = {}) { this.#options = options; this.#now = options.now ?? Date.now; }

  rotate(generation: number): void {
    if (this.#closed || generation <= this.#generation) return;
    this.#generation = generation; this.#breakerUntil = 0;
    const prev = this.#active; this.#active = new AbortController(); prev.abort();
  }

  close(): void { this.#closed = true; this.#active.abort(); }

  async send(input: ApnsRelaySendInput): Promise<ApnsRelaySendResult> {
    const generation = input.generation ?? this.#generation;
    this.rotate(generation);
    const signal = this.#active.signal, deadline = Math.min(this.#now(), input.createdAt) + EVENT_TTL;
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
        const { result, retryable } = await postRelay(target, body, this.#options, signal, gate, this.#now, deadline);
        const opensCircuit = (result.status === 403 && (result.reason === "InvalidProviderToken" || result.reason === "MissingProviderToken")) ||
          (result.status === 503 && CIRCUIT_REASONS.has(result.reason ?? ""));
        if (opensCircuit) {
          if (!signal.aborted && generation === this.#generation) this.#breakerUntil = this.#now() + 60_000;
          return result;
        }
        if (!retryable || retry >= 2) return result;
        const wait = Math.max((result.status === 429 ? 2000 : 1000) * 4 ** retry, result.retryAfterMs ?? 0);
        const canceled = gate();
        if (canceled) return { ok: false, reason: canceled };
        if (this.#now() + wait > deadline) return { ok: false, reason: "EventExpired" };
        await sleepAbortable(wait, signal, this.#options.sleep);
        const next = gate();
        if (next) return { ok: false, reason: next };
      }
    } catch (err) {
      return { ok: false, reason: signal.aborted ? "DispatchSuppressed" : err instanceof RelayFailure ? err.reason : "RelaySendFailed" };
    }
  }
}
