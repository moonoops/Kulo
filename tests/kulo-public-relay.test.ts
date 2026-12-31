import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { LookupOptions } from "node:dns";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import tls from "node:tls";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as E from "@kulo/env";
import type { EnvManagerOptions } from "../packages/env/src/bridge.js";
import { verifyPeerSpkiSha256 } from "../packages/env/src/pinned-tls.js";
import { RelayServer } from "../packages/env/src/relay-server.js";
import { situationIdFromKey } from "../packages/hub/src/assistant-engine.js";
import { AssistantDoc, upsertAssistantCardInDoc } from "../packages/hub/src/assistant-state.js";
import * as P from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { RelayHubBridge } from "../packages/hub/src/public-endpoints.js";
import { makeHealthBatch } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer, listenServer, waitWsClosed } from "./helpers/net-ws-harness.js";
import { getFreePort as freePort, resolveMobileConnectorBinary } from "./helpers/push-harness.js";
import { readJson, registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

const [primaryHost, relayHost] = ["primary.kulo.test", "relay.kulo.test"];
const loopback: net.LookupFunction = (_h, o, cb) =>
  o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4);
const netHook = vi.hoisted(() => ({ connect: undefined as ((...a: unknown[]) => unknown) | undefined }));
const piRelay = vi.hoisted(() => ({ command: [] as readonly string[] }));

vi.mock("node:net", async (orig) => {
  const real = await orig<typeof import("node:net")>();
  const connect = ((...a: unknown[]) =>
    netHook.connect ? netHook.connect(...a) : (real.connect as (...x: unknown[]) => unknown)(...a)) as typeof real.connect;
  return { ...real, connect, default: { ...real.default, connect } };
});
vi.mock("node:dns/promises", async (orig) => {
  const dns = await orig<typeof import("node:dns/promises")>();
  const lookup = (host: string, opts: LookupOptions = {}) => {
    if (host === primaryHost) return Promise.reject(Object.assign(new Error("No hairpin"), { code: "ENOTFOUND" }));
    if (host !== relayHost) return dns.lookup(host, opts);
    const rec = { address: "203.0.113.24", family: 4 };
    return Promise.resolve(opts.all ? [rec] : rec);
  };
  return { ...dns, lookup, default: { ...dns, lookup } };
});
vi.mock("../packages/env/src/pinned-tls.js", async (orig) => {
  const t = await orig<typeof import("../packages/env/src/pinned-tls.js")>();
  const pinned: typeof t.pinnedFetch = (url, init, opts) => {
    const probe = new URL(url).hostname === relayHost && new Headers(init?.headers).has("x-kulo-probe-nonce");
    return t.pinnedFetch(url, init, probe ? { ...opts, lookup: loopback } : opts);
  };
  return { ...t, pinnedFetch: pinned };
});
vi.mock("@earendil-works/pi-env", async (orig) => {
  const lib = await orig<typeof import("@earendil-works/pi-env")>();
  return {
    ...lib,
    Connection: class extends lib.Connection {
      constructor(opts: ConstructorParameters<typeof lib.Connection>[0]) {
        super(opts);
        if (Array.isArray(opts.command)) piRelay.command = opts.command;
      }
    },
  };
});

