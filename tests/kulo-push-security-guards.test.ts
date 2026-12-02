import { createHash, X509Certificate } from "node:crypto";
import { EventEmitter, on, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { Server as NetServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import tls, { TLSSocket } from "node:tls";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { CLUSTER_AUTH_HEADER, ClusterNonceGuard, EnvManager, createClusterAuthHeader } from "@kulo/env";
import { BUILTIN_MEMORY_SYNC_CAPABILITY, type ClusterTopology, type DevicePeerConfig, type PeerConnectionEndpoint } from "@kulo/protocol";
import * as envAgent from "../packages/env/src/agent.js";
import * as peerConfig from "../packages/env/src/peer-config.js";
import * as peerHttp from "../packages/env/src/peer-http-helpers.js";
import { startDevicePeer } from "../packages/env/src/peer.js";
import { createPinnedHttpsAgent } from "../packages/env/src/pinned-tls.js";
import { createPeerRouteWatch, fetchPairedHubRoutes, PeerMediaSessionStore, proxyPeerHttpRequest } from "../packages/env/src/peer-media-session.js";
import { DeviceInterconnectionManager, type StoredDevice } from "../packages/hub/src/devices.js";
import { ApnsPushRuntime } from "../packages/hub/src/apns-runtime.js";
import { ConnectionVaultError } from "../packages/hub/src/connection-vault-errors.js";
import { resolveHttpRequestOrigin, resolveHubRequestAuthority, type HubAuthorityDevices } from "../packages/hub/src/http/authority.js";
import * as clusterRoutes from "../packages/hub/src/http/devices-cluster-routes.js";
import * as connectorModule from "../packages/hub/src/mobile-connector.js";
import { MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { createPushOutboundRequester } from "../packages/hub/src/push-outbound-guard.js";
import { startKuloHubServer } from "../packages/hub/src/server.js";
import { NativeTestNetwork, createLocalTlsIdentity } from "../packages/push-relay/test/native-network.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";

const hubSource = path.resolve(import.meta.dirname, "../packages/hub/src");
const storageIdentifiers = [
  "apns-config.json", "apns-devices.json", "push-relay.json", "push-channels.json", "push-privacy-state.json",
  "apns:auth-key", "apns:device:", "push-channel:", "apns-runtime-state.json", "push-runtime-state.json",
];
const pushModules = /^(?:apns-.+|push-channels-.+|push-coordinator|push-wiring|push-privacy|push-outbound-guard)$/;

function stringValues(source: string): string[] {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true);
  const values: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      values.push(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return values;
}

function moduleName(specifier: string): string {
  return path.posix.basename(specifier).replace(/\.(?:[cm]?[jt]s|tsx)$/, "");
}

function restrictedReferences(source: string): string[] {
  return stringValues(source).filter(value => pushModules.test(moduleName(value)) ||
    value.includes("/push-channel-adapters/") || /\/api\/(?:mobile\/push\/config|push\/channels)(?:[/?#]|$)/.test(value) ||
    storageIdentifiers.some(identifier => value.includes(identifier)));
}

describe("agent isolation from offline push configuration", () => {
  it("checks all Hub tools and settings assistant modules, including nested modules", () => {
    const files = fs.readdirSync(hubSource, { recursive: true, encoding: "utf8" })
      .filter(file => /^(?:tools-.+|settings-assistant.*)\.ts$/.test(path.basename(file)));
    expect(files).toEqual(expect.arrayContaining(["tools-assistant.ts", "settings-assistant.ts"]));
    expect(files.flatMap(file => restrictedReferences(fs.readFileSync(path.join(hubSource, file), "utf8"))
      .map(value => ({ file, value })))).toEqual([]);
  });

  it("recognizes type imports, runtime imports, reexports, dynamic imports and templated vault references", () => {
    const inputs = [
      'import type { A } from "./apns-new-sender.js";', 'export * from "./push-channels-routes.js";',
      'const m = import("./push-coordinator.js");', 'const m = require("./push-wiring.cjs");',
      'type T = import("./push-privacy.js").T;', 'import "../push-outbound-guard.js";',
      'import "./push-channel-adapters/bark.js";', 'put("/api/mobile/push/config");',
      'post("/api/push/channels/test-preview");', 'get(`push-channel:${id}`);',
      ...storageIdentifiers.map(identifier => `open(${JSON.stringify(identifier)});`),
    ];
    for (const input of inputs) expect(restrictedReferences(input), input).toHaveLength(1);
    expect(restrictedReferences('import type { ApnsPlatform } from "@kulo/protocol";')).toEqual([]);
  });

  it.each([
    ["apns-runtime", "push-channels-runtime"],
    ["push-channels-runtime", "apns-runtime"],
  ])("keeps %s independent of %s, including type-only imports", (owner, other) => {
    const source = fs.readFileSync(path.join(hubSource, owner + ".ts"), "utf8");
    expect(stringValues(source).filter(value => moduleName(value) === other)).toEqual([]);
  });
});

const pushDisposers: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const dispose of pushDisposers.splice(0).reverse()) await dispose(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});

function pushTempDir() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "kulo-push-integration-"));
  pushDisposers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Keep Node's HTTP parser, upgrade handling and TLS handshakes on hosts that forbid TCP listen().
function asHttpSocket(stream: Duplex): Socket {
  if (stream instanceof Socket) return stream;
  return Object.assign(stream, {
    setTimeout: () => stream, setNoDelay: () => stream, setKeepAlive: () => stream,
    ref: () => stream, unref: () => stream, destroySoon: () => stream.destroy(),
  }) as unknown as Socket;
}

async function pushTestNetwork() {
  const network = new NativeTestNetwork();
  pushDisposers.push(() => network.close());
  const probe = http.createServer();
  const probePort = await network.listen(probe);
  const streamsOnly = !probe.address();
  await network.closePort(probePort);
  async function listen(server: NetServer) {
    server.prependListener("connection", asHttpSocket);
    return network.listen(server);
  }
  if (streamsOnly) {
    vi.spyOn(NetServer.prototype, "listen").mockImplementation(function (this: NetServer, ...args: unknown[]) {
      const onListen = args.at(-1);
      void listen(this).then(port => {
        vi.spyOn(this, "address").mockReturnValue({ address: "127.0.0.1", family: "IPv4", port });
        vi.spyOn(this, "close").mockImplementation(done => { queueMicrotask(() => { this.emit("close"); done?.(); }); return this; });
        if (typeof onListen === "function") onListen();
      }, error => this.emit("error", error));
      return this;
    });
  }
  // Synthetic advertised LAN hostnames dial the local observer even on a host with real TCP.
  const dial = (port: number | string | undefined) => asHttpSocket(network.dial("127.0.0.1", Number(port)));
  vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(options => dial(options.port));
  const agent = new http.Agent({ keepAlive: true });
  pushDisposers.push(() => agent.destroy());
  const request = <T = Record<string, unknown>>(url: string, method = "GET", body?: unknown, headers: http.OutgoingHttpHeaders = {}, signal?: AbortSignal) =>
    jsonRequest<T>(agent, url, method, body, headers, signal);
  return { listen, dial, request };
}

function jsonRequest<T>(agent: http.Agent, url: string, method: string, body: unknown,
  headers: http.OutgoingHttpHeaders, signal?: AbortSignal) {
  return new Promise<{ status: number; body: T; routeMac?: string }>((resolve, reject) => {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const request = http.request(url, { method, agent, signal, headers: {
      "content-type": "application/json", ...(serialized !== undefined && { "content-length": Buffer.byteLength(serialized) }), ...headers,
    } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("error", cause => reject(new Error("Incomplete " + method + " response for " + new URL(url).pathname, { cause })));
      response.once("end", () => {
        const proof = response.headers[CLUSTER_AUTH_HEADER];
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as T,
          ...(typeof proof === "string" && { routeMac: proof }) }); }
        catch (error) { reject(error); }
      });
    });
    request.once("error", reject);
    request.end(serialized);
  });
}

