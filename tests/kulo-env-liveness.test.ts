import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { EnvManager, KuloEnvAgent, startDevicePeer } from "@kulo/env";
import {
  cleanSupervisedExecution, cleanupRecordedExecutions, processFingerprint, supervisedCommand,
} from "../packages/env/src/worker-supervisor.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

async function startProxy(targetPort: number) {
  const tunnels: Array<{ c: net.Socket; u: net.Socket; drop(): void }> = [];
  const srv = net.createServer((c) => {
    const u = net.connect(targetPort, "127.0.0.1");
    let dead = false;
    for (const [a, b] of [[c, u], [u, c]] as const) {
      a.on("data", (d) => !dead && !b.destroyed && b.write(d));
      a.on("end", () => !dead && !b.destroyed && b.end());
      a.on("error", () => !dead && b.destroy());
    }
    tunnels.push({
      c, u,
      drop() {
        dead = true;
        u.destroy();
      },
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  registerCleanup(() => new Promise<void>((r) => {
    for (const t of tunnels) {
      t.c.destroy();
      t.u.destroy();
    }
    srv.close(() => r());
  }));
  return { port: (srv.address() as net.AddressInfo).port, tunnels };
}

async function startWsServer(onConn: (ws: WebSocket) => void, port = 0) {
  const srv = http.createServer((_req, res) =>
    res.writeHead(200, { "content-type": "application/json" }).end('{"items":[]}'),
  );
  const wss = new WebSocketServer({ server: srv, path: "/ws/env" });
  wss.on("connection", onConn);
  await new Promise<void>((r) => srv.listen(port, "127.0.0.1", r));
  registerCleanup(() => new Promise<void>((r) => {
    for (const s of wss.clients) s.terminate();
    wss.close(() => srv.close(() => r()));
  }));
  return (srv.address() as net.AddressInfo).port;
}

async function startEnvHub(opts: { pingIntervalMs?: number; maxMissedPings?: number } = {}) {
  const envId = "laptop-env";
  const token = "secret-liveness-token";
  const mgr = new EnvManager({
    enableLocal: false, envTokens: { [envId]: token }, workerEnvIds: [envId],
    streamResumeGraceMs: 0, ...opts,
  });
  await mgr.start();
  registerCleanup(() => mgr.close());
  const sockets: WebSocket[] = [];
  const port = await startWsServer((ws) => {
    sockets.push(ws);
    mgr.handleEnvWebSocket(ws);
  });
  const waitOnline = (online: boolean, timeout = 3_000) =>
    vi.waitFor(() => expect(mgr.getEnvDescriptor(envId)?.online).toBe(online), { timeout, interval: 20 });
  return { envId, token, mgr, sockets, port, waitOnline };
}

function mkAgent(port: number, envId: string, opts: Partial<ConstructorParameters<typeof KuloEnvAgent>[0]> = {}) {
  const a = new KuloEnvAgent({
    hubUrl: `ws://127.0.0.1:${port}/ws/env`, envId, name: "MacBook Pro",
    rootDir: useTempDir("kulo-live-"), streamResumeGraceMs: 0, ...opts,
  });
  registerCleanup(() => a.stop());
  return a;
}

async function openRegWs(port: number, envId: string, token: string, extra: Record<string, unknown> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/env`);
  registerCleanup(() => ws.readyState !== WebSocket.CLOSED && ws.terminate());
  await once(ws, "open");
  const reg = once(ws, "message");
  ws.send(JSON.stringify({
    type: "env.register", envId, name: "Dev", rootDir: "/tmp",
    platform: process.platform, arch: process.arch, capabilities: ["fs", "bash"], token, ...extra,
  }));
  return { ws, ack: JSON.parse((await reg)[0].toString("utf8")) };
}

describe("Env WebSocket half-open / sleep-wake liveness recovery", () => {
  it.each([
    ["idle watchdog", 120, false],
    ["explicit probeConnection()", 60_000, true],
  ] as const)("recovers a half-open zombie socket via %s", async (_l, idleMs, trigger) => {
    const hub = await startEnvHub({ pingIntervalMs: 60_000, maxMissedPings: 0 });
    const proxy = await startProxy(hub.port);
    const agent = mkAgent(proxy.port, hub.envId, {
      authToken: hub.token, heartbeatIdleMs: idleMs, heartbeatTimeoutMs: 120,
    });
    await agent.start();
    expect([hub.mgr.getEnvDescriptor(hub.envId)?.online, proxy.tunnels.length]).toEqual([true, 1]);
    proxy.tunnels[0]!.drop();
    await hub.waitOnline(false, 2_000);
    if (trigger) {
      expect(agent.registered).toBe(true);
      agent.probeConnection();
    }
    await vi.waitFor(() => {
      expect(proxy.tunnels.length).toBeGreaterThanOrEqual(2);
      expect([hub.mgr.getEnvDescriptor(hub.envId)?.online, agent.registered]).toEqual([true, true]);
    }, { timeout: 5_000, interval: 25 });
  });

  it("keeps healthy sockets intact, recovers peer runtime, and fences stale WS pings", async () => {
    const hub = await startEnvHub({ pingIntervalMs: 60_000, maxMissedPings: 0 });
    const agent = mkAgent(hub.port, hub.envId, {
      authToken: hub.token, heartbeatIdleMs: 60_000, heartbeatTimeoutMs: 500,
    });
    await agent.start();
    const sock = hub.sockets[0]!;
    const seen0 = hub.mgr.getEnvDescriptor(hub.envId)!.lastSeenAt;
    await new Promise((r) => setTimeout(r, 15));
    const ping = once(sock, "ping");
    agent.probeConnection();
    await ping;
    await vi.waitFor(() => expect(hub.mgr.getEnvDescriptor(hub.envId)!.lastSeenAt).toBeGreaterThan(seen0), { timeout: 2_000, interval: 15 });
    await new Promise((r) => setTimeout(r, 650));
    expect([hub.sockets.length, sock.readyState, agent.registered]).toEqual([1, WebSocket.OPEN, true]);
    await agent.stop();
    await hub.waitOnline(false, 2_000);

    const proxy = await startProxy(hub.port);
    const root = useTempDir("kulo-live-peer-");
    const peer = await startDevicePeer(
      makePeerConfig({
        deviceId: hub.envId, name: "Peer Laptop", hubUrl: `http://127.0.0.1:${proxy.port}`,
        clientToken: "peer-client-liveness", envToken: hub.token, rootDir: root,
      }),
      { configPath: path.join(root, "connection.json"), heartbeatIdleMs: 60_000, heartbeatTimeoutMs: 120 },
    );
    registerCleanup(() => peer.close());
    await peer.ready;
    expect(hub.mgr.getEnvDescriptor(hub.envId)?.online).toBe(true);
    proxy.tunnels[0]!.drop();
    await hub.waitOnline(false, 2_000);
    peer.probeConnection();
    await hub.waitOnline(true, 5_000);
    await peer.close();
    await hub.waitOnline(false, 2_000);

    hub.mgr.setDeviceConnectionLease(hub.envId, "lease-1");
    const { ws } = await openRegWs(hub.port, hub.envId, hub.token, { connectionLease: "lease-1" });
    const seen = hub.mgr.getEnvDescriptor(hub.envId)!.lastSeenAt;
    hub.mgr.setDeviceConnectionLease(hub.envId, "lease-2");
    const closed = once(ws, "close");
    ws.ping();
    expect([(await closed)[0], hub.mgr.getEnvDescriptor(hub.envId)!.lastSeenAt]).toEqual([4009, seen]);
  });

  it("times out hung register, evicts silent peers, and accelerates reconnect backoff", async () => {
    let tries = 0;
    const regPort = await startWsServer((ws) => {
      const n = ++tries;
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString("utf8")) as { type?: string; envId?: string };
        if (m.type === "env.register" && n >= 2) ws.send(JSON.stringify({ type: "hub.registered", envId: m.envId }));
      });
    });
    const a1 = mkAgent(regPort, "reg-timeout-env", { heartbeatIdleMs: 60_000, heartbeatTimeoutMs: 120 });
    await a1.start();
    expect([tries >= 2, a1.registered]).toEqual([true, true]);

    const hub = await startEnvHub({ pingIntervalMs: 60, maxMissedPings: 2 });
    const { ack } = await openRegWs(hub.port, hub.envId, hub.token);
    expect([ack.type, hub.mgr.getEnvDescriptor(hub.envId)?.online]).toEqual(["hub.registered", true]);
    await hub.waitOnline(false, 3_000);

    const probeSrv = http.createServer();
    await new Promise<void>((r) => probeSrv.listen(0, "127.0.0.1", r));
    const freePort = (probeSrv.address() as net.AddressInfo).port;
    await new Promise<void>((r) => probeSrv.close(() => r()));
    const logs: string[] = [];
    const bo = mkAgent(freePort, "backoff-env", { onLog: (m) => logs.push(m) });
    const started = bo.start();
    await vi.waitFor(
      () => expect(logs.some((l) => /Reconnecting in (?:3200|6400|12800|15000)ms/.test(l))).toBe(true),
      { timeout: 8_000, interval: 50 },
    );

    await startWsServer((ws) => ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString("utf8")) as { type?: string; envId?: string };
      if (m.type === "env.register") ws.send(JSON.stringify({ type: "hub.registered", envId: m.envId }));
    }), freePort);
    const t0 = Date.now();
    bo.probeConnection();
    await started;
    expect([Date.now() - t0 < 2_000, bo.registered]).toEqual([true, true]);
  }, 15_000);
});

