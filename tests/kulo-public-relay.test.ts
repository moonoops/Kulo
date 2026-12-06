import { randomBytes, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { LookupOptions } from "node:dns";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import * as env from "@kulo/env";
import { startKuloHubServer } from "@kulo/hub";
import {
  decodeRelayFrame, decodeRelayUint32, decodeSequencedStreamChunk, encodeRelayFrame,
  encodeRelayUint32, encodeSequencedStreamChunk, isClusterHubEndpoint, KULO_RELAY_SUBPROTOCOL,
  PUBLIC_RELAY_CAPABILITY, RELAY_MAX_FRAME_PAYLOAD_BYTES, RelayFrameType as F,
  STREAM_RESUME_CAPABILITY, type DeviceInterconnectionView, type DeviceInvitation,
  type DevicePeerConfig, type EnvRelayStatusReport, type EnvToHubControlMessage,
  type HubRelayConfigDirective, type HubToEnvControlMessage, type InterconnectedDevice,
  type MobileConnectionCandidate, type MobileInvitation, type MobileInvitationData,
  type MobilePairingProfile, type MobilePublicProfile, type RelayFrame,
} from "@kulo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { probePublicEndpoint } from "../packages/env/src/agent-transport.js";
import { EnvManager, type EnvManagerOptions } from "../packages/env/src/bridge.js";
import { createPinnedWebSocket, pinnedFetch, verifyPeerSpkiSha256 } from "../packages/env/src/pinned-tls.js";
import { PublicIngressManager } from "../packages/env/src/public-ingress.js";
import { RelayServer } from "../packages/env/src/relay-server.js";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { PublicEndpointsService } from "../packages/hub/src/public-endpoints.js";
import { RelayHubBridge } from "../packages/hub/src/relay-bridge.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const primaryHost = "primary.kulo.test";
const relayHost = "relay.kulo.test";
const loopback: net.LookupFunction = (_h, o, cb) =>
  o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4);
const netHook = vi.hoisted(() => ({ connect: undefined as ((...a: unknown[]) => unknown) | undefined }));
const piRelay = vi.hoisted(() => ({ command: [] as readonly string[] }));

