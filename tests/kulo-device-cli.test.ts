import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import * as envMod from "@kulo/env";
import {
  extractDeviceJoinMatches as extractJoins, formatDeviceChatInvitation as fmtInvite,
  formatDeviceInstallerInstructions as fmtInst, mayContainDeviceInvitation as mayInvite,
  parseDeviceJoinInput as parseJoin, parseStandaloneDeviceInvitation as parseSolo,
  redactDeviceInvitationText as redactInvite, SENSITIVE_TEXT_REDACTION as REDACT,
  type DeviceSystemInfo, type EnvNodeDescriptor,
} from "@kulo/protocol";
import {
  findRunningDevicePeer, resolveChatConnection, runJoinedDeviceCommand as runCli,
  type DeviceLaunchDependencies,
} from "../packages/cli/src/device-launch.js";
import { DeviceConnectionError, DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { makeEnvDescriptor, makePeerConfig } from "./helpers/domain-fixtures.js";
import { createHubApiClient } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const cfg = makePeerConfig({
  deviceId: "joined-laptop", name: "Laptop", hubUrl: "https://main.example",
  envToken: "test-execution-only", clientToken: "test-device-client",
  rootDir: "/tmp/kulo-workspace", localPort: undefined,
});
const sysInfo: DeviceSystemInfo = {
  hostname: "System-Mac.local", platform: "darwin", arch: "arm64",
  release: "t", cpu: "t", memoryBytes: 8e9, ips: ["10.0.0.5"],
};
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const desc = (id: string, name: string, kind: EnvNodeDescriptor["kind"] = "reverse-ws") =>
  makeEnvDescriptor({ id, name, kind, platform: "darwin", arch: "arm64", rootDir: "/tmp", capabilities: ["fs"] });
afterEach(() => vi.restoreAllMocks());

const mkDeps = (over: Partial<DeviceLaunchDependencies> = {}): DeviceLaunchDependencies => ({
  readConfig: vi.fn(() => ({ ...cfg })), stage: vi.fn(async () => ({ ...cfg })), activate: vi.fn(),
  findRunning: vi.fn(async () => null), confirmRunning: vi.fn(async () => {}),
  start: vi.fn(async () => ({ url: "http://127.0.0.1:7788", close: vi.fn(async () => {}) })),
  runTui: vi.fn(async () => {}), openBrowser: vi.fn(async () => {}),
  registerShutdown: vi.fn(() => vi.fn()), log: vi.fn(), ...over,
});

function nameFix(opts: envMod.EnvManagerOptions = {}) {
  vi.spyOn(envMod, "collectDeviceSystemInfo").mockReturnValue(sysInfo);
  const dir = useTempDir("kulo-names-");
  const env = new envMod.EnvManager({
    enableLocal: false, localRootDir: dir,
    projectGrantFile: path.join(dir, "env-private", "project-grants.json"), ...opts,
  });
  registerCleanup(() => env.close());
  const reopen = (e = env) => new DeviceInterconnectionManager(dir, e);
  const mgr = reopen();
  const file = path.join(dir, "devices.json");
  const view = (id = "local", m = mgr) => m.view(7788, "http://127.0.0.1:7788", id);
  const devName = (id: string, m = mgr) => view("local", m).devices.find((d) => d.id === id)?.name;
  const envName = (id: string, e = env) => e.getEnvDescriptor(id)?.name;
  const saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
  return { dir, env, mgr, reopen, view, devName, envName, saved, file };
}

async function startWsEnv(env: envMod.EnvManager) {
  await env.start();
  const srv = await createMockHttpServer({});
  const wss = new WebSocketServer({ server: srv.server });
  wss.on("connection", (s) => env.handleEnvWebSocket(s));
  registerCleanup(() => new Promise<void>((r) => {
    for (const c of wss.clients) c.terminate();
    wss.close(() => r());
  }));
  return async (envId: string, token: string, name: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}`);
    await once(ws, "open");
    registerCleanup(() => ws.terminate());
    const reg = once(ws, "message");
    ws.send(JSON.stringify({
      type: "env.register", envId, token, name,
      platform: "darwin", arch: "arm64", rootDir: "/tmp", capabilities: ["fs", "bash"],
    }));
    await reg;
    return ws;
  };
}

describe("joined device CLI", () => {
  it("routes launch/open/join/TUI/chat credentials safely and enforces offline/active guards", async () => {
    const openHub = vi.fn();
    const d = mkDeps();
    if (!(await runCli("dev", ["--no-tui"], true, d))) openHub();
    expect(d.start).toHaveBeenCalledWith(cfg, undefined);
    expect([openHub.mock.calls.length, vi.mocked(d.readConfig).mock.calls.length, vi.mocked(d.runTui).mock.calls.length]).toEqual([0, 1, 0]);

    const dErr = mkDeps({ start: vi.fn().mockRejectedValue(new Error("主脑不可达")) });
    await expect(async () => {
      if (!(await runCli("dev", [], false, dErr))) openHub();
    }).rejects.toThrow("主脑不可达");
    expect(openHub).not.toHaveBeenCalled();

    const close = vi.fn(async () => {});
    const dTui = mkDeps({ start: vi.fn(async () => ({ url: "http://127.0.0.1:17792", close })) });
    await runCli("dev", [], true, dTui);
    const opts = vi.mocked(dTui.runTui).mock.calls[0]![0];
    await opts.onExit?.();
    await opts.onExit?.();
    expect([opts.wsUrl, opts.authToken, close.mock.calls.length]).toEqual(["ws://127.0.0.1:17792/ws/client", undefined, 1]);

    const dOpen = mkDeps({ findRunning: vi.fn(async () => ({ url: "http://127.0.0.1:7788" })) });
    await runCli("open", [], false, dOpen);
    expect(dOpen.openBrowser).toHaveBeenCalledWith("http://127.0.0.1:7788");
    expect([vi.mocked(dOpen.start).mock.calls.length, vi.mocked(dOpen.registerShutdown).mock.calls.length]).toEqual([0, 0]);

    const dJoin = mkDeps({ readConfig: vi.fn(() => null) });
    await runCli("join", ["--hub", cfg.hubUrl, "--invite", "one-use-test", "--root", "~/Projects", "--no-open"], false, dJoin);
    expect(dJoin.stage).toHaveBeenCalledWith({ hubUrl: cfg.hubUrl, inviteToken: "one-use-test", rootDir: "~/Projects" });
    expect([
      vi.mocked(dJoin.activate).mock.calls[0]?.[0], vi.mocked(dJoin.start).mock.calls[0],
      vi.mocked(dJoin.openBrowser).mock.calls.length, vi.mocked(dJoin.log).mock.calls.flat().join("\n").includes("one-use-test"),
    ]).toEqual([cfg, [cfg, undefined], 0, false]);

    const busy = mkDeps({ findRunning: vi.fn(async () => ({ url: "http://127.0.0.1:7788" })) });
    await expect(runCli("join", ["--hub", cfg.hubUrl, "--invite", "x"], false, busy)).rejects.toThrow("请先退出客户端");
    expect([vi.mocked(busy.stage).mock.calls.length, vi.mocked(busy.start).mock.calls.length]).toEqual([0, 0]);

    const off = mkDeps({
      readConfig: vi.fn(() => null), findRunning: vi.fn(async () => ({ url: "http://127.0.0.1:7788" })),
      confirmRunning: vi.fn().mockRejectedValue(new Error("offline")),
    });
    await expect(runCli("join", ["--hub", cfg.hubUrl, "--invite", "s"], false, off)).rejects.toThrow("offline");
    expect(off.activate).not.toHaveBeenCalled();
    vi.mocked(off.readConfig).mockReturnValue(cfg);
    expect([await runCli("open", [], false, off), vi.mocked(off.openBrowser).mock.calls.length, vi.mocked(off.confirmRunning).mock.calls.length])
      .toEqual([true, 1, 1]);

    const fail = mkDeps({ runTui: vi.fn().mockRejectedValue(new Error(`err: ${cfg.clientToken}`)) });
    await expect(runCli("dev", [], true, fail)).rejects.toThrow("[已隐藏]");
    expect(vi.mocked(fail.start).mock.results).toHaveLength(1);

    const t1 = resolveChatConnection([], { KULO_AUTH_TOKEN: "local-admin-test" }, () => cfg);
    const read = vi.fn(() => cfg);
    expect([
      t1.wsUrl, t1.authToken, t1.wsUrl.includes(cfg.clientToken),
      resolveChatConnection(["--url", "wss://other.example/ws/client"], {}, read).authToken, read.mock.calls.length,
      resolveChatConnection(["--token=chosen-client"], {}, () => cfg).authToken,
    ]).toEqual(["wss://main.example/ws/client", cfg.clientToken, false, undefined, 0, "chosen-client"]);
  });

  it.each([
    ["hub", [], true], ["dev", ["--standalone"], true], ["dev", [], false],
  ] as const)("standalone/unpaired %s (%j) skips paired launch", async (cmd, args, throws) => {
    const readConfig = throws ? vi.fn(() => {
      throw new Error("bad");
    }) : vi.fn(() => null);
    const d = mkDeps({ readConfig });
    expect([await runCli(cmd, args, false, d), throws ? readConfig.mock.calls.length : 0, vi.mocked(d.start).mock.calls.length])
      .toEqual([false, 0, 0]);
  });

  it("keeps CLI pairing retryable across a busy port, rejoins, and detects older listeners", async () => {
    const dir = useTempDir("kulo-cli-join-");
    const cfgPath = path.join(dir, "peer", "connection.json");
    const localTok = "test-cli-admin-credential";
    let hubUrl = "";
    let pairs = 0;
    let topics: http.ServerResponse | undefined;
    const remote = await createMockHttpServer((req) => {
      if (req.pathname === "/api/devices/pair") {
        pairs++;
        return { ...cfg, hubUrl, rootDir: path.join(dir, "workspace") };
      }
      if (req.pathname === "/api/topics") {
        topics = req.res;
        return new Promise<void>(() => {});
      }
      return { status: 404 };
    });
    hubUrl = remote.url;
    const wss = new WebSocketServer({ server: remote.server });
    wss.on("connection", (s) => s.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === "env.register") s.send(JSON.stringify({ type: "hub.registered", envId: m.envId }));
    }));
    registerCleanup(() => {
      for (const s of wss.clients) s.terminate();
      wss.close();
    });
    const busy = await createMockHttpServer({ "*": { status: 404 } });
    const port = busy.port;
    const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const pkgs = new URL("../packages/", import.meta.url).href;
    const script = [
      'import { registerHooks } from "node:module";',
      `const r = ${JSON.stringify(pkgs)};`,
      'registerHooks({ resolve(id, c, n) { return n(id.startsWith("@kulo/") ? new URL(id.slice(6) + "/src/index.ts", r).href : id, c); } });',
      'process.argv.splice(1, 0, "kulo");',
      'await import(new URL("cli/src/bin.ts", r));',
    ].join("\n");
    const runJoin = (invite: string) => {
      const args = ["--import", loader, "--input-type=module", "-e", script, "join", "--hub", hubUrl, "--invite", invite, "--port", String(port), "--no-open"];
      const env = { ...process.env, KULO_PEER_CONFIG: cfgPath, KULO_STATE_DIR: path.join(dir, "state"), KULO_AUTH_TOKEN: localTok };
      const child = spawn(process.execPath, args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
      const exited = once(child, "exit");
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (out += c));
      registerCleanup(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await exited;
        }
      });
      return { exited, out: () => out };
    };

    const inv = "test-one-use-command-line-invitation";
    const blocked = runJoin(inv);
    expect([(await blocked.exited)[0], fs.existsSync(cfgPath), pairs], blocked.out()).toEqual([1, false, 1]);
    await busy.close();

    const owner = runJoin(inv);
    await vi.waitFor(() => expect(topics, owner.out()).toBeDefined(), { timeout: 10_000 });
    expect(fs.existsSync(cfgPath)).toBe(false);
    topics!.writeHead(200).end('{"items":[]}');
    topics = undefined;
    await vi.waitFor(() => expect(fs.existsSync(cfgPath)).toBe(true));
    expect(pairs).toBe(1);

    const api = createHubApiClient(`http://127.0.0.1:${port}`, localTok);
    const leave = await api.post<{ id: string }>("/api/devices/leave");
    expect(leave.status).toBe(202);
    await vi.waitFor(async () => expect((await api.get(`/api/devices/role-transition?id=${leave.data.id}`)).data).toMatchObject({ status: "ready" }), { timeout: 10_000 });
    expect(fs.existsSync(cfgPath)).toBe(false);

    const second = runJoin("test-separate-command-line-invitation");
    await vi.waitFor(() => expect(topics, second.out()).toBeDefined(), { timeout: 10_000 });
    expect(fs.existsSync(cfgPath)).toBe(false);
    topics!.writeHead(200).end('{"items":[]}');
    expect([(await second.exited)[0], pairs, fs.existsSync(cfgPath), second.out().includes(localTok)], second.out()).toEqual([0, 2, true, false]);

    let st: { deviceId: string; hubUrl: string; error?: string } = { deviceId: cfg.deviceId, hubUrl: cfg.hubUrl };
    const oldSrv = await createMockHttpServer((req) => {
      expect(req.pathname).toBe("/_kulo/peer-status");
      return st;
    });
    for (const [next, err] of [
      [{ deviceId: cfg.deviceId, hubUrl: cfg.hubUrl }, true],
      [{ deviceId: cfg.deviceId, hubUrl: "https://other.example" }, false],
      [{ deviceId: "different-device", hubUrl: cfg.hubUrl }, false],
      [{ deviceId: cfg.deviceId, hubUrl: cfg.hubUrl, error: "界面登录已失效" }, true],
    ] as const) {
      st = { ...next };
      if (err) await expect(findRunningDevicePeer(cfg, oldSrv.port)).rejects.toThrow("旧版设备客户端");
      else expect(await findRunningDevicePeer(cfg, oldSrv.port)).toBeNull();
    }
  }, 45_000);
});