const desktopPushMutations = [
  ["PUT", "/api/mobile/push/config"], ["DELETE", "/api/mobile/push/config"],
  ["DELETE", "/api/mobile/push/devices/fixture"],
  ["POST", "/api/push/channels"], ["PATCH", "/api/push/channels/fixture"], ["DELETE", "/api/push/channels/fixture"],
  ["POST", "/api/push/channels/test-preview"], ["POST", "/api/push/channels/fixture/test"],
  ["POST", "/api/push/channels/fixture/rotate-secret"],
] as const;

describe("credential transport at the desktop peer", () => {
  it("returns 403 locally and writes zero bytes to the plaintext upstream after a route change", async () => {
    const network = await pushTestNetwork();
    const received: string[] = [];
    let bytes = 0;
    const observe: http.RequestListener = (req, res) => {
      received.push(req.method + " " + req.url);
      req.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      req.once("end", () => res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}'));
    };
    const plain = http.createServer(observe);
    let plainWireBytes = 0;
    plain.on("connection", socket => socket.on("data", chunk => { plainWireBytes += chunk.length; }));
    const plainPort = await network.listen(plain);
    const identity = createLocalTlsIdentity();
    const pin = createHash("sha256").update(new X509Certificate(identity.cert).publicKey.export({ type: "spki", format: "der" })).digest("hex");
    const secure = https.createServer(identity, observe);
    const tlsPort = await network.listen(secure);
    const realTls = tls.connect.bind(tls);
    vi.spyOn(tls, "connect").mockImplementation(((options: tls.ConnectionOptions) =>
      realTls({ ...options, socket: network.dial(options.port) })) as typeof tls.connect);
    const pins = createPinnedHttpsAgent(pin, { nodeId: "fixture" });
    const httpAgent = new http.Agent();
    const httpsAgent = new https.Agent();
    pushDisposers.push(() => { pins.destroy(); httpAgent.destroy(); httpsAgent.destroy(); });
    const mediaSessions = new PeerMediaSessionStore();
    const activeUpstreams = new Set<http.ClientRequest>();
    let origin = `https://peer.test:${tlsPort}`;
    let selectedPin: string | undefined = pin;
    const pinBinding = { origin, spkiSHA256: pin, agent: pins };
    const proxy = http.createServer((request, response) => {
      const activeHub = new URL(origin);
      proxyPeerHttpRequest({ request, response, target: new URL(request.url!, activeHub), activeHub, activeUpstreams,
        httpAgent, httpsAgent: selectedPin ? pins : httpsAgent, clientToken: "fixture-peer-client",
        activeSpkiSHA256: selectedPin, pinnedHttpsRoute: selectedPin ? pinBinding : undefined,
        mediaSessions, proxyConnectTimeoutMs: 2000 });
    });
    const local = "http://127.0.0.1:" + await network.listen(proxy);
    const body = { sample: "credential-path-fixture" };
    const submit = () => network.request(local + "/api/mobile/push/config", "PUT", body);
    expect((await submit()).status).toBe(200);
    expect(received).toEqual(["PUT /api/mobile/push/config"]);
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(body)));
    for (const hostname of ["127.0.0.1", "[::1]", "localhost"]) {
      origin = `http://${hostname}:${plainPort}`;
      selectedPin = undefined;
      expect((await submit()).status).toBe(200);
    }
    const allowedBytes = bytes;
    const allowedRequests = received.length;
    const allowedWireBytes = plainWireBytes;
    expect(allowedWireBytes).toBeGreaterThan(0);
    for (const hostname of ["192.168.20.1", "127.0.0.2"]) {
      origin = `http://${hostname}:${plainPort}`;
      for (const [method, route] of desktopPushMutations) {
        const rejected = await network.request(local + route, method, body);
        expect(rejected, method + " " + route).toMatchObject({ status: 403, body: { code: "apns_secure_transport_required" } });
      }
    }
    origin = pinBinding.origin;
    expect(await submit()).toMatchObject({ status: 403 });
    selectedPin = pin;
    origin = `https://other-peer.test:${tlsPort}`;
    expect(await submit()).toMatchObject({ status: 403 });
    expect(bytes).toBe(allowedBytes);
    expect(received).toHaveLength(allowedRequests);
    expect(plainWireBytes).toBe(allowedWireBytes);
  });
});

describe("Hub owner transport", () => {
  const devices: HubAuthorityDevices = {
    enabled: true, localNodeId: "hub",
    authenticateClient: token => ["phone", "ssh", "peer"].find(id => token === id + "-sample"),
    isLocalPrincipal: id => id === "hub", isActivePairedPrincipal: id => ["phone", "ssh", "peer"].includes(id),
    isMobilePrincipal: id => id === "phone", isSshPrincipal: id => id === "ssh",
  };
  interface OwnerCase {
    name: string; allowed: boolean; lan?: boolean; tls?: boolean; connector?: boolean;
    token?: string; query?: boolean; headers?: http.IncomingHttpHeaders; syntheticEncrypted?: boolean;
  }
  it.each([
    { name: "local owner", allowed: true }, { name: "direct paired PC on loopback", allowed: true, token: "peer-sample" },
    { name: "direct TLS owner", allowed: true, tls: true, lan: true },
    { name: "paired PC on verified connector without forwarded protocol", allowed: true, connector: true, token: "peer-sample" },
    { name: "remote plain HTTP owner", allowed: false, lan: true },
    { name: "remote plain HTTP paired PC", allowed: false, lan: true, token: "peer-sample" },
    { name: "connector claim from outside loopback", allowed: false, lan: true, connector: true, token: "peer-sample" },
    { name: "forwarded protocol on an unverified hop", allowed: false, headers: { "x-forwarded-proto": "https" } },
    { name: "unverified connector header", allowed: false, lan: true, headers: { "x-kulo-connector": "unverified", "x-forwarded-proto": "https" } },
    { name: "extra forwarding header on verified connector", allowed: false, connector: true, token: "peer-sample", headers: { "x-real-ip": "192.0.2.1" } },
    { name: "plain socket with an encrypted property", allowed: false, lan: true, syntheticEncrypted: true },
    { name: "cross-site request", allowed: false, tls: true, headers: { "sec-fetch-site": "cross-site" } },
    { name: "different origin", allowed: false, headers: { origin: "https://other.test" } },
    { name: "query-only credentials", allowed: false, query: true, token: "" },
    { name: "Bearer accompanied by a query credential", allowed: false, query: true },
    { name: "SSH principal on TLS", allowed: false, tls: true, token: "ssh-sample" },
    { name: "mobile principal on verified connector", allowed: false, connector: true, token: "phone-sample" },
  ] satisfies OwnerCase[])("evaluates $name", (item: OwnerCase) => {
    const socket = item.tls ? new TLSSocket(new Socket(), { isServer: true }) : new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: item.lan ? "192.0.2.5" : "127.0.0.1" });
    if (item.syntheticEncrypted) Object.assign(socket, { encrypted: true });
    try {
      const req = new http.IncomingMessage(socket);
      req.method = "PUT";
      const token = item.token ?? HUB_TEST_ADMIN_TOKEN;
      req.headers = { host: "hub.test", ...(token && { authorization: "Bearer " + token }), ...item.headers };
      const viaConnector = item.connector === true;
      const requestOrigin = (message: http.IncomingMessage) => resolveHttpRequestOrigin(message, viaConnector);
      const parsedUrl = new URL("/api/mobile/push/config", requestOrigin(req));
      if (item.query) parsedUrl.searchParams.set("token", HUB_TEST_ADMIN_TOKEN);
      expect(resolveHubRequestAuthority({ req, parsedUrl, devices, requestOrigin, isMobileConnector: viaConnector,
        hubAdminToken: HUB_TEST_ADMIN_TOKEN }).hasSecureOwnerTransport).toBe(item.allowed);
    } finally { socket.destroy(); }
  });
});

