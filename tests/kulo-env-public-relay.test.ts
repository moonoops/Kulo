import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { Duplex } from "node:stream";
import {
  KULO_RELAY_SUBPROTOCOL, RELAY_MAX_FRAME_PAYLOAD_BYTES, RelayFrameType as Frame, decodeRelayFrame,
  decodeRelayUint32, encodeRelayFrame, encodeRelayUint32, type EnvRelayStatusReport, type RelayDirectTarget, type RelayFrame,
} from "@kulo/protocol";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectDevicePublicIps, fallbackNetworkInterfaces, hasSystemTailscaleInterface, selectDeviceNetworkIps,
} from "../packages/env/src/device-network.js";
import { PublicIngressManager, type PublicIngressConnection } from "../packages/env/src/public-ingress.js";
import { RelayMux } from "../packages/env/src/relay-mux.js";
import { RelayServer } from "../packages/env/src/relay-server.js";

const { createServer, dialTunnel, dialTcp, probe } = vi.hoisted(() => ({
  createServer: vi.fn(), dialTunnel: vi.fn(), dialTcp: vi.fn(), probe: vi.fn(),
}));
vi.mock("node:net", async (original) => {
  const net = { ...await original<typeof import("node:net")>(), createServer, connect: dialTcp, createConnection: dialTcp };
  return { ...net, default: net };
});
vi.mock("ws", () => ({
  default: class {
    static OPEN = 1;
    static CLOSED = 3;
    constructor() { throw new Error("Unexpected WebSocket dial in offline relay test"); }
  },
}));
vi.mock("../packages/env/src/pinned-tls.js", () => ({ createPinnedWebSocket: dialTunnel, verifyPinnedTarget: probe }));

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.resetAllMocks();
  vi.useRealTimers();
});

function address(address: string, internal = false): NetworkInterfaceInfo {
  const entry = { address, internal, cidr: null, netmask: "", mac: "00:00:00:00:00:00" };
  return address.includes(":") ? { ...entry, family: "IPv6", scopeid: 0 } : { ...entry, family: "IPv4" };
}

it("discovers public PPPoE addresses independently of LAN routing and tunnel adapters", () => {
  const snapshot = {
    eth0: [address("192.168.10.2"), address("127.0.0.1", true)],
    ppp0: [address("8.8.8.8"), address("2606:4700:4700::1111"), address("100.72.0.2")],
    tailscale0: [address("100.64.10.1"), address("fd7a:115c:a1e0::1")],
    utun4: [address("8.8.4.4")], docker0: [address("1.1.1.1")], wg0: [address("1.0.0.1")],
    ppp1: [address("8.8.8.8"), address("9.9.9.9", true)],
  };
  expect(collectDevicePublicIps(snapshot)).toEqual(["8.8.8.8", "2606:4700:4700::1111"]);
  expect(selectDeviceNetworkIps(fallbackNetworkInterfaces("linux", snapshot))).toEqual([
    "192.168.10.2", "100.64.10.1", "fd7a:115c:a1e0::1",
  ]);
  expect(hasSystemTailscaleInterface({ eth0: snapshot.eth0, utun4: snapshot.utun4, ppp0: [address("100.128.0.1")],
    lo: [address("100.64.10.1", true), address("fd7a:115c:a1e0::1", true)] })).toBe(false);
  expect(hasSystemTailscaleInterface({ tailscale0: [address("100.64.10.1")] })).toBe(true);
  expect(hasSystemTailscaleInterface({ utun7: [address("fd7a:115c:a1e0::1")] })).toBe(true);
});

const hello = Buffer.from([0x16, 0x03, 0x03, 0x00, 0x08, 0x01]);
const initialWindow = 128 * 1024;
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

