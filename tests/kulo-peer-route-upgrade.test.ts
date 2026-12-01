import { createHmac } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { ClusterTopology, DevicePeerConfig, EnvToHubControlMessage, PeerConnectionEndpoint } from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { readPeerConfig, savePeerConfig, startDevicePeer, updatePeerConfig, type StandbyHostBridge } from "../packages/env/src/peer.js";

const fallback = "http://100.64.20.1:7788";
const lan = "http://192.168.20.1:7788";
const replacement = "http://192.168.20.2:7788";
const fallbackEndpoint: PeerConnectionEndpoint = { route: "tailscale", origin: fallback };
const lanEndpoint: PeerConnectionEndpoint = { route: "lan", origin: lan };
const pin = "a".repeat(64);
const replacementPin = "b".repeat(64);
const hubId = "paired-hub";
const nodeId = "primary";
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

// HTTP and WebSocket perform their normal handshakes, framing and connection pooling on these streams.
function memoryNetwork() {
  const servers = new Map<string, http.Server>();
  const sockets = new Set<Duplex>();
  const dial = (options: Pick<http.ClientRequestArgs, "host" | "hostname" | "port">) => {
    const address = `${options.hostname ?? options.host}:${options.port}`;
    const destination = servers.get(address);
    if (!destination) throw new Error(`Unknown in-memory destination ${address}`);
    const [client, server] = duplexPair();
    for (const [stream, other] of [[client, server], [server, client]] as const) {
      sockets.add(stream);
      stream.once("close", () => {
        sockets.delete(stream);
        // duplexPair propagates EOF. A transport reset must reach the remote endpoint too.
        setImmediate(() => other.destroy());
      });
      Object.assign(stream, {
        remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: Number(options.port),
        setTimeout: () => stream, setNoDelay: () => stream, setKeepAlive: () => stream,
        ref: () => stream, unref: () => stream, destroySoon: () => stream.destroy(),
      });
    }
    destination.emit("connection", server);
    return client as net.Socket;
  };
  vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(dial);
  vi.spyOn(net, "connect").mockImplementation(dial as typeof net.connect);
  vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (this: http.Server, ...args: unknown[]) {
    const port = 37788;
    servers.set(`127.0.0.1:${port}`, this);
    vi.spyOn(this, "address").mockReturnValue({ family: "IPv4", address: "127.0.0.1", port });
    vi.spyOn(this, "close").mockImplementation((done) => { this.emit("close"); done?.(); return this; });
    const listening = args.at(-1);
    if (typeof listening !== "function") throw new Error("Expected the peer listener callback");
    queueMicrotask(() => listening());
    return this;
  });
  // fetch normally uses its own connection pool. Route GETs through the same in-memory HTTP transport.
  const fetchAgent = new http.Agent();
  vi.stubGlobal("fetch", (input: URL | string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    const req = http.get(input, { agent: fetchAgent, headers: Object.fromEntries(new Headers(init.headers)), signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.once("error", reject);
      res.once("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
    });
    req.once("error", reject);
  }));
  cleanup.push(() => { fetchAgent.destroy(); for (const socket of sockets) socket.destroy(); });
  return servers;
}

