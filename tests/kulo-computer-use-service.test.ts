import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  BROWSER_V2_CAPABILITY, browserRequestWantsAutoSnapshot, computerUseEnvDeadlineMs,
  computerUseRpcTimeoutMs, hasBrowserV2Capability, isBrowserBatchReadOnly,
  isComputerUseRequest, isComputerUseResult,
  type ComputerPreviewUpdate, type ComputerUseRequest as CuReq, type ComputerUseResult,
} from "@kulo/protocol";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { AgentCliError, type AgentCliRunner } from "../packages/env/src/agent-cli.js";
import {
  parseMacosChromeBackgroundTasksStatus, resolveManagedBrowserExecutable,
} from "../packages/env/src/computer-browser-host.js";
import {
  ComputerUseService, computerUseConfiguration, type ComputerUseServiceOptions,
} from "../packages/env/src/computer-use.js";
import {
  computerUseSessionId, createComputerUseTools, type ComputerUseScope,
} from "../packages/hub/src/tools-computer-use.js";
import {
  allToolResults, collectContextTools, createHubFixture, reportTurn, sendAndWait,
  setExecutionTrustMode, textTurn, toolResults, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import {
  createDeferred, createGate, makeExecutable, readJson, registerCleanup, stubEnv, useTempDir, writeFile,
} from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type CmdCall = Parameters<AgentCliRunner>[0];
const [U, TE, RNA] = ["https://example.com", "TextEdit", "REF_NOT_AUTHORIZED"];
const [KB, KD, KH] = ["kulo_browser", "kulo_desktop", "kulo_computer_handoff"];
const [NS, WS, SMC, MC] = [{ returnSnapshot: false }, { returnSnapshot: true }, { snapshotMode: "compact" }, { mode: "compact" }];
const OBS = { observationRequired: true };
const js = JSON.stringify;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b);
const rThr = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const S_OK = (data: unknown = {}) => ({ success: true, data });
const snap = (snapshot: string, refs: Rec = { e1: { role: "textbox", name: "Name" } }, x: Rec = {}) => S_OK({ snapshot, refs, ...x });
const B_SNAP = snap('- textbox "Name" [ref=e1]');
const D_SNAP = {
  ok: true,
  data: { app: TE, snapshot_id: "s123", complete: true, tree: { role: "window", children: [{ role: "textbox", ref_id: "@s123:e1" }] } },
};
const lc = (launched: boolean) => ({ launched, reused: !launched, relaunchedBrowser: false });
const bReq = (action: string, x: Rec = {}) => ({ tool: "browser", action, sessionId: "kulo-test", ...x });
const dReq = (action: string, x: Rec = {}) => ({ tool: "desktop", action, sessionId: "kulo-test", ...x });
const st = (action: string, x: Rec = {}) => ({ action, ...x });
const bat = (steps: unknown[], x: Rec = {}) => bReq("batch", { steps, ...x });
const ok = (v: unknown, data?: unknown) => mo(v, data !== undefined ? { ok: true, data } : { ok: true });
const fail = (v: unknown, code: string, message?: string) => mo(v, { ok: false, error: message ? { code, message } : { code } });
const noLeak = (v: unknown, xs: string[]) => {
  const raw = js(v);
  for (const x of xs) expect(raw).not.toContain(x);
};
const onCmd = (map: Record<string, (c: CmdCall) => unknown>, fallback: (c: CmdCall) => unknown = () => S_OK()): AgentCliRunner => async (c) => {
  for (const [k, fn] of Object.entries(map)) if (c.args.includes(k)) return fn(c);
  return fallback(c);
};

afterEach(() => vi.restoreAllMocks());

function svcFx(opts: Partial<Omit<ComputerUseServiceOptions, "rootDir">> & { btm?: "allowed" | "disallowed" } = {}) {
  const { btm = "allowed", ...rest } = opts;
  const rootDir = useTempDir("kcu-", { realpath: false });
  const defRunner: AgentCliRunner = async (r) => {
    if (r.tool !== "agent-browser") {
      return r.args.includes("snapshot") ? structuredClone(D_SNAP) : { ok: true, data: { accessibility: { state: "granted" } } };
    }
    if (r.args.includes("doctor")) return { success: true, checks: [{ id: "chrome.binary", status: "pass" }], summary: { pass: 1, warn: 0 } };
    if (r.args.includes("snapshot")) return structuredClone(B_SNAP);
    if (r.args.includes("batch")) return [{ index: 0, success: true, result: { value: "input should be omitted" } }];
    return S_OK();
  };
  const runner = vi.fn<AgentCliRunner>(rest.runner ?? defRunner);
  const svc = new ComputerUseService({
    rootDir, platform: "darwin", browserEnabled: true, desktopEnabled: true,
    resolveBrowserExecutable: () => ({}), checkMacosChromeBackgroundTasks: async () => btm, ...rest, runner,
  });
  const unreg = registerCleanup(() => svc.close());
  const req = (tool: "browser" | "desktop", action: string, x: Rec = {}, sid = "one") =>
    svc.request({ tool, action, ...(action === "status" ? {} : { sessionId: sid }), ...x } as CuReq);
  return {
    svc, runner, rootDir, unreg,
    b: (a: string, x?: Rec, s?: string) => req("browser", a, x, s),
    d: (a: string, x?: Rec, s?: string) => req("desktop", a, x, s),
    open: (s = "one", x: Rec = {}) => req("browser", "open", { url: U, ...x }, s),
    last: () => runner.mock.calls.at(-1)![0],
    n: () => runner.mock.calls.length,
    closes: () => runner.mock.calls.filter(([c]) => c.args.includes("close")).length,
  };
}

function toolFx(readOnly = false) {
  const scope: ComputerUseScope = {
    ticketId: "ticket-a", conversationId: 8, runEpoch: 1, envId: "win-env", readOnly, assertActive: vi.fn(async () => {}),
  };
  const execute = vi.fn(async (_e: string, r: CuReq): Promise<ComputerUseResult> => ({
    tool: r.tool, action: r.action, ...("sessionId" in r ? { sessionId: r.sessionId } : {}),
    platform: "win32", ok: true, data: { snapshot: "button" },
  }));
  const [opened, observed, closed] = [vi.fn(), vi.fn(), vi.fn()];
  const [B, D] = createComputerUseTools({
    scope: async () => scope, execute, sessionOpened: opened, sessionObserved: observed, sessionClosed: closed,
  });
  const sid = computerUseSessionId(scope);
  return {
    scope, execute, opened, observed, closed, B: B!, D: D!, sid,
    rb: (args: Rec, ctx = BG) => B!.execute(args as never, {} as never, ctx),
    rd: (args: Rec, ctx = BG) => D!.execute(args as never, {} as never, ctx),
    lastReq: (want: Rec) => expect(execute).toHaveBeenLastCalledWith("win-env", want, undefined),
  };
}

