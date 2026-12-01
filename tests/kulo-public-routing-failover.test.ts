import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { openProcess, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { createPinnedWebSocket, EnvManager, pinnedFetch, PublicIngressManager, readClusterMembership, RelayServer, startDevicePeer } from "@kulo/env";
import { applyReplicaForPromotion, createStandbyHostBridge, resolveClusterPaths, startKuloHubServer, type ConnectionVaultKeyStore } from "@kulo/hub";
import {
  parseDeviceJoinInput,
  type DeviceInterconnectionView, type DeviceInvitation, type DevicePeerConfig,
  type MobileConnectionMetadata, type MobileInvitation, type MobileInvitationData, type MobilePairingProfile,
  type ClusterTopology, type EnvToHubControlMessage, type HubToEnvControlMessage, type MobilePublicProfile, type NodePublicAccessConfig,
} from "@kulo/protocol";
import { createPeerEndpointSelector } from "../packages/env/src/endpoint-selector.js";
import { localPeerProxyToken, readPeerConfig, savePeerConfig } from "../packages/env/src/peer-config.js";
import { claimDevicePeer, DevicePeerInUseError, discoverDevicePeer } from "../packages/env/src/peer-runtime-owner.js";
import { buildDemotedPeerConfig, ensureStandbyTlsIdentity, resolveClusterTlsIdentityFile } from "../packages/hub/src/cluster-tls-identity.js";
import type { DeviceState, StoredDevice } from "../packages/hub/src/device-cluster-state.js";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { orderedCandidates } from "../packages/hub/src/public-endpoint-candidates.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { openTestHub } from "./helpers/secure-hub.js";

const cleanup: Array<() => Promise<void> | void> = [];
const connectorFile = process.env.KULO_CONNECTOR_PATH?.trim() ?? fileURLToPath(new URL(
  `../packages/hub/native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
  import.meta.url,
));
const withConnector = it.skipIf(!fs.existsSync(connectorFile));
afterEach(async () => {
  const failures: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (failures.length) throw new AggregateError(failures, "Routing fixture cleanup failed");
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function tempDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-routing-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function testKeyStore(directory: string): ConnectionVaultKeyStore {
  return {
    async checkAvailability() {},
    async getOrCreateKey(namespace) {
      return createHash("sha256").update(directory).update("\0").update(namespace).digest();
    },
  };
}

function jsonRequest(method: string, body?: unknown, token?: string): RequestInit {
  return {
    method,
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(8_000),
  };
}

async function startRoutingHub(options: { directory?: string; publicIngress?: PublicIngressManager } = {}) {
  const directory = options.directory ?? tempDirectory();
  const paths = resolveClusterPaths(directory);
  const workspace = path.join(directory, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const keyStore = testKeyStore(directory);
  vi.stubEnv("KULO_HINDSIGHT_ENABLED", "false");
  const models = createModels();
  models.setProvider(fauxProvider({ provider: "openai", models: [{ id: "routing-test" }] }).provider);
  const hub = await openTestHub({
    models, providerId: "openai",
    config: {
      stateDir: paths.hubStateDir, localEnvRoot: workspace, host: "127.0.0.1", authToken: HUB_TEST_ADMIN_TOKEN,
      envTokens: {}, workerEnvIds: [], enableLocalEnv: false,
      model: { defaultProvider: "openai", defaultModel: "routing-test", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
    },
  });
  const server = await startKuloHubServer(hub, {
    host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false,
    clusterPaths: paths, peerConfigPath: paths.peerConfigPath, peerRootDir: workspace, clusterKeyStore: keyStore,
    publicIngress: options.publicIngress, clusterFenceIntervalMs: 60_000,
    mobileConnector: { systemTailscaleOrigins: [], enableTailscale: false },
  }).catch(async error => { await hub.close(); throw error; });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= server.close().finally(() => hub.close());
  cleanup.push(close);
  const admin = (pathname: string, method = "GET", body?: unknown) =>
    fetch(new URL(pathname, server.url), jsonRequest(method, body, HUB_TEST_ADMIN_TOKEN));
  expect((await admin("/api/devices", "PATCH", { enabled: true })).status).toBe(200);
  return { directory, paths, hub, server, admin, close };
}

type RoutingHub = Awaited<ReturnType<typeof startRoutingHub>>;

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
}

function clusterComputer(id: string): StoredDevice {
  return {
    kind: "reverse-ws", id, name: id, rootDir: "/work", pairedAt: 1,
    envToken: randomUUID(), clientToken: randomUUID(), syncToken: randomUUID(), standby: true,
  };
}

function clusterState(hubId: string, primary: StoredDevice, standby: StoredDevice): DeviceState {
  return {
    version: 1, hubId, enabled: true, clusterEpoch: 1, localNodeId: primary.id,
    primaryNodeId: primary.id, preferredPrimaryNodeId: primary.id, devices: [primary, standby],
  };
}

type HostPaths = ReturnType<typeof resolveClusterPaths>;

function writeReplica(paths: HostPaths, state: DeviceState): void {
  const replica = path.join(paths.standbyDir, "replica");
  writeJson(path.join(replica, "devices.json"), state);
  writeJson(path.join(replica, "replica-state.json"), {
    version: 1, hubId: state.hubId, primaryNodeId: state.primaryNodeId, epoch: state.clusterEpoch,
    generation: 1, vaultRevision: 0, syncedAt: Date.now(), uploadsComplete: true, pendingVaultEnvelope: false,
  });
  const database = new DatabaseSync(path.join(replica, "kulo.sqlite"));
  try { database.exec("CREATE TABLE replica_marker (id INTEGER PRIMARY KEY)"); }
  finally { database.close(); }
}

function createDiskIdentity(file: string): string {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  const scratch = path.join(tempDirectory(), "key.pem");
  fs.writeFileSync(scratch, pem, { mode: 0o600 });
  const certificate = execFileSync("openssl", ["req", "-new", "-x509", "-key", scratch, "-days", "2", "-subj", "/CN=kulo.test"]);
  writeJson(file, { certificate: certificate.toString("utf8"), privateKey: pem });
  return createHash("sha256").update(publicKey.export({ format: "der", type: "spki" })).digest("hex");
}

function diskPin(file: string): string {
  const { certificate } = JSON.parse(fs.readFileSync(file, "utf8"));
  return createHash("sha256").update(new X509Certificate(certificate).publicKey.export({ format: "der", type: "spki" })).digest("hex");
}

async function mobileInvitation(f: RoutingHub) {
  const invitation = await f.admin("/api/mobile/invitations", "POST", { name: "Routing phone" });
  expect(invitation.status).toBe(201);
  const { qrValue } = await invitation.json() as MobileInvitation;
  const qr = new URL(qrValue).searchParams.get("data")!;
  const data: MobileInvitationData = JSON.parse(Buffer.from(qr, "base64url").toString("utf8"));
  const lan = data.candidates.find(endpoint => endpoint.route === "lan");
  if (!lan) throw new Error("The test connector did not advertise a LAN listener");
  const origin = new URL(lan.origin);
  origin.hostname = "127.0.0.1";
  const request = (pathname: string, method = "GET", body?: unknown, token?: string) =>
    pinnedFetch(new URL(pathname, origin), jsonRequest(method, body, token), { expectedSpkiSHA256: data.spkiSHA256 });
  const pair = async () => {
    const response = await request("/api/mobile/pair", "POST", {
      invitationId: data.invitationId, invitationToken: data.invitationToken,
      installationId: randomUUID(), attemptId: randomUUID(), deviceName: "Routing phone",
      info: { hostname: "routing-phone", platform: "android", arch: "arm64", release: "test", cpu: "", memoryBytes: 0, ips: [] },
    });
    expect(response.status).toBe(200);
    return await response.json() as MobilePairingProfile;
  };
  return { origin: origin.origin, spkiSHA256: data.spkiSHA256, data, request, pair };
}

type MobileEntry = Awaited<ReturnType<typeof mobileInvitation>>;

async function readDesktopRegistration(mobile: MobileEntry, device: StoredDevice) {
  const wsUrl = new URL("/ws/env", mobile.origin);
  wsUrl.protocol = "wss:";
  const socket = createPinnedWebSocket(wsUrl, { expectedSpkiSHA256: mobile.spkiSHA256 });
  cleanup.push(() => socket.terminate());
  const messages: HubToEnvControlMessage[] = [];
  socket.on("message", raw => messages.push(JSON.parse(raw.toString())));
  await once(socket, "open", { signal: AbortSignal.timeout(5_000) });
  socket.send(JSON.stringify({
    type: "env.register", envId: device.id, token: device.envToken, name: device.name,
    rootDir: device.rootDir, platform: "linux", arch: "x64", executionKind: "pi-env", capabilities: [],
    mobileSpkiSHA256: device.mobileSpkiSHA256,
  }));
  await vi.waitFor(() => expect(messages.some(m => m.type === "hub.cluster_topology")).toBe(true), { timeout: 5_000 });
  const ack = messages.find(m => m.type === "hub.registered");
  const change = messages.find(m => m.type === "hub.cluster_topology");
  if (!ack || !change) throw new Error("The Hub did not acknowledge registration and then broadcast its topology");
  expect(messages.indexOf(ack)).toBeLessThan(messages.indexOf(change));
  const closed = once(socket, "close", { signal: AbortSignal.timeout(5_000) });
  socket.close();
  await closed;
  return { ack, topology: change.topology };
}

async function registerMobileEnv(
  mobile: MobileEntry, profile: MobilePairingProfile, lease: string, name: string, deniedCode?: number,
  fields: Partial<Extract<EnvToHubControlMessage, { type: "env.register" }>> = {},
) {
  const wsUrl = new URL("/ws/env", mobile.origin);
  wsUrl.protocol = "wss:";
  const ws = createPinnedWebSocket(wsUrl, { expectedSpkiSHA256: mobile.spkiSHA256, handshakeTimeout: 5_000 });
  cleanup.push(() => ws.terminate());
  await once(ws, "open", { signal: AbortSignal.timeout(5_000) });
  const result = once(ws, deniedCode === undefined ? "message" : "close", { signal: AbortSignal.timeout(5_000) });
  ws.send(JSON.stringify({
    type: "env.register", envId: profile.deviceId, token: profile.envToken, name, connectionLease: lease,
    rootDir: "", arch: "arm64", platform: "android", executionKind: "native-device", capabilities: ["android-device"], ...fields,
  }));
  const [reply] = await result;
  if (deniedCode !== undefined) expect(reply).toBe(deniedCode);
  else expect(JSON.parse(reply.toString())).toMatchObject({ type: "hub.registered", envId: profile.deviceId });
  return ws;
}

async function reportRevision(f: RoutingHub, ws: WebSocket, envId: string, revision: number) {
  ws.send(JSON.stringify({ type: "env.android_status", status: {
    version: 1, catalogVersion: 3, enabled: true, paused: false, revision, grants: ["device"],
    capabilities: [{ action: "system_info", available: true }],
  } }));
  await vi.waitFor(() => expect(f.hub.envManager.getEnvDescriptor(envId)?.android?.revision).toBe(revision), { timeout: 3_000 });
}

async function holdPublicTestPort(requestedPort = 0) {
  const blocker = net.createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject).listen(requestedPort, "0.0.0.0", resolve);
  });
  const port = (blocker.address() as net.AddressInfo).port;
  const release = async () => {
    if (blocker.listening) await new Promise<void>((resolve, reject) => {
      blocker.close(error => error ? reject(error) : resolve());
    });
  };
  cleanup.push(release);
  return { port, release };
}

withConnector("restores the bound public port on a rejected replacement and validates conflicts on the listener's own machine", async () => {
  const ingress = new PublicIngressManager();
  cleanup.push(() => ingress.stop());
  const f = await startRoutingHub({ publicIngress: ingress });
  const route = "/api/devices/local/public-access";
  const put = (config: NodePublicAccessConfig) => f.admin(route, "PUT", config);
  const state = () => JSON.parse(fs.readFileSync(path.join(f.paths.hubStateDir, "devices.json"), "utf8")) as {
    localPublicAccess?: NodePublicAccessConfig;
    devices: Array<{ id: string; publicAccess?: NodePublicAccessConfig }>;
  };
  const metadata = async () => {
    const res = await f.admin("/api/mobile/connection");
    expect(res.status).toBe(200);
    return await res.json() as MobileConnectionMetadata;
  };
  const origins = async () => (await metadata()).candidates.filter(c => c.route === "public").map(c => c.origin);
  // Warm the secure connector so the first bind can report its result in the HTTP response.
  expect(await origins()).toEqual([]);
  const p2 = await holdPublicTestPort();
  const blocked = { enabled: true, port: p2.port, customHost: "occupied.example.test" };
  const expectOccupied = async () => {
    const rejected = await put(blocked);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: "public_port_in_use" });
  };
  await expectOccupied();
  expect(state()).not.toHaveProperty("localPublicAccess");

  const p1 = await holdPublicTestPort();
  await p1.release();
  const working = { enabled: true, port: p1.port, customHost: "original.example.test", allowRelay: false };
  const origin = `https://${working.customHost}:${p1.port}`;
  expect((await put(working)).status).toBe(200);
  expect(await origins()).toEqual([origin]);
  await expectOccupied();
  expect(state().localPublicAccess).toEqual(working);
  const viewResponse = await f.admin("/api/devices");
  expect(viewResponse.status).toBe(200);
  const view = await viewResponse.json() as DeviceInterconnectionView;
  expect(view.devices.find(d => d.kind === "local")?.publicAccess).toEqual(working);
  expect(await origins()).toEqual([origin]);
  expect(ingress.listenPort).toBe(p1.port);
  const pin = (await metadata()).spkiSHA256;
  const info = await pinnedFetch(`https://127.0.0.1:${p1.port}/api/mobile/info`, undefined, { expectedSpkiSHA256: pin, timeoutMs: 3_000 });
  expect(info.status).toBe(200);
  expect(await info.json()).toMatchObject({ spkiSHA256: pin });

  // A slow local bind must still report its collision to the caller.
  const bindingStarted = deferred();
  const releaseBind = deferred();
  const bind = ingress.setLocalHubTarget.bind(ingress);
  const slowBind = vi.spyOn(ingress, "setLocalHubTarget").mockImplementationOnce(async target => {
    bindingStarted.resolve();
    await releaseBind.promise;
    return bind(target);
  });
  try {
    let responded = false;
    const attempted = put(blocked).then(response => { responded = true; return response; });
    await bindingStarted.promise;
    await new Promise(resolve => setTimeout(resolve, 2_150));
    expect(responded).toBe(false);
    releaseBind.resolve();
    const rejected = await attempted;
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ code: "public_port_in_use" });
    expect(state().localPublicAccess).toEqual(working);
    expect(await origins()).toEqual([origin]);
    expect(ingress.listenPort).toBe(p1.port);
  } finally {
    releaseBind.resolve();
    slowBind.mockRestore();
  }

  expect((await put({ ...working, externalPort: f.server.port })).status).toBe(400);
  expect((await f.admin(route, "PUT", { enabled: false })).status).toBe(200);
  expect(ingress.isListening()).toBe(false);
  expect((await put(working)).status).toBe(200);
  expect((await put({ enabled: false, port: f.server.port, externalPort: f.server.port })).status).toBe(200);
  expect((await put({ ...blocked, enabled: false })).status).toBe(200);
  expect(ingress.isListening()).toBe(false);
  expect(await origins()).toEqual([]);

  const issued = await f.admin("/api/devices/invitations", "POST", {
    name: "Relay computer", hubUrl: `http://192.168.41.10:${f.server.port}`,
  });
  expect(issued.status).toBe(201);
  const invitation = await issued.json() as DeviceInvitation;
  const { inviteToken } = parseDeviceJoinInput(invitation.command);
  const paired = await f.admin("/api/devices/pair", "POST", {
    inviteToken,
    info: { hostname: "relay", platform: "linux", arch: "x64", release: "test", cpu: "test", memoryBytes: 1, ips: ["192.168.41.20"] },
  });
  expect(paired.status).toBe(200);
  const { deviceId } = await paired.json() as DevicePeerConfig;
  const remote = { enabled: true, allowRelay: true, port: f.server.port, externalPort: f.server.port, customHost: "relay.example.test" };
  expect((await f.admin(`/api/devices/${deviceId}/public-access`, "PUT", remote)).status).toBe(200);
  expect(state().devices.find(d => d.id === deviceId)?.publicAccess).toEqual(remote);
});