it("preserves 401 and 403 when a notification provider returns an oversized body", async () => {
  const network = await pushTestNetwork();
  const server = http.createServer((req, res) => {
    const [, encoding, status] = req.url!.split("/");
    const bytes = Buffer.alloc(65_537, 0x61);
    res.writeHead(Number(status), encoding === "length" ? { "content-length": bytes.length } : { "transfer-encoding": "chunked" });
    res.end(bytes);
  });
  const port = await network.listen(server);
  const send = createPushOutboundRequester({ getForbiddenSelfPorts: () => new Set() });
  for (const status of [401, 403]) {
    for (const encoding of ["length", "chunked"]) {
      const url = `http://127.0.0.1:${port}/${encoding}/${status}`;
      expect(await send({ method: "POST", url, body: "{}", headers: {} })).toEqual({ ok: false, code: "http_error", status });
    }
  }
});

const pushHubId = "13c571ef-965e-4dae-83e9-e20bd4476245";
const pushOwnerHeaders = { authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN };
const deviceInfo = { hostname: "computer", platform: "linux", arch: "x64", release: "test", cpu: "test", memoryBytes: 1, ips: [] };
const pairedRecord = (id: string, fields: Partial<StoredDevice> = {}): StoredDevice => ({
  id, name: id, kind: "reverse-ws", rootDir: "", pairedAt: 1, clientToken: id + "-client", envToken: id + "-env", ...fields,
});
const phoneRecord = pairedRecord("mobile", { mobile: {
  platform: "ios", invitationId: "d3ef275a-ff8e-4f70-bd91-a5f63953482a", installationHash: "e".repeat(64),
} });

function writeDeviceState(dir: string, devices: StoredDevice[], extra = {}) {
  fs.writeFileSync(path.join(dir, "devices.json"), JSON.stringify({ version: 1, enabled: true, hubId: pushHubId, devices, ...extra }), { mode: 0o600 });
}

async function pushHubFixture(devices: StoredDevice[] = [], observeEndpointChanges = false) {
  const dir = pushTempDir();
  const network = await pushTestNetwork();
  writeDeviceState(dir, devices);
  for (const name of ["KEY_ID", "TEAM_ID", "BUNDLE_ID", "PRIVATE_KEY_PEM", "PRIVATE_KEY_PATH", "PROXY_URL"]) vi.stubEnv("KULO_APNS_" + name, undefined);
  const connectorStatus: MobileConnectorStatus = {
    hubId: pushHubId, spkiSHA256: "a".repeat(64), candidates: [{ route: "lan", origin: "https://192.168.30.10:7790" }],
    tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
  };
  let connectorToken: string | undefined;
  const ensure = vi.spyOn(MobileConnector.prototype, "ensure").mockImplementation(async function (this: MobileConnector) {
    connectorToken = this.token;
    return structuredClone(connectorStatus);
  });
  vi.spyOn(MobileConnector.prototype, "activeStatus", "get").mockImplementation(() => connectorToken ? structuredClone(connectorStatus) : undefined);
  vi.spyOn(MobileConnector.prototype, "status").mockImplementation(function (this: MobileConnector) { return this.ensure(); });
  let onEndpointsChanged: ((status: MobileConnectorStatus) => void) | undefined;
  if (observeEndpointChanges) {
    const Original = MobileConnector;
    vi.spyOn(connectorModule, "MobileConnector").mockImplementation(function (input: ConstructorParameters<typeof Original>[0]) {
      onEndpointsChanged = input.onEndpointsChanged;
      return new Original(input);
    });
  }
  function publishEndpoints(candidates: MobileConnectorStatus["candidates"]) {
    if (!onEndpointsChanged) throw new Error("Missing Hub connector endpoint subscription");
    connectorStatus.candidates = candidates;
    onEndpointsChanged(structuredClone(connectorStatus));
  }
  const hub = await openTestHub({ config: { stateDir: dir, identityDir: path.join(dir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN,
    enableLocalEnv: false, memory: { enabled: false } } });
  pushDisposers.push(() => hub.close());
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false, onJoinPeer: () => {} });
  pushDisposers.push(() => server.close());
  const request = <T = Record<string, unknown>>(route: string, method = "GET", body?: unknown, headers: http.OutgoingHttpHeaders = pushOwnerHeaders, signal?: AbortSignal) =>
    network.request<T>(server.url + route, method, body, headers, signal);
  function mobileHeaders() {
    if (!connectorToken) throw new Error("The connector has not started");
    return { authorization: "Bearer " + phoneRecord.clientToken, "x-kulo-connector": connectorToken };
  }
  function websocket(url: string, headers: http.OutgoingHttpHeaders) {
    const ws = new WebSocket(url, { headers, createConnection: (options: { port?: number | string }) => network.dial(options.port) });
    pushDisposers.push(() => ws.terminate());
    return ws;
  }
  return { dir, hub, request, server, connectorStatus, ensure, mobileHeaders, websocket, publishEndpoints, listen: network.listen };
}

async function nextPushFrame(ws: WebSocket, type: string) {
  for await (const [raw] of on(ws, "message", { signal: AbortSignal.timeout(4_000) })) {
    const frame = JSON.parse(raw.toString());
    if (frame.type === type) return frame as Record<string, unknown>;
  }
  throw new Error("WebSocket closed before " + type);
}

async function flushSocketFrames(ws: WebSocket) {
  const pong = once(ws, "pong", { signal: AbortSignal.timeout(4000) });
  ws.ping();
  await pong;
}

