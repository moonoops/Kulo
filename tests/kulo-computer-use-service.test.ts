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
  type ComputerPreviewUpdate, type ComputerUseRequest, type ComputerUseResult,
} from "@kulo/protocol";
import { KuloStateDoc } from "@kulo/hub";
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
  allToolResults, collectContextTools, createHubFixture, reportTurn, textTurn,
  toolResults, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type CmdCall = Parameters<AgentCliRunner>[0];
const U = "https://example.com";
const S_OK = (data: unknown = {}) => ({ success: true, data });
const snap = (snapshot: string, refs: Rec = { e1: { role: "textbox", name: "Name" } }, x: Rec = {}) =>
  S_OK({ snapshot, refs, ...x });
const B_SNAP = snap('- textbox "Name" [ref=e1]');
const D_SNAP = {
  ok: true,
  data: {
    app: "TextEdit", snapshot_id: "s123", complete: true,
    tree: { role: "window", children: [{ role: "textbox", ref_id: "@s123:e1" }] },
  },
};
const lc = (launched: boolean) => ({ launched, reused: !launched, relaunchedBrowser: false });
const bReq = (action: string, x: Rec = {}) => ({ tool: "browser", action, sessionId: "kulo-test", ...x });
const dReq = (action: string, x: Rec = {}) => ({ tool: "desktop", action, sessionId: "kulo-test", ...x });
const st = (action: string, x: Rec = {}) => ({ action, ...x });
const bat = (steps: unknown[], x: Rec = {}) => bReq("batch", { steps, ...x });
const ok = (v: unknown, data?: unknown) => expect(v).toMatchObject(data !== undefined ? { ok: true, data } : { ok: true });
const fail = (v: unknown, code: string, message?: string) =>
  expect(v).toMatchObject({ ok: false, error: message ? { code, message } : { code } });
const rJson = (p: string) => JSON.parse(fs.readFileSync(p, "utf8"));
const noLeak = (v: unknown, xs: string[]) => {
  const raw = JSON.stringify(v);
  for (const x of xs) expect(raw).not.toContain(x);
};
const onCmd = (
  map: Record<string, (c: CmdCall) => unknown>,
  fallback: (c: CmdCall) => unknown = () => S_OK(),
): AgentCliRunner => async (c) => {
  for (const [k, fn] of Object.entries(map)) {
    if (c.args.includes(k)) return fn(c);
  }
  return fallback(c);
};

afterEach(() => {
  vi.restoreAllMocks();
});

function svcFx(opts: Partial<Omit<ComputerUseServiceOptions, "rootDir">> = {}) {
  const rootDir = useTempDir("kulo-cu-", { realpath: false });
  const defRunner: AgentCliRunner = async (r) => {
    if (r.tool !== "agent-browser") {
      return r.args.includes("snapshot")
        ? structuredClone(D_SNAP)
        : { ok: true, data: { accessibility: { state: "granted" } } };
    }
    if (r.args.includes("doctor")) {
      return { success: true, checks: [{ id: "chrome.binary", status: "pass" }], summary: { pass: 1, warn: 0 } };
    }
    if (r.args.includes("snapshot")) return structuredClone(B_SNAP);
    if (r.args.includes("batch")) return [{ index: 0, success: true, result: { value: "input should be omitted" } }];
    return S_OK();
  };
  const runner = vi.fn<AgentCliRunner>(opts.runner ?? defRunner);
  const svc = new ComputerUseService({
    rootDir, platform: "darwin", browserEnabled: true, desktopEnabled: true,
    resolveBrowserExecutable: () => ({}), checkMacosChromeBackgroundTasks: async () => "allowed", ...opts, runner,
  });
  const unreg = registerCleanup(() => svc.close());
  const req = (tool: "browser" | "desktop", action: string, x: Rec = {}, sid = "one") =>
    svc.request({ tool, action, ...(action === "status" ? {} : { sessionId: sid }), ...x } as ComputerUseRequest);
  const b = (a: string, x?: Rec, s?: string) => req("browser", a, x, s);
  const d = (a: string, x?: Rec, s?: string) => req("desktop", a, x, s);
  const open = (s = "one", x: Rec = {}) => b("open", { url: U, ...x }, s);
  const last = () => runner.mock.calls.at(-1)![0];
  const n = () => runner.mock.calls.length;
  const closes = () => runner.mock.calls.filter(([c]) => c.args.includes("close")).length;
  return { svc, runner, rootDir, unreg, b, d, open, last, n, closes };
}

function toolFx(readOnly = false) {
  const scope: ComputerUseScope = {
    ticketId: "ticket-a", conversationId: 8, runEpoch: 1,
    envId: "windows-env", readOnly, assertActive: vi.fn(async () => {}),
  };
  const execute = vi.fn(async (_e: string, r: ComputerUseRequest): Promise<ComputerUseResult> => ({
    tool: r.tool, action: r.action, ...("sessionId" in r ? { sessionId: r.sessionId } : {}),
    platform: "win32", ok: true, data: { snapshot: "button" },
  }));
  const [opened, observed, closed] = [vi.fn(), vi.fn(), vi.fn()];
  const [browser, desktop] = createComputerUseTools({
    scope: async () => scope, execute,
    sessionOpened: opened, sessionObserved: observed, sessionClosed: closed,
  });
  const sid = computerUseSessionId(scope);
  const run = (t: typeof browser, args: Rec, ctx = BG) => t!.execute(args as never, {} as never, ctx);
  const lastReq = (want: Rec) => expect(execute).toHaveBeenLastCalledWith("windows-env", want, undefined);
  return { scope, execute, opened, observed, closed, B: browser!, D: desktop!, run, lastReq, sid };
}

async function openCuHub(
  respond: ScriptedFn,
  opts: { idleMs?: number; onReq?: (r: ComputerUseRequest) => Promise<void>; desktopData?: Rec } = {},
) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) === ".env" ? false : exists(f));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
    KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "", KULO_COMPUTER_USE: "browser",
  });
  const fx = await createHubFixture({
    prefix: "kulo-cu-hub-", enableLocalEnv: true, modelId: "computer-hub-model",
    hubInit: opts.idleMs ? { orchestratorBrowserIdleMs: opts.idleMs } : undefined, respond,
  });
  const openSessions = new Set<string>();
  const native = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(async (_e, r) => {
    await opts.onReq?.(r);
    const base = {
      tool: r.tool, action: r.action,
      ...("sessionId" in r ? { sessionId: r.sessionId } : {}), platform: process.platform,
    };
    if (r.action === "open") openSessions.add(r.sessionId);
    else if (r.action === "close" && !openSessions.delete(r.sessionId)) {
      return { ...base, ok: false, error: { code: "SESSION_NOT_FOUND", message: "closed" } } as ComputerUseResult;
    }
    const data = r.tool === "desktop" && opts.desktopData ? opts.desktopData : { source: "fake-native-env", title: "App" };
    return { ...base, ok: true, data } as ComputerUseResult;
  });
  const disp = (commandId: string, extra: Rec = {}) =>
    fx.hub.dispatchTicket({ commandId, title: "web", goal: "use", scope: "browser", role: "coder", envId: "local", ...extra });
  const completed = async (id: string) => {
    await vi.waitFor(async () => {
      const s = await fx.hub.harness.snapshot(KuloStateDoc, BG);
      const tk = s?.tickets[id];
      expect([tk?.status, Boolean(tk?.cleanupPending), s?.slots.holders.includes(id)]).toEqual(["ready", false, false]);
    }, { timeout: 10_000, interval: 20 });
    return (await fx.hub.inspectTicketDetail(id)).ticket;
  };
  const convRes = async (cid: number, tool = "kulo_browser") =>
    allToolResults(await (await fx.hub.harness.conversation(cid as ConversationId, BG))!.context(BG), tool);
  const rootRes = async (tool: string) => allToolResults(await fx.hub.rootConversation.context(BG), tool);
  const send = async (text: string) => (await (await fx.hub.sendUserMessage(text)).wait(BG)).status;
  return { hub: fx.hub, native, openSessions, disp, completed, convRes, rootRes, send };
}

