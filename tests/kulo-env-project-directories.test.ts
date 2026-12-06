import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import { Connection } from "@earendil-works/pi-env";
import { EnvManager, KuloEnvAgent, ProjectDirectoryRegistry, createWorkerSandbox } from "@kulo/env";
import type { EnvNodeDescriptor, EnvToHubControlMessage, HubToEnvControlMessage } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { ProjectDirectoryUnavailableError } from "../packages/env/src/project-directories.js";
import { cleanupRecordedExecutions, processFingerprint } from "../packages/env/src/worker-supervisor.js";
import {
  isOrchestratorComputerEnvUsable as isUsable, resolveOrchestratorDefaultCwd as resolveCwd,
  selectOrchestratorDefaultEnv as selectDefaultEnv,
} from "../packages/hub/src/orchestrator-env-cwd.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

type Reg = Extract<EnvToHubControlMessage, { type: "env.register" }>;
afterEach(() => vi.useRealTimers());

function projFix() {
  const root = useTempDir("kulo-proj-");
  const envRoot = path.join(root, "env");
  const proj = path.join(root, "existing project 中文");
  const priv = path.join(root, "private");
  for (const d of [envRoot, proj, priv]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(proj, "source.txt"), "original");
  fs.writeFileSync(path.join(priv, "secret.txt"), "private-canary");
  const opts = {
    deviceId: "device", filePath: path.join(envRoot, ".kulo-env", "project-grants.json"),
    scratchRoot: path.join(envRoot, "scratch"), getProtectedPaths: () => [priv],
  };
  return { root, envRoot, proj, priv, opts };
}

async function wsHub(envTokens: Record<string, string>) {
  const root = useTempDir("kulo-ws-");
  const mgr = new EnvManager({ enableLocal: false, envTokens, workerEnvIds: Object.keys(envTokens) });
  await mgr.start();
  registerCleanup(() => mgr.close());
  const srv = await createMockHttpServer({});
  const wss = new WebSocketServer({ server: srv.server });
  wss.on("connection", (s) => mgr.handleEnvWebSocket(s));
  registerCleanup(() => new Promise<void>((r) => {
    for (const s of wss.clients) s.terminate();
    wss.close(() => r());
  }));
  const url = `ws://127.0.0.1:${srv.port}`;
  const openWs = async () => {
    const ws = new WebSocket(url);
    const rx: HubToEnvControlMessage[] = [];
    ws.on("message", (d) => rx.push(JSON.parse(d.toString()) as HubToEnvControlMessage));
    await once(ws, "open");
    registerCleanup(() => ws.readyState !== WebSocket.CLOSED && ws.terminate());
    return { ws, rx };
  };
  const reg = (patch: Partial<Reg> = {}): Reg => ({
    type: "env.register", envId: "phone", token: "phone-node-test", name: "Android phone",
    platform: "android", arch: "arm64", rootDir: "", executionKind: "native-device",
    capabilities: ["android-device"], ...patch,
  });
  const connect = async (patch: Partial<Reg> = {}) => {
    const n = await openWs();
    const ack = once(n.ws, "message");
    n.ws.send(JSON.stringify(reg(patch)));
    expect(JSON.parse((await ack)[0].toString())).toEqual({ type: "hub.registered", envId: patch.envId ?? "phone" });
    return n;
  };
  return { mgr, root, url, openWs, reg, connect };
}

