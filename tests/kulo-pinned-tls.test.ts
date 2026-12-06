import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import type { RequestListener } from "node:http";
import https from "node:https";
import type { AddressInfo, LookupFunction, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  CLUSTER_AUTH_HEADER, ClusterNonceGuard, DeviceRoleTransitions, generateClusterNodeKeyMaterial,
  pinnedFetch as envPinnedFetch, readPeerConfig, saveClusterMembership,
} from "@kulo/env";
import { parseDeviceJoinInput, type DevicePeerConfig } from "@kulo/protocol";
import { cliJoinInput, joinRunningHub, resolveChatConnection } from "../packages/cli/src/device-launch.js";
import { createPinnedHttpsAgent, createPinnedWebSocket, pinnedFetch, verifyPeerSpkiSha256 } from "../packages/env/src/pinned-tls.js";
import { startDevicePeer } from "../packages/env/src/peer.js";
import { ClusterFenceMonitor, getClusterProtectedPaths, probeRemoteClusterNode, resolveClusterPaths, runPreStartFence } from "../packages/hub/src/cluster-lifecycle.js";
import { fetchAndDecryptEnvelope } from "../packages/hub/src/cluster-sync-transport.js";
import {
  buildDemotedPeerConfig, ensureStandbyTlsIdentity, readTlsIdentitySpki,
  resolveClusterTlsIdentityFile, resolveClusterTlsIdentityParentDir, storedNodeTransport,
  syncTlsIdentityFromVaultToHub, syncTlsIdentityToVault,
} from "../packages/hub/src/cluster-tls-identity.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

vi.mock("@kulo/env", async (orig) => ({ ...(await orig<typeof import("@kulo/env")>()), pinnedFetch: vi.fn() }));

const j = path.join;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = privateKey.export({ type: "pkcs8", format: "pem" });
const pin = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
const wrongPin = (pin[0] === "0" ? "1" : "0") + pin.slice(1);
let serverCert: X509Certificate;
let clientCert: X509Certificate;
let unrestrictedCert: X509Certificate;

function issueCert(keyPath: string, usage?: string): Buffer {
  const args = ["req", "-new", "-x509", "-key", keyPath, "-days", "2", "-subj", "/CN=kulo.test"];
  if (usage) args.push("-addext", `extendedKeyUsage=${usage}`);
  return execFileSync("openssl", args);
}

