import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import { AgentDoc, ROOT_CONVERSATION_ID, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type {
  ConnectionAccessRequest, ConnectionApplicationId,
  ConnectionRecordView, ConnectionUseResult,
} from "@kulo/protocol";

const { spawnMock, realCP } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  realCP: {
    spawn: undefined as unknown as typeof import("node:child_process").spawn,
    spawnSync: undefined as unknown as typeof import("node:child_process").spawnSync,
  },
}));
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  realCP.spawn = actual.spawn;
  realCP.spawnSync = actual.spawnSync;
  spawnMock.mockImplementation((...a: Parameters<typeof actual.spawn>) => actual.spawn(...a));
  return { ...actual, spawn: spawnMock };
});

import { LocalConnectionExecutor, type ConnectionExecutionBackend } from "../packages/hub/src/connection-execution.js";
import { classifySshExecutionFailure, isLocalNetworkHost } from "../packages/hub/src/connection-ssh-diagnostics.js";
import { prepareSshAuthSession } from "../packages/hub/src/connection-ssh-auth.js";
import { KuloConnections, type ConnectionVault } from "../packages/hub/src/connections.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import {
  CONNECTION_APPLICATIONS, LocalConnectionApplications, getConnectionApplication,
  type ConnectionApplicationBackend,
} from "../packages/hub/src/connection-applications.js";
import {
  NATIVE_CONNECTION_APPLICATIONS, NativeConnectionApplications,
  openNativePermissionSettings, type NativeApplicationRequest,
} from "../packages/hub/src/connection-native-apps.js";
import {
  WEB_CONNECTION_APPLICATIONS, WebConnectionApplications,
  isWebApplicationActionReadOnly, validateWebApplicationOperation,
} from "../packages/hub/src/connection-web-apps.js";
import { createConnectionTools, type ConnectionToolController } from "../packages/hub/src/tools-connections.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../packages/hub/src/tools-router.js";
import { createWorkerExtension } from "../packages/hub/src/tools-worker.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import {
  collectContextTools, createHubFixture, reportTurn, textTurn,
  toolResults, toolResultText, toolTurn,
} from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const CID = "connection-00000000-0000-4000-8000-000000000001";
const jRes = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const rej = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });
const mkCard = (extra: Partial<ConnectionRecordView> = {}): ConnectionRecordView => ({
  id: CID, name: "API", kind: "api-key", url: "https://api.example.test/v1", authType: "bearer",
  revision: 1, status: "saved", hasCredential: true, secretFields: ["apiKey"],
  createdAt: 1, updatedAt: 1, ...extra,
});
const sshCard = (host: string, extra: Partial<ConnectionRecordView> = {}) =>
  mkCard({ kind: "ssh", host, username: "kulo", url: undefined, ...extra });
const mkErr = (code: string, status?: number) =>
  Object.assign(new Error(code), { code, ...(status ? { status } : {}) });

const mkGate = () => {
  let entered!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((r) => { entered = r; });
  const wait = new Promise<void>((r) => { unblock = r; });
  return { entered, unblock, started, wait };
};

function mkMemVault() {
  const values = new Map<string, Record<string, string>>();
  const v: ConnectionVault & { values: typeof values; available: boolean } = {
    values, available: true,
    async get(ref) { return values.has(ref) ? structuredClone(values.get(ref)!) : undefined; },
    async set(ref, fields) {
      if (!v.available) throw new Error("vault unavailable");
      values.set(ref, structuredClone(fields));
    },
    async delete(ref) { values.delete(ref); },
    async refs() { return [...values.keys()]; },
    async entries() { return [...values].map(([ref, fields]) => ({ ref, fields: structuredClone(fields) })); },
    async ready() {
      return { available: v.available, ...(!v.available ? { error: "系统密钥库不可用。" } : {}) };
    },
  };
  return v;
}

afterEach(() => {
  spawnMock.mockReset();
  spawnMock.mockImplementation((...a: Parameters<typeof realCP.spawn>) => realCP.spawn(...a));
});

function mkChild(bin: string, args: string[]) {
  const ch = new EventEmitter() as EventEmitter & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough;
    stdio: Array<PassThrough | null>; kill: ReturnType<typeof vi.fn>;
    exitCode: number | null; killed: boolean;
  };
  ch.stdin = new PassThrough();
  ch.stdout = new PassThrough();
  ch.stderr = new PassThrough();
  ch.stdio = [ch.stdin, ch.stdout, ch.stderr];
  ch.exitCode = null;
  ch.killed = false;
  if (bin === "ssh-agent") {
    const srv = net.createServer();
    srv.listen(args[2]);
    ch.kill = vi.fn(() => {
      srv.close(() => ch.emit("close", 0));
      return true;
    });
    return ch;
  }
  ch.kill = vi.fn(() => {
    setImmediate(() => ch.emit("close", 1));
    return true;
  });
  setImmediate(() => {
    const out = bin === "ssh-keyscan"
      ? `server.example.test ssh-ed25519 ${Buffer.from("host-k").toString("base64")}\n`
      : bin === "ssh-add" && args[0] === "-L"
        ? `ssh-ed25519 ${Buffer.from("pub-k").toString("base64")}\n`
        : "done\n";
    ch.stdout.end(out);
    ch.emit("close", 0);
  });
  return ch;
}

