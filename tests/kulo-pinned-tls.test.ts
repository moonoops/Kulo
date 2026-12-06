import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import type { RequestListener } from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import path from "node:path";
import tls from "node:tls";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import * as E from "@kulo/env";
import * as H from "@kulo/hub";
import { ClusterFenceMonitor } from "../packages/hub/src/cluster-lifecycle.js";
import { ensureStandbyTlsIdentity, readTlsIdentitySpki, resolveClusterTlsIdentityFile, resolveClusterTlsIdentityParentDir, syncTlsIdentityFromVaultToHub, syncTlsIdentityToVault } from "../packages/hub/src/cluster-tls-identity.js";
import { parseDeviceJoinInput } from "@kulo/protocol";
import { cliJoinInput, joinRunningHub, resolveChatConnection } from "../packages/cli/src/device-launch.js";
import { createPinnedHttpsAgent, createPinnedWebSocket, pinnedFetch, verifyPeerSpkiSha256 } from "../packages/env/src/pinned-tls.js";
import { probeRemoteClusterNode } from "../packages/hub/src/cluster-lifecycle.js";
import { fetchAndDecryptEnvelope } from "../packages/hub/src/cluster-sync-extras.js";
import { buildDemotedPeerConfig, storedNodeTransport } from "../packages/hub/src/cluster-tls-identity.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { connectWsClient, listenServer, waitWsClosed, wsUpgradeStatus } from "./helpers/net-ws-harness.js";
import { createDeferred, registerCleanup, useTempDir, writeFile, writeJson } from "./helpers/temp-env.js";