vi.mock("node:net", async (orig) => {
  const real = await orig<typeof import("node:net")>();
  const connect = ((...a: unknown[]) =>
    netHook.connect ? netHook.connect(...a) : (real.connect as (...x: unknown[]) => unknown)(...a)
  ) as typeof real.connect;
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
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// 1. Relay framing & cluster endpoint validation
describe("kulo-relay-mux-v1 framing & cluster endpoints", () => {
  const win = Uint8Array.of(0, 2, 0, 0);
  const seq = Uint8Array.of(0, 0, 0, 42);
  const empty = new Uint8Array();

  it.each([
    [F.OPEN, 1, win], [F.OPEN_OK, 2, win], [F.DATA, 3, Uint8Array.of(0, 1, 255)],
    [F.WINDOW_UPDATE, 4, win], [F.FIN, 5, empty], [F.RST, 6, Uint8Array.of(0, 0, 0, 4)],
    [F.PING, 7, seq], [F.PONG, 8, seq],
  ] as const)("encodes/decodes wire type %i", (type, wireType, payload) => {
    const connId = type === F.PING || type === F.PONG ? 0 : 0xfedc_ba98;
    const idBytes = connId === 0 ? [0, 0, 0, 0] : [0xfe, 0xdc, 0xba, 0x98];
    const enc = encodeRelayFrame({ type, connId, payload });
    expect([...enc]).toEqual([wireType, ...idBytes, ...payload]);
    expect(decodeRelayFrame(enc)).toEqual({ type, connId, payload });
  });

  it("enforces slice bounds, 16 KiB limit, wire types, uint32 range, and cluster endpoints", () => {
    const sliced = Uint8Array.of(0xff, 3, 1, 2, 3, 4, 0x16, 0x03, 0xff);
    expect(decodeRelayFrame(sliced.subarray(1, 8))).toEqual({ type: F.DATA, connId: 0x0102_0304, payload: Uint8Array.of(0x16, 0x03) });
    expect([decodeRelayUint32(sliced.subarray(2, 6)), KULO_RELAY_SUBPROTOCOL, RELAY_MAX_FRAME_PAYLOAD_BYTES])
      .toEqual([0x0102_0304, "kulo-relay-mux-v1", 16 * 1024]);
    const maxF = { type: F.DATA, connId: 0xffff_ffff, payload: new Uint8Array(16 * 1024) };
    const wire = encodeRelayFrame(maxF);
    expect([wire.byteLength, decodeRelayFrame(wire)]).toEqual([5 + 16 * 1024, maxF]);
    expect(() => encodeRelayFrame({ ...maxF, payload: new Uint8Array(16 * 1024 + 1) })).toThrow();
    const over = new Uint8Array(wire.byteLength + 1);
    over.set(wire);
    expect(() => decodeRelayFrame(over)).toThrow();
    for (let n = 0; n < 5; n++) expect(() => decodeRelayFrame(new Uint8Array(n))).toThrow();
    for (const c of [0, 9, 255]) expect(() => decodeRelayFrame(Uint8Array.of(c, 0, 0, 0, 1))).toThrow();
    for (const c of [0, 1.5, 9, 255, NaN]) expect(() => encodeRelayFrame({ type: c as F, connId: 1, payload: empty })).toThrow();
    expect([...encodeRelayUint32(0x80ab_cdef)]).toEqual([0x80, 0xab, 0xcd, 0xef]);
    for (const v of [0, 0x80ab_cdef, 0xffff_ffff]) expect(decodeRelayUint32(encodeRelayUint32(v))).toBe(v);
    for (const v of [-1, 0x1_0000_0000, 0.5, NaN, Infinity]) {
      expect(() => encodeRelayUint32(v)).toThrow();
      expect(() => encodeRelayFrame({ type: F.FIN, connId: v, payload: empty })).toThrow();
    }
    for (const n of [0, 3, 5]) expect(() => decodeRelayUint32(new Uint8Array(n))).toThrow();

    const hub = { nodeId: "primary", name: "Home", role: "primary", priority: 0, urls: [], online: true };
    const pin = "ab".repeat(32);
    const cands = [
      { route: "lan", origin: "https://192.168.1.2:7789" },
      { route: "public", origin: "https://1.1.1.1:7790" },
      { route: "relay", origin: "https://8.8.8.8:7790", relayNodeId: "relay-a", relayNodeName: "Office", priority: 10 },
      { route: "tailscale", origin: "https://100.64.0.10:7789" },
    ];
    const eps = cands.map((c) => ({ ...c, tlsPinned: true }));
    expect(isClusterHubEndpoint(hub)).toBe(true);
    expect(isClusterHubEndpoint({ ...hub, spkiSHA256: pin, endpoints: eps, mobile: { spkiSHA256: pin, candidates: cands } })).toBe(true);
    for (const bad of [
      { ...hub, spkiSHA256: "invalid" },
      { ...hub, mobile: { spkiSHA256: "invalid", candidates: cands } },
      { ...hub, endpoints: [{ ...eps[1], tlsPinned: "yes" }] },
      { ...hub, mobile: { spkiSHA256: pin, candidates: [{ route: "relay", origin: "https://8.8.8.8:7790" }] } },
      { ...hub, mobile: { spkiSHA256: pin, candidates: [{ route: "public", origin: "http://1.1.1.1:7790" }] } },
      { ...hub, mobile: { spkiSHA256: pin, candidates: [{ route: "unknown", origin: "https://1.1.1.1:7790" }] } },
    ]) expect(isClusterHubEndpoint(bad)).toBe(false);
  });
});

// 2. RelayHubBridge auth, mux, replacement & capacity limits
describe("RelayHubBridge", () => {
  const WIN = 128 * 1024;
  class Wire extends EventEmitter {
    readonly OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    sent: RelayFrame[] = [];
    send(b: Uint8Array, _o: unknown, done: () => void) {
      this.sent.push(decodeRelayFrame(b));
      queueMicrotask(done);
    }
    terminate() { this.readyState = 3; }
    frame(type: F, connId: number, v: number) {
      this.emit("message", encodeRelayFrame({ type, connId, payload: encodeRelayUint32(v) }), true);
    }
    vals(type: F, connId: number) {
      return this.sent.filter((f) => f.type === type && f.connId === connId).map((f) => decodeRelayUint32(f.payload));
    }
  }

  function setupBridge() {
    const revoked = new Set<string>();
    const allowed = new Set(["a", "b", "c"]);
    const devices = {
      enabled: true,
      authenticateEnv: (t?: string) => /^env-([abc])$/.exec(t ?? "")?.[1],
      isRevoked: (id: string) => revoked.has(id),
    };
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
      const wire = new Wire();
      const out: string[] = [];
      const sock = new PassThrough();
      sock.on("data", (d) => out.push(d.toString()));
      const req = { headers: { authorization: `Bearer env-${id}`, "sec-websocket-protocol": KULO_RELAY_SUBPROTOCOL, ...hdrs } } as IncomingMessage;
      hs.mockImplementation(function (r, _s, _h, accept) {
        expect(this.options).toMatchObject({ noServer: true, maxPayload: WIN });
        const ps = new Set(r.headers["sec-websocket-protocol"]!.split(",").map((p) => p.trim()));
        expect(this.options.handleProtocols!(ps, r)).toBe(KULO_RELAY_SUBPROTOCOL);
        accept(wire as unknown as WebSocket, r);
      });
      bridge.handleUpgrade(req, sock, Buffer.alloc(0));
      return { wire, reply: out.join("") };
    };
    return { allowed, bridge, devices, dial, hs, revoked, upgrade, ups };
  }

  it("enforces subprotocol & Env bearer auth before replacing a tunnel", () => {
    const { allowed, bridge, devices, hs, revoked, upgrade } = setupBridge();
    const est = upgrade("a", { "sec-websocket-protocol": `other, ${KULO_RELAY_SUBPROTOCOL}` });
    expect(bridge.isRelayConnected("a")).toBe(true);
    for (const [id, hdrs, code] of [
      ["a", { authorization: "" }, "401 Unauthorized"],
      ["a", { authorization: "Bearer client-a" }, "401 Unauthorized"],
      ["a", { "x-kulo-device-id": "b" }, "403 Forbidden"],
      ["a", { "sec-websocket-protocol": "other" }, "403 Forbidden"],
    ] as const) expect(upgrade(id, hdrs).reply).toContain(code);
    allowed.delete("b");
    expect(upgrade("b").reply).toContain("403 Forbidden");
    revoked.add("a");
    expect(upgrade("a").reply).toContain("403 Forbidden");
    devices.enabled = false;
    expect(upgrade("c").reply).toContain("403 Forbidden");
    expect([hs.mock.calls.length, est.wire.readyState]).toEqual([1, 1]);
  });

  it("handles failed dials, byte echo, tunnel replacement, and 64/node + 128/Hub stream limits", async () => {
    const { dial, upgrade, ups } = setupBridge();
    const { wire } = upgrade("a");
    wire.frame(F.OPEN, 1, WIN + 1);
    expect(wire.vals(F.RST, 1)).toEqual([5]);
    wire.frame(F.OPEN, 1, WIN);
    expect(dial).not.toHaveBeenCalled();
    wire.frame(F.OPEN, 2, WIN);
    expect(dial).toHaveBeenCalledWith({ host: "127.0.0.1", port: 17955, allowHalfOpen: true });
    expect(wire.vals(F.OPEN_OK, 2)).toEqual([]);
    ups[0]!.emit("error", new Error("down"));
    expect([ups[0]!.destroyed, wire.vals(F.RST, 2)]).toEqual([true, [2]]);
    wire.frame(F.OPEN, 3, WIN);
    ups[1]!.emit("connect");
    expect(wire.vals(F.OPEN_OK, 3)).toEqual([WIN]);
    const bytes = Buffer.from("connector echo");
    wire.emit("message", encodeRelayFrame({ type: F.DATA, connId: 3, payload: bytes }), true);
    wire.emit("message", encodeRelayFrame({ type: F.FIN, connId: 3, payload: Buffer.alloc(0) }), true);
    await vi.waitFor(() => expect(wire.sent.filter((f) => f.connId === 3).map((f) => f.type)).toEqual([F.OPEN_OK, F.DATA, F.FIN]));
    expect(Buffer.from(wire.sent.find((f) => f.type === F.DATA)!.payload)).toEqual(bytes);
    wire.frame(F.OPEN, 2, WIN);
    expect(dial).toHaveBeenCalledTimes(2);

    const rep = setupBridge();
    const hdrs = { "x-kulo-device-id": "a", "x-kulo-relay-epoch": "gen-1" };
    const old = rep.upgrade("a", hdrs).wire;
    old.frame(F.OPEN, 1, WIN);
    const cur = rep.upgrade("a", hdrs).wire;
    expect([rep.ups[0]!.destroyed, old.readyState]).toEqual([true, 3]);
    old.emit("error", new Error("old closed"));
    old.emit("close");
    rep.ups[0]!.emit("error", new Error("cancelled"));
    rep.ups[0]!.emit("connect");
    expect([old.vals(F.OPEN_OK, 1), rep.bridge.hasConnectedRelays()]).toEqual([[], true]);
    cur.frame(F.OPEN, 1, WIN);
    rep.ups[1]!.emit("connect");
    expect(cur.vals(F.OPEN_OK, 1)).toEqual([WIN]);
    rep.bridge.disconnectDevice("a");
    rep.bridge.disconnectDevice("a");
    expect([rep.ups[1]!.destroyed, rep.bridge.hasConnectedRelays()]).toEqual([true, false]);

    const cap = setupBridge();
    const [a, b, c] = ["a", "b", "c"].map((id) => cap.upgrade(id).wire) as [Wire, Wire, Wire];
    for (let id = 1; id <= 64; id++) a.frame(F.OPEN, id, WIN);
    a.frame(F.OPEN, 65, WIN);
    for (let id = 1; id <= 64; id++) b.frame(F.OPEN, id, WIN);
    c.frame(F.OPEN, 1, WIN);
    expect([a.vals(F.RST, 65), c.vals(F.RST, 1), cap.dial.mock.calls.length]).toEqual([[3], [3], 128]);
    a.frame(F.RST, 1, 4);
    c.frame(F.OPEN, 2, WIN);
    c.emit("close");
    a.frame(F.OPEN, 66, WIN);
    expect([cap.ups[0]!.destroyed, cap.dial.mock.calls.length]).toEqual([true, 130]);
  });
});

// 3. EnvManager connection leases & Pi stream resumption
describe("EnvManager connection leases & stream resumption", () => {
  type Reg = Extract<EnvToHubControlMessage, { type: "env.register" }>;
  class MemSock extends EventEmitter {
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readyState = 1;
    closeCode?: number;
    readonly sent: HubToEnvControlMessage[] = [];
    readonly binary: Buffer[] = [];
    send(d: string | Buffer) { (Buffer.isBuffer(d) ? this.binary : this.sent).push(Buffer.isBuffer(d) ? d : JSON.parse(d)); }
    rx(msg: EnvToHubControlMessage) { this.emit("message", Buffer.from(JSON.stringify(msg)), false); }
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
    write(d: string | Buffer) {
      this.writes.push(d.toString());
      return true;
    }
    pause() { this.paused = true; }
    resume() { this.paused = false; }
    destroy() {
      this.destroyed = true;
      this.emit("close");
    }
    end() { this.destroy(); }
  }

  let mgr: EnvManager;
  let opts: EnvManagerOptions & { envTokens: Record<string, string> };
  beforeEach(() => {
    opts = { enableLocal: false, envTokens: { phone: "t-phone", other: "t-other" } };
    mgr = new EnvManager(opts);
    registerCleanup(() => mgr.close());
  });
  const sock = () => {
    const ws = new MemSock();
    mgr.handleEnvWebSocket(ws as unknown as WebSocket);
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
  const stage = (l: string, ttlMs?: number) => mgr.setDeviceConnectionLease("phone", l, { mode: "staged", ttlMs });

  function startOp(ws: MemSock, operationId: string) {
    ws.rx({
      type: "env.android_status",
      status: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device"], capabilities: [{ action: "system_info", available: true }] },
    });
    const result = mgr.requestAndroid("phone", {
      version: 1, deviceId: "phone", hubId: "hub", ticketId: "T-1", conversationId: 1,
      runEpoch: 1, operationId, action: "system_info", args: {}, deadline: Date.now() + 10_000,
    });
    const sent = ws.sent.at(-1);
    if (sent?.type !== "hub.android_request") throw new Error("Missing Android request");
    const reply: EnvToHubControlMessage = {
      type: "env.android_result", requestId: sent.requestId,
      result: { version: 1, ticketId: "T-1", runEpoch: 1, action: "system_info", operationId, status: "completed" },
    };
    return { result, reply };
  }

  async function piStream() {
    const srv = Object.assign(new EventEmitter(), {
      listen: (_p: number, _h: string, cb: () => void) => cb(), address: () => ({ port: 1 }), close: (cb: () => void) => cb(),
    });
    vi.spyOn(net, "createServer").mockImplementationOnce((...a) => {
      srv.on("connection", a.at(-1) as (...x: unknown[]) => void);
      return srv as unknown as net.Server;
    });
    await mgr.start();
    mgr.setDeviceConnectionLease("phone", "desktop-route");
    const pi = (p: Partial<Reg> = {}, l = "desktop-route") =>
      reg(l, { rootDir: "/work", platform: "linux", executionKind: "pi-env", capabilities: [STREAM_RESUME_CAPABILITY], ...p });
    const old = pi();
    const regMsg = old.sent[0];
    if (regMsg?.type !== "hub.registered" || !regMsg.hubInstanceId) throw new Error("Missing Pi resume");
    const tcp = new MemTcp();
    srv.emit("connection", tcp);
    tcp.emit("data", Buffer.from(JSON.stringify({ envId: "phone", secret: piRelay.command[4], daemonToken: "stdio" }) + "\n"));
    const opening = old.sent.at(-1);
    if (opening?.type !== "hub.open_stream") throw new Error("Missing stream open");
    const { streamId } = opening;
    old.rx({ type: "env.stream_ready", streamId });
    tcp.emit("data", Buffer.from("acknowledged"));
    old.rx({ type: "env.stream_ack", streamId, rxSeq: 1 });
    tcp.emit("data", Buffer.from("unacknowledged"));
    const up = (ws: MemSock, seq: number, d: string) => ws.emit("message", encodeSequencedStreamChunk(streamId, seq, Buffer.from(d)), true);
    up(old, 1, "before");
    return { old, tcp, pi, up, streamId, hubId: regMsg.hubInstanceId };
  }

  it("isolates invalid staged attempts and fences old sockets across handoff, replace & TTLs", async () => {
    const okReg = [{ type: "hub.registered", envId: "phone" }];
    mgr.setDeviceConnectionLease("phone", "active");
    const active = reg("active");
    const op = startOp(active, "op1");
    stage("cand");
    expect([
      reg("cand", { token: "wrong" }).closeCode, reg("cand", { mobileSpkiSHA256: "AB".repeat(32) }).closeCode,
      reg("cand", { capabilities: ["fs"] }).closeCode, reg("unknown").closeCode,
    ]).toEqual([4001, 4002, 4002, 4009]);
    const dead = sock();
    dead.close(1006);
    reg("cand", {}, dead);
    const drop = sock();
    vi.spyOn(drop, "send").mockImplementationOnce(() => drop.close(1006));
    reg("cand", {}, drop);
    const fail = sock();
    vi.spyOn(fail, "send").mockImplementationOnce(() => { throw new Error("tx fail"); });
    reg("cand", {}, fail);
    expect([fail.closeCode, active.closeCode]).toEqual([1011, undefined]);
    expect(mgr.getEnvDescriptor("phone")).toMatchObject({ online: true, name: "Phone" });
    active.rx(op.reply);
    await expect(op.result).resolves.toMatchObject({ operationId: "op1" });
    expect([reg("active").sent, reg("cand").sent]).toEqual([okReg, okReg]);

    mgr.setDeviceConnectionLease("phone", "active2");
    const a2 = reg("active2");
    const other = reg(undefined, { envId: "other", token: "t-other" });
    const cand = sock();
    const pin = "ab".repeat(32);
    stage("cand2");
    const op2 = startOp(a2, "op2");
    const replaced = expect(op2.result).rejects.toThrow(/reconnected/);
    const onReg = vi.fn();
    mgr.setClusterHandlers({ onPeerRegistered: onReg });
    a2.once("close", () => {
      expect(cand.sent).toEqual(okReg);
      expect(mgr.getEnvDescriptor("phone")).toMatchObject({ online: true, name: "New", mobileSpkiSHA256: pin });
    });
    reg("cand2", { name: "New", mobileSpkiSHA256: pin }, cand);
    await replaced;
    expect([a2.closeCode, other.closeCode, reg("active2").closeCode, reg().closeCode]).toEqual([4000, undefined, 4009, 4009]);
    expect(onReg).toHaveBeenCalledExactlyOnceWith("phone", expect.objectContaining({ mobileSpkiSHA256: pin }));
    const cur = startOp(cand, "op3");
    a2.rx({ ...cur.reply, result: { ...cur.reply.result, data: { stale: true } } });
    cand.rx(cur.reply);
    await expect(cur.result).resolves.toEqual(cur.reply.result);

    stage("sup");
    stage("cur");
    expect(reg("sup").closeCode).toBe(4009);
    const delayed = sock();
    const op3 = startOp(cand, "op4");
    const fenced = expect(op3.result).rejects.toThrow(/lease changed/);
    mgr.setDeviceConnectionLease("phone", "imm");
    expect(cand.closeCode).toBe(4009);
    await fenced;
    expect([reg("cur", {}, delayed).closeCode, reg("cand2").closeCode, reg("imm").sent]).toEqual([4009, 4009, okReg]);
  });

  it("expires default/custom staged TTLs at exact deadlines and handles legacy first-staged lease", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const legacy = reg();
    stage("first-cand", 20);
    mgr.setDeviceConnectionLease("other", "first", { mode: "staged", ttlMs: 10 });
    expect([reg("first").closeCode, reg("first-cand", { envId: "other", token: "t-other" }).closeCode]).toEqual([4009, 4009]);
    vi.advanceTimersByTime(10);
    expect([reg("first", { envId: "other", token: "t-other" }).closeCode, legacy.closeCode]).toEqual([4009, undefined]);
    expect(reg("first-cand").sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
    expect(legacy.closeCode).toBe(4000);

    for (const [ttl, ms] of [[undefined, 60_000], [17, 17]] as const) {
      const base = Date.now() + 10_000;
      vi.setSystemTime(base);
      mgr.setDeviceConnectionLease("phone", "act");
      const act = reg("act");
      stage("c1", ttl);
      vi.setSystemTime(base + ms);
      expect([reg("c1").closeCode, act.closeCode]).toEqual([4009, undefined]);
      stage("c2", ttl);
      vi.setSystemTime(base + 2 * ms - 1);
      expect(reg("c2").sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
    }
  });

  it("resumes live/grace/overlap Pi streams and blocks management credentials", async () => {
    const s = await piStream();
    stage("desktop-route");
    s.old.close(1012);
    expect(s.tcp.paused).toBe(true);
    const resume = { hubInstanceId: s.hubId, activeStreams: [{ streamId: s.streamId, rxSeq: 1 }] };
    const n1 = s.pi(resume);
    expect(n1.sent[0]).toMatchObject({ resumedStreams: [{ streamId: s.streamId, rxSeq: 1 }] });
    expect([s.tcp.paused, s.tcp.destroyed]).toEqual([false, false]);

    vi.spyOn(n1, "close").mockImplementationOnce((code) => {
      n1.closeCode = code;
      n1.readyState = 2;
    });
    s.tcp.emit("data", Buffer.from("overlap-unacked"));
    const n2 = s.pi(resume);
    expect(n2.sent[0]).toMatchObject({ type: "hub.registered", resumedStreams: [{ streamId: s.streamId, rxSeq: 1 }] });
    expect(n2.binary.map(decodeSequencedStreamChunk).map((c) => c.payload.toString())).toEqual(["unacknowledged", "overlap-unacked"]);
    expect(n1.closeCode).toBe(4000);
    n1.rx({ type: "env.stream_closed", streamId: s.streamId });
    s.up(n1, 2, "old");
    n1.emit("close", 1012);
    s.up(n2, 1, "dup");
    s.up(n2, 2, "after");
    expect([s.tcp.destroyed, mgr.getEnvDescriptor("phone")?.online, s.tcp.writes]).toEqual([false, true, ["OK\n", "before", "after"]]);
    s.tcp.emit("data", Buffer.from("next"));
    expect(decodeSequencedStreamChunk(n2.binary.at(-1)!)).toEqual({ streamId: s.streamId, seq: 4, payload: Buffer.from("next") });

    opts.authToken = opts.envTokens.phone;
    const mgmt = s.pi(resume);
    expect([mgmt.closeCode, mgmt.sent, n2.readyState, s.tcp.destroyed]).toEqual([4001, [], 1, false]);
  });

  it.each(["open", "closing", "reconnecting"] as const)("gates shared-token overlap while old socket is %s", async (st) => {
    const { old, tcp, pi, streamId, hubId } = await piStream();
    opts.envTokens.other = opts.envTokens.phone!;
    if (st === "closing") old.readyState = 2;
    if (st === "reconnecting") old.close(1012);
    const next = pi({ hubInstanceId: hubId, activeStreams: [{ streamId, rxSeq: 1 }] });
    if (st === "open") {
      expect(next.sent[0]).not.toHaveProperty("resumedStreams");
      expect(tcp.destroyed).toBe(true);
    } else {
      expect(next.sent[0]).toMatchObject({ resumedStreams: [{ streamId, rxSeq: 1 }] });
      expect(tcp.destroyed).toBe(false);
    }
  });

  it.each([
    "fresh", "other Hub", "unknown stream", "seq behind", "seq ahead", "staged lease", "rotation", "changed token",
  ] as const)("starts a fresh session for %s", async (sc) => {
    const { old, tcp, pi, streamId, hubId } = await piStream();
    const rep = { streamId: sc === "unknown stream" ? streamId + 1 : streamId, rxSeq: sc === "seq behind" ? 0 : sc === "seq ahead" ? 3 : 1 };
    if (sc === "staged lease") stage("upgrade");
    if (sc === "rotation") {
      vi.spyOn(old, "close").mockImplementationOnce(() => { old.readyState = 2; });
      mgr.setDeviceCredential("phone", "t-rot");
    }
    if (sc === "changed token") opts.envTokens.phone = "t-rot";
    const rot = sc === "rotation" || sc === "changed token";
    const next = pi({
      hubInstanceId: sc === "other Hub" ? "other" : hubId,
      activeStreams: sc === "fresh" ? [] : [rep],
      ...(rot ? { token: "t-rot" } : {}),
    }, sc === "staged lease" ? "upgrade" : "desktop-route");
    expect(next.sent[0]).not.toHaveProperty("resumedStreams");
    expect([next.sent[0]?.type, next.binary, tcp.destroyed]).toEqual(["hub.registered", [], true]);
  });
});

// 4. Public relay QR budget, reconnect verification & native TLS connector E2E
const binary = process.env.KULO_CONNECTOR_PATH?.trim() || fileURLToPath(
  new URL(`../packages/hub/native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url),
);
const localInfo = { hostname: "primary", platform: "linux", arch: "arm64", release: "t", cpu: "t", memoryBytes: 1024, ips: ["192.168.42.10"] };
const decodeQr = (qr: string): MobileInvitationData => {
  const u = new URL(qr);
  expect(u.protocol).toBe("kulo:");
  return JSON.parse(Buffer.from(u.searchParams.get("data")!, "base64url").toString("utf8"));
};

it.each(["public", "relay"] as const)("keeps sole %s route within 2100-byte QR budget", (ext) => {
  const dom = (p: string) => [p.padEnd(63, "a"), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
  const cands: MobileConnectionCandidate[] = Array.from({ length: 40 }, (_, i) => ({ route: "lan", origin: `https://${dom("lan" + i)}:7789` }));
  const out: MobileConnectionCandidate = { route: ext, origin: `https://${dom("z")}:7790`, ...(ext === "relay" && { relayNodeId: "r", relayNodeName: "中".repeat(100) }) };
  cands.push(out);
  expect(cands.every((c) => new URL(c.origin).hostname.length === 253)).toBe(true);
  const dir = useTempDir("kulo-relay-", { realpath: false });
  const openMgr = () => {
    const nodes = new env.EnvManager({ enableLocal: false });
    registerCleanup(() => nodes.close());
    return new DeviceInterconnectionManager(dir, nodes);
  };
  const m = openMgr();
  m.setEnabled(true);
  const pin = randomBytes(32).toString("hex");
  const inv = m.createMobileInvitation({ version: 2, hubName: "家".repeat(256), spkiSHA256: pin, candidates: cands }, "hub-snapshot");
  expect(Buffer.byteLength(inv.qrValue, "utf8")).toBeLessThanOrEqual(2100);
  const dec = decodeQr(inv.qrValue);
  expect(Buffer.byteLength(dec.hubName, "utf8")).toBeLessThanOrEqual(64);
  expect(dec.hubName).toMatch(/^家+$/u);
  expect(dec).toMatchObject({ version: 2, hubId: m.hubId, invitationId: inv.id, deviceId: inv.deviceId, spkiSHA256: pin });
  expect(dec.candidates).toContainEqual(expect.objectContaining({ route: ext, origin: out.origin }));
  expect(dec.candidates.length).toBeLessThan(cands.length);
  const paired = openMgr().pairMobile({
    invitationId: dec.invitationId, invitationToken: dec.invitationToken,
    installationId: randomUUID(), attemptId: randomUUID(), deviceName: "Phone", info: { ...localInfo, platform: "android" },
  });
  expect(paired.candidates).toEqual(cands);
});

it("requires a fresh listening report after an offline relay reconnects", async () => {
  const relay: InterconnectedDevice = {
    id: "relay", name: "Relay", kind: "reverse-ws", rootDir: "/work", status: "online",
    publicRelayCapable: true, publicAccess: { enabled: true, allowRelay: true, customHost: relayHost, port: 7790 },
  };
  const tr: MobileConnectorStatus = { hubId: "hub", spkiSHA256: "a".repeat(64), candidates: [], tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false } };
  const sendCfg = vi.fn<(id: string, d: HubRelayConfigDirective) => boolean>().mockReturnValue(true);
  const svc = new PublicEndpointsService({
    devices: {
      enabled: true, hubId: "hub", localNodeId: "local", primaryNodeId: "local", preferredPrimaryNodeId: "local",
      clusterEpoch: 1, recordLocalMobileSpkiSHA256: vi.fn(), publishMobileEndpointRevision: () => 1, isActivePairedPrincipal: () => true,
    },
    env: { listEnvs: () => [], sendRelayConfig: sendCfg, requestPublicProbe: vi.fn() },
    connector: { status: async () => tr, activeListenPort: undefined },
    ingress: new PublicIngressManager(),
    getDeviceView: () => ({ enabled: true, role: "hub", hubId: "hub", hubName: "Hub", currentDeviceId: "local", hubUrls: [], devices: [relay] }),
  });
  registerCleanup(() => svc.close());
  vi.spyOn(env, "probePublicEndpoint").mockImplementation(async ({ requestId, configRevision, origin, probeNonce }) => ({
    requestId, configRevision, origin, ok: true, proofHmac: svc.computeProbeProof(probeNonce, origin),
  }));
  const st = () => svc.getNodeStatus(relay.id);
  const adv = () => svc.buildMobileMetadata(tr).candidates.some((c) => c.relayNodeId === relay.id);
  const listen = () => {
    const { configRevision, listenPort } = sendCfg.mock.lastCall![1];
    svc.onRelayStatus(relay.id, { configRevision, listenPort, state: "listening", activeConnections: 0 });
  };
  await svc.syncRelayNode(relay.id);
  listen();
  await vi.waitFor(() => expect(st().state).toBe("ready"));
  expect(adv()).toBe(true);
  relay.status = "offline";
  expect(st()).toMatchObject({ state: "unreachable", errorCode: "peer_offline", error: "节点当前离线。" });
  relay.status = "online";
  expect(adv()).toBe(false);
  await svc.onPeerRegistered(relay.id);
  expect([sendCfg.mock.calls.length, st().state, adv()]).toEqual([2, "starting", false]);
  listen();
  await vi.waitFor(() => expect(st().state).toBe("ready"));
  expect(adv()).toBe(true);
});

async function freePort() {
  const srv = net.createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const { port } = srv.address() as net.AddressInfo;
  await new Promise<void>((res, rej) => srv.close((e) => (e ? rej(e) : res())));
  return port;
}
const reqInit = (method = "GET", body?: unknown, tok?: string, extra?: Record<string, string>): RequestInit => ({
  method, signal: AbortSignal.timeout(8_000),
  headers: { "x-kulo-mobile-protocol": "2", ...extra, ...(tok && { authorization: `Bearer ${tok}` }), ...(body !== undefined && { "content-type": "application/json" }) },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});
const json = async <T>(res: Response, status = 200): Promise<T> => {
  expect(res.status).toBe(status);
  return (await res.json()) as T;
};
const closeWs = async (ws: WebSocket) => {
  if (ws.readyState === WebSocket.CLOSED) return;
  const closed = new Promise<void>((r) => ws.once("close", () => r()));
  ws.terminate();
  await closed;
};

async function startHub() {
  fs.accessSync(binary, fs.constants.X_OK);
  const stateDir = useTempDir("kulo-relay-", { realpath: false });
  const hub = await openTestHub({
    models: createScriptedModels({ modelId: "relay-test" }).models, providerId: "openai",
    config: { stateDir, authToken: ADMIN, envTokens: {}, enableLocalEnv: false, workerEnvIds: [], model: { defaultProvider: "openai", defaultModel: "relay-test", thinkingLevel: "off" } },
  });
  const ingress = new PublicIngressManager();
  const server = await startKuloHubServer(hub, {
    host: "127.0.0.1", port: 0, publicIngress: ingress, enableMcpAppSandboxProxy: false,
    mobileConnector: { binaryPath: binary, listen: "127.0.0.1:0", systemTailscaleOrigins: [], enableTailscale: false },
  });
  registerCleanup(() => server.close());
  registerCleanup(() => ingress.stop());
  registerCleanup(() => hub.close());
  const admin = (p: string, m = "GET", b?: unknown) => fetch(new URL(p, server.url), reqInit(m, b, ADMIN));
  const view = () => admin("/api/devices").then((r) => json<DeviceInterconnectionView>(r));
  const init = await json<DeviceInterconnectionView>(await admin("/api/devices", "PATCH", { enabled: true }));
  const invite = async () => decodeQr((await json<MobileInvitation>(await admin("/api/mobile/invitations", "POST", {}), 201)).qrValue);
  const seed = await invite();
  expect(seed.version).toBe(2);
  const connectorPort = Number(new URL(seed.candidates.find((c) => c.route === "lan")!.origin).port);
  const pub = (orig: string, p: string, o: { m?: string; b?: unknown; t?: string; h?: Record<string, string> } = {}) =>
    pinnedFetch(new URL(p, orig), reqInit(o.m ?? (o.b !== undefined ? "POST" : "GET"), o.b, o.t, o.h), {
      expectedSpkiSHA256: seed.spkiSHA256, lookup: loopback, timeoutMs: 8_000,
    });
  return { server, ingress, admin, view, seed, stateDir, invite, connectorPort, pub, primaryId: init.currentDeviceId };
}
type Hub = Awaited<ReturnType<typeof startHub>>;

async function denyUpgrade(f: Hub, id: string, tok: string, status: 401 | 403) {
  const ws = new WebSocket(new URL("/ws/relay", f.server.envWsUrl), KULO_RELAY_SUBPROTOCOL, {
    headers: { authorization: `Bearer ${tok}`, "x-kulo-device-id": id }, handshakeTimeout: 5_000,
  });
  registerCleanup(() => closeWs(ws));
  await expect(once(ws, "open")).rejects.toThrow(`Unexpected server response: ${status}`);
}

async function startRelay(f: Hub, mode: "direct-tcp" | "ws-relay") {
  const inv = await json<DeviceInvitation>(await f.admin("/api/devices/invitations", "POST", { name: "Relay", hubUrl: "http://192.168.42.10:7788" }), 201);
  const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(inv.command)![1]!;
  const info = { ...localInfo, hostname: "relay", ips: ["192.168.42.20"] };
  const peer = await json<DevicePeerConfig>(await fetch(new URL("/api/devices/pair", f.server.url), reqInit("POST", { inviteToken, info, rootDir: f.stateDir })));
  const ws = new WebSocket(f.server.envWsUrl);
  const ingress = new PublicIngressManager();
  const reports: EnvRelayStatusReport[] = [];
  let lastCfg: HubRelayConfigDirective | undefined;
  const relay = new RelayServer({
    publicIngress: ingress,
    getWsRelayTarget: () => ({ url: f.server.envWsUrl, envToken: peer.envToken, deviceId: peer.deviceId }),
    onStatusChange(r) {
      reports.push(r);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "env.relay_status", ...r }));
    },
  });
  registerCleanup(() => relay.close());
  registerCleanup(() => ingress.stop());
  registerCleanup(() => closeWs(ws));
  let registered = false;
  let ctrlErr: unknown;
  const apply = async (d: HubRelayConfigDirective) => {
    lastCfg = d;
    const directTargets = mode === "ws-relay" ? [] : d.directTargets.filter((t) => t.transport === "lan" && t.port === f.connectorPort).map((t) => ({ ...t, host: "127.0.0.1" }));
    await relay.applyConfig({ ...d, directTargets });
  };
  ws.on("message", async (raw) => {
    const m = JSON.parse(raw.toString()) as HubToEnvControlMessage;
    try {
      if (m.type === "hub.registered") {
        registered = true;
        if (m.relayConfig) await apply(m.relayConfig);
      } else if (m.type === "hub.relay_config") await apply(m);
      else if (m.type === "hub.public_probe") {
        const res = await probePublicEndpoint(m);
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "env.public_probe_result", ...res }));
      }
    } catch (e) { ctrlErr = e; }
  });
  await once(ws, "open");
  ws.send(JSON.stringify({
    type: "env.register", envId: peer.deviceId, name: peer.name, rootDir: peer.rootDir,
    token: peer.envToken, platform: "linux", arch: "arm64", capabilities: [PUBLIC_RELAY_CAPABILITY], info, publicIps: [],
  }));
  await vi.waitFor(() => expect(registered).toBe(true), { timeout: 5_000 });
  const port = await freePort();
  const route = `/api/devices/${peer.deviceId}/public-access`;
  const disabled = { enabled: false, allowRelay: false, port, customHost: relayHost };
  expect((await f.admin(route, "PUT", disabled)).status).toBe(200);
  await denyUpgrade(f, peer.deviceId, peer.envToken, 403);
  expect(ingress.isListening()).toBe(false);
  await expect(once(net.connect(port, "127.0.0.1"), "connect")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  expect((await f.admin(route, "PUT", { ...disabled, enabled: true, allowRelay: true })).status).toBe(200);
  await vi.waitFor(() => {
    if (ctrlErr) throw ctrlErr;
    expect(reports.at(-1)).toMatchObject({ state: "listening", backhaulMode: mode, listenPort: port });
  }, { timeout: 8_000 });
  expect(lastCfg).toMatchObject({ enabled: true, hubId: f.seed.hubId, expectedSpkiSHA256: f.seed.spkiSHA256, wsRelayPath: "/ws/relay" });
  return { ingress, relay, peer, port, origin: `https://${relayHost}:${port}`, reports };
}

