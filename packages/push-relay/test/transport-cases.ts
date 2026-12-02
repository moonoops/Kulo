import { once } from "node:events";
import http from "node:http";
import http2, { type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import type { Duplex } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import tls from "node:tls";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CloudflareApnsTransport } from "../src/adapters/cloudflare-worker.js";
import { NodeApnsTransport } from "../src/adapters/node-apns.js";
import { createLocalTlsIdentity, NativeTestNetwork } from "./native-network.js";

const token = "c9".repeat(32);
const id = "ad75e39e-0166-4f85-9ef6-77fd42ce38ef";
const collapse = "hub.h." + "9".repeat(48);
const timestamp = 1_751_234_567_891;
const delivery = {
  env: "sandbox" as const, apnsToken: token, jwt: "fixture.provider.authentication",
  headers: {
    "apns-topic": "io.kulo.app", "apns-push-type": "background", "apns-priority": "5", "apns-expiration": "0",
    "apns-collapse-id": collapse, "apns-id": id,
  },
  payload: { aps: { "content-available": 1 }, kulo: { v: 2, id, cid: collapse } },
};

function reply(stream: ServerHttp2Stream, status = 200, data?: object, headers: Record<string, string> = {}) {
  stream.respond({ ":status": status, "apns-id": id, ...headers });
  stream.end(data && JSON.stringify(data));
}

function observeTlsDestroy() {
  const destroy = vi.spyOn(tls.TLSSocket.prototype, "destroy");
  onTestFinished(() => { destroy.mockRestore(); });
  return destroy;
}

function observeHttp2Connect() {
  const connect = vi.spyOn(http2, "connect");
  // The adapter uses the named ESM binding for the native connector.
  syncBuiltinESMExports();
  onTestFinished(() => { connect.mockRestore(); syncBuiltinESMExports(); });
  return connect;
}

// Only the client verifies a peer certificate in these one-way TLS fixtures.
function isClientTls(socket: unknown): socket is tls.TLSSocket {
  return socket instanceof tls.TLSSocket && socket.authorized;
}

