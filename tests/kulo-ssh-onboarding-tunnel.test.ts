import { EventEmitter, once } from "node:events";
import http from "node:http";
import https from "node:https";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { SshOnboardingTunnels, isSshOnboardingTarget } from "../packages/env/src/connectors/ssh-onboarding-tunnel.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { createSelfSignedTlsMaterial } from "./helpers/push-harness.js";
import { registerCleanup } from "./helpers/temp-env.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), spawn }));
afterEach(() => { vi.useRealTimers(); spawn.mockReset(); });

class Child extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);
  ready() { this.stdout.write("KULO-TUNNEL-"); this.stdout.write("READY\n"); }
}

const local = (port: number) => ({ wsUrl: `ws://127.0.0.1:${port}/ws/env` });
const id = "tunnel-1";
function fixture() {
  const tunnels = new SshOnboardingTunnels();
  const open = new AbortController(), life = new AbortController(), waiter = new AbortController();
  const options = {
    id, remotePort: 29844, target: local(7788), command: "'/bin/node' -e \"console.log('KULO-TUNNEL-READY');process.stdin.resume()\"",
    args: ["-T", "-o", "StrictHostKeyChecking=yes", "--", "demo"], env: {},
    signal: open.signal, lifetime: life.signal,
  };
  registerCleanup(() => { life.abort(); tunnels.close(id); });
  function proc(behavior = (c: Child) => c.ready()) {
    const child = new Child();
    spawn.mockImplementationOnce(() => { queueMicrotask(() => behavior(child)); return child; });
    return child;
  }
  return { tunnels, open, life, waiter, options, proc };
}
function forwardedPort() {
  const [bin, args] = spawn.mock.calls.at(-1)! as [string, string[]];
  expect(bin).toBe("ssh");
  expect(args.filter(a => a === "-R")).toHaveLength(1);
  expect(args).toContain("ExitOnForwardFailure=yes");
  expect(args).toContain("StrictHostKeyChecking=yes");
  expect(args.slice(-3, -1)).toEqual(["--", "demo"]);
  const endpoint = args[args.indexOf("-R") + 1]!;
  expect(endpoint).toMatch(/^127\.0\.0\.1:29844:127\.0\.0\.1:\d+$/);
  return Number(endpoint.split(":").at(-1));
}

