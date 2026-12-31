import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectionRecordView } from "@kulo/protocol";
import { renderPeerInstaller } from "@kulo/env";
import { ConnectionVaultError } from "../packages/hub/src/connection-vault.js";
import {
  DeviceSshConnector, INSTALL_REMOTE, buildRemoteNodeEvalCommand, isCredentialDeviceSshRecord,
  remoteNodeCommand, validateDeviceSshAddRequest, type DeviceSshRecord, type LegacyDeviceSshRecord,
} from "../packages/hub/src/device-ssh.js";
import {
  MANAGED_NODE_TARGETS, MANAGED_NODE_VERSION, POSIX_PREPARE_COMMAND, PREPARE_MARKER,
  buildPosixNodeBootstrapCommand, buildWindowsNodeBootstrapCommand,
  extractBootstrapError, parseNoNodeMarker, resolveManagedNodeTarget, summarizeSshFailure,
} from "../packages/hub/src/device-ssh.js";
import { DeviceSshJobManager } from "../packages/hub/src/device-ssh-jobs.js";
import { createDeviceSshRuntime, toDeviceSshHttpError } from "../packages/hub/src/http/device-ssh-routes.js";
import { handleDevicesAndClusterRoutes } from "../packages/hub/src/http/devices-cluster-routes.js";
import type { KuloConnections, ResolvedDeviceSshCredential } from "../packages/hub/src/connections.js";
import type { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import {
  createDeferred, createGate, makeExecutable, registerCleanup, useTempDir, writeFile, writeJson,
} from "./helpers/temp-env.js";

const mocks = vi.hoisted(() => ({ prepareAuth: vi.fn(), captureSsh: vi.fn(), spawn: vi.fn() }));
vi.mock("../packages/hub/src/connection-ssh-auth.js", async (orig) => ({
  ...(await orig<typeof import("../packages/hub/src/connection-ssh-auth.js")>()),
  prepareSshAuthSession: mocks.prepareAuth,
  captureSshProcess: mocks.captureSsh,
}));
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  spawn: mocks.spawn,
}));

class FakeProc extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => {
    queueMicrotask(() => this.emit("close", 0));
    return true;
  });
}

const j = path.join;
const CID = "connection-11111111-2222-3333-4444-555555555555";
const J = "/api/devices/ssh/jobs";
const N = "/usr/bin/node";
const WN = "C:\\Program Files\\nodejs\\node.exe";
const TOK = "single-use-invite-secret-token";
const GZ = { "content-type": "application/gzip" };
const realCp = () => vi.importActual<typeof import("node:child_process")>("node:child_process");
const okRes = (stdout = "设备已加入\n") => ({ stdout, stderr: "", output: stdout, exitCode: 0 });
const errRes = (stderr: string, exitCode = 127) => ({ stdout: "", stderr, output: "", exitCode });
const cancelErr = () => Object.assign(new Error("设备接入已取消。"), { code: "device_ssh_cancelled", status: 409 });
const sshRec = (deviceId: string, remotePort: number): DeviceSshRecord => ({ deviceId, connectionId: CID, remotePort, remoteNodePath: N });
let procs: FakeProc[];
let authCleanups: Array<ReturnType<typeof vi.fn>>;

const mkConn = (over: Partial<ConnectionRecordView> = {}): ConnectionRecordView => ({
  id: CID, name: "Workstation", kind: "ssh", category: "credential", host: "192.0.2.50", port: 22,
  username: "demo", status: "verified", hasCredential: true, secretFields: ["password"],
  hostFingerprint: "ssh-ed25519 SHA256:test-fingerprint", revision: 1, createdAt: 1, updatedAt: 2, ...over,
});
const mkResolved = (): ResolvedDeviceSshCredential => ({
  connection: mkConn(), secrets: { password: "synthetic-station-password" },
  knownHostsPath: "/tmp/connection-runtime/test.known-hosts", revision: 1,
});

function sshFix(opts: {
  resolveVerified?: ReturnType<typeof vi.fn>;
  findBoundDevice?: ReturnType<typeof vi.fn>;
  onAddFailed?: (id: string, m: string) => void;
} = {}) {
  const resolveVerified = opts.resolveVerified ?? vi.fn().mockResolvedValue(mkResolved());
  const createInvitation = vi.fn().mockResolvedValue({ deviceId: "device-ssh-1", inviteToken: TOK });
  const onError = vi.fn();
  const connector = new DeviceSshConnector({
    hubPort: 7788, platform: "darwin", createInvitation, onError, onAddFailed: opts.onAddFailed,
    credentials: { resolveVerified, resolveForRestore: vi.fn().mockResolvedValue(mkResolved()) },
    findBoundDevice: opts.findBoundDevice ?? vi.fn().mockReturnValue(undefined),
  });
  registerCleanup(() => connector.close());
  return { connector, resolveVerified, createInvitation, onError };
}

function holdAuth(cleanup = vi.fn().mockResolvedValue(undefined)) {
  const gate = createGate();
  mocks.prepareAuth.mockImplementationOnce(async () => {
    await gate.promise;
    return { environment: {}, args: ["--", "192.0.2.50"], cleanup };
  });
  return { release: gate.resolve, cleanup };
}

async function runChild(
  bin: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; stdin?: string; endStdin?: boolean; onStdout?: (s: string, c: import("node:child_process").ChildProcess) => void } = {},
) {
  const { spawn: realSpawn } = await realCp();
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = realSpawn(bin, args, { env: opts.env, stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"] });
    let [stdout, stderr] = ["", ""];
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      opts.onStdout?.(stdout, child);
    });
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.once("error", reject).once("close", (code) => resolve({ code, stdout, stderr }));
    if (opts.stdin !== undefined) opts.endStdin ? child.stdin!.end(opts.stdin) : child.stdin!.write(opts.stdin);
  });
}

function mkRuntime(recs = [mkConn()], bound?: () => Array<{ id: string; name: string }>, onGuard?: (fn: (id: string) => void) => void) {
  const map = new Map(recs.map((r) => [r.id, r]));
  const connections = {
    resolveSshForDevice: vi.fn().mockResolvedValue(mkResolved()),
    setSshInUseGuard: vi.fn((fn: (id: string) => void) => onGuard?.(fn)),
    setOnSshChangedHook: vi.fn(), getConnectionRecord: vi.fn((id: string) => map.get(id)), redact: vi.fn((t: string) => t),
  } as unknown as KuloConnections;
  const devices = {
    enabled: true, localNodeId: "local", createInvitation: vi.fn(), setError: vi.fn(),
    findSshDevicesByConnectionId: vi.fn((id: string) => (id === CID ? (bound?.() ?? []) : [])),
    remove: vi.fn(), recordSsh: vi.fn(), view: vi.fn(() => ({ devices: [] })),
  } as unknown as DeviceInterconnectionManager;
  const rt = createDeviceSshRuntime({ connections, devices, hubPort: () => 7788, ensureEnabled: async () => {} });
  registerCleanup(() => rt.connector.close());
  return rt;
}