it("races the advertised primary routes in four waves, excludes its own relay and immediately retries cancelled routes", async () => {
  const lan = "https://192.168.31.2:8111", direct = "https://home.example.test:7790";
  const relay = "https://gateway.example.test:7791", tail = "https://100.68.42.2:8443";
  const self = "https://this-peer.example.test:7792", pin = "37".repeat(32);
  const advertised = orderedCandidates([
    { route: "relay", origin: self, relayNodeId: "peer" }, { route: "tailscale", origin: tail },
    { route: "public", origin: direct }, { route: "relay", origin: relay, relayNodeId: "gateway" },
    { route: "lan", origin: lan },
  ]);
  const primary = { nodeId: "primary", name: "Primary", role: "primary" as const, priority: 0, online: true,
    spkiSHA256: pin, endpoints: advertised, urls: [self, tail, relay, direct, lan] };
  const config: DevicePeerConfig = { version: 1, deviceId: "peer", name: "Peer", hubUrl: tail, rootDir: "/work",
    clientToken: "fixture-client", envToken: "fixture-env", cluster: { version: 1, hubId: "group",
      primaryNodeId: primary.nodeId, preferredPrimaryNodeId: primary.nodeId, epoch: 1, updatedAt: 1, hubs: [primary] } };
  vi.useFakeTimers();
  try {
    const calls: Array<{ origin: string; at: number; signal: AbortSignal }> = [];
    const selector = createPeerEndpointSelector({ config, activeHub: new URL(tail) }, { probe: async (target, signal) => {
      calls.push({ origin: target.origin, at: Date.now(), signal });
      if (target.origin === direct) throw new Error("unreachable");
      if (target.origin !== tail) await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    } });
    const timeline = (start: number) => calls.map(({ origin, at }) => [origin, at - start]);
    const start = Date.now(), first = selector.selectPrimaryRoute();
    await vi.advanceTimersByTimeAsync(450);
    expect(await first).toMatchObject({ origin: tail, nodeId: primary.nodeId, spkiSHA256: pin });
    expect(timeline(start)).toEqual([[lan, 0], [direct, 150], [relay, 300], [tail, 450]]);
    expect(calls.filter(({ signal }) => signal.aborted).map(({ origin }) => origin)).toEqual([lan, relay]);
    expect(selector.cooldown.isCoolingDown(direct)).toBe(true);
    for (const origin of [lan, relay, self]) expect(selector.cooldown.isCoolingDown(origin)).toBe(false);

    // The same peer receives a smaller advertisement while keeping its network generation and cooldowns.
    primary.endpoints = advertised.filter(entry => entry.route === "lan" || entry.route === "tailscale");
    primary.urls = [tail, lan];
    calls.length = 0;
    const retry = Date.now(), second = selector.selectPrimaryRoute();
    await vi.advanceTimersByTimeAsync(150);
    expect((await second).origin).toBe(tail);
    expect(timeline(retry)).toEqual([[lan, 0], [tail, 150]]);
  } finally { vi.useRealTimers(); }
});

