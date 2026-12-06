import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent as IpcEvt } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isComputerUseRequest as isCuReq,
  isDesktopSystemPermissions as isPerms,
  type ComputerUseResult as CuRes, type EnvNodeDescriptor as EnvDesc,
} from "@kulo/protocol";
import {
  configureDesktopSystemPermissionHandlers as cfgIpc,
  createDesktopSystemPermissions as mkPerms,
  type DesktopPermissionState,
} from "../packages/desktop/src/system-permissions.js";
import { runAgentCli, type AgentCliRunner } from "../packages/env/src/agent-cli.js";
import { ComputerUseService, macosDesktopPermissionSettingsUrl as permUrl } from "../packages/env/src/computer-use.js";
import { makeEnvDescriptor as mkEnv } from "./helpers/domain-fixtures.js";
import { createHubFixture as openHub } from "./helpers/hub-harness.js";
import { createDeferred as defer, registerCleanup as onClean, stubEnv, useTempDir as tmpDir, writeFile } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const PREF = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
const EXT = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_";
const CH = "kulo:system-permissions-";
const SP = "system_permissions_";
const UNSUP = "unsupported";
const [P, PG, A, S, M, RM] = ["permissions", "permission-guide", "accessibility", "screen", "microphone", "remote-mac"] as const;
const raw = { accessibility: { state: "denied" }, screen_recording: { state: "granted" } };
const pair = (a: string, s: string) => [{ kind: A, state: a }, { kind: S, state: s }];
const snap = { platform: "darwin", permissions: pair("denied", "granted") };
const mic = (state: string, platform = "darwin") => ({ platform, permissions: [{ kind: M, state }] });
const desk = (action: typeof P | typeof PG, extra = {}) => ({ tool: "desktop", action, ...extra }) as never;
const failWith = (msg: string) => async () => { throw new Error(msg); };
const match = (got: unknown, exp: object) => expect(got).toMatchObject(exp);

function envFx(
  runner: AgentCliRunner,
  opts: { platform?: NodeJS.Platform; desktopEnabled?: boolean; openSystemSettings?: (u: string, s?: AbortSignal) => Promise<void> } = {},
) {
  const [run, open] = [vi.fn(runner), vi.fn(opts.openSystemSettings ?? (async () => {}))];
  const svc = new ComputerUseService({
    rootDir: tmpDir(), platform: "darwin", desktopEnabled: true, runner: run, ...opts, openSystemSettings: open,
  });
  onClean(() => svc.close());
  return { svc, run, open };
}

function dFx(initial: Exclude<DesktopPermissionState, "unsupported"> = "not-determined", platform: NodeJS.Platform = "darwin") {
  let state = initial;
  const status = vi.fn(() => state);
  const ask = vi.fn(async () => ((state = "granted"), true));
  const open = vi.fn<(url: string) => Promise<void>>(async () => {});
  const perms = mkPerms({ platform, microphoneStatus: status, askForMicrophone: ask, openExternal: open });
  return {
    status, ask, open, perms,
    reqMic: () => perms.requestMicrophone(),
    set: (s: typeof state) => (state = s),
    counts: () => [status.mock.calls.length, ask.mock.calls.length, open.mock.calls.length],
  };
}