function routeSignedFetchThroughHub(f: Awaited<ReturnType<typeof pushHubFixture>>) {
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe(f.server.url);
    expect(url.pathname).toBe("/api/devices/peer-routes");
    const headers = Object.fromEntries(new Headers(init.headers));
    expect(headers.authorization).toBeUndefined();
    const response = await f.request(url.pathname + url.search, "GET", undefined, headers, init.signal ?? undefined);
    return new Response(JSON.stringify(response.body), {
      status: response.status, headers: response.routeMac ? { [CLUSTER_AUTH_HEADER]: response.routeMac } : {},
    });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("computer-only connector lifecycle", () => {
  it("counts only paired, active remote computers", () => {
    const dir = pushTempDir();
    const eligible = pairedRecord("laptop");
    const excluded = [phoneRecord, pairedRecord("headless", { kind: "ssh" }), pairedRecord("pending", { pairedAt: undefined }),
      pairedRecord("revoked"), pairedRecord("primary")];
    const read = (records: StoredDevice[]) => {
      writeDeviceState(dir, records, { localNodeId: "primary", revokedIds: ["revoked"] });
      return new DeviceInterconnectionManager(dir, new EnvManager({ enableLocal: false })).hasPairedComputers();
    };
    expect(read(excluded)).toBe(false);
    expect(read([...excluded, eligible])).toBe(true);
  });

  it("starts the connector on first computer pairing and serves refreshed pinned endpoints to the paired computer", async () => {
    const f = await pushHubFixture();
    expect(f.ensure).not.toHaveBeenCalled();
    const invitation = await f.request<{ command: string }>("/api/devices/invitations", "POST", { name: "fixture", hubUrl: "http://192.168.30.10:7788" });
    expect(invitation.status).toBe(201);
    expect(f.ensure).not.toHaveBeenCalled();
    const token = /'([A-Za-z0-9_-]+)'$/.exec(invitation.body.command)?.[1];
    expect(token).toBeTruthy();
    const pair = await f.request<DevicePeerConfig>("/api/devices/pair", "POST", { inviteToken: token, info: deviceInfo }, {});
    expect(pair.status).toBe(200);
    expect(f.ensure).toHaveBeenCalled();
    expect(pair.body).toMatchObject({ hubId: pushHubId, hubSpkiSHA256: f.connectorStatus.spkiSHA256,
      hubEndpoints: expect.arrayContaining([expect.objectContaining(f.connectorStatus.candidates[0]!)]) });
    const after = { route: "lan" as const, origin: "https://192.168.30.20:7790" };
    f.connectorStatus.candidates = [after];
    const pathWithQuery = "/api/devices/peer-routes";
    const mac = createClusterAuthHeader({ nodeId: pair.body.deviceId, secret: pair.body.clientToken, method: "GET", pathWithQuery });
    const refresh = await f.request(pathWithQuery, "GET", undefined, { [CLUSTER_AUTH_HEADER]: mac.header });
    expect(refresh.status).toBe(200);
    expect(refresh.body).toMatchObject({ hubId: pushHubId, hubSpkiSHA256: f.connectorStatus.spkiSHA256,
      hubEndpoints: [expect.objectContaining(after)] });
    expect(new ClusterNonceGuard().verifyAndConsume({ headerValue: refresh.routeMac, method: "RESPONSE", pathWithQuery,
      body: JSON.stringify(refresh.body), resolveSecret: id => id === pair.body.deviceId ? pair.body.clientToken : undefined,
    })).toMatchObject({ ok: true, nonce: mac.nonce, nodeId: pair.body.deviceId });
    expect((await f.request(pathWithQuery, "GET", undefined, {})).status).toBe(401);

    routeSignedFetchThroughHub(f);
    const active = { route: "lan" as const, origin: f.server.url };
    const readRoutes = (config: DevicePeerConfig) => fetchPairedHubRoutes(config, active, new ClusterNonceGuard(), AbortSignal.timeout(3000));
    expect(await readRoutes(pair.body)).toEqual(refresh.body);
    expect(await readRoutes({ ...pair.body, hubId: "another-paired-hub" })).toBeUndefined();
  });
});

function observePeerRouteWaits() {
  const events = new EventEmitter();
  const updates = clusterRoutes.createPeerRouteUpdates();
  const wait = updates.wait.bind(updates);
  vi.spyOn(updates, "wait").mockImplementation(async (id, res) => {
    const pending = wait(id, res);
    events.emit("waiting", id);
    try { await pending; } finally { events.emit("released", id); }
  });
  vi.spyOn(clusterRoutes, "createPeerRouteUpdates").mockReturnValue(updates);
  return (event: "waiting" | "released") => once(events, event, { signal: AbortSignal.timeout(4000) });
}

function requestSignedRoutes(f: Awaited<ReturnType<typeof pushHubFixture>>, computer: StoredDevice, after?: string, signal?: AbortSignal) {
  const pathWithQuery = "/api/devices/peer-routes" + (after ? "?after=" + after : "");
  const mac = createClusterAuthHeader({ nodeId: computer.id, secret: computer.clientToken, method: "GET", pathWithQuery });
  const response = f.request(pathWithQuery, "GET", undefined, { [CLUSTER_AUTH_HEADER]: mac.header }, signal);
  async function read() {
    const result = await response;
    expect(result.status).toBe(200);
    expect(new ClusterNonceGuard().verifyAndConsume({ headerValue: result.routeMac, method: "RESPONSE", pathWithQuery,
      body: JSON.stringify(result.body), resolveSecret: id => id === computer.id ? computer.clientToken : undefined,
    })).toEqual({ ok: true, nonce: mac.nonce, nodeId: computer.id });
    expect(Object.keys(result.body).sort()).toEqual(["hubEndpoints", "hubId", "hubSpkiSHA256"]);
    return result.body;
  }
  return { response, read };
}

describe("signed route updates on a registered peer", () => {
  const computer = pairedRecord("cluster-computer");
  const originalPin = "a".repeat(64);
  const rotatedPin = "b".repeat(64);
  const lan = { route: "lan" as const, origin: "http://192.168.30.11:7788" };
  const relay = { route: "relay" as const, origin: "https://relay.example.test", relayNodeId: "relay" };
  const tailscale = { route: "tailscale" as const, origin: "https://100.64.0.12:7790" };
  const secureLan = { route: "lan" as const, origin: "https://192.168.30.12:7790" };
  function topology(spkiSHA256: string | undefined, endpoints: PeerConnectionEndpoint[] = [lan, relay]): ClusterTopology {
    return { version: 1, hubId: pushHubId, epoch: 1, updatedAt: 1, primaryNodeId: "primary", preferredPrimaryNodeId: "primary",
      hubs: [{ nodeId: "primary", name: "Primary", role: "primary", priority: 0, online: true, ...(spkiSHA256 && { spkiSHA256 }),
        urls: endpoints.map(endpoint => endpoint.origin), endpoints }] };
  }

  async function registeredPeer(f: Awaited<ReturnType<typeof pushHubFixture>>, active: PeerConnectionEndpoint,
    expectedPins: ReadonlyMap<string, string | undefined>, initialRoutes: Pick<DevicePeerConfig, "cluster" | "hubSpkiSHA256" | "hubEndpoints"> = {}) {
    const file = path.join(f.dir, "cluster-peer.json");
    const config: DevicePeerConfig = { version: 1, hubId: pushHubId, deviceId: computer.id, name: computer.name, rootDir: f.dir,
      envToken: computer.envToken, clientToken: computer.clientToken, hubUrl: active.origin,
      cluster: topology(originalPin), hubSpkiSHA256: originalPin, hubEndpoints: [relay], ...initialRoutes };
    peerConfig.savePeerConfig(config, file);
    // Drive the peer's actual registration callbacks while the Hub signs snapshots and holds live subscriptions.
    const Original = envAgent.KuloEnvAgent;
    let registration!: envAgent.KuloEnvAgentOptions;
    vi.spyOn(envAgent, "KuloEnvAgent").mockImplementation(function (options) {
      registration = options;
      const agent = new Original(options);
      vi.spyOn(agent, "registered", "get").mockReturnValue(true);
      vi.spyOn(agent, "start").mockImplementation(async () => { options.onHubRegistration?.({ hubId: pushHubId }); });
      vi.spyOn(agent, "reconnectTransport").mockImplementation(() => {});
      return agent;
    });
    vi.spyOn(peerHttp, "verifyPeerSharedUi").mockResolvedValue();
    const requests: Array<{ origin: string; path: string; pin?: string }> = [];
    vi.spyOn(peerConfig, "fetchPeerHub").mockImplementation(async (input, init, pin) => {
      const { origin, protocol, pathname, search } = new URL(input);
      requests.push({ origin, path: pathname + search, pin });
      if (protocol === "https:" && (!expectedPins.has(origin) || expectedPins.get(origin) !== pin)) throw new Error("Fixture TLS pin mismatch");
      if (pathname === "/api/cluster/node/status") return Response.json({ version: 1, hubId: pushHubId, nodeId: "primary", epoch: 1, active: true });
      if (pathname !== "/api/devices/peer-routes") throw new Error("Unexpected peer request " + pathname);
      const response = await f.request(pathname + search, "GET", undefined, Object.fromEntries(new Headers(init.headers)), init.signal ?? undefined);
      return Response.json(response.body, { status: response.status, headers: response.routeMac ? { [CLUSTER_AUTH_HEADER]: response.routeMac } : {} });
    });
    const peer = await startDevicePeer(config, { configPath: file, port: 0, heartbeatIdleMs: 0,
      upgradeCheckIntervalMs: 3_600_000, failoverProbeIntervalMs: 3_600_000 });
    pushDisposers.push(() => peer.close());
    await peer.ready;
    return { peer, requests, registration, saved: () => peerConfig.readPeerConfig(file) };
  }

  it("refreshes plaintext with its existing cluster pin and takes a newly signed HTTPS LAN endpoint on watch wake", async () => {
    const next = observePeerRouteWaits();
    const f = await pushHubFixture([computer], true);
    f.publishEndpoints([tailscale]);
    const waiting = next("waiting");
    const { peer, requests, saved } = await registeredPeer(f, lan, new Map([[secureLan.origin, originalPin]]));
    expect(await waiting).toEqual([computer.id]);
    expect(peer.getActiveHubUrl()).toBe(lan.origin);
    expect(saved()).toMatchObject({ cluster: topology(originalPin), hubEndpoints: [tailscale], hubSpkiSHA256: originalPin });
    expect(requests.some(req => req.path === "/api/cluster/node/status")).toBe(false);
    f.publishEndpoints([secureLan]);
    await vi.waitFor(() => expect(peer.getActiveHubUrl()).toBe(secureLan.origin));
    expect(saved()).toMatchObject({ cluster: topology(originalPin), hubEndpoints: [secureLan], hubSpkiSHA256: originalPin });
    expect(requests).toContainEqual({ origin: secureLan.origin, path: "/api/cluster/node/status", pin: originalPin });
  });

  it("waits on the old relay for a signed rotation and upgrades to the higher-ranked HTTPS LAN with the new pin", async () => {
    const next = observePeerRouteWaits();
    const f = await pushHubFixture([computer], true);
    f.publishEndpoints([]);
    const { peer, requests, registration, saved } = await registeredPeer(f, relay,
      new Map([[relay.origin, originalPin], [tailscale.origin, rotatedPin], [secureLan.origin, rotatedPin]]));
    expect(requests).toEqual([]);
    const waiting = next("waiting");
    registration.onClusterTopology!(topology(rotatedPin));
    expect(await waiting).toEqual([computer.id]);
    expect(requests[0]).toEqual({ origin: relay.origin, path: "/api/devices/peer-routes", pin: originalPin });
    expect(peer.getActiveHubUrl()).toBe(relay.origin);
    expect(saved()?.hubSpkiSHA256).toBe(originalPin);
    f.connectorStatus.spkiSHA256 = rotatedPin;
    f.publishEndpoints([tailscale, secureLan]);
    await vi.waitFor(() => expect(peer.getActiveHubUrl()).toBe(secureLan.origin));
    expect(saved()).toMatchObject({ cluster: topology(rotatedPin), hubEndpoints: [secureLan, tailscale], hubSpkiSHA256: rotatedPin });
    expect(requests).toContainEqual({ origin: secureLan.origin, path: "/api/cluster/node/status", pin: rotatedPin });
    expect(requests.some(req => req.origin === lan.origin || req.origin === tailscale.origin)).toBe(false);
  });

  it("keeps a standalone pinned relay through registration and a signed LAN change until the ordinary upgrade check", async () => {
    const next = observePeerRouteWaits();
    const f = await pushHubFixture([computer], true);
    f.publishEndpoints([secureLan]);
    const updated = { route: "lan" as const, origin: "https://192.168.30.13:7790" };
    const certificates = new Map([relay, secureLan, updated].map(endpoint => [endpoint.origin, originalPin]));
    const waiting = next("waiting");
    const { peer, requests, saved } = await registeredPeer(f, relay, certificates, { cluster: undefined });
    expect(await waiting).toEqual([computer.id]);
    expect(peer.getActiveHubUrl()).toBe(relay.origin);
    expect(saved()?.hubEndpoints).toMatchObject([secureLan]);
    const rearmed = next("waiting");
    f.publishEndpoints([updated]);
    expect(await rearmed).toEqual([computer.id]);
    expect(saved()?.hubEndpoints).toMatchObject([updated]);
    expect(saved()?.cluster).toBeUndefined();
    expect(peer.getActiveHubUrl()).toBe(relay.origin);
    expect(requests.some(req => req.path === "/api/cluster/node/status")).toBe(false);
    await peer.probeUpgradeNow();
    expect(peer.getActiveHubUrl()).toBe(updated.origin);
  });

  it.each(["127.0.0.1", "[::1]", "localhost"])("keeps an explicit switch to %s and uses the cluster topology for a pinned relay's next probe", async hostname => {
    const f = await pushHubFixture([computer], true);
    f.publishEndpoints([secureLan]);
    const loopback = { route: "lan" as const, origin: `http://${hostname}:7788` };
    const endpoints = [loopback, relay];
    const cluster = topology(originalPin, endpoints);
    const { peer, requests, registration, saved } = await registeredPeer(f, relay, new Map([[relay.origin, originalPin], [secureLan.origin, originalPin]]));
    registration.onClusterTopology!(cluster);
    peer.switchRouteOrigin(loopback.origin);
    registration.onHubRegistration!({ hubId: pushHubId });
    await peer.probeUpgradeNow();
    expect(peer.getActiveHubUrl()).toBe(loopback.origin);
    expect(requests).toEqual([]);
    expect(saved()?.hubEndpoints).toEqual(endpoints);

    peer.switchRouteOrigin(relay.origin);
    expect(peer.getActiveHubUrl()).toBe(relay.origin);
    await peer.probeUpgradeNow();
    expect(requests).toEqual([expect.objectContaining({ origin: loopback.origin, path: "/api/cluster/node/status" })]);
    expect(peer.getActiveHubUrl()).toBe(loopback.origin);
    expect(saved()).toMatchObject({ cluster, hubEndpoints: endpoints });
  });

  it.each([
    { scenario: "plaintext LAN registration", active: lan, transportPin: undefined, retry: false },
    { scenario: "registration with a topology-only TLS pin", active: tailscale, transportPin: rotatedPin, retry: false },
    { scenario: "a periodic HTTPS probe without either pin", active: tailscale, transportPin: undefined, retry: true },
  ])("installs signed endpoints and upgrades on $scenario", async ({ active, transportPin, retry }) => {
    const f = await pushHubFixture([computer], true);
    f.publishEndpoints([secureLan]);
    if (retry) vi.spyOn(f, "request").mockRejectedValueOnce(new Error("Discovery temporarily unavailable"));
    const cluster = topology(transportPin, [active]);
    const pins = new Map([[active.origin, transportPin], [secureLan.origin, originalPin]]);
    const { peer, requests, saved } = await registeredPeer(f, active, pins, { cluster, hubSpkiSHA256: undefined, hubEndpoints: [active] });
    const snapshot = { origin: active.origin, path: "/api/devices/peer-routes", pin: transportPin };
    if (retry) {
      expect(requests).toEqual([snapshot]);
      expect(saved()?.hubSpkiSHA256).toBeUndefined();
      await peer.probeUpgradeNow();
    }
    await vi.waitFor(() => expect(peer.getActiveHubUrl()).toBe(secureLan.origin));
    expect(requests.filter(req => req.path === snapshot.path)).toEqual(retry ? [snapshot, snapshot] : [snapshot]);
    expect(requests).toContainEqual({ origin: secureLan.origin, path: "/api/cluster/node/status", pin: originalPin });
    expect(saved()).toMatchObject({ cluster, hubEndpoints: [secureLan], hubSpkiSHA256: originalPin });
  });
});

describe("live standalone computer route updates", () => {
  const computer = pairedRecord("subscribed");
  const digest = (snapshot: unknown) => createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  function peerWatchFixture(f: Awaited<ReturnType<typeof pushHubFixture>>, wake: () => void) {
    const fetch = routeSignedFetchThroughHub(f);
    const guard = new ClusterNonceGuard();
    const active = { route: "lan" as const, origin: f.server.url };
    const profile: DevicePeerConfig = { version: 1, deviceId: computer.id, name: computer.name, rootDir: f.dir,
      envToken: computer.envToken, clientToken: computer.clientToken, hubId: pushHubId, hubUrl: active.origin };
    const watch = createPeerRouteWatch(guard, wake);
    pushDisposers.push(watch.cancel);
    const read = async () => {
      const routes = await fetchPairedHubRoutes(profile, active, guard, AbortSignal.timeout(4000));
      if (!routes) throw new Error("Missing signed initial route snapshot");
      return routes;
    };
    return { fetch, read, cancel: watch.cancel, observe: (routes: Awaited<ReturnType<typeof read>>) => watch.observe(profile, active, routes) };
  }

  it("wakes the signed request on a connector change and keeps the legacy computer's Env session standalone", async () => {
    const next = observePeerRouteWaits();
    const legacy = pairedRecord("legacy");
    const f = await pushHubFixture([computer, legacy], true);
    const ws = f.websocket(f.server.envWsUrl, {});
    const types: string[] = [];
    ws.on("message", raw => types.push(JSON.parse(raw.toString()).type));
    const registered = nextPushFrame(ws, "hub.registered");
    await once(ws, "open");
    ws.send(JSON.stringify({ type: "env.register", envId: legacy.id, name: legacy.name, rootDir: "",
      platform: "linux", arch: "x64", capabilities: ["fs", "bash"], info: deviceInfo, token: legacy.envToken }));
    expect(await registered).not.toHaveProperty("cluster");
    expect(f.hub.envManager.getEnvDescriptor(legacy.id)?.online).toBe(true);

    const woken = Promise.withResolvers<void>();
    const wake = vi.fn(() => woken.resolve());
    const watch = peerWatchFixture(f, wake);
    const first = await watch.read();
    const arrived = next("waiting");
    watch.observe(first);
    watch.observe(first);
    expect(await arrived).toEqual([computer.id]);
    expect(watch.fetch.mock.calls.filter(([url]) => url.searchParams.has("after"))).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
    const newEndpoint = { route: "lan" as const, origin: "https://192.168.30.12:7790" };
    f.publishEndpoints([newEndpoint]);
    await woken.promise;
    expect(wake).toHaveBeenCalledOnce();
    expect(await requestSignedRoutes(f, computer).read()).toMatchObject({ hubId: pushHubId, hubSpkiSHA256: f.connectorStatus.spkiSHA256,
      hubEndpoints: [expect.objectContaining(newEndpoint)] });
    await flushSocketFrames(ws);
    expect(types.filter(type => type === "hub.registered")).toHaveLength(1);
    expect(types).not.toContain("hub.cluster_topology");
  });

  it("ignores an identical signed snapshot and cancels a later wait when the peer disconnects", async () => {
    const next = observePeerRouteWaits();
    const f = await pushHubFixture([computer], true);
    const wake = vi.fn();
    const watch = peerWatchFixture(f, wake);
    const first = await watch.read();
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const waiting = next("waiting");
    watch.observe(first);
    await waiting;
    const unchanged = watch.fetch.mock.results.at(-1)!.value;
    f.publishEndpoints(f.connectorStatus.candidates);
    await unchanged;
    // Complete the resolved Response's stream reads and signature check before checking the observer.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(wake).not.toHaveBeenCalled();
    expect(watch.fetch).toHaveBeenCalledTimes(2);

    const rearmed = next("waiting");
    watch.observe(first);
    await rearmed;
    const disconnected = next("released");
    watch.cancel();
    expect(await disconnected).toEqual([computer.id]);
    expect(wake).not.toHaveBeenCalled();
  });

  it("releases replaced and disconnected requests and rechecks pairing before disclosing any route after revocation", async () => {
    const next = observePeerRouteWaits();
    const f = await pushHubFixture([computer]);
    const baseline = await requestSignedRoutes(f, computer).read();
    const after = digest(baseline);
    const waiting = next("waiting");
    const original = requestSignedRoutes(f, computer, after);
    await waiting;
    const replacement = next("waiting");
    const controller = new AbortController();
    const current = requestSignedRoutes(f, computer, after, controller.signal);
    await replacement;
    expect(await original.read()).toEqual(baseline);

    const disconnected = next("released");
    const aborted = expect(current.response).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await aborted;
    expect(await disconnected).toEqual([computer.id]);

    const lastWait = next("waiting");
    const last = requestSignedRoutes(f, computer, after);
    await lastWait;
    expect((await f.request("/api/devices/" + computer.id, "DELETE")).status).toBe(200);
    const rejected = await last.response;
    expect(rejected).toMatchObject({ status: 401, body: { code: "unauthorized" } });
    expect(rejected.routeMac).toBeUndefined();
    for (const field of ["hubEndpoints", "hubSpkiSHA256", "hubId"]) expect(rejected.body).not.toHaveProperty(field);
    expect((await requestSignedRoutes(f, computer).response).status).toBe(401);
  });

  it("expires an unchanged subscription and removes its close listener", async () => {
    const updates = clusterRoutes.createPeerRouteUpdates();
    const socket = new Socket();
    const res = new http.ServerResponse(new http.IncomingMessage(socket));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const wait = updates.wait(computer.id, res);
      expect(res.listenerCount("close")).toBe(1);
      await vi.advanceTimersByTimeAsync(45_000);
      await wait;
      expect(res.listenerCount("close")).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { updates.close(); socket.destroy(); vi.useRealTimers(); }
  });
});

async function openPushEventStream(url: string, headers: http.OutgoingHttpHeaders) {
  const request = http.get(url, { headers, agent: false });
  pushDisposers.push(() => { request.destroy(); });
  const [response] = await once(request, "response", { signal: AbortSignal.timeout(4_000) }) as [http.IncomingMessage];
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toMatch(/^text\/event-stream\b/u);
  const reader = createInterface({ input: response, signal: AbortSignal.timeout(10_000) });
  pushDisposers.push(() => reader.close());
  const lines = reader[Symbol.asyncIterator]();
  return async (type: string) => {
    let eventName: string | undefined;
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error("SSE closed before " + type);
      if (value.startsWith("event: ")) eventName = value.slice(7);
      if (eventName === type && value.startsWith("data: ")) {
        const message = JSON.parse(value.slice(6));
        expect(message.type).toBe(type);
        return message as Record<string, unknown>;
      }
    }
  };
}