async function openCuHub(
  respond: ScriptedFn,
  opts: { idleMs?: number; onReq?: (r: CuReq) => Promise<void>; desktopData?: Rec } = {},
) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
    KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "", KULO_COMPUTER_USE: "browser",
  });
  const fx = await createHubFixture({
    prefix: "kch-", enableLocalEnv: true, modelId: "cu-m",
    hubInit: opts.idleMs ? { orchestratorBrowserIdleMs: opts.idleMs } : undefined, respond,
  });
  const openSessions = new Set<string>();
  const native = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(async (_e, r) => {
    await opts.onReq?.(r);
    const base = { tool: r.tool, action: r.action, ...("sessionId" in r ? { sessionId: r.sessionId } : {}), platform: process.platform };
    if (r.action === "open") openSessions.add(r.sessionId);
    else if (r.action === "close" && !openSessions.delete(r.sessionId)) {
      return { ...base, ok: false, error: { code: "SESSION_NOT_FOUND", message: "closed" } } as ComputerUseResult;
    }
    const data = r.tool === "desktop" && opts.desktopData ? opts.desktopData : { source: "fake-env", title: "App" };
    return { ...base, ok: true, data } as ComputerUseResult;
  });
  const disp = (commandId: string, extra: Rec = {}) =>
    fx.hub.dispatchTicket({ commandId, title: "web", goal: "use", scope: "browser", role: "coder", envId: "local", ...extra });
  const completed = async (id: string) => {
    await vi.waitFor(async () => {
      const s = await fx.hub.harness.snapshot(KuloStateDoc, BG);
      const tk = s?.tickets[id];
      eq([tk?.status, Boolean(tk?.cleanupPending), s?.slots.holders.includes(id)], ["ready", false, false]);
    }, { timeout: 10_000, interval: 20 });
    return (await fx.hub.inspectTicketDetail(id)).ticket;
  };
  const convRes = async (cid: number, tool = KB) =>
    allToolResults(await (await fx.hub.harness.conversation(cid as ConversationId, BG))!.context(BG), tool);
  return {
    hub: fx.hub, native, openSessions, disp, completed, convRes,
    previews: (t: string) => fx.hub.listComputerPreviews(t),
    rootRes: async (tool: string) => allToolResults(await fx.hub.rootConversation.context(BG), tool),
    send: async (t: string) => (await sendAndWait(fx.hub, t)).status,
  };
}

async function workerHub(onReq?: (r: CuReq) => Promise<void>) {
  let ops: Array<{ action: string; url?: string; ref?: string }> = [];
  let step = 0;
  const workerTools: string[][] = [];
  const h = await openCuHub((ctx) => {
    const tools = [...collectContextTools(ctx)];
    if (!tools.includes("kulo_report")) return textTurn("ack");
    if (!tools.includes(KB)) return toolTurn("tool_search", { query: "browser desktop", limit: 3 });
    workerTools.push(tools);
    const op = ops[step++];
    return op ? toolTurn(KB, op) : step === ops.length + 1 ? reportTurn("done") : textTurn("ok");
  }, { onReq });
  const setOps = (next: typeof ops) => {
    ops = next;
    step = 0;
  };
  return { ...h, workerTools, setOps };
}

describe("computer-use protocol boundary", () => {
  it("requests, v2 modes, batches, deadlines & receipts", () => {
    const [e1, e2, e3] = ["@e1", "@e2", "@e3"];
    const fl = (ref: string, text: string) => st("fill", { ref, text });
    const tp = (ref: string, text: string) => st("type", { ref, text });
    const ck = (ref: string) => st("click", { ref });
    const wt = (x: Rec) => st("wait", x);
    const scD = (amount: number, x?: Rec) => ({ direction: "down", amount, ...x });
    const gu = st("get-url");
    for (const v of [
      bReq("open", { url: U }), dReq("click", { app: TE, ref: "@sabc:e3" }), bReq("scroll", scD(600)),
      bReq("wait", { text: "Loaded", timeoutMs: 3000 }), bReq("wait", { ref: e2, timeoutMs: 3000 }),
      dReq("scroll", scD(4, { app: "Finder", ref: "@sabc:e1" })), dReq("wait", { app: "Finder", text: "button:OK", timeoutMs: 5000 }),
      bReq("snapshot", { mode: "interactive" }), bReq("snapshot", MC), bReq("open", { url: U, ...NS, ...SMC }),
      bReq("click", { ref: e1, ...WS, snapshotMode: "interactive" }), bReq("scroll", scD(400, NS)),
      bReq("back", { ...WS, ...SMC }), bReq("forward", NS), bReq("fill", { ref: e1, text: "a", ...WS, ...SMC }),
      bReq("type", { ref: e1, text: "b", ...NS }),
      bat([fl(e1, "a"), tp(e2, "b"), ck(e3), wt({ text: "W", timeoutMs: 8000 }), st("snapshot", MC)], { ...WS, snapshotMode: "interactive" }),
      bat([st("scroll", scD(500)), st("back"), st("forward"), gu, st("get-text")]),
      bat([wt({ text: "A", timeoutMs: 10_000 }), wt({ text: "B", timeoutMs: 5_000 })]),
      bat(["A", "B", "C"].map((text) => wt({ text }))),
      bat([fl(e1, "a".repeat(10_000)), tp(e2, "b".repeat(10_000))]),
    ]) eq(isComputerUseRequest(v), true);
    for (const v of [
      ...["file:///etc/passwd", "javascript:alert(1)", "https://account:password@example.com"].map((url) => bReq("open", { url })),
      { tool: "browser", action: "snapshot", sessionId: "../other" }, bReq("click", { ref: "#sel" }),
      dReq("click", { app: TE, ref: e3 }), dReq("snapshot", { app: TE, headed: true }),
      { tool: "browser", action: "status", envId: "unapproved" }, bReq("scroll", { direction: "diagonal", amount: 600 }),
      bReq("scroll", scD(99_999)), bReq("wait"), bReq("wait", { text: "L", timeoutMs: 60_000 }),
      dReq("scroll", scD(50, { app: "Finder", ref: "@sabc:e1" })), bReq("snapshot", { mode: "full" }),
      bReq("snapshot", WS), bReq("snapshot", SMC), dReq("snapshot", { app: "Finder", ...MC }), bReq("open", { url: U, ...MC }),
      bReq("click", { ref: e1, returnSnapshot: "true" }), bReq("click", { ref: e1, snapshotMode: "raw" }),
      bReq("get-url", WS), bReq("get-text", SMC), bReq("wait", { text: "ok", ...WS }), bReq("close", NS), bat([]),
      bat(Array.from({ length: 6 }, () => gu)), bat([st("batch", { steps: [gu] })]),
      bat([st("open", { url: U })]), bat([st("close")]), bat([st("status")]), dReq("batch", { steps: [gu] }),
      bat([st("click", { ref: e1, ...MC })]), bat([st("get-url", MC)]), bat([st("snapshot", { mode: "full" })]),
      bat([st("get-url", { extra: true })]), bat([gu], { extra: 1 }),
      bat([wt({ text: "A", timeoutMs: 10_000 }), wt({ text: "B", timeoutMs: 5_001 })]),
      bat(["A", "B", "C", "D"].map((text) => wt({ text }))),
      bat([fl(e1, "a".repeat(10_000)), tp(e2, "b".repeat(10_001))]),
      bat([fl(e1, "中".repeat(7_000))]), bat([fl(e1, "bad\0null")]),
    ]) eq(isComputerUseRequest(v), false);
    eq(
      [BROWSER_V2_CAPABILITY, hasBrowserV2Capability(["agent-browser"]), hasBrowserV2Capability(["agent-browser", "agent-browser-v2"])],
      ["agent-browser-v2", false, true],
    );
    for (const [r, want] of [
      [bReq("open", { url: U }), true], [bReq("open", { url: U, ...NS }), false],
      [bReq("fill", { ref: e1, text: "x" }), false], [bReq("fill", { ref: e1, text: "x", ...WS }), true],
      [bat([ck(e1)]), true], [bat([ck(e1), st("snapshot")]), false], [bat([ck(e1)], NS), false],
    ] as Array<[unknown, boolean]>) eq(browserRequestWantsAutoSnapshot(r as CuReq), want);
    eq([isBrowserBatchReadOnly([gu, st("get-text"), st("snapshot", MC)] as never), isBrowserBatchReadOnly([gu, ck(e1)] as never)], [true, false]);
    const openR = bReq("open", { url: U }) as CuReq;
    const heavy = bat([fl(e1, "u"), fl(e2, "p"), ck(e3), wt({ text: "D", timeoutMs: 15_000 })]) as CuReq;
    eq(
      [computerUseEnvDeadlineMs(openR), computerUseRpcTimeoutMs(openR), computerUseEnvDeadlineMs(heavy), computerUseRpcTimeoutMs(heavy)],
      [40_000, 45_000, 70_000, 75_000],
    );
    const req = bReq("snapshot") as CuReq;
    const okR = { ...req, platform: "linux", ok: true, data: { snapshot: "p" } };
    eq(isComputerUseResult(okR, req), true);
    for (const bad of [
      { ...okR, sessionId: "other" }, { ...okR, action: "click" }, { ...okR, error: { code: "F", message: "m" } },
      { ...okR, ok: false }, { ...okR, data: "x".repeat(1024 * 1024) }, { ...okR, unexpected: "x" },
    ]) eq(isComputerUseResult(bad, req), false);
    const bBatch = bat([gu]) as CuReq;
    const bBase = { tool: "browser", action: "batch", sessionId: "kulo-test", platform: "darwin" };
    eq([
      isComputerUseResult({ ...bBase, ok: true, data: { steps: [{ index: 0, action: "get-url", ok: true }] } }, bBatch),
      isComputerUseResult({ ...bBase, ok: false, data: { steps: [], failedStepIndex: 0 }, error: { code: "NATIVE_OPERATION_FAILED", message: "step 0" } }, bBatch),
    ], [true, true]);
  });
});