async function pairMobile(f: Hub, orig: string, inv?: MobileInvitationData, platform = "android", name = "Phone") {
  const data = inv ?? await f.invite();
  return json<MobilePairingProfile>(await f.pub(orig, "/api/mobile/pair", {
    b: {
      invitationId: data.invitationId, invitationToken: data.invitationToken,
      installationId: randomUUID(), attemptId: randomUUID(), deviceName: name,
      info: { ...localInfo, platform, hostname: name.toLowerCase(), ips: [] },
    },
  }));
}

async function clientPing(orig: string, p: MobilePairingProfile) {
  const url = new URL("/ws/client", orig);
  url.protocol = "wss:";
  const ws = createPinnedWebSocket(url, { expectedSpkiSHA256: p.spkiSHA256, lookup: loopback, handshakeTimeout: 5_000, headers: { Authorization: `Bearer ${p.clientToken}` } });
  registerCleanup(() => closeWs(ws));
  const reqId = randomUUID();
  let snap: unknown;
  let ack: string | undefined;
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === "hub.snapshot") snap = m.deliveryIdentity;
    if (m.type === "hub.ack" && m.requestId === reqId) ack = m.action;
  });
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "client.ping", requestId: reqId }));
  await vi.waitFor(() => expect([ack, snap]).toEqual(["client.ping", expect.objectContaining({ hubId: p.hubId, principalId: p.deviceId })]), { timeout: 8_000 });
  await closeWs(ws);
}