async function fixture(options: {
  upgradeCheckIntervalMs?: number; rejectLanHandshake?: boolean; unsaved?: boolean;
  standbyHost?: StandbyHostBridge; standby?: DevicePeerConfig["standby"];
} = {}) {
  const servers = memoryNetwork();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-peer-route-"));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "peer.json");
  const config: DevicePeerConfig = {
    version: 1, deviceId: "peer-one", name: "Peer", envToken: "fixture-env", clientToken: "fixture-client",
    hubUrl: fallback, rootDir: path.join(root, "workspace"), publicAccess: { enabled: true, port: 9443, allowRelay: false },
    ...(options.rejectLanHandshake ? { hubId, hubSpkiSHA256: pin, hubEndpoints: [lanEndpoint, fallbackEndpoint] } : {}),
    ...(options.standby ? { hubId, standby: options.standby } : {}),
  };
  const v1Token = createHmac("sha256", config.clientToken)
    .update(JSON.stringify(["kulo-local-peer-v1", config.deviceId, fallback, "local-proxy-auth"])).digest("hex");
  if (!options.unsaved) savePeerConfig(config, file);

  const held: http.ServerResponse[] = [];
  const probes: string[] = [];
  const handshakes: string[] = [];
  const logs: string[] = [];
  const registered: Array<{ origin: string; socket: WebSocket; frame: Extract<EnvToHubControlMessage, { type: "env.register" }> }> = [];
  const closedBrowserPaths: string[] = [];
  let advertised: PeerConnectionEndpoint[] = config.hubEndpoints ?? [fallbackEndpoint];
  let topology: ClusterTopology | undefined;
  let waitForProbe: Promise<void> | undefined;
  const hub = http.createServer((req, res) => {
    const origin = `http://${req.headers.host}`;
    if (req.url === "/api/cluster/node/status") {
      probes.push(origin);
      void Promise.resolve(waitForProbe).then(() => {
        res.end(JSON.stringify({ version: 1, hubId, nodeId, epoch: 1, active: true, role: "primary" }));
      });
      return;
    }
    if (req.headers.authorization !== `Bearer ${config.clientToken}`) { res.writeHead(401).end(); return; }
    if (req.url === "/api/held-response") { res.write(origin); held.push(res); return; }
    if (req.url === "/api/held-headers") { held.push(res); return; }
    if (req.url === "/api/topics") { res.end(JSON.stringify({ items: [] })); return; }
    if (req.url === "/api/route") { res.end(origin); return; }
    res.writeHead(404).end();
  });
  for (const origin of [fallback, lan, replacement]) servers.set(new URL(origin).host, hub);
  const wss = new WebSocketServer({ noServer: true });
  cleanup.push(() => { wss.close(); });
  hub.on("upgrade", (req, socket, head) => {
    const origin = `http://${req.headers.host}`;
    if (req.url === "/ws/env") {
      handshakes.push(origin);
      if (origin === lan && options.rejectLanHandshake) { socket.destroy(); return; }
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url === "/ws/env") {
        ws.on("message", (raw) => {
          const frame: EnvToHubControlMessage = JSON.parse(raw.toString());
          if (frame.type !== "env.register") return;
          if (options.unsaved && !registered.length) expect(fs.existsSync(file)).toBe(false);
          registered.push({ origin, socket: ws, frame });
          if (origin === replacement) {
            ws.send(JSON.stringify({ type: "hub.registered", envId: frame.envId, hubId, hubSpkiSHA256: replacementPin,
              hubEndpoints: [{ route: "lan", origin: replacement }], hubInstanceId: "instance-two" }));
            return;
          }
          ws.send(JSON.stringify({ type: "hub.registered", envId: frame.envId, hubId, hubSpkiSHA256: pin,
            hubEndpoints: advertised, cluster: topology, hubInstanceId: "instance-one", streamResumeSupported: true }));
        });
      } else {
        ws.once("close", () => closedBrowserPaths.push(req.url!));
        ws.on("message", (raw) => ws.send(`${origin} ${raw.toString()}`));
      }
    });
  });
  const runtime = await startDevicePeer(config, {
    standbyHost: options.standbyHost,
    configPath: file, port: 0, heartbeatIdleMs: 0, upgradeCheckIntervalMs: options.upgradeCheckIntervalMs ?? 3_600_000,
    failoverProbeIntervalMs: 3_600_000, onLog: (message) => logs.push(message),
  });
  cleanup.push(() => runtime.close());
  await runtime.ready;
  const headers = { authorization: `Bearer ${v1Token}` };
  const get = (pathname: string) => fetch(new URL(pathname, runtime.url), { headers });
  const browser = async (pathname: string) => {
    const url = new URL(pathname, runtime.url);
    url.protocol = "ws:";
    const ws = new WebSocket(url, { headers });
    await once(ws, "open");
    return ws;
  };
  const advertiseLan = async () => {
    advertised = [lanEndpoint, fallbackEndpoint];
    topology = { version: 1, hubId, primaryNodeId: nodeId, preferredPrimaryNodeId: nodeId, epoch: 1, updatedAt: 1,
      hubs: [
        { nodeId, name: "Hub", role: "primary", online: true, priority: 0, urls: [fallback, lan], endpoints: advertised, spkiSHA256: pin },
        { nodeId: "standby", name: "Standby", role: "standby", online: true, priority: 1, urls: [replacement], spkiSHA256: replacementPin },
      ] };
    registered.at(-1)!.socket.send(JSON.stringify({ type: "hub.cluster_topology", topology }));
    await vi.waitFor(() => expect(readPeerConfig(file)?.cluster).toEqual(topology));
  };
  return { runtime, config, file, registered, closedBrowserPaths, probes, handshakes, logs, held, get, browser, advertiseLan,
    holdProbe(until: Promise<void>) { waitForProbe = until; } };
}

async function echo(ws: WebSocket, text: string) {
  const reply = once(ws, "message");
  ws.send(text);
  return (await reply)[0].toString();
}

