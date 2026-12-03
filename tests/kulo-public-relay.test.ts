import { randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { LookupOptions } from "node:dns";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import * as env from "@kulo/env";
import { startKuloHubServer } from "@kulo/hub";
import {
  KULO_RELAY_SUBPROTOCOL, PUBLIC_RELAY_CAPABILITY,
  type DeviceInterconnectionView, type DeviceInvitation, type DevicePeerConfig, type EnvRelayStatusReport,
  type HubRelayConfigDirective, type HubToEnvControlMessage, type InterconnectedDevice, type MobileConnectionCandidate, type MobileInvitation,
  type MobileInvitationData, type MobilePairingProfile, type MobilePublicProfile,
} from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { probePublicEndpoint } from "../packages/env/src/agent-transport.js";
import { createPinnedWebSocket, pinnedFetch, verifyPeerSpkiSha256 } from "../packages/env/src/pinned-tls.js";
import { PublicIngressManager } from "../packages/env/src/public-ingress.js";
import { RelayServer } from "../packages/env/src/relay-server.js";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

const primaryHost = "primary.kulo.test";
const relayHost = "relay.kulo.test";
const relayAddress = "203.0.113.24";
const loopback: net.LookupFunction = (_host, options, done) => {
  if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
  else done(null, "127.0.0.1", 4);
};

// Model a relay with a public A record and a home router without hairpin NAT.
// Only these test names are mapped. The real probe, TLS handshake, HTTP Host and proof remain on the wire.
vi.mock("node:dns/promises", async original => {
  const dns = await original<typeof import("node:dns/promises")>();
  const lookup = (host: string, options: LookupOptions = {}) => {
    if (host === primaryHost) return Promise.reject(Object.assign(new Error("No hairpin route"), { code: "ENOTFOUND" }));
    if (host !== relayHost) return dns.lookup(host, options);
    const record = { address: relayAddress, family: 4 };
    return Promise.resolve(options.all ? [record] : record);
  };
  return { ...dns, lookup, default: { ...dns, lookup } };
});
vi.mock("../packages/env/src/pinned-tls.js", async original => {
  const transport = await original<typeof import("../packages/env/src/pinned-tls.js")>();
  const mapped: typeof transport.pinnedFetch = (url, init, options) => {
    const isRelayProbe = new URL(url).hostname === relayHost && new Headers(init?.headers).has("x-kulo-probe-nonce");
    return transport.pinnedFetch(url, init, isRelayProbe ? { ...options, lookup: loopback } : options);
  };
  return { ...transport, pinnedFetch: mapped };
});

const binary = fileURLToPath(new URL(`../packages/hub/native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const localInfo = { hostname: "relay-test-primary", platform: "linux", arch: "arm64", release: "test", cpu: "test", memoryBytes: 1024, ips: ["192.168.42.10"] };
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (failures.length) throw new AggregateError(failures, "Public relay fixture cleanup failed");
});

function tempDir() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-public-relay-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function decode(qrValue: string): MobileInvitationData {
  const uri = new URL(qrValue);
  expect(uri.protocol).toBe("kulo:");
  return JSON.parse(Buffer.from(uri.searchParams.get("data")!, "base64url").toString("utf8"));
}

it.each(["public", "relay"] as const)("keeps the sole %s route in a 2100-byte invitation with 256 Chinese characters and 253-character hostnames", external => {
  const domain = (prefix: string) => [prefix.padEnd(63, "a"), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
  const candidates: MobileConnectionCandidate[] = Array.from({ length: 40 }, (_, i) => ({
    route: "lan", origin: `https://${domain("lan" + i)}:7789`,
  }));
  const outside: MobileConnectionCandidate = { route: external, origin: `https://${domain("z")}:7790`,
    ...(external === "relay" && { relayNodeId: "relay-node", relayNodeName: "中".repeat(100) }) };
  candidates.push(outside);
  expect(candidates.every(c => new URL(c.origin).hostname.length === 253)).toBe(true);
  const directory = tempDir();
  const open = () => {
    const nodes = new env.EnvManager({ enableLocal: false });
    cleanup.push(() => nodes.close());
    return new DeviceInterconnectionManager(directory, nodes);
  };
  const manager = open();
  manager.setEnabled(true);
  const pin = randomBytes(32).toString("hex");
  const invitation = manager.createMobileInvitation({ version: 2, hubName: "家".repeat(256), spkiSHA256: pin, candidates }, "hub-snapshot");
  expect(Buffer.byteLength(invitation.qrValue, "utf8")).toBeLessThanOrEqual(2100);
  const decoded = decode(invitation.qrValue);
  expect(Buffer.byteLength(decoded.hubName, "utf8")).toBeLessThanOrEqual(64);
  expect(decoded.hubName).toMatch(/^家+$/u);
  expect(decoded).toMatchObject({ version: 2, hubId: manager.hubId, invitationId: invitation.id, deviceId: invitation.deviceId, spkiSHA256: pin });
  expect(decoded.candidates).toContainEqual(expect.objectContaining({ route: external, origin: outside.origin }));
  expect(decoded.candidates.length).toBeLessThan(candidates.length);
  const paired = open().pairMobile({ invitationId: decoded.invitationId, invitationToken: decoded.invitationToken,
    installationId: randomUUID(), attemptId: randomUUID(), deviceName: "Phone", info: { ...localInfo, platform: "android" } });
  expect(paired.candidates).toEqual(candidates);
});