beforeAll(() => {
  const dir = fs.mkdtempSync(j(os.tmpdir(), "kulo-pin-test-"));
  const kp = j(dir, "test-key.pem");
  try {
    fs.writeFileSync(kp, key, { mode: 0o600 });
    serverCert = new X509Certificate(issueCert(kp, "serverAuth"));
    clientCert = new X509Certificate(issueCert(kp, "clientAuth"));
    unrestrictedCert = new X509Certificate(issueCert(kp));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("offline pinned certificate verification", () => {
  it("verifies SPKI, inclusive validity bounds, EKU, malformed pins/DER, and pool isolation", () => {
    const [start, end] = [serverCert.validFromDate.getTime(), serverCert.validToDate.getTime()];
    expect([verifyPeerSpkiSha256({ raw: serverCert.raw }, pin, start), verifyPeerSpkiSha256(serverCert, pin, end), verifyPeerSpkiSha256(unrestrictedCert, pin)])
      .toEqual([undefined, undefined, undefined]);
    for (const [cert, expPin, now, code] of [
      [serverCert, pin, start - 1, "kulo_cert_expired"],
      [serverCert, pin, end + 1, "kulo_cert_expired"],
      [serverCert, wrongPin, start, "kulo_spki_mismatch"],
      [{ raw: clientCert.raw }, pin, undefined, "kulo_cert_eku"],
      [{ raw: unrestrictedCert.raw, ext_key_usage: ["2.5.29.37.0"] }, pin, undefined, "kulo_cert_eku"],
      [undefined, pin, undefined, "kulo_cert_missing"],
      [{ raw: Buffer.alloc(0) }, pin, undefined, "kulo_cert_missing"],
    ] as const) expect(verifyPeerSpkiSha256(cert, expPin, now)).toMatchObject({ code });
    for (const bad of [pin.slice(1), pin + "0", "AB".repeat(32), "g".repeat(64)]) {
      expect(verifyPeerSpkiSha256(serverCert, bad)).toMatchObject({ code: "kulo_spki_invalid" });
    }
    expect(verifyPeerSpkiSha256({ raw: Buffer.from("broken") }, pin)).toBeInstanceOf(Error);

    const opts = { hostname: "kulo.test", port: 7790 };
    const agents = [
      createPinnedHttpsAgent(pin, { nodeId: "primary" }),
      createPinnedHttpsAgent(pin, { nodeId: "standby" }),
      createPinnedHttpsAgent(wrongPin, { nodeId: "primary" }),
    ];
    expect(agents[0]!.getName(opts)).toMatch(`:${pin}:primary`);
    expect(new Set(agents.map((a) => a.getName(opts))).size).toBe(3);
  });

  it("reports synchronous IPv6 dial failure once and cancels unverified WS TLS sockets on close", async () => {
    const err = new Error("failed to dial");
    const dial = vi.spyOn(tls, "connect").mockImplementationOnce(() => { throw err; });
    registerCleanup(() => dial.mockRestore());
    const done = vi.fn();
    expect(createPinnedHttpsAgent(pin).createConnection({ host: "[::1]" }, done)).toBeUndefined();
    expect(done.mock.calls).toEqual([[err]]);
    expect(dial).toHaveBeenCalledWith(expect.objectContaining({ host: "::1", servername: undefined, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }));

    const pending = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    dial.mockReturnValueOnce(pending as unknown as tls.TLSSocket);
    const ws = createPinnedWebSocket("wss://kulo.test/ws/env", { expectedSpkiSHA256: pin, timeoutMs: 0 });
    const closed = new Promise<void>((r) => ws.once("close", () => r()));
    const failed = once(ws, "error");
    ws.terminate();
    await Promise.all([failed, closed]);
    expect(pending.destroy).toHaveBeenCalledOnce();
  });

  it.each([
    ["verified", undefined], ["mismatch", "kulo_spki_mismatch"], ["early close", "kulo_tls_closed"],
    ["timeout", "kulo_tls_timeout"], ["agent shutdown", "kulo_tls_closed"],
  ] as const)("gates socket delivery for %s", (outcome, code) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sock = Object.assign(new EventEmitter(), { getPeerCertificate: vi.fn(() => ({ raw: serverCert.raw })), destroy: vi.fn() });
    const dial = vi.spyOn(tls, "connect").mockReturnValue(sock as unknown as tls.TLSSocket);
    registerCleanup(() => dial.mockRestore());
    registerCleanup(() => vi.useRealTimers());
    const done = vi.fn();
    const agent = createPinnedHttpsAgent(outcome === "mismatch" ? wrongPin : pin, { timeoutMs: outcome === "timeout" ? 10 : 0 });
    expect([agent.createConnection({ hostname: "kulo.test" }, done), done.mock.calls.length]).toEqual([undefined, 0]);
    vi.advanceTimersByTime(10);
    if (outcome !== "timeout") {
      expect(done).not.toHaveBeenCalled();
      if (outcome === "agent shutdown") agent.destroy();
      else sock.emit(outcome === "early close" ? "close" : "secureConnect");
    }
    sock.emit("close");
    sock.emit("secureConnect");
    expect(done).toHaveBeenCalledTimes(1);
    if (!code) {
      expect(sock.getPeerCertificate).toHaveBeenCalledWith(true);
      expect(done).toHaveBeenCalledWith(null, sock);
      expect(sock.destroy).not.toHaveBeenCalled();
    } else {
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ code }));
      expect(sock.destroy.mock.invocationCallOrder[0]).toBeLessThan(done.mock.invocationCallOrder[0]!);
    }
  });
});