describe.skipIf(process.platform !== "darwin" && process.platform !== "linux")("Worker cleanup receipts", () => {
  it.skipIf(process.platform !== "darwin")("rechecks transient metadata failures and fences unknown PID", () => {
    const root = useTempDir("kulo-cleanup-meta-");
    const [src, bin] = [path.join(root, "r.c"), path.join(root, "r")];
    const hdr = JSON.stringify(fileURLToPath(new URL("../packages/env/native/macos-worker-cleanup.c", import.meta.url)));
    fs.writeFileSync(src, [
      "#define main kulo_cleanup_main", "#define proc_listpids t_lp", "#define proc_pidinfo t_pi",
      "#define sandbox_check t_sc", "#define kill t_k", "#define usleep t_u",
      `#include ${hdr}`, "#undef main", "static int mode, inspected;",
      "int t_lp(uint32_t t, uint32_t u, void *b, int s) { (void)t; (void)u; (void)s; if (b) *((pid_t *)b) = 12345; return sizeof(pid_t); }",
      "int t_pi(int p, int f, uint64_t a, void *b, int s) {",
      "  (void)p; (void)f; (void)a; (void)s; if (mode != 2 || ++inspected < 4) { errno = EPERM; return 0; }",
      "  struct proc_bsdinfo *i = b; memset(i, 0, sizeof(*i)); i->pbi_uid = geteuid(); return sizeof(*i);",
      "}",
      "int t_sc(pid_t p, const char *o, int t, ...) { (void)p; (void)o; (void)t; return 0; }",
      "int t_k(pid_t p, int v) { (void)p; (void)v; if (mode == 1) { errno = ESRCH; return -1; } return 0; }",
      "int t_u(useconds_t d) { (void)d; return 0; }",
      "int main(int c, char **v) {",
      "  if (c != 2) return 9; mode = atoi(v[1]);",
      '  char *a[] = { v[0], "--cleanup", "kulo.worker.metadata-regression-0123456789",',
      '    "kulo.unowned.metadata-regression-0123456789" };',
      "  return kulo_cleanup_main(4, a);",
      "}",
    ].join("\n"));
    execFileSync("/usr/bin/clang", ["-O2", "-Wall", "-Wextra", "-Werror", src, "-o", bin]);
    const [r1, r2, r3] = ["1", "2", "3"].map((m) => spawnSync(bin, [m], { encoding: "utf8" }));
    expect([r1!.status, r2!.status, r2!.stderr.includes("errno=1"), r3!.status, r3!.stderr.includes("exists=0")], r2!.stderr)
      .toEqual([0, 0, true, 3, true]);
  });

  it("reconciles orphaned execution after supervisor death and fences stale PID identity", async () => {
    const root = useTempDir("kulo-sup-");
    const ctrlRoot = path.join(root, "controls");
    fs.mkdirSync(ctrlRoot);
    const ctrl = fs.mkdtempSync(path.join(ctrlRoot, "kulo-worker-control-"));
    const tempDir = fs.mkdtempSync(path.join(root, "kulo-worker-"));
    const cmd = supervisedCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], ctrl);
    const sup = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    sup.stderr?.on("data", (c) => (err += String(c)));
    let rec!: { childPid: number; childIdentity: string; state?: string };
    await vi.waitFor(() => {
      if (sup.exitCode !== null) throw new Error(`Exited: ${err}`);
      rec = JSON.parse(fs.readFileSync(path.join(ctrl, "execution.json"), "utf8"));
      expect(rec.state).toBe("running");
    }, { timeout: 3_000, interval: 10 });
    try {
      expect(rec.childIdentity).toBe(processFingerprint(rec.childPid));
      const closed = once(sup, "close");
      sup.kill("SIGKILL");
      await closed;
      fs.writeFileSync(path.join(ctrl, "owner.json"), JSON.stringify({
        ownerPid: process.pid, ownerIdentity: "previous-owner-identity",
        workspaceDir: root, temporaryDir: tempDir, cleanupModel: "process-group",
      }));
      expect([await cleanupRecordedExecutions(ctrlRoot), fs.existsSync(ctrl), fs.existsSync(tempDir), processFingerprint(rec.childPid)])
        .toEqual([false, false, false, undefined]);
    } finally {
      sup.kill("SIGKILL");
      if (processFingerprint(rec.childPid) === rec.childIdentity) {
        try {
          process.kill(-rec.childPid, "SIGKILL");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
        }
      }
    }
    const stale = useTempDir("kulo-sup-stale-");
    fs.writeFileSync(path.join(stale, "execution.json"), JSON.stringify({
      supervisorPid: process.pid, supervisorIdentity: "different-start-time", state: "running",
    }));
    expect([await cleanSupervisedExecution(stale), Boolean(processFingerprint(process.pid))]).toEqual([true, true]);
  });
});