describe("paired Env SSH onboarding tunnel", () => {
  it("accepts only the authenticated transport endpoint and never spawns for unsupported routes", async () => {
    const { options, tunnels } = fixture(), pin = "a".repeat(64);
    for (const wsUrl of ["ws://[::1]:7788/ws/env", "ws://localhost/ws/env", "wss://hub.example.org/ws/env"]) {
      expect(isSshOnboardingTarget({ wsUrl, spkiSHA256: pin })).toBe(true);
    }
    for (const target of [
      { wsUrl: "ws://192.0.2.1/ws/env", spkiSHA256: pin }, { wsUrl: "wss://hub.example.org/ws/env" },
      { wsUrl: "ws://localhost:0/ws/env" }, { wsUrl: "file:///ws/env" }, { wsUrl: "not-a-url" },
      { wsUrl: "ws://u@localhost/ws/env" }, { wsUrl: "ws://localhost/other" },
    ]) {
      expect(isSshOnboardingTarget(target)).toBe(false);
      expect((await tunnels.open({ ...options, target })).ok).toBe(false);
    }
    for (const remotePort of [0, -1, 1.5, 65536]) expect((await tunnels.open({ ...options, remotePort })).ok).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("keeps the loopback endpoint for HTTP and WebSocket only for this transport lifetime", async () => {
    const bundle = Buffer.alloc(3 * 1024 * 1024, 42);
    const server = http.createServer((req, res) => {
      res.setHeader("connection", "close");
      res.end(req.url === "/connect/peer.mjs" ? bundle : req.url);
    });
    const wsServer = new WebSocketServer({ server, path: "/ws/env" });
    wsServer.on("connection", s => s.on("message", data => s.send(data)));
    registerCleanup(() => { wsServer.close(); });
    const port = await listenServer(server);
    const { tunnels, life, options, open, proc, waiter } = fixture();
    const child = proc();
    expect(await tunnels.open({ ...options, target: local(port) })).toEqual({ ok: true });
    open.abort();
    const receiver = forwardedPort();
    const root = `127.0.0.1:${receiver}`;
    const body = await (await fetch(`http://${root}/connect/peer.mjs`)).arrayBuffer();
    expect(Buffer.from(body).equals(bundle)).toBe(true);
    const ws = new WebSocket(`ws://${root}/ws/env`);
    registerCleanup(() => ws.terminate());
    await once(ws, "open");
    const echoed = once(ws, "message");
    ws.send("paired");
    expect((await echoed)[0].toString()).toBe("paired");
    const waiting = tunnels.wait(id, waiter.signal), closed = once(ws, "close");
    expect(await tunnels.wait(id, waiter.signal)).toMatchObject({ ok: false, code: "ssh_tunnel_busy" });
    life.abort();
    expect(await waiting).toMatchObject({ ok: false, code: "ssh_tunnel_closed" });
    await closed;
    expect(child.kill).toHaveBeenCalledOnce();
    child.emit("close", null);
    await expect(fetch(`http://${root}/`)).rejects.toThrow();
    expect(await tunnels.wait(id, waiter.signal)).toMatchObject({ ok: false });
  });

  it("sends bytes to a pinned TLS Hub after certificate verification only", async () => {
    const mat = createSelfSignedTlsMaterial(), requests: string[] = [];
    const port = await listenServer(https.createServer({ key: mat.key, cert: mat.cert }, (req, res) => {
      requests.push(req.url!); res.end("ok");
    }));
    const { options, tunnels, proc } = fixture();
    const wsUrl = `wss://127.0.0.1:${port}/ws/env`;
    for (const spkiSHA256 of [mat.spkiSHA256, "a".repeat(64)]) {
      const child = proc();
      expect(await tunnels.open({ ...options, target: { wsUrl, spkiSHA256 } })).toEqual({ ok: true });
      const response = fetch(`http://127.0.0.1:${forwardedPort()}/connect/install.sh`);
      if (spkiSHA256 === mat.spkiSHA256) expect(await (await response).text()).toBe("ok");
      else await expect(response).rejects.toThrow();
      tunnels.close(id);
      child.emit("close", null);
    }
    expect(requests).toEqual(["/connect/install.sh"]);
  });

  it("releases failed starts and ignores late callbacks from an older child", async () => {
    const { options, tunnels, proc, waiter } = fixture();
    proc(c => { c.stderr.write("Host key verification failed"); c.emit("close", 255); });
    expect(await tunnels.open(options)).toMatchObject({ ok: false, code: "ssh_exit", data: { exitCode: 255, stderr: "Host key verification failed" } });
    const old = proc();
    expect(await tunnels.open(options)).toEqual({ ok: true });
    expect((await tunnels.open(options)).ok).toBe(false);
    tunnels.close(id);
    tunnels.close(id);
    expect(old.kill).toHaveBeenCalledOnce();
    const current = proc();
    expect(await tunnels.open(options)).toEqual({ ok: true });
    old.emit("close", 0);
    const pending = tunnels.wait(id, waiter.signal);
    waiter.abort();
    expect(await pending).toMatchObject({ ok: false, code: "connection_cancelled" });
    expect(current.kill).not.toHaveBeenCalled();
    const waiting = tunnels.wait(id, new AbortController().signal);
    current.emit("close", 1);
    expect(await waiting).toMatchObject({ ok: false, code: "ssh_tunnel_closed" });
  });

  it("cancels unfinished opens and expires unclaimed tunnels while allowing renewals", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { options, tunnels, proc, open, waiter } = fixture();
    const pending = proc(() => open.abort());
    expect(await tunnels.open(options)).toMatchObject({ ok: false, code: "connection_cancelled" });
    expect(pending.kill).toHaveBeenCalledOnce();
    pending.emit("close", null);
    const live = proc();
    expect(await tunnels.open({ ...options, signal: new AbortController().signal })).toEqual({ ok: true });
    for (let i = 0; i < 3; ++i) {
      const pending = tunnels.wait(id, waiter.signal);
      vi.advanceTimersByTime(45_000);
      expect(await pending).toEqual({ ok: true, data: { active: true } });
    }
    vi.advanceTimersByTime(90_001);
    expect(live.kill).toHaveBeenCalled();
    live.emit("close", null);
    expect(await tunnels.wait(id, waiter.signal)).toMatchObject({ ok: false, code: "ssh_tunnel_closed" });
  });

  it("can cancel before bind, time out before readiness, then reuse an id", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { options, tunnels, proc } = fixture();
    const early = tunnels.open(options);
    tunnels.close(id);
    expect(await early).toMatchObject({ ok: false, code: "ssh_tunnel_closed" });
    const stalled = proc(() => vi.advanceTimersByTime(45_000));
    expect(await tunnels.open(options)).toMatchObject({ ok: false, code: "connection_cancelled" });
    expect(stalled.kill).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_000);
    expect(stalled.kill).toHaveBeenLastCalledWith("SIGKILL");
    stalled.emit("close", null);
    const ready = proc();
    expect(await tunnels.open(options)).toEqual({ ok: true });
    ready.emit("close", 0);
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