it("keeps the connected primary route for handover sync and falls back when that route is ineligible or belongs to another node", () => {
  const lan = "http://192.168.41.2:7790";
  const relay = "https://relay.example.test:8443";
  const selfRelay = "https://standby.example.test:8443";
  const pin = "37".repeat(32);
  const primaryNodeId = "primary";
  const config: DevicePeerConfig = {
    version: 1, deviceId: "standby", name: "Standby", hubUrl: relay, rootDir: "/work",
    clientToken: "fixture-client", envToken: "fixture-env", hubSpkiSHA256: pin,
    cluster: { version: 1, hubId: "group", primaryNodeId, preferredPrimaryNodeId: primaryNodeId, epoch: 1, updatedAt: 1,
      hubs: [{ nodeId: primaryNodeId, name: "Primary", role: "primary", priority: 0, online: true, spkiSHA256: pin,
        urls: [lan], endpoints: [{ route: "lan", origin: lan }, { route: "relay", origin: relay, relayNodeId: "gateway" },
          { route: "relay", origin: selfRelay, relayNodeId: "standby" }] }] },
  };
  const select = (activeOrigin: string, activeNodeId: string, primaryUrl?: string) => {
    const endpoints = createPeerEndpointSelector({ config, activeHub: new URL(activeOrigin), activeNodeId });
    return endpoints.handoverTarget(primaryNodeId, primaryUrl);
  };
  expect(select(relay, primaryNodeId, lan)).toMatchObject({ origin: relay, nodeId: primaryNodeId, spkiSHA256: pin });
  expect(select(relay, primaryNodeId)).toMatchObject({ origin: relay });
  expect(select(relay, "previous-primary", lan)).toMatchObject({ origin: lan, nodeId: primaryNodeId });
  expect(select(selfRelay, primaryNodeId, lan)).toMatchObject({ origin: lan, nodeId: primaryNodeId });
  expect(select(relay, "previous-primary", selfRelay)).toBeUndefined();
  expect(select(relay, "previous-primary")).toBeUndefined();
});