// push() is input from the TCP client. _write() captures bytes sent back to it.
class MemoryClient extends Duplex {
  readonly remoteAddress = "::ffff:192.0.2.17";
  readonly output: Buffer[] = [];
  blockWrites = false;
  private pendingWrite?: () => void;
  constructor() {
    super({ allowHalfOpen: true, writableHighWaterMark: RELAY_MAX_FRAME_PAYLOAD_BYTES });
    this.pause();
  }
  _read() {}
  _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.output.push(Buffer.from(chunk));
    if (this.blockWrites) this.pendingWrite = done;
    else done();
  }
  resumeWrites() {
    this.blockWrites = false;
    const done = this.pendingWrite;
    this.pendingWrite = undefined;
    done?.();
  }
  setKeepAlive() { return this; }
  setTimeout() { return this; }
  asSocket() { return this as unknown as Socket; }
}

function mockListener() {
  let port = 0;
  const server = Object.assign(new EventEmitter(), { listening: false });
  const listen = vi.fn((options: { port: number }, ready: () => void) => {
    port = options.port;
    server.listening = true;
    ready();
    return server;
  });
  Object.assign(server, {
    listen, address: () => ({ family: "IPv4", address: "0.0.0.0", port }),
    close(done?: () => void) { server.listening = false; server.emit("close"); done?.(); },
  });
  createServer.mockImplementation((_options, accept) => { server.on("connection", accept); return server; });
  return { server, listen };
}

it("binds on request and hands a split ClientHello and coalesced bytes to the active route once", async () => {
  const { server, listen } = mockListener();
  const ingress = new PublicIngressManager();
  cleanup.push(() => ingress.stop());
  const handler = vi.fn<(incoming: PublicIngressConnection) => void>();
  await ingress.setRelayHandler(handler, { maxPerIpConnections: 1 });
  expect(createServer).not.toHaveBeenCalled();
  await ingress.ensureListening(7790);
  expect(listen.mock.calls[0]?.[0]).toMatchObject({ port: 7790 });

  const invalid = new MemoryClient();
  server.emit("connection", invalid);
  invalid.push(Buffer.from("plain!"));
  await vi.waitFor(() => expect(invalid.destroyed).toBe(true));
  const client = new MemoryClient();
  server.emit("connection", client);
  client.push(hello.subarray(0, 3));
  await turn();
  expect(handler).not.toHaveBeenCalled();
  const overQuota = new MemoryClient();
  server.emit("connection", overQuota);
  expect(overQuota.destroyed).toBe(true);
  const successor = vi.fn<(incoming: PublicIngressConnection) => void>();
  await ingress.setRelayHandler(successor);
  const tail = Buffer.from("coalesced bytes");
  client.push(Buffer.concat([hello.subarray(3), tail]));
  await vi.waitFor(() => expect(successor).toHaveBeenCalledOnce());
  expect(handler).not.toHaveBeenCalled();
  const incoming = successor.mock.calls[0]![0];
  expect(incoming.clientSocket).toBe(client);
  expect(incoming.remoteKey).toBe("192.0.2.17");
  expect(incoming.initialBuffer).toEqual(Buffer.concat([hello, tail]));
  expect(client.isPaused()).toBe(true);
  client.push(Buffer.from("later"));
  await turn();
  expect(successor).toHaveBeenCalledOnce();
  expect(client.read()).toEqual(Buffer.from("later"));
});

it("keeps the current ingress accepting traffic if the proposed port is in use", async () => {
  const { server } = mockListener();
  const ingress = new PublicIngressManager();
  cleanup.push(() => ingress.stop());
  const current = vi.fn();
  await ingress.setRelayHandler(current, { listenPort: 7790 });
  const busy = new EventEmitter();
  const collision = Object.assign(new Error("Port occupied"), { code: "EADDRINUSE" });
  createServer.mockReturnValueOnce(Object.assign(busy, { listen: () => busy.emit("error", collision) }));
  await expect(ingress.setRelayHandler(vi.fn(), { listenPort: 7791 })).rejects.toMatchObject({ code: "public_port_in_use" });
  expect(ingress.listenPort).toBe(7790);
  const client = new MemoryClient();
  server.emit("connection", client);
  client.push(hello);
  await vi.waitFor(() => expect(current).toHaveBeenCalledOnce());
});

