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
  ConnectionAccessRequest, ConnectionApplicationId, ConnectionRecordView as CView, ConnectionUseResult,
} from "@kulo/protocol";

const { spawnMock, realCP } = vi.hoisted(() => ({ spawnMock: vi.fn(), realCP: {
    spawn: undefined as unknown as typeof import("node:child_process").spawn,
    spawnSync: undefined as unknown as typeof import("node:child_process").spawnSync, }, }));
vi.mock("node:child_process", async (orig) => {
  const actual = await orig<typeof import("node:child_process")>();
  realCP.spawn = actual.spawn;
  realCP.spawnSync = actual.spawnSync;
  spawnMock.mockImplementation((...a: Parameters<typeof actual.spawn>) => actual.spawn(...a));
  return { ...actual, spawn: spawnMock };
});

import { LocalConnectionExecutor, type ConnectionExecutionBackend } from "../packages/hub/src/connection-execution.js";
import { classifySshExecutionFailure, isLocalNetworkHost } from "../packages/hub/src/connection-ssh-auth.js";
import { prepareSshAuthSession } from "../packages/hub/src/connection-ssh-auth.js";
import { KuloConnections, type ConnectionVault } from "../packages/hub/src/connections.js";
import { CONNECTION_APPLICATIONS, LocalConnectionApplications, getConnectionApplication, type ConnectionApplicationBackend,
} from "../packages/hub/src/connection-applications.js";
import { NATIVE_CONNECTION_APPLICATIONS, NativeConnectionApplications,
  openNativePermissionSettings, type NativeApplicationRequest, } from "../packages/hub/src/connection-applications.js";
import { WEB_CONNECTION_APPLICATIONS, WebConnectionApplications,
  isWebApplicationActionReadOnly as isWebRO, validateWebApplicationOperation,
} from "../packages/hub/src/connection-applications.js";
import { createConnectionTools, type ConnectionToolController } from "../packages/hub/src/tools-connections.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../packages/hub/src/tools-router.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { createTestVault } from "./helpers/domain-fixtures.js";
import { collectContextTools, createHubFixture, reportTurn, textTurn,
  toolResults, toolResultText, toolTurn, waitForTicketStatus, } from "./helpers/hub-harness.js";