withConnector("keeps a desktop media cookie, both local launchers and a live process through same-primary route changes", async () => {
  const f = await startRoutingHub();
  const tlsEntry = await mobileInvitation(f);
  await tlsEntry.pair();
  const relayIngress = new PublicIngressManager();
  cleanup.push(() => relayIngress.stop());
  const relayNode = new RelayServer({
    publicIngress: relayIngress, getWsRelayTarget: () => null, onStatusChange() {},
  });
  cleanup.push(() => relayNode.close());
  await relayNode.applyConfig({
    hubId: tlsEntry.data.hubId, configRevision: 1, enabled: true, listenPort: 0, expectedSpkiSHA256: tlsEntry.spkiSHA256,
    leaseExpiresAt: Date.now() + 120_000, wsRelayPath: "/ws/relay", maxConnections: 64, maxPerIpConnections: 16,
    directTargets: [{ transport: "lan", host: "127.0.0.1", port: Number(new URL(tlsEntry.origin).port) }],
  });
  expect(relayIngress.mode).toBe("relay");
  const relay = new URL(`https://desktop-relay.example.test:${relayIngress.listenPort}`);
  // Only this relay's test DNS record is synthetic. TLS and the pass-through relay use the production transport.
  const lookup = dns.lookup.bind(dns);
  vi.spyOn(dns, "lookup").mockImplementation((...args: Parameters<typeof dns.lookup>) => {
    if (args[0] === relay.hostname) args[0] = "127.0.0.1";
    return lookup(...args);
  });
  const issued = await f.admin("/api/devices/invitations", "POST", { hubUrl: `http://192.168.41.10:${f.server.port}`, name: "Desktop" });
  expect(issued.status).toBe(201);
  const { inviteToken } = parseDeviceJoinInput(((await issued.json()) as DeviceInvitation).command);
  const rootDir = tempDirectory(), file = path.join(f.directory, "desktop-peer.json");
  const paired = await f.admin("/api/devices/pair", "POST", { inviteToken, rootDir,
    info: { hostname: "desktop", platform: "linux", arch: "x64", release: "test", cpu: "test", memoryBytes: 1, ips: [] } });
  expect(paired.status).toBe(200);
  const relayEndpoint = { route: "relay" as const, origin: relay.origin, relayNodeId: "test-relay" };
  // An installed v1 launcher has only the original route and has not learned the global Hub identity yet.
  const boot: DevicePeerConfig = { ...await paired.json() as DevicePeerConfig, hubId: undefined, cluster: undefined,
    hubUrl: relay.origin, hubSpkiSHA256: tlsEntry.spkiSHA256, hubEndpoints: [relayEndpoint] };
  savePeerConfig(boot, file);
  const oldToken = localPeerProxyToken(boot);
  const peer = await startDevicePeer(boot, { configPath: file, port: 0, heartbeatIdleMs: 0,
    upgradeCheckIntervalMs: 3_600_000, failoverProbeIntervalMs: 3_600_000 });
  cleanup.push(() => peer.close());
  await peer.ready;
  const api = (pathname: string, init?: RequestInit) => fetch(new URL(pathname, peer.url), init);
  const readyAt = (origin: string) => vi.waitFor(async () => {
    const status = await api("/_kulo/peer-status", jsonRequest("GET", undefined, oldToken));
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ hubUrl: origin, ready: true });
  }, { timeout: 8_000 });
  await readyAt(relay.origin);
  const view = await (await f.admin("/api/devices")).json() as DeviceInterconnectionView;
  const stableProfile = { ...boot, hubId: view.hubId, hubUrl: "https://another-route.example.test" };
  const stableToken = localPeerProxyToken(stableProfile);
  expect(stableToken === oldToken).toBe(false);
  expect(peer.authToken === stableToken).toBe(true);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", "base64");
  const image = f.hub.uploads.saveUpload({ name: "pixel.png", mimeType: "image/png", bytes: png, ownerId: boot.deviceId });
  const session = await api("/api/media/session", jsonRequest("POST", undefined, oldToken));
  expect(session.status).toBe(200);
  const cookie = session.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("The desktop proxy did not mint a media cookie");
  const readImage = async () => {
    const response = await api(`/api/uploads/${image.id}`, { headers: { cookie }, signal: AbortSignal.timeout(8_000) });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  };
  await readImage();

  const lan = new URL(f.server.url).origin;
  const endpoints = [{ route: "lan" as const, origin: lan }, relayEndpoint];
  const topology: ClusterTopology = { version: 1, hubId: view.hubId, primaryNodeId: view.currentDeviceId,
    preferredPrimaryNodeId: view.currentDeviceId, epoch: view.clusterEpoch ?? 1, updatedAt: Date.now(), hubs: [
      { nodeId: view.currentDeviceId, name: "Primary", role: "primary", priority: 0, online: true,
        spkiSHA256: tlsEntry.spkiSHA256, urls: [relay.origin, lan], endpoints },
    ] };
  const advertise = async () => {
    f.hub.envManager.broadcastClusterTopology(topology);
    await vi.waitFor(() => expect(readPeerConfig(file)?.hubEndpoints).toEqual(endpoints), { timeout: 5_000 });
  };
  await advertise();
  const env = f.hub.envManager.createExecutionEnv(boot.deviceId, rootDir, { sandboxed: false, executionMode: "trusted" });
  if (!(env instanceof RemoteExecutionEnv)) throw new Error("Expected the paired desktop's remote execution environment");
  let output = "";
  const child = await openProcess(env.connection, { cwd: rootDir, argv: [process.execPath, "-e",
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => console.log(process.pid, line))"],
    onStdout(bytes) { output += Buffer.from(bytes).toString(); } });
  cleanup.push(() => { child.close(); env.connection.close(); });
  const echo = async (line: string) => {
    child.write(line + "\n");
    await vi.waitFor(() => expect(output.split(/\r?\n/)).toContain(`${child.pid} ${line}`), { timeout: 5_000 });
  };
  await echo("before");
  await peer.probeUpgradeNow();
  expect(peer.getActiveHubUrl()).toBe(relay.origin);
  peer.switchRouteOrigin(lan);
  await readImage();
  await readyAt(lan);
  await echo("after");
  child.closeStdin();
  await expect(child.exited).resolves.toBe(0);
  env.connection.close();

  // After the control connection recovers on the fallback, an idle peer can take the same LAN upgrade automatically.
  peer.switchRouteOrigin(relay.origin);
  await readyAt(relay.origin);
  await advertise();
  await vi.waitFor(async () => { await peer.probeUpgradeNow(); expect(peer.getActiveHubUrl()).toBe(lan); }, { timeout: 8_000 });
  await readyAt(lan);
  await readImage();
  for (const [profile, token] of [[boot, oldToken], [stableProfile, stableToken]] as const) {
    expect(() => claimDevicePeer(profile, file).close()).toThrow(DevicePeerInUseError);
    expect((await discoverDevicePeer(profile, token, file))?.url.port).toBe(String(peer.port));
    expect((await api("/api/topics", jsonRequest("GET", undefined, token))).status).toBe(200);
  }
}, 45_000);