it.each([true, false])("registers its own TLS pin for a standby (previously authorized: %s)", async (alreadyAuthorized) => {
  const syncKeys = { standbyPublicKey: "s".repeat(44), identityPublicKey: "i".repeat(44) };
  const standby = { enabled: true, syncToken: "fixture-warm-standby", publicKey: syncKeys.standbyPublicKey };
  const ensureIdentity = vi.fn(async (_hubId: string) => replacementPin);
  const standbyHost: StandbyHostBridge = {
    getStandbyPublicKey: () => syncKeys.standbyPublicKey, getIdentityPublicKey: () => syncKeys.identityPublicKey,
    ensureSyncKeys: async () => syncKeys, ensureStandbyMobileIdentity: ensureIdentity,
    configureStandby: vi.fn(), notifySyncAvailable: vi.fn(), syncForHandover: async () => {},
    getSyncStatus: () => ({ state: "pending", syncedGeneration: 0 }), canPromote: () => false,
    resolveClusterClientSecret: () => undefined, resolveClusterSyncSecret: () => undefined, isRevokedDevice: () => false,
    preparePromotion: async () => {}, wipeStandby: async () => {}, close: async () => {},
  };
  const { config, registered, runtime } = await fixture({ standbyHost, standby: alreadyAuthorized ? standby : undefined });
  if (!alreadyAuthorized) {
    expect(ensureIdentity).not.toHaveBeenCalled();
    expect(registered[0]?.frame.mobileSpkiSHA256).toBeUndefined();
    const busy = vi.spyOn(ExternalAgentService.prototype, "hasActiveRuns", "get").mockReturnValue(true);
    const topology: ClusterTopology = { version: 1, hubId, primaryNodeId: nodeId, preferredPrimaryNodeId: nodeId, epoch: 1, updatedAt: 1,
      hubs: [
        { nodeId, name: "Primary", role: "primary", online: true, priority: 0, urls: [fallback] },
        { nodeId: config.deviceId, name: "Standby", role: "standby", online: true, priority: 1, urls: [] },
      ] };
    registered[0]!.socket.send(JSON.stringify({ type: "hub.cluster_topology", topology, standby }));
    await vi.waitFor(() => expect(ensureIdentity).toHaveBeenCalledOnce());
    await runtime.probeUpgradeNow();
    expect(registered).toHaveLength(1);
    busy.mockReturnValue(false);
    await runtime.probeUpgradeNow();
    await vi.waitFor(() => expect(registered).toHaveLength(2));
  }
  expect(ensureIdentity).toHaveBeenCalledExactlyOnceWith(hubId);
  expect(registered.at(-1)?.frame.mobileSpkiSHA256).toBe(replacementPin);
});

it("saves an explicitly named new profile when registration supplies the Hub identity and endpoints", async () => {
  const { config, file } = await fixture({ unsaved: true });
  expect(readPeerConfig(file)).toMatchObject({ ...config, hubId, hubSpkiSHA256: pin, hubEndpoints: [fallbackEndpoint] });
});

it("keeps existing sessions when switchHub names a known alias of the same primary and accepts its new pin", async () => {
  const { runtime, file, registered, browser, advertiseLan } = await fixture();
  await advertiseLan();
  const client = await browser("/ws/client");
  runtime.switchHub(lan);
  await vi.waitFor(() => expect(registered.at(-1)).toMatchObject({ origin: lan, frame: { hubInstanceId: "instance-one" } }));
  expect(await echo(client, "same-primary")).toBe(`${fallback} same-primary`);
  runtime.switchRouteOrigin(lan, replacementPin);
  expect(readPeerConfig(file)).toMatchObject({ hubUrl: lan, hubSpkiSHA256: replacementPin });
});

it("upgrades an authenticated peer to LAN while an HTTP response and a browser WebSocket finish on the old route", async () => {
  const { runtime, config, file, registered, probes, held, get, browser, advertiseLan } = await fixture();
  expect(registered[0]).toMatchObject({ origin: fallback, frame: { type: "env.register", envId: config.deviceId, token: config.envToken } });
  expect(readPeerConfig(file)).toMatchObject({ hubId, hubSpkiSHA256: pin, hubEndpoints: [fallbackEndpoint], publicAccess: config.publicAccess });
  const publicAccess = { enabled: true, port: 9443, externalPort: 19443, allowRelay: false };
  updatePeerConfig((saved) => ({ ...saved, publicAccess }), file);
  await advertiseLan();
  const client = await browser("/ws/client");
  const pending = get("/api/held-response");
  await vi.waitFor(() => expect(held).toHaveLength(1));
  expect(await echo(client, "before")).toBe(`${fallback} before`);

  const oldControlClosed = once(registered.at(-1)!.socket, "close");
  await runtime.probeUpgradeNow();
  expect(probes).toContain(lan);
  expect(runtime.getActiveHubUrl()).toBe(lan);
  await vi.waitFor(() => expect(registered.at(-1)).toMatchObject({ origin: lan, frame: { hubInstanceId: "instance-one", token: config.envToken } }));
  expect((await oldControlClosed)[0]).toBe(1012);
  held[0]!.end(" complete");
  const response = await pending;
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(`${fallback} complete`);
  expect(await echo(client, "after")).toBe(`${fallback} after`);
  expect(await (await get("/api/route")).text()).toBe(lan);
  expect(await echo(await browser("/ws/client"), "new")).toBe(`${lan} new`);
  expect(readPeerConfig(file)).toMatchObject({ hubId, hubUrl: lan, hubSpkiSHA256: pin, hubEndpoints: [lanEndpoint, fallbackEndpoint],
    envToken: config.envToken, clientToken: config.clientToken, publicAccess });
});