it("publishes the same push policy change to connected mobile WebSocket and SSE clients", async () => {
  const f = await pushHubFixture([phoneRecord]);
  const nextSse = await openPushEventStream(f.server.url + "/api/client/events", f.mobileHeaders());
  const ws = f.websocket(f.server.clientWsUrl, f.mobileHeaders());
  const snapshot = nextPushFrame(ws, "hub.snapshot");
  const changes: unknown[] = [];
  ws.on("message", raw => { const frame = JSON.parse(raw.toString()); if (frame.type === "hub.push_config_updated") changes.push(frame); });
  await once(ws, "open");
  expect((await snapshot).capabilities).toContain("push-relay-v1");
  expect((await nextSse("hub.snapshot")).deliveryIdentity).toMatchObject({ principalId: phoneRecord.id });
  for (const enabled of [true, false]) {
    const [event, sseEvent, change] = await Promise.all([nextPushFrame(ws, "hub.push_config_updated"), nextSse("hub.push_config_updated"),
      f.request("/api/mobile/push/config", "PUT", { pushRelayEnabled: enabled })]);
    expect(change.status).toBe(200);
    expect(event).toEqual({ type: "hub.push_config_updated", updatedAt: expect.any(Number),
      directReady: false, pushRelayEnabled: enabled });
    expect(sseEvent).toEqual(event);
  }
  const invalid = await f.request("/api/mobile/push/config", "PUT", { pushRelayEnabled: "invalid" });
  expect(invalid.status).toBe(400);
  await flushSocketFrames(ws);
  expect(changes).toHaveLength(2);
  const [event, sseEvent, cleared] = await Promise.all([nextPushFrame(ws, "hub.push_config_updated"), nextSse("hub.push_config_updated"),
    f.request("/api/mobile/push/config", "DELETE")]);
  expect(cleared.status).toBe(200);
  expect(event).toEqual({ type: "hub.push_config_updated", updatedAt: expect.any(Number), directReady: false, pushRelayEnabled: false });
  expect(sseEvent).toEqual(event);
  await flushSocketFrames(ws);
  expect(changes).toHaveLength(3);
});

