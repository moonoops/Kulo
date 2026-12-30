import { createHash } from "node:crypto";
import { EventEmitter, on, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { Server as NetServer, Socket } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import tls, { TLSSocket } from "node:tls";
import ts from "@typescript/typescript6";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, EnvManager, createClusterAuthHeader } from "@kulo/env";
import { BUILTIN_MEMORY_SYNC_CAPABILITY, type ClusterTopology, type DevicePeerConfig, type PeerConnectionEndpoint } from "@kulo/protocol";
import * as envAgent from "../packages/env/src/agent.js";
import * as peerConfig from "../packages/env/src/peer-config.js";
import * as peerHttp from "../packages/env/src/peer-http-helpers.js";
import { startDevicePeer } from "../packages/env/src/peer.js";
import { createPinnedHttpsAgent } from "../packages/env/src/pinned-tls.js";
import { createPeerRouteWatch, fetchPairedHubRoutes, PeerMediaSessionStore, proxyPeerHttpRequest } from "../packages/env/src/peer-media-session.js";
import { ApnsPushRuntime } from "../packages/hub/src/apns-runtime.js";
import { ConnectionVaultError } from "../packages/hub/src/connection-vault-errors.js";
import { DeviceInterconnectionManager, type StoredDevice } from "../packages/hub/src/devices.js";
import { resolveHttpRequestOrigin, resolveHubRequestAuthority, type HubAuthorityDevices } from "../packages/hub/src/http/authority.js";
import * as clusterRoutes from "../packages/hub/src/http/devices-cluster-routes.js";
import * as connectorMod from "../packages/hub/src/mobile-connector.js";
import { MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { createPushOutboundRequester } from "../packages/hub/src/push-outbound-guard.js";
import { startKuloHubServer } from "../packages/hub/src/server.js";
import { NativeTestNetwork } from "../packages/push-relay/test/native-network.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createSelfSignedTlsMaterial, stubMockMobileConnector } from "./helpers/push-harness.js";
import { disableQuietHours } from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const [S, P] = [JSON.stringify, JSON.parse];
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const hubSrc = path.resolve(import.meta.dirname, "../packages/hub/src");
const storageIds = [
  "apns-config.json", "apns-devices.json", "push-relay.json", "push-channels.json", "push-privacy-state.json",
  "apns:auth-key", "apns:device:", "push-channel:", "apns-runtime-state.json", "push-runtime-state.json",
];
const pushMods = /^(?:apns-.+|push-channels-.+|push-coordinator|push-wiring|push-privacy|push-outbound-guard)$/;
const modName = (s: string) => path.posix.basename(s).replace(/\.(?:[cm]?[jt]s|tsx)$/, "");

function strVals(src: string): string[] {
  const sf = ts.createSourceFile("s.ts", src, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) out.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const restrictedRefs = (src: string) => strVals(src).filter((v) =>
  pushMods.test(modName(v)) || v.includes("/push-channel-adapters/")
  || /\/api\/(?:mobile\/push\/config|push\/channels)(?:[/?#]|$)/.test(v) || storageIds.some((id) => v.includes(id)));

describe("agent isolation from offline push configuration", () => {
  it("audits Hub tool/assistant modules, self-tests detector, and checks runtime independence", () => {
    const files = fs.readdirSync(hubSrc, { recursive: true, encoding: "utf8" }).filter((f) => /^(?:tools-.+|settings-assistant.*)\.ts$/.test(path.basename(f)));
    eq(files, expect.arrayContaining(["tools-assistant.ts", "settings-assistant.ts"]));
    eq(files.flatMap((f) => restrictedRefs(fs.readFileSync(path.join(hubSrc, f), "utf8")).map((v) => ({ f, v }))), []);
    const probes = [
      'import type { A } from "./apns-new-sender.js";', 'export * from "./push-channels-routes.js";',
      'const m = import("./push-coordinator.js");', 'const m = require("./push-wiring.cjs");',
      'type T = import("./push-privacy.js").T;', 'import "../push-outbound-guard.js";',
      'import "./push-channel-adapters/bark.js";', 'put("/api/mobile/push/config");',
      'post("/api/push/channels/test-preview");', 'get(`push-channel:${id}`);', ...storageIds.map((id) => `open(${S(id)});`),
    ];
    for (const p of probes) expect(restrictedRefs(p), p).toHaveLength(1);
    eq(restrictedRefs('import type { ApnsPlatform } from "@kulo/protocol";'), []);
    for (const [owner, other] of [["apns-runtime", "push-channels-runtime"], ["push-channels-runtime", "apns-runtime"]] as const) {
      eq(strVals(fs.readFileSync(path.join(hubSrc, owner + ".ts"), "utf8")).filter((v) => modName(v) === other), []);
    }
  });
});

function asHttpSocket(s: Duplex): Socket {
  if (s instanceof Socket) return s;
  return Object.assign(s, { setTimeout: () => s, setNoDelay: () => s, setKeepAlive: () => s, ref: () => s, unref: () => s, destroySoon: () => s.destroy() }) as unknown as Socket;
}

function jsonReq<T>(agent: http.Agent, url: string, method: string, body: unknown, headers: http.OutgoingHttpHeaders, signal?: AbortSignal) {
  return new Promise<{ status: number; body: T; routeMac?: string }>((resolve, reject) => {
    const raw = body === undefined ? undefined : S(body);
    const hdrs = { "content-type": "application/json", ...(raw !== undefined && { "content-length": Buffer.byteLength(raw) }), ...headers };
    http.request(url, { method, agent, signal, headers: hdrs }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c)).once("error", reject).once("end", () => {
        const mac = res.headers[CLUSTER_AUTH_HEADER];
        try {
          resolve({ status: res.statusCode!, body: P(Buffer.concat(chunks).toString("utf8")) as T, ...(typeof mac === "string" && { routeMac: mac }) });
        } catch (e) {
          reject(e);
        }
      });
    }).once("error", reject).end(raw);
  });
}

async function mkTestNet(autoClean = true) {
  const net = new NativeTestNetwork();
  const cleanups: Array<() => unknown> = [() => net.close()];
  const probe = http.createServer();
  const pPort = await net.listen(probe);
  const streamsOnly = !probe.address();
  await net.closePort(pPort);
  const listen = (srv: NetServer) => {
    srv.prependListener("connection", asHttpSocket);
    return net.listen(srv);
  };
  if (streamsOnly) {
    const spy = vi.spyOn(NetServer.prototype, "listen").mockImplementation(function (this: NetServer, ...args: unknown[]) {
      const cb = args.at(-1);
      void listen(this).then((port) => {
        vi.spyOn(this, "address").mockReturnValue({ address: "127.0.0.1", family: "IPv4", port });
        vi.spyOn(this, "close").mockImplementation((d) => {
          queueMicrotask(() => {
            this.emit("close");
            d?.();
          });
          return this;
        });
        if (typeof cb === "function") cb();
      }, (e) => this.emit("error", e));
      return this;
    });
    cleanups.push(() => spy.mockRestore());
  }
  const dial = (port: number | string | undefined) => asHttpSocket(net.dial("127.0.0.1", Number(port)));
  const connSpy = vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation((o) => dial(o.port));
  const agent = new http.Agent({ keepAlive: false });
  cleanups.push(() => connSpy.mockRestore(), () => agent.destroy());
  const close = async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
  };
  if (autoClean) registerCleanup(close);
  return { listen, dial, request: <T = Record<string, unknown>>(url: string, m = "GET", b?: unknown, h: http.OutgoingHttpHeaders = {}, sig?: AbortSignal) => jsonReq<T>(agent, url, m, b, h, sig), close };
}

const pushMutations = [
  ["PUT", "/api/mobile/push/config"], ["DELETE", "/api/mobile/push/config"], ["DELETE", "/api/mobile/push/devices/fixture"],
  ["POST", "/api/push/channels"], ["PATCH", "/api/push/channels/fixture"], ["DELETE", "/api/push/channels/fixture"],
  ["POST", "/api/push/channels/test-preview"], ["POST", "/api/push/channels/fixture/test"], ["POST", "/api/push/channels/fixture/rotate-secret"],
] as const;

describe("desktop peer credential transport, Hub owner authority, and outbound 401/403 preservation", () => {
  it("passes data transfers over the pinned Hub route, blocks insecure transfers before sending bytes and preserves oversized 401/403", async () => {
    const net = await mkTestNet();
    const received: string[] = [];
    let [bodyBytes, wireBytes] = [0, 0];
    const observe: http.RequestListener = (req, res) => {
      received.push(`${req.method} ${req.url}`);
      req.on("data", (c: Buffer) => { bodyBytes += c.length; });
      req.once("end", () => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'));
    };
    const plain = http.createServer(observe);
    plain.on("connection", (s) => s.on("data", (c) => { wireBytes += c.length; }));
    const plainPort = await net.listen(plain);
    const id = createSelfSignedTlsMaterial();
    const pin = id.spkiSHA256;
    const tlsPort = await net.listen(https.createServer(id, observe));
    const realTls = tls.connect.bind(tls);
    const tlsSpy = vi.spyOn(tls, "connect").mockImplementation(((o: tls.ConnectionOptions) => realTls({ ...o, socket: net.dial(o.port) })) as typeof tls.connect);
    const pins = createPinnedHttpsAgent(pin, { nodeId: "fixture" });
    const [httpAgent, httpsAgent] = [new http.Agent(), new https.Agent()];
    registerCleanup(() => {
      tlsSpy.mockRestore();
      for (const a of [pins, httpAgent, httpsAgent]) a.destroy();
    });
    const [mediaSessions, activeUpstreams] = [new PeerMediaSessionStore(), new Set<http.ClientRequest>()];
    let origin = `https://peer.test:${tlsPort}`;
    let selPin: string | undefined = pin;
    const pinBind = { origin, spkiSHA256: pin, agent: pins };
    const local = "http://127.0.0.1:" + await net.listen(http.createServer((request, response) => {
      const activeHub = new URL(origin);
      proxyPeerHttpRequest({
        request, response, target: new URL(request.url!, activeHub), activeHub, activeUpstreams, httpAgent,
        httpsAgent: selPin ? pins : httpsAgent, clientToken: "fixture-peer-client", activeSpkiSHA256: selPin,
        pinnedHttpsRoute: selPin ? pinBind : undefined, mediaSessions, proxyConnectTimeoutMs: 2000,
      });
    }));
    const body = { sample: "credential-path-fixture" };
    const submit = () => net.request(local + "/api/mobile/push/config", "PUT", body);
    is((await submit()).status, 200);
    eq([received, bodyBytes], [["PUT /api/mobile/push/config"], Buffer.byteLength(S(body))]);
    const restore = () => net.request(local + "/api/data/restore/verify", "POST", body);
    for (const action of ["status", "backup", "restore/verify", "key/start"]) {
      const response = action === "status" ? await net.request(local + "/api/data/status")
        : await net.request(local + "/api/data/" + action, "POST", body);
      is(response.status, 200);
    }
    expect(received.slice(1)).toEqual(["GET /api/data/status", "POST /api/data/backup", "POST /api/data/restore/verify", "POST /api/data/key/start"]);
    for (const h of ["127.0.0.1", "[::1]", "localhost"]) {
      origin = `http://${h}:${plainPort}`;
      selPin = undefined;
      is((await submit()).status, 200);
      is((await restore()).status, 200);
    }
    const okSnap = [bodyBytes, received.length, wireBytes];
    expect(wireBytes).toBeGreaterThan(0);
    for (const h of ["192.168.20.1", "127.0.0.2"]) {
      origin = `http://${h}:${plainPort}`;
      expect(await restore()).toMatchObject({ status: 403, body: { code: "data_secure_transport_required" } });
      for (const [m, r] of pushMutations) expect(await net.request(local + r, m, body), `${m} ${r}`).toMatchObject({ status: 403, body: { code: "apns_secure_transport_required" } });
    }
    origin = pinBind.origin;
    mo(await restore(), { status: 403 });
    mo(await submit(), { status: 403 });
    selPin = pin;
    origin = `https://other-peer.test:${tlsPort}`;
    mo(await submit(), { status: 403 });
    eq([bodyBytes, received.length, wireBytes], okSnap);

    const errPort = await net.listen(http.createServer((req, res) => {
      const [, enc, st] = req.url!.split("/");
      const b = Buffer.alloc(65_537, 0x61);
      res.writeHead(Number(st), enc === "length" ? { "content-length": b.length } : { "transfer-encoding": "chunked" }).end(b);
    }));
    const send = createPushOutboundRequester({ getForbiddenSelfPorts: () => new Set() });
    for (const status of [401, 403]) {
      for (const enc of ["length", "chunked"]) eq(await send({ method: "POST", url: `http://127.0.0.1:${errPort}/${enc}/${status}`, body: "{}", headers: {} }), { ok: false, code: "http_error", status });
    }
  });

  const authDevs: HubAuthorityDevices = {
    enabled: true, localNodeId: "hub", authenticateClient: (t) => ["phone", "ssh", "peer"].find((id) => t === id + "-sample"),
    isLocalPrincipal: (id) => id === "hub", isActivePairedPrincipal: (id) => ["phone", "ssh", "peer"].includes(id),
    isMobilePrincipal: (id) => id === "phone", isSshPrincipal: (id) => id === "ssh",
  };
  type OwnerOpts = { lan?: boolean; tls?: boolean; conn?: boolean; tok?: string; query?: boolean; hdrs?: http.IncomingHttpHeaders; synEnc?: boolean };
  const ownerCases: Array<[string, boolean, OwnerOpts?]> = [
    ["local owner", true], ["paired PC loopback", true, { tok: "peer-sample" }], ["direct TLS owner", true, { tls: true, lan: true }],
    ["paired PC verified connector", true, { conn: true, tok: "peer-sample" }], ["remote plain owner", false, { lan: true }],
    ["remote plain paired PC", false, { lan: true, tok: "peer-sample" }], ["connector claim non-loopback", false, { lan: true, conn: true, tok: "peer-sample" }],
    ["unverified forwarded proto", false, { hdrs: { "x-forwarded-proto": "https" } }],
    ["unverified connector header", false, { lan: true, hdrs: { "x-kulo-connector": "unverified", "x-forwarded-proto": "https" } }],
    ["extra forwarding header on connector", false, { conn: true, tok: "peer-sample", hdrs: { "x-real-ip": "192.0.2.1" } }],
    ["synthetic encrypted plain socket", false, { lan: true, synEnc: true }], ["cross-site request", false, { tls: true, hdrs: { "sec-fetch-site": "cross-site" } }],
    ["different origin", false, { hdrs: { origin: "https://other.test" } }], ["query-only credentials", false, { query: true, tok: "" }],
    ["Bearer plus query credential", false, { query: true }], ["SSH principal on TLS", false, { tls: true, tok: "ssh-sample" }],
    ["mobile principal on connector", false, { conn: true, tok: "phone-sample" }],
  ];
  it.each(ownerCases)("evaluates Hub owner transport: %s", (_name, allowed, c: OwnerOpts = {}) => {
    const socket = c.tls ? new TLSSocket(new Socket(), { isServer: true }) : new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: c.lan ? "192.0.2.5" : "127.0.0.1" });
    if (c.synEnc) Object.assign(socket, { encrypted: true });
    try {
      const req = new http.IncomingMessage(socket);
      req.method = "PUT";
      const tok = c.tok ?? HUB_TEST_ADMIN_TOKEN;
      req.headers = { host: "hub.test", ...(tok && { authorization: "Bearer " + tok }), ...c.hdrs };
      const via = c.conn === true;
      const requestOrigin = (m: http.IncomingMessage) => resolveHttpRequestOrigin(m, via);
      const parsedUrl = new URL("/api/mobile/push/config", requestOrigin(req));
      if (c.query) parsedUrl.searchParams.set("token", HUB_TEST_ADMIN_TOKEN);
      is(resolveHubRequestAuthority({ req, parsedUrl, devices: authDevs, requestOrigin, isMobileConnector: via, hubAdminToken: HUB_TEST_ADMIN_TOKEN }).hasSecureOwnerTransport, allowed);
    } finally {
      socket.destroy();
    }
  });
});