async function loopbackPeer(handler: RequestListener = (_req, res) => res.end("verified")) {
  const server = https.createServer({ key, cert: serverCert.toString(), ALPNProtocols: ["h2", "http/1.1"] }, handler);
  const obs = { bytes: 0, conns: 0, sni: [] as (string | false)[], alpn: [] as (string | false | null)[] };
  const socks = new Set<Socket>();
  server.on("connection", (s) => {
    obs.conns++;
    socks.add(s);
    s.once("close", () => socks.delete(s));
  });
  const firstClose = new Promise<void>((r) => server.once("connection", (s) => s.once("close", r)));
  server.on("secureConnection", (s) => {
    obs.sni.push(s.servername || false);
    obs.alpn.push(s.alpnProtocol);
    s.on("data", (c: Buffer) => { obs.bytes += c.length; });
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  registerCleanup(async () => {
    socks.forEach((s) => s.destroy());
    await new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
  });
  const { port } = server.address() as AddressInfo;
  return { server, obs, firstClose, port, origin: `https://127.0.0.1:${port}` };
}

const agentReq = (url: string, expectedPin: string) => new Promise<string>((resolve, reject) => {
  const req = https.request(url, { agent: createPinnedHttpsAgent(expectedPin), method: "POST", headers: { authorization: "Bearer test-fixture" } }, (res) => {
    res.setEncoding("utf8");
    let body = "";
    res.on("data", (c) => { body += c; });
    res.once("end", () => resolve(body)).once("error", reject);
  });
  req.once("error", reject);
  req.end("test body");
});

describe("pinned loopback TLS transports", () => {
  it("verifies IP-literal agent, bound lookup SNI/binary fetch, WS subprotocol, and redirect blocks", async () => {
    const ipPeer = await loopbackPeer();
    await expect(agentReq(ipPeer.origin, pin)).resolves.toBe("verified");
    expect([ipPeer.obs.sni, ipPeer.obs.alpn, ipPeer.obs.bytes > 0]).toEqual([[false], ["http/1.1"], true]);

    const echoPeer = await loopbackPeer((req, res) => {
      res.writeHead(201, "Verified", { "X-Request-Method": req.method!, "X-Request-Host": req.headers.host!, "X-Marker": req.headers["x-marker"]! });
      req.pipe(res);
    });
    const names: string[] = [];
    const lookup: LookupFunction = (h, _o, cb) => {
      names.push(h);
      cb(null, "127.0.0.1", 4);
    };
    const bytes = Uint8Array.of(0, 65, 239, 255);
    const res = await pinnedFetch(`https://kulo.test:${echoPeer.port}/echo`, {
      method: "POST", headers: new Headers({ "X-Marker": "one" }), body: bytes,
    }, { expectedSpkiSHA256: pin, timeoutMs: 0, lookup });
    expect([res.ok, res.status, res.statusText, res.headers.get("x-request-method"), res.headers.get("x-request-host"), res.headers.get("x-marker")])
      .toEqual([true, 201, "Verified", "POST", `kulo.test:${echoPeer.port}`, "one"]);
    expect([new Uint8Array(await res.arrayBuffer()), names, echoPeer.obs.sni]).toEqual([bytes, ["kulo.test"], ["kulo.test"]]);

    const wsPeer = await loopbackPeer();
    const wsSrv = new WebSocketServer({ server: wsPeer.server });
    registerCleanup(() => wsSrv.close());
    wsSrv.once("connection", (c, req) => c.send(req.headers["x-marker"]!.toString()));
    const ws = createPinnedWebSocket(wsPeer.origin.replace("https:", "wss:"), {
      expectedSpkiSHA256: pin, headers: { "X-Marker": "ready" }, protocols: ["kulo"], perMessageDeflate: false,
    });
    registerCleanup(() => ws.terminate());
    expect([(await once(ws, "message"))[0].toString(), ws.protocol, ws.extensions]).toEqual(["ready", "kulo", ""]);

    const other = await loopbackPeer();
    const redir = await loopbackPeer((_req, r) => {
      r.writeHead(302, { Location: other.origin });
      r.end();
    });
    for (const init of [undefined, { redirect: "follow" as const }]) {
      await expect(pinnedFetch(redir.origin, init, { expectedSpkiSHA256: pin })).rejects.toMatchObject({ code: "kulo_tls_redirect" });
    }
    const manual = await pinnedFetch(redir.origin, { redirect: "manual" }, { expectedSpkiSHA256: pin });
    expect([manual.status, manual.headers.get("location")]).toEqual([302, other.origin]);
    await manual.text();
    expect(other.obs.conns).toBe(0);
  });

  it.each(["agent", "fetch", "websocket"] as const)("sends zero application bytes on %s pin mismatch", async (kind) => {
    const peer = await loopbackPeer();
    const auth = { authorization: "Bearer test-fixture" };
    const ex = kind === "agent"
      ? agentReq(peer.origin, wrongPin)
      : kind === "fetch"
        ? pinnedFetch(peer.origin, { method: "POST", headers: auth, body: "test body" }, { expectedSpkiSHA256: wrongPin })
        : once(createPinnedWebSocket(peer.origin.replace("https:", "wss:"), { expectedSpkiSHA256: wrongPin, headers: auth }), "open");
    await expect(ex).rejects.toMatchObject({ code: "kulo_spki_mismatch" });
    await peer.firstClose;
    expect(peer.obs.bytes).toBe(0);
  });

  it("registers a device and proxies HTTP/WS to its pinned Hub while blocking forged forwarding headers", async () => {
    const [cTok, eTok] = ["client-test-fixture", "env-test-fixture"];
    const [httpPaths, wsPaths] = [[] as string[], [] as string[]];
    const hub = await loopbackPeer((req, res) => {
      httpPaths.push(req.url!);
      if (req.headers.authorization !== `Bearer ${cTok}`) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ items: ["from-hub"] }));
    });
    const wss = new WebSocketServer({ server: hub.server });
    registerCleanup(() => {
      for (const s of wss.clients) s.terminate();
      wss.close();
    });
    let registered = false;
    wss.on("connection", (sock, req) => {
      wsPaths.push(req.url!);
      if (req.url === "/ws/env") {
        sock.once("message", (raw) => {
          const { type, envId, token } = JSON.parse(raw.toString());
          registered = type === "env.register" && envId === "pinned-peer" && token === eTok;
          if (registered) sock.send(JSON.stringify({ type: "hub.registered", envId }));
          else sock.close(1008);
        });
      } else if (req.url === "/ws/client" && req.headers.authorization === `Bearer ${cTok}` && req.headers.origin === hub.origin) {
        sock.on("message", (d, binary) => sock.send(d, { binary }));
      } else sock.close(1008);
    });

    const dir = useTempDir("kulo-tls-peer-", { realpath: false });
    const peer = await startDevicePeer({
      version: 1, deviceId: "pinned-peer", name: "Pinned peer", hubUrl: hub.origin,
      hubSpkiSHA256: pin, rootDir: j(dir, "workspace"), clientToken: cTok, envToken: eTok,
    }, { port: 0, configPath: j(dir, "settings", "connection.json") });
    registerCleanup(() => peer.close());
    await vi.waitFor(() => expect(registered).toBe(true), { timeout: 5_000 });
    await peer.ready;

    const headers = { authorization: `Bearer ${peer.authToken}`, origin: peer.url };
    const resource = `${peer.url}/api/pinned-check`;
    const res = await fetch(resource, { headers });
    expect([res.status, await res.json()]).toEqual([200, { items: ["from-hub"] }]);
    const wsUrl = `${peer.url.replace("http:", "ws:")}/ws/client`;
    const browser = new WebSocket(wsUrl, { headers, handshakeTimeout: 5_000 });
    registerCleanup(() => browser.terminate());
    await once(browser, "open");
    const echo = once(browser, "message", { signal: AbortSignal.timeout(5_000) });
    browser.send("browser-to-hub");
    expect((await echo)[0].toString()).toBe("browser-to-hub");

    for (const [k, v] of [["forwarded", "for=192.0.2.1"], ["x-real-ip", "192.0.2.1"]] as const) {
      const forged = { ...headers, [k]: v };
      const denied = await fetch(resource, { headers: forged });
      expect(denied.status).toBe(403);
      await denied.text();
      await expect(once(new WebSocket(wsUrl, { headers: forged, handshakeTimeout: 5_000 }), "open")).rejects.toThrow("403");
    }
    expect([httpPaths.filter((p) => p === "/api/pinned-check").length, wsPaths]).toEqual([1, ["/ws/env", "/ws/client"]]);
  });
});

