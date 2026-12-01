import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { RequestListener } from "node:http";
import https from "node:https";
import type { AddressInfo, LookupFunction, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  createPinnedHttpsAgent, createPinnedWebSocket, pinnedFetch, verifyPeerSpkiSha256,
} from "../packages/env/src/pinned-tls.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = privateKey.export({ type: "pkcs8", format: "pem" });
const pin = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
const wrongPin = (pin[0] === "0" ? "1" : "0") + pin.slice(1);
let serverCert: X509Certificate;
let clientCert: X509Certificate;
let unrestrictedCert: X509Certificate;

beforeAll(() => {
  const directory = mkdtempSync(join(tmpdir(), "kulo-pin-test-"));
  const keyPath = join(directory, "test-key.pem");
  function issue(usage?: string) {
    const args = ["req", "-new", "-x509", "-key", keyPath, "-days", "2", "-subj", "/CN=kulo.test"];
    if (usage) args.push("-addext", `extendedKeyUsage=${usage}`);
    return new X509Certificate(execFileSync("openssl", args));
  }
  try {
    writeFileSync(keyPath, key, { mode: 0o600 });
    serverCert = issue("serverAuth");
    clientCert = issue("clientAuth");
    unrestrictedCert = issue();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

describe("offline pinned certificate verification", () => {
  it("matches the SPKI of the issuing key and accepts inclusive validity boundaries", () => {
    const start = serverCert.validFromDate.getTime();
    const end = serverCert.validToDate.getTime();
    expect(verifyPeerSpkiSha256({ raw: serverCert.raw }, pin, start)).toBeUndefined();
    expect(verifyPeerSpkiSha256(serverCert, pin, end)).toBeUndefined();
    expect(verifyPeerSpkiSha256(serverCert, pin, start - 1)).toMatchObject({ code: "kulo_cert_expired" });
    expect(verifyPeerSpkiSha256(serverCert, pin, end + 1)).toMatchObject({ code: "kulo_cert_expired" });
    expect(verifyPeerSpkiSha256(serverCert, wrongPin, start)).toMatchObject({ code: "kulo_spki_mismatch" });
  });

  it("requires serverAuth for each declared EKU and accepts an unrestricted certificate", () => {
    expect(verifyPeerSpkiSha256({ raw: clientCert.raw }, pin)).toMatchObject({ code: "kulo_cert_eku" });
    expect(verifyPeerSpkiSha256({ raw: unrestrictedCert.raw, ext_key_usage: ["2.5.29.37.0"] }, pin))
      .toMatchObject({ code: "kulo_cert_eku" });
    expect(verifyPeerSpkiSha256(unrestrictedCert, pin)).toBeUndefined();
  });

  it("rejects malformed pins and missing or unreadable DER certificates", () => {
    for (const invalid of [pin.slice(1), pin + "0", "AB".repeat(32), "g".repeat(64)]) {
      expect(verifyPeerSpkiSha256(serverCert, invalid)).toMatchObject({ code: "kulo_spki_invalid" });
    }
    expect(verifyPeerSpkiSha256(undefined, pin)).toMatchObject({ code: "kulo_cert_missing" });
    expect(verifyPeerSpkiSha256({ raw: Buffer.alloc(0) }, pin)).toMatchObject({ code: "kulo_cert_missing" });
    expect(verifyPeerSpkiSha256({ raw: Buffer.from("broken") }, pin)).toBeInstanceOf(Error);
  });

  it("isolates pool names by pin and node", () => {
    const options = { hostname: "kulo.test", port: 7790 };
    const primary = createPinnedHttpsAgent(pin, { nodeId: "primary" });
    const secondary = createPinnedHttpsAgent(pin, { nodeId: "standby" });
    const rotated = createPinnedHttpsAgent(wrongPin, { nodeId: "primary" });
    expect(primary.getName(options)).toMatch(`:${pin}:primary`);
    expect(new Set([primary, secondary, rotated].map(agent => agent.getName(options))).size).toBe(3);
  });
});

it("reports a synchronous IPv6 dial failure once and withholds the socket", () => {
  const error = new Error("failed to dial");
  const dial = vi.spyOn(tls, "connect").mockImplementation(() => { throw error; });
  try {
    const done = vi.fn();
    const value = createPinnedHttpsAgent(pin).createConnection({ host: "[::1]" }, done);
    expect(value).toBeUndefined();
    expect(done.mock.calls).toEqual([[error]]);
    expect(dial).toHaveBeenCalledWith(expect.objectContaining({
      host: "::1", servername: undefined, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"],
    }));
  } finally { dial.mockRestore(); }
});

it.each(["verified", "mismatch", "early close", "timeout", "agent shutdown"] as const)("gates socket delivery for %s", outcome => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const socket = Object.assign(new EventEmitter(), {
    getPeerCertificate: vi.fn(() => ({ raw: serverCert.raw })), destroy: vi.fn(),
  });
  const dial = vi.spyOn(tls, "connect").mockReturnValue(socket as unknown as tls.TLSSocket);
  try {
    const done = vi.fn();
    const timeoutMs = outcome === "timeout" ? 10 : 0;
    const agent = createPinnedHttpsAgent(outcome === "mismatch" ? wrongPin : pin, { timeoutMs });
    expect(agent.createConnection({ hostname: "kulo.test" }, done)).toBeUndefined();
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10);
    if (outcome !== "timeout") {
      expect(done).not.toHaveBeenCalled();
      if (outcome === "agent shutdown") agent.destroy();
      else socket.emit(outcome === "early close" ? "close" : "secureConnect");
    }
    socket.emit("close");
    socket.emit("secureConnect");
    expect(done).toHaveBeenCalledTimes(1);
    if (outcome === "verified") {
      expect(socket.getPeerCertificate).toHaveBeenCalledWith(true);
      expect(done).toHaveBeenCalledWith(null, socket);
      expect(socket.destroy).not.toHaveBeenCalled();
    } else {
      const code = {
        mismatch: "kulo_spki_mismatch", timeout: "kulo_tls_timeout",
        "early close": "kulo_tls_closed", "agent shutdown": "kulo_tls_closed",
      }[outcome];
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ code }));
      expect(socket.destroy.mock.invocationCallOrder[0]).toBeLessThan(done.mock.invocationCallOrder[0]!);
    }
  } finally { dial.mockRestore(); vi.useRealTimers(); }
});

