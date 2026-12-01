import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import {
  decodeSequencedStreamChunk, encodeSequencedStreamChunk, type EnvToHubControlMessage, type HubToEnvControlMessage,
} from "@kulo/protocol";
import { KuloEnvAgent, type KuloEnvAgentOptions } from "../packages/env/src/agent.js";
import { AgentTransportDialer, type AgentTransportTarget } from "../packages/env/src/agent-transport.js";

const { plainDial, pinnedDial } = vi.hoisted(() => ({ plainDial: vi.fn(), pinnedDial: vi.fn() }));
vi.mock("ws", async (original) => ({
  ...await original<typeof import("ws")>(),
  default: class {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url: string) { return plainDial(url); }
  },
}));
vi.mock("../packages/env/src/pinned-tls.js", async (original) => ({
  ...await original<typeof import("../packages/env/src/pinned-tls.js")>(), createPinnedWebSocket: pinnedDial,
}));
vi.mock("../packages/env/src/device-info.js", () => ({ collectDeviceSystemInfo: () => undefined }));
vi.mock("../packages/env/src/device-network.js", async (original) => ({
  ...await original<typeof import("../packages/env/src/device-network.js")>(), collectDevicePublicIps: () => [],
}));
vi.mock("../packages/env/src/trusted-execution.js", async (original) => ({
  ...await original<typeof import("../packages/env/src/trusted-execution.js")>(), primeLoginShellPath: async () => {},
}));
vi.mock("../packages/env/src/agent-stream-spawn.js", async (original) => ({
  ...await original<typeof import("../packages/env/src/agent-stream-spawn.js")>(),
  // A real stdio child makes process survival and sequence replay observable without a network listener.
  prepareAgentDaemonSpawn: (_message: unknown, deps: { rootDir: string }) => ({
    command: [process.execPath, "-e", [
      'process.on("SIGTERM", () => process.stdout.write("shutting down", () => process.exit(0)))',
      'process.stdin.on("data", data => process.stdout.write(process.pid + "|" + data))',
    ].join("\n")],
    cwd: deps.rootDir, env: {},
  }),
}));

const first = "wss://relay.example.test/ws/env";
const second = "wss://direct.example.test/ws/env";
const local = "ws://127.0.0.1/ws/env";
const pin = "a".repeat(64);
const newPin = "b".repeat(64);
const envId = "env-one";
type HubRegistered = Extract<HubToEnvControlMessage, { type: "hub.registered" }>;

class MemorySocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 0;
  autoClose = true;
  sent: Array<string | Buffer> = [];
  requestedClose?: number;
  terminated = false;
  constructor(readonly url: string) { super(); }
  open() { this.readyState = 1; this.emit("open"); }
  send(data: string | Buffer) { this.sent.push(data); }
  ping() { this.emit("pong"); }
  receive(message: HubToEnvControlMessage) { this.emit("message", Buffer.from(JSON.stringify(message)), false); }
  acknowledge(fields: Partial<HubRegistered> = {}) {
    this.receive({ type: "hub.registered", envId, hubInstanceId: "process-one", streamResumeSupported: true, ...fields });
  }
  sendChunk(seq: number, text: string) {
    this.emit("message", encodeSequencedStreamChunk(7, seq, Buffer.from(text)), true);
  }
  chunks() { return this.sent.filter((frame): frame is Buffer => Buffer.isBuffer(frame)).map(decodeSequencedStreamChunk); }
  registration() {
    const frame = this.sent.find((entry): entry is string => typeof entry === "string");
    if (!frame) throw new Error("Env registration missing");
    const message: EnvToHubControlMessage = JSON.parse(frame);
    if (message.type !== "env.register") throw new Error("First frame was not an Env registration");
    return message;
  }
  close(code: number) {
    this.requestedClose = code;
    this.readyState = 2;
    if (this.autoClose) queueMicrotask(() => this.finishClose(code));
  }
  finishClose(code: number) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.alloc(0));
  }
  terminate() { this.terminated = true; this.finishClose(1006); }
}

const sockets: MemorySocket[] = [];
const cleanup: Array<() => Promise<void>> = [];
beforeEach(() => {
  const dial = (url: string) => {
    const socket = new MemorySocket(url);
    sockets.push(socket);
    return socket;
  };
  plainDial.mockImplementation(dial);
  pinnedDial.mockImplementation(dial);
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  sockets.length = 0;
  vi.resetAllMocks();
});

