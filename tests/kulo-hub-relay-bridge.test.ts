import { KULO_RELAY_SUBPROTOCOL, RelayFrameType as Frame, decodeRelayFrame, decodeRelayUint32,
  encodeRelayFrame, encodeRelayUint32, type RelayFrame } from "@kulo/protocol";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { RelayHubBridge } from "../packages/hub/src/relay-bridge.js";

const dial = vi.hoisted(() => vi.fn());
vi.mock("node:net", async original => ({ ...await original<typeof import("node:net")>(), connect: dial }));
vi.mock("@kulo/env", async () => ({ RelayMux: (await import("../packages/env/src/relay-mux.js")).RelayMux }));

const WINDOW = 128 * 1024;
const bridges: RelayHubBridge[] = [];
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.close();
  vi.restoreAllMocks();
  dial.mockReset();
});

class Wire extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;
  bufferedAmount = 0;
  sent: RelayFrame[] = [];
  send(bytes: Uint8Array, _options: unknown, done: () => void) {
    this.sent.push(decodeRelayFrame(bytes));
    queueMicrotask(done);
  }
  // The transport close event arrives later, as it can after a replacement tunnel is installed.
  terminate() { this.readyState = 3; }
  frame(type: Frame, connId: number, value: number) {
    this.emit("message", encodeRelayFrame({ type, connId, payload: encodeRelayUint32(value) }), true);
  }
  values(type: Frame, connId: number) {
    return this.sent.filter(f => f.type === type && f.connId === connId).map(f => decodeRelayUint32(f.payload));
  }
}

function setup() {
  const revoked = new Set<string>();
  const allowed = new Set(["a", "b", "c"]);
  const devices = {
    enabled: true,
    authenticateEnv: (token?: string) => /^env-([abc])$/.exec(token ?? "")?.[1],
    isRevoked: (id: string) => revoked.has(id),
  };
  const bridge = new RelayHubBridge({ devices, isRelayAllowed: id => allowed.has(id), getLocalConnectorPort: () => 17955 });
  bridges.push(bridge);
  const upstreams: PassThrough[] = [];
  dial.mockImplementation(() => {
    const socket = new PassThrough({ allowHalfOpen: true });
    upstreams.push(socket);
    return socket;
  });
  const handshake = vi.spyOn(WebSocketServer.prototype, "handleUpgrade");
  function upgrade(id: string, headers: Record<string, string> = {}) {
    const wire = new Wire();
    const replies: string[] = [];
    const socket = new PassThrough();
    socket.on("data", data => replies.push(data.toString()));
    const req = { headers: { authorization: `Bearer env-${id}`, "sec-websocket-protocol": KULO_RELAY_SUBPROTOCOL, ...headers } } as IncomingMessage;
    handshake.mockImplementation(function (req, _socket, _head, accept) {
      expect(this.options).toMatchObject({ noServer: true, maxPayload: 128 * 1024 });
      const protocols = new Set(req.headers["sec-websocket-protocol"]!.split(",").map(p => p.trim()));
      expect(this.options.handleProtocols!(protocols, req)).toBe(KULO_RELAY_SUBPROTOCOL);
      accept(wire as unknown as WebSocket, req);
    });
    bridge.handleUpgrade(req, socket, Buffer.alloc(0));
    return { wire, reply: replies.join("") };
  }
  return { allowed, bridge, devices, handshake, revoked, upgrade, upstreams };
}

it("requires the relay subprotocol and an authorized device Env bearer before replacing a tunnel", () => {
  const { allowed, bridge, devices, handshake, revoked, upgrade } = setup();
  const established = upgrade("a", { "sec-websocket-protocol": `other, ${KULO_RELAY_SUBPROTOCOL}` });
  expect(bridge.isRelayConnected("a")).toBe(true);
  expect(upgrade("a", { authorization: "" }).reply).toContain("401 Unauthorized");
  expect(upgrade("a", { authorization: "Bearer client-a" }).reply).toContain("401 Unauthorized");
  expect(upgrade("a", { "x-kulo-device-id": "b" }).reply).toContain("403 Forbidden");
  expect(upgrade("a", { "sec-websocket-protocol": "other" }).reply).toContain("403 Forbidden");
  allowed.delete("b");
  expect(upgrade("b").reply).toContain("403 Forbidden");
  revoked.add("a");
  expect(upgrade("a").reply).toContain("403 Forbidden");
  devices.enabled = false;
  expect(upgrade("c").reply).toContain("403 Forbidden");
  expect(handshake).toHaveBeenCalledTimes(1);
  expect(established.wire.readyState).toBe(established.wire.OPEN);
});

