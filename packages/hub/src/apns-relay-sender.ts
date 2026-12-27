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
  now?: () => number; sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  tlsOptions?: Pick<tls.ConnectionOptions, "ca">; ioTimeoutMs?: number;
  endpointOverride?: string; allowInsecureEndpointForTest?: boolean;
}
export interface ApnsRelaySendInput {
  relayOrigin: string; request: PushRelaySendRequest; createdAt: number;
  generation?: number; proxyUrl?: string; shouldSend?: () => boolean;
  authorize?: () => Promise<boolean>;
  shouldRetry?: () => boolean;
}
export interface ApnsRelaySendResult {
  ok: boolean; status?: number; reason?: string; apnsId?: string;
  timestamp?: number; retryAfterMs?: number; uncertain?: true;
}

const TTL = 300_000, MAX_RES = 16 * 1024;
const RETRY_ST = new Set([429, 500, 503]), GW_ST = new Set([502, 504]);
const APNS_REJ = new Set("BadCertificate BadCertificateEnvironment BadCollapseId BadDeviceToken BadEnvironmentKeyIdInToken BadExpirationDate BadMessageId BadPath BadPriority BadTopic DeviceTokenNotForTopic DuplicateHeaders ExpiredProviderToken ExpiredToken Forbidden IdleTimeout InternalServerError InvalidProviderToken InvalidPushType MethodNotAllowed MissingDeviceToken MissingProviderToken MissingTopic PayloadEmpty PayloadTooLarge ServiceUnavailable Shutdown TooManyProviderTokenUpdates TooManyRequests TopicDisallowed Unregistered UnrelatedKeyIdInToken".split(" "));
const CIRCUIT = new Set(["provider_circuit_open", "ProviderCircuitOpen", "apns_circuit_open"]);
const TEMP_NET = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"]);
const CLOSED_NET = new Set(["ECONNRESET", "ECONNABORTED", "EPIPE", "ERR_STREAM_PREMATURE_CLOSE"]);

class RelayErr extends Error {
  constructor(readonly reason: string, readonly retryable = false, readonly retryAfterMs?: number) { super(reason); }
}

function classifyErr(err: unknown): RelayErr {
  if (err instanceof RelayErr) return err;
  const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return new RelayErr("TlsVerificationFailed");
  if (code === "EPROTO" || /^ERR_(SSL|TLS)_/.test(code)) return new RelayErr("TlsHandshakeFailed");
  if (code === "ETIMEDOUT") return new RelayErr("RelayRequestTimeout", true);
  if (CLOSED_NET.has(code)) return new RelayErr("RelayConnectionClosed", true);
  return new RelayErr("RelayConnectionFailed", TEMP_NET.has(code));
}

function parseUrl(val: string, insecure: boolean): URL {
  if (PushRelayOriginSchema.safeParse(val).success) return new URL(val);
  if (insecure && URL.canParse(val)) {
    const u = new URL(val);
    if (u.protocol === "http:" && u.origin === val && u.port !== "0" && isLoopbackHost(u.hostname)) return u;
  }
  throw new RelayErr("InvalidRelayEndpoint");
}

function resolveTarget(input: ApnsRelaySendInput, opts: ApnsRelaySendOptions) {
  if (process.env.NODE_ENV === "production" && (opts.endpointOverride !== undefined || opts.allowInsecureEndpointForTest || opts.tlsOptions?.ca !== undefined)) {
    throw new RelayErr("InvalidRelayEndpoint");
  }
  const insecure = opts.allowInsecureEndpointForTest === true;
  const origin = parseUrl(input.relayOrigin, insecure);
  const url = opts.endpointOverride === undefined ? origin : parseUrl(opts.endpointOverride, insecure);
  let proxy: URL | undefined;
  try { proxy = input.proxyUrl === undefined ? resolveHttpProxyUrlForTarget(url) : new URL(input.proxyUrl); }
  catch (e) { throw new RelayErr(e instanceof Error && e.message.startsWith("Unsupported proxy protocol") ? "UnsupportedProxyProtocol" : "InvalidProxyUrl"); }
  if (proxy && proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new RelayErr("UnsupportedProxyProtocol");
  if (proxy && (proxy.pathname !== "/" || proxy.search || proxy.hash || proxy.port === "0")) throw new RelayErr("InvalidProxyUrl");
  if (url.protocol === "http:" && proxy && !isLoopbackHost(proxy.hostname)) throw new RelayErr("InvalidRelayEndpoint");
  return { url, proxy };
}

function retryAfter(val: string | undefined, now: number) {
  if (!val) return;
  const ms = /^\d+(?:\.\d+)?$/.test(val) ? Number(val) * 1000 : Date.parse(val) - now;
  if (!Number.isNaN(ms)) return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(ms)));
}