it("requires a fresh listening report after an offline relay reconnects", async () => {
  const relay: InterconnectedDevice = {
    id: "relay", name: "Relay", kind: "reverse-ws", rootDir: "/work", status: "online", publicRelayCapable: true,
    publicAccess: { enabled: true, allowRelay: true, customHost: relayHost, port: 7790 },
  };
  const transport: MobileConnectorStatus = { hubId: "hub", spkiSHA256: "a".repeat(64), candidates: [],
    tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false } };
  const sendRelayConfig = vi.fn<(id: string, directive: HubRelayConfigDirective) => boolean>().mockReturnValue(true);
  const service = new PublicEndpointsService({
    devices: { enabled: true, hubId: "hub", localNodeId: "local", primaryNodeId: "local", preferredPrimaryNodeId: "local",
      clusterEpoch: 1, recordLocalMobileSpkiSHA256: vi.fn(), publishMobileEndpointRevision: () => 1, isActivePairedPrincipal: () => true },
    env: { listEnvs: () => [], sendRelayConfig, requestPublicProbe: vi.fn() },
    connector: { status: async () => transport, activeListenPort: undefined }, ingress: new PublicIngressManager(),
    getDeviceView: () => ({ enabled: true, role: "hub", hubId: "hub", hubName: "Hub", currentDeviceId: "local", hubUrls: [], devices: [relay] }),
  });
  cleanup.push(() => service.close());
  vi.spyOn(env, "probePublicEndpoint").mockImplementation(async ({ requestId, configRevision, origin, probeNonce }) => ({
    requestId, configRevision, origin, ok: true, proofHmac: service.computeProbeProof(probeNonce, origin),
  }));
  const status = () => service.getNodeStatus(relay.id);
  const advertised = () => service.buildMobileMetadata(transport).candidates.some(c => c.relayNodeId === relay.id);
  const reportListening = () => {
    const { configRevision, listenPort } = sendRelayConfig.mock.lastCall![1];
    service.onRelayStatus(relay.id, { configRevision, listenPort, state: "listening", activeConnections: 0 });
  };

  await service.syncRelayNode(relay.id);
  reportListening();
  await vi.waitFor(() => expect(status().state).toBe("ready"));
  expect(advertised()).toBe(true);
  relay.status = "offline";
  expect(status()).toMatchObject({ state: "unreachable", errorCode: "peer_offline", error: "节点当前离线。" });
  relay.status = "online";
  expect(advertised()).toBe(false);
  await service.onPeerRegistered(relay.id);
  expect(sendRelayConfig).toHaveBeenCalledTimes(2);
  expect(status().state).toBe("starting");
  expect(advertised()).toBe(false);
  reportListening();
  await vi.waitFor(() => expect(status().state).toBe("ready"));
  expect(advertised()).toBe(true);
});

async function availablePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function requestInit(method = "GET", body?: unknown, token?: string, extra?: Record<string, string>): RequestInit {
  return { method, signal: AbortSignal.timeout(8_000), headers: { "x-kulo-mobile-protocol": "2", ...extra,
    ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }) };
}

