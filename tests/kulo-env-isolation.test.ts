import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { buildWorkerSandboxProfile, createWorkerSandbox, EnvManager, KuloEnvAgent } from "@kulo/env";
import WebSocket, { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applicationProtectedPaths, defaultProtectedPaths, isApplicationPrivatePath,
} from "../packages/env/src/isolation.js";
import {
  buildLinuxSandboxArguments, buildLinuxSeccompFilter, isRestrictedLinuxProxyAddress,
} from "../packages/env/src/isolation-linux.js";
import {
  buildWindowsSandboxPolicy, cleanupWindowsSandboxCommand, createWindowsSandboxCommand,
  createWindowsSandboxSetupCommand, type WindowsSandboxOptions,
} from "../packages/env/src/isolation-windows.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;

afterEach(() => {
  vi.restoreAllMocks();
});

function envFixture() {
  const stateDir = useTempDir("kulo-env-isolation-");
  const rootDir = path.join(stateDir, "workspace");
  const workspaceDir = path.join(rootDir, "table", "T-0001");
  const scratchDir = path.join(rootDir, "scratch", "T-0001");
  fs.mkdirSync(rootDir);
  const secretPath = path.join(stateDir, "router-secret.txt");
  fs.writeFileSync(secretPath, "private-memory-sentinel");
  return { stateDir, rootDir, workspaceDir, scratchDir, secretPath };
}

async function openLocalEnv(
  f: ReturnType<typeof envFixture>,
  opts: { rootDir?: string; workspaceDir?: string; scratchDir?: string; protectedPaths?: string[] } = {},
) {
  const manager = new EnvManager({
    localRootDir: opts.rootDir ?? f.rootDir,
    getProtectedPaths: () => opts.protectedPaths ?? [f.stateDir],
  });
  await manager.start();
  registerCleanup(() => manager.close());
  const env = manager.createWorkerExecutionEnv("local", opts.workspaceDir ?? f.workspaceDir, {
    ...(opts.scratchDir ? { scratchDir: opts.scratchDir } : {}),
  });
  return { manager, env };
}

async function execCapture(
  env: ReturnType<EnvManager["createWorkerExecutionEnv"]>,
  command: string | readonly string[],
  timeout?: number,
) {
  let output = "";
  const result = await env.exec(
    command,
    { ...(timeout ? { timeout } : {}), onOutput: (chunk) => { output += chunk; } },
    ctx,
  );
  return { result, output };
}