withConnector("keeps the registered Env usable until its staged replacement is accepted over the mobile TLS route", async () => {
  const f = await startRoutingHub();
  const mobile = await mobileInvitation(f);
  const phone = await mobile.pair();
  const issue = (body?: unknown) => mobile.request("/api/mobile/connection/lease", "POST", body, phone.clientToken);
  const lease = async (body?: unknown) => {
    const response = await issue(body);
    expect(response.status).toBe(200);
    const value = (await response.json() as { lease: string }).lease;
    expect(typeof value === "string" && value.length > 0).toBe(true);
    return value;
  };

  const activeLease = await lease();
  const active = await registerMobileEnv(mobile, phone, activeLease, "Active");
  for (const body of [{ mode: "unknown" }, { mode: null }, []]) expect((await issue(body)).status).toBe(400);
  await reportRevision(f, active, phone.deviceId, 1);

  const staged = await lease({ mode: "staged" });
  await registerMobileEnv(mobile, phone, "invalid-lease", "Rejected", 4009);
  await registerMobileEnv(mobile, { ...phone, envToken: "wrong-token" }, staged, "Untrusted", 4001);
  await registerMobileEnv(mobile, phone, staged, "Invalid descriptor", 4002, { capabilities: ["fs"] });
  await reportRevision(f, active, phone.deviceId, 2);

  const retired = once(active, "close", { signal: AbortSignal.timeout(5_000) });
  const next = await registerMobileEnv(mobile, phone, staged, "Replacement");
  expect((await retired)[0]).toBe(4000);
  await registerMobileEnv(mobile, phone, activeLease, "Stale", 4009);
  await reportRevision(f, next, phone.deviceId, 3);

  let current = next;
  for (const body of [{ mode: "replace" }, {}, undefined]) {
    const fenced = once(current, "close", { signal: AbortSignal.timeout(5_000) });
    const replacement = await lease(body);
    expect((await fenced)[0]).toBe(4009);
    current = await registerMobileEnv(mobile, phone, replacement, "Immediate replacement");
  }
});