async function readJson<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return await response.json() as T;
}

async function startHub() {
  fs.accessSync(binary, fs.constants.X_OK);
  const stateDir = tempDir();
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "openai", models: [{ id: "relay-test" }] }).provider);
  const hub = await openTestHub({ models, providerId: "openai", config: {
    stateDir, authToken: HUB_TEST_ADMIN_TOKEN, envTokens: {}, enableLocalEnv: false, workerEnvIds: [],
    model: { defaultProvider: "openai", defaultModel: "relay-test", thinkingLevel: "off" },
  } });
  cleanup.push(() => hub.close());
  const ingress = new PublicIngressManager();
  cleanup.push(() => ingress.stop());
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, publicIngress: ingress,
    enableMcpAppSandboxProxy: false, mobileConnector: {
      binaryPath: binary, listen: "127.0.0.1:0", systemTailscaleOrigins: [], enableTailscale: false,
    } });
  cleanup.push(() => server.close());
  const admin = (pathname: string, method = "GET", body?: unknown) =>
    fetch(new URL(pathname, server.url), requestInit(method, body, HUB_TEST_ADMIN_TOKEN));
  const view = () => admin("/api/devices").then(response => readJson<DeviceInterconnectionView>(response));
  const initial = await readJson<DeviceInterconnectionView>(await admin("/api/devices", "PATCH", { enabled: true }));
  const invitation = async () => decode((await readJson<MobileInvitation>(await admin("/api/mobile/invitations", "POST", {}), 201)).qrValue);
  const seed = await invitation();
  expect(seed.version).toBe(2);
  const connectorPort = Number(new URL(seed.candidates.find(c => c.route === "lan")!.origin).port);
  const publicRequest = (origin: string, pathname: string, method?: string, body?: unknown, token?: string, headers?: Record<string, string>) =>
    pinnedFetch(new URL(pathname, origin), requestInit(method, body, token, headers), {
      expectedSpkiSHA256: seed.spkiSHA256, lookup: loopback, timeoutMs: 8_000,
    });
  return { hub, server, ingress, admin, view, seed, stateDir, invitation, connectorPort, publicRequest, primaryId: initial.currentDeviceId };
}
type Hub = Awaited<ReturnType<typeof startHub>>;
type Backhaul = "direct-tcp" | "ws-relay";
const access = (id: string) => `/api/devices/${id}/public-access`;

