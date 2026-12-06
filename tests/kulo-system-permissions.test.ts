import fs from "node:fs";
import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isComputerUseRequest, isDesktopSystemPermissions, type ComputerUseResult, type EnvNodeDescriptor,
} from "@kulo/protocol";
import {
  configureDesktopSystemPermissionHandlers, createDesktopSystemPermissions, type DesktopPermissionState,
} from "../packages/desktop/src/system-permissions.js";
import { runAgentCli, type AgentCliRunner } from "../packages/env/src/agent-cli.js";
import { ComputerUseService, macosDesktopPermissionSettingsUrl } from "../packages/env/src/computer-use.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const PREF = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
const EXT = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_";
const CH = "kulo:system-permissions-";
const raw = { accessibility: { state: "denied" }, screen_recording: { state: "granted" } };
const pair = (a: string, s: string) => [{ kind: "accessibility", state: a }, { kind: "screen", state: s }];
const snap = { platform: "darwin", permissions: pair("denied", "granted") };
const mic = (state: string, platform = "darwin") => ({ platform, permissions: [{ kind: "microphone", state }] });
const desk = (action: "permissions" | "permission-guide", extra: Record<string, unknown> = {}) =>
  ({ tool: "desktop", action, ...extra }) as never;
const rejectMsg = (msg: string) => async () => {
  throw new Error(msg);
};

type EnvOpts = {
  platform?: NodeJS.Platform;
  desktopEnabled?: boolean;
  openSystemSettings?: (u: string, s?: AbortSignal) => Promise<void>;
};

type ReqOpts = {
  method?: string;
  body?: unknown;
  token?: string;
  origin?: string;
  site?: string;
};

function envFx(runner: AgentCliRunner, opts: EnvOpts = {}) {
  const run = vi.fn(runner);
  const open = vi.fn(opts.openSystemSettings ?? (async () => {}));
  const svc = new ComputerUseService({
    rootDir: useTempDir("kulo-sysperm-"), platform: "darwin", desktopEnabled: true,
    runner: run, ...opts, openSystemSettings: open,
  });
  registerCleanup(() => svc.close());
  return { svc, run, open };
}

function desktopFx(
  initial: Exclude<DesktopPermissionState, "unsupported"> = "not-determined",
  platform: NodeJS.Platform = "darwin",
) {
  let state = initial;
  const status = vi.fn(() => state);
  const ask = vi.fn(async () => {
    state = "granted";
    return true;
  });
  const open = vi.fn<(url: string) => Promise<void>>(async () => {});
  const perms = createDesktopSystemPermissions({ platform, microphoneStatus: status, askForMicrophone: ask, openExternal: open });
  return { status, ask, open, perms, set: (s: typeof state) => (state = s) };
}

const expectIdle = (f: ReturnType<typeof desktopFx>) =>
  expect([f.status, f.ask, f.open].map((m) => m.mock.calls.length)).toEqual([0, 0, 0]);

