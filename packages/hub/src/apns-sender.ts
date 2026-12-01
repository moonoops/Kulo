import { createHash, randomUUID, sign, type KeyObject } from "node:crypto";
import http2, { type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders } from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import {
  APNS_MAX_PAYLOAD_BYTES, ApnsAlertPayloadSchema, ApnsSilentBackgroundPayloadSchema,
  ApnsLiveActivityStartPayloadSchema, ApnsLiveActivityUpdatePayloadSchema, ApnsLiveActivityEndPayloadSchema,
  apnsBundleForPlatform, notificationCollapseId, type ApnsAlertPayload, type ApnsSilentBackgroundPayload, type ApnsEnvironment,
  type ApnsLiveActivityStartPayload, type ApnsLiveActivityUpdatePayload, type ApnsLiveActivityEndPayload,
} from "@kulo/protocol";

export interface ApnsCredentials {
  generation: number;
  keyId: string;
  teamId: string;
  bundleId: string;
  privateKey: KeyObject;
  proxyUrl?: string;
}

export type ApnsPayload = ApnsAlertPayload | ApnsSilentBackgroundPayload
  | ApnsLiveActivityStartPayload | ApnsLiveActivityUpdatePayload | ApnsLiveActivityEndPayload;

export interface ApnsSendRequest {
  token: string;
  /** Registered app topic. Older callers target the base iOS application. */
  bundleId?: string;
  environment: ApnsEnvironment;
  payload: ApnsPayload;
  collapseId: string;
  createdAt: number;
  /** Unix seconds. Zero requests immediate delivery without APNs storage. */
  expiration?: number;
  shouldSend?: () => boolean;
}

export interface ApnsSendResult {
  ok: boolean;
  status?: number;
  apnsId?: string;
  reason?: string;
  /** APNs reports the unregistration timestamp in milliseconds. */
  timestamp?: number;
}