describe("system permission protocol & Env service", () => {
  it("validates requests, receipts & macOS settings URLs", () => {
    const cases: Array<[unknown, boolean]> = [
      ...[P, PG].flatMap((action): Array<[unknown, boolean]> => [
        [{ tool: "desktop", action }, true],
        [{ tool: "browser", action }, false],
        [{ tool: "desktop", action, sessionId: "s" }, false],
        [{ tool: "desktop", action, request: true }, false],
      ]),
      [desk(PG, { kind: A }), true], [desk(PG, { kind: S }), true],
      [desk(PG, { kind: M }), false], [desk(P, { kind: A }), false],
      [{ tool: "desktop", action: "permissions --request" }, false],
    ];
    for (const [r, ok] of cases) expect(isCuReq(r)).toBe(ok);
    expect([isPerms(snap), isPerms({ ...snap, guide: "started" })]).toEqual([true, true]);
    for (const bad of [
      { ...snap, guide: "granted" },
      { ...snap, permissions: [snap.permissions[0], snap.permissions[0]] },
      { ...snap, permissions: [{ kind: M, state: "granted" }, snap.permissions[1]] },
      { ...snap, permissions: [{ kind: A, state: true }, snap.permissions[1]] },
      { ...snap, native: raw },
    ]) expect(isPerms(bad)).toBe(false);
    for (const [k, rel, url] of [
      [A, "26.0.0", `${EXT}Accessibility`], [S, "22.0.0", `${EXT}ScreenCapture`],
      [A, "21.6.0", `${PREF}Accessibility`], [S, "21.6.0", `${PREF}ScreenCapture`],
    ] as const) expect(permUrl(k, rel)).toBe(url);
  });

  it("queries silently, guides via System Settings & handles errors", async () => {
    const call = async (data: unknown, req: ReturnType<typeof desk>, opts?: Parameters<typeof envFx>[1]) => {
      const f = envFx(async () => ({ ok: true, data }), opts);
      return { f, res: await f.svc.request(req), args: () => f.run.mock.calls.map(([c]) => c.args) };
    };
    const q = await call({ ...raw, automation: { state: "unknown", private: "x" }, launcher: "/priv" }, desk(P));
    match(q.res, { ok: true, data: snap });
    expect([q.args(), JSON.stringify(q.res).includes("private")]).toEqual([[[P]], false]);

    const g = await call(raw, desk(PG, { kind: A }));
    match(g.res, { ok: true, data: { ...snap, guide: "started" } });
    expect(g.f.open).toHaveBeenCalledWith(permUrl(A), expect.any(AbortSignal));
    expect([g.args(), g.args().flat().some((a) => a === "--guide" || a === "--request")]).toEqual([[[P], [P]], false]);

    const gr = await call(raw, desk(PG, { kind: S }));
    match(gr.res, { ok: true, data: { ...snap, guide: "not_needed" } });
    expect(gr.f.open).not.toHaveBeenCalled();

    const leg = await call({ accessibility: { state: "granted" }, screen_recording: { state: "denied" } }, desk(PG));
    match(leg.res, { ok: true, data: { platform: "darwin", permissions: pair("granted", "denied"), guide: "started" } });
    expect(leg.f.open).toHaveBeenCalledWith(permUrl(S), expect.any(AbortSignal));

    type Edge = [unknown, ReturnType<typeof desk>, Parameters<typeof envFx>[1], Record<string, unknown>, string[][]];
    const edges: Edge[] = [
      [{ ...raw, accessibility: { state: "future" } }, desk(P), undefined, { ok: true, data: { permissions: pair("unknown", "granted") } }, [[P]]],
      [{ accessibility: { state: "granted" } }, desk(P), undefined, { ok: false, error: { code: "CLI_INVALID_OUTPUT" } }, [[P]]],
      [raw, desk(PG, { kind: A }), { openSystemSettings: failWith("fail") }, { ok: false, error: { code: "OPERATION_FAILED" } }, [[P]]],
      [raw, desk(PG), { desktopEnabled: false }, { ok: false, error: { code: "CAPABILITY_DISABLED" } }, []],
    ];
    for (const [data, req, opts, exp, expArgs] of edges) {
      const r = await call(data, req, opts);
      match(r.res, exp);
      expect(r.args()).toEqual(expArgs);
    }
    for (const platform of ["linux", "win32"] as const) {
      const f = envFx(failWith("no"), { platform });
      match(await f.svc.request(desk(P)), { ok: true, data: { platform, permissions: pair(UNSUP, UNSUP) } });
      expect(f.run).not.toHaveBeenCalled();
    }
  });
});