describe("system permission protocol and Env service", () => {
  it("validates requests, receipts, and macOS settings URLs", () => {
    const reqCases: Array<[unknown, boolean]> = [
      ...["permissions", "permission-guide"].flatMap((action): Array<[unknown, boolean]> => [
        [{ tool: "desktop", action }, true], [{ tool: "browser", action }, false],
        [{ tool: "desktop", action, sessionId: "s" }, false], [{ tool: "desktop", action, request: true }, false],
      ]),
      [{ tool: "desktop", action: "permission-guide", kind: "accessibility" }, true],
      [{ tool: "desktop", action: "permission-guide", kind: "screen" }, true],
      [{ tool: "desktop", action: "permission-guide", kind: "microphone" }, false],
      [{ tool: "desktop", action: "permissions", kind: "accessibility" }, false],
      [{ tool: "desktop", action: "permissions --request" }, false],
    ];
    for (const [r, ok] of reqCases) expect(isComputerUseRequest(r)).toBe(ok);
    expect([isDesktopSystemPermissions(snap), isDesktopSystemPermissions({ ...snap, guide: "started" })]).toEqual([true, true]);
    for (const bad of [
      { ...snap, guide: "granted" },
      { ...snap, permissions: [snap.permissions[0], snap.permissions[0]] },
      { ...snap, permissions: [{ kind: "microphone", state: "granted" }, snap.permissions[1]] },
      { ...snap, permissions: [{ kind: "accessibility", state: true }, snap.permissions[1]] },
      { ...snap, native: raw },
    ]) expect(isDesktopSystemPermissions(bad)).toBe(false);
    for (const [k, rel, url] of [
      ["accessibility", "26.0.0", `${EXT}Accessibility`], ["screen", "22.0.0", `${EXT}ScreenCapture`],
      ["accessibility", "21.6.0", `${PREF}Accessibility`], ["screen", "21.6.0", `${PREF}ScreenCapture`],
    ] as const) expect(macosDesktopPermissionSettingsUrl(k, rel)).toBe(url);
  });

  it("queries silently, guides via System Settings, and handles edge/error cases", async () => {
    const call = async (data: unknown, req: ReturnType<typeof desk>, opts?: EnvOpts) => {
      const f = envFx(async () => ({ ok: true, data }), opts);
      return { f, res: await f.svc.request(req) };
    };
    const q = await call(
      { ...raw, automation: { state: "unknown", private: "x" }, launcher: "/private" },
      desk("permissions"),
    );
    expect(q.res).toMatchObject({ ok: true, data: snap });
    expect(q.f.run.mock.calls.map(([c]) => c.args)).toEqual([["permissions"]]);
    expect(JSON.stringify(q.res)).not.toContain("private");
    const g = await call(raw, desk("permission-guide", { kind: "accessibility" }));
    expect(g.res).toMatchObject({ ok: true, data: { ...snap, guide: "started" } });
    expect(g.f.open)
      .toHaveBeenCalledWith(macosDesktopPermissionSettingsUrl("accessibility"), expect.any(AbortSignal));
    expect(g.f.run.mock.calls.map(([c]) => c.args)).toEqual([["permissions"], ["permissions"]]);
    expect(g.f.run.mock.calls.some(([c]) => c.args.includes("--guide") || c.args.includes("--request")))
      .toBe(false);
    const gr = await call(raw, desk("permission-guide", { kind: "screen" }));
    expect(gr.res).toMatchObject({ ok: true, data: { ...snap, guide: "not_needed" } });
    expect(gr.f.open).not.toHaveBeenCalled();
    const leg = await call(
      { accessibility: { state: "granted" }, screen_recording: { state: "denied" } },
      desk("permission-guide"),
    );
    expect(leg.res).toMatchObject({
      ok: true, data: { platform: "darwin", permissions: pair("granted", "denied"), guide: "started" },
    });
    expect(leg.f.open)
      .toHaveBeenCalledWith(macosDesktopPermissionSettingsUrl("screen"), expect.any(AbortSignal));
    expect((await call({ ...raw, accessibility: { state: "future" } }, desk("permissions"))).res)
      .toMatchObject({ ok: true, data: { permissions: pair("unknown", "granted") } });
    expect((await call({ accessibility: { state: "granted" } }, desk("permissions"))).res)
      .toMatchObject({ ok: false, error: { code: "CLI_INVALID_OUTPUT" } });
    const fail = await call(raw, desk("permission-guide", { kind: "accessibility" }), { openSystemSettings: rejectMsg("fail") });
    expect(fail.res).toMatchObject({ ok: false, error: { code: "OPERATION_FAILED" } });
    expect(fail.f.run.mock.calls.map(([c]) => c.args)).toEqual([["permissions"]]);
    const off = await call(raw, desk("permission-guide"), { desktopEnabled: false });
    expect(off.res).toMatchObject({ ok: false, error: { code: "CAPABILITY_DISABLED" } });
    expect(off.f.run).not.toHaveBeenCalled();
    for (const platform of ["linux", "win32"] as const) {
      const f = envFx(rejectMsg("no"), { platform });
      expect(await f.svc.request(desk("permissions")))
        .toMatchObject({ ok: true, data: { platform, permissions: pair("unsupported", "unsupported") } });
      expect(f.run).not.toHaveBeenCalled();
    }
  });
});