describe("Node APNs with a native TLS and HTTP/2 peer", () => {
  let network: NativeTestNetwork;
  let identity: ReturnType<typeof createLocalTlsIdentity>;
  let untrusted: ReturnType<typeof createLocalTlsIdentity>;
  let clients: NodeApnsTransport[];
  beforeAll(() => { identity = createLocalTlsIdentity(); untrusted = createLocalTlsIdentity(); });
  beforeEach(() => { network = new NativeTestNetwork(); clients = []; });
  afterEach(async () => {
    for (const client of clients) client.close();
    await network.close();
  });

  async function upstream(onRequest: (stream: ServerHttp2Stream, index: number) => void = stream => reply(stream),
    keys = identity) {
    const server = http2.createSecureServer(keys);
    const sessions: http2.ServerHttp2Session[] = [];
    const requests: { headers: IncomingHttpHeaders; body: string; stream: ServerHttp2Stream }[] = [];
    server.on("session", session => { sessions.push(session); });
    server.on("stream", (stream, headers) => {
      const chunks: Buffer[] = [];
      stream.on("data", chunk => chunks.push(Buffer.from(chunk)));
      stream.on("end", () => {
        requests.push({ headers, body: Buffer.concat(chunks).toString("utf8"), stream });
        onRequest(stream, requests.length);
      });
    });
    const port = await network.listen(server);
    return { sessions, requests, port, url: "https://127.0.0.1:" + port };
  }

  async function tunnelProxy(scheme: string, upstreamPort: number) {
    const proxy = scheme === "http" ? http.createServer() : https.createServer(identity);
    const connects: { url?: string; headers: http.IncomingHttpHeaders; cleartext: number }[] = [];
    proxy.on("connect", (request, client, head) => {
      connects.push({ url: request.url, headers: request.headers, cleartext: head.length });
      const remote = network.dial("127.0.0.1", upstreamPort);
      remote.once("error", () => client.destroy());
      client.once("error", () => remote.destroy());
      client.once("close", () => remote.destroy());
      client.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length) remote.write(head);
      client.pipe(remote).pipe(client);
    });
    return { port: await network.listen(proxy), connects };
  }

  function sender(endpoints: string | string[], extra: ConstructorParameters<typeof NodeApnsTransport>[0] = {}) {
    const client = new NodeApnsTransport({
      endpoints: { sandbox: endpoints }, tlsOptions: { ca: identity.cert }, proxyUrl: null,
      dialTcp: network.dial, connectTimeoutMs: 3000, requestTimeoutMs: 3000, ...extra,
    });
    clients.push(client);
    return client;
  }

  it("falls back after a refused primary port and preserves Apple's millisecond unregistration time", async () => {
    const peer = await upstream(stream => reply(stream, 410, { reason: "Unregistered", timestamp }));
    const refused = await network.listen(net.createServer());
    await network.closePort(refused);
    const ports: number[] = [];
    const client = sender(["https://127.0.0.1:" + refused, peer.url], { dialTcp: (host, port) => {
      ports.push(port);
      return network.dial(host, port);
    } });
    expect(await client.send(delivery)).toEqual({ ok: false, status: 410, reason: "Unregistered", apnsId: id, timestamp });
    expect(ports).toEqual([refused, peer.port]);
    expect(peer.requests).toHaveLength(1);
    const { headers, body } = peer.requests[0]!;
    expect(headers[":method"]).toBe("POST");
    expect(headers[":path"] === "/3/device/" + token).toBe(true);
    expect(headers.authorization?.toLowerCase().startsWith("bearer ")).toBe(true);
    expect(headers.authorization?.slice(7) === delivery.jwt).toBe(true);
    expect(headers).toMatchObject(delivery.headers);
    expect(JSON.parse(body)).toEqual(delivery.payload);
    expect((peer.sessions[0]!.socket as tls.TLSSocket).alpnProtocol).toBe("h2");
  });

  it("multiplexes concurrent streams before replying, reuses the session and closes it on shutdown", async () => {
    const pending: ServerHttp2Stream[] = [];
    const peer = await upstream((stream, index) => {
      if (index > 2) { reply(stream); return; }
      pending.push(stream);
      if (pending.length === 2) for (const open of pending) reply(open);
    });
    const client = sender(peer.url);
    const responses = await Promise.all([client.send(delivery), client.send(delivery)]);
    expect(responses.map(r => r.status)).toEqual([200, 200]);
    expect((await client.send(delivery)).ok).toBe(true);
    expect(peer.sessions).toHaveLength(1);
    expect(new Set(peer.requests.map(r => r.stream.id)).size).toBe(3);
    const closed = once(peer.sessions[0]!, "close", { signal: AbortSignal.timeout(3000) });
    client.close();
    await closed;
    expect(await client.send(delivery)).toMatchObject({ ok: false, status: 503, reason: "TransportClosed" });
    expect(peer.requests).toHaveLength(3);
  });

  it("closes an idle HTTP/2 session and opens a new session for the next push", async () => {
    const peer = await upstream();
    const client = sender(peer.url, { idleTimeoutMs: 25 });
    expect((await client.send(delivery)).ok).toBe(true);
    const first = peer.sessions[0]!;
    await once(first, "close", { signal: AbortSignal.timeout(3000) });
    expect((await client.send(delivery)).ok).toBe(true);
    expect(peer.sessions).toHaveLength(2);
    expect(peer.sessions[1] === first).toBe(false);
    expect(peer.requests).toHaveLength(2);
  });

  it("destroys a stalled session at the stream deadline and opens a new one for the next push", async () => {
    const arrived = Promise.withResolvers<void>();
    const peer = await upstream((stream, index) => {
      if (index === 1) arrived.resolve();
      else reply(stream);
    });
    const client = sender(peer.url, { requestTimeoutMs: 50 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = client.send(delivery);
      await arrived.promise;
      const closed = once(peer.sessions[0]!, "close", { signal: AbortSignal.timeout(3000) });
      await vi.advanceTimersByTimeAsync(50);
      expect(await pending).toEqual({ ok: false, status: 504, reason: "ApnsDeliveryUnknown" });
      await closed;
      expect(peer.sessions).toHaveLength(1);
      expect(peer.requests).toHaveLength(1);
      expect(await client.send(delivery)).toEqual({ ok: true, status: 200, apnsId: id });
      expect(peer.sessions).toHaveLength(2);
      expect(peer.requests).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("replaces a pooled session that closes between acquisition and stream creation", async () => {
    const peer = await upstream();
    const connect = observeHttp2Connect();
    const client = sender(peer.url);
    expect((await client.send(delivery)).ok).toBe(true);
    const old = connect.mock.results[0]!.value as http2.ClientHttp2Session;
    const pending = client.send(delivery);
    old.close();
    expect(await pending).toEqual({ ok: true, status: 200, apnsId: id });
    expect(peer.sessions).toHaveLength(2);
    expect(peer.requests).toHaveLength(2);
  });

  it.each([
    { failures: 1, status: 200, delivered: 1 },
    { failures: 2, status: 502, delivered: 0 },
  ])("makes at most one replacement after $failures synchronous native request failures", async ({ failures, status, delivered }) => {
    const peer = await upstream();
    const connect = observeHttp2Connect();
    const client = sender(peer.url);
    expect((await client.send(delivery)).ok).toBe(true);
    const old = connect.mock.results[0]!.value as http2.ClientHttp2Session;
    const prototype: http2.ClientHttp2Session = Object.getPrototypeOf(old);
    const nativeRequest = prototype.request;
    const request = vi.spyOn(prototype, "request");
    onTestFinished(() => { request.mockRestore(); });
    for (let i = 0; i < failures; i++) {
      request.mockImplementationOnce(function (this: http2.ClientHttp2Session, ...args) {
        this.close();
        return nativeRequest.apply(this, args);
      });
    }
    const next = { ...delivery, apnsToken: "d1".repeat(32) };
    expect((await client.send(next)).status).toBe(status);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.contexts[0]).toBe(old);
    expect(request.mock.contexts[1]).toBe(connect.mock.results[1]?.value);
    for (const result of request.mock.results.slice(0, failures)) {
      expect(result).toMatchObject({ type: "throw", value: { code: expect.stringMatching(/^ERR_HTTP2_(GOAWAY|INVALID)_SESSION$/) } });
    }
    expect(peer.sessions).toHaveLength(2);
    expect(peer.requests).toHaveLength(1 + delivered);
    expect(peer.requests.filter(r => r.headers[":path"] === "/3/device/" + next.apnsToken)).toHaveLength(delivered);
  });

  it("withholds the request and stops fallback when TLS identity is untrusted", async () => {
    const invalid = await upstream(undefined, untrusted);
    const alternate = await upstream();
    const dial = vi.fn(network.dial);
    const client = sender([invalid.url, alternate.url], { dialTcp: dial });
    const results = await Promise.all([client.send(delivery), client.send(delivery)]);
    for (const result of results) expect(result).toMatchObject({ ok: false, status: 502 });
    expect(dial.mock.calls).toEqual([["127.0.0.1", invalid.port]]);
    expect(invalid.requests).toHaveLength(0);
    expect(alternate.requests).toHaveLength(0);
  });

  it("reports an unknown delivery when an already submitted stream loses its receipt", async () => {
    const reached = await upstream((stream, index) => {
      if (index === 1) reply(stream);
      else stream.close(http2.constants.NGHTTP2_CANCEL);
    });
    const alternate = await upstream();
    const client = sender([reached.url, alternate.url]);
    expect((await client.send(delivery)).ok).toBe(true);
    expect(await client.send(delivery)).toEqual({ ok: false, status: 502, reason: "ApnsDeliveryUnknown" });
    expect(reached.sessions).toHaveLength(1);
    expect(reached.requests).toHaveLength(2);
    expect(alternate.requests).toHaveLength(0);
  });

  it("rejects a TLS peer that completes the handshake without ALPN h2", async () => {
    let received = 0;
    const tlsOnly = tls.createServer(identity, socket => socket.on("data", bytes => { received += bytes.length; }));
    const port = await network.listen(tlsOnly);
    const alternate = await upstream();
    const destroyTls = observeTlsDestroy();
    let wire!: Duplex;
    const result = await sender(["https://127.0.0.1:" + port, alternate.url], { dialTcp: (host, port) => {
      wire = network.dial(host, port);
      vi.spyOn(wire, "destroy");
      return wire;
    } }).send(delivery);
    expect(result).toEqual({ ok: false, status: 502, reason: "Http2Required" });
    expect(received).toBe(0);
    expect(alternate.requests).toHaveLength(0);
    const wrapper = destroyTls.mock.contexts.findIndex(isClientTls);
    expect(wrapper).toBeGreaterThanOrEqual(0);
    expect(destroyTls.mock.invocationCallOrder[wrapper]).toBeLessThan(vi.mocked(wire.destroy).mock.invocationCallOrder[0]!);
    await nextTurn();
    const reset = Object.assign(new Error("Carrier reset"), { code: "ECONNRESET" });
    expect(wire.emit("error", reset)).toBe(true);
  });

  it.each(["http", "https"])("authenticates an %s CONNECT tunnel and sends the provider bearer only inside target TLS", async scheme => {
    const peer = await upstream();
    const { port, connects } = await tunnelProxy(scheme, peer.port);
    const proxyPassword = "fixture:relay";
    const client = sender(peer.url, { proxyUrl: scheme + "://relay:" + encodeURIComponent(proxyPassword) + "@127.0.0.1:" + port });
    expect((await client.send(delivery)).ok).toBe(true);
    expect(connects).toHaveLength(1);
    expect(connects[0]!.url).toBe("127.0.0.1:" + peer.port);
    const expected = "Basic " + Buffer.from("relay:" + proxyPassword).toString("base64");
    expect(connects[0]!.headers["proxy-authorization"] === expected).toBe(true);
    expect(connects[0]!.headers.authorization).toBeUndefined();
    expect(connects[0]!.cleartext).toBe(0);
    expect(peer.requests[0]!.headers["proxy-authorization"]).toBeUndefined();
    expect(peer.requests[0]!.headers.authorization?.slice(7) === delivery.jwt).toBe(true);
  });

  it("retires a negotiated HTTPS tunnel on a carrier reset and handles late errors on every layer", async () => {
    const peer = await upstream();
    const { port, connects } = await tunnelProxy("https", peer.port);
    const destroyTls = observeTlsDestroy();
    const wires: Duplex[] = [];
    const client = sender(peer.url, { proxyUrl: "https://127.0.0.1:" + port, dialTcp: (host, port) => {
      const wire = network.dial(host, port);
      wires.push(wire);
      return wire;
    } });
    expect((await client.send(delivery)).ok).toBe(true);
    const first = wires[0]!;
    const closed = new Promise<void>(resolve => first.once("close", () => resolve()));
    const reset = Object.assign(new Error("Carrier reset"), { code: "ECONNRESET" });
    await nextTurn();
    expect(first.emit("error", reset)).toBe(true);
    await closed;
    const wrappers = new Set(destroyTls.mock.contexts.filter(isClientTls));
    expect(wrappers.size).toBe(2); // Target TLS and the TLS carrier used for CONNECT.
    for (const layer of [first, ...wrappers]) {
      expect(layer.emit("error", reset)).toBe(true);
      expect(layer.emit("error", reset)).toBe(true);
    }
    expect((await client.send(delivery)).ok).toBe(true);
    expect(connects).toHaveLength(2);
    expect(peer.requests).toHaveLength(2);
  });

  it("sends no proxy credentials or CONNECT request when an HTTPS proxy presents an untrusted certificate", async () => {
    const peer = await upstream();
    const proxy = https.createServer(untrusted);
    let connects = 0;
    proxy.on("connect", (_request, client) => { connects++; client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); });
    const proxyPort = await network.listen(proxy);
    const wire: Buffer[] = [];
    const observer = net.createServer(client => {
      const remote = network.dial("127.0.0.1", proxyPort);
      client.on("data", chunk => wire.push(Buffer.from(chunk)));
      client.once("close", () => remote.destroy());
      remote.once("error", () => client.destroy());
      client.pipe(remote).pipe(client);
    });
    const port = await network.listen(observer);
    const password = "proxy-certificate-fixture";
    const result = await sender(peer.url, { proxyUrl: "https://relay:" + password + "@127.0.0.1:" + port }).send(delivery);
    expect(result).toMatchObject({ ok: false, status: 502 });
    const bytes = Buffer.concat(wire);
    expect(bytes[0]).toBe(0x16); // TLS handshake record from the client.
    expect(bytes.toString("latin1").toLowerCase().includes("proxy-authorization")).toBe(false);
    expect(bytes.includes(Buffer.from("relay:" + password).toString("base64"))).toBe(false);
    expect(connects).toBe(0);
    expect(peer.sessions).toHaveLength(0);
  });

  it("stops on a proxy authentication failure without sending to the target or echoing proxy text", async () => {
    const peer = await upstream();
    const alternate = await upstream();
    let attempts = 0;
    const proxy = http.createServer();
    proxy.on("connect", (_request, client) => {
      attempts++;
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\nfixture-private-diagnostic");
    });
    const port = await network.listen(proxy);
    const result = await sender([peer.url, alternate.url], { proxyUrl: "http://127.0.0.1:" + port }).send(delivery);
    expect(result).toMatchObject({ ok: false, status: 502 });
    expect(JSON.stringify(result)).not.toContain("fixture-private-diagnostic");
    expect(attempts).toBe(1);
    expect(peer.requests).toHaveLength(0);
    expect(alternate.requests).toHaveLength(0);
  });
});

describe("Cloudflare APNs fetch transport", () => {
  it("cancels an overlong streaming receipt without waiting for its end", async () => {
    let canceled = false;
    const transport = new CloudflareApnsTransport(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(8193)); },
      cancel() { canceled = true; },
    }), { status: 400 }));
    expect(await transport.send(delivery)).toMatchObject({ ok: false, status: 502 });
    expect(canceled).toBe(true);
  });

  it("posts to the environment's fixed device endpoint, controls redirects, and passes safe receipt fields", async () => {
    const requests: Request[] = [];
    const bodies: string[] = [];
    const transport = new CloudflareApnsTransport(async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      bodies.push(await request.text());
      return requests.length === 1
        ? Response.json({ reason: "Unregistered", timestamp }, { status: 410, headers: { "apns-id": id } })
        : Response.json({ reason: "TooManyRequests" }, { status: 429, headers: { "retry-after": "3", "apns-id": id } });
    });
    expect(await transport.send(delivery)).toEqual({ ok: false, status: 410, reason: "Unregistered", timestamp, apnsId: id });
    expect(await transport.send({ ...delivery, env: "production" })).toEqual({
      ok: false, status: 429, reason: "TooManyRequests", retryAfterMs: 3000, apnsId: id,
    });
    expect(requests.map(r => new URL(r.url).origin)).toEqual(["https://api.sandbox.push.apple.com", "https://api.push.apple.com"]);
    for (const request of requests) {
      expect(new URL(request.url).pathname === "/3/device/" + token).toBe(true);
      expect(request.method).toBe("POST");
      expect(["error", "manual"]).toContain(request.redirect);
      expect(request.headers.get("authorization")?.slice(7) === delivery.jwt).toBe(true);
      for (const [header, value] of Object.entries(delivery.headers)) expect(request.headers.get(header)).toBe(value);
    }
    expect(bodies.map(body => JSON.parse(body))).toEqual([delivery.payload, delivery.payload]);
  });

  it("drops unrecognized provider diagnostics, unsafe IDs, and network exception messages", async () => {
    const marker = "fixture-private-diagnostic";
    let attempt = 0;
    const transport = new CloudflareApnsTransport(async () => {
      if (attempt++ > 0) throw new Error(marker + "/" + token);
      return Response.json({ reason: marker, privateField: token }, { status: 400, headers: { "apns-id": marker } });
    });
    const receipt = await transport.send(delivery);
    const failure = await transport.send(delivery);
    expect(receipt).toMatchObject({ ok: false, status: 400 });
    expect(failure.ok).toBe(false);
    for (const result of [receipt, failure]) {
      const text = JSON.stringify(result);
      expect(text.includes(token) || text.includes(marker)).toBe(false);
    }
  });
});