async function workerHub(onReq?: (r: ComputerUseRequest) => Promise<void>) {
  let ops: Array<{ action: string; url?: string; ref?: string }> = [];
  let step = 0;
  const workerTools: string[][] = [];
  const h = await openCuHub((ctx) => {
    const tools = [...collectContextTools(ctx)];
    if (!tools.includes("kulo_report")) return textTurn("ack");
    if (!tools.includes("kulo_browser")) return toolTurn("tool_search", { query: "browser desktop", limit: 3 });
    workerTools.push(tools);
    const op = ops[step++];
    if (op) return toolTurn("kulo_browser", op);
    return step === ops.length + 1 ? reportTurn("done") : textTurn("ok");
  }, { onReq });
  const setOps = (next: typeof ops) => {
    ops = next;
    step = 0;
  };
  return { ...h, workerTools, setOps };
}

describe("computer-use protocol boundary", () => {
  it("validates requests, v2 modes, batches, deadlines, and receipts", () => {
    const [e1, e2, e3] = ["@e1", "@e2", "@e3"];
    const fl = (ref: string, text: string) => st("fill", { ref, text });
    const tp = (ref: string, text: string) => st("type", { ref, text });
    const ck = (ref: string) => st("click", { ref });
    const wt = (x: Rec) => st("wait", x);
    const gu = st("get-url");
    for (const v of [
      bReq("open", { url: U }), dReq("click", { app: "TextEdit", ref: "@sabc:e3" }),
      bReq("scroll", { direction: "down", amount: 600 }), bReq("wait", { text: "Loaded", timeoutMs: 3000 }),
      bReq("wait", { ref: e2, timeoutMs: 3000 }), dReq("scroll", { app: "Finder", ref: "@sabc:e1", direction: "down", amount: 4 }),
      dReq("wait", { app: "Finder", text: "button:OK", timeoutMs: 5000 }), bReq("snapshot", { mode: "interactive" }),
      bReq("snapshot", { mode: "compact" }), bReq("open", { url: U, returnSnapshot: false, snapshotMode: "compact" }),
      bReq("click", { ref: e1, returnSnapshot: true, snapshotMode: "interactive" }),
      bReq("scroll", { direction: "down", amount: 400, returnSnapshot: false }),
      bReq("back", { returnSnapshot: true, snapshotMode: "compact" }), bReq("forward", { returnSnapshot: false }),
      bReq("fill", { ref: e1, text: "a", returnSnapshot: true, snapshotMode: "compact" }),
      bReq("type", { ref: e1, text: "b", returnSnapshot: false }),
      bat(
        [fl(e1, "a"), tp(e2, "b"), ck(e3), wt({ text: "W", timeoutMs: 8000 }), st("snapshot", { mode: "compact" })],
        { returnSnapshot: true, snapshotMode: "interactive" },
      ),
      bat([st("scroll", { direction: "down", amount: 500 }), st("back"), st("forward"), gu, st("get-text")]),
      bat([wt({ text: "A", timeoutMs: 10_000 }), wt({ text: "B", timeoutMs: 5_000 })]),
      bat(["A", "B", "C"].map((text) => wt({ text }))),
      bat([fl(e1, "a".repeat(10_000)), tp(e2, "b".repeat(10_000))]),
    ]) expect(isComputerUseRequest(v)).toBe(true);
    for (const v of [
      ...["file:///etc/passwd", "javascript:alert(1)", "https://account:password@example.com"].map((url) => bReq("open", { url })),
      { tool: "browser", action: "snapshot", sessionId: "../other" }, bReq("click", { ref: "#sel" }),
      dReq("click", { app: "TextEdit", ref: e3 }), dReq("snapshot", { app: "TextEdit", headed: true }),
      { tool: "browser", action: "status", envId: "unapproved" }, bReq("scroll", { direction: "diagonal", amount: 600 }),
      bReq("scroll", { direction: "down", amount: 99_999 }), bReq("wait"), bReq("wait", { text: "L", timeoutMs: 60_000 }),
      dReq("scroll", { app: "Finder", ref: "@sabc:e1", direction: "down", amount: 50 }), bReq("snapshot", { mode: "full" }),
      bReq("snapshot", { returnSnapshot: true }), bReq("snapshot", { snapshotMode: "compact" }),
      dReq("snapshot", { app: "Finder", mode: "compact" }), bReq("open", { url: U, mode: "compact" }),
      bReq("click", { ref: e1, returnSnapshot: "true" }), bReq("click", { ref: e1, snapshotMode: "raw" }),
      bReq("get-url", { returnSnapshot: true }), bReq("get-text", { snapshotMode: "compact" }),
      bReq("wait", { text: "ok", returnSnapshot: true }), bReq("close", { returnSnapshot: false }), bat([]),
      bat(Array.from({ length: 6 }, () => gu)), bat([st("batch", { steps: [gu] })]),
      bat([st("open", { url: U })]), bat([st("close")]), bat([st("status")]), dReq("batch", { steps: [gu] }),
      bat([st("click", { ref: e1, mode: "compact" })]), bat([st("get-url", { mode: "compact" })]),
      bat([st("snapshot", { mode: "full" })]), bat([st("get-url", { extra: true })]), bat([gu], { extra: 1 }),
      bat([wt({ text: "A", timeoutMs: 10_000 }), wt({ text: "B", timeoutMs: 5_001 })]),
      bat(["A", "B", "C", "D"].map((text) => wt({ text }))),
      bat([fl(e1, "a".repeat(10_000)), tp(e2, "b".repeat(10_001))]),
      bat([fl(e1, "中".repeat(7_000))]), bat([fl(e1, "bad\0null")]),
    ]) expect(isComputerUseRequest(v)).toBe(false);
    expect([BROWSER_V2_CAPABILITY, hasBrowserV2Capability(["agent-browser"]), hasBrowserV2Capability(["agent-browser", "agent-browser-v2"])])
      .toEqual(["agent-browser-v2", false, true]);
    for (const [r, want] of [
      [bReq("open", { url: U }), true], [bReq("open", { url: U, returnSnapshot: false }), false],
      [bReq("fill", { ref: e1, text: "x" }), false], [bReq("fill", { ref: e1, text: "x", returnSnapshot: true }), true],
      [bat([ck(e1)]), true], [bat([ck(e1), st("snapshot")]), false], [bat([ck(e1)], { returnSnapshot: false }), false],
    ] as Array<[unknown, boolean]>) expect(browserRequestWantsAutoSnapshot(r as ComputerUseRequest)).toBe(want);
    expect(isBrowserBatchReadOnly([gu, st("get-text"), st("snapshot", { mode: "compact" })] as never)).toBe(true);
    expect(isBrowserBatchReadOnly([gu, ck(e1)] as never)).toBe(false);
    const openR = bReq("open", { url: U }) as ComputerUseRequest;
    const heavy = bat([fl(e1, "u"), fl(e2, "p"), ck(e3), wt({ text: "D", timeoutMs: 15_000 })]) as ComputerUseRequest;
    expect([computerUseEnvDeadlineMs(openR), computerUseRpcTimeoutMs(openR), computerUseEnvDeadlineMs(heavy), computerUseRpcTimeoutMs(heavy)])
      .toEqual([40_000, 45_000, 70_000, 75_000]);
    const req = bReq("snapshot") as ComputerUseRequest;
    const okR = { ...req, platform: "linux", ok: true, data: { snapshot: "p" } };
    expect(isComputerUseResult(okR, req)).toBe(true);
    for (const bad of [
      { ...okR, sessionId: "other" }, { ...okR, action: "click" }, { ...okR, error: { code: "F", message: "m" } },
      { ...okR, ok: false }, { ...okR, data: "x".repeat(1024 * 1024) }, { ...okR, unexpected: "x" },
    ]) expect(isComputerUseResult(bad, req)).toBe(false);
    const bBatch = bat([gu]) as ComputerUseRequest;
    const bBase = { tool: "browser", action: "batch", sessionId: "kulo-test", platform: "darwin" };
    expect(isComputerUseResult(
      { ...bBase, ok: true, data: { steps: [{ index: 0, action: "get-url", ok: true }] } }, bBatch,
    )).toBe(true);
    expect(isComputerUseResult({
      ...bBase, ok: false, data: { steps: [], failedStepIndex: 0 },
      error: { code: "NATIVE_OPERATION_FAILED", message: "step 0" },
    }, bBatch)).toBe(true);
  });
});