it("releases an idle listener while preserving a successor's pending or active route", async () => {
  const { listen } = mockListener();
  const ingress = new PublicIngressManager();
  cleanup.push(() => ingress.stop());
  await ingress.releaseIdleListener();
  expect(listen).not.toHaveBeenCalled();
  await ingress.setLocalHubTarget({ port: 7791, listenPort: 7790, expectedSpkiSHA256: "a".repeat(64) });
  await ingress.releaseIdleListener();
  expect(ingress.mode).toBe("local-hub");
  ingress.clearLocalHubTarget();

  const release = ingress.releaseIdleListener();
  const relay = vi.fn();
  const handoff = ingress.setRelayHandler(relay, { listenPort: 7790 });
  ingress.clearLocalHubTarget();
  await Promise.all([release, handoff]);
  await ingress.releaseIdleListener();
  expect(ingress.ownsRelayHandler(relay)).toBe(true);
  expect(ingress.listenPort).toBe(7790);
  expect(listen).toHaveBeenCalledOnce();

  ingress.clearTarget(relay);
  await ingress.releaseIdleListener();
  expect(ingress.isListening()).toBe(false);
});

class MemoryTunnel extends EventEmitter {
  readonly OPEN = WebSocket.OPEN;
  readonly protocol = KULO_RELAY_SUBPROTOCOL;
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: RelayFrame[] = [];
  send(bytes: Uint8Array, options?: { binary?: boolean; compress?: boolean } | (() => void), done?: () => void) {
    this.sent.push(decodeRelayFrame(Buffer.from(bytes)));
    const callback = typeof options === "function" ? options : done;
    if (callback) queueMicrotask(callback);
  }
  receive(type: Frame, connId: number, payload: Uint8Array = Buffer.alloc(0)) {
    this.emit("message", Buffer.from(encodeRelayFrame({ type, connId, payload })), true);
  }
  frames(type: Frame, connId?: number) {
    return this.sent.filter((frame) => frame.type === type && (connId === undefined || frame.connId === connId));
  }
  openId(index = 0) {
    return vi.waitFor(() => {
      const open = this.frames(Frame.OPEN)[index];
      if (!open) throw new Error(`Waiting for OPEN on stream ${index + 1}`);
      expect(decodeRelayUint32(open.payload)).toBe(initialWindow);
      return open.connId;
    });
  }
  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1000, Buffer.alloc(0));
  }
  terminate() { this.close(); }
}

function fixture() {
  const wire = new MemoryTunnel();
  const mux = new RelayMux(wire as unknown as WebSocket);
  cleanup.push(() => mux.close());
  const accept = (initialBuffer = hello) => {
    const client = new MemoryClient();
    const released = vi.fn();
    let active = true;
    const release = () => {
      if (!client.closed || !active) return;
      active = false;
      released();
    };
    client.once("close", release);
    mux.accept({ clientSocket: client.asSocket(), initialBuffer, remoteKey: client.remoteAddress, release });
    return { client, released };
  };
  return { wire, mux, accept };
}