describe("device display names", () => {
  it("syncs local/paired/legacy aliases across reconnect/reload and validates defaults, __proto__, and corrupt state", async () => {
    const onCh = vi.fn();
    const d = nameFix({ enableLocal: true, localName: "Physical", onChange: onCh });
    await d.env.start();
    const phys = d.env.getEnvDescriptor("local")!;
    expect([d.view().hubName, d.devName("local"), d.saved().localName, d.view("local", d.reopen()).hubName, d.saved().version])
      .toEqual(["Physical", "Physical", undefined, "Physical", 1]);
    const listSpy = vi.spyOn(d.env, "listEnvs");
    listSpy.mockReturnValue([desc("local", "Local (System-Mac.local)", "local")]);
    expect(d.view().hubName).toBe(sysInfo.hostname);
    listSpy.mockReturnValue([desc("local", "Studio Mac", "local")]);
    expect(d.view().hubName).toBe("Studio Mac");
    listSpy.mockRestore();

    const hubId = d.view().hubId;
    d.mgr.rename("local", "  项目中的主脑  ");
    expect([d.env.getEnvDescriptor("local"), d.env.listEnvs()[0]?.name, onCh.mock.lastCall?.[0][0]?.name])
      .toEqual([{ ...phys, name: "项目中的主脑" }, "项目中的主脑", "项目中的主脑"]);
    expect(d.view()).toMatchObject({ enabled: false, hubName: "项目中的主脑", devices: [{ id: "local", name: "项目中的主脑" }] });
    onCh.mockClear();
    d.env.setDeviceDisplayName("local", "项目中的主脑");
    expect(onCh).not.toHaveBeenCalled();
    d.env.setDeviceDisplayName("local", undefined);
    expect([d.envName("local"), onCh.mock.lastCall?.[0][0]?.name]).toEqual([phys.name, phys.name]);
    d.reopen();
    expect(d.envName("local")).toBe("项目中的主脑");

    for (const bad of [undefined, null, 42, true, "", "   ", "name\n", "name\u0000", "name\u007f", "a".repeat(101)]) {
      expect(() => d.mgr.rename("local", bad)).toThrow("设备名称须为 1–100 个字符。");
    }
    expect([d.view().hubName, d.saved().localName]).toEqual(["项目中的主脑", "项目中的主脑"]);

    d.mgr.setEnabled(true);
    expect(d.view("device-peer")).toMatchObject({ role: "joined", currentDeviceId: "device-peer", hubName: "项目中的主脑" });
    const p2 = d.mgr.pair({
      inviteToken: d.mgr.createInvitation({ hubUrl: "http://10.0.0.5:7788" }).inviteToken,
      info: { ...sysInfo, hostname: "Remote-Mac.local" },
    });
    expect(d.devName(p2.deviceId)).toBe("Remote-Mac.local");
    d.mgr.rename(p2.deviceId, "  远程开发机  ");
    expect(() => d.mgr.rename(p2.deviceId, "")).toThrow("设备名称须为 1–100 个字符。");
    const rEn = d.reopen();
    expect([d.mgr.authenticateClient(p2.clientToken), d.devName(p2.deviceId, rEn), rEn.authenticateClient(p2.clientToken)])
      .toEqual([p2.deviceId, "远程开发机", p2.deviceId]);
    d.mgr.setEnabled(false);
    expect(d.view("local", d.reopen())).toMatchObject({ hubId, enabled: false, hubName: "项目中的主脑" });
    expect([d.saved().localName, sysInfo.hostname]).toEqual(["项目中的主脑", "System-Mac.local"]);

    const legId = "legacy.mac.local";
    const legTok = "test-device-name-legacy-credential";
    const onCh2 = vi.fn();
    const f = nameFix({ envTokens: { [legId]: legTok }, onChange: onCh2 });
    f.mgr.setEnabled(true);
    const paired = f.mgr.pair({
      inviteToken: f.mgr.createInvitation({ name: "配对默认名称", hubUrl: "http://10.0.0.5:7788" }).inviteToken,
      info: sysInfo,
    });
    const connect = await startWsEnv(f.env);
    const node = await connect(paired.deviceId, paired.envToken, "Raw paired");
    await connect(legId, legTok, "Raw legacy");
    expect(f.envName(paired.deviceId)).toBe("配对默认名称");
    f.mgr.rename(paired.deviceId, "配对开发机");
    f.mgr.rename(legId, "旧开发机");
    expect([f.env.listEnvs().map((e) => e.name), onCh2.mock.lastCall?.[0].find((e: EnvNodeDescriptor) => e.id === legId)?.name])
      .toEqual([["配对开发机", "旧开发机"], "旧开发机"]);
    const closed = once(node, "close");
    node.close();
    await closed;
    await vi.waitFor(() => expect(f.env.getEnvDescriptor(paired.deviceId)?.online).toBe(false));
    await connect(paired.deviceId, paired.envToken, "Changed raw");
    expect([f.envName(paired.deviceId), f.env.pickDefaultEnvId()]).toEqual(["配对开发机", paired.deviceId]);

    const env2 = new envMod.EnvManager({ enableLocal: false, envTokens: { [legId]: legTok } });
    registerCleanup(() => env2.close());
    f.reopen(env2);
    const recon = await startWsEnv(env2);
    await recon(paired.deviceId, paired.envToken, "Raw paired");
    await recon(legId, legTok, "Raw legacy");
    expect([f.envName(paired.deviceId, env2), f.envName(legId, env2)]).toEqual(["配对开发机", "旧开发机"]);
    f.mgr.remove(paired.deviceId);
    onCh2.mockClear();
    f.env.setDeviceDisplayName(paired.deviceId, undefined);
    f.env.setDeviceDisplayName(legId, undefined);
    expect([f.env.getEnvDescriptor(paired.deviceId), onCh2.mock.calls.length, f.envName(legId)]).toEqual([undefined, 1, "Raw legacy"]);

    const f2 = nameFix();
    const credSpy = vi.spyOn(f2.env, "setDeviceCredential");
    expect(() => f2.mgr.rename("unknown-env", "Unknown")).toThrow("找不到设备。");
    expect(f2.saved().legacyNames).toBeUndefined();
    const l2 = vi.spyOn(f2.env, "listEnvs").mockReturnValue([desc("legacy-env", "Def"), desc("__proto__", "Def")]);
    f2.mgr.rename("legacy-env", "  旧开发机  ");
    f2.mgr.rename("__proto__", "Prototype Env");
    expect([f2.devName("legacy-env"), f2.devName("__proto__"), Object.hasOwn(f2.saved().legacyNames, "__proto__"), f2.saved().devices, credSpy.mock.calls.length])
      .toEqual(["旧开发机", "Prototype Env", true, [], 0]);
    const r1 = f2.reopen();
    expect([f2.devName("legacy-env", r1), credSpy.mock.calls.length]).toEqual(["旧开发机", 0]);
    r1.remove("legacy-env");
    expect(Object.hasOwn(f2.saved().legacyNames, "legacy-env")).toBe(false);

    for (const id of ["macbook.local", "ssh:macbook@home", "macbook:22@home.local"]) {
      l2.mockReturnValue([desc(id, "Def")]);
      r1.rename(id, "我的设备");
      const r = f2.reopen();
      expect([f2.devName(id, r), f2.saved().devices, f2.saved().legacyNames[id]]).toEqual(["我的设备", [], "我的设备"]);
      r.remove(id);
      expect([Object.hasOwn(f2.saved().legacyNames, id), f2.saved().revokedIds.includes(id)]).toEqual([false, true]);
    }

    l2.mockReturnValue([desc("known.mac.local", "Def"), desc("offline.mac.local", "Def")]);
    r1.remove("known.mac.local");
    expect(() => r1.remove("unknown.mac.local")).toThrow("设备标识无效。");
    r1.rename("offline.mac.local", "我的设备");
    l2.mockReturnValue([]);
    f2.reopen().remove("offline.mac.local");
    expect([
      f2.saved().revokedIds.includes("known.mac.local"), f2.saved().revokedIds.includes("unknown.mac.local"),
      Object.hasOwn(f2.saved().legacyNames, "offline.mac.local"), f2.saved().revokedIds.includes("offline.mac.local"),
    ]).toEqual([true, false, false, true]);

    f2.mgr.rename("local", "a".repeat(100));
    expect(f2.view().hubName).toHaveLength(100);
    const base = f2.saved();
    for (const id of ["", " ", " trailing ", "line\nfeed", "control\u0000", "delete\u007f", "a".repeat(257)]) {
      l2.mockReturnValue([desc(id, "Def")]);
      expect(() => f2.mgr.rename(id, "我的设备")).toThrow("设备标识无效。");
      fs.writeFileSync(f2.file, JSON.stringify({ ...base, legacyNames: { [id]: "我的设备" } }));
      expect(() => f2.reopen()).toThrow("设备互联配置已损坏");
    }
    for (const patch of [{ localName: "\n" }, { legacyNames: { invalid: "" } }]) {
      fs.writeFileSync(f2.file, JSON.stringify({ ...base, ...patch }));
      expect(() => f2.reopen()).toThrow("设备互联配置已损坏");
    }
  });
});