it("cancels the unverified TLS socket when its WebSocket closes", async () => {
  const pending = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const dial = vi.spyOn(tls, "connect").mockReturnValue(pending as unknown as tls.TLSSocket);
  try {
    const ws = createPinnedWebSocket("wss://kulo.test/ws/env", { expectedSpkiSHA256: pin, timeoutMs: 0 });
    const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    const failed = once(ws, "error");
    ws.terminate();
    await failed;
    await closed;
    expect(pending.destroy).toHaveBeenCalledOnce();
  } finally { dial.mockRestore(); }
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function loopbackPeer(handler: RequestListener = (_req, res) => res.end("verified")) {
  const server = https.createServer({ key, cert: serverCert.toString(), ALPNProtocols: ["h2", "http/1.1"] }, handler);
  const observed = {
    applicationBytes: 0, connections: 0, sni: [] as (string | false)[], alpn: [] as (string | false | null)[],
  };
  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    observed.connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const firstDisconnect = new Promise<void>(resolve => server.once("connection", socket => socket.once("close", resolve)));
  // Install after Node's HTTP parser so adding a data listener exposes decrypted bytes.
  server.on("secureConnection", socket => {
    observed.sni.push(socket.servername || false);
    observed.alpn.push(socket.alpnProtocol);
    socket.on("data", (chunk: Buffer) => { observed.applicationBytes += chunk.length; });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  cleanups.push(async () => {
    sockets.forEach(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return { server, observed, firstDisconnect, port, origin: `https://127.0.0.1:${port}` };
}

function agentRequest(url: string, expectedPin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      agent: createPinnedHttpsAgent(expectedPin), method: "POST", headers: { authorization: "Bearer test-fixture" },
    }, res => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.once("end", () => resolve(body)).once("error", reject);
    });
    req.once("error", reject);
    req.end("test body");
  });
}

describe("pinned loopback TLS transports", () => {
  it("delivers an HTTPS Agent socket to the request after verifying an IP-literal peer", async () => {
    const peer = await loopbackPeer();
    await expect(agentRequest(peer.origin, pin)).resolves.toBe("verified");
    expect(peer.observed.sni).toEqual([false]);
    expect(peer.observed.alpn).toEqual(["http/1.1"]);
    expect(peer.observed.applicationBytes).toBeGreaterThan(0);
  });

  it("uses the bound lookup once, preserves SNI and Host, and round-trips binary data and headers", async () => {
    const peer = await loopbackPeer((req, res) => {
      res.writeHead(201, "Verified", {
        "X-Request-Method": req.method!, "X-Request-Host": req.headers.host!, "X-Marker": req.headers["x-marker"]!,
      });
      req.pipe(res);
    });
    const names: string[] = [];
    const lookup: LookupFunction = (hostname, _options, callback) => {
      names.push(hostname);
      callback(null, "127.0.0.1", 4);
    };
    const bytes = Uint8Array.of(0, 65, 239, 255);
    const response = await pinnedFetch(`https://kulo.test:${peer.port}/echo`, {
      method: "POST", headers: new Headers({ "X-Marker": "one" }), body: bytes,
    }, { expectedSpkiSHA256: pin, timeoutMs: 0, lookup });
    expect(response.ok).toBe(true);
    expect([response.status, response.statusText]).toEqual([201, "Verified"]);
    expect(response.headers.get("x-request-method")).toBe("POST");
    expect(response.headers.get("x-request-host")).toBe(`kulo.test:${peer.port}`);
    expect(response.headers.get("x-marker")).toBe("one");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(names).toEqual(["kulo.test"]);
    expect(peer.observed.sni).toEqual(["kulo.test"]);
  });

  it("performs a pinned WebSocket upgrade with headers and a subprotocol", async () => {
    const peer = await loopbackPeer();
    const wsServer = new WebSocketServer({ server: peer.server });
    wsServer.once("connection", (client, req) => client.send(req.headers["x-marker"]!.toString()));
    const ws = createPinnedWebSocket(peer.origin.replace("https:", "wss:"), {
      expectedSpkiSHA256: pin, headers: { "X-Marker": "ready" }, protocols: ["kulo"], perMessageDeflate: false,
    });
    try {
      const [body] = await once(ws, "message");
      expect(body.toString()).toBe("ready");
      expect(ws.protocol).toBe("kulo");
      expect(ws.extensions).toBe("");
    } finally { ws.terminate(); wsServer.close(); }
  });

  it.each(["agent", "fetch", "websocket"])("sends zero application bytes on a %s pin mismatch", async transport => {
    const peer = await loopbackPeer();
    let exchange: Promise<unknown>;
    if (transport === "agent") exchange = agentRequest(peer.origin, wrongPin);
    else if (transport === "fetch") {
      exchange = pinnedFetch(peer.origin, {
        method: "POST", headers: { authorization: "Bearer test-fixture" }, body: "test body",
      }, { expectedSpkiSHA256: wrongPin });
    } else {
      const ws = createPinnedWebSocket(peer.origin.replace("https:", "wss:"), {
        expectedSpkiSHA256: wrongPin, headers: { authorization: "Bearer test-fixture" },
      });
      exchange = once(ws, "open");
    }
    await expect(exchange).rejects.toMatchObject({ code: "kulo_spki_mismatch" });
    await peer.firstDisconnect;
    expect(peer.observed.applicationBytes).toBe(0);
  });

  it("rejects redirects by default and makes no request to a second origin", async () => {
    const other = await loopbackPeer();
    const peer = await loopbackPeer((_req, res) => { res.writeHead(302, { Location: other.origin }); res.end(); });
    const opts = { expectedSpkiSHA256: pin };
    await expect(pinnedFetch(peer.origin, undefined, opts)).rejects.toMatchObject({ code: "kulo_tls_redirect" });
    await expect(pinnedFetch(peer.origin, { redirect: "follow" }, opts)).rejects.toMatchObject({ code: "kulo_tls_redirect" });
    const response = await pinnedFetch(peer.origin, { redirect: "manual" }, opts);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(other.origin);
    await response.text();
    expect(other.observed.connections).toBe(0);
  });

  it("registers a device and proxies HTTP and browser WebSockets to its pinned self-signed Hub", async () => {
    const { startDevicePeer } = await import("../packages/env/src/peer.js");
    const clientToken = "client-test-fixture";
    const envToken = "env-test-fixture";
    const httpPaths: string[] = [];
    const wsPaths: string[] = [];
    const hub = await loopbackPeer((req, res) => {
      httpPaths.push(req.url!);
      if (req.headers.authorization !== `Bearer ${clientToken}`) { res.writeHead(401).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: ["from-hub"] }));
    });
    const hubSockets = new WebSocketServer({ server: hub.server });
    let registered = false;
    hubSockets.on("connection", (socket, req) => {
      wsPaths.push(req.url!);
      if (req.url === "/ws/env") {
        socket.once("message", raw => {
          const { type, envId, token } = JSON.parse(raw.toString());
          registered = type === "env.register" && envId === "pinned-peer" && token === envToken;
          if (registered) socket.send(JSON.stringify({ type: "hub.registered", envId }));
          else socket.close(1008);
        });
      } else if (req.url === "/ws/client" && req.headers.authorization === `Bearer ${clientToken}` && req.headers.origin === hub.origin) {
        socket.on("message", (data, binary) => socket.send(data, { binary }));
      } else { socket.close(1008); }
    });

    const dir = mkdtempSync(join(tmpdir(), "kulo-tls-peer-"));
    let peer: Awaited<ReturnType<typeof startDevicePeer>> | undefined;
    let browser: WebSocket | undefined;
    try {
      peer = await startDevicePeer({
        version: 1, deviceId: "pinned-peer", name: "Pinned peer", hubUrl: hub.origin, hubSpkiSHA256: pin,
        rootDir: join(dir, "workspace"), clientToken, envToken,
      }, { port: 0, configPath: join(dir, "settings", "connection.json") });
      await vi.waitFor(() => expect(registered).toBe(true), { timeout: 5_000 });
      await peer.ready;
      const headers = { authorization: `Bearer ${peer.authToken}`, origin: peer.url };
      const resource = `${peer.url}/api/pinned-check`;
      const response = await fetch(resource, { headers });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ items: ["from-hub"] });
      const wsUrl = peer.url.replace("http:", "ws:") + "/ws/client";
      browser = new WebSocket(wsUrl, { headers, handshakeTimeout: 5_000 });
      await once(browser, "open");
      const echo = once(browser, "message", { signal: AbortSignal.timeout(5_000) });
      browser.send("browser-to-hub");
      expect((await echo)[0].toString()).toBe("browser-to-hub");

      for (const [name, value] of [["forwarded", "for=192.0.2.1"], ["x-real-ip", "192.0.2.1"]] as const) {
        const forged = { ...headers, [name]: value };
        const denied = await fetch(resource, { headers: forged });
        expect(denied.status).toBe(403);
        await denied.text();
        const deniedWs = new WebSocket(wsUrl, { headers: forged, handshakeTimeout: 5_000 });
        await expect(once(deniedWs, "open")).rejects.toThrow("403");
      }
      expect(httpPaths.filter(path => path === "/api/pinned-check")).toHaveLength(1);
      expect(wsPaths).toEqual(["/ws/env", "/ws/client"]);
    } finally {
      try { await peer?.close(); }
      finally {
        browser?.terminate();
        for (const socket of hubSockets.clients) socket.terminate();
        hubSockets.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