async function closeWebSocket(ws: WebSocket) {
  if (ws.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
  ws.terminate();
  await closed;
}

async function deniedRelayUpgrade(f: Hub, deviceId: string, token: string, status: 401 | 403) {
  const ws = new WebSocket(new URL("/ws/relay", f.server.envWsUrl), KULO_RELAY_SUBPROTOCOL, {
    headers: { authorization: `Bearer ${token}`, "x-kulo-device-id": deviceId }, handshakeTimeout: 5_000,
  });
  cleanup.push(() => closeWebSocket(ws));
  await expect(once(ws, "open")).rejects.toThrow(`Unexpected server response: ${status}`);
}

async function startRelay(f: Hub, mode: Backhaul) {
  const invitation = await readJson<DeviceInvitation>(await f.admin("/api/devices/invitations", "POST",
    { name: "Test relay", hubUrl: "http://192.168.42.10:7788" }), 201);
  const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(invitation.command)?.[1];
  if (!inviteToken) throw new Error("Missing relay pairing token");
  const info = { ...localInfo, hostname: "relay", ips: ["192.168.42.20"] };
  const peer = await readJson<DevicePeerConfig>(await fetch(new URL("/api/devices/pair", f.server.url),
    requestInit("POST", { inviteToken, info, rootDir: f.stateDir })));
  const ws = new WebSocket(f.server.envWsUrl);
  cleanup.push(() => closeWebSocket(ws));
  const ingress = new PublicIngressManager();
  cleanup.push(() => ingress.stop());
  const reports: EnvRelayStatusReport[] = [];
  let lastConfig: HubRelayConfigDirective | undefined;
  const relay = new RelayServer({ publicIngress: ingress, getWsRelayTarget: () => ({
    url: f.server.envWsUrl, envToken: peer.envToken, deviceId: peer.deviceId,
  }), onStatusChange(report) {
    reports.push(report);
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "env.relay_status", ...report }));
  } });
  cleanup.push(() => relay.close());
  let registered = false;
  let controlError: unknown;
  const apply = async (directive: HubRelayConfigDirective) => {
    lastConfig = directive;
    // Map the advertised LAN target to this computer. Mode B has no reachable direct targets.
    const directTargets = mode === "ws-relay" ? [] : directive.directTargets
      .filter(target => target.transport === "lan" && target.port === f.connectorPort)
      .map(target => ({ ...target, host: "127.0.0.1" }));
    await relay.applyConfig({ ...directive, directTargets });
  };
  ws.on("message", async payload => {
    const message = JSON.parse(payload.toString()) as HubToEnvControlMessage;
    try {
      if (message.type === "hub.registered") {
        registered = true;
        if (message.relayConfig) await apply(message.relayConfig);
      } else if (message.type === "hub.relay_config") await apply(message);
      else if (message.type === "hub.public_probe") {
        const result = await probePublicEndpoint(message);
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "env.public_probe_result", ...result }));
      }
    } catch (error) { controlError = error; }
  });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "env.register", envId: peer.deviceId, name: peer.name, rootDir: peer.rootDir,
    token: peer.envToken, platform: info.platform, arch: info.arch, capabilities: [PUBLIC_RELAY_CAPABILITY], info, publicIps: [] }));
  await vi.waitFor(() => expect(registered).toBe(true), { timeout: 5_000 });
  const port = await availablePort();
  const route = access(peer.deviceId);
  const disabled = { enabled: false, allowRelay: false, port, customHost: relayHost };
  expect((await f.admin(route, "PUT", disabled)).status).toBe(200);
  await deniedRelayUpgrade(f, peer.deviceId, peer.envToken, 403);
  expect(ingress.isListening()).toBe(false);
  const unused = net.connect(port, "127.0.0.1");
  await expect(once(unused, "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  expect((await f.admin(route, "PUT", { ...disabled, enabled: true, allowRelay: true })).status).toBe(200);
  await vi.waitFor(() => {
    if (controlError) throw controlError;
    expect(reports.at(-1)).toMatchObject({ state: "listening", backhaulMode: mode, listenPort: port });
  }, { timeout: 8_000 });
  expect(lastConfig).toMatchObject({ enabled: true, hubId: f.seed.hubId, expectedSpkiSHA256: f.seed.spkiSHA256, wsRelayPath: "/ws/relay" });
  return { ingress, relay, peer, port, origin: `https://${relayHost}:${port}`, reports };
}

async function pair(f: Hub, origin: string) {
  const invite = await f.invitation();
  return readJson<MobilePairingProfile>(await f.publicRequest(origin, "/api/mobile/pair", "POST", {
    invitationId: invite.invitationId, invitationToken: invite.invitationToken, installationId: randomUUID(),
    attemptId: randomUUID(), deviceName: "Test phone", info: { ...localInfo, platform: "android", hostname: "phone", ips: [] },
  }));
}

async function clientPing(origin: string, profile: MobilePairingProfile) {
  const url = new URL("/ws/client", origin);
  url.protocol = "wss:";
  const ws = createPinnedWebSocket(url, { expectedSpkiSHA256: profile.spkiSHA256, lookup: loopback,
    handshakeTimeout: 5_000, headers: { Authorization: `Bearer ${profile.clientToken}` } });
  cleanup.push(() => closeWebSocket(ws));
  const requestId = randomUUID();
  let snapshot: unknown, ack: string | undefined;
  ws.on("message", payload => {
    const message = JSON.parse(payload.toString());
    if (message.type === "hub.snapshot") snapshot = message.deliveryIdentity;
    if (message.type === "hub.ack" && message.requestId === requestId) ack = message.action;
  });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "client.ping", requestId }));
  await vi.waitFor(() => {
    expect(ack).toBe("client.ping");
    expect(snapshot).toMatchObject({ hubId: profile.hubId, principalId: profile.deviceId });
  }, { timeout: 8_000 });
  await closeWebSocket(ws);
}