async function rejectPlaintext(port: number, protectedPorts: number[]) {
  const dests: number[] = [];
  const ch = channel("net.client.socket");
  const obs = (d: unknown) => (d as { socket: net.Socket }).socket.once("connect", function (this: net.Socket) {
    if (this.remotePort) dests.push(this.remotePort);
  });
  ch.subscribe(obs);
  registerCleanup(() => ch.unsubscribe(obs));
  const sock = net.connect(port, "127.0.0.1");
  const rx: Buffer[] = [];
  let err: Error | undefined;
  sock.on("data", (c) => rx.push(c));
  sock.on("error", (e) => { if ((e as NodeJS.ErrnoException).code !== "ECONNRESET") err = e; });
  sock.setTimeout(4_000, () => sock.destroy(new Error("Plaintext stayed open")));
  const closed = new Promise<void>((r) => sock.once("close", () => r()));
  sock.end("GET /api/mobile/info HTTP/1.1\r\nHost: relay.kulo.test\r\n\r\n");
  await closed;
  if (err) throw err;
  expect([rx.length, dests.includes(port), dests.filter((d) => protectedPorts.includes(d))]).toEqual([0, true, []]);
}

async function rawTls(orig: string, pin: string, socket?: net.Socket) {
  const { hostname, port } = new URL(orig);
  const s = tls.connect({ host: "127.0.0.1", port: Number(port), servername: hostname, rejectUnauthorized: false, socket, ALPNProtocols: ["http/1.1"], allowHalfOpen: true });
  registerCleanup(() => s.destroy());
  s.setTimeout(8_000, () => s.destroy(new Error("Raw TLS timed out")));
  await once(s, "secureConnect");
  const err = verifyPeerSpkiSha256(s.getPeerCertificate(true), pin);
  if (err) {
    s.destroy();
    throw err;
  }
  return s;
}