function readReply(raw: Buffer, res: http.IncomingMessage, now: number): ApnsRelaySendResult {
  let json: unknown;
  try { json = JSON.parse(raw.toString("utf8")); } catch { /* Non-JSON intermediary body. */ }
  const rec = PushRelaySendResponseSchema.safeParse(json);
  let out: ApnsRelaySendResult;
  if (rec.success) {
    out = rec.data;
    if (!out.ok && (out.reason === "ApnsDeliveryUnknown" || (GW_ST.has(out.status!) && !APNS_REJ.has(out.reason ?? "")))) out.uncertain = true;
  } else {
    const status = res.statusCode!, err = PushRelayErrorResponseSchema.safeParse(json);
    out = err.success ? { ok: false, status, reason: err.data.code, retryAfterMs: err.data.retryAfterMs }
      : compact({ ok: false as const, status, reason: "RelayRejected", uncertain: status >= 200 && status < 300 ? (true as const) : undefined });
    if (GW_ST.has(status) && err.success && err.data.code === "apns_transport_error") out.uncertain = true;
  }
  const hdr = retryAfter(res.headers["retry-after"], now);
  if (hdr !== undefined) out.retryAfterMs = Math.max(out.retryAfterMs ?? 0, hdr);
  return out;
}

const addrOf = (u: URL) => {
  const host = stripBrackets(u.hostname);
  return { host, port: Number(u.port || (u.protocol === "https:" ? 443 : 80)), servername: net.isIP(host) ? "" : host };
};

function postRelay(
  { url, proxy }: { url: URL; proxy?: URL }, body: Buffer, opts: ApnsRelaySendOptions,
  signal: AbortSignal, gate: () => string | undefined, now: () => number, deadline: number, authorize?: ApnsRelaySendInput["authorize"],
): Promise<{ result: ApnsRelaySendResult; retryable: boolean }> {
  return new Promise((resolve) => {
    let tunnel: net.Socket | undefined, sock: net.Socket | undefined, req: http.ClientRequest | undefined;
    let received: http.IncomingMessage | undefined, baseBytes: number | undefined, wrote = false, settled = false;
    const secure = url.protocol === "https:", ca = opts.tlsOptions?.ca;
    const finish = (result: ApnsRelaySendResult, retryable = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal.removeEventListener("abort", onAbort);
      req?.destroy(); sock?.destroy(); tunnel?.destroy(); resolve({ result, retryable });
    };
    const fail = (err: unknown) => {
      const f = classifyErr(err), unc = wrote || (baseBytes !== undefined && sock !== undefined && sock.bytesWritten > baseBytes);
      finish(compact({ ok: false as const, reason: f.reason, uncertain: unc ? (true as const) : undefined, retryAfterMs: f.retryAfterMs }), !unc && f.retryable);
    };
    const closed = () => fail(new RelayErr("RelayConnectionClosed", true));
    const onAbort = () => fail(new RelayErr("DispatchSuppressed"));
    const timer = setTimeout(() => fail(new RelayErr(now() > deadline ? "EventExpired" : "RelayRequestTimeout", now() <= deadline)), opts.ioTimeoutMs ?? 10_000).unref();

    const onRes = (res: http.IncomingMessage) => {
      received = res; const chunks: Buffer[] = []; let n = 0;
      res.on("error", fail).once("aborted", closed);
      if (Number(res.headers["content-length"]) > MAX_RES) return fail(new RelayErr("RelayRejected"));
      res.on("data", (c: Buffer) => { if ((n += c.length) > MAX_RES) fail(new RelayErr("RelayRejected")); else chunks.push(c); })
        .once("end", () => {
          if (!res.complete) return closed();
          const result = readReply(Buffer.concat(chunks), res, now());
          finish(result, !result.ok && !result.uncertain && RETRY_ST.has(result.status!));
        });
    };

    const sendPost = () => {
      if (settled) return;
      const dst = sock!;
      try {
        req = (secure ? https : http).request(new URL("/v1/push", url), {
          method: "POST", maxHeaderSize: MAX_RES, createConnection: () => dst,
          headers: { host: url.host, accept: "application/json", "content-type": "application/json; charset=utf-8", "content-length": body.length },
        }, onRes).on("error", fail).once("close", () => { if (!received?.complete) closed(); }).once("finish", () => { wrote = true; });
        req.once("socket", async () => {
          if (settled) return;
          try {
            if (authorize && !await authorize()) return fail(new RelayErr("DispatchSuppressed"));
            if (settled) return;
            const stop = gate();
            if (stop) return fail(new RelayErr(stop));
            if (dst.destroyed || !dst.writable) return closed();
            if (!secure && dst.remoteAddress && !isLoopbackHost(dst.remoteAddress)) return fail(new RelayErr("InvalidRelayEndpoint"));
            baseBytes = dst.bytesWritten; req!.end(body); wrote ||= dst.bytesWritten > baseBytes;
          } catch (e) { fail(e); }
        });
      } catch (e) { fail(e); }
    };

    const connectTarget = (up?: net.Socket) => {
      if (settled) { up?.destroy(); return; }
      tunnel = up;
      try {
        const a = addrOf(url);
        sock = secure ? tls.connect({ ...a, socket: up, ca, rejectUnauthorized: true, ALPNProtocols: ["http/1.1"] }) : (up ?? net.connect(a));
        sock.on("error", fail);
        if (!secure && up) return sendPost();
        sock.once("close", closed).once(secure ? "secureConnect" : "connect", () => { sock!.off("close", closed); sendPost(); });
      } catch (e) { fail(e); }
    };

    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) return onAbort();
    try {
      if (!proxy) return connectTarget();
      const authority = `${url.hostname}:${addrOf(url).port}`, headers: Record<string, string> = { host: authority };
      try { const auth = proxyBasicAuth(proxy); if (auth) headers["proxy-authorization"] = auth; } catch { throw new RelayErr("InvalidProxyUrl"); }
      req = (proxy.protocol === "https:" ? https : http).request({
        ...addrOf(proxy), method: "CONNECT", path: authority, headers, agent: false, ca, rejectUnauthorized: true, maxHeaderSize: MAX_RES,
      }).on("error", fail).once("connect", (res, s, head) => {
        if (res.statusCode !== 200) {
          s.destroy();
          return fail(new RelayErr(res.statusCode === 407 ? "ProxyAuthenticationRequired" : "ProxyConnectFailed", [502, 503, 504].includes(res.statusCode!), retryAfter(res.headers["retry-after"], now())));
        }
        if (head.length) s.unshift(head);
        connectTarget(s);
      });
      req.end();
    } catch (e) { fail(e); }
  });
}