function mkRes() {
  const ee = Object.assign(new EventEmitter(), {
    statusCode: undefined as number | undefined, headers: {} as Record<string, string>,
    body: undefined as string | undefined, destroyed: false, writableEnded: false, setTimeout: vi.fn(),
    setHeader: (k: string, v: string) => {
      ee.headers[k.toLowerCase()] = v;
    },
    writeHead: (s: number, h?: Record<string, string>) => {
      ee.statusCode = s;
      for (const [k, v] of Object.entries(h ?? {})) ee.headers[k.toLowerCase()] = v;
    },
    end: (c?: string) => {
      ee.body = c;
      ee.writableEnded = true;
    },
  });
  return ee;
}

type Stage = "opening-tunnel" | "installing-deps";
type Prog = { connectionId: string; jobId?: string; stage: Stage; startedAt: number; updatedAt: number };
function mkRouteH(opts: { eligible?: boolean; bound?: { id: string; name: string }; progress?: Prog[]; abortRejects?: boolean } = {}) {
  let signal: AbortSignal | undefined;
  let onProg: ((p: Prog) => void) | undefined;
  let addDef = createDeferred<DeviceSshRecord>();
  let [addCalls, inFlight] = [0, false];
  const [events, recorded] = [[] as string[], [] as DeviceSshRecord[]];
  const connector = {
    add: vi.fn((_r: unknown, o?: { signal?: AbortSignal; jobId?: string; onProgress?: typeof onProg }) => {
      addCalls++;
      inFlight = true;
      signal = o?.signal;
      onProg = o?.onProgress;
      addDef = createDeferred<DeviceSshRecord>();
      if (opts.abortRejects) signal?.addEventListener("abort", () => {
        inFlight = false;
        addDef.reject(cancelErr());
      });
      return addDef.promise;
    }),
    isAddingConnection: vi.fn(() => inFlight),
    listOnboardingProgress: vi.fn(() => opts.progress ?? []),
    remove: vi.fn(),
  };
  const jobs = new DeviceSshJobManager({
    connector, isEnabled: () => true, recordSsh: (r) => recorded.push(r), removeDevice: vi.fn(),
    inspectSshCredential: vi.fn(() =>
      opts.bound ? { eligible: false, boundDevice: opts.bound, reason: `已关联「${opts.bound.name}」` }
      : opts.eligible === false ? { eligible: false, reason: "未验证" }
      : { eligible: true, connection: { id: CID, name: "Workstation" } }),
    resolveDevice: (id) => ({ id, name: "Workstation", kind: "ssh", deviceKind: "computer", rootDir: "/work", status: "online" }),
    toHttpError: toDeviceSshHttpError, onJobUpdate: (x) => events.push(`${x.status}:${x.stage}`),
  });
  const deps = {
    devices: { enabled: true, remove: vi.fn(), recordSsh: vi.fn() }, sshDevices: connector, sshJobs: jobs,
    deviceView: () => ({ enabled: true, role: "hub" as const, hubId: "hub-1", hubName: "Hub", currentDeviceId: "local", hubUrls: [], devices: [] }),
    getActualPort: () => 7788, isClusterActive: () => false,
  };
  const call = async (method: string, url: string, body?: unknown, extra: { headers?: Record<string, string>; auth?: Record<string, unknown>; res?: ReturnType<typeof mkRes> } = {}) => {
    const parsedUrl = new URL(`http://127.0.0.1:7788${url}`);
    const req = Object.assign(new EventEmitter(), { method, aborted: false, headers: extra.headers ?? {} });
    const res = extra.res ?? mkRes();
    const sendJson = (r: ReturnType<typeof mkRes>, s: number, p: unknown) => {
      r.writeHead(s, { "content-type": "application/json" });
      r.end(JSON.stringify(p));
    };
    const handled = await handleDevicesAndClusterRoutes(
      {
        req, res, parsedUrl, pathname: parsedUrl.pathname, readJsonBody: vi.fn().mockResolvedValue(body ?? {}), sendJson,
        authority: extra.auth ?? { hasOwnerHubControl: false, isTrustedMobilePeer: true, canManageDevices: true },
      } as never,
      deps as never,
    );
    return { handled, res, status: res.statusCode, json: res.body ? JSON.parse(res.body) : undefined };
  };
  return {
    jobs, events, recorded, call, postJ: (b: unknown) => call("POST", J, b),
    get addCalls() { return addCalls; },
    get signal() { return signal; },
    emitProg: (stage: Stage, jobId: string) => onProg?.({ connectionId: CID, jobId, stage, startedAt: 100, updatedAt: 200 }),
    resolveAdd: (r: DeviceSshRecord) => {
      inFlight = false;
      addDef.resolve(r);
    },
    rejectAdd: (e: Error) => {
      inFlight = false;
      addDef.reject(e);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  procs = [];
  authCleanups = [];
  mocks.prepareAuth.mockImplementation(async (o: { host: string; forwardingMode: string; reverseForward?: { remotePort: number; hubPort: number } }) => {
    const cleanup = vi.fn().mockResolvedValue(undefined);
    authCleanups.push(cleanup);
    const fwd = o.forwardingMode === "reverse-tunnel"
      ? ["-o", "ClearAllForwardings=no", "-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${o.reverseForward!.remotePort}:127.0.0.1:${o.reverseForward!.hubPort}`]
      : ["-o", "ClearAllForwardings=yes"];
    return { environment: { SSH_ASKPASS_REQUIRE: "force" }, args: ["-F", "/dev/null", ...fwd, "--", o.host], cleanup };
  });
  mocks.captureSsh.mockImplementation(async (_b: string, args: string[]) =>
    (args.at(-1) ?? "").includes("KULO-NO-NODE")
      ? okRes('KULO-PREPARE-JSON:{"port":34123,"nodePath":"/opt/homebrew/bin/node","platform":"darwin"}\n')
      : okRes(),
  );
  mocks.spawn.mockImplementation(() => {
    const c = new FakeProc();
    procs.push(c);
    queueMicrotask(() => c.stdout.write("KULO-TUNNEL-READY\n"));
    return c;
  });
});
afterEach(() => vi.useRealTimers());

describe("SSH credential-bound device onboarding", () => {
  it.each([
    { connectionId: "" }, { connectionId: "not-a-connection-id" },
    { connectionId: CID, name: "bad\nname" }, { connectionId: CID, rootDir: "~/workspace\nother" },
  ])("rejects invalid SSH add request before credentials: %j", async (bad) => {
    const { connector, resolveVerified } = sshFix();
    await expect(connector.add(bad as never)).rejects.toThrow();
    expect(resolveVerified).not.toHaveBeenCalled();
  });

  it("enforces binding/mutex, stdin-only inviteToken, Windows shell, and command/target validation", async () => {
    const bnd = sshFix({ findBoundDevice: vi.fn().mockReturnValue({ id: "dev-1", name: "Local" }) });
    await expect(bnd.connector.add({ connectionId: CID })).rejects.toMatchObject({ code: "device_ssh_credential_bound", status: 409 });
    const gate = createDeferred<ResolvedDeviceSshCredential>();
    const race = sshFix({ resolveVerified: vi.fn().mockReturnValueOnce(gate.promise) });
    const first = race.connector.add({ connectionId: CID });
    expect(race.connector.isAddingConnection(CID)).toBe(true);
    await expect(race.connector.add({ connectionId: CID })).rejects.toMatchObject({ code: "device_ssh_adding", status: 409 });
    gate.reject(Object.assign(new Error("未验证"), { code: "connection_ssh_unverified", status: 409 }));
    await expect(first).rejects.toMatchObject({ code: "connection_ssh_unverified" });
    expect(race.connector.isAddingConnection(CID)).toBe(false);

    const { connector, createInvitation } = sshFix();
    const rec = await connector.add({ connectionId: CID, rootDir: "~/Kulo" });
    expect(rec).toEqual({
      deviceId: "device-ssh-1", connectionId: CID, remotePort: 34123, remoteNodePath: "/opt/homebrew/bin/node", rootDir: "~/Kulo",
    });
    expect(createInvitation).toHaveBeenCalledWith({ name: "Workstation", rootDir: "~/Kulo", hubUrl: "http://127.0.0.1:34123", kind: "ssh" });
    const call = mocks.captureSsh.mock.calls.at(-1)!;
    const stdinLine = `${JSON.stringify({ hubUrl: "http://127.0.0.1:34123", inviteToken: TOK, watchStdin: true })}\n`;
    expect([
      authCleanups.every((f) => f.mock.calls.length === 1), procs.length, procs[0]!.kill.mock.calls.length,
      JSON.stringify(call[1]).includes(TOK), call[2].input, call[2].rawInput, call[2].keepStdinOpen, typeof call[2].onStdoutLine,
    ]).toEqual([true, 1, 0, false, stdinLine, true, true, "function"]);

    mocks.captureSsh.mockImplementation(async (_b: string, args: string[]) => {
      const cmd = args.at(-1) ?? "";
      if (cmd.includes("KULO-NO-NODE")) {
        return okRes('KULO-PREPARE-JSON:{"port":41234,"nodePath":"C:\\\\Program Files\\\\nodejs\\\\node.exe","platform":"win32"}\n');
      }
      return cmd === "echo %OS% $PSVersionTable.PSVersion" ? okRes("%OS% 7.4.1\n") : okRes();
    });
    const winRec = await sshFix().connector.add({ connectionId: CID });
    expect([winRec.remoteShell, winRec.remoteNodePath]).toEqual(["powershell", WN]);
    expect(mocks.spawn.mock.calls.at(-1)![1].at(-1)).toContain(`& '${WN}' -e `);

    expect([
      remoteNodeCommand("/opt/homebrew/bin/node"), remoteNodeCommand(WN, "cmd"),
      remoteNodeCommand(WN, "powershell"), remoteNodeCommand(WN, "git-bash"),
      validateDeviceSshAddRequest({ connectionId: ` ${CID} ` }),
    ]).toEqual(["'/opt/homebrew/bin/node'", `"${WN}"`, `& '${WN}'`, `'${WN}'`, { connectionId: CID }]);
    expect(() => buildRemoteNodeEvalCommand(N, "console.log('ok')")).not.toThrow();
    for (const bad of ['console.log("bad")', "console.log( $HOME )"]) expect(() => buildRemoteNodeEvalCommand(N, bad)).toThrow("不受支持的字符");

    expect([
      parseNoNodeMarker("warn\nKULO-NO-NODE:linux|x86_64|glibc\n"),
      parseNoNodeMarker("KULO-NO-NODE:darwin|arm64|glibc"),
      parseNoNodeMarker("KULO-NO-NODE:mingw64_nt-10.0|x86_64|glibc"),
      extractBootstrapError("noise\nKULO-BOOTSTRAP-ERR:自动下载失败\n"),
    ]).toEqual([
      { os: "linux", arch: "x64", libc: "glibc" }, { os: "darwin", arch: "arm64", libc: "glibc" },
      { os: "win32", arch: "x64", libc: "glibc" }, "自动下载失败",
    ]);
    for (const [osName, arch, libc, k] of [
      ["linux", "x86_64", "glibc", "linux-x64"], ["linux", "aarch64", "glibc", "linux-arm64"],
      ["darwin", "arm64", "glibc", "darwin-arm64"], ["darwin", "x86_64", "glibc", "darwin-x64"],
      ["win32", "x64", "msvc", "win-x64"], ["win32", "arm64", "msvc", "win-arm64"],
    ] as const) expect(resolveManagedNodeTarget({ os: osName, arch, libc })).toBe(MANAGED_NODE_TARGETS[k]);
    expect(() => resolveManagedNodeTarget({ os: "linux", arch: "x86_64", libc: "musl" })).toThrow("musl");
    expect(() => resolveManagedNodeTarget({ os: "linux", arch: "riscv64", libc: "glibc" })).toThrow("暂不支持自动安装");
    for (const cmd of [
      POSIX_PREPARE_COMMAND, buildPosixNodeBootstrapCommand(MANAGED_NODE_TARGETS["linux-x64"]),
      buildPosixNodeBootstrapCommand(MANAGED_NODE_TARGETS["darwin-arm64"]),
    ]) expect([cmd.startsWith("sh -c '"), cmd.endsWith("'"), cmd.slice(7, -1).includes("'")]).toEqual([true, true, false]);
    const posixInst = renderPeerInstaller("posix");
    const psInst = renderPeerInstaller("powershell");
    expect([
      buildWindowsNodeBootstrapCommand(MANAGED_NODE_TARGETS["win-x64"]).includes("-EncodedCommand "),
      posixInst.includes("registry.npmmirror.com"), posixInst.includes("command -v curl"),
      psInst.includes("registry.npmmirror.com"),
      posixInst.includes("--no-prefer-offline"), !posixInst.includes(" --prefer-offline "),
      psInst.includes("--no-prefer-offline"), !psInst.includes(" --prefer-offline "),
    ]).toEqual([true, true, true, true, true, true, true, true]);
  });

  it("runs INSTALL_REMOTE stdin/watchStdin EOF reaping and guards restore/runtime lifecycle", async () => {
    const s1 = await createMockHttpServer({ "GET /connect/install.sh": '#!/bin/sh\necho "ARGV:$*"\necho "ENV:$KULO_PEER_INVITE"\n' });
    const o1 = await runChild(process.execPath, ["-e", INSTALL_REMOTE], {
      stdin: `${JSON.stringify({ hubUrl: s1.url, inviteToken: "env-only-invite-token-xyz" })}\n`,
    });
    const ln = (s: string, pfx: string) => s.split("\n").find((l) => l.startsWith(pfx)) ?? "";
    expect([o1.code, ln(o1.stdout, "ARGV:").includes("env-only-invite-token-xyz"), ln(o1.stdout, "ENV:")])
      .toEqual([0, false, "ENV:env-only-invite-token-xyz"]);

    const s2 = await createMockHttpServer({
      "GET /connect/install.sh": '#!/bin/sh\nsleep 30 &\nCHILD_PID=$!\necho "READY:$CHILD_PID:$(dirname "$0")"\nwait $CHILD_PID\n',
    });
    let [grandPid, joinDir, ended] = [0, "", false];
    const t0 = Date.now();
    const o2 = await runChild(process.execPath, ["-e", INSTALL_REMOTE], {
      stdin: `${JSON.stringify({ hubUrl: s2.url, inviteToken: "eof-cancel-token", watchStdin: true })}\n`,
      onStdout: (all, child) => {
        const r = all.split(/\r?\n/).find((l) => l.startsWith("READY:"));
        if (!r || ended) return;
        ended = true;
        const [, pid, dir] = r.split(":");
        grandPid = Number(pid);
        joinDir = dir ?? "";
        child.stdin!.end();
      },
    });
    expect([Date.now() - t0 < 8_000, o2.code !== 0, grandPid > 0, joinDir.includes("kulo-join-"), fs.existsSync(joinDir)])
      .toEqual([true, true, true, true, false]);
    await new Promise((r) => setTimeout(r, 150));
    expect(() => process.kill(grandPid, 0)).toThrow();

    const hAuth = holdAuth();
    const stored = sshRec("device-restore-1", 44123);
    const f1 = sshFix();
    const restoring = f1.connector.restore([stored]);
    await new Promise((r) => setTimeout(r, 10));
    f1.connector.cancelPending();
    hAuth.release();
    await restoring;
    expect([mocks.spawn.mock.calls.length, hAuth.cleanup.mock.calls.length]).toEqual([0, 1]);

    const f2 = sshFix();
    const leg: LegacyDeviceSshRecord = {
      deviceId: "device-legacy-1", target: { host: "192.0.2.50", port: 22, user: "demo" }, remotePort: 44124, remoteNodePath: N,
    };
    expect(isCredentialDeviceSshRecord(leg)).toBe(false);
    await f2.connector.restore([leg]);
    expect(f2.onError).toHaveBeenCalledWith("device-legacy-1", expect.stringContaining("旧版连接方式"));
    expect([mocks.spawn.mock.calls.length, toDeviceSshHttpError(new ConnectionVaultError("connection_vault_locked"))])
      .toEqual([0, expect.objectContaining({ status: 503, code: "connection_vault_locked" })]);

    const f3 = sshFix();
    await f3.connector.restore([stored]);
    f3.connector.handleConnectionChanged({ type: "identity-changed", connectionId: CID });
    expect([procs.length, procs[0]!.kill.mock.calls.length > 0]).toEqual([1, true]);
    expect(f3.onError).toHaveBeenCalledWith("device-restore-1", expect.stringContaining("重新验证"));
    vi.useFakeTimers();
    f3.connector.handleConnectionChanged({ type: "verified", connectionId: CID });
    await vi.advanceTimersByTimeAsync(10);
    expect(procs.length).toBeGreaterThanOrEqual(2);
    vi.useRealTimers();

    let guard: ((id: string) => void) | undefined;
    let bound: Array<{ id: string; name: string }> = [];
    const unv = mkConn({ id: "connection-22222222-2222-3333-4444-555555555555", status: "saved", hostFingerprint: undefined });
    const rt = mkRuntime([mkConn(), unv], () => bound, (fn) => (guard = fn));
    expect([rt.inspectSshCredential(CID).eligible, rt.inspectSshCredential(unv.id).eligible, rt.inspectSshCredential("connection-missing").eligible])
      .toEqual([true, false, false]);
    expect(() => guard?.(CID)).not.toThrow();
    bound = [{ id: "device-1", name: "LocalStation" }];
    expect(rt.inspectSshCredential(CID)).toMatchObject({ eligible: false, boundDevice: { id: "device-1", name: "LocalStation" } });
    expect(() => guard?.(CID)).toThrow("请先在「设备互联」中移除对应设备");

    const jAuth = holdAuth();
    const rt2 = mkRuntime();
    const { job } = rt2.jobs.start({ connectionId: CID });
    expect(rt2.connector.listOnboardingProgress()).toEqual([expect.objectContaining({ connectionId: CID, jobId: job.jobId, stage: "probing" })]);
    rt2.connector.cancelPending();
    jAuth.release();
    expect((await rt2.jobs.waitFor(job.jobId))?.status).toBe("cancelled");
  });

  it("bootstraps managed Node with SHA-256 mirror fallback, stages/cancel/retry, captureSshProcess, and peer-installer", async () => {
    const [cmds, stages]: [string[], string[]] = [[], []];
    const bf = sshFix();
    const pushStage = () => stages.push(bf.connector.listOnboardingProgress()[0]?.stage ?? "none");
    mocks.captureSsh.mockImplementation(async (_b: string, args: string[], o?: { onStdoutLine?: (l: string) => void }) => {
      const cmd = args.at(-1) ?? "";
      cmds.push(cmd);
      if (cmd === POSIX_PREPARE_COMMAND) return errRes("KULO-NO-NODE:linux|x86_64|glibc\n");
      pushStage();
      if (cmd.includes(MANAGED_NODE_TARGETS["linux-x64"].sha256)) {
        return okRes(`${PREPARE_MARKER}{"port":42233,"nodePath":"/home/alice/.kulo/node/v${MANAGED_NODE_VERSION}/bin/node","platform":"linux"}\n`);
      }
      for (const st of ["installing-deps", "pairing"]) {
        o?.onStdoutLine?.(`KULO-INSTALL-STAGE:${st}`);
        pushStage();
      }
      return okRes();
    });
    const rec = await bf.connector.add({ connectionId: CID });
    expect([rec.remoteNodePath, rec.remotePort, cmds[0], stages, bf.connector.listOnboardingProgress()]).toEqual([
      `/home/alice/.kulo/node/v${MANAGED_NODE_VERSION}/bin/node`, 42233, POSIX_PREPARE_COMMAND,
      ["installing-node", "downloading-peer", "installing-deps", "pairing"], [],
    ]);
    expect([
      cmds[1]!.includes(MANAGED_NODE_TARGETS["linux-x64"].archive),
      cmds[1]!.includes("https://nodejs.org/dist"), cmds[1]!.includes("https://npmmirror.com/mirrors/node"),
    ]).toEqual([true, true, true]);

    mocks.captureSsh.mockResolvedValueOnce(errRes("KULO-NO-NODE:linux|x86_64|musl\n"));
    await expect(bf.connector.add({ connectionId: CID }))
      .rejects.toMatchObject({ code: "device_ssh_node_unsupported", message: expect.stringContaining("musl") });
    mocks.captureSsh
      .mockResolvedValueOnce(errRes("KULO-NO-NODE:linux|arm64|glibc\n"))
      .mockResolvedValueOnce(errRes("KULO-BOOTSTRAP-ERR:自动下载或校验 Node.js 失败\n", 1));
    await expect(bf.connector.add({ connectionId: CID }))
      .rejects.toMatchObject({ code: "device_ssh_node_bootstrap_failed", message: "自动下载或校验 Node.js 失败" });

    const cancelGate = createGate();
    const onAddFailed = vi.fn();
    const cf = sshFix({ onAddFailed });
    let tries = 0;
    mocks.captureSsh.mockImplementation(async (_b: string, args: string[]) => {
      if (args.at(-1) === POSIX_PREPARE_COMMAND) return okRes(`${PREPARE_MARKER}{"port":42235,"nodePath":"${N}","platform":"linux"}\n`);
      if (++tries === 1) {
        await cancelGate.promise;
        throw Object.assign(new Error("cancelled"), { code: "connection_cancelled", status: 409 });
      }
      return okRes();
    });
    const ac = new AbortController();
    const first = cf.connector.add({ connectionId: CID }, { signal: ac.signal });
    await vi.waitFor(() => expect(tries).toBe(1));
    expect(cf.connector.listOnboardingProgress()).toHaveLength(1);
    ac.abort();
    expect(cf.connector.listOnboardingProgress()).toEqual([]);
    const retry = cf.connector.add({ connectionId: CID });
    setTimeout(() => cancelGate.resolve(), 40);
    await expect(first).rejects.toMatchObject({ code: "device_ssh_cancelled", status: 409 });
    expect(onAddFailed).toHaveBeenCalledWith("device-ssh-1", "设备接入已取消。");
    expect([(await retry).remotePort, cf.connector.listOnboardingProgress()]).toEqual([42235, []]);

    const { execFileSync, spawn: realSpawn } = await realCp();
    const tmp = useTempDir("kulo-node-boot-");
    const mkTar = (stg: string, entry: string, out: string) => {
      execFileSync("tar", ["-czf", out, "-C", stg, entry]);
      return fs.readFileSync(out);
    };
    const [oldBin, emptyHome] = [j(tmp, "old-bin"), j(tmp, "empty home")];
    fs.mkdirSync(emptyHome, { recursive: true });
    makeExecutable(oldBin, "node", "#!/bin/sh\necho v18.19.1\n");
    const pRes = await runChild("/bin/sh", ["-c", POSIX_PREPARE_COMMAND.slice(7, -1)], { env: { PATH: `${oldBin}:/usr/bin:/bin`, HOME: emptyHome } });
    if (pRes.code === 127) expect(parseNoNodeMarker(pRes.stderr)).toMatchObject({ os: expect.any(String), arch: expect.any(String) });
    else expect([pRes.code, pRes.stdout.includes(PREPARE_MARKER), pRes.stdout.includes(oldBin)]).toEqual([0, true, false]);

    const folder = `node-v${MANAGED_NODE_VERSION}-test-posix`;
    const stg = j(tmp, "stage");
    makeExecutable(stg, `${folder}/bin/node`, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`);
    const arch = `${folder}.tar.gz`;
    const bytes = mkTar(stg, folder, j(tmp, arch));
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const mSrv = await createMockHttpServer({
      [`GET /mirror1/v${MANAGED_NODE_VERSION}/${arch}`]: { body: Buffer.from("corrupted") },
      [`GET /mirror2/v${MANAGED_NODE_VERSION}/${arch}`]: { body: bytes },
    });
    const fakeHome = j(tmp, "home with spaces");
    fs.mkdirSync(fakeHome, { recursive: true });
    const bCmd = buildPosixNodeBootstrapCommand(
      { key: "linux-x64", version: MANAGED_NODE_VERSION, platform: "posix", folder, archive: arch, sha256: sha, binRelPath: "bin/node" },
      [`${mSrv.url}/mirror1`, `${mSrv.url}/mirror2`],
    );
    const bRes = await runChild("/bin/sh", ["-c", bCmd.slice(7, -1)], { env: { PATH: process.env.PATH, HOME: fakeHome } });
    expect(bRes.code, bRes.stderr).toBe(0);
    const marker = bRes.stdout.split(/\r?\n/).find((l) => l.startsWith(PREPARE_MARKER))!;
    const nodeDir = j(fakeHome, ".kulo", "node");
    expect([
      mSrv.requests.map((r) => r.pathname), JSON.parse(marker.slice(PREPARE_MARKER.length)).port > 0,
      fs.existsSync(j(nodeDir, `v${MANAGED_NODE_VERSION}`, "bin", "node")),
      fs.lstatSync(j(nodeDir, "current")).isSymbolicLink(),
      fs.readdirSync(nodeDir).some((n) => n.startsWith(".install-")),
    ]).toEqual([[`/mirror1/v${MANAGED_NODE_VERSION}/${arch}`, `/mirror2/v${MANAGED_NODE_VERSION}/${arch}`], true, true, true, false]);

    mocks.spawn.mockImplementationOnce(realSpawn as never);
    const actualAuth = await vi.importActual<typeof import("../packages/hub/src/connection-ssh-auth.js")>("../packages/hub/src/connection-ssh-auth.js");
    const [lines, ac2] = [[] as string[], new AbortController()];
    let eofSeen = false;
    const sc = [
      "process.stdin.resume()",
      "process.stdin.once('data',()=>process.stdout.write('KULO-INSTALL-STAGE:installing-deps\\n'))",
      "process.stdin.once('end',()=>{process.stdout.write('EOF_CLEAN_EXIT\\n')",
      "process.exit(0)})",
    ].join("\n");
    await expect(actualAuth.captureSshProcess(process.execPath, ["-e", sc], {
      timeoutMs: 10_000, input: "hello\n", rawInput: true, keepStdinOpen: true, signal: ac2.signal,
      onStdoutLine: (l) => {
        lines.push(l);
        if (l === "KULO-INSTALL-STAGE:installing-deps") ac2.abort();
        if (l === "EOF_CLEAN_EXIT") eofSeen = true;
      },
    })).rejects.toMatchObject({ code: "connection_cancelled", status: 409 });
    expect([lines.includes("KULO-INSTALL-STAGE:installing-deps"), eofSeen]).toEqual([true, true]);

    const mkTgz = (name: string, optionalDependencies?: Record<string, string>) => {
      const s = j(tmp, `pkg-${name}`);
      writeJson(j(s, "package", "package.json"), { name, version: "1.0.0", ...(optionalDependencies ? { optionalDependencies } : {}) }, 0o644);
      const b = mkTar(s, "package", j(tmp, `${name}-1.0.0.tgz`));
      return { name, bytes: b, optionalDependencies, integrity: `sha512-${crypto.createHash("sha512").update(b).digest("base64")}` };
    };
    const pkgs = { "kulo-mock-bin": mkTgz("kulo-mock-bin"), "kulo-mock-dep": mkTgz("kulo-mock-dep", { "kulo-mock-bin": "1.0.0" }) };
    let reg1Mode: "stall" | "missing-opt" = "stall";
    const stalled = new Set<http.ServerResponse>();
    registerCleanup(() => stalled.forEach((r) => r.destroy()));
    const mkReg = async (role: "reg1" | "reg2") => {
      let origin = "";
      const srv = await createMockHttpServer(async (req) => {
        if (req.pathname === "/probe.tgz") {
          await new Promise((r) => setTimeout(r, role === "reg1" ? 10 : 120));
          return { headers: GZ, body: pkgs["kulo-mock-dep"].bytes };
        }
        const p = pkgs[req.pathname.slice(1) as keyof typeof pkgs];
        if (p) {
          if (role === "reg1" && reg1Mode === "missing-opt" && p.name === "kulo-mock-bin") return { status: 404, body: { error: "Not found" } };
          const dist = { tarball: `${origin}/${p.name}/-/${p.name}-1.0.0.tgz`, integrity: p.integrity };
          const v = { name: p.name, version: "1.0.0", ...(p.optionalDependencies ? { optionalDependencies: p.optionalDependencies } : {}), dist };
          return { name: p.name, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": v } };
        }
        const m = /^\/(kulo-mock-(?:dep|bin))\/-\//.exec(req.pathname);
        if (!m) return { status: 404 };
        const t = pkgs[m[1] as keyof typeof pkgs];
        if (role === "reg1" && reg1Mode === "stall" && t.name === "kulo-mock-dep") {
          stalled.add(req.res);
          req.res.writeHead(200, { ...GZ, "content-length": String(t.bytes.byteLength) });
          req.res.write(t.bytes.subarray(0, 10));
          return new Promise<void>(() => {});
        }
        return { headers: GZ, body: t.bytes };
      });
      origin = srv.url;
      return srv;
    };
    const [reg1, reg2, hubSrv] = await Promise.all([
      mkReg("reg1"), mkReg("reg2"),
      createMockHttpServer({
        "GET /connect/peer.mjs": { headers: { "content-type": "application/javascript" }, body: 'console.log("PEER_INSTALL_OK:" + process.argv.slice(2).join(" "));\n' },
      }),
    ]);
    const glibc = Boolean((process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime);
    const hostKey = process.platform === "linux" ? `linux-${process.arch}-${glibc ? "glibc" : "musl"}` : `${process.platform}-${process.arch}`;
    const script = renderPeerInstaller("posix", {
      deps: ["kulo-mock-dep@1.0.0"], optionalPlatformDeps: { [hostKey]: ["kulo-mock-bin@1.0.0"] },
      registries: [reg1.url, reg2.url], attemptTimeoutsMs: [2_500, 20_000], probePath: "probe.tgz", probeMinBytes: 64, probeTimeoutMs: 2_000,
    });
    const runInst = (home: string, extra: Record<string, string> = {}, viaStdin = false) => {
      const file = j(home, "install.sh");
      writeFile(file, script, 0o700);
      const args = viaStdin ? ["-s", "--", hubSrv.url, "test-invite-token"] : [file, hubSrv.url, "test-invite-token"];
      const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, npm_config_cache: j(home, ".npm-cache"), ...extra };
      return runChild("/bin/sh", args, { env, ...(viaStdin ? { stdin: script, endStdin: true } : {}) });
    };
    const [home1, home2] = [j(tmp, "home1"), j(tmp, "home2")];
    const rt1 = j(home1, ".kulo", "runtime");
    fs.mkdirSync(j(rt1, "node_modules", ".stale-pkg-abc123"), { recursive: true });
    writeFile(j(rt1, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}');
    const res1 = await runInst(home1, { KULO_INSTALL_PROGRESS: "1" });
    expect(res1.code, res1.stderr).toBe(0);
    expect([
      ["downloading-peer", "installing-deps", "pairing"].every((s) => res1.stdout.includes(`KULO-INSTALL-STAGE:${s}`)),
      res1.stdout.includes("PEER_INSTALL_OK:install --hub"), fs.existsSync(j(rt1, "package-lock.json")),
      fs.existsSync(j(rt1, "node_modules", ".stale-pkg-abc123")), fs.existsSync(j(rt1, ".install.lock")),
      fs.existsSync(j(rt1, ".kulo-deps.json")), reg1.requests.some((r) => r.pathname.includes("kulo-mock-dep")),
      reg2.requests.some((r) => r.pathname.includes("kulo-mock-dep")),
    ]).toEqual([true, true, false, false, false, true, true, true]);
    const [r1N, r2N] = [reg1.requests.length, reg2.requests.length];
    const res2 = await runInst(home1, {}, true);
    expect([res2.code, res2.stdout.includes("KULO-INSTALL-STAGE:"), res2.stdout.includes("PEER_INSTALL_OK:install --hub"), reg1.requests.length, reg2.requests.length], res2.stderr)
      .toEqual([0, false, true, r1N, r2N]);
    reg1Mode = "missing-opt";
    const r2Before = reg2.requests.length;
    const res3 = await runInst(home2);
    const optPkg = j(home2, ".kulo", "runtime", "node_modules", "kulo-mock-bin", "package.json");
    expect([res3.code, reg2.requests.slice(r2Before).some((r) => r.pathname.includes("kulo-mock-bin")), fs.existsSync(optPkg)], res3.stderr)
      .toEqual([0, true, true]);
  }, 40_000);

  it("refreshes cached npm packuments on dependency bumps and surfaces real install errors over stage markers", async () => {
    const npmSummary = summarizeSshFailure(
      "KULO-INSTALL-STAGE:downloading-peer\nKULO-INSTALL-STAGE:installing-deps\n",
      [
        "npm error code ETARGET",
        "npm error notarget No matching version found for @anthropic-ai/claude-agent-sdk@0.3.358.",
        "npm error notarget In most cases you or one of your dependencies are requesting",
        "npm error notarget a package version that doesn't exist.",
        "npm error A complete log of this run can be found in: /home/demo/.npm/_logs/debug.log",
        "npm exit 1: code ETARGET; notarget No matching version found for @anthropic-ai/claude-agent-sdk@0.3.358.",
        "设备安装程序退出：1",
      ].join("\n"),
      "fallback",
    );
    expect([
      npmSummary.includes("No matching version found for @anthropic-ai/claude-agent-sdk@0.3.358."),
      npmSummary.includes("KULO-INSTALL-STAGE:"),
      npmSummary.includes("A complete log of this run"),
    ]).toEqual([true, false, false]);
    expect(summarizeSshFailure(
      "KULO-INSTALL-STAGE:downloading-peer\nKULO-INSTALL-STAGE:installing-deps\n",
      [
        "npm error code EACCES",
        "npm error syscall mkdir",
        "npm error A complete log of this run can be found in: C:\\Users\\demo\\npm.log",
        "npm exit 1: code EACCES; syscall mkdir",
        "Kulo runtime dependency installation failed.",
        "At C:\\Users\\demo\\Temp\\kulo-join-1\\install.ps1:10 char:25",
        "+ if ($LASTEXITCODE -ne 0) { throw 'Kulo runtime dependency installation failed.' }",
        "+                            ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
        "    + CategoryInfo          : OperationStopped: (Kulo runtime dependency installation failed.:String) [], RuntimeException",
        "    + FullyQualifiedErrorId : Kulo runtime dependency installation failed.",
        "设备安装程序退出：1",
      ].join("\n"),
      "fallback",
    )).toBe("npm error code EACCES npm error syscall mkdir npm exit 1: code EACCES; syscall mkdir");
    expect(summarizeSshFailure(
      "KULO-INSTALL-STAGE:downloading-peer\nKULO-INSTALL-STAGE:installing-deps\n",
      "设备安装程序退出：1\n",
      "fallback",
    )).toBe("设备安装程序退出：1");

    const ef = sshFix();
    mocks.captureSsh
      .mockResolvedValueOnce(okRes(`${PREPARE_MARKER}{"port":42299,"nodePath":"${N}","platform":"linux"}\n`))
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "KULO-INSTALL-STAGE:downloading-peer\nKULO-INSTALL-STAGE:installing-deps\n",
        stderr: [
          "npm error code ETARGET",
          "npm error notarget No matching version found for kulo-mock-dep@1.1.0.",
          "npm error A complete log of this run can be found in: /tmp/npm-debug.log",
          "设备安装程序退出：1",
        ].join("\n"),
        output: "",
      });
    const addErr = await ef.connector.add({ connectionId: CID }).catch((e: unknown) => e as { code?: string; message?: string });
    expect(addErr).toMatchObject({ code: "device_ssh_install_failed" });
    expect(addErr?.message).toContain("No matching version found for kulo-mock-dep@1.1.0.");
    expect(addErr?.message).not.toContain("KULO-INSTALL-STAGE:");

    const { execFileSync } = await realCp();
    const tmp = useTempDir("kulo-stale-npm-cache-");
    const mkVer = (version: string) => {
      const s = j(tmp, `pkg-${version}`);
      writeJson(j(s, "package", "package.json"), { name: "kulo-cache-dep", version }, 0o644);
      const tgz = j(tmp, `kulo-cache-dep-${version}.tgz`);
      execFileSync("tar", ["-czf", tgz, "-C", s, "package"]);
      const bytes = fs.readFileSync(tgz);
      return { version, bytes, integrity: `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}` };
    };
    const v1 = mkVer("1.0.0"), v2 = mkVer("1.1.0");
    let published = [v1];
    let regUrl = "";
    const reg = await createMockHttpServer((req) => {
      if (req.pathname === "/probe.tgz") return { headers: GZ, body: v1.bytes };
      if (req.pathname === "/kulo-cache-dep") {
        const versions = Object.fromEntries(published.map((v) => [
          v.version,
          { name: "kulo-cache-dep", version: v.version, dist: { tarball: `${regUrl}/kulo-cache-dep/-/kulo-cache-dep-${v.version}.tgz`, integrity: v.integrity } },
        ]));
        return {
          headers: { "cache-control": "public, max-age=300", etag: `"v-${published.length}"` },
          body: { name: "kulo-cache-dep", "dist-tags": { latest: published.at(-1)!.version }, versions },
        };
      }
      const match = published.find((v) => req.pathname === `/kulo-cache-dep/-/kulo-cache-dep-${v.version}.tgz`);
      return match ? { headers: GZ, body: match.bytes } : { status: 404 };
    });
    regUrl = reg.url;
    const hubSrv = await createMockHttpServer({
      "GET /connect/peer.mjs": { headers: { "content-type": "application/javascript" }, body: 'console.log("PEER_INSTALL_OK");\n' },
    });
    const home = j(tmp, "home");
    writeFile(j(home, ".npmrc"), "prefer-offline=true\n");
    const runWith = (dep: string) => {
      const sc = renderPeerInstaller("posix", {
        deps: [dep], optionalPlatformDeps: {}, registries: [reg.url, reg.url],
        attemptTimeoutsMs: [15_000, 15_000], probePath: "probe.tgz", probeMinBytes: 64, probeTimeoutMs: 2_000,
      });
      const file = j(home, "install.sh");
      writeFile(file, sc, 0o700);
      return runChild("/bin/sh", [file, hubSrv.url, "invite-tok"], {
        env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, npm_config_cache: j(home, ".npm-cache") },
      });
    };
    const r1 = await runWith("kulo-cache-dep@1.0.0");
    expect(r1.code, r1.stderr).toBe(0);
    published = [v1, v2];
    const r2 = await runWith("kulo-cache-dep@1.1.0");
    expect(r2.code, r2.stderr).toBe(0);
    const installed = JSON.parse(fs.readFileSync(j(home, ".kulo", "runtime", "node_modules", "kulo-cache-dep", "package.json"), "utf8"));
    expect(installed.version).toBe("1.1.0");
  }, 40_000);
});

describe("SSH routes and async onboarding jobs", () => {
  it("gates sshOnboarding, aborts sync POST, runs detached jobs, and enforces idempotency/cancel/auth/pre-flight", async () => {
    const progress: Prog[] = [{ connectionId: CID, stage: "installing-deps", startedAt: 100, updatedAt: 200 }];
    const sH = mkRouteH({ progress, abortRejects: true });
    const own = await sH.call("GET", "/api/devices", undefined, { auth: { hasOwnerHubControl: true } });
    const gst = await sH.call("GET", "/api/devices", undefined, { auth: { hasOwnerHubControl: false } });
    expect([own.handled, own.json.sshOnboarding, gst.json.sshOnboarding]).toEqual([true, progress, undefined]);

    const pRes = mkRes();
    const pRun = sH.call("POST", "/api/devices/ssh", { connectionId: CID }, { auth: { hasOwnerHubControl: true }, res: pRes });
    await vi.waitFor(() => expect(sH.signal).toBeDefined());
    expect(sH.signal!.aborted).toBe(false);
    pRes.destroyed = true;
    pRes.emit("close");
    expect([sH.signal!.aborted, (await pRun).handled]).toEqual([true, true]);

    const h = mkRouteH();
    const s = await h.postJ({ connectionId: CID, commandId: "mobile-cmd-01" });
    expect([s.handled, s.status, s.res.headers["cache-control"]]).toEqual([true, 202, "no-store"]);
    expect(s.json).toMatchObject({
      deduplicated: false,
      job: { jobId: expect.stringMatching(/^sshjob-[a-f0-9]{16}$/), connectionId: CID, name: "Workstation", status: "running", stage: "probing" },
    });
    const jid = s.json.job.jobId as string;
    s.res.destroyed = true;
    s.res.emit("close");
    expect(h.signal?.aborted).toBe(false);
    h.emitProg("opening-tunnel", jid);
    h.emitProg("installing-deps", jid);
    const [pol, lst] = [await h.call("GET", `${J}/${jid}`), await h.call("GET", J)];
    expect([pol.status, lst.status, lst.json.jobs.length, pol.json.job.stage, lst.json.jobs[0].stage])
      .toEqual([200, 200, 1, "installing-deps", "installing-deps"]);
    h.resolveAdd(sshRec("device-ssh-1", 34123));
    expect(await h.jobs.waitFor(jid)).toMatchObject({
      jobId: jid, status: "succeeded", deviceId: "device-ssh-1",
      device: { id: "device-ssh-1", name: "Workstation", kind: "ssh", status: "online" },
    });
    expect([h.recorded.length, h.events]).toEqual([1, ["running:probing", "running:opening-tunnel", "running:installing-deps", "succeeded:installing-deps"]]);
    const rep = await h.postJ({ connectionId: CID, commandId: "mobile-cmd-01" });
    expect([rep.status, h.addCalls, rep.json.deduplicated, rep.json.job.status]).toEqual([200, 1, true, "succeeded"]);

    const h2 = mkRouteH();
    const id1 = (await h2.postJ({ connectionId: CID, name: "Studio", commandId: "cmd-alpha" })).json.job.jobId as string;
    for (const [body, status, exp] of [
      [{ connectionId: CID, name: "Studio", commandId: "cmd-alpha" }, 202, { deduplicated: true, job: { jobId: id1 } }],
      [{ connectionId: CID, name: "Studio", rootDir: "~/alt", commandId: "cmd-alpha" }, 409, { code: "device_ssh_command_conflict", jobId: id1 }],
      [{ connectionId: CID, name: "Studio", commandId: "cmd-beta" }, 202, { deduplicated: true, job: { jobId: id1 } }],
      [{ connectionId: CID, name: "DifferentName" }, 409, { code: "device_ssh_adding", jobId: id1 }],
      [{ connectionId: CID, commandId: "invalid command!" }, 400, { code: "invalid_device_ssh_command_id" }],
    ] as const) {
      expect(await h2.postJ(body)).toMatchObject({ status, json: exp });
    }
    expect(h2.addCalls).toBe(1);

    const [c1, mid, c2] = [await h2.call("POST", `${J}/${id1}/cancel`), await h2.postJ({ connectionId: CID }), await h2.call("DELETE", `${J}/${id1}`)];
    expect([c1.status, c1.json.job.status, h2.signal?.aborted, mid.status, mid.json.code, c2.status, c2.json.job.status])
      .toEqual([200, "cancelling", true, 409, "device_ssh_adding", 200, "cancelling"]);
    h2.rejectAdd(cancelErr());
    expect(await h2.jobs.waitFor(id1)).toMatchObject({ jobId: id1, status: "cancelled", errorCode: "device_ssh_cancelled" });
    const c3 = await h2.call("POST", `${J}/${id1}/cancel`);
    expect([c3.status, c3.json.job.status]).toEqual([200, "cancelled"]);

    const id2 = (await h2.postJ({ connectionId: CID })).json.job.jobId as string;
    h2.resolveAdd(sshRec("device-ssh-2", 34124));
    await h2.jobs.waitFor(id2);
    const [fin, miss] = [await h2.call("POST", `${J}/${id2}/cancel`), await h2.call("GET", `${J}/sshjob-0000000000000000`)];
    expect([fin.status, fin.json.code, miss.status, miss.json.code]).toEqual([409, "device_ssh_job_already_finished", 404, "device_ssh_job_not_found"]);

    const q = await h2.call("POST", "/api/devices/ssh?async=1", { connectionId: CID });
    const id3 = q.json.job.jobId as string;
    const pref = await h2.call("POST", "/api/devices/ssh", { connectionId: CID }, { headers: { prefer: "respond-async" } });
    expect([q.status, q.json.deduplicated, pref.status, pref.json.deduplicated, pref.json.job.jobId]).toEqual([202, false, 202, true, id3]);

    const unauth = { hasOwnerHubControl: false, isTrustedMobilePeer: false, canManageDevices: false };
    for (const [m, u, b] of [
      ["GET", J], ["POST", J, { connectionId: CID }], ["GET", `${J}/${id3}`], ["POST", `${J}/${id3}/cancel`], ["DELETE", `${J}/${id3}`],
    ] as const) await expect(h2.call(m, u, b, { auth: unauth })).rejects.toMatchObject({ status: 403, code: "device_owner_control_required" });
    h2.jobs.cancelAll();
    expect(h2.signal?.aborted).toBe(true);
    h2.rejectAdd(cancelErr());
    await h2.jobs.waitFor(id3);

    const [inelig, bnd2] = [mkRouteH({ eligible: false }), mkRouteH({ bound: { id: "dev-1", name: "ExistingBox" } })];
    const [rIn, rBd] = [await inelig.postJ({ connectionId: CID }), await bnd2.postJ({ connectionId: CID })];
    expect([rIn.status, rIn.json.code, inelig.addCalls, rBd.status, rBd.json.code, bnd2.addCalls])
      .toEqual([400, "device_ssh_credential_ineligible", 0, 409, "device_ssh_credential_bound", 0]);
  });
});