interface ApnsSenderOptions {
  endpoints?: Partial<Record<ApnsEnvironment, string | readonly string[]>>;
  tlsOptions?: Pick<tls.ConnectionOptions, "ca">;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const TTL = 50 * 60_000;
const MAX_AGE = 5 * 60_000;
const IO_TIMEOUT = 10_000;
const ORIGINS = {
  sandbox: ["https://api.sandbox.push.apple.com:443", "https://api.sandbox.push.apple.com:2197"],
  production: ["https://api.push.apple.com:443", "https://api.push.apple.com:2197"],
};
const knownReasons = new Set([
  "Unregistered", "BadDeviceToken", "BadCollapseId", "DeviceTokenNotForTopic", "TopicDisallowed",
  "PayloadTooLarge", "ExpiredProviderToken", "InvalidProviderToken", "MissingProviderToken",
  "TooManyRequests", "TooManyProviderTokenUpdates", "InternalServerError", "ServiceUnavailable", "Shutdown",
  "BadTopic", "MissingTopic", "BadPriority", "BadExpirationDate", "BadMessageId", "BadPath",
  "InvalidPushType", "PayloadEmpty", "Forbidden", "ExpiredToken", "IdleTimeout", "MethodNotAllowed",
]);
const configErrors = new Set(["InvalidProviderToken", "MissingProviderToken"]);
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

class TransportFailure extends Error {
  constructor(readonly reason: string, readonly retryable = false, readonly tryNextPort = false) {
    super(reason);
  }
}

function connectionFailure(error: unknown): TransportFailure {
  if (error instanceof TransportFailure) return error;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return new TransportFailure("TlsVerificationFailed");
  if (code && /^ERR_(?:SSL|TLS)_/.test(code)) return new TransportFailure("TlsHandshakeFailed");
  if (code === "ERR_HTTP2_INVALID_HEADER_VALUE" || code === "ERR_INVALID_HTTP_TOKEN") return new TransportFailure("InvalidPushHeaders");
  return new TransportFailure("ApnsConnectionFailed", true,
    ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"].includes(code ?? ""));
}

function resolveProxy(origin: URL, explicit?: string): URL | undefined {
  let proxy: URL | undefined;
  try {
    proxy = explicit ? new URL(explicit) : resolveHttpProxyUrlForTarget(origin);
  } catch (error) {
    // The resolver includes the raw URL in some errors, potentially including credentials.
    const unsupported = error instanceof Error && error.message.startsWith("Unsupported proxy protocol");
    throw new TransportFailure(unsupported ? "UnsupportedProxyProtocol" : "InvalidProxyUrl");
  }
  if (proxy && !["http:", "https:"].includes(proxy.protocol)) throw new TransportFailure("UnsupportedProxyProtocol");
  if (proxy && (proxy.pathname !== "/" || proxy.search || proxy.hash)) throw new TransportFailure("InvalidProxyUrl");
  return proxy;
}

interface ApnsTarget { origin: URL; proxy?: URL; key: string }

function resolveTarget(value: string, environment: ApnsEnvironment, proxyUrl?: string): ApnsTarget {
  let origin: URL;
  try { origin = new URL(value); } catch { throw new TransportFailure("InvalidApnsEndpoint"); }
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new TransportFailure("InvalidApnsEndpoint");
  }
  const proxy = resolveProxy(origin, proxyUrl);
  const fingerprint = proxy ? createHash("sha256").update(proxy.href).digest("hex") : "direct";
  return { origin, proxy, key: `${environment}|${origin.origin}|${fingerprint}` };
}

function socketHost(url: URL): string { return url.hostname.replace(/^\[|\]$/g, ""); }

function connectTls(origin: URL, proxy: URL | undefined, tlsOptions: ApnsSenderOptions["tlsOptions"],
  signal: AbortSignal): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    let upstream: net.Socket | undefined;
    let target: tls.TLSSocket | undefined;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      for (const socket of [upstream, target]) {
        socket?.off("error", fail);
        socket?.off("close", onClose);
      }
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      upstream?.destroy();
      target?.destroy();
      reject(connectionFailure(error));
    };
    const onClose = () => fail(new TransportFailure("ApnsConnectionClosed", true));
    const aborted = () => fail(new TransportFailure("DispatchSuppressed"));
    const timer = setTimeout(() => fail(new TransportFailure("ApnsConnectionTimeout", true, true)), IO_TIMEOUT);
    timer.unref();
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) { aborted(); return; }

    const secureTarget = () => {
      try {
        const host = socketHost(origin);
        target = tls.connect({
          ...tlsOptions, rejectUnauthorized: true, host, port: Number(origin.port || 443), socket: upstream,
          servername: net.isIP(host) ? undefined : host, ALPNProtocols: ["h2"],
        });
        target.once("error", fail).once("close", onClose);
        target.once("secureConnect", () => {
          if (!target || settled) return;
          if (target.alpnProtocol !== "h2") { fail(new TransportFailure("Http2Required")); return; }
          settled = true;
          cleanup();
          resolve(target);
        });
      } catch (error) { fail(error); }
    };
    if (!proxy) { secureTarget(); return; }

    const authority = `${origin.hostname}:${origin.port || 443}`;
    try {
      let authHeader = "";
      if (proxy.username || proxy.password) {
        const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
        authHeader = `Proxy-Authorization: Basic ${auth}\r\n`;
      }
      const host = socketHost(proxy);
      const connect = () => upstream!.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authHeader}\r\n`);
      upstream = proxy.protocol === "https:"
        ? tls.connect({ ...tlsOptions, rejectUnauthorized: true, host, port: Number(proxy.port || 443),
          servername: net.isIP(host) ? undefined : host, ALPNProtocols: ["http/1.1"] }, connect)
        : net.connect({ host, port: Number(proxy.port || 80) }, connect);
      upstream.once("error", fail).once("close", onClose);
      let response = Buffer.alloc(0);
      const receive = (chunk: Buffer) => {
        response = Buffer.concat([response, chunk]);
        const end = response.indexOf("\r\n\r\n");
        if ((end < 0 ? response.length : end) > 16_384) { fail(new TransportFailure("InvalidProxyResponse")); return; }
        if (end < 0) return;
        const status = /^HTTP\/1\.[01] (\d{3})(?: [^\r\n]*)?\r\n/.exec(response.toString("latin1", 0, end + 2))?.[1];
        if (status !== "200") {
          const temporary = ["502", "503", "504"].includes(status ?? "");
          fail(new TransportFailure(status === "407" ? "ProxyAuthenticationRequired" : "ProxyConnectFailed", temporary, temporary));
          return;
        }
        upstream!.pause();
        upstream!.off("data", receive);
        const head = response.subarray(end + 4);
        if (head.length) upstream!.unshift(head);
        secureTarget();
      };
      upstream.on("data", receive);
    } catch (error) { fail(error instanceof URIError ? new TransportFailure("InvalidProxyUrl") : error); }
  });
}

/** Includes escaping, structure and routing metadata in the budget. Never shorten an identifier. */
export function fitApnsPayload(input: ApnsPayload): ApnsPayload {
  if (Buffer.byteLength(JSON.stringify(input), "utf8") <= APNS_MAX_PAYLOAD_BYTES) return input;
  const payload = structuredClone(input);
  const aps = payload.aps;
  const trim = (value: string, set: (text: string) => void) => {
    const total = Buffer.byteLength(JSON.stringify(payload), "utf8");
    if (total <= APNS_MAX_PAYLOAD_BYTES) return;
    const fieldBytes = Buffer.byteLength(JSON.stringify(value), "utf8") - 2;
    const available = APNS_MAX_PAYLOAD_BYTES - (total - fieldBytes);
    const ellipsisBytes = Buffer.byteLength("…");
    if (fieldBytes <= ellipsisBytes) return;
    let kept = "";
    let bytes = ellipsisBytes;
    for (const char of value) {
      bytes += Buffer.byteLength(JSON.stringify(char), "utf8") - 2;
      if (bytes > available) break;
      kept += char;
    }
    set(kept + "…");
  };
  if ("content-state" in aps) {
    const state = aps["content-state"];
    trim(state.summary, text => { state.summary = text; });
    if ("attributes" in aps) trim(aps.attributes.title, text => { aps.attributes.title = text; });
  }
  if ("alert" in aps && aps.alert) {
    const alert = aps.alert;
    trim(alert.body, text => { alert.body = text; });
    if ("subtitle" in alert && typeof alert.subtitle === "string") trim(alert.subtitle, text => { alert.subtitle = text; });
    trim(alert.title, text => { alert.title = text; });
  }
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > APNS_MAX_PAYLOAD_BYTES) throw new TransportFailure("PayloadTooLarge");
  return payload;
}

function prepare(request: ApnsSendRequest) {
  const { token, collapseId } = request;
  if (!/^(?:[a-f\d]{2})+$/.test(token)) throw new TransportFailure("InvalidDeviceToken");
  const kind = collapseId.startsWith("hub.") ? "hub" : collapseId.startsWith("blocked.") ? "blocked" : undefined;
  if (!kind) throw new TransportFailure("BadCollapseId");
  const headerId = notificationCollapseId(kind, collapseId.slice(kind.length + 1));
  let input = request.payload;
  if ("kulo" in input && "notificationId" in input.kulo) {
    if (input.kulo.collapseId !== collapseId) throw new TransportFailure("BadCollapseId");
    if (collapseId !== headerId) input = { ...input as ApnsAlertPayload, kulo: { ...input.kulo, collapseId: headerId } };
  }
  const payload = fitApnsPayload(input);
  const aps = payload.aps;
  const event = "event" in aps ? aps.event : undefined;
  const schema = event === "start" ? ApnsLiveActivityStartPayloadSchema : event === "update" ? ApnsLiveActivityUpdatePayloadSchema
    : event === "end" ? ApnsLiveActivityEndPayloadSchema : "alert" in aps ? ApnsAlertPayloadSchema : ApnsSilentBackgroundPayloadSchema;
  if (!schema.safeParse(payload).success) throw new TransportFailure("InvalidPushPayload");
  const pushType = event ? "liveactivity" : "alert" in aps ? "alert" : "background";
  const routine = "event" in aps && aps.event === "update" && !aps["content-state"].needsAttention;
  return { body: JSON.stringify(payload), pushType, priority: pushType === "background" || routine ? "5" : "10", headerId };
}

interface PoolEntry {
  key: string;
  ready: Promise<ClientHttp2Session>;
  session?: ClientHttp2Session;
  streams: Map<ClientHttp2Stream, () => void>;
  lastUsed: number;
  idleTimer?: NodeJS.Timeout;
  ping?: Promise<void>;
}

interface TransportReply extends ApnsSendResult { retryAfter?: number }

function readReply(headers: IncomingHttpHeaders, raw: string, apnsId: string, now: number): TransportReply {
  const status = Number(headers[":status"]);
  const id = headers["apns-id"];
  const resultId = typeof id === "string" && UUID.test(id) ? id : apnsId;
  if (status === 200) return { ok: true, status, apnsId: resultId };
  let data: { reason?: string; timestamp?: number } = {};
  try { data = JSON.parse(raw) ?? {}; } catch { /* The status still classifies a non-JSON error. */ }
  const reason = knownReasons.has(data.reason ?? "") ? data.reason : "ApnsRejected";
  const reply: TransportReply = { ok: false, status, reason, apnsId: resultId };
  if (status === 410 && Number.isSafeInteger(data.timestamp) && data.timestamp! >= 0) reply.timestamp = data.timestamp;
  const header = headers["retry-after"];
  if (typeof header === "string") {
    const ms = /^\d+(?:\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
    if (!Number.isNaN(ms)) reply.retryAfter = Math.max(0, ms);
  }
  return reply;
}

export class ApnsSender {
  readonly #options: ApnsSenderOptions;
  readonly #now: () => number;
  readonly #pool = new Map<string, PoolEntry>();
  readonly #sessions = new Set<ClientHttp2Session>();
  #active = new AbortController();
  #generation = -1;
  #jwt?: { value: string; expiresAt: number };
  #breakerUntil = 0;
  #closed = false;

  constructor(options: ApnsSenderOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  rotate(generation: number): void {
    if (generation <= this.#generation || this.#closed) return;
    this.#generation = generation;
    this.#jwt = undefined;
    this.#breakerUntil = 0;
    this.#disconnect();
    this.#active = new AbortController();
  }

  #disconnect(): void {
    this.#active.abort();
    for (const entry of this.#pool.values()) clearTimeout(entry.idleTimer);
    this.#pool.clear();
    for (const session of this.#sessions) session.destroy();
  }

  close(): void {
    this.#closed = true;
    this.#jwt = undefined;
    this.#disconnect();
  }

  #providerToken(credentials: ApnsCredentials): string {
    const now = this.#now();
    if (this.#jwt && this.#jwt.expiresAt > now) return this.#jwt.value;
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${encode({ alg: "ES256", kid: credentials.keyId })}.${encode({ iss: credentials.teamId, iat: Math.floor(now / 1000) })}`;
    let signature: Buffer;
    try { signature = sign("sha256", Buffer.from(input), { key: credentials.privateKey, dsaEncoding: "ieee-p1363" }); }
    catch { throw new TransportFailure("InvalidSigningKey"); }
    this.#jwt = { value: `${input}.${signature.toString("base64url")}`, expiresAt: now + TTL };
    return this.#jwt.value;
  }

  #evict(entry: PoolEntry): void {
    if (this.#pool.get(entry.key) === entry) this.#pool.delete(entry.key);
    clearTimeout(entry.idleTimer);
  }

  #idle(entry: PoolEntry): void {
    entry.lastUsed = this.#now();
    clearTimeout(entry.idleTimer);
    if (entry.streams.size || this.#pool.get(entry.key) !== entry) return;
    entry.idleTimer = setTimeout(() => {
      this.#evict(entry);
      entry.session?.close();
    }, 3 * 60_000);
    entry.idleTimer.unref();
  }

  async #newSession(entry: PoolEntry, origin: URL, proxy: URL | undefined, signal: AbortSignal): Promise<ClientHttp2Session> {
    const socket = await connectTls(origin, proxy, this.#options.tlsOptions, signal);
    if (signal.aborted) { socket.destroy(); throw new TransportFailure("DispatchSuppressed"); }
    const session = http2.connect(origin, { createConnection: () => socket });
    entry.session = session;
    this.#sessions.add(session);
    session.on("goaway", (_, lastStreamID) => {
      this.#evict(entry);
      for (const [stream, retry] of entry.streams) {
        if (stream.id === undefined || stream.id > lastStreamID) retry();
      }
      session.close();
    });
    session.on("error", () => { this.#evict(entry); session.destroy(); });
    session.once("close", () => { this.#evict(entry); this.#sessions.delete(session); });
    this.#idle(entry);
    return session;
  }

  async #acquire(target: ApnsTarget, signal: AbortSignal, replaceOnPingFailure = true): Promise<PoolEntry> {
    const { origin, proxy, key } = target;
    let entry = this.#pool.get(key);
    if (!entry) {
      const fresh: PoolEntry = {
        key, streams: new Map(), lastUsed: this.#now(),
        ready: Promise.resolve().then(() => this.#newSession(fresh, origin, proxy, signal))
          .catch(error => { this.#evict(fresh); throw error; }),
      };
      this.#pool.set(key, fresh);
      entry = fresh;
    }
    const session = await entry.ready;
    if (!entry.streams.size && this.#now() - entry.lastUsed > 60_000) {
      clearTimeout(entry.idleTimer);
      entry.ping ??= new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new TransportFailure("ApnsPingTimeout", true)), IO_TIMEOUT);
        timer.unref();
        try { session.ping(error => { clearTimeout(timer); if (error) reject(error); else resolve(); }); }
        catch (error) { clearTimeout(timer); reject(error); }
      }).finally(() => { entry.ping = undefined; });
      try { await entry.ping; } catch (error) {
        this.#evict(entry);
        session.destroy();
        // No push was sent on the stale connection. Open one replacement before using the send retry budget.
        if (replaceOnPingFailure && !signal.aborted) return this.#acquire(target, signal, false);
        throw connectionFailure(error);
      }
      this.#idle(entry);
    }
    if (session.closed || session.destroyed || this.#pool.get(key) !== entry) {
      this.#evict(entry);
      throw new TransportFailure("ApnsSessionClosed", true);
    }
    return entry;
  }

  async #connection(credentials: ApnsCredentials, request: ApnsSendRequest, signal: AbortSignal): Promise<PoolEntry> {
    const targets = this.#options.endpoints?.[request.environment] ?? ORIGINS[request.environment];
    let lastFailure: TransportFailure | undefined;
    const choices = (typeof targets === "string" ? [targets] : targets).map(value => {
      try { return resolveTarget(value, request.environment, credentials.proxyUrl); }
      catch (error) { return connectionFailure(error); }
    });
    // A restricted network can black-hole 443. Reuse its working 2197 pool until eviction or a proxy change.
    const warm = choices.findIndex(choice => !(choice instanceof TransportFailure) && this.#pool.has(choice.key));
    if (warm > 0) choices.unshift(choices.splice(warm, 1)[0]!);
    for (const target of choices) {
      if (target instanceof TransportFailure) throw target;
      try { return await this.#acquire(target, signal); }
      catch (error) {
        lastFailure = connectionFailure(error);
        if (!lastFailure.tryNextPort) throw lastFailure;
      }
    }
    throw lastFailure ?? new TransportFailure("InvalidApnsEndpoint");
  }

  async #post(entry: PoolEntry, headers: http2.OutgoingHttpHeaders, body: string, apnsId: string): Promise<TransportReply> {
    clearTimeout(entry.idleTimer);
    const session = entry.session!;
    let opened: ClientHttp2Stream | undefined;
    try {
      const stream = session.request(headers);
      opened = stream;
      return await new Promise<TransportReply>((resolve, reject) => {
        let response: IncomingHttpHeaders | undefined;
        const chunks: Buffer[] = [];
        let bytes = 0;
        const cancel = (reason: string, retryable: boolean) => {
          reject(new TransportFailure(reason, retryable));
          stream.close(http2.constants.NGHTTP2_CANCEL);
        };
        const timeout = setTimeout(() => cancel("ApnsRequestTimeout", true), IO_TIMEOUT);
        timeout.unref();
        entry.streams.set(stream, () => cancel("ApnsGoaway", true));
        stream.once("response", headers => { response = headers; });
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 8192) cancel("InvalidApnsResponse", false);
          else chunks.push(chunk);
        });
        stream.once("error", reject);
        stream.once("aborted", () => reject(new TransportFailure("ApnsStreamClosed", true)));
        stream.once("end", () => {
          if (!response) reject(new TransportFailure("ApnsStreamClosed", true));
          else resolve(readReply(response, Buffer.concat(chunks).toString("utf8"), apnsId, this.#now()));
        });
        stream.once("close", () => { clearTimeout(timeout); reject(new TransportFailure("ApnsStreamClosed", true)); });
        stream.end(body);
      });
    } catch (error) {
      const failure = connectionFailure(error);
      if (failure.retryable) {
        this.#evict(entry);
        session.close();
      }
      throw failure;
    } finally {
      if (opened) entry.streams.delete(opened);
      this.#idle(entry);
    }
  }

  async send(credentials: ApnsCredentials, request: ApnsSendRequest): Promise<ApnsSendResult> {
    this.rotate(credentials.generation);
    const signal = this.#active.signal;
    const deadline = Math.min(this.#now(), request.createdAt) + MAX_AGE;
    const stopped = (): string | undefined => {
      if (this.#closed || signal.aborted || this.#generation !== credentials.generation || request.shouldSend?.() === false) return "DispatchSuppressed";
      if (this.#now() > deadline) return "EventExpired";
      if (this.#now() < this.#breakerUntil) return "ProviderCircuitOpen";
    };
    const apnsId = randomUUID();
    let expiredRetry = false;
    let retries = 0;
    try {
      const bundleId = request.bundleId ?? credentials.bundleId;
      if (bundleId !== credentials.bundleId && bundleId !== apnsBundleForPlatform(credentials.bundleId, "watchos")) {
        return { ok: false, reason: "BadTopic" };
      }
      const { pushType, priority, body, headerId } = prepare(request);
      for (;;) {
        const stop = stopped();
        if (stop) return { ok: false, reason: stop };
        let reply: TransportReply;
        try {
          const entry = await this.#connection(credentials, request, signal);
          const gate = stopped();
          if (gate) return { ok: false, reason: gate };
          const jwt = this.#providerToken(credentials);
          reply = await this.#post(entry, {
            ":method": "POST", ":path": `/3/device/${request.token}`,
            "authorization": `bearer ${jwt}`, "apns-id": apnsId, "apns-push-type": pushType, "apns-priority": priority,
            "apns-topic": pushType === "liveactivity" ? `${bundleId}.push-type.liveactivity` : bundleId,
            "apns-expiration": String(request.expiration ?? Math.floor(request.createdAt / 1000) + (pushType === "alert" ? 3600 : 600)),
            // node:http2 takes header values as octet strings; its default narrowing loses non-Latin-1 characters.
            "apns-collapse-id": Buffer.from(headerId, "utf8").toString("latin1"),
            [http2.sensitiveHeaders]: ["authorization", ":path"],
          }, body, apnsId);
          if (signal.aborted) return { ok: false, reason: "DispatchSuppressed" };
          if (reply.status === 403 && reply.reason === "ExpiredProviderToken") {
            if (this.#jwt?.value === jwt) this.#jwt = undefined;
            if (!expiredRetry) { expiredRetry = true; continue; }
          }
          if (reply.status === 403 && configErrors.has(reply.reason ?? "")) this.#breakerUntil = this.#now() + 60_000;
          if (![429, 500, 503].includes(reply.status!)) return reply;
        } catch (error) {
          const failure = connectionFailure(error);
          reply = { ok: false, reason: failure.reason };
          if (!failure.retryable) return reply;
        }
        const canceled = stopped();
        if (canceled) return { ok: false, reason: canceled };
        if (retries >= 2) return reply;
        const backoff = (reply.status === 429 ? 2000 : 1000) * 4 ** retries++;
        const wait = Math.max(backoff, reply.retryAfter ?? 0);
        if (this.#now() + wait > deadline) return { ok: false, reason: "EventExpired" };
        if (this.#options.sleep) await this.#options.sleep(wait, signal);
        else await delay(wait, undefined, { signal, ref: false });
      }
    } catch (error) {
      return { ok: false, reason: signal.aborted ? "DispatchSuppressed" : error instanceof TransportFailure ? error.reason : "ApnsSendFailed" };
    }
  }
}