export class ApnsRelaySender {
  readonly #opts: ApnsRelaySendOptions;
  readonly #now: () => number;
  #active = new AbortController();
  #gen = 0; #breakerUntil = 0; #closed = false;

  constructor(options: ApnsRelaySendOptions = {}) { this.#opts = options; this.#now = options.now ?? Date.now; }
  rotate(gen: number): void {
    if (this.#closed || gen <= this.#gen) return;
    this.#gen = gen; this.#breakerUntil = 0;
    const prev = this.#active; this.#active = new AbortController(); prev.abort();
  }
  close(): void { this.#closed = true; this.#active.abort(); }

  async send(input: ApnsRelaySendInput): Promise<ApnsRelaySendResult> {
    const gen = input.generation ?? this.#gen;
    this.rotate(gen);
    const expiration = input.request.expiration;
    const sig = this.#active.signal, deadline = Math.min(Math.min(this.#now(), input.createdAt) + TTL,
      expiration ? expiration * 1000 - 1 : Infinity);
    const gate = () => this.#closed || sig.aborted || gen !== this.#gen || input.shouldSend?.() === false ? "DispatchSuppressed"
      : this.#now() > deadline ? "EventExpired" : this.#now() < this.#breakerUntil ? "RelayCircuitOpen" : undefined;
    try {
      const stop = gate();
      if (stop) return { ok: false, reason: stop };
      const target = resolveTarget(input, this.#opts), p = PushRelaySendRequestSchema.safeParse(input.request);
      if (!p.success || !Number.isFinite(input.createdAt)) return { ok: false, reason: "InvalidRelayRequest" };
      if (estimateRelayApnsBytes(p.data, p.data.enc) > APNS_MAX_PAYLOAD_BYTES) return { ok: false, reason: "PayloadTooLarge" };
      const body = Buffer.from(JSON.stringify(p.data));
      for (let retry = 0; ; retry++) {
        const { result, retryable } = await postRelay(target, body, this.#opts, sig, gate, this.#now, deadline, input.authorize);
        if ((result.status === 403 && (result.reason === "InvalidProviderToken" || result.reason === "MissingProviderToken")) ||
            (result.status === 503 && CIRCUIT.has(result.reason ?? ""))) {
          if (!sig.aborted && gen === this.#gen) this.#breakerUntil = this.#now() + 60_000;
          return result;
        }
        if (!retryable || retry >= 2 || input.shouldRetry?.() === false) return result;
        const wait = Math.max((result.status === 429 ? 2000 : 1000) * 4 ** retry, result.retryAfterMs ?? 0);
        const canceled = gate();
        if (canceled) return { ok: false, reason: canceled };
        if (this.#now() + wait > deadline) return { ok: false, reason: "EventExpired" };
        const sleep = this.#opts.sleep;
        await (sleep ? raceAbort(() => sleep(wait, sig), sig, () => undefined) : delay(wait, undefined, { signal: sig, ref: false }));
        const next = gate();
        if (next) return { ok: false, reason: next };
      }
    } catch (e) { return { ok: false, reason: sig.aborted ? "DispatchSuppressed" : e instanceof RelayErr ? e.reason : "RelaySendFailed" }; }
  }
}