describe("system permission HTTP boundary", () => {
  it("enforces status, guide validation, auth, origin, device state, and receipt guards", async () => {
    const [admin, envTok] = ["sysperm-admin-tok", "sysperm-env-tok"];
    stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "" });
    const fx = await createHubFixture({
      prefix: "kulo-sysperm-http-", authToken: admin, enableLocalEnv: false,
      config: { envTokens: { "remote-mac": envTok } }, http: true,
    });
    const base = makeEnvDescriptor({
      id: "remote-mac", name: "Remote Mac", kind: "reverse-ws",
      platform: "darwin", arch: "arm64", capabilities: ["agent-desktop"],
    });
    let desc: EnvNodeDescriptor | undefined = base;
    vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "remote-mac" ? desc : undefined));
    const exec = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(
      async (_id, r): Promise<ComputerUseResult> => ({
        tool: r.tool, action: r.action, platform: "darwin", ok: true,
        data: { ...snap, ...(r.action === "permission-guide" ? { guide: "started" } : {}) },
      }),
    );
    const req = (s = "", o: ReqOpts = {}) =>
      fx.api!.request(o.method ?? "GET", `/api/envs/remote-mac/system-permissions${s}`, {
        token: o.token ?? admin, body: o.body,
        headers: { origin: o.origin ?? fx.server!.url, ...(o.site ? { "sec-fetch-site": o.site } : {}) },
      });
    const ok = await req();
    expect(ok).toMatchObject({ status: 200, data: snap });
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(exec).toHaveBeenCalledWith("remote-mac", desk("permissions"), expect.any(AbortSignal));
    exec.mockClear();
    expect(await req("/guide", { method: "POST", body: { kind: "screen" } }))
      .toMatchObject({ status: 200, data: { ...snap, guide: "started" } });
    for (const body of [{}, { kind: "microphone" }, { kind: "screen", request: true }, { kind: "screen;cmd" }]) {
      expect((await req("/guide", { method: "POST", body })).status).toBe(400);
    }
    expect(exec).toHaveBeenCalledOnce();
    exec.mockClear();
    for (const [o, code] of [
      [{ token: envTok }, 401], [{ token: "unknown" }, 401],
      [{ origin: "https://foreign.example" }, 403], [{ site: "cross-site" }, 403],
    ] as const) {
      expect((await req("", o)).status).toBe(code);
      expect((await req("/guide", { ...o, method: "POST", body: { kind: "accessibility" } })).status).toBe(code);
    }
    const devStates: Array<[EnvNodeDescriptor | undefined, number, Record<string, unknown>?]> = [
      [{ ...base, online: false }, 503, { code: "system_permissions_device_offline" }],
      [{ ...base, capabilities: [] }, 409, { code: "system_permissions_desktop_disabled" }],
      [undefined, 404],
      [{ ...base, platform: "linux", capabilities: [] }, 200, { platform: "linux", permissions: pair("unsupported", "unsupported") }],
    ];
    for (const [next, status, data] of devStates) {
      desc = next;
      const res = await req();
      expect(res.status).toBe(status);
      if (data) expect(res.data).toMatchObject(data);
    }
    expect((await req("/guide", { method: "POST", body: { kind: "screen" } })).status).toBe(409);
    expect(exec).not.toHaveBeenCalled();
    desc = base;
    exec.mockResolvedValueOnce({
      tool: "desktop", action: "permissions", platform: "darwin", ok: false,
      error: { code: "INVALID_INPUT", message: "secret-diag" },
    });
    expect(await req()).toMatchObject({ status: 502, data: { code: "system_permissions_update_required" } });
    exec.mockResolvedValueOnce({
      tool: "desktop", action: "permissions", platform: "darwin", ok: true,
      data: { ...snap, private: "secret-diag" },
    });
    expect(await req()).toMatchObject({ status: 502, data: { code: "system_permissions_invalid_response" } });
    exec.mockRejectedValueOnce(new Error("secret-diag"));
    const lost = await req();
    expect(lost.status).toBe(503);
    expect(lost.text).not.toContain("secret-diag");
  });
});