it("rejects protected notification destinations on create and edit without changing metadata or encrypted credentials", async () => {
  const f = await pushHubFixture();
  const idleConnector = path.join(f.dir, "mobile-connect");
  fs.mkdirSync(idleConnector, { recursive: true });
  fs.writeFileSync(path.join(idleConnector, "listener.json"), "stale listener state");
  const channels = "/api/push/channels";
  const read = (name: string) => {
    const file = path.join(f.dir, name);
    return fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  };
  const disk = () => [read("push-channels.json"), read("connection-vault.json")];
  const bad = { type: "webhook", name: "invalid", url: f.server.url + "/push-test-only" };
  const oldFiles = disk();
  expect(await f.request(channels, "POST", bad)).toMatchObject({ status: 400, body: { code: "outbound_blocked" } });
  expect(disk()).toEqual(oldFiles);
  const allowed = await f.request<{ channel: { id: string } }>(channels, "POST", { type: "webhook", name: "fixture",
    url: "http://192.168.30.24:9550/events", authHeader: "fixture-token" });
  expect(allowed.status).toBe(201);
  const afterCreate = disk();
  expect(afterCreate.every(file => file !== undefined)).toBe(true);
  const beforeList = await f.request(channels);
  expect(await f.request(channels + "/" + allowed.body.channel.id, "PATCH", bad)).toMatchObject({ status: 400, body: { code: "outbound_blocked" } });
  expect(disk()).toEqual(afterCreate);
  expect(await f.request(channels)).toEqual(beforeList);
});

