import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { Duplex } from "node:stream";
import {
  KULO_RELAY_SUBPROTOCOL, PUBLIC_RELAY_CAPABILITY, RELAY_MAX_FRAME_PAYLOAD_BYTES as MAX_F,
  RelayFrameType as F, decodeRelayFrame, decodeRelayUint32 as r32, encodeRelayFrame, encodeRelayUint32 as u32,
  type DevicePeerConfig, type EnvRelayStatusReport, type EnvToHubControlMessage,
  type HubPublicProbeRequest, type HubRelayConfigDirective, type HubToEnvControlMessage,
  type RelayDirectTarget, type RelayFrame,
} from "@kulo/protocol";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probePublicEndpoint } from "../packages/env/src/agent-transport.js";
import { EnvManager } from "../packages/env/src/bridge.js";
import {
  collectDevicePublicIps, fallbackNetworkInterfaces, hasSystemTailscaleInterface, selectDeviceNetworkIps,
} from "../packages/env/src/device-network.js";
import { createPeerEndpointSelector } from "../packages/env/src/endpoint-selector.js";
import type { PinnedTlsOptions } from "../packages/env/src/pinned-tls.js";
import { PublicIngressManager, type PublicIngressConnection } from "../packages/env/src/public-ingress.js";
import { RelayMux } from "../packages/env/src/relay-mux.js";
import { RelayServer } from "../packages/env/src/relay-server.js";
import { registerCleanup } from "./helpers/temp-env.js";

const { createServer, dialTunnel, dialTcp, probe, lookup, pinnedFetch } = vi.hoisted(() => ({
  createServer: vi.fn(), dialTunnel: vi.fn(), dialTcp: vi.fn(), probe: vi.fn(), lookup: vi.fn(), pinnedFetch: vi.fn(),
}));
vi.mock("node:net", async (orig) => {
  const net = { ...(await orig<typeof import("node:net")>()), createServer, connect: dialTcp, createConnection: dialTcp };
  return { ...net, default: net };
});
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("ws", () => ({
  default: class {
    static OPEN = 1;
    static CLOSED = 3;
    constructor() {
      throw new Error("Unexpected WS");
    }
  },
}));
vi.mock("../packages/env/src/pinned-tls.js", () => ({
  createPinnedWebSocket: dialTunnel, verifyPinnedTarget: probe, pinnedFetch,
}));
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

const hello = Buffer.from([0x16, 0x03, 0x03, 0x00, 0x08, 0x01]);
const win0 = 128 * 1024;
const turn = () => new Promise<void>((r) => setImmediate(r));
const adv = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const outStr = (c: MemClient) => Buffer.concat(c.output).toString();
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
const ifAddr = (address: string, internal = false): NetworkInterfaceInfo => ({
  address, internal, cidr: null, netmask: "", mac: "00:00:00:00:00:00",
  ...(address.includes(":") ? { family: "IPv6", scopeid: 0 } : { family: "IPv4" }),
}) as NetworkInterfaceInfo;

class MemClient extends Duplex {
  readonly remoteAddress = "::ffff:192.0.2.17";
  readonly output: Buffer[] = [];
  blockWrites = false;
  private done?: () => void;
  constructor() {
    super({ allowHalfOpen: true, writableHighWaterMark: MAX_F });
    this.pause();
  }
  _read() {}
  _write(chunk: Buffer, _e: BufferEncoding, cb: () => void) {
    this.output.push(Buffer.from(chunk));
    if (this.blockWrites) this.done = cb;
    else cb();
  }
  resumeWrites() {
    this.blockWrites = false;
    const cb = this.done;
    this.done = undefined;
    cb?.();
  }
  setKeepAlive() { return this; }
  setTimeout() { return this; }
  asSocket() { return this as unknown as Socket; }
}