const pushHubId = "13c571ef-965e-4dae-83e9-e20bd4476245";
const ownerHdrs = { authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN };
const devInfo = { hostname: "computer", platform: "linux", arch: "x64", release: "test", cpu: "test", memoryBytes: 1, ips: [] };
const mkDev = (id: string, f: Partial<StoredDevice> = {}): StoredDevice => ({ id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1, clientToken: id + "-client", envToken: id + "-env", ...f });
const mkPhone = (id: string) => mkDev(id, { mobile: { platform: "ios", invitationId: "d3ef275a-ff8e-4f70-bd91-a5f63953482a", installationHash: "e".repeat(64) } });
const writeDevs = (dir: string, devices: StoredDevice[], extra = {}) =>
  fs.writeFileSync(path.join(dir, "devices.json"), S({ version: 1, enabled: true, hubId: pushHubId, devices, ...extra }), { mode: 0o600 });

async function bootSharedHub(devices: StoredDevice[], opts: { observeEndpoints?: boolean; observeWaits?: boolean } = {}) {
  const dir = useTempDir("kulo-push-sec-", { autoCleanup: false });
  const net = await mkTestNet(false);
  writeDevs(dir, devices);
  const envBackup = ["KEY_ID", "TEAM_ID", "BUNDLE_ID", "PRIVATE_KEY_PEM", "PRIVATE_KEY_PATH", "PROXY_URL"].map((n) => {
    const k = "KULO_APNS_" + n;
    const prev = process.env[k];
    delete process.env[k];
    return [k, prev] as const;
  });
  const defaultCand = { route: "lan" as const, origin: "https://192.168.30.10:7790" };
  const connStatus: MobileConnectorStatus = { hubId: pushHubId, spkiSHA256: "a".repeat(64), candidates: [defaultCand], tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false } };
  const conn = stubMockMobileConnector(connStatus);
  const spies = [...conn.spies];
  let onChanged: ((s: MobileConnectorStatus) => void) | undefined;
  if (opts.observeEndpoints) {
    const Orig = MobileConnector;
    spies.push(vi.spyOn(connectorMod, "MobileConnector").mockImplementation(function (inp: ConstructorParameters<typeof Orig>[0]) {
      onChanged = inp.onEndpointsChanged;
      return new Orig(inp);
    }));
  }
  const waitEvents = new EventEmitter();
  if (opts.observeWaits) {
    const upd = clusterRoutes.createPeerRouteUpdates();
    const origWait = upd.wait.bind(upd);
    vi.spyOn(upd, "wait").mockImplementation(async (id, res) => {
      const p = origWait(id, res);
      waitEvents.emit("waiting", id);
      try {
        await p;
      } finally {
        waitEvents.emit("released", id);
      }
    });
    spies.push(vi.spyOn(clusterRoutes, "createPeerRouteUpdates").mockReturnValue(upd));
  }
  const hub = await openTestHub({ config: { stateDir: dir, identityDir: path.join(dir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN, enableLocalEnv: false, memory: { enabled: false } } });
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false, onJoinPeer: () => {} });
  const request = <T = Record<string, unknown>>(route: string, m = "GET", b?: unknown, h: http.OutgoingHttpHeaders = ownerHdrs, sig?: AbortSignal) => net.request<T>(server.url + route, m, b, h, sig);
  const mobileHdrs = (phone: StoredDevice) => ({ authorization: "Bearer " + phone.clientToken, "x-kulo-connector": conn.getToken() });
  const ws = (url: string, headers: http.OutgoingHttpHeaders) => {
    const s = new WebSocket(url, { headers, createConnection: (o: { port?: number | string }) => net.dial(o.port) });
    registerCleanup(() => s.terminate());
    return s;
  };
  const publish = (candidates: MobileConnectorStatus["candidates"], spki = connStatus.spkiSHA256) => {
    connStatus.spkiSHA256 = spki;
    connStatus.candidates = candidates;
    onChanged?.(structuredClone(connStatus));
  };
  const nextWait = (ev: "waiting" | "released") => once(waitEvents, ev, { signal: AbortSignal.timeout(4000) });
  const close = async () => {
    try {
      await server.close();
    } finally {
      await hub.close();
      await net.close();
      for (const s of spies.reverse()) s.mockRestore();
      for (const [k, v] of envBackup) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  return { dir, hub, server, request, connStatus, defaultCand, ensure: conn.ensure, mobileHdrs, ws, publish, nextWait, listen: net.listen, close };
}
type SharedHub = Awaited<ReturnType<typeof bootSharedHub>>;

async function nextFrame(ws: WebSocket, type: string) {
  for await (const [raw] of on(ws, "message", { signal: AbortSignal.timeout(4000) })) {
    const f = P(raw.toString());
    if (f.type === type) return f as Record<string, unknown>;
  }
  throw new Error("WS closed before " + type);
}
async function flushWs(ws: WebSocket) {
  const pong = once(ws, "pong", { signal: AbortSignal.timeout(4000) });
  ws.ping();
  await pong;
}
function stubSignedFetch(f: SharedHub) {
  const fn = vi.fn(async (url: URL, init: RequestInit) => {
    eq([url.origin, url.pathname], [f.server.url, "/api/devices/peer-routes"]);
    const hdrs = Object.fromEntries(new Headers(init.headers));
    is(hdrs.authorization, undefined);
    const res = await f.request(url.pathname + url.search, "GET", undefined, hdrs, init.signal ?? undefined);
    return new Response(S(res.body), { status: res.status, headers: res.routeMac ? { [CLUSTER_AUTH_HEADER]: res.routeMac } : {} });
  });
  const orig = globalThis.fetch;
  globalThis.fetch = fn as unknown as typeof fetch;
  registerCleanup(() => { globalThis.fetch = orig; });
  return fn;
}
function reqSignedRoutes(f: SharedHub, comp: Pick<StoredDevice, "id" | "clientToken">, after?: string, signal?: AbortSignal) {
  const pq = "/api/devices/peer-routes" + (after ? "?after=" + after : "");
  const mac = createClusterAuthHeader({ nodeId: comp.id, secret: comp.clientToken, method: "GET", pathWithQuery: pq });
  const response = f.request(pq, "GET", undefined, { [CLUSTER_AUTH_HEADER]: mac.header }, signal);
  const read = async () => {
    const res = await response;
    is(res.status, 200);
    eq(new ClusterNonceGuard().verifyAndConsume({ headerValue: res.routeMac, method: "RESPONSE", pathWithQuery: pq, body: S(res.body), resolveSecret: (id) => (id === comp.id ? comp.clientToken : undefined) }), { ok: true, nonce: mac.nonce, nodeId: comp.id });
    eq(Object.keys(res.body).sort(), ["hubEndpoints", "hubId", "hubSpkiSHA256"]);
    return res.body;
  };
  return { response, read };
}

describe("computer-only connector lifecycle and standby handover capability", () => {
  let f: SharedHub;
  beforeAll(async () => { f = await bootSharedHub([]); });
  afterAll(() => f?.close());

  it("counts only paired remote computers, starts connector on first pair, and serves signed peer-routes", async () => {
    const dDir = useTempDir("kulo-comp-cnt-");
    const excl = [mkPhone("mobile"), mkDev("headless", { kind: "ssh" }), mkDev("pending", { pairedAt: undefined }), mkDev("revoked"), mkDev("primary")];
    const has = (rs: StoredDevice[]) => {
      writeDevs(dDir, rs, { localNodeId: "primary", revokedIds: ["revoked"] });
      return new DeviceInterconnectionManager(dDir, new EnvManager({ enableLocal: false })).hasPairedComputers();
    };
    eq([has(excl), has([...excl, mkDev("laptop")])], [false, true]);
    expect(f.ensure).not.toHaveBeenCalled();
    const inv = await f.request<{ command: string }>("/api/devices/invitations", "POST", { name: "fixture", hubUrl: "http://192.168.30.10:7788" });
    eq([inv.status, f.ensure.mock.calls.length], [201, 0]);
    const tok = /'([A-Za-z0-9_-]+)'$/.exec(inv.body.command)?.[1];
    const pair = await f.request<DevicePeerConfig>("/api/devices/pair", "POST", { inviteToken: tok, info: devInfo }, {});
    is(pair.status, 200);
    expect(f.ensure).toHaveBeenCalled();
    mo(pair.body, { hubId: pushHubId, hubSpkiSHA256: f.connStatus.spkiSHA256, hubEndpoints: expect.arrayContaining([expect.objectContaining(f.connStatus.candidates[0]!)]) });
    const after = { route: "lan" as const, origin: "https://192.168.30.20:7790" };
    f.connStatus.candidates = [after];
    const refBody = await reqSignedRoutes(f, { id: pair.body.deviceId, clientToken: pair.body.clientToken }).read();
    mo(refBody, { hubId: pushHubId, hubSpkiSHA256: f.connStatus.spkiSHA256, hubEndpoints: [expect.objectContaining(after)] });
    is((await f.request("/api/devices/peer-routes", "GET", undefined, {})).status, 401);
    stubSignedFetch(f);
    const active = { route: "lan" as const, origin: f.server.url };
    eq(await fetchPairedHubRoutes(pair.body, active, new ClusterNonceGuard(), AbortSignal.timeout(3000)), refBody);
    is(await fetchPairedHubRoutes({ ...pair.body, hubId: "another-hub" }, active, new ClusterNonceGuard(), AbortSignal.timeout(3000)), undefined);
  });

  it("checks standby push-v2 capability against present state before handover barrier", async () => {
    const cap = [BUILTIN_MEMORY_SYNC_CAPABILITY] as string[];
    const standby = mkDev("standby", { standby: true, syncToken: "standby-sync", urls: ["http://192.168.30.24:7788"] });
    const spies = [
      vi.spyOn(DeviceInterconnectionManager.prototype, "getStandbyRecord").mockReturnValue(standby),
      vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockReturnValue(makeEnvDescriptor({ id: standby.id, name: standby.name, kind: "reverse-ws", rootDir: "", capabilities: cap })),
      vi.spyOn(DeviceInterconnectionManager.prototype, "buildClusterTopology").mockReturnValue({
        version: 1, hubId: pushHubId, epoch: 1, primaryNodeId: "primary", preferredPrimaryNodeId: "primary", updatedAt: 1,
        hubs: [{ nodeId: standby.id, name: standby.name, role: "standby", priority: 1, urls: standby.urls! }],
      }),
    ];
    const busy = vi.spyOn(f.hub, "inspectActiveWorkForHandover").mockResolvedValue({ busy: true, activeTurns: 1, activeTickets: 0, activeVoiceCalls: 0, activeSettingsTurns: 0, activeMediaJobs: 0 });
    const barrier = vi.spyOn(f.hub, "beginHandoverBarrier");
    registerCleanup(() => { for (const s of [...spies, busy, barrier]) s.mockRestore(); });
    const go = () => f.request("/api/cluster/handover", "POST", { targetNodeId: standby.id });
    const ok = { status: 409, body: { code: "handover_busy" } };
    const denied = { status: 409, body: { code: "standby_capability_required", error: "目标备用主机版本过旧，不支持新版推送与外部通知同步，请升级后重试。" } };
    const v1Dev = path.join(f.dir, "apns-devices.json");
    fs.writeFileSync(v1Dev, S({ version: 1, tokenGeneration: 0, devices: {} }));
    mo(await go(), ok);
    for (const [file, body] of [
      ["push-relay.json", { version: 1, enabled: false }], ["push-channels.json", { version: 1, channels: [] }],
      ["push-privacy-state.json", { version: 1, privateTopicIds: [], privateTicketIds: [] }], ["apns-devices.json", { version: 2, tokenGeneration: 0, devices: {} }],
    ] as const) {
      const target = path.join(f.dir, file);
      fs.writeFileSync(target, S(body));
      busy.mockClear();
      expect(await go(), file).toMatchObject(denied);
      expect(busy).not.toHaveBeenCalled();
      cap.push("push-v2");
      expect(await go(), file).toMatchObject(ok);
      cap.pop();
      fs.unlinkSync(target);
    }
    if (fs.existsSync(v1Dev)) fs.unlinkSync(v1Dev);
    expect(barrier).not.toHaveBeenCalled();
  });
});

describe("signed route updates and live standalone computer subscriptions", () => {
  const [comp, legacy, revokable] = [mkDev("cluster-computer"), mkDev("legacy"), mkDev("revokable")];
  const [origPin, rotPin] = ["a".repeat(64), "b".repeat(64)];
  const [lan, relay, tsEp, secLan] = [
    { route: "lan" as const, origin: "http://192.168.30.11:7788" }, { route: "relay" as const, origin: "https://relay.example.test", relayNodeId: "relay" },
    { route: "tailscale" as const, origin: "https://100.64.0.12:7790" }, { route: "lan" as const, origin: "https://192.168.30.12:7790" },
  ];
  const topo = (spki: string | undefined, endpoints: PeerConnectionEndpoint[] = [lan, relay]): ClusterTopology => ({
    version: 1, hubId: pushHubId, epoch: 1, updatedAt: 1, primaryNodeId: "primary", preferredPrimaryNodeId: "primary",
    hubs: [{ nodeId: "primary", name: "Primary", role: "primary", priority: 0, online: true, ...(spki && { spkiSHA256: spki }), urls: endpoints.map((e) => e.origin), endpoints }],
  });

  const ORIG_KULO_ENV_AGENT = envAgent.KuloEnvAgent;
  let f: SharedHub;
  beforeAll(async () => { f = await bootSharedHub([comp, legacy, revokable], { observeEndpoints: true, observeWaits: true }); });
  beforeEach(() => { f.publish([f.defaultCand], origPin); });
  afterAll(() => f?.close());

  async function regPeer(active: PeerConnectionEndpoint, pins: ReadonlyMap<string, string | undefined>, init: Pick<DevicePeerConfig, "cluster" | "hubSpkiSHA256" | "hubEndpoints"> = {}) {
    const pDir = useTempDir("kulo-peer-cfg-");
    const file = path.join(pDir, "cluster-peer.json");
    const cfg: DevicePeerConfig = { version: 1, hubId: pushHubId, deviceId: comp.id, name: comp.name, rootDir: pDir, envToken: comp.envToken, clientToken: comp.clientToken, hubUrl: active.origin, cluster: topo(origPin), hubSpkiSHA256: origPin, hubEndpoints: [relay], ...init };
    peerConfig.savePeerConfig(cfg, file);
    let reg!: envAgent.KuloEnvAgentOptions;
    const reqs: Array<{ origin: string; path: string; pin?: string }> = [];
    const spies = [
      vi.spyOn(envAgent, "KuloEnvAgent").mockImplementation(function (o) {
        reg = o;
        const a = new ORIG_KULO_ENV_AGENT(o);
        vi.spyOn(a, "registered", "get").mockReturnValue(true);
        vi.spyOn(a, "start").mockImplementation(async () => { o.onHubRegistration?.({ hubId: pushHubId }); });
        vi.spyOn(a, "reconnectTransport").mockImplementation(() => {});
        return a;
      }),
      vi.spyOn(peerHttp, "verifyPeerSharedUi").mockResolvedValue(),
      vi.spyOn(peerConfig, "fetchPeerHub").mockImplementation(async (inp, rInit, pin) => {
        const { origin, protocol, pathname, search } = new URL(inp);
        reqs.push({ origin, path: pathname + search, pin });
        if (protocol === "https:" && (!pins.has(origin) || pins.get(origin) !== pin)) throw new Error("Fixture TLS pin mismatch");
        if (pathname === "/api/cluster/node/status") return Response.json({ version: 1, hubId: pushHubId, nodeId: "primary", epoch: 1, active: true });
        if (pathname !== "/api/devices/peer-routes") throw new Error("Unexpected " + pathname);
        const res = await f.request(pathname + search, "GET", undefined, Object.fromEntries(new Headers(rInit.headers)), rInit.signal ?? undefined);
        return Response.json(res.body, { status: res.status, headers: res.routeMac ? { [CLUSTER_AUTH_HEADER]: res.routeMac } : {} });
      }),
    ];
    const peer = await startDevicePeer(cfg, { configPath: file, port: 0, heartbeatIdleMs: 0, upgradeCheckIntervalMs: 3_600_000, failoverProbeIntervalMs: 3_600_000 });
    registerCleanup(async () => {
      await peer.close();
      for (const s of spies) s.mockRestore();
    });
    await peer.ready;
    return { peer, reqs, reg, saved: () => peerConfig.readPeerConfig(file) };
  }

  it("moves the paired peer once after sustained wins despite repeated topology updates, and persists the verified path", async () => {
    const endpoints = [relay, tsEp], cluster = topo(origPin, endpoints);
    const { reg, peer, saved } = await regPeer(relay, new Map(endpoints.map((e) => [e.origin, origPin])), { cluster, hubEndpoints: endpoints });
    const fetch = vi.mocked(peerConfig.fetchPeerHub);
    const respond = fetch.getMockImplementation()!;
    let fast = tsEp.origin;
    fetch.mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, new URL(args[0]).origin === fast ? 100 : 600));
      return respond(...args);
    });
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      reg.onHubRegistration!({ hubId: pushHubId });
      const check = async (wait: number, expected: string) => {
        await vi.advanceTimersByTimeAsync(wait);
        reg.onClusterTopology!(cluster);
        await Promise.resolve();
        const probe = peer.probeUpgradeNow();
        await vi.advanceTimersByTimeAsync(700);
        await probe;
        eq([peer.getActiveHubUrl(), saved()?.hubUrl], [expected, expected]);
      };
      await check(60_000, relay.origin);
      await check(60_000, relay.origin);
      await check(60_000, tsEp.origin);
      reg.onHubRegistration!({ hubId: pushHubId });
      fast = relay.origin;
      await check(15_000, tsEp.origin);
      await check(15_000, tsEp.origin);
      await check(15_000, tsEp.origin);
      is(fetch.mock.calls.length, 6);
    } finally { vi.useRealTimers(); }
  });

  it("refreshes plaintext with cluster pin, rotates pin on relay, and holds standalone relay until upgrade probe", async () => {
    f.publish([tsEp], origPin);
    const w1 = f.nextWait("waiting");
    const p1 = await regPeer(lan, new Map([[secLan.origin, origPin]]));
    eq(await w1, [comp.id]);
    eq([p1.peer.getActiveHubUrl(), p1.reqs.some((r) => r.path === "/api/cluster/node/status")], [lan.origin, false]);
    mo(p1.saved(), { cluster: topo(origPin), hubEndpoints: [tsEp], hubSpkiSHA256: origPin });
    f.publish([secLan], origPin);
    await vi.waitFor(() => is(p1.peer.getActiveHubUrl(), secLan.origin));
    expect(p1.reqs).toContainEqual({ origin: secLan.origin, path: "/api/cluster/node/status", pin: origPin });
    await p1.peer.close();

    f.publish([], origPin);
    const p2 = await regPeer(relay, new Map([[relay.origin, origPin], [tsEp.origin, rotPin], [secLan.origin, rotPin]]));
    eq(p2.reqs, []);
    const w2 = f.nextWait("waiting");
    p2.reg.onClusterTopology!(topo(rotPin));
    eq(await w2, [comp.id]);
    eq([p2.reqs[0], p2.saved()?.hubSpkiSHA256], [{ origin: relay.origin, path: "/api/devices/peer-routes", pin: origPin }, origPin]);
    f.publish([tsEp, secLan], rotPin);
    await vi.waitFor(() => is(p2.peer.getActiveHubUrl(), secLan.origin));
    mo(p2.saved(), { cluster: topo(rotPin), hubEndpoints: [secLan, tsEp], hubSpkiSHA256: rotPin });
    expect(p2.reqs).toContainEqual({ origin: secLan.origin, path: "/api/cluster/node/status", pin: rotPin });
    is(p2.reqs.some((r) => r.origin === lan.origin || r.origin === tsEp.origin), false);
    await p2.peer.close();

    f.publish([secLan], origPin);
    const upd = { route: "lan" as const, origin: "https://192.168.30.13:7790" };
    const w3 = f.nextWait("waiting");
    const p3 = await regPeer(relay, new Map([relay, secLan, upd].map((e) => [e.origin, origPin])), { cluster: undefined });
    eq(await w3, [comp.id]);
    is(p3.peer.getActiveHubUrl(), relay.origin);
    mo(p3.saved()?.hubEndpoints, [secLan]);
    const w4 = f.nextWait("waiting");
    f.publish([upd], origPin);
    eq(await w4, [comp.id]);
    mo(p3.saved()?.hubEndpoints, [upd]);
    eq([p3.saved()?.cluster, p3.reqs.some((r) => r.path === "/api/cluster/node/status")], [undefined, false]);
    await p3.peer.probeUpgradeNow();
    is(p3.peer.getActiveHubUrl(), upd.origin);
  });

  it.each(["127.0.0.1", "[::1]", "localhost"])("keeps explicit switch to %s and uses cluster topology for pinned relay probe", async (host) => {
    f.publish([secLan], origPin);
    const lb = { route: "lan" as const, origin: `http://${host}:7788` };
    const eps = [lb, relay];
    const cl = topo(origPin, eps);
    const { peer, reqs, reg, saved } = await regPeer(relay, new Map([[relay.origin, origPin], [secLan.origin, origPin]]));
    reg.onClusterTopology!(cl);
    peer.switchRouteOrigin(lb.origin);
    reg.onHubRegistration!({ hubId: pushHubId });
    await peer.probeUpgradeNow();
    eq([peer.getActiveHubUrl(), reqs, saved()?.hubEndpoints], [lb.origin, [], eps]);
    peer.switchRouteOrigin(relay.origin);
    await peer.probeUpgradeNow();
    eq(reqs, [expect.objectContaining({ origin: lb.origin, path: "/api/cluster/node/status" })]);
    is(peer.getActiveHubUrl(), lb.origin);
    mo(saved(), { cluster: cl, hubEndpoints: eps });
  });

  it.each([
    { sc: "plaintext LAN", active: lan, tPin: undefined, retry: false },
    { sc: "topology-only TLS pin", active: tsEp, tPin: rotPin, retry: false },
    { sc: "periodic HTTPS probe without pin", active: tsEp, tPin: undefined, retry: true },
  ])("installs signed endpoints and upgrades on $sc", async ({ active, tPin, retry }) => {
    f.publish([secLan], origPin);
    if (retry) {
      const spy = vi.spyOn(f, "request").mockRejectedValueOnce(new Error("Discovery unavailable"));
      registerCleanup(() => spy.mockRestore());
    }
    const cl = topo(tPin, [active]);
    const { peer, reqs, saved } = await regPeer(active, new Map([[active.origin, tPin], [secLan.origin, origPin]]), { cluster: cl, hubSpkiSHA256: undefined, hubEndpoints: [active] });
    const snap = { origin: active.origin, path: "/api/devices/peer-routes", pin: tPin };
    if (retry) {
      eq([reqs, saved()?.hubSpkiSHA256], [[snap], undefined]);
      await peer.probeUpgradeNow();
    }
    await vi.waitFor(() => is(peer.getActiveHubUrl(), secLan.origin));
    eq(reqs.filter((r) => r.path === snap.path), retry ? [snap, snap] : [snap]);
    expect(reqs).toContainEqual({ origin: secLan.origin, path: "/api/cluster/node/status", pin: origPin });
    mo(saved(), { cluster: cl, hubEndpoints: [secLan], hubSpkiSHA256: origPin });
  });

  it("wakes signed watch without touching legacy Env, ignores identical snapshots, cancels/revokes cleanly, and expires timers", async () => {
    const ws = f.ws(f.server.envWsUrl, {});
    const types: string[] = [];
    ws.on("message", (raw) => types.push(P(raw.toString()).type));
    const regFrame = nextFrame(ws, "hub.registered");
    await once(ws, "open");
    ws.send(S({ type: "env.register", envId: legacy.id, name: legacy.name, rootDir: "", platform: "linux", arch: "x64", capabilities: ["fs", "bash"], info: devInfo, token: legacy.envToken }));
    expect(await regFrame).not.toHaveProperty("cluster");
    is(f.hub.envManager.getEnvDescriptor(legacy.id)?.online, true);

    const fetchFn = stubSignedFetch(f);
    const guard = new ClusterNonceGuard();
    const active = { route: "lan" as const, origin: f.server.url };
    const prof: DevicePeerConfig = { version: 1, deviceId: comp.id, name: comp.name, rootDir: f.dir, envToken: comp.envToken, clientToken: comp.clientToken, hubId: pushHubId, hubUrl: active.origin };
    const woken = Promise.withResolvers<void>();
    const wake = vi.fn(() => woken.resolve());
    const watch = createPeerRouteWatch(guard, wake);
    registerCleanup(watch.cancel);
    const first = (await fetchPairedHubRoutes(prof, active, guard, AbortSignal.timeout(4000)))!;
    const arrived = f.nextWait("waiting");
    watch.observe(prof, active, first);
    watch.observe(prof, active, first);
    eq(await arrived, [comp.id]);
    expect(fetchFn.mock.calls.filter(([u]) => u.searchParams.has("after"))).toHaveLength(1);
    f.publish([secLan], origPin);
    await woken.promise;
    expect(wake).toHaveBeenCalledOnce();
    mo(await reqSignedRoutes(f, comp).read(), { hubId: pushHubId, hubSpkiSHA256: origPin, hubEndpoints: [expect.objectContaining(secLan)] });
    await flushWs(ws);
    expect(types.filter((t) => t === "hub.registered")).toHaveLength(1);
    expect(types).not.toContain("hub.cluster_topology");

    const wake2 = vi.fn();
    const watch2 = createPeerRouteWatch(guard, wake2);
    registerCleanup(watch2.cancel);
    const snap2 = (await fetchPairedHubRoutes(prof, active, guard, AbortSignal.timeout(4000)))!;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    registerCleanup(() => nowSpy.mockRestore());
    const wIdent = f.nextWait("waiting");
    watch2.observe(prof, active, snap2);
    await wIdent;
    const unchanged = fetchFn.mock.results.at(-1)!.value;
    f.publish(f.connStatus.candidates, origPin);
    await unchanged;
    await new Promise<void>((r) => setImmediate(r));
    expect(wake2).not.toHaveBeenCalled();
    const wRearm = f.nextWait("waiting");
    watch2.observe(prof, active, snap2);
    await wRearm;
    const rel = f.nextWait("released");
    watch2.cancel();
    eq(await rel, [comp.id]);
    nowSpy.mockRestore();

    const base = await reqSignedRoutes(f, revokable).read();
    const after = createHash("sha256").update(S(base)).digest("hex");
    const wA = f.nextWait("waiting");
    const origReq = reqSignedRoutes(f, revokable, after);
    await wA;
    const wB = f.nextWait("waiting");
    const ac = new AbortController();
    const curReq = reqSignedRoutes(f, revokable, after, ac.signal);
    await wB;
    eq(await origReq.read(), base);
    const dis = f.nextWait("released");
    const ab = expect(curReq.response).rejects.toMatchObject({ name: "AbortError" });
    ac.abort();
    await ab;
    eq(await dis, [revokable.id]);
    const wLast = f.nextWait("waiting");
    const last = reqSignedRoutes(f, revokable, after);
    await wLast;
    is((await f.request("/api/devices/" + revokable.id, "DELETE")).status, 200);
    const rej = await last.response;
    mo(rej, { status: 401, body: { code: "unauthorized" } });
    is(rej.routeMac, undefined);
    for (const k of ["hubEndpoints", "hubSpkiSHA256", "hubId"]) expect(rej.body).not.toHaveProperty(k);
    is((await reqSignedRoutes(f, revokable).response).status, 401);

    const updates = clusterRoutes.createPeerRouteUpdates();
    const sock = new Socket();
    const res = new http.ServerResponse(new http.IncomingMessage(sock));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const wait = updates.wait(comp.id, res);
      is(res.listenerCount("close"), 1);
      await vi.advanceTimersByTimeAsync(45_000);
      await wait;
      eq([res.listenerCount("close"), vi.getTimerCount()], [0, 0]);
    } finally {
      updates.close();
      sock.destroy();
      vi.useRealTimers();
    }
  });
});