it("resets a failed dial and carries bytes after connecting to the fixed loopback connector", async () => {
  const { upgrade, upstreams } = setup();
  const { wire } = upgrade("a");
  wire.frame(Frame.OPEN, 1, WINDOW + 1);
  expect(wire.values(Frame.RST, 1)).toEqual([5]);
  wire.frame(Frame.OPEN, 1, WINDOW);
  expect(dial).not.toHaveBeenCalled();
  wire.frame(Frame.OPEN, 2, WINDOW);
  expect(dial).toHaveBeenCalledWith({ host: "127.0.0.1", port: 17955, allowHalfOpen: true });
  expect(wire.values(Frame.OPEN_OK, 2)).toEqual([]);
  upstreams[0]!.emit("error", new Error("connector unavailable"));
  expect(upstreams[0]!.destroyed).toBe(true);
  expect(wire.values(Frame.RST, 2)).toEqual([2]);
  wire.frame(Frame.OPEN, 3, WINDOW);
  upstreams[1]!.emit("connect");
  expect(wire.values(Frame.OPEN_OK, 3)).toEqual([WINDOW]);
  const bytes = Buffer.from("connector echo");
  wire.emit("message", encodeRelayFrame({ type: Frame.DATA, connId: 3, payload: bytes }), true);
  wire.emit("message", encodeRelayFrame({ type: Frame.FIN, connId: 3, payload: Buffer.alloc(0) }), true);
  await vi.waitFor(() => expect(wire.sent.filter(f => f.connId === 3).map(f => f.type)).toEqual([Frame.OPEN_OK, Frame.DATA, Frame.FIN]));
  expect(Buffer.from(wire.sent.find(f => f.type === Frame.DATA)!.payload)).toEqual(bytes);
  wire.frame(Frame.OPEN, 2, WINDOW);
  expect(dial).toHaveBeenCalledTimes(2);
});

it("reclaims streams on replacement even with a repeated epoch and ignores a late old close", () => {
  const { bridge, upgrade, upstreams } = setup();
  const headers = { "x-kulo-device-id": "a", "x-kulo-relay-epoch": "generation-1" };
  const old = upgrade("a", headers).wire;
  old.frame(Frame.OPEN, 1, WINDOW);
  const current = upgrade("a", headers).wire;
  expect(upstreams[0]!.destroyed).toBe(true);
  expect(old.readyState).toBe(3);
  old.emit("error", new Error("old transport closed"));
  old.emit("close");
  upstreams[0]!.emit("error", new Error("old dial was cancelled"));
  upstreams[0]!.emit("connect");
  expect(old.values(Frame.OPEN_OK, 1)).toEqual([]);
  expect(bridge.hasConnectedRelays()).toBe(true);
  current.frame(Frame.OPEN, 1, WINDOW);
  upstreams[1]!.emit("connect");
  expect(current.values(Frame.OPEN_OK, 1)).toEqual([WINDOW]);
  bridge.disconnectDevice("a");
  bridge.disconnectDevice("a");
  expect(upstreams[1]!.destroyed).toBe(true);
  expect(bridge.hasConnectedRelays()).toBe(false);
});

it("counts opening streams toward node and Hub limits and immediately reuses released capacity", () => {
  const { upgrade, upstreams } = setup();
  const [a, b, c] = ["a", "b", "c"].map(id => upgrade(id).wire) as [Wire, Wire, Wire];
  for (let id = 1; id <= 64; id++) a.frame(Frame.OPEN, id, WINDOW);
  a.frame(Frame.OPEN, 65, WINDOW);
  expect(a.values(Frame.RST, 65)).toEqual([3]);
  for (let id = 1; id <= 64; id++) b.frame(Frame.OPEN, id, WINDOW);
  c.frame(Frame.OPEN, 1, WINDOW);
  expect(c.values(Frame.RST, 1)).toEqual([3]);
  expect(dial).toHaveBeenCalledTimes(128);
  a.frame(Frame.RST, 1, 4);
  expect(upstreams[0]!.destroyed).toBe(true);
  c.frame(Frame.OPEN, 2, WINDOW);
  expect(dial).toHaveBeenCalledTimes(129);
  c.emit("close");
  a.frame(Frame.OPEN, 66, WINDOW);
  expect(dial).toHaveBeenCalledTimes(130);
});