it("restores each physical host's cached TLS identity through failover, failback and standby revocation", async () => {
  const hubId = randomUUID();
  const a = resolveClusterPaths(tempDirectory()), b = resolveClusterPaths(tempDirectory());
  const activeFile = (paths: HostPaths) => path.join(paths.hubStateDir, "mobile-connect", "fixture-identity.json");
  const aVault = resolveClusterTlsIdentityFile(a.dataDir, hubId), bVault = resolveClusterTlsIdentityFile(b.dataDir, hubId);
  const first = clusterComputer("primary"), second = clusterComputer("standby");
  const secondAccess = second.publicAccess = { enabled: true, port: 41443, allowRelay: true };
  const aPin = first.mobileSpkiSHA256 = createDiskIdentity(activeFile(a));
  const bPin = second.mobileSpkiSHA256 = createDiskIdentity(bVault);
  const state = clusterState(hubId, first, second);
  writeJson(path.join(a.hubStateDir, "devices.json"), state);
  expect(aPin).not.toBe(bPin);
  const offline = { connectorOptions: { binaryPath: path.join(a.dataDir, "absent-connector") } };
  expect(await ensureStandbyTlsIdentity(a.dataDir, hubId, offline)).toBe(aPin);
  expect(diskPin(aVault)).toBe(aPin);

  // A former standalone installation must be archived before this host serves the shared cluster.
  writeJson(path.join(b.hubStateDir, "devices.json"), { ...state, hubId: randomUUID() });
  const foreignPin = createDiskIdentity(activeFile(b));
  writeReplica(b, state);
  const promoted = await applyReplicaForPromotion(b, {
    nodeId: second.id, targetEpoch: 2, reason: "failover", keyStore: testKeyStore(b.dataDir),
  });
  expect(promoted.epoch).toBe(2);
  expect(diskPin(path.join(promoted.archivedStandalonePath!, "mobile-connect", "fixture-identity.json"))).toBe(foreignPin);
  expect(diskPin(activeFile(b))).toBe(bPin);
  expect(diskPin(bVault)).toBe(bPin);
  expect(readClusterMembership(b.clusterMembershipPath)).toMatchObject({ primaryNodeId: second.id, epoch: 2 });

  const readPromotedState = (): DeviceState => JSON.parse(fs.readFileSync(path.join(b.hubStateDir, "devices.json"), "utf8"));
  expect(readPromotedState().localPublicAccess).toEqual(secondAccess);
  const manager = new DeviceInterconnectionManager(b.hubStateDir, new EnvManager({ enableLocal: false }));
  const updatedAccess = { ...secondAccess, externalPort: 42443 };
  manager.setLocalPublicAccess(updatedAccess);
  const promotedState = readPromotedState();
  expect(promotedState.localPublicAccess).toEqual(updatedAccess);
  expect(promotedState.devices.find(device => device.id === second.id)?.publicAccess).toEqual(updatedAccess);
  writeReplica(a, promotedState);
  fs.unlinkSync(activeFile(a));
  await applyReplicaForPromotion(a, { nodeId: first.id, targetEpoch: 3, reason: "handover", keyStore: testKeyStore(a.dataDir) });
  expect(readClusterMembership(a.clusterMembershipPath)).toMatchObject({
    primaryNodeId: first.id, epoch: 3, hubs: expect.arrayContaining([
      expect.objectContaining({ nodeId: first.id, role: "primary", spkiSHA256: aPin }),
      expect.objectContaining({ nodeId: second.id, role: "standby", spkiSHA256: bPin }),
    ]),
  });
  expect(diskPin(activeFile(a))).toBe(aPin);
  const bridge = createStandbyHostBridge({ paths: b, keyStore: testKeyStore(b.dataDir) });
  await bridge.wipeStandby("standby_revoked");
  expect(fs.existsSync(b.standbyDir)).toBe(false);
  expect(diskPin(bVault)).toBe(bPin);
  expect(await ensureStandbyTlsIdentity(b.dataDir, hubId, offline)).toBe(bPin);
  expect(diskPin(aVault)).toBe(aPin);
});