describe("chat invitations & credential privacy", () => {
  const U = "https://hub.example.test:7788";
  const T = "synthetic-pairing-example-one";
  const leg = { hubUrl: U, inviteToken: T };
  const inv = { ...leg, hubId: "hub-test-1", hubName: '工作室 "一号" Mac' };
  const nat = fmtInvite(inv);
  const sh = `curl -fsSL '${U}/connect/install.sh' | sh -s -- '${U}' '${T}'`;
  const ps = `& ([scriptblock]::Create((Invoke-WebRequest -UseBasicParsing '${U}/connect/install.ps1').Content)) '${U}' '${T}'`;
  const doc = [
    `请将这台设备接入现有 Kulo 主脑 ${U}。确保 Node.js 22.19 或更新版本和 npm 可用，按系统运行下面的接入命令，验证设备在线，并打开安装程序输出的本机 Kulo 地址，确认能看到主脑的对话和任务。以后运行安装生成的 kulo 命令，默认连接这个主脑。`,
    "", "macOS / Linux：", sh, "", "Windows PowerShell：", ps, "", "配对命令在十分钟内有效且只能使用一次。",
  ].join("\n");

  it("round-trips invitations, validates origins/names, keeps discussions in chat, and redacts credentials", () => {
    const v6 = { ...inv, hubUrl: "http://[2001:db8::1]:55141" };
    expect([nat, fmtInvite({ ...inv, hubUrl: "HTTPS://HUB.EXAMPLE.TEST:7788/" }), parseSolo(`\r\n${nat}\r\n`), parseJoin(nat), parseSolo(fmtInvite(v6))])
      .toEqual([`KULO-JOIN/1 ${U} ${T} hub-test-1 "工作室 \\"一号\\" Mac"`, nat, inv, inv, v6]);
    expect(fmtInst(leg)).toEqual({ command: sh, windowsCommand: ps, agentInstructions: doc });
    for (const s of [sh, ps, doc, doc.replaceAll("\n", "\r\n")]) expect([parseSolo(s), parseJoin(s)]).toEqual([leg, leg]);
    for (const s of [`${U} ${T}`, `peer.mjs install --hub '${U}' --invite '${T}'`]) expect([parseSolo(s), parseJoin(s)]).toEqual([undefined, leg]);
    expect(parseJoin(`${U}/`, T)).toEqual(leg);
    expect(() => parseJoin(`${nat}\n${nat}`)).toThrow();

    for (const hubName of ["", "A\nB", "A\u202eB", T, "a".repeat(101)]) expect(parseSolo(fmtInvite({ ...inv, hubName }))?.hubName).toBe("hub.example.test");
    const enc = JSON.stringify(inv.hubName);
    for (const b of ['"A\\nB"', '"A\\u0000B"', '"A\u2066B"', JSON.stringify(T), '"unterminated']) expect(parseSolo(nat.replace(enc, b))).toBeUndefined();
    expect(parseSolo(nat.replace(inv.hubId, T))).toBeUndefined();
    expect(() => fmtInvite({ ...inv, hubId: "bad id" })).toThrow();

    for (const hubUrl of [`${U}/other`, `${U}?q=1`, `${U}#other`, "ftp://hub.example.test", "https://user@hub.example.test", "http://hub.example.test:0", "https://hub.\nexample.test"]) {
      expect(() => fmtInvite({ ...inv, hubUrl })).toThrow();
      expect(parseSolo(nat.replace(U, hubUrl))).toBeUndefined();
    }
    expect([parseSolo(nat.replace("KULO-JOIN/1", "KULO-JOIN/2")), parseSolo(nat.replace(T, "short"))]).toEqual([undefined, undefined]);

    for (const p of [nat, sh, ps, doc]) {
      for (const w of [`帮我分析这条邀请\n${p}`, `${p}\n这是什么意思？`, `> ${p}`, `    ${p}`, `“${p}”`, `~~~text\n${p}\n~~~`, `${p}\n${p}`]) {
        expect(parseSolo(w)).toBeUndefined();
      }
    }
    const u2 = "https://second.example.test";
    for (const m of [
      sh.replace(`${U}/connect`, `${u2}/connect`), ps.replace(`${U}/connect`, `${u2}/connect`),
      doc.replace(ps, ps.replace(T, `${T}-second`)), doc.replace(U, u2),
      doc.replace("只能使用一次。", "说明。"), `${nat} "附加文字"`, `${sh} && echo complete`, `${sh}\n${ps}`,
    ]) expect(parseSolo(m)).toBeUndefined();

    for (const t of [nat, sh, ps, doc, `说明\n${U}\t"${T}"\n结束`]) expect([mayInvite(t), mayInvite(JSON.stringify({ text: t }))]).toEqual([true, true]);
    expect(mayInvite(JSON.stringify({ attachment: `${U}/notes`, title: "比较更新记录" }))).toBe(false);

    const T2 = `${T}-second`;
    const src = ["请分析以下内容", `> ${nat}`, sh, ps, fmtInvite({ ...inv, inviteToken: T2 }), `原文 ${T2} ${T}`].join("\n");
    const ms = extractJoins(src);
    const rem = vi.fn();
    const safe = redactInvite(src, rem);
    expect([ms.map((x) => src.slice(x.tokenStart, x.tokenEnd)), ms.every((x) => x.hubUrl === U), safe, new Set(rem.mock.calls[0]![0]), redactInvite(safe, rem), rem.mock.calls.length])
      .toEqual([[T, T, T, T2], true, src.replaceAll(T2, REDACT).replaceAll(T, REDACT), new Set([T, T2]), safe, 1]);

    for (const b of [nat.replace("KULO-JOIN/1", "KULO-JOIN/2"), nat.replace(U, `${U}/copied-path`), sh.replaceAll(U, "bad-target")]) {
      expect([parseSolo(b), extractJoins(b), redactInvite(b)]).toEqual([undefined, [], b.replaceAll(T, REDACT)]);
    }
    const rem2 = vi.fn();
    const blk = `接入信息\n  ${U} '${T}' \r\n结束`;
    expect([redactInvite(blk, rem2), extractJoins(blk), rem2.mock.calls.length]).toEqual([blk.replace(T, REDACT), [], 1]);
    for (const prose of [`查阅 ${U} ${T}`, `${U} ${T} 在文档中`, `${U}/path ${T}`, T, "普通消息"]) expect(redactInvite(prose, rem2)).toBe(prose);
    const large = `${"a".repeat(1_000_001)}\n> ${nat}`;
    expect([rem2.mock.calls.length, redactInvite(large)]).toEqual([1, large.replace(T, REDACT)]);
  });
});