function observeConnections() {
  const destinations: number[] = [];
  const clients = channel("net.client.socket");
  const observe = (data: unknown) => {
    const { socket } = data as { socket: net.Socket };
    socket.once("connect", () => { if (socket.remotePort) destinations.push(socket.remotePort); });
  };
  clients.subscribe(observe);
  cleanup.push(() => { clients.unsubscribe(observe); });
  return destinations;
}

async function rejectPlaintext(port: number, protectedPorts: number[]) {
  const destinations = observeConnections();
  const socket = net.connect(port, "127.0.0.1");
  const received: Buffer[] = [];
  socket.on("data", chunk => received.push(chunk));
  let failure: Error | undefined;
  socket.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") failure = error; });
  socket.setTimeout(4_000, () => socket.destroy(new Error("Plaintext connection remained open")));
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  socket.end("GET /api/mobile/info HTTP/1.1\r\nHost: relay.kulo.test\r\n\r\n");
  await closed;
  if (failure) throw failure;
  expect(received).toHaveLength(0);
  expect(destinations).toContain(port);
  expect(destinations.filter(destination => protectedPorts.includes(destination))).toEqual([]);
}

async function rawTls(origin: string, pin: string, connection?: net.Socket) {
  const { hostname, port } = new URL(origin);
  const options = { host: "127.0.0.1", port: Number(port), servername: hostname, rejectUnauthorized: false,
    socket: connection, ALPNProtocols: ["http/1.1"], allowHalfOpen: true };
  const socket = tls.connect(options);
  cleanup.push(() => { socket.destroy(); });
  socket.setTimeout(8_000, () => socket.destroy(new Error("Raw TLS request timed out")));
  await once(socket, "secureConnect");
  const error = verifyPeerSpkiSha256(socket.getPeerCertificate(true), pin);
  if (error) { socket.destroy(); throw error; }
  return socket;
}

async function rawGet(socket: tls.TLSSocket, origin: string, pathname: string, token?: string, afterWrite?: () => Promise<void>) {
  const host = new URL(origin).host;
  const request = `GET ${pathname} HTTP/1.0\r\nHost: ${host}\r\nConnection: close\r\n` +
    (token ? `Authorization: Bearer ${token}\r\n` : "") + "X-Kulo-Mobile-Protocol: 2\r\n\r\n";
  const reply: Buffer[] = [];
  const read = async () => { for await (const chunk of socket) reply.push(Buffer.from(chunk)); };
  socket.write(request);
  await Promise.all([read(), afterWrite?.()]);
  if (!socket.destroyed && !socket.writableEnded) socket.end();
  const bytes = Buffer.concat(reply);
  const separator = bytes.indexOf("\r\n\r\n");
  expect(separator).toBeGreaterThan(0);
  const statusLine = bytes.subarray(0, bytes.indexOf("\r\n")).toString();
  return { status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1]), body: bytes.subarray(separator + 4) };
}

async function halfClosedMedia(f: Hub, origin: string, profile: MobilePairingProfile) {
  let holdCiphertext = false, connectorFinished = false, hubReceivedFin = false;
  const ciphertext: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  // Between the Hub's mux and Go, delay the real encrypted response until the request-side
  // FIN traverses both sides of the mux. TLS negotiation passes through immediately.
  const delay = net.createServer({ allowHalfOpen: true }, fromHub => {
    const go = net.connect({ host: "127.0.0.1", port: f.connectorPort, allowHalfOpen: true });
    for (const socket of [fromHub, go]) {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    }
    fromHub.on("error", () => go.destroy());
    go.on("error", () => { if (!connectorFinished) fromHub.destroy(); });
    fromHub.pipe(go);
    go.on("data", (chunk: Buffer) => {
      if (holdCiphertext) ciphertext.push(chunk);
      else fromHub.write(chunk);
    });
    go.once("end", () => {
      connectorFinished = true;
      fromHub.unpipe(go);
      fromHub.resume();
      go.end();
    });
    fromHub.once("end", () => {
      hubReceivedFin = true;
      fromHub.end(Buffer.concat(ciphertext));
    });
  });
  delay.listen(0, "127.0.0.1");
  await once(delay, "listening");
  cleanup.push(() => {
    for (const s of sockets) s.destroy();
    return new Promise<void>((resolve, reject) => delay.close(error => error ? reject(error) : resolve()));
  });
  const port = (delay.address() as net.AddressInfo).port;
  const target = vi.spyOn(MobileConnector.prototype, "activeListenPort", "get").mockReturnValue(port);
  let socket: tls.TLSSocket;
  try { socket = await rawTls(origin, profile.spkiSHA256); }
  finally { target.mockRestore(); }
  holdCiphertext = true;
  const response = await rawGet(socket, origin, "/api/mobile/probe/media", profile.clientToken, async () => {
    await vi.waitFor(() => expect(connectorFinished).toBe(true), { timeout: 4_000 });
    expect(ciphertext.reduce((n, bytes) => n + bytes.length, 0)).toBeGreaterThan(64 * 1024);
    expect(hubReceivedFin).toBe(false);
    socket.end();
  });
  expect(hubReceivedFin).toBe(true);
  return response;
}

