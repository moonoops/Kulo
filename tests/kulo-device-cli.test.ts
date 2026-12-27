import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import { createRequire } from "node:module";
import type os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import * as envMod from "@kulo/env";
import type { EnvManagerOptions } from "../packages/env/src/bridge.js";
import { installDevicePeer } from "../packages/env/src/peer.js";
import {
  extractDeviceJoinMatches as extractJoins, filterDeviceIps,
  formatDeviceChatInvitation as fmtInvite, formatDeviceInstallerInstructions as fmtInst,
  mayContainDeviceInvitation as mayInvite, normalizeDeviceIp,
  parseDeviceJoinInput as parseJoin, parseStandaloneDeviceInvitation as parseSolo,
  redactDeviceInvitationText as redactInvite, SENSITIVE_TEXT_REDACTION as REDACT,
  type DeviceSystemInfo, type EnvNodeDescriptor,
} from "@kulo/protocol";
import {
  findRunningDevicePeer, resolveChatConnection, runJoinedDeviceCommand as runCli,
  type DeviceLaunchDependencies,
} from "../packages/cli/src/device-launch.js";
import {
  createDeviceIpCollector as mkCol, fallbackNetworkInterfaces as fbIfs,
  parseDarwinNetworkInterfaces as parseDar, parseLinuxNetworkInterfaces as parseLin,
  parseWindowsNetworkInterfaces as parseWin, selectDeviceNetworkIps as selIps,
} from "../packages/env/src/device-network.js";
import { DeviceConnectionError, DeviceInterconnectionManager, parseDeviceInfo } from "../packages/hub/src/devices.js";
import { fetchLiveProviderModels } from "../packages/hub/src/provider-discovery.js";
import {
  fetchVertexPublicModels as fetchV, parseVertexModelLifecycle as parseLife,
  parseVertexPreviewModels as parsePrev, vertexPreviewDocumentUrls as prevUrls,
} from "../packages/hub/src/vertex-public-catalog.js";
import { makeEnvDescriptor, makePeerConfig } from "./helpers/domain-fixtures.js";
import { createHubApiClient } from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer, waitWsClosed } from "./helpers/net-ws-harness.js";
import { startHttpWsPair } from "./helpers/push-harness.js";
import { readJson, registerCleanup, stubEnv, useTempDir, writeJson } from "./helpers/temp-env.js";
import {
  vertexLifecycleHtml as lifeHtml, vertexPreviewDetailHtml as detHtml,
  vertexPreviewOverviewHtml as ovHtml, vertexPublicCatalogDocuments as catDocs,
} from "./helpers/vertex-public-catalog.js";

const L = "http://127.0.0.1:7788";
const j = path.join;
const cfg = makePeerConfig({
  deviceId: "joined-laptop", name: "Laptop", hubUrl: "https://main.example",
  envToken: "test-execution-only", clientToken: "test-device-client",
  rootDir: "/tmp/kulo-workspace", localPort: undefined,
});
const devInfo = (ips: string[], hostname = "test-mac"): DeviceSystemInfo =>
  ({ hostname, platform: "darwin", arch: "arm64", release: "t", cpu: "t", memoryBytes: 8e9, ips });
const sysInfo = devInfo(["10.0.0.5"], "System-Mac.local");
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const nCalls = (fn: unknown) => vi.mocked(fn as (...a: never[]) => unknown).mock.calls.length;
const desc = (
  id: string,
  name: string,
  kind: EnvNodeDescriptor["kind"] = "reverse-ws",
  extra: Partial<EnvNodeDescriptor> = {},
) => makeEnvDescriptor({ id, name, kind, platform: "darwin", arch: "arm64", rootDir: "/tmp", capabilities: ["fs"], ...extra });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mkDeps = (over: Partial<DeviceLaunchDependencies> = {}): DeviceLaunchDependencies => ({
  readConfig: vi.fn(() => ({ ...cfg })), stage: vi.fn(async () => ({ ...cfg })), activate: vi.fn(),
  findRunning: vi.fn(async () => null), confirmRunning: vi.fn(async () => {}),
  start: vi.fn(async () => ({ url: L, close: vi.fn(async () => {}) })),
  runTui: vi.fn(async () => {}), openBrowser: vi.fn(async () => {}),
  registerShutdown: vi.fn(() => vi.fn()), log: vi.fn(), ...over,
});

function nameFix(opts: EnvManagerOptions = {}) {
  vi.spyOn(envMod, "collectDeviceSystemInfo").mockReturnValue(sysInfo);
  const dir = useTempDir("kulo-names-");
  const env = new envMod.EnvManager({
    enableLocal: false, localRootDir: dir,
    projectGrantFile: j(dir, "env-private", "project-grants.json"), ...opts,
  });
  registerCleanup(() => env.close());
  const reopen = (e = env) => new DeviceInterconnectionManager(dir, e);
  const mgr = reopen();
  const file = j(dir, "devices.json");
  const view = (id = "local", m = mgr) => m.view(7788, L, id);
  const devName = (id: string, m = mgr) => view("local", m).devices.find((d) => d.id === id)?.name;
  const envName = (id: string, e = env) => e.getEnvDescriptor(id)?.name;
  const saved = () => readJson<Record<string, any>>(file);
  const hasLeg = (id: string) => Object.hasOwn(saved().legacyNames ?? {}, id);
  const isRev = (id: string) => Boolean(saved().revokedIds?.includes(id));
  return { dir, env, mgr, reopen, view, devName, envName, saved, hasLeg, isRev, file };
}

async function startWsEnv(env: envMod.EnvManager) {
  await env.start();
  const { url } = await startHttpWsPair(() => {}, (s) => env.handleEnvWebSocket(s));
  return async (envId: string, token: string, name: string) => {
    const cli = await connectWsClient(url);
    cli.send({ type: "env.register", envId, token, name, platform: "darwin", arch: "arm64", rootDir: "/tmp", capabilities: ["fs", "bash"] });
    await cli.nextJson();
    return cli.ws;
  };
}