async function openSse(url: string, headers: http.OutgoingHttpHeaders) {
  const req = http.get(url, { headers, agent: false });
  registerCleanup(() => { req.destroy(); });
  const [res] = (await once(req, "response", { signal: AbortSignal.timeout(4000) })) as [http.IncomingMessage];
  is(res.statusCode, 200);
  expect(res.headers["content-type"]).toMatch(/^text\/event-stream\b/u);
  const reader = createInterface({ input: res, signal: AbortSignal.timeout(10_000) });
  registerCleanup(() => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  return async (type: string) => {
    let ev: string | undefined;
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error("SSE closed before " + type);
      if (value.startsWith("event: ")) ev = value.slice(7);
      if (ev === type && value.startsWith("data: ")) {
        const m = P(value.slice(6));
        is(m.type, type);
        return m as Record<string, unknown>;
      }
    }
  };
}

describe("Hub push policy broadcast, SSRF channel guards, and revocation resilience", () => {
  const [phoneA, phoneB, phoneC] = [mkPhone("mobile-a"), mkPhone("mobile-b"), mkPhone("mobile-c")];
  let f: SharedHub;
  beforeAll(async () => { f = await bootSharedHub([phoneA, phoneB, phoneC]); });
  afterAll(() => f?.close());

  async function regEnc(phone: StoredDevice) {
    const r = await f.request("/api/mobile/push/register", "POST", {
      apnsToken: "ac".repeat(32), environment: "sandbox", bundleId: "io.kulo.app",
      e2ee: { alg: "A256GCM", kid: "test-key", keyVersion: 1, pushKeyB64Url: Buffer.alloc(32, 1).toString("base64url") },
    }, f.mobileHdrs(phone));
    mo(r, { status: 200, body: { registered: true, e2eeStatus: "ready" } });
    return { vault: f.hub.connectionManager.localVault!, ref: "apns:device:" + phone.id };
  }

  it("rejects protected channel destinations without touching disk and delivers webhooks despite corrupt listener.json", async () => {
    await disableQuietHours(f.hub);
    const connDir = path.join(f.dir, "mobile-connect");
    fs.mkdirSync(connDir, { recursive: true });
    fs.writeFileSync(path.join(connDir, "listener.json"), "stale listener state");
    const read = (n: string) => (fs.existsSync(path.join(f.dir, n)) ? fs.readFileSync(path.join(f.dir, n)) : undefined);
    const disk = () => [read("push-channels.json"), read("connection-vault.json")];
    const bad = { type: "webhook", name: "invalid", url: f.server.url + "/push-test-only" };
    const old = disk();
    mo(await f.request("/api/push/channels", "POST", bad), { status: 400, body: { code: "outbound_blocked" } });
    eq(disk(), old);
    const ok = await f.request<{ channel: { id: string } }>("/api/push/channels", "POST", { type: "webhook", name: "fixture", url: "http://192.168.30.24:9550/events", authHeader: "fixture-token" });
    is(ok.status, 201);
    const after = disk();
    is(after.every((x) => x !== undefined), true);
    const beforeList = await f.request("/api/push/channels");
    mo(await f.request("/api/push/channels/" + ok.body.channel.id, "PATCH", bad), { status: 400, body: { code: "outbound_blocked" } });
    eq([disk(), await f.request("/api/push/channels")], [after, beforeList]);
    await f.request("/api/push/channels/" + ok.body.channel.id, "DELETE");

    const dels: string[] = [];
    const port = await f.listen(http.createServer((req, res) => {
      req.resume().once("end", () => {
        dels.push(req.url!);
        res.writeHead(204).end();
      });
    }));
    const ch = await f.request<{ channel: { id: string } }>("/api/push/channels", "POST", { type: "webhook", name: "Receiver", url: `http://127.0.0.1:${port}/events` });
    is(ch.status, 201);
    fs.writeFileSync(path.join(connDir, "listener.json"), "{");
    mo(await f.request(`/api/push/channels/${ch.body.channel.id}/test`, "POST"), { status: 200, body: { ok: true } });
    eq(dels, ["/events"]);
    mo(await f.request("/api/push/channels", "POST", { type: "webhook", name: "Hub", url: f.server.url }), { status: 400, body: { code: "outbound_blocked" } });
  });

  it("broadcasts push policy changes to WS and SSE and preserves foreground socket across owner push unregister", async () => {
    const nextSse = await openSse(f.server.url + "/api/client/events", f.mobileHdrs(phoneA));
    const ws = f.ws(f.server.clientWsUrl, f.mobileHdrs(phoneA));
    const snap = nextFrame(ws, "hub.snapshot");
    const changes: unknown[] = [];
    ws.on("message", (raw) => {
      const m = P(raw.toString());
      if (m.type === "hub.push_config_updated") changes.push(m);
    });
    await once(ws, "open");
    expect((await snap).capabilities).toContain("push-relay-v1");
    mo((await nextSse("hub.snapshot")).deliveryIdentity, { principalId: phoneA.id });
    for (const enabled of [true, false]) {
      const [ev, sse, ch] = await Promise.all([
        nextFrame(ws, "hub.push_config_updated"), nextSse("hub.push_config_updated"),
        f.request("/api/mobile/push/config", "PUT", { pushRelayEnabled: enabled }),
      ]);
      is(ch.status, 200);
      eq(ev, { type: "hub.push_config_updated", updatedAt: expect.any(Number), directReady: false, pushRelayEnabled: enabled });
      eq(sse, ev);
    }
    for (const [m, b, st] of [
      ["PUT", { pushRelayEnabled: "invalid" }, 400], ["PUT", { enabled: true, keyId: "A123456789" }, 400], ["DELETE", undefined, 405],
    ] as const) is((await f.request("/api/mobile/push/config", m, b)).status, st);
    await flushWs(ws);
    expect(changes).toHaveLength(2);
    ws.close();

    const { vault, ref } = await regEnc(phoneA);
    const opened = vi.spyOn(ApnsPushRuntime.prototype, "onSocketOpen");
    const wsFg = f.ws(f.server.clientWsUrl + "?presence=foreground", f.mobileHdrs(phoneA));
    await nextFrame(wsFg, "hub.snapshot");
    const rt = opened.mock.contexts[0];
    opened.mockRestore();
    if (!(rt instanceof ApnsPushRuntime)) throw new Error("Socket did not reach push runtime");
    const s1 = vi.spyOn(MobilePresenceRegistry.prototype, "isOnline").mockReturnValue(false);
    const s2 = vi.spyOn(MobilePresenceRegistry.prototype, "isActivelyForeground").mockReturnValue(false);
    registerCleanup(() => {
      s1.mockRestore();
      s2.mockRestore();
    });
    expect(await vault.storedRefs()).toContain(ref);
    mo(await f.request("/api/mobile/push/devices/" + phoneA.id, "DELETE"), { status: 200, body: { registeredDevices: [] } });
    eq([rt.store.getDevice(phoneA.id), rt.isDeviceOnline(phoneA.id), rt.isDeviceActivelyForeground(phoneA.id)], [undefined, true, true]);
    expect(await vault.refs()).not.toContain(ref);
    await regEnc(phoneA);
    rt.store.updateDeviceState(phoneA.id, { pendingBadgeCount: 4 });
    const ack = nextFrame(wsFg, "hub.ack");
    wsFg.send(S({ type: "client.presence", state: "foreground", seq: 1, requestId: "clear-badge" }));
    mo(await ack, { action: "client.presence", requestId: "clear-badge" });
    is(rt.store.getDeviceState(phoneA.id).pendingBadgeCount, 0);
    const closed = once(wsFg, "close");
    wsFg.close();
    await closed;
    await vi.waitFor(() => eq([rt.isDeviceOnline(phoneA.id), rt.isDeviceActivelyForeground(phoneA.id)], [false, false]));
  });

  it("unpairs immediately with locked vault (collecting orphan on reload) and completes revocation if cleanup throws", async () => {
    const { vault, ref } = await regEnc(phoneB);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerCleanup(() => warn.mockRestore());
    const wsB = f.ws(f.server.clientWsUrl, f.mobileHdrs(phoneB));
    await nextFrame(wsB, "hub.snapshot");
    const closedB = once(wsB, "close", { signal: AbortSignal.timeout(4000) });
    const lock = vi.spyOn(vault, "get").mockRejectedValue(new ConnectionVaultError("connection_vault_locked"));
    mo(await f.request("/api/devices/" + phoneB.id, "DELETE"), { status: 200, body: { ok: true } });
    is((await closedB)[0], 4001);
    expect(lock).toHaveBeenCalledWith(ref);
    expect(warn).toHaveBeenCalledWith("APNs device key cleanup deferred until vault unlock.");
    expect(P(fs.readFileSync(path.join(f.dir, "apns-devices.json"), "utf8")).devices).not.toHaveProperty(phoneB.id);
    is((await f.request("/api/mobile/push/status", "GET", undefined, f.mobileHdrs(phoneB))).status, 401);
    expect(await vault.storedRefs()).toContain(ref);
    lock.mockRestore();
    await f.server.reloadPushFromDisk();
    expect(await vault.refs()).not.toContain(ref);

    const wsC = f.ws(f.server.clientWsUrl, f.mobileHdrs(phoneC));
    await nextFrame(wsC, "hub.snapshot");
    const closedC = once(wsC, "close", { signal: AbortSignal.timeout(4000) });
    const rmSpy = vi.spyOn(ApnsPushRuntime.prototype, "onDeviceRemoved").mockRejectedValueOnce(new Error("cleanup failed"));
    registerCleanup(() => rmSpy.mockRestore());
    mo(await f.request("/api/devices/" + phoneC.id, "DELETE"), { status: 200, body: { ok: true } });
    is((await closedC)[0], 4001);
    is((await f.request("/api/mobile/push/status", "GET", undefined, f.mobileHdrs(phoneC))).status, 401);
    expect(warn).toHaveBeenCalledWith("Push cleanup deferred after device removal.");
  });
});