describe("Env relay multiplexing", () => {
  it("waits for OPEN_OK, sends the sniffed bytes first and drains queued DATA before FIN", async () => {
    const { wire, accept } = fixture();
    const initial = Buffer.concat([hello, Buffer.from("already read")]);
    const { client, released } = accept(initial);
    const body = Buffer.alloc(initialWindow + 19, 0xd3);
    const stream = Buffer.concat([initial, body]);
    client.push(body);
    client.push(null);
    const id = await wire.openId();
    expect(wire.frames(Frame.DATA)).toHaveLength(0);
    wire.receive(Frame.OPEN_OK, id, encodeRelayUint32(initialWindow));
    const sent = () => Buffer.concat(wire.frames(Frame.DATA, id).map(({ payload }) => payload));
    await vi.waitFor(() => expect(sent().length).toBe(initialWindow));
    expect(sent().equals(stream.subarray(0, initialWindow))).toBe(true);
    expect(wire.frames(Frame.DATA, id).every(({ payload }) => payload.length <= RELAY_MAX_FRAME_PAYLOAD_BYTES)).toBe(true);
    expect(wire.frames(Frame.FIN, id)).toHaveLength(0);

    wire.receive(Frame.WINDOW_UPDATE, id, encodeRelayUint32(7));
    await vi.waitFor(() => expect(sent().length).toBe(initialWindow + 7));
    expect(wire.frames(Frame.FIN, id)).toHaveLength(0);
    wire.receive(Frame.WINDOW_UPDATE, id, encodeRelayUint32(stream.length - initialWindow - 7));
    await vi.waitFor(() => expect(wire.frames(Frame.FIN, id)).toHaveLength(1));
    expect(sent().equals(stream)).toBe(true);
    expect(wire.sent.at(-1)?.type).toBe(Frame.FIN);

    client.blockWrites = true;
    wire.receive(Frame.DATA, id, Buffer.from("last reply"));
    wire.receive(Frame.FIN, id);
    await turn();
    expect(client.destroyed).toBe(false);
    client.resumeWrites();
    await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());
    expect(Buffer.concat(client.output).toString()).toBe("last reply");
  });

  it("keeps control traffic moving at the tunnel high water mark and shares DATA turns across streams", async () => {
    const { wire, accept } = fixture();
    wire.bufferedAmount = 512 * 1024;
    const first = accept();
    const second = accept();
    const [a, b] = await Promise.all([wire.openId(), wire.openId(1)]);
    for (const id of [a, b]) wire.receive(Frame.OPEN_OK, id, encodeRelayUint32(initialWindow));
    const bulk = Buffer.alloc(4 * RELAY_MAX_FRAME_PAYLOAD_BYTES);
    first.client.push(bulk);
    second.client.push(Buffer.from("small stream"));
    wire.receive(Frame.PING, 0, encodeRelayUint32(77));
    await vi.waitFor(() => expect(wire.frames(Frame.PONG, 0).map(({ payload }) => decodeRelayUint32(payload))).toEqual([77]));
    expect(wire.frames(Frame.DATA)).toHaveLength(0);

    wire.bufferedAmount = 0;
    await vi.waitFor(() => expect(wire.frames(Frame.DATA, a).reduce((n, f) => n + f.payload.length, 0)).toBe(hello.length + bulk.length));
    const order = wire.frames(Frame.DATA).map(({ connId }) => connId);
    expect(order.indexOf(b)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(b)).toBeLessThan(order.lastIndexOf(a));
    await vi.waitFor(() => expect(Buffer.concat(wire.frames(Frame.DATA, b).map(({ payload }) => payload)))
      .toEqual(Buffer.concat([hello, Buffer.from("small stream")])));
  });

  it("grants low-window credit and waits for a stalled client to drain without delaying another stream", async () => {
    const { wire, accept } = fixture();
    const slow = accept().client;
    const fast = accept().client;
    const [a, b] = await Promise.all([wire.openId(), wire.openId(1)]);
    for (const id of [a, b]) wire.receive(Frame.OPEN_OK, id, encodeRelayUint32(initialWindow));
    const frame = Buffer.alloc(RELAY_MAX_FRAME_PAYLOAD_BYTES, 0xab);
    const first = Buffer.from("a");
    wire.receive(Frame.DATA, a, first);
    slow.blockWrites = true;
    wire.receive(Frame.DATA, a, frame);
    wire.receive(Frame.DATA, a, frame);
    wire.receive(Frame.DATA, b, Buffer.from("independent"));
    await vi.waitFor(() => expect(Buffer.concat(fast.output).toString()).toBe("independent"));
    expect(wire.frames(Frame.WINDOW_UPDATE, a)).toHaveLength(0);
    for (let i = 2; i < 6; i++) wire.receive(Frame.DATA, a, frame);
    const grants = () => wire.frames(Frame.WINDOW_UPDATE, a).map(({ payload }) => decodeRelayUint32(payload));
    expect(grants()).toEqual([first.length]);
    slow.resumeWrites();
    await vi.waitFor(() => expect(grants().reduce((sum, n) => sum + n, 0)).toBe(first.length + 6 * frame.length));
    expect(Buffer.concat(slow.output).equals(Buffer.concat([first, ...Array<Buffer>(6).fill(frame)]))).toBe(true);
  });

  it("reaps unacknowledged opens after 5 seconds and one-sided FINs after 15 seconds", async () => {
    fakeClock();
    const { wire, accept } = fixture();
    const openDeadline = Date.now() + 5_000;
    const waiting = accept().client;
    const halfClosed = accept().client;
    const [a, b] = await Promise.all([wire.openId(), wire.openId(1)]);
    wire.receive(Frame.OPEN_OK, b, encodeRelayUint32(initialWindow));
    const halfClosedDeadline = Date.now() + 15_000;
    wire.receive(Frame.FIN, b);
    await vi.advanceTimersByTimeAsync(openDeadline - Date.now() - 1);
    expect(waiting.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(waiting.destroyed).toBe(true);
    expect(wire.frames(Frame.RST, a).map(({ payload }) => decodeRelayUint32(payload))).toEqual([4]);
    wire.receive(Frame.OPEN_OK, a, encodeRelayUint32(initialWindow));
    await vi.advanceTimersByTimeAsync(halfClosedDeadline - Date.now() - 1);
    expect(halfClosed.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(halfClosed.destroyed).toBe(true);
    expect(wire.frames(Frame.RST, b).map(({ payload }) => decodeRelayUint32(payload))).toEqual([4]);
    expect(wire.frames(Frame.DATA, a)).toHaveLength(0);
    expect(wire.readyState).toBe(WebSocket.OPEN);
  });

  it("refreshes the silence deadline on DATA and releases each client once when the tunnel expires", async () => {
    fakeClock();
    const { wire, mux, accept } = fixture();
    const first = accept();
    const second = accept();
    const [a, b] = await Promise.all([wire.openId(), wire.openId(1)]);
    for (const id of [a, b]) wire.receive(Frame.OPEN_OK, id, encodeRelayUint32(initialWindow));
    await vi.advanceTimersByTimeAsync(10_000);
    wire.receive(Frame.DATA, a, Buffer.from("active"));
    await vi.advanceTimersByTimeAsync(19_999);
    expect(wire.frames(Frame.PING, 0)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(wire.frames(Frame.PING, 0)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(13_000);
    expect(first.client.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await turn();
    for (const { client, released } of [first, second]) {
      expect(client.destroyed).toBe(true);
      expect(released).toHaveBeenCalledOnce();
    }
    mux.close();
    wire.close();
    expect(first.released).toHaveBeenCalledOnce();
    expect(second.released).toHaveBeenCalledOnce();
  });
});

async function startRelay(directTargets: RelayDirectTarget[], leaseMs: number) {
  const { server, listen } = mockListener();
  const ingress = new PublicIngressManager();
  const reports: EnvRelayStatusReport[] = [];
  const pin = "a".repeat(64);
  const relay = new RelayServer({
    publicIngress: ingress, onStatusChange: (report) => reports.push(report),
    getWsRelayTarget: () => ({ url: "wss://hub.example.invalid/ws/relay", envToken: "test-env", deviceId: "env", spkiSHA256: pin }),
  });
  cleanup.push(() => relay.close());
  const leaseExpiresAt = Date.now() + leaseMs;
  await relay.applyConfig({
    configRevision: 1, enabled: true, listenPort: 7790, hubId: "hub", expectedSpkiSHA256: pin,
    leaseExpiresAt, directTargets, wsRelayPath: "/ws/relay", maxConnections: 8, maxPerIpConnections: 4,
  });
  const connectClient = (initial = hello) => {
    const client = new MemoryClient();
    server.emit("connection", client);
    client.push(initial);
    return client;
  };
  return { listen, ingress, relay, reports, leaseExpiresAt, connectClient };
}

it("keeps the relay serving through failed and pending local TLS checks, then transfers the same port", async () => {
  const wire = new MemoryTunnel();
  dialTunnel.mockReturnValue(wire);
  const { relay, ingress, listen, connectClient } = await startRelay([], 60_000);
  cleanup.push(() => ingress.stop());
  wire.emit("open");
  await relay.handOffToHub();
  const target = { port: 8443, listenPort: 7790, expectedSpkiSHA256: "b".repeat(64) };
  probe.mockRejectedValueOnce(new Error("Wrong SPKI"));
  await expect(ingress.setLocalHubTarget(target)).rejects.toThrow("Wrong SPKI");
  expect(ingress.mode).toBe("relay");
  let verified!: () => void;
  probe.mockImplementationOnce(() => new Promise<void>(resolve => { verified = resolve; }));
  const installing = ingress.setLocalHubTarget(target);
  await turn();
  const client = connectClient();
  const id = await wire.openId();
  wire.receive(Frame.OPEN_OK, id, encodeRelayUint32(initialWindow));
  expect(client.destroyed).toBe(false);
  verified();
  await installing;
  expect(probe).toHaveBeenCalledWith({ host: "127.0.0.1", port: 8443 }, target.expectedSpkiSHA256, expect.any(AbortSignal));
  expect(ingress.mode).toBe("local-hub");
  expect(ingress.listenPort).toBe(7790);
  expect(listen).toHaveBeenCalledOnce();
  expect(wire.readyState).toBe(WebSocket.CLOSED);
  expect(client.destroyed).toBe(true);
});

it("withdraws an expired relay lease during promotion without releasing the host's port", async () => {
  fakeClock();
  const wire = new MemoryTunnel();
  dialTunnel.mockReturnValue(wire);
  const { relay, ingress, listen, connectClient } = await startRelay([], 3_000);
  cleanup.push(() => ingress.stop());
  await relay.handOffToHub();
  await vi.advanceTimersByTimeAsync(3_001);
  expect(ingress.mode).toBe("stopped");
  expect(ingress.isListening()).toBe(true);
  expect(connectClient().destroyed).toBe(true);
  await ingress.setLocalHubTarget({ port: 8443, listenPort: 7790, expectedSpkiSHA256: "b".repeat(64) });
  expect(ingress.mode).toBe("local-hub");
  expect(listen).toHaveBeenCalledOnce();
});

it("isolates reconnect epochs and drains established streams when their lease expires", async () => {
  fakeClock();
  const old = new MemoryTunnel();
  const next = new MemoryTunnel();
  dialTunnel.mockReturnValueOnce(old).mockReturnValueOnce(next);
  const { ingress, listen, reports, leaseExpiresAt, connectClient } = await startRelay([], 9_000);
  expect(dialTunnel).toHaveBeenCalledOnce();
  old.emit("open");
  const first = connectClient();
  const a = await old.openId();
  old.receive(Frame.OPEN_OK, a, encodeRelayUint32(initialWindow));
  old.close();
  await turn();
  expect(first.destroyed).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(dialTunnel).toHaveBeenCalledTimes(2);
  const epochs = dialTunnel.mock.calls.map(([, options]) => new Headers(options.headers).get("x-kulo-relay-epoch"));
  expect(epochs).toEqual([expect.any(String), expect.any(String)]);
  expect(epochs[1]).not.toBe(epochs[0]);
  next.emit("open");
  const second = connectClient();
  const b = await next.openId();
  expect(b).toBe(a);
  next.receive(Frame.OPEN_OK, b, encodeRelayUint32(initialWindow));
  old.receive(Frame.RST, a, encodeRelayUint32(2));
  next.receive(Frame.DATA, b, Buffer.from("new epoch"));
  expect(Buffer.concat(second.output).toString()).toBe("new epoch");
  expect(reports.at(-1)).toMatchObject({ state: "listening", backhaulMode: "ws-relay", activeConnections: 1 });
  expect(listen).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(leaseExpiresAt - Date.now());
  await turn();
  expect(reports.at(-1)).toMatchObject({ state: "stopped", activeConnections: 1 });
  expect(connectClient().destroyed).toBe(true);
  expect(second.destroyed).toBe(false);
  next.receive(Frame.DATA, b, Buffer.from(" tail"));
  expect(Buffer.concat(second.output).toString()).toBe("new epoch tail");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(second.destroyed).toBe(true);
  expect(ingress.isListening()).toBe(false);
  expect(reports.at(-1)).toMatchObject({ state: "stopped", activeConnections: 0 });
});

it("falls back after consecutive direct dials fail and restores direct forwarding after a fresh pinned probe", async () => {
  fakeClock();
  const hub = { host: "192.168.10.2", port: 8443, transport: "lan" as const };
  const wire = new MemoryTunnel();
  dialTunnel.mockReturnValue(wire);
  probe.mockResolvedValue(undefined);
  const upstream: MemoryClient[] = [];
  dialTcp.mockImplementation(() => {
    const socket = new MemoryClient();
    upstream.push(socket);
    return socket.asSocket();
  });
  const { reports, connectClient } = await startRelay([hub], 90_000);
  expect(probe.mock.calls[0]?.slice(0, 2)).toEqual([expect.objectContaining({ host: hub.host, port: hub.port }), "a".repeat(64)]);
  expect(reports.at(-1)?.backhaulMode).toBe("direct-tcp");
  const failDial = async () => {
    const index = upstream.length;
    connectClient();
    await turn();
    expect(upstream).toHaveLength(index + 1);
    upstream[index]!.emit("error", new Error("Direct dial failed"));
    await turn();
  };
  await failDial();
  expect(reports.at(-1)?.backhaulMode).toBe("direct-tcp");
  const recoveryAt = Date.now() + 30_000;
  await failDial();
  expect(dialTunnel).toHaveBeenCalledOnce();
  wire.emit("open");
  expect(reports.at(-1)?.backhaulMode).toBe("ws-relay");
  const [a, b] = await Promise.all([wire.openId(), wire.openId(1)]);
  for (const id of [a, b]) wire.receive(Frame.OPEN_OK, id, encodeRelayUint32(initialWindow));
  await vi.waitFor(() => expect(wire.frames(Frame.DATA).map(({ payload }) => Buffer.from(payload))).toEqual([hello, hello]));
  expect(upstream.every((socket) => socket.output.length === 0)).toBe(true);

  await vi.advanceTimersByTimeAsync(recoveryAt - Date.now());
  expect(probe).toHaveBeenCalledTimes(2);
  expect(reports.at(-1)?.backhaulMode).toBe("direct-tcp");
  const prefix = Buffer.concat([hello, Buffer.alloc(RELAY_MAX_FRAME_PAYLOAD_BYTES - hello.length)]);
  const client = connectClient(prefix);
  await turn();
  const recovered = upstream[2]!;
  recovered.blockWrites = true;
  const later = Buffer.from("after ClientHello");
  client.push(later);
  recovered.emit("connect");
  await turn();
  expect(recovered.output).toEqual([prefix]);
  expect(client.readableLength).toBe(later.length);
  recovered.resumeWrites();
  await turn();
  expect(Buffer.concat(recovered.output).equals(Buffer.concat([prefix, later]))).toBe(true);
});