it("starts the headless host through a symlinked CLI package and serves health", async () => {
  const dir = useTempDir("kulo-host-entry-");
  const cli = j(dir, "cli"), data = j(dir, "data");
  fs.symlinkSync(path.resolve("packages/cli"), cli, "junction");
  const child = spawn(process.execPath, [
    "--import", new URL("./helpers/cli-runtime-keystore.mjs", import.meta.url).href,
    j(cli, "dist/headless-host.js"), "--data-dir", data, "--port", "0", "--no-local-env",
  ], { cwd: dir, stdio: "ignore" });
  const exited = once(child, "exit");
  registerCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  });
  const port = await vi.waitUntil(() => {
    if (child.exitCode !== null || child.signalCode) throw new Error("Headless host exited before binding a port");
    const file = j(data, "runtime-port");
    return fs.existsSync(file) && Number(fs.readFileSync(file, "utf8"));
  }, { timeout: 15_000 });
  const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) });
  expect(await res.json()).toMatchObject({ ok: true });
  child.kill("SIGTERM");
  await exited;
});

describe("joined device CLI", () => {
  it("routes launch/open/join/TUI/chat credentials safely and enforces offline/active guards", async () => {
    const openHub = vi.fn();
    const d = mkDeps();
    if (!(await runCli("dev", ["--no-tui"], true, d))) openHub();
    expect(d.start).toHaveBeenCalledWith(cfg, undefined);
    expect([nCalls(openHub), nCalls(d.readConfig), nCalls(d.runTui)]).toEqual([0, 1, 0]);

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
    expect([opts.wsUrl, opts.authToken, nCalls(close)]).toEqual(["ws://127.0.0.1:17792/ws/client", undefined, 1]);

    const dOpen = mkDeps({ findRunning: vi.fn(async () => ({ url: L })) });
    await runCli("open", [], false, dOpen);
    expect(dOpen.openBrowser).toHaveBeenCalledWith(L);
    expect([nCalls(dOpen.start), nCalls(dOpen.registerShutdown)]).toEqual([0, 0]);

    const dJoin = mkDeps({ readConfig: vi.fn(() => null) });
    await runCli("join", ["--hub", cfg.hubUrl, "--invite", "one-use-test", "--root", "~/Projects", "--no-open"], false, dJoin);
    expect(dJoin.stage).toHaveBeenCalledWith({ hubUrl: cfg.hubUrl, inviteToken: "one-use-test", rootDir: "~/Projects" });
    expect([
      vi.mocked(dJoin.activate).mock.calls[0]?.[0], vi.mocked(dJoin.start).mock.calls[0],
      nCalls(dJoin.openBrowser), vi.mocked(dJoin.log).mock.calls.flat().join("\n").includes("one-use-test"),
    ]).toEqual([cfg, [cfg, undefined], 0, false]);

    const busy = mkDeps({ findRunning: vi.fn(async () => ({ url: L })) });
    await expect(runCli("join", ["--hub", cfg.hubUrl, "--invite", "x"], false, busy)).rejects.toThrow("请先退出客户端");
    expect([nCalls(busy.stage), nCalls(busy.start)]).toEqual([0, 0]);

    const off = mkDeps({
      readConfig: vi.fn(() => null), findRunning: vi.fn(async () => ({ url: L })),
      confirmRunning: vi.fn().mockRejectedValue(new Error("offline")),
    });
    await expect(runCli("join", ["--hub", cfg.hubUrl, "--invite", "s"], false, off)).rejects.toThrow("offline");
    expect(off.activate).not.toHaveBeenCalled();
    vi.mocked(off.readConfig).mockReturnValue(cfg);
    expect([await runCli("open", [], false, off), nCalls(off.openBrowser), nCalls(off.confirmRunning)]).toEqual([true, 1, 1]);

    const fail = mkDeps({ runTui: vi.fn().mockRejectedValue(new Error(`err: ${cfg.clientToken}`)) });
    await expect(runCli("dev", [], true, fail)).rejects.toThrow("[已隐藏]");
    expect(vi.mocked(fail.start).mock.results).toHaveLength(1);

    const t1 = resolveChatConnection([], { KULO_AUTH_TOKEN: "local-admin-test" }, () => cfg);
    const read = vi.fn(() => cfg);
    expect([
      t1.wsUrl, t1.authToken, t1.wsUrl.includes(cfg.clientToken),
      resolveChatConnection(["--url", "wss://other.example/ws/client"], {}, read).authToken, nCalls(read),
      resolveChatConnection(["--token=chosen-client"], {}, () => cfg).authToken,
    ]).toEqual(["wss://main.example/ws/client", cfg.clientToken, false, undefined, 0, "chosen-client"]);
  });

  it.each([
    ["hub", [], true], ["dev", ["--standalone"], true], ["dev", [], false],
  ] as const)("standalone/unpaired %s (%j) skips paired launch", async (cmd, args, throws) => {
    const readConfig = throws ? vi.fn(() => { throw new Error("bad"); }) : vi.fn(() => null);
    const d = mkDeps({ readConfig });
    expect([await runCli(cmd, args, false, d), throws ? nCalls(readConfig) : 0, nCalls(d.start)]).toEqual([false, 0, 0]);
  });

  it("keeps CLI pairing retryable across a busy port, rejoins, and detects older listeners", async () => {
    const dir = useTempDir("kulo-cli-join-");
    const cfgPath = j(dir, "peer", "connection.json");
    const localTok = "test-cli-admin-cred";
    let [hubUrl, pairs] = ["", 0];
    let topics: http.ServerResponse | undefined;
    const remote = await createMockHttpServer((req) => {
      if (req.pathname === "/api/devices/pair") {
        pairs++;
        return { ...cfg, hubUrl, rootDir: j(dir, "workspace") };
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
      const env = { ...process.env, KULO_PEER_CONFIG: cfgPath, KULO_STATE_DIR: j(dir, "state"), KULO_AUTH_TOKEN: localTok };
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
    const releaseTopics = async (proc: ReturnType<typeof runJoin>) => {
      await vi.waitFor(() => expect(topics, proc.out()).toBeDefined(), { timeout: 10_000 });
      expect(fs.existsSync(cfgPath)).toBe(false);
      topics!.writeHead(200).end('{"items":[]}');
      topics = undefined;
    };

    const inv = "test-one-use-cli-invitation";
    const blocked = runJoin(inv);
    expect([(await blocked.exited)[0], fs.existsSync(cfgPath), pairs], blocked.out()).toEqual([1, false, 1]);
    await busy.close();

    const owner = runJoin(inv);
    await releaseTopics(owner);
    await vi.waitFor(() => expect(fs.existsSync(cfgPath)).toBe(true));
    expect(pairs).toBe(1);

    const api = createHubApiClient(`http://127.0.0.1:${port}`, localTok);
    const leave = await api.post<{ id: string }>("/api/devices/leave");
    expect(leave.status).toBe(202);
    await vi.waitFor(async () => expect((await api.get(`/api/devices/role-transition?id=${leave.data.id}`)).data).toMatchObject({ status: "ready" }), { timeout: 10_000 });
    expect(fs.existsSync(cfgPath)).toBe(false);

    const second = runJoin("test-separate-cli-invitation");
    await releaseTopics(second);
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
    const [BAD_NAME, BAD_ID, CORRUPT, PN] = ["设备名称须为 1–100 个字符。", "设备标识无效。", "设备互联配置已损坏", "项目中的主脑"];
    const onCh = vi.fn();
    const d = nameFix({ enableLocal: true, localName: "Physical", onChange: onCh });
    await d.env.start();
    const phys = d.env.getEnvDescriptor("local")!;
    expect([d.view().hubName, d.devName("local"), d.saved().localName, d.view("local", d.reopen()).hubName, d.saved().version])
      .toEqual(["Physical", "Physical", undefined, "Physical", 1]);
    const listSpy = vi.spyOn(d.env, "listEnvs");
    for (const [raw, exp] of [["Local (System-Mac.local)", sysInfo.hostname], ["Studio Mac", "Studio Mac"]] as const) {
      listSpy.mockReturnValue([desc("local", raw, "local")]);
      expect(d.view().hubName).toBe(exp);
    }
    listSpy.mockRestore();

    const hubId = d.view().hubId;
    d.mgr.rename("local", `  ${PN}  `);
    expect([d.env.getEnvDescriptor("local"), d.env.listEnvs()[0]?.name, onCh.mock.lastCall?.[0][0]?.name])
      .toEqual([{ ...phys, name: PN }, PN, PN]);
    expect(d.view()).toMatchObject({ enabled: false, hubName: PN, devices: [{ id: "local", name: PN }] });
    onCh.mockClear();
    d.env.setDeviceDisplayName("local", PN);
    expect(onCh).not.toHaveBeenCalled();
    d.env.setDeviceDisplayName("local", undefined);
    expect([d.envName("local"), onCh.mock.lastCall?.[0][0]?.name]).toEqual([phys.name, phys.name]);
    d.reopen();
    expect(d.envName("local")).toBe(PN);

    for (const bad of [undefined, null, 42, true, "", "   ", "name\n", "name\u0000", "name\u007f", "a".repeat(101)]) {
      expect(() => d.mgr.rename("local", bad)).toThrow(BAD_NAME);
    }
    expect([d.view().hubName, d.saved().localName]).toEqual([PN, PN]);

    d.mgr.setEnabled(true);
    expect(d.view("device-peer")).toMatchObject({ role: "joined", currentDeviceId: "device-peer", hubName: PN });
    const p2 = d.mgr.pair({
      inviteToken: d.mgr.createInvitation({ hubUrl: "http://10.0.0.5:7788" }).inviteToken,
      info: { ...sysInfo, hostname: "Remote-Mac.local" },
    });
    expect(d.devName(p2.deviceId)).toBe("Remote-Mac.local");
    d.mgr.rename(p2.deviceId, "  远程开发机  ");
    expect(() => d.mgr.rename(p2.deviceId, "")).toThrow(BAD_NAME);
    const rEn = d.reopen();
    expect([d.mgr.authenticateClient(p2.clientToken), d.devName(p2.deviceId, rEn), rEn.authenticateClient(p2.clientToken)])
      .toEqual([p2.deviceId, "远程开发机", p2.deviceId]);
    d.mgr.setEnabled(false);
    expect(d.view("local", d.reopen())).toMatchObject({ hubId, enabled: false, hubName: PN });
    expect([d.saved().localName, sysInfo.hostname]).toEqual([PN, "System-Mac.local"]);

    const [legId, legTok] = ["legacy.mac.local", "test-device-name-legacy-cred"];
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
    const closed = waitWsClosed(node);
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
    expect([f.env.getEnvDescriptor(paired.deviceId), nCalls(onCh2), f.envName(legId)]).toEqual([undefined, 1, "Raw legacy"]);

    const f2 = nameFix();
    const credSpy = vi.spyOn(f2.env, "setDeviceCredential");
    expect(() => f2.mgr.rename("unknown-env", "Unknown")).toThrow("找不到设备。");
    expect(f2.saved().legacyNames).toBeUndefined();
    const l2 = vi.spyOn(f2.env, "listEnvs").mockReturnValue([desc("legacy-env", "Def"), desc("__proto__", "Def")]);
    f2.mgr.rename("legacy-env", "  旧开发机  ");
    f2.mgr.rename("__proto__", "Prototype Env");
    expect([f2.devName("legacy-env"), f2.devName("__proto__"), f2.hasLeg("__proto__"), f2.saved().devices, nCalls(credSpy)])
      .toEqual(["旧开发机", "Prototype Env", true, [], 0]);
    const r1 = f2.reopen();
    expect([f2.devName("legacy-env", r1), nCalls(credSpy)]).toEqual(["旧开发机", 0]);
    r1.remove("legacy-env");
    expect(f2.hasLeg("legacy-env")).toBe(false);

    for (const id of ["macbook.local", "ssh:macbook@home", "macbook:22@home.local"]) {
      l2.mockReturnValue([desc(id, "Def")]);
      r1.rename(id, "我的设备");
      const r = f2.reopen();
      expect([f2.devName(id, r), f2.saved().devices, f2.saved().legacyNames[id]]).toEqual(["我的设备", [], "我的设备"]);
      r.remove(id);
      expect([f2.hasLeg(id), f2.isRev(id)]).toEqual([false, true]);
    }

    l2.mockReturnValue([desc("known.mac.local", "Def"), desc("offline.mac.local", "Def")]);
    r1.remove("known.mac.local");
    expect(() => r1.remove("unknown.mac.local")).toThrow(BAD_ID);
    r1.rename("offline.mac.local", "我的设备");
    l2.mockReturnValue([]);
    f2.reopen().remove("offline.mac.local");
    expect([f2.isRev("known.mac.local"), f2.isRev("unknown.mac.local"), f2.hasLeg("offline.mac.local"), f2.isRev("offline.mac.local")])
      .toEqual([true, false, false, true]);

    f2.mgr.rename("local", "a".repeat(100));
    expect(f2.view().hubName).toHaveLength(100);
    const base = f2.saved();
    for (const id of ["", " ", " trailing ", "line\nfeed", "control\u0000", "delete\u007f", "a".repeat(257)]) {
      l2.mockReturnValue([desc(id, "Def")]);
      expect(() => f2.mgr.rename(id, "我的设备")).toThrow(BAD_ID);
      writeJson(f2.file, { ...base, legacyNames: { [id]: "我的设备" } });
      expect(() => f2.reopen()).toThrow(CORRUPT);
    }
    for (const patch of [{ localName: "\n" }, { legacyNames: { invalid: "" } }]) {
      writeJson(f2.file, { ...base, ...patch });
      expect(() => f2.reopen()).toThrow(CORRUPT);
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
    `请将这台设备接入现有 Kulo 主脑 ${U}。确保 Node.js 22.24 或更新版本和 npm 可用，按系统运行下面的接入命令，验证设备在线，并打开安装程序输出的本机 Kulo 地址，确认能看到主脑的对话和任务。以后运行安装生成的 kulo 命令，默认连接这个主脑。`,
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
    expect([ms.map((x) => src.slice(x.tokenStart, x.tokenEnd)), ms.every((x) => x.hubUrl === U), safe, new Set(rem.mock.calls[0]![0]), redactInvite(safe, rem), nCalls(rem)])
      .toEqual([[T, T, T, T2], true, src.replaceAll(T2, REDACT).replaceAll(T, REDACT), new Set([T, T2]), safe, 1]);

    for (const b of [nat.replace("KULO-JOIN/1", "KULO-JOIN/2"), nat.replace(U, `${U}/copied-path`), sh.replaceAll(U, "bad-target")]) {
      expect([parseSolo(b), extractJoins(b), redactInvite(b)]).toEqual([undefined, [], b.replaceAll(T, REDACT)]);
    }
    const rem2 = vi.fn();
    const blk = `接入信息\n  ${U} '${T}' \r\n结束`;
    expect([redactInvite(blk, rem2), extractJoins(blk), nCalls(rem2)]).toEqual([blk.replace(T, REDACT), [], 1]);
    for (const prose of [`查阅 ${U} ${T}`, `${U} ${T} 在文档中`, `${U}/path ${T}`, T, "普通消息"]) {
      expect([redactInvite(prose, rem2), mayInvite(prose), mayInvite(JSON.stringify({ text: prose }))]).toEqual([prose, false, false]);
    }
    const large = `${"a".repeat(1_000_001)}\n> ${nat}`;
    expect([nCalls(rem2), redactInvite(large)]).toEqual([1, large.replace(T, REDACT)]);
  });
});

describe("one-time device pairing recovery", () => {
  it("recovers across dropped replies/Hub restart, expires recovery, and invalidates on remove/disable", async () => {
    const f = nameFix();
    let mgr = f.mgr;
    mgr.setEnabled(true);
    let drop = 2;
    const [attempts, issued] = [[] as string[], new Set<string>()];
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
    const cfgPath = j(f.dir, "local", "connection.json");
    const join = () => installDevicePeer({ hubUrl: srv.url, inviteToken, configPath: cfgPath });
    await expect(join()).rejects.toThrow();
    const pending = `${cfgPath}.pending`;
    const attemptFile = j(pending, fs.readdirSync(pending)[0]!);
    const attemptKey = readJson<string>(attemptFile);
    const savedHub = fs.readFileSync(f.file, "utf8");
    expect([
      attempts.length, envMod.readPeerConfig(cfgPath), sha(attemptKey) === attempts[0],
      (fs.statSync(attemptFile).mode & 0o077) === 0 || process.platform === "win32",
      savedHub.includes(attemptKey) || savedHub.includes(inviteToken),
    ]).toEqual([2, null, true, true, false]);

    mgr = f.reopen();
    await expect(installDevicePeer({ hubUrl: srv.url, inviteToken, configPath: j(f.dir, "other", "connection.json") })).rejects.toThrow();
    expect(attempts[2]).not.toBe(attempts[0]);
    drop = 1;
    const res = await join();
    expect([attempts.slice(3), issued.size, envMod.readPeerConfig(cfgPath)?.deviceId, mgr.authenticateClient(res.clientToken), fs.existsSync(attemptFile)])
      .toEqual([[attempts[0], attempts[0]], 1, res.deviceId, res.deviceId, false]);

    const issue = () => ({
      inviteToken: mgr.createInvitation({ hubUrl: L, allowLoopback: true }).inviteToken,
      attemptKey: randomBytes(32).toString("hex"), info: envMod.collectDeviceSystemInfo(),
    });
    const [first, leg] = [issue(), issue()];
    expect(() => mgr.pair({ ...leg, attemptKey: "invalid" })).toThrow(DeviceConnectionError);
    mgr.pair({ ...leg, attemptKey: undefined });
    for (const bad of [leg, { ...leg, attemptKey: undefined }]) expect(() => mgr.pair(bad)).toThrow(DeviceConnectionError);

    mgr.pair(first);
    const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 60 * 60_000);
    expect(() => mgr.pair(first)).toThrow(DeviceConnectionError);
    time.mockRestore();

    const [rem, dis] = [issue(), issue()];
    mgr.remove(mgr.pair(rem).deviceId);
    expect(() => f.reopen().pair(rem)).toThrow(DeviceConnectionError);

    mgr.pair(dis);
    mgr.setEnabled(false);
    expect(() => mgr.pair(dis)).toThrow(DeviceConnectionError);
    mgr.setEnabled(true);
    expect(() => f.reopen().pair(dis)).toThrow(DeviceConnectionError);
  });
});

describe("shareable device IP addresses & network collection", () => {
  const [V, TS, ACT] = ["2001:db9:", "fd7a:115c:a1e0:", "status: active"];
  const P2P = "8051<UP,POINTOPOINT,RUNNING,MULTICAST>";
  const i4 = (ip: string, m = "0xffffff00") => `inet ${ip} netmask ${m}`;
  const i6 = (ip: string, f = "autoconf secured", p = 64) => `inet6 ${ip} prefixlen ${p}${f ? ` ${f}` : ""}`;
  const p2p4 = (ip: string, m = "0xffffffff") => `inet ${ip} --> ${ip} netmask ${m}`;
  const darIf = (n: string, lns: string[], mtu = 1500, fl = "8863<UP,BROADCAST,RUNNING,MULTICAST>") =>
    `${n}: flags=${fl} mtu ${mtu}\n${lns.map((l) => `  ${l}`).join("\n")}`;

  const darwin = [
    darIf("en0", [
      i4("10.0.0.10"), i6("fe80::123%en0", "secured"), i6(`${V}10:1::99`, "autoconf temporary"),
      i6(`${V}10:1::98`, "dynamic"), i6(`${V}10:1::10`), i6("fd00:db8:1::10"),
      i6(`${V}10:2::10`, "deprecated"), i6(`${V}10:3::10`, "tentative"), ACT,
    ]),
    darIf("en8", [i4("10.0.0.20"), i6(`${V}10:1::20`), ACT]),
    darIf("en9", [i4("192.168.9.10"), "status: inactive"]),
    darIf("awdl0", [i6("fd00:db8:1::40", ""), ACT]),
    darIf("utun4", [p2p4("198.18.0.1", "0xfffe0000"), i6("fd00:6152::1", "")], 4000, P2P),
    darIf("utun5", [p2p4("100.100.1.10"), i6(`${TS}:10`, "", 48), i6("fe80::5%utun5", "")], 1280, P2P),
    darIf("utun6", [p2p4("100.70.1.9")], 1280, P2P),
  ].join("\n");

  const ifAddr = (address: string): os.NetworkInterfaceInfo => {
    const v6 = address.includes(":");
    return {
      address, netmask: "", family: v6 ? "IPv6" : "IPv4", mac: "00:00:00:00:00:00",
      internal: false, cidr: `${address}/${v6 ? 64 : 24}`, ...(v6 ? { scopeid: 0 } : {}),
    } as os.NetworkInterfaceInfo;
  };
  const ifMap = (m: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.map(ifAddr)]));
  const lk = (kind: string, x: Record<string, unknown> = {}) => ({ linkinfo: { info_kind: kind }, ...x });
  const lin = (ifname: string, addr_info: unknown[] = [], x: Record<string, unknown> = {}) =>
    ({ ifname, link_type: "ether", flags: ["UP", "LOWER_UP"], operstate: "UP", addr_info, ...x });
  const linUp = (n: string, a: unknown[] = [], x: Record<string, unknown> = {}) =>
    lin(n, a, { flags: ["UP"], operstate: undefined, ...x });
  const la = (local: string, prefixlen = 64, x: Record<string, unknown> = {}) => ({ local, prefixlen, ...x });
  const ad = (name: string, index: number, physical: boolean, up: boolean, description?: string) =>
    ({ name, index, physical, up, ...(description ? { description } : {}) });
  const wa = (index: number, address: string, x: Record<string, unknown> = {}) => ({
    index, address, prefixLength: address.includes(":") ? 64 : 24,
    state: "Preferred", suffixOrigin: "Manual", skipAsSource: false, ...x,
  });

  it("retains LAN/Tailscale IPv4 and global/ULA IPv6, deduplicates IPv6, and excludes non-shareable IPs", () => {
    const ok = ["10.0.0.10", "172.16.3.4", "192.168.1.2", "100.100.1.10", `${V}10:1::1`, "fd00:db8:1::1", `${TS}:10`];
    expect(ok.map(normalizeDeviceIp)).toEqual(ok);
    expect(filterDeviceIps(["FD7A:115C:A1E0:0000:0000:0000:0000:0010", `${TS}:10`, "10.0.0.10", "10.0.0.10", "fe80::1"]))
      .toEqual([`${TS}:10`, "10.0.0.10"]);
    for (const ip of [
      "127.0.0.1", "0.0.0.0", "010.0.0.1", "10.00.0.1", "169.254.1.2", "198.18.0.1", "198.19.255.1", "224.0.0.1",
      "255.255.255.255", "256.1.1.1", "::", "::1", "2001:db8::1", "2001:0db8::1", "2001:db8::", "fe80::1", "fe90::1", "febf::1",
      "ff02::1", "fec0::1", "fe80::1%en0", "::ffff:127.0.0.1", "not-an-ip", "fd00:::1", "fd00::1/path",
    ]) expect(normalizeDeviceIp(ip), ip).toBeUndefined();
  });

  it.each([
    ["Darwin LAN+TS", darwin, ["10.0.0.10", `${V}10:1::10`, "fd00:db8:1::10", "10.0.0.20", `${V}10:1::20`, "100.100.1.10", `${TS}:10`]],
    ["Darwin v6", darIf("en0", [i6(`${V}1::1`, "secured"), i6(`${V}2::1`, "detached"), i6(`${V}3::1`, "duplicated"), ACT]), [`${V}1::1`]],
    ["Darwin bridge", [
      darIf("en0", [ACT]),
      darIf("bridge0", ["member: en0 flags=3<LEARNING,DISCOVER>", i4("192.168.20.1"), ACT]),
      darIf("bridge100", ["member: vmenet0 flags=3<LEARNING,DISCOVER>", i4("192.168.64.1"), ACT]),
    ].join("\n"), ["192.168.20.1"]],
    ["Darwin temp v6", darIf("en0", [i6(`${V}1::1`, "autoconf temporary"), i6(`${V}1::2`, "autoconf temporary"), i6(`${V}1::3`, "autoconf secured deprecated"), ACT]), [`${V}1::1`]],
  ] as const)("parses %s", (_l, raw, exp) => expect(selIps(parseDar(raw))).toEqual([...exp]));

  it.each([
    ["Linux flags+TS", [
      lin("enp2s0", [
        la("192.168.1.4", 24), la(`${V}1::4`, 64, { mngtmpaddr: true, flags: ["mngtmpaddr", "stable-privacy"] }),
        la(`${V}1::5`, 64, { temporary: true }), la(`${V}2::4`, 64, { deprecated: true }),
        la(`${V}3::4`, 64, { preferred_life_time: 0 }), la(`${V}4::4`, 64, { tentative: true }),
        la(`${V}5::4`, 64, { dadfailed: true }), la("fd00:db8::4"),
      ], { ifindex: 2 }),
      linUp("docker0", [la("172.17.0.1", 16)]),
      linUp("veth123", [la("10.1.0.2", 24)], lk("veth")),
      linUp("wg0", [la("10.50.0.2", 24)], lk("wireguard", { link_type: "none" })),
      lin("tailscale0", [la("100.100.1.4", 32), la(`${TS}:4`, 128)], { link_type: "none", flags: ["UP", "POINTOPOINT"], operstate: "UNKNOWN" }),
      lin("eth9", [la("10.99.0.2", 24)], { flags: ["UP"], operstate: "DOWN" }),
    ], ["192.168.1.4", `${V}1::4`, "fd00:db8::4", "100.100.1.4", `${TS}:4`]],
    ["Linux phys bridge", [
      linUp("br0", [la("192.168.20.1", 24)], lk("bridge", { ifindex: 5 })),
      linUp("enp3s0", [], { master: "br0" }),
      linUp("enp4s0", []),
      linUp("br1", [la("192.168.30.1", 24)], lk("bridge")),
    ], ["192.168.20.1"]],
    ["Linux container", [lin("eth0", [la("172.20.0.2", 16)], lk("veth")), lin("veth123", [la("172.20.0.1", 16)], lk("veth"))], ["172.20.0.2"]],
    ["Linux VM bridge", [
      lin("br0", [la("192.168.64.1", 24)], lk("bridge", { ifindex: 5 })),
      lin("enp3s0", [], { flags: ["UP"], operstate: "DOWN", master: "br0" }),
      lin("tap0", [], lk("tun", { master: "br0" })),
      lin("veth123", [], lk("veth", { master: "br0" })),
    ], []],
  ] as const)("parses %s", (_l, data, exp) => expect(selIps(parseLin(JSON.stringify(data)))).toEqual([...exp]));

  it("parses Windows, handles fallback/cache/errors, and filters device views", () => {
    const tmp = {
      adapters: [ad("Ethernet", 1, true, true)],
      addresses: [wa(1, `${V}1::1`, { suffixOrigin: "Random" }), wa(1, `${V}1::2`, { suffixOrigin: "Random" })],
    };
    const full = {
      adapters: [
        ad("Wi-Fi", 5, true, true), ad("Ethernet 2", 6, true, false),
        ad("vEthernet (Default Switch)", 7, false, true), ad("Tailscale", 8, false, true, "Tailscale Tunnel"),
      ],
      addresses: [
        wa(5, "192.168.1.5", { suffixOrigin: "Dhcp" }), wa(5, `${V}1::5`, { suffixOrigin: "Link" }),
        wa(5, `${V}1::6`, { suffixOrigin: "Random" }), wa(5, "fd00::5", { state: "Deprecated" }),
        wa(5, "fd01::5", { skipAsSource: true }), wa(6, "10.0.0.6", { suffixOrigin: "Dhcp" }),
        wa(7, "172.20.0.1"), wa(8, "100.100.1.5", { prefixLength: 32 }), wa(8, `${TS}:5`, { prefixLength: 128 }),
      ],
    };
    const snap = ifMap({
      en0: ["10.0.0.5", "fe80::1", `${V}1::5`, `${V}1::6`], awdl0: ["fd00::5"],
      utun4: ["198.18.0.1"], utun5: ["100.100.1.5", `${TS}:5`], utun6: ["100.70.1.5"],
    });
    const fail = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
    const fb = mkCol({ platform: "darwin", interfaces: () => snap, run: vi.fn(fail("ENOENT")) });
    const lFb = fbIfs("linux", ifMap({ eth0: ["10.0.0.2"], docker0: ["172.17.0.1"], tun0: ["10.50.0.2"] }));
    expect([selIps(parseWin(JSON.stringify(tmp))), selIps(parseWin(JSON.stringify(full))), fb(), selIps(lFb)]).toEqual([
      [`${V}1::1`], ["192.168.1.5", `${V}1::5`, "100.100.1.5", `${TS}:5`],
      ["10.0.0.5", `${V}1::5`, "100.100.1.5", `${TS}:5`], ["10.0.0.2"],
    ]);

    let cur = ifMap({ en0: ["10.0.0.10"] });
    let now = 1_000;
    const run = vi.fn(() => darwin);
    const cached = mkCol({ platform: "darwin", interfaces: () => cur, run, now: () => now });
    cached().push("bad-caller-mutation");
    expect([cached().includes("bad-caller-mutation"), nCalls(run)]).toEqual([false, 1]);
    cur = ifMap({ en0: ["10.0.0.11"] });
    cached();
    now += 15_001;
    cached();
    expect(run).toHaveBeenCalledTimes(3);
    expect(() => mkCol({ platform: "linux", interfaces: () => ({}), run: () => "bad" })()).toThrow(SyntaxError);
    expect(mkCol({ platform: "linux", interfaces: () => ifMap({ eth0: ["10.0.0.2"] }), run: fail("ETIMEDOUT") })()).toEqual(["10.0.0.2"]);

    const collect = vi.spyOn(envMod, "collectDeviceSystemInfo").mockReturnValue(
      devInfo(["10.0.0.10", "fd00:db8:1::1", `${V}10::1`, "100.100.1.10", `${TS}:1`]),
    );
    const env = new envMod.EnvManager({ enableLocal: false });
    const mgr = new DeviceInterconnectionManager(useTempDir("kulo-net-view-"), env);
    const vw = (o = L) => mgr.view(7788, o);
    expect([vw().devices[0]?.info?.ips.length, vw().hubUrls]).toEqual([5, [
      "http://10.0.0.10:7788", "http://100.100.1.10:7788",
      "http://[fd00:db8:1::1]:7788", `http://[${TS}:1]:7788`,
    ]]);
    collect.mockReturnValue(devInfo(["192.168.2.20", "fd22::20"]));
    expect([vw().devices[0]?.info?.ips, vw().hubUrls]).toEqual([["192.168.2.20", "fd22::20"], ["http://192.168.2.20:7788", "http://[fd22::20]:7788"]]);
    collect.mockReturnValue(devInfo(["10.0.0.196"]));
    expect([vw("http://198.18.0.1:7788").hubUrls, vw("not-a-url").hubUrls, vw("https://kulo.example.test").hubUrls])
      .toEqual([["http://10.0.0.196:7788"], ["http://10.0.0.196:7788"], ["https://kulo.example.test", "http://10.0.0.196:7788"]]);

    mgr.setEnabled(true);
    const leg = devInfo(["10.23.0.8", "FE80::1", "198.18.0.1", "fd00::8", "fd00:0:0:0:0:0:0:8", "::1"]);
    expect(parseDeviceInfo(leg).ips).toEqual(["10.23.0.8", "fd00::8"]);
    const paired = mgr.pair({ inviteToken: mgr.createInvitation({ hubUrl: "http://10.0.0.196:7788" }).inviteToken, info: leg });
    const list = vi.spyOn(env, "listEnvs").mockReturnValue([desc(paired.deviceId, paired.name, "reverse-ws", { rootDir: paired.rootDir, info: leg })]);
    expect(vw().devices[1]?.info?.ips).toEqual(["10.23.0.8", "fd00::8"]);
    const save = vi.spyOn(fs, "renameSync");
    vw();
    list.mockReturnValue([]);
    expect([nCalls(save), vw().devices[1]?.info?.ips]).toEqual([0, ["10.23.0.8", "fd00::8"]]);
    list.mockReturnValue([desc("legacy-env", "legacy", "reverse-ws", { platform: "linux", arch: "x64", info: devInfo(["192.168.1.5", "febf::1", "198.19.0.1"]) })]);
    expect(vw().devices.find((d) => d.id === "legacy-env")?.info?.ips).toEqual(["192.168.1.5"]);
  });
});

describe("Vertex public model directory", () => {
  const now = new Date("2026-11-16T12:00:00Z");
  const D = "https://docs.cloud.google.com";
  const GM = "/gemini/platform/models/";
  const htmlRes = (h: string, status = 200) => new Response(h, { status, headers: { "Content-Type": "text/html" } });
  const sig = (ms = 2000) => AbortSignal.timeout(ms);
  const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
  const ids = (...list: string[]) => list.map((id) => ({ id }));

  beforeEach(() => stubEnv(Object.fromEntries([...proxyKeys, ...proxyKeys.map((k) => k.toLowerCase())].map((k) => [k, ""]))));

  it("parses lifecycle/preview docs, merges safely, fails closed, and isolates credentials", async () => {
    const parsed = parseLife(lifeHtml([
      { id: "gemini-4-carbon" }, { id: "gemini-current", replacement: "gemini-not-published-replacement" },
      { id: "gemini-expired", retired: "November 15, 2026" }, { id: "gemini-retired-today", retired: "November 16, 2026" },
      { id: "gemini-lower-bound", retired: "November 1, 2026 or later" }, { id: "gemini-future", released: "November 17, 2026" },
      ...ids("gemini-3.8-live", "gemini-3.8-flash-tts", "gemini-embedding-2", "gemini-omni-1.2-flash", "gemini-3.1-flash-image"),
    ], ids("gemini-current", "gemini-retired-section")), now);
    expect([parsed.models, [...parsed.retiredIds]]).toEqual([[
      { id: "gemini-4-carbon" }, { id: "gemini-lower-bound" },
      { id: "gemini-3.8-live", purpose: "live" }, { id: "gemini-3.8-flash-tts", purpose: "tts" },
      { id: "gemini-3.1-flash-image", purpose: "image" },
    ], ["gemini-expired", "gemini-retired-today", "gemini-current", "gemini-retired-section"]]);

    const evil = [
      `<a href="https://elsewhere.example${GM}gemini/evil">I</a>`,
      `<a href="https://user:password@docs.cloud.google.com${GM}gemini/credentialed">I</a>`,
      `<a href="javascript:alert(1)">I</a>`,
    ].join("");
    const ov = ovHtml(["3-1-pro", "3-1-pro#versions", "3-flash"]).replace("</div><h2>Gemma", `${evil}</div><h2>Gemma`);
    expect(prevUrls(ov).map((u) => u.href)).toEqual([`${D}${GM}gemini/3-1-pro?hl=en`, `${D}${GM}gemini/3-flash?hl=en`]);
    expect(() => prevUrls(ovHtml([]))).toThrow(/Preview/);
    expect(() => prevUrls(ovHtml(Array.from({ length: 25 }, (_, i) => `future-${i}`)))).toThrow(/上限/);

    const det = detHtml(["gemini-3.1-pro-preview", "gemini-3.1-pro-preview-customtools*"], { contextWindow: 1_048_576, maxTokens: 65_536 });
    expect([
      parsePrev(det, now),
      parsePrev(detHtml(["gemini-future-preview"], { released: "November 17, 2026" }), now),
      parsePrev(detHtml(["gemini-omni-preview"]), now),
    ]).toEqual([[
      { id: "gemini-3.1-pro-preview", contextWindow: 1_048_576, maxTokens: 65_536 },
      { id: "gemini-3.1-pro-preview-customtools", contextWindow: 1_048_576, maxTokens: 65_536 },
    ], [], []]);
    expect(() => parsePrev(det.replace("Model ID", "Unknown field"), now)).toThrow(/Model ID/);
    expect(() => parsePrev(det.replaceAll("January 1, 2026", "recently"), now)).toThrow(/发布日期/);

    const docs = catDocs(["gemini-4-carbon", "gemini-4-hydrogen"], ["gemini-public-preview", "gemini-expired-preview"]);
    docs.set(`${GM}model-versions`, lifeHtml(ids("gemini-4-carbon", "gemini-4-hydrogen"), ids("gemini-expired-preview")));
    const seen: string[] = [];
    const merged = await fetchV(async (u) => {
      seen.push(u.href);
      const b = docs.get(u.pathname);
      if (!b) throw new Error("Unexpected page");
      return htmlRes(b);
    }, sig());
    expect([merged.map((m) => m.id), seen.length, seen.every((u) => u.startsWith(`${D}/`) && u.endsWith("?hl=en"))])
      .toEqual([["gemini-4-carbon", "gemini-4-hydrogen", "gemini-public-preview"], 3, true]);

    const basic = catDocs();
    const cancelled = vi.fn();
    for (const [fn, re, ms] of [
      [(u: URL) => (u.pathname.endsWith("fixture-preview") ? htmlRes("Unavailable", 503) : htmlRes(basic.get(u.pathname)!)), /HTTP 503/, 2000],
      [() => htmlRes("x".repeat(4 * 1024 * 1024 + 1)), /大小限制/, 2000],
      [() => new Response("{}", { headers: { "Content-Type": "application/json" } }), /HTML/, 2000],
      [() => new Response(new ReadableStream({ start() {}, cancel: cancelled }), { headers: { "Content-Type": "text/html" } }), /./, 40],
    ] as const) await expect(fetchV(async (u) => fn(u), sig(ms))).rejects.toThrow(re);
    expect(cancelled).toHaveBeenCalled();

    let gen = 0;
    const reqs: Array<{ url: URL; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
      reqs.push({ url, init });
      if (url.pathname.endsWith("model-versions")) gen++;
      return htmlRes(catDocs([`gemini-new-${gen}`]).get(url.pathname)!);
    });
    vi.stubGlobal("fetch", fetchMock);
    const req = {
      baseUrl: "https://aiplatform.googleapis.com/v1/projects/secret-project/locations/global",
      api: "google-vertex" as const, apiKey: "dummy-should-not-leave", signal: sig(),
    };
    for (const exp of ["gemini-new-1", "gemini-new-2"]) expect((await fetchLiveProviderModels(req)).map((m) => m.id)).toContain(exp);
    for (const { url, init } of reqs) {
      const leak = /dummy-should-not-leave|secret-project|authorization|x-goog/i.test(JSON.stringify(init.headers));
      expect([url.origin, leak]).toEqual([D, false]);
      expect(init).toMatchObject({ cache: "no-store", redirect: "manual" });
    }
    fetchMock.mockImplementation(async () => htmlRes("Unavailable", 503));
    await expect(fetchLiveProviderModels(req)).rejects.toThrow("HTTP 503");
  });

  it("follows bounded same-origin doc redirects and rejects unsafe redirect targets", async () => {
    const redir = (loc?: string, status = 301) => new Response(null, { status, headers: loc !== undefined ? { Location: loc } : {} });
    const nextBase = "/vertex-next/models";
    const movedDocs = new Map([
      [`${nextBase}/model-versions`, lifeHtml(ids("gemini-moved-ga"))],
      [`${nextBase}/google-models`, ovHtml(["next-preview"], nextBase)],
      [`${nextBase}/gemini/next-preview`, detHtml(["gemini-next-preview"])],
    ]);
    const requested: string[] = [];
    const merged = await fetchV(async (u) => {
      requested.push(u.href);
      if (u.pathname === `${GM}model-versions`) return redir(`${nextBase}/model-versions`);
      if (u.pathname === `${GM}google-models`) return redir(`${nextBase}/google-models`, 308);
      if (u.pathname === `${nextBase}/gemini/next-preview` && !u.searchParams.has("hl")) return redir(`${nextBase}/gemini/next-preview?hl=en`);
      const body = movedDocs.get(u.pathname);
      if (!body) throw new Error(`Unexpected path: ${u.href}`);
      return htmlRes(body);
    }, sig());
    expect(merged.map((m) => m.id)).toEqual(["gemini-moved-ga", "gemini-next-preview"]);
    expect(requested.every((href) => href.startsWith(`${D}/`) && href.includes("hl=en"))).toBe(true);

    const basic = catDocs();
    const okOrFail = (fn: (u: URL) => Response) => fetchV(async (u) => fn(u), sig());
    for (const [loc, re] of [
      ["https://evil.example/models", /跨来源/],
      ["http://docs.cloud.google.com/gemini/platform/models/model-versions?hl=en", /跨来源/],
      ["https://u:p@docs.cloud.google.com/gemini/platform/models/model-versions?hl=en", /跨来源/],
      [undefined, /缺少目标地址/],
      [`${GM}model-versions`, /循环重定向/],
    ] as const) {
      await expect(okOrFail((u) => (u.pathname.endsWith("model-versions") ? redir(loc) : htmlRes(basic.get(u.pathname)!)))).rejects.toThrow(re);
    }

    let hops = 0;
    await expect(okOrFail((u) => (u.pathname.endsWith("model-versions") || u.pathname.includes("/hop-") ? redir(`${GM}hop-${++hops}`) : htmlRes(basic.get(u.pathname)!)))).rejects.toThrow(/次数过多/);
  });

  it("parses Month YYYY dates with start/end boundaries and isolates preview doc format drift", async () => {
    const life = parseLife(lifeHtml([
      { id: "gemini-month-live", released: "November 2026", retired: "November 2026" },
      { id: "gemini-month-future", released: "December 2026" },
      { id: "gemini-month-expired", released: "May 2023", retired: "October 2026" },
    ]), now);
    expect([life.models.map((m) => m.id), [...life.retiredIds]]).toEqual([["gemini-month-live"], ["gemini-month-expired"]]);

    expect([
      parsePrev(detHtml(["gemini-decision-2"], { released: "November 2026" }), now).map((m) => m.id),
      parsePrev(detHtml(["gemini-next-month"], { released: "December 2026" }), now).map((m) => m.id),
      parsePrev(detHtml(["gemini-retiring-this-month"], { released: "August 2026", retired: "November 2026" }), now).map((m) => m.id),
      parsePrev(detHtml(["gemini-retired-preview"], { released: "August 2026", retired: "October 2026" }), now).map((m) => m.id),
    ]).toEqual([["gemini-decision-2"], [], ["gemini-retiring-this-month"], []]);
    expect(() => parsePrev(detHtml(["gemini-bad-day"], { released: "February 30, 2026" }), now)).toThrow(/发布日期/);
    expect(() => parsePrev(detHtml(["gemini-bad-rel"], { released: "TBD", retired: "January 28, 2027" }), now)).toThrow(/发布日期/);

    const mixedDocs = new Map([
      [`${GM}model-versions`, lifeHtml(ids("gemini-ga"))],
      [`${GM}google-models`, ovHtml(["good-preview", "drifted-date", "drifted-table", "missing-body"])],
      [`${GM}gemini/good-preview`, detHtml(["gemini-good-preview"], { released: "January 2026" })],
      [`${GM}gemini/drifted-date`, detHtml(["gemini-drifted-date"], { released: "Q2 2027" })],
      [`${GM}gemini/drifted-table`, '<div class="devsite-article-body"><table><tr><th>Title</th><td>Changed</td></tr></table></div>'],
      [`${GM}gemini/missing-body`, "<html><body><main>Redesigned</main></body></html>"],
    ]);
    const isolated = await fetchV(async (u) => htmlRes(mixedDocs.get(u.pathname)!), sig());
    expect(isolated.map((m) => m.id)).toEqual(["gemini-ga", "gemini-good-preview"]);

    const noPreviewSection = new Map([
      [`${GM}model-versions`, lifeHtml(ids("gemini-ga-only"))],
      [`${GM}google-models`, '<div class="devsite-article-body"><h2>Models</h2></div>'],
    ]);
    expect((await fetchV(async (u) => htmlRes(noPreviewSection.get(u.pathname)!), sig())).map((m) => m.id)).toEqual(["gemini-ga-only"]);

    const tooManyPreviews = new Map([
      [`${GM}model-versions`, lifeHtml(ids("gemini-ga-cap"))],
      [`${GM}google-models`, ovHtml(Array.from({ length: 25 }, (_, i) => `p-${i}`))],
    ]);
    await expect(fetchV(async (u) => htmlRes(tooManyPreviews.get(u.pathname)!), sig())).rejects.toThrow(/上限/);
  });

  it.each([
    "<table><tr><td>gemini-missing-body</td></tr></table>",
    '<div class="devsite-article-body"><table></table></div>',
    lifeHtml([{ id: "gemini-invalid-date", released: "recently" }]),
    lifeHtml([{ id: "gemini-invalid-date", retired: "soon" }]),
    lifeHtml([{ id: "gemini-no-longer-current", retired: "November 1, 2026" }]),
  ])("fails on incomplete lifecycle HTML", (h) => expect(() => parseLife(h, now)).toThrow(/Google 官方/));
});