async function rawGet(s: tls.TLSSocket, orig: string, pathname: string, tok?: string, after?: () => Promise<void>) {
  const req = `GET ${pathname} HTTP/1.0\r\nHost: ${new URL(orig).host}\r\nConnection: close\r\n`
    + (tok ? `Authorization: Bearer ${tok}\r\n` : "") + "X-Kulo-Mobile-Protocol: 2\r\n\r\n";
  const reply: Buffer[] = [];
  s.write(req);
  await Promise.all([(async () => { for await (const c of s) reply.push(Buffer.from(c)); })(), after?.()]);
  if (!s.destroyed && !s.writableEnded) s.end();
  const bytes = Buffer.concat(reply);
  const sep = bytes.indexOf("\r\n\r\n");
  expect(sep).toBeGreaterThan(0);
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(bytes.subarray(0, bytes.indexOf("\r\n")).toString())?.[1]);
  return { status, body: bytes.subarray(sep + 4) };
}

async function halfClosedMedia(f: Hub, orig: string, p: MobilePairingProfile) {
  let hold = false;
  let goDone = false;
  let hubFin = false;
  const cipher: Buffer[] = [];
  const socks = new Set<net.Socket>();
  const delay = net.createServer({ allowHalfOpen: true }, (fromHub) => {
    const go = net.connect({ host: "127.0.0.1", port: f.connectorPort, allowHalfOpen: true });
    for (const s of [fromHub, go]) {
      socks.add(s);
      s.once("close", () => socks.delete(s));
    }
    fromHub.on("error", () => go.destroy());
    go.on("error", () => { if (!goDone) fromHub.destroy(); });
    fromHub.pipe(go);
    go.on("data", (c: Buffer) => (hold ? cipher.push(c) : fromHub.write(c)));
    go.once("end", () => {
      goDone = true;
      fromHub.unpipe(go);
      fromHub.resume();
      go.end();
    });
    fromHub.once("end", () => {
      hubFin = true;
      fromHub.end(Buffer.concat(cipher));
    });
  });
  delay.listen(0, "127.0.0.1");
  await once(delay, "listening");
  registerCleanup(() => {
    for (const s of socks) s.destroy();
    return new Promise<void>((res, rej) => delay.close((e) => (e ? rej(e) : res())));
  });
  const spy = vi.spyOn(MobileConnector.prototype, "activeListenPort", "get").mockReturnValue((delay.address() as net.AddressInfo).port);
  let sock: tls.TLSSocket;
  try { sock = await rawTls(orig, p.spkiSHA256); } finally { spy.mockRestore(); }
  hold = true;
  const res = await rawGet(sock, orig, "/api/mobile/probe/media", p.clientToken, async () => {
    await vi.waitFor(() => expect(goDone).toBe(true), { timeout: 4_000 });
    expect(cipher.reduce((n, b) => n + b.length, 0)).toBeGreaterThan(64 * 1024);
    expect(hubFin).toBe(false);
    sock.end();
  });
  expect(hubFin).toBe(true);
  return res;
}