describe("desktop system permissions, IPC, and native agent CLI", () => {
  it("handles microphone status/request/coalescing, URL allowlist, and platform guards", async () => {
    const d = desktopFx("denied");
    expect(d.perms.status()).toEqual(mic("denied"));
    expect([d.status.mock.calls.length, d.ask.mock.calls.length, d.open.mock.calls.length]).toEqual([1, 0, 0]);
    const f = desktopFx();
    await expect(f.perms.requestMicrophone()).resolves.toEqual(mic("granted"));
    expect([f.ask.mock.calls.length, f.open.mock.calls.length]).toEqual([1, 0]);
    f.set("denied");
    await expect(f.perms.requestMicrophone()).resolves.toMatchObject(mic("denied"));
    expect(f.open).toHaveBeenCalledWith(`${PREF}Microphone`);
    const dis = desktopFx();
    dis.ask.mockImplementation(async () => {
      dis.set("denied");
      return false;
    });
    await expect(dis.perms.requestMicrophone()).resolves.toMatchObject(mic("denied"));
    expect(dis.open).not.toHaveBeenCalled();
    for (const s of ["granted", "restricted", "unknown"] as const) {
      const m = desktopFx(s);
      await expect(m.perms.requestMicrophone()).resolves.toMatchObject(mic(s));
      expect([m.ask.mock.calls.length, m.open.mock.calls.length]).toEqual([0, 0]);
    }
    for (const p of ["linux", "win32"] as const) {
      const m = desktopFx("granted", p);
      expect(m.perms.status()).toEqual(mic("unsupported", p));
      await expect(m.perms.requestMicrophone()).resolves.toMatchObject(mic("unsupported", p));
      await expect(m.perms.openSettings("microphone")).rejects.toThrow("不支持");
      expectIdle(m);
    }
    const c = desktopFx();
    let failReq!: (err: Error) => void;
    c.ask.mockImplementationOnce(() => new Promise<boolean>((_, r) => (failReq = r)));
    const first = c.perms.requestMicrophone();
    expect(c.perms.requestMicrophone()).toBe(first);
    failReq(new Error("Native request unavailable"));
    await expect(first).rejects.toThrow("Native request unavailable");
    await expect(c.perms.requestMicrophone()).resolves.toMatchObject(mic("granted"));
    expect(c.ask).toHaveBeenCalledTimes(2);
    const u = desktopFx();
    const valid = [
      ["accessibility", `${PREF}Accessibility`], ["screen", `${PREF}ScreenCapture`],
      ["full-disk-access", `${PREF}AllFiles`], ["automation", `${PREF}Automation`],
      ["local-network", `${PREF}LocalNetwork`],
      ["notifications", "x-apple.systempreferences:com.apple.Notifications-Settings.extension"],
    ] as const;
    for (const [k] of valid) await u.perms.openSettings(k);
    expect(u.open.mock.calls.map(([x]) => x)).toEqual(valid.map(([, x]) => x));
    for (const bad of ["camera", "microphone?foo", "__proto__", "https://ex.com", undefined, {}, ["microphone"]]) {
      await expect(u.perms.openSettings(bad)).rejects.toThrow("类型无效");
    }
    u.open.mockRejectedValueOnce(new Error("Settings failed"));
    await expect(u.perms.openSettings("microphone")).rejects.toThrow("Settings failed");
  });

  it("enforces trusted frame, owner lifecycle, and args on permission IPC handlers", async () => {
    const f = desktopFx();
    const origin = "http://127.0.0.1:7799";
    const mf = { origin };
    const owner = { isDestroyed: vi.fn(() => false), webContents: { mainFrame: mf, isDestroyed: vi.fn(() => false) } };
    const ev = { sender: owner.webContents, senderFrame: mf } as unknown as IpcMainInvokeEvent;
    const map = new Map<string, (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown>();
    let curOwner: typeof owner | undefined = owner;
    let curOrigin: string | undefined = origin;
    configureDesktopSystemPermissionHandlers({
      ipc: { handle: (ch: string, fn: (e: IpcMainInvokeEvent, ...a: unknown[]) => unknown) => map.set(ch, fn) } as Pick<IpcMain, "handle">,
      permissions: f.perms, owner: () => curOwner, rendererOrigin: () => curOrigin,
    });
    const inv = (ch: string, s = ev, ...a: unknown[]) => Promise.resolve().then(() => map.get(ch)!(s, ...a));
    const [st, reqMic, open] = [`${CH}status`, `${CH}request-microphone`, `${CH}open-settings`];
    for (const bad of [{ sender: {}, senderFrame: mf }, { sender: owner.webContents, senderFrame: { origin } }, { sender: owner.webContents, senderFrame: null }]) {
      for (const ch of [st, reqMic, open]) {
        await expect(inv(ch, bad as unknown as IpcMainInvokeEvent, "microphone")).rejects.toThrow("无法从此页面");
      }
    }
    const guards: Array<[string, () => unknown, () => unknown, unknown[]]> = [
      [st, () => (mf.origin = "https://ex.com"), () => (mf.origin = origin), []],
      [st, () => owner.webContents.isDestroyed.mockReturnValue(true), () => owner.webContents.isDestroyed.mockReturnValue(false), []],
      [reqMic, () => owner.isDestroyed.mockReturnValue(true), () => owner.isDestroyed.mockReturnValue(false), []],
      [st, () => (curOrigin = undefined), () => (curOrigin = origin), []],
      [open, () => (curOwner = undefined), () => (curOwner = owner), ["screen"]],
    ];
    for (const [ch, brk, fix, args] of guards) {
      brk();
      await expect(inv(ch, ev, ...args)).rejects.toThrow("无法从此页面");
      fix();
    }
    for (const [ch, args, err] of [
      [st, [{}], "参数无效"], [reqMic, ["camera"], "参数无效"], [open, [], "参数无效"],
      [open, ["screen", "extra"], "参数无效"], [open, ["file:///private"], "类型无效"],
    ] as Array<[string, unknown[], string]>) await expect(inv(ch, ev, ...args)).rejects.toThrow(err);
    expectIdle(f);
    await expect(inv(st)).resolves.toMatchObject(mic("not-determined"));
    expect(f.ask).not.toHaveBeenCalled();
    await expect(inv(reqMic)).resolves.toMatchObject(mic("granted"));
    for (const k of ["screen", "full-disk-access", "automation"]) await inv(open, ev, k);
    expect(f.open.mock.calls.map(([u]) => u)).toEqual([`${PREF}ScreenCapture`, `${PREF}AllFiles`, `${PREF}Automation`]);
  });

  it("runs native agent CLI without a shell and enforces output/timeout/abort/path guards", async () => {
    const cli = (src: string) => {
      const dir = useTempDir("kulo-agent-cli-");
      const script = path.join(dir, "tool.mjs");
      fs.writeFileSync(script, src);
      return { cwd: dir, tool: "agent-browser" as const, args: [] as string[], env: { ...process.env, KULO_AGENT_BROWSER_PATH: script } };
    };
    const echo = "let s=''\nfor await (const c of process.stdin) s += c\nconsole.log(JSON.stringify({success:true,args:process.argv.slice(2),input:s}))";
    const text = "$(touch /tmp/never-created); `echo secret`\n--json";
    expect(await runAgentCli({ ...cli(echo), args: ["fill", "@e1", "--", text], input: "piped" }))
      .toEqual({ success: true, args: ["fill", "@e1", "--", text], input: "piped" });
    expect(await runAgentCli(cli("console.log(JSON.stringify({success:false,error:'Refused'}))\nprocess.exitCode=1")))
      .toEqual({ success: false, error: "Refused" });
    const errCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        "process.stderr.write('tok')\nconsole.log('priv')\nprocess.exitCode=1",
        {},
        { code: "CLI_INVALID_OUTPUT", message: "agent-browser returned no valid JSON response" },
      ],
      ["console.log(JSON.stringify({success:true,data:{}}))\nprocess.exitCode=7", {}, { code: "CLI_FAILED" }],
      ["setInterval(()=>{},1000)", { timeoutMs: 40 }, { code: "CLI_TIMEOUT" }],
      ["process.stdout.write('x'.repeat(1024*1024+1))", {}, { code: "CLI_OUTPUT_LIMIT" }],
      [
        "",
        { env: { KULO_AGENT_BROWSER_PATH: "private/secret-token" } },
        { code: "CLI_CONFIGURATION", message: "KULO_AGENT_BROWSER_PATH must be an absolute executable path" },
      ],
    ];
    for (const [src, extra, exp] of errCases) await expect(runAgentCli({ ...cli(src), ...extra })).rejects.toMatchObject(exp);
    const ctrl = new AbortController();
    const aborted = runAgentCli({ ...cli("setInterval(()=>{},1000)"), signal: ctrl.signal });
    ctrl.abort();
    await expect(aborted).rejects.toMatchObject({ code: "CLI_ABORTED" });
  });
});
