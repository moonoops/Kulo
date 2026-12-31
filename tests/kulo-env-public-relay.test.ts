import type { LookupAddress } from "node:dns";
import { EventEmitter } from "node:events";
import type { NetworkInterfaceInfo } from "node:os";
import { Duplex } from "node:stream";
import * as E from "@kulo/env";
import { hasSystemTailscaleInterface } from "../packages/env/src/device-network.js";
import { createPeerEndpointSelector } from "../packages/env/src/endpoint-selector.js";
import type { PinnedTlsOptions } from "../packages/env/src/pinned-tls.js";
import type { PublicIngressConnection } from "../packages/env/src/public-ingress.js";
import { RelayServer } from "../packages/env/src/relay-server.js";
import * as P from "@kulo/protocol";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { orderedCandidates, publicIps } from "../packages/hub/src/public-endpoint-candidates.js";
import { fallbackNetworkInterfaces, selectDeviceNetworkIps, selectDevicePublicIps } from "../packages/env/src/device-network.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { createDeferred, registerCleanup as clean } from "./helpers/temp-env.js";

const { createServer, dialTunnel, dialTcp, probe, lookup, pinnedFetch } = vi.hoisted(() => ({
  createServer: vi.fn(), dialTunnel: vi.fn(), dialTcp: vi.fn(), probe: vi.fn(), lookup: vi.fn(), pinnedFetch: vi.fn(),
}));
vi.mock("node:net", async (orig) => {
  const net = { ...(await orig<typeof import("node:net")>()), createServer, connect: dialTcp, createConnection: dialTcp };
  return { ...net, default: net };
});
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("ws", () => ({ default: class { static OPEN = 1; static CLOSED = 3; constructor() { throw new Error("Unexpected WS"); } } }));
vi.mock("../packages/env/src/pinned-tls.js", () => ({ createPinnedWebSocket: dialTunnel, verifyPinnedTarget: probe, pinnedFetch }));
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

const F = P.RelayFrameType;
const [r32, u32, MAX_F] = [P.decodeRelayUint32, P.encodeRelayUint32, P.RELAY_MAX_FRAME_PAYLOAD_BYTES];
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const has = (a: unknown, b: object) => expect(a).toMatchObject(b);
const waitIs = (fn: () => unknown, exp: unknown) => vi.waitFor(() => is(fn(), exp));
const waitEq = (fn: () => unknown, exp: unknown) => vi.waitFor(() => eq(fn(), exp));
const calls = (f: { mock: { calls: unknown[] } }) => f.mock.calls.length;
const buf = (v: string | Uint8Array | number[]) => Buffer.from(v);
const hello = buf([0x16, 0x03, 0x03, 0x00, 0x08, 0x01]);
const win0 = 128 * 1024;
const pin = "a".repeat(64);
const turn = () => new Promise<void>((r) => setImmediate(r));
const adv = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const at = async <T>(ms: number, fn: () => T) => {
  await adv(ms);
  return fn();
};
const afterTurn = async <T>(fn: () => T) => {
  await turn();
  return fn();
};
const outStr = (c: MemClient) => Buffer.concat(c.output).toString();
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
const ifa = (address: string, internal = false) => ({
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
    this.output.push(buf(chunk));
    if (this.blockWrites) this.done = cb;
    else cb();
  }
  resumeWrites() {
    const cb = this.done;
    [this.blockWrites, this.done] = [false, undefined];
    cb?.();
  }
  feed(...chunks: Array<Buffer | null>) { for (const c of chunks) this.push(c); }
  setKeepAlive() { return this; }
  setTimeout() { return this; }
}