function fixture(options: Partial<KuloEnvAgentOptions> = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-route-transport-"));
  const browser = { rootDir: path.join(rootDir, "browser"), available: false, suspend: vi.fn(async () => {}) };
  const computer = { rootDir: path.join(rootDir, "computer"), capabilities: () => [], suspend: vi.fn(async () => {}) };
  const external = { hasActiveRuns: false, close: vi.fn(async () => {}) };
  const agent = new KuloEnvAgent({
    hubUrl: first, spkiSHA256: pin, envId, rootDir, heartbeatIdleMs: 0, heartbeatTimeoutMs: 0,
    browserService: browser as unknown as KuloEnvAgentOptions["browserService"],
    computerUseService: computer as unknown as KuloEnvAgentOptions["computerUseService"],
    externalAgentService: external as unknown as KuloEnvAgentOptions["externalAgentService"],
    ...options,
  });
  cleanup.push(async () => { await agent.stop(); fs.rmSync(rootDir, { recursive: true, force: true }); });
  return { agent, browser, computer, external };
}

async function socketAt(index: number): Promise<MemorySocket> {
  await vi.waitFor(() => expect(sockets[index]).toBeDefined(), { interval: 5 });
  return sockets[index]!;
}

it("drains the same primary's old route, resumes the original child and replays its unacknowledged frame", async () => {
  const onHubRegistration = vi.fn();
  const onClusterTopology = vi.fn();
  let mobilePin: string | undefined = pin;
  const selectTransport = vi.fn(async () => ({ wsUrl: first, spkiSHA256: pin }));
  const { agent, browser, computer, external } = fixture({
    selectTransport, onHubRegistration, onClusterTopology, mobileSpkiSHA256: newPin, getMobileSpkiSHA256: () => mobilePin,
  });
  const ready = agent.start();
  const old = await socketAt(0);
  old.open();
  expect(old.registration().mobileSpkiSHA256).toBe(pin);
  expect(pinnedDial).toHaveBeenCalledWith(first, expect.objectContaining({ expectedSpkiSHA256: pin }));
  const cluster = { version: 1 as const, hubId: "hub", primaryNodeId: "primary", preferredPrimaryNodeId: "primary", epoch: 1, updatedAt: 1, hubs: [] };
  const hubEndpoints = [{ route: "public" as const, origin: "https://direct.example.test" }];
  old.acknowledge({ hubId: "hub", hubSpkiSHA256: pin, hubEndpoints, cluster });
  await ready;
  expect(onHubRegistration).toHaveBeenCalledWith({ hubId: "hub", hubSpkiSHA256: pin, hubEndpoints });
  expect(onClusterTopology).toHaveBeenCalledWith(cluster);
  expect(agent.hasActiveExecution).toBe(false);
  external.hasActiveRuns = true;
  expect(agent.hasActiveExecution).toBe(true);
  external.hasActiveRuns = false;
  old.receive({ type: "hub.open_stream", streamId: 7, daemonToken: "fixture" });
  old.sendChunk(1, "before");
  await vi.waitFor(() => expect(old.chunks()).toHaveLength(1), { interval: 5 });
  const frame = old.chunks()[0]!;
  const pid = frame.payload.toString().split("|")[0]!;
  expect(frame.payload.toString()).toBe(pid + "|before");

  old.autoClose = false;
  mobilePin = undefined;
  agent.reconnectTransport(second, newPin);
  expect(old.requestedClose).toBe(1012);
  expect(sockets).toHaveLength(1);
  expect(agent.registered).toBe(false);
  expect(agent.hasActiveExecution).toBe(true);
  old.acknowledge({ hubId: "obsolete" });
  old.receive({ type: "hub.close_stream", streamId: 7 });
  old.receive({ type: "hub.cluster_topology", topology: { ...cluster, epoch: 2 } });
  expect(onHubRegistration).toHaveBeenCalledTimes(1);
  expect(onClusterTopology).toHaveBeenCalledTimes(1);
  old.finishClose(1012);

  const next = await socketAt(1);
  next.open();
  expect(pinnedDial).toHaveBeenLastCalledWith(second, expect.objectContaining({ expectedSpkiSHA256: newPin }));
  expect(next.registration()).toMatchObject({ hubInstanceId: "process-one", activeStreams: [{ streamId: 7, rxSeq: 1 }] });
  expect(next.registration()).not.toHaveProperty("mobileSpkiSHA256");
  next.acknowledge({ resumedStreams: [{ streamId: 7, rxSeq: 0 }] });
  expect(next.chunks()).toEqual([frame]);
  next.sendChunk(1, "duplicate");
  next.sendChunk(2, "after");
  await vi.waitFor(() => expect(next.chunks()).toHaveLength(2), { interval: 5 });
  expect(next.chunks()[1]!.payload.toString()).toBe(pid + "|after");
  next.receive({ type: "hub.cluster_topology", topology: { ...cluster, epoch: 2 } });
  expect(onClusterTopology).toHaveBeenLastCalledWith({ ...cluster, epoch: 2 });
  expect(selectTransport).toHaveBeenCalledOnce();
  expect(browser.suspend).not.toHaveBeenCalled();
  expect(computer.suspend).not.toHaveBeenCalled();
  expect(external.close).not.toHaveBeenCalled();
});