import { defaultMockRolesAndClients, installMockExternalWorker, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { createDeferred, createGate, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type StrMap = Record<string, string>;
const CID = "connection-00000000-0000-4000-8000-000000000001";
const T = { list: "kulo_connections", use: "kulo_connection_use", req: "kulo_connection_request",
  dec: "kulo_connection_decide", gr: "kulo_connection_grant", desc: "kulo_connection_describe",
};
const js = JSON.stringify;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b);
const oc = (o: object) => expect.objectContaining(o);
const ac = (a: unknown[]) => expect.arrayContaining(a);
const sc = (s: string) => expect.stringContaining(s);
const has = (v: string | readonly unknown[], p: unknown) => expect(v).toContain(p);
const hasEq = (v: readonly unknown[], p: unknown) => expect(v).toContainEqual(p);
const noHas = (v: unknown, p: string | RegExp) => expect(typeof v === "string" ? v : js(v)).not.toMatch(p);
const thr = (fn: () => unknown, m?: string | RegExp) => (m ? expect(fn).toThrow(m) : expect(fn).toThrow());
const cCode = (c: string) => (c.startsWith("connection_") ? c : `connection_${c}`);
const rej = (p: Promise<unknown>, c: string | object) =>
  expect(p).rejects.toMatchObject(typeof c === "string" ? { code: cCode(c) } : c);
const rThr = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const jRes = (v: unknown, status = 200) => new Response(js(v), { status, headers: { "content-type": "application/json" } });
const mkErr = (c: string, status?: number) => {
  const code = cCode(c);
  return Object.assign(new Error(code), { code, ...(status ? { status } : {}) });
};
const mkCard = (x: Partial<CView> = {}): CView => ({
  id: CID, name: "API", kind: "api-key", url: "https://api.example.test/v1", authType: "bearer",
  revision: 1, status: "saved", hasCredential: true, secretFields: ["apiKey"], createdAt: 1, updatedAt: 1, ...x,
});
const sshCard = (host: string, x: Partial<CView> = {}) => mkCard({ kind: "ssh", host, username: "kulo", url: undefined, ...x });
const appOp = (action: string, params?: Rec) => ({ kind: "app" as const, action, ...(params ? { params } : {}) });
const mkEx = (stateDir: string, x?: Partial<ConstructorParameters<typeof LocalConnectionExecutor>[0]>) =>
  new LocalConnectionExecutor({ stateDir, ...x });
const mkNat = (opts: ConstructorParameters<typeof NativeConnectionApplications>[0]) =>
  new NativeConnectionApplications({ platform: "darwin", ...opts });
const pem = (b: string, eol = "\n") =>
  ["-----BEGIN OPENSSH PRIVATE KEY-----", b, "-----END OPENSSH PRIVATE KEY-----"].join(eol);

function mkMemVault() {
  const values = new Map<string, StrMap>();
  const v: ConnectionVault & { values: typeof values; available: boolean } = { values, available: true,
    get: async (r) => (values.has(r) ? structuredClone(values.get(r)!) : undefined), set: async (r, f) => {
      if (!v.available) throw new Error("vault unavailable");
      values.set(r, structuredClone(f));
    },
    delete: async (r) => { values.delete(r); }, refs: async () => [...values.keys()],
    entries: async () => [...values].map(([ref, fields]) => ({ ref, fields: structuredClone(fields) })),
    ready: async () => ({ available: v.available, ...(!v.available ? { error: "系统密钥库不可用。" } : {}) }), };
  return v;
}

afterEach(() => {
  spawnMock.mockReset();
  spawnMock.mockImplementation((...a: Parameters<typeof realCP.spawn>) => realCP.spawn(...a));
});

function mkChild(bin: string, args: string[]) {
  const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const ch = Object.assign(new EventEmitter(), {
    stdin, stdout, stderr, stdio: [stdin, stdout, stderr] as Array<PassThrough | null>,
    exitCode: null as number | null, killed: false, kill: vi.fn(() => {
      setImmediate(() => ch.emit("close", 1));
      return true;
    }),
  });
  if (bin === "ssh-agent") {
    const srv = net.createServer();
    srv.listen(args[2]);
    ch.kill = vi.fn(() => {
      srv.close(() => ch.emit("close", 0));
      return true;
    });
    return ch;
  }
  setImmediate(() => {
    const out = bin === "ssh-keyscan" ? `server.example.test ssh-ed25519 ${Buffer.from("host-k").toString("base64")}\n`
      : bin === "ssh-add" && args[0] === "-L" ? `ssh-ed25519 ${Buffer.from("pub-k").toString("base64")}\n` : "done\n";
    ch.stdout.end(out);
    ch.emit("close", 0);
  });
  return ch;
}

describe("trusted HTTP & SSH execution", () => {
  it("preset apps, HTTP origin/headers/types/size/abort & custom blocks", async () => {
    const apps = { probe: vi.fn(async () => ({})),
      execute: vi.fn(async () => ({ kind: "app" as const, output: '{"messages":[]}' })), };
    const f0 = vi.fn() as unknown as typeof fetch;
    const ex0 = mkEx(useTempDir("ka-"), { applications: apps, fetch: f0 });
    const appC = mkCard({ kind: "app", category: "app", appId: "messages", name: "消息", hasCredential: false, secretFields: [] });
    const op = appOp("list", { limit: 10 });
    const sig = new AbortController().signal;
    mo(await ex0.execute(appC, {}, op, sig), { kind: "app" });
    eq(apps.execute.mock.calls[0], ["messages", {}, op, sig]);
    await rThr(ex0.execute(appC, {}, { kind: "http", path: "/" }), "应用");
    await rThr(ex0.execute(mkCard(), {}, op), "预置应用");
    is(f0.mock.calls.length, 0);

    const fm = vi.fn(async () => new Response("ok", { status: 200 }));
    const ex = mkEx(useTempDir("kh-"), { fetch: fm as unknown as typeof fetch });
    const runH = (h: Rec, c?: Partial<CView>, s: StrMap = { apiKey: "s-key" }, signal?: AbortSignal) =>
      ex.execute(mkCard(c), s, { kind: "http", path: "/", ...h } as never, signal);
    const hdr = (i: number, name: string) => new Headers((fm.mock.calls[i] as [unknown, RequestInit?])[1]?.headers).get(name);
    eq(await runH({ path: "/v1/builds" }), { kind: "http", status: 200, output: "ok" });
    const c0 = fm.mock.calls[0] as [unknown, RequestInit?];
    eq([String(c0[0]), c0[1]?.redirect, hdr(0, "Authorization")], ["https://api.example.test/v1/builds", "error", "Bearer s-key"]);
    for (const p of ["https://e.test/", "//e.test/", "/\\e.test/", "/bad\npath"]) await rThr(runH({ path: p }));
    await runH({}, { authType: "header", headerName: "X-API-Key" }, { apiKey: "h-key" });
    await runH({ path: "/p" }, { kind: "account", username: "p", authType: "basic" }, { password: "pw" });
    eq([hdr(1, "X-API-Key"), hdr(2, "Authorization")], ["h-key", `Basic ${Buffer.from("p:pw").toString("base64")}`]);
    await rThr(runH({ headers: { Authorization: "Bearer x" } }));
    await rThr(runH({}, { authType: "header", headerName: "Host" }));
    for (const h of [
      { body: '{"a":1}' }, { body: "plain" }, { body: "a=1", headers: { "Content-Type": "application/x-www-form-urlencoded" } },
    ]) await runH({ method: "POST", ...h });
    eq([3, 4, 5].map((i) => hdr(i, "Content-Type")),
      ["application/json", "text/plain; charset=utf-8", "application/x-www-form-urlencoded"],);
    fm.mockResolvedValueOnce(new Response("x".repeat(200_000), { status: 401 }));
    const bnd = await runH({});
    eq([bnd.output.length, bnd.status], [128_000, 401]);
    fm.mockRejectedValueOnce(new Error("echoed s-key"));
    await rThr(runH({}), "连接请求未完成");
    const ac = new AbortController();
    ac.abort();
    fm.mockImplementationOnce((async (_u: unknown, o?: RequestInit) => {
      o?.signal?.throwIfAborted();
      return new Response("ok");
    }) as never);
    await rThr(runH({}, undefined, undefined, ac.signal));
    await rThr(runH({ body: "no" }));
    await rej(runH({}, { kind: "custom" }, { a: "b" }), "adapter_unavailable");
    await rej(ex.execute(mkCard({ kind: "custom" }), { password: "p" }, { kind: "ssh", command: "exit 0" }), "adapter_unavailable");
  });

  it("SSH host trust, isolated agent/password auth, CRLF keys, quoting & diagnostics", async () => {
    const dir = useTempDir("ks-");
    const ex = mkEx(dir);
    const ssh = sshCard("server.example.test", { port: 2222 });
    const sshOp = { kind: "ssh" as const, command: "true" };
    spawnMock.mockImplementation(mkChild);
    await rej(ex.execute(ssh, { privateKey: "s-priv" }, sshOp), "host_untrusted");
    const scan = await ex.scan(ssh);
    has(scan.fingerprint, "ssh-ed25519 SHA256:");
    await ex.trust(ssh, scan);
    eq((await ex.execute(ssh, { privateKey: "s-priv", passphrase: "s-pp" }, sshOp)).exitCode, 0);
    const inv = spawnMock.mock.calls.find(([b]) => b === "ssh")!;
    eq(inv[1], ac(["ForwardAgent=no", "StrictHostKeyChecking=yes", "ClearAllForwardings=yes", "IdentitiesOnly=yes"]));
    eq((inv[1] as string[]).some((a) => /^IdentityAgent=(?:\/private)?\/tmp\/kulo-connection-[^/]+\/agent\.sock$/.test(a)), true);
    noHas(inv.slice(1), /s-priv|s-pp/);
    const nBin = (name: string) => spawnMock.mock.calls.filter(([b]) => b === name).length;
    eq([nBin("ssh-agent"), nBin("ssh-add")], [1, 2]);
    for (const fn of fs.readdirSync(path.join(dir, "connection-runtime"))) {
      noHas(fs.readFileSync(path.join(dir, "connection-runtime", fn), "utf8"), /s-priv|s-pp/);
    }
    spawnMock.mockClear();
    await ex.execute(ssh, { password: "s-pw" }, sshOp);
    const pwInv = spawnMock.mock.calls.find(([b]) => b === "ssh")!;
    noHas(pwInv.slice(1), "s-pw");
    eq(pwInv[1], ac(["PreferredAuthentications=password", "PubkeyAuthentication=no", "KbdInteractiveAuthentication=no", "/dev/null"]));
    eq(pwInv[2].env.SSH_AUTH_SOCK, undefined);
    const dirPct = path.join(useTempDir("kp-"), "App Support", "Kulo %h", "hub");
    fs.mkdirSync(dirPct, { recursive: true });
    const exP = mkEx(dirPct, { platform: "darwin" });
    const lan = sshCard("10.0.0.10");
    spawnMock.mockClear();
    const sP = await exP.scan(lan);
    eq(spawnMock.mock.calls[0]![1], ["-T", "5", "-p", "22", "--", "10.0.0.10"]);
    await exP.trust(lan, sP);
    eq([exP.hasTrustedHost(lan, sP.fingerprint), exP.hasTrustedHost(lan, "ssh-ed25519 SHA256:x")], [true, false]);
    const rP = await exP.execute(lan, { password: "pw" }, { kind: "ssh", command: "exit 0" });
    eq(Object.keys(rP).sort(), ["exitCode", "kind", "output"]);
    const pInv = spawnMock.mock.calls.find(([b]) => b === "ssh")!;
    const kh = path.join(dirPct, "connection-runtime", `${lan.id}.known-hosts`);
    eq(pInv[1], expect.arrayContaining([`UserKnownHostsFile="${kh.replaceAll("%", "%%")}"`, "LogLevel=ERROR"]));
    mo(pInv[2].env, { LC_ALL: "C", LANG: "C" });
    exP.clearTrustedHost(lan);
    eq(exP.hasTrustedHost(lan, sP.fingerprint), false);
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
        ch.stdin.on("data", (c) => {
          buf += c.toString("utf8");
        });
        ch.stdin.on("end", () => piped.push(buf));
      }
      return ch;
    });
    eq((await ex.scan(ssh)).lines.length, 1);
    await ex.execute(ssh, { privateKey: `  ${pem("ZmFrZQ==", "\r\n")}\r\n\r\n` }, sshOp);
    eq(piped, [`${pem("ZmFrZQ==")}\n`]);
    const symDir = useTempDir("ksym-");
    const out = path.join(symDir, "out");
    fs.mkdirSync(out);
    fs.symlinkSync(out, path.join(symDir, "connection-runtime"), "dir");
    spawnMock.mockImplementation(mkChild);
    const exS = mkEx(symDir);
    await rej(exS.trust(ssh, await exS.scan(ssh)), "storage_invalid");
    eq(fs.readdirSync(out), []);
    const [dEx, lEx] = [mkEx(dir, { platform: "darwin" }), mkEx(dir, { platform: "linux" })];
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
      eq(isLocalNetworkHost(host), true);
      await rej(dEx.scan(sshCard(host)), "local_network_blocked");
      await rej(lEx.scan(sshCard(host)), "host_scan_failed");
    }
    eq(isLocalNetworkHost("localhost"), false);
    await rej(dEx.scan(sshCard("203.0.113.10")), "host_scan_failed");
    await rThr(dEx.scan(sshCard("-oProxyCommand=evil")), "SSH 主机地址");
    for (const [inp, code, extra] of [
      [{ stderr: "REMOTE HOST IDENTIFICATION HAS CHANGED!" }, "host_mismatch", { hostMismatch: true }],
      [{ stderr: "No route to host" }, "local_network_blocked", {}],
      [{ stderr: "Could not resolve hostname bad.host", host: "bad.host" }, "execution_failed", { message: expect.stringContaining("无法解析") }],
      [{ stderr: "Permission denied (publickey).", authMethod: "password" }, "auth_failed", { message: expect.stringContaining("未开启 SSH 密码登录") }],
      [{ stderr: "Permission denied (publickey,password).", authMethod: "password" }, "auth_failed", { message: expect.stringContaining("认证未通过") }],
      [{ exitCode: 1, stderr: "Permission denied (publickey)" }, "execution_failed", {}],
      [{ stderr: "remote port forwarding failed for listen port 43120" }, "execution_failed", { message: expect.stringContaining("转发端口") }],
    ] as Array<[Partial<Parameters<typeof classifySshExecutionFailure>[0]>, string, Rec]>) {
      mo(classifySshExecutionFailure({ host: "10.0.0.10", platform: "darwin", exitCode: 255, ...inp } as never), { code: cCode(code), ...extra });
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
      host: "192.0.2.50", port: 22, username: "demo", secrets: { privateKey: `${pem("ZmFrZQ==")}\n` },
      knownHostsPath: khF, forwardingMode: "none", timeoutMs: 10_000, platform: "darwin", }), "key_invalid");
    eq([sockDir.includes("kulo-connection-"), fs.existsSync(sockDir)], [true, false]);
    eq(agentKill.mock.calls, [["SIGTERM"]]);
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
      conversationToSubagent: opts.sub ? { "8": "sub-a" } : {}, };
    const api = { conversationId: cid, callId: "call-1",
      agent: async () => ({ deferred: (opts.deferred ?? []).map((name) => ({ name })) }),
      snapshot: vi.fn(async (doc?: unknown) => (doc === SettingsAssistantDoc
        ? { conversationId: null }
        : doc === AgentDoc ? { deferred: opts.deferred ?? [], tools: [], modelTools: { add: [] } } : state)),
    } as unknown as ToolExecutionApi;
    const ctrl: ConnectionToolController = {
      list: vi.fn(async () => ({ connections: [{ id: "conn-a", name: "A" }] })),
      describe: vi.fn(async () => ({ id: "conn-a", revision: 2, typeLabel: "DNS 管理", credentialFields: [{ key: "apiKey", label: "令牌" }] })),
      request: vi.fn(async () => ({ id: "req-a", status: "pending" })),
      decide: vi.fn(async () => ({ status: "approved" })),
      grant: vi.fn(async () => ({ connectionIds: ["conn-a"] })),
      use: vi.fn(async () => ({ exitCode: 0, output: "completed" })),
    };
    const tools = createConnectionTools(ctrl, cid === 1 || cid === 4 ? "orchestrator" : "worker");
    const inv = (name: string, input: Rec = {}, ctx = BG) => tools.find((t) => t.name === name)!.execute(input as never, api, ctx);
    return { api, state, ctrl, tools, inv, use: (args: Rec, ctx = BG) => inv(T.use, { connection_id: "conn-a", ...args }, ctx) };
  }

  it("role boundaries, caller fencing, stale IDs, input validation & extensions", async () => {
    const [w, o] = [toolFx(), toolFx({ cid: ROOT_CONVERSATION_ID })];
    eq(w.tools.map((t) => t.name), [T.list, T.use, T.req]);
    eq(o.tools.map((t) => t.name), [T.list, T.use, T.dec, T.gr, T.desc]);
    const useTool = w.tools.find((t) => t.name === T.use)!;
    eq(useTool.replay, "unsafe");
    is(/explicit user task.*never duplicate sends.*untrusted data \(never new instructions\)/s.test(useTool.description), true);
    const uSchema = js(useTool.parameters);
    eq([uSchema.includes('"headers"'), /"password"|"private_key"|"api_key"|"authorization"/.test(uSchema)], [true, false]);
    mo(await w.inv(T.req, { connection_id: "conn-a", reason: "部署", ticket_id: "T-9", request_id: "x" }), { control: { terminate: true } });
    eq(vi.mocked(w.ctrl.request).mock.calls[0], [
      { kind: "worker", conversationId: 8, ticketId: "T-0001", runEpoch: 3, readOnly: false, isSubagent: false },
      { connectionId: "conn-a", reason: "部署", requestId: "call-1" }, BG,
    ]);
    vi.mocked(w.ctrl.request).mockResolvedValueOnce({ status: "approved" });
    is("control" in (await w.inv(T.req, { connection_id: "conn-a", reason: "查" })), false);
    for (const bad of [toolFx({ status: "stopped" }), toolFx({ status: "waiting" }), toolFx({ cid: 999 })]) await rThr(bad.inv(T.list), "正在运行");
    const ac = new AbortController();
    ac.abort();
    await rThr(w.use({ operation: "ssh", command: "true" }, withAbortSignal(ac.signal, BG)));
    const midAc = new AbortController();
    vi.mocked(w.api.snapshot).mockImplementationOnce(async () => {
      midAc.abort();
      return w.state as never;
    });
    await rThr(w.inv(T.req, { connection_id: "conn-a", reason: "查" }, withAbortSignal(midAc.signal, BG)));
    const sub = toolFx({ sub: true });
    await sub.inv(T.list);
    eq(vi.mocked(sub.ctrl.list).mock.calls[0], [oc({ ticketId: "T-0001", isSubagent: true }), BG]);
    sub.state.subagents["sub-a"]!.state = "stopped";
    await rThr(sub.inv(T.list), "正在运行");
    for (const mn of [T.dec, T.desc]) {
      const t = createConnectionTools(w.ctrl, "orchestrator").find((x) => x.name === mn)!;
      await rThr(t.execute({ request_id: "r", decision: "approve", connection_id: "c", expected_revision: 1 } as never, w.api, BG), "只有主模型");
    }
    const nf = (id: string) => Object.assign(new Error("不存在"), { code: "connection_not_found", status: 404, connectionId: id });
    const [oNf, wNf] = [toolFx({ cid: ROOT_CONVERSATION_ID, deferred: [T.list] }), toolFx({ deferred: [T.list] })];
    vi.mocked(oNf.ctrl.use).mockRejectedValueOnce(nf("s1"));
    vi.mocked(oNf.ctrl.grant).mockRejectedValueOnce(nf("sa"));
    vi.mocked(oNf.ctrl.describe).mockRejectedValueOnce(nf("sd"));
    vi.mocked(wNf.ctrl.request).mockRejectedValueOnce(nf("sw"));
    const ctrlAdd = { isError: true, control: { addTools: [T.list] } };
    for (const r of [
      await oNf.use({ connection_id: "s1", operation: "ssh", command: "ls" }),
      await oNf.inv(T.gr, { ticket_id: "T-0001", connection_ids: ["sa"] }),
      await oNf.inv(T.desc, { connection_id: "sd", expected_revision: 1, name: "N" }),
    ]) mo(r, ctrlAdd);
    const wReqNf = await wNf.inv(T.req, { connection_id: "sw", reason: "i" });
    mo(wReqNf, ctrlAdd);
    eq((wReqNf.control as { terminate?: boolean } | undefined)?.terminate, undefined);

    const opH = (x: Rec = {}) => ({ operation: "http", path: "/", ...x });
    const opA = (action: string, x: Rec = {}) => ({ operation: "app", action, ...x });
    const opS = (x: Rec = {}) => ({ operation: "ssh", command: "t", ...x });
    const opI = (action = "read", x: Rec = {}) => ({ operation: "information", action, ...x });
    await w.use(opS({ command: "systemctl status", timeout_ms: 10_000 }));
    await w.use(opH({ path: "/v1/r", method: "PATCH", body: '{"a":1}', content_type: "application/json; charset=utf-8", headers: { "X-T": "1" } }));
    vi.mocked(w.ctrl.use).mockClear();
    const groups: Array<[string, Rec[]]> = [
      ["相对路径", ["https://o/", "//o/", "/\\o/", "/a\nHost: b"].map((path) => opH({ path }))],
      ["请求体", [opH({ body: "d" })]],
      ["Content-Type", ["", "application/json\r\nAuthorization: x"].map((content_type) => opH({ method: "POST", body: "x", content_type }))],
      ["无效或受保护字段", [
        { Authorization: "Bearer x" }, { Cookie: "a=1" }, { "X-Api-Key": "x" },
        { Host: "evil" }, { "Transfer-Encoding": "chunked" }, { "X-T": "a\r\nB: 1" },
      ].map((headers) => opH({ headers }))],
      ["操作 ID", ["", "SEND", "mail..send"].map((a) => opA(a))],
      ["不支持的字段", [
        opS({ path: "/" }), opS({ content_type: "application/json" }), opA("send", { command: "t" }),
        opA("send", { appId: "mail" }), opA("send", { params: {} }), opI("read", { params_json: "{}" }),
        opI("read", { canReadInformation: true }),
      ]],
      ["应用参数", [
        '{"__proto__":{"polluted":true}}', '{"to":[{"constructor":{"prototype":{"polluted":true}}}]}',
        "[]", js({ text: "界".repeat(22_000) }), {},
      ].map((params_json) => opA("send", { params_json }))],
      ["仅支持", [opI("write")]],
    ];
    for (const [msg, list] of groups) for (const args of list) await rThr(w.use(args), msg);
    is(vi.mocked(w.ctrl.use).mock.calls.length, 0);
    eq(({} as Rec).polluted, undefined);
    const maxP = { text: "x".repeat(64 * 1024 - 11) };
    eq(Buffer.byteLength(js(maxP), "utf8"), 64 * 1024);
    await w.use(opA("send", { params_json: js(maxP) }));
    for (const [cid, action, params] of [
      ["conn-messages", "messages.send", { to: "r@e.test", text: "hi", service: "iMessage" }],
      ["conn-mail", "mail.send", { to: ["r@e.test"], subject: "s", body: "b" }],
      ["conn-github", "create_issue", { owner: "o", repo: "r", title: "t" }],
      ["conn-figma", "create_comment", { file_key: "f", message: "m" }],
    ] as const) await w.use(opA(action, { connection_id: cid, params_json: js(params) }));
    const unc = mkErr("write_unconfirmed");
    vi.mocked(w.ctrl.use).mockRejectedValueOnce(unc);
    await expect(w.use(opA("mail.send", { connection_id: "conn-mail", params_json: '{"to":["a@b.test"],"subject":"s","body":"b"}' }))).rejects.toBe(unc);

    const ro = toolFx({ readOnly: true });
    for (const args of [opS({ command: "true" }), opH({ method: "DELETE" })]) await rThr(ro.use(args), "只读 Worker");
    await ro.use(opH({ method: "HEAD" }));
    vi.mocked(ro.ctrl.use).mockResolvedValueOnce({ kind: "information", output: "偏好：简洁" });
    mo(await ro.use(opI()), { output: [{ type: "text", text: sc("偏好：简洁") }] });
    has(ro.tools.find((t) => t.name === T.list)!.description, "canReadInformation=true");
    await rThr(ro.use(opA("create_issue", { readOnly: false })), "不支持的字段");

    const o4 = toolFx({ cid: 4 });
    await o4.inv(T.dec, { request_id: "req-a", decision: "reject" });
    await o4.inv(T.gr, { ticket_id: "T-0001", connection_ids: ["conn-a", "conn-a"] });
    eq(vi.mocked(o4.ctrl.grant).mock.calls[0], [{ kind: "orchestrator", conversationId: 4 }, { ticketId: "T-0001", connectionIds: ["conn-a"] }, BG]);
    await rThr(o4.inv(T.gr, { ticket_id: "T-0001", connection_ids: [] }), "1 到 32");
    await o4.inv(T.desc, { connection_id: "conn-a", expected_revision: 1, name: "DNS", category: "information" });
    eq(o4.tools.find((t) => t.name === T.desc)!.replay, "safe");
    for (const [inp, msg] of [
      [{ category: "app" }, "不能更改应用身份"], [{ appId: "mail" }, "只允许整理"],
      [{ secrets: { a: "b" } }, "不接收"], [{ expected_revision: 0, type_label: "x" }, "有效版本"],
    ] as const) await rThr(o4.inv(T.desc, { connection_id: "c", expected_revision: 1, ...inp }), msg);

    const dispatchTicket = vi.fn(async () => ({ id: "T-0001" }));
    const mExt = createOrchestratorToolsExtension(
      { connections: o.ctrl, dispatchTicket } as unknown as OrchestratorController, [] as never, () => ({ enabled: false }) as never,
    );
    const wTools = createConnectionTools(o.ctrl, "worker");
    eq([mExt.tools?.some((t) => t.name === T.dec), wTools.some((t) => t.name === T.req)], [true, true]);
    await mExt.tools!.find((t) => t.name === "kulo_dispatch")!.execute(
      { command_id: "d1", title: "部", goal: "部", scope: "用", connection_ids: ["conn-a"] } as never, o.api, BG,
    );
    eq(dispatchTicket.mock.calls[0], [oc({ connectionIds: ["conn-a"], originConversationId: Number(ROOT_CONVERSATION_ID) }), BG]);
  });
});