describe("project directory authorization & worker readiness", () => {
  it("persists grants, enforces protected/alias/scratch/moved bounds, lists/creates, and blocks legacy workers", async () => {
    const f = projFix();
    const r1 = new ProjectDirectoryRegistry(f.opts);
    const inp = { projectId: "p1", path: f.proj, operationId: "c1", revision: 1 };
    const g1 = r1.authorize(inp);
    expect([g1.workspaceDir, g1.scratchRoot, r1.authorize({ ...inp, operationId: "v1" })])
      .toEqual([f.proj, f.opts.scratchRoot, g1]);
    const r2 = new ProjectDirectoryRegistry(f.opts);
    expect([r2.authorize(inp), r2.validate("p1", f.proj, 1)]).toEqual([g1, g1]);
    r2.revoke("p1");
    expect(() => r2.authorize(inp)).toThrow("stale");
    expect(() => r2.authorize({ ...inp, operationId: "regrant" })).toThrow("increase");
    expect(r2.authorize({ ...inp, operationId: "restore", revision: 2 }).revision).toBe(2);
    expect(() => r2.validate("p1", f.proj, 1)).toThrow("stale");

    for (const [p, msg] of [[f.priv, "protected"], [path.parse(f.root).root, "root"], [os.homedir(), "home"]] as const) {
      expect(() => r2.authorize({ projectId: msg, operationId: msg, path: p })).toThrow(msg);
    }
    const list = r2.list(f.root);
    const names = list.entries.map((e) => e.name);
    expect([list.deviceId, names.includes(path.basename(f.proj)), names.includes("private")]).toEqual(["device", true, false]);
    const newDir = path.join(f.root, "new-project");
    expect(() => r2.authorize({ projectId: "m", operationId: "m", path: newDir })).toThrow(ProjectDirectoryUnavailableError);
    const created = r2.authorize({ projectId: "n", operationId: "n", path: newDir, create: true });
    expect(fs.statSync(created.workspaceDir).isDirectory()).toBe(true);
    const file = path.join(f.root, "file");
    fs.writeFileSync(file, "keep");
    expect(() => r2.authorize({ projectId: "f", operationId: "f", path: file, create: true })).toThrow("directory");
    expect(fs.readFileSync(file, "utf8")).toBe("keep");

    const alias = path.join(f.root, "alias");
    fs.symlinkSync(f.proj, alias, "dir");
    expect(() => r2.authorize({ projectId: "two", operationId: "two", path: alias })).toThrow("already");
    expect(() => r2.assertUnregistered(alias)).toThrow("explicit project");
    expect(() => r2.assertUnregistered(f.root)).toThrow("explicit project");
    expect(() => r2.validateScratch(path.join(f.root, "outside"))).toThrow("scratch");
    fs.renameSync(f.proj, path.join(f.root, "moved"));
    fs.mkdirSync(f.proj);
    expect(() => r2.validate("p1", f.proj, 2)).toThrow(ProjectDirectoryUnavailableError);
    expect(() => r2.authorize({ projectId: "p1", operationId: "v", path: f.proj, revision: 2 }))
      .toThrow(ProjectDirectoryUnavailableError);

    const hub = await wsHub({ legacy: "test-legacy-node" });
    await hub.connect({
      envId: "legacy", token: "test-legacy-node", name: "Legacy", platform: process.platform,
      arch: process.arch, rootDir: f.envRoot, executionKind: undefined, capabilities: ["fs", "bash"],
    });
    expect(hub.mgr.getEnvDescriptor("legacy")?.online).toBe(true);
    expect(() => hub.mgr.pickDefaultWorkerEnvId()).toThrow("No isolated Worker Env");
    expect(() => hub.mgr.createWorkerExecutionEnv("legacy", f.proj)).toThrow("isolation backend");
  });
});