it("checks the standby push capability against present state before the handover barrier", async () => {
  const f = await pushHubFixture();
  const cap = [BUILTIN_MEMORY_SYNC_CAPABILITY] as string[];
  const standby = pairedRecord("standby", { standby: true, syncToken: "standby-sync", urls: ["http://192.168.30.24:7788"] });
  vi.spyOn(DeviceInterconnectionManager.prototype, "getStandbyRecord").mockReturnValue(standby);
  vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockReturnValue({
    id: standby.id, online: true, name: standby.name, kind: "reverse-ws", rootDir: "", platform: "linux", arch: "x64",
    capabilities: cap, connectedAt: 1, lastSeenAt: 1,
  });
  vi.spyOn(DeviceInterconnectionManager.prototype, "buildClusterTopology").mockReturnValue({
    version: 1, hubId: pushHubId, epoch: 1, primaryNodeId: "primary", preferredPrimaryNodeId: "primary", updatedAt: 1,
    hubs: [{ nodeId: standby.id, name: standby.name, role: "standby", priority: 1, urls: standby.urls! }],
  });
  const busy = vi.spyOn(f.hub, "inspectActiveWorkForHandover").mockResolvedValue({
    busy: true, activeTurns: 1, activeTickets: 0, activeVoiceCalls: 0, activeSettingsTurns: 0, activeMediaJobs: 0,
  });
  const barrier = vi.spyOn(f.hub, "beginHandoverBarrier");
  const handover = () => f.request("/api/cluster/handover", "POST", { targetNodeId: standby.id });
  const allowed = { status: 409, body: { code: "handover_busy" } };
  const denied = { status: 409, body: { code: "standby_capability_required", error: "目标备用主机版本过旧，不支持新版推送与外部通知同步，请升级后重试。" } };
  fs.writeFileSync(path.join(f.dir, "apns-devices.json"), JSON.stringify({ version: 1, tokenGeneration: 0, devices: {} }));
  expect(await handover()).toMatchObject(allowed);
  for (const [file, body] of [
    ["push-relay.json", { version: 1, enabled: false }], ["push-channels.json", { version: 1, channels: [] }],
    ["push-privacy-state.json", { version: 1, privateTopicIds: [], privateTicketIds: [] }],
    ["apns-devices.json", { version: 2, tokenGeneration: 0, devices: {} }],
  ] as const) {
    const target = path.join(f.dir, file);
    fs.writeFileSync(target, JSON.stringify(body));
    busy.mockClear();
    expect(await handover(), file).toMatchObject(denied);
    expect(busy).not.toHaveBeenCalled();
    cap.push("push-v2");
    expect(await handover(), file).toMatchObject(allowed);
    cap.pop();
    fs.unlinkSync(target);
  }
  expect(barrier).not.toHaveBeenCalled();
});