describe("cluster pinned transport, CLI pinning & TLS identity vault", () => {
  const [cPin, otherPin, origin] = ["a".repeat(64), "b".repeat(64), "https://primary.example"];
  const node = { nodeId: "primary", spkiSHA256: cPin };
  const keys = generateClusterNodeKeyMaterial();
  const plain = vi.fn<typeof fetch>();
  const pinned = vi.mocked(envPinnedFetch);
  const profile: DevicePeerConfig = {
    version: 1, name: "Test peer", deviceId: "standby", hubUrl: origin,
    hubSpkiSHA256: cPin, rootDir: "/tmp", clientToken: "test-client", envToken: "test-env",
  };
  const probe = () => probeRemoteClusterNode(origin, "standby", "test-client", new AbortController().signal, node);

  beforeEach(() => vi.stubGlobal("fetch", plain));
  afterEach(() => {
    vi.unstubAllGlobals();
    plain.mockReset();
    pinned.mockReset();
  });

  it.each([
    [origin, cPin, true], [origin, undefined, false], ["http://primary.example", cPin, false],
  ] as const)("chooses sync transport for %s (pin=%s)", async (url, fp, usePin) => {
    const resp = Response.json({ code: "standby_revoked" }, { status: 403 });
    plain.mockResolvedValue(resp);
    pinned.mockResolvedValue(resp);
    const reqPath = "/api/cluster/sync/manifest";
    await expect(fetchAndDecryptEnvelope({
      config: {
        hubId: "group", nodeId: "standby", syncToken: "test-sync", getClusterEpoch: () => 1,
        getPrimaryUrl: () => url, ...(fp && { getPrimaryNodeId: () => node.nodeId, getPrimarySpkiSHA256: () => fp }),
      },
      keys, stopSignal: new AbortController().signal, senderIdentityPub: keys.ed25519PublicKey,
    }, "GET", reqPath, undefined, "manifest")).rejects.toMatchObject({ status: 403, code: "standby_revoked" });
    const headers = expect.objectContaining({ [CLUSTER_AUTH_HEADER]: expect.any(String) });
    if (usePin) {
      expect(pinned).toHaveBeenCalledWith(url + reqPath, expect.objectContaining({ headers, redirect: "error" }), { expectedSpkiSHA256: cPin, nodeId: node.nodeId });
      expect(plain).not.toHaveBeenCalled();
    } else {
      expect(plain).toHaveBeenCalledWith(url + reqPath, expect.objectContaining({ headers }));
      expect([plain.mock.calls[0]?.[1]?.redirect, pinned.mock.calls.length]).toEqual([undefined, 0]);
    }
  });

  it("re-signs legacy status path after 404, keeps non-404 on new path, and recovers per-device fence pin", async () => {
    const guard = new ClusterNonceGuard();
    const paths: string[] = [];
    const status = { hubId: "group", nodeId: "primary", role: "primary", epoch: 2 };
    pinned.mockImplementation(async (url, init, options) => {
      const pathWithQuery = new URL(url).pathname;
      paths.push(pathWithQuery);
      expect(options).toMatchObject({ expectedSpkiSHA256: cPin, nodeId: node.nodeId });
      const hdrs = new Headers(init?.headers);
      expect(hdrs.has("authorization")).toBe(false);
      expect(guard.verifyAndConsume({ method: "GET", pathWithQuery, headerValue: hdrs.get(CLUSTER_AUTH_HEADER) ?? undefined, resolveSecret: () => "test-client" }))
        .toMatchObject({ ok: true, nodeId: "standby" });
      return paths.length === 1 ? new Response(null, { status: 404 }) : Response.json(status);
    });
    await expect(probe()).resolves.toEqual(status);
    expect(paths).toEqual(["/api/cluster/node/status", "/_kulo/cluster/status"]);
    for (const code of [401, 403, 405, 500]) {
      pinned.mockReset();
      pinned.mockResolvedValue(new Response(null, { status: code }));
      await expect(probe()).resolves.toBeNull();
      expect(pinned).toHaveBeenCalledOnce();
    }
    expect(plain).not.toHaveBeenCalled();

    pinned.mockReset();
    const dir = useTempDir("kulo-pinned-fence-", { realpath: false });
    const cPaths = resolveClusterPaths(dir);
    fs.mkdirSync(cPaths.hubStateDir, { recursive: true });
    const dev = { id: node.nodeId, name: "New primary", rootDir: dir, pairedAt: 1, standby: true, envToken: "test-env-remote", clientToken: "test-client-remote", mobileSpkiSHA256: cPin };
    fs.writeFileSync(j(cPaths.hubStateDir, "devices.json"), JSON.stringify({
      version: 1, hubId: "group", enabled: true, localNodeId: "old", mobileSpkiSHA256: otherPin, devices: [dev],
    }));
    const endpoints = [{ route: "public" as const, origin, tlsPinned: true }];
    const sb = { nodeId: node.nodeId, name: dev.name, role: "standby" as const, priority: 1, online: true, urls: [origin] };
    saveClusterMembership(cPaths.clusterMembershipPath, {
      version: 1, hubId: "group", nodeId: "old", epoch: 1, myRole: "primary", primaryNodeId: "old", preferredPrimaryNodeId: "old", updatedAt: 1,
      selfTokens: { envToken: "test-env", clientToken: "test-client", syncToken: "test-sync" },
      hubs: [{ ...sb, nodeId: "sibling" }, { ...sb, endpoints }],
    });
    pinned.mockResolvedValue(Response.json({ ...status, active: true }));
    expect(await runPreStartFence(cPaths, { defaultRootDir: dir }))
      .toMatchObject({ action: "start_peer", peerConfig: { hubUrl: origin, hubSpkiSHA256: cPin, hubEndpoints: endpoints } });
    expect(pinned.mock.calls[0]?.[2]).toMatchObject({ nodeId: node.nodeId, expectedSpkiSHA256: cPin });
    expect([pinned.mock.calls.length, plain.mock.calls.length]).toEqual([1, 0]);
  });

  it("scopes CLI credentials/pin to paired hub and passes pinned invitations through role switch", async () => {
    const readCfg = vi.fn(() => profile);
    const other = "wss://other.example/ws/client";
    expect([
      resolveChatConnection([], {}, readCfg),
      resolveChatConnection(["--url", other], {}, readCfg),
      resolveChatConnection(["--url", other, "--spki", otherPin, "--token", "test-explicit"], {}, readCfg),
      readCfg.mock.calls.length,
    ]).toEqual([
      { wsUrl: "wss://primary.example/ws/client", authToken: profile.clientToken, spkiSHA256: cPin },
      { wsUrl: other, authToken: undefined },
      { wsUrl: other, authToken: "test-explicit", spkiSHA256: otherPin },
      1,
    ]);
    expect(() => resolveChatConnection(["--spki", otherPin], {}, readCfg)).toThrow("指纹不一致");

    const invite = "test-invitation-credential-for-joining";
    const args = ["--hub", origin, "--invite", invite];
    const input = cliJoinInput(args, profile);
    expect([
      input.spkiSHA256,
      cliJoinInput(["--hub", "https://other.example", "--invite", invite], profile).spkiSHA256,
      cliJoinInput([...args, "--spki=" + otherPin], null).spkiSHA256,
    ]).toEqual([cPin, undefined, otherPin]);
    const local = new URL("http://127.0.0.1:7788");
    let id: string | null = null;
    plain.mockImplementation(async (url, init) => {
      const t = new URL(String(url));
      expect(t.origin).toBe(local.origin);
      if (t.pathname === "/api/devices/join") {
        const body = JSON.parse(String(init?.body));
        expect(parseDeviceJoinInput(body.input, body.token)).toEqual(input);
        id = new Headers(init?.headers).get("x-kulo-transition-id");
        return new Response(null, { status: 202 });
      }
      expect(t.searchParams.get("id")).toBe(id);
      return Response.json({ id, status: "ready", targetRole: "joined" });
    });
    await expect(joinRunningHub(async () => local, input, async () => false)).resolves.toBe(local);
    expect(pinned).not.toHaveBeenCalled();
  });

  function writeIdentity(dir: string, scratch: string): string {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const kf = j(scratch, "fixture.pem");
    fs.writeFileSync(kf, privPem, { mode: 0o600 });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(j(dir, "fixture-identity.json"), JSON.stringify({ certificate: issueCert(kf).toString("utf8"), privateKey: privPem }), { mode: 0o600 });
    return createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("hex");
  }

  it("archives, replaces, restores, and protects per-cluster PEM TLS identity in vault", async () => {
    const data = useTempDir("kulo-cluster-identity-", { realpath: false });
    const [hub, mobile] = [j(data, "custom-hub"), j(data, "custom-hub", "mobile-connect")];
    const first = writeIdentity(mobile, data);
    fs.writeFileSync(j(mobile, "listener.json"), '{"port":7777}');
    fs.mkdirSync(j(mobile, "tsnet"));
    expect(syncTlsIdentityToVault(hub, data, "group")).toBe(first);
    const vault = resolveClusterTlsIdentityFile(data, "group");
    expect([vault, fs.readdirSync(path.dirname(vault))]).toEqual([j(data, "tls-identities", "group", "mobile-connect", "fixture-identity.json"), ["fixture-identity.json"]]);
    expect(getClusterProtectedPaths(resolveClusterPaths(data))).toContain(j(data, "tls-identities"));
    if (process.platform !== "win32") {
      for (const d of [path.dirname(vault), resolveClusterTlsIdentityParentDir(data, "group"), j(data, "tls-identities")]) {
        expect(fs.statSync(d).mode & 0o777).toBe(0o700);
      }
      expect(fs.statSync(vault).mode & 0o777).toBe(0o600);
    }

    const second = writeIdentity(mobile, data);
    expect(() => syncTlsIdentityFromVaultToHub(data, "group", hub, second)).toThrow("已公布的指纹");
    expect([readTlsIdentitySpki(j(mobile, "fixture-identity.json")), syncTlsIdentityToVault(hub, data, "group"), readTlsIdentitySpki(vault)]).toEqual([second, second, second]);
    const restored = j(data, "restored-hub");
    expect([
      syncTlsIdentityFromVaultToHub(data, "group", restored),
      fs.readdirSync(j(restored, "mobile-connect")),
      readTlsIdentitySpki(j(restored, "mobile-connect", "fixture-identity.json")),
    ]).toEqual([second, ["fixture-identity.json"], second]);

    const opts = { hubStateDir: hub, connectorOptions: { binaryPath: j(data, "absent-connector") } };
    fs.writeFileSync(j(hub, "devices.json"), JSON.stringify({ hubId: "local-group" }));
    await expect(ensureStandbyTlsIdentity(data, "group", opts)).resolves.toBe(second);
    if (fs.existsSync(j(data, "tls-identities", "GROUP"))) {
      await expect(ensureStandbyTlsIdentity(data, "GROUP", opts)).rejects.toThrow("大小写");
    }
    await expect(ensureStandbyTlsIdentity(data, "local-group", opts)).resolves.toBe(second);
    await expect(ensureStandbyTlsIdentity(data, "foreign-group", opts)).rejects.toMatchObject({ code: "connector_not_built" });
    expect(fs.existsSync(resolveClusterTlsIdentityFile(data, "foreign-group"))).toBe(false);
    expect(() => resolveClusterTlsIdentityFile(data, "../outside")).toThrow();
    if (process.platform !== "win32") {
      const foreign = j(data, "foreign");
      fs.mkdirSync(foreign);
      fs.symlinkSync(foreign, resolveClusterTlsIdentityParentDir(data, "linked"));
      expect(() => syncTlsIdentityToVault(hub, data, "linked")).toThrow();
      expect(fs.readdirSync(foreign)).toEqual([]);
    }
  });

  it("reconstructs standby TLS port, persists confirmed demotion, and fences across handover pause", async () => {
    const [prevPub, relay] = ["https://former.example:7790", "https://relay.example:7790"];
    const direct = { route: "lan" as const, origin: "https://192.168.1.2:49381" };
    const tr = storedNodeTransport({
      id: "standby", name: "Standby", rootDir: "/tmp", envToken: "test-env", clientToken: "test-client",
      listenPort: 7788, info: { ips: ["192.168.1.2"] }, mobileSpkiSHA256: cPin, mobileDirectEndpoints: [direct],
      publicAccess: { enabled: true, port: 7791, customHost: "new.example" },
    }, {
      nodeId: "standby", name: "Standby", role: "standby", priority: 1, online: true, urls: [prevPub, relay],
      endpoints: [{ route: "public", origin: prevPub }, { route: "relay", origin: relay, relayNodeId: "bridge" }],
    });
    expect(tr.urls).not.toContain(prevPub);
    expect(tr.endpoints?.map(({ route, origin: o }) => [route, o])).toEqual([["lan", direct.origin], ["public", "https://new.example:7791"], ["relay", relay]]);

    const dir = useTempDir("kulo-confirmed-demotion-", { realpath: false });
    const cfgPath = j(dir, "peer.json");
    const [startHub, startPeer] = [vi.fn(), vi.fn(async () => ({ ready: Promise.reject(new Error("temporary disconnect")) }))];
    const roles = new DeviceRoleTransitions({ startHub, startPeer, configPath: cfgPath });
    const endpoints = [{ route: "public" as const, origin, tlsPinned: true }];
    const change = roles.demoteToPeer(buildDemotedPeerConfig({
      name: "Old primary", deviceId: "old", rootDir: dir, hubUrl: origin,
      cluster: {
        version: 1, hubId: "group", epoch: 2, primaryNodeId: "primary", preferredPrimaryNodeId: "old", updatedAt: 1,
        hubs: [{ ...node, name: "New primary", priority: 0, role: "primary", online: true, urls: [origin], endpoints }],
      },
      selfTokens: { envToken: "test-env", clientToken: "test-client", syncToken: "test-standby-sync-token" },
      standbyPublicKey: keys.x25519PublicKey, publicAccess: { enabled: true, port: 7790 },
    }));
    expect(readPeerConfig(cfgPath)).toMatchObject({ hubId: "group", hubSpkiSHA256: cPin, hubEndpoints: endpoints, standby: { enabled: true }, publicAccess: { enabled: true, allowRelay: false } });
    expect(startPeer).not.toHaveBeenCalled();
    await change.start();
    expect([change.receipt.status, startPeer.mock.calls.length, startHub.mock.calls.length]).toEqual(["failed", 1, 0]);
    expect(readPeerConfig(cfgPath)).toMatchObject({ deviceId: "old", hubId: "group" });

    let finish!: (r: Response) => void;
    pinned.mockReturnValueOnce(new Promise((r) => { finish = r; }));
    const onHigher = vi.fn().mockRejectedValueOnce(new Error("temporary storage failure"));
    const mon = new ClusterFenceMonitor({
      getHubId: () => "group", getLocalNodeId: () => "old", getLocalEpoch: () => 1,
      getLocalPrimaryNodeId: () => "old", getPreferredPrimaryNodeId: () => "old",
      getSelfClientToken: () => "test-client", onHigherAuthorityDetected: onHigher,
      getRemoteClusterHubs: () => [{ ...node, name: "New primary", role: "standby", priority: 1, online: true, urls: [origin] }],
    });
    registerCleanup(() => mon.stop());
    const st = { hubId: "group", nodeId: "primary", role: "primary", active: true, epoch: 2 };
    const inFlight = mon.checkNow();
    expect(pinned).toHaveBeenCalledOnce();
    mon.pause();
    mon.start();
    finish(Response.json(st));
    await inFlight;
    expect(onHigher).not.toHaveBeenCalled();
    for (const n of [1, 2]) {
      pinned.mockResolvedValueOnce(Response.json(st));
      await mon.checkNow();
      expect(onHigher).toHaveBeenCalledTimes(n);
    }
  });
});