it("defers a successful probe for a voice call, a computer preview or active execution and upgrades once all have ended", async () => {
  const { runtime, probes, closedBrowserPaths, browser, advertiseLan, holdProbe } = await fixture();
  await advertiseLan();
  let release!: () => void;
  holdProbe(new Promise<void>((resolve) => { release = resolve; }));
  const busy = vi.spyOn(ExternalAgentService.prototype, "hasActiveRuns", "get").mockReturnValue(false);
  const probing = runtime.probeUpgradeNow();
  let voice: WebSocket;
  try {
    await vi.waitFor(() => expect(probes).toContain(lan));
    voice = await browser("/api/voice/calls/one/socket");
  } finally { release(); }
  await probing;
  expect(runtime.getActiveHubUrl()).toBe(fallback);
  const preview = await browser("/ws/computer-preview");
  const voiceClosed = once(voice, "close");
  voice.close();
  await voiceClosed;
  await vi.waitFor(() => expect(closedBrowserPaths).toContain("/api/voice/calls/one/socket"));
  await runtime.probeUpgradeNow();
  expect(runtime.getActiveHubUrl()).toBe(fallback);
  busy.mockReturnValue(true);
  const previewClosed = once(preview, "close");
  preview.close();
  await previewClosed;
  await vi.waitFor(() => expect(closedBrowserPaths).toContain("/ws/computer-preview"));
  await runtime.probeUpgradeNow();
  expect(runtime.getActiveHubUrl()).toBe(fallback);
  busy.mockReturnValue(false);
  runtime.probeConnection();
  await vi.waitFor(() => expect(runtime.getActiveHubUrl()).toBe(lan));
});

it("checks for a better route at the configured interval when execution becomes idle", async () => {
  const busy = vi.spyOn(ExternalAgentService.prototype, "hasActiveRuns", "get").mockReturnValue(true);
  const { runtime, advertiseLan } = await fixture({ upgradeCheckIntervalMs: 40 });
  await advertiseLan();
  expect(runtime.getActiveHubUrl()).toBe(fallback);
  busy.mockReturnValue(false);
  await vi.waitFor(() => expect(runtime.getActiveHubUrl()).toBe(lan));
});

it("retries the initial Env connection on Tailscale when LAN passes the HTTP probe but fails the WebSocket handshake", async () => {
  const { runtime, registered, probes, handshakes, logs, get } = await fixture({ rejectLanHandshake: true });
  expect(probes[0]).toBe(lan);
  expect(handshakes).toEqual([lan, fallback]);
  expect(logs.some((line) => /\b1006\b/.test(line))).toBe(true);
  expect(registered.map((entry) => entry.origin)).toEqual([fallback]);
  expect(await (await get("/api/route")).text()).toBe(fallback);

  const probeCount = probes.length;
  await runtime.probeUpgradeNow();
  expect(probes).toHaveLength(probeCount);
  expect(runtime.getActiveHubUrl()).toBe(fallback);
}, 5_000);

it("aborts old requests, closes browser connections and uses the promoted node's pin on a primary switch", async () => {
  const { runtime, file, registered, held, get, browser, advertiseLan } = await fixture();
  await advertiseLan();
  const client = await browser("/ws/client");
  const disconnected = once(client, "close");
  const pending = get("/api/held-headers");
  await vi.waitFor(() => expect(held).toHaveLength(1));

  runtime.switchHub(replacement);
  const switched = readPeerConfig(file);
  expect((await pending).status).toBe(503);
  expect((await disconnected)[0]).toBe(1001);
  expect(switched).toMatchObject({ hubUrl: replacement, hubSpkiSHA256: replacementPin });
  await vi.waitFor(() => expect(registered.at(-1)?.origin).toBe(replacement));
  expect(await (await get("/api/route")).text()).toBe(replacement);
});