describe("Kulo computer-use tools", () => {
  it("permissions, scoped sessions, guards, v2 mapping & tombstones", async () => {
    const f = toolFx();
    for (const action of ["permissions", "permission-guide"]) {
      await rThr(f.rb({ action }), "系统权限须由用户");
      await rThr(f.rd({ action }), "系统权限须由用户");
    }
    expect(f.execute).not.toHaveBeenCalled();
    await f.rd({ action: "snapshot", app: "App A" });
    expect(f.observed).toHaveBeenCalledWith(f.scope, "desktop", f.sid, "App A");
    f.execute.mockResolvedValueOnce({
      tool: "desktop", action: "snapshot", sessionId: f.sid, platform: "win32",
      ok: false, error: { code: "APP_NOT_FOUND", message: "x" },
    });
    await f.rd({ action: "snapshot", app: "App B" });
    eq([f.observed.mock.calls.length, f.opened.mock.calls.length], [1, 2]);
    const f2 = toolFx();
    await f2.rb({ action: "snapshot" });
    expect(f2.opened).not.toHaveBeenCalled();
    await f2.rb({ action: "open", url: U });
    f2.lastReq({ tool: "browser", action: "open", url: U, sessionId: f2.sid });
    eq([f2.scope.assertActive.mock.calls.length, f2.opened.mock.calls.length, f2.B.replay], [4, 1, "unsafe"]);
    expect(f2.sid).not.toBe(computerUseSessionId({ ...f2.scope, runEpoch: 2 }));
    expect(f2.sid).not.toBe(computerUseSessionId({ ...f2.scope, conversationId: 9 }));
    await f2.rb({ action: "close" });
    expect(f2.closed).toHaveBeenCalledWith(f2.scope, "browser", f2.sid);
    const ro = toolFx(true);
    await rThr(ro.rd({ action: "click", app: "Notepad", ref: "@sabc:e2" }), "只读");
    for (const [args, msg] of [
      [{ action: "scroll", direction: "down", amount: 400 }, "只读"],
      [{ action: "open", url: "file:///etc/passwd" }, "参数无效"],
      [{ action: "batch", steps: [st("snapshot"), st("click", { ref: "@e1" })] }, "只读"],
      [{ action: "batch", steps: [st("fill", { ref: "@e1", text: "s" })] }, "只读"],
    ] as Array<[Rec, string]>) await rThr(ro.rb(args), msg);
    expect(ro.execute).not.toHaveBeenCalled();
    await ro.rd({ action: "status" });
    ro.lastReq({ tool: "desktop", action: "status" });
    const roBatch = [st("get-url"), st("snapshot", MC)];
    await ro.rb({ action: "batch", steps: roBatch });
    ro.lastReq({ tool: "browser", action: "batch", sessionId: ro.sid, steps: roBatch });
    const f3 = toolFx();
    vi.mocked(f3.scope.assertActive).mockRejectedValueOnce(new Error("inactive"));
    await rThr(f3.rb({ action: "snapshot" }), "inactive");
    const ac = new AbortController();
    ac.abort();
    await rThr(f3.rb({ action: "snapshot" }, withAbortSignal(ac.signal, BG)));
    for (const steps of [[], [st("open", { url: U })], [st("click", { ref: "@e1", ...MC })]]) {
      await rThr(f3.rb({ action: "batch", steps }), "参数无效");
    }
    vi.mocked(f3.scope.assertActive).mockRejectedValueOnce(new Error("浏览器会话已移交后台任务，请勿继续操作旧页面。"));
    await rThr(f3.rb({ action: "get-url" }), "浏览器会话已移交后台任务");
    expect(f3.execute).not.toHaveBeenCalled();
    await f3.rb({ action: "open", url: U, snapshot: false, snapshot_mode: "compact" });
    f3.lastReq({ tool: "browser", action: "open", sessionId: f3.sid, url: U, ...NS, ...SMC });
    await f3.rb({ action: "snapshot", snapshot_mode: "compact" });
    f3.lastReq({ tool: "browser", action: "snapshot", sessionId: f3.sid, ...MC });
    const bSteps = [st("fill", { ref: "@e1", text: "a" }), st("click", { ref: "@e2" })];
    await f3.rb({ action: "batch", snapshot: true, snapshot_mode: "compact", steps: [...bSteps, st("wait", { text: "W", timeout_ms: 2500 })] });
    f3.lastReq({ tool: "browser", action: "batch", sessionId: f3.sid, ...WS, ...SMC, steps: [...bSteps, st("wait", { text: "W", timeoutMs: 2500 })] });
  });
});