describe("system permission HTTP boundary", () => {
  it("enforces status, guide, auth, origin & receipt guards", async () => {
    const [admin, envTok] = ["sp-admin", "sp-env"];
    stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "" });
    const fx = await openHub({ authToken: admin, enableLocalEnv: false, config: { envTokens: { [RM]: envTok } }, http: true });
    const base = mkEnv({ id: RM, name: "Mac", kind: "reverse-ws", platform: "darwin", arch: "arm64", capabilities: ["agent-desktop"] });
    let desc: EnvDesc | undefined = base;
    vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === RM ? desc : undefined));
    const exec = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(
      async (_id, r): Promise<CuRes> => ({
        tool: r.tool, action: r.action, platform: "darwin", ok: true,
        data: { ...snap, ...(r.action === PG ? { guide: "started" } : {}) },
      }),
    );
    const req = (s = "", o: { method?: string; body?: unknown; token?: string; origin?: string; site?: string } = {}) =>
      fx.api!.request(o.method ?? "GET", `/api/envs/${RM}/system-permissions${s}`, {
        token: o.token ?? admin, body: o.body,
        headers: { origin: o.origin ?? fx.server!.url, ...(o.site ? { "sec-fetch-site": o.site } : {}) },
      });
    const guide = (body: unknown, o = {}) => req("/guide", { ...o, method: "POST", body });

    const ok = await req();
    expect([ok.status, ok.data, ok.headers.get("cache-control")]).toEqual([200, snap, "no-store"]);
    expect(exec).toHaveBeenCalledWith(RM, desk(P), expect.any(AbortSignal));
    exec.mockClear();
    match(await guide({ kind: S }), { status: 200, data: { ...snap, guide: "started" } });
    for (const body of [{}, { kind: M }, { kind: S, request: true }, { kind: "screen;cmd" }]) expect((await guide(body)).status).toBe(400);
    expect(exec).toHaveBeenCalledOnce();
    exec.mockClear();

    for (const [o, code] of [
      [{ token: envTok }, 401], [{ token: "bad" }, 401],
      [{ origin: "https://evil.example" }, 403], [{ site: "cross-site" }, 403],
    ] as const) expect([(await req("", o)).status, (await guide({ kind: A }, o)).status]).toEqual([code, code]);

    const states: Array<[EnvDesc | undefined, number, Record<string, unknown>?]> = [
      [{ ...base, online: false }, 503, { code: `${SP}device_offline` }],
      [{ ...base, capabilities: [] }, 409, { code: `${SP}desktop_disabled` }],
      [undefined, 404],
      [{ ...base, platform: "linux", capabilities: [] }, 200, { platform: "linux", permissions: pair(UNSUP, UNSUP) }],
    ];
    for (const [next, status, data] of states) {
      desc = next;
      const res = await req();
      expect(res.status).toBe(status);
      if (data) match(res.data, data);
    }
    expect([(await guide({ kind: S })).status, exec.mock.calls.length]).toEqual([409, 0]);

    desc = base;
    const baseRes = { tool: "desktop" as const, action: P, platform: "darwin" as const };
    for (const [patch, code] of [
      [{ ok: false, error: { code: "INVALID_INPUT", message: "secret-diag" } }, `${SP}update_required`],
      [{ ok: true, data: { ...snap, private: "secret-diag" } }, `${SP}invalid_response`],
    ] as const) {
      exec.mockResolvedValueOnce({ ...baseRes, ...patch } as CuRes);
      match(await req(), { status: 502, data: { code } });
    }
    exec.mockRejectedValueOnce(new Error("secret-diag"));
    const lost = await req();
    expect([lost.status, lost.text.includes("secret-diag")]).toEqual([503, false]);
  });
});

