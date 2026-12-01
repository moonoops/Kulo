import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import http2, { type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApnsAlertPayloadSchema, ApnsLiveActivityStartPayloadSchema, notificationCollapseId,
  type ApnsAlertPayload, type ApnsLiveActivityStartPayload,
} from "@kulo/protocol";
import {
  ApnsSender, type ApnsCredentials, type ApnsPayload, type ApnsSendRequest,
} from "../packages/hub/src/apns-sender.js";

const cleanup: Array<() => void | Promise<void>> = [];
const sandbox = mkdtempSync(path.join(tmpdir(), "kulo-apns-sender-"));
const signing = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const credentials: ApnsCredentials = {
  generation: 1, keyId: "KEY1234567", teamId: "TEAM123456", bundleId: "io.kulo.app", privateKey: signing.privateKey,
};
const device = "a1".repeat(32);
let key: Buffer;
let cert: Buffer;

beforeAll(() => {
  const keyPath = path.join(sandbox, "mock.key");
  const certPath = path.join(sandbox, "mock.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  key = readFileSync(keyPath);
  cert = readFileSync(certPath);
});
beforeEach(() => { vi.stubEnv("no_proxy", "*"); });
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});
afterAll(() => { rmSync(sandbox, { recursive: true, force: true }); });

async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    sockets.forEach(socket => socket.destroy());
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return (server.address() as net.AddressInfo).port;
}

function baseAlert(collapseId = "hub.event"): ApnsAlertPayload {
  return {
    aps: { alert: { title: "Kulo", body: "Your reply is ready." }, badge: 1 },
    kulo: { v: 1, hubId: "h", kind: "reply_completed", notificationId: "event", collapseId,
      destination: { kind: "topic", hubId: "h", topicId: "t" }, createdAt: Date.now() },
  };
}

function request(fields: Partial<ApnsSendRequest> = {}): ApnsSendRequest {
  return { token: device, environment: "sandbox", payload: baseAlert(), collapseId: "hub.event", createdAt: Date.now(), ...fields };
}

interface Delivery {
  stream: ServerHttp2Stream;
  headers: IncomingHttpHeaders;
  json: string;
  session: number;
}

function respond(stream: ServerHttp2Stream, status = 200, body: object = {}, headers: Record<string, string> = {}) {
  stream.respond({ ":status": status, ...headers });
  stream.end(status === 200 ? undefined : JSON.stringify(body));
}

async function mockApns(handle: (delivery: Delivery, index: number) => void = ({ stream }) => respond(stream)) {
  const server = http2.createSecureServer({ key, cert });
  const sessions: http2.ServerHttp2Session[] = [];
  const deliveries: Delivery[] = [];
  let pings = 0;
  server.on("session", session => {
    sessions.push(session);
    session.on("ping", () => { pings++; });
    session.on("error", () => {});
  });
  server.on("stream", (stream, headers) => {
    const session = sessions.indexOf(stream.session!) + 1;
    const chunks: Buffer[] = [];
    stream.on("error", () => {});
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.once("end", () => {
      const delivery = { stream, headers, json: Buffer.concat(chunks).toString("utf8"), session };
      deliveries.push(delivery);
      handle(delivery, deliveries.length);
    });
  });
  const port = await listen(server);
  return { origin: `https://127.0.0.1:${port}`, port, deliveries, sessions, pings: () => pings };
}

function sender(origin: string, options: ConstructorParameters<typeof ApnsSender>[0] = {}) {
  const value = new ApnsSender({
    endpoints: { sandbox: origin, production: origin }, tlsOptions: { ca: cert }, sleep: async () => {}, ...options,
  });
  cleanup.push(() => value.close());
  return value;
}

function tokenDigest(headers: IncomingHttpHeaders): string {
  return createHash("sha256").update(headers.authorization ?? "").digest("hex");
}