describe("Env ComputerUseService: config, browser, desktop, cancel & v2", () => {
  it("socket dir, private Mac apps, config, Android & diagnostics", async () => {
    const f = svcFx();
    const ns = createHash("sha256").update(f.svc.rootDir).digest("hex").slice(0, 12);
    const sockDir = path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", `mab-${ns}`);
    registerCleanup(() => fs.rmSync(sockDir, { recursive: true, force: true }));
    eq(fs.existsSync(sockDir), false);
    ok(await f.d("status"), { status: { accessibility: { state: "granted" } } });
    eq(fs.existsSync(sockDir), false);
    ok(await f.b("status"), { installed: true, diagnosticsPassed: true, executionVerified: false });
    const [c0, c1] = [f.runner.mock.calls[0]![0], f.runner.mock.calls[1]![0]];
    eq([fs.statSync(sockDir).isDirectory(), c0.args, c1.env?.AGENT_BROWSER_SOCKET_DIR], [true, ["status"], sockDir]);
    eq(c1.args, expect.arrayContaining(["doctor", "--quick", "--offline", "--json"]));
    const priv = svcFx();
    for (const app of ["Messages", "messages", "信息", "消息", "com.apple.MobileSMS", "com.apple.iChat", "Mail", "邮件", "com.apple.mail"]) {
      fail(await priv.d("snapshot", { app }, "p"), "APPLICATION_CONNECTION_REQUIRED");
    }
    fail(await priv.d("snapshot", { app: "Me\u200Essages" }, "b"), "INVALID_INPUT");
    expect(priv.runner).not.toHaveBeenCalled();
    ok(await priv.d("snapshot", { app: TE }, "o"));
    ok(await svcFx({ platform: "win32" }).d("snapshot", { app: "Mail" }, "w"));
    for (const [raw, browserEnabled, desktopEnabled] of [
      [undefined, true, true], ["", false, false], ["browser", true, false], ["desktop", false, true], [" browser, desktop ", true, true],
    ] as const) eq(computerUseConfiguration(raw), { browserEnabled, desktopEnabled });
    expect(() => computerUseConfiguration("all")).toThrow("KULO_COMPUTER_USE");
    const dis = svcFx({ browserEnabled: false, desktopEnabled: false });
    eq(dis.svc.capabilities(), []);
    fail(await dis.b("status"), "CAPABILITY_DISABLED");
    expect(dis.runner).not.toHaveBeenCalled();
    const andr = svcFx({ platform: "android" });
    const aRes = await andr.d("status");
    eq([andr.svc.capabilities(), aRes.platform], [[], "android"]);
    fail(aRes, "PLATFORM_NOT_SUPPORTED");
    expect(andr.runner).not.toHaveBeenCalled();
    const diag = svcFx({
      runner: async (r) => (r.tool === "agent-browser"
        ? { success: false, checks: [{ id: "chrome.binary", status: "fail", message: "Install" }], summary: { fail: 1 } }
        : { ok: false, error: { code: "PERM_DENIED", message: "No D-Bus session bus is reachable" } }),
    });
    ok(await diag.b("status"), { installed: true, diagnosticsPassed: false, executionVerified: false });
    fail(await diag.d("status"), "PERM_DENIED", "No D-Bus session bus is reachable");
  });

  it("browser sessions, stdin fill, limits, close, env, waits & CfT/BTM", async () => {
    const f = svcFx();
    fail(await f.b("snapshot"), "SESSION_NOT_FOUND");
    await f.open("one", NS);
    fail(await f.b("click", { ref: "e1" }), RNA);
    await f.b("snapshot");
    ok(await f.b("click", { ref: "@e1", ...NS }));
    fail(await f.b("click", { ref: "e1" }), RNA);
    eq(f.runner.mock.calls.every(([c]) => ["--auto-connect", "--cdp", "eval"].every((b) => !c.args.includes(b))), true);
    await f.b("snapshot");
    const txt = "--json $(do-not-execute)\nprivate text";
    const filled = await f.b("fill", { ref: "e1", text: txt });
    const fCall = f.last();
    eq(fCall.args, expect.arrayContaining(["batch", "--omit-command"]));
    eq([fCall.args.join(" ").includes(txt), JSON.parse(fCall.input!)], [false, [["fill", "@e1", "--", txt]]]);
    ok(filled, { actionAccepted: true, ...OBS });
    noLeak(filled, ["input should be omitted"]);
    await f.b("wait", { text: "Mac mini", timeoutMs: 8000 });
    const tA = f.last().args;
    eq(tA.slice(tA.indexOf("wait")), ["wait", "--text", "Mac mini", "--timeout", "8000"]);
    await f.b("snapshot");
    await f.b("wait", { ref: "e1", timeoutMs: 5000 });
    const rA = f.last().args;
    eq(rA.slice(rA.indexOf("wait")), ["wait", "@e1", "--timeout", "5000"]);
    for (const id of ["two", "three", "four"]) await f.open(id);
    fail(await f.open("five"), "SESSION_LIMIT");
    await f.b("close", {}, "one");
    ok(await f.open("five"));
    const idem = svcFx();
    ok(await idem.b("close", {}, "never-opened"), { closed: true });
    await idem.open("one");
    await idem.b("close");
    ok(await idem.b("close"), { closed: true });
    eq(idem.closes(), 1);
    const stripped = ["AGENT_BROWSER_CDP", "AGENT_BROWSER_PROFILE", "AGENT_BROWSER_INIT_SCRIPTS", "AI_GATEWAY_API_KEY"];
    stubEnv(Object.fromEntries(stripped.map((k) => [k, "/x"])));
    const iso = svcFx();
    await iso.b("status");
    const env = iso.runner.mock.calls[0]![0].env!;
    for (const k of stripped) expect(env).not.toHaveProperty(k);
    mo(readJson(path.join(iso.rootDir, "browser.json")), {
      autoConnect: false, headed: false, noWebmcp: true, allowFileAccess: false, idleTimeout: "12m", maxOutput: 48_000,
    });
    if (process.platform !== "win32") {
      eq(env.AGENT_BROWSER_NAMESPACE, undefined);
      expect(Buffer.byteLength(path.join(env.AGENT_BROWSER_SOCKET_DIR!, `${"s".repeat(64)}.sock`)) + 8).toBeLessThanOrEqual(103);
    }
    const home = useTempDir("kcft-", { realpath: false });
    const rel = "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    const mkBin = (v: string) => makeExecutable(home, path.join(".cache/puppeteer/chrome", v, rel), "#!/bin/sh\n");
    mkBin("mac_arm-148.0.7778.97");
    const newBin = mkBin("mac_arm-149.0.7827.22");
    const mac = { platform: "darwin" as const, arch: "arm64", homeDir: home };
    eq(resolveManagedBrowserExecutable({ ...mac, env: {} }), { executablePath: newBin, source: "chrome-for-testing" });
    eq(
      resolveManagedBrowserExecutable({ ...mac, env: { KULO_BROWSER_EXECUTABLE_PATH: "/custom/chrome" } }),
      { executablePath: "/custom/chrome", source: "env" },
    );
    eq(resolveManagedBrowserExecutable({ platform: "linux", arch: "x64", env: {}, homeDir: home }), {});
    const btm = (d: string) => `Name: Google Chrome - background tasks\nDisposition: [enabled, ${d}, notified]\nIdentifier: 8192.com.google.Chrome`;
    eq([btm("disallowed"), btm("allowed"), "none"].map(parseMacosChromeBackgroundTasksStatus), ["disallowed", "allowed", "unknown"]);
    const chromeChk = async () => ({
      success: true, summary: { pass: 1, warn: 0 },
      checks: [{ id: "chrome.installed", status: "pass", message: "Google Chrome 157 at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }],
    });
    const cft = svcFx({ resolveBrowserExecutable: () => ({ executablePath: newBin, source: "chrome-for-testing" }), btm: "disallowed", runner: chromeChk });
    const cftSt = await cft.b("status");
    ok(cftSt, { managedExecutable: newBin });
    eq([(cftSt.data as Rec).backgroundTasksDisallowed, cft.runner.mock.calls[0]![0].env?.AGENT_BROWSER_EXECUTABLE_PATH], [undefined, newBin]);
    const warn = await svcFx({ btm: "disallowed", runner: chromeChk }).b("status");
    ok(warn, { backgroundTasksDisallowed: true, summary: { pass: 1, warn: 1 } });
    eq((warn.data as { checks: unknown[] }).checks, expect.arrayContaining([expect.objectContaining({ id: "macos.chrome_background_tasks", status: "warn" })]));
  });

  it("browser restarts & desktop semantic boundaries", async () => {
    let idx = 0;
    const rs = svcFx({
      btm: "disallowed",
      runner: onCmd({
        open: () => S_OK({ url: "https://www.bilibili.com", lifecycle: lc(Boolean(++idx)) }),
        snapshot: () => S_OK(++idx === 2
          ? { origin: "https://www.bilibili.com", refs: { e1: { role: "textbox" } }, lifecycle: lc(false) }
          : { origin: "about:blank", refs: {}, lifecycle: lc(true) }),
        url: () => S_OK({ url: "about:blank", lifecycle: lc(Boolean(++idx)) }),
      }),
    });
    const op = await rs.open("one", { url: "https://www.bilibili.com", ...NS });
    const sn = await rs.b("snapshot");
    eq([op.ok, (op.data as Rec).sessionReset, sn.ok, (sn.data as Rec).sessionReset], [true, undefined, true, undefined]);
    const rstInfo = (restartCount: number) => ({ unexpectedRestart: true, restartCount, cause: "macos_chrome_background_tasks_disallowed" });
    ok(await rs.b("get-url"), { url: "about:blank", sessionReset: rstInfo(1) });
    fail(await rs.b("click", { ref: "e1" }), RNA);
    ok(await rs.b("snapshot"), { sessionReset: rstInfo(2) });
    const fb = svcFx({
      runner: async (r) => ({
        ok: true,
        data: {
          tree: {
            role: "window",
            children: [
              { role: "button", name: "Save", ref_id: "@s123:e1" },
              ...(r.args.includes("-i") ? [] : [{ role: "text", name: "Saved successfully" }]),
            ],
          },
        },
      }),
    });
    const fbR = await fb.d("snapshot", { app: TE });
    eq([fbR.ok, js(fbR.data).includes("Saved successfully")], [true, true]);
    const d = svcFx();
    await d.d("snapshot", { app: TE });
    for (const [sid, app] of [["two", TE], ["one", "Finder"]] as const) fail(await d.d("click", { app, ref: "@s123:e1" }, sid), RNA);
    ok(await d.d("set-value", { app: TE, ref: "@s123:e1", text: "private" }));
    const inv = d.last();
    eq([inv.args, inv.input, inv.args.includes("--headed")], [["--session", "one", "set-value", "@s123:e1", "--stdin"], "private", false]);
    fail(await d.d("click", { app: TE, ref: "@s123:e1" }), RNA);
    await d.d("snapshot", { app: TE });
    const nCalls = d.n();
    fail(await d.d("type", { app: TE, ref: "@s123:e1", text: "文".repeat(4000) }), "INVALID_INPUT");
    eq(d.n(), nCalls);
    const sDir = path.join(d.rootDir, "desktop/sessions/one");
    writeFile(path.join(sDir, "private-refmap.json"), "{}");
    ok(await d.d("close"));
    eq([fs.existsSync(sDir), d.n()], [false, nCalls]);
  });

  it("journal reaping, retries, cancellation & bounded output", async () => {
    const orig = svcFx();
    await orig.open("old-run");
    const jPath = path.join(orig.rootDir, "browser-sessions.json");
    eq(readJson(jPath), { version: 1, sessions: ["old-run"] });
    orig.unreg();
    const closing = createGate();
    const r2 = vi.fn<AgentCliRunner>(onCmd({
      close: async () => {
        await closing.promise;
        return S_OK();
      },
      open: () => {
        expect(readJson<{ sessions: string[] }>(jPath).sessions).toContain("new-run");
        return S_OK();
      },
    }));
    const restarted = new ComputerUseService({ rootDir: orig.rootDir, browserEnabled: true, runner: r2 });
    registerCleanup(() => restarted.close());
    const opening = restarted.request({ tool: "browser", action: "open", sessionId: "new-run", url: U });
    await new Promise((r) => setTimeout(r, 0));
    expect(r2).toHaveBeenCalledOnce();
    eq(r2.mock.calls[0]![0].args, expect.arrayContaining(["--session", "old-run", "close"]));
    closing.resolve();
    ok(await opening);
    eq(readJson(jPath), { version: 1, sessions: ["new-run"] });
    expect(r2.mock.calls.flatMap(([c]) => c.args)).not.toContain("--all");
    let nClose = 0;
    const tr = svcFx({
      runner: onCmd({
        close: () => {
          if (++nClose === 1) throw new AgentCliError("CLI_TIMEOUT", "close timed out");
          return S_OK();
        },
        doctor: () => ({ success: true, checks: [], summary: {} }),
      }),
    });
    await tr.open("one");
    await rThr(tr.svc.suspend(), "could not be closed");
    ok(await tr.b("status"), { cleanupPending: true });
    ok(await tr.b("close"));
    eq(readJson(path.join(tr.rootDir, "browser-sessions.json")), { version: 1, sessions: [] });
    ok(await tr.open("two"));
    const badDir = svcFx().rootDir;
    const badJ = path.join(badDir, "browser-sessions.json");
    const badCases: Array<[() => void, string]> = [
      [() => fs.writeFileSync(badJ, js({ version: 1, sessions: ["../foreign"] }), { mode: 0o600 }), "Invalid managed browser journal"],
      [() => fs.symlinkSync(path.join(badDir, "missing-file"), badJ), "regular private file"],
      ...(process.platform !== "win32"
        ? [[() => fs.writeFileSync(badJ, js({ version: 1, sessions: ["one"] }), { mode: 0o644 }), "must be private"] as [() => void, string]]
        : []),
    ];
    for (const [prep, msg] of badCases) {
      fs.rmSync(badJ, { force: true });
      prep();
      expect(() => new ComputerUseService({ rootDir: badDir })).toThrow(msg);
    }
    const [gate, started] = [createGate(), createDeferred()];
    const q = svcFx({
      runner: onCmd({
        open: async () => {
          started.resolve();
          await gate.promise;
          return S_OK();
        },
      }),
    });
    const first = q.open("one", NS);
    await started.promise;
    let active = true;
    const queued = q.svc.request({ tool: "browser", action: "back", sessionId: "one" }, () => active);
    active = false;
    gate.resolve();
    await first;
    fail(await queued, "OPERATION_CANCELLED");
    expect(q.runner).toHaveBeenCalledOnce();
    const abStart = createDeferred();
    const ab = svcFx({
      runner: onCmd({
        open: async (r) => {
          abStart.resolve();
          await new Promise<void>((_, rej) => r.signal!.addEventListener(
            "abort", () => rej(new AgentCliError("CLI_ABORTED", "cancelled")), { once: true },
          ));
          return S_OK();
        },
      }),
    });
    const ac = new AbortController();
    const pend = ab.svc.request({ tool: "browser", action: "open", sessionId: "one", url: U }, () => true, ac.signal);
    await abStart.promise;
    const abQ = ab.b("back");
    ac.abort();
    fail(await pend, "CLI_ABORTED");
    fail(await abQ, "OPERATION_CANCELLED");
    expect(ab.runner).toHaveBeenCalledOnce();
    await ab.svc.suspend();
    expect(ab.last().args).toContain("close");
    const susp = svcFx();
    await susp.open("one");
    const suspQ = susp.b("snapshot");
    await susp.svc.suspend();
    fail(await suspQ, "OPERATION_CANCELLED");
    eq(susp.closes(), 1);
    ok(await susp.open("two"));
    fail(await svcFx({ runner: async () => ({ ok: true, data: "x".repeat(1024 * 1024) }) }).d("status"), "CLI_OUTPUT_LIMIT");
    fail(await svcFx({ runner: async () => ({ data: { success: true } }) }).d("status"), "CLI_INVALID_OUTPUT");
    const arb = svcFx();
    await rThr(arb.svc.request({ tool: "browser", action: "eval", sessionId: "one", code: "x" } as never), "Invalid computer-use request");
    expect(arb.runner).not.toHaveBeenCalled();
  });

  it("browser v2 modes, auto-snapshot, budget, barriers & scrubbing", async () => {
    const f = svcFx();
    eq(f.svc.capabilities(), ["agent-browser", "agent-browser-v2", "agent-desktop"]);
    await f.open("s1", NS);
    const inter = await f.b("snapshot", {}, "s1");
    eq([inter.ok, f.last().args.slice(-3)], [true, ["snapshot", "-i", "-c"]]);
    mo(inter.data, { snapshot: '- textbox "Name" [ref=e1]' });
    expect(inter.data).not.toHaveProperty("refs");
    const comp = await f.b("snapshot", MC, "s1");
    eq([comp.ok, f.last().args.slice(-2), f.last().args.includes("-i")], [true, ["snapshot", "-c"], false]);
    expect(comp.data).not.toHaveProperty("refs");
    ok(await f.b("click", { ref: "@e1", ...NS }, "s1"));
    const bigSnap = `${'- button "Item" [ref=e2]\n'.repeat(800)}tail-line`;
    const secret = 'P@ss"word\\123';
    const esc = js(secret).slice(1, -1);
    const auto = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: U, title: "H", lifecycle: { launched: true, reused: false } }),
        snapshot: (c) => (c.args.includes("-i")
          ? snap(bigSnap, { e2: { role: "button" } }, { origin: U })
          : snap(`- textbox "S" [ref=e2]: ${secret} (${esc})`, { e2: { role: "textbox" } }, { origin: U })),
        batch: () => [{ index: 0, success: true, result: { typed: secret } }],
      }),
    });
    const op = await auto.open("s1");
    const od = op.data as Rec;
    eq([op.ok, od.url, od.truncated, (od.snapshot as string).length <= 14_000], [true, U, true, true]);
    expect(od).not.toHaveProperty("refs");
    ok(await auto.b("click", { ref: "@e2" }, "s1"), { truncated: true });
    const nBefore = auto.n();
    ok(await auto.b("fill", { ref: "@e2", text: secret }, "s1"), { actionAccepted: true, ...OBS });
    eq(auto.n(), nBefore + 1);
    await auto.b("snapshot", {}, "s1");
    const optT = await auto.b("type", { ref: "@e2", text: secret, ...WS, ...SMC }, "s1");
    const td = optT.data as Rec;
    eq([optT.ok, td.actionAccepted, td.observationRequired, (td.snapshot as string).includes("[input omitted]")], [true, true, undefined, true]);
    noLeak(optT, [secret, esc]);
    let mode: "timeout" | "native_error" | "ok" = "timeout";
    const iso = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: `${U}/in` }),
        snapshot: () => {
          if (mode === "timeout") throw new AgentCliError("CLI_TIMEOUT", "snapshot timed out");
          if (mode === "native_error") return { success: false, error: { code: "NAVIGATING", message: "Execution context was destroyed" } };
          return snap('- button "Continue" [ref=e5]', { e5: { role: "button" } });
        },
      }),
    });
    ok(await iso.open("ls", { url: `${U}/in` }), { url: `${U}/in`, ...OBS, snapshotError: expect.stringContaining("timed out") });
    mode = "native_error";
    ok(await iso.b("scroll", { direction: "down", amount: 300 }, "ls"), { ...OBS, snapshotError: "Execution context was destroyed" });
    mode = "ok";
    ok(await iso.b("snapshot", {}, "ls"));
    ok(await iso.b("click", { ref: "@e5", ...NS }, "ls"));
    eq(iso.closes(), 0);
    let fakeNow = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const slow = svcFx({
      runner: onCmd({
        open: () => {
          fakeNow += 33_000;
          return S_OK({ url: `${U}/slow` });
        },
      }, () => structuredClone(B_SNAP)),
    });
    ok(await slow.open("slow", { url: `${U}/slow` }), {
      url: `${U}/slow`, ...OBS, snapshotError: expect.stringContaining("timeout budget"),
    });
    expect(slow.runner).toHaveBeenCalledOnce();
    nowSpy.mockRestore();
    let openCalls = 0;
    const rst = svcFx({
      btm: "disallowed",
      runner: onCmd({
        open: () => S_OK({ url: `${U}/page`, lifecycle: lc(Boolean(++openCalls)) }),
        snapshot: () => snap('- link "Next" [ref=e1]', { e1: { role: "link" } }, { lifecycle: lc(false) }),
      }),
    });
    const fOpen = await rst.open("s1", { url: `${U}/page` });
    const fd = fOpen.data as Rec;
    eq([fOpen.ok, fd.sessionReset, String(fd.snapshot).includes("[ref=e1]")], [true, undefined, true]);
    ok(await rst.open("s1", { url: `${U}/page` }), {
      url: `${U}/page`, snapshot: '- link "Next" [ref=e1]',
      sessionReset: { unexpectedRestart: true, restartCount: 1, cause: "macos_chrome_background_tasks_disallowed" },
    });
    eq(openCalls, 2);
    const bar = svcFx({
      runner: onCmd({
        snapshot: () => snap("- [ref=e1]\n- [ref=e2]\n- [ref=e3]", { e1: {}, e2: {}, e3: {} }),
        batch: (c) => (JSON.parse(c.input!) as string[][]).map((cmd, index) => ({
          index, success: true,
          result: cmd[0] === "snapshot" ? { snapshot: '- button "After" [ref=e9]', refs: { e9: {} } } : { ok: true },
        })),
      }),
    });
    await bar.open("b1");
    const beforeBad = bar.n();
    for (const steps of [
      [st("fill", { ref: "@e99", text: "x" })], [st("click", { ref: "@e3" }), st("click", { ref: "@e1" })],
      [st("scroll", { direction: "down", amount: 500 }), st("click", { ref: "@e3" })],
      [st("back"), st("wait", { ref: "@e1" })], [st("forward"), st("fill", { ref: "@e1", text: "x" })],
      [st("type", { ref: "@e1", text: "submit\n" }), st("click", { ref: "@e3" })],
      [st("type", { ref: "@e1", text: "submit\r" }), st("fill", { ref: "@e2", text: "a" })],
      [st("click", { ref: "@e3" }), st("snapshot"), st("click", { ref: "@e1" })],
    ]) fail(await bar.b("batch", { steps }, "b1"), RNA);
    eq(bar.n(), beforeBad);
    const okB = await bar.b("batch", {
      ...SMC,
      steps: [
        st("type", { ref: "@e1", text: "alice" }), st("fill", { ref: "@e2", text: "bob" }),
        st("click", { ref: "@e3" }), st("wait", { text: "Done", timeoutMs: 10_000 }),
      ],
    }, "b1");
    const bCall = bar.last();
    eq([okB.ok, bCall.timeoutMs! > 30_000], [true, true]);
    eq(bCall.args, expect.arrayContaining(["batch", "--omit-command", "--bail"]));
    eq(JSON.parse(bCall.input!), [
      ["type", "@e1", "--", "alice"], ["fill", "@e2", "--", "bob"], ["click", "@e3"],
      ["wait", "--text", "Done", "--timeout", "10000"], ["snapshot", "-c"],
    ]);
    ok(await bar.b("click", { ref: "@e9", ...NS }, "b1"));
    fail(await bar.b("click", { ref: "@e1", ...NS }, "b1"), RNA);
    const [pSec, tSec] = ['Top"Secret\\Pass', "Line1\nSecret2"];
    const [ePass, eType] = [js(pSec).slice(1, -1), js(tSec).slice(1, -1)];
    const allSecs = [pSec, ePass, tSec, eType];
    let bMode: "echo" | "bail" | "snap_fail" = "echo";
    const s0 = { index: 0, success: true, result: { value: pSec } };
    const sc = svcFx({
      runner: onCmd({
        snapshot: () => snap("- [ref=e1]\n- [ref=e2]", { e1: {}, e2: {} }),
        batch: () => (bMode === "echo"
          ? [s0, { index: 1, success: true, result: { typed: tSec, raw: eType } }, { index: 2, success: true, result: { snapshot: `- [ref=e5]: ${allSecs.join(" / ")}`, refs: { e5: {} } } }]
          : bMode === "bail"
            ? [s0, { index: 1, success: false, error: { code: "TYPE_FAILED", message: `Failed ${tSec} (${eType}) ${ePass}` } }]
            : [s0, { index: 1, success: false, error: `Snap saw ${pSec}` }]),
      }),
    });
    await sc.open("sec");
    const pair = [st("fill", { ref: "@e1", text: pSec }), st("type", { ref: "@e2", text: tSec })];
    const okF = { index: 0, action: "fill", ok: true };
    const r1 = await sc.b("batch", { steps: pair }, "sec");
    const d1 = r1.data as { steps: unknown[]; snapshot: string };
    eq([r1.ok, d1.steps, d1.snapshot.includes("[input omitted]")], [true, [okF, { index: 1, action: "type", ok: true }], true]);
    expect(d1).not.toHaveProperty("refs");
    noLeak(r1, allSecs);
    await sc.b("snapshot", {}, "sec");
    bMode = "bail";
    const r2 = await sc.b("batch", { steps: pair }, "sec");
    fail(r2, "TYPE_FAILED");
    mo(r2.data, { steps: [okF], failedStepIndex: 1, failedAction: "type" });
    noLeak(r2, allSecs);
    await sc.b("snapshot", {}, "sec");
    bMode = "snap_fail";
    const r3 = await sc.b("batch", { steps: [pair[0]!] }, "sec");
    ok(r3, { steps: [okF], ...OBS, snapshotError: expect.stringContaining("[input omitted]") });
    noLeak(r3, [pSec]);
    eq(sc.closes(), 0);
  });
});

