import { EventEmitter } from "node:events";
import net from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { decodeSequencedStreamChunk, encodeSequencedStreamChunk, STREAM_RESUME_CAPABILITY,
  type AndroidRequest, type EnvToHubControlMessage, type HubToEnvControlMessage } from "@kulo/protocol";
import { EnvManager, type EnvManagerOptions } from "../packages/env/src/bridge.js";

const relay = vi.hoisted(() => ({ command: [] as readonly string[] }));
vi.mock("@earendil-works/pi-env", async (original) => {
  const lib = await original<typeof import("@earendil-works/pi-env")>();
  return { ...lib, Connection: class extends lib.Connection {
    constructor(options: ConstructorParameters<typeof lib.Connection>[0]) {
      super(options);
      if (Array.isArray(options.command)) relay.command = options.command;
    }
  } };
});

type Registration = Extract<EnvToHubControlMessage, { type: "env.register" }>;

class MemorySocket extends EventEmitter {
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readyState = this.OPEN;
  closeCode?: number;
  readonly sent: HubToEnvControlMessage[] = [];
  readonly binary: Buffer[] = [];

  send(data: string | Buffer): void {
    if (Buffer.isBuffer(data)) this.binary.push(data);
    else this.sent.push(JSON.parse(data));
  }
  receive(message: EnvToHubControlMessage): void { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
  close(code: number): void {
    if (this.readyState !== this.OPEN) return;
    this.readyState = 3;
    this.closeCode = code;
    this.emit("close", code);
  }
}

let manager: EnvManager;
let options: EnvManagerOptions & { envTokens: Record<string, string> };
beforeEach(() => {
  options = { enableLocal: false, envTokens: { phone: "test-phone", other: "test-other" } };
  manager = new EnvManager(options);
});
afterEach(async () => {
  await manager.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function openSocket(): MemorySocket {
  const ws = new MemorySocket();
  manager.handleEnvWebSocket(ws as unknown as WebSocket);
  return ws;
}

function register(lease?: string, overrides: Partial<Registration> = {}, socket = openSocket()): MemorySocket {
  socket.receive({ type: "env.register", envId: "phone", name: "Phone", token: "test-phone",
    rootDir: "", platform: "android", arch: "arm64", executionKind: "native-device",
    capabilities: ["android-device"], connectionLease: lease, ...overrides });
  return socket;
}

function stage(lease: string, ttlMs?: number): void {
  manager.setDeviceConnectionLease("phone", lease, { mode: "staged", ttlMs });
}

function startOperation(socket: MemorySocket, operationId: string) {
  socket.receive({ type: "env.android_status", status: { version: 1, catalogVersion: 3, enabled: true, paused: false,
    revision: 1, grants: ["device"], capabilities: [{ action: "system_info", available: true }] } });
  const request: AndroidRequest = { version: 1, deviceId: "phone", hubId: "hub", ticketId: "T-1", conversationId: 1,
    runEpoch: 1, operationId, action: "system_info", args: {}, deadline: Date.now() + 10_000 };
  const result = manager.requestAndroid("phone", request);
  const sent = socket.sent.at(-1);
  if (sent?.type !== "hub.android_request") throw new Error("Missing Android request");
  const reply: EnvToHubControlMessage = { type: "env.android_result", requestId: sent.requestId, result: { version: 1,
    ticketId: request.ticketId, runEpoch: request.runEpoch, action: request.action, operationId, status: "completed" } };
  return { result, reply };
}

it("keeps work on the active socket through staging, invalid credentials, invalid metadata and interrupted registration", async () => {
  manager.setDeviceConnectionLease("phone", "active");
  const active = register("active");
  const operation = startOperation(active, "before-staging");
  stage("candidate");
  expect(register("candidate", { token: "wrong" }).closeCode).toBe(4001);
  expect(register("candidate", { mobileSpkiSHA256: "AB".repeat(32) }).closeCode).toBe(4002);
  expect(register("candidate", { capabilities: ["fs"] }).closeCode).toBe(4002);
  expect(register("unknown").closeCode).toBe(4009);
  const interrupted = openSocket();
  interrupted.close(1006);
  register("candidate", {}, interrupted);
  const dropped = openSocket();
  vi.spyOn(dropped, "send").mockImplementationOnce(() => dropped.close(1006));
  register("candidate", {}, dropped);
  const unsent = openSocket();
  vi.spyOn(unsent, "send").mockImplementationOnce(() => { throw new Error("transport failed"); });
  register("candidate", {}, unsent);
  expect(unsent.closeCode).toBe(1011);
  expect(manager.getEnvDescriptor("phone")).toMatchObject({ online: true, name: "Phone" });
  expect(active.closeCode).toBeUndefined();
  active.receive(operation.reply);
  await expect(operation.result).resolves.toMatchObject({ operationId: "before-staging" });
  expect(register("active").sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
  expect(register("candidate").sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
});

it("queues the candidate acknowledgement, publishes its pin and fences the old socket at the handoff", async () => {
  manager.setDeviceConnectionLease("phone", "active");
  const active = register("active");
  const other = register(undefined, { envId: "other", token: "test-other" });
  const candidate = openSocket();
  const pin = "ab".repeat(32);
  stage("candidate");
  const operation = startOperation(active, "before-handoff");
  const replaced = expect(operation.result).rejects.toThrow(/reconnected/);
  const registered = vi.fn();
  manager.setClusterHandlers({ onPeerRegistered: registered });
  active.once("close", () => {
    expect(candidate.sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
    expect(manager.getEnvDescriptor("phone")).toMatchObject({ online: true, name: "New route", mobileSpkiSHA256: pin });
  });
  register("candidate", { name: "New route", mobileSpkiSHA256: pin }, candidate);
  await replaced;
  expect(active.closeCode).toBe(4000);
  expect(other.closeCode).toBeUndefined();
  expect(registered).toHaveBeenCalledExactlyOnceWith("phone", expect.objectContaining({ mobileSpkiSHA256: pin }));
  expect(register("active").closeCode).toBe(4009);
  expect(register().closeCode).toBe(4009);
  const current = startOperation(candidate, "after-handoff");
  active.receive({ ...current.reply, result: { ...current.reply.result, data: { stale: true } } });
  candidate.receive(current.reply);
  await expect(current.result).resolves.toEqual(current.reply.result);
});

it.each([["default", undefined, 60_000], ["custom", 17, 17]] as const)(
  "expires the %s staged TTL at its deadline while the active lease stays usable", (_name, ttl, expectedMs) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    manager.setDeviceConnectionLease("phone", "active");
    const active = register("active");
    stage("candidate", ttl);
    vi.setSystemTime(1_000 + expectedMs);
    expect(register("candidate").closeCode).toBe(4009);
    expect(active.closeCode).toBeUndefined();
    stage("another", ttl);
    vi.setSystemTime(1_000 + 2 * expectedMs - 1);
    expect(register("another").sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
  },
);

it("uses only the latest staged lease and invalidates it when replace is issued", async () => {
  manager.setDeviceConnectionLease("phone", "active");
  const active = register("active");
  stage("superseded");
  stage("current");
  expect(register("superseded").closeCode).toBe(4009);
  const delayed = openSocket();
  const operation = startOperation(active, "before-replace");
  const fenced = expect(operation.result).rejects.toThrow(/lease changed/);
  manager.setDeviceConnectionLease("phone", "immediate");
  expect(active.closeCode).toBe(4009);
  await fenced;
  expect(register("current", {}, delayed).closeCode).toBe(4009);
  expect(register("active").closeCode).toBe(4009);
  expect(register("immediate").sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
});

it("preserves a legacy connection on its first staged issuance and fences expired first-time candidates", () => {
  vi.useFakeTimers();
  const legacy = register();
  stage("candidate", 20);
  manager.setDeviceConnectionLease("other", "first", { mode: "staged", ttlMs: 10 });
  expect(register("first").closeCode).toBe(4009);
  expect(register("candidate", { envId: "other", token: "test-other" }).closeCode).toBe(4009);
  vi.advanceTimersByTime(10);
  expect(register("first", { envId: "other", token: "test-other" }).closeCode).toBe(4009);
  expect(legacy.closeCode).toBeUndefined();
  expect(register("candidate").sent).toEqual([{ type: "hub.registered", envId: "phone" }]);
  expect(legacy.closeCode).toBe(4000);
});

class MemoryTcpStream extends EventEmitter {
  destroyed = false;
  paused = false;
  readonly writes: string[] = [];
  write(data: string | Buffer): boolean { this.writes.push(data.toString()); return true; }
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  destroy(): void { this.destroyed = true; this.emit("close"); }
  end(): void { this.destroy(); }
}

async function runningPiStream() {
  const server = Object.assign(new EventEmitter(), {
    listen: (_port: number, _host: string, done: () => void) => done(),
    address: () => ({ port: 1 }),
    close: (done: () => void) => done(),
  });
  vi.spyOn(net, "createServer").mockImplementationOnce((...args) => {
    const listener = args.at(-1);
    if (typeof listener !== "function") throw new Error("Missing relay connection listener");
    server.on("connection", listener);
    return server as unknown as net.Server;
  });
  await manager.start();
  manager.setDeviceConnectionLease("phone", "desktop-route");
  const pi = (patch: Partial<Registration> = {}, lease = "desktop-route") => register(lease, {
    rootDir: "/work", platform: "linux", executionKind: "pi-env", capabilities: [STREAM_RESUME_CAPABILITY], ...patch,
  });
  const old = pi();
  const registration = old.sent[0];
  if (registration?.type !== "hub.registered" || !registration.hubInstanceId) throw new Error("Missing Pi resume negotiation");
  const tcp = new MemoryTcpStream();
  server.emit("connection", tcp);
  const handshake = { envId: "phone", secret: relay.command[4], daemonToken: "test-stdio" };
  tcp.emit("data", Buffer.from(JSON.stringify(handshake) + "\n"));
  const opening = old.sent.at(-1);
  if (opening?.type !== "hub.open_stream") throw new Error("Missing stream open");
  const { streamId } = opening;
  old.receive({ type: "env.stream_ready", streamId });
  tcp.emit("data", Buffer.from("acknowledged"));
  old.receive({ type: "env.stream_ack", streamId, rxSeq: 1 });
  tcp.emit("data", Buffer.from("unacknowledged"));
  const upload = (ws: MemorySocket, seq: number, data: string) =>
    ws.emit("message", encodeSequencedStreamChunk(streamId, seq, Buffer.from(data)), true);
  upload(old, 1, "before");
  return { old, tcp, pi, upload, streamId, registration };
}

it("preserves active stream resumption when a staged issuance repeats the already-active lease", async () => {
  const { old, tcp, pi, streamId, registration } = await runningPiStream();
  stage("desktop-route");
  old.close(1012);
  const next = pi({ hubInstanceId: registration.hubInstanceId, activeStreams: [{ streamId, rxSeq: 1 }] });
  expect(next.sent[0]).toMatchObject({ resumedStreams: [{ streamId, rxSeq: 1 }] });
  expect(tcp.destroyed).toBe(false);
});

it("resumes a live stream on another socket when the old path has not delivered its close", async () => {
  const { old, tcp, pi, upload, streamId, registration } = await runningPiStream();
  expect(old.readyState).toBe(old.OPEN);
  vi.spyOn(old, "close").mockImplementationOnce((code) => { old.closeCode = code; old.readyState = 2; });
  const next = pi({ hubInstanceId: registration.hubInstanceId, activeStreams: [{ streamId, rxSeq: 1 }] });
  expect(next.sent[0]).toMatchObject({ type: "hub.registered", resumedStreams: [{ streamId, rxSeq: 1 }] });
  expect(next.binary.map(decodeSequencedStreamChunk)).toEqual([{ streamId, seq: 2, payload: Buffer.from("unacknowledged") }]);
  expect(old.closeCode).toBe(4000);
  old.receive({ type: "env.stream_closed", streamId });
  upload(old, 2, "old socket");
  old.emit("close", 1012);
  upload(next, 1, "duplicate");
  upload(next, 2, "after");
  expect(tcp.destroyed).toBe(false);
  expect(tcp.writes).toEqual(["OK\n", "before", "after"]);
  expect(manager.getEnvDescriptor("phone")?.online).toBe(true);
  tcp.emit("data", Buffer.from("next"));
  expect(decodeSequencedStreamChunk(next.binary[1]!)).toEqual({ streamId, seq: 3, payload: Buffer.from("next") });
});

it("still resumes a disconnected peer during the stream grace window", async () => {
  const { old, tcp, pi, streamId, registration } = await runningPiStream();
  old.close(1012);
  expect(tcp.paused).toBe(true);
  const next = pi({ hubInstanceId: registration.hubInstanceId, activeStreams: [{ streamId, rxSeq: 1 }] });
  expect(next.sent[0]).toMatchObject({ resumedStreams: [{ streamId, rxSeq: 1 }] });
  expect(tcp.paused).toBe(false);
  expect(tcp.destroyed).toBe(false);
});

it.each(["open", "closing", "reconnecting"])("requires a dedicated Env credential for overlap while the old socket is %s", async (state) => {
  const { old, tcp, pi, streamId, registration } = await runningPiStream();
  // A credential map supplied by the host can change after the original registration.
  options.envTokens.other = options.envTokens.phone!;
  if (state === "closing") old.readyState = old.CLOSING;
  if (state === "reconnecting") old.close(1012);
  const next = pi({ hubInstanceId: registration.hubInstanceId, activeStreams: [{ streamId, rxSeq: 1 }] });
  if (state === "open") {
    expect(next.sent[0]).not.toHaveProperty("resumedStreams");
    expect(tcp.destroyed).toBe(true);
  } else {
    expect(next.sent[0]).toMatchObject({ resumedStreams: [{ streamId, rxSeq: 1 }] });
    expect(tcp.destroyed).toBe(false);
  }
});

it("rejects a management credential even when it matches the device's original credential", async () => {
  const { old, tcp, pi, streamId, registration } = await runningPiStream();
  options.authToken = options.envTokens.phone;
  const next = pi({ hubInstanceId: registration.hubInstanceId, activeStreams: [{ streamId, rxSeq: 1 }] });
  expect(next.closeCode).toBe(4001);
  expect(next.sent).toEqual([]);
  expect(old.readyState).toBe(old.OPEN);
  expect(tcp.destroyed).toBe(false);
});

it.each(["fresh process", "other Hub", "unknown stream", "sequence behind acknowledged", "sequence ahead",
  "staged lease", "credential rotation", "changed device credential"])(
  "starts a fresh session for %s instead of handing it an active stream", async (scenario) => {
    const { old, tcp, pi, streamId, registration } = await runningPiStream();
    const report = { streamId: scenario === "unknown stream" ? streamId + 1 : streamId,
      rxSeq: scenario === "sequence behind acknowledged" ? 0 : scenario === "sequence ahead" ? 3 : 1 };
    if (scenario === "staged lease") stage("upgrade");
    if (scenario === "credential rotation") {
      vi.spyOn(old, "close").mockImplementationOnce(() => { old.readyState = 2; });
      manager.setDeviceCredential("phone", "test-rotated");
    }
    if (scenario === "changed device credential") options.envTokens.phone = "test-rotated";
    const next = pi({
      hubInstanceId: scenario === "other Hub" ? "unrelated" : registration.hubInstanceId,
      activeStreams: scenario === "fresh process" ? [] : [report],
      ...(scenario === "credential rotation" || scenario === "changed device credential" ? { token: "test-rotated" } : {}),
    }, scenario === "staged lease" ? "upgrade" : "desktop-route");
    expect(next.sent[0]?.type).toBe("hub.registered");
    expect(next.sent[0]).not.toHaveProperty("resumedStreams");
    expect(next.binary).toEqual([]);
    expect(tcp.destroyed).toBe(true);
  },
);