class MemTunnel extends EventEmitter {
  readonly OPEN = WebSocket.OPEN;
  readonly protocol = KULO_RELAY_SUBPROTOCOL;
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: RelayFrame[] = [];
  send(bytes: Uint8Array, o?: { binary?: boolean; compress?: boolean } | (() => void), cb?: () => void) {
    this.sent.push(decodeRelayFrame(Buffer.from(bytes)));
    const done = typeof o === "function" ? o : cb;
    if (done) queueMicrotask(done);
  }
  rx(type: F, connId: number, payload: Uint8Array = Buffer.alloc(0)) {
    this.emit("message", Buffer.from(encodeRelayFrame({ type, connId, payload })), true);
  }
  frames(type: F, connId?: number) {
    return this.sent.filter((f) => f.type === type && (connId === undefined || f.connId === connId));
  }
  dataOf(connId?: number) { return Buffer.concat(this.frames(F.DATA, connId).map((f) => f.payload)); }
  openId(i = 0) {
    return vi.waitFor(() => {
      const o = this.frames(F.OPEN)[i];
      if (!o) throw new Error(`OPEN ${i}`);
      expect(r32(o.payload)).toBe(win0);
      return o.connId;
    });
  }
  async openOk(n = 1) {
    const ids = await Promise.all(Array.from({ length: n }, (_, i) => this.openId(i)));
    ids.forEach((id) => this.rx(F.OPEN_OK, id, u32(win0)));
    return ids;
  }
  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1000, Buffer.alloc(0));
  }
  terminate() { this.close(); }
}

class MemEnvWs extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly frames: HubToEnvControlMessage[] = [];
  send(d: string) { this.frames.push(JSON.parse(d)); }
  close(code: number) {
    this.readyState = 3;
    this.emit("close", code);
  }
  rx(m: EnvToHubControlMessage) { this.emit("message", Buffer.from(JSON.stringify(m)), false); }
}

function mockListener() {
  let port = 0;
  const server = Object.assign(new EventEmitter(), { listening: false });
  const listen = vi.fn((o: { port: number }, ready: () => void) => {
    port = o.port;
    server.listening = true;
    ready();
    return server;
  });
  Object.assign(server, {
    listen, address: () => ({ family: "IPv4", address: "0.0.0.0", port }),
    close(done?: () => void) {
      server.listening = false;
      server.emit("close");
      done?.();
    },
  });
  createServer.mockImplementation((_o, accept) => server.on("connection", accept));
  return { server, listen };
}