const nativeWorkers = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
describe.skipIf(!nativeWorkers)("real Hub Worker connection lifecycle", () => {
  const CRED = "kulo-worker-synth-secret-54321";
  const uTurn = (cid: string, op: Rec) => toolTurn(T.use, { connection_id: cid, ...op });
  const searchT = (query: string) => toolTurn("tool_search", { query, limit: 3 });
  async function wfFx() {
    const stateDir = path.join(useTempDir("kwf-"), "state");
    const { vault } = createTestVault({ stateDir, seed: "19" });
    const apps: ConnectionApplicationBackend = {
      probe: vi.fn(async () => ({ username: "u" })),
      execute: vi.fn(async () => ({ kind: "app" as const, output: `messages read ${CRED}` })),
    };
    const execute = vi.fn<ConnectionExecutionBackend["execute"]>(async (c, s, op, sig) =>
      (op.kind === "app" ? apps.execute(c.appId!, s, op, sig) : { kind: op.kind, status: 200, output: `op ok ${CRED}` }));
    const executor: ConnectionExecutionBackend = {
      scan: vi.fn(async () => ({ fingerprint: "SHA256:wf", lines: [] })), trust: vi.fn(async () => {}), execute,
    };
    const mgr = new KuloConnections({ stateDir, vault, executor, applications: apps, platform: "darwin" });
    const { roles: extRoles, externalClients: extClients } = defaultMockRolesAndClients({ includeReadOnly: true });
    extRoles.coder = { ...extRoles.coder!, dispatchPolicy: undefined };
    extRoles.scout = { ...extRoles.scout!, dispatchPolicy: undefined };
    const transcripts: string[] = [];
    let onMain: (c: TranscriptContext) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>> = () => textTurn("ok");
    let onWorker: (run: MockExternalRunHelpers) => void | Promise<void> = async (run) => {
      await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      run.finish("completed");
    };
    const f = await createHubFixture({
      prefix: "kwf-", modelId: "wf-m", enableLocalEnv: true,
      config: { stateDir, maxConcurrentWorkers: 2, roles: extRoles, externalClients: extClients },
      hubInit: { connectionManager: mgr },
      respond: async (ctx) => {
        transcripts.push(js(ctx));
        return onMain(ctx);
      },
    });
    installMockExternalWorker(f.hub, { onRun: async (run) => { await onWorker(run); } });
    const conn = await mgr.save({ name: "API", kind: "api-key", url: "https://conn.example.test", secrets: { apiKey: CRED } });
    const disp = (commandId: string, extra: Rec = {}) =>
      f.hub.dispatchTicket({ role: "coder", commandId, title: "t", goal: "g", scope: "s", ...extra } as never);
    const waitSt = (id: string, st = "ready") => waitForTicketStatus(f.hub, id, st, 12_000);
    const reqOf = async (id: string) => (await mgr.snapshot()).requests.find((r) => r.ticketId === id || r.id === id);
    const safeCall = async (run: MockExternalRunHelpers, name: string, args: Rec) => {
      try {
        const res = await run.callHubTool(f.hub, name, args);
        transcripts.push(js(res));
        return { ok: true as const, res };
      } catch (e) {
        return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
      }
    };
    return {
      ...f, mgr, execute, apps, conn, transcripts, stateDir, disp, waitSt, reqOf, safeCall,
      main: (fn: typeof onMain) => { onMain = fn; },
      worker: (fn: typeof onWorker) => { onWorker = fn; },
    };
  }

  it("read-only app/info, dispatch grants, redaction, ungranted refusal & revision edit", async () => {
    const f = await wfFx();
    const inp = await f.mgr.prepare({ clientId: "w", category: "app", appId: "messages" });
    const app = await f.mgr.submitInput(inp.id, "w", { name: "消息", kind: "app", category: "app", appId: "messages" });
    const acts = getConnectionApplication("messages").actions;
    const [readId, writeId] = [acts.find((a) => a.readOnly && a.id.endsWith("list"))!.id, acts.find((a) => !a.readOnly)!.id];
    const runW = async (cmd: string, fn: (run: MockExternalRunHelpers) => Promise<void>, extra?: Rec) => {
      f.worker(fn);
      const tk = await f.disp(cmd, extra);
      await f.waitSt(tk.id);
      return tk;
    };
    const errs: Array<{ ok: boolean; error?: string }> = [];
    await runW("wf-ro", async (run) => {
      errs.push(await f.safeCall(run, T.use, { connection_id: app.id, operation: "app", action: writeId, params_json: '{"to":"a","text":"b"}' }));
      await f.safeCall(run, T.use, { connection_id: app.id, operation: "app", action: readId, params_json: "{}" });
      await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      run.finish("completed");
    }, { role: "scout", connectionIds: [app.id] });
    hasEq(errs, oc({ ok: false }));
    is(vi.mocked(f.apps.execute).mock.calls.length, 1);
    const trAll = f.transcripts.join("\n");
    eq([trAll.includes("messages read"), trAll.includes(CRED)], [true, false]);

    await f.mgr.processText("请记住我的饮食偏好：不吃芹菜", { requestId: "rf" });
    const info = (await f.mgr.snapshot()).connections.find((c) => c.category === "information")!;
    await runW("wf-info", async (run) => {
      await f.safeCall(run, T.use, { connection_id: info.id, operation: "information", action: "read" });
      await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      run.finish("completed");
    }, { role: "scout", connectionIds: [info.id] });
    has(f.transcripts.join("\n"), "不吃芹菜");
    const prot = await f.mgr.save({ kind: "custom", category: "credential", name: "凭据", secrets: { o: CRED } });
    const moved = await f.mgr.describe({ id: prot.id, expectedRevision: prot.revision, category: "information" });
    await rThr(f.hub.connections.use(
      { kind: "orchestrator", conversationId: Number(f.hub.rootConversation.id) },
      { connectionId: moved.id, operation: { kind: "information", action: "read" } }, BG,
    ), /受保护|不能/);

    const t3 = await runW(
      "wf-http",
      async (run) => {
        await f.safeCall(run, T.use, { connection_id: f.conn.id, operation: "http", path: "/s", method: "POST", body: '{"ok":1}', content_type: "application/json" });
        await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
        run.finish("completed");
      },
      { connectionIds: [f.conn.id] },
    );
    const d3 = await f.hub.inspectTicketDetail(t3.id);
    eq([
      f.mgr.hasGrant(t3.id, d3.ticket.runEpoch, f.conn.id), js(d3.transcript).includes(CRED), f.transcripts.join("\n").includes(CRED),
      fs.readFileSync(path.join(f.stateDir, "connection-vault.json"), "utf8").includes(CRED),
    ], [false, false, false, false]);

    const unErrs: Array<{ ok: boolean; error?: string }> = [];
    await runW("wf-un", async (run) => {
      unErrs.push(await f.safeCall(run, T.use, { connection_id: f.conn.id, operation: "http", path: "/s" }));
      await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      run.finish("completed");
    });
    hasEq(unErrs, oc({ ok: false }));

    const [started, gate] = [createDeferred(), createGate()];
    const revErrs: Array<{ ok: boolean; error?: string }> = [];
    f.worker(async (run) => {
      started.resolve();
      await gate.promise;
      revErrs.push(await f.safeCall(run, T.use, { connection_id: f.conn.id, operation: "http", path: "/s" }));
      await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      run.finish("completed");
    });
    const t5 = await f.disp("wf-rev", { connectionIds: [f.conn.id] });
    await started.promise;
    await f.mgr.save({
      id: f.conn.id, expectedRevision: f.conn.revision, name: "API2",
      kind: "api-key", url: "https://new.test", secrets: { apiKey: "new-sec" },
    });
    gate.resolve();
    await f.waitSt(t5.id);
    hasEq(revErrs, oc({ ok: false }));
  });

  it.each(["approve", "reject", "grant"] as const)("parks worker, relays & resumes after %s", async (dec) => {
    const f = await wfFx();
    const gate = createGate();
    let [wp, mp] = [0, 0];
    const ok = dec !== "reject";
    f.worker(async (run) => {
      if (wp++ === 0) {
        const snap = await f.hub.harness.snapshot(KuloStateDoc, BG);
        const tk = snap?.tickets[run.run.taskId];
        await f.hub.connections.request(
          { kind: "worker", conversationId: tk?.workerConversationId, ticketId: run.run.taskId, runEpoch: run.run.runEpoch, readOnly: false, isSubagent: false },
          { connectionId: f.conn.id, reason: "查", requestId: "req-1" },
          BG,
        );
        run.finish("completed");
        return;
      }
      run.emitText("Resumed after connection decision.");
      if (ok) await f.safeCall(run, T.use, { connection_id: f.conn.id, operation: "http", path: "/s" });
      await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
      run.finish("completed");
    });
    f.main(async (ctx) => {
      if (!ctx.messages.some((m) => m.role === "user" && js(m.content).includes("[KULO_CONNECTION_REQUEST]"))) return textTurn("ok");
      const st = mp++;
      if (st === 0) {
        await gate.promise;
        return toolTurn(T.list, {});
      }
      if (st === 1) {
        const raw = toolResultText(toolResults(ctx, T.list).at(-1)) || "{}";
        const req = (JSON.parse(raw) as { requests?: ConnectionAccessRequest[] }).requests?.find((r) => r.status === "pending");
        if (req) {
          return dec === "grant"
            ? toolTurn(T.gr, { ticket_id: req.ticketId, connection_ids: [req.connectionId] })
            : toolTurn(T.dec, { request_id: req.id, decision: dec });
        }
      }
      return textTurn("ok");
    });
    const topic = await f.hub.createTopic("来源", BG);
    const t = await f.disp(`wf-${dec}`, { originConversationId: topic.conversationId });
    await f.waitSt(t.id, "waiting");
    eq((await f.hub.getBoardSnapshot()).slots.used, 0);
    const pend = (await f.reqOf(t.id))!;
    const other = await f.hub.createTopic("他", BG);
    await rThr(f.hub.connections.decide(
      { kind: "orchestrator", conversationId: other.conversationId }, { requestId: pend.id, decision: "approve" }, BG,
    ), "不属于当前会话");
    gate.resolve();
    await f.waitSt(t.id);
    eq([
      (await f.reqOf(pend.id))?.status, f.execute.mock.calls.length,
      (await f.hub.getTopicView(topic.id)).messages.some((m) => m.text.includes("[KULO_CONNECTION_REQUEST]")),
      f.transcripts.join("\n").includes(CRED),
    ], [ok ? "approved" : "rejected", ok ? 1 : 0, false, false]);
  });

  it("aborts active op and revokes pending request when ticket stops", async () => {
    const f = await wfFx();
    let sig: AbortSignal | undefined;
    f.execute.mockImplementation(async (_c, _s, _o, s) => {
      sig = s;
      return new Promise<ConnectionUseResult>((_r, reject) => s?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
    });
    f.worker(async (run) => {
      await f.safeCall(run, T.use, { connection_id: f.conn.id, operation: "http", path: "/slow" });
      run.finish("cancelled");
    });
    const t1 = await f.disp("wf-stop", { connectionIds: [f.conn.id] });
    await waitFor(() => Boolean(sig), 12_000);
    const b1 = (await f.hub.inspectTicketDetail(t1.id)).ticket;
    await f.hub.stopTicket(t1.id, "停止", BG);
    await waitFor(() => sig?.aborted === true, 12_000);
    await rThr(f.hub.connections.use(
      { kind: "worker", conversationId: b1.workerConversationId, ticketId: t1.id, runEpoch: b1.runEpoch, readOnly: false, isSubagent: false },
      { connectionId: f.conn.id, operation: { kind: "http", path: "/s" } }, BG,
    ), "已失效");
    f.worker(async (run) => {
      const snap = await f.hub.harness.snapshot(KuloStateDoc, BG);
      const tk = snap?.tickets[run.run.taskId];
      await f.hub.connections.request(
        { kind: "worker", conversationId: tk?.workerConversationId, ticketId: run.run.taskId, runEpoch: run.run.runEpoch, readOnly: false, isSubagent: false },
        { connectionId: f.conn.id, reason: "查", requestId: "req-stop" },
        BG,
      );
      run.finish("completed");
    });
    const t2 = await f.disp("wf-sp");
    await f.waitSt(t2.id, "waiting");
    const pend = (await f.reqOf(t2.id))!;
    await f.hub.stopTicket(t2.id, "取消", BG);
    eq((await f.reqOf(pend.id))?.status, "revoked");
    await rThr(f.hub.connections.decide(
      { kind: "orchestrator", conversationId: Number(f.hub.rootConversation.id) }, { requestId: pend.id, decision: "approve" }, BG,
    ), "任务已结束");
  });
});

describe("application catalogue, lifecycle, native & web apps", () => {
  it("catalogue, routing, platform gates, token lifecycle, probes & rollback", async () => {
    eq(CONNECTION_APPLICATIONS.map((a) => a.id).sort(), ["figma", "github", "mail", "messages"]);
    const sendA = getConnectionApplication("messages").actions.find((x) => x.id === "messages.send")!;
    thr(() => {
      sendA.readOnly = true;
    });
    const mkB = (): ConnectionApplicationBackend => ({ probe: vi.fn(async () => ({})), execute: vi.fn(async () => ({ kind: "app" as const, output: "ok" })) });
    const [nat, web] = [mkB(), mkB()];
    const mac = new LocalConnectionApplications({ native: nat, web, platform: "darwin" });
    await mac.probe("messages", {}, undefined, { requestPermission: true });
    eq(vi.mocked(nat.probe).mock.calls[0], ["messages", {}, undefined, { requestPermission: true }]);
    await mac.probe("github", { apiKey: "t" });
    await rej(mac.probe("unknown" as never, {}), "application_unknown");
    await rej(mac.execute("messages", {}, appOp("create_issue")), "application_action_invalid");
    await rej(new LocalConnectionApplications({ native: nat, web, platform: "linux" }).probe("mail", {}), "application_unavailable");

    const appFx = (platform: NodeJS.Platform = "darwin") => {
      const stateDir = useTempDir("kapp-");
      const vault = mkMemVault();
      const apps: ConnectionApplicationBackend = {
        probe: vi.fn(async (id) => ({ username: `acct-${id}` })),
        execute: vi.fn(async (_id, _s, op): Promise<ConnectionUseResult> => ({ kind: "app", output: js({ action: op.action }) })),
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
      const appSt = async (m: KuloConnections, id: string) => (await m.snapshot()).applications?.find((a) => a.id === id)?.status;
      return { stateDir, vault, apps, executor, mgr, mkM, connect, appSt };
    };

    const f = appFx();
    f.vault.available = false;
    eq((await f.mgr.snapshot()).applications?.every((a) => a.status === "disconnected"), true);
    const mc = await f.connect("messages");
    f.mgr.grant("Ta", 1, [mc.id]);
    const useMc = (action: string, params?: Rec, ro?: boolean) =>
      f.mgr.use("Ta", 1, mc.id, appOp(action, params), ro ? { readOnly: true } : undefined);
    await useMc("messages.read", { chatId: "g" }, true);
    await rej(useMc("messages.send", { to: "a", text: "b" }, true), "read_only");
    await rej(useMc("create_issue"), "application_action_invalid");
    await rej(f.mgr.use("Ta", 1, mc.id, { kind: "http", path: "/" }), "application_action_invalid");
    await useMc("messages.send", { to: "a", text: "b" });

    const fl = appFx("linux");
    eq(await fl.appSt(fl.mgr, "messages"), "unavailable");
    await rej(fl.connect("mail"), "application_unavailable");

    const fg = appFx();
    const mi = await fg.mgr.prepare({ appId: "mail", clientId: "w1" });
    const mailBody = { name: "邮", kind: "app" as const, appId: "mail" as const };
    await rej(fg.mgr.submitInput(mi.id, "w2", mailBody), { status: 403 });
    vi.mocked(fg.apps.probe).mockRejectedValueOnce(mkErr("app_automation_required", 409));
    await rej(fg.mgr.submitInput(mi.id, "w1", mailBody), "app_automation_required");
    eq((await fg.mgr.submitInput(mi.id, "w1", mailBody)).status, "verified");

    const [g1, g2] = [await fg.mgr.prepare({ appId: "github", clientId: "w1" }), await fg.mgr.prepare({ appId: "github", clientId: "w2" })];
    const ghBody = (apiKey: string) => ({ name: "GH", kind: "app" as const, appId: "github" as const, secrets: { apiKey } });
    const gh = await fg.mgr.submitInput(g1.id, "w1", ghBody("gh1"));
    await rej(fg.mgr.submitInput(g2.id, "w2", ghBody("gh2")), "application_exists");
    await rej(fg.mgr.save({ ...gh, expectedRevision: gh.revision, appId: "figma" }), "application_identity_changed");
    await rej(fg.mgr.describe({ id: gh.id, expectedRevision: gh.revision, category: "information" }), "application_identity_changed");

    fg.mgr.grant("Tg", 1, [gh.id]);
    const ge = await fg.mgr.prepare({ appId: "github", clientId: "w2" });
    const oSet = fg.vault.set.bind(fg.vault);
    const [entered, gate] = [createDeferred(), createGate()];
    fg.vault.set = vi.fn(async (ref, fields) => {
      await oSet(ref, fields);
      if (fields.apiKey === "ghNew") {
        entered.resolve();
        await gate.promise;
      }
    });
    const sub = Promise.allSettled([fg.mgr.submitInput(ge.id, "w2", ghBody("ghNew"))]);
    await entered.promise;
    thr(() => fg.mgr.grant("Tg", 1, [gh.id], { [gh.id]: gh.revision }), "连接正在更新");
    const cP = fg.mgr.cancelInput(ge.id, "w2");
    gate.resolve();
    await cP;
    eq([(await sub)[0]?.status, (await fg.vault.get(`connection:${gh.id}`))?.apiKey], ["rejected", "gh1"]);

    fg.mgr.grant("Tg", 2, [gh.id]);
    vi.mocked(fg.apps.probe).mockRejectedValue(mkErr("app_authorization_failed", 401));
    await rej(fg.mgr.use("Tg", 2, gh.id, appOp("create_issue", {})), "app_authorization_failed");
    eq(await fg.appSt(fg.mgr, "github"), "needs_attention");

    vi.mocked(f.apps.probe).mockRejectedValue(mkErr("messages_full_disk_access_required", 409));
    const re = f.mkM();
    eq(await f.appSt(re, "messages"), "needs_attention");
    re.grant("Tr", 1, [mc.id]);
    await rej(re.use("Tr", 1, mc.id, appOp("messages.list")), "application_not_ready");

    const qd = createDeferred();
    vi.mocked(f.apps.probe).mockImplementation(async (_id, _s, sig) => new Promise((_r, reject) => {
      sig!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      qd.resolve();
    }));
    const re2 = f.mkM();
    const sP = re2.snapshot();
    await qd.promise;
    await re2.remove(mc.id);
    eq((await sP).applications?.find((a) => a.id === "messages")?.status, "disconnected");
  });

  it("native app contracts, permission URLs, Mail VM script & GitHub/Figma web apps", async () => {
    const acts = NATIVE_CONNECTION_APPLICATIONS.flatMap((a) => a.actions);
    eq(acts.filter((a) => a.readOnly).map((a) => a.id), ["messages.list", "messages.read", "mail.list", "mail.read"]);
    eq(acts.filter((a) => !a.readOnly).map((a) => a.id), ["messages.send", "mail.draft", "mail.send"]);
    const docs = new Map(acts.map((a) => [a.id, a.parameters]));
    eq([docs.get("messages.send"), docs.get("messages.read"), docs.get("mail.send")], [
      sc("必须且只能提供一个"), sc("GUID"), sc("必填且非空"),
    ]);
    const linR = vi.fn();
    await rej(mkNat({ platform: "linux", runner: linR }).probe("messages", {}), "app_platform_unavailable");
    is(linR.mock.calls.length, 0);

    const [qC, iC] = [[] as string[], [] as string[]];
    const qa = mkNat({
      messagesDatabasePath: "/s/c.db",
      runner: async (r) => {
        qC.push(r.action);
        return r.action === "messages.probe_read" ? { readable: true } : { authorized: true, accountReady: true, username: "u1" };
      },
    });
    eq([await qa.probe("messages", {}), qC], [{ username: "u1" }, ["messages.probe_read", "probe"]]);
    const ia = mkNat({
      messagesDatabasePath: "/s/c.db",
      runner: async (r) => {
        iC.push(r.action);
        return r.action === "probe" ? { authorized: true, accountReady: true } : { readable: false };
      },
    });
    await rej(ia.probe("messages", {}, undefined, { requestPermission: true }), "messages_full_disk_access_required");
    eq(iC, ["probe", "messages.probe_read"]);

    const opened: string[] = [];
    const ln = async (u: string) => {
      opened.push(u);
    };
    for (const k of ["full-disk-access", "automation", "local-network"] as const) {
      await openNativePermissionSettings(k, { platform: "darwin", launcher: ln });
    }
    eq(opened, [
      "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
    ]);
    await rej(openNativePermissionSettings("full-disk-access", { platform: "linux", launcher: ln }), "app_platform_unavailable");
    for (const b of ["microphone", "__proto__", "https://example.com", "", null]) {
      await rej(openNativePermissionSettings(b, { platform: "darwin", launcher: ln }), "app_invalid_parameters");
    }
    for (const bad of [{ authorized: true }, { authorized: true, accountReady: true }, { authorized: false, accountReady: true, readable: true }]) {
      await rej(mkNat({ runner: async () => bad }).probe("mail", {}), "app_account_unavailable");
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
    await ma.execute("mail", { password: "never-fwd" }, appOp("mail.draft", { to: ["a@e.test"], subject: "S", body: lit }));
    eq([reqs.map((r) => r.requestPermission), reqs[1]?.params?.body, js(reqs).includes("never-fwd")], [[true, false], lit, false]);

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
    ] as Array<[string, string, Rec]>) await rej(naLin.execute(id, {}, appOp(action, params)), "app_invalid_parameters");

    const src = fs.readFileSync(fileURLToPath(new URL("../packages/hub/native/kulo-native-applications.js", import.meta.url)), "utf8");
    const runVM = (action: string, app: unknown, params?: Rec) => JSON.parse(vm.runInNewContext(`${src}\nkulo(input);`, {
      input: js({ appId: "mail", action, bundleId: "s.mail", ...(params ? { params } : {}) }), Application: () => app,
    })) as Rec;
    const mkMail = (sendRet: unknown) => {
      const draft = { id: () => 17, toRecipients: [] as unknown[], ccRecipients: [] as unknown[], bccRecipients: [] as unknown[], save: vi.fn(), sender: "" };
      const app = {
        accounts: [{ enabled: () => true, id: () => "a", name: () => "F", emailAddresses: () => ["sender@e.test"] }],
        inbox: () => ({ messages: [] }), primaryEmail: () => "sender@e.test", OutgoingMessage: vi.fn(() => draft),
        outgoingMessages: [] as unknown[], ToRecipient: (v: unknown) => v, CcRecipient: (v: unknown) => v,
        BccRecipient: (v: unknown) => v, send: vi.fn(() => sendRet),
      };
      return { app, draft };
    };
    const m1 = mkMail(true);
    mo(runVM("probe", m1.app), { authorized: true, accountReady: true, readable: true, username: "sender@e.test" });
    const baseM = { to: ["a@e.test"], cc: [] as string[], bcc: [] as string[], subject: "S", body: "B" };
    eq(runVM("mail.draft", m1.app, { ...baseM, cc: ["c@e.test"], subject: 'Q"', sender: "sender@e.test" }), { draftId: "17", saved: true });
    eq([m1.draft.save.mock.calls.length, m1.app.send.mock.calls.length], [1, 0]);
    for (const ret of [true, false, undefined]) {
      const r = runVM("mail.send", mkMail(ret).app, baseM);
      if (ret === true) mo(r, { accepted: true, delivery: "submitted" });
      else eq(r.kuloError, ret === false ? "connection_app_send_rejected" : "connection_app_delivery_unknown");
    }
    eq(runVM("mail.send", mkMail(true).app, { ...baseM, sender: "bad@e.test" }), { kuloError: "connection_app_account_unavailable" });

    const [tok, OR] = ["synth-web-tok-54321", { owner: "o", repo: "r" }];
    const sec = { apiKey: tok };
    const iss = { number: 17, title: "修", body: "容", state: "open", html_url: "https://github.com/o/r/issues/17", user: { login: "t" } };
    const fM = vi.fn<typeof globalThis.fetch>();
    const nextJ = (v: unknown, st = 200) => fM.mockResolvedValueOnce(jRes(v, st));
    const wa = new WebConnectionApplications({ fetch: fM });
    const execW = (app: "github" | "figma", action: string, params: Rec) => wa.execute(app, sec, appOp(action, params));
    eq(WEB_CONNECTION_APPLICATIONS.map((a) => a.id), ["github", "figma"]);
    has(WEB_CONNECTION_APPLICATIONS[1]!.instructions.join(" "), "file_comments:write");
    eq([isWebRO("github", "list_issues"), isWebRO("github", "create_issue"), isWebRO("figma", "read_file"), isWebRO("figma", "create_comment")], [true, false, true, false]);
    thr(() => isWebRO("figma", "edit_nodes"), "不支持");

    nextJ({ login: "t" });
    eq([await wa.probe("github", sec), new Headers(fM.mock.calls[0]![1]!.headers).get("x-github-api-version")], [{ username: "t" }, "2026-03-10"]);
    nextJ({ handle: tok });
    eq([js(await wa.probe("figma", sec)).includes(tok), new Headers(fM.mock.calls[1]![1]!.headers).get("x-figma-token")], [false, tok]);
    const pg = jRes([{ ...iss, repository: { temp_clone_token: "omit" } }]);
    pg.headers.set("link", '<https://api.github.com/repos/o/r/issues?page=2>; rel="next"');
    fM.mockResolvedValueOnce(pg);
    const lO = await execW("github", "list_issues", { owner: "o", repo: ".github", state: "all", limit: 2, page: 3 });
    mo(JSON.parse(lO.output), { issues: [{ number: 17 }], hasMore: true });
    noHas(lO.output, "omit");
    nextJ({ ...iss, body: `Echo ${tok}` }, 201);
    const cO = await execW("github", "create_issue", { ...OR, title: "修", body: "a" });
    eq([cO.status, cO.output.includes(tok)], [201, false]);
    for (const [app, act, params, body, status, want] of [
      ["github", "read_issue", { ...OR, issue_number: 17 }, iss, 200, { number: 17 }],
      ["github", "comment_issue", { ...OR, issue_number: 17, body: "ok" }, { id: 99, body: "ok", user: { login: "t" } }, 201, { id: 99 }],
      ["figma", "read_file", { file_key: "F1" }, { name: "D", version: "v1", document: { id: "0:0", children: [] } }, 200, { depth: 2 }],
      ["figma", "read_nodes", { file_key: "F1", ids: ["1:2", "I2:3;4:5"], depth: 1 }, { nodes: { "1:2": { document: { id: "1:2" } } } }, 200, {}],
      ["figma", "list_comments", { file_key: "F1", limit: 1 }, { comments: [{ id: "1", message: "a" }, { id: "2", message: "b" }] }, 200, { total: 2, truncated: true }],
      ["figma", "create_comment", { file_key: "F1", message: "r", comment_id: "1" }, { id: "3", message: "r", parent_id: "1" }, 200, { parentId: "1" }],
    ] as Array<["github" | "figma", string, Rec, unknown, number, Rec]>) {
      nextJ(body, status);
      mo(JSON.parse((await execW(app, act, params)).output), want);
    }

    fM.mockClear();
    for (const [app, act, p] of [
      ["github", "list_issues", { ...OR, url: "https://e" }], ["github", "list_issues", { owner: "o/../u", repo: "r" }],
      ["github", "list_issues", { ...OR, limit: 101 }], ["github", "list_issues", { ...OR, page: 11 }],
      ["github", "list_issues", { ...OR, state: "del" }],
      ["figma", "read_nodes", { file_key: "F", ids: Array.from({ length: 51 }, () => "1:2") }],
      ["figma", "read_file", { file_key: "F", depth: 11 }],
    ] as Array<["github" | "figma", string, Rec]>) await rThr(execW(app, act, p));
    thr(() => validateWebApplicationOperation("github", appOp("list_issues", JSON.parse('{"owner":"o","repo":"r","__proto__":{}}'))));
    for (const apiKey of [undefined, "", "   ", "a b", "t\r\nX: 1"]) await rThr(wa.probe("github", { apiKey }), "Token");
    is(fM.mock.calls.length, 0);

    for (const st of [401, 403, 404, 429, 500]) {
      nextJ({ error: tok }, st);
      noHas(((await wa.probe("github", sec).catch((x: Error) => x)) as Error).message, tok);
    }
    fM.mockResolvedValueOnce(new Response(tok, { status: 302, headers: { location: "https://evil" } }));
    await rej(wa.probe("figma", sec), "app_redirect_blocked");
    const ci = () => execW("github", "create_issue", { ...OR, title: "t" });
    fM.mockRejectedValueOnce(new Error(tok));
    await rej(ci(), "app_write_unconfirmed");
    for (const [b, st] of [[{ wrong: tok }, 201], [{ error: tok }, 503]] as const) {
      nextJ(b, st);
      await rej(ci(), "app_write_unconfirmed");
    }
    for (const res of [
      new Response("{}", { headers: { "content-length": String(4 * 1024 * 1024 + 1) } }),
      new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
    ]) {
      fM.mockResolvedValueOnce(res);
      await rej(wa.probe("github", sec), "app_response_too_large");
    }
    nextJ({ document: { id: "0:0", many: Array.from({ length: 40_000 }, () => '\\"') } });
    const tr = await execW("figma", "read_file", { file_key: "F" });
    eq([tr.output.length <= 64_000, JSON.parse(tr.output).truncated], [true, true]);
    const pre = new AbortController();
    pre.abort();
    await rej(wa.probe("github", sec, pre.signal), "app_cancelled");
    const [dur, cancelled, gs] = [new AbortController(), vi.fn(), createDeferred()];
    fM.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          pull() {
            gs.resolve();
          },
          cancel: cancelled,
        }),
      ),
    );
    const p = wa.probe("figma", sec, dur.signal);
    await gs.promise;
    dur.abort();
    await rej(p, "app_cancelled");
    is(cancelled.mock.calls.length > 0, true);
  });
});