describe("one-time device pairing recovery", () => {
  it("recovers across dropped replies/Hub restart, expires recovery, and invalidates on remove/disable", async () => {
    const dir = useTempDir("kulo-pair-rec-");
    const env = new envMod.EnvManager({ enableLocal: false });
    registerCleanup(() => env.close());
    const reopen = () => new DeviceInterconnectionManager(dir, env);
    let mgr = reopen();
    mgr.setEnabled(true);
    let drop = 2;
    const attempts: string[] = [];
    const issued = new Set<string>();
    const srv = await createMockHttpServer((req) => {
      const body = req.json<Parameters<DeviceInterconnectionManager["pair"]>[0]>();
      attempts.push(sha(String(body.attemptKey)));
      try {
        const out = mgr.pair(body);
        issued.add(sha(out.clientToken));
        if (drop-- > 0) {
          req.res.writeHead(200, { "content-type": "application/json", "content-length": "512" });
          req.res.write('{"version":');
          setImmediate(() => req.res.destroy());
          return new Promise<void>(() => {});
        }
        return out;
      } catch (e) {
        return { status: e instanceof DeviceConnectionError ? e.status : 500, body: { error: "无法配对" } };
      }
    });

    const { inviteToken } = mgr.createInvitation({ hubUrl: srv.url, allowLoopback: true });
    const cfgPath = path.join(dir, "local", "connection.json");
    const join = () => envMod.installDevicePeer({ hubUrl: srv.url, inviteToken, configPath: cfgPath });
    await expect(join()).rejects.toThrow();
    const pending = `${cfgPath}.pending`;
    const attemptFile = path.join(pending, fs.readdirSync(pending)[0]!);
    const attemptKey = JSON.parse(fs.readFileSync(attemptFile, "utf8")) as string;
    const savedHub = fs.readFileSync(path.join(dir, "devices.json"), "utf8");
    expect([
      attempts.length, envMod.readPeerConfig(cfgPath), sha(attemptKey) === attempts[0],
      (fs.statSync(attemptFile).mode & 0o077) === 0 || process.platform === "win32",
      savedHub.includes(attemptKey) || savedHub.includes(inviteToken),
    ]).toEqual([2, null, true, true, false]);

    mgr = reopen();
    await expect(envMod.installDevicePeer({ hubUrl: srv.url, inviteToken, configPath: path.join(dir, "other", "connection.json") })).rejects.toThrow();
    expect(attempts[2]).not.toBe(attempts[0]);
    drop = 1;
    const res = await join();
    expect([attempts.slice(3), issued.size, envMod.readPeerConfig(cfgPath)?.deviceId, mgr.authenticateClient(res.clientToken), fs.existsSync(attemptFile)])
      .toEqual([[attempts[0], attempts[0]], 1, res.deviceId, res.deviceId, false]);

    const issue = () => ({
      inviteToken: mgr.createInvitation({ hubUrl: "http://127.0.0.1:7788", allowLoopback: true }).inviteToken,
      attemptKey: randomBytes(32).toString("hex"), info: envMod.collectDeviceSystemInfo(),
    });
    const first = issue();
    const leg = issue();
    expect(() => mgr.pair({ ...leg, attemptKey: "invalid" })).toThrow(DeviceConnectionError);
    mgr.pair({ ...leg, attemptKey: undefined });
    expect(() => mgr.pair(leg)).toThrow(DeviceConnectionError);
    expect(() => mgr.pair({ ...leg, attemptKey: undefined })).toThrow(DeviceConnectionError);

    mgr.pair(first);
    const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60_000);
    expect(() => mgr.pair(first)).toThrow(DeviceConnectionError);
    time.mockRestore();

    const rem = issue();
    mgr.remove(mgr.pair(rem).deviceId);
    expect(() => reopen().pair(rem)).toThrow(DeviceConnectionError);

    const dis = issue();
    mgr.pair(dis);
    mgr.setEnabled(false);
    expect(() => mgr.pair(dis)).toThrow(DeviceConnectionError);
    mgr.setEnabled(true);
    expect(() => reopen().pair(dis)).toThrow(DeviceConnectionError);
  });
});