describe.skipIf(!(process.platform === "darwin" && process.arch === "arm64") && !fs.existsSync(binary))(
  "public ingress through a real mobile TLS connector",
  () => {
    beforeEach(() => {
      vi.stubEnv("KULO_HINDSIGHT_ENABLED", "false");
      vi.spyOn(env, "collectDeviceSystemInfo").mockReturnValue(localInfo);
      vi.spyOn(env, "collectDevicePublicIps").mockReturnValue([]);
      const origStatus = MobileConnector.prototype.status;
      vi.spyOn(MobileConnector.prototype, "status").mockImplementation(async function (this: MobileConnector) {
        const st = await origStatus.call(this);
        const port = this.localListenPort;
        if (!port) throw new Error("Missing connector port");
        return { ...st, candidates: [{ route: "lan", origin: `https://192.168.42.10:${port}` }, { route: "tailscale", origin: `https://100.64.42.10:${port}` }] };
      });
    });

    it("pairs and exchanges frames over direct-tcp, retains routes, and attributes public ingress", async () => {
      const f = await startHub();
      expect(f.ingress.isListening()).toBe(false);
      const route = `/api/devices/${f.primaryId}/public-access`;
      expect((await f.admin(route, "PUT", { enabled: true, port: f.server.port })).status).toBe(400);
      const primaryPort = await freePort();
      const cfg = { enabled: true, port: primaryPort, customHost: `  ${primaryHost}  ` };
      expect((await f.admin(route, "PUT", cfg)).status).toBe(200);
      const localState = () => f.view().then((v) => v.devices.find((d) => d.id === f.primaryId)!);
      expect((await localState()).publicAccess?.customHost).toBe(primaryHost);
      expect(JSON.parse(fs.readFileSync(path.join(f.stateDir, "devices.json"), "utf8")).localPublicAccess.customHost).toBe(primaryHost);
      const pOrig = `https://${primaryHost}:${primaryPort}`;
      expect(await json(await f.admin(route + "/verify", "POST", {}))).toMatchObject({ state: "unverified_local" });
      const relay = await startRelay(f, "direct-tcp");
      await vi.waitFor(async () => expect((await f.view()).devices.find((d) => d.id === relay.peer.deviceId)?.publicAccessStatus?.state).toBe("ready"), { timeout: 10_000 });
      await rejectPlaintext(relay.port, [f.server.port, f.connectorPort]);

      const hdrs = { "x-kulo-probe-nonce": randomUUID(), "x-kulo-hub-id": f.seed.hubId };
      const probe = (o = relay.origin, h = hdrs) => f.pub(o, "/api/mobile/info", { h });
      const p1 = await probe();
      const rProof = p1.headers.get("x-kulo-probe-proof");
      expect([p1.status, (await probe()).headers.get("x-kulo-probe-proof")]).toEqual([200, rProof]);
      expect(rProof).toMatch(/^[a-f0-9]{64}$/);
      const pProof = (await probe(pOrig)).headers.get("x-kulo-probe-proof");
      expect(pProof).toMatch(/^[a-f0-9]{64}$/);
      expect(pProof).not.toBe(rProof);
      expect((await probe(relay.origin, { ...hdrs, "x-kulo-hub-id": "other" })).status).toBe(404);

      const profile = await pairMobile(f, relay.origin);
      const t = profile.clientToken;
      const expected = ["lan", "public", "relay", "tailscale"];
      const prios: Record<string, number> = { lan: 0, public: 1, relay: 3, tailscale: 4 };
      expect([...new Set(profile.candidates.map((c) => c.route))]).toEqual(expected);
      expect(profile.candidates.map((c) => c.priority)).toEqual(profile.candidates.map((c) => prios[c.route]));
      expect(profile.candidates).toEqual(expect.arrayContaining([
        expect.objectContaining({ route: "public", origin: pOrig }),
        expect.objectContaining({ route: "relay", origin: relay.origin, relayNodeId: relay.peer.deviceId }),
      ]));
      const conn = await json<MobilePublicProfile>(await f.pub(relay.origin, "/api/mobile/connection", { t }));
      expect([conn.candidates, conn.deviceId]).toEqual([profile.candidates, profile.deviceId]);
      expect(conn).not.toHaveProperty("clientToken");
      await clientPing(relay.origin, profile);
      const fromPhone = await json<DeviceInterconnectionView>(await f.pub(relay.origin, "/api/devices", { t }));
      expect(fromPhone.canManagePublicAccess).toBe(false);
      expect(fromPhone).not.toHaveProperty("discoverableRelays");
      expect(await json(await f.pub(relay.origin, route, { m: "PUT", b: cfg, t }), 403)).toMatchObject({ code: "public_access_control_required" });
      expect((await f.pub(pOrig, "/api/mobile/connection", { t: ADMIN })).status).toBe(401);
      expect((await f.pub(pOrig, "/api/mobile/info")).status).toBe(200);
      expect((await localState()).publicAccessStatus?.state).toBe("unverified_local");
      expect((await f.pub(pOrig, "/api/mobile/connection", { t })).status).toBe(200);
      expect((await localState()).publicAccessStatus?.state).toBe("ready");

      const issued = await json<MobileInvitation>(await f.admin("/api/mobile/invitations", "POST", { targetPlatform: "watchos" }), 201);
      expect(issued.invitation?.candidates.map((c) => c.route)).toEqual(expected);
      const watch = await pairMobile(f, pOrig, issued.invitation!, "watchos", "Watch");
      const watchRow = () => f.view().then((v) => v.devices.find((d) => d.id === watch.deviceId));
      const reqId = randomUUID();
      expect(await json(await f.pub(relay.origin, "/api/client/commands", { b: { type: "state.sync", requestId: reqId }, t: watch.clientToken }))).toMatchObject({
        ok: true, ack: { type: "hub.ack", action: "state.sync", requestId: reqId },
        snapshot: { deliveryIdentity: { hubId: watch.hubId, principalId: watch.deviceId } },
      });
      expect(await watchRow()).toMatchObject({ deviceKind: "watchos", status: "online", connectionMode: "direct-relay" });
      expect(await json(await f.pub(pOrig, "/api/tickets", { t: watch.clientToken })))
        .toMatchObject({ tickets: expect.any(Array), slots: expect.any(Object), ticketRevision: expect.any(Number) });
      expect(await watchRow()).toMatchObject({ connectionMode: "direct-public" });
    });

    it("carries 4 TLS streams, client WS, and half-closed response over /ws/relay", async () => {
      const f = await startHub();
      const relay = await startRelay(f, "ws-relay");
      const p = await pairMobile(f, relay.origin);
      await denyUpgrade(f, relay.peer.deviceId, p.clientToken, 401);
      expect(await json<MobilePublicProfile>(await f.pub(relay.origin, "/api/mobile/connection", { t: p.clientToken })))
        .toMatchObject({ hubId: f.seed.hubId, deviceId: p.deviceId });
      await clientPing(relay.origin, p);
      const socks = await Promise.all(Array.from({ length: 4 }, () => rawTls(relay.origin, p.spkiSHA256)));
      expect(relay.reports.some((r) => r.backhaulMode === "ws-relay" && r.activeConnections >= 4)).toBe(true);
      const [info, conn, media, hidden] = await Promise.all([
        rawGet(socks[0]!, relay.origin, "/api/mobile/info"),
        rawGet(socks[1]!, relay.origin, "/api/mobile/connection", p.clientToken),
        rawGet(socks[2]!, relay.origin, "/api/mobile/probe/media", p.clientToken),
        rawGet(socks[3]!, relay.origin, "/api/health"),
      ]);
      expect([info.status, conn.status, media.status, hidden.status]).toEqual([200, 200, 200, 404]);
      expect([JSON.parse(info.body.toString()).hubId, JSON.parse(conn.body.toString()).deviceId, hidden.body.toString().trim()])
        .toEqual([p.hubId, p.deviceId, "Not Found"]);
      expect(media.body.equals(Buffer.from("Kulo mobile transport media probe.\n".repeat(2048)))).toBe(true);
      const tail = await halfClosedMedia(f, relay.origin, p);
      expect([tail.status, tail.body.equals(media.body)]).toEqual([200, true]);
      await vi.waitFor(() => expect(relay.reports.at(-1)?.activeConnections).toBe(0));
      await rejectPlaintext(relay.port, [f.server.port, f.connectorPort]);
    });

    it("promotes the live relay listener to a different pinned TLS target without rebinding", async () => {
      const [oldHub, newHub] = [await startHub(), await startHub()];
      expect(newHub.seed.hubId).not.toBe(oldHub.seed.hubId);
      expect(newHub.seed.spkiSHA256).not.toBe(oldHub.seed.spkiSHA256);
      const binds = vi.spyOn(net.Server.prototype, "listen");
      const relay = await startRelay(oldHub, "direct-tcp");
      const listener = binds.mock.instances.find((s) => (s.address() as net.AddressInfo | null)?.port === relay.port);
      if (!listener) throw new Error("Missing listener");
      expect((await json<{ hubId: string }>(await oldHub.pub(relay.origin, "/api/mobile/info"))).hubId).toBe(oldHub.seed.hubId);
      const close = vi.spyOn(listener, "close");
      const before = binds.mock.calls.length;
      const already = net.connect(relay.port, "127.0.0.1");
      registerCleanup(() => already.destroy());
      await once(already, "connect");
      await relay.ingress.setLocalHubTarget({ listenPort: relay.port, port: newHub.connectorPort, expectedSpkiSHA256: newHub.seed.spkiSHA256 });
      expect([relay.ingress.mode, listener.listening, binds.mock.calls.length, close.mock.calls.length]).toEqual(["local-hub", true, before, 0]);
      const ans = await rawGet(await rawTls(relay.origin, newHub.seed.spkiSHA256, already), relay.origin, "/api/mobile/info");
      expect([ans.status, JSON.parse(ans.body.toString()).hubId]).toEqual([200, newHub.seed.hubId]);
      await relay.relay.close();
      expect(await json(await newHub.pub(relay.origin, "/api/mobile/info"))).toMatchObject({ hubId: newHub.seed.hubId });
      expect([close.mock.calls.length, relay.reports.some((r) => r.errorCode === "public_port_in_use")]).toEqual([0, false]);
    });
  },
);