describe.skipIf(process.platform !== "darwin")("project execution on the real macOS daemon", () => {
  it("runs daemon, enforces read-only/scratch/move bounds, and authorizes remote outside-root", async () => {
    const f = projFix();
    const sb = createWorkerSandbox({ workspaceDir: f.proj });
    const diag: string[] = [];
    const conn = new Connection({ command: sb.command, onLog: (l) => diag.push(l) });
    try {
      await expect(conn.info()).resolves.toMatchObject({ os: "macos" });
    } catch (e) {
      throw new Error(`${e instanceof Error ? e.message : "Daemon failed"}; ${diag.join("\n")}`);
    } finally {
      conn.close();
      expect(await sb.cleanup()).toBe(false);
    }

    const mgr = new EnvManager({ localRootDir: f.envRoot, getProtectedPaths: () => [f.priv] });
    await mgr.start();
    registerCleanup(() => mgr.close());
    const g = await mgr.authorizeProjectDirectory("local", { projectId: "one", operationId: "one", path: f.proj });
    const [s1, s2] = [path.join(g.scratchRoot!, "first"), path.join(g.scratchRoot!, "second")];
    const alias = path.join(f.root, "env-alias");
    fs.symlinkSync(f.envRoot, alias, "dir");
    const wEnv = (m: EnvManager, id: string, dir: string, scratchDir: string, gr = g, readOnly = true) =>
      m.createWorkerExecutionEnv(id, dir, { projectId: gr.projectId, grantRevision: gr.revision, readOnly, scratchDir });
    const [e1, e2] = [wEnv(mgr, "local", f.proj, path.join(alias, "scratch", "first")), wEnv(mgr, "local", f.proj, s2)];
    const sh = await e1.exec(["/bin/sh", "-c", "printf forbidden > source.txt"], {}, CTX);
    expect([
      await e1.readTextFile("source.txt", CTX), (await e1.writeFile("source.txt", "forbidden", CTX)).ok,
      sh.ok && sh.value.exitCode !== 0, (await e1.writeFile(path.join(s1, "notes.txt"), "allowed", CTX)).ok,
      await e2.readTextFile("source.txt", CTX),
      await cleanupRecordedExecutions(path.join(alias, ".kulo-env", "executions"), { workspaceDir: f.proj, scratchDir: s1 }),
      await mgr.releaseWorkerExecutionEnv("local", f.proj, { scratchDir: s1 }),
      await e2.readTextFile("source.txt", CTX),
    ]).toEqual([
      { ok: true, value: "original" }, false, true, true,
      { ok: true, value: "original" }, false, { cleanupPending: false }, { ok: true, value: "original" },
    ]);
    expect(() => mgr.createWorkerExecutionEnv("local", f.proj)).toThrow("explicit project");
    const nested = path.join(f.envRoot, "registered-project");
    await mgr.authorizeProjectDirectory("local", { projectId: "nested", operationId: "nested", path: nested, create: true });
    expect(() => mgr.createWorkerExecutionEnv("local", path.join(f.envRoot, "legacy"), { scratchDir: nested }))
      .toThrow("explicit project");
    expect(await mgr.revokeProjectDirectory("local", "one")).toEqual({ cleanupPending: false });
    expect(() => mgr.createWorkerExecutionEnv("local", f.proj, { projectId: "one", grantRevision: 1 })).toThrow("revoked");
    expect(fs.readFileSync(path.join(f.proj, "source.txt"), "utf8")).toBe("original");

    const hub = await wsHub({ remote: "test-project-node" });
    const agent = new KuloEnvAgent({
      hubUrl: hub.url, envId: "remote", rootDir: f.envRoot,
      authToken: "test-project-node", reconnect: false, protectedPaths: [f.priv],
    });
    registerCleanup(() => agent.stop());
    await agent.start();
    expect((await hub.mgr.listProjectDirectories("remote", f.root)).deviceId).toBe("remote");
    await expect(hub.mgr.authorizeProjectDirectory("remote", { projectId: "m", operationId: "m", path: path.join(f.root, "missing") }))
      .rejects.toMatchObject({ code: "project_directory_unavailable" });
    const rg = await hub.mgr.authorizeProjectDirectory("remote", { projectId: "rp", operationId: "rp", path: f.proj });
    const rEnv = wEnv(hub.mgr, "remote", rg.workspaceDir, path.join(rg.scratchRoot!, "one"), rg, false);
    expect([
      (await rEnv.writeFile("remote.txt", "remote", CTX)).ok,
      (await rEnv.readTextFile(path.join(f.priv, "secret.txt"), CTX)).ok,
      await hub.mgr.revokeProjectDirectory("remote", rg.projectId),
    ]).toEqual([true, false, { cleanupPending: false }]);
    expect(() => hub.mgr.createWorkerExecutionEnv("remote", rg.workspaceDir, { projectId: rg.projectId, grantRevision: rg.revision }))
      .toThrow("revoked");

    const f2 = projFix();
    const privDir = path.join(f2.proj, "managed", "private");
    fs.mkdirSync(privDir, { recursive: true });
    const secret = path.join(privDir, "controller.json");
    fs.writeFileSync(secret, "private-controller-canary");
    fs.mkdirSync(path.join(f2.proj, "ordinary"));
    const m2 = new EnvManager({ localRootDir: f2.envRoot, getProtectedPaths: () => [privDir] });
    await m2.start();
    registerCleanup(() => m2.close());
    const g2 = await m2.authorizeProjectDirectory("local", { projectId: "anc", operationId: "anc", path: f2.proj });
    const anc = wEnv(m2, "local", f2.proj, path.join(g2.scratchRoot!, "anc"), g2, false);
    const ord = await anc.exec(["/bin/mv", "ordinary", "renamed"], {}, CTX);
    const mov = await anc.exec(["/bin/mv", "managed", "moved-private"], {}, CTX);
    expect([
      ord.ok && ord.value.exitCode === 0, mov.ok && mov.value.exitCode !== 0,
      (await anc.readTextFile(secret, CTX)).ok, fs.readFileSync(secret, "utf8"),
    ]).toEqual([true, true, false, "private-controller-canary"]);
  });

  it("cleans double-forked setsid writers after supervisor death without killing sibling task", async () => {
    const f = projFix();
    const [src, bin] = [path.join(f.proj, "detached-writer.c"), path.join(f.proj, "detached-writer")];
    fs.writeFileSync(src, [
      "#include <unistd.h>", "#include <stdio.h>", "#include <fcntl.h>", "#include <stdlib.h>",
      "int main(int c, char **v) {",
      '  if (c != 2) return 2; int n = open("/dev/null", O_RDWR); if (n < 0) return 3;',
      "  dup2(n, 0); dup2(n, 1); dup2(n, 2); if (n > 2) close(n);",
      "  pid_t p = fork(); if (p < 0) return 4; if (p > 0) return 0;",
      "  if (setsid() < 0) _exit(5); p = fork(); if (p < 0) _exit(6); if (p > 0) _exit(0);",
      '  char f[8192]; snprintf(f, sizeof(f), "%s/writer.pid", v[1]);',
      '  FILE *fp = fopen(f, "w"); if (!fp) _exit(7); fprintf(fp, "%d", getpid()); fclose(fp);',
      '  snprintf(f, sizeof(f), "%s/heartbeat", v[1]);',
      '  for (;;) { int fd = open(f, O_CREAT | O_WRONLY | O_APPEND, 0600); if (fd < 0) _exit(8); write(fd, "x", 1); close(fd); usleep(10000); }',
      "}",
    ].join("\n"));
    execFileSync("/usr/bin/clang", ["-O2", src, "-o", bin]);
    const mgr = new EnvManager({ localRootDir: f.envRoot });
    await mgr.start();
    const writers: Array<{ pid: number; id?: string }> = [];
    registerCleanup(async () => {
      await mgr.close();
      for (const w of writers) {
        if (w.id && processFingerprint(w.pid) === w.id) {
          try {
            process.kill(w.pid, "SIGKILL");
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
          }
        }
      }
    });
    const g = await mgr.authorizeProjectDirectory("local", { projectId: "fk", operationId: "fk", path: f.proj });
    const [s1, s2] = ["fork-one", "fork-two"].map((n) => path.join(g.scratchRoot!, n)) as [string, string];
    const mk = (sc: string) =>
      mgr.createWorkerExecutionEnv("local", f.proj, {
        projectId: g.projectId, grantRevision: g.revision, readOnly: true, scratchDir: sc,
      });
    const [e1, e2] = [mk(s1), mk(s2)];
    for (const [env, sc] of [[e1, s1], [e2, s2]] as const) {
      const r = await env.exec([bin, sc], {}, CTX);
      expect(r.ok && r.value.exitCode === 0).toBe(true);
      let w!: { pid: number; id?: string };
      await vi.waitFor(() => {
        const val = fs.readFileSync(path.join(sc, "writer.pid"), "utf8").trim();
        expect(val).toMatch(/^[1-9]\d*$/);
        const pid = Number(val);
        const id = processFingerprint(pid);
        const ppid = execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8" }).trim();
        expect([Number.isSafeInteger(pid) && pid > 1, Boolean(id), ppid]).toEqual([true, true, "1"]);
        w = { pid, id };
      });
      writers.push(w);
    }
    const nested = await e1.exec(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/bin/echo", "no"], {}, CTX);
    expect(nested.ok && nested.value.exitCode !== 0).toBe(true);
    const ctrls = path.join(f.envRoot, ".kulo-env", "executions");
    const ctrl = fs.readdirSync(ctrls).map((x) => path.join(ctrls, x))
      .find((x) => JSON.parse(fs.readFileSync(path.join(x, "owner.json"), "utf8")).scratchDir === s1)!;
    const rec = JSON.parse(fs.readFileSync(path.join(ctrl, "execution.json"), "utf8"));
    expect(processFingerprint(rec.supervisorPid)).toBe(rec.supervisorIdentity);
    process.kill(rec.supervisorPid, "SIGKILL");
    expect(await mgr.releaseWorkerExecutionEnv("local", f.proj, { scratchDir: s1 })).toEqual({ cleanupPending: false });
    await vi.waitFor(() => expect(processFingerprint(writers[0]!.pid)).toBeUndefined());
    expect(processFingerprint(writers[1]!.pid)).toBe(writers[1]!.id);
    const sz0 = fs.statSync(path.join(s2, "heartbeat")).size;
    await vi.waitFor(() => expect(fs.statSync(path.join(s2, "heartbeat")).size).toBeGreaterThan(sz0));
    expect(await mgr.releaseWorkerExecutionEnv("local", f.proj, { scratchDir: s2 })).toEqual({ cleanupPending: false });
    await vi.waitFor(() => expect(processFingerprint(writers[1]!.pid)).toBeUndefined());
  });
});

describe("native Android/iOS Env boundary", () => {
  it("enforces Android/iOS Pi-Env isolation, heartbeats, desktop coexistence, replacement, and leases", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await wsHub({ phone: "phone-node-test", desktop: "desktop-node-test" });
    const closeWs = async (ws: WebSocket) => {
      const c = once(ws, "close");
      ws.close();
      await c;
    };
    const { ws, rx } = await f.connect();
    expect(f.mgr.listEnvs()).toEqual([
      expect.objectContaining({ id: "phone", online: true, executionKind: "native-device", capabilities: ["android-device"] }),
    ]);
    const ping = once(ws, "message");
    vi.advanceTimersByTime(15_000);
    expect(JSON.parse((await ping)[0].toString())).toMatchObject({ type: "hub.ping" });
    const seen0 = f.mgr.getEnvDescriptor("phone")!.lastSeenAt;
    await new Promise((r) => setTimeout(r, 5));
    ws.send(JSON.stringify({ type: "env.pong", ts: -1 }));
    await vi.waitFor(() => expect(f.mgr.getEnvDescriptor("phone")!.lastSeenAt).toBeGreaterThan(seen0));
    vi.useRealTimers();

    expect(() => f.mgr.pickDefaultEnvId()).toThrow("No execution environment");
    expect(() => f.mgr.pickDefaultWorkerEnvId()).toThrow("No isolated Worker Env");
    for (const fn of [() => f.mgr.createExecutionEnv("phone", "/phone"), () => f.mgr.createWorkerExecutionEnv("phone", "/phone")]) {
      expect(fn).toThrow("does not support Pi Env");
    }
    for (const fn of [
      () => f.mgr.listProjectDirectories("phone"),
      () => f.mgr.authorizeProjectDirectory("phone", { projectId: "p", path: "/phone", operationId: "g" }),
      () => f.mgr.revokeProjectDirectory("phone", "p"),
      () => f.mgr.releaseWorkerExecutionEnv("phone", "/phone"),
      () => f.mgr.requestBrowser("phone", { action: "check", profileRef: "p1" }),
    ]) await expect(fn()).rejects.toThrow("does not support Pi Env");
    expect(rx.map((m) => m.type)).toEqual(["hub.registered", "hub.ping"]);

    const f1Closed = once(ws, "close");
    const rep = await f.connect({ name: "Android over Tailscale" });
    expect((await f1Closed)[0]).toBe(4000);
    expect(f.mgr.getEnvDescriptor("phone")).toMatchObject({ online: true, name: "Android over Tailscale" });
    rep.ws.send(JSON.stringify({ type: "env.pong", ts: Date.now() }));
    await vi.waitFor(() => expect(f.mgr.getEnvDescriptor("phone")?.online).toBe(true));
    await closeWs(rep.ws);
    await vi.waitFor(() => expect(f.mgr.getEnvDescriptor("phone")?.online).toBe(false));

    const empty = await f.connect({ capabilities: [] });
    expect(f.mgr.getEnvDescriptor("phone")?.capabilities).toEqual([]);
    expect(() => f.mgr.pickDefaultEnvId()).toThrow("No execution environment");
    await closeWs(empty.ws);

    const ios = await f.connect({ name: "iPhone 16 Pro", platform: "ios", arch: "arm64", capabilities: [] });
    expect(f.mgr.getEnvDescriptor("phone")).toMatchObject({
      id: "phone", online: true, platform: "ios", executionKind: "native-device", capabilities: [],
    });
    await expect(f.mgr.requestAndroid("phone", {
      version: 1, hubId: "hub-one", deviceId: "phone", ticketId: "T-1", conversationId: 1,
      runEpoch: 1, operationId: "op-ios-reject", action: "system_info", args: {}, deadline: Date.now() + 5_000,
    })).rejects.toThrow("native Android device");
    const cStatus = once(ios.ws, "close");
    ios.ws.send(JSON.stringify({
      type: "env.android_status",
      status: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device"], capabilities: [] },
    }));
    expect((await cStatus)[0]).toBe(4002);

    const leg = await f.connect({
      envId: "desktop", token: "desktop-node-test", platform: process.platform,
      name: "Legacy", rootDir: f.root, executionKind: undefined, capabilities: [],
    });
    expect([f.mgr.getEnvDescriptor("desktop")?.executionKind, f.mgr.getEnvDescriptor("desktop")?.capabilities, f.mgr.pickDefaultEnvId()])
      .toEqual(["pi-env", ["fs", "bash"], "desktop"]);
    await closeWs(leg.ws);
    const agent = new KuloEnvAgent({ hubUrl: f.url, envId: "desktop", authToken: "desktop-node-test", rootDir: f.root, reconnect: false });
    registerCleanup(() => agent.stop());
    await agent.start();
    const dEnv = f.mgr.createExecutionEnv("desktop", f.root);
    expect([
      f.mgr.getEnvDescriptor("desktop")?.online, f.mgr.getEnvDescriptor("desktop")?.executionKind, f.mgr.pickDefaultEnvId(),
      (await dEnv.writeFile("desktop.txt", "desktop-pi-env", CTX)).ok,
      await dEnv.readTextFile("desktop.txt", CTX),
      (await f.mgr.listProjectDirectories("desktop", f.root)).deviceId,
    ]).toEqual([true, "pi-env", "desktop", true, { ok: true, value: "desktop-pi-env" }, "desktop"]);
    await agent.stop();

    f.mgr.setDeviceConnectionLease("phone", "old-route-lease");
    const oldGen = await f.connect({ connectionLease: "old-route-lease" });
    const seen = f.mgr.getEnvDescriptor("phone")!.lastSeenAt;
    f.mgr.setDeviceConnectionLease("phone", "new-route-lease");
    const fenced = once(oldGen.ws, "close");
    oldGen.ws.send(JSON.stringify({ type: "env.pong", ts: Date.now() + 100_000 }));
    expect([(await fenced)[0], f.mgr.getEnvDescriptor("phone")?.lastSeenAt]).toEqual([4009, seen]);
    await f.connect({ name: "Phone over Tailscale", connectionLease: "new-route-lease" });
    expect(f.mgr.getEnvDescriptor("phone")).toMatchObject({ online: true, name: "Phone over Tailscale" });

    for (const oldLease of ["old-route-lease", undefined]) {
      const delayed = await f.openWs();
      const closed = once(delayed.ws, "close");
      delayed.ws.send(JSON.stringify(f.reg({ name: "Stale LAN", connectionLease: oldLease })));
      expect([(await closed)[0], delayed.rx, f.mgr.getEnvDescriptor("phone")?.name]).toEqual([4009, [], "Phone over Tailscale"]);
    }

    const fBad = await wsHub({ phone: "phone-node-test" });
    for (const patch of [
      { capabilities: ["android-device", "fs"] }, { capabilities: ["android-device", "bash"] },
      { capabilities: ["android-device", "worker-isolation"] }, { capabilities: ["android-device", "flow-browser"] },
      { capabilities: ["android-device", "ssh"] }, { capabilities: ["android-device", "unexpected-capability"] },
      { name: "Spoof iPhone", platform: "ios", capabilities: ["android-device"] },
      { executionKind: "unknown" as unknown as "native-device" },
    ]) {
      const { ws: badWs } = await fBad.openWs();
      const closed = once(badWs, "close");
      badWs.send(JSON.stringify(fBad.reg(patch)));
      expect([(await closed)[0], fBad.mgr.getEnvDescriptor("phone")]).toEqual([4002, undefined]);
    }
  });
});