async function registerEncryptedPhone(f: Awaited<ReturnType<typeof pushHubFixture>>) {
  const registered = await f.request("/api/mobile/push/register", "POST", {
    apnsToken: "ac".repeat(32), environment: "sandbox", bundleId: "io.kulo.app",
    e2ee: { alg: "A256GCM", kid: "test-key", keyVersion: 1, pushKeyB64Url: Buffer.alloc(32, 1).toString("base64url") },
  }, f.mobileHeaders());
  expect(registered).toMatchObject({ status: 200, body: { registered: true, e2eeStatus: "ready" } });
  return { vault: f.hub.connectionManager.localVault!, ref: "apns:device:" + phoneRecord.id };
}

it("unpairs immediately with the key vault locked, then collects the orphaned push key on reload", async () => {
  const f = await pushHubFixture([phoneRecord]);
  const { vault, ref } = await registerEncryptedPhone(f);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const ws = f.websocket(f.server.clientWsUrl, f.mobileHeaders());
  await nextPushFrame(ws, "hub.snapshot");
  const closed = once(ws, "close", { signal: AbortSignal.timeout(4_000) });
  const lock = vi.spyOn(vault, "get").mockRejectedValue(new ConnectionVaultError("connection_vault_locked"));
  expect(await f.request("/api/devices/" + phoneRecord.id, "DELETE")).toMatchObject({ status: 200, body: { ok: true } });
  expect((await closed)[0]).toBe(4001);
  expect(lock).toHaveBeenCalledWith(ref);
  expect(warn).toHaveBeenCalledWith("APNs device key cleanup deferred until vault unlock.");
  expect(JSON.parse(fs.readFileSync(path.join(f.dir, "apns-devices.json"), "utf8")).devices).not.toHaveProperty(phoneRecord.id);
  expect((await f.request("/api/mobile/push/status", "GET", undefined, f.mobileHeaders())).status).toBe(401);
  expect(await vault.storedRefs()).toContain(ref);
  lock.mockRestore();
  await f.server.reloadPushFromDisk();
  expect(await vault.refs()).not.toContain(ref);
});

it("finishes device revocation and closes the socket if push cleanup itself fails", async () => {
  const f = await pushHubFixture([phoneRecord]);
  const ws = f.websocket(f.server.clientWsUrl, f.mobileHeaders());
  await nextPushFrame(ws, "hub.snapshot");
  const closed = once(ws, "close", { signal: AbortSignal.timeout(4_000) });
  vi.spyOn(ApnsPushRuntime.prototype, "onDeviceRemoved").mockRejectedValueOnce(new Error("cleanup failed"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await f.request("/api/devices/" + phoneRecord.id, "DELETE")).toMatchObject({ status: 200, body: { ok: true } });
  expect((await closed)[0]).toBe(4001);
  expect((await f.request("/api/mobile/push/status", "GET", undefined, f.mobileHeaders())).status).toBe(401);
  expect(warn).toHaveBeenCalledWith("Push cleanup deferred after device removal.");
});

it("preserves the paired foreground socket and badge updates after an owner unregisters push", async () => {
  const f = await pushHubFixture([phoneRecord]);
  const { vault, ref } = await registerEncryptedPhone(f);
  const opened = vi.spyOn(ApnsPushRuntime.prototype, "onSocketOpen");
  const ws = f.websocket(f.server.clientWsUrl + "?presence=foreground", f.mobileHeaders());
  await nextPushFrame(ws, "hub.snapshot");
  const id = phoneRecord.id;
  const runtime = opened.mock.contexts[0];
  if (!(runtime instanceof ApnsPushRuntime)) throw new Error("The paired socket did not reach the push runtime.");
  // Measure this socket independently of recent HTTP activity and companion presence.
  vi.spyOn(MobilePresenceRegistry.prototype, "isOnline").mockReturnValue(false);
  vi.spyOn(MobilePresenceRegistry.prototype, "isActivelyForeground").mockReturnValue(false);
  expect(await vault.storedRefs()).toContain(ref);
  expect(await f.request("/api/mobile/push/devices/" + id, "DELETE")).toMatchObject({
    status: 200, body: { registeredDevices: [] },
  });
  expect(runtime.store.getDevice(id)).toBeUndefined();
  expect(await vault.refs()).not.toContain(ref);
  expect(runtime.isDeviceOnline(id)).toBe(true);
  expect(runtime.isDeviceActivelyForeground(id)).toBe(true);

  await registerEncryptedPhone(f);
  runtime.store.updateDeviceState(id, { pendingBadgeCount: 4 });
  const ack = nextPushFrame(ws, "hub.ack");
  ws.send(JSON.stringify({ type: "client.presence", state: "foreground", seq: 1, requestId: "clear-badge" }));
  expect(await ack).toMatchObject({ action: "client.presence", requestId: "clear-badge" });
  expect(runtime.store.getDeviceState(id).pendingBadgeCount).toBe(0);
  const closed = once(ws, "close");
  ws.close();
  await closed;
  await vi.waitFor(() => {
    expect(runtime.isDeviceOnline(id)).toBe(false);
    expect(runtime.isDeviceActivelyForeground(id)).toBe(false);
  });
});

it("delivers to a configured webhook with corrupt connector listener state and still blocks the live Hub port", async () => {
  const f = await pushHubFixture([phoneRecord]);
  const deliveries: string[] = [];
  const port = await f.listen(http.createServer((req, res) => {
    req.resume();
    req.once("end", () => { deliveries.push(req.url!); res.writeHead(204).end(); });
  }));
  const channels = "/api/push/channels";
  const channel = await f.request<{ channel: { id: string } }>(channels, "POST", {
    type: "webhook", name: "Receiver", url: "http://127.0.0.1:" + port + "/events",
  });
  expect(channel.status).toBe(201);
  const connector = path.join(f.dir, "mobile-connect");
  fs.mkdirSync(connector, { recursive: true });
  fs.writeFileSync(path.join(connector, "listener.json"), "{");
  expect(await f.request(channels + "/" + channel.body.channel.id + "/test", "POST")).toMatchObject({ status: 200, body: { ok: true } });
  expect(deliveries).toEqual(["/events"]);
  expect(await f.request(channels, "POST", { type: "webhook", name: "Hub", url: f.server.url })).toMatchObject({
    status: 400, body: { code: "outbound_blocked" },
  });
});