describe("desktop permissions, IPC & native CLI", () => {
  it("handles mic status, coalescing, URLs & platforms", async () => {
    const d = dFx("denied");
    expect([d.perms.status(), d.counts()]).toEqual([mic("denied"), [1, 0, 0]]);
    const f = dFx();
    expect(await f.reqMic()).toEqual(mic("granted"));
    expect(f.counts().slice(1)).toEqual([1, 0]);
    f.set("denied");
    match(await f.reqMic(), mic("denied"));
    expect(f.open).toHaveBeenCalledWith(`${PREF}Microphone`);

    const dis = dFx();
    dis.ask.mockImplementation(async () => ((dis.set("denied")), false));
    match(await dis.reqMic(), mic("denied"));
    expect(dis.open).not.toHaveBeenCalled();

    for (const s of ["granted", "restricted", "unknown"] as const) {
      const m = dFx(s);
      match(await m.reqMic(), mic(s));
      expect(m.counts().slice(1)).toEqual([0, 0]);
    }
    for (const p of ["linux", "win32"] as const) {
      const m = dFx("granted", p);
      expect(m.perms.status()).toEqual(mic(UNSUP, p));
      match(await m.reqMic(), mic(UNSUP, p));
      await expect(m.perms.openSettings(M)).rejects.toThrow("不支持");
      expect(m.counts()).toEqual([0, 0, 0]);
    }

    const c = dFx();
    const pend = defer<boolean>();
    c.ask.mockImplementationOnce(() => pend.promise);
    const first = c.reqMic();
    expect(c.reqMic()).toBe(first);
    pend.reject(new Error("Native unavailable"));
    await expect(first).rejects.toThrow("Native unavailable");
    match(await c.reqMic(), mic("granted"));
    expect(c.ask).toHaveBeenCalledTimes(2);

    const u = dFx();
    const valid = [
      [A, `${PREF}Accessibility`], [S, `${PREF}ScreenCapture`],
      ["full-disk-access", `${PREF}AllFiles`], ["automation", `${PREF}Automation`],
      ["local-network", `${PREF}LocalNetwork`],
      ["notifications", "x-apple.systempreferences:com.apple.Notifications-Settings.extension"],
    ] as const;
    for (const [k] of valid) await u.perms.openSettings(k);
    expect(u.open.mock.calls.map(([x]) => x)).toEqual(valid.map(([, x]) => x));
    for (const bad of ["camera", "microphone?foo", "__proto__", "https://ex.com", undefined, {}, [M]]) {
      await expect(u.perms.openSettings(bad)).rejects.toThrow("类型无效");
    }
    u.open.mockRejectedValueOnce(new Error("Settings failed"));
    await expect(u.perms.openSettings(M)).rejects.toThrow("Settings failed");
  });

  it("enforces trusted frame, owner lifecycle & IPC args", async () => {
    const f = dFx();
    const origin = "http://127.0.0.1:7799";
    const mf = { origin };
    const [wcDead, winDead] = [vi.fn(() => false), vi.fn(() => false)];
    const owner = { isDestroyed: winDead, webContents: { mainFrame: mf, isDestroyed: wcDead } };
    const ev = { sender: owner.webContents, senderFrame: mf } as unknown as IpcEvt;
    const map = new Map<string, (e: IpcEvt, ...a: unknown[]) => unknown>();
    let curOwner: typeof owner | undefined = owner;
    let curOrigin: string | undefined = origin;
    cfgIpc({
      ipc: { handle: (ch: string, fn: (e: IpcEvt, ...a: unknown[]) => unknown) => map.set(ch, fn) } as Pick<IpcMain, "handle">,
      permissions: f.perms, owner: () => curOwner, rendererOrigin: () => curOrigin,
    });
    const inv = (ch: string, s = ev, ...a: unknown[]) => Promise.resolve().then(() => map.get(ch)!(s, ...a));
    const [st, reqMic, open] = [`${CH}status`, `${CH}request-microphone`, `${CH}open-settings`];

    for (const bad of [
      { sender: {}, senderFrame: mf },
      { sender: owner.webContents, senderFrame: { origin } },
      { sender: owner.webContents, senderFrame: null },
    ]) {
      for (const ch of [st, reqMic, open]) await expect(inv(ch, bad as unknown as IpcEvt, M)).rejects.toThrow("无法从此页面");
    }
    const guards: Array<[string, () => unknown, () => unknown, unknown[]]> = [
      [st, () => (mf.origin = "https://ex.com"), () => (mf.origin = origin), []],
      [st, () => wcDead.mockReturnValue(true), () => wcDead.mockReturnValue(false), []],
      [reqMic, () => winDead.mockReturnValue(true), () => winDead.mockReturnValue(false), []],
      [st, () => (curOrigin = undefined), () => (curOrigin = origin), []],
      [open, () => (curOwner = undefined), () => (curOwner = owner), [S]],
    ];
    for (const [ch, brk, fix, args] of guards) {
      brk();
      await expect(inv(ch, ev, ...args)).rejects.toThrow("无法从此页面");
      fix();
    }
    for (const [ch, args, err] of [
      [st, [{}], "参数无效"], [reqMic, ["camera"], "参数无效"], [open, [], "参数无效"],
      [open, [S, "extra"], "参数无效"], [open, ["file:///private"], "类型无效"],
    ] as Array<[string, unknown[], string]>) await expect(inv(ch, ev, ...args)).rejects.toThrow(err);
    expect(f.counts()).toEqual([0, 0, 0]);
    match(await inv(st), mic("not-determined"));
    expect(f.ask).not.toHaveBeenCalled();
    match(await inv(reqMic), mic("granted"));
    for (const k of [S, "full-disk-access", "automation"]) await inv(open, ev, k);
    expect(f.open.mock.calls.map(([u]) => u)).toEqual([`${PREF}ScreenCapture`, `${PREF}AllFiles`, `${PREF}Automation`]);
  });

  it("runs native agent CLI without a shell & guards errors", async () => {
    const KEY = "KULO_AGENT_BROWSER_PATH";
    const cli = (src: string) => {
      const dir = tmpDir();
      const script = path.join(dir, "tool.mjs");
      writeFile(script, src);
      return { cwd: dir, tool: "agent-browser" as const, args: [] as string[], env: { ...process.env, [KEY]: script } };
    };
    const echo = "let s=''\nfor await (const c of process.stdin) s += c\nconsole.log(JSON.stringify({success:true,args:process.argv.slice(2),input:s}))";
    const text = "$(touch /tmp/never-created); `echo secret`\n--json";
    expect(await runAgentCli({ ...cli(echo), args: ["fill", "@e1", "--", text], input: "piped" }))
      .toEqual({ success: true, args: ["fill", "@e1", "--", text], input: "piped" });
    expect(await runAgentCli(cli("console.log(JSON.stringify({success:false,error:'Refused'}))\nprocess.exitCode=1")))
      .toEqual({ success: false, error: "Refused" });
    const errs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["process.stderr.write('tok')\nconsole.log('priv')\nprocess.exitCode=1", {}, { code: "CLI_INVALID_OUTPUT", message: "agent-browser returned no valid JSON response" }],
      ["console.log(JSON.stringify({success:true,data:{}}))\nprocess.exitCode=7", {}, { code: "CLI_FAILED" }],
      ["setInterval(()=>{},1000)", { timeoutMs: 40 }, { code: "CLI_TIMEOUT" }],
      ["process.stdout.write('x'.repeat(1024*1024+1))", {}, { code: "CLI_OUTPUT_LIMIT" }],
      ["", { env: { [KEY]: "private/secret" } }, { code: "CLI_CONFIGURATION", message: `${KEY} must be an absolute executable path` }],
    ];
    for (const [src, extra, exp] of errs) await expect(runAgentCli({ ...cli(src), ...extra })).rejects.toMatchObject(exp);
    const ctrl = new AbortController();
    const aborted = runAgentCli({ ...cli("setInterval(()=>{},1000)"), signal: ctrl.signal });
    ctrl.abort();
    await expect(aborted).rejects.toMatchObject({ code: "CLI_ABORTED" });
  });
});