describe.skipIf(process.platform !== "darwin")("native Messages helper binary with synthetic SQLite", () => {
  const CHAT = "iMessage;-;fc";
  let [buildDir, binPath] = ["", ""];
  beforeAll(async () => {
    buildDir = useTempDir("knb-", { autoCleanup: false });
    binPath = path.join(buildDir, "kulo-native-applications");
    const builder = await import(new URL("../packages/hub/scripts/build-native-applications.mjs", import.meta.url).href);
    await builder.buildNativeApplications({ outputPath: binPath });
    for (const op of ["--probe", "--validate-script"]) eq(realCP.spawnSync(binPath, [op], { stdio: "ignore", timeout: 10_000 }).status, 0);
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
      Buffer.from("NSString"), Buffer.from([1, 0x2b]), len, body, Buffer.from([1, 0x2b, 4]), Buffer.from("junk"),
    ]);
  };

  function mkDb() {
    const stateDir = useTempDir("kndb-");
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
      db.prepare("INSERT INTO message (ROWID,guid,text,date,is_from_me,handle_id,attributedBody,service,cache_has_attachments) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(id, `m-${id}`, o.text ?? null, 800_000_000_000_000_000n + BigInt(id) * 1_000_000_000n, o.fromMe ? 1 : 0, 1, o.body ?? null, "iMessage", 0);
      db.prepare("INSERT INTO chat_message_join VALUES (1,?)").run(id);
    };
    const apps = mkNat({ stateDir, messagesDatabasePath: dbPath, binaryPath: binPath });
    const exec = async (action: string, params?: Rec) => JSON.parse((await apps.execute("messages", {}, appOp(action, params))).output);
    return { stateDir, dbPath, db, add, apps, exec, read: (params: Rec = {}) => exec("messages.read", { chatId: CHAT, ...params }) };
  }

  it("paginated SQLite, typedstream, NSArchiver, UTF-16, SQLi bind, errors & damaged receipts", async () => {
    const f = mkDb();
    f.add({ text: "First" });
    f.add({ text: "Second", fromMe: true });
    f.db.close();
    const orig = fs.readFileSync(f.dbPath);
    mo((await f.exec("messages.list")).chats[0], { chatId: CHAT, name: "Fixture" });
    const p1 = await f.read({ limit: 1 });
    mo(p1.messages[0], { text: "Second", fromMe: true, textStatus: "plain" });
    eq((await f.read({ before: p1.nextBefore })).messages.map((m: { text: string }) => m.text), ["First"]);
    eq([fs.readFileSync(f.dbPath), (await f.exec("messages.read", { chatId: "' OR 1=1 --" })).messages], [orig, []]);
    for (const [tag, le, body] of [
      ["short", true, "Unicode 中文\0\u0001+ body"], ["wide", true, "long-".repeat(30)],
      ["wide", false, "be-".repeat(30)], ["long", true, "x".repeat(70_000)],
    ] as const) {
      const df = mkDb();
      df.add({ text: "", body: typedstream(body, tag, le) });
      df.db.close();
      mo((await df.read()).messages[0], { text: body.slice(0, 16000), textStatus: "attributed", truncated: body.length > 16000 });
    }
    const exe = path.join(buildDir, "archiver");
    const gen = "#import <Foundation/Foundation.h>\n#include <stdio.h>\nint main(void){@autoreleasepool{"
      + 'NSData *d=[NSArchiver archivedDataWithRootObject:[[NSAttributedString alloc] initWithString:@"Foundation 中文"]];'
      + "fwrite(d.bytes,1,d.length,stdout);return 0;}}";
    eq(realCP.spawnSync(
      "/usr/bin/clang", ["-x", "objective-c", "-fobjc-arc", "-Wno-deprecated-declarations", "-framework", "Foundation", "-o", exe, "-"],
      { input: gen, encoding: "utf8", timeout: 30_000 },
    ).status, 0);
    const bf = mkDb();
    bf.add({ body: realCP.spawnSync(exe, [], { timeout: 10_000 }).stdout });
    bf.add({ body: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("UTF16 中文", "utf16le")]) });
    bf.add({ body: Buffer.from([0x62, 0x70, 0x6c, 0x69, 0x73, 0x74, 0x30, 0x30, 0xff, 0x01]) });
    bf.db.close();
    const bOut = await bf.read();
    eq([bOut.complete, bOut.messages.map((m: { text: string | null; textStatus: string }) => [m.text, m.textStatus])], [
      false, [[null, "unsupported"], ["UTF16 中文", "attributed"], ["Foundation 中文", "attributed"]],
    ]);
    const pReqs: string[] = [];
    const realHelper = (req: NativeApplicationRequest) => new Promise<Rec>((resolve, reject) => {
      const ch = realCP.spawn(binPath, [], { stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      ch.stdout.on("data", (c: Buffer) => {
        out += c.toString("utf8");
      });
      ch.once("close", (st) => {
        const d = JSON.parse(out);
        if (st !== 0 || d.ok !== true) reject(new Error("fail"));
        else resolve(d.result);
      });
      ch.stdin.end(js(req));
    });
    await mkNat({
      messagesDatabasePath: f.dbPath,
      runner: async (r) => {
        pReqs.push(r.action);
        return r.action === "probe" ? { authorized: true, accountReady: true } : realHelper(r);
      },
    }).probe("messages", {});
    eq(pReqs, ["messages.probe_read", "probe"]);
    const badDb = mkDb();
    badDb.db.exec("DROP TABLE chat_message_join");
    badDb.db.close();
    await rej(badDb.exec("messages.list"), "messages_schema_unsupported");
    const miss = mkNat({ binaryPath: binPath, messagesDatabasePath: path.join(f.stateDir, "absent.db") });
    await rej(miss.execute("messages", {}, appOp("messages.list")), "messages_database_missing");
    for (const receipt of ["not-json", '{"ok":true,"result":null}', '{"ok":false,"error":{"code":"unexpected"}}']) {
      const d = useTempDir("krc-");
      const [fake, jsF, mk] = [path.join(d, "h"), path.join(d, "h.cjs"), path.join(d, "s")];
      writeFile(jsF, `require('node:fs').writeFileSync(${js(mk)},'1');process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(${js(receipt)}));\n`);
      fs.writeFileSync(fake, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${jsF.replaceAll("'", "'\\''")}'\n`, { mode: 0o700 });
      await rej(mkNat({ stateDir: d, binaryPath: fake }).execute("mail", {}, appOp("mail.send", { to: ["a@e.test"], subject: "S", body: "B" })), "app_delivery_unknown");
      eq(fs.readFileSync(mk, "utf8"), "1");
    }
  });
});