describe("Kulo computer-use tools", () => {
  it("enforces permissions, scoped sessions, guards, v2 mapping, and tombstones", async () => {
    const f = toolFx();
    for (const t of [f.B, f.D]) {
      for (const action of ["permissions", "permission-guide"]) {
        await expect(f.run(t, { action })).rejects.toThrow("系统权限须由用户");
      }
    }
    expect(f.execute).not.toHaveBeenCalled();
    await f.run(f.D, { action: "snapshot", app: "App A" });
    expect(f.observed).toHaveBeenCalledWith(f.scope, "desktop", f.sid, "App A");
    f.execute.mockResolvedValueOnce({
      tool: "desktop", action: "snapshot", sessionId: f.sid, platform: "win32",
      ok: false, error: { code: "APP_NOT_FOUND", message: "x" },
    });
    await f.run(f.D, { action: "snapshot", app: "App B" });
    expect([f.observed.mock.calls.length, f.opened.mock.calls.length]).toEqual([1, 2]);
    const f2 = toolFx();
    await f2.run(f2.B, { action: "snapshot" });
    expect(f2.opened).not.toHaveBeenCalled();
    await f2.run(f2.B, { action: "open", url: U });
    f2.lastReq({ tool: "browser", action: "open", url: U, sessionId: f2.sid });
    expect([f2.scope.assertActive.mock.calls.length, f2.opened.mock.calls.length, f2.B.replay]).toEqual([4, 1, "unsafe"]);
    expect(f2.sid).not.toBe(computerUseSessionId({ ...f2.scope, runEpoch: 2 }));
    expect(f2.sid).not.toBe(computerUseSessionId({ ...f2.scope, conversationId: 9 }));
    await f2.run(f2.B, { action: "close" });
    expect(f2.closed).toHaveBeenCalledWith(f2.scope, "browser", f2.sid);
    const ro = toolFx(true);
    for (const [t, args, msg] of [
      [ro.D, { action: "click", app: "Notepad", ref: "@sabc:e2" }, "只读"],
      [ro.B, { action: "scroll", direction: "down", amount: 400 }, "只读"],
      [ro.B, { action: "open", url: "file:///etc/passwd" }, "参数无效"],
      [ro.B, { action: "batch", steps: [st("snapshot"), st("click", { ref: "@e1" })] }, "只读"],
      [ro.B, { action: "batch", steps: [st("fill", { ref: "@e1", text: "s" })] }, "只读"],
    ] as const) await expect(ro.run(t, args)).rejects.toThrow(msg);
    expect(ro.execute).not.toHaveBeenCalled();
    await ro.run(ro.D, { action: "status" });
    ro.lastReq({ tool: "desktop", action: "status" });
    const roBatch = [st("get-url"), st("snapshot", { mode: "compact" })];
    await ro.run(ro.B, { action: "batch", steps: roBatch });
    ro.lastReq({ tool: "browser", action: "batch", sessionId: ro.sid, steps: roBatch });
    const f3 = toolFx();
    vi.mocked(f3.scope.assertActive).mockRejectedValueOnce(new Error("inactive"));
    await expect(f3.run(f3.B, { action: "snapshot" })).rejects.toThrow("inactive");
    const ac = new AbortController();
    ac.abort();
    await expect(f3.run(f3.B, { action: "snapshot" }, withAbortSignal(ac.signal, BG))).rejects.toThrow();
    for (const steps of [[], [st("open", { url: U })], [st("click", { ref: "@e1", mode: "compact" })]]) {
      await expect(f3.run(f3.B, { action: "batch", steps })).rejects.toThrow("参数无效");
    }
    vi.mocked(f3.scope.assertActive).mockRejectedValueOnce(new Error("浏览器会话已移交后台任务，请勿继续操作旧页面。"));
    await expect(f3.run(f3.B, { action: "get-url" })).rejects.toThrow("浏览器会话已移交后台任务");
    expect(f3.execute).not.toHaveBeenCalled();
    await f3.run(f3.B, { action: "open", url: U, snapshot: false, snapshot_mode: "compact" });
    f3.lastReq({ tool: "browser", action: "open", sessionId: f3.sid, url: U, returnSnapshot: false, snapshotMode: "compact" });
    await f3.run(f3.B, { action: "snapshot", snapshot_mode: "compact" });
    f3.lastReq({ tool: "browser", action: "snapshot", sessionId: f3.sid, mode: "compact" });
    const bSteps = [st("fill", { ref: "@e1", text: "a" }), st("click", { ref: "@e2" })];
    await f3.run(f3.B, {
      action: "batch", snapshot: true, snapshot_mode: "compact",
      steps: [...bSteps, st("wait", { text: "W", timeout_ms: 2500 })],
    });
    f3.lastReq({
      tool: "browser", action: "batch", sessionId: f3.sid, returnSnapshot: true,
      snapshotMode: "compact", steps: [...bSteps, st("wait", { text: "W", timeoutMs: 2500 })],
    });
  });
});