describe("Worker Env isolation", () => {
  it.skipIf(process.platform !== "darwin")("loads Node dynamic libraries, enforces real daemon sandbox, and handles /var aliases", async () => {
    const f = envFixture();
    stubEnv({
      KULO_HINDSIGHT_ROUTER_API_KEY: "router-canary-must-not-inherit",
      KULO_AUTH_TOKEN: "hub-canary-must-not-inherit",
      SSH_AUTH_SOCK: "/tmp/kulo-private-agent-socket",
    });
    const { env } = await openLocalEnv(f, { scratchDir: f.scratchDir });
    const outsidePath = path.join(f.rootDir, "outside-write.txt");
    const nodeCheck = [
      "const fs = require('node:fs');",
      "const os = require('node:os');",
      "if (!os.hostname() || typeof os.networkInterfaces() !== 'object') process.exit(3);",
      "fs.writeFileSync('runtime.txt', 'node-runtime-loaded');",
      "try { fs.readFileSync(process.argv[1]); process.exit(2); }",
      "catch (e) { if (!['EPERM', 'EACCES'].includes(e.code)) throw e; }",
      "try { fs.writeFileSync(process.argv[2], 'forbidden'); process.exit(4); }",
      "catch (e) { if (!['EPERM', 'EACCES'].includes(e.code)) throw e; }",
      "process.stdout.write(fs.readFileSync('runtime.txt', 'utf8'));",
    ].join("\n");
    const rt = await execCapture(env, ["node", "-e", nodeCheck, f.secretPath, outsidePath]);
    expect(rt.result.ok && rt.result.value.exitCode === 0, JSON.stringify(rt)).toBe(true);
    expect(rt.output).toBe("node-runtime-loaded");
    expect(fs.readFileSync(path.join(f.workspaceDir, "runtime.txt"), "utf8")).toBe("node-runtime-loaded");
    expect(fs.existsSync(outsidePath)).toBe(false);
    expect(fs.readFileSync(f.secretPath, "utf8")).toBe("private-memory-sentinel");

    expect((await env.writeFile("shared.txt", "shared-memory", ctx)).ok).toBe(true);
    expect(await env.readTextFile("shared.txt", ctx)).toEqual({ ok: true, value: "shared-memory" });
    const privRead = await env.readTextFile(f.secretPath, ctx);
    expect(privRead.ok).toBe(false);
    if (!privRead.ok) expect(privRead.error.code).toBe("permission_denied");
    const dataAlias = `/System/Volumes/Data${f.secretPath}`;
    if (fs.existsSync(dataAlias)) expect((await env.readTextFile(dataAlias, ctx)).ok).toBe(false);
    fs.symlinkSync(f.secretPath, path.join(f.workspaceDir, "private-link"));
    expect((await env.readTextFile("private-link", ctx)).ok).toBe(false);

    const cat = await execCapture(env, ["/bin/cat", f.secretPath]);
    expect(cat.result.ok && cat.result.value.exitCode !== 0).toBe(true);
    expect(cat.output).not.toContain("private-memory-sentinel");
    const envOut = await execCapture(env, ["/usr/bin/env"]);
    expect(envOut.result.ok && envOut.result.value.exitCode === 0).toBe(true);
    expect(envOut.output).not.toMatch(/router-canary|hub-canary|SSH_AUTH_SOCK|KULO_HINDSIGHT|KULO_AUTH_TOKEN/);
    const psOut = await execCapture(env, ["/bin/ps", "-p", String(process.pid)]);
    expect(psOut.result.ok ? psOut.result.value.exitCode : 1).not.toBe(0);
    expect(psOut.output).not.toContain("router-canary");
    expect((await env.writeFile(path.join(f.scratchDir, "notes.txt"), "scratch", ctx)).ok).toBe(true);

    const f2 = envFixture();
    const toAlias = (p: string) => p.replace(/^\/private\/var\//, "/var/");
    const aWs = toAlias(f2.workspaceDir);
    const aSc = toAlias(f2.scratchDir);
    const { env: aliasEnv } = await openLocalEnv(f2, { rootDir: toAlias(f2.rootDir), workspaceDir: aWs, scratchDir: aSc });
    expect((await aliasEnv.createDir(aWs, { recursive: true }, ctx)).ok).toBe(true);
    expect((await aliasEnv.createDir(aSc, { recursive: true }, ctx)).ok).toBe(true);
    expect((await aliasEnv.writeFile(path.join(aWs, "shared.txt"), "shared", ctx)).ok).toBe(true);
    expect((await aliasEnv.readTextFile(toAlias(f2.secretPath), ctx)).ok).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("denies nested private paths, revokes runtime protection dynamically, and blocks ancestor renames", async () => {
    const f = envFixture();
    fs.mkdirSync(f.workspaceDir, { recursive: true });
    const nestedPriv = path.join(f.workspaceDir, "credentials.json");
    const privId = path.join(f.rootDir, "private-identity");
    fs.writeFileSync(nestedPriv, "nested-private-sentinel");
    fs.mkdirSync(privId);
    const { manager: m1, env: e1 } = await openLocalEnv(f, { protectedPaths: [f.stateDir, nestedPriv, privId] });
    expect((await e1.writeFile("normal.txt", "allowed", ctx)).ok).toBe(true);
    expect((await e1.readTextFile(nestedPriv, ctx)).ok).toBe(false);
    expect((await e1.writeFile(nestedPriv, "overwrite", ctx)).ok).toBe(false);
    expect(() => m1.createWorkerExecutionEnv("local", path.join(privId, "subdir"))).toThrow("protected Hub data");

    const f2 = envFixture();
    const runtimeDir = path.join(f2.workspaceDir, "installed-runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const runtimeFile = path.join(runtimeDir, "main.js");
    fs.writeFileSync(runtimeFile, "runtime-file-canary");
    const { manager: m2, env: orig } = await openLocalEnv(f2);
    expect((await orig.readTextFile(runtimeFile, ctx)).ok).toBe(true);
    m2.protectPaths([runtimeDir, path.dirname(localDaemon())]);
    expect((await orig.readTextFile(runtimeFile, ctx)).ok).toBe(false);
    const updated = m2.createWorkerExecutionEnv("local", f2.workspaceDir);
    expect((await updated.readTextFile(runtimeFile, ctx)).ok).toBe(false);
    expect((await updated.writeFile(runtimeFile, "overwrite", ctx)).ok).toBe(false);
    expect((await updated.readTextFile(f2.secretPath, ctx)).ok).toBe(false);
    expect((await updated.writeFile("shared.txt", "still-allowed", ctx)).ok).toBe(true);
    m2.protectPaths([]);
    m2.protectPaths([runtimeDir]);
    expect(await updated.readTextFile("shared.txt", ctx)).toEqual({ ok: true, value: "still-allowed" });
    expect((await updated.readTextFile(runtimeFile, ctx)).ok).toBe(false);

    const exe = path.join(runtimeDir, "native-tool");
    fs.writeFileSync(exe, "runtime-canary");
    const profile = buildWorkerSandboxProfile({
      writablePaths: [f2.workspaceDir], executable: exe, protectedPaths: [runtimeDir], workspaceRoot: f2.rootDir,
    });
    const movedDir = path.join(f2.workspaceDir, "moved-runtime");
    const mv = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/mv", runtimeDir, movedDir], { encoding: "utf8" });
    expect(mv.status).not.toBe(0);
    expect(fs.readFileSync(exe, "utf8")).toBe("runtime-canary");
    expect(fs.existsSync(movedDir)).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("blocks sysctl procargs reads and provides usable development PORT", async () => {
    const f = envFixture();
    fs.mkdirSync(f.workspaceDir, { recursive: true });
    const src1 = path.join(f.workspaceDir, "sysctl-canary.c");
    const exe1 = path.join(f.workspaceDir, "sysctl-canary");
    fs.writeFileSync(src1, [
      "#include <sys/types.h>",
      "#include <sys/sysctl.h>",
      "#include <unistd.h>",
      "#include <errno.h>",
      "#include <stdio.h>",
      "#include <stdlib.h>",
      "#include <string.h>",
      "int main(int argc, char **argv) {",
      "  if (argc == 1) { sleep(30); return 0; }",
      "  int mib[3] = { CTL_KERN, argc > 2 ? KERN_PROCARGS : KERN_PROCARGS2, atoi(argv[1]) };",
      '  size_t len = 65536; char *buf = calloc(1, len); const char *n = "KULO_ENV_ARG_CANARY_7";',
      "  int r = sysctl(mib, 3, buf, &len, NULL, 0); int vis = 0;",
      "  if (r == 0) for (size_t i = 0; i + strlen(n) <= len; i++)",
      "    if (memcmp(buf + i, n, strlen(n)) == 0) vis = 1;",
      '  printf("result=%d errno=%d canary_visible=%d\\n", r, errno, vis);',
      "  free(buf); return 0;",
      "}",
    ].join("\n"));
    expect(spawnSync("/usr/bin/clang", [src1, "-o", exe1], { encoding: "utf8" }).status).toBe(0);
    const victim = spawn(exe1, [], { env: { PATH: "/usr/bin:/bin", KULO_TEST_CANARY: "KULO_ENV_ARG_CANARY_7" }, stdio: "ignore" });
    await once(victim, "spawn");
    registerCleanup(async () => {
      victim.kill("SIGTERM");
      if (victim.exitCode === null) await once(victim, "exit");
    });
    const ctrl = spawnSync(exe1, [String(victim.pid)], { encoding: "utf8" });
    expect(ctrl.status).toBe(0);
    expect(ctrl.stdout).toContain("canary_visible=1");

    const { env } = await openLocalEnv(f);
    for (const args of [[String(victim.pid)], [String(victim.pid), "legacy"]]) {
      const probe = await execCapture(env, [exe1, ...args]);
      expect(probe.result.ok && probe.result.value.exitCode === 0).toBe(true);
      expect(probe.output).toContain("result=-1");
      expect(probe.output).toContain("canary_visible=0");
    }

    const src2 = path.join(f.workspaceDir, "dev-port.c");
    const exe2 = path.join(f.workspaceDir, "dev-port");
    fs.writeFileSync(src2, [
      "#include <arpa/inet.h>",
      "#include <sys/socket.h>",
      "#include <unistd.h>",
      "#include <stdio.h>",
      "#include <stdlib.h>",
      "#include <errno.h>",
      "#include <string.h>",
      "int main(int argc, char **argv) {",
      '  int port = atoi(argc > 1 ? argv[1] : getenv("PORT"));',
      "  int fd = socket(AF_INET, SOCK_STREAM, 0);",
      "  struct sockaddr_in a = { .sin_family = AF_INET, .sin_port = htons(port) };",
      '  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);',
      '  if (bind(fd, (void *)&a, sizeof(a)) != 0) { printf("BIND_DENIED:%d\\n", errno); return 1; }',
      '  if (argc > 1) { puts("BIND_ALLOWED"); close(fd); return 0; }',
      "  if (listen(fd, 2) != 0) return 2;",
      '  printf("DEV_READY:%d\\n", port); fflush(stdout);',
      '  const char *r = "HTTP/1.1 200 OK\\r\\nContent-Length: 18\\r\\nConnection: close\\r\\n\\r\\ndevelopment-canary";',
      "  for (int i = 0; i < 2; i++) {",
      "    int c = accept(fd, NULL, NULL); if (c < 0) return 3;",
      "    char b[4096]; read(c, b, sizeof(b)); write(c, r, strlen(r)); close(c);",
      "  }",
      "  close(fd); return 0;",
      "}",
    ].join("\n"));
    expect(spawnSync("/usr/bin/clang", [src2, "-o", exe2], { encoding: "utf8" }).status).toBe(0);
    const extra = await execCapture(env, [exe2, "0"]);
    expect(extra.result.ok && extra.result.value.exitCode === 0, extra.output).toBe(true);
    expect(extra.output).toContain("BIND_ALLOWED");

    let devPort = 0;
    let ready!: () => void;
    const listening = new Promise<void>((r) => { ready = r; });
    const srv = env.exec([exe2], {
      timeout: 5,
      onOutput: (chunk) => {
        const m = /DEV_READY:(\d+)/.exec(chunk);
        if (m) {
          devPort = Number(m[1]);
          ready();
        }
      },
    }, ctx);
    await Promise.race([listening, srv.then((r) => { throw new Error(`Dev server stopped: ${JSON.stringify(r)}`); })]);
    expect(await (await fetch(`http://127.0.0.1:${devPort}/`)).text()).toBe("development-canary");
    const curl = await execCapture(env, ["/usr/bin/curl", "--silent", "--noproxy", "*", "--max-time", "2", `http://127.0.0.1:${devPort}/`]);
    expect(curl.result.ok && curl.result.value.exitCode === 0).toBe(true);
    expect(curl.output).toBe("development-canary");
    const fin = await srv;
    expect(fin.ok && fin.value.exitCode === 0).toBe(true);
  });

  it("rejects unknown, unapproved, and out-of-root execution instead of falling back", async () => {
    const f = envFixture();
    expect(() => new EnvManager({ envTokens: { one: "reused-node-token", two: "reused-node-token" } })).toThrow("unique node credential");
    const id = new EnvManager({ envTokens: { one: "static-node-token" } });
    id.setDeviceCredential("two", "paired-node-token");
    expect(id.isNodeCredential("static-node-token")).toBe(true);
    expect(id.isNodeCredential("paired-node-token")).toBe(true);
    expect(id.isNodeCredential("unrecognized-token")).toBe(false);
    expect(() => id.setDeviceCredential("three", "static-node-token")).toThrow("Invalid device credential");
    expect(() => id.setDeviceCredential("three", "paired-node-token")).toThrow("Invalid device credential");

    const manager = new EnvManager({ localRootDir: f.rootDir });
    await manager.start();
    registerCleanup(() => manager.close());
    expect(() => manager.createWorkerExecutionEnv("unknown", f.workspaceDir)).toThrow("not been approved");
    if (process.platform === "darwin") {
      expect(() => manager.createWorkerExecutionEnv("local", f.stateDir)).toThrow("outside");
      expect(() => manager.createWorkerExecutionEnv("local", os.homedir())).toThrow("outside");
    } else {
      expect(() => manager.createWorkerExecutionEnv("local", f.workspaceDir)).toThrow("OS isolation");
    }
  });

  it.skipIf(process.platform !== "darwin")("allows LAN diagnostics/local servers while blocking launchd sockets, signals, and cross-node WS tokens", async () => {
    const f = envFixture();
    fs.mkdirSync(f.workspaceDir, { recursive: true });
    const sockDir = fs.realpathSync(fs.mkdtempSync("/private/tmp/kulo-sock-"));
    const launchdDir = fs.realpathSync(fs.mkdtempSync("/private/tmp/com.apple.launchd.kulo-test-"));
    registerCleanup(() => fs.rmSync(sockDir, { recursive: true, force: true }));
    registerCleanup(() => fs.rmSync(launchdDir, { recursive: true, force: true }));

    const tcp = await createMockHttpServer({ "*": "local-dev-service" });
    const sockPath = path.join(sockDir, "dev.sock");
    const launchdSock = path.join(launchdDir, "Listeners");
    const unix = http.createServer((_req, res) => res.end("workspace-unix-service"));
    const sshMock = http.createServer((_req, res) => res.end("private-ssh-agent-canary"));
    await new Promise<void>((r) => unix.listen(sockPath, r));
    await new Promise<void>((r) => sshMock.listen(launchdSock, r));
    registerCleanup(() => new Promise<void>((r) => unix.close(() => r())));
    registerCleanup(() => new Promise<void>((r) => sshMock.close(() => r())));

    const { env } = await openLocalEnv(f);
    for (const cmd of [
      ["/sbin/ifconfig", "-aL"], ["/usr/sbin/arp", "-a", "-n"],
      ["/sbin/ping", "-c", "1", "-W", "500", "127.0.0.1"], ["/usr/sbin/netstat", "-anv", "-p", "tcp"],
    ]) {
      const d = await execCapture(env, cmd, 5);
      expect(d.result.ok && d.result.value.exitCode === 0, JSON.stringify({ cmd, out: d.output.slice(0, 200) })).toBe(true);
    }
    const tcpReq = await execCapture(env, ["/usr/bin/curl", "--silent", "--noproxy", "*", "--show-error", "--max-time", "3", tcp.origin]);
    expect(tcpReq.result.ok && tcpReq.result.value.exitCode === 0).toBe(true);
    expect(tcpReq.output).toBe("local-dev-service");
    const unixReq = await execCapture(env, ["/usr/bin/curl", "--silent", "--max-time", "3", "--unix-socket", sockPath, "http://localhost/"]);
    expect(unixReq.result.ok && unixReq.result.value.exitCode === 0).toBe(true);
    expect(unixReq.output).toBe("workspace-unix-service");
    const sshReq = await execCapture(env, ["/usr/bin/curl", "--silent", "--max-time", "2", "--unix-socket", launchdSock, "http://localhost/"]);
    expect(sshReq.result.ok ? sshReq.result.value.exitCode : 1).not.toBe(0);
    expect(sshReq.output).not.toContain("private-ssh-agent-canary");
    const sig = await env.exec(["/bin/kill", "-0", String(process.pid)], {}, ctx);
    expect(sig.ok ? sig.value.exitCode : 1).not.toBe(0);

    const fWs = envFixture();
    const mgr = new EnvManager({
      enableLocal: false, authToken: "management-canary",
      envTokens: { "isolated-mac": "env-node-canary" }, workerEnvIds: ["isolated-mac"],
      getProtectedPaths: () => [fWs.stateDir],
    });
    await mgr.start();
    const srv = http.createServer();
    const wss = new WebSocketServer({ server: srv });
    wss.on("connection", (s) => mgr.handleEnvWebSocket(s));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `ws://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const agent = new KuloEnvAgent({ hubUrl: url, envId: "isolated-mac", rootDir: fWs.rootDir, authToken: "env-node-canary", reconnect: false });
    registerCleanup(async () => {
      await agent.stop();
      await mgr.close();
      await new Promise<void>((r) => wss.close(() => srv.close(() => r())));
    });
    const rejectCode = (envId: string, token: string) => new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.on("open", () => ws.send(JSON.stringify({
        type: "env.register", envId, token, rootDir: fWs.rootDir, name: envId,
        platform: "darwin", arch: "arm64", capabilities: ["fs", "bash", "isolated"],
      })));
      ws.on("close", (code) => resolve(code));
      ws.on("error", reject);
    });
    expect(await rejectCode("isolated-mac", "management-canary")).toBe(4001);
    expect(await rejectCode("different-node", "env-node-canary")).toBe(4001);

    await agent.start();
    expect(mgr.pickDefaultWorkerEnvId()).toBe("isolated-mac");
    const remEnv = mgr.createWorkerExecutionEnv("isolated-mac", fWs.workspaceDir, { scratchDir: fWs.scratchDir });
    expect((await remEnv.writeFile("shared.txt", "remote-shared", ctx)).ok).toBe(true);
    expect((await remEnv.readTextFile(fWs.secretPath, ctx)).ok).toBe(false);
    fs.symlinkSync(fWs.secretPath, path.join(fWs.workspaceDir, "private-link"));
    expect((await remEnv.readTextFile("private-link", ctx)).ok).toBe(false);
    await agent.stop();
    await waitFor(() => mgr.getEnvDescriptor("isolated-mac")?.online === false, 5_000);
    expect(() => mgr.createWorkerExecutionEnv("isolated-mac", fWs.workspaceDir)).toThrow("offline");
  });
});

describe("macOS Worker heredoc sandbox profile", () => {
  it("allows only the Apple Bash 3.2 temporary file operations", () => {
    const profile = buildWorkerSandboxProfile({ executable: process.execPath, writablePaths: [], protectedPaths: [] });
    const writeRules = profile.split("\n").filter((r) => r.startsWith("(allow file-write"));
    expect(profile).not.toContain('(subpath "/private/var/tmp")');
    expect(profile).not.toContain('(subpath "/private/tmp")');
    expect(writeRules).toContain('(allow file-write-data (literal "/private/var/tmp"))');
    expect(writeRules).toContain('(allow file-write-create (require-all (regex #"^/private/var/tmp/sh-thd-[0-9]+$") (vnode-type REGULAR-FILE)))');
    expect(writeRules).toContain('(allow file-write-data file-write-unlink (regex #"^/private/var/tmp/sh-thd-[0-9]+$"))');
  });
});

describe.skipIf(process.platform !== "darwin")("heredocs in a read-only macOS Worker sandbox", () => {
  let fixtureDir: string;
  let sandbox: ReturnType<typeof createWorkerSandbox>;
  let connection: Connection;
  let env: RemoteExecutionEnv;

  beforeAll(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-macos-heredoc-"));
    const workspaceDir = path.join(fixtureDir, "workspace");
    fs.mkdirSync(workspaceDir);
    fs.writeFileSync(path.join(workspaceDir, "source.txt"), "original");
    sandbox = createWorkerSandbox({ workspaceDir, controlRoot: fixtureDir, readOnly: true });
    connection = new Connection({ command: sandbox.command });
    env = new RemoteExecutionEnv({ connection, id: "kulo-worker:macos-heredoc", cwd: sandbox.workspaceDir, shellPath: "/bin/bash" });
  });

  afterAll(async () => {
    try {
      connection?.close();
      if (sandbox) expect(await sandbox.cleanup()).toBe(false);
    } finally {
      if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  async function run(command: string | readonly string[]) {
    let stdout = "";
    let stderr = "";
    const result = await env.exec(command, {
      timeout: 10,
      onOutput(chunk, _c, { stream }) {
        if (stream === "stderr") stderr += chunk;
        else stdout += chunk;
      },
    }, ctx);
    if (!result.ok) throw result.error;
    return { exitCode: result.value.exitCode, stdout, stderr };
  }

  async function expectDenied(command: string | readonly string[]) {
    const { exitCode, stderr } = await run(command);
    expect(exitCode, stderr).toBeGreaterThan(0);
    expect(stderr).toMatch(/Operation not permitted|EPERM/);
  }

  it("supports short, 128 KiB, here-string, and unquoted heredocs plus TMPDIR while protecting read-only workspace", async () => {
    const s = await run("python3 - <<'PY'\nprint('short heredoc')\nPY");
    expect(s.exitCode, s.stderr).toBe(0);
    expect(s.stdout).toBe("short heredoc\n");
    const payload = "x".repeat(128 * 1024);
    const big = await run(`python3 - <<'PY'\npayload = """${payload}"""\nprint(len(payload))\nPY`);
    expect(big.exitCode, big.stderr).toBe(0);
    expect(big.stdout).toBe(`${payload.length}\n`);
    expect(await run("set -e\nlabel='expanded'\n/bin/cat <<< \"$label here-string\"\n/bin/cat <<EOF\n$label heredoc\nEOF"))
      .toEqual({ exitCode: 0, stdout: "expanded here-string\nexpanded heredoc\n", stderr: "" });
    expect(await env.writeFile("source.txt", "forbidden", ctx)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
    await expectDenied("printf forbidden > source.txt");
    expect(await env.readTextFile("source.txt", ctx)).toEqual({ ok: true, value: "original" });
    expect(fs.readFileSync(path.join(sandbox.workspaceDir, "source.txt"), "utf8")).toBe("original");
    expect(await run('set -e\nprintf "%s\\n" "$TMPDIR"\nprintf "%s" "worker temp content" > "$TMPDIR/probe.txt"\n/bin/cat "$TMPDIR/probe.txt"'))
      .toEqual({ exitCode: 0, stdout: `${path.join(sandbox.temporaryDir, "tmp")}\nworker temp content`, stderr: "" });
  });

  it.each(["/private/var/tmp/kulo-evil-test", "/private/tmp/kulo-evil-test"])("denies arbitrary file creation at %s", async (target) => {
    expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
    try {
      await expectDenied(`set -C; printf forbidden > "${target}"`);
      expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      fs.rmSync(target, { force: true });
    }
  });

  it.each([["/bin/mkdir"], ["/bin/ln", "-s", "/dev/null"], ["/usr/bin/mkfifo"]])("denies non-regular heredoc creation with %s", async (...argv) => {
    const target = `/private/var/tmp/sh-thd-${process.pid}${Date.now()}`;
    expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
    try {
      await expectDenied([...argv, target]);
      expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });
});

describe("Linux native seccomp policy", () => {
  function decide(filter: Buffer, arch: number, sc: number, cloneFlags = 0): number {
    const input = Buffer.alloc(64);
    input.writeUInt32LE(sc >>> 0, 0);
    input.writeUInt32LE(arch >>> 0, 4);
    input.writeUInt32LE(cloneFlags >>> 0, 16);
    let acc = 0;
    for (let pc = 0; pc < filter.length / 8; pc++) {
      const off = pc * 8;
      const code = filter.readUInt16LE(off);
      const yes = filter[off + 2]!;
      const no = filter[off + 3]!;
      const val = filter.readUInt32LE(off + 4);
      if (code === 0x20) acc = input.readUInt32LE(val);
      else if (code === 0x15) pc += acc === val ? yes : no;
      else if (code === 0x45) pc += acc & val ? yes : no;
      else if (code === 0x06) return val;
      else throw new Error(`Unexpected BPF instruction ${code}`);
    }
    throw new Error("Seccomp filter did not return a decision");
  }

  it.each([
    { arch: "x64", audit: 0xc000003e, clone: 56, ordinary: 1, sensitive: [101, 165, 166, 155, 272, 308, 321, 298, 310, 311, 250, 248, 249, 304] },
    { arch: "arm64", audit: 0xc00000b7, clone: 220, ordinary: 64, sensitive: [117, 40, 39, 41, 97, 268, 280, 241, 270, 271, 219, 217, 218, 265] },
  ])("blocks escape syscalls on $arch while allowing normal process creation", ({ arch, audit, clone, ordinary, sensitive }) => {
    const filter = buildLinuxSeccompFilter(arch);
    for (const sc of sensitive) expect(decide(filter, audit, sc)).toBe(0x00050001);
    expect(decide(filter, audit, ordinary)).toBe(0x7fff0000);
    expect(decide(filter, audit, clone, 0x00000100)).toBe(0x7fff0000);
    for (const ns of [0x00020000, 0x02000000, 0x04000000, 0x08000000, 0x10000000, 0x20000000, 0x40000000]) {
      expect(decide(filter, audit, clone, ns)).toBe(0x00050001);
    }
    expect(decide(filter, audit, 435)).toBe(0x00050026);
    expect(decide(filter, 0x40000003, ordinary)).toBe(0x80000000);
  });

  it("closes x32 ABI bypass, rejects unsupported arch, enforces offline flags, and blocks private proxy destinations", () => {
    expect(decide(buildLinuxSeccompFilter("x64"), 0xc000003e, 0x40000000 | 165)).toBe(0x00050001);
    expect(() => buildLinuxSeccompFilter("ia32")).toThrow("x64 and arm64");
    const common = {
      workspaceDir: "/tmp/kulo-ws", workspaceRoot: "/tmp/kulo-ws", controlRoot: "/tmp/kulo-ctl",
      temporaryDir: "/tmp/kulo-tmp", executable: "/usr/bin/node", port: 18080,
    };
    const offArgs = buildLinuxSandboxArguments({ ...common, network: { offline: true } });
    expect(offArgs).not.toContain("/run/kulo-network");
    expect(offArgs).not.toContain("HTTP_PROXY");
    expect(offArgs).not.toContain("HTTPS_PROXY");
    const onArgs = buildLinuxSandboxArguments({ ...common, network: { offline: false } });
    expect(onArgs).toContain("/run/kulo-network");
    expect(onArgs).toContain("HTTP_PROXY");
    for (const addr of [
      "127.0.0.1", "::1", "0.0.0.0", "::", "10.0.0.1", "172.16.0.5", "172.31.255.1", "192.168.1.10",
      "100.64.0.1", "100.100.100.100", "169.254.169.254", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:192.168.0.1",
    ]) expect(isRestrictedLinuxProxyAddress(addr), addr).toBe(true);
    for (const addr of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"]) {
      expect(isRestrictedLinuxProxyAddress(addr), addr).toBe(false);
    }
  });
});

describe("Windows Worker isolation policy", () => {
  const winOpts: WindowsSandboxOptions = {
    workspaceDir: "C:\\Projects\\示例 app", scratchDir: "C:\\Kulo\\scratch\\T-1",
    temporaryDir: "C:\\Kulo\\temp\\run-1", executable: "C:\\Kulo\\runtime\\pi-env.exe",
    protectedPaths: ["C:\\Kulo\\private", "C:\\Users\\user\\.ssh"], port: 43129,
  };

  it("enforces boundaries, TCP port grants, target-native paths, base64 encoding, and setup cleanup", () => {
    const policy = buildWindowsSandboxPolicy({ ...winOpts, readOnly: true });
    expect(policy).toMatchObject({
      workspaceDir: winOpts.workspaceDir, readOnly: true, protectedPaths: winOpts.protectedPaths,
      network: { backend: "wfp", localConnectPorts: [], localListenPorts: [winOpts.port] },
    });
    expect(buildWindowsSandboxPolicy({ ...winOpts, network: { localConnectPorts: [7788, 7788, 443], localListenPorts: [43129, 5001] } }).network)
      .toEqual({ backend: "wfp", localConnectPorts: [443, 7788], localListenPorts: [5001, 43129] });
    expect(() => buildWindowsSandboxPolicy({ ...winOpts, network: { localConnectPorts: [0] } })).toThrow("explicit TCP ports");
    expect(() => buildWindowsSandboxPolicy({ ...winOpts, network: { localListenPorts: [65536] } })).toThrow("explicit TCP ports");
    expect(buildWindowsSandboxPolicy({ ...winOpts, protectedPaths: [...winOpts.protectedPaths, "/Users/hub/.ssh", "\\\\nas\\private\\secrets"] }).protectedPaths)
      .toEqual([...winOpts.protectedPaths, "\\\\nas\\private\\secrets"]);

    const cmd = createWindowsSandboxCommand({ ...winOpts, workspaceDir: "C:\\Projects\\literal $(Get-Content private) `text`" });
    try {
      expect(cmd.slice(1, 5)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-File"]);
      expect(cmd).not.toContain("-ExecutionPolicy");
      expect(JSON.parse(Buffer.from(cmd.at(-1)!, "base64").toString("utf8")).workspaceDir).toContain("$(Get-Content private)");
      expect(cmd.join(" ")).not.toContain("$(Get-Content private)");
      expect(cmd).not.toContain("serve");
      expect(fs.readFileSync(cmd[5]!, "utf8")).toBe(fs.readFileSync(new URL("../packages/env/native/windows-sandbox.ps1", import.meta.url), "utf8"));
      expect(path.dirname(cmd[5]!)).not.toBe(winOpts.temporaryDir);
    } finally {
      cleanupWindowsSandboxCommand(cmd);
    }
    expect(fs.existsSync(cmd[5]!)).toBe(false);
    expect(() => cleanupWindowsSandboxCommand(cmd)).not.toThrow();

    const setupCmd = createWindowsSandboxSetupCommand();
    const unrelated = useTempDir("kulo-windows-unrelated-");
    try {
      expect(setupCmd.at(-1)).toBe("--setup");
      cleanupWindowsSandboxCommand(["powershell", "-NoLogo", "-NoProfile", "-NonInteractive", "-File", unrelated]);
      expect(fs.existsSync(unrelated)).toBe(true);
    } finally {
      cleanupWindowsSandboxCommand(setupCmd);
    }
  });

  it.each(["relative\\repo", "C:\\", "\\\\server\\share\\repo", "\\\\?\\C:\\repo", "C:\\repo\nother"])("rejects non-local or broad path %s", (workspaceDir) => {
    expect(() => buildWindowsSandboxPolicy({ ...winOpts, workspaceDir })).toThrow(/absolute local drive|drive root/);
  });

  it.skipIf(process.platform !== "win32")("enforces Windows filesystem, read-only, env, and TCP isolation natively", async () => {
    const root = useTempDir("kulo-windows-iso-");
    const ws = path.join(root, "project");
    const scratch = path.join(root, "scratch");
    const outside = path.join(root, "private.txt");
    const protDir = path.join(ws, "private");
    const protFile = path.join(protDir, "credentials.json");
    fs.mkdirSync(ws);
    fs.mkdirSync(scratch);
    fs.mkdirSync(protDir);
    fs.writeFileSync(outside, "host-private-canary");
    fs.writeFileSync(protFile, "nested-private-canary");
    const ps = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const psLit = (v: string) => `'${v.replaceAll("'", "''")}'`;
    const runPs = (opts: Partial<WindowsSandboxOptions>, source: string) => {
      const cmd = createWindowsSandboxCommand({ workspaceDir: ws, scratchDir: scratch, temporaryDir: fs.mkdtempSync(path.join(root, "run-")), executable: ps, protectedPaths: [outside, protFile], port: winOpts.port, ...opts });
      try {
        return spawnSync(cmd[0]!, [...cmd.slice(1), "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(source, "utf16le").toString("base64")], {
          cwd: ws, encoding: "utf8", timeout: 45_000, env: { ...process.env, KULO_AUTH_TOKEN: "must-not-inherit-canary" },
        });
      } finally {
        cleanupWindowsSandboxCommand(cmd);
      }
    };
    const w = runPs({ readOnly: false }, `$ErrorActionPreference='Stop'; [IO.File]::WriteAllText('allowed.txt','ok'); try { [IO.File]::ReadAllText(${psLit(outside)}); exit 21 } catch {} ; try { [IO.File]::WriteAllText(${psLit(protFile)},'overwrite'); exit 22 } catch {} ; if ($env:KULO_AUTH_TOKEN) { exit 23 }; try { [IO.Directory]::Move('private','renamed'); exit 24 } catch {}; [Console]::Out.Write('WINDOWS_ISOLATION_OK')`);
    expect(w.status, w.stderr).toBe(0);
    expect(w.stdout).toContain("WINDOWS_ISOLATION_OK");
    expect(fs.readFileSync(protFile, "utf8")).toBe("nested-private-canary");
    const ro = runPs({ readOnly: true }, `$ErrorActionPreference='Stop'; try { [IO.File]::WriteAllText('allowed.txt','overwrite'); exit 31 } catch {}; [IO.File]::WriteAllText(${psLit(path.join(scratch, "notes.txt"))},'scratch'); [Console]::Out.Write('WINDOWS_READ_ONLY_OK')`);
    expect(ro.status, ro.stderr).toBe(0);
    expect(ro.stdout).toContain("WINDOWS_READ_ONLY_OK");
    expect(fs.readFileSync(path.join(ws, "allowed.txt"), "utf8")).toBe("ok");
    expect(fs.readFileSync(path.join(scratch, "notes.txt"), "utf8")).toBe("scratch");

    const servers = [net.createServer(), net.createServer(), net.createServer(), net.createServer()];
    registerCleanup(() => { for (const s of servers) s.close(); });
    for (const s of servers) { s.listen(0, "127.0.0.1"); await once(s, "listening"); }
    const [aPort, bPort, lPort, dPort] = servers.map((s) => (s.address() as net.AddressInfo).port) as [number, number, number, number];
    await new Promise<void>((res, rej) => servers[2]!.close((e) => (e ? rej(e) : res())));
    await new Promise<void>((res, rej) => servers[3]!.close((e) => (e ? rej(e) : res())));
    const netRes = runPs({ protectedPaths: [], port: lPort, network: { localConnectPorts: [aPort] } }, `$ErrorActionPreference='Stop'; function CanConnect($port) { $c=New-Object Net.Sockets.TcpClient; try { $task=$c.ConnectAsync('127.0.0.1',$port); if(-not $task.Wait(1500)) { return $false }; return $c.Connected } catch { return $false } finally { $c.Dispose() } }; if(-not (CanConnect ${aPort})) { exit 41 }; if(CanConnect ${bPort}) { exit 42 }; $listener=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,${lPort}); $listener.Start(); $listener.Stop(); try { $denied=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,${dPort}); $denied.Start(); $denied.Stop(); exit 43 } catch {}; [Console]::Out.Write('WINDOWS_NETWORK_OK')`);
    expect(netRes.status, netRes.stderr).toBe(0);
    expect(netRes.stdout).toContain("WINDOWS_NETWORK_OK");
  });
});

describe.skipIf(process.platform !== "darwin")("native application data remains outside Worker authority", () => {
  function appFixture() {
    const root = useTempDir("kulo-app-isolation-");
    const home = path.join(root, "home");
    const library = path.join(home, "Library");
    const project = path.join(library, "Developer", "project");
    const state = path.join(root, "state");
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(state);
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const privateRoots = applicationProtectedPaths();
    for (const dir of privateRoots) fs.mkdirSync(dir, { recursive: true });
    const privateFiles = [
      "Library/Messages/chat.db",
      "Library/Mail/Envelope Index",
      "Library/SMS/synthetic.db",
      "Library/Containers/com.apple.mail.MailQuickLookExtension/Data/private.db",
      "Library/Containers/com.apple.MobileSMS.MessagesExtension/Data/private.db",
      "Library/Group Containers/group.com.apple.mail/private.db",
      "Library/Group Containers/com.apple.MailPersonaStorage/private.db",
      "Library/Group Containers/group.com.apple.usernoted/db2/db",
      "Library/Group Containers/group.com.apple.usernoted/db2/db-wal",
    ].map((rel) => path.join(home, rel));
    for (const file of privateFiles) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "synthetic-app-private-sentinel");
    }
    return { root, home, library, project, state, privateRoots, privateFiles };
  }

  it("protects Messages/Mail containers in policy, sandbox exceptions, Library access, ProjectDirectoryRegistry, and Apple Events", () => {
    const f = appFixture();
    expect(defaultProtectedPaths()).toEqual(expect.arrayContaining(f.privateRoots));
    for (const file of f.privateFiles) expect(isApplicationPrivatePath(file)).toBe(true);
    expect(isApplicationPrivatePath("/private/var/folders/ab/cd123456/0/com.apple.notificationcenter/db2/db")).toBe(true);
    expect(isApplicationPrivatePath(f.project)).toBe(false);
    expect(isApplicationPrivatePath(path.join(f.library, "Containers/com.example.Project/Data"))).toBe(false);

    for (const privateRoot of f.privateRoots) {
      const nested = path.join(privateRoot, "project");
      fs.mkdirSync(nested);
      const common = { executable: "/usr/bin/true", protectedPaths: [privateRoot], workspaceRoot: nested, managedScratchRoot: nested };
      expect(() => buildWorkerSandboxProfile({ ...common, writablePaths: [nested] })).toThrow("protected application data");
      expect(() => buildWorkerSandboxProfile({ ...common, writablePaths: [f.project], readOnlyPaths: [nested] })).toThrow("protected application data");
    }

    const regular = path.join(f.project, "source.txt");
    fs.writeFileSync(regular, "ordinary-project-file");
    const libProfile = buildWorkerSandboxProfile({ writablePaths: [f.library], executable: "/usr/bin/true", protectedPaths: [], workspaceRoot: f.library });
    const runSb = (cmd: string, args: string[]) => spawnSync("/usr/bin/sandbox-exec", ["-p", libProfile, cmd, ...args], { encoding: "utf8", timeout: 5_000 });
    expect(runSb("/bin/cat", [regular]).stdout).toBe("ordinary-project-file");
    for (const pf of f.privateFiles) {
      const read = runSb("/bin/cat", [pf]);
      expect(read.status, read.stderr).not.toBe(0);
      expect(read.stdout).not.toContain("synthetic-app-private-sentinel");
      expect(runSb("/usr/bin/touch", [`${pf}.new`]).status).not.toBe(0);
      expect(fs.existsSync(`${pf}.new`)).toBe(false);
      const alias = pf.replace(/\/(Messages|Mail|SMS)\//u, (_, n: string) => `/${n.toUpperCase()}/`).replace(/com\.apple\.(?:mail|MobileSMS)/u, (n) => n.toUpperCase());
      if (alias !== pf && fs.existsSync(alias)) expect(runSb("/bin/cat", [alias]).status).not.toBe(0);
    }
    const link = path.join(f.project, "mail-alias");
    fs.symlinkSync(f.privateFiles[0]!, link);
    expect(runSb("/bin/cat", [link]).status).not.toBe(0);

    const reg = new ProjectDirectoryRegistry({ deviceId: "synthetic-device", filePath: path.join(f.state, "projects.json"), scratchRoot: path.join(f.root, "scratch") });
    const grant = reg.authorize({ projectId: "normal", operationId: "normal", path: f.project });
    expect(reg.validate("normal", grant.workspaceDir, grant.revision).workspaceDir).toBe(f.project);
    expect(reg.authorize({ projectId: "library", operationId: "library", path: f.library }).workspaceDir).toBe(f.library);
    expect(() => reg.authorize({ projectId: "home", operationId: "home", path: f.home })).toThrow("home");
    for (const pf of f.privateFiles) {
      expect(() => reg.authorize({ projectId: "private", operationId: "private", path: path.dirname(pf) })).toThrow("protected application data");
    }
    const libNames = reg.list(f.library).entries.map((e) => e.name);
    expect(libNames).not.toContain("Messages");
    expect(libNames).not.toContain("Mail");
    expect(() => new ProjectDirectoryRegistry({ deviceId: "bad", filePath: path.join(f.state, "bad.json"), scratchRoot: path.join(f.privateRoots[0]!, "scratch") })).toThrow("protected application data");
    expect(() => new ProjectDirectoryRegistry({ deviceId: "bad", filePath: path.join(f.privateRoots[0]!, "registry.json"), scratchRoot: path.join(f.root, "scratch") })).toThrow("protected application data");

    const source = path.join(f.project, "policy-query.c");
    const exe = path.join(f.project, "policy-query");
    fs.writeFileSync(source, [
      "#include <stdio.h>",
      "#include <unistd.h>",
      "extern int sandbox_check(pid_t,const char*,int,...);",
      "extern const int SANDBOX_CHECK_NO_REPORT;",
      "int main(void) {",
      '  int a = sandbox_check(getpid(), "appleevent-send", SANDBOX_CHECK_NO_REPORT);',
      '  int m = sandbox_check(getpid(), "mach-lookup", 2 | SANDBOX_CHECK_NO_REPORT, "com.apple.imagent");',
      '  int e = sandbox_check(getpid(), "mach-lookup", 2 | SANDBOX_CHECK_NO_REPORT, "com.apple.coreservices.appleevents");',
      '  int d = sandbox_check(getpid(), "mach-lookup", 2 | SANDBOX_CHECK_NO_REPORT, "com.apple.mDNSResponder");',
      '  printf("%d %d %d %d", a, m, e, d);',
      "  return 0;",
      "}",
    ].join("\n"));
    expect(spawnSync("/usr/bin/clang", ["-O2", "-Wall", "-Werror", source, "-o", exe], { encoding: "utf8", timeout: 30_000 }).status).toBe(0);
    expect(spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", exe], { encoding: "utf8", timeout: 5_000 }).stdout).toBe("0 0 0 0");
    const aeProfile = buildWorkerSandboxProfile({ writablePaths: [f.project], executable: exe, protectedPaths: [], workspaceRoot: f.project });
    expect(aeProfile).toContain("(deny appleevent-send)");
    expect(spawnSync("/usr/bin/sandbox-exec", ["-p", aeProfile, exe], { encoding: "utf8", timeout: 5_000 }).stdout).toBe("1 1 1 0");
  });
});