it("selects each automatic attempt and never dials the configured fallback when selection fails or is superseded", async () => {
  const onTransportFailure = vi.fn();
  let completeSelection!: (route: AgentTransportTarget) => void;
  const selectTransport = vi.fn<(signal: AbortSignal) => Promise<AgentTransportTarget>>()
    .mockRejectedValueOnce(new Error("All verified routes failed"))
    .mockResolvedValueOnce({ wsUrl: second, spkiSHA256: newPin })
    .mockImplementationOnce(() => new Promise((resolve) => { completeSelection = resolve; }));
  const { agent } = fixture({ selectTransport, onTransportFailure, mobileSpkiSHA256: pin });
  const ready = agent.start();
  await vi.waitFor(() => expect(selectTransport).toHaveBeenCalledTimes(1), { interval: 5 });
  expect(sockets).toHaveLength(0);
  expect(onTransportFailure).not.toHaveBeenCalled();
  agent.probeConnection();
  const direct = await socketAt(0);
  expect(direct.url).toBe(second);
  direct.open();
  expect(direct.registration().mobileSpkiSHA256).toBe(pin);
  direct.acknowledge();
  await ready;
  direct.finishClose(1006);
  expect(onTransportFailure).toHaveBeenCalledExactlyOnceWith(second);
  agent.probeConnection();
  await vi.waitFor(() => expect(selectTransport).toHaveBeenCalledTimes(3), { interval: 5 });
  const signal = selectTransport.mock.calls[2]![0];
  agent.reconnectTransport(local);
  const replacement = await socketAt(1);
  expect(signal.aborted).toBe(true);
  completeSelection({ wsUrl: first, spkiSHA256: pin });
  await Promise.resolve();
  replacement.open();
  expect(plainDial).toHaveBeenCalledWith(local);
  expect(replacement.registration().hubInstanceId).toBe("process-one");
  expect(sockets).toHaveLength(2);
  expect(onTransportFailure).toHaveBeenCalledTimes(1);
});

it("reports a real WebSocket upgrade failure before registration and ignores active replacement and stop closures", async () => {
  const onTransportFailure = vi.fn();
  const { agent } = fixture({ onTransportFailure });
  const ready = agent.start();
  const denied = await socketAt(0);
  denied.emit("error", new Error("Unexpected server response: 502"));
  denied.finishClose(1006);
  expect(onTransportFailure).toHaveBeenCalledExactlyOnceWith(first);

  agent.reconnectTransport(second, newPin);
  const superseded = await socketAt(1);
  agent.reconnectTransport(local);
  expect(superseded.terminated).toBe(true);
  const current = await socketAt(2);
  current.open();
  current.acknowledge();
  await ready;
  current.autoClose = false;
  const stopped = agent.stop();
  current.finishClose(1006);
  await stopped;
  expect(onTransportFailure).toHaveBeenCalledExactlyOnceWith(first);
});

it("stops pending selection and discards a late completion without dialing or retrying", async () => {
  let completeSelection!: (route: AgentTransportTarget) => void;
  const selectTransport = vi.fn((_signal: AbortSignal) => new Promise<AgentTransportTarget>((resolve) => { completeSelection = resolve; }));
  const { agent } = fixture({ selectTransport });
  const ready = agent.start().catch((error: Error) => error);
  await vi.waitFor(() => expect(selectTransport).toHaveBeenCalledOnce(), { interval: 5 });
  await agent.stop();
  expect(selectTransport.mock.calls[0]![0].aborted).toBe(true);
  completeSelection({ wsUrl: second, spkiSHA256: newPin });
  expect(await ready).toBeInstanceOf(Error);
  agent.probeConnection();
  expect(sockets).toHaveLength(0);
});

it("restarts a pending selection immediately on wake and ignores the old network generation's rejection", async () => {
  let failOld!: (error: Error) => void;
  const selectTransport = vi.fn<(signal: AbortSignal) => Promise<AgentTransportTarget>>()
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { failOld = reject; }))
    .mockResolvedValueOnce({ wsUrl: second, spkiSHA256: newPin });
  const { agent } = fixture({ selectTransport, reconnect: false });
  const ready = agent.start();
  await vi.waitFor(() => expect(selectTransport).toHaveBeenCalledOnce(), { interval: 5 });
  failOld(new Error("Network generation changed"));
  agent.probeConnection();
  expect(selectTransport.mock.calls[0]![0].aborted).toBe(true);
  const current = await socketAt(0);
  expect(current.url).toBe(second);
  current.open();
  current.acknowledge();
  await ready;
  expect(sockets).toHaveLength(1);
});

