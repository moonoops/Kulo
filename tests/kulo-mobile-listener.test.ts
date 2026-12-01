import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";

const { createServer, spawn } = vi.hoisted(() => ({ createServer: vi.fn(), spawn: vi.fn() }));
vi.mock("node:net", async (original) => {
  const net = { ...await original<typeof import("node:net")>(), createServer };
  return { ...net, default: net };
});
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn }));

let stateDir: string;
beforeEach(() => { stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-listener-")); });
afterEach(() => { fs.rmSync(stateDir, { recursive: true, force: true }); vi.resetAllMocks(); });

function savedPort(): number | undefined {
  const file = path.join(stateDir, "mobile-connect", "listener.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).port : undefined;
}

function connector(listen?: string, onEndpointsChanged?: (status: MobileConnectorStatus) => void) {
  return new MobileConnector({ hubId: "hub", stateDir, upstream: async () => "http://127.0.0.1:1",
    options: { binaryPath: process.execPath, listen, systemTailscaleOrigins: [], enableTailscale: false }, onEndpointsChanged });
}

function mockProbe(port?: number) {
  const events = new EventEmitter();
  const closed = vi.fn();
  const listen = vi.fn((_port: number, _host: string, ready: () => void) => {
    if (port === undefined) events.emit("error", Object.assign(new Error("bind denied"), { code: "EPERM" }));
    else ready();
  });
  createServer.mockReturnValue(Object.assign(events, { listen, address: () => ({ port }),
    close: (done: () => void) => setImmediate(() => { closed(savedPort()); done(); }) }));
  return { listen, closed };
}

function mockGo(status: Partial<MobileConnectorStatus> = {}, rejectStart = false) {
  const starts: Array<{ listen: string; savedAtSpawn?: number }> = [];
  spawn.mockImplementation(() => {
    const savedAtSpawn = savedPort();
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), exitCode: null as number | null, kill: vi.fn() });
    child.stdin.on("data", (chunk: Buffer) => {
      const { id, op, params } = JSON.parse(chunk.toString());
      const result = { hubId: "hub", spkiSHA256: "a".repeat(64), candidates: [],
        tailscale: { mode: "unavailable", state: "offline", loginAvailable: false }, ...status };
      if (op === "start") {
        starts.push({ listen: params.listen, savedAtSpawn });
        child.stdout.write(JSON.stringify({ event: "state", data: result }) + "\n");
      }
      if (op === "stop") child.exitCode = 0;
      child.stdout.write(JSON.stringify({ id, ok: !(op === "start" && rejectStart), result }) + "\n");
    });
    return child;
  });
  return starts;
}

it("closes the probe, saves the accepted port after Go starts, and reuses it on restart", async () => {
  const probe = mockProbe(41721);
  const starts = mockGo({ candidates: [{ route: "tailscale", origin: "https://100.90.0.1:8443" }],
    tailscale: { mode: "embedded", state: "Running", loginAvailable: false } });
  const first = connector();
  await first.ensure();
  expect(savedPort()).toBe(41721);
  expect(first.activeListenPort).toBe(41721);
  await first.close();
  expect(first.activeListenPort).toBeUndefined();
  const second = connector();
  expect(second.localListenPort).toBe(41721);
  expect(second.activeListenPort).toBeUndefined();
  await second.ensure();
  expect(second.activeListenPort).toBe(41721);
  spawn.mock.results.at(-1)!.value.emit("exit", 1);
  expect(second.activeListenPort).toBeUndefined();
  expect(second.localListenPort).toBe(41721);
  await second.close();
  expect(createServer).toHaveBeenCalledTimes(1);
  expect(probe.listen).toHaveBeenCalledWith(0, "0.0.0.0", expect.any(Function));
  expect(probe.closed).toHaveBeenCalledWith(undefined);
  expect(starts).toEqual([
    { listen: "0.0.0.0:41721", savedAtSpawn: undefined },
    { listen: "0.0.0.0:41721", savedAtSpawn: 41721 },
  ]);
});

it("leaves the listener file absent when Go publishes state and then rejects start", async () => {
  mockProbe(41725);
  const starts = mockGo({}, true);
  const changed = vi.fn();
  const mobile = connector(undefined, changed);
  await expect(mobile.ensure()).rejects.toMatchObject({ code: "connector_request_failed" });
  expect(starts).toEqual([{ listen: "0.0.0.0:41725", savedAtSpawn: undefined }]);
  expect(savedPort()).toBeUndefined();
  expect(mobile.activeListenPort).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
  await mobile.close();
});

it.each([undefined, 41725])("favors Go's bound port over the proposed %s and LAN candidate ports", async (proposed) => {
  mockProbe(proposed);
  const starts = mockGo({ boundPort: 41722, candidates: [{ route: "lan", origin: "https://192.0.2.10:41723" }] });
  const mobile = connector();
  expect((await mobile.ensure()).boundPort).toBe(41722);
  expect(createServer).toHaveBeenCalledTimes(1);
  expect(starts).toEqual([{ listen: `0.0.0.0:${proposed ?? 0}`, savedAtSpawn: undefined }]);
  expect(mobile.localListenPort).toBe(41722);
  expect(savedPort()).toBe(41722);
  await mobile.close();
});

it("publishes endpoints once at startup and when the active connector reports a change", async () => {
  const lan = { route: "lan" as const, origin: "https://192.0.2.10:41724" };
  const tailnet = { route: "tailscale" as const, origin: "https://100.90.0.1:8443" };
  const status: Partial<MobileConnectorStatus> = { boundPort: 41724, candidates: [lan, tailnet] };
  mockGo(status);
  const changed = vi.fn();
  const mobile = connector("[::1]:0", changed);
  await mobile.ensure();
  expect(changed).toHaveBeenCalledOnce();
  status.candidates = [tailnet, lan];
  status.tailscale = { mode: "embedded", state: "Running", loginAvailable: false };
  await mobile.status();
  expect(changed).toHaveBeenCalledTimes(1);
  status.candidates = [lan];
  await mobile.status();
  status.boundPort = 41726;
  await mobile.status();
  status.spkiSHA256 = "b".repeat(64);
  expect((await mobile.status()).spkiSHA256).toBe("a".repeat(64));
  expect(changed).toHaveBeenCalledTimes(3);
  await mobile.stop();
  expect((await mobile.ensure()).spkiSHA256).toBe(status.spkiSHA256);
  expect(changed).toHaveBeenCalledTimes(4);
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining(status));
  await mobile.close();
});

it("passes an explicit ephemeral listen address through without probing or saving a port", async () => {
  const starts = mockGo({ boundPort: 41724 });
  const mobile = connector("[::1]:0");
  await mobile.ensure();
  expect(starts).toEqual([{ listen: "[::1]:0", savedAtSpawn: undefined }]);
  expect(createServer).not.toHaveBeenCalled();
  expect(mobile.localListenPort).toBe(41724);
  expect(savedPort()).toBeUndefined();
  await mobile.close();
});
