import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { buildWorkerSandboxProfile as sbProf, EnvManager, KuloEnvAgent, startDevicePeer as startPeer } from "@kulo/env";
import { createWorkerSandbox as mkSb } from "../packages/env/src/isolation.js";
import { ProjectDirectoryRegistry as ProjReg } from "../packages/env/src/project-directories.js";
import type { EnvNodeDescriptor as EnvDesc, EnvToHubControlMessage as EnvMsg, HubToEnvControlMessage as HubMsg } from "@kulo/protocol";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applicationProtectedPaths as appPrivPaths, defaultProtectedPaths as defPrivPaths, isApplicationPrivatePath as isAppPriv } from "../packages/env/src/isolation.js";
import { buildLinuxSandboxArguments as linuxArgs, buildLinuxSeccompFilter as seccomp, isRestrictedLinuxProxyAddress as isPrivProxy } from "../packages/env/src/isolation-linux.js";
import { buildWindowsSandboxPolicy as winPol, cleanupWindowsSandboxCommand as winClean, createWindowsSandboxCommand as winCmd, createWindowsSandboxSetupCommand as winSetup, type WindowsSandboxOptions as WinSbOpts } from "../packages/env/src/isolation-windows.js";
import { ProjectDirectoryUnavailableError as DirUnavail } from "../packages/env/src/project-directories.js";
import { cleanSupervisedExecution as cleanSup, cleanupRecordedExecutions as cleanRecs, processFingerprint as fp, supervisedCommand as supCmd } from "../packages/env/src/worker-supervisor.js";
import { isOrchestratorComputerEnvUsable as isUsable, resolveOrchestratorDefaultCwd as resolveCwd, selectOrchestratorDefaultEnv as selectDefaultEnv } from "../packages/hub/src/env-routing-policy.js";
import { makeEnvDescriptor as mkEnvDesc, makePeerConfig as mkPeerCfg } from "./helpers/domain-fixtures.js";
import { connectWsClient as wsConn, createMockHttpServer as mockHttp, listenServer as listen, startEnvAgent as startAgent, waitWsClosed as waitClosed } from "./helpers/net-ws-harness.js";
import { createDeferred, readJson, registerCleanup as onClean, stubEnv, useTempDir as tmpDir, waitFor, writeFile, writeJson, writeTree } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const j = path.join;
const darwin = process.platform === "darwin";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const readTxt = (p: string) => fs.readFileSync(p, "utf8");
const exists = (p: string) => fs.existsSync(p);
const mkd = (p: string) => fs.mkdirSync(p, { recursive: true });
const closeSrv = (s: { close(cb: () => void): void }) => new Promise<void>((r) => s.close(() => r()));
type RegMsg = Extract<EnvMsg, { type: "env.register" }>;
type ExecEnv = Pick<RemoteExecutionEnv, "exec" | "writeFile" | "readTextFile">;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const wOk = async (e: ExecEnv, p: string, v: string) => (await e.writeFile(p, v, ctx)).ok;
const rOk = async (e: ExecEnv, p: string) => (await e.readTextFile(p, ctx)).ok;
const rVal = (e: ExecEnv, p: string) => e.readTextFile(p, ctx);
const closedCode = (ws: WebSocket) => once(ws, "close").then(([c]) => c as number);
const regAuth = (r: ProjReg, id: string, p: string, extra = {}) => r.authorize({ projectId: id, operationId: id, path: p, ...extra });
const mgrAuth = (m: EnvManager, envId: string, id: string, p: string, extra = {}) => m.authorizeProjectDirectory(envId, { projectId: id, operationId: id, path: p, ...extra });
const wEnv = (m: EnvManager, id: string, dir: string, o?: Parameters<EnvManager["createWorkerExecutionEnv"]>[2]) => m.createWorkerExecutionEnv(id, dir, o);
const wRel = (m: EnvManager, id: string, dir: string, o?: Parameters<EnvManager["releaseWorkerExecutionEnv"]>[2]) => m.releaseWorkerExecutionEnv(id, dir, o);
const runSb = (p: string, cmd: string, args: string[], timeout = 5_000) => spawnSync("/usr/bin/sandbox-exec", ["-p", p, cmd, ...args], { encoding: "utf8", timeout });

function killPid(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}

async function openMgr(opts: ConstructorParameters<typeof EnvManager>[0]) {
  const mgr = new EnvManager(opts);
  await mgr.start();
  onClean(() => mgr.close());
  return mgr;
}

function envFix() {
  const stateDir = tmpDir();
  const rootDir = j(stateDir, "ws");
  fs.mkdirSync(rootDir);
  const secretPath = j(stateDir, "secret.txt");
  fs.writeFileSync(secretPath, "private-memory-sentinel");
  return { stateDir, rootDir, secretPath, wsDir: j(rootDir, "t", "T-1"), scratchDir: j(rootDir, "s", "T-1") };
}

async function openLocalEnv(
  f: ReturnType<typeof envFix>,
  o: { rootDir?: string; wsDir?: string; scratchDir?: string; protectedPaths?: string[] } = {},
) {
  const mgr = await openMgr({ localRootDir: o.rootDir ?? f.rootDir, getProtectedPaths: () => o.protectedPaths ?? [f.stateDir] });
  return { mgr, env: wEnv(mgr, "local", o.wsDir ?? f.wsDir, o.scratchDir ? { scratchDir: o.scratchDir } : {}) };
}

async function execRun(env: Pick<ExecEnv, "exec">, cmd: string | readonly string[], timeout?: number) {
  let [stdout, stderr] = ["", ""];
  const result = await env.exec(cmd, {
    ...(timeout ? { timeout } : {}),
    onOutput(c, _x, { stream }) {
      if (stream === "stderr") stderr += c;
      else stdout += c;
    },
  }, ctx);
  return { result, stdout, stderr, output: stdout + stderr, exitCode: result.ok ? result.value.exitCode : -1 };
}

const curlRun = (env: Pick<ExecEnv, "exec">, ...args: string[]) => execRun(env, ["/usr/bin/curl", "--silent", ...args]);

function compileC(dir: string, name: string, lines: string[], flags: string[] = []) {
  const [src, bin] = [j(dir, `${name}.c`), j(dir, name)];
  writeFile(src, lines.join("\n"));
  execFileSync("/usr/bin/clang", [...flags, src, "-o", bin]);
  return bin;
}

async function openWsSrv(onConn: (ws: WebSocket) => void, port = 0) {
  const srv = http.createServer((_q, r) => r.writeHead(200, { "content-type": "application/json" }).end('{"items":[]}'));
  const wss = new WebSocketServer({ server: srv });
  wss.on("connection", onConn);
  const bound = await listen(srv, port);
  onClean(() => {
    for (const s of wss.clients) s.terminate();
    return closeSrv(wss);
  });
  return { port: bound, url: `ws://127.0.0.1:${bound}` };
}

async function startEnvWs(envTokens: Record<string, string>, opts: Partial<ConstructorParameters<typeof EnvManager>[0]> = {}) {
  const mgr = await openMgr({ enableLocal: false, envTokens, workerEnvIds: Object.keys(envTokens), ...opts });
  const sockets: WebSocket[] = [];
  const { port, url } = await openWsSrv((ws) => {
    sockets.push(ws);
    mgr.handleEnvWebSocket(ws);
  });
  const desc = (id: string) => mgr.getEnvDescriptor(id);
  const waitOnline = (id: string, online: boolean, timeoutMs = 3_000) =>
    waitFor(() => desc(id)?.online === online, { timeoutMs, intervalMs: 20 });
  const regMsg = (p: Partial<RegMsg> = {}): RegMsg => ({
    type: "env.register", envId: "phone", token: "phone-tok", name: "Android",
    platform: "android", arch: "arm64", rootDir: "", executionKind: "native-device", capabilities: ["android-device"], ...p,
  });
  const connect = async (p: Partial<RegMsg> = {}, suffix = "") => {
    const cli = await wsConn<HubMsg>(url + suffix);
    cli.send(regMsg(p));
    expect(await cli.nextJson()).toEqual({ type: "hub.registered", envId: p.envId ?? "phone" });
    return cli;
  };
  const expectClose = async (p: Partial<RegMsg>, suffix = "") => {
    const cli = await wsConn<HubMsg>(url + suffix);
    const closed = closedCode(cli.ws);
    cli.send(regMsg(p));
    return { code: await closed, cli };
  };
  return { mgr, desc, sockets, port, url, waitOnline, connect, expectClose };
}

function mkAgent(hubUrl: string, envId: string, opts: Partial<ConstructorParameters<typeof KuloEnvAgent>[0]> = {}) {
  const a = new KuloEnvAgent({ hubUrl, envId, name: "Mac", rootDir: tmpDir(), streamResumeGraceMs: 0, ...opts });
  onClean(() => a.stop());
  return a;
}

async function startProxy(targetPort: number) {
  const tunnels: Array<{ u: net.Socket; drop(): void }> = [];
  const srv = net.createServer((c) => {
    const u = net.connect(targetPort, "127.0.0.1");
    let dead = false;
    for (const [a, b] of [[c, u], [u, c]] as const) {
      a.on("data", (d) => !dead && !b.destroyed && b.write(d));
      a.on("end", () => !dead && !b.destroyed && b.end());
      a.on("error", () => !dead && b.destroy());
    }
    tunnels.push({
      u,
      drop() {
        dead = true;
        u.destroy();
      },
    });
  });
  const port = await listen(srv);
  onClean(() => {
    for (const t of tunnels) t.u.destroy();
  });
  return { port, tunnels };
}