afterEach(() => {
  netHook.connect = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const [F, S, J] = [P.RelayFrameType, JSON.stringify, JSON.parse];
const eq = (a: unknown, b: unknown, m?: string) => expect(a, m).toEqual(b);
const is = (a: unknown, b: unknown, m?: string) => expect(a, m).toBe(b);
const has = (a: unknown, b: object, m?: string) => expect(a, m).toMatchObject(b);
const throws = (fn: () => unknown) => expect(fn).toThrow();
const calls = (f: { mock: { calls: unknown[] } }) => f.mock.calls.length;

// 1. Relay framing & cluster endpoint validation
describe("kulo-relay-mux-v1 framing & cluster endpoints", () => {
  it("encodes/decodes frames, bounds, uint32 & endpoints", () => {
    const [win, seq, empty] = [Uint8Array.of(0, 2, 0, 0), Uint8Array.of(0, 0, 0, 42), new Uint8Array()];
    for (const [type, wt, payload] of [
      [F.OPEN, 1, win], [F.OPEN_OK, 2, win], [F.DATA, 3, Uint8Array.of(0, 1, 255)],
      [F.WINDOW_UPDATE, 4, win], [F.FIN, 5, empty], [F.RST, 6, Uint8Array.of(0, 0, 0, 4)],
      [F.PING, 7, seq], [F.PONG, 8, seq],
    ] as const) {
      const connId = type === F.PING || type === F.PONG ? 0 : 0xfedc_ba98;
      const enc = P.encodeRelayFrame({ type, connId, payload });
      eq([...enc], [wt, ...(connId === 0 ? [0, 0, 0, 0] : [0xfe, 0xdc, 0xba, 0x98]), ...payload]);
      eq(P.decodeRelayFrame(enc), { type, connId, payload });
    }
    const sliced = Uint8Array.of(0xff, 3, 1, 2, 3, 4, 0x16, 0x03, 0xff);
    eq(P.decodeRelayFrame(sliced.subarray(1, 8)), { type: F.DATA, connId: 0x0102_0304, payload: Uint8Array.of(0x16, 0x03) });
    eq([P.decodeRelayUint32(sliced.subarray(2, 6)), P.KULO_RELAY_SUBPROTOCOL, P.RELAY_MAX_FRAME_PAYLOAD_BYTES], [0x0102_0304,
      "kulo-relay-mux-v1", 16 * 1024]);
    const maxF = { type: F.DATA, connId: 0xffff_ffff, payload: new Uint8Array(16 * 1024) };
    const wire = P.encodeRelayFrame(maxF);
    eq([wire.byteLength, P.decodeRelayFrame(wire)], [5 + 16 * 1024, maxF]);
    throws(() => P.encodeRelayFrame({ ...maxF, payload: new Uint8Array(16 * 1024 + 1) }));
    const over = new Uint8Array(wire.byteLength + 1);
    over.set(wire);
    throws(() => P.decodeRelayFrame(over));
    for (let n = 0; n < 5; n++) throws(() => P.decodeRelayFrame(new Uint8Array(n)));
    for (const c of [0, 9, 255]) throws(() => P.decodeRelayFrame(Uint8Array.of(c, 0, 0, 0, 1)));
    for (const c of [0, 1.5, 9, 255, NaN]) throws(() => P.encodeRelayFrame({ type: c as P.RelayFrameType, connId: 1, payload: empty }));
    eq([...P.encodeRelayUint32(0x80ab_cdef)], [0x80, 0xab, 0xcd, 0xef]);
    for (const v of [0, 0x80ab_cdef, 0xffff_ffff]) is(P.decodeRelayUint32(P.encodeRelayUint32(v)), v);
    for (const v of [-1, 0x1_0000_0000, 0.5, NaN, Infinity]) throws(() => (P.encodeRelayUint32(v), P.encodeRelayFrame({ type: F.FIN,
      connId: v, payload: empty })));
    for (const n of [0, 3, 5]) throws(() => P.decodeRelayUint32(new Uint8Array(n)));

    const hub = { nodeId: "primary", name: "Home", role: "primary", priority: 0, urls: [], online: true };
    const pin = "ab".repeat(32);
    const cands = [
      { route: "lan", origin: "https://192.168.1.2:7789" }, { route: "public", origin: "https://1.1.1.1:7790" },
      { route: "relay", origin: "https://8.8.8.8:7790", relayNodeId: "relay-a", relayNodeName: "Office", priority: 10 },
      { route: "tailscale", origin: "https://100.64.0.10:7789" },
    ];
    const eps = cands.map((c) => ({ ...c, tlsPinned: true }));
    const mob = (candidates: unknown[], spkiSHA256 = pin) => ({ ...hub, mobile: { spkiSHA256, candidates } });
    eq([P.isClusterHubEndpoint(hub), P.isClusterHubEndpoint({ ...mob(cands), spkiSHA256: pin, endpoints: eps })], [true, true]);
    for (const bad of [
      { ...hub, spkiSHA256: "invalid" }, mob(cands, "invalid"), { ...hub, endpoints: [{ ...eps[1], tlsPinned: "yes" }] },
      mob([{ route: "relay", origin: "https://8.8.8.8:7790" }]),
      mob([{ route: "public", origin: "http://1.1.1.1:7790" }]),
      mob([{ route: "unknown", origin: "https://1.1.1.1:7790" }]),
    ]) is(P.isClusterHubEndpoint(bad), false);
  });
});

// 2. RelayHubBridge auth, mux, replacement & capacity limits
describe("RelayHubBridge", () => {
  const WIN = 128 * 1024;
  class Wire extends EventEmitter {
    readonly OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    sent: P.RelayFrame[] = [];
    send(b: Uint8Array, _o: unknown, done: () => void) {
      this.sent.push(P.decodeRelayFrame(b));
      queueMicrotask(done);
    }
    terminate() { this.readyState = 3; }
    raw(type: P.RelayFrameType, connId: number, payload: Uint8Array = Buffer.alloc(0)) {
      this.emit("message", P.encodeRelayFrame({ type, connId, payload }), true);
    }
    frame(type: P.RelayFrameType, connId: number, v: number) { this.raw(type, connId, P.encodeRelayUint32(v)); }
    vals(type: P.RelayFrameType, connId: number) {
      return this.sent.filter((f) => f.type === type && f.connId === connId).map((f) => P.decodeRelayUint32(f.payload));
    }
  }

  function setupBridge() {
    const [revoked, allowed] = [new Set<string>(), new Set(["a", "b", "c"])];
    const devices = { enabled: true, authenticateEnv: (t?: string) => /^env-([abc])$/.exec(t ?? "")?.[1],
      isRevoked: (id: string) => revoked.has(id) };
    const bridge = new RelayHubBridge({ devices, isRelayAllowed: (id) => allowed.has(id), getLocalConnectorPort: () => 17955 });
    registerCleanup(() => bridge.close());
    const ups: PassThrough[] = [];
    const dial = vi.fn(() => {
      const s = new PassThrough({ allowHalfOpen: true });
      ups.push(s);
      return s;
    });
    netHook.connect = dial;
    const hs = vi.spyOn(WebSocketServer.prototype, "handleUpgrade");
    const upgrade = (id: string, hdrs: Record<string, string> = {}) => {
      const [wire, out, sock] = [new Wire(), [] as string[], new PassThrough()];
      sock.on("data", (d) => out.push(d.toString()));
      const req = { headers: { authorization: `Bearer env-${id}`, "sec-websocket-protocol": P.KULO_RELAY_SUBPROTOCOL, ...hdrs } } as IncomingMessage;
      hs.mockImplementation(function (r, _s, _h, accept) {
        has(this.options, { noServer: true, maxPayload: WIN });
        is(this.options.handleProtocols!(new Set(r.headers["sec-websocket-protocol"]!.split(",").map((p) => p.trim())), r),
          P.KULO_RELAY_SUBPROTOCOL);
        accept(wire as never, r);
      });
      bridge.handleUpgrade(req, sock, Buffer.alloc(0));
      return { wire, reply: out.join("") };
    };
    return { allowed, bridge, devices, dial, hs, revoked, upgrade, ups };
  }

  it("enforces auth, dial failure, echo, replace & limits", async () => {
    const { allowed, bridge, devices, hs, revoked, upgrade } = setupBridge();
    const est = upgrade("a", { "sec-websocket-protocol": `other, ${P.KULO_RELAY_SUBPROTOCOL}` });
    is(bridge.isRelayConnected("a"), true);
    for (const [hdrs, code] of [
      [{ authorization: "" }, "401 Unauthorized"], [{ authorization: "Bearer client-a" }, "401 Unauthorized"],
      [{ "x-kulo-device-id": "b" }, "403 Forbidden"], [{ "sec-websocket-protocol": "other" }, "403 Forbidden"],
    ] as const) expect(upgrade("a", hdrs).reply).toContain(code);
    for (const [mut, id] of [[() => allowed.delete("b"), "b"], [() => revoked.add("a"), "a"], [() => { devices.enabled = false; },
      "c"]] as const) {
      mut();
      expect(upgrade(id).reply).toContain("403 Forbidden");
    }
    eq([calls(hs), est.wire.readyState], [1, 1]);

    const d = setupBridge();
    const { wire } = d.upgrade("a");
    wire.frame(F.OPEN, 1, WIN + 1);
    eq(wire.vals(F.RST, 1), [5]);
    wire.frame(F.OPEN, 1, WIN);
    is(calls(d.dial), 0);
    wire.frame(F.OPEN, 2, WIN);
    expect(d.dial).toHaveBeenCalledWith({ host: "127.0.0.1", port: 17955, allowHalfOpen: true });
    eq(wire.vals(F.OPEN_OK, 2), []);
    d.ups[0]!.emit("error", new Error("down"));
    eq([d.ups[0]!.destroyed, wire.vals(F.RST, 2)], [true, [2]]);
    wire.frame(F.OPEN, 3, WIN);
    d.ups[1]!.emit("connect");
    eq(wire.vals(F.OPEN_OK, 3), [WIN]);
    const bytes = Buffer.from("connector echo");
    wire.raw(F.DATA, 3, bytes);
    wire.raw(F.FIN, 3);
    await vi.waitFor(() => eq(wire.sent.filter((f) => f.connId === 3).map((f) => f.type), [F.OPEN_OK, F.DATA, F.FIN]));
    eq(Buffer.from(wire.sent.find((f) => f.type === F.DATA)!.payload), bytes);
    wire.frame(F.OPEN, 2, WIN);
    is(calls(d.dial), 2);

    const rep = setupBridge();
    const hdrs = { "x-kulo-device-id": "a", "x-kulo-relay-epoch": "gen-1" };
    const old = rep.upgrade("a", hdrs).wire;
    old.frame(F.OPEN, 1, WIN);
    const cur = rep.upgrade("a", hdrs).wire;
    eq([rep.ups[0]!.destroyed, old.readyState], [true, 3]);
    old.emit("error", new Error("old closed"));
    old.emit("close");
    rep.ups[0]!.emit("error", new Error("cancelled"));
    rep.ups[0]!.emit("connect");
    eq([old.vals(F.OPEN_OK, 1), rep.bridge.hasConnectedRelays()], [[], true]);
    cur.frame(F.OPEN, 1, WIN);
    rep.ups[1]!.emit("connect");
    eq(cur.vals(F.OPEN_OK, 1), [WIN]);
    rep.bridge.disconnectDevice("a");
    rep.bridge.disconnectDevice("a");
    eq([rep.ups[1]!.destroyed, rep.bridge.hasConnectedRelays()], [true, false]);

    const cap = setupBridge();
    const [a, b, c] = ["a", "b", "c"].map((id) => cap.upgrade(id).wire) as [Wire, Wire, Wire];
    for (let id = 1; id <= 64; id++) a.frame(F.OPEN, id, WIN);
    a.frame(F.OPEN, 65, WIN);
    for (let id = 1; id <= 64; id++) b.frame(F.OPEN, id, WIN);
    c.frame(F.OPEN, 1, WIN);
    eq([a.vals(F.RST, 65), c.vals(F.RST, 1), calls(cap.dial)], [[3], [3], 128]);
    a.frame(F.RST, 1, 4);
    c.frame(F.OPEN, 2, WIN);
    c.emit("close");
    a.frame(F.OPEN, 66, WIN);
    eq([cap.ups[0]!.destroyed, calls(cap.dial)], [true, 130]);
  });
});

// 3. EnvManager connection leases & Pi stream resumption
describe("EnvManager connection leases & stream resumption", () => {
  type Reg = Extract<P.EnvToHubControlMessage, { type: "env.register" }>;
  class MemSock extends EventEmitter {
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readyState = 1;
    closeCode?: number;
    readonly sent: P.HubToEnvControlMessage[] = [];
    readonly binary: Buffer[] = [];
    send(d: string | Buffer) { (Buffer.isBuffer(d) ? this.binary : this.sent).push(Buffer.isBuffer(d) ? d : J(d)); }
    rx(msg: P.EnvToHubControlMessage) { this.emit("message", Buffer.from(S(msg)), false); }
    close(code: number) {
      if (this.readyState !== 1) return;
      this.readyState = 3;
      this.closeCode = code;
      this.emit("close", code);
    }
  }
  class MemTcp extends EventEmitter {
    destroyed = false;
    paused = false;
    readonly writes: string[] = [];
    write(d: string | Buffer) { return (this.writes.push(d.toString()), true); }
    pause() { this.paused = true; }
    resume() { this.paused = false; }
    destroy() {
      this.destroyed = true;
      this.emit("close");
    }
    end() { this.destroy(); }
  }

  let mgr: E.EnvManager;
  let opts: EnvManagerOptions & { envTokens: Record<string, string> };
  const resetMgr = () => {
    opts = { enableLocal: false, envTokens: { phone: "t-phone", other: "t-other" } };
    mgr = new E.EnvManager(opts);
    registerCleanup(() => mgr.close());
  };
  beforeEach(resetMgr);
  const sock = () => {
    const ws = new MemSock();
    mgr.handleEnvWebSocket(ws as never);
    return ws;
  };
  const reg = (lease?: string, over: Partial<Reg> = {}, ws = sock()) => {
    ws.rx({
      type: "env.register", envId: "phone", name: "Phone", token: "t-phone", rootDir: "",
      platform: "android", arch: "arm64", executionKind: "native-device",
      capabilities: ["android-device"], connectionLease: lease, ...over,
    });
    return ws;
  };
  const setLease = (l: string) => mgr.setDeviceConnectionLease("phone", l);
  const stage = (l: string, ttlMs?: number) => mgr.setDeviceConnectionLease("phone", l, { mode: "staged", ttlMs });
  const okReg = [{ type: "hub.registered", envId: "phone" }];

  function startOp(ws: MemSock, operationId: string) {
    ws.rx({
      type: "env.android_status",
      status: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["observe"],
        capabilities: [{ action: "capabilities", available: true }] },
    });
    const result = mgr.requestAndroid("phone", {
      version: 1, deviceId: "phone", hubId: "hub", ticketId: "T-1", conversationId: 1,
      runEpoch: 1, operationId, action: "capabilities", args: {}, deadline: Date.now() + 10_000,
    });
    const sent = ws.sent.at(-1);
    if (sent?.type !== "hub.android_request") throw new Error("Missing Android request");
    return {
      result,
      reply: {
        type: "env.android_result" as const, requestId: sent.requestId,
        result: { version: 1 as const, ticketId: "T-1", runEpoch: 1, action: "capabilities", operationId, status: "completed" as const },
      },
    };
  }

  async function piStream() {
    resetMgr();
    const srv: EventEmitter & { listen: (...args: unknown[]) => unknown; address: () => { port: number }; close: (cb?: () => void) => void } = Object.assign(new EventEmitter(),
      {
      listen: (...args: unknown[]) => {
        const cb = args.at(-1);
        if (typeof cb === "function") cb();
        return srv;
      },
      address: () => ({ port: 1 }),
      close: (cb?: () => void) => cb?.(),
    });
    vi.spyOn(net, "createServer").mockImplementationOnce((...a) => {
      srv.on("connection", a.at(-1) as (...x: unknown[]) => void);
      return srv as never;
    });
    await mgr.start();
    setLease("desktop-route");
    const pi = (p: Partial<Reg> = {}, l = "desktop-route") =>
      reg(l, { rootDir: "/work", platform: "linux", executionKind: "pi-env", capabilities: [P.STREAM_RESUME_CAPABILITY], ...p });
    const old = pi();
    const regMsg = old.sent[0];
    if (regMsg?.type !== "hub.registered" || !regMsg.hubInstanceId) throw new Error("Missing Pi resume");
    const tcp = new MemTcp();
    srv.emit("connection", tcp);
    tcp.emit("data", Buffer.from(S({ envId: "phone", secret: piRelay.command[4], daemonToken: "stdio" }) + "\n"));
    const opening = old.sent.at(-1);
    if (opening?.type !== "hub.open_stream") throw new Error("Missing stream open");
    const { streamId } = opening;
    old.rx({ type: "env.stream_ready", streamId });
    tcp.emit("data", Buffer.from("acknowledged"));
    old.rx({ type: "env.stream_ack", streamId, rxSeq: 1 });
    tcp.emit("data", Buffer.from("unacknowledged"));
    const up = (ws: MemSock, seq: number, d: string) => ws.emit("message", P.encodeSequencedStreamChunk(streamId, seq, Buffer.from(d)), true);
    up(old, 1, "before");
    return { old, tcp, pi, up, streamId, hubId: regMsg.hubInstanceId };
  }

  it("isolates staged attempts, fences sockets & expires TTLs", async () => {
    setLease("active");
    const active = reg("active");
    const op = startOp(active, "op1");
    stage("cand");
    for (const [lease, over, code] of [
      ["cand", { token: "wrong" }, 4001], ["cand", { mobileSpkiSHA256: "AB".repeat(32) }, 4002],
      ["cand", { capabilities: ["fs"] }, 4002], ["unknown", {}, 4009],
    ] as const) is(reg(lease, over).closeCode, code);
    const tryCand = (fn: (w: MemSock) => void) => {
      const w = sock();
      fn(w);
      return (reg("cand", {}, w), w);
    };
    tryCand((w) => w.close(1006));
    tryCand((w) => vi.spyOn(w, "send").mockImplementationOnce(() => w.close(1006)));
    const fail = tryCand((w) => vi.spyOn(w, "send").mockImplementationOnce(() => { throw new Error("tx fail"); }));
    eq([fail.closeCode, active.closeCode], [1011, undefined]);
    has(mgr.getEnvDescriptor("phone")!, { online: true, name: "Phone" });
    active.rx(op.reply);
    await expect(op.result).resolves.toMatchObject({ operationId: "op1" });
    eq([reg("active").sent, reg("cand").sent], [okReg, okReg]);

    setLease("active2");
    const otherO = { envId: "other", token: "t-other" };
    const [a2, other, cand] = [reg("active2"), reg(undefined, otherO), sock()];
    const pin = "ab".repeat(32);
    stage("cand2");
    const op2 = startOp(a2, "op2");
    const replaced = expect(op2.result).rejects.toThrow(/reconnected/);
    const onReg = vi.fn();
    mgr.setClusterHandlers({ onPeerRegistered: onReg });
    a2.once("close", () => {
      eq(cand.sent, okReg);
      has(mgr.getEnvDescriptor("phone")!, { online: true, name: "New", mobileSpkiSHA256: pin });
    });
    reg("cand2", { name: "New", mobileSpkiSHA256: pin }, cand);
    await replaced;
    eq([a2.closeCode, other.closeCode, reg("active2").closeCode, reg().closeCode], [4000, undefined, 4009, 4009]);
    expect(onReg).toHaveBeenCalledExactlyOnceWith("phone", expect.objectContaining({ mobileSpkiSHA256: pin }));
    const cur = startOp(cand, "op3");
    a2.rx({ ...cur.reply, result: { ...cur.reply.result, data: { stale: true } } });
    cand.rx(cur.reply);
    await expect(cur.result).resolves.toEqual(cur.reply.result);

    stage("sup");
    stage("cur");
    is(reg("sup").closeCode, 4009);
    const delayed = sock();
    const fenced = expect(startOp(cand, "op4").result).rejects.toThrow(/lease changed/);
    setLease("imm");
    is(cand.closeCode, 4009);
    await fenced;
    eq([reg("cur", {}, delayed).closeCode, reg("cand2").closeCode, reg("imm").sent], [4009, 4009, okReg]);

    resetMgr();
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const legacy = reg();
    stage("first-cand", 20);
    mgr.setDeviceConnectionLease("other", "first", { mode: "staged", ttlMs: 10 });
    eq([reg("first").closeCode, reg("first-cand", otherO).closeCode], [4009, 4009]);
    vi.advanceTimersByTime(10);
    eq([reg("first", otherO).closeCode, legacy.closeCode], [4009, undefined]);
    eq([reg("first-cand").sent, legacy.closeCode], [okReg, 4000]);
    for (const [ttl, ms] of [[undefined, 60_000], [17, 17]] as const) {
      const base = Date.now() + 10_000;
      vi.setSystemTime(base);
      setLease("act");
      const act = reg("act");
      stage("c1", ttl);
      vi.setSystemTime(base + ms);
      eq([reg("c1").closeCode, act.closeCode], [4009, undefined]);
      stage("c2", ttl);
      vi.setSystemTime(base + 2 * ms - 1);
      eq(reg("c2").sent, okReg);
    }
  });

  it("resumes Pi streams, gates shared tokens & resets", async () => {
    const s = await piStream();
    stage("desktop-route");
    s.old.close(1012);
    is(s.tcp.paused, true);
    const resume = { hubInstanceId: s.hubId, activeStreams: [{ streamId: s.streamId, rxSeq: 1 }] };
    const n1 = s.pi(resume);
    has(n1.sent[0]!, { resumedStreams: [{ streamId: s.streamId, rxSeq: 1 }] });
    eq([s.tcp.paused, s.tcp.destroyed], [false, false]);
    vi.spyOn(n1, "close").mockImplementationOnce((code) => ((n1.closeCode = code), (n1.readyState = 2)));
    s.tcp.emit("data", Buffer.from("overlap-unacked"));
    const n2 = s.pi(resume);
    has(n2.sent[0]!, { type: "hub.registered", resumedStreams: [{ streamId: s.streamId, rxSeq: 1 }] });
    eq([n2.binary.map(P.decodeSequencedStreamChunk).map((c) => c.payload.toString()), n1.closeCode], [["unacknowledged", "overlap-unacked"],
      4000]);
    n1.rx({ type: "env.stream_closed", streamId: s.streamId });
    s.up(n1, 2, "old");
    n1.emit("close", 1012);
    s.up(n2, 1, "dup");
    s.up(n2, 2, "after");
    eq([s.tcp.destroyed, mgr.getEnvDescriptor("phone")?.online, s.tcp.writes], [false, true, ["OK\n", "before", "after"]]);
    s.tcp.emit("data", Buffer.from("next"));
    eq(P.decodeSequencedStreamChunk(n2.binary.at(-1)!), { streamId: s.streamId, seq: 4, payload: Buffer.from("next") });
    opts.authToken = opts.envTokens.phone;
    const mgmt = s.pi(resume);
    eq([mgmt.closeCode, mgmt.sent, n2.readyState, s.tcp.destroyed], [4001, [], 1, false]);

    for (const st of ["open", "closing", "reconnecting"] as const) {
      const { old, tcp, pi, streamId, hubId } = await piStream();
      opts.envTokens.other = opts.envTokens.phone!;
      if (st === "closing") old.readyState = 2;
      if (st === "reconnecting") old.close(1012);
      const next = pi({ hubInstanceId: hubId, activeStreams: [{ streamId, rxSeq: 1 }] });
      if (st === "open") expect(next.sent[0]).not.toHaveProperty("resumedStreams");
      else has(next.sent[0]!, { resumedStreams: [{ streamId, rxSeq: 1 }] });
      is(tcp.destroyed, st === "open");
    }

    for (const sc of ["fresh", "other Hub", "unknown stream", "seq behind", "seq ahead", "staged lease", "rotation",
      "changed token"] as const) {
      const { old, tcp, pi, streamId, hubId } = await piStream();
      const rep = { streamId: sc === "unknown stream" ? streamId + 1 : streamId,
        rxSeq: sc === "seq behind" ? 0 : sc === "seq ahead" ? 3 : 1 };
      if (sc === "staged lease") stage("upgrade");
      if (sc === "rotation") (vi.spyOn(old, "close").mockImplementationOnce(() => { old.readyState = 2; }), mgr.setDeviceCredential("phone",
        "t-rot"));
      if (sc === "changed token") opts.envTokens.phone = "t-rot";
      const rot = sc === "rotation" || sc === "changed token";
      const next = pi({
        hubInstanceId: sc === "other Hub" ? "other" : hubId,
        activeStreams: sc === "fresh" ? [] : [rep],
        ...(rot && { token: "t-rot" }),
      }, sc === "staged lease" ? "upgrade" : "desktop-route");
      expect(next.sent[0]).not.toHaveProperty("resumedStreams");
      eq([next.sent[0]?.type, next.binary, tcp.destroyed], ["hub.registered", [], true]);
    }
  });
});

// 4. Shared native mobile TLS connector harness (public relay + mobile HTTP)
const binary = resolveMobileConnectorBinary();
const localInfo = { hostname: "primary", platform: "linux", arch: "arm64", release: "t", cpu: "t", memoryBytes: 1024,
  ips: ["192.168.42.10"] };
const [protoHdr, pairP, connP, invP] = [{ "x-kulo-mobile-protocol": "2" }, "/api/mobile/pair", "/api/mobile/connection",
  "/api/mobile/invitations"];
const decodeQr = (qr: string): P.MobileInvitationData => {
  const u = new URL(qr);
  is(u.protocol, "kulo:");
  return J(Buffer.from(u.searchParams.get("data")!, "base64url").toString("utf8"));
};
const pairPayload = (d: P.MobileInvitationData, platform: string, deviceName: string, extra = {}) => ({
  invitationId: d.invitationId, invitationToken: d.invitationToken,
  installationId: randomUUID(), attemptId: randomUUID(), deviceName,
  info: { hostname: `test-${platform}`, platform, arch: platform === "watchos" ? "arm64_32" : "arm64", release: "16", cpu: "", memoryBytes: 0, ips: [], ...extra },
});
const tlsFetch = (orig: string, spki: string, p: string, o: { m?: string; b?: unknown; t?: string; h?: Record<string,
  string>; lo?: boolean } = {}) =>
  E.pinnedFetch(new URL(p, orig), {
    method: o.m ?? (o.b !== undefined ? "POST" : "GET"), signal: AbortSignal.timeout(8_000),
    headers: { ...(o.t && { authorization: `Bearer ${o.t}` }), ...(o.b !== undefined && { "content-type": "application/json" }), ...o.h },
    ...(o.b !== undefined && { body: S(o.b) }),
  }, { expectedSpkiSHA256: spki, timeoutMs: 8_000, ...(o.lo && { lookup: loopback }) });
const tlsText = async (orig: string, spki: string, p: string, o?: Parameters<typeof tlsFetch>[3]) => {
  const r = await tlsFetch(orig, spki, p, o);
  return { status: r.status, data: await r.text() };
};
const closeWs = (ws: WebSocket) => (ws.terminate(), waitWsClosed(ws));

async function openServer(opts: { relay?: boolean; stateDir?: string } = {}) {
  if (opts.relay) fs.accessSync(binary, fs.constants.X_OK);
  const ingress = opts.relay ? new E.PublicIngressManager() : undefined;
  const dir = opts.stateDir ?? (opts.relay ? undefined : useTempDir("kulo-mobile-http-"));
  const fix = await createHubFixture({
    prefix: opts.relay ? "kulo-relay-" : "kulo-mobile-http-", enableLocalEnv: false, modelId: opts.relay ? "relay-test" : "mobile-test",
    ...(opts.relay ? { config: { workerEnvIds: [] } } : { provider: "openai", fallback: "已连接", config: { stateDir: dir,
      identityDir: path.join(dir!, "identity"), workerEnvIds: [], model: { baseUrl: "http://127.0.0.1:9/v1" } } }),
    http: { ...(ingress && { publicIngress: ingress }), mobileConnector: { binaryPath: binary, systemTailscaleOrigins: [],
      enableTailscale: false, ...(opts.relay && { listen: "127.0.0.1:0" }) } },
  });
  if (ingress) registerCleanup(() => ingress.stop());
  return { ...fix, server: fix.server!, api: fix.api!, stateDir: dir ?? fix.stateDir, ingress: ingress! };
}

async function startHub(relay = true) {
  const s = await openServer({ relay });
  const init = await s.api.patch<P.DeviceInterconnectionView>("/api/devices", { enabled: true });
  is(init.status, 200);
  const invite = async (body: Record<string, unknown> = {}, headers = relay ? protoHdr : undefined) => {
    const r = await s.api.post<P.MobileInvitation>(invP, body, headers ? { headers } : undefined);
    is(r.status, 201);
    return { inv: r.data, data: decodeQr(r.data.qrValue) };
  };
  const first = await invite(relay ? {} : { name: "Android test" });
  const seed = first.data;
  if (relay) is(seed.version, 2);
  const lanOrigin = seed.candidates.find((c) => c.route === "lan")!.origin;
  const connectorPort = Number(new URL(lanOrigin).port);
  const pub = (orig: string, p: string, o: Parameters<typeof tlsFetch>[3] = {}) =>
    tlsFetch(orig, seed.spkiSHA256, p, { ...o, lo: relay, h: { ...(relay && protoHdr), ...o.h } });
  const pubJson = async <T = any>(orig: string, p: string, o?: Parameters<typeof tlsFetch>[3], status = 200) => {
    const res = await pub(orig, p, o);
    is(res.status, status, `${o?.m ?? "GET"} ${p}`);
    return (await res.json()) as T;
  };
  const tls = (p: string, m = "GET", b?: unknown, t?: string, h?: Record<string, string>) => tlsText(lanOrigin, seed.spkiSHA256, p, { m, b, t,
    h });
  const st = async (p: string, m = "GET", b?: unknown, t?: string, h?: Record<string, string>) => (await tls(p, m, b, t, h)).status;
  const apiSt = async (m: string, p: string, b?: unknown, token?: string | null, headers?: Record<string, string>) => (await s.api.request(m,
    p, { body: b, token, headers })).status;
  const tlsJson = async <T = any>(p: string, m = "GET", b?: unknown, t?: string, status = 200) => {
    const r = await tls(p, m, b, t);
    is(r.status, status, `${m} ${p}`);
    return J(r.data) as T;
  };
  const pairDesktop = async (name: string, hubUrl: string, info: Record<string, unknown>, rootDir?: string) => {
    const inv = await s.api.post<P.DeviceInvitation>("/api/devices/invitations", { name, hubUrl });
    is(inv.status, 201);
    const pr = await s.api.post<P.DevicePeerConfig>("/api/devices/pair", { inviteToken: /'([A-Za-z0-9_-]+)'$/.exec(inv.data.command)![1]!,
      info, ...(rootDir && { rootDir }) }, { token: null });
    is(pr.status, 200);
    return pr.data;
  };
  const pairIphone = async () => {
    const { data } = await invite({ name: "iPhone 16 Pro" });
    return tlsJson<P.MobilePairingProfile>(pairP, "POST", pairPayload(data, "ios", "iPhone 16 Pro", { release: "18.3", cpu: "A18 Pro",
      model: "iPhone17,1" }));
  };
  const view = async () => (await s.api.get<P.DeviceInterconnectionView>("/api/devices")).data;
  return { ...s, view, invitation: first.inv, seed, invite, lanOrigin, connectorPort, pairBody: pairPayload(seed, "android", "Android test"),
    pub, pubJson, tls, st, apiSt, tlsJson, pairDesktop, pairIphone, primaryId: init.data.currentDeviceId };
}
type Hub = Awaited<ReturnType<typeof startHub>>;

async function denyUpgrade(f: Hub, id: string, tok: string, status: 401 | 403) {
  const ws = new WebSocket(new URL("/ws/relay", f.server.envWsUrl), P.KULO_RELAY_SUBPROTOCOL,
    { headers: { authorization: `Bearer ${tok}`, "x-kulo-device-id": id }, handshakeTimeout: 5_000 });
  registerCleanup(() => closeWs(ws));
  await expect(once(ws, "open")).rejects.toThrow(`Unexpected server response: ${status}`);
}

async function startRelay(f: Hub, mode: "direct-tcp" | "ws-relay") {
  const info = { ...localInfo, hostname: "relay", ips: ["192.168.42.20"] };
  const [peer, cli, ingress, reports] = [await f.pairDesktop("Relay", "http://192.168.42.10:7788", info, f.stateDir),
    await connectWsClient<P.HubToEnvControlMessage>(f.server.envWsUrl), new E.PublicIngressManager(), [] as P.EnvRelayStatusReport[]];
  let lastCfg: P.HubRelayConfigDirective | undefined;
  let holdReports = false;
  const sendReport = (r: P.EnvRelayStatusReport) => {
    if (cli.ws.readyState === WebSocket.OPEN) cli.send({ type: "env.relay_status", ...r });
  };
  const relay = new RelayServer({
    publicIngress: ingress, getWsRelayTarget: () => ({ url: f.server.envWsUrl, envToken: peer.envToken, deviceId: peer.deviceId }),
    onStatusChange: (r) => { reports.push(r); if (!holdReports) sendReport(r); },
  });
  registerCleanup(() => Promise.all([relay.close(), ingress.stop()]));
  let [registered, ctrlErr] = [false, undefined as unknown];
  const apply = async (d: P.HubRelayConfigDirective) => {
    lastCfg = d;
    const directTargets = mode === "ws-relay" ? [] : d.directTargets.filter((t) => t.transport === "lan" && t.port === f.connectorPort).map((t) => ({ ...t,
      host: "127.0.0.1" }));
    await relay.applyConfig({ ...d, directTargets });
  };
  cli.ws.on("message", async (raw) => {
    const m = J(raw.toString()) as P.HubToEnvControlMessage;
    try {
      if (m.type === "hub.registered") {
        registered = true;
        if (m.relayConfig) await apply(m.relayConfig);
      } else if (m.type === "hub.relay_config") {
        await apply(m);
      } else if (m.type === "hub.public_probe") {
        const res = await E.probePublicEndpoint(m);
        if (cli.ws.readyState === WebSocket.OPEN) cli.send({ type: "env.public_probe_result", ...res });
      }
    } catch (e) { ctrlErr = e; }
  });
  cli.send({ type: "env.register", envId: peer.deviceId, name: peer.name, rootDir: peer.rootDir, token: peer.envToken, platform: "linux",
    arch: "arm64", capabilities: [P.PUBLIC_RELAY_CAPABILITY], info, publicIps: [] });
  await vi.waitFor(() => is(registered, true), { timeout: 5_000 });
  const port = await freePort();
  const route = `/api/devices/${peer.deviceId}/public-access`;
  const disabled = { enabled: false, allowRelay: false, port, customHost: relayHost };
  is((await f.api.put(route, disabled)).status, 200);
  await denyUpgrade(f, peer.deviceId, peer.envToken, 403);
  is(ingress.isListening(), false);
  await expect(once(net.connect(port, "127.0.0.1"), "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  is((await f.api.put(route, { ...disabled, enabled: true, allowRelay: true })).status, 200);
  await vi.waitFor(() => {
    if (ctrlErr) throw ctrlErr;
    has(reports.at(-1)!, { state: "listening", backhaulMode: mode, listenPort: port });
  }, { timeout: 8_000 });
  has(lastCfg!, { enabled: true, hubId: f.seed.hubId, expectedSpkiSHA256: f.seed.spkiSHA256, wsRelayPath: "/ws/relay" });
  return { ingress, relay, peer, port, origin: `https://${relayHost}:${port}`, reports,
    pauseReports() { holdReports = true; },
    resumeReports() { holdReports = false; sendReport(reports.at(-1)!); },
  };
}

async function pairMobile(f: Hub, orig: string, inv?: P.MobileInvitationData, platform = "android", name = "Phone") {
  const data = inv ?? (await f.invite()).data;
  return f.pubJson<P.MobilePairingProfile>(orig, pairP, { b: pairPayload(data, platform, name, { ...localInfo, platform,
    hostname: name.toLowerCase(), ips: [] }) });
}

async function clientPing(orig: string, p: P.MobilePairingProfile) {
  const url = new URL("/ws/client", orig);
  url.protocol = "wss:";
  const ws = E.createPinnedWebSocket(url, { expectedSpkiSHA256: p.spkiSHA256, lookup: loopback, handshakeTimeout: 5_000,
    headers: { Authorization: `Bearer ${p.clientToken}` } });
  registerCleanup(() => closeWs(ws));
  const reqId = randomUUID();
  let [snap, ack] = [undefined as unknown, undefined as string | undefined];
  ws.on("message", (raw) => {
    const m = J(raw.toString());
    if (m.type === "hub.snapshot") snap = m.deliveryIdentity;
    if (m.type === "hub.ack" && m.requestId === reqId) ack = m.action;
  });
  await once(ws, "open");
  ws.send(S({ type: "client.ping", requestId: reqId }));
  await vi.waitFor(() => eq([ack, snap], ["client.ping", expect.objectContaining({ hubId: p.hubId, principalId: p.deviceId })]),
    { timeout: 8_000 });
  await closeWs(ws);
}

async function rejectPlaintext(port: number, protectedPorts: number[]) {
  const [dests, ch, rx] = [[] as number[], channel("net.client.socket"), [] as Buffer[]];
  const obs = (d: unknown) => (d as { socket: net.Socket }).socket.once("connect",
    function (this: net.Socket) { if (this.remotePort) dests.push(this.remotePort); });
  ch.subscribe(obs);
  registerCleanup(() => ch.unsubscribe(obs));
  const sock = net.connect(port, "127.0.0.1");
  let err: Error | undefined;
  sock.on("data", (c) => rx.push(c)).on("error", (e) => { if ((e as NodeJS.ErrnoException).code !== "ECONNRESET") err = e; });
  sock.setTimeout(4_000, () => sock.destroy(new Error("Plaintext stayed open")));
  const closed = new Promise<void>((r) => sock.once("close", () => r()));
  sock.end("GET /api/mobile/info HTTP/1.1\r\nHost: relay.kulo.test\r\n\r\n");
  await closed;
  if (err) throw err;
  eq([rx.length, dests.includes(port), dests.filter((d) => protectedPorts.includes(d))], [0, true, []]);
}

async function rawTls(orig: string, pin: string, socket?: net.Socket) {
  const { hostname, port } = new URL(orig);
  const s = tls.connect({ host: "127.0.0.1", port: Number(port), servername: hostname, rejectUnauthorized: false, socket,
    ALPNProtocols: ["http/1.1"], allowHalfOpen: true });
  registerCleanup(() => s.destroy());
  s.setTimeout(8_000, () => s.destroy(new Error("Raw TLS timed out")));
  await once(s, "secureConnect");
  const err = verifyPeerSpkiSha256(s.getPeerCertificate(true), pin);
  if (err) return (s.destroy(), Promise.reject(err));
  return s;
}

async function rawGet(s: tls.TLSSocket, orig: string, pathname: string, tok?: string, after?: () => Promise<void>) {
  const req = `GET ${pathname} HTTP/1.0\r\nHost: ${new URL(orig).host}\r\nConnection: close\r\n${tok ? `Authorization: Bearer ${tok}\r\n` : ""}X-Kulo-Mobile-Protocol: 2\r\n\r\n`;
  const reply: Buffer[] = [];
  s.write(req);
  await Promise.all([(async () => { for await (const c of s) reply.push(Buffer.from(c)); })(), after?.()]);
  if (!s.destroyed && !s.writableEnded) s.end();
  const bytes = Buffer.concat(reply);
  const sep = bytes.indexOf("\r\n\r\n");
  expect(sep).toBeGreaterThan(0);
  return { status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(bytes.subarray(0, bytes.indexOf("\r\n")).toString())?.[1]),
    body: bytes.subarray(sep + 4) };
}

async function halfClosedMedia(f: Hub, orig: string, p: P.MobilePairingProfile) {
  let [hold, goDone, hubFin] = [false, false, false];
  const cipher: Buffer[] = [];
  const delay = net.createServer({ allowHalfOpen: true }, (fromHub) => {
    const go = net.connect({ host: "127.0.0.1", port: f.connectorPort, allowHalfOpen: true });
    registerCleanup(() => go.destroy());
    fromHub.on("error", () => go.destroy());
    go.on("error", () => { if (!goDone) fromHub.destroy(); });
    fromHub.pipe(go);
    go.on("data", (c: Buffer) => (hold ? cipher.push(c) : fromHub.write(c)));
    go.once("end", () => ((goDone = true), fromHub.unpipe(go), fromHub.resume(), go.end()));
    fromHub.once("end", () => ((hubFin = true), fromHub.end(Buffer.concat(cipher))));
  });
  const spy = vi.spyOn(MobileConnector.prototype, "activeListenPort", "get").mockReturnValue(await listenServer(delay));
  let sock: tls.TLSSocket;
  try { sock = await rawTls(orig, p.spkiSHA256); } finally { spy.mockRestore(); }
  hold = true;
  const res = await rawGet(sock, orig, "/api/mobile/probe/media", p.clientToken, async () => {
    await vi.waitFor(() => is(goDone, true), { timeout: 4_000 });
    expect(cipher.reduce((n, b) => n + b.length, 0)).toBeGreaterThan(64 * 1024);
    is(hubFin, false);
    sock.end();
  });
  is(hubFin, true);
  return res;
}

describe.skipIf(!(process.platform === "darwin" && process.arch === "arm64") && !fs.existsSync(binary))("public ingress through real mobile TLS connector",
  () => {
  beforeEach(() => {
    vi.spyOn(E, "collectDeviceSystemInfo").mockReturnValue(localInfo);
    vi.spyOn(E, "collectDevicePublicIps").mockReturnValue([]);
    const origStatus = MobileConnector.prototype.status;
    vi.spyOn(MobileConnector.prototype, "status").mockImplementation(async function (this: MobileConnector) {
      const st = await origStatus.call(this);
      const port = this.localListenPort;
      if (!port) throw new Error("Missing connector port");
      return { ...st, candidates: [{ route: "lan",
        origin: `https://192.168.42.10:${port}` }, { route: "tailscale", origin: `https://100.64.42.10:${port}` }] };
    });
  });

  it("pairs over direct-tcp, retains routes & attributes ingress", async () => {
    const f = await startHub();
    is(f.ingress.isListening(), false);
    const route = `/api/devices/${f.primaryId}/public-access`;
    is((await f.api.put(route, { enabled: true, port: f.server.port })).status, 400);
    const primaryPort = await freePort();
    const cfg = { enabled: true, port: primaryPort, customHost: `  ${primaryHost}  ` };
    is((await f.api.put(route, cfg)).status, 200);
    const localState = () => f.view().then((v) => v.devices.find((d) => d.id === f.primaryId)!);
    eq([(await localState()).publicAccess?.customHost, readJson<{ localPublicAccess: { customHost: string } }>(f.stateDir,
      "devices.json").localPublicAccess.customHost], [primaryHost, primaryHost]);
    const pOrig = `https://${primaryHost}:${primaryPort}`;
    has((await f.api.post(route + "/verify", {})).data!, { state: "unverified_local" });
    const relay = await startRelay(f, "direct-tcp");
    await vi.waitFor(async () => is((await f.view()).devices.find((d) => d.id === relay.peer.deviceId)?.publicAccessStatus?.state, "ready"),
      { timeout: 10_000 });
    await rejectPlaintext(relay.port, [f.server.port, f.connectorPort]);

    const hdrs = { "x-kulo-probe-nonce": randomUUID(), "x-kulo-hub-id": f.seed.hubId };
    const probe = (o = relay.origin, h = hdrs) => f.pub(o, "/api/mobile/info", { h });
    const p1 = await probe();
    const rProof = p1.headers.get("x-kulo-probe-proof");
    eq([p1.status, (await probe()).headers.get("x-kulo-probe-proof")], [200, rProof]);
    expect(rProof).toMatch(/^[a-f0-9]{64}$/);
    const pProof = (await probe(pOrig)).headers.get("x-kulo-probe-proof");
    expect(pProof).toMatch(/^[a-f0-9]{64}$/);
    expect(pProof).not.toBe(rProof);
    is((await probe(relay.origin, { ...hdrs, "x-kulo-hub-id": "other" })).status, 404);

    const profile = await pairMobile(f, relay.origin);
    const t = profile.clientToken;
    const expected = ["lan", "public", "relay", "tailscale"];
    const prios: Record<string, number> = { lan: 0, public: 1, relay: 3, tailscale: 4 };
    eq([[...new Set(profile.candidates.map((c) => c.route))], profile.candidates.map((c) => c.priority)], [expected,
      profile.candidates.map((c) => prios[c.route])]);
    eq(profile.candidates, expect.arrayContaining([
      expect.objectContaining({ route: "public", origin: pOrig }),
      expect.objectContaining({ route: "relay", origin: relay.origin, relayNodeId: relay.peer.deviceId }),
    ]));
    const conn = await f.pubJson<P.MobilePublicProfile>(relay.origin, connP, { t });
    eq([conn.candidates, conn.deviceId], [profile.candidates, profile.deviceId]);
    expect(conn).not.toHaveProperty("clientToken");
    await clientPing(relay.origin, profile);
    const fromPhone = await f.pubJson<P.DeviceInterconnectionView>(relay.origin, "/api/devices", { t });
    is(fromPhone.canManagePublicAccess, false);
    expect(fromPhone).not.toHaveProperty("discoverableRelays");
    has(await f.pubJson(relay.origin, route, { m: "PUT", b: cfg, t }, 403), { code: "public_access_control_required" });
    eq([(await f.pub(pOrig, connP, { t: ADMIN })).status, (await f.pub(pOrig, "/api/mobile/info")).status,
      (await localState()).publicAccessStatus?.state], [401, 200, "unverified_local"]);
    eq([(await f.pub(pOrig, connP, { t })).status, (await localState()).publicAccessStatus?.state], [200, "ready"]);

    const issued = await f.api.post<P.MobileInvitation>(invP, { targetPlatform: "watchos" });
    eq([issued.status, issued.data.invitation?.candidates.map((c) => c.route)], [201, expected]);
    const watch = await pairMobile(f, pOrig, issued.data.invitation!, "watchos", "Watch");
    const watchRow = () => f.view().then((v) => v.devices.find((d) => d.id === watch.deviceId));
    const reqId = randomUUID();
    has(await f.pubJson(relay.origin, "/api/client/commands", { b: { type: "state.sync", requestId: reqId }, t: watch.clientToken }), {
      ok: true, ack: { type: "hub.ack", action: "state.sync", requestId: reqId },
      snapshot: { deliveryIdentity: { hubId: watch.hubId, principalId: watch.deviceId } },
    });
    has((await watchRow())!, { deviceKind: "watchos", status: "online", connectionMode: "direct-relay", transportRoute: "relay", relayNodeId: relay.peer.deviceId });
    has(await f.pubJson(pOrig, "/api/tickets", { t: watch.clientToken }), { tickets: expect.any(Array), slots: expect.any(Object),
      ticketRevision: expect.any(Number) });
    has((await watchRow())!, { connectionMode: "direct-public", transportRoute: "public" });
    expect((await watchRow())!.relayNodeId).toBeUndefined();
  });

  it("identifies a desktop connected through direct TCP when the relay snapshot arrives after registration", async () => {
    const f = await startHub(), relay = await startRelay(f, "direct-tcp");
    const laptop = await f.pairDesktop("Laptop", "http://192.168.42.10:7788", { ...localInfo, hostname: "laptop" });
    const row = async () => (await f.view()).devices.find((d) => d.id === laptop.deviceId)!;
    relay.pauseReports();
    const url = new URL("/ws/env", relay.origin);
    url.protocol = "wss:";
    const ws = E.createPinnedWebSocket(url, { expectedSpkiSHA256: f.seed.spkiSHA256, lookup: loopback, handshakeTimeout: 5_000 });
    registerCleanup(() => closeWs(ws));
    await once(ws, "open");
    ws.send(S({ type: "env.register", envId: laptop.deviceId, name: laptop.name, token: laptop.envToken,
      platform: "darwin", arch: "arm64", rootDir: "/tmp", capabilities: ["fs"] }));
    await waitFor(async () => (await row()).status === "online");
    expect(await row()).not.toHaveProperty("transportRoute");
    expect(relay.reports.at(-1)?.directForwards?.length).toBeGreaterThan(0);
    relay.resumeReports();
    await vi.waitFor(async () => has(await row(), { status: "online", transportRoute: "relay", relayNodeId: relay.peer.deviceId }),
      { timeout: 5_000 });
    is(ws.readyState, WebSocket.OPEN);
  });

  it("carries 4 TLS streams, WS & half-closed media over /ws/relay", async () => {
    const f = await startHub();
    const [relay, socks] = [await startRelay(f, "ws-relay"), undefined as never];
    void socks;
    const p = await pairMobile(f, relay.origin);
    await denyUpgrade(f, relay.peer.deviceId, p.clientToken, 401);
    has(await f.pubJson(relay.origin, connP, { t: p.clientToken }), { hubId: f.seed.hubId, deviceId: p.deviceId });
    await clientPing(relay.origin, p);
    has((await f.view()).devices.find((d) => d.id === p.deviceId)!, { transportRoute: "relay", relayNodeId: relay.peer.deviceId });
    const conns = await Promise.all(Array.from({ length: 4 }, () => rawTls(relay.origin, p.spkiSHA256)));
    is(relay.reports.some((r) => r.backhaulMode === "ws-relay" && r.activeConnections >= 4), true);
    const [info, conn, media, hidden] = await Promise.all([
      rawGet(conns[0]!, relay.origin, "/api/mobile/info"), rawGet(conns[1]!, relay.origin, connP, p.clientToken),
      rawGet(conns[2]!, relay.origin, "/api/mobile/probe/media", p.clientToken), rawGet(conns[3]!, relay.origin, "/api/health"),
    ]);
    eq([info.status, conn.status, media.status, hidden.status], [200, 200, 200, 404]);
    eq([J(info.body.toString()).hubId, J(conn.body.toString()).deviceId, hidden.body.toString().trim()], [p.hubId, p.deviceId, "Not Found"]);
    is(media.body.equals(Buffer.from("Kulo mobile transport media probe.\n".repeat(2048))), true);
    const tail = await halfClosedMedia(f, relay.origin, p);
    eq([tail.status, tail.body.equals(media.body)], [200, true]);
    await vi.waitFor(() => is(relay.reports.at(-1)?.activeConnections, 0));
    await rejectPlaintext(relay.port, [f.server.port, f.connectorPort]);
  });

  it("promotes live relay listener without rebinding", async () => {
    const [oldHub, newHub] = [await startHub(), await startHub()];
    expect(newHub.seed.hubId).not.toBe(oldHub.seed.hubId);
    expect(newHub.seed.spkiSHA256).not.toBe(oldHub.seed.spkiSHA256);
    const binds = vi.spyOn(net.Server.prototype, "listen");
    const relay = await startRelay(oldHub, "direct-tcp");
    const listener = binds.mock.instances.find((s) => (s.address() as net.AddressInfo | null)?.port === relay.port);
    if (!listener) throw new Error("Missing listener");
    is((await oldHub.pubJson(relay.origin, "/api/mobile/info")).hubId, oldHub.seed.hubId);
    const [close, before, already] = [vi.spyOn(listener, "close"), calls(binds), net.connect(relay.port, "127.0.0.1")];
    registerCleanup(() => already.destroy());
    await once(already, "connect");
    await relay.ingress.setLocalHubTarget({ listenPort: relay.port, port: newHub.connectorPort, expectedSpkiSHA256: newHub.seed.spkiSHA256 });
    eq([relay.ingress.mode, listener.listening, calls(binds), calls(close)], ["local-hub", true, before, 0]);
    const ans = await rawGet(await rawTls(relay.origin, newHub.seed.spkiSHA256, already), relay.origin, "/api/mobile/info");
    eq([ans.status, J(ans.body.toString()).hubId], [200, newHub.seed.hubId]);
    await relay.relay.close();
    has(await newHub.pubJson(relay.origin, "/api/mobile/info"), { hubId: newHub.seed.hubId });
    eq([calls(close), relay.reports.some((r) => r.errorCode === "public_port_in_use")], [0, false]);
  });
});

// 5. Real mobile HTTP boundaries, Watch invitations, Push, Health & restart
describe.skipIf(!fs.existsSync(binary))("real mobile TLS Hub integration", () => {
  const envReg = (p: P.MobilePairingProfile, platform: string, capabilities: readonly string[], lease?: string) =>
    S({ type: "env.register", envId: p.deviceId, name: p.name, rootDir: "", platform, arch: "arm64", capabilities,
      executionKind: "native-device", ...(lease && { connectionLease: lease }), token: p.envToken });
  async function openEnvWs(orig: string, p: P.MobilePairingProfile, lease: string, platform = "android", caps = ["android-device"]) {
    const url = new URL("/ws/env", orig);
    url.protocol = "wss:";
    const ws = new WebSocket(url, { rejectUnauthorized: false });
    registerCleanup(() => ws.terminate());
    await new Promise<void>((res, rej) => {
      ws.once("error", rej).once("open", () => ws.send(envReg(p, platform, caps, lease)));
      ws.on("message", (raw) => { if (J(raw.toString()).type === "hub.registered") res(); });
    });
    return ws;
  }

  it("enforces Watch invites, TLS pairing, probes & restart", async () => {
    const f = await startHub(false);
    const phone = await f.pairIphone();
    is(await f.apiSt("POST", pairP, f.pairBody, null), 403);
    has(await f.tlsJson("/api/mobile/info"), { hubId: f.seed.hubId, supportsPresence: true, capabilities: expect.arrayContaining(["push-v1",
      "presence-v1", "apple-health-v1"]) });
    const android = await f.tlsJson<P.MobilePairingProfile>(pairP, "POST", f.pairBody);
    is(android.clientToken !== android.envToken && android.clientToken.length > 32, true);
    has(await f.tlsJson(pairP, "POST", f.pairBody), { deviceId: android.deviceId, clientToken: android.clientToken,
      envToken: android.envToken });
    is(await f.st(pairP, "POST", { ...f.pairBody, attemptId: randomUUID() }), 409);
    const pub = await f.tls(connP, "GET", undefined, android.clientToken);
    eq([pub.status, J(pub.data).hubId, pub.data.includes(android.clientToken) || pub.data.includes(android.envToken)], [200, android.hubId,
      false]);
    eq([await f.st(connP, "GET", undefined, android.envToken), await f.apiSt("DELETE",
      `${invP}/${f.invitation.id}`), await f.st(connP, "GET", undefined, android.clientToken)], [401, 200, 200]);

    const watchReq = { targetPlatform: "watchos", deviceNameHint: "Apple Watch", companionDeviceId: android.deviceId };
    is(await f.apiSt("POST", invP), 201);
    for (const [b, tok, hdr] of [
      [undefined, phone.clientToken, undefined], [{ targetPlatform: "ios" }, phone.clientToken, undefined],
      [{ targetPlatform: "android" }, phone.clientToken, undefined], [watchReq, android.clientToken, undefined],
      [watchReq, phone.clientToken, { origin: "https://other.example" }],
    ] as const) is(await f.st(invP, "POST", b, tok, hdr), 403);
    eq([
      await f.apiSt("POST", invP, watchReq, phone.clientToken),
      await f.st(`${invP}?token=${encodeURIComponent(phone.clientToken)}`, "POST", watchReq),
      await f.apiSt("POST", invP, { ...watchReq, companionDeviceId: android.deviceId }),
      await f.apiSt("POST", invP, { ...watchReq, companionDeviceId: phone.deviceId }),
    ], [403, 403, 400, 201]);

    const t0 = Date.now();
    const issued = await f.tlsJson<P.MobileInvitation>(invP, "POST", watchReq, phone.clientToken, 201);
    expect(issued.expiresAt - t0).toBeGreaterThanOrEqual(5 * 60_000);
    expect(issued.expiresAt - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    const inv = issued.invitation!;
    is(issued.companionDeviceId, phone.deviceId);
    const wIn = pairPayload(inv, "watchos", "My Watch", { release: "12", cpu: "Watch" });
    eq([await f.st(pairP, "POST", { ...wIn, companionDeviceId: android.deviceId }), await f.st(pairP, "POST", { ...wIn, info: { ...wIn.info,
      platform: "android" } })], [409, 409]);
    const watch = await f.tlsJson<P.MobilePairingProfile>(pairP, "POST", wIn);
    has(watch, { deviceId: inv.deviceId, companionDeviceId: phone.deviceId, targetPlatform: "watchos", candidates: inv.candidates });
    for (const [p, b, tok, code] of [
      [invP, watchReq, watch.clientToken, 403], [`${connP}/lease`, {}, watch.clientToken, 403],
      [pairP, { ...wIn, attemptId: randomUUID() }, undefined, 409], [pairP, { ...wIn, companionDeviceId: phone.deviceId }, undefined, 200],
    ] as const) is(await f.st(p, "POST", b, tok), code);

    const envUrl = new URL("/ws/env", f.lanOrigin);
    envUrl.protocol = "wss:";
    for (const [prof, platform, caps, code] of [[watch, "android", ["android-device"], 4001], [android, "watchOS", [], 4002]] as const) {
      const ws = new WebSocket(envUrl, { rejectUnauthorized: false });
      registerCleanup(() => ws.terminate());
      const closed = new Promise<number>((res, rej) => ws.once("close", res).once("error", rej));
      ws.once("open", () => ws.send(envReg(prof, platform, caps)));
      is(await closed, code);
    }
    is(f.hub.envManager.listEnvs().some((e) => e.id === watch.deviceId), false);

    const aLease = (await f.tlsJson(`${connP}/lease`, "POST", {}, android.clientToken)).lease;
    const envWs = await openEnvWs(f.lanOrigin, android, aLease);
    let envClosed = false;
    envWs.once("close", () => { envClosed = true; });
    for (const role of ["client", "env"] as const) {
      const u = new URL(`/ws/mobile-probe?role=${role}`, f.lanOrigin);
      u.protocol = "wss:";
      const ws = new WebSocket(u, { rejectUnauthorized: false,
        headers: { authorization: `Bearer ${role === "client" ? android.clientToken : android.envToken}` } });
      await new Promise<void>((res, rej) => {
        ws.once("error", rej).once("open", () => ws.send("transport-nonce"));
        ws.once("message", (raw) => (raw.toString() === "transport-nonce" ? res() : rej(new Error("Wrong echo"))));
      });
      ws.terminate();
    }
    const media = await f.tls("/api/mobile/probe/media", "GET", undefined, android.clientToken);
    eq([media.data, envClosed], ["Kulo mobile transport media probe.\n".repeat(2048), false]);
    throws(() => f.hub.envManager.createExecutionEnv(android.deviceId, "/"));

    const iLease = (await f.tlsJson(`${connP}/lease`, "POST", {}, phone.clientToken)).lease;
    await openEnvWs(f.lanOrigin, phone, iLease, "ios", []);
    const devView = await f.view();
    has(devView.devices.find((d) => d.id === phone.deviceId)!, { deviceKind: "ios", info: expect.objectContaining({ model: "iPhone17,1" }) });
    has(devView.devices.find((d) => d.id === android.deviceId)!, { deviceKind: "android" });
    has(f.hub.envManager.getEnvDescriptor(phone.deviceId)!, { platform: "ios", executionKind: "native-device", capabilities: [],
      online: true });
    eq([await f.apiSt("DELETE", `/api/devices/${android.deviceId}`, { force: true }), await f.st(connP, "GET", undefined, android.clientToken), await f.st(pairP, "POST", f.pairBody)], [200, 401, 401]);

    const [connDir, up] = [useTempDir("kulo-mobile-restart-"), await createMockHttpServer({ "*": "test" })];
    const connIn = { stateDir: connDir, hubId: "stable-mobile-hub", upstream: async () => up.url, options: { binaryPath: binary,
      enableTailscale: false, systemTailscaleOrigins: [] } };
    const [c1, c2] = [new MobileConnector(connIn), new MobileConnector(connIn)];
    registerCleanup(() => Promise.all([c1.close(), c2.close()]));
    const [before] = [await c1.status()];
    await c1.close();
    const after = await c2.status();
    const portOf = (s: { candidates: Array<{ route: string; origin: string }> }) => new URL(s.candidates.find((e) => e.route === "lan")!.origin).port;
    eq([after.spkiSHA256, portOf(after)], [before.spkiSHA256, portOf(before)]);

    const sDir = useTempDir("kulo-mobile-autorestore-");
    const h1 = await openServer({ stateDir: sDir });
    await h1.api.patch("/api/devices", { enabled: true });
    const rInv = decodeQr((await h1.api.post<P.MobileInvitation>(invP, { name: "Android" })).data.qrValue);
    const rOrig = rInv.candidates.find((c) => c.route === "lan")!.origin;
    const p = J((await tlsText(rOrig, rInv.spkiSHA256, pairP, { m: "POST", b: pairPayload(rInv, "android",
      "Android") })).data) as P.MobilePairingProfile;
    await h1.close();

    const h2 = await openServer({ stateDir: sDir });
    const connReq = () => tlsText(rOrig, rInv.spkiSHA256, connP, { t: p.clientToken });
    const waitConn = () => waitFor(async () => {
      const r = await connReq();
      return r.status === 200 ? J(r.data) : false;
    }, { retryOnError: true, intervalMs: 100 });
    is((await waitConn()).hubId, p.hubId);
    await h2.api.patch("/api/devices", { enabled: false });
    await expect(connReq()).rejects.toThrow();
    await h2.api.patch("/api/devices", { enabled: true });
    is((await waitConn()).deviceId, p.deviceId);
  });

  it("enforces mobile, desktop, assistant, push & Health gates", async () => {
    const f = await startHub(false);
    const android = await f.tlsJson<P.MobilePairingProfile>(pairP, "POST", f.pairBody);
    const dInfo = { hostname: "desktop", platform: process.platform, arch: process.arch, release: "test", cpu: "test", memoryBytes: 1024,
      ips: [] };
    const [ios, peer] = [await f.pairIphone(), await f.pairDesktop("Desktop Peer", "https://hub.example.test", dInfo)];
    const aTok = android.clientToken;
    const mob = (p: string, m = "GET", b?: unknown, h?: Record<string, string>) => f.tls(p, m, b, aTok, h);
    const apiData = async (p: string, token?: string) => (await f.api.get(p, token ? { token } : undefined)).data!;
    const peerP = `/api/devices/${encodeURIComponent(peer.deviceId)}`;

    has(await apiData(connP, aTok), { code: "mobile_tls_required" });
    is(await f.apiSt("POST", invP, { name: "Nested" }, aTok), 403);
    has(await apiData(connP, peer.clientToken), { hubId: f.seed.hubId, tailscale: expect.anything() });
    const pInvRes = await f.api.post<P.MobileInvitation>(invP, { name: "Peer Phone" }, { token: peer.clientToken });
    expect(pInvRes.data.qrValue).toContain("data=");
    eq([
      await f.apiSt("DELETE", `${invP}/${pInvRes.data.id}`, undefined, peer.clientToken),
      await f.apiSt("GET", connP, undefined, peer.clientToken, { "x-forwarded-for": "203.0.113.5" }),
      await f.apiSt("POST", `${invP}?token=${encodeURIComponent(peer.clientToken)}`, { name: "Blocked" }, null),
    ], [200, 403, 403]);

    const now = Date.now();
    await f.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      for (const n of [1, 2]) upsertAssistantCardInDoc(doc,
        { situationId: situationIdFromKey(`lark:mobile-${n}`), situationKey: `lark:mobile-${n}`, kind: "fyi", sourceApp: "com.electron.lark", sourceLabel: "飞书", title: `提醒 ${n}`, summary: `测试 ${n}`, now });
    }, BACKGROUND_CONTEXT);
    const [it1, it2] = (await f.hub.getAssistantItemsSnapshot()).items;
    is((await mob(`/api/assistant/items/${encodeURIComponent(it1!.id)}/action`, "POST", { expectedRevision: it1!.revision, action: "acknowledge" })).status, 200);
    is((await mob("/api/assistant/items/dismiss", "POST", { items: [{ id: it2!.id, expectedRevision: it2!.revision,
      expectedUpdatedAt: it2!.updatedAt }] })).status, 200);

    for (const [p, exp] of [["/api/devices", { canManageHub: true, canManageStandby: false }], ["/api/connections", { localHost: false,
      canManageHub: false }], ["/api/assistant", { localHost: false, canManageHub: false }]] as const) has(await f.tlsJson(p, "GET", undefined,
      aTok), exp);
    is((await f.tlsJson(peerP, "PATCH", { name: "Renamed" }, aTok)).devices.find((d: { id: string }) => d.id === peer.deviceId)?.name,
      "Renamed");

    const mobInv = await f.tlsJson("/api/devices/invitations", "POST", { name: "Laptop", hubUrl: "https://hub.example.test" }, aTok, 201);
    is((await mob(`/api/devices/invitations/${encodeURIComponent(mobInv.id)}`, "DELETE")).status, 200);
    const mem = await f.tlsJson("/api/builtin-memory", "GET", undefined, aTok);
    const tog = await f.tlsJson("/api/builtin-memory/enabled", "POST", { enabled: !mem.enabled, expectedRevision: mem.revision }, aTok);
    is((await mob("/api/builtin-memory/clear", "POST", { confirm: true, expectedEpoch: tog.clearTargetEpoch,
      operationId: "mobile-clear-1" })).status, 200);

    const topics = await f.tlsJson("/api/topics", "GET", undefined, aTok);
    const rootTopic = topics.items.find((t: { id: string }) => t.id === "root");
    is((await mob("/api/topics/root/archive", "POST", { expectedConversationId: rootTopic.conversationId })).status, 200);
    eq(await f.tlsJson("/api/devices/ssh/jobs", "GET", undefined, aTok), { jobs: [] });
    const badConn = "connection-11111111-2222-3333-4444-555555555555";
    const sshMiss = await mob("/api/devices/ssh/jobs", "POST", { connectionId: badConn });
    eq([sshMiss.status, J(sshMiss.data).code], [400, "device_ssh_credential_ineligible"]);

    const snap = await f.tlsJson("/api/settings", "GET", undefined, aTok);
    const nextTrust = snap.blocks.executor.value.executionTrustMode === "trusted" ? "sandboxed" : "trusted";
    const stdioBody = { kind: "mcp", name: "Cmd", mcpTransport: "stdio", mcpCommand: "echo", mcpArgs: ["hi"] };
    const stdioCreated = await f.api.post<{ connection?: { id: string } }>("/api/connections", stdioBody);
    is(stdioCreated.status, 201);
    const stdioId = stdioCreated.data.connection!.id;
    const execBody = { expectedRevision: snap.blocks.executor.revision, value: { ...snap.blocks.executor.value,
      executionTrustMode: nextTrust } };
    for (const [m, r, b, code] of [
      ["PATCH", "/api/devices", { enabled: false }], ["POST", "/api/devices/join", { input: "http://192.0.2.1:7788" }],
      ["POST", invP, { name: "Nested" }, "device_owner_control_required"], ["DELETE", `${invP}/${f.invitation.id}`],
      ["POST", `${connP}/login`, {}], ["POST", `${peerP}/standby`, { enabled: true }, "standby_local_control_required"],
      ["POST", "/api/cluster/handover", { targetNodeId: peer.deviceId }, "handover_control_required"],
      ["DELETE", "/api/devices/cluster-conflict-notice"], ["POST", "/api/assistant/configure", { enabled: false }],
      ["GET", "/api/assistant/background-model"], ["POST", "/api/assistant/spark", { enabled: false }],
      ["POST", "/api/assistant/home-assistant", { enabled: false }], ["POST", "/api/assistant/lark", { enabled: false }],
      ["POST", "/api/connections", stdioBody, "connection_mcp_local_host_required"],
      ["POST", `/api/connections/${stdioId}/test`, {}, "connection_mcp_local_host_required"],
      ["DELETE", `/api/connections/${stdioId}`, undefined, "connection_mcp_local_host_required"],
      ["POST", "/api/external-clients/connect", { kind: "codex", envId: "local" }, "agent_owner_required"],
      ["POST", "/api/skills/import", { source: "example/demo" }, "skill_owner_required"],
      ["POST", "/api/settings/executor", execBody], ["POST", "/api/connections/permission-settings", { kind: "calendar" }],
    ] as Array<[string, string, unknown?, string?]>) {
      const res = await mob(r, m, b);
      is(res.status, 403, `${m} ${r}`);
      if (code) has(J(res.data), { code });
    }
    is(await f.apiSt("DELETE", `/api/connections/${stdioId}`), 200);

    has(await apiData("/api/devices", aTok), { canManageHub: false, canManageStandby: false });
    for (const [m, r, b] of [
      ["PATCH", peerP, { name: "Plain" }], ["POST", "/api/assistant/configure", { enabled: false }],
      ["GET", "/api/builtin-memory", undefined], ["GET", "/api/devices/ssh/jobs", undefined],
      ["POST", "/api/devices/ssh/jobs", { connectionId: badConn }],
    ] as const) is(await f.apiSt(m, r, b, aTok), 403);
    eq([
      await f.st(`${peerP}?token=${encodeURIComponent(aTok)}`, "PATCH", { name: "Q" }),
      (await mob(peerP, "PATCH", { name: "P" }, { "x-real-ip": "203.0.113.99" })).status,
      (await mob(peerP, "PATCH", { name: "C" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" })).status,
      (await mob(peerP, "DELETE")).status,
    ], [403, 403, 403, 200]);

    const [push, health] = ["/api/mobile/push", "/api/assistant/health"];
    for (const [m, r, b] of [
      ["GET", `${push}/config`], ["PUT", `${push}/config`, { pushRelayEnabled: false }],
      ["GET", `${health}/config`], ["PUT", `${health}/config`, { enabled: true }],
      ["GET", `${health}/status`], ["GET", `${health}/summary`], ["DELETE", `${health}/sources/${ios.deviceId}`],
    ] as const) {
      for (const dev of [ios, android]) is(await f.st(r, m, b, dev.clientToken), 403);
      is(await f.apiSt(m, r, b), 200);
    }
    for (const dev of [ios, android]) is(await f.st(`${health}/clear`, "POST", { confirm: true, expectedClearEpoch: 0 }, dev.clientToken), 403);
    has((await f.api.post(`${push}/test`, {})).data!, { code: "apns_not_configured" });

    for (const [dev, tok] of [[ios, "01".repeat(32)], [android, "02".repeat(32)]] as const) {
      const [reg, act] = [{ environment: "sandbox", bundleId: "io.kulo.app", apnsToken: tok }, { environment: "sandbox",
        ticketId: "test-ticket", activityId: "test-activity", pushToken: tok }];
      for (const [m, r, b] of [["POST",
        `${push}/register`, reg], ["GET", `${push}/status`], ["POST", `${push}/live-activity`, act], ["DELETE", `${push}/live-activity/test-ticket`], ["DELETE", `${push}/register`]] as const) {
        eq([await f.apiSt(m, r, b), await f.st(r, m, b, dev.clientToken)], [403, 200]);
      }
      has(J((await f.tls(`${push}/test`, "POST", {}, dev.clientToken)).data), { code: "apns_not_configured" });
    }

    const batch = makeHealthBatch({ contentHash: "test-batch", syncedAt: now });
    for (const [m, r, b] of [["GET", `${health}/sync-state`], ["POST", `${health}/ingest`, batch], ["DELETE", `${health}/self`]] as const) {
      is(await f.apiSt(m, r, b), 403);
      const denied = await f.tls(r, m, b, aTok);
      eq([denied.status, J(denied.data).error], [403, "health_ios_source_required"]);
      is(await f.st(r, m, b, ios.clientToken), 200);
    }

    const [iTok, ingestAt] = [ios.clientToken, Date.now()];
    has(await f.tlsJson(`${push}/register`, "POST", { apnsToken: "01".repeat(32), environment: "sandbox", bundleId: "io.kulo.app" }, iTok), { registered: true, deviceId: ios.deviceId });
    const [localDate, { clearEpoch }] = [new Date(ingestAt).toISOString().slice(0, 10),
      await f.tlsJson(`${health}/sync-state`, "GET", undefined, iTok)];
    const metric = { metric: "steps", category: "activity", unit: "count", sum: 120, computedAt: ingestAt, localDate, timezone: "UTC" };
    has(await f.tlsJson(`${health}/ingest`, "POST", makeHealthBatch({ contentHash: "steps-unpair", clearEpoch, syncedAt: ingestAt, dailyMetrics: [metric] }), iTok), { accepted: { dailyMetrics: 1 } });
    eq([await f.apiSt("DELETE", `/api/devices/${ios.deviceId}`), await f.st(`${push}/status`, "GET", undefined, iTok), await f.st(`${health}/sync-state`, "GET", undefined, iTok)], [200, 401, 401]);
    has(await apiData(`${push}/config`), { registeredDevices: [] });
    has(await apiData(`${health}/status`), { totalDays: 1, sources: [{ sourceDeviceId: ios.deviceId, sampleDays: 1 }] });
    has(await apiData(`${health}/summary?date=${localDate}`), { dailyMetrics: [{ localDate, metric: "steps", sum: 120 }] });
    is(await f.apiSt("DELETE", `${health}/sources/${ios.deviceId}`), 200);
    has(await apiData(`${health}/status`), { totalDays: 0, sources: [] });
    is(await f.apiSt("POST", `${health}/clear`, { confirm: true, expectedClearEpoch: 0 }), 200);
  });
});

// 6. Watch HTTPS presence and authorization
describe.skipIf(!hasWatchTestConnector)("Watch HTTPS presence & authorization", () => {
  it("tracks Watch presence, cursors & bearer/origin auth", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const watchCard = async () => (await (await f.admin("/api/devices")).json()).devices.find((d: { id: string }) => d.id === f.watch.deviceId);
    const report = async (data: unknown, token?: string) => {
      const r = await f.request("/api/mobile/presence", "POST", data, token);
      is(r.status, 200);
      return J(r.data);
    };

    has(await watchCard(), { status: "offline", deviceKind: "watchos", companionDeviceId: f.phone.deviceId });
    const linked = { watchDeviceId: f.watch.deviceId, paired: true, appInstalled: true, reachable: true };
    await report({ watchLinkState: linked, presence: "background" }, f.phone.clientToken);
    has(await watchCard(), { status: "online", connectionMode: "companion-relay" });
    await report({ watchLinkState: { ...linked, reachable: false } }, f.phone.clientToken);
    has(await watchCard(), { status: "offline" });
    is((await f.request("/api/topics")).status, 200);
    has(await watchCard(), { status: "online" });
    eq(J((await f.request("/api/tickets")).data), f.hub.getCurrentTicketBoard());
    is(J((await f.request("/api/devices")).data).canManagePublicAccess, false);

    eq(await report({ presence: "foreground", visibleTopicId: "root", detachedDirect: true, transportRoute: "public",
      topicReadAt: { root: 123 } }), { ok: true, topicReadAt: { root: 123 } });
    has(await watchCard(), { status: "online", connectionMode: "direct-public" });
    eq(await report({ visibleTopicId: null, topicReadAt: { root: 45, other: 678 } }, f.phone.clientToken), { ok: true,
      topicReadAt: { root: 123, other: 678 } });
    eq(await report({}), { ok: true, topicReadAt: { root: 123, other: 678 } });
    is(f.hub.envManager.listEnvs().some((e) => e.id === f.watch.deviceId), false);

    for (const [url, method] of [["/api/tickets", "GET"], ["/api/client/events", "GET"], ["/api/client/commands", "POST"],
      ["/api/mobile/presence", "POST"]] as const) {
      const missing = await f.request(url, method, undefined, "");
      is(missing.status, 401);
      has(J(missing.data), { code: "unauthorized", error: expect.any(String), message: expect.any(String), retryable: false });
      is((await f.admin(url, method)).status, 403);
      const direct = new URL(url, f.server.url);
      direct.searchParams.set("token", f.watch.clientToken);
      is((await fetch(direct, { method })).status, 403);
    }
    is((await fetch(new URL("/api/tickets", f.server.url), { headers: { Authorization: `Bearer ${f.watch.clientToken}` } })).status, 200);
    const cmd = { type: "state.sync" };
    for (const [url, m, b, tok, hdr, code] of [
      ["/api/client/commands", "POST", cmd, f.watch.envToken, undefined, 401],
      ["/api/client/commands", "POST", cmd, ADMIN, undefined, 401],
      ["/api/client/commands", "POST", cmd, f.watch.clientToken, { Origin: "https://unrelated.invalid" }, 403],
      ["/api/tickets", "GET", undefined, f.watch.clientToken, { "X-Real-IP": "192.0.2.1" }, 403],
      ["/api/mobile/presence", "POST", { watchLinkState: { watchDeviceId: "unrelated-watch", reachable: true } }, f.phone.clientToken,
        undefined, 403],
    ] as const) is((await f.request(url, m, b, tok, hdr)).status, code);
  });
});