function assertJwt(headers: IncomingHttpHeaders, publicKey: typeof signing.publicKey, kid: string, now: number) {
  const [scheme, token] = (headers.authorization ?? "").split(" ");
  expect(scheme).toBe("bearer");
  const [header, claims, signature] = token!.split(".") as [string, string, string];
  expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "ES256", kid });
  expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toEqual({ iss: credentials.teamId, iat: Math.floor(now / 1000) });
  const rawSignature = Buffer.from(signature, "base64url");
  expect(rawSignature.length).toBe(64);
  expect(verify("sha256", Buffer.from(`${header}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, rawSignature)).toBe(true);
}

describe("APNs HTTP/2 sender", () => {
  it("multiplexes concurrent requests, signs P1363 JWTs for 50 minutes and rotates the pool with credentials", async () => {
    const hub = await mockApns();
    const start = Date.now();
    let now = start;
    const client = sender(hub.origin, { now: () => now });
    const send = (creds = credentials) => client.send(creds, request({ createdAt: now }));
    expect((await Promise.all([send(), send()])).every(item => item.ok)).toBe(true);
    expect(hub.sessions.length).toBe(1);
    const [first, second] = hub.deliveries;
    assertJwt(first!.headers, signing.publicKey, credentials.keyId, now);
    expect(tokenDigest(first!.headers)).toBe(tokenDigest(second!.headers));
    expect(first!.headers[":method"]).toBe("POST");
    expect(first!.headers[":path"] === `/3/device/${device}`).toBe(true);
    expect(first!.headers["apns-topic"]).toBe("io.kulo.app");
    expect(first!.headers["apns-push-type"]).toBe("alert");
    expect(first!.headers["apns-priority"]).toBe("10");
    expect(first!.headers["apns-expiration"]).toBe(String(Math.floor(start / 1000) + 3600));
    expect(first!.headers["apns-id"]).toMatch(/^[\da-f-]{36}$/);
    expect(first!.headers["apns-id"]).not.toBe(second!.headers["apns-id"]);
    now += 49 * 60_000;
    expect((await send()).ok).toBe(true);
    expect(hub.pings()).toBe(1);
    expect(tokenDigest(hub.deliveries[2]!.headers)).toBe(tokenDigest(first!.headers));
    now += 60_000;
    expect((await send()).ok).toBe(true);
    expect(tokenDigest(hub.deliveries[3]!.headers)).not.toBe(tokenDigest(first!.headers));
    const replacement = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    expect((await send({ ...credentials, generation: 2, keyId: "NEW1234567", privateKey: replacement.privateKey })).ok).toBe(true);
    expect(hub.sessions.length).toBe(2);
    assertJwt(hub.deliveries[4]!.headers, replacement.publicKey, "NEW1234567", now);
    expect(await send()).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(hub.deliveries.length).toBe(5);
  });

  it("invalidates only the expired JWT and permits exactly one immediate refresh per send", async () => {
    const hub = await mockApns(({ stream }, i) => i === 2 ? respond(stream) : respond(stream, 403, { reason: "ExpiredProviderToken" }));
    const sleep = vi.fn();
    const client = sender(hub.origin, { sleep });
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect(tokenDigest(hub.deliveries[0]!.headers)).not.toBe(tokenDigest(hub.deliveries[1]!.headers));
    expect(await client.send(credentials, request())).toMatchObject({ ok: false, status: 403, reason: "ExpiredProviderToken" });
    expect(hub.deliveries).toHaveLength(4);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(["InvalidProviderToken", "MissingProviderToken"])("opens a 60-second credential circuit on %s", async reason => {
    const hub = await mockApns(({ stream }, i) => i === 1 ? respond(stream, 403, { reason }) : respond(stream));
    let now = Date.now();
    const client = sender(hub.origin, { now: () => now });
    expect(await client.send(credentials, request())).toMatchObject({ reason, status: 403 });
    now += 59_999;
    expect(await client.send(credentials, request())).toEqual({ ok: false, reason: "ProviderCircuitOpen" });
    expect(hub.deliveries.length).toBe(1);
    now++;
    expect((await client.send(credentials, request())).ok).toBe(true);
  });

  it("returns permanent reasons and millisecond unregistration timestamps without retrying; drops unknown provider text", async () => {
    const responses = [
      [410, "Unregistered"], [400, "BadDeviceToken"], [413, "PayloadTooLarge"], [400, "BadCollapseId"],
      [400, "DeviceTokenNotForTopic"], [400, "TopicDisallowed"], [400, "/3/device/" + device],
    ] as const;
    const timestamp = 1_751_234_567_890;
    const hub = await mockApns(({ stream }, index) => {
      const [status, reason] = responses[index - 1]!;
      respond(stream, status, { reason, timestamp });
    });
    const client = sender(hub.origin);
    for (const [status, reason] of responses) {
      const result = await client.send(credentials, request());
      expect(result).toMatchObject({ ok: false, status, reason: reason.startsWith("/") ? "ApnsRejected" : reason });
      if (status === 410) expect(result.timestamp).toBe(timestamp);
    }
    expect(hub.deliveries.length).toBe(responses.length);
  });

  it("honors Retry-After and bounded exponential backoff, preserving delivery ID across retries", async () => {
    const hub = await mockApns(({ stream }, i) => {
      if (i === 1) respond(stream, 429, { reason: "TooManyRequests" }, { "retry-after": "7" });
      else if (i === 2 || i > 3) respond(stream, 503, { reason: "ServiceUnavailable" });
      else respond(stream);
    });
    const waits: number[] = [];
    let now = Date.now();
    const client = sender(hub.origin, { now: () => now, sleep: async ms => { waits.push(ms); now += ms; } });
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect(waits).toEqual([7000, 4000]);
    expect(new Set(hub.deliveries.map(d => d.headers["apns-id"])).size).toBe(1);
    expect(await client.send(credentials, request())).toMatchObject({ ok: false, status: 503 });
    expect(hub.deliveries.length).toBe(6);
    expect(waits.slice(2)).toEqual([1000, 4000]);
  });

  it("drops expired events before transport and does not retry early when Retry-After exceeds the remaining lifetime", async () => {
    const hub = await mockApns(({ stream }) => respond(stream, 429, {}, { "retry-after": "3600" }));
    const now = Date.now();
    const sleep = vi.fn();
    const client = sender(hub.origin, { now: () => now, sleep });
    expect(await client.send(credentials, request({ createdAt: now - 300_001 }))).toEqual({ ok: false, reason: "EventExpired" });
    expect(hub.sessions.length).toBe(0);
    expect(await client.send(credentials, request())).toEqual({ ok: false, reason: "EventExpired" });
    expect(hub.deliveries.length).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("rechecks dispatch permission when a retry wakes and fences stale generations", async () => {
    const hub = await mockApns(({ stream }) => respond(stream, 500));
    let allowed = true;
    const client = sender(hub.origin, { sleep: async () => { allowed = false; } });
    expect(await client.send(credentials, request({ shouldSend: () => allowed }))).toEqual({ ok: false, reason: "DispatchSuppressed" });
    client.rotate(2);
    expect(await client.send(credentials, request())).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(hub.deliveries.length).toBe(1);
  });

  it("clamps whole alert/Live Activity payloads by UTF-8 bytes and preserves shared collapse identifiers", async () => {
    const hub = await mockApns();
    const client = sender(hub.origin);
    const title = '页面🔔"\n'.repeat(900);
    const rawId = "hub." + "上线".repeat(30);
    const alert = baseAlert(rawId);
    alert.aps.alert = { title, subtitle: title, body: title };
    const start: ApnsLiveActivityStartPayload = { aps: {
      timestamp: 1, event: "start", "attributes-type": "KuloTaskActivityAttributes",
      "content-state": { status: "blocked", summary: title, needsAttention: true },
      attributes: { ticketId: "t", title }, alert: { title, body: title },
    } };
    for (const [payload, id] of [[alert, rawId], [start, "blocked.工单"]] as const) {
      expect((await client.send(credentials, request({ payload, collapseId: id }))).ok).toBe(true);
    }
    const wire = hub.deliveries.map(d => JSON.parse(d.json));
    expect(ApnsAlertPayloadSchema.safeParse(wire[0]).success).toBe(true);
    expect(ApnsLiveActivityStartPayloadSchema.safeParse(wire[1]).success).toBe(true);
    for (const d of hub.deliveries) {
      expect(Buffer.byteLength(d.json)).toBeLessThanOrEqual(4096);
      expect(JSON.stringify(JSON.parse(d.json))).not.toMatch(/\\u[dD][89a-fA-F][\da-fA-F]{2}/);
    }
    expect(wire[0].aps.alert.body).toBe("…");
    expect(wire[0].aps.alert.title.endsWith("…")).toBe(true);
    expect(wire[1].aps["content-state"].summary).toBe("…");
    const hashId = notificationCollapseId("hub", rawId.slice(4));
    expect(hub.deliveries[0]!.headers["apns-collapse-id"]).toBe(hashId);
    expect(wire[0].kulo.collapseId).toBe(hashId);
    expect(Buffer.from(String(hub.deliveries[1]!.headers["apns-collapse-id"]), "latin1").toString("utf8")).toBe("blocked.工单");
    expect(alert.aps.alert.body).toBe(title);
    alert.kulo.notificationId = title;
    expect(await client.send(credentials, request({ payload: alert, collapseId: rawId }))).toEqual({ ok: false, reason: "PayloadTooLarge" });
    expect(hub.deliveries.length).toBe(2);
  });

  it("addresses Watch alerts and read hints on the exact configured Watch topic over HTTP/2", async () => {
    const hub = await mockApns();
    const client = sender(hub.origin);
    const creds = { ...credentials, bundleId: "test.example.ios" };
    const bundleId = creds.bundleId + ".watchkitapp";
    const payload = baseAlert("blocked.ticket-1");
    payload.aps.category = "KULO_TICKET_ATTENTION";
    payload.kulo.kind = "ticket_attention";
    payload.kulo.destination = { kind: "task", hubId: "h", ticketId: "ticket-1" };
    const alert = request({ bundleId, payload, collapseId: payload.kulo.collapseId });
    const hint = request({ bundleId, collapseId: "hub.topic-read.design", payload: {
      aps: { "content-available": 1 }, kulo: { v: 1, hubId: "h", kind: "sync_hint", clearedTopicId: "design", createdAt: Date.now() },
    } });
    for (const push of [alert, hint]) expect((await client.send(creds, push)).ok).toBe(true);
    expect(hub.deliveries.map(({ headers }) =>
      [headers["apns-topic"], headers["apns-push-type"], headers["apns-priority"], headers["apns-collapse-id"]])).toEqual([
      [bundleId, "alert", "10", alert.collapseId], [bundleId, "background", "5", hint.collapseId],
    ]);
    expect(JSON.parse(hub.deliveries[0]!.json).aps.category).toBe("KULO_TICKET_ATTENTION");
    expect(JSON.parse(hub.deliveries[1]!.json)).toEqual(hint.payload);
    for (const invalid of ["io.kulo.app.watchkitapp", bundleId + ".other", creds.bundleId + ".WATCHKITAPP"]) {
      expect(await client.send(creds, { ...alert, bundleId: invalid })).toEqual({ ok: false, reason: "BadTopic" });
    }
    expect(hub.deliveries).toHaveLength(2);
  });

  it("selects APNs topics and priorities for silent sync and every ActivityKit event", async () => {
    const hub = await mockApns();
    const client = sender(hub.origin);
    const state = { status: "working", summary: "", needsAttention: false };
    const payloads: ApnsPayload[] = [
      { aps: { "content-available": 1 }, kulo: { v: 1, hubId: "h", kind: "sync_hint", badge: 0, createdAt: Date.now() } },
      { aps: { event: "start", timestamp: 30, "content-state": state, "attributes-type": "KuloTaskActivityAttributes",
        attributes: { ticketId: "t", title: "Task" } } },
      { aps: { event: "update", timestamp: 31, "content-state": state } },
      { aps: { event: "update", timestamp: 32, "content-state": { ...state, needsAttention: true } } },
      { aps: { event: "end", timestamp: 33, "content-state": state } },
    ];
    for (const payload of payloads) expect((await client.send(credentials, request({ payload, expiration: 0 }))).ok).toBe(true);
    expect(hub.deliveries.map(d => d.headers["apns-push-type"])).toEqual(["background", ...Array(4).fill("liveactivity")]);
    expect(hub.deliveries.map(d => d.headers["apns-priority"])).toEqual(["5", "10", "5", "10", "10"]);
    expect(hub.deliveries.map(d => d.headers["apns-topic"])).toEqual(["io.kulo.app", ...Array(4).fill("io.kulo.app.push-type.liveactivity")]);
    expect(hub.deliveries.every(d => d.headers["apns-expiration"] === "0")).toBe(true);
  });

  it("drains GOAWAY through lastStreamID, retries higher streams once, and keeps the replacement after old session close", async () => {
    const firstArrived = Promise.withResolvers<void>();
    let retained: ServerHttp2Stream;
    const hub = await mockApns(({ stream, session }, index) => {
      if (index === 1) { retained = stream; firstArrived.resolve(); }
      else if (session === 1) stream.session!.goaway(http2.constants.NGHTTP2_NO_ERROR, retained.id);
      else {
        respond(stream);
        if (index === 3) respond(retained);
      }
    });
    const client = sender(hub.origin);
    const first = client.send(credentials, request());
    await firstArrived.promise;
    const second = client.send(credentials, request({ token: "b2".repeat(32) }));
    expect((await Promise.all([first, second])).every(item => item.ok)).toBe(true);
    await vi.waitFor(() => expect(hub.sessions[0]!.destroyed).toBe(true));
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect(hub.deliveries.map(d => d.session)).toEqual([1, 1, 2, 2]);
    expect(hub.deliveries[1]!.headers["apns-id"]).toBe(hub.deliveries[2]!.headers["apns-id"]);
  });

  it("retries a reset stream on a fresh session", async () => {
    const hub = await mockApns(({ stream }, i) => i === 1 ? stream.close(http2.constants.NGHTTP2_REFUSED_STREAM) : respond(stream));
    const client = sender(hub.origin);
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect(hub.deliveries.map(d => d.session)).toEqual([1, 2]);
  });

  it("replaces a session that dies during the idle preflight without delaying the first delivery", async () => {
    const hub = await mockApns();
    const connect = vi.spyOn(http2, "connect");
    const sleep = vi.fn();
    let now = Date.now();
    const client = sender(hub.origin, { now: () => now, sleep });
    expect((await client.send(credentials, request())).ok).toBe(true);
    const old = connect.mock.results[0]!.value as http2.ClientHttp2Session;
    vi.spyOn(old, "ping").mockImplementationOnce(() => { old.destroy(); throw new Error("Closed before ping"); });
    now += 60_001;
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect(hub.deliveries.map(d => d.session)).toEqual([1, 2]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("evicts after three idle minutes, including after a synchronous stream setup failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hub = await mockApns();
    const connect = vi.spyOn(http2, "connect");
    const client = sender(hub.origin);
    expect((await client.send(credentials, request())).ok).toBe(true);
    const old = connect.mock.results[0]!.value as http2.ClientHttp2Session;
    vi.spyOn(old, "request").mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "ERR_HTTP2_INVALID_HEADER_VALUE" }); });
    expect(await client.send(credentials, request())).toEqual({ ok: false, reason: "InvalidPushHeaders" });
    const closed = new Promise<void>(resolve => old.once("close", resolve));
    await vi.advanceTimersByTimeAsync(179_999);
    expect(old.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await closed;
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect(hub.deliveries.map(d => d.session)).toEqual([1, 2]);
  });

  it("times out a stalled request after ten seconds, then retries on a fresh connection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const arrived = Promise.withResolvers<void>();
    const hub = await mockApns(({ stream }, i) => i === 1 ? arrived.resolve() : respond(stream));
    const client = sender(hub.origin);
    const result = client.send(credentials, request());
    await arrived.promise;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(hub.deliveries.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).ok).toBe(true);
    expect(hub.deliveries.map(d => d.session)).toEqual([1, 2]);
  });

  it("aborts in-flight requests on rotation and shutdown before they can retry", async () => {
    const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const hub = await mockApns((_delivery, i) => arrived[i - 1]!.resolve());
    const sleep = vi.fn();
    const client = sender(hub.origin, { sleep });
    const old = client.send(credentials, request());
    await arrived[0]!.promise;
    client.rotate(2);
    const next = client.send({ ...credentials, generation: 2 }, request());
    expect(await old).toEqual({ ok: false, reason: "DispatchSuppressed" });
    await arrived[1]!.promise;
    client.close();
    expect(await next).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("reuses the fallback port after a refused connection, retries the primary on a cold pool, and verifies certificates", async () => {
    const hub = await mockApns();
    const unused = net.createServer();
    const unbound = await listen(unused);
    await new Promise<void>(resolve => unused.close(() => resolve()));
    const dial = vi.spyOn(tls, "connect");
    const primaryDials = () => dial.mock.calls.filter(([target]) => (target as tls.ConnectionOptions)?.port === unbound).length;
    const client = sender(hub.origin, { endpoints: { sandbox: [`https://127.0.0.1:${unbound}`, hub.origin] } });
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect((await client.send(credentials, request())).ok).toBe(true);
    expect(primaryDials()).toBe(1);
    expect((await client.send({ ...credentials, generation: 2 }, request())).ok).toBe(true);
    expect(primaryDials()).toBe(2);
    const untrusted = sender(hub.origin, { tlsOptions: {} });
    expect(await untrusted.send(credentials, request())).toEqual({ ok: false, reason: "TlsVerificationFailed" });
    expect(hub.deliveries.length).toBe(3);
  });

  it.each(["http", "https"])("uses an authenticated %s CONNECT tunnel without forwarding its credentials to APNs", async scheme => {
    const hub = await mockApns();
    const proxy = scheme === "http" ? http.createServer() : https.createServer({ key, cert });
    let tunnels = 0;
    let verified = false;
    proxy.on("connect", (req, browser, head) => {
      tunnels++;
      verified = req.url === `127.0.0.1:${hub.port}` && req.headers.host === req.url
        && req.headers["proxy-authorization"] === "Basic " + Buffer.from("user:mock:pass").toString("base64");
      const upstream = net.connect(hub.port, "127.0.0.1", () => {
        browser.write("HTTP/1.1 200 Connection established\r\nX-Proxy: local\r\n");
        setImmediate(() => {
          browser.write("\r\n");
          if (head.length) upstream.write(head);
          browser.pipe(upstream).pipe(browser);
        });
      });
      browser.on("error", () => upstream.destroy()).on("close", () => upstream.destroy());
      upstream.on("error", () => browser.destroy());
    });
    const port = await listen(proxy);
    const client = sender(hub.origin);
    const config = { ...credentials, proxyUrl: `${scheme}://user:mock%3Apass@127.0.0.1:${port}` };
    expect((await Promise.all([client.send(config, request()), client.send(config, request())])).every(item => item.ok)).toBe(true);
    expect(tunnels).toBe(1);
    expect(verified).toBe(true);
    expect(hub.deliveries.every(d => d.headers["proxy-authorization"] === undefined)).toBe(true);
  });

  it("resolves environment proxies, honors NO_PROXY, rejects SOCKS and surfaces only safe proxy errors", async () => {
    const hub = await mockApns();
    const proxy = http.createServer();
    let attempts = 0;
    proxy.on("connect", (_req, socket) => {
      attempts++;
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\nprivate diagnostic");
    });
    const port = await listen(proxy);
    const client = sender(hub.origin);
    vi.stubEnv("no_proxy", "example.invalid");
    vi.stubEnv("https_proxy", `http://mock:private@127.0.0.1:${port}`);
    expect(await client.send(credentials, request())).toEqual({ ok: false, reason: "ProxyAuthenticationRequired" });
    expect(attempts).toBe(1);
    vi.stubEnv("no_proxy", "127.0.0.1");
    expect((await client.send(credentials, request())).ok).toBe(true);
    vi.stubEnv("no_proxy", "example.invalid");
    vi.stubEnv("https_proxy", "socks5://mock:private@localhost:9");
    expect(await client.send(credentials, request())).toEqual({ ok: false, reason: "UnsupportedProxyProtocol" });
    expect(await client.send({ ...credentials, proxyUrl: "socks://mock:private@localhost:9" }, request()))
      .toEqual({ ok: false, reason: "UnsupportedProxyProtocol" });
    vi.stubEnv("https_proxy", "http://mock:private@[");
    expect(await client.send(credentials, request())).toEqual({ ok: false, reason: "InvalidProxyUrl" });
    expect(hub.deliveries.length).toBe(1);
    expect(attempts).toBe(1);
  });

  it("passes already-buffered CONNECT bytes into target TLS", async () => {
    const hub = await mockApns();
    const proxy = http.createServer();
    proxy.on("connect", (_request, socket) => {
      // A TLS fatal handshake alert in the same read as the 200 proves the buffered head reaches OpenSSL.
      const tlsAlert = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]);
      socket.write(Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), tlsAlert]));
    });
    const port = await listen(proxy);
    const client = sender(hub.origin);
    expect(await client.send({ ...credentials, proxyUrl: `http://127.0.0.1:${port}` }, request()))
      .toEqual({ ok: false, reason: "TlsHandshakeFailed" });
    expect(hub.deliveries.length).toBe(0);
  });

  it("bounds the combined CONNECT and target TLS handshake to ten seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hub = await mockApns();
    const proxy = http.createServer();
    const connected = Promise.withResolvers<void>();
    const clientHello = Promise.withResolvers<void>();
    proxy.on("connect", (_req, socket) => {
      connected.resolve();
      // The proxy uses most of the ten seconds, then the target never completes TLS.
      setTimeout(() => {
        socket.once("data", () => clientHello.resolve());
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
      }, 9000);
    });
    const port = await listen(proxy);
    const now = Date.now();
    const client = sender(hub.origin, { now: () => now });
    const result = client.send({ ...credentials, proxyUrl: `http://127.0.0.1:${port}` }, request({ createdAt: now - 299_900 }));
    await connected.promise;
    await vi.advanceTimersByTimeAsync(9000);
    await clientHello.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await result).toEqual({ ok: false, reason: "EventExpired" });
    expect(hub.deliveries.length).toBe(0);
  });
});