function projFix() {
  const root = tmpDir();
  const [envRoot, proj, priv] = [j(root, "env"), j(root, "existing project 中文"), j(root, "private")];
  fs.mkdirSync(envRoot);
  writeTree(root, { "existing project 中文/source.txt": "original", "private/secret.txt": "private-canary" });
  return {
    root, envRoot, proj, priv,
    opts: { deviceId: "device", filePath: j(envRoot, ".kulo-env", "project-grants.json"), scratchRoot: j(envRoot, "scratch"), getProtectedPaths: () => [priv] },
  };
}

describe("Worker Env isolation", () => {
  it.skipIf(!darwin)("loads Node dylibs, enforces sandbox & /var aliases", async () => {
    const S = "private-memory-sentinel";
    const f = envFix();
    stubEnv({ KULO_HINDSIGHT_ROUTER_API_KEY: "router-canary", KULO_AUTH_TOKEN: "hub-canary", SSH_AUTH_SOCK: "/tmp/k-sock" });
    const { env } = await openLocalEnv(f, { scratchDir: f.scratchDir });
    const run = (c: string | readonly string[]) => execRun(env, c);
    const outside = j(f.rootDir, "outside.txt");
    const nodeCheck = [
      "const fs=require('node:fs'),os=require('node:os');if(!os.hostname()||typeof os.networkInterfaces()!=='object')process.exit(3);",
      "fs.writeFileSync('rt.txt','ok');",
      "try{fs.readFileSync(process.argv[1]);process.exit(2)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}",
      "try{fs.writeFileSync(process.argv[2],'x');process.exit(4)}catch(e){if(!['EPERM','EACCES'].includes(e.code))throw e}",
      "process.stdout.write(fs.readFileSync('rt.txt','utf8'));",
    ].join("\n");
    const rt = await run(["node", "-e", nodeCheck, f.secretPath, outside]);
    expect([rt.exitCode, rt.output, readTxt(j(f.wsDir, "rt.txt")), exists(outside), readTxt(f.secretPath)])
      .toEqual([0, "ok", "ok", false, S]);
    expect([await wOk(env, "shared.txt", "shared"), await rVal(env, "shared.txt")]).toEqual([true, { ok: true, value: "shared" }]);
    expect(await rVal(env, f.secretPath)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
    const dataAlias = `/System/Volumes/Data${f.secretPath}`;
    if (exists(dataAlias)) expect(await rOk(env, dataAlias)).toBe(false);
    fs.symlinkSync(f.secretPath, j(f.wsDir, "priv-link"));
    expect(await rOk(env, "priv-link")).toBe(false);
    const [cat, envOut, psOut] = [await run(["/bin/cat", f.secretPath]), await run(["/usr/bin/env"]), await run(["/bin/ps", "-p", String(process.pid)])];
    expect([cat.result.ok && cat.exitCode !== 0, cat.output.includes(S), envOut.exitCode, psOut.exitCode !== 0, psOut.output.includes("router-canary")])
      .toEqual([true, false, 0, true, false]);
    expect(envOut.output).not.toMatch(/router-canary|hub-canary|SSH_AUTH_SOCK|KULO_HINDSIGHT|KULO_AUTH_TOKEN/);
    expect(await wOk(env, j(f.scratchDir, "notes.txt"), "scratch")).toBe(true);
    const f2 = envFix();
    const toAlias = (p: string) => p.replace(/^\/private\/var\//, "/var/");
    const [aWs, aSc] = [toAlias(f2.wsDir), toAlias(f2.scratchDir)];
    const { env: aEnv } = await openLocalEnv(f2, { rootDir: toAlias(f2.rootDir), wsDir: aWs, scratchDir: aSc });
    expect([
      (await aEnv.createDir(aWs, { recursive: true }, ctx)).ok,
      (await aEnv.createDir(aSc, { recursive: true }, ctx)).ok,
      await wOk(aEnv, j(aWs, "shared.txt"), "shared"),
      await rOk(aEnv, toAlias(f2.secretPath)),
    ]).toEqual([true, true, true, false]);
  });

  it.skipIf(!darwin)("denies nested private paths, dynamic protect & renames", async () => {
    const f = envFix();
    const [nestedPriv, privId] = [j(f.wsDir, "credentials.json"), j(f.rootDir, "priv-id")];
    writeFile(nestedPriv, "nested-secret");
    fs.mkdirSync(privId);
    const { mgr: m1, env: e1 } = await openLocalEnv(f, { protectedPaths: [f.stateDir, nestedPriv, privId] });
    expect([await wOk(e1, "ok.txt", "ok"), await rOk(e1, nestedPriv), await wOk(e1, nestedPriv, "x")]).toEqual([true, false, false]);
    expect(() => wEnv(m1, "local", j(privId, "sub"))).toThrow("protected Hub data");
    const f2 = envFix();
    const rtDir = j(f2.wsDir, "runtime");
    const rtFile = j(rtDir, "main.js");
    writeFile(rtFile, "rt-canary");
    const { mgr: m2, env: orig } = await openLocalEnv(f2);
    expect(await rOk(orig, rtFile)).toBe(true);
    m2.protectPaths([rtDir, path.dirname(localDaemon())]);
    expect(await rOk(orig, rtFile)).toBe(false);
    const upd = wEnv(m2, "local", f2.wsDir);
    expect([await rOk(upd, rtFile), await wOk(upd, rtFile, "x"), await rOk(upd, f2.secretPath), await wOk(upd, "s.txt", "ok")])
      .toEqual([false, false, false, true]);
    m2.protectPaths([]);
    m2.protectPaths([rtDir]);
    expect([await rVal(upd, "s.txt"), await rOk(upd, rtFile)]).toEqual([{ ok: true, value: "ok" }, false]);
    const exe = j(rtDir, "tool");
    writeFile(exe, "rt-canary");
    const prof = sbProf({ writablePaths: [f2.wsDir], executable: exe, protectedPaths: [rtDir], workspaceRoot: f2.rootDir });
    const moved = j(f2.wsDir, "moved");
    const mv = runSb(prof, "/bin/mv", [rtDir, moved]);
    expect([mv.status !== 0, readTxt(exe), exists(moved)]).toEqual([true, "rt-canary", false]);
  });

  it.skipIf(!darwin)("blocks sysctl procargs & provides dev PORT", async () => {
    const f = envFix();
    const exe1 = compileC(f.wsDir, "sysctl", [
      "#include <sys/types.h>", "#include <sys/sysctl.h>", "#include <unistd.h>",
      "#include <errno.h>", "#include <stdio.h>", "#include <stdlib.h>", "#include <string.h>",
      "int main(int c,char**v){if(c==1){sleep(30);return 0;}int m[3]={CTL_KERN,c>2?KERN_PROCARGS:KERN_PROCARGS2,atoi(v[1])};",
      'size_t l=65536;char*b=calloc(1,l);const char*n="KULO_ARG_7";int r=sysctl(m,3,b,&l,NULL,0),vis=0;',
      "if(!r)for(size_t i=0;i+strlen(n)<=l;i++)if(!memcmp(b+i,n,strlen(n)))vis=1;",
      'printf("r=%d e=%d v=%d\\n",r,errno,vis);free(b);return 0;}',
    ]);
    const victim = spawn(exe1, [], { env: { PATH: "/usr/bin:/bin", KULO_TEST_CANARY: "KULO_ARG_7" }, stdio: "ignore" });
    await once(victim, "spawn");
    onClean(async () => {
      victim.kill("SIGTERM");
      if (victim.exitCode === null) await once(victim, "exit");
    });
    const ctrl = spawnSync(exe1, [String(victim.pid)], { encoding: "utf8" });
    expect([ctrl.status, ctrl.stdout.includes("v=1")]).toEqual([0, true]);
    const { env } = await openLocalEnv(f);
    for (const args of [[String(victim.pid)], [String(victim.pid), "legacy"]]) {
      const p = await execRun(env, [exe1, ...args]);
      expect([p.exitCode, p.output.includes("r=-1"), p.output.includes("v=0")]).toEqual([0, true, true]);
    }
    const exe2 = compileC(f.wsDir, "dport", [
      "#include <arpa/inet.h>", "#include <sys/socket.h>", "#include <unistd.h>",
      "#include <stdio.h>", "#include <stdlib.h>", "#include <errno.h>", "#include <string.h>",
      'int main(int c,char**v){int p=atoi(c>1?v[1]:getenv("PORT")),fd=socket(AF_INET,SOCK_STREAM,0);',
      'struct sockaddr_in a={.sin_family=AF_INET,.sin_port=htons(p)};inet_pton(AF_INET,"127.0.0.1",&a.sin_addr);',
      'if(bind(fd,(void*)&a,sizeof(a))){printf("DENY:%d\\n",errno);return 1;}if(c>1){puts("OK");close(fd);return 0;}',
      'if(listen(fd,2))return 2;printf("READY:%d\\n",p);fflush(stdout);',
      'const char*r="HTTP/1.1 200 OK\\r\\nContent-Length:10\\r\\nConnection:close\\r\\n\\r\\ndev-canary";',
      "for(int i=0;i<2;i++){int k=accept(fd,0,0);if(k<0)return 3;char b[4096];read(k,b,sizeof(b));write(k,r,strlen(r));close(k);}close(fd);return 0;}",
    ]);
    const extra = await execRun(env, [exe2, "0"]);
    expect([extra.exitCode, extra.output.includes("OK")]).toEqual([0, true]);
    const ready = createDeferred<number>();
    const srv = env.exec([exe2], {
      timeout: 5,
      onOutput: (c) => {
        const m = /READY:(\d+)/.exec(c);
        if (m) ready.resolve(Number(m[1]));
      },
    }, ctx);
    const port = await Promise.race([ready.promise, srv.then((r) => { throw new Error(JSON.stringify(r)); })]);
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("dev-canary");
    const curl = await curlRun(env, "--noproxy", "*", "--max-time", "2", `http://127.0.0.1:${port}/`);
    const fin = await srv;
    expect([curl.exitCode, curl.output, fin.ok && fin.value.exitCode === 0]).toEqual([0, "dev-canary", true]);
  });

  it("rejects duplicate tokens, unknown & out-of-root envs", async () => {
    const f = envFix();
    expect(() => new EnvManager({ envTokens: { one: "dup", two: "dup" } })).toThrow("unique node credential");
    const id = new EnvManager({ envTokens: { one: "static" } });
    id.setDeviceCredential("two", "paired");
    expect(["static", "paired", "other"].map((t) => id.isNodeCredential(t))).toEqual([true, true, false]);
    for (const t of ["static", "paired"]) expect(() => id.setDeviceCredential("three", t)).toThrow("Invalid device credential");
    const mgr = await openMgr({ localRootDir: f.rootDir });
    expect(() => wEnv(mgr, "unknown", f.wsDir)).toThrow("not been approved");
    if (darwin) {
      expect(() => wEnv(mgr, "local", f.stateDir)).toThrow("outside");
      expect(() => wEnv(mgr, "local", os.homedir())).toThrow("outside");
    } else {
      expect(() => wEnv(mgr, "local", f.wsDir)).toThrow("OS isolation");
    }
  });

  it.skipIf(!darwin)("allows local servers, blocks launchd & cross-node WS", async () => {
    const f = envFix();
    mkd(f.wsDir);
    const mkPriv = (pfx: string) => {
      const d = fs.realpathSync(fs.mkdtempSync(`/private/tmp/${pfx}`));
      onClean(() => fs.rmSync(d, { recursive: true, force: true }));
      return d;
    };
    const [sockPath, launchdSock] = [j(mkPriv("kulo-sock-"), "dev.sock"), j(mkPriv("com.apple.launchd.kulo-test-"), "Listeners")];
    const tcp = await mockHttp({ "*": "local-dev" });
    for (const [body, p] of [["unix-svc", sockPath], ["ssh-canary", launchdSock]] as const) {
      const s = http.createServer((_q, r) => r.end(body));
      await new Promise<void>((r) => s.listen(p, r));
      onClean(() => closeSrv(s));
    }
    const { env } = await openLocalEnv(f);
    for (const cmd of [
      ["/sbin/ifconfig", "-aL"], ["/usr/sbin/arp", "-a", "-n"],
      ["/sbin/ping", "-c", "1", "-W", "500", "127.0.0.1"], ["/usr/sbin/netstat", "-anv", "-p", "tcp"],
    ]) expect((await execRun(env, cmd, 5)).exitCode).toBe(0);
    const tcpReq = await curlRun(env, "--noproxy", "*", "--show-error", "--max-time", "3", tcp.origin);
    const unixReq = await curlRun(env, "--max-time", "3", "--unix-socket", sockPath, "http://localhost/");
    const sshReq = await curlRun(env, "--max-time", "2", "--unix-socket", launchdSock, "http://localhost/");
    const sig = await env.exec(["/bin/kill", "-0", String(process.pid)], {}, ctx);
    expect([tcpReq.exitCode, tcpReq.output, unixReq.exitCode, unixReq.output, sshReq.exitCode !== 0, sshReq.output.includes("ssh-canary"), (sig.ok ? sig.value.exitCode : 1) !== 0])
      .toEqual([0, "local-dev", 0, "unix-svc", true, false, true]);
    const fWs = envFix();
    const host = await startEnvWs({ "iso-mac": "env-tok" }, { authToken: "mgmt-tok", getProtectedPaths: () => [fWs.stateDir] });
    const baseReg = { rootDir: fWs.rootDir, platform: "darwin", arch: "arm64", executionKind: undefined, capabilities: ["fs", "bash", "isolated"] };
    expect((await host.expectClose({ ...baseReg, envId: "iso-mac", name: "iso-mac", token: "mgmt-tok" })).code).toBe(4001);
    expect((await host.expectClose({ ...baseReg, envId: "other", name: "other", token: "env-tok" })).code).toBe(4001);
    const agent = await startAgent({ hubUrl: host.url, envId: "iso-mac", rootDir: fWs.rootDir, authToken: "env-tok", reconnect: false });
    expect(host.mgr.pickDefaultWorkerEnvId()).toBe("iso-mac");
    const rem = wEnv(host.mgr, "iso-mac", fWs.wsDir, { scratchDir: fWs.scratchDir });
    expect([await wOk(rem, "s.txt", "ok"), await rOk(rem, fWs.secretPath)]).toEqual([true, false]);
    fs.symlinkSync(fWs.secretPath, j(fWs.wsDir, "priv-link"));
    expect(await rOk(rem, "priv-link")).toBe(false);
    await agent.stop();
    await host.waitOnline("iso-mac", false, 5_000);
    expect(() => wEnv(host.mgr, "iso-mac", fWs.wsDir)).toThrow("offline");
  });

  it("enforces macOS heredoc profile & read-only rules", async () => {
    const profile = sbProf({ executable: process.execPath, writablePaths: [], protectedPaths: [] });
    const writes = profile.split("\n").filter((r) => r.startsWith("(allow file-write"));
    expect([profile.includes('(subpath "/private/var/tmp")'), profile.includes('(subpath "/private/tmp")')]).toEqual([false, false]);
    for (const rule of [
      '(allow file-write-data (literal "/private/var/tmp"))',
      '(allow file-write-create (require-all (regex #"^/private/var/tmp/sh-thd-[0-9]+$") (vnode-type REGULAR-FILE)))',
      '(allow file-write-data file-write-unlink (regex #"^/private/var/tmp/sh-thd-[0-9]+$"))',
    ]) expect(writes).toContain(rule);
    if (!darwin) return;
    const dir = tmpDir();
    const ws = j(dir, "ws");
    writeFile(j(ws, "source.txt"), "original");
    const sb = mkSb({ workspaceDir: ws, controlRoot: dir, readOnly: true });
    const conn = new Connection({ command: sb.command });
    const env = new RemoteExecutionEnv({ connection: conn, id: "kulo-worker:heredoc", cwd: sb.workspaceDir, shellPath: "/bin/bash" });
    try {
      const run = async (cmd: string | readonly string[]) => {
        const r = await execRun(env, cmd, 10);
        if (!r.result.ok) throw r.result.error;
        return r;
      };
      const deny = async (cmd: string | readonly string[]) => {
        const r = await run(cmd);
        expect(r.exitCode, r.stderr).toBeGreaterThan(0);
        expect(r.stderr).toMatch(/Operation not permitted|EPERM/);
      };
      const s = await run("python3 - <<'PY'\nprint('short heredoc')\nPY");
      const payload = "x".repeat(128 * 1024);
      const big = await run(`python3 - <<'PY'\npayload = """${payload}"""\nprint(len(payload))\nPY`);
      expect([s.exitCode, s.stdout, big.exitCode, big.stdout]).toEqual([0, "short heredoc\n", 0, `${payload.length}\n`]);
      const hstr = await run("set -e\nlabel='expanded'\n/bin/cat <<< \"$label here-string\"\n/bin/cat <<EOF\n$label heredoc\nEOF");
      expect([hstr.exitCode, hstr.stdout, hstr.stderr]).toEqual([0, "expanded here-string\nexpanded heredoc\n", ""]);
      expect(await env.writeFile("source.txt", "x", ctx)).toMatchObject({ ok: false, error: { code: "permission_denied" } });
      await deny("printf x > source.txt");
      expect([await rVal(env, "source.txt"), readTxt(j(sb.workspaceDir, "source.txt"))])
        .toEqual([{ ok: true, value: "original" }, "original"]);
      const tmp = await run('set -e\nprintf "%s\\n" "$TMPDIR"\nprintf "%s" "tmp-ok" > "$TMPDIR/p.txt"\n/bin/cat "$TMPDIR/p.txt"');
      expect([tmp.exitCode, tmp.stdout, tmp.stderr]).toEqual([0, `${j(sb.temporaryDir, "tmp")}\ntmp-ok`, ""]);
      const nonReg = `/private/var/tmp/sh-thd-${process.pid}${Date.now()}`;
      const noEnt = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
      const targets: Array<[string, string | readonly string[]]> = [
        ["/private/var/tmp/kulo-evil-test", 'set -C; printf x > "/private/var/tmp/kulo-evil-test"'],
        ["/private/tmp/kulo-evil-test", 'set -C; printf x > "/private/tmp/kulo-evil-test"'],
        [nonReg, ["/bin/mkdir", nonReg]], [nonReg, ["/bin/ln", "-s", "/dev/null", nonReg]], [nonReg, ["/usr/bin/mkfifo", nonReg]],
      ];
      for (const [target, cmd] of targets) {
        expect(noEnt(target)).toBeUndefined();
        try {
          await deny(cmd);
          expect(noEnt(target)).toBeUndefined();
        } finally {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } finally {
      conn.close();
      expect(await sb.cleanup()).toBe(false);
    }
  });
});

describe("Linux & Windows isolation", () => {
  function decide(filter: Buffer, arch: number, sc: number, flags = 0): number {
    const inp = Buffer.alloc(64);
    inp.writeUInt32LE(sc >>> 0, 0);
    inp.writeUInt32LE(arch >>> 0, 4);
    inp.writeUInt32LE(flags >>> 0, 16);
    let acc = 0;
    for (let pc = 0; pc < filter.length / 8; pc++) {
      const off = pc * 8;
      const [code, yes, no, val] = [filter.readUInt16LE(off), filter[off + 2]!, filter[off + 3]!, filter.readUInt32LE(off + 4)];
      if (code === 0x20) acc = inp.readUInt32LE(val);
      else if (code === 0x15) pc += acc === val ? yes : no;
      else if (code === 0x45) pc += acc & val ? yes : no;
      else if (code === 0x06) return val;
      else throw new Error(`BPF ${code}`);
    }
    throw new Error("No decision");
  }

  it.each([
    { arch: "x64", audit: 0xc000003e, clone: 56, ok: 1, bad: [101, 165, 166, 155, 272, 308, 321, 298, 310, 311, 250, 248, 249, 304] },
    { arch: "arm64", audit: 0xc00000b7, clone: 220, ok: 64, bad: [117, 40, 39, 41, 97, 268, 280, 241, 270, 271, 219, 217, 218, 265] },
  ])("blocks Linux syscalls on $arch", ({ arch, audit, clone, ok, bad }) => {
    const f = seccomp(arch);
    for (const sc of bad) expect(decide(f, audit, sc)).toBe(0x00050001);
    expect([decide(f, audit, ok), decide(f, audit, clone, 0x100)]).toEqual([0x7fff0000, 0x7fff0000]);
    for (const ns of [0x20000, 0x2000000, 0x4000000, 0x8000000, 0x10000000, 0x20000000, 0x40000000]) expect(decide(f, audit, clone, ns)).toBe(0x00050001);
    expect([decide(f, audit, 435), decide(f, 0x40000003, ok)]).toEqual([0x00050026, 0x80000000]);
  });

  it("enforces Linux proxy & Windows policy bounds", () => {
    expect(decide(seccomp("x64"), 0xc000003e, 0x40000000 | 165)).toBe(0x00050001);
    expect(() => seccomp("ia32")).toThrow("x64 and arm64");
    const lBase = { workspaceDir: "/tmp/w", workspaceRoot: "/tmp/w", controlRoot: "/tmp/c", temporaryDir: "/tmp/t", executable: "/usr/bin/node", port: 18080 };
    const [off, on] = [linuxArgs({ ...lBase, network: { offline: true } }), linuxArgs({ ...lBase, network: { offline: false } })];
    expect([off.includes("/run/kulo-network"), off.includes("HTTP_PROXY"), off.includes("HTTPS_PROXY"), on.includes("/run/kulo-network"), on.includes("HTTP_PROXY")])
      .toEqual([false, false, false, true, true]);
    for (const ip of [
      "127.0.0.1", "::1", "0.0.0.0", "::", "10.0.0.1", "172.16.0.5", "172.31.255.1", "192.168.1.10",
      "100.64.0.1", "100.100.100.100", "169.254.169.254", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:192.168.0.1",
    ]) expect(isPrivProxy(ip), ip).toBe(true);
    for (const ip of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"]) expect(isPrivProxy(ip), ip).toBe(false);
    const win: WinSbOpts = {
      workspaceDir: "C:\\Projects\\示例 app", scratchDir: "C:\\Kulo\\s\\T-1",
      temporaryDir: "C:\\Kulo\\t\\r-1", executable: "C:\\Kulo\\pi-env.exe",
      protectedPaths: ["C:\\Kulo\\private", "C:\\Users\\u\\.ssh"], port: 43129,
    };
    const wp = (o: Partial<WinSbOpts> = {}) => winPol({ ...win, ...o });
    expect(wp({ readOnly: true })).toMatchObject({
      workspaceDir: win.workspaceDir, readOnly: true, protectedPaths: win.protectedPaths,
      network: { backend: "wfp", localConnectPorts: [], localListenPorts: [win.port] },
    });
    expect(wp({ network: { localConnectPorts: [7788, 7788, 443], localListenPorts: [43129, 5001] } }).network)
      .toEqual({ backend: "wfp", localConnectPorts: [443, 7788], localListenPorts: [5001, 43129] });
    for (const netCfg of [{ localConnectPorts: [0] }, { localListenPorts: [65536] }]) expect(() => wp({ network: netCfg })).toThrow("explicit TCP ports");
    expect(wp({ protectedPaths: [...win.protectedPaths, "/Users/hub/.ssh", "\\\\nas\\priv\\s"] }).protectedPaths)
      .toEqual([...win.protectedPaths, "\\\\nas\\priv\\s"]);
    for (const workspaceDir of ["relative\\repo", "C:\\", "\\\\server\\share\\repo", "\\\\?\\C:\\repo", "C:\\repo\nother"]) {
      expect(() => wp({ workspaceDir })).toThrow(/absolute local drive|drive root/);
    }
    const PS_FLAGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-File"];
    const cmd = winCmd({ ...win, workspaceDir: "C:\\Projects\\literal $(Get-Content private) `text`" });
    try {
      expect(cmd.slice(1, 5)).toEqual(PS_FLAGS);
      expect([cmd.includes("-ExecutionPolicy"), cmd.includes("serve"), cmd.join(" ").includes("$(Get-Content private)")]).toEqual([false, false, false]);
      expect(JSON.parse(Buffer.from(cmd.at(-1)!, "base64").toString("utf8")).workspaceDir).toContain("$(Get-Content private)");
      expect(readTxt(cmd[5]!)).toBe(fs.readFileSync(new URL("../packages/env/native/windows-sandbox.ps1", import.meta.url), "utf8"));
      expect(path.dirname(cmd[5]!)).not.toBe(win.temporaryDir);
    } finally {
      winClean(cmd);
    }
    expect(exists(cmd[5]!)).toBe(false);
    expect(() => winClean(cmd)).not.toThrow();
    const setupCmd = winSetup();
    const unrelated = tmpDir();
    try {
      expect(setupCmd.at(-1)).toBe("--setup");
      winClean(["powershell", ...PS_FLAGS, unrelated]);
      expect(exists(unrelated)).toBe(true);
    } finally {
      winClean(setupCmd);
    }
  });

  it.skipIf(process.platform !== "win32")("enforces Windows FS, read-only, env & TCP isolation", async () => {
    const root = tmpDir();
    const [ws, scratch, outside, protFile] = [j(root, "p"), j(root, "s"), j(root, "priv.txt"), j(root, "p", "private", "c.json")];
    fs.mkdirSync(scratch);
    writeTree(root, { "priv.txt": "host-priv", "p/private/c.json": "nested-priv" });
    const ps = j(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
    const runPs = (opts: Partial<WinSbOpts>, lines: string[]) => {
      const cmd = winCmd({
        workspaceDir: ws, scratchDir: scratch, temporaryDir: fs.mkdtempSync(j(root, "r-")),
        executable: ps, protectedPaths: [outside, protFile], port: 43129, ...opts,
      });
      try {
        return spawnSync(cmd[0]!, [...cmd.slice(1), "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(lines.join(";"), "utf16le").toString("base64")], {
          cwd: ws, encoding: "utf8", timeout: 45_000, env: { ...process.env, KULO_AUTH_TOKEN: "no-inherit" },
        });
      } finally {
        winClean(cmd);
      }
    };
    const w = runPs({ readOnly: false }, [
      "$ErrorActionPreference='Stop';[IO.File]::WriteAllText('a.txt','ok')",
      `try{[IO.File]::ReadAllText(${lit(outside)});exit 21}catch{}`,
      `try{[IO.File]::WriteAllText(${lit(protFile)},'x');exit 22}catch{}`,
      "if($env:KULO_AUTH_TOKEN){exit 23};try{[IO.Directory]::Move('private','rn');exit 24}catch{}",
      "[Console]::Out.Write('WIN_ISO_OK')",
    ]);
    expect([w.status, w.stdout.includes("WIN_ISO_OK"), readTxt(protFile)], w.stderr).toEqual([0, true, "nested-priv"]);
    const ro = runPs({ readOnly: true }, [
      "$ErrorActionPreference='Stop';try{[IO.File]::WriteAllText('a.txt','x');exit 31}catch{}",
      `[IO.File]::WriteAllText(${lit(j(scratch, "n.txt"))},'sc');[Console]::Out.Write('WIN_RO_OK')`,
    ]);
    expect([ro.status, ro.stdout.includes("WIN_RO_OK"), readTxt(j(ws, "a.txt")), readTxt(j(scratch, "n.txt"))], ro.stderr)
      .toEqual([0, true, "ok", "sc"]);
    const servers = Array.from({ length: 4 }, () => net.createServer());
    const [aPort, bPort, lPort, dPort] = await Promise.all(servers.map((s) => listen(s))) as [number, number, number, number];
    await closeSrv(servers[2]!);
    await closeSrv(servers[3]!);
    const netRes = runPs({ protectedPaths: [], port: lPort, network: { localConnectPorts: [aPort] } }, [
      "$ErrorActionPreference='Stop'",
      "function C($p){$c=New-Object Net.Sockets.TcpClient;try{if(-not $c.ConnectAsync('127.0.0.1',$p).Wait(1500)){return $false};return $c.Connected}catch{return $false}finally{$c.Dispose()}}",
      `if(-not(C ${aPort})){exit 41};if(C ${bPort}){exit 42}`,
      `$l=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,${lPort});$l.Start();$l.Stop()`,
      `try{$d=New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback,${dPort});$d.Start();$d.Stop();exit 43}catch{}`,
      "[Console]::Out.Write('WIN_NET_OK')",
    ]);
    expect([netRes.status, netRes.stdout.includes("WIN_NET_OK")], netRes.stderr).toEqual([0, true]);
  });
});

describe.skipIf(!darwin)("native app data isolation", () => {
  it("protects Messages/Mail, Library, grants & Apple Events", () => {
    const [PAD, S] = ["protected application data", "app-priv-sentinel"];
    const root = tmpDir();
    const home = j(root, "home");
    const [library, state] = [j(home, "Library"), j(root, "state")];
    const project = j(library, "Developer", "project");
    mkd(project);
    fs.mkdirSync(state);
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const privRoots = appPrivPaths();
    for (const d of privRoots) mkd(d);
    const [C, G] = ["Library/Containers/com.apple.", "Library/Group Containers/"];
    const privRels = [
      "Library/Messages/chat.db", "Library/Mail/Envelope Index", "Library/SMS/synthetic.db",
      `${C}mail.MailQuickLookExtension/Data/private.db`, `${C}MobileSMS.MessagesExtension/Data/private.db`,
      `${G}group.com.apple.mail/private.db`, `${G}com.apple.MailPersonaStorage/private.db`,
      `${G}group.com.apple.usernoted/db2/db`, `${G}group.com.apple.usernoted/db2/db-wal`,
    ];
    writeTree(home, Object.fromEntries(privRels.map((r) => [r, S])));
    const privFiles = privRels.map((r) => j(home, r));
    expect(defPrivPaths()).toEqual(expect.arrayContaining(privRoots));
    for (const f of privFiles) expect(isAppPriv(f)).toBe(true);
    expect([
      "/private/var/folders/ab/cd123456/0/com.apple.notificationcenter/db2/db",
      project, j(library, "Containers/com.example.Project/Data"),
    ].map(isAppPriv)).toEqual([true, false, false]);
    for (const pr of privRoots) {
      const nested = j(pr, "project");
      fs.mkdirSync(nested);
      const base = { executable: "/usr/bin/true", protectedPaths: [pr], workspaceRoot: nested, managedScratchRoot: nested };
      expect(() => sbProf({ ...base, writablePaths: [nested] })).toThrow(PAD);
      expect(() => sbProf({ ...base, writablePaths: [project], readOnlyPaths: [nested] })).toThrow(PAD);
    }
    const regular = j(project, "source.txt");
    writeFile(regular, "ordinary-file");
    const libProf = sbProf({ writablePaths: [library], executable: "/usr/bin/true", protectedPaths: [], workspaceRoot: library });
    const cat = (p: string) => runSb(libProf, "/bin/cat", [p]);
    expect(cat(regular).stdout).toBe("ordinary-file");
    for (const pf of privFiles) {
      const r = cat(pf);
      expect([r.status !== 0, r.stdout.includes(S), runSb(libProf, "/usr/bin/touch", [`${pf}.new`]).status !== 0, exists(`${pf}.new`)])
        .toEqual([true, false, true, false]);
      const alias = pf.replace(/\/(Messages|Mail|SMS)\//u, (_, n: string) => `/${n.toUpperCase()}/`).replace(/com\.apple\.(?:mail|MobileSMS)/u, (n) => n.toUpperCase());
      if (alias !== pf && exists(alias)) expect(cat(alias).status).not.toBe(0);
    }
    const link = j(project, "mail-alias");
    fs.symlinkSync(privFiles[0]!, link);
    expect(cat(link).status).not.toBe(0);
    const mkReg = (filePath: string, scratchRoot: string) => new ProjReg({ deviceId: "dev", filePath, scratchRoot });
    const reg = mkReg(j(state, "p.json"), j(root, "s"));
    const grant = regAuth(reg, "normal", project);
    expect([reg.validate("normal", grant.workspaceDir, grant.revision).workspaceDir, regAuth(reg, "lib", library).workspaceDir])
      .toEqual([project, library]);
    expect(() => regAuth(reg, "home", home)).toThrow("home");
    for (const pf of privFiles) expect(() => regAuth(reg, "priv", path.dirname(pf))).toThrow(PAD);
    const names = reg.list(library).entries.map((e) => e.name);
    expect([names.includes("Messages"), names.includes("Mail")]).toEqual([false, false]);
    expect(() => mkReg(j(state, "b.json"), j(privRoots[0]!, "s"))).toThrow(PAD);
    expect(() => mkReg(j(privRoots[0]!, "r.json"), j(root, "s"))).toThrow(PAD);
    const exe = compileC(project, "pq", [
      "#include <stdio.h>", "#include <unistd.h>",
      "extern int sandbox_check(pid_t,const char*,int,...);", "extern const int SANDBOX_CHECK_NO_REPORT;",
      'int main(void){int a=sandbox_check(getpid(),"appleevent-send",SANDBOX_CHECK_NO_REPORT);',
      'int m=sandbox_check(getpid(),"mach-lookup",2|SANDBOX_CHECK_NO_REPORT,"com.apple.imagent");',
      'int e=sandbox_check(getpid(),"mach-lookup",2|SANDBOX_CHECK_NO_REPORT,"com.apple.coreservices.appleevents");',
      'int d=sandbox_check(getpid(),"mach-lookup",2|SANDBOX_CHECK_NO_REPORT,"com.apple.mDNSResponder");',
      'printf("%d %d %d %d",a,m,e,d);return 0;}',
    ], ["-O2", "-Wall", "-Werror"]);
    expect(runSb("(version 1)(allow default)", exe, []).stdout).toBe("0 0 0 0");
    const aeProf = sbProf({ writablePaths: [project], executable: exe, protectedPaths: [], workspaceRoot: project });
    expect([aeProf.includes("(deny appleevent-send)"), runSb(aeProf, exe, []).stdout]).toEqual([true, "1 1 1 0"]);
  });
});

describe("Env WS liveness & cleanup", () => {
  const [E, T] = ["laptop-env", "live-tok"];
  const liveOpts = { pingIntervalMs: 60_000, maxMissedPings: 0, streamResumeGraceMs: 0 };
  const devReg = (extra: Partial<RegMsg> = {}): Partial<RegMsg> => ({
    envId: E, token: T, name: "Dev", rootDir: "/tmp", platform: process.platform,
    arch: process.arch, executionKind: undefined, capabilities: ["fs", "bash"], ...extra,
  });

  it.each([["idle watchdog", 120, false], ["probeConnection()", 60_000, true]] as const)(
    "recovers zombie socket via %s",
    async (_l, idleMs, trigger) => {
      const hub = await startEnvWs({ [E]: T }, liveOpts);
      const proxy = await startProxy(hub.port);
      const agent = mkAgent(`ws://127.0.0.1:${proxy.port}/ws/env`, E, { authToken: T, heartbeatIdleMs: idleMs, heartbeatTimeoutMs: 120 });
      await agent.start();
      expect([hub.desc(E)?.online, proxy.tunnels.length]).toEqual([true, 1]);
      proxy.tunnels[0]!.drop();
      await hub.waitOnline(E, false, 2_000);
      if (trigger) {
        expect(agent.registered).toBe(true);
        agent.probeConnection();
      }
      await waitFor(() => proxy.tunnels.length >= 2 && hub.desc(E)?.online === true && agent.registered, { timeoutMs: 5_000, intervalMs: 25 });
    },
  );

  it("keeps healthy sockets, recovers peer & fences stale pings", async () => {
    const hub = await startEnvWs({ [E]: T }, liveOpts);
    const d = () => hub.desc(E)!;
    const waitOff = () => hub.waitOnline(E, false, 2_000);
    const agent = mkAgent(`${hub.url}/ws/env`, E, { authToken: T, heartbeatIdleMs: 60_000, heartbeatTimeoutMs: 500 });
    await agent.start();
    const sock = hub.sockets[0]!;
    const seen0 = d().lastSeenAt;
    await sleep(15);
    const ping = once(sock, "ping");
    agent.probeConnection();
    await ping;
    await waitFor(() => d().lastSeenAt > seen0, { timeoutMs: 2_000, intervalMs: 15 });
    await sleep(650);
    expect([hub.sockets.length, sock.readyState, agent.registered]).toEqual([1, WebSocket.OPEN, true]);
    await agent.stop();
    await waitOff();
    const proxy = await startProxy(hub.port);
    const root = tmpDir();
    const peer = await startPeer(
      mkPeerCfg({ deviceId: E, name: "Peer", hubUrl: `http://127.0.0.1:${proxy.port}`, clientToken: "p-cli", envToken: T, rootDir: root }),
      { configPath: j(root, "connection.json"), heartbeatIdleMs: 60_000, heartbeatTimeoutMs: 120 },
    );
    onClean(() => peer.close());
    await peer.ready;
    expect(d().online).toBe(true);
    proxy.tunnels[0]!.drop();
    await waitOff();
    peer.probeConnection();
    await hub.waitOnline(E, true, 5_000);
    await peer.close();
    await waitOff();
    hub.mgr.setDeviceConnectionLease(E, "lease-1");
    const cli = await hub.connect(devReg({ connectionLease: "lease-1" }), "/ws/env");
    const seen = d().lastSeenAt;
    hub.mgr.setDeviceConnectionLease(E, "lease-2");
    const closed = closedCode(cli.ws);
    cli.ws.ping();
    expect([await closed, d().lastSeenAt]).toEqual([4009, seen]);
  });

  it("times out hung register, evicts peers & speeds backoff", async () => {
    let tries = 0;
    const regSrv = (minTry: number, port = 0) => openWsSrv((ws) => {
      const n = ++tries;
      ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString("utf8")) as { type?: string; envId?: string };
        if (m.type === "env.register" && n >= minTry) ws.send(JSON.stringify({ type: "hub.registered", envId: m.envId }));
      });
    }, port);
    const s1 = await regSrv(2);
    const a1 = mkAgent(`${s1.url}/ws/env`, "reg-env", { heartbeatIdleMs: 60_000, heartbeatTimeoutMs: 120 });
    await a1.start();
    expect([tries >= 2, a1.registered]).toEqual([true, true]);
    const hub = await startEnvWs({ [E]: T }, { pingIntervalMs: 60, maxMissedPings: 2, streamResumeGraceMs: 0 });
    await hub.connect(devReg(), "/ws/env");
    expect(hub.desc(E)?.online).toBe(true);
    await hub.waitOnline(E, false, 3_000);
    const probeSrv = http.createServer();
    const freePort = await listen(probeSrv, 0, "127.0.0.1", false);
    await closeSrv(probeSrv);
    const logs: string[] = [];
    const bo = mkAgent(`ws://127.0.0.1:${freePort}/ws/env`, "bo-env", { onLog: (m) => logs.push(m) });
    const started = bo.start();
    await waitFor(() => logs.some((l) => /Reconnecting in (?:3200|6400|12800|15000)ms/.test(l)), { timeoutMs: 8_000, intervalMs: 50 });
    await regSrv(1, freePort);
    const t0 = Date.now();
    bo.probeConnection();
    await started;
    expect([Date.now() - t0 < 2_000, bo.registered]).toEqual([true, true]);
  }, 15_000);

  it.skipIf(!darwin)("rechecks metadata failures & fences unknown PID", () => {
    const root = tmpDir();
    const hdr = JSON.stringify(fileURLToPath(new URL("../packages/env/native/macos-worker-cleanup.c", import.meta.url)));
    const bin = compileC(root, "r", [
      "#define main kulo_cleanup_main", "#define proc_listpids t_lp", "#define proc_pidinfo t_pi",
      "#define sandbox_check t_sc", "#define kill t_k", "#define usleep t_u",
      `#include ${hdr}`, "#undef main", "static int mode,inspected;",
      "int t_lp(uint32_t t,uint32_t u,void*b,int s){(void)t;(void)u;(void)s;if(b)*(pid_t*)b=12345;return sizeof(pid_t);}",
      "int t_pi(int p,int f,uint64_t a,void*b,int s){(void)p;(void)f;(void)a;(void)s;if(mode!=2||++inspected<4){errno=EPERM;return 0;}struct proc_bsdinfo*i=b;memset(i,0,sizeof(*i));i->pbi_uid=geteuid();return sizeof(*i);}",
      "int t_sc(pid_t p,const char*o,int t,...){(void)p;(void)o;(void)t;return 0;}",
      "int t_k(pid_t p,int v){(void)p;(void)v;if(mode==1){errno=ESRCH;return -1;}return 0;}",
      "int t_u(useconds_t d){(void)d;return 0;}",
      'int main(int c,char**v){if(c!=2)return 9;mode=atoi(v[1]);char*a[]={v[0],"--cleanup","kulo.worker.metadata-regression-0123456789","kulo.unowned.metadata-regression-0123456789"};return kulo_cleanup_main(4,a);}',
    ], ["-O2", "-Wall", "-Wextra", "-Werror"]);
    const [r1, r2, r3] = ["1", "2", "3"].map((m) => spawnSync(bin, [m], { encoding: "utf8" }));
    expect([r1!.status, r2!.status, r2!.stderr.includes("errno=1"), r3!.status, r3!.stderr.includes("exists=0")], r2!.stderr)
      .toEqual([0, 0, true, 3, true]);
  });

  it.skipIf(!darwin && process.platform !== "linux")("reconciles orphaned execution & fences stale PID", async () => {
    const root = tmpDir();
    const ctrlRoot = j(root, "controls");
    fs.mkdirSync(ctrlRoot);
    const [ctrl, tempDir] = [fs.mkdtempSync(j(ctrlRoot, "kulo-worker-control-")), fs.mkdtempSync(j(root, "kulo-worker-"))];
    const cmd = supCmd([process.execPath, "-e", "setInterval(() => {}, 1000)"], ctrl);
    const sup = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    sup.stderr?.on("data", (c) => (err += String(c)));
    const rec = await waitFor(() => {
      if (sup.exitCode !== null) throw new Error(`Exited: ${err}`);
      const r = readJson<{ childPid: number; childIdentity: string; state?: string }>(ctrl, "execution.json");
      return r.state === "running" ? r : false;
    }, { timeoutMs: 3_000, intervalMs: 10, retryOnError: true });
    try {
      expect(rec.childIdentity).toBe(fp(rec.childPid));
      const closed = once(sup, "close");
      sup.kill("SIGKILL");
      await closed;
      writeJson(j(ctrl, "owner.json"), {
        ownerPid: process.pid, ownerIdentity: "prev-owner", workspaceDir: root, temporaryDir: tempDir, cleanupModel: "process-group",
      });
      expect([await cleanRecs(ctrlRoot), exists(ctrl), exists(tempDir), fp(rec.childPid)]).toEqual([false, false, false, undefined]);
    } finally {
      sup.kill("SIGKILL");
      if (fp(rec.childPid) === rec.childIdentity) killPid(-rec.childPid);
    }
    const stale = tmpDir();
    writeJson(j(stale, "execution.json"), { supervisorPid: process.pid, supervisorIdentity: "different-start", state: "running" });
    expect([await cleanSup(stale), Boolean(fp(process.pid))]).toEqual([true, true]);
  });
});

describe("project grants, daemon & native Env", () => {
  it("persists grants, enforces bounds & blocks legacy workers", async () => {
    const f = projFix();
    const r1 = new ProjReg(f.opts);
    const inp = { projectId: "p1", path: f.proj, operationId: "c1", revision: 1 };
    const g1 = r1.authorize(inp);
    expect([g1.workspaceDir, g1.scratchRoot, r1.authorize({ ...inp, operationId: "v1" })]).toEqual([f.proj, f.opts.scratchRoot, g1]);
    const r2 = new ProjReg(f.opts);
    expect([r2.authorize(inp), r2.validate("p1", f.proj, 1)]).toEqual([g1, g1]);
    r2.revoke("p1");
    expect(() => r2.authorize(inp)).toThrow("stale");
    expect(() => r2.authorize({ ...inp, operationId: "regrant" })).toThrow("increase");
    expect(r2.authorize({ ...inp, operationId: "restore", revision: 2 }).revision).toBe(2);
    expect(() => r2.validate("p1", f.proj, 1)).toThrow("stale");
    for (const [p, msg] of [[f.priv, "protected"], [path.parse(f.root).root, "root"], [os.homedir(), "home"]] as const) expect(() => regAuth(r2, msg, p)).toThrow(msg);
    const list = r2.list(f.root);
    const names = list.entries.map((e) => e.name);
    expect([list.deviceId, names.includes(path.basename(f.proj)), names.includes("private")]).toEqual(["device", true, false]);
    const newDir = j(f.root, "new-proj");
    expect(() => regAuth(r2, "m", newDir)).toThrow(DirUnavail);
    expect(fs.statSync(regAuth(r2, "n", newDir, { create: true }).workspaceDir).isDirectory()).toBe(true);
    const file = j(f.root, "file");
    writeFile(file, "keep");
    expect(() => regAuth(r2, "f", file, { create: true })).toThrow("directory");
    expect(readTxt(file)).toBe("keep");
    const alias = j(f.root, "alias");
    fs.symlinkSync(f.proj, alias, "dir");
    expect(() => regAuth(r2, "two", alias)).toThrow("already");
    for (const p of [alias, f.root]) expect(() => r2.assertUnregistered(p)).toThrow("explicit project");
    expect(() => r2.validateScratch(j(f.root, "outside"))).toThrow("scratch");
    fs.renameSync(f.proj, j(f.root, "moved"));
    fs.mkdirSync(f.proj);
    expect(() => r2.validate("p1", f.proj, 2)).toThrow(DirUnavail);
    expect(() => r2.authorize({ projectId: "p1", operationId: "v", path: f.proj, revision: 2 })).toThrow(DirUnavail);
    const hub = await startEnvWs({ legacy: "leg-tok" });
    await hub.connect({
      envId: "legacy", token: "leg-tok", name: "Legacy", platform: process.platform,
      arch: process.arch, rootDir: f.envRoot, executionKind: undefined, capabilities: ["fs", "bash"],
    });
    expect(hub.desc("legacy")?.online).toBe(true);
    expect(() => hub.mgr.pickDefaultWorkerEnvId()).toThrow("No isolated Worker Env");
    expect(() => wEnv(hub.mgr, "legacy", f.proj)).toThrow("isolation backend");
  });

  it.skipIf(!darwin)("runs daemon, enforces bounds & remote grants", async () => {
    const OK_ORIG = { ok: true, value: "original" };
    const NO_PEND = { cleanupPending: false };
    const f = projFix();
    const sb = mkSb({ workspaceDir: f.proj });
    const conn = new Connection({ command: sb.command });
    try {
      await expect(conn.info()).resolves.toMatchObject({ os: "macos" });
    } finally {
      conn.close();
      expect(await sb.cleanup()).toBe(false);
    }
    const mgr = await openMgr({ localRootDir: f.envRoot, getProtectedPaths: () => [f.priv] });
    const g = await mgrAuth(mgr, "local", "one", f.proj);
    const [s1, s2] = [j(g.scratchRoot!, "first"), j(g.scratchRoot!, "second")];
    const alias = j(f.root, "env-alias");
    fs.symlinkSync(f.envRoot, alias, "dir");
    const pEnv = (m: EnvManager, id: string, dir: string, scratchDir: string, gr = g, readOnly = true) =>
      wEnv(m, id, dir, { projectId: gr.projectId, grantRevision: gr.revision, readOnly, scratchDir });
    const [e1, e2] = [pEnv(mgr, "local", f.proj, j(alias, "scratch", "first")), pEnv(mgr, "local", f.proj, s2)];
    const sh = await e1.exec(["/bin/sh", "-c", "printf x > source.txt"], {}, ctx);
    expect([
      await rVal(e1, "source.txt"), await wOk(e1, "source.txt", "x"), sh.ok && sh.value.exitCode !== 0,
      await wOk(e1, j(s1, "notes.txt"), "ok"), await rVal(e2, "source.txt"),
      await cleanRecs(j(alias, ".kulo-env", "executions"), { workspaceDir: f.proj, scratchDir: s1 }),
      await wRel(mgr, "local", f.proj, { scratchDir: s1 }), await rVal(e2, "source.txt"),
    ]).toEqual([OK_ORIG, false, true, true, OK_ORIG, false, NO_PEND, OK_ORIG]);
    expect(() => wEnv(mgr, "local", f.proj)).toThrow("explicit project");
    const nested = j(f.envRoot, "reg-proj");
    await mgrAuth(mgr, "local", "nested", nested, { create: true });
    expect(() => wEnv(mgr, "local", j(f.envRoot, "legacy"), { scratchDir: nested })).toThrow("explicit project");
    expect(await mgr.revokeProjectDirectory("local", "one")).toEqual(NO_PEND);
    expect(() => wEnv(mgr, "local", f.proj, { projectId: "one", grantRevision: 1 })).toThrow("revoked");
    expect(readTxt(j(f.proj, "source.txt"))).toBe("original");
    const hub = await startEnvWs({ remote: "rem-tok" });
    await startAgent({ hubUrl: hub.url, envId: "remote", rootDir: f.envRoot, authToken: "rem-tok", reconnect: false, protectedPaths: [f.priv] });
    expect((await hub.mgr.listProjectDirectories("remote", f.root)).deviceId).toBe("remote");
    await expect(mgrAuth(hub.mgr, "remote", "m", j(f.root, "missing"))).rejects.toMatchObject({ code: "project_directory_unavailable" });
    const rg = await mgrAuth(hub.mgr, "remote", "rp", f.proj);
    const rEnv = pEnv(hub.mgr, "remote", rg.workspaceDir, j(rg.scratchRoot!, "one"), rg, false);
    expect([await wOk(rEnv, "rem.txt", "ok"), await rOk(rEnv, j(f.priv, "secret.txt")), await hub.mgr.revokeProjectDirectory("remote", rg.projectId)])
      .toEqual([true, false, NO_PEND]);
    expect(() => wEnv(hub.mgr, "remote", rg.workspaceDir, { projectId: rg.projectId, grantRevision: rg.revision })).toThrow("revoked");
    const f2 = projFix();
    const privDir = j(f2.proj, "managed", "private");
    const secret = j(privDir, "controller.json");
    writeFile(secret, "priv-canary");
    fs.mkdirSync(j(f2.proj, "ordinary"));
    const m2 = await openMgr({ localRootDir: f2.envRoot, getProtectedPaths: () => [privDir] });
    const g2 = await mgrAuth(m2, "local", "anc", f2.proj);
    const anc = pEnv(m2, "local", f2.proj, j(g2.scratchRoot!, "anc"), g2, false);
    const [ord, mov] = [await anc.exec(["/bin/mv", "ordinary", "renamed"], {}, ctx), await anc.exec(["/bin/mv", "managed", "moved"], {}, ctx)];
    expect([ord.ok && ord.value.exitCode === 0, mov.ok && mov.value.exitCode !== 0, await rOk(anc, secret), readTxt(secret)])
      .toEqual([true, true, false, "priv-canary"]);
  });

  it.skipIf(!darwin)("cleans double-forked setsid writers per task", async () => {
    const f = projFix();
    const bin = compileC(f.proj, "dw", [
      "#include <unistd.h>", "#include <stdio.h>", "#include <fcntl.h>", "#include <stdlib.h>",
      'int main(int c,char**v){if(c!=2)return 2;int n=open("/dev/null",O_RDWR);if(n<0)return 3;',
      "dup2(n,0);dup2(n,1);dup2(n,2);if(n>2)close(n);pid_t p=fork();if(p<0)return 4;if(p>0)return 0;",
      "if(setsid()<0)_exit(5);p=fork();if(p<0)_exit(6);if(p>0)_exit(0);",
      'char f[8192];snprintf(f,sizeof(f),"%s/writer.pid",v[1]);FILE*fp=fopen(f,"w");if(!fp)_exit(7);fprintf(fp,"%d",getpid());fclose(fp);',
      'snprintf(f,sizeof(f),"%s/hb",v[1]);for(;;){int fd=open(f,O_CREAT|O_WRONLY|O_APPEND,0600);if(fd<0)_exit(8);write(fd,"x",1);close(fd);usleep(10000);}}',
    ], ["-O2"]);
    const mgr = await openMgr({ localRootDir: f.envRoot });
    const writers: Array<{ pid: number; id?: string }> = [];
    onClean(() => {
      for (const w of writers) if (w.id && fp(w.pid) === w.id) killPid(w.pid);
    });
    const g = await mgrAuth(mgr, "local", "fk", f.proj);
    const [s1, s2] = ["f1", "f2"].map((n) => j(g.scratchRoot!, n)) as [string, string];
    const mk = (scratchDir: string) => wEnv(mgr, "local", f.proj, { projectId: g.projectId, grantRevision: g.revision, readOnly: true, scratchDir });
    const [e1, e2] = [mk(s1), mk(s2)];
    for (const [env, sc] of [[e1, s1], [e2, s2]] as const) {
      const r = await env.exec([bin, sc], {}, ctx);
      expect(r.ok && r.value.exitCode === 0).toBe(true);
      writers.push(await waitFor(() => {
        const val = readTxt(j(sc, "writer.pid")).trim();
        if (!/^[1-9]\d*$/.test(val)) return false;
        const pid = Number(val);
        const id = fp(pid);
        const ppid = execFileSync("/bin/ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8" }).trim();
        return Number.isSafeInteger(pid) && pid > 1 && id && ppid === "1" ? { pid, id } : false;
      }, { timeoutMs: 5_000, retryOnError: true }));
    }
    const nested = await e1.exec(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/bin/echo", "no"], {}, ctx);
    expect(nested.ok && nested.value.exitCode !== 0).toBe(true);
    const ctrls = j(f.envRoot, ".kulo-env", "executions");
    const ctrl = fs.readdirSync(ctrls).map((x) => j(ctrls, x)).find((x) => readJson<{ scratchDir: string }>(x, "owner.json").scratchDir === s1)!;
    const rec = readJson<{ supervisorPid: number; supervisorIdentity: string }>(ctrl, "execution.json");
    expect(fp(rec.supervisorPid)).toBe(rec.supervisorIdentity);
    process.kill(rec.supervisorPid, "SIGKILL");
    const rel = (sc: string) => wRel(mgr, "local", f.proj, { scratchDir: sc });
    const waitDead = (pid: number) => waitFor(() => fp(pid) === undefined, 5_000);
    expect(await rel(s1)).toEqual({ cleanupPending: false });
    await waitDead(writers[0]!.pid);
    expect(fp(writers[1]!.pid)).toBe(writers[1]!.id);
    const sz0 = fs.statSync(j(s2, "hb")).size;
    await waitFor(() => fs.statSync(j(s2, "hb")).size > sz0, 5_000);
    expect(await rel(s2)).toEqual({ cleanupPending: false });
    await waitDead(writers[1]!.pid);
  });

  it("enforces native Pi-Env bounds, heartbeats & leases", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const [PH, DK, NAT, AND, NO_PI] = ["phone", "desktop", "native-device", "android-device", "does not support Pi Env"] as const;
    const root = tmpDir();
    const f = await startEnvWs({ [PH]: "phone-tok", [DK]: "desk-tok" });
    const { mgr } = f;
    const [pDesc, dDesc] = [() => f.desc(PH), () => f.desc(DK)];
    const c1 = await f.connect();
    expect(mgr.listEnvs()).toEqual([expect.objectContaining({ id: PH, online: true, executionKind: NAT, capabilities: [AND] })]);
    vi.advanceTimersByTime(15_000);
    expect(await c1.nextJson()).toMatchObject({ type: "hub.ping" });
    const seen0 = pDesc()!.lastSeenAt;
    await sleep(5);
    c1.send({ type: "env.pong", ts: -1 });
    await waitFor(() => pDesc()!.lastSeenAt > seen0, 3_000);
    vi.useRealTimers();
    expect(() => mgr.pickDefaultEnvId()).toThrow("No execution environment");
    expect(() => mgr.pickDefaultWorkerEnvId()).toThrow("No isolated Worker Env");
    for (const fn of [() => mgr.createExecutionEnv(PH, "/p"), () => wEnv(mgr, PH, "/p")]) expect(fn).toThrow(NO_PI);
    for (const fn of [
      () => mgr.listProjectDirectories(PH), () => mgrAuth(mgr, PH, "p", "/p"),
      () => mgr.revokeProjectDirectory(PH, "p"), () => wRel(mgr, PH, "/p"),
      () => mgr.requestBrowser(PH, { action: "check", profileRef: "p1" }),
    ]) await expect(fn()).rejects.toThrow(NO_PI);
    expect(c1.messages.map((m) => m.type)).toEqual(["hub.registered", "hub.ping"]);
    const f1Closed = closedCode(c1.ws);
    const rep = await f.connect({ name: "Android TS" });
    expect([await f1Closed, pDesc()?.online, pDesc()?.name]).toEqual([4000, true, "Android TS"]);
    rep.send({ type: "env.pong", ts: Date.now() });
    await f.waitOnline(PH, true);
    await rep.close();
    await f.waitOnline(PH, false);
    const empty = await f.connect({ capabilities: [] });
    expect(pDesc()?.capabilities).toEqual([]);
    expect(() => mgr.pickDefaultEnvId()).toThrow("No execution environment");
    await empty.close();
    const ios = await f.connect({ name: "iPhone", platform: "ios", arch: "arm64", capabilities: [] });
    expect(pDesc()).toMatchObject({ id: PH, online: true, platform: "ios", executionKind: NAT, capabilities: [] });
    await expect(mgr.requestAndroid(PH, {
      version: 1, hubId: "h1", deviceId: PH, ticketId: "T-1", conversationId: 1,
      runEpoch: 1, operationId: "op-ios", action: "system_info", args: {}, deadline: Date.now() + 5_000,
    })).rejects.toThrow("native Android device");
    const cStatus = closedCode(ios.ws);
    ios.send({
      type: "env.android_status",
      status: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device"], capabilities: [] },
    });
    expect(await cStatus).toBe(4002);
    const leg = await f.connect({ envId: DK, token: "desk-tok", platform: process.platform, name: "Legacy", rootDir: root, executionKind: undefined, capabilities: [] });
    expect([dDesc()?.executionKind, dDesc()?.capabilities, mgr.pickDefaultEnvId()]).toEqual(["pi-env", ["fs", "bash"], DK]);
    await leg.close();
    const agent = await startAgent({ hubUrl: f.url, envId: DK, authToken: "desk-tok", rootDir: root, reconnect: false });
    const dEnv = mgr.createExecutionEnv(DK, root);
    expect([
      dDesc()?.online, dDesc()?.executionKind, mgr.pickDefaultEnvId(),
      await wOk(dEnv, "d.txt", "ok"), await rVal(dEnv, "d.txt"),
      (await mgr.listProjectDirectories(DK, root)).deviceId,
    ]).toEqual([true, "pi-env", DK, true, { ok: true, value: "ok" }, DK]);
    await agent.stop();
    mgr.setDeviceConnectionLease(PH, "old-lease");
    const oldGen = await f.connect({ connectionLease: "old-lease" });
    const seen = pDesc()!.lastSeenAt;
    mgr.setDeviceConnectionLease(PH, "new-lease");
    const fenced = closedCode(oldGen.ws);
    oldGen.send({ type: "env.pong", ts: Date.now() + 100_000 });
    expect([await fenced, pDesc()?.lastSeenAt]).toEqual([4009, seen]);
    await f.connect({ name: "Phone TS", connectionLease: "new-lease" });
    expect(pDesc()).toMatchObject({ online: true, name: "Phone TS" });
    for (const oldLease of ["old-lease", undefined]) {
      const { code, cli } = await f.expectClose({ name: "Stale", connectionLease: oldLease });
      expect([code, cli.messages, pDesc()?.name]).toEqual([4009, [], "Phone TS"]);
    }
    const fBad = await startEnvWs({ [PH]: "phone-tok" });
    const badCaps = ["fs", "bash", "worker-isolation", "flow-browser", "ssh", "unexpected"].map((c) => ({ capabilities: [AND, c] }));
    for (const patch of [...badCaps, { name: "Spoof", platform: "ios", capabilities: [AND] }, { executionKind: "unknown" as unknown as "native-device" }]) {
      expect([(await fBad.expectClose(patch)).code, fBad.desc(PH)]).toEqual([4002, undefined]);
    }
    await waitClosed(oldGen.ws);
  });

  it("selects orchestrator defaults & filters unusable nodes", () => {
    const [SB, TR] = ["sandboxed", "trusted"] as const;
    const hostWs = "/Users/host/Library/Application Support/Kulo/workspace";
    const env = (id: string, over: Partial<EnvDesc> = {}) => mkEnvDesc({
      id, name: id, kind: id === "local" ? "local" : "reverse-ws", platform: "linux", arch: "arm64",
      rootDir: `/ws/${id}`, capabilities: ["worker-isolation", "trusted-host-v1"], ...over,
    });
    const sel = (list: () => EnvDesc[], over: Partial<Parameters<typeof selectDefaultEnv>[0]> = {}) =>
      selectDefaultEnv({
        listEnvs: list, localEnvId: "local", isLocalEnv: (id) => id === "local",
        getEnvDescriptor: (id) => list().find((e) => e.id === id), pickDefaultEnvId: () => list()[0]!.id,
        targetCwd: hostWs, mainWorkspaceDir: hostWs, activeSettings: false, hubTrustMode: SB, ...over,
      });
    const local = env("local", { platform: "darwin", rootDir: hostWs });
    expect(sel(() => [local])).toMatchObject({ activeEnvId: "local", cwd: hostWs });
    let online = true;
    const rem = () => env("sb-env", { online, rootDir: "/app" });
    expect(sel(() => [rem()], { targetCwd: `${hostWs}/` })).toMatchObject({ activeEnvId: "sb-env", cwd: "/app" });
    online = false;
    const off = sel(() => [rem()]);
    expect(off?.activeEnvId).toBeUndefined();
    online = true;
    expect(off?.resolveLazy(SB)).toEqual({ envId: "sb-env", cwd: "/app" });
    const descOnly = sel(() => [env("fix", { rootDir: "/srv/fix" })], { pickDefaultEnvId: () => { throw new Error("No env"); }, activeSettings: true });
    expect([descOnly?.activeEnvId, descOnly?.candidateEnv.id]).toEqual([undefined, "fix"]);
    const rcwd = (over: Partial<Parameters<typeof resolveCwd>[0]>) =>
      resolveCwd({ mainWorkspaceDir: hostWs, localEnvId: "local", targetCwd: hostWs, resolvedEnvId: "sb-env", envRootDir: "/app", onlineComputerCount: 1, ...over });
    expect([rcwd({ targetCwd: "/app/pkg/api" }), rcwd({ resolvedEnvId: "ra", envRootDir: "/srv/a", onlineComputerCount: 2 })]).toEqual(["/app/pkg/api", hostWs]);
    const multi = [local, env("ra", { rootDir: "/srv/a" }), env("rb", { rootDir: "/srv/b" })];
    expect(sel(() => multi, { topicTargetDeviceId: "rb" })).toMatchObject({ activeEnvId: "rb", cwd: "/srv/b" });
    const [noSb, ssh] = [env("leg", { capabilities: ["worker-isolation-unavailable"] }), env("ssh", { kind: "ssh", capabilities: [] })];
    const o = { activeSettings: false, isLocal: false };
    expect([isUsable(noSb, { ...o, hubTrustMode: SB }), isUsable(ssh, { ...o, hubTrustMode: SB }), isUsable(ssh, { ...o, hubTrustMode: TR }), sel(() => [noSb, ssh])])
      .toEqual([false, false, true, undefined]);
  });
});