describe("orchestrator default env selection & remote CWD resolution", () => {
  const hostWs = "/Users/host/Library/Application Support/Kulo/workspace";
  const env = (id: string, over: Partial<EnvNodeDescriptor> = {}) => makeEnvDescriptor({
    id, name: id, kind: id === "local" ? "local" : "reverse-ws", platform: "linux", arch: "arm64",
    rootDir: `/workspaces/${id}`, capabilities: ["worker-isolation", "trusted-host-v1"], ...over,
  });
  const sel = (list: () => EnvNodeDescriptor[], over: Partial<Parameters<typeof selectDefaultEnv>[0]> = {}) =>
    selectDefaultEnv({
      listEnvs: list, localEnvId: "local", isLocalEnv: (id) => id === "local",
      getEnvDescriptor: (id) => list().find((e) => e.id === id),
      pickDefaultEnvId: () => list()[0]!.id, targetCwd: hostWs, mainWorkspaceDir: hostWs,
      activeSettings: false, hubTrustMode: "sandboxed", ...over,
    });

  it("selects local/remote defaults, remaps CWD eagerly/lazily/by-target, and filters unusable nodes", () => {
    const local = env("local", { platform: "darwin", rootDir: hostWs });
    expect(sel(() => [local])).toMatchObject({ activeEnvId: "local", cwd: hostWs });
    let online = true;
    const rem = () => env("shellbench-env", { online, rootDir: "/app" });
    expect(sel(() => [rem()], { targetCwd: `${hostWs}/` })).toMatchObject({ activeEnvId: "shellbench-env", cwd: "/app" });
    online = false;
    const off = sel(() => [rem()]);
    expect(off?.activeEnvId).toBeUndefined();
    online = true;
    expect(off?.resolveLazy("sandboxed")).toEqual({ envId: "shellbench-env", cwd: "/app" });
    const descOnly = sel(() => [env("fixture-computer", { rootDir: "/srv/fixture" })], {
      pickDefaultEnvId: () => {
        throw new Error("No execution environment registered");
      },
      activeSettings: true,
    });
    expect([descOnly?.activeEnvId, descOnly?.candidateEnv.id]).toEqual([undefined, "fixture-computer"]);
    expect([
      resolveCwd({
        targetCwd: "/app/packages/api", mainWorkspaceDir: hostWs, localEnvId: "local",
        resolvedEnvId: "shellbench-env", envRootDir: "/app", onlineComputerCount: 1,
      }),
      resolveCwd({
        targetCwd: hostWs, mainWorkspaceDir: hostWs, localEnvId: "local",
        resolvedEnvId: "remote-a", envRootDir: "/srv/a", onlineComputerCount: 2,
      }),
    ]).toEqual(["/app/packages/api", hostWs]);
    const multi = [local, env("remote-a", { rootDir: "/srv/a" }), env("remote-b", { rootDir: "/srv/b" })];
    expect(sel(() => multi, { topicTargetDeviceId: "remote-b" })).toMatchObject({ activeEnvId: "remote-b", cwd: "/srv/b" });

    const noSb = env("legacy-peer", { capabilities: ["worker-isolation-unavailable"] });
    const ssh = env("ssh-box", { kind: "ssh", capabilities: [] });
    const o = { activeSettings: false, isLocal: false };
    expect([
      isUsable(noSb, { ...o, hubTrustMode: "sandboxed" }),
      isUsable(ssh, { ...o, hubTrustMode: "sandboxed" }),
      isUsable(ssh, { ...o, hubTrustMode: "trusted" }),
      sel(() => [noSb, ssh]),
    ]).toEqual([false, false, true, undefined]);
  });
});