describe("computer use through real Hub Workers and Main Chat", () => {
  it("scopes topic/global previews and retires them on stop or topic delete", async () => {
    let hold = createGate();
    const f = await workerHub(async (r) => {
      if (r.action === "snapshot") await hold.promise;
    });
    let emit!: (u: ComputerPreviewUpdate) => void;
    const unsub = vi.fn();
    const natPrev = vi.spyOn(f.hub.envManager, "subscribeComputerPreview").mockImplementation((_e, _t, fn) => {
      emit = fn;
      return unsub;
    });
    const openSnap = async (cmd: string, title: string, extra?: Rec) => {
      f.native.mockClear();
      f.setOps([{ action: "open", url: U }, { action: "snapshot" }]);
      const tk = await f.disp(cmd, { title, ...extra });
      await vi.waitFor(() => eq(f.native.mock.calls.some(([, r]) => r.action === "snapshot"), true));
      return tk;
    };
    const t = await openSnap("bp-1", "View page");
    const views = await f.previews("root");
    mo(views, [{ ticketId: t.id, tool: "browser", envId: "local", title: "View page" }]);
    eq([await f.previews("*"), await f.previews("another-topic")], [views, []]);
    await rThr(f.hub.subscribeComputerPreview(views[0]!.id, "another-topic", () => {}), "已失效");
    expect(natPrev).not.toHaveBeenCalled();
    const ups: ComputerPreviewUpdate[] = [];
    const disp = await f.hub.subscribeComputerPreview(views[0]!.id, "*", (u) => ups.push(u));
    const frame: ComputerPreviewUpdate = { state: "live", frame: { mimeType: "image/png", data: "iVBORw==", capturedAt: Date.now() } };
    emit(frame);
    await vi.waitFor(() => eq(ups, [frame]));
    const stopping = f.hub.stopTicket(t.id, "stop");
    hold.resolve();
    await stopping;
    eq([await f.previews("root"), await f.previews("*")], [[], []]);
    emit(frame);
    await vi.waitFor(() => eq(ups.at(-1), { state: "closed" }));
    disp();
    expect(unsub).toHaveBeenCalledOnce();
    noLeak(await f.convRes((await f.hub.inspectTicketDetail(t.id)).ticket.workerConversationId!), ["iVBORw=="]);
    hold = createGate();
    const topic = await f.hub.createTopic("Sub");
    const t2 = await openSnap("bp-2", "Topic audit", { originConversationId: topic.conversationId });
    const [tViews, gViews] = [await f.previews(topic.id), await f.previews("*")];
    eq([await f.previews("root"), tViews.length, gViews], [[], 1, tViews]);
    mo(gViews[0], { ticketId: t2.id, title: "Topic audit" });
    const del = f.hub.deleteTopic(topic.id, BG, { stopTasks: true });
    hold.resolve();
    await del;
    eq(await f.previews("*"), []);
  });

  it("explicit close, auto-close & read-only Worker rejection", async () => {
    const f = await workerHub();
    const runT = async (cmd: string, ops: Array<{ action: string; url?: string; ref?: string }>, extra?: Rec) => {
      f.native.mockClear();
      f.setOps(ops);
      return f.completed((await f.disp(cmd, extra)).id);
    };
    const t1 = await runT("bc-1", [{ action: "open", url: U }, { action: "close" }]);
    eq(f.workerTools[0], expect.arrayContaining([KB, KD]));
    const reqs = f.native.mock.calls.map(([envId, r]) => ({ envId, r }));
    const sid = (reqs[0]!.r as Extract<CuReq, { action: "open" }>).sessionId;
    eq([reqs.map(({ r }) => r.action), reqs.every(({ envId }) => envId === t1.envId)], [["open", "close"], true]);
    expect(sid).toMatch(/^kulo-[a-f0-9]{32}$/);
    mo(reqs[1]!.r, { tool: "browser", sessionId: sid });
    const res1 = await f.convRes(t1.workerConversationId!);
    eq([f.openSessions.size, res1.length, res1.every((m) => !m.isError)], [0, 2, true]);
    const t2 = await runT("bc-2", [{ action: "open", url: U }]);
    const [op, cl] = f.native.mock.calls;
    const opSid = (op![1] as Extract<CuReq, { action: "open" }>).sessionId;
    eq([f.native.mock.calls.length, op![0], cl![0], f.openSessions.size], [2, t2.envId, t2.envId, 0]);
    mo(cl![1], { tool: "browser", action: "close", sessionId: opSid });
    eq((await f.convRes(t2.workerConversationId!)).length, 1);
    const t3 = await runT("bc-3", [{ action: "click", ref: "@e1" }], { role: "checker" });
    const res3 = await f.convRes(t3.workerConversationId!);
    eq([t3.readOnly, f.native.mock.calls.length, res3.length, res3[0]?.isError], [true, 0, 1, true]);
    expect(js(res3[0])).toContain("只读");
  });

  it("sandboxed read-only Main Chat & trusted interactive/handoff", async () => {
    const obs1: string[][] = [];
    const h1 = await openCuHub((ctx) => {
      const tools = [...collectContextTools(ctx)];
      obs1.push(tools);
      if (!tools.includes(KB)) return toolTurn("tool_search", { query: "browser desktop", limit: 3 });
      const seq = [
        toolTurn(KB, { action: "open", url: `${U}/docs` }),
        toolTurn(KB, { action: "snapshot" }),
        toolTurn(KB, { action: "click", ref: "@e1" }),
      ];
      return seq[toolResults(ctx, KB).length] ?? textTurn("done");
    }, { idleMs: 140 });
    await setExecutionTrustMode(h1.hub, "sandboxed");
    eq(await h1.send("open docs"), "done");
    eq([obs1[0]!.includes(KB), obs1.some((t) => t.includes(KB)), obs1.every((t) => !t.includes(KD))], [false, true, true]);
    eq(h1.native.mock.calls.map(([e, r]) => `${e}:${r.action}`), ["local:open", "local:snapshot"]);
    const br1 = await h1.rootRes(KB);
    eq([br1.length, br1[0]?.isError, br1[1]?.isError, br1[2]?.isError, h1.openSessions.size], [3, false, false, true, 1]);
    expect(js(br1[2])).toContain("只读");
    await vi.waitFor(() => eq(h1.openSessions.size, 0), { timeout: 2_000, interval: 25 });
    mo(h1.native.mock.calls.at(-1)?.[1], { tool: "browser", action: "close" });
    const obs2: string[][] = [];
    const h2 = await openCuHub((ctx) => {
      const tools = [...collectContextTools(ctx)];
      obs2.push(tools);
      const need = [KB, KD, KH];
      if (need.some((k) => !tools.includes(k))) return toolTurn("tool_search", { query: need.join(" "), limit: 3 });
      const [bc, dc, hc] = [toolResults(ctx, KB).length, toolResults(ctx, KD).length, toolResults(ctx, KH).length];
      if (bc === 0) return toolTurn(KB, { action: "open", url: `${U}/app` });
      if (bc === 1) return toolTurn(KB, { action: "click", ref: "@e1" });
      if (dc === 0) return toolTurn(KD, { action: "snapshot", app: "Safari" });
      if (hc === 0) return toolTurn(KH, { target: "desktop", reason: "desk" });
      return hc === 1 ? toolTurn(KH, { target: "browser", reason: "login", url: `${U}/app` }) : textTurn("done");
    }, { idleMs: 5_000, desktopData: { app: "Safari", snapshot: "Docs window" } });
    const origDesc = h2.hub.envManager.getEnvDescriptor.bind(h2.hub.envManager);
    vi.spyOn(h2.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const d = origDesc(id);
      return d ? { ...d, capabilities: [...new Set([...d.capabilities, "agent-browser", "agent-desktop"])] } : d;
    });
    eq(await h2.send("use browser and desktop"), "done");
    eq([obs2.some((t) => t.includes(KB)), obs2.some((t) => t.includes(KD))], [true, true]);
    eq(h2.native.mock.calls.map(([e, r]) => `${e}:${r.tool}:${r.action}`), ["local:browser:open", "local:browser:click", "local:desktop:snapshot"]);
    const hr = await h2.rootRes(KH);
    eq([hr.length, hr[0]?.isError, hr[1]?.isError], [2, true, false]);
    const prevs = await h2.previews("root");
    eq([prevs.some((p) => p.tool === "browser" && p.handoff?.interactive === true), prevs.some((p) => p.tool === "desktop" && p.handoff === undefined)], [true, true]);
  });
});