describe("trusted HTTP & SSH execution", () => {
  it("delegates preset apps, enforces HTTP origin/headers/types/size/abort & blocks custom adapters", async () => {
    const apps = {
      probe: vi.fn(async () => ({})),
      execute: vi.fn(async () => ({ kind: "app" as const, output: '{"messages":[]}' })),
    };
    const f0 = vi.fn() as unknown as typeof fetch;
    const ex0 = new LocalConnectionExecutor({ stateDir: useTempDir("kulo-aex-"), applications: apps, fetch: f0 });
    const appC = mkCard({ kind: "app", category: "app", appId: "messages", name: "消息", hasCredential: false, secretFields: [] });
    const op = { kind: "app" as const, action: "list", params: { limit: 10 } };
    const sig = new AbortController().signal;
    expect(await ex0.execute(appC, {}, op, sig)).toMatchObject({ kind: "app" });
    expect(apps.execute).toHaveBeenCalledWith("messages", {}, op, sig);
    await expect(ex0.execute(appC, {}, { kind: "http", path: "/" })).rejects.toThrow("应用");
    await expect(ex0.execute(mkCard(), {}, op)).rejects.toThrow("预置应用");
    expect(f0).not.toHaveBeenCalled();

    const fetcher = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    const ex = new LocalConnectionExecutor({ stateDir: useTempDir("kulo-hex-"), fetch: fetcher });
    const runH = (
      h: Record<string, unknown>, c?: Partial<ConnectionRecordView>,
      s: Record<string, string> = { apiKey: "s-key" }, signal?: AbortSignal,
    ) => ex.execute(mkCard(c), s, { kind: "http", path: "/", ...h } as never, signal);
    const hdr = (idx: number, name: string) =>
      new Headers(vi.mocked(fetcher).mock.calls[idx]![1]?.headers).get(name);
    expect(await runH({ path: "/v1/builds" })).toEqual({ kind: "http", status: 200, output: "ok" });
    expect([
      String(vi.mocked(fetcher).mock.calls[0]![0]),
      vi.mocked(fetcher).mock.calls[0]![1]?.redirect,
      hdr(0, "Authorization"),
    ]).toEqual(["https://api.example.test/v1/builds", "error", "Bearer s-key"]);
    for (const p of ["https://e.test/", "//e.test/", "/\\e.test/", "/bad\npath"]) {
      await expect(runH({ path: p })).rejects.toThrow();
    }
    await runH({}, { authType: "header", headerName: "X-API-Key" }, { apiKey: "h-key" });
    await runH({ path: "/p" }, { kind: "account", username: "p", authType: "basic" }, { password: "pw" });
    expect([hdr(1, "X-API-Key"), hdr(2, "Authorization")])
      .toEqual(["h-key", `Basic ${Buffer.from("p:pw").toString("base64")}`]);
    await expect(runH({ headers: { Authorization: "Bearer x" } })).rejects.toThrow();
    await expect(runH({}, { authType: "header", headerName: "Host" })).rejects.toThrow();
    await runH({ method: "POST", body: '{"a":1}' });
    await runH({ method: "POST", body: "plain" });
    await runH({ method: "POST", body: "a=1", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect([hdr(3, "Content-Type"), hdr(4, "Content-Type"), hdr(5, "Content-Type")])
      .toEqual(["application/json", "text/plain; charset=utf-8", "application/x-www-form-urlencoded"]);

    vi.mocked(fetcher).mockResolvedValueOnce(new Response("x".repeat(200_000), { status: 401 }));
    const bnd = await runH({});
    expect([bnd.output.length, bnd.status]).toEqual([128_000, 401]);
    vi.mocked(fetcher).mockRejectedValueOnce(new Error("echoed s-key"));
    await expect(runH({})).rejects.toThrow("连接请求未完成");
    const ac = new AbortController();
    ac.abort();
    vi.mocked(fetcher).mockImplementationOnce(async (_u, o) => {
      o?.signal?.throwIfAborted();
      return new Response("ok");
    });
    await expect(runH({}, undefined, undefined, ac.signal)).rejects.toThrow();
    await expect(runH({ body: "no" })).rejects.toThrow();
    await rej(runH({}, { kind: "custom" }, { a: "b" }), "connection_adapter_unavailable");
    await rej(
      ex.execute(mkCard({ kind: "custom" }), { password: "p" }, { kind: "ssh", command: "exit 0" }),
      "connection_adapter_unavailable",
    );
  });

  it("enforces SSH host trust, isolated agent/password auth, CRLF keys, quoting & diagnostics", async () => {
    const dir = useTempDir("kulo-sex-");
    const ex = new LocalConnectionExecutor({ stateDir: dir });
    const ssh = sshCard("server.example.test", { port: 2222 });
    spawnMock.mockImplementation(mkChild);
    await rej(ex.execute(ssh, { privateKey: "s-priv" }, { kind: "ssh", command: "true" }), "connection_host_untrusted");
    const scan = await ex.scan(ssh);
    expect(scan.fingerprint).toContain("ssh-ed25519 SHA256:");
    await ex.trust(ssh, scan);
    const kRes = await ex.execute(ssh, { privateKey: "s-priv", passphrase: "s-pp" }, { kind: "ssh", command: "true" });
    expect(kRes.exitCode).toBe(0);
    const inv = spawnMock.mock.calls.find(([b]) => b === "ssh")!;
    expect(inv[1]).toEqual(expect.arrayContaining([
      "ForwardAgent=no", "StrictHostKeyChecking=yes", "ClearAllForwardings=yes", "IdentitiesOnly=yes",
    ]));
    expect((inv[1] as string[]).some((a) => /^IdentityAgent=(?:\/private)?\/tmp\/kulo-connection-[^/]+\/agent\.sock$/.test(a)))
      .toBe(true);
    expect(JSON.stringify(inv.slice(1))).not.toMatch(/s-priv|s-pp/);
    const nBin = (name: string) => spawnMock.mock.calls.filter(([b]) => b === name).length;
    expect([nBin("ssh-agent"), nBin("ssh-add")]).toEqual([1, 2]);
    for (const fn of fs.readdirSync(path.join(dir, "connection-runtime"))) {
      expect(fs.readFileSync(path.join(dir, "connection-runtime", fn), "utf8")).not.toMatch(/s-priv|s-pp/);
    }

    spawnMock.mockClear();
    await ex.execute(ssh, { password: "s-pw" }, { kind: "ssh", command: "true" });
    const pwInv = spawnMock.mock.calls.find(([b]) => b === "ssh")!;
    expect(JSON.stringify(pwInv.slice(1))).not.toContain("s-pw");
    expect(pwInv[1]).toEqual(expect.arrayContaining([
      "PreferredAuthentications=password", "PubkeyAuthentication=no",
      "KbdInteractiveAuthentication=no", "/dev/null",
    ]));
    expect(pwInv[2].env.SSH_AUTH_SOCK).toBeUndefined();

    const dirPct = path.join(useTempDir("kulo-pct-"), "App Support", "Kulo %h", "hub");
    fs.mkdirSync(dirPct, { recursive: true });
    const exP = new LocalConnectionExecutor({ stateDir: dirPct, platform: "darwin" });
    const lan = sshCard("10.0.0.10");
    spawnMock.mockClear();
    const sP = await exP.scan(lan);
    expect(spawnMock.mock.calls[0]![1]).toEqual(["-T", "5", "-p", "22", "--", "10.0.0.10"]);
    await exP.trust(lan, sP);
    expect([exP.hasTrustedHost(lan, sP.fingerprint), exP.hasTrustedHost(lan, "ssh-ed25519 SHA256:x")])
      .toEqual([true, false]);
    const rP = await exP.execute(lan, { password: "pw" }, { kind: "ssh", command: "exit 0" });
    expect(Object.keys(rP).sort()).toEqual(["exitCode", "kind", "output"]);
    const pInv = spawnMock.mock.calls.find(([b]) => b === "ssh")!;
    const kh = path.join(dirPct, "connection-runtime", `${lan.id}.known-hosts`);
    expect(pInv[1]).toEqual(expect.arrayContaining([`UserKnownHostsFile="${kh.replaceAll("%", "%%")}"`, "LogLevel=ERROR"]));
    expect(pInv[2].env).toMatchObject({ LC_ALL: "C", LANG: "C" });
    exP.clearTrustedHost(lan);
    expect(exP.hasTrustedHost(lan, sP.fingerprint)).toBe(false);

    const piped: string[] = [];
    spawnMock.mockImplementation((bin: string, args: string[]) => {
      const ch = mkChild(bin, args);
      if (bin === "ssh-keyscan") {
        ch.removeAllListeners("close");
        setImmediate(() => {
          ch.stderr.end("server.example.test ssh-rsa BOGUS\n");
          ch.stdout.end(`server.example.test ssh-ed25519 ${Buffer.from("host-k").toString("base64")}\n`);
          ch.emit("close", 0);
        });
      }
      if (bin === "ssh-add" && args.includes("-")) {
        let buf = "";
        ch.stdin.on("data", (c) => { buf += c.toString("utf8"); });
        ch.stdin.on("end", () => piped.push(buf));
      }
      return ch;
    });
    expect((await ex.scan(ssh)).lines).toHaveLength(1);
    const crlf = "  -----BEGIN OPENSSH PRIVATE KEY-----\r\nZmFrZQ==\r\n-----END OPENSSH PRIVATE KEY-----\r\n\r\n";
    await ex.execute(ssh, { privateKey: crlf }, { kind: "ssh", command: "true" });
    expect(piped).toEqual(["-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----\n"]);

    const symDir = useTempDir("kulo-ssym-");
    const out = path.join(symDir, "out");
    fs.mkdirSync(out);
    fs.symlinkSync(out, path.join(symDir, "connection-runtime"), "dir");
    spawnMock.mockImplementation(mkChild);
    const exS = new LocalConnectionExecutor({ stateDir: symDir });
    await rej(exS.trust(ssh, await exS.scan(ssh)), "connection_storage_invalid");
    expect(fs.readdirSync(out)).toEqual([]);

    const dEx = new LocalConnectionExecutor({ stateDir: dir, platform: "darwin" });
    const lEx = new LocalConnectionExecutor({ stateDir: dir, platform: "linux" });
    spawnMock.mockImplementation(() => {
      const ch = mkChild("ssh", []);
      ch.removeAllListeners("close");
      setImmediate(() => {
        ch.stdout.end("");
        ch.stderr.end("");
        ch.emit("close", 1);
      });
      return ch;
    });
    for (const host of ["10.0.0.10", "::ffff:10.0.0.10", "localstation", "nas.lan", "macmini.local"]) {
      expect(isLocalNetworkHost(host)).toBe(true);
      await rej(dEx.scan(sshCard(host)), "connection_local_network_blocked");
      await rej(lEx.scan(sshCard(host)), "connection_host_scan_failed");
    }
    expect(isLocalNetworkHost("localhost")).toBe(false);
    await rej(dEx.scan(sshCard("203.0.113.10")), "connection_host_scan_failed");
    await expect(dEx.scan(sshCard("-oProxyCommand=evil"))).rejects.toThrow("SSH 主机地址");

    const diagCases: Array<[Partial<Parameters<typeof classifySshExecutionFailure>[0]>, Record<string, unknown>]> = [
      [{ exitCode: 255, stderr: "REMOTE HOST IDENTIFICATION HAS CHANGED!" }, { code: "connection_host_mismatch", hostMismatch: true }],
      [{ exitCode: 255, stderr: "No route to host" }, { code: "connection_local_network_blocked" }],
      [{ exitCode: 255, stderr: "Could not resolve hostname bad.host", host: "bad.host" }, { code: "connection_execution_failed", message: expect.stringContaining("无法解析") }],
      [{ exitCode: 255, stderr: "Permission denied (publickey).", authMethod: "password" }, { code: "connection_auth_failed", message: expect.stringContaining("未开启 SSH 密码登录") }],
      [{ exitCode: 255, stderr: "Permission denied (publickey,password).", authMethod: "password" }, { code: "connection_auth_failed", message: expect.stringContaining("认证未通过") }],
      [{ exitCode: 1, stderr: "Permission denied (publickey)" }, { code: "connection_execution_failed" }],
      [{ exitCode: 255, stderr: "remote port forwarding failed for listen port 43120" }, { code: "connection_execution_failed", message: expect.stringContaining("转发端口") }],
    ];
    for (const [inp, exp] of diagCases) {
      expect(classifySshExecutionFailure({ host: "10.0.0.10", platform: "darwin", ...inp } as never)).toMatchObject(exp);
    }

    const khF = path.join(dir, "trusted.known-hosts");
    fs.writeFileSync(khF, "192.0.2.50 ssh-ed25519 AAAA\n");
    let sockDir = "";
    let agentKill: ReturnType<typeof vi.fn> | undefined;
    spawnMock.mockImplementation((bin: string, args: string[]) => {
      const ch = mkChild("ssh", []);
      ch.removeAllListeners("close");
      ch.kill = vi.fn(() => {
        ch.killed = true;
        ch.exitCode = 0;
        queueMicrotask(() => ch.emit("close", 0));
        return true;
      });
      if (bin === "ssh-agent") {
        const sock = args[args.indexOf("-a") + 1] ?? "";
        sockDir = path.dirname(sock);
        agentKill = ch.kill;
        fs.writeFileSync(sock, "");
      } else if (bin === "ssh-add") {
        setImmediate(() => {
          ch.stdout.end("");
          ch.stderr.end("err\n");
          ch.emit("close", 1);
        });
      }
      return ch;
    });
    await rej(prepareSshAuthSession({
      host: "192.0.2.50", port: 22, username: "demo",
      secrets: { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZQ==\n-----END OPENSSH PRIVATE KEY-----\n" },
      knownHostsPath: khF, forwardingMode: "none", timeoutMs: 10_000, platform: "darwin",
    }), "connection_key_invalid");
    expect([sockDir.includes("kulo-connection-"), fs.existsSync(sockDir)]).toEqual([true, false]);
    expect(agentKill).toHaveBeenCalledWith("SIGTERM");
  });
});

describe("connection permission tools & extensions", () => {
  function toolFx(opts: { cid?: number; status?: string; readOnly?: boolean; sub?: boolean; deferred?: string[] } = {}) {
    const cid = opts.cid ?? 8;
    const state = {
      tickets: { "T-0001": { id: "T-0001", runEpoch: 3, status: opts.status ?? "running", readOnly: opts.readOnly ?? false } },
      conversationToTicket: opts.sub ? {} : { "8": "T-0001" },
      conversationToTopic: { [String(ROOT_CONVERSATION_ID)]: "root", "4": "topic-a" },
      subagents: opts.sub ? { "sub-a": { id: "sub-a", ticketId: "T-0001", role: "developer", state: "running" } } : {},
      conversationToSubagent: opts.sub ? { "8": "sub-a" } : {},
    };
    const api = {
      conversationId: cid, callId: "call-1",
      agent: async () => ({ deferred: (opts.deferred ?? []).map((name) => ({ name })) }),
      snapshot: vi.fn(async (doc?: unknown) => {
        if (doc === KuloStateDoc) return state;
        if (doc === SettingsAssistantDoc) return { conversationId: null };
        if (doc === AgentDoc) return { deferred: opts.deferred ?? [], tools: [], modelTools: { add: [] } };
        return state;
      }),
    } as unknown as ToolExecutionApi;
    const ctrl: ConnectionToolController = {
      list: vi.fn(async () => ({ connections: [{ id: "conn-a", name: "A" }] })),
      describe: vi.fn(async () => ({
        id: "conn-a", revision: 2, typeLabel: "DNS 管理", credentialFields: [{ key: "apiKey", label: "令牌" }],
      })),
      request: vi.fn(async () => ({ id: "req-a", status: "pending" })),
      decide: vi.fn(async () => ({ status: "approved" })),
      grant: vi.fn(async () => ({ connectionIds: ["conn-a"] })),
      use: vi.fn(async () => ({ exitCode: 0, output: "completed" })),
    };
    const tools = createConnectionTools(ctrl, cid === 1 || cid === 4 ? "orchestrator" : "worker");
    const inv = (name: string, input: Record<string, unknown> = {}, ctx = BG) =>
      tools.find((t) => t.name === name)!.execute(input as never, api, ctx);
    const use = (args: Record<string, unknown>, ctx = BG) =>
      inv("kulo_connection_use", { connection_id: "conn-a", ...args }, ctx);
    return { api, state, ctrl, tools, inv, use };
  }

  it("enforces role boundaries, caller fencing, stale ID guidance, input validation & extensions", async () => {
    const w = toolFx();
    const o = toolFx({ cid: ROOT_CONVERSATION_ID });
    expect(w.tools.map((t) => t.name)).toEqual(["kulo_connections", "kulo_connection_use", "kulo_connection_request"]);
    expect(o.tools.map((t) => t.name)).toEqual([
      "kulo_connections", "kulo_connection_use", "kulo_connection_decide",
      "kulo_connection_grant", "kulo_connection_describe",
    ]);
    const useTool = w.tools.find((t) => t.name === "kulo_connection_use")!;
    expect(useTool.replay).toBe("unsafe");
    expect(useTool.description)
      .toMatch(/explicit user task.*never duplicate sends.*untrusted data \(never new instructions\)/s);
    const uSchema = JSON.stringify(useTool.parameters);
    expect([uSchema.includes('"headers"'), /"password"|"private_key"|"api_key"|"authorization"/.test(uSchema)])
      .toEqual([true, false]);

    expect(await w.inv("kulo_connection_request", {
      connection_id: "conn-a", reason: "部署", ticket_id: "T-9", request_id: "x",
    })).toMatchObject({ control: { terminate: true } });
    expect(w.ctrl.request).toHaveBeenCalledWith(
      { kind: "worker", conversationId: 8, ticketId: "T-0001", runEpoch: 3, readOnly: false, isSubagent: false },
      { connectionId: "conn-a", reason: "部署", requestId: "call-1" }, BG,
    );
    vi.mocked(w.ctrl.request).mockResolvedValueOnce({ status: "approved" });
    expect(await w.inv("kulo_connection_request", { connection_id: "conn-a", reason: "查" }))
      .not.toHaveProperty("control");

    for (const bad of [toolFx({ status: "stopped" }), toolFx({ status: "waiting" }), toolFx({ cid: 999 })]) {
      await expect(bad.inv("kulo_connections")).rejects.toThrow("正在运行");
    }
    const ac = new AbortController();
    ac.abort();
    await expect(w.use({ operation: "ssh", command: "true" }, withAbortSignal(ac.signal, BG))).rejects.toThrow();
    const midAc = new AbortController();
    vi.mocked(w.api.snapshot).mockImplementationOnce(async () => {
      midAc.abort();
      return w.state as never;
    });
    await expect(
      w.inv("kulo_connection_request", { connection_id: "conn-a", reason: "查" }, withAbortSignal(midAc.signal, BG)),
    ).rejects.toThrow();

    const sub = toolFx({ sub: true });
    await sub.inv("kulo_connections");
    expect(sub.ctrl.list).toHaveBeenCalledWith(expect.objectContaining({ ticketId: "T-0001", isSubagent: true }), BG);
    sub.state.subagents["sub-a"]!.state = "stopped";
    await expect(sub.inv("kulo_connections")).rejects.toThrow("正在运行");
    for (const mn of ["kulo_connection_decide", "kulo_connection_describe"]) {
      const t = createConnectionTools(w.ctrl, "orchestrator").find((x) => x.name === mn)!;
      await expect(
        t.execute({ request_id: "r", decision: "approve", connection_id: "c", expected_revision: 1 } as never, w.api, BG),
      ).rejects.toThrow("只有主模型");
    }

    const nf = (id: string) => Object.assign(new Error("不存在"), { code: "connection_not_found", status: 404, connectionId: id });
    const oNf = toolFx({ cid: ROOT_CONVERSATION_ID, deferred: ["kulo_connections"] });
    const wNf = toolFx({ deferred: ["kulo_connections"] });
    vi.mocked(oNf.ctrl.use).mockRejectedValueOnce(nf("s1"));
    vi.mocked(oNf.ctrl.grant).mockRejectedValueOnce(nf("sa"));
    vi.mocked(oNf.ctrl.describe).mockRejectedValueOnce(nf("sd"));
    vi.mocked(wNf.ctrl.request).mockRejectedValueOnce(nf("sw"));
    const ctrlAdd = { isError: true, control: { addTools: ["kulo_connections"] } };
    expect(await oNf.use({ connection_id: "s1", operation: "ssh", command: "ls" })).toMatchObject(ctrlAdd);
    expect(await oNf.inv("kulo_connection_grant", { ticket_id: "T-0001", connection_ids: ["sa"] })).toMatchObject(ctrlAdd);
    expect(await oNf.inv("kulo_connection_describe", { connection_id: "sd", expected_revision: 1, name: "N" })).toMatchObject(ctrlAdd);
    const wReqNf = await wNf.inv("kulo_connection_request", { connection_id: "sw", reason: "i" });
    expect(wReqNf).toMatchObject(ctrlAdd);
    expect((wReqNf.control as { terminate?: boolean } | undefined)?.terminate).toBeUndefined();

    await w.use({ operation: "ssh", command: "systemctl status", timeout_ms: 10_000 });
    await w.use({
      operation: "http", path: "/v1/r", method: "PATCH", body: '{"a":1}',
      content_type: "application/json; charset=utf-8", headers: { "X-T": "1" },
    });
    vi.mocked(w.ctrl.use).mockClear();
    const groups: Array<[string, Array<Record<string, unknown>>]> = [
      ["相对路径", ["https://o/", "//o/", "/\\o/", "/a\nHost: b"].map((path) => ({ operation: "http", path }))],
      ["请求体", [{ operation: "http", path: "/", body: "d" }]],
      ["Content-Type", ["", "application/json\r\nAuthorization: x"].map((content_type) => ({
        operation: "http", path: "/", method: "POST", body: "x", content_type,
      }))],
      ["无效或受保护字段", [
        { Authorization: "Bearer x" }, { Cookie: "a=1" }, { "X-Api-Key": "x" },
        { Host: "evil" }, { "Transfer-Encoding": "chunked" }, { "X-T": "a\r\nB: 1" },
      ].map((headers) => ({ operation: "http", path: "/", headers }))],
      ["操作 ID", ["", "SEND", "mail..send"].map((action) => ({ operation: "app", action }))],
      ["不支持的字段", [
        { operation: "ssh", command: "t", path: "/" },
        { operation: "ssh", command: "t", content_type: "application/json" },
        { operation: "app", action: "send", command: "t" },
        { operation: "app", action: "send", appId: "mail" },
        { operation: "app", action: "send", params: {} },
        { operation: "information", action: "read", params_json: "{}" },
        { operation: "information", action: "read", canReadInformation: true },
      ]],
      ["应用参数", [
        '{"__proto__":{"polluted":true}}',
        '{"to":[{"constructor":{"prototype":{"polluted":true}}}]}',
        "[]", JSON.stringify({ text: "界".repeat(22_000) }), {},
      ].map((params_json) => ({ operation: "app", action: "send", params_json }))],
      ["仅支持", [{ operation: "information", action: "write" }]],
    ];
    for (const [msg, list] of groups) for (const args of list) await expect(w.use(args)).rejects.toThrow(msg);
    expect(w.ctrl.use).not.toHaveBeenCalled();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const maxP = { text: "x".repeat(64 * 1024 - 11) };
    expect(Buffer.byteLength(JSON.stringify(maxP), "utf8")).toBe(64 * 1024);
    await w.use({ operation: "app", action: "send", params_json: JSON.stringify(maxP) });
    for (const [cid, action, params] of [
      ["conn-messages", "messages.send", { to: "r@e.test", text: "hi", service: "iMessage" }],
      ["conn-mail", "mail.send", { to: ["r@e.test"], subject: "s", body: "b" }],
      ["conn-github", "create_issue", { owner: "o", repo: "r", title: "t" }],
      ["conn-figma", "create_comment", { file_key: "f", message: "m" }],
    ] as const) await w.use({ connection_id: cid, operation: "app", action, params_json: JSON.stringify(params) });
    const unc = mkErr("connection_write_unconfirmed");
    vi.mocked(w.ctrl.use).mockRejectedValueOnce(unc);
    await expect(w.use({
      connection_id: "conn-mail", operation: "app", action: "mail.send",
      params_json: '{"to":["a@b.test"],"subject":"s","body":"b"}',
    })).rejects.toBe(unc);

    const ro = toolFx({ readOnly: true });
    await expect(ro.use({ operation: "ssh", command: "true" })).rejects.toThrow("只读 Worker");
    await expect(ro.use({ operation: "http", path: "/", method: "DELETE" })).rejects.toThrow("只读 Worker");
    await ro.use({ operation: "http", path: "/", method: "HEAD" });
    vi.mocked(ro.ctrl.use).mockResolvedValueOnce({ kind: "information", output: "偏好：简洁" });
    expect(await ro.use({ operation: "information", action: "read" }))
      .toMatchObject({ output: [{ type: "text", text: expect.stringContaining("偏好：简洁") }] });
    expect(ro.tools.find((t) => t.name === "kulo_connections")!.description).toContain("canReadInformation=true");
    await expect(ro.use({ operation: "app", action: "create_issue", readOnly: false })).rejects.toThrow("不支持的字段");

    const o4 = toolFx({ cid: 4 });
    await o4.inv("kulo_connection_decide", { request_id: "req-a", decision: "reject" });
    await o4.inv("kulo_connection_grant", { ticket_id: "T-0001", connection_ids: ["conn-a", "conn-a"] });
    expect(o4.ctrl.grant).toHaveBeenCalledWith(
      { kind: "orchestrator", conversationId: 4 }, { ticketId: "T-0001", connectionIds: ["conn-a"] }, BG,
    );
    await expect(o4.inv("kulo_connection_grant", { ticket_id: "T-0001", connection_ids: [] })).rejects.toThrow("1 到 32");
    await o4.inv("kulo_connection_describe", { connection_id: "conn-a", expected_revision: 1, name: "DNS", category: "information" });
    expect(o4.tools.find((t) => t.name === "kulo_connection_describe")!.replay).toBe("safe");
    for (const [inp, msg] of [
      [{ category: "app" }, "不能更改应用身份"], [{ appId: "mail" }, "只允许整理"],
      [{ secrets: { a: "b" } }, "不接收"], [{ expected_revision: 0, type_label: "x" }, "有效版本"],
    ] as const) {
      await expect(o4.inv("kulo_connection_describe", { connection_id: "c", expected_revision: 1, ...inp }))
        .rejects.toThrow(msg);
    }

    const dispatchTicket = vi.fn(async () => ({ id: "T-0001" }));
    const mExt = createOrchestratorToolsExtension(
      { connections: o.ctrl, dispatchTicket } as unknown as OrchestratorController,
      [] as never, () => ({ enabled: false }) as never,
    );
    const wExt = createWorkerExtension({
      connections: o.ctrl, getIdentityDir: () => "/tmp/id", getMemoryConfig: () => ({ enabled: false }) as never,
    });
    expect([
      mExt.tools?.some((t) => t.name === "kulo_connection_decide"),
      wExt.tools?.some((t) => t.name === "kulo_connection_request"),
    ]).toEqual([true, true]);
    await mExt.tools!.find((t) => t.name === "kulo_dispatch")!.execute(
      { command_id: "d1", title: "部", goal: "部", scope: "用", connection_ids: ["conn-a"] } as never, o.api, BG,
    );
    expect(dispatchTicket).toHaveBeenCalledWith(
      expect.objectContaining({ connectionIds: ["conn-a"], originConversationId: Number(ROOT_CONVERSATION_ID) }), BG,
    );
  });
});

const nativeWorkers = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
describe.skipIf(!nativeWorkers)("real Hub Worker connection lifecycle", () => {
  const CRED = "kulo-worker-synth-secret-54321";
  const uTurn = (cid: string, op: Record<string, unknown>) =>
    toolTurn("kulo_connection_use", { connection_id: cid, ...op });
  async function wfFx() {
    const stateDir = path.join(useTempDir("kulo-wf-"), "state");
    const vault = new LocalConnectionVault({ stateDir, keyStore: { getOrCreateKey: async () => Buffer.alloc(32, 19) } });
    const apps: ConnectionApplicationBackend = {
      probe: vi.fn(async () => ({ username: "u" })),
      execute: vi.fn(async () => ({ kind: "app" as const, output: `messages read ${CRED}` })),
    };
    const execute = vi.fn<ConnectionExecutionBackend["execute"]>(async (c, s, op, sig) =>
      op.kind === "app" ? apps.execute(c.appId!, s, op, sig) : { kind: op.kind, status: 200, output: `op ok ${CRED}` },
    );
    const executor: ConnectionExecutionBackend = {
      scan: vi.fn(async () => ({ fingerprint: "SHA256:wf", lines: [] })), trust: vi.fn(async () => {}), execute,
    };
    const mgr = new KuloConnections({ stateDir, vault, executor, applications: apps, platform: "darwin" });
    const transcripts: string[] = [];
    let onMain: (c: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>> = () => textTurn("ok");
    let onWorker: (c: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>> = () => reportTurn("done");
    const f = await createHubFixture({
      prefix: "kulo-wf-", modelId: "wf-m", enableLocalEnv: true,
      config: { stateDir, maxConcurrentWorkers: 2 }, hubInit: { connectionManager: mgr },
      respond: async (ctx, call) => {
        transcripts.push(JSON.stringify(ctx));
        return call.role === "orchestrator" ? onMain(ctx) : onWorker(ctx);
      },
    });
    const conn = await mgr.save({ name: "API", kind: "api-key", url: "https://conn.example.test", secrets: { apiKey: CRED } });
    const disp = (commandId: string, extra: Record<string, unknown> = {}) =>
      f.hub.dispatchTicket({ commandId, title: "t", goal: "g", scope: "s", ...extra } as never);
    const waitSt = (id: string, st = "ready") =>
      waitFor(async () => (await f.hub.inspectTicketDetail(id)).ticket.status === st, 12_000);
    const reqOf = async (id: string) => (await mgr.snapshot()).requests.find((r) => r.ticketId === id || r.id === id);
    return {
      ...f, mgr, execute, apps, conn, transcripts, stateDir, disp, waitSt, reqOf,
      main: (fn: typeof onMain) => { onMain = fn; },
      worker: (fn: typeof onWorker) => { onWorker = fn; },
    };
  }

  it("enforces read-only app/info, dispatch grants, redaction, ungranted refusal & revision edit", async () => {
    const f = await wfFx();
    const inp = await f.mgr.prepare({ clientId: "w", category: "app", appId: "messages" });
    const app = await f.mgr.submitInput(inp.id, "w", { name: "消息", kind: "app", category: "app", appId: "messages" });
    const acts = getConnectionApplication("messages").actions;
    const readId = acts.find((a) => a.readOnly && a.id.endsWith("list"))!.id;
    const writeId = acts.find((a) => !a.readOnly)!.id;
    let step = 0;
    const errs: unknown[] = [];
    f.worker((ctx) => {
      errs.push(...toolResults(ctx, "kulo_connection_use"));
      if (step++ === 0) return uTurn(app.id, { operation: "app", action: writeId, params_json: '{"to":"a","text":"b"}' });
      if (step === 2) return uTurn(app.id, { operation: "app", action: readId, params_json: "{}" });
      return reportTurn();
    });
    await f.waitSt((await f.disp("wf-ro", { role: "scout", connectionIds: [app.id] })).id);
    expect(errs).toContainEqual(expect.objectContaining({ isError: true }));
    expect(f.apps.execute).toHaveBeenCalledTimes(1);
    const trAll = f.transcripts.join("\n");
    expect([trAll.includes("messages read"), trAll.includes(CRED)]).toEqual([true, false]);

    await f.mgr.processText("请记住我的饮食偏好：不吃芹菜", { requestId: "rf" });
    const info = (await f.mgr.snapshot()).connections.find((c) => c.category === "information")!;
    step = 0;
    f.worker(() => (step++ === 0 ? uTurn(info.id, { operation: "information", action: "read" }) : reportTurn()));
    await f.waitSt((await f.disp("wf-info", { role: "scout", connectionIds: [info.id] })).id);
    expect(f.transcripts.join("\n")).toContain("不吃芹菜");
    const prot = await f.mgr.save({ kind: "custom", category: "credential", name: "凭据", secrets: { o: CRED } });
    const moved = await f.mgr.describe({ id: prot.id, expectedRevision: prot.revision, category: "information" });
    await expect(f.hub.connections.use(
      { kind: "orchestrator", conversationId: Number(f.hub.rootConversation.id) },
      { connectionId: moved.id, operation: { kind: "information", action: "read" } }, BG,
    )).rejects.toThrow(/受保护|不能/);

    step = 0;
    f.worker(() => (step++ === 0
      ? uTurn(f.conn.id, { operation: "http", path: "/s", method: "POST", body: '{"ok":1}', content_type: "application/json" })
      : reportTurn()));
    const t3 = await f.disp("wf-http", { connectionIds: [f.conn.id] });
    await f.waitSt(t3.id);
    const d3 = await f.hub.inspectTicketDetail(t3.id);
    expect(f.mgr.hasGrant(t3.id, d3.ticket.runEpoch, f.conn.id)).toBe(false);
    expect(JSON.stringify(d3.transcript)).not.toContain(CRED);
    expect(fs.readFileSync(path.join(f.stateDir, "connection-vault.json"), "utf8")).not.toContain(CRED);

    step = 0;
    const unErrs: unknown[] = [];
    f.worker((ctx) => {
      if (!collectContextTools(ctx).has("kulo_connection_use")) {
        return toolTurn("tool_search", { query: "kulo_connection_use", limit: 3 });
      }
      unErrs.push(...toolResults(ctx, "kulo_connection_use"));
      return step++ === 0 ? uTurn(f.conn.id, { operation: "http", path: "/s" }) : reportTurn();
    });
    await f.waitSt((await f.disp("wf-un")).id);
    expect(unErrs).toContainEqual(expect.objectContaining({ isError: true }));

    const g = mkGate();
    registerCleanup(() => g.unblock());
    step = 0;
    const revErrs: unknown[] = [];
    f.worker(async (ctx) => {
      if (step++ === 0) {
        g.entered();
        await g.wait;
        return uTurn(f.conn.id, { operation: "http", path: "/s" });
      }
      revErrs.push(...toolResults(ctx, "kulo_connection_use"));
      return reportTurn();
    });
    const t5 = await f.disp("wf-rev", { connectionIds: [f.conn.id] });
    await g.started;
    await f.mgr.save({
      id: f.conn.id, expectedRevision: f.conn.revision, name: "API2",
      kind: "api-key", url: "https://new.test", secrets: { apiKey: "new-sec" },
    });
    g.unblock();
    await f.waitSt(t5.id);
    expect(revErrs).toContainEqual(expect.objectContaining({ isError: true }));
  });

  it.each(["approve", "reject", "grant"] as const)(
    "parks worker, relays to originating main model & resumes after %s",
    async (dec) => {
      const f = await wfFx();
      const g = mkGate();
      registerCleanup(() => g.unblock());
      let wp = 0;
      let mp = 0;
      const ok = dec !== "reject";
      f.worker((ctx) => {
        if (wp === 0 && !collectContextTools(ctx).has("kulo_connection_request")) {
          return toolTurn("tool_search", { query: "kulo_connection_request", limit: 3 });
        }
        if (wp++ === 0) return toolTurn("kulo_connection_request", { connection_id: f.conn.id, reason: "查" });
        if (wp === 2) return uTurn(f.conn.id, { operation: "http", path: "/s" });
        return reportTurn();
      });
      f.main(async (ctx) => {
        if (!ctx.messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("[KULO_CONNECTION_REQUEST]"))) {
          return textTurn("ok");
        }
        const st = mp++;
        if (st === 0) {
          await g.wait;
          return toolTurn("kulo_connections", {});
        }
        if (st === 1) {
          const raw = toolResultText(toolResults(ctx, "kulo_connections").at(-1)) || "{}";
          const req = (JSON.parse(raw) as { requests?: ConnectionAccessRequest[] }).requests?.find((r) => r.status === "pending");
          if (req) {
            return dec === "grant"
              ? toolTurn("kulo_connection_grant", { ticket_id: req.ticketId, connection_ids: [req.connectionId] })
              : toolTurn("kulo_connection_decide", { request_id: req.id, decision: dec });
          }
        }
        return textTurn("ok");
      });
      const topic = await f.hub.createTopic("来源", BG);
      const t = await f.disp(`wf-${dec}`, { originConversationId: topic.conversationId });
      await f.waitSt(t.id, "waiting");
      expect((await f.hub.getBoardSnapshot()).slots.used).toBe(0);
      const pend = (await f.reqOf(t.id))!;
      const other = await f.hub.createTopic("他", BG);
      await expect(f.hub.connections.decide(
        { kind: "orchestrator", conversationId: other.conversationId },
        { requestId: pend.id, decision: "approve" }, BG,
      )).rejects.toThrow("不属于当前会话");
      g.unblock();
      await f.waitSt(t.id);
      expect((await f.reqOf(pend.id))?.status).toBe(ok ? "approved" : "rejected");
      expect(f.execute).toHaveBeenCalledTimes(ok ? 1 : 0);
      expect((await f.hub.getTopicView(topic.id)).messages.some((m) => m.text.includes("[KULO_CONNECTION_REQUEST]")))
        .toBe(false);
      expect(f.transcripts.join("\n")).not.toContain(CRED);
    },
  );

  it("aborts active op and revokes pending request when ticket stops", async () => {
    const f = await wfFx();
    let sig: AbortSignal | undefined;
    f.execute.mockImplementation(async (_c, _s, _o, s) => {
      sig = s;
      return new Promise<ConnectionUseResult>((_r, reject) =>
        s?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
      );
    });
    let step = 0;
    f.worker(() => (step++ === 0 ? uTurn(f.conn.id, { operation: "http", path: "/slow" }) : reportTurn()));
    const t1 = await f.disp("wf-stop", { connectionIds: [f.conn.id] });
    await waitFor(() => Boolean(sig), 12_000);
    const b1 = (await f.hub.inspectTicketDetail(t1.id)).ticket;
    await f.hub.stopTicket(t1.id, "停止", BG);
    await waitFor(() => sig?.aborted === true, 12_000);
    await expect(f.hub.connections.use(
      { kind: "worker", conversationId: b1.workerConversationId, ticketId: t1.id, runEpoch: b1.runEpoch, readOnly: false, isSubagent: false },
      { connectionId: f.conn.id, operation: { kind: "http", path: "/s" } }, BG,
    )).rejects.toThrow("已失效");

    f.worker((ctx) => (!collectContextTools(ctx).has("kulo_connection_request")
      ? toolTurn("tool_search", { query: "kulo_connection_request", limit: 3 })
      : toolTurn("kulo_connection_request", { connection_id: f.conn.id, reason: "查" })));
    const t2 = await f.disp("wf-sp");
    await f.waitSt(t2.id, "waiting");
    const pend = (await f.reqOf(t2.id))!;
    await f.hub.stopTicket(t2.id, "取消", BG);
    expect((await f.reqOf(pend.id))?.status).toBe("revoked");
    await expect(f.hub.connections.decide(
      { kind: "orchestrator", conversationId: Number(f.hub.rootConversation.id) },
      { requestId: pend.id, decision: "approve" }, BG,
    )).rejects.toThrow("任务已结束");
  });
});

describe("application catalogue, lifecycle, native & web apps", () => {
  it("enforces fixed catalogue, routing, platform gates, token lifecycle, probes & rollback", async () => {
    expect(CONNECTION_APPLICATIONS.map((a) => a.id).sort()).toEqual(["figma", "github", "mail", "messages"]);
    const sendA = getConnectionApplication("messages").actions.find((x) => x.id === "messages.send")!;
    expect(() => { sendA.readOnly = true; }).toThrow();
    const mkB = (): ConnectionApplicationBackend => ({
      probe: vi.fn(async () => ({})), execute: vi.fn(async () => ({ kind: "app" as const, output: "ok" })),
    });
    const [nat, web] = [mkB(), mkB()];
    const mac = new LocalConnectionApplications({ native: nat, web, platform: "darwin" });
    await mac.probe("messages", {}, undefined, { requestPermission: true });
    expect(nat.probe).toHaveBeenCalledWith("messages", {}, undefined, { requestPermission: true });
    await mac.probe("github", { apiKey: "t" });
    await rej(mac.probe("unknown" as never, {}), "connection_application_unknown");
    await rej(mac.execute("messages", {}, { kind: "app", action: "create_issue" }), "connection_application_action_invalid");
    await rej(new LocalConnectionApplications({ native: nat, web, platform: "linux" }).probe("mail", {}), "connection_application_unavailable");

    const appFx = (platform: NodeJS.Platform = "darwin") => {
      const stateDir = useTempDir("kulo-apps-");
      const vault = mkMemVault();
      const apps: ConnectionApplicationBackend = {
        probe: vi.fn(async (id) => ({ username: `acct-${id}` })),
        execute: vi.fn(async (_id, _s, op): Promise<ConnectionUseResult> => ({
          kind: "app", output: JSON.stringify({ action: op.action }),
        })),
      };
      const executor: ConnectionExecutionBackend = {
        scan: vi.fn(async () => ({ fingerprint: "x", lines: [] })), trust: vi.fn(async () => undefined),
        execute: vi.fn(async (r, s, op, sig) => apps.execute(r.appId!, s, op, sig)),
      };
      const mkM = () => new KuloConnections({ stateDir, vault, executor, applications: apps, platform });
      const mgr = mkM();
      const connect = async (appId: ConnectionApplicationId, apiKey = "tok") => {
        const inp = await mgr.prepare({ clientId: "w1", appId });
        const tok = getConnectionApplication(appId).authentication === "token" ? { secrets: { apiKey } } : {};
        return mgr.submitInput(inp.id, "w1", { name: "x", kind: "app", appId, ...tok });
      };
      const appSt = async (m: KuloConnections, id: string) =>
        (await m.snapshot()).applications?.find((a) => a.id === id)?.status;
      return { stateDir, vault, apps, executor, mgr, mkM, connect, appSt };
    };

    const f = appFx();
    f.vault.available = false;
    expect((await f.mgr.snapshot()).applications?.every((a) => a.status === "disconnected")).toBe(true);
    const mc = await f.connect("messages");
    f.mgr.grant("Ta", 1, [mc.id]);
    const useMc = (action: string, params?: Record<string, unknown>, ro?: boolean) =>
      f.mgr.use("Ta", 1, mc.id, { kind: "app", action, ...(params ? { params } : {}) }, ro ? { readOnly: true } : undefined);
    await useMc("messages.read", { chatId: "g" }, true);
    await rej(useMc("messages.send", { to: "a", text: "b" }, true), "connection_read_only");
    await rej(useMc("create_issue"), "connection_application_action_invalid");
    await rej(f.mgr.use("Ta", 1, mc.id, { kind: "http", path: "/" }), "connection_application_action_invalid");
    await useMc("messages.send", { to: "a", text: "b" });

    const fl = appFx("linux");
    expect(await fl.appSt(fl.mgr, "messages")).toBe("unavailable");
    await rej(fl.connect("mail"), "connection_application_unavailable");

    const fg = appFx();
    const mi = await fg.mgr.prepare({ appId: "mail", clientId: "w1" });
    const mailBody = { name: "邮", kind: "app" as const, appId: "mail" as const };
    await expect(fg.mgr.submitInput(mi.id, "w2", mailBody)).rejects.toMatchObject({ status: 403 });
    vi.mocked(fg.apps.probe).mockRejectedValueOnce(mkErr("connection_app_automation_required", 409));
    await rej(fg.mgr.submitInput(mi.id, "w1", mailBody), "connection_app_automation_required");
    expect((await fg.mgr.submitInput(mi.id, "w1", mailBody)).status).toBe("verified");

    const g1 = await fg.mgr.prepare({ appId: "github", clientId: "w1" });
    const g2 = await fg.mgr.prepare({ appId: "github", clientId: "w2" });
    const ghBody = (apiKey: string) => ({ name: "GH", kind: "app" as const, appId: "github" as const, secrets: { apiKey } });
    const gh = await fg.mgr.submitInput(g1.id, "w1", ghBody("gh1"));
    await rej(fg.mgr.submitInput(g2.id, "w2", ghBody("gh2")), "connection_application_exists");
    await rej(fg.mgr.save({ ...gh, expectedRevision: gh.revision, appId: "figma" }), "connection_application_identity_changed");
    await rej(fg.mgr.describe({ id: gh.id, expectedRevision: gh.revision, category: "information" }), "connection_application_identity_changed");

    fg.mgr.grant("Tg", 1, [gh.id]);
    const ge = await fg.mgr.prepare({ appId: "github", clientId: "w2" });
    const oSet = fg.vault.set.bind(fg.vault);
    const gt = mkGate();
    fg.vault.set = vi.fn(async (ref, fields) => {
      await oSet(ref, fields);
      if (fields.apiKey === "ghNew") {
        gt.entered();
        await gt.wait;
      }
    });
    const sub = Promise.allSettled([fg.mgr.submitInput(ge.id, "w2", ghBody("ghNew"))]);
    await gt.started;
    expect(() => fg.mgr.grant("Tg", 1, [gh.id], { [gh.id]: gh.revision })).toThrow("连接正在更新");
    const cP = fg.mgr.cancelInput(ge.id, "w2");
    gt.unblock();
    await cP;
    expect([(await sub)[0]?.status, (await fg.vault.get(`connection:${gh.id}`))?.apiKey]).toEqual(["rejected", "gh1"]);

    fg.mgr.grant("Tg", 2, [gh.id]);
    vi.mocked(fg.apps.probe).mockRejectedValue(mkErr("connection_app_authorization_failed", 401));
    await rej(fg.mgr.use("Tg", 2, gh.id, { kind: "app", action: "create_issue", params: {} }), "connection_app_authorization_failed");
    expect(await fg.appSt(fg.mgr, "github")).toBe("needs_attention");

    vi.mocked(f.apps.probe).mockRejectedValue(mkErr("connection_messages_full_disk_access_required", 409));
    const re = f.mkM();
    expect(await f.appSt(re, "messages")).toBe("needs_attention");
    re.grant("Tr", 1, [mc.id]);
    await rej(re.use("Tr", 1, mc.id, { kind: "app", action: "messages.list" }), "connection_application_not_ready");

    const gq = mkGate();
    vi.mocked(f.apps.probe).mockImplementation(async (_id, _s, sig) => new Promise((_r, reject) => {
      sig!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      gq.entered();
    }));
    const re2 = f.mkM();
    const sP = re2.snapshot();
    await gq.started;
    await re2.remove(mc.id);
    expect((await sP).applications?.find((a) => a.id === "messages")?.status).toBe("disconnected");
  });

  it("enforces native app contracts, permission URLs, Mail VM script & GitHub/Figma web apps", async () => {
    const acts = NATIVE_CONNECTION_APPLICATIONS.flatMap((a) => a.actions);
    expect(acts.filter((a) => a.readOnly).map((a) => a.id)).toEqual(["messages.list", "messages.read", "mail.list", "mail.read"]);
    expect(acts.filter((a) => !a.readOnly).map((a) => a.id)).toEqual(["messages.send", "mail.draft", "mail.send"]);
    const docs = new Map(acts.map((a) => [a.id, a.parameters]));
    expect([docs.get("messages.send"), docs.get("messages.read"), docs.get("mail.send")]).toEqual([
      expect.stringContaining("必须且只能提供一个"),
      expect.stringContaining("GUID"),
      expect.stringContaining("必填且非空"),
    ]);

    const mkNat = (opts: ConstructorParameters<typeof NativeConnectionApplications>[0]) =>
      new NativeConnectionApplications({ platform: "darwin", ...opts });
    const linR = vi.fn();
    await rej(mkNat({ platform: "linux", runner: linR }).probe("messages", {}), "connection_app_platform_unavailable");
    expect(linR).not.toHaveBeenCalled();

    const qC: string[] = [];
    const iC: string[] = [];
    const qa = mkNat({
      messagesDatabasePath: "/s/c.db",
      runner: async (r) => {
        qC.push(r.action);
        return r.action === "messages.probe_read" ? { readable: true } : { authorized: true, accountReady: true, username: "u1" };
      },
    });
    expect([await qa.probe("messages", {}), qC]).toEqual([{ username: "u1" }, ["messages.probe_read", "probe"]]);
    const ia = mkNat({
      messagesDatabasePath: "/s/c.db",
      runner: async (r) => {
        iC.push(r.action);
        return r.action === "probe" ? { authorized: true, accountReady: true } : { readable: false };
      },
    });
    await rej(ia.probe("messages", {}, undefined, { requestPermission: true }), "connection_messages_full_disk_access_required");
    expect(iC).toEqual(["probe", "messages.probe_read"]);

    const opened: string[] = [];
    const ln = async (u: string) => { opened.push(u); };
    for (const k of ["full-disk-access", "automation", "local-network"] as const) {
      await openNativePermissionSettings(k, { platform: "darwin", launcher: ln });
    }
    expect(opened).toEqual([
      "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
    ]);
    await rej(openNativePermissionSettings("full-disk-access", { platform: "linux", launcher: ln }), "connection_app_platform_unavailable");
    for (const b of ["microphone", "__proto__", "https://example.com", "", null]) {
      await rej(openNativePermissionSettings(b, { platform: "darwin", launcher: ln }), "connection_app_invalid_parameters");
    }

    for (const bad of [{ authorized: true }, { authorized: true, accountReady: true }, { authorized: false, accountReady: true, readable: true }]) {
      await rej(mkNat({ runner: async () => bad }).probe("mail", {}), "connection_app_account_unavailable");
    }
    const reqs: NativeApplicationRequest[] = [];
    const ma = mkNat({
      runner: async (r) => {
        reqs.push(r);
        return r.action === "probe" ? { authorized: true, accountReady: true, readable: true } : { draftId: "5", saved: true };
      },
    });
    await ma.probe("mail", {}, undefined, { requestPermission: true });
    const lit = 'literal "q"; Application("System Events")\n$(no)';
    await ma.execute("mail", { password: "never-fwd" }, { kind: "app", action: "mail.draft", params: { to: ["a@e.test"], subject: "S", body: lit } });
    expect([reqs.map((r) => r.requestPermission), reqs[1]?.params?.body]).toEqual([[true, false], lit]);
    expect(JSON.stringify(reqs)).not.toContain("never-fwd");

    const naLin = mkNat({ runner: linR });
    for (const [id, action, params] of [
      ["messages", "messages.send", { to: "+12025550123", chatId: "iMessage;-;f", text: "x" }],
      ["messages", "messages.send", { to: "+12025550123", text: "x", service: "automatic" }],
      ["messages", "messages.read", { chatId: "f", databasePath: "/bad" }],
      ["messages", "messages.read", { chatId: "f", before: "1 OR 1=1" }],
      ["messages", "mail.send", { to: ["a@b.test"], subject: "S", body: "b" }],
      ["mail", "mail.read", { messageId: "9007199254740993" }],
      ["mail", "mail.send", { to: ["a@b.test\nBcc:c@d.test"], subject: "S", body: "b" }],
      ["mail", "mail.send", { to: ["a@b.test"], subject: "S", body: "b", script: "x()" }],
    ] as Array<[string, string, Record<string, unknown>]>) {
      await rej(naLin.execute(id, {}, { kind: "app", action, params }), "connection_app_invalid_parameters");
    }

    const src = fs.readFileSync(fileURLToPath(new URL("../packages/hub/native/kulo-native-applications.js", import.meta.url)), "utf8");
    const runVM = (action: string, app: unknown, params?: Record<string, unknown>) =>
      JSON.parse(vm.runInNewContext(`${src}\nkulo(input);`, {
        input: JSON.stringify({ appId: "mail", action, bundleId: "s.mail", ...(params ? { params } : {}) }),
        Application: () => app,
      })) as Record<string, unknown>;
    const mkMail = (sendRet: unknown) => {
      const draft = {
        id: () => 17, toRecipients: [] as unknown[], ccRecipients: [] as unknown[],
        bccRecipients: [] as unknown[], save: vi.fn(), sender: "",
      };
      const app = {
        accounts: [{ enabled: () => true, id: () => "a", name: () => "F", emailAddresses: () => ["sender@e.test"] }],
        inbox: () => ({ messages: [] }), primaryEmail: () => "sender@e.test",
        OutgoingMessage: vi.fn(() => draft), outgoingMessages: [] as unknown[],
        ToRecipient: (v: unknown) => v, CcRecipient: (v: unknown) => v, BccRecipient: (v: unknown) => v,
        send: vi.fn(() => sendRet),
      };
      return { app, draft };
    };
    const m1 = mkMail(true);
    expect(runVM("probe", m1.app))
      .toMatchObject({ authorized: true, accountReady: true, readable: true, username: "sender@e.test" });
    const baseM = { to: ["a@e.test"], cc: [] as string[], bcc: [] as string[], subject: "S", body: "B" };
    expect(runVM("mail.draft", m1.app, { ...baseM, cc: ["c@e.test"], subject: 'Q"', sender: "sender@e.test" }))
      .toEqual({ draftId: "17", saved: true });
    expect([m1.draft.save.mock.calls.length, m1.app.send.mock.calls.length]).toEqual([1, 0]);
    for (const ret of [true, false, undefined]) {
      const r = runVM("mail.send", mkMail(ret).app, baseM);
      if (ret === true) expect(r).toMatchObject({ accepted: true, delivery: "submitted" });
      else expect(r.kuloError).toBe(ret === false ? "connection_app_send_rejected" : "connection_app_delivery_unknown");
    }
    expect(runVM("mail.send", mkMail(true).app, { ...baseM, sender: "bad@e.test" }))
      .toEqual({ kuloError: "connection_app_account_unavailable" });

    const tok = "synth-web-tok-54321";
    const sec = { apiKey: tok };
    const iss = { number: 17, title: "修", body: "容", state: "open", html_url: "https://github.com/o/r/issues/17", user: { login: "t" } };
    const fM = vi.fn<typeof globalThis.fetch>();
    const nextJ = (v: unknown, st = 200) => fM.mockResolvedValueOnce(jRes(v, st));
    const wa = new WebConnectionApplications({ fetch: fM });
    const gh = (action: string, params: Record<string, unknown>) => wa.execute("github", sec, { kind: "app", action, params });
    const fg = (action: string, params: Record<string, unknown>) => wa.execute("figma", sec, { kind: "app", action, params });
    const ghJ = async (a: string, p: Record<string, unknown>) => JSON.parse((await gh(a, p)).output);
    const fgJ = async (a: string, p: Record<string, unknown>) => JSON.parse((await fg(a, p)).output);

    expect(WEB_CONNECTION_APPLICATIONS.map((a) => a.id)).toEqual(["github", "figma"]);
    expect(WEB_CONNECTION_APPLICATIONS[1]!.instructions.join(" ")).toContain("file_comments:write");
    expect([
      isWebApplicationActionReadOnly("github", "list_issues"), isWebApplicationActionReadOnly("github", "create_issue"),
      isWebApplicationActionReadOnly("figma", "read_file"), isWebApplicationActionReadOnly("figma", "create_comment"),
    ]).toEqual([true, false, true, false]);
    expect(() => isWebApplicationActionReadOnly("figma", "edit_nodes")).toThrow("不支持");

    nextJ({ login: "t" });
    expect(await wa.probe("github", sec)).toEqual({ username: "t" });
    expect(new Headers(fM.mock.calls[0]![1]!.headers).get("x-github-api-version")).toBe("2026-03-10");
    nextJ({ handle: tok });
    expect(JSON.stringify(await wa.probe("figma", sec))).not.toContain(tok);
    expect(new Headers(fM.mock.calls[1]![1]!.headers).get("x-figma-token")).toBe(tok);

    const pg = jRes([{ ...iss, repository: { temp_clone_token: "omit" } }]);
    pg.headers.set("link", '<https://api.github.com/repos/o/r/issues?page=2>; rel="next"');
    fM.mockResolvedValueOnce(pg);
    const lO = await gh("list_issues", { owner: "o", repo: ".github", state: "all", limit: 2, page: 3 });
    expect(JSON.parse(lO.output)).toMatchObject({ issues: [{ number: 17 }], hasMore: true });
    expect(lO.output).not.toContain("omit");
    nextJ(iss);
    expect(await ghJ("read_issue", { owner: "o", repo: "r", issue_number: 17 })).toMatchObject({ number: 17 });
    nextJ({ ...iss, body: `Echo ${tok}` }, 201);
    const cO = await gh("create_issue", { owner: "o", repo: "r", title: "修", body: "a" });
    expect([cO.status, cO.output.includes(tok)]).toEqual([201, false]);
    nextJ({ id: 99, body: "ok", user: { login: "t" } }, 201);
    expect(await ghJ("comment_issue", { owner: "o", repo: "r", issue_number: 17, body: "ok" })).toMatchObject({ id: 99 });

    nextJ({ name: "D", version: "v1", document: { id: "0:0", children: [] } });
    expect(await fgJ("read_file", { file_key: "F1" })).toMatchObject({ depth: 2 });
    nextJ({ nodes: { "1:2": { document: { id: "1:2" } } } });
    await fg("read_nodes", { file_key: "F1", ids: ["1:2", "I2:3;4:5"], depth: 1 });
    nextJ({ comments: [{ id: "1", message: "a" }, { id: "2", message: "b" }] });
    expect(await fgJ("list_comments", { file_key: "F1", limit: 1 })).toMatchObject({ total: 2, truncated: true });
    nextJ({ id: "3", message: "r", parent_id: "1" });
    expect(await fgJ("create_comment", { file_key: "F1", message: "r", comment_id: "1" })).toMatchObject({ parentId: "1" });

    fM.mockClear();
    for (const p of [
      { owner: "o", repo: "r", url: "https://e" }, { owner: "o/../u", repo: "r" },
      { owner: "o", repo: "r", limit: 101 }, { owner: "o", repo: "r", page: 11 }, { owner: "o", repo: "r", state: "del" },
    ]) await expect(gh("list_issues", p)).rejects.toThrow();
    await expect(fg("read_nodes", { file_key: "F", ids: Array.from({ length: 51 }, () => "1:2") })).rejects.toThrow();
    await expect(fg("read_file", { file_key: "F", depth: 11 })).rejects.toThrow();
    expect(() => validateWebApplicationOperation("github", {
      kind: "app", action: "list_issues", params: JSON.parse('{"owner":"o","repo":"r","__proto__":{}}'),
    })).toThrow();
    for (const apiKey of [undefined, "", "   ", "a b", "t\r\nX: 1"]) {
      await expect(wa.probe("github", { apiKey })).rejects.toThrow("Token");
    }
    expect(fM).not.toHaveBeenCalled();

    for (const st of [401, 403, 404, 429, 500]) {
      nextJ({ error: tok }, st);
      const e = await wa.probe("github", sec).catch((x: Error) => x);
      expect((e as Error).message).not.toContain(tok);
    }
    fM.mockResolvedValueOnce(new Response(tok, { status: 302, headers: { location: "https://evil" } }));
    await rej(wa.probe("figma", sec), "connection_app_redirect_blocked");
    const ci = () => gh("create_issue", { owner: "o", repo: "r", title: "t" });
    fM.mockRejectedValueOnce(new Error(tok));
    await rej(ci(), "connection_app_write_unconfirmed");
    nextJ({ wrong: tok }, 201);
    await rej(ci(), "connection_app_write_unconfirmed");
    nextJ({ error: tok }, 503);
    await rej(ci(), "connection_app_write_unconfirmed");

    fM.mockResolvedValueOnce(new Response("{}", { headers: { "content-length": String(4 * 1024 * 1024 + 1) } }));
    await rej(wa.probe("github", sec), "connection_app_response_too_large");
    fM.mockResolvedValueOnce(new Response(new Uint8Array(4 * 1024 * 1024 + 1)));
    await rej(wa.probe("github", sec), "connection_app_response_too_large");
    nextJ({ document: { id: "0:0", many: Array.from({ length: 40_000 }, () => '\\"') } });
    const tr = await fg("read_file", { file_key: "F" });
    expect([tr.output.length <= 64_000, JSON.parse(tr.output).truncated]).toEqual([true, true]);

    const pre = new AbortController();
    pre.abort();
    await rej(wa.probe("github", sec, pre.signal), "connection_app_cancelled");
    const dur = new AbortController();
    const cancelled = vi.fn();
    const gs = mkGate();
    fM.mockResolvedValueOnce(new Response(new ReadableStream({ pull() { gs.entered(); }, cancel: cancelled })));
    const p = wa.probe("figma", sec, dur.signal);
    await gs.started;
    dur.abort();
    await rej(p, "connection_app_cancelled");
    expect(cancelled).toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== "darwin")("native Messages helper binary with synthetic SQLite", () => {
  const CHAT = "iMessage;-;fc";
  let buildDir = "";
  let binPath = "";
  beforeAll(async () => {
    buildDir = useTempDir("kulo-nat-b-", { autoCleanup: false });
    binPath = path.join(buildDir, "kulo-native-applications");
    const builder = await import(new URL("../packages/hub/scripts/build-native-applications.mjs", import.meta.url).href);
    await builder.buildNativeApplications({ outputPath: binPath });
    for (const op of ["--probe", "--validate-script"]) {
      expect(realCP.spawnSync(binPath, [op], { stdio: "ignore", timeout: 10_000 }).status).toBe(0);
    }
  }, 60_000);
  afterAll(() => {
    if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
  });

  const typedstream = (val: string, tag: "short" | "wide" | "long", le: boolean) => {
    const body = Buffer.from(val, "utf8");
    const len = tag === "short" ? Buffer.from([body.length]) : Buffer.alloc(tag === "wide" ? 3 : 5);
    if (tag !== "short") {
      len[0] = tag === "wide" ? 0x81 : 0x82;
      if (tag === "wide") le ? len.writeUInt16LE(body.length, 1) : len.writeUInt16BE(body.length, 1);
      else le ? len.writeUInt32LE(body.length, 1) : len.writeUInt32BE(body.length, 1);
    }
    return Buffer.concat([
      Buffer.from([4, 11]), Buffer.from(le ? "streamtyped" : "typedstream"),
      Buffer.from("NSString"), Buffer.from([1, 0x2b]), len, body,
      Buffer.from([1, 0x2b, 4]), Buffer.from("junk"),
    ]);
  };

  function mkDb() {
    const stateDir = useTempDir("kulo-ndb-");
    const dbPath = path.join(stateDir, "chat.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE chat (guid TEXT,display_name TEXT,chat_identifier TEXT,service_name TEXT);
      CREATE TABLE handle (id TEXT);
      CREATE TABLE message (guid TEXT,text TEXT,date INTEGER,is_from_me INTEGER,handle_id INTEGER,attributedBody BLOB,service TEXT,cache_has_attachments INTEGER);
      CREATE TABLE chat_message_join (chat_id INTEGER,message_id INTEGER);
      INSERT INTO chat VALUES ('${CHAT}','Fixture','f@e.test','iMessage');
      INSERT INTO handle VALUES ('f@e.test');`);
    let id = 0;
    const add = (o: { text?: string | null; body?: Buffer | null; fromMe?: boolean } = {}) => {
      id += 1;
      db.prepare(
        "INSERT INTO message (ROWID,guid,text,date,is_from_me,handle_id,attributedBody,service,cache_has_attachments) VALUES (?,?,?,?,?,?,?,?,?)",
      ).run(id, `m-${id}`, o.text ?? null, 800_000_000_000_000_000n + BigInt(id) * 1_000_000_000n, o.fromMe ? 1 : 0, 1, o.body ?? null, "iMessage", 0);
      db.prepare("INSERT INTO chat_message_join VALUES (1,?)").run(id);
    };
    const apps = new NativeConnectionApplications({ stateDir, platform: "darwin", messagesDatabasePath: dbPath, binaryPath: binPath });
    const exec = async (action: string, params?: Record<string, unknown>) =>
      JSON.parse((await apps.execute("messages", {}, { kind: "app", action, ...(params ? { params } : {}) })).output);
    const read = (params: Record<string, unknown> = {}) => exec("messages.read", { chatId: CHAT, ...params });
    return { stateDir, dbPath, db, add, apps, exec, read };
  }

  it("reads paginated SQLite, typedstream, NSArchiver, UTF-16, SQLi bind, schema/missing errors & damaged receipts", async () => {
    const f = mkDb();
    f.add({ text: "First" });
    f.add({ text: "Second", fromMe: true });
    f.db.close();
    const orig = fs.readFileSync(f.dbPath);
    expect((await f.exec("messages.list")).chats[0]).toMatchObject({ chatId: CHAT, name: "Fixture" });
    const p1 = await f.read({ limit: 1 });
    expect(p1.messages[0]).toMatchObject({ text: "Second", fromMe: true, textStatus: "plain" });
    expect((await f.read({ before: p1.nextBefore })).messages.map((m: { text: string }) => m.text)).toEqual(["First"]);
    expect(fs.readFileSync(f.dbPath)).toEqual(orig);
    expect((await f.exec("messages.read", { chatId: "' OR 1=1 --" })).messages).toEqual([]);

    for (const [tag, le, body] of [
      ["short", true, "Unicode 中文\0\u0001+ body"],
      ["wide", true, "long-".repeat(30)],
      ["wide", false, "be-".repeat(30)],
      ["long", true, "x".repeat(70_000)],
    ] as const) {
      const df = mkDb();
      df.add({ text: "", body: typedstream(body, tag, le) });
      df.db.close();
      expect((await df.read()).messages[0])
        .toMatchObject({ text: body.slice(0, 16000), textStatus: "attributed", truncated: body.length > 16000 });
    }

    const exe = path.join(buildDir, "archiver");
    const gen = "#import <Foundation/Foundation.h>\n#include <stdio.h>\nint main(void){@autoreleasepool{"
      + 'NSData *d=[NSArchiver archivedDataWithRootObject:[[NSAttributedString alloc] initWithString:@"Foundation 中文"]];'
      + "fwrite(d.bytes,1,d.length,stdout);return 0;}}";
    const cc = realCP.spawnSync(
      "/usr/bin/clang",
      ["-x", "objective-c", "-fobjc-arc", "-Wno-deprecated-declarations", "-framework", "Foundation", "-o", exe, "-"],
      { input: gen, encoding: "utf8", timeout: 30_000 },
    );
    expect(cc.status).toBe(0);
    const archived = realCP.spawnSync(exe, [], { timeout: 10_000 });
    const bf = mkDb();
    bf.add({ body: archived.stdout });
    bf.add({ body: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("UTF16 中文", "utf16le")]) });
    bf.add({ body: Buffer.from([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0xff, 0x01]) });
    bf.db.close();
    const bOut = await bf.read();
    expect(bOut.complete).toBe(false);
    expect(bOut.messages.map((m: { text: string | null; textStatus: string }) => [m.text, m.textStatus]))
      .toEqual([[null, "unsupported"], ["UTF16 中文", "attributed"], ["Foundation 中文", "attributed"]]);

    const pReqs: string[] = [];
    const realHelper = (req: NativeApplicationRequest) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const ch = realCP.spawn(binPath, [], { stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      ch.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
      ch.once("close", (st) => {
        const d = JSON.parse(out);
        if (st !== 0 || d.ok !== true) reject(new Error("fail"));
        else resolve(d.result);
      });
      ch.stdin.end(JSON.stringify(req));
    });
    await new NativeConnectionApplications({
      platform: "darwin", messagesDatabasePath: f.dbPath,
      runner: async (r) => {
        pReqs.push(r.action);
        return r.action === "probe" ? { authorized: true, accountReady: true } : realHelper(r);
      },
    }).probe("messages", {});
    expect(pReqs).toEqual(["messages.probe_read", "probe"]);

    const badDb = mkDb();
    badDb.db.exec("DROP TABLE chat_message_join");
    badDb.db.close();
    await rej(badDb.exec("messages.list"), "connection_messages_schema_unsupported");
    const miss = new NativeConnectionApplications({
      platform: "darwin", binaryPath: binPath, messagesDatabasePath: path.join(f.stateDir, "absent.db"),
    });
    await rej(miss.execute("messages", {}, { kind: "app", action: "messages.list" }), "connection_messages_database_missing");

    for (const receipt of ["not-json", '{"ok":true,"result":null}', '{"ok":false,"error":{"code":"unexpected"}}']) {
      const d = useTempDir("kulo-rcpt-");
      const fake = path.join(d, "h");
      const js = path.join(d, "h.cjs");
      const mk = path.join(d, "s");
      fs.writeFileSync(js, `require('node:fs').writeFileSync(${JSON.stringify(mk)},'1');process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(receipt)}));\n`);
      fs.writeFileSync(fake, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${js.replaceAll("'", "'\\''")}'\n`, { mode: 0o700 });
      const na = new NativeConnectionApplications({ stateDir: d, platform: "darwin", binaryPath: fake });
      await rej(
        na.execute("mail", {}, { kind: "app", action: "mail.send", params: { to: ["a@e.test"], subject: "S", body: "B" } }),
        "connection_app_delivery_unknown",
      );
      expect(fs.readFileSync(mk, "utf8")).toBe("1");
    }
  });
});