describe("Env ComputerUseService: config, browser, desktop, cancel & v2", () => {
  it("handles socket dir, private Mac apps, config, Android, and diagnostics", async () => {
    const f = svcFx();
    const ns = createHash("sha256").update(f.svc.rootDir).digest("hex").slice(0, 12);
    const sockDir = path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", `mab-${ns}`);
    registerCleanup(() => fs.rmSync(sockDir, { recursive: true, force: true }));
    expect(fs.existsSync(sockDir)).toBe(false);
    ok(await f.d("status"), { status: { accessibility: { state: "granted" } } });
    expect(fs.existsSync(sockDir)).toBe(false);
    ok(await f.b("status"), { installed: true, diagnosticsPassed: true, executionVerified: false });
    const [c0, c1] = [f.runner.mock.calls[0]![0], f.runner.mock.calls[1]![0]];
    expect([fs.statSync(sockDir).isDirectory(), c0.args, c1.env?.AGENT_BROWSER_SOCKET_DIR]).toEqual([true, ["status"], sockDir]);
    expect(c1.args).toEqual(expect.arrayContaining(["doctor", "--quick", "--offline", "--json"]));
    const priv = svcFx();
    const privApps = [
      "Messages", "messages", "信息", "消息", "com.apple.MobileSMS",
      "com.apple.iChat", "Mail", "邮件", "com.apple.mail",
    ];
    for (const app of privApps) {
      fail(await priv.d("snapshot", { app }, "p"), "APPLICATION_CONNECTION_REQUIRED");
    }
    fail(await priv.d("snapshot", { app: "Me\u200Essages" }, "b"), "INVALID_INPUT");
    expect(priv.runner).not.toHaveBeenCalled();
    ok(await priv.d("snapshot", { app: "TextEdit" }, "o"));
    ok(await svcFx({ platform: "win32" }).d("snapshot", { app: "Mail" }, "w"));
    for (const [raw, browserEnabled, desktopEnabled] of [
      [undefined, true, true], ["", false, false], ["browser", true, false], ["desktop", false, true], [" browser, desktop ", true, true],
    ] as const) expect(computerUseConfiguration(raw)).toEqual({ browserEnabled, desktopEnabled });
    expect(() => computerUseConfiguration("all")).toThrow("KULO_COMPUTER_USE");
    const dis = svcFx({ browserEnabled: false, desktopEnabled: false });
    expect(dis.svc.capabilities()).toEqual([]);
    fail(await dis.b("status"), "CAPABILITY_DISABLED");
    expect(dis.runner).not.toHaveBeenCalled();
    const andr = svcFx({ platform: "android" });
    const aRes = await andr.d("status");
    expect([andr.svc.capabilities(), aRes.platform]).toEqual([[], "android"]);
    fail(aRes, "PLATFORM_NOT_SUPPORTED");
    expect(andr.runner).not.toHaveBeenCalled();
    const diag = svcFx({
      runner: async (r) => r.tool === "agent-browser"
        ? { success: false, checks: [{ id: "chrome.binary", status: "fail", message: "Install" }], summary: { fail: 1 } }
        : { ok: false, error: { code: "PERM_DENIED", message: "No D-Bus session bus is reachable" } },
    });
    ok(await diag.b("status"), { installed: true, diagnosticsPassed: false, executionVerified: false });
    fail(await diag.d("status"), "PERM_DENIED", "No D-Bus session bus is reachable");
  });

  it("manages browser sessions, stdin fill, limits, close, env, waits & CfT/BTM", async () => {
    const f = svcFx();
    fail(await f.b("snapshot"), "SESSION_NOT_FOUND");
    await f.open("one", { returnSnapshot: false });
    fail(await f.b("click", { ref: "e1" }), "REF_NOT_AUTHORIZED");
    await f.b("snapshot");
    ok(await f.b("click", { ref: "@e1", returnSnapshot: false }));
    fail(await f.b("click", { ref: "e1" }), "REF_NOT_AUTHORIZED");
    const banned = ["--auto-connect", "--cdp", "eval"];
    expect(f.runner.mock.calls.every(([c]) => banned.every((b) => !c.args.includes(b)))).toBe(true);
    await f.b("snapshot");
    const txt = "--json $(do-not-execute)\nprivate text";
    const filled = await f.b("fill", { ref: "e1", text: txt });
    const fCall = f.last();
    expect(fCall.args).toEqual(expect.arrayContaining(["batch", "--omit-command"]));
    expect([fCall.args.join(" ").includes(txt), JSON.parse(fCall.input!)]).toEqual([false, [["fill", "@e1", "--", txt]]]);
    ok(filled, { actionAccepted: true, observationRequired: true });
    noLeak(filled, ["input should be omitted"]);
    await f.b("wait", { text: "Mac mini", timeoutMs: 8000 });
    const tA = f.last().args;
    expect(tA.slice(tA.indexOf("wait"))).toEqual(["wait", "--text", "Mac mini", "--timeout", "8000"]);
    await f.b("snapshot");
    await f.b("wait", { ref: "e1", timeoutMs: 5000 });
    const rA = f.last().args;
    expect(rA.slice(rA.indexOf("wait"))).toEqual(["wait", "@e1", "--timeout", "5000"]);
    for (const id of ["two", "three", "four"]) await f.open(id);
    fail(await f.open("five"), "SESSION_LIMIT");
    await f.b("close", {}, "one");
    ok(await f.open("five"));
    const idem = svcFx();
    ok(await idem.b("close", {}, "never-opened"), { closed: true });
    await idem.open("one");
    await idem.b("close");
    ok(await idem.b("close"), { closed: true });
    expect(idem.closes()).toBe(1);
    const stripped = ["AGENT_BROWSER_CDP", "AGENT_BROWSER_PROFILE", "AGENT_BROWSER_INIT_SCRIPTS", "AI_GATEWAY_API_KEY"];
    stubEnv(Object.fromEntries(stripped.map((k) => [k, "/x"])));
    const iso = svcFx();
    await iso.b("status");
    const env = iso.runner.mock.calls[0]![0].env!;
    for (const k of stripped) expect(env).not.toHaveProperty(k);
    expect(rJson(path.join(iso.rootDir, "browser.json"))).toMatchObject({
      autoConnect: false, headed: false, noWebmcp: true,
      allowFileAccess: false, idleTimeout: "12m", maxOutput: 48_000,
    });
    if (process.platform !== "win32") {
      expect(env.AGENT_BROWSER_NAMESPACE).toBeUndefined();
      expect(Buffer.byteLength(path.join(env.AGENT_BROWSER_SOCKET_DIR!, `${"s".repeat(64)}.sock`)) + 8).toBeLessThanOrEqual(103);
    }
    const home = useTempDir("kulo-cft-", { realpath: false });
    const rel = "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    const mkBin = (v: string) => path.join(home, ".cache/puppeteer/chrome", v, rel);
    const [oldBin, newBin] = [mkBin("mac_arm-148.0.7778.97"), mkBin("mac_arm-149.0.7827.22")];
    for (const fp of [oldBin, newBin]) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, "#!/bin/sh\n", { mode: 0o755 });
    }
    const mac = { platform: "darwin" as const, arch: "arm64", homeDir: home };
    expect(resolveManagedBrowserExecutable({ ...mac, env: {} }))
      .toEqual({ executablePath: newBin, source: "chrome-for-testing" });
    expect(resolveManagedBrowserExecutable({ ...mac, env: { KULO_BROWSER_EXECUTABLE_PATH: "/custom/chrome" } }))
      .toEqual({ executablePath: "/custom/chrome", source: "env" });
    expect(resolveManagedBrowserExecutable({ platform: "linux", arch: "x64", env: {}, homeDir: home })).toEqual({});
    const btm = (d: string) =>
      `Name: Google Chrome - background tasks\nDisposition: [enabled, ${d}, notified]\nIdentifier: 8192.com.google.Chrome`;
    expect([
      parseMacosChromeBackgroundTasksStatus(btm("disallowed")),
      parseMacosChromeBackgroundTasksStatus(btm("allowed")),
      parseMacosChromeBackgroundTasksStatus("none"),
    ]).toEqual(["disallowed", "allowed", "unknown"]);
    const sysPath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const chromeChk = async () => ({
      success: true, summary: { pass: 1, warn: 0 },
      checks: [{ id: "chrome.installed", status: "pass", message: `Google Chrome 157 at ${sysPath}` }],
    });
    const cft = svcFx({
      resolveBrowserExecutable: () => ({ executablePath: newBin, source: "chrome-for-testing" }),
      checkMacosChromeBackgroundTasks: async () => "disallowed", runner: chromeChk,
    });
    const cftSt = await cft.b("status");
    ok(cftSt, { managedExecutable: newBin });
    expect([
      (cftSt.data as Rec).backgroundTasksDisallowed,
      cft.runner.mock.calls[0]![0].env?.AGENT_BROWSER_EXECUTABLE_PATH,
    ]).toEqual([undefined, newBin]);
    const warn = await svcFx({ checkMacosChromeBackgroundTasks: async () => "disallowed", runner: chromeChk }).b("status");
    ok(warn, { backgroundTasksDisallowed: true, summary: { pass: 1, warn: 1 } });
    expect((warn.data as { checks: unknown[] }).checks).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "macos.chrome_background_tasks", status: "warn" })]),
    );
  });

  it("detects browser restarts and enforces desktop semantic boundaries", async () => {
    let idx = 0;
    const rs = svcFx({
      checkMacosChromeBackgroundTasks: async () => "disallowed",
      runner: onCmd({
        open: () => S_OK({ url: "https://www.bilibili.com", lifecycle: lc(Boolean(++idx)) }),
        snapshot: () => S_OK(++idx === 2
          ? { origin: "https://www.bilibili.com", refs: { e1: { role: "textbox" } }, lifecycle: lc(false) }
          : { origin: "about:blank", refs: {}, lifecycle: lc(true) }),
        url: () => S_OK({ url: "about:blank", lifecycle: lc(Boolean(++idx)) }),
      }),
    });
    const op = await rs.open("one", { url: "https://www.bilibili.com", returnSnapshot: false });
    const sn = await rs.b("snapshot");
    expect([op.ok, (op.data as Rec).sessionReset, sn.ok, (sn.data as Rec).sessionReset]).toEqual([true, undefined, true, undefined]);
    const rstInfo = (restartCount: number) => ({ unexpectedRestart: true, restartCount, cause: "macos_chrome_background_tasks_disallowed" });
    ok(await rs.b("get-url"), { url: "about:blank", sessionReset: rstInfo(1) });
    fail(await rs.b("click", { ref: "e1" }), "REF_NOT_AUTHORIZED");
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
    const fbR = await fb.d("snapshot", { app: "TextEdit" });
    expect([fbR.ok, JSON.stringify(fbR.data).includes("Saved successfully")]).toEqual([true, true]);
    const d = svcFx();
    await d.d("snapshot", { app: "TextEdit" });
    for (const [sid, app] of [["two", "TextEdit"], ["one", "Finder"]] as const) {
      fail(await d.d("click", { app, ref: "@s123:e1" }, sid), "REF_NOT_AUTHORIZED");
    }
    ok(await d.d("set-value", { app: "TextEdit", ref: "@s123:e1", text: "private" }));
    const inv = d.last();
    expect([inv.args, inv.input, inv.args.includes("--headed")])
      .toEqual([["--session", "one", "set-value", "@s123:e1", "--stdin"], "private", false]);
    fail(await d.d("click", { app: "TextEdit", ref: "@s123:e1" }), "REF_NOT_AUTHORIZED");
    await d.d("snapshot", { app: "TextEdit" });
    const nCalls = d.n();
    fail(await d.d("type", { app: "TextEdit", ref: "@s123:e1", text: "文".repeat(4000) }), "INVALID_INPUT");
    expect(d.n()).toBe(nCalls);
    const sDir = path.join(d.rootDir, "desktop/sessions/one");
    fs.mkdirSync(sDir, { recursive: true });
    fs.writeFileSync(path.join(sDir, "private-refmap.json"), "{}");
    ok(await d.d("close"));
    expect([fs.existsSync(sDir), d.n()]).toEqual([false, nCalls]);
  });

  it("enforces journal reaping, retries, cancellation, and bounded output", async () => {
    const orig = svcFx();
    await orig.open("old-run");
    const jPath = path.join(orig.rootDir, "browser-sessions.json");
    expect(rJson(jPath)).toEqual({ version: 1, sessions: ["old-run"] });
    orig.unreg();
    const closing = Promise.withResolvers<void>();
    const r2 = vi.fn<AgentCliRunner>(onCmd({
      close: async () => {
        await closing.promise;
        return S_OK();
      },
      open: () => {
        expect(rJson(jPath).sessions).toContain("new-run");
        return S_OK();
      },
    }));
    const restarted = new ComputerUseService({ rootDir: orig.rootDir, browserEnabled: true, runner: r2 });
    registerCleanup(() => restarted.close());
    const opening = restarted.request({ tool: "browser", action: "open", sessionId: "new-run", url: U });
    await new Promise((r) => setTimeout(r, 0));
    expect(r2).toHaveBeenCalledOnce();
    expect(r2.mock.calls[0]![0].args).toEqual(expect.arrayContaining(["--session", "old-run", "close"]));
    closing.resolve();
    ok(await opening);
    expect(rJson(jPath)).toEqual({ version: 1, sessions: ["new-run"] });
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
    await expect(tr.svc.suspend()).rejects.toThrow("could not be closed");
    ok(await tr.b("status"), { cleanupPending: true });
    ok(await tr.b("close"));
    expect(rJson(path.join(tr.rootDir, "browser-sessions.json"))).toEqual({ version: 1, sessions: [] });
    ok(await tr.open("two"));
    const badDir = svcFx().rootDir;
    const badJ = path.join(badDir, "browser-sessions.json");
    fs.writeFileSync(badJ, JSON.stringify({ version: 1, sessions: ["../foreign"] }), { mode: 0o600 });
    expect(() => new ComputerUseService({ rootDir: badDir })).toThrow("Invalid managed browser journal");
    fs.unlinkSync(badJ);
    fs.symlinkSync(path.join(badDir, "missing-file"), badJ);
    expect(() => new ComputerUseService({ rootDir: badDir })).toThrow("regular private file");
    fs.unlinkSync(badJ);
    fs.writeFileSync(badJ, JSON.stringify({ version: 1, sessions: ["one"] }), { mode: 0o644 });
    if (process.platform !== "win32") expect(() => new ComputerUseService({ rootDir: badDir })).toThrow("must be private");
    const [gate, started] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const q = svcFx({
      runner: onCmd({
        open: async () => {
          started.resolve();
          await gate.promise;
          return S_OK();
        },
      }),
    });
    const first = q.open("one", { returnSnapshot: false });
    await started.promise;
    let active = true;
    const queued = q.svc.request({ tool: "browser", action: "back", sessionId: "one" }, () => active);
    active = false;
    gate.resolve();
    await first;
    fail(await queued, "OPERATION_CANCELLED");
    expect(q.runner).toHaveBeenCalledOnce();
    const abStart = Promise.withResolvers<void>();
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
    expect(susp.closes()).toBe(1);
    ok(await susp.open("two"));
    fail(await svcFx({ runner: async () => ({ ok: true, data: "x".repeat(1024 * 1024) }) }).d("status"), "CLI_OUTPUT_LIMIT");
    fail(await svcFx({ runner: async () => ({ data: { success: true } }) }).d("status"), "CLI_INVALID_OUTPUT");
    const arb = svcFx();
    await expect(arb.svc.request({ tool: "browser", action: "eval", sessionId: "one", code: "x" } as never))
      .rejects.toThrow("Invalid computer-use request");
    expect(arb.runner).not.toHaveBeenCalled();
  });

  it("supports browser v2 modes, auto-snapshot, budget, barriers & scrubbing", async () => {
    const f = svcFx();
    expect(f.svc.capabilities()).toEqual(["agent-browser", "agent-browser-v2", "agent-desktop"]);
    await f.open("s1", { returnSnapshot: false });
    const inter = await f.b("snapshot", {}, "s1");
    expect([inter.ok, f.last().args.slice(-3)]).toEqual([true, ["snapshot", "-i", "-c"]]);
    expect(inter.data).toMatchObject({ snapshot: '- textbox "Name" [ref=e1]' });
    expect(inter.data).not.toHaveProperty("refs");
    const comp = await f.b("snapshot", { mode: "compact" }, "s1");
    expect([comp.ok, f.last().args.slice(-2), f.last().args.includes("-i")]).toEqual([true, ["snapshot", "-c"], false]);
    expect(comp.data).not.toHaveProperty("refs");
    ok(await f.b("click", { ref: "@e1", returnSnapshot: false }, "s1"));
    const bigSnap = `${'- button "Item" [ref=e2]\n'.repeat(800)}tail-line`;
    const secret = 'P@ss"word\\123';
    const esc = JSON.stringify(secret).slice(1, -1);
    const auto = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: U, title: "H", lifecycle: { launched: true, reused: false } }),
        snapshot: (c) => c.args.includes("-i")
          ? snap(bigSnap, { e2: { role: "button" } }, { origin: U })
          : snap(`- textbox "S" [ref=e2]: ${secret} (${esc})`, { e2: { role: "textbox" } }, { origin: U }),
        batch: () => [{ index: 0, success: true, result: { typed: secret } }],
      }),
    });
    const op = await auto.open("s1");
    const od = op.data as Rec;
    expect([op.ok, od.url, od.truncated, (od.snapshot as string).length <= 14_000]).toEqual([true, U, true, true]);
    expect(od).not.toHaveProperty("refs");
    ok(await auto.b("click", { ref: "@e2" }, "s1"), { truncated: true });
    const nBefore = auto.n();
    ok(await auto.b("fill", { ref: "@e2", text: secret }, "s1"), { actionAccepted: true, observationRequired: true });
    expect(auto.n()).toBe(nBefore + 1);
    await auto.b("snapshot", {}, "s1");
    const optT = await auto.b("type", { ref: "@e2", text: secret, returnSnapshot: true, snapshotMode: "compact" }, "s1");
    const td = optT.data as Rec;
    expect([optT.ok, td.actionAccepted, td.observationRequired, (td.snapshot as string).includes("[input omitted]")])
      .toEqual([true, true, undefined, true]);
    noLeak(optT, [secret, esc]);
    let mode: "timeout" | "native_error" | "ok" = "timeout";
    const iso = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: `${U}/in` }),
        snapshot: () => {
          if (mode === "timeout") throw new AgentCliError("CLI_TIMEOUT", "snapshot timed out");
          if (mode === "native_error") {
            return { success: false, error: { code: "NAVIGATING", message: "Execution context was destroyed" } };
          }
          return snap('- button "Continue" [ref=e5]', { e5: { role: "button" } });
        },
      }),
    });
    ok(await iso.open("ls", { url: `${U}/in` }), {
      url: `${U}/in`, observationRequired: true, snapshotError: expect.stringContaining("timed out"),
    });
    mode = "native_error";
    ok(await iso.b("scroll", { direction: "down", amount: 300 }, "ls"), {
      observationRequired: true, snapshotError: "Execution context was destroyed",
    });
    mode = "ok";
    ok(await iso.b("snapshot", {}, "ls"));
    ok(await iso.b("click", { ref: "@e5", returnSnapshot: false }, "ls"));
    expect(iso.closes()).toBe(0);
    let fakeNow = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const slow = svcFx({
        runner: onCmd({
          open: () => {
            fakeNow += 33_000;
            return S_OK({ url: `${U}/slow` });
          },
        }, () => structuredClone(B_SNAP)),
      });
      ok(await slow.open("slow", { url: `${U}/slow` }), {
        url: `${U}/slow`, observationRequired: true, snapshotError: expect.stringContaining("timeout budget"),
      });
      expect(slow.runner).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
    let openCalls = 0;
    const rst = svcFx({
      checkMacosChromeBackgroundTasks: async () => "disallowed",
      runner: onCmd({
        open: () => S_OK({ url: `${U}/page`, lifecycle: lc(Boolean(++openCalls)) }),
        snapshot: () => snap('- link "Next" [ref=e1]', { e1: { role: "link" } }, { lifecycle: lc(false) }),
      }),
    });
    const fOpen = await rst.open("s1", { url: `${U}/page` });
    const fd = fOpen.data as Rec;
    expect([fOpen.ok, fd.sessionReset, String(fd.snapshot).includes("[ref=e1]")]).toEqual([true, undefined, true]);
    ok(await rst.open("s1", { url: `${U}/page` }), {
      url: `${U}/page`, snapshot: '- link "Next" [ref=e1]',
      sessionReset: { unexpectedRestart: true, restartCount: 1, cause: "macos_chrome_background_tasks_disallowed" },
    });
    expect(openCalls).toBe(2);
    const bar = svcFx({
      runner: onCmd({
        snapshot: () => snap("- [ref=e1]\n- [ref=e2]\n- [ref=e3]", { e1: {}, e2: {}, e3: {} }),
        batch: (c) => (JSON.parse(c.input!) as string[][]).map((cmd, index) => ({
          index, success: true, result: cmd[0] === "snapshot" ? { snapshot: '- button "After" [ref=e9]', refs: { e9: {} } } : { ok: true },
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
    ]) fail(await bar.b("batch", { steps }, "b1"), "REF_NOT_AUTHORIZED");
    expect(bar.n()).toBe(beforeBad);
    const okB = await bar.b("batch", {
      snapshotMode: "compact",
      steps: [
        st("type", { ref: "@e1", text: "alice" }), st("fill", { ref: "@e2", text: "bob" }),
        st("click", { ref: "@e3" }), st("wait", { text: "Done", timeoutMs: 10_000 }),
      ],
    }, "b1");
    const bCall = bar.last();
    expect([okB.ok, bCall.timeoutMs! > 30_000]).toEqual([true, true]);
    expect(bCall.args).toEqual(expect.arrayContaining(["batch", "--omit-command", "--bail"]));
    expect(JSON.parse(bCall.input!)).toEqual([
      ["type", "@e1", "--", "alice"], ["fill", "@e2", "--", "bob"], ["click", "@e3"],
      ["wait", "--text", "Done", "--timeout", "10000"], ["snapshot", "-c"],
    ]);
    ok(await bar.b("click", { ref: "@e9", returnSnapshot: false }, "b1"));
    fail(await bar.b("click", { ref: "@e1", returnSnapshot: false }, "b1"), "REF_NOT_AUTHORIZED");
    const [pSec, tSec] = ['Top"Secret\\Pass', "Line1\nSecret2"];
    const [ePass, eType] = [JSON.stringify(pSec).slice(1, -1), JSON.stringify(tSec).slice(1, -1)];
    const allSecs = [pSec, ePass, tSec, eType];
    let bMode: "echo" | "bail" | "snap_fail" = "echo";
    const sc = svcFx({
      runner: onCmd({
        snapshot: () => snap("- [ref=e1]\n- [ref=e2]", { e1: {}, e2: {} }),
        batch: () => {
          if (bMode === "echo") {
            return [
              { index: 0, success: true, result: { value: pSec } }, { index: 1, success: true, result: { typed: tSec, raw: eType } },
              { index: 2, success: true, result: { snapshot: `- [ref=e5]: ${allSecs.join(" / ")}`, refs: { e5: {} } } },
            ];
          }
          if (bMode === "bail") {
            return [
              { index: 0, success: true, result: { value: pSec } },
              { index: 1, success: false, error: { code: "TYPE_FAILED", message: `Failed ${tSec} (${eType}) ${ePass}` } },
            ];
          }
          return [
            { index: 0, success: true, result: { value: pSec } },
            { index: 1, success: false, error: `Snap saw ${pSec}` },
          ];
        },
      }),
    });
    await sc.open("sec");
    const pair = [st("fill", { ref: "@e1", text: pSec }), st("type", { ref: "@e2", text: tSec })];
    const r1 = await sc.b("batch", { steps: pair }, "sec");
    const d1 = r1.data as { steps: unknown[]; snapshot: string };
    expect([r1.ok, d1.steps, d1.snapshot.includes("[input omitted]")]).toEqual([
      true, [{ index: 0, action: "fill", ok: true }, { index: 1, action: "type", ok: true }], true,
    ]);
    expect(d1).not.toHaveProperty("refs");
    noLeak(r1, allSecs);
    await sc.b("snapshot", {}, "sec");
    bMode = "bail";
    const r2 = await sc.b("batch", { steps: pair }, "sec");
    fail(r2, "TYPE_FAILED");
    expect(r2.data).toMatchObject({
      steps: [{ index: 0, action: "fill", ok: true }], failedStepIndex: 1, failedAction: "type",
    });
    noLeak(r2, allSecs);
    await sc.b("snapshot", {}, "sec");
    bMode = "snap_fail";
    const r3 = await sc.b("batch", { steps: [pair[0]!] }, "sec");
    ok(r3, {
      steps: [{ index: 0, action: "fill", ok: true }],
      observationRequired: true, snapshotError: expect.stringContaining("[input omitted]"),
    });
    noLeak(r3, [pSec]);
    expect(sc.closes()).toBe(0);
  });
});

describe("computer use through real Hub Workers and Main Chat", () => {
  it("scopes topic/global previews and retires them on stop or topic delete", async () => {
    let hold = Promise.withResolvers<void>();
    registerCleanup(() => hold.resolve());
    const f = await workerHub(async (r) => {
      if (r.action === "snapshot") await hold.promise;
    });
    let emit!: (u: ComputerPreviewUpdate) => void;
    const unsub = vi.fn();
    const natPrev = vi.spyOn(f.hub.envManager, "subscribeComputerPreview").mockImplementation((_e, _t, fn) => {
      emit = fn;
      return unsub;
    });
    f.setOps([{ action: "open", url: U }, { action: "snapshot" }]);
    const t = await f.disp("bp-1", { title: "View page" });
    await vi.waitFor(() => expect(f.native.mock.calls.some(([, r]) => r.action === "snapshot")).toBe(true));
    const views = await f.hub.listComputerPreviews("root");
    expect(views).toMatchObject([{ ticketId: t.id, tool: "browser", envId: "local", title: "View page" }]);
    expect([await f.hub.listComputerPreviews("*"), await f.hub.listComputerPreviews("another-topic")]).toEqual([views, []]);
    await expect(f.hub.subscribeComputerPreview(views[0]!.id, "another-topic", () => {})).rejects.toThrow("已失效");
    expect(natPrev).not.toHaveBeenCalled();
    const ups: ComputerPreviewUpdate[] = [];
    const disp = await f.hub.subscribeComputerPreview(views[0]!.id, "*", (u) => ups.push(u));
    const frame: ComputerPreviewUpdate = { state: "live", frame: { mimeType: "image/png", data: "iVBORw==", capturedAt: Date.now() } };
    emit(frame);
    await vi.waitFor(() => expect(ups).toEqual([frame]));
    const stopping = f.hub.stopTicket(t.id, "stop");
    hold.resolve();
    await stopping;
    expect([await f.hub.listComputerPreviews("root"), await f.hub.listComputerPreviews("*")]).toEqual([[], []]);
    emit(frame);
    await vi.waitFor(() => expect(ups.at(-1)).toEqual({ state: "closed" }));
    disp();
    expect(unsub).toHaveBeenCalledOnce();
    noLeak(await f.convRes((await f.hub.inspectTicketDetail(t.id)).ticket.workerConversationId!), ["iVBORw=="]);
    hold = Promise.withResolvers<void>();
    registerCleanup(() => hold.resolve());
    f.native.mockClear();
    f.setOps([{ action: "open", url: U }, { action: "snapshot" }]);
    const topic = await f.hub.createTopic("Sub");
    const t2 = await f.disp("bp-2", { title: "Topic audit", originConversationId: topic.conversationId });
    await vi.waitFor(() => expect(f.native.mock.calls.some(([, r]) => r.action === "snapshot")).toBe(true));
    const tViews = await f.hub.listComputerPreviews(topic.id);
    const gViews = await f.hub.listComputerPreviews("*");
    expect([await f.hub.listComputerPreviews("root"), tViews.length, gViews]).toEqual([[], 1, tViews]);
    expect(gViews[0]).toMatchObject({ ticketId: t2.id, title: "Topic audit" });
    const del = f.hub.deleteTopic(topic.id, BG, { stopTasks: true });
    hold.resolve();
    await del;
    expect(await f.hub.listComputerPreviews("*")).toEqual([]);
  });

  it("handles explicit close, auto-close, and read-only Worker rejection", async () => {
    const f = await workerHub();
    f.setOps([{ action: "open", url: U }, { action: "close" }]);
    const t1 = await f.completed((await f.disp("bc-1")).id);
    expect(f.workerTools[0]).toEqual(expect.arrayContaining(["kulo_browser", "kulo_desktop"]));
    const reqs = f.native.mock.calls.map(([envId, r]) => ({ envId, r }));
    const sid = (reqs[0]!.r as Extract<ComputerUseRequest, { action: "open" }>).sessionId;
    expect([reqs.map(({ r }) => r.action), reqs.every(({ envId }) => envId === t1.envId)]).toEqual([["open", "close"], true]);
    expect(sid).toMatch(/^kulo-[a-f0-9]{32}$/);
    expect(reqs[1]!.r).toMatchObject({ tool: "browser", sessionId: sid });
    const res1 = await f.convRes(t1.workerConversationId!);
    expect([f.openSessions.size, res1.length, res1.every((m) => !m.isError)]).toEqual([0, 2, true]);
    f.native.mockClear();
    f.setOps([{ action: "open", url: U }]);
    const t2 = await f.completed((await f.disp("bc-2")).id);
    const [op, cl] = f.native.mock.calls;
    const opSid = (op![1] as Extract<ComputerUseRequest, { action: "open" }>).sessionId;
    expect([f.native.mock.calls.length, op![0], cl![0], f.openSessions.size]).toEqual([2, t2.envId, t2.envId, 0]);
    expect(cl![1]).toMatchObject({ tool: "browser", action: "close", sessionId: opSid });
    expect(await f.convRes(t2.workerConversationId!)).toHaveLength(1);
    f.native.mockClear();
    f.setOps([{ action: "click", ref: "@e1" }]);
    const t3 = await f.completed((await f.disp("bc-3", { role: "checker" })).id);
    const res3 = await f.convRes(t3.workerConversationId!);
    expect([t3.readOnly, f.native.mock.calls.length, res3.length, res3[0]?.isError]).toEqual([true, 0, 1, true]);
    expect(JSON.stringify(res3[0])).toContain("只读");
  });

  it("enforces sandboxed read-only Main Chat and trusted interactive/handoff", async () => {
    const obs1: string[][] = [];
    const h1 = await openCuHub((ctx) => {
      const tools = [...collectContextTools(ctx)];
      obs1.push(tools);
      if (!tools.includes("kulo_browser")) return toolTurn("tool_search", { query: "browser desktop", limit: 3 });
      const n = toolResults(ctx, "kulo_browser").length;
      if (n === 0) return toolTurn("kulo_browser", { action: "open", url: `${U}/docs` });
      if (n === 1) return toolTurn("kulo_browser", { action: "snapshot" });
      if (n === 2) return toolTurn("kulo_browser", { action: "click", ref: "@e1" });
      return textTurn("done");
    }, { idleMs: 140 });
    const execBlock = h1.hub.getSettingsView().blocks.executor;
    await h1.hub.updateSettingsBlock("executor", execBlock.revision, { ...execBlock.value, executionTrustMode: "sandboxed" }, BG);
    expect(await h1.send("open docs")).toBe("done");
    expect([obs1[0]!.includes("kulo_browser"), obs1.some((t) => t.includes("kulo_browser")), obs1.every((t) => !t.includes("kulo_desktop"))])
      .toEqual([false, true, true]);
    expect(h1.native.mock.calls.map(([e, r]) => `${e}:${r.action}`)).toEqual(["local:open", "local:snapshot"]);
    const br1 = await h1.rootRes("kulo_browser");
    expect([br1.length, br1[0]?.isError, br1[1]?.isError, br1[2]?.isError, h1.openSessions.size]).toEqual([3, false, false, true, 1]);
    expect(JSON.stringify(br1[2])).toContain("只读");
    await vi.waitFor(() => expect(h1.openSessions.size).toBe(0), { timeout: 2_000, interval: 25 });
    expect(h1.native.mock.calls.at(-1)?.[1]).toMatchObject({ tool: "browser", action: "close" });
    const obs2: string[][] = [];
    const h2 = await openCuHub((ctx) => {
      const tools = [...collectContextTools(ctx)];
      obs2.push(tools);
      const need = ["kulo_browser", "kulo_desktop", "kulo_computer_handoff"];
      if (need.some((k) => !tools.includes(k))) return toolTurn("tool_search", { query: need.join(" "), limit: 3 });
      const bc = toolResults(ctx, "kulo_browser").length;
      const dc = toolResults(ctx, "kulo_desktop").length;
      const hc = toolResults(ctx, "kulo_computer_handoff").length;
      if (bc === 0) return toolTurn("kulo_browser", { action: "open", url: `${U}/app` });
      if (bc === 1) return toolTurn("kulo_browser", { action: "click", ref: "@e1" });
      if (dc === 0) return toolTurn("kulo_desktop", { action: "snapshot", app: "Safari" });
      if (hc === 0) return toolTurn("kulo_computer_handoff", { target: "desktop", reason: "desk" });
      if (hc === 1) return toolTurn("kulo_computer_handoff", { target: "browser", reason: "login", url: `${U}/app` });
      return textTurn("done");
    }, { idleMs: 5_000, desktopData: { app: "Safari", snapshot: "Docs window" } });
    const origDesc = h2.hub.envManager.getEnvDescriptor.bind(h2.hub.envManager);
    vi.spyOn(h2.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const d = origDesc(id);
      return d ? { ...d, capabilities: [...new Set([...d.capabilities, "agent-browser", "agent-desktop"])] } : d;
    });
    expect(await h2.send("use browser and desktop")).toBe("done");
    expect([obs2.some((t) => t.includes("kulo_browser")), obs2.some((t) => t.includes("kulo_desktop"))]).toEqual([true, true]);
    expect(h2.native.mock.calls.map(([e, r]) => `${e}:${r.tool}:${r.action}`))
      .toEqual(["local:browser:open", "local:browser:click", "local:desktop:snapshot"]);
    const hr = await h2.rootRes("kulo_computer_handoff");
    expect([hr.length, hr[0]?.isError, hr[1]?.isError]).toEqual([2, true, false]);
    const prevs = await h2.hub.listComputerPreviews("root");
    expect([prevs.some((p) => p.tool === "browser" && p.handoff?.interactive === true), prevs.some((p) => p.tool === "desktop" && p.handoff === undefined)])
      .toEqual([true, true]);
  });
});