// Native Darwin CI must fail when its bundled binary is missing. Other platforms can run with their matching build.
describe.skipIf(!(process.platform === "darwin" && process.arch === "arm64") && !fs.existsSync(binary))("public ingress through a real mobile TLS connector", () => {
  beforeEach(() => {
    vi.stubEnv("KULO_HINDSIGHT_ENABLED", "false");
    vi.spyOn(env, "collectDeviceSystemInfo").mockReturnValue(localInfo);
    vi.spyOn(env, "collectDevicePublicIps").mockReturnValue([]);
    const original = MobileConnector.prototype.status;
    vi.spyOn(MobileConnector.prototype, "status").mockImplementation(async function(this: MobileConnector) {
      const status = await original.call(this);
      const port = this.localListenPort;
      if (!port) throw new Error("Native connector did not report its listening port");
      return { ...status, candidates: [{ route: "lan", origin: `https://192.168.42.10:${port}` },
        { route: "tailscale", origin: `https://100.64.42.10:${port}` }] };
    });
  });

  it("pairs and exchanges client frames over direct-tcp, retains all routes and attributes authenticated traffic to its public ingress", async () => {
    const f = await startHub();
    expect(f.ingress.isListening()).toBe(false);
    const route = access(f.primaryId);
    expect((await f.admin(route, "PUT", { enabled: true, port: f.server.port })).status).toBe(400);
    const primaryPort = await availablePort();
    const config = { enabled: true, port: primaryPort, customHost: `  ${primaryHost}  ` };
    expect((await f.admin(route, "PUT", config)).status).toBe(200);
    const localState = () => f.view().then(view => view.devices.find(d => d.id === f.primaryId)!);
    expect((await localState()).publicAccess?.customHost).toBe(primaryHost);
    const saved = JSON.parse(fs.readFileSync(path.join(f.stateDir, "devices.json"), "utf8"));
    expect(saved.localPublicAccess.customHost).toBe(primaryHost);
    const primaryOrigin = `https://${primaryHost}:${primaryPort}`;
    expect(await readJson(await f.admin(route + "/verify", "POST", {}))).toMatchObject({ state: "unverified_local" });
    const relay = await startRelay(f, "direct-tcp");
    await vi.waitFor(async () => {
      expect((await f.view()).devices.find(d => d.id === relay.peer.deviceId)?.publicAccessStatus?.state).toBe("ready");
    }, { timeout: 10_000 });
    await rejectPlaintext(relay.port, [f.server.port, f.connectorPort]);
    const proofHeaders = { "x-kulo-probe-nonce": randomUUID(), "x-kulo-hub-id": f.seed.hubId };
    const probe = () => f.publicRequest(relay.origin, "/api/mobile/info", "GET", undefined, undefined, proofHeaders);
    const proved = await probe();
    expect(proved.status).toBe(200);
    expect(proved.headers.get("x-kulo-probe-proof")).toMatch(/^[a-f0-9]{64}$/);
    expect((await probe()).headers.get("x-kulo-probe-proof")).toBe(proved.headers.get("x-kulo-probe-proof"));
    const primaryProof = await f.publicRequest(primaryOrigin, "/api/mobile/info", "GET", undefined, undefined, proofHeaders);
    expect(primaryProof.headers.get("x-kulo-probe-proof")).toMatch(/^[a-f0-9]{64}$/);
    expect(primaryProof.headers.get("x-kulo-probe-proof")).not.toBe(proved.headers.get("x-kulo-probe-proof"));
    expect((await f.publicRequest(relay.origin, "/api/mobile/info", "GET", undefined, undefined,
      { ...proofHeaders, "x-kulo-hub-id": "different-hub" })).status).toBe(404);
    const profile = await pair(f, relay.origin);
    const expected = ["lan", "public", "relay", "tailscale"];
    const expectedPriorities: Record<string, number> = { lan: 0, public: 1, relay: 3, tailscale: 4 };
    expect([...new Set(profile.candidates.map(c => c.route))]).toEqual(expected);
    expect(profile.candidates.map(c => c.priority)).toEqual(profile.candidates.map(c => expectedPriorities[c.route]));
    expect(profile.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ route: "public", origin: primaryOrigin }),
      expect.objectContaining({ route: "relay", origin: relay.origin, relayNodeId: relay.peer.deviceId }),
    ]));
    const connection = await readJson<MobilePublicProfile>(await f.publicRequest(relay.origin, "/api/mobile/connection", "GET", undefined, profile.clientToken));
    expect(connection.candidates).toEqual(profile.candidates);
    expect(connection.deviceId).toBe(profile.deviceId);
    expect(connection).not.toHaveProperty("clientToken");
    await clientPing(relay.origin, profile);
    const fromPhone = await readJson<DeviceInterconnectionView>(await f.publicRequest(relay.origin, "/api/devices", "GET", undefined, profile.clientToken));
    expect(fromPhone.canManagePublicAccess).toBe(false);
    expect(fromPhone).not.toHaveProperty("discoverableRelays");
    expect(await readJson(await f.publicRequest(relay.origin, route, "PUT", config, profile.clientToken), 403))
      .toMatchObject({ code: "public_access_control_required" });
    expect((await f.publicRequest(primaryOrigin, "/api/mobile/connection", "GET", undefined, HUB_TEST_ADMIN_TOKEN)).status).toBe(401);
    expect((await f.publicRequest(primaryOrigin, "/api/mobile/info")).status).toBe(200);
    expect((await localState()).publicAccessStatus?.state).toBe("unverified_local");
    expect((await f.publicRequest(primaryOrigin, "/api/mobile/connection", "GET", undefined, profile.clientToken)).status).toBe(200);
    expect((await localState()).publicAccessStatus?.state).toBe("ready");

    const issued = await readJson<MobileInvitation>(await f.admin("/api/mobile/invitations", "POST", { targetPlatform: "watchos" }), 201);
    expect(issued.invitation?.candidates.map(candidate => candidate.route)).toEqual(expected);
    const watchInvite = issued.invitation!;
    const watch = await readJson<MobilePairingProfile>(await f.publicRequest(primaryOrigin, "/api/mobile/pair", "POST", {
      invitationId: watchInvite.invitationId, invitationToken: watchInvite.invitationToken,
      installationId: randomUUID(), attemptId: randomUUID(), deviceName: "Watch",
      info: { ...localInfo, platform: "watchos", hostname: "watch", ips: [] },
    }));
    const watchRow = () => f.view().then(view => view.devices.find(device => device.id === watch.deviceId));
    const requestId = randomUUID();
    const sync = await readJson(await f.publicRequest(relay.origin, "/api/client/commands", "POST",
      { type: "state.sync", requestId }, watch.clientToken));
    expect(sync).toMatchObject({ ok: true, ack: { type: "hub.ack", action: "state.sync", requestId },
      snapshot: { deliveryIdentity: { hubId: watch.hubId, principalId: watch.deviceId } } });
    expect(await watchRow()).toMatchObject({ deviceKind: "watchos", status: "online", connectionMode: "direct-relay" });
    const tickets = await readJson(await f.publicRequest(primaryOrigin, "/api/tickets", "GET", undefined, watch.clientToken));
    expect(tickets).toMatchObject({ tickets: expect.any(Array), slots: expect.any(Object), ticketRevision: expect.any(Number) });
    expect(await watchRow()).toMatchObject({ connectionMode: "direct-public" });
  });

  it("carries four independent TLS streams, a real client WebSocket and the entire half-closed response over /ws/relay without direct targets", async () => {
    const f = await startHub();
    const relay = await startRelay(f, "ws-relay");
    const profile = await pair(f, relay.origin);
    await deniedRelayUpgrade(f, relay.peer.deviceId, profile.clientToken, 401);
    expect(await readJson<MobilePublicProfile>(await f.publicRequest(relay.origin, "/api/mobile/connection", "GET", undefined, profile.clientToken)))
      .toMatchObject({ hubId: f.seed.hubId, deviceId: profile.deviceId });
    await clientPing(relay.origin, profile);
    const sockets = await Promise.all(Array.from({ length: 4 }, () => rawTls(relay.origin, profile.spkiSHA256)));
    expect(relay.reports.some(report => report.backhaulMode === "ws-relay" && report.activeConnections >= 4)).toBe(true);
    const [info, connection, media, hidden] = await Promise.all([
      rawGet(sockets[0]!, relay.origin, "/api/mobile/info"),
      rawGet(sockets[1]!, relay.origin, "/api/mobile/connection", profile.clientToken),
      rawGet(sockets[2]!, relay.origin, "/api/mobile/probe/media", profile.clientToken),
      rawGet(sockets[3]!, relay.origin, "/api/health"),
    ]);
    expect([info.status, connection.status, media.status, hidden.status]).toEqual([200, 200, 200, 404]);
    expect(JSON.parse(info.body.toString()).hubId).toBe(profile.hubId);
    expect(JSON.parse(connection.body.toString()).deviceId).toBe(profile.deviceId);
    expect(media.body.equals(Buffer.from("Kulo mobile transport media probe.\n".repeat(2048)))).toBe(true);
    expect(hidden.body.toString().trim()).toBe("Not Found");
    const tail = await halfClosedMedia(f, relay.origin, profile);
    expect(tail.status).toBe(200);
    expect(tail.body.equals(media.body)).toBe(true);
    await vi.waitFor(() => expect(relay.reports.at(-1)?.activeConnections).toBe(0));
    await rejectPlaintext(relay.port, [f.server.port, f.connectorPort]);
  });

  it("promotes the live relay listener to a different pinned TLS target without rebinding or a retry", async () => {
    const oldHub = await startHub();
    const newHub = await startHub();
    expect(newHub.seed.hubId).not.toBe(oldHub.seed.hubId);
    expect(newHub.seed.spkiSHA256).not.toBe(oldHub.seed.spkiSHA256);
    const bindings = vi.spyOn(net.Server.prototype, "listen");
    const relay = await startRelay(oldHub, "direct-tcp");
    const listener = bindings.mock.instances.find(server => (server.address() as net.AddressInfo | null)?.port === relay.port);
    if (!listener) throw new Error("Could not identify the public listener");
    const original = await readJson<{ hubId: string }>(await oldHub.publicRequest(relay.origin, "/api/mobile/info"));
    expect(original.hubId).toBe(oldHub.seed.hubId);
    const close = vi.spyOn(listener, "close");
    const bindsBefore = bindings.mock.calls.length;
    const alreadyConnected = net.connect(relay.port, "127.0.0.1");
    cleanup.push(() => { alreadyConnected.destroy(); });
    await once(alreadyConnected, "connect");
    await relay.ingress.setLocalHubTarget({ listenPort: relay.port, port: newHub.connectorPort, expectedSpkiSHA256: newHub.seed.spkiSHA256 });
    expect(relay.ingress.mode).toBe("local-hub");
    expect(listener.listening).toBe(true);
    expect(close).not.toHaveBeenCalled();
    expect(bindings.mock.calls).toHaveLength(bindsBefore);
    const held = await rawTls(relay.origin, newHub.seed.spkiSHA256, alreadyConnected);
    const answer = await rawGet(held, relay.origin, "/api/mobile/info");
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body.toString()).hubId).toBe(newHub.seed.hubId);
    await relay.relay.close();
    expect(await readJson(await newHub.publicRequest(relay.origin, "/api/mobile/info"))).toMatchObject({ hubId: newHub.seed.hubId });
    expect(close).not.toHaveBeenCalled();
    expect(relay.reports.some(report => report.errorCode === "public_port_in_use")).toBe(false);
  });
});