it("waits for a failed cleanup and the actual close before delivering one dial error", async () => {
  const route = { wsUrl: second, spkiSHA256: newPin };
  const dialer = new AgentTransportDialer(route);
  const old = new MemorySocket(first);
  old.open();
  old.autoClose = false;
  const failure = new Error("Prior primary cleanup failed");
  dialer.retire(old as unknown as WebSocket, true, Promise.reject(failure));
  const connected = vi.fn();
  const failed = vi.fn();
  const attempt = dialer.dial(route, 500, connected, failed);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(failed).not.toHaveBeenCalled();
  old.finishClose(1000);
  await attempt;
  expect(failed).toHaveBeenCalledExactlyOnceWith(failure);
  expect(connected).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(0);
});

it("ignores the rest of an obsolete registration if its metadata callback changes the transport", async () => {
  const onClusterTopology = vi.fn();
  const onHubRegistration = vi.fn(() => {});
  const { agent } = fixture({ onHubRegistration, onClusterTopology });
  onHubRegistration.mockImplementationOnce(() => agent.reconnectTransport(second, newPin));
  let finished = false;
  const ready = agent.start().then(() => { finished = true; });
  const previous = await socketAt(0);
  previous.open();
  previous.acknowledge({ hubId: "same", cluster: {
    version: 1, hubId: "same", epoch: 1, primaryNodeId: "p", preferredPrimaryNodeId: "p", updatedAt: 0, hubs: [],
  } });
  const next = await socketAt(1);
  expect(finished).toBe(false);
  expect(onClusterTopology).not.toHaveBeenCalled();
  next.open();
  next.acknowledge();
  await ready;
  expect(finished).toBe(true);
});

it("terminates a stalled close and honors only the latest route while it drains", async () => {
  const { agent } = fixture();
  const ready = agent.start();
  const old = await socketAt(0);
  old.open();
  old.acknowledge();
  await ready;
  old.autoClose = false;
  agent.reconnectTransport(second, newPin);
  agent.reconnectTransport(local);
  const fresh = await socketAt(1);
  expect(old.terminated).toBe(true);
  expect(fresh.url).toBe(local);
  expect(pinnedDial).toHaveBeenCalledTimes(1);
  expect(sockets).toHaveLength(2);
});

it("forces a full primary change even when both nodes use the same URL and pin", async () => {
  const { agent, browser, computer } = fixture();
  const ready = agent.start();
  const old = await socketAt(0);
  old.open();
  old.acknowledge();
  await ready;
  old.receive({ type: "hub.open_stream", streamId: 7, daemonToken: "fixture" });
  expect(agent.hasActiveExecution).toBe(true);
  agent.switchHub(first, pin);
  expect(old.requestedClose).toBeUndefined();
  agent.switchHub(first, pin, true);
  const fresh = await socketAt(1);
  fresh.open();
  expect(old.requestedClose).toBe(1000);
  expect(fresh.registration()).not.toHaveProperty("hubInstanceId");
  expect(fresh.registration()).not.toHaveProperty("activeStreams");
  expect(agent.hasActiveExecution).toBe(false);
  expect(browser.suspend).toHaveBeenCalledOnce();
  expect(computer.suspend).toHaveBeenCalledOnce();
});

it("drops stdout from a terminating old child when a same-primary reconnect discovers a new Hub instance", async () => {
  const { agent, browser } = fixture();
  const ready = agent.start();
  const old = await socketAt(0);
  old.open();
  old.acknowledge();
  await ready;
  old.receive({ type: "hub.open_stream", streamId: 7, daemonToken: "fixture" });
  old.sendChunk(1, "running");
  await vi.waitFor(() => expect(old.chunks()).toHaveLength(1), { interval: 5 });
  agent.reconnectTransport(second, pin);
  const replacement = await socketAt(1);
  replacement.open();
  expect(replacement.registration()).toMatchObject({ hubInstanceId: "process-one", activeStreams: [{ streamId: 7, rxSeq: 1 }] });
  replacement.acknowledge({ hubInstanceId: "restarted" });
  await vi.waitFor(() => expect(agent.hasActiveExecution).toBe(false), { interval: 5 });
  expect(replacement.chunks()).toHaveLength(0);
  expect(browser.suspend).toHaveBeenCalledOnce();
});