vi.mock("@kulo/env", async (orig) => ({ ...(await orig<typeof import("@kulo/env")>()), pinnedFetch: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const has = (a: unknown, b: object) => expect(a).toMatchObject(b);
const calls = (f: { mock: { calls: unknown[] } }) => f.mock.calls.length;
const j = path.join;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const key = privateKey.export({ type: "pkcs8", format: "pem" });
const pin = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
const wrongPin = (pin[0] === "0" ? "1" : "0") + pin.slice(1);
let serverCert: X509Certificate;
let clientCert: X509Certificate;
let unrestrictedCert: X509Certificate;

const issueCert = (kp: string, usage?: string) =>
  execFileSync("openssl", ["req", "-new", "-x509", "-key", kp, "-days", "2", "-subj", "/CN=kulo.test", ...(usage ? ["-addext", `extendedKeyUsage=${usage}`] : [])]);

beforeAll(() => {
  const dir = useTempDir("kulo-pin-test-", { autoCleanup: false });
  const kp = j(dir, "test-key.pem");
  try {
    writeFile(kp, key, 0o600);
    [serverCert, clientCert, unrestrictedCert] = [new X509Certificate(issueCert(kp, "serverAuth")), new X509Certificate(issueCert(kp, "clientAuth")), new X509Certificate(issueCert(kp))];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("offline pinned certificate verification", () => {
  it("verifies SPKI, EKU, bad DER, pool isolation & gating", async () => {
    const ver = verifyPeerSpkiSha256;
    const [start, end] = [serverCert.validFromDate.getTime(), serverCert.validToDate.getTime()];
    eq([ver({ raw: serverCert.raw }, pin, start), ver(serverCert, pin, end), ver(unrestrictedCert, pin)], [undefined, undefined, undefined]);
    for (const [cert, expPin, now, code] of [
      [serverCert, pin, start - 1, "kulo_cert_expired"], [serverCert, pin, end + 1, "kulo_cert_expired"],
      [serverCert, wrongPin, start, "kulo_spki_mismatch"], [{ raw: clientCert.raw }, pin, undefined, "kulo_cert_eku"],
      [{ raw: unrestrictedCert.raw, ext_key_usage: ["2.5.29.37.0"] }, pin, undefined, "kulo_cert_eku"],
      [undefined, pin, undefined, "kulo_cert_missing"], [{ raw: Buffer.alloc(0) }, pin, undefined, "kulo_cert_missing"],
    ] as const) has(ver(cert, expPin, now)!, { code });
    for (const bad of [pin.slice(1), pin + "0", "AB".repeat(32), "g".repeat(64)]) has(ver(serverCert, bad)!, { code: "kulo_spki_invalid" });
    expect(ver({ raw: Buffer.from("broken") }, pin)).toBeInstanceOf(Error);

    const mkAgent = createPinnedHttpsAgent;
    const opts = { hostname: "kulo.test", port: 7790 };
    const agents = [mkAgent(pin, { nodeId: "primary" }), mkAgent(pin, { nodeId: "standby" }), mkAgent(wrongPin, { nodeId: "primary" })];
    expect(agents[0]!.getName(opts)).toMatch(`:${pin}:primary`);
    is(new Set(agents.map((a) => a.getName(opts))).size, 3);

    const err = new Error("failed to dial");
    const dial = vi.spyOn(tls, "connect").mockImplementationOnce(() => { throw err; });
    const done = vi.fn();
    eq([mkAgent(pin).createConnection({ host: "[::1]" }, done), done.mock.calls], [undefined, [[err]]]);
    expect(dial).toHaveBeenCalledWith(expect.objectContaining({ host: "::1", servername: undefined, rejectUnauthorized: false, ALPNProtocols: ["http/1.1"] }));

    const pending = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    dial.mockReturnValueOnce(pending as never);
    const ws = createPinnedWebSocket("wss://kulo.test/ws/env", { expectedSpkiSHA256: pin, timeoutMs: 0 });
    const [failed, closed] = [once(ws, "error"), waitWsClosed(ws)];
    ws.terminate();
    await Promise.all([failed, closed]);
    is(calls(pending.destroy), 1);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const [outcome, code] of [
      ["verified", undefined], ["mismatch", "kulo_spki_mismatch"], ["early close", "kulo_tls_closed"],
      ["timeout", "kulo_tls_timeout"], ["agent shutdown", "kulo_tls_closed"],
    ] as const) {
      const sock = Object.assign(new EventEmitter(), { getPeerCertificate: vi.fn(() => ({ raw: serverCert.raw })), destroy: vi.fn() });
      dial.mockReturnValue(sock as never);
      const cb = vi.fn();
      const agent = mkAgent(outcome === "mismatch" ? wrongPin : pin, { timeoutMs: outcome === "timeout" ? 10 : 0 });
      eq([agent.createConnection({ hostname: "kulo.test" }, cb), calls(cb)], [undefined, 0]);
      vi.advanceTimersByTime(10);
      if (outcome !== "timeout") {
        is(calls(cb), 0);
        if (outcome === "agent shutdown") agent.destroy();
        else sock.emit(outcome === "early close" ? "close" : "secureConnect");
      }
      sock.emit("close");
      sock.emit("secureConnect");
      is(calls(cb), 1);
      if (!code) {
        expect(sock.getPeerCertificate).toHaveBeenCalledWith(true);
        expect(cb).toHaveBeenCalledWith(null, sock);
        is(calls(sock.destroy), 0);
      } else {
        expect(cb).toHaveBeenCalledWith(expect.objectContaining({ code }));
        expect(sock.destroy.mock.invocationCallOrder[0]).toBeLessThan(cb.mock.invocationCallOrder[0]!);
      }
    }
  });
});

async function loopbackPeer(handler: RequestListener = (_req, res) => res.end("verified")) {
  const server = https.createServer({ key, cert: serverCert.toString(), ALPNProtocols: ["h2", "http/1.1"] }, handler);
  const obs = { bytes: 0, conns: 0, sni: [] as (string | false)[], alpn: [] as (string | false | null)[] };
  const firstClose = createDeferred();
  server.on("connection", (s) => {
    if (++obs.conns === 1) s.once("close", firstClose.resolve);
  });
  server.on("secureConnection", (s) => {
    obs.sni.push(s.servername || false);
    obs.alpn.push(s.alpnProtocol);
    s.on("data", (c: Buffer) => { obs.bytes += c.length; });
  });
  const port = await listenServer(server);
  return { server, obs, firstClose: firstClose.promise, port, origin: `https://127.0.0.1:${port}` };
}

const agentReq = (url: string, expectedPin: string) => new Promise<string>((resolve, reject) => {
  const req = https.request(url, { agent: createPinnedHttpsAgent(expectedPin), method: "POST", headers: { authorization: "Bearer test-fixture" } }, (res) => {
    res.setEncoding("utf8");
    let body = "";
    res.on("data", (c) => { body += c; }).once("end", () => resolve(body)).once("error", reject);
  });
  req.once("error", reject).end("test body");
});

describe("pinned loopback TLS transports", () => {
  it("verifies IP agent, SNI/binary, WS, redirects & mismatch", async () => {
    const ipPeer = await loopbackPeer();
    await expect(agentReq(ipPeer.origin, pin)).resolves.toBe("verified");
    eq([ipPeer.obs.sni, ipPeer.obs.alpn, ipPeer.obs.bytes > 0], [[false], ["http/1.1"], true]);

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
    eq(
      [res.ok, res.status, res.statusText, res.headers.get("x-request-method"), res.headers.get("x-request-host"), res.headers.get("x-marker")],
      [true, 201, "Verified", "POST", `kulo.test:${echoPeer.port}`, "one"],
    );
    eq([new Uint8Array(await res.arrayBuffer()), names, echoPeer.obs.sni], [bytes, ["kulo.test"], ["kulo.test"]]);

    const wsPeer = await loopbackPeer();
    const wsSrv = new WebSocketServer({ server: wsPeer.server });
    registerCleanup(() => wsSrv.close());
    wsSrv.once("connection", (c, req) => c.send(req.headers["x-marker"]!.toString()));
    const ws = createPinnedWebSocket(wsPeer.origin.replace("https:", "wss:"), {
      expectedSpkiSHA256: pin, headers: { "X-Marker": "ready" }, protocols: ["kulo"], perMessageDeflate: false,
    });
    registerCleanup(() => ws.terminate());
    eq([(await once(ws, "message"))[0].toString(), ws.protocol, ws.extensions], ["ready", "kulo", ""]);

    const other = await loopbackPeer();
    const redir = await loopbackPeer((_req, r) => r.writeHead(302, { Location: other.origin }).end());
    for (const init of [undefined, { redirect: "follow" as const }]) {
      await expect(pinnedFetch(redir.origin, init, { expectedSpkiSHA256: pin })).rejects.toMatchObject({ code: "kulo_tls_redirect" });
    }
    const manual = await pinnedFetch(redir.origin, { redirect: "manual" }, { expectedSpkiSHA256: pin });
    eq([manual.status, manual.headers.get("location")], [302, other.origin]);
    await manual.text();
    is(other.obs.conns, 0);

    const auth = { authorization: "Bearer test-fixture" };
    for (const kind of ["agent", "fetch", "websocket"] as const) {
      const peer = await loopbackPeer();
      const ex = kind === "agent"
        ? agentReq(peer.origin, wrongPin)
        : kind === "fetch"
          ? pinnedFetch(peer.origin, { method: "POST", headers: auth, body: "test body" }, { expectedSpkiSHA256: wrongPin })
          : once(createPinnedWebSocket(peer.origin.replace("https:", "wss:"), { expectedSpkiSHA256: wrongPin, headers: auth }), "open");
      await expect(ex).rejects.toMatchObject({ code: "kulo_spki_mismatch" });
      await peer.firstClose;
      is(peer.obs.bytes, 0);
    }
  });

  it("proxies HTTP/WS to pinned Hub & blocks forged headers", async () => {
    const [cTok, eTok] = ["client-test-fixture", "env-test-fixture"];
    const [httpPaths, wsPaths] = [[] as string[], [] as string[]];
    const hub = await loopbackPeer((req, res) => {
      httpPaths.push(req.url!);
      if (req.headers.authorization !== `Bearer ${cTok}`) return void res.writeHead(401).end();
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
    const cfg = makePeerConfig({ deviceId: "pinned-peer", name: "Pinned peer", hubUrl: hub.origin, hubSpkiSHA256: pin, rootDir: j(dir, "workspace"), clientToken: cTok, envToken: eTok });
    const peer = await E.startDevicePeer(cfg, { port: 0, configPath: j(dir, "settings", "connection.json") });
    registerCleanup(() => peer.close());
    await vi.waitFor(() => is(registered, true), { timeout: 5_000 });
    await peer.ready;

    const headers = { authorization: `Bearer ${peer.authToken}`, origin: peer.url };
    const resource = `${peer.url}/api/pinned-check`;
    const res = await fetch(resource, { headers });
    eq([res.status, await res.json()], [200, { items: ["from-hub"] }]);
    const wsUrl = `${peer.url.replace("http:", "ws:")}/ws/client`;
    const browser = await connectWsClient<string>(wsUrl, { headers });
    browser.sendRaw("browser-to-hub");
    is(await browser.nextJson(5_000), "browser-to-hub");

    for (const [k, v] of [["forwarded", "for=192.0.2.1"], ["x-real-ip", "192.0.2.1"]] as const) {
      const forged = { ...headers, [k]: v };
      const denied = await fetch(resource, { headers: forged });
      is(denied.status, 403);
      await denied.text();
      is(await wsUpgradeStatus(wsUrl, forged), 403);
    }
    eq([httpPaths.filter((p) => p === "/api/pinned-check").length, wsPaths], [1, ["/ws/env", "/ws/client"]]);
  });
});

describe("cluster pinned transport, CLI pinning & TLS vault", () => {
  const [cPin, otherPin, origin] = ["a".repeat(64), "b".repeat(64), "https://primary.example"];
  const node = { nodeId: "primary", spkiSHA256: cPin };
  const hubRec = (over = {}) => ({ ...node, name: "New primary", role: "standby" as const, priority: 1, online: true, urls: [origin], ...over });
  const keys = E.generateClusterNodeKeyMaterial();
  const plain = vi.fn<typeof fetch>();
  const pinned = vi.mocked(E.pinnedFetch);
  const profile = makePeerConfig({ name: "Test peer", deviceId: "standby", hubUrl: origin, hubSpkiSHA256: cPin, rootDir: "/tmp", clientToken: "test-client", envToken: "test-env" });
  const probe = () => probeRemoteClusterNode(origin, "standby", "test-client", new AbortController().signal, node);

  beforeEach(() => vi.stubGlobal("fetch", plain));
  afterEach(() => {
    vi.unstubAllGlobals();
    plain.mockReset();
    pinned.mockReset();
  });

  it("selects sync transport, re-signs status & fences pin", async () => {
    const reqPath = "/api/cluster/sync/manifest";
    for (const [url, fp, usePin] of [[origin, cPin, true], [origin, undefined, false], ["http://primary.example", cPin, false]] as const) {
      const res403 = () => Response.json({ code: "standby_revoked" }, { status: 403 });
      plain.mockReset().mockResolvedValue(res403());
      pinned.mockReset().mockResolvedValue(res403());
      await expect(fetchAndDecryptEnvelope({
        config: {
          hubId: "group", nodeId: "standby", syncToken: "test-sync", getClusterEpoch: () => 1,
          getPrimaryUrl: () => url, ...(fp && { getPrimaryNodeId: () => node.nodeId, getPrimarySpkiSHA256: () => fp }),
        },
        keys, stopSignal: new AbortController().signal, senderIdentityPub: keys.ed25519PublicKey,
      }, "GET", reqPath, undefined, "manifest")).rejects.toMatchObject({ status: 403, code: "standby_revoked" });
      const headers = expect.objectContaining({ [E.CLUSTER_AUTH_HEADER]: expect.any(String) });
      if (usePin) {
        expect(pinned).toHaveBeenCalledWith(url + reqPath, expect.objectContaining({ headers, redirect: "error" }), { expectedSpkiSHA256: cPin, nodeId: node.nodeId });
        is(calls(plain), 0);
      } else {
        expect(plain).toHaveBeenCalledWith(url + reqPath, expect.objectContaining({ headers }));
        eq([plain.mock.calls[0]?.[1]?.redirect, calls(pinned)], [undefined, 0]);
      }
    }

    plain.mockReset();
    pinned.mockReset();
    const guard = new E.ClusterNonceGuard();
    const paths: string[] = [];
    const status = { hubId: "group", nodeId: "primary", role: "primary", epoch: 2 };
    pinned.mockImplementation(async (url, init, options) => {
      const pathWithQuery = new URL(url).pathname;
      paths.push(pathWithQuery);
      has(options!, { expectedSpkiSHA256: cPin, nodeId: node.nodeId });
      const hdrs = new Headers(init?.headers);
      is(hdrs.has("authorization"), false);
      has(guard.verifyAndConsume({ method: "GET", pathWithQuery, headerValue: hdrs.get(E.CLUSTER_AUTH_HEADER) ?? undefined, resolveSecret: () => "test-client" }), { ok: true, nodeId: "standby" });
      return paths.length === 1 ? new Response(null, { status: 404 }) : Response.json(status);
    });
    await expect(probe()).resolves.toEqual(status);
    eq(paths, ["/api/cluster/node/status", "/_kulo/cluster/status"]);
    for (const code of [401, 403, 405, 500]) {
      pinned.mockReset().mockResolvedValue(new Response(null, { status: code }));
      await expect(probe()).resolves.toBeNull();
      is(calls(pinned), 1);
    }
    is(calls(plain), 0);

    pinned.mockReset();
    const dir = useTempDir("kulo-pinned-fence-", { realpath: false });
    const cPaths = H.resolveClusterPaths(dir);
    const dev = { id: node.nodeId, name: "New primary", rootDir: dir, pairedAt: 1, standby: true, envToken: "test-env-remote", clientToken: "test-client-remote", mobileSpkiSHA256: cPin };
    writeJson(j(cPaths.hubStateDir, "devices.json"), { version: 1, hubId: "group", enabled: true, localNodeId: "old", mobileSpkiSHA256: otherPin, devices: [dev] });
    const endpoints = [{ route: "public" as const, origin, tlsPinned: true }];
    const sb = { nodeId: node.nodeId, name: dev.name, role: "standby" as const, priority: 1, online: true, urls: [origin] };
    E.saveClusterMembership(cPaths.clusterMembershipPath, {
      version: 1, hubId: "group", nodeId: "old", epoch: 1, myRole: "primary", primaryNodeId: "old", preferredPrimaryNodeId: "old", updatedAt: 1,
      selfTokens: { envToken: "test-env", clientToken: "test-client", syncToken: "test-sync" },
      hubs: [{ ...sb, nodeId: "sibling" }, { ...sb, endpoints }],
    });
    pinned.mockResolvedValue(Response.json({ ...status, active: true }));
    has(await H.runPreStartFence(cPaths, { defaultRootDir: dir }), { action: "start_peer", peerConfig: { hubUrl: origin, hubSpkiSHA256: cPin, hubEndpoints: endpoints } });
    has(pinned.mock.calls[0]?.[2]!, { nodeId: node.nodeId, expectedSpkiSHA256: cPin });
    eq([calls(pinned), calls(plain)], [1, 0]);
  });

  it("scopes CLI credentials/pin & forwards join invites", async () => {
    const readCfg = vi.fn(() => profile);
    const other = "wss://other.example/ws/client";
    eq([
      resolveChatConnection([], {}, readCfg), resolveChatConnection(["--url", other], {}, readCfg),
      resolveChatConnection(["--url", other, "--spki", otherPin, "--token", "test-explicit"], {}, readCfg), calls(readCfg),
    ], [
      { wsUrl: "wss://primary.example/ws/client", authToken: profile.clientToken, spkiSHA256: cPin },
      { wsUrl: other, authToken: undefined }, { wsUrl: other, authToken: "test-explicit", spkiSHA256: otherPin }, 1,
    ]);
    expect(() => resolveChatConnection(["--spki", otherPin], {}, readCfg)).toThrow("指纹不一致");

    const invite = "test-invitation-credential-for-joining";
    const args = ["--hub", origin, "--invite", invite];
    const input = cliJoinInput(args, profile);
    eq([input.spkiSHA256, cliJoinInput(["--hub", "https://other.example", "--invite", invite], profile).spkiSHA256, cliJoinInput([...args, "--spki=" + otherPin], null).spkiSHA256], [cPin, undefined, otherPin]);
    const local = new URL("http://127.0.0.1:7788");
    let id: string | null = null;
    plain.mockImplementation(async (url, init) => {
      const t = new URL(String(url));
      is(t.origin, local.origin);
      if (t.pathname === "/api/devices/join") {
        const body = JSON.parse(String(init?.body));
        eq(parseDeviceJoinInput(body.input, body.token), input);
        id = new Headers(init?.headers).get("x-kulo-transition-id");
        return new Response(null, { status: 202 });
      }
      is(t.searchParams.get("id"), id);
      return Response.json({ id, status: "ready", targetRole: "joined" });
    });
    await expect(joinRunningHub(async () => local, input, async () => false)).resolves.toBe(local);
    is(calls(pinned), 0);
  });

  function writeIdentity(dir: string, scratch: string): string {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const kf = j(scratch, "fixture.pem");
    writeFile(kf, privPem, 0o600);
    writeJson(j(dir, "fixture-identity.json"), { certificate: issueCert(kf).toString("utf8"), privateKey: privPem }, 0o600);
    return createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("hex");
  }

  it("archives, restores & protects cluster TLS identity", async () => {
    const data = useTempDir("kulo-cluster-identity-", { realpath: false });
    const [hub, mobile] = [j(data, "custom-hub"), j(data, "custom-hub", "mobile-connect")];
    const idFile = (d: string) => j(d, "fixture-identity.json");
    const syncTo = (g: string) => syncTlsIdentityToVault(hub, data, g);
    const resolveId = (g: string) => resolveClusterTlsIdentityFile(data, g);
    const first = writeIdentity(mobile, data);
    writeFile(j(mobile, "listener.json"), '{"port":7777}');
    fs.mkdirSync(j(mobile, "tsnet"));
    is(syncTo("group"), first);
    const vault = resolveId("group");
    eq([vault, fs.readdirSync(path.dirname(vault))], [j(data, "tls-identities", "group", "mobile-connect", "fixture-identity.json"), ["fixture-identity.json"]]);
    expect(H.getClusterProtectedPaths(H.resolveClusterPaths(data))).toContain(j(data, "tls-identities"));
    if (process.platform !== "win32") {
      for (const d of [path.dirname(vault), resolveClusterTlsIdentityParentDir(data, "group"), j(data, "tls-identities")]) is(fs.statSync(d).mode & 0o777, 0o700);
      is(fs.statSync(vault).mode & 0o777, 0o600);
    }

    const second = writeIdentity(mobile, data);
    expect(() => syncTlsIdentityFromVaultToHub(data, "group", hub, second)).toThrow("已公布的指纹");
    eq([readTlsIdentitySpki(idFile(mobile)), syncTo("group"), readTlsIdentitySpki(vault)], [second, second, second]);
    const restored = j(data, "restored-hub");
    eq([syncTlsIdentityFromVaultToHub(data, "group", restored), fs.readdirSync(j(restored, "mobile-connect")), readTlsIdentitySpki(idFile(j(restored, "mobile-connect")))], [
      second, ["fixture-identity.json"], second,
    ]);

    const opts = { hubStateDir: hub, connectorOptions: { binaryPath: j(data, "absent-connector") } };
    const ensure = (g: string) => ensureStandbyTlsIdentity(data, g, opts);
    writeJson(j(hub, "devices.json"), { hubId: "local-group" });
    await expect(ensure("group")).resolves.toBe(second);
    if (fs.existsSync(j(data, "tls-identities", "GROUP"))) await expect(ensure("GROUP")).rejects.toThrow("大小写");
    await expect(ensure("local-group")).resolves.toBe(second);
    await expect(ensure("foreign-group")).rejects.toMatchObject({ code: "connector_not_built" });
    is(fs.existsSync(resolveId("foreign-group")), false);
    expect(() => resolveId("../outside")).toThrow();
    if (process.platform !== "win32") {
      const foreign = j(data, "foreign");
      fs.mkdirSync(foreign);
      fs.symlinkSync(foreign, resolveClusterTlsIdentityParentDir(data, "linked"));
      expect(() => syncTo("linked")).toThrow();
      eq(fs.readdirSync(foreign), []);
    }
  });

  it("reconstructs standby TLS, demotes & fences handover", async () => {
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
    eq(tr.endpoints?.map(({ route, origin: o }) => [route, o]), [["lan", direct.origin], ["public", "https://new.example:7791"], ["relay", relay]]);

    const dir = useTempDir("kulo-confirmed-demotion-", { realpath: false });
    const cfgPath = j(dir, "peer.json");
    const [startHub, startPeer] = [vi.fn(), vi.fn(async () => ({ ready: Promise.reject(new Error("temporary disconnect")) }))];
    const roles = new E.DeviceRoleTransitions({ startHub, startPeer, configPath: cfgPath });
    const endpoints = [{ route: "public" as const, origin, tlsPinned: true }];
    const change = roles.demoteToPeer(buildDemotedPeerConfig({
      name: "Old primary", deviceId: "old", rootDir: dir, hubUrl: origin,
      cluster: { version: 1, hubId: "group", epoch: 2, primaryNodeId: "primary", preferredPrimaryNodeId: "old", updatedAt: 1, hubs: [hubRec({ priority: 0, role: "primary", endpoints })] },
      selfTokens: { envToken: "test-env", clientToken: "test-client", syncToken: "test-standby-sync-token" },
      standbyPublicKey: keys.x25519PublicKey, publicAccess: { enabled: true, port: 7790 },
    }));
    has(E.readPeerConfig(cfgPath)!, { hubId: "group", hubSpkiSHA256: cPin, hubEndpoints: endpoints, standby: { enabled: true }, publicAccess: { enabled: true, allowRelay: false } });
    is(calls(startPeer), 0);
    await change.start();
    eq([change.receipt.status, calls(startPeer), calls(startHub)], ["failed", 1, 0]);
    has(E.readPeerConfig(cfgPath)!, { deviceId: "old", hubId: "group" });

    const def = createDeferred<Response>();
    pinned.mockReturnValueOnce(def.promise);
    const onHigher = vi.fn().mockRejectedValueOnce(new Error("temporary storage failure"));
    const mon = new ClusterFenceMonitor({
      getHubId: () => "group", getLocalNodeId: () => "old", getLocalEpoch: () => 1,
      getLocalPrimaryNodeId: () => "old", getPreferredPrimaryNodeId: () => "old",
      getSelfClientToken: () => "test-client", onHigherAuthorityDetected: onHigher,
      getRemoteClusterHubs: () => [hubRec()],
    });
    registerCleanup(() => mon.stop());
    const st = { hubId: "group", nodeId: "primary", role: "primary", active: true, epoch: 2 };
    const inFlight = mon.checkNow();
    is(calls(pinned), 1);
    mon.pause();
    mon.start();
    def.resolve(Response.json(st));
    await inFlight;
    is(calls(onHigher), 0);
    for (const n of [1, 2]) {
      pinned.mockResolvedValueOnce(Response.json(st));
      await mon.checkNow();
      is(calls(onHigher), n);
    }
  });
});