class MemTunnel extends EventEmitter {
  readonly OPEN = WebSocket.OPEN;
  readonly protocol = P.KULO_RELAY_SUBPROTOCOL;
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: P.RelayFrame[] = [];
  send(bytes: Uint8Array, o?: unknown, cb?: () => void) {
    this.sent.push(P.decodeRelayFrame(buf(bytes)));
    const done = typeof o === "function" ? (o as () => void) : cb;
    if (done) queueMicrotask(done);
  }
  rx(type: P.RelayFrameType, connId: number, payload: Uint8Array = Buffer.alloc(0)) {
    this.emit("message", buf(P.encodeRelayFrame({ type, connId, payload })), true);
  }
  rxs(...items: Array<[P.RelayFrameType, number, Uint8Array?]>) { for (const [t, id, p] of items) this.rx(t, id, p); }
  frames(type: P.RelayFrameType, connId?: number) { return this.sent.filter((f) => f.type === type && (connId === undefined || f.connId === connId)); }
  cnt(type: P.RelayFrameType, connId?: number) { return this.frames(type, connId).length; }
  rsts(connId: number) { return this.frames(F.RST, connId).map((f) => r32(f.payload)); }
  dataOf(connId?: number) { return Buffer.concat(this.frames(F.DATA, connId).map((f) => f.payload)); }
  openId(i = 0) {
    return vi.waitFor(() => {
      const o = this.frames(F.OPEN)[i];
      if (!o) throw new Error(`OPEN ${i}`);
      is(r32(o.payload), win0);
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
  readonly frames: P.HubToEnvControlMessage[] = [];
  send(d: string) { this.frames.push(JSON.parse(d)); }
  close(code: number) {
    this.readyState = 3;
    this.emit("close", code);
  }
  rx(m: P.EnvToHubControlMessage) { this.emit("message", buf(JSON.stringify(m)), false); }
}

function mockListener() {
  const listeners: Array<EventEmitter & { listening: boolean; host?: string; address: () => { family: string; address: string; port: number }; close: (done?: () => void) => void }> = [];
  const listen = vi.fn((o: { host?: string; port: number }, ready: () => void) => {
    const srv = listeners.at(-1)!;
    srv.host = o.host;
    srv.listening = true;
    srv.address = () => ({ family: o.host === "::" ? "IPv6" : "IPv4", address: o.host ?? "0.0.0.0", port: o.port });
    ready();
    return srv;
  });
  const facade = {
    emit(ev: string, ...args: unknown[]) {
      const target = listeners.find((s) => s.listening) ?? listeners[0];
      return target ? target.emit(ev, ...args) : false;
    },
    emitV6(ev: string, ...args: unknown[]) {
      const target = listeners.find((s) => s.listening && s.host === "::");
      return target ? target.emit(ev, ...args) : false;
    },
  };
  createServer.mockImplementation((_o, accept) => {
    const srv = Object.assign(new EventEmitter(), {
      listening: false,
      host: undefined as string | undefined,
      address: () => ({ family: "IPv4", address: "0.0.0.0", port: 0 }),
      close(done?: () => void) {
        srv.listening = false;
        srv.emit("close");
        done?.();
      },
      listen,
    });
    if (accept) srv.on("connection", accept);
    listeners.push(srv);
    return srv;
  });
  return { server: facade, listen };
}

function muxFix() {
  const wire = new MemTunnel();
  const mux = new E.RelayMux(wire as never);
  clean(() => mux.close());
  const accept = (initialBuffer = hello) => {
    const [client, released] = [new MemClient(), vi.fn()];
    let done = 0;
    const release = () => { if (client.closed && !done++) released(); };
    client.once("close", release);
    mux.accept({ clientSocket: client as never, initialBuffer, remoteKey: client.remoteAddress, release });
    return { client, released };
  };
  return { wire, mux, accept };
}

const mkRelayCfg = (over: Partial<P.HubRelayConfigDirective> = {}): P.HubRelayConfigDirective => ({
  configRevision: 1, enabled: true, listenPort: 7790, hubId: "hub", expectedSpkiSHA256: pin,
  leaseExpiresAt: Date.now() + 60_000, directTargets: [], wsRelayPath: "/ws/relay", maxConnections: 8, maxPerIpConnections: 4, ...over,
});

async function startRelay(directTargets: P.RelayDirectTarget[], leaseMs: number) {
  const { server, listen } = mockListener();
  const ingress = new E.PublicIngressManager();
  const reports: P.EnvRelayStatusReport[] = [];
  const relay = new RelayServer({
    publicIngress: ingress, onStatusChange: (r) => reports.push(r),
    getWsRelayTarget: () => ({ url: "wss://hub.example.invalid/ws/relay", envToken: "test-env", deviceId: "env", spkiSHA256: pin }),
  });
  const stop = () => Promise.all([relay.close(), ingress.stop()]);
  clean(stop);
  const leaseExpiresAt = Date.now() + leaseMs;
  await relay.applyConfig(mkRelayCfg({ leaseExpiresAt, directTargets }));
  const dial = (b = hello) => {
    const c = new MemClient();
    server.emit("connection", c);
    c.push(b);
    return c;
  };
  return { listen, ingress, relay, reports, last: () => reports.at(-1), leaseExpiresAt, dial, stop };
}

describe("public ingress, relay mux & relay server", () => {
  it("discovers PPPoE IPs & handles ingress hello/quota/busy/handoff", async () => {
    const snap = {
      eth0: [ifa("192.168.10.2"), ifa("127.0.0.1", true)],
      ppp0: [ifa("8.8.8.8"), ifa("2606:4700:4700::1111"), ifa("100.64.0.2")],
      tailscale0: [ifa("100.64.10.1"), ifa("fd7a:115c:a1e0::1")], utun4: [ifa("8.8.4.4")],
      docker0: [ifa("1.1.1.1")], wg0: [ifa("1.0.0.1")], ppp1: [ifa("8.8.8.8"), ifa("9.9.9.9", true)],
    };
    const noTs = { eth0: snap.eth0, utun4: snap.utun4, ppp0: [ifa("100.128.0.1")], lo: [ifa("100.64.10.1", true), ifa("fd7a:115c:a1e0::1", true)] };
    eq([
      E.collectDevicePublicIps(snap), selectDeviceNetworkIps(fallbackNetworkInterfaces("linux", snap)),
      hasSystemTailscaleInterface(noTs), hasSystemTailscaleInterface({ tailscale0: [ifa("100.64.10.1")] }),
      hasSystemTailscaleInterface({ utun7: [ifa("fd7a:115c:a1e0::1")] }),
    ], [["2606:4700:4700::1111", "8.8.8.8"], ["192.168.10.2", "100.64.10.1", "fd7a:115c:a1e0::1"], false, true, true]);

    const { server, listen } = mockListener();
    const ing = new E.PublicIngressManager();
    clean(() => ing.stop());
    const [h1, h2] = [vi.fn<(i: PublicIngressConnection) => void>(), vi.fn<(i: PublicIngressConnection) => void>()];
    await ing.setRelayHandler(h1, { maxPerIpConnections: 1 });
    is(calls(createServer), 0);
    await ing.ensureListening(7790);
    eq(listen.mock.calls.slice(0, 2).map((c) => c[0]), [
      { host: "0.0.0.0", port: 7790 },
      { host: "::", port: 7790, ipv6Only: true },
    ]);
    const push = (b?: Buffer) => {
      const s = new MemClient();
      server.emit("connection", s);
      if (b) s.push(b);
      return s;
    };
    const bad = push(buf("plain!"));
    await waitIs(() => bad.destroyed, true);
    const c = push(hello.subarray(0, 3));
    eq(await afterTurn(() => [calls(h1), push().destroyed]), [0, true]);
    await ing.setRelayHandler(h2);
    const tail = buf("coalesced bytes");
    c.push(Buffer.concat([hello.subarray(3), tail]));
    await waitIs(() => calls(h2), 1);
    const inc = h2.mock.calls[0]![0];
    eq([calls(h1), inc.clientSocket, inc.remoteKey, inc.initialBuffer, c.isPaused()], [0, c, "192.0.2.17", Buffer.concat([hello, tail]), true]);
    c.push(buf("later"));
    eq(await afterTurn(() => [calls(h2), c.read()]), [1, buf("later")]);
    c.destroy();
    await afterTurn(() => inc.release());

    const busy = new EventEmitter();
    createServer.mockReturnValueOnce(Object.assign(busy, { listen: () => busy.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" })) }));
    await expect(ing.setRelayHandler(vi.fn(), { listenPort: 7791 })).rejects.toMatchObject({ code: "public_port_in_use" });
    is(ing.listenPort, 7790);
    push(hello);
    await waitIs(() => calls(h2), 2);

    const l2 = mockListener().listen;
    const ing2 = new E.PublicIngressManager();
    clean(() => ing2.stop());
    await ing2.releaseIdleListener();
    is(calls(l2), 0);
    await ing2.setLocalHubTarget({ port: 7791, listenPort: 7790, expectedSpkiSHA256: pin });
    await ing2.releaseIdleListener();
    is(ing2.mode, "local-hub");
    ing2.clearLocalHubTarget();
    const relayFn = vi.fn();
    const pair = Promise.all([ing2.releaseIdleListener(), ing2.setRelayHandler(relayFn, { listenPort: 7790 })]);
    ing2.clearLocalHubTarget();
    await pair;
    await ing2.releaseIdleListener();
    eq([ing2.ownsRelayHandler(relayFn), ing2.listenPort, calls(l2)], [true, 7790, 2]);
    ing2.clearTarget(relayFn);
    await ing2.releaseIdleListener();
    is(ing2.isListening(), false);
  });

  it("multiplexes streams with flow control, priority & timers", async () => {
    const { wire: w1, accept: a1 } = muxFix();
    const init = Buffer.concat([hello, buf("already read")]);
    const { client, released } = a1(init);
    const body = Buffer.alloc(win0 + 19, 0xd3);
    const all = Buffer.concat([init, body]);
    client.feed(body, null);
    const id = await w1.openId();
    is(w1.cnt(F.DATA), 0);
    w1.rx(F.OPEN_OK, id, u32(win0));
    await waitIs(() => w1.dataOf(id).length, win0);
    eq([w1.dataOf(id).equals(all.subarray(0, win0)), w1.frames(F.DATA, id).every((f) => f.payload.length <= MAX_F), w1.cnt(F.FIN, id)], [true, true, 0]);
    w1.rx(F.WINDOW_UPDATE, id, u32(7));
    await waitIs(() => w1.dataOf(id).length, win0 + 7);
    is(w1.cnt(F.FIN, id), 0);
    w1.rx(F.WINDOW_UPDATE, id, u32(all.length - win0 - 7));
    await waitIs(() => w1.cnt(F.FIN, id), 1);
    eq([w1.dataOf(id).equals(all), w1.sent.at(-1)?.type], [true, F.FIN]);
    client.blockWrites = true;
    w1.rxs([F.DATA, id, buf("last reply")], [F.FIN, id]);
    is(await afterTurn(() => client.destroyed), false);
    client.resumeWrites();
    await waitIs(() => calls(released), 1);
    is(outStr(client), "last reply");

    const { wire: w2, accept: a2 } = muxFix();
    w2.bufferedAmount = 512 * 1024;
    const [s1, s2] = [a2(), a2()];
    const [a, b] = (await w2.openOk(2)) as [number, number];
    const bulk = Buffer.alloc(4 * MAX_F);
    s1.client.push(bulk);
    s2.client.push(buf("small stream"));
    w2.rx(F.PING, 0, u32(77));
    await waitEq(() => w2.frames(F.PONG, 0).map((f) => r32(f.payload)), [77]);
    is(w2.cnt(F.DATA), 0);
    w2.bufferedAmount = 0;
    await waitIs(() => w2.dataOf(a).length, hello.length + bulk.length);
    const ord = w2.frames(F.DATA).map((f) => f.connId);
    eq([ord.indexOf(b) >= 0, ord.indexOf(b) < ord.lastIndexOf(a)], [true, true]);
    await waitEq(() => w2.dataOf(b), Buffer.concat([hello, buf("small stream")]));

    const { wire: w3, accept: a3 } = muxFix();
    const [slow, fast] = [a3().client, a3().client];
    const [cA, cB] = (await w3.openOk(2)) as [number, number];
    const [blk, one] = [Buffer.alloc(MAX_F, 0xab), buf("a")];
    w3.rx(F.DATA, cA, one);
    slow.blockWrites = true;
    w3.rxs([F.DATA, cA, blk], [F.DATA, cA, blk], [F.DATA, cB, buf("independent")]);
    await waitIs(() => outStr(fast), "independent");
    is(w3.cnt(F.WINDOW_UPDATE, cA), 0);
    for (let i = 2; i < 6; i++) w3.rx(F.DATA, cA, blk);
    const grants = () => w3.frames(F.WINDOW_UPDATE, cA).map((f) => r32(f.payload));
    eq(grants(), [1]);
    slow.resumeWrites();
    await waitIs(() => grants().reduce((s, n) => s + n, 0), 1 + 6 * blk.length);
    is(Buffer.concat(slow.output).equals(Buffer.concat([one, ...Array<Buffer>(6).fill(blk)])), true);

    fakeClock();
    const { wire: w4, accept: a4 } = muxFix();
    const [openAt, waitC, halfC] = [Date.now() + 5_000, a4().client, a4().client];
    const [tA, tB] = await Promise.all([w4.openId(), w4.openId(1)]);
    const halfAt = Date.now() + 15_000;
    w4.rxs([F.OPEN_OK, tB, u32(win0)], [F.FIN, tB]);
    is(await at(openAt - Date.now() - 1, () => waitC.destroyed), false);
    eq(await at(1, () => [waitC.destroyed, w4.rsts(tA)]), [true, [4]]);
    w4.rx(F.OPEN_OK, tA, u32(win0));
    is(await at(halfAt - Date.now() - 1, () => halfC.destroyed), false);
    eq(await at(1, () => [halfC.destroyed, w4.rsts(tB), w4.cnt(F.DATA, tA), w4.readyState]), [true, [4], 0, WebSocket.OPEN]);

    const { wire: w5, mux: m5, accept: a5 } = muxFix();
    const [p1, p2] = [a5(), a5()];
    const [x] = (await w5.openOk(2)) as [number, number];
    await at(10_000, () => w5.rx(F.DATA, x, buf("active")));
    is(await at(19_999, () => w5.cnt(F.PING, 0)), 0);
    is(await at(1_001, () => w5.cnt(F.PING, 0)), 1);
    is(await at(13_000, () => p1.client.destroyed), false);
    await adv(2_000);
    await afterTurn(() => m5.close());
    w5.close();
    eq([p1.client.destroyed, p2.client.destroyed, calls(p1.released), calls(p2.released)], [true, true, 1, 1]);
  });

  it("handles promotion, epochs/leases & TCP fallback/recovery", async () => {
    const wire = new MemTunnel();
    dialTunnel.mockReturnValue(wire);
    const r1 = await startRelay([], 60_000);
    wire.emit("open");
    await r1.relay.handOffToHub();
    const target = { port: 8443, listenPort: 7790, expectedSpkiSHA256: "b".repeat(64) };
    probe.mockRejectedValueOnce(new Error("Wrong SPKI"));
    await expect(r1.ingress.setLocalHubTarget(target)).rejects.toThrow("Wrong SPKI");
    is(r1.ingress.mode, "relay");
    const okTls = createDeferred();
    probe.mockReturnValueOnce(okTls.promise);
    const inst = r1.ingress.setLocalHubTarget(target);
    const c = await afterTurn(() => r1.dial());
    await wire.openOk();
    is(c.destroyed, false);
    okTls.resolve();
    await inst;
    expect(probe).toHaveBeenCalledWith({ host: "127.0.0.1", port: 8443 }, target.expectedSpkiSHA256, expect.any(AbortSignal));
    eq([r1.ingress.mode, r1.ingress.listenPort, calls(r1.listen), wire.readyState, c.destroyed], ["local-hub", 7790, 2, WebSocket.CLOSED, true]);
    await r1.stop();

    fakeClock();
    dialTunnel.mockReset().mockReturnValue(new MemTunnel());
    const r2 = await startRelay([], 3_000);
    await r2.relay.handOffToHub();
    eq(await at(3_001, () => [r2.ingress.mode, r2.ingress.isListening(), r2.dial().destroyed]), ["stopped", true, true]);
    await r2.ingress.setLocalHubTarget(target);
    eq([r2.ingress.mode, calls(r2.listen)], ["local-hub", 2]);
    await r2.stop();

    const [old, next] = [new MemTunnel(), new MemTunnel()];
    dialTunnel.mockReset().mockReturnValueOnce(old).mockReturnValueOnce(next);
    const r3 = await startRelay([], 9_000);
    old.emit("open");
    const c1 = r3.dial();
    const [a] = (await old.openOk()) as [number];
    old.close();
    is(await afterTurn(() => c1.destroyed), true);
    const epochs = await at(1_000, () => dialTunnel.mock.calls.map(([, o]) => new Headers(o.headers).get("x-kulo-relay-epoch")));
    eq([calls(dialTunnel), Boolean(epochs[0]), Boolean(epochs[1]), epochs[1] !== epochs[0]], [2, true, true, true]);
    next.emit("open");
    const c2 = r3.dial();
    const [b] = (await next.openOk()) as [number];
    old.rx(F.RST, a, u32(2));
    next.rx(F.DATA, b, buf("new epoch"));
    eq([b, outStr(c2)], [a, "new epoch"]);
    has(r3.last()!, { state: "listening", backhaulMode: "ws-relay", activeConnections: 1 });
    await adv(r3.leaseExpiresAt - Date.now());
    has(await afterTurn(() => r3.last()!), { state: "stopped", activeConnections: 1 });
    eq([r3.dial().destroyed, c2.destroyed], [true, false]);
    next.rx(F.DATA, b, buf(" tail"));
    is(outStr(c2), "new epoch tail");
    eq(await at(15_000, () => [c2.destroyed, r3.ingress.isListening(), r3.last()?.activeConnections]), [true, false, 0]);
    await r3.relay.close();

    const w4 = new MemTunnel();
    dialTunnel.mockReset().mockReturnValue(w4);
    probe.mockReset().mockResolvedValue(undefined);
    const up: MemClient[] = [];
    dialTcp.mockImplementation(() => {
      const s = new MemClient();
      up.push(s);
      return s;
    });
    const hub = { host: "192.168.10.2", port: 8443, transport: "lan" as const };
    const r4 = await startRelay([hub], 90_000);
    eq(probe.mock.calls[0]?.slice(0, 2), [expect.objectContaining({ host: hub.host, port: hub.port }), pin]);
    const failDial = async () => {
      const i = up.length;
      r4.dial();
      await afterTurn(() => up[i]!.emit("error", new Error("fail")));
      await turn();
    };
    await failDial();
    is(r4.last()?.backhaulMode, "direct-tcp");
    const recAt = Date.now() + 30_000;
    await failDial();
    w4.emit("open");
    eq([calls(dialTunnel), r4.last()?.backhaulMode], [1, "ws-relay"]);
    await w4.openOk(2);
    await waitEq(() => w4.frames(F.DATA).map((f) => buf(f.payload)), [hello, hello]);
    is(up.every((s) => s.output.length === 0), true);
    eq(await at(recAt - Date.now(), () => [calls(probe), r4.last()?.backhaulMode]), [2, "direct-tcp"]);
    const pfx = Buffer.concat([hello, Buffer.alloc(MAX_F - hello.length)]);
    const cli = r4.dial(pfx);
    const rec = await afterTurn(() => up[2]!);
    rec.blockWrites = true;
    const later = buf("after ClientHello");
    cli.push(later);
    rec.emit("connect");
    eq(await afterTurn(() => [rec.output, cli.readableLength]), [[pfx], later.length]);
    rec.resumeWrites();
    is(await afterTurn(() => Buffer.concat(rec.output).equals(Buffer.concat([pfx, later]))), true);
  });
});

describe("public endpoint probe & EnvManager relay control", () => {
  const spki = "ab".repeat(32);
  const req: P.HubPublicProbeRequest = {
    requestId: "probe-1", configRevision: 2, hubId: "primary",
    origin: "https://edge.example:7790", probeNonce: "test-challenge", expectedSpkiSHA256: spki, timeoutMs: 5_000,
  };
  const regEnv = (mgr: E.EnvManager, envId: string, publicIps: string[] = []): MemEnvWs => {
    const ws = new MemEnvWs();
    mgr.handleEnvWebSocket(ws as never);
    ws.rx({ type: "env.register", envId, token: `test-${envId}`, name: envId, rootDir: "/work", platform: "linux", arch: "x64", capabilities: [P.PUBLIC_RELAY_CAPABILITY], publicIps });
    return ws;
  };

  it("pins DNS, blocks bad/timeout probes & binds EnvManager", async () => {
    const [sel, ipv4]: LookupAddress[] = [{ address: "2606:4700::1111", family: 6 }, { address: "203.0.113.7", family: 4 }];
    lookup.mockResolvedValue([sel, ipv4]);
    pinnedFetch.mockImplementation(async (url: URL, init: RequestInit, policy: PinnedTlsOptions) => {
      const h = new Headers(init.headers);
      const dial = vi.fn();
      policy.lookup!("edge.example", {}, dial);
      policy.lookup!("edge.example", { all: true }, dial);
      eq([url.href, h.get("X-Kulo-Hub-Id"), h.get("X-Kulo-Probe-Nonce"), policy.expectedSpkiSHA256], [
        "https://edge.example:7790/api/mobile/info", req.hubId, req.probeNonce, spki,
      ]);
      expect(dial).toHaveBeenNthCalledWith(1, null, sel.address, sel.family);
      expect(dial).toHaveBeenNthCalledWith(2, null, [sel]);
      return Response.json({ hubId: req.hubId, proofHmac: "challenge-proof" });
    });
    has(await E.probePublicEndpoint(req), {
      requestId: req.requestId, configRevision: req.configRevision, origin: req.origin,
      ok: true, proofHmac: "challenge-proof", resolvedIp: sel.address, addressFamily: "ipv6", rttMs: expect.any(Number),
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("edge.example", { all: true, verbatim: true });

    const badErr = { ok: false, error: expect.any(String) };
    for (const body of [{ hubId: "another", proofHmac: "challenge-proof" }, { hubId: "primary" }]) {
      lookup.mockResolvedValue([ipv4]);
      pinnedFetch.mockResolvedValue(Response.json(body));
      has(await E.probePublicEndpoint(req), badErr);
    }
    pinnedFetch.mockClear();
    lookup.mockResolvedValue([ipv4, { address: "::ffff:127.0.0.1", family: 6 }]);
    eq([await E.probePublicEndpoint(req), calls(pinnedFetch)], [expect.objectContaining(badErr), 0]);

    vi.useFakeTimers();
    const dnsDef = createDeferred<LookupAddress[]>();
    lookup.mockReturnValue(dnsDef.promise);
    const timed = E.probePublicEndpoint(req);
    has(await at(req.timeoutMs, () => timed), badErr);
    dnsDef.resolve([ipv4]);
    await Promise.resolve();
    is(calls(pinnedFetch), 0);

    const [self, alt] = ["https://self.example:7790", "https://other.example:7790"];
    const selfRelay = { route: "relay" as const, origin: self, relayNodeId: "node" };
    const cfg = makePeerConfig({
      deviceId: "node", name: "Node", hubUrl: self, rootDir: "/workspace", clientToken: "", envToken: "",
      cluster: {
        version: 1, hubId: "group", primaryNodeId: "hub", preferredPrimaryNodeId: "hub", epoch: 1, updatedAt: 0,
        hubs: [{ nodeId: "hub", name: "Primary", role: "primary", priority: 1, online: true, urls: [self], mobile: { spkiSHA256: spki, candidates: [selfRelay] } }],
      },
    });
    const eps = createPeerEndpointSelector({ config: cfg, activeHub: new URL(self) });
    eq([eps.relayControlTarget(), eps.currentPrimaryUrls()], [undefined, []]);
    [cfg.hubEndpoints, cfg.hubSpkiSHA256] = [[selfRelay, { route: "relay", origin: alt, relayNodeId: "other" }], spki];
    eq([eps.relayControlTarget(), eps.currentPrimaryUrls()], [{ origin: alt, spkiSHA256: spki }, [alt]]);

    const mgr = new E.EnvManager({ hubId: req.hubId, envTokens: { target: "test-target", other: "test-other" } });
    clean(() => mgr.close());
    const rc = mkRelayCfg({ configRevision: req.configRevision, hubId: req.hubId, expectedSpkiSHA256: spki, leaseExpiresAt: Date.now() + 300_000, maxPerIpConnections: 2 });
    const meta = { hubSpkiSHA256: spki, hubEndpoints: [{ route: "relay" as const, origin: req.origin, relayNodeId: "target" }], relayConfig: rc };
    const onSt = vi.fn();
    mgr.setClusterHandlers({ getRegistrationPayload: () => meta, onRelayStatus: onSt });
    const ips = Array.from({ length: 129 }, (_, i) => `8.8.8.${i + 1}`);
    const [target, other] = [regEnv(mgr, "target", ips), regEnv(mgr, "other")];
    eq([mgr.getEnvDescriptor("target")?.publicIps, target.frames[0], mgr.sendRelayConfig("target", rc), target.frames.at(-1)], [
      ips, expect.objectContaining({ type: "hub.registered", hubId: req.hubId, ...meta }), true, { type: "hub.relay_config", ...rc },
    ]);
    const obs = { configRevision: 1, state: "listening" as const, activeConnections: 0 };
    target.rx({ type: "env.relay_status", ...obs });
    expect(onSt).toHaveBeenCalledExactlyOnceWith("target", obs);

    const p = mgr.requestPublicProbe("target", req);
    eq(target.frames.at(-1), { type: "hub.public_probe", ...req });
    const res = { requestId: req.requestId, configRevision: req.configRevision, origin: req.origin, ok: true, proofHmac: "proof" };
    const reply = { type: "env.public_probe_result" as const, ...res };
    other.rx({ ...reply, proofHmac: "wrong-peer" });
    for (const bad of [{ requestId: "other-id" }, { configRevision: 99 }, { origin: "https://other.example" }]) target.rx({ ...reply, ...bad });
    target.rx(reply);
    await expect(p).resolves.toEqual(res);

    const probeRej = (re: RegExp, over: Partial<P.HubPublicProbeRequest> = {}) =>
      expect(mgr.requestPublicProbe("target", { ...req, ...over })).rejects.toThrow(re);
    const exp = probeRej(/timed out/i, { timeoutMs: 43 });
    await at(43, () => exp);
    const rep = probeRej(/replaced/i);
    const cur = regEnv(mgr, "target");
    await rep;
    const disc = probeRej(/disconnected/i);
    cur.close(1000);
    await disc;
    is(vi.getTimerCount(), 0);
  });

  it("binds dual-stack IPv4+IPv6 with graceful IPv6 fallback, prefers stable IPv6 > IPv4 & competes across relays", async () => {
    // 1. PublicIngressManager binds 0.0.0.0 + :: (ipv6Only: true), and falls back cleanly to IPv4-only on EAFNOSUPPORT
    const listenCalls: Array<Record<string, unknown>> = [];
    const v4Ok = Object.assign(new EventEmitter(), {
      listening: false,
      address: () => ({ family: "IPv4", address: "0.0.0.0", port: 7790 }),
      close(done?: () => void) { v4Ok.listening = false; done?.(); },
      listen(o: Record<string, unknown>, ready: () => void) {
        listenCalls.push(o);
        v4Ok.listening = true;
        ready();
        return v4Ok;
      },
    });
    const v6Fail = Object.assign(new EventEmitter(), {
      close: vi.fn((done?: () => void) => done?.()),
      listen(o: Record<string, unknown>) {
        listenCalls.push(o);
        queueMicrotask(() => v6Fail.emit("error", Object.assign(new Error("no ipv6"), { code: "EAFNOSUPPORT" })));
        return v6Fail;
      },
    });
    createServer.mockReturnValueOnce(v4Ok).mockReturnValueOnce(v6Fail);
    const ing = new E.PublicIngressManager();
    clean(() => ing.stop());
    await ing.ensureListening(7790);
    eq(listenCalls, [{ host: "0.0.0.0", port: 7790 }, { host: "::", port: 7790, ipv6Only: true }]);
    is(v6Fail.close.mock.calls.length, 1);
    is(ing.isListening(), true);
    is(ing.listenPort, 7790);

    // 2. selectDevicePublicIps prefers stable IPv6 over temporary/unusable and orders v6 before v4
    eq(selectDevicePublicIps([
      {
        name: "en0", active: true, lan: true,
        addresses: [
          { address: "203.0.113.9", prefixLength: 24 },
          { address: "2409:8a00:1::dead", prefixLength: 64, unusable: true },
          { address: "2409:8a00:1::9999", prefixLength: 64, temporary: true },
          { address: "2409:8a00:1::1", prefixLength: 64, temporary: false },
        ],
      },
      { name: "utun2", active: true, lan: false, addresses: [{ address: "2606:4700::2", prefixLength: 64 }] },
      { name: "ppp0", active: true, lan: false, addresses: [{ address: "198.51.100.5", prefixLength: 32 }] },
    ]), ["2409:8a00:1::1", "198.51.100.5", "203.0.113.9"]);

    // 3. Hub candidate ordering puts IPv6 > domain > IPv4 within public and relay routes
    eq(publicIps(["8.8.8.8", "2409:8a00:1::1", "1.1.1.1"]), ["2409:8a00:1::1", "1.1.1.1", "8.8.8.8"]);
    eq(orderedCandidates([
      { route: "public", origin: "https://1.1.1.1:7790" },
      { route: "public", origin: "https://hub.example.com:7790" },
      { route: "public", origin: "https://[2409:8a00:1::1]:7790" },
      { route: "relay", origin: "https://8.8.8.8:7790", relayNodeId: "r-us" },
      { route: "relay", origin: "https://[2409:8a00:2::1]:7790", relayNodeId: "r-cn" },
    ]).map((c) => c.origin), [
      "https://[2409:8a00:1::1]:7790",
      "https://hub.example.com:7790",
      "https://1.1.1.1:7790",
      "https://[2409:8a00:2::1]:7790",
      "https://8.8.8.8:7790",
    ]);

    // 4. probePublicEndpoint tries IPv6 before IPv4 even when DNS lists IPv4 first, and falls back to IPv4 if IPv6 fails
    const dualReq: P.HubPublicProbeRequest = {
      requestId: "probe-dual", configRevision: 2, hubId: "primary",
      origin: "https://dual.example:7790", probeNonce: "nonce-dual", expectedSpkiSHA256: spki, timeoutMs: 5_000,
    };
    const [a4, a6]: LookupAddress[] = [{ address: "203.0.113.8", family: 4 }, { address: "2606:4700::2222", family: 6 }];
    const dialed: string[] = [];
    lookup.mockResolvedValue([a4, a6]);
    pinnedFetch.mockImplementation(async (_u: URL, _i: RequestInit, policy: PinnedTlsOptions) => {
      let addr = "";
      policy.lookup!("dual.example", {}, (_e, ip) => { addr = String(ip); });
      dialed.push(addr);
      if (addr === a6.address) throw new Error("ipv6 unreachable");
      return Response.json({ hubId: "primary", proofHmac: "dual-proof" });
    });
    has(await E.probePublicEndpoint(dualReq), { ok: true, resolvedIp: a4.address, addressFamily: "ipv4", proofHmac: "dual-proof" });
    eq(dialed, [a6.address, a4.address]);

    // 5. Peer endpoint selector: public IPv6 staggers ahead of public IPv4 & upgrades steady-state; multi-relay switches to faster relay
    const [pubV6, pubV4] = ["https://[2409:8a00:1::1]:7790", "https://203.0.113.10:7790"];
    const [relayUs, relayCn] = ["https://198.51.100.20:7790", "https://198.51.100.21:7790"];
    let nowMs = 0;
    const peerCfg = makePeerConfig({
      deviceId: "peer-1", name: "Peer", hubUrl: pubV4, rootDir: "/w", clientToken: "tok", envToken: "env",
      hubSpkiSHA256: spki,
      hubEndpoints: [
        { route: "public", origin: pubV4, tlsPinned: true },
        { route: "public", origin: pubV6, tlsPinned: true },
      ],
    });
    const probeStarts: Array<[string, number]> = [];
    vi.useFakeTimers();
    const sel = createPeerEndpointSelector({ config: peerCfg, activeHub: new URL(pubV4) }, {
      now: () => nowMs,
      probe: async (t, sig) => {
        probeStarts.push([t.origin, Date.now()]);
        if (t.origin === pubV6) return;
        await new Promise<void>((_, rej) => sig.addEventListener("abort", () => rej(sig.reason), { once: true }));
      },
    });
    const tStart = Date.now();
    const chosen = await sel.selectPrimaryRoute();
    is(chosen.origin, pubV6);
    eq(probeStarts, [[pubV6, tStart]]);
    // Steady-state upgrade from public IPv4 -> public IPv6
    const upgraded = await sel.probeBetterRoute();
    is(upgraded?.origin, pubV6);
    vi.useRealTimers();

    // Multi-relay RTT competition (relay-us 300ms -> relay-cn 30ms over 3 wins)
    const relayCfg = makePeerConfig({
      deviceId: "peer-2", name: "Peer2", hubUrl: relayUs, rootDir: "/w", clientToken: "tok", envToken: "env",
      hubSpkiSHA256: spki,
      hubEndpoints: [
        { route: "relay", origin: relayUs, relayNodeId: "us", tlsPinned: true },
        { route: "relay", origin: relayCn, relayNodeId: "cn", tlsPinned: true },
      ],
    });
    let rClock = 0;
    const relaySel = createPeerEndpointSelector({ config: relayCfg, activeHub: new URL(relayUs) }, {
      now: () => rClock,
      probe: async (t) => {
        rClock += t.origin === relayUs ? 300 : 30;
      },
    });
    rClock = 70_000;
    is(await relaySel.probeBetterRoute(), undefined);
    rClock = 100_000;
    is(await relaySel.probeBetterRoute(), undefined);
    rClock = 130_000;
    is((await relaySel.probeBetterRoute())?.origin, relayCn);
  });
});