withConnector("serves the same public port across standby promotion and failback, and releases it without explicit relay consent", async () => {
  const hubId = randomUUID();
  const a = resolveClusterPaths(tempDirectory()), b = resolveClusterPaths(tempDirectory());
  const first = clusterComputer("first"), second = clusterComputer("second");
  const p1 = await holdPublicTestPort(), p2 = await holdPublicTestPort();
  first.publicAccess = { enabled: true, port: p1.port, customHost: "first.example.test", allowRelay: false };
  const standbyAccess = { enabled: true, port: p2.port, customHost: "second.example.test", externalPort: 8444 };
  second.publicAccess = { ...standbyAccess, allowRelay: false };
  const standbyPin = second.mobileSpkiSHA256 = await ensureStandbyTlsIdentity(b.dataDir, hubId);
  writeJson(path.join(a.hubStateDir, "devices.json"), clusterState(hubId, first, second));
  const ingress = new PublicIngressManager();
  cleanup.push(() => ingress.stop());

  await p1.release();
  const primary = await startRoutingHub({ directory: a.dataDir });
  const firstEntry = await mobileInvitation(primary);
  const phone = await firstEntry.pair();
  const current = await firstEntry.request("/api/mobile/connection", "GET", undefined, phone.clientToken);
  expect(current.status).toBe(200);
  const publicProfile = await current.json() as MobilePublicProfile;
  const checkMetadata = (profile: MobilePublicProfile) => {
    expect(profile.endpointRevision).toBeGreaterThan(0);
    expect(profile.cluster).toEqual({ epoch: 1, primaryNodeId: first.id, preferredPrimaryNodeId: first.id });
    expect(profile.clusterHubs).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: first.id, role: "primary", spkiSHA256: firstEntry.spkiSHA256 }),
      expect.objectContaining({ nodeId: second.id, role: "standby", spkiSHA256: standbyPin,
        candidates: expect.arrayContaining([{ route: "public", origin: "https://second.example.test:8444", tlsPinned: true, priority: 1 }]) }),
    ]));
  };
  expect(standbyPin).not.toBe(firstEntry.spkiSHA256);
  checkMetadata(phone);
  checkMetadata(publicProfile);

  const advertised = expect.arrayContaining([
    expect.objectContaining({ route: "lan", origin: firstEntry.data.candidates.find(c => c.route === "lan")!.origin }),
    expect.objectContaining({ route: "public", origin: `https://first.example.test:${p1.port}` }),
  ]);
  const { ack, topology } = await readDesktopRegistration(firstEntry, second);
  expect(ack.hubId).toBe(hubId);
  expect(ack.hubSpkiSHA256).toBe(firstEntry.spkiSHA256);
  expect(ack.hubEndpoints).toEqual(advertised);
  const primaryAnnouncement = topology.hubs.find(h => h.nodeId === first.id);
  expect(primaryAnnouncement).toBeDefined();
  expect(primaryAnnouncement?.endpoints ?? ack.hubEndpoints).toEqual(advertised);

  const peerWorkspace = tempDirectory();
  const peerOn = async (entry: MobileEntry, epoch: number, publicAccess: NodePublicAccessConfig) => {
    const config = buildDemotedPeerConfig({
      deviceId: second.id, name: second.name, hubUrl: entry.origin, rootDir: peerWorkspace, publicAccess,
      selfTokens: { envToken: second.envToken, clientToken: second.clientToken, syncToken: second.syncToken! },
      cluster: { version: 1, hubId, epoch, primaryNodeId: first.id,
        preferredPrimaryNodeId: first.id, updatedAt: Date.now(), hubs: [
          { nodeId: first.id, name: first.name, role: "primary", online: true, priority: 0, urls: [entry.origin],
            endpoints: [{ route: "lan", origin: entry.origin }], spkiSHA256: entry.spkiSHA256 },
        ] },
    });
    expect(config.hubId).toBe(hubId);
    expect(config.hubSpkiSHA256).toBe(entry.spkiSHA256);
    expect(config.publicAccess?.allowRelay).toBe(publicAccess.allowRelay === true);
    savePeerConfig(config, b.peerConfigPath);
    const peer = await startDevicePeer(config, {
      port: 0, configPath: b.peerConfigPath, publicIngress: ingress, mobileSpkiSHA256: standbyPin,
      upgradeCheckIntervalMs: 60_000, failoverProbeIntervalMs: 60_000,
    });
    cleanup.push(() => peer.close());
    await peer.ready;
    return peer;
  };
  const checkPublicPort = async (mode: "relay" | "local-hub", pin: string) => {
    await vi.waitFor(async () => {
      expect(ingress.mode).toBe(mode);
      expect(ingress.listenPort).toBe(p2.port);
      const info = await pinnedFetch(`https://127.0.0.1:${p2.port}/api/mobile/info`, undefined,
        { expectedSpkiSHA256: pin, timeoutMs: 1_500 });
      expect(info.status).toBe(200);
      expect(await info.json()).toMatchObject({ hubId, spkiSHA256: pin });
    }, { timeout: 10_000 });
  };
  const relayAccess = { ...standbyAccess, allowRelay: true };
  const accessRoute = `/api/devices/${second.id}/public-access`;
  expect((await primary.admin(accessRoute, "PUT", relayAccess)).status).toBe(200);
  await p2.release();
  const authorized = await peerOn(firstEntry, 1, relayAccess);
  await checkPublicPort("relay", firstEntry.spkiSHA256);
  await vi.waitFor(() => expect(readPeerConfig(b.peerConfigPath)?.hubEndpoints).toEqual(advertised));
  const listens = vi.spyOn(net.Server.prototype, "listen");
  await authorized.close();
  expect(ingress.listenPort).toBe(p2.port);
  await primary.close();
  const deviceState = (paths: HostPaths): DeviceState => JSON.parse(fs.readFileSync(path.join(paths.hubStateDir, "devices.json"), "utf8"));
  writeReplica(b, deviceState(a));
  await applyReplicaForPromotion(b, { nodeId: second.id, targetEpoch: 2, reason: "failover", keyStore: testKeyStore(b.dataDir) });
  const promoted = await startRoutingHub({ directory: b.dataDir, publicIngress: ingress });
  await checkPublicPort("local-hub", standbyPin);
  await promoted.close();
  expect(ingress.listenPort).toBe(p2.port);

  writeReplica(a, deviceState(b));
  await applyReplicaForPromotion(a, { nodeId: first.id, targetEpoch: 3, reason: "handover", keyStore: testKeyStore(a.dataDir) });
  const restored = await startRoutingHub({ directory: a.dataDir });
  const restoredEntry = await mobileInvitation(restored);
  expect(restoredEntry.spkiSHA256).toBe(firstEntry.spkiSHA256);
  const demoted = await peerOn(restoredEntry, 3, relayAccess);
  await checkPublicPort("relay", firstEntry.spkiSHA256);
  expect(listens.mock.calls.some(args => {
    const listen = args[0];
    return listen === p2.port || (listen !== null && typeof listen === "object" && "port" in listen && listen.port === p2.port);
  })).toBe(false);
  listens.mockRestore();
  await demoted.close();

  expect((await restored.admin(accessRoute, "PUT", { ...standbyAccess, allowRelay: false })).status).toBe(200);
  expect(ingress.listenPort).toBe(p2.port);
  await peerOn(restoredEntry, 3, standbyAccess);
  expect(ingress.isListening()).toBe(false);
  const reclaimed = await holdPublicTestPort(p2.port);
  await reclaimed.release();
}, 90_000);