function muxFix() {
  const wire = new MemTunnel();
  const mux = new RelayMux(wire as unknown as WebSocket);
  registerCleanup(() => mux.close());
  const accept = (initialBuffer = hello) => {
    const client = new MemClient();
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

async function startRelay(directTargets: RelayDirectTarget[], leaseMs: number) {
  const { server, listen } = mockListener();
  const ingress = new PublicIngressManager();
  registerCleanup(() => ingress.stop());
  const reports: EnvRelayStatusReport[] = [];
  const pin = "a".repeat(64);
  const relay = new RelayServer({
    publicIngress: ingress, onStatusChange: (r) => reports.push(r),
    getWsRelayTarget: () => ({ url: "wss://hub.example.invalid/ws/relay", envToken: "test-env", deviceId: "env", spkiSHA256: pin }),
  });
  registerCleanup(() => relay.close());
  const leaseExpiresAt = Date.now() + leaseMs;
  await relay.applyConfig({
    configRevision: 1, enabled: true, listenPort: 7790, hubId: "hub", expectedSpkiSHA256: pin,
    leaseExpiresAt, directTargets, wsRelayPath: "/ws/relay", maxConnections: 8, maxPerIpConnections: 4,
  });
  const dial = (buf = hello) => {
    const c = new MemClient();
    server.emit("connection", c);
    c.push(buf);
    return c;
  };
  return { listen, ingress, relay, reports, leaseExpiresAt, dial };
}

describe("public ingress, relay mux, and relay server", () => {
  it("discovers PPPoE IPs, handles split ClientHello/quota/EADDRINUSE/idle handoff", async () => {
    const snap = {
      eth0: [ifAddr("192.168.10.2"), ifAddr("127.0.0.1", true)],
      ppp0: [ifAddr("8.8.8.8"), ifAddr("2606:4700:4700::1111"), ifAddr("100.72.0.2")],
      tailscale0: [ifAddr("100.64.10.1"), ifAddr("fd7a:115c:a1e0::1")], utun4: [ifAddr("8.8.4.4")],
      docker0: [ifAddr("1.1.1.1")], wg0: [ifAddr("1.0.0.1")], ppp1: [ifAddr("8.8.8.8"), ifAddr("9.9.9.9", true)],
    };
    const noTs = {
      eth0: snap.eth0, utun4: snap.utun4, ppp0: [ifAddr("100.128.0.1")],
      lo: [ifAddr("100.64.10.1", true), ifAddr("fd7a:115c:a1e0::1", true)],
    };
    expect([
      collectDevicePublicIps(snap), selectDeviceNetworkIps(fallbackNetworkInterfaces("linux", snap)),
      hasSystemTailscaleInterface(noTs), hasSystemTailscaleInterface({ tailscale0: [ifAddr("100.64.10.1")] }),
      hasSystemTailscaleInterface({ utun7: [ifAddr("fd7a:115c:a1e0::1")] }),
    ]).toEqual([["8.8.8.8", "2606:4700:4700::1111"], ["192.168.10.2", "100.64.10.1", "fd7a:115c:a1e0::1"], false, true, true]);

    const { server, listen } = mockListener();
    const ing = new PublicIngressManager();
    registerCleanup(() => ing.stop());
    const [h1, h2] = [vi.fn<(i: PublicIngressConnection) => void>(), vi.fn<(i: PublicIngressConnection) => void>()];
    await ing.setRelayHandler(h1, { maxPerIpConnections: 1 });
    expect(createServer).not.toHaveBeenCalled();
    await ing.ensureListening(7790);
    expect(listen.mock.calls[0]?.[0]).toMatchObject({ port: 7790 });

    const push = (buf?: Buffer) => {
      const s = new MemClient();
      server.emit("connection", s);
      if (buf) s.push(buf);
      return s;
    };
    const bad = push(Buffer.from("plain!"));
    await vi.waitFor(() => expect(bad.destroyed).toBe(true));

    const c = push(hello.subarray(0, 3));
    await turn();
    expect([h1.mock.calls.length, push().destroyed]).toEqual([0, true]);

    await ing.setRelayHandler(h2);
    const tail = Buffer.from("coalesced bytes");
    c.push(Buffer.concat([hello.subarray(3), tail]));
    await vi.waitFor(() => expect(h2).toHaveBeenCalledOnce());
    const inc = h2.mock.calls[0]![0];
    expect([h1.mock.calls.length, inc.clientSocket, inc.remoteKey, inc.initialBuffer, c.isPaused()])
      .toEqual([0, c, "192.0.2.17", Buffer.concat([hello, tail]), true]);
    c.push(Buffer.from("later"));
    await turn();
    expect([h2.mock.calls.length, c.read()]).toEqual([1, Buffer.from("later")]);
    c.destroy();
    await turn();
    inc.release();

    const busy = new EventEmitter();
    createServer.mockReturnValueOnce(Object.assign(busy, {
      listen: () => busy.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" })),
    }));
    await expect(ing.setRelayHandler(vi.fn(), { listenPort: 7791 })).rejects.toMatchObject({ code: "public_port_in_use" });
    expect(ing.listenPort).toBe(7790);
    push(hello);
    await vi.waitFor(() => expect(h2).toHaveBeenCalledTimes(2));

    const l2 = mockListener().listen;
    const ing2 = new PublicIngressManager();
    registerCleanup(() => ing2.stop());
    await ing2.releaseIdleListener();
    expect(l2).not.toHaveBeenCalled();
    await ing2.setLocalHubTarget({ port: 7791, listenPort: 7790, expectedSpkiSHA256: "a".repeat(64) });
    await ing2.releaseIdleListener();
    expect(ing2.mode).toBe("local-hub");
    ing2.clearLocalHubTarget();
    const relayFn = vi.fn();
    const rel = ing2.releaseIdleListener();
    const handoff = ing2.setRelayHandler(relayFn, { listenPort: 7790 });
    ing2.clearLocalHubTarget();
    await Promise.all([rel, handoff]);
    await ing2.releaseIdleListener();
    expect([ing2.ownsRelayHandler(relayFn), ing2.listenPort, l2.mock.calls.length]).toEqual([true, 7790, 1]);
    ing2.clearTarget(relayFn);
    await ing2.releaseIdleListener();
    expect(ing2.isListening()).toBe(false);
  });

  it("multiplexes streams with flow control, high-water priority, isolation, and timers", async () => {
    const f1 = muxFix();
    const init = Buffer.concat([hello, Buffer.from("already read")]);
    const { client, released } = f1.accept(init);
    const body = Buffer.alloc(win0 + 19, 0xd3);
    const all = Buffer.concat([init, body]);
    client.push(body);
    client.push(null);
    const id = await f1.wire.openId();
    expect(f1.wire.frames(F.DATA)).toHaveLength(0);
    f1.wire.rx(F.OPEN_OK, id, u32(win0));
    await vi.waitFor(() => expect(f1.wire.dataOf(id).length).toBe(win0));
    expect([
      f1.wire.dataOf(id).equals(all.subarray(0, win0)),
      f1.wire.frames(F.DATA, id).every((f) => f.payload.length <= MAX_F),
      f1.wire.frames(F.FIN, id).length,
    ]).toEqual([true, true, 0]);
    f1.wire.rx(F.WINDOW_UPDATE, id, u32(7));
    await vi.waitFor(() => expect(f1.wire.dataOf(id).length).toBe(win0 + 7));
    expect(f1.wire.frames(F.FIN, id)).toHaveLength(0);
    f1.wire.rx(F.WINDOW_UPDATE, id, u32(all.length - win0 - 7));
    await vi.waitFor(() => expect(f1.wire.frames(F.FIN, id)).toHaveLength(1));
    expect([f1.wire.dataOf(id).equals(all), f1.wire.sent.at(-1)?.type]).toEqual([true, F.FIN]);
    client.blockWrites = true;
    f1.wire.rx(F.DATA, id, Buffer.from("last reply"));
    f1.wire.rx(F.FIN, id);
    await turn();
    expect(client.destroyed).toBe(false);
    client.resumeWrites();
    await vi.waitFor(() => expect(released).toHaveBeenCalledOnce());
    expect(outStr(client)).toBe("last reply");

    const f2 = muxFix();
    f2.wire.bufferedAmount = 512 * 1024;
    const [s1, s2] = [f2.accept(), f2.accept()];
    const [a, b] = (await f2.wire.openOk(2)) as [number, number];
    const bulk = Buffer.alloc(4 * MAX_F);
    s1.client.push(bulk);
    s2.client.push(Buffer.from("small stream"));
    f2.wire.rx(F.PING, 0, u32(77));
    await vi.waitFor(() => expect(f2.wire.frames(F.PONG, 0).map((f) => r32(f.payload))).toEqual([77]));
    expect(f2.wire.frames(F.DATA)).toHaveLength(0);
    f2.wire.bufferedAmount = 0;
    await vi.waitFor(() => expect(f2.wire.dataOf(a).length).toBe(hello.length + bulk.length));
    const ord = f2.wire.frames(F.DATA).map((f) => f.connId);
    expect([ord.indexOf(b) >= 0, ord.indexOf(b) < ord.lastIndexOf(a)]).toEqual([true, true]);
    await vi.waitFor(() => expect(f2.wire.dataOf(b)).toEqual(Buffer.concat([hello, Buffer.from("small stream")])));

    const f3 = muxFix();
    const [slow, fast] = [f3.accept().client, f3.accept().client];
    const [cA, cB] = (await f3.wire.openOk(2)) as [number, number];
    const blk = Buffer.alloc(MAX_F, 0xab);
    const one = Buffer.from("a");
    f3.wire.rx(F.DATA, cA, one);
    slow.blockWrites = true;
    for (let i = 0; i < 2; i++) f3.wire.rx(F.DATA, cA, blk);
    f3.wire.rx(F.DATA, cB, Buffer.from("independent"));
    await vi.waitFor(() => expect(outStr(fast)).toBe("independent"));
    expect(f3.wire.frames(F.WINDOW_UPDATE, cA)).toHaveLength(0);
    for (let i = 2; i < 6; i++) f3.wire.rx(F.DATA, cA, blk);
    const grants = () => f3.wire.frames(F.WINDOW_UPDATE, cA).map((f) => r32(f.payload));
    expect(grants()).toEqual([1]);
    slow.resumeWrites();
    await vi.waitFor(() => expect(grants().reduce((s, n) => s + n, 0)).toBe(1 + 6 * blk.length));
    expect(Buffer.concat(slow.output).equals(Buffer.concat([one, ...Array<Buffer>(6).fill(blk)]))).toBe(true);

    fakeClock();
    const f4 = muxFix();
    const [openAt, waitC, halfC] = [Date.now() + 5_000, f4.accept().client, f4.accept().client];
    const [tA, tB] = await Promise.all([f4.wire.openId(), f4.wire.openId(1)]);
    f4.wire.rx(F.OPEN_OK, tB, u32(win0));
    const halfAt = Date.now() + 15_000;
    f4.wire.rx(F.FIN, tB);
    await adv(openAt - Date.now() - 1);
    expect(waitC.destroyed).toBe(false);
    await adv(1);
    expect([waitC.destroyed, f4.wire.frames(F.RST, tA).map((f) => r32(f.payload))]).toEqual([true, [4]]);
    f4.wire.rx(F.OPEN_OK, tA, u32(win0));
    await adv(halfAt - Date.now() - 1);
    expect(halfC.destroyed).toBe(false);
    await adv(1);
    expect([halfC.destroyed, f4.wire.frames(F.RST, tB).map((f) => r32(f.payload)), f4.wire.frames(F.DATA, tA).length, f4.wire.readyState])
      .toEqual([true, [4], 0, WebSocket.OPEN]);

    const f5 = muxFix();
    const [p1, p2] = [f5.accept(), f5.accept()];
    const [x] = (await f5.wire.openOk(2)) as [number, number];
    await adv(10_000);
    f5.wire.rx(F.DATA, x, Buffer.from("active"));
    await adv(19_999);
    expect(f5.wire.frames(F.PING, 0)).toHaveLength(0);
    await adv(1_001);
    expect(f5.wire.frames(F.PING, 0)).toHaveLength(1);
    await adv(13_000);
    expect(p1.client.destroyed).toBe(false);
    await adv(2_000);
    await turn();
    f5.mux.close();
    f5.wire.close();
    expect([p1.client.destroyed, p2.client.destroyed, p1.released.mock.calls.length, p2.released.mock.calls.length])
      .toEqual([true, true, 1, 1]);
  });

  it("transfers port on promotion, isolates epochs/leases, and falls back/recovers direct TCP", async () => {
    const wire = new MemTunnel();
    dialTunnel.mockReturnValue(wire);
    const r1 = await startRelay([], 60_000);
    wire.emit("open");
    await r1.relay.handOffToHub();
    const target = { port: 8443, listenPort: 7790, expectedSpkiSHA256: "b".repeat(64) };
    probe.mockRejectedValueOnce(new Error("Wrong SPKI"));
    await expect(r1.ingress.setLocalHubTarget(target)).rejects.toThrow("Wrong SPKI");
    expect(r1.ingress.mode).toBe("relay");
    let okTls!: () => void;
    probe.mockImplementationOnce(() => new Promise<void>((r) => (okTls = r)));
    const inst = r1.ingress.setLocalHubTarget(target);
    await turn();
    const c = r1.dial();
    await wire.openOk();
    expect(c.destroyed).toBe(false);
    okTls();
    await inst;
    expect(probe).toHaveBeenCalledWith({ host: "127.0.0.1", port: 8443 }, target.expectedSpkiSHA256, expect.any(AbortSignal));
    expect([r1.ingress.mode, r1.ingress.listenPort, r1.listen.mock.calls.length, wire.readyState, c.destroyed])
      .toEqual(["local-hub", 7790, 1, WebSocket.CLOSED, true]);
    await r1.relay.close();
    await r1.ingress.stop();

    fakeClock();
    dialTunnel.mockReset().mockReturnValue(new MemTunnel());
    const r2 = await startRelay([], 3_000);
    await r2.relay.handOffToHub();
    await adv(3_001);
    expect([r2.ingress.mode, r2.ingress.isListening(), r2.dial().destroyed]).toEqual(["stopped", true, true]);
    await r2.ingress.setLocalHubTarget(target);
    expect([r2.ingress.mode, r2.listen.mock.calls.length]).toEqual(["local-hub", 1]);
    await r2.relay.close();
    await r2.ingress.stop();

    const [old, next] = [new MemTunnel(), new MemTunnel()];
    dialTunnel.mockReset().mockReturnValueOnce(old).mockReturnValueOnce(next);
    const r3 = await startRelay([], 9_000);
    old.emit("open");
    const c1 = r3.dial();
    const [a] = (await old.openOk()) as [number];
    old.close();
    await turn();
    expect(c1.destroyed).toBe(true);
    await adv(1_000);
    const epochs = dialTunnel.mock.calls.map(([, o]) => new Headers(o.headers).get("x-kulo-relay-epoch"));
    expect([dialTunnel.mock.calls.length, Boolean(epochs[0]), Boolean(epochs[1]), epochs[1] !== epochs[0]])
      .toEqual([2, true, true, true]);
    next.emit("open");
    const c2 = r3.dial();
    const [b] = (await next.openOk()) as [number];
    old.rx(F.RST, a, u32(2));
    next.rx(F.DATA, b, Buffer.from("new epoch"));
    expect([b, outStr(c2)]).toEqual([a, "new epoch"]);
    expect(r3.reports.at(-1)).toMatchObject({ state: "listening", backhaulMode: "ws-relay", activeConnections: 1 });
    await adv(r3.leaseExpiresAt - Date.now());
    await turn();
    expect(r3.reports.at(-1)).toMatchObject({ state: "stopped", activeConnections: 1 });
    expect([r3.dial().destroyed, c2.destroyed]).toEqual([true, false]);
    next.rx(F.DATA, b, Buffer.from(" tail"));
    expect(outStr(c2)).toBe("new epoch tail");
    await adv(15_000);
    expect([c2.destroyed, r3.ingress.isListening(), r3.reports.at(-1)?.activeConnections]).toEqual([true, false, 0]);
    await r3.relay.close();

    const w4 = new MemTunnel();
    dialTunnel.mockReset().mockReturnValue(w4);
    probe.mockReset().mockResolvedValue(undefined);
    const up: MemClient[] = [];
    dialTcp.mockImplementation(() => {
      const s = new MemClient();
      up.push(s);
      return s.asSocket();
    });
    const hub = { host: "192.168.10.2", port: 8443, transport: "lan" as const };
    const r4 = await startRelay([hub], 90_000);
    expect(probe.mock.calls[0]?.slice(0, 2)).toEqual([expect.objectContaining({ host: hub.host, port: hub.port }), "a".repeat(64)]);
    const failDial = async () => {
      const i = up.length;
      r4.dial();
      await turn();
      up[i]!.emit("error", new Error("fail"));
      await turn();
    };
    await failDial();
    expect(r4.reports.at(-1)?.backhaulMode).toBe("direct-tcp");
    const recAt = Date.now() + 30_000;
    await failDial();
    w4.emit("open");
    expect([dialTunnel.mock.calls.length, r4.reports.at(-1)?.backhaulMode]).toEqual([1, "ws-relay"]);
    await w4.openOk(2);
    await vi.waitFor(() => expect(w4.frames(F.DATA).map((f) => Buffer.from(f.payload))).toEqual([hello, hello]));
    expect(up.every((s) => s.output.length === 0)).toBe(true);

    await adv(recAt - Date.now());
    expect([probe.mock.calls.length, r4.reports.at(-1)?.backhaulMode]).toEqual([2, "direct-tcp"]);
    const pfx = Buffer.concat([hello, Buffer.alloc(MAX_F - hello.length)]);
    const cli = r4.dial(pfx);
    await turn();
    const rec = up[2]!;
    rec.blockWrites = true;
    const later = Buffer.from("after ClientHello");
    cli.push(later);
    rec.emit("connect");
    await turn();
    expect([rec.output, cli.readableLength]).toEqual([[pfx], later.length]);
    rec.resumeWrites();
    await turn();
    expect(Buffer.concat(rec.output).equals(Buffer.concat([pfx, later]))).toBe(true);
  });
});

describe("public endpoint probe & EnvManager relay control", () => {
  const req: HubPublicProbeRequest = {
    requestId: "probe-1", configRevision: 2, hubId: "primary", origin: "https://edge.example:7790",
    probeNonce: "test-challenge", expectedSpkiSHA256: "ab".repeat(32), timeoutMs: 5_000,
  };
  const regEnv = (mgr: EnvManager, envId: string, publicIps: string[] = []): MemEnvWs => {
    const ws = new MemEnvWs();
    mgr.handleEnvWebSocket(ws as unknown as WebSocket);
    ws.rx({
      type: "env.register", envId, token: `test-${envId}`, name: envId, rootDir: "/work",
      platform: "linux", arch: "x64", capabilities: [PUBLIC_RELAY_CAPABILITY], publicIps,
    });
    return ws;
  };

  it("pins vetted DNS IP, blocks private/timeout DNS, excludes self-relay, and binds EnvManager probes", async () => {
    const sel: LookupAddress = { address: "2606:4700::1111", family: 6 };
    lookup.mockResolvedValue([sel, { address: "203.0.113.7", family: 4 }]);
    pinnedFetch.mockImplementation(async (url: URL, init: RequestInit, policy: PinnedTlsOptions) => {
      const h = new Headers(init.headers);
      const dial = vi.fn();
      policy.lookup!("edge.example", {}, dial);
      policy.lookup!("edge.example", { all: true }, dial);
      expect([url.href, h.get("X-Kulo-Hub-Id"), h.get("X-Kulo-Probe-Nonce"), policy.expectedSpkiSHA256])
        .toEqual(["https://edge.example:7790/api/mobile/info", req.hubId, req.probeNonce, req.expectedSpkiSHA256]);
      expect(dial).toHaveBeenNthCalledWith(1, null, sel.address, sel.family);
      expect(dial).toHaveBeenNthCalledWith(2, null, [sel]);
      return Response.json({ hubId: req.hubId, proofHmac: "challenge-proof" });
    });
    expect(await probePublicEndpoint(req)).toMatchObject({
      requestId: req.requestId, configRevision: req.configRevision, origin: req.origin,
      ok: true, proofHmac: "challenge-proof", resolvedIp: sel.address, addressFamily: "ipv6", rttMs: expect.any(Number),
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("edge.example", { all: true, verbatim: true });

    pinnedFetch.mockClear();
    lookup.mockResolvedValue([{ address: "203.0.113.7", family: 4 }, { address: "::ffff:127.0.0.1", family: 6 }]);
    expect([await probePublicEndpoint(req), pinnedFetch.mock.calls.length])
      .toEqual([expect.objectContaining({ ok: false, error: expect.any(String) }), 0]);

    vi.useFakeTimers();
    let finish!: (rows: LookupAddress[]) => void;
    lookup.mockReturnValue(new Promise<LookupAddress[]>((r) => (finish = r)));
    const timed = probePublicEndpoint(req);
    await adv(req.timeoutMs);
    expect(await timed).toMatchObject({ ok: false, error: expect.any(String) });
    finish([{ address: "203.0.113.7", family: 4 }]);
    await Promise.resolve();
    expect(pinnedFetch).not.toHaveBeenCalled();

    const [self, alt] = ["https://self.example:7790", "https://other.example:7790"];
    const selfRelay = { route: "relay" as const, origin: self, relayNodeId: "node" };
    const cfg: DevicePeerConfig = {
      version: 1, deviceId: "node", name: "Node", hubUrl: self, rootDir: "/workspace", clientToken: "", envToken: "",
      cluster: {
        version: 1, hubId: "group", primaryNodeId: "hub", preferredPrimaryNodeId: "hub", epoch: 1, updatedAt: 0,
        hubs: [{ nodeId: "hub", name: "Primary", role: "primary", priority: 1, online: true, urls: [self], mobile: { spkiSHA256: req.expectedSpkiSHA256, candidates: [selfRelay] } }],
      },
    };
    const eps = createPeerEndpointSelector({ config: cfg, activeHub: new URL(self) });
    expect([eps.relayControlTarget(), eps.currentPrimaryUrls()]).toEqual([undefined, []]);
    cfg.hubEndpoints = [selfRelay, { route: "relay", origin: alt, relayNodeId: "other" }];
    cfg.hubSpkiSHA256 = req.expectedSpkiSHA256;
    expect([eps.relayControlTarget(), eps.currentPrimaryUrls()]).toEqual([{ origin: alt, spkiSHA256: req.expectedSpkiSHA256 }, [alt]]);

    const mgr = new EnvManager({ hubId: req.hubId, envTokens: { target: "test-target", other: "test-other" } });
    registerCleanup(() => mgr.close());
    const rc: HubRelayConfigDirective = {
      configRevision: req.configRevision, enabled: true, listenPort: 7790, hubId: req.hubId,
      expectedSpkiSHA256: req.expectedSpkiSHA256, leaseExpiresAt: Date.now() + 300_000,
      directTargets: [], wsRelayPath: "/ws/relay", maxConnections: 8, maxPerIpConnections: 2,
    };
    const meta = { hubSpkiSHA256: req.expectedSpkiSHA256, hubEndpoints: [{ route: "relay" as const, origin: req.origin, relayNodeId: "target" }], relayConfig: rc };
    const onSt = vi.fn();
    mgr.setClusterHandlers({ getRegistrationPayload: () => meta, onRelayStatus: onSt });
    const ips = Array.from({ length: 129 }, (_, i) => `8.8.8.${i + 1}`);
    const [target, other] = [regEnv(mgr, "target", ips), regEnv(mgr, "other")];
    expect([mgr.getEnvDescriptor("target")?.publicIps, target.frames[0], mgr.sendRelayConfig("target", rc), target.frames.at(-1)])
      .toEqual([ips, expect.objectContaining({ type: "hub.registered", hubId: req.hubId, ...meta }), true, { type: "hub.relay_config", ...rc }]);
    const obs = { configRevision: 1, state: "listening" as const, activeConnections: 0 };
    target.rx({ type: "env.relay_status", ...obs });
    expect(onSt).toHaveBeenCalledExactlyOnceWith("target", obs);

    const p = mgr.requestPublicProbe("target", req);
    expect(target.frames.at(-1)).toEqual({ type: "hub.public_probe", ...req });
    const res = { requestId: req.requestId, configRevision: req.configRevision, origin: req.origin, ok: true, proofHmac: "proof" };
    const reply = { type: "env.public_probe_result" as const, ...res };
    other.rx({ ...reply, proofHmac: "wrong-peer" });
    for (const bad of [{ requestId: "other-id" }, { configRevision: 99 }, { origin: "https://other.example" }]) {
      target.rx({ ...reply, ...bad });
    }
    target.rx(reply);
    await expect(p).resolves.toEqual(res);

    const exp = expect(mgr.requestPublicProbe("target", { ...req, timeoutMs: 43 })).rejects.toThrow(/timed out/i);
    await adv(43);
    await exp;
    const rep = expect(mgr.requestPublicProbe("target", req)).rejects.toThrow(/replaced/i);
    const cur = regEnv(mgr, "target");
    await rep;
    const disc = expect(mgr.requestPublicProbe("target", req)).rejects.toThrow(/disconnected/i);
    cur.close(1000);
    await disc;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([{ hubId: "another", proofHmac: "challenge-proof" }, { hubId: "primary" }])("rejects invalid probe body %j", async (body) => {
    lookup.mockResolvedValue([{ address: "203.0.113.7", family: 4 }]);
    pinnedFetch.mockResolvedValue(Response.json(body));
    expect(await probePublicEndpoint(req)).toMatchObject({ ok: false, error: expect.any(String) });
  });
});
