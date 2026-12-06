import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { IpcMain, IpcMainInvokeEvent as IpcEvt } from "electron";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  BROWSER_V2_CAPABILITY, COMPUTER_PREVIEW_MAX_DATA, browserRequestWantsAutoSnapshot,
  computerUseEnvDeadlineMs, computerUseRpcTimeoutMs, hasBrowserV2Capability, isBrowserBatchReadOnly,
  isComputerPreviewTarget, isComputerPreviewUpdate, isComputerUseRequest, isComputerUseResult,
  isDesktopSystemPermissions as isPerms, type ComputerPreviewSessionView as SessView,
  type ComputerPreviewUpdate as Up, type ComputerUseRequest as CuReq, type ComputerUseResult,
  type EnvNodeDescriptor as EnvDesc,
} from "@kulo/protocol";
import {
  configureDesktopSystemPermissionHandlers as cfgIpc, createDesktopSystemPermissions as mkPerms,
  type DesktopPermissionState,
} from "../packages/desktop/src/system-permissions.js";
import { AgentCliError, runAgentCli, type AgentCliRunner } from "../packages/env/src/agent-cli.js";
import {
  parseMacosChromeBackgroundTasksStatus, resolveManagedBrowserExecutable,
} from "../packages/env/src/computer-browser-host.js";
import {
  ComputerUseService, computerUseConfiguration, macosDesktopPermissionSettingsUrl as permUrl,
  type ComputerUseServiceOptions,
} from "../packages/env/src/computer-use.js";
import { attachComputerPreviewSocket, type ComputerPreviewSource } from "../packages/hub/src/computer-preview-socket.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  computerUseSessionId, createComputerUseTools, type ComputerUseScope,
} from "../packages/hub/src/tools-computer-use.js";
import { makeEnvDescriptor as mkEnv } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import {
  allToolResults, collectContextTools, createHubFixture, reportTurn, sendAndWait,
  setExecutionTrustMode, textTurn, toolResults, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import {
  connectWsClient, createEnvWsHost, listenServer, startEnvAgent,
  waitWsClosed, wsUpgradeStatus, type WsTestClient,
} from "./helpers/net-ws-harness.js";
import {
  TINY_PNG, TINY_PNG_B64, createDeferred, createGate, makeExecutable, readJson, registerCleanup, stubEnv, useTempDir, writeFile,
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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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

const FRAME = (seq: number) => js({ type: "frame", seq, data: "/9j/2Q==", metadata: { timestamp: Date.now() } });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const wait = <T>(fn: () => T, timeout?: number) => vi.waitFor(fn, timeout ? { timeout } : undefined);
const wEq = <T>(fn: () => T, val: unknown, timeout?: number) => wait(() => eq(fn(), val), timeout);
const nCalls = (fn: unknown) => vi.mocked(fn as (...a: never[]) => unknown).mock.calls.length;
const shots = (r: ReturnType<typeof vi.fn>) => r.mock.calls.filter(([c]) => c.args.includes("screenshot"));
const sess = (id = "p1"): SessView => ({ id, ticketId: "t1", tool: "browser", envId: "d1", deviceName: "Mac", title: "B" });
const live = (data = "AQID"): Up => ({ state: "live", frame: { mimeType: "image/jpeg", data, capturedAt: 1000 } });
const pSess = (sessions: SessView[] = [sess()]) => ({ type: "preview.sessions", sessions });
const pUp = (update: unknown, id = "p1") => ({ type: "preview.update", id, update });
const dOk = (data: unknown = {}) => ({ ok: true, data });
const dErr = (code: string, message?: string) => ({ ok: false, error: message ? { code, message } : { code } });
const streamRunner = (port: number) => vi.fn<AgentCliRunner>(async (c) =>
  c.args.includes("stream") ? { success: true, data: { enabled: true, port, connected: true, screencasting: true } } : { success: true, data: {} },
);

function mkSvc(runner: AgentCliRunner, opts: Partial<ConstructorParameters<typeof ComputerUseService>[0]> = {}) {
  const svc = new ComputerUseService({
    rootDir: useTempDir("kp-"), platform: "darwin", browserEnabled: true, desktopEnabled: true,
    resolveBrowserExecutable: () => ({}), checkMacosChromeBackgroundTasks: async () => "allowed", ...opts, runner,
  });
  registerCleanup(() => svc.close());
  const sub = (tool: "browser" | "desktop", sessionId = "one") => {
    const out: Up[] = [];
    const stop = svc.subscribePreview({ tool, sessionId }, (u) => out.push(u));
    registerCleanup(stop);
    return { out, stop, last: () => out.at(-1) };
  };
  const req = (tool: "browser" | "desktop", action: string, x: Rec = {}, sessionId = "one") =>
    svc.request({ tool, action, sessionId, ...x } as never);
  return {
    svc, sub, b: (a: string, x?: Rec, s?: string) => req("browser", a, x, s),
    d: (a: string, x?: Rec, s?: string) => req("desktop", a, x, s),
    open: (s = "one") => req("browser", "open", { url: "https://e.test" }, s),
    snap: (app: string, s = "one") => req("desktop", "snapshot", { app }, s),
  };
}

async function mkRawWss(onConn: (ws: WebSocket, req: http.IncomingMessage) => void) {
  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  let last!: WebSocket;
  wss.on("connection", (ws, req) => {
    last = ws;
    onConn(ws, req);
  });
  const port = await listenServer(srv);
  registerCleanup(() => new Promise<void>((r) => {
    for (const s of wss.clients) s.terminate();
    wss.close(() => r());
  }));
  return { wss, port, push: (v: unknown) => last.send(js(v)) };
}

async function mkTr(
  input: Partial<ComputerPreviewSource> = {},
  opts: Parameters<typeof attachComputerPreviewSocket>[3] & { skip?: boolean; buf?: boolean } = {},
) {
  vi.useFakeTimers();
  let emit!: (v: Up) => void;
  const dispose = vi.fn();
  const source: ComputerPreviewSource = {
    listComputerPreviews: vi.fn(async () => [sess()]),
    subscribeComputerPreview: vi.fn(async (_i, _t, cb) => {
      emit = cb;
      return dispose;
    }),
    ...input,
  };
  const sent: Rec[] = [];
  const sock = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, bufferedAmount: 0, sent,
    send: (v: string) => sent.push(JSON.parse(v) as Rec),
    close: vi.fn((..._a: unknown[]) => {
      sock.readyState = 3;
      sock.emit("close");
    }),
    input: (v: unknown) => sock.emit("message", Buffer.from(js(v)), false),
  });
  registerCleanup(attachComputerPreviewSocket(sock as unknown as WebSocket, source, "tp1", opts));
  if (!opts.skip) await tick();
  if (opts.buf) sock.bufferedAmount = 600_000;
  const flush = async (ms = 100) => {
    sock.bufferedAmount = 0;
    await tick(ms);
  };
  return { sock, source, dispose, flush, send: (...us: Up[]) => us.forEach((u) => emit(u)) };
}

describe("ephemeral computer preview protocol", () => {
  it("targets, raster frames, states & permission recovery", () => {
    const t = (tool: string, sessionId: string, x?: Rec) => ({ tool, sessionId, ...x });
    eq([t("browser", "kulo-1"), t("desktop", "kulo-2")].map(isComputerPreviewTarget), [true, true]);
    for (const v of [null, [], t("browser", "../x"), t("browser", "a".repeat(65)), t("browser", "1", { url: "ws://x" }), t("shell", "1")]) {
      eq(isComputerPreviewTarget(v), false);
    }
    const f = { mimeType: "image/png", data: "iVBORw==", capturedAt: 1234 };
    const lf = (x: Rec) => ({ state: "live", frame: { ...f, ...x } });
    const perm = (permissionRequired: string, state = "unavailable") => ({ state, permissionRequired });
    for (const v of [
      { state: "live", frame: f }, ...["connecting", "live", "unavailable", "closed"].map((state) => ({ state })),
      perm("screen"), perm("accessibility"),
    ]) eq(isComputerPreviewUpdate(v), true);
    for (const v of [
      { state: "unavailable", frame: f }, lf({ mimeType: "image/svg+xml" }), lf({ data: "data:image/png;base64,AAA=" }),
      lf({ data: "A".repeat(COMPUTER_PREVIEW_MAX_DATA + 4) }), lf({ capturedAt: Infinity }), lf({ capturedAt: 1.5 }),
      { state: "connecting", message: "x".repeat(2001) }, { state: "live", input: "click" },
      perm("screen", "live"), perm("microphone"), perm("arbitrary"),
    ]) eq(isComputerPreviewUpdate(v), false);
  });
});

describe("Env browser & desktop preview", () => {
  it("browser frames with ack pacing, reconnect, bad envelopes & macOS BTM", async () => {
    const inputs: Rec[] = [];
    let conns = 0;
    const ws = await mkRawWss((sock, req) => {
      eq(req.url, "/?pacing=ack&maxFps=5");
      sock.on("message", (raw) => inputs.push(JSON.parse(raw.toString())));
      sock.send(FRAME(++conns));
    });
    const r = streamRunner(ws.port);
    const s = mkSvc(r);
    const p = s.sub("browser");
    expect(r).not.toHaveBeenCalled();
    await s.open();
    await wEq(() => p.last()?.frame?.mimeType, "image/jpeg");
    const st = r.mock.calls.find(([c]) => c.args.includes("stream"))![0];
    eq(st.args, expect.arrayContaining(["--json", "--session", "one", "stream", "status"]));
    mo(st.env, { AGENT_BROWSER_STREAM_QUALITY: "40", AGENT_BROWSER_STREAM_MAX_WIDTH: "960" });
    await wEq(() => inputs, [{ type: "ack", seq: 1 }]);
    for (const c of ws.wss.clients) c.close();
    await wEq(() => conns, 2, 2500);
    await s.b("close");
    eq(p.last(), { state: "closed" });
    const n = r.mock.calls.length;
    await sleep(600);
    eq([r.mock.calls.length, inputs.every((i) => i.type === "ack")], [n, true]);
    const sBad = mkSvc(vi.fn<AgentCliRunner>(async (c) =>
      c.args.includes("stream") ? { enabled: true, port: 9223 } : { success: true, data: { refs: { e1: {} } } },
    ));
    await sBad.open();
    const pBad = sBad.sub("browser");
    await wEq(() => pBad.last()?.state, "unavailable");
    mo([await sBad.b("snapshot"), await sBad.b("click", { ref: "e1" })], [{ ok: true }, { ok: true }]);
    const ws2 = await mkRawWss((sock) => sock.send(FRAME(1)));
    const sBtm = mkSvc(streamRunner(ws2.port), { checkMacosChromeBackgroundTasks: async () => "disallowed" });
    const pBtm = sBtm.sub("browser");
    await sBtm.open();
    await wEq(() => pBtm.last()?.state, "live");
    ws2.push({ type: "status", connected: false, screencasting: true });
    await wait(() => mo(pBtm.last(), { state: "unavailable", message: expect.stringContaining("允许在后台") }));
    ws2.push({ type: "status", connected: true, screencasting: true });
    await wEq(() => pBtm.last(), { state: "connecting" });
  });

  it("exact desktop window capture outside tool results & error states", async () => {
    let winId = "w-123";
    const tree = { ref_id: "@s123:e1" };
    const wShot = (args: string[]) => {
      fs.writeFileSync(args.at(-1)!, TINY_PNG);
      return dOk({ path: args.at(-1) });
    };
    const mkD = (fn: AgentCliRunner, sid = "one") => {
      const r = vi.fn<AgentCliRunner>(fn);
      const s = mkSvc(r);
      return { r, s, p: s.sub("desktop", sid) };
    };
    const { r, s, p } = mkD(async (c) =>
      c.args.includes("snapshot") ? dOk({ window: { id: winId }, tree }) : c.args.includes("screenshot") ? wShot(c.args) : dOk(),
    );
    expect(r).not.toHaveBeenCalled();
    const snapRes = await s.snap("TextEdit");
    await wEq(() => p.last()?.state, "live");
    eq(p.last()?.frame?.data, TINY_PNG_B64);
    const res = await s.d("set-value", { app: "TextEdit", ref: "@s123:e1", text: "priv" });
    await wEq(() => shots(r).length, 2);
    eq([res.ok, (res.data as Rec).actionAccepted, js([snapRes, res]).includes(TINY_PNG_B64)], [true, true, false]);
    for (const [cap] of shots(r)) {
      eq(cap.args, expect.arrayContaining(["--app", "TextEdit", "--window-id", "w-123"]));
      expect(cap.args).not.toContain("--headed");
    }
    winId = "w-456";
    await s.snap("OtherApp");
    eq(p.last()?.state, "connecting");
    await wEq(() => p.last()?.state, "live");
    eq(r.mock.calls.at(-1)![0].args, expect.arrayContaining(["OtherApp", "w-456"]));
    p.stop();
    const n = r.mock.calls.length;
    await s.snap("OtherApp");
    eq(r.mock.calls.length, n + 1);
    let hasWin = false;
    const d1 = mkD(async (c) =>
      c.args.includes("screenshot") ? dErr("PERM_DENIED") : dOk({ ...(hasWin ? { window: { id: "w-123" } } : {}), tree }),
    );
    await d1.s.snap("TextEdit");
    eq([d1.p.last(), shots(d1.r).length], [expect.objectContaining({ state: "unavailable", message: "当前应用没有可预览的目标窗口" }), 0]);
    hasWin = true;
    mo(await d1.s.snap("TextEdit"), { ok: true });
    await wait(() => expect(d1.p.last()?.message).toContain("录屏权限"));
    mo(await d1.s.d("click", { app: "TextEdit", ref: "@s123:e1" }), { ok: true });
    await d1.s.svc.suspend();
    eq(d1.p.last(), { state: "closed" });
    const d2 = mkD(async (c) => (
      c.args.includes("snapshot") ? (c.args.includes("OtherApp") ? dErr("AMBIGUOUS_TARGET") : dOk({ window: { id: "w-a" }, tree })) : wShot(c.args)
    ));
    await d2.s.snap("TextEdit");
    await wEq(() => d2.p.last()?.state, "live");
    mo(await d2.s.snap("OtherApp"), { ok: false });
    eq([d2.p.last(), d2.s.sub("desktop").out[0]?.frame, shots(d2.r).length], [{ state: "unavailable", message: "无法确认当前目标窗口" }, undefined, 1]);
    const d3 = mkD(async () => dErr("PERM_DENIED", "Accessibility denied"), "perm");
    mo(await d3.s.snap("Finder", "perm"), { ok: false, error: { code: "PERM_DENIED" } });
    eq(d3.p.last(), { state: "unavailable", message: "需要辅助功能权限才能读取应用窗口", permissionRequired: "accessibility" });
  });
});

describe("computer preview authenticated routing", () => {
  it("remote Env subs, congested flush, cross-Env & stale sockets", async () => {
    const caps = ["agent-browser", "agent-desktop"];
    const h1 = await createEnvWsHost({ dev: "d-tok" }, { capabilities: caps });
    const emits: Array<(u: Up) => void> = [];
    const stopNat = vi.fn();
    const rootDir = useTempDir("kp-rem-");
    const native = {
      rootDir, capabilities: () => caps, request: async () => ({}) as ComputerUseResult, suspend: async () => {},
      subscribePreview: vi.fn((_t, fn) => {
        emits.push(fn);
        return stopNat;
      }),
    } as unknown as ComputerUseService;
    const agent = await startEnvAgent({ rootDir, envId: "dev", authToken: "d-tok", hubUrl: h1.url, computerUseService: native, reconnect: false });
    const [bOut, dOut] = [[] as Up[], [] as Up[]];
    const sub1 = (tool: "browser" | "desktop", sessionId: string, out: Up[]) =>
      h1.manager.subscribeComputerPreview("dev", { tool, sessionId }, (u) => out.push(u));
    const stopB = sub1("browser", "one", bOut);
    await wEq(() => emits.length, 1);
    emits[0]!(live("/9j/2Q=="));
    await wEq(() => bOut.at(-1)?.state, "live");
    stopB();
    await wEq(() => nCalls(stopNat), 1);
    const stopD = sub1("desktop", "one", dOut);
    await wEq(() => emits.length, 2);
    let congested = true;
    const spy = vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockImplementation(() => (congested ? 8 * 1024 * 1024 : 0));
    for (const capturedAt of [1, 2]) emits[1]!({ state: "live", frame: { mimeType: "image/png", data: TINY_PNG_B64, capturedAt } });
    await sleep(150);
    eq(dOut.length, 0);
    congested = false;
    await wEq(() => dOut.length, 1);
    eq(dOut[0]?.frame?.capturedAt, 2);
    spy.mockRestore();
    stopD();
    await wEq(() => nCalls(stopNat), 2);
    sub1("browser", "two", bOut);
    await wEq(() => nCalls(native.subscribePreview), 3);
    await agent.stop();
    await wEq(() => bOut.at(-1)?.state, "closed");
    expect(stopNat).toHaveBeenCalledTimes(3);
    const f = live("/9j/2Q==");
    const m = await createEnvWsHost({ dev: "d-tok", other: "o-tok" }, { capabilities: caps });
    const sendP = (c: WsTestClient<never>, subscriptionId: string) => c.send({ type: "env.computer_preview", subscriptionId, update: f });
    const subDev = async (c: WsTestClient<{ type: string; subscriptionId?: string }>, log: Up[]) => {
      const after = c.mark();
      const unsub = m.manager.subscribeComputerPreview("dev", { tool: "browser", sessionId: "one" }, (u) => log.push(u));
      const { subscriptionId } = await c.waitForJson<{ subscriptionId: string }>((x) => x.type === "hub.computer_preview_subscribe", { after });
      return { unsub, id: subscriptionId };
    };
    const [oldDev, other] = [await m.connect("dev", "d-tok"), await m.connect("other", "o-tok")];
    const log: Up[] = [];
    const oldSub = await subDev(oldDev, log);
    const dev = await m.connect("dev", "d-tok");
    eq(log.at(-1)?.state, "closed");
    const cur = await subDev(dev, log);
    oldSub.unsub();
    for (const [cli, id] of [[dev, oldSub.id], [other, cur.id], [dev, "0".repeat(32)]] as const) sendP(cli, id);
    await sleep(25);
    eq(log.length, 1);
    sendP(dev, cur.id);
    await wEq(() => log.at(-1)?.state, "live");
    m.manager.setDeviceConnectionLease("dev", "l2");
    eq(log.at(-1)?.state, "closed");
    sendP(dev, cur.id);
    await sleep(25);
    eq(log.length, 3);
    cur.unsub();
  });
});

describe("computer preview transport & WebSocket upgrade", () => {
  it("discovery, visibility, disappear, reconnect, close, backpressure, revocation & commands", async () => {
    const f = await mkTr();
    expect(f.source.listComputerPreviews).toHaveBeenCalledWith("tp1");
    expect(f.source.subscribeComputerPreview).toHaveBeenCalledWith("p1", "tp1", expect.any(Function));
    f.send(live());
    eq([f.sock.sent[0], f.sock.sent.at(-1)], [pSess(), pUp(live())]);
    f.sock.close();
    await tick(2000);
    eq([nCalls(f.dispose), nCalls(f.source.listComputerPreviews)], [1, 1]);
    const pendSub = async (list?: ComputerPreviewSource["listComputerPreviews"], skip = false) => {
      const p = createDeferred<() => void>();
      const disp = vi.fn();
      let cb!: (v: Up) => void;
      const sub = vi.fn((_i, _t, fn: (v: Up) => void) => {
        cb = fn;
        return p.promise;
      });
      const tr = await mkTr({ ...(list ? { listComputerPreviews: list } : {}), subscribeComputerPreview: sub }, { skip });
      return {
        sub, tr, disp, cb: (v: Up) => cb(v),
        resolve: async (ms = 0, extra?: () => void) => {
          p.resolve(disp);
          extra?.();
          await tick(ms);
        },
      };
    };
    const g = await pendSub();
    g.tr.sock.input({ type: "preview.visibility", visible: false });
    await g.resolve(500, () => g.cb(live()));
    eq([nCalls(g.disp), g.tr.sock.sent.length, nCalls(g.tr.source.listComputerPreviews)], [1, 1, 2]);
    g.tr.sock.input({ type: "preview.visibility", visible: true });
    await tick();
    expect(g.sub).toHaveBeenCalledTimes(2);
    const h = await pendSub(vi.fn().mockResolvedValueOnce([sess()]).mockResolvedValue([]), true);
    await tick(500);
    await h.resolve();
    eq([nCalls(h.disp), h.tr.sock.sent.at(-1)], [1, pSess([])]);
    const n = await pendSub();
    n.tr.sock.close();
    await n.resolve();
    expect(n.disp).toHaveBeenCalledOnce();
    const p3 = createDeferred<() => void>();
    const [staleD, freshD] = [vi.fn(), vi.fn()];
    let staleUp!: (v: Up) => void;
    const sub3 = vi.fn((_i, _t, cb: (v: Up) => void) => {
      if (nCalls(sub3) !== 1) return Promise.resolve(freshD);
      staleUp = cb;
      cb({ state: "closed" });
      return p3.promise;
    });
    const k = await mkTr({ subscribeComputerPreview: sub3 });
    mo(k.sock.sent.at(-1), { update: { state: "closed" } });
    await tick(500);
    p3.resolve(staleD);
    staleUp(live());
    await tick();
    k.sock.close();
    eq([nCalls(sub3), nCalls(staleD), nCalls(freshD), k.sock.sent.filter((m) => (m.update as Up)?.frame).length], [2, 1, 1, 0]);
    const listing = createDeferred<SessView[]>();
    const m = await mkTr({ listComputerPreviews: vi.fn(() => listing.promise) }, { skip: true });
    m.sock.close();
    listing.resolve([sess()]);
    await tick();
    expect(m.source.subscribeComputerPreview).not.toHaveBeenCalled();
    const runBuf = async (us: Up[], input: Partial<ComputerPreviewSource> = {}, midMs = 0) => {
      const tr = await mkTr(input, { buf: true });
      tr.send(...us);
      if (midMs) await tick(midMs);
      const beforeFlush = tr.sock.sent.length;
      await tr.flush();
      return { tr, beforeFlush };
    };
    const b1 = await runBuf([live(), { state: "closed" }, live("BAUG")]);
    eq([nCalls(b1.tr.dispose), b1.tr.sock.sent], [1, [pSess(), pUp({ state: "closed" })]]);
    const b2 = await runBuf([live("AQID"), live("BAUG")]);
    eq([b2.beforeFlush, b2.tr.sock.sent.length, b2.tr.sock.sent[1]], [1, 2, expect.objectContaining({ update: live("BAUG") })]);
    const b3 = await runBuf(
      [live()],
      { listComputerPreviews: vi.fn().mockResolvedValueOnce([sess()]).mockRejectedValue(new Error("priv-src")) },
      500,
    );
    eq(
      [nCalls(b3.tr.dispose), b3.tr.sock.sent.filter((x) => x.type === "preview.update").length, js(b3.tr.sock.sent).includes("priv-src")],
      [1, 0, false],
    );
    expect(b3.tr.sock.sent).toContainEqual({ type: "preview.error", message: "暂时无法获取操作画面。" });
    let active = true;
    const b4 = await mkTr({}, { isPrincipalActive: () => active });
    active = false;
    b4.send(live());
    expect(b4.sock.close).toHaveBeenCalledWith(4001, "Preview authorization revoked");
    eq([nCalls(b4.dispose), b4.sock.sent.length], [1, 1]);
    const retrySub = vi.fn().mockRejectedValueOnce(new Error("priv-nat")).mockResolvedValue(vi.fn());
    const b5 = await mkTr({ subscribeComputerPreview: retrySub });
    mo(b5.sock.sent.at(-1), { update: { state: "unavailable" } });
    await tick(1500);
    expect(retrySub).toHaveBeenCalledOnce();
    await tick(500);
    eq([nCalls(retrySub), js(b5.sock.sent).includes("priv-nat")], [2, false]);
    for (const cmd of [
      { type: "input_mouse", x: 10, y: 10 }, { type: "preview.visibility", visible: true, sessionId: "x" },
      { type: "ticket.stop", ticketId: "x" }, { type: "preview.visibility", visible: "false" },
    ]) {
      const bc = await mkTr();
      bc.sock.input(cmd);
      expect(bc.sock.close).toHaveBeenCalledWith(1008, "Invalid preview command");
      expect(bc.dispose).toHaveBeenCalledOnce();
    }
  });

  it("resumes real WS preview on reconnect, upgrade auth & connection cap", async () => {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
    stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
    const fx = await createHubFixture({
      prefix: "kp-srv-", enableLocalEnv: false, http: true,
      config: { envTokens: { node: "env-tok" }, workerEnvIds: ["node"] },
    });
    const [cbs, disps] = [[] as Array<(v: Up) => void>, [] as Array<ReturnType<typeof vi.fn>>];
    let sessions = [sess()];
    const list = vi.fn(async () => sessions);
    const sub = vi.fn(async (_i, _t, cb: (v: Up) => void) => {
      cbs.push(cb);
      disps.push(vi.fn());
      return disps.at(-1)!;
    });
    Object.assign(fx.hub, { listComputerPreviews: list, subscribeComputerPreview: sub });
    const url = `${fx.server!.clientWsUrl.replace(/\/ws\/client$/, "/ws/computer-preview")}?topicId=tp1`;
    const cli = await connectWsClient(url, { token: ADMIN });
    await wEq(() => nCalls(sub), 1);
    cbs[0]!({ state: "closed" });
    cbs[0]!(live("AQID"));
    await wEq(() => nCalls(sub), 2, 2000);
    cbs[1]!(live("BAUG"));
    await wait(() => expect(cli.messages).toContainEqual(pUp(live("BAUG"))));
    expect(cli.messages).not.toContainEqual(pUp(live("AQID")));
    eq([nCalls(disps[0]), cli.messages.filter((m) => m.type === "preview.sessions").length], [1, 1]);
    await cli.close();
    sessions = [];
    list.mockClear();
    const auth = { Authorization: `Bearer ${ADMIN}` };
    const origin = fx.server!.url;
    for (const [hdrs, status] of [
      [{}, 401], [{ Authorization: "Bearer env-tok" }, 401], [{ ...auth, Origin: "https://x.test" }, 401],
      [{ ...auth, Origin: origin.replace(/^http:/, "https:") }, 401], [{ ...auth, Origin: origin }, 101],
    ] as Array<[Record<string, string>, number]>) eq(await wsUpgradeStatus(url, hdrs), status);
    await wait(() => expect(list).toHaveBeenCalledWith("tp1"));
    const socks = await Promise.all(Array.from({ length: 4 }, () => connectWsClient(url, { token: ADMIN })));
    eq(await wsUpgradeStatus(url, auth), 429);
    await Promise.all([...socks.map((c) => waitWsClosed(c.ws)), fx.close()]);
  });
});

const PREF = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
const EXT = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_";
const [CH, SP, UNSUP] = ["kulo:system-permissions-", "system_permissions_", "unsupported"] as const;
const [P, PG, A, S, M, RM] = ["permissions", "permission-guide", "accessibility", "screen", "microphone", "remote-mac"] as const;
const spRaw = { accessibility: { state: "denied" }, screen_recording: { state: "granted" } };
const pair = (a: string, s: string) => [{ kind: A, state: a }, { kind: S, state: s }];
const spSnap = { platform: "darwin", permissions: pair("denied", "granted") };
const mic = (state: string, platform = "darwin") => ({ platform, permissions: [{ kind: M, state }] });
const deskReq = (action: typeof P | typeof PG, extra = {}) => ({ tool: "desktop", action, ...extra }) as never;
const failWith = (msg: string) => async () => { throw new Error(msg); };

function spEnvFx(
  runner: AgentCliRunner,
  opts: {
    platform?: NodeJS.Platform;
    desktopEnabled?: boolean;
    openSystemSettings?: (u: string, s?: AbortSignal) => Promise<void>;
  } = {},
) {
  const [run, open] = [vi.fn(runner), vi.fn(opts.openSystemSettings ?? (async () => {}))];
  const svc = new ComputerUseService({
    rootDir: useTempDir(), platform: "darwin", desktopEnabled: true, runner: run, ...opts, openSystemSettings: open,
  });
  registerCleanup(() => svc.close());
  return { svc, run, open };
}

function spDeskFx(initial: Exclude<DesktopPermissionState, "unsupported"> = "not-determined", platform: NodeJS.Platform = "darwin") {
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
      [deskReq(PG, { kind: A }), true], [deskReq(PG, { kind: S }), true],
      [deskReq(PG, { kind: M }), false], [deskReq(P, { kind: A }), false],
      [{ tool: "desktop", action: "permissions --request" }, false],
    ];
    for (const [r, valid] of cases) eq(isComputerUseRequest(r), valid);
    eq([isPerms(spSnap), isPerms({ ...spSnap, guide: "started" })], [true, true]);
    for (const bad of [
      { ...spSnap, guide: "granted" },
      { ...spSnap, permissions: [spSnap.permissions[0], spSnap.permissions[0]] },
      { ...spSnap, permissions: [{ kind: M, state: "granted" }, spSnap.permissions[1]] },
      { ...spSnap, permissions: [{ kind: A, state: true }, spSnap.permissions[1]] },
      { ...spSnap, native: spRaw },
    ]) eq(isPerms(bad), false);
    for (const [k, rel, url] of [
      [A, "26.0.0", `${EXT}Accessibility`], [S, "22.0.0", `${EXT}ScreenCapture`],
      [A, "21.6.0", `${PREF}Accessibility`], [S, "21.6.0", `${PREF}ScreenCapture`],
    ] as const) eq(permUrl(k, rel), url);
  });

  it("queries silently, guides via System Settings & handles errors", async () => {
    const call = async (data: unknown, req: ReturnType<typeof deskReq>, opts?: Parameters<typeof spEnvFx>[1]) => {
      const f = spEnvFx(async () => ({ ok: true, data }), opts);
      return { f, res: await f.svc.request(req), args: () => f.run.mock.calls.map(([c]) => c.args) };
    };
    const q = await call({ ...spRaw, automation: { state: "unknown", private: "x" }, launcher: "/priv" }, deskReq(P));
    mo(q.res, { ok: true, data: spSnap });
    eq([q.args(), js(q.res).includes("private")], [[[P]], false]);

    const g = await call(spRaw, deskReq(PG, { kind: A }));
    mo(g.res, { ok: true, data: { ...spSnap, guide: "started" } });
    expect(g.f.open).toHaveBeenCalledWith(permUrl(A), expect.any(AbortSignal));
    eq([g.args(), g.args().flat().some((a) => a === "--guide" || a === "--request")], [[[P], [P]], false]);

    const gr = await call(spRaw, deskReq(PG, { kind: S }));
    mo(gr.res, { ok: true, data: { ...spSnap, guide: "not_needed" } });
    expect(gr.f.open).not.toHaveBeenCalled();

    const leg = await call({ accessibility: { state: "granted" }, screen_recording: { state: "denied" } }, deskReq(PG));
    mo(leg.res, { ok: true, data: { platform: "darwin", permissions: pair("granted", "denied"), guide: "started" } });
    expect(leg.f.open).toHaveBeenCalledWith(permUrl(S), expect.any(AbortSignal));

    const edges: Array<[unknown, ReturnType<typeof deskReq>, Parameters<typeof spEnvFx>[1], Rec, string[][]]> = [
      [{ ...spRaw, accessibility: { state: "future" } }, deskReq(P), undefined, { ok: true, data: { permissions: pair("unknown", "granted") } }, [[P]]],
      [{ accessibility: { state: "granted" } }, deskReq(P), undefined, { ok: false, error: { code: "CLI_INVALID_OUTPUT" } }, [[P]]],
      [spRaw, deskReq(PG, { kind: A }), { openSystemSettings: failWith("fail") }, { ok: false, error: { code: "OPERATION_FAILED" } }, [[P]]],
      [spRaw, deskReq(PG), { desktopEnabled: false }, { ok: false, error: { code: "CAPABILITY_DISABLED" } }, []],
    ];
    for (const [data, req, opts, exp, expArgs] of edges) {
      const r = await call(data, req, opts);
      mo(r.res, exp);
      eq(r.args(), expArgs);
    }
    for (const platform of ["linux", "win32"] as const) {
      const f = spEnvFx(failWith("no"), { platform });
      mo(await f.svc.request(deskReq(P)), { ok: true, data: { platform, permissions: pair(UNSUP, UNSUP) } });
      expect(f.run).not.toHaveBeenCalled();
    }
  });
});

describe("system permission HTTP boundary", () => {
  it("enforces status, guide, auth, origin & receipt guards", async () => {
    const [admin, envTok] = ["sp-admin", "sp-env"];
    stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "" });
    const fx = await createHubFixture({ authToken: admin, enableLocalEnv: false, config: { envTokens: { [RM]: envTok } }, http: true });
    const base = mkEnv({ id: RM, name: "Mac", kind: "reverse-ws", platform: "darwin", arch: "arm64", capabilities: ["agent-desktop"] });
    let desc: EnvDesc | undefined = base;
    vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === RM ? desc : undefined));
    const exec = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(
      async (_id, r): Promise<ComputerUseResult> => ({
        tool: r.tool, action: r.action, platform: "darwin", ok: true,
        data: { ...spSnap, ...(r.action === PG ? { guide: "started" } : {}) },
      }),
    );
    const req = (s = "", o: { method?: string; body?: unknown; token?: string; origin?: string; site?: string } = {}) =>
      fx.api!.request(o.method ?? "GET", `/api/envs/${RM}/system-permissions${s}`, {
        token: o.token ?? admin, body: o.body,
        headers: { origin: o.origin ?? fx.server!.url, ...(o.site ? { "sec-fetch-site": o.site } : {}) },
      });
    const guide = (body: unknown, o = {}) => req("/guide", { ...o, method: "POST", body });

    const rOk = await req();
    eq([rOk.status, rOk.data, rOk.headers.get("cache-control")], [200, spSnap, "no-store"]);
    expect(exec).toHaveBeenCalledWith(RM, deskReq(P), expect.any(AbortSignal));
    exec.mockClear();
    mo(await guide({ kind: S }), { status: 200, data: { ...spSnap, guide: "started" } });
    for (const body of [{}, { kind: M }, { kind: S, request: true }, { kind: "screen;cmd" }]) eq((await guide(body)).status, 400);
    expect(exec).toHaveBeenCalledOnce();
    exec.mockClear();

    for (const [o, code] of [
      [{ token: envTok }, 401], [{ token: "bad" }, 401],
      [{ origin: "https://evil.example" }, 403], [{ site: "cross-site" }, 403],
    ] as const) eq([(await req("", o)).status, (await guide({ kind: A }, o)).status], [code, code]);

    const states: Array<[EnvDesc | undefined, number, Rec?]> = [
      [{ ...base, online: false }, 503, { code: `${SP}device_offline` }],
      [{ ...base, capabilities: [] }, 409, { code: `${SP}desktop_disabled` }],
      [undefined, 404],
      [{ ...base, platform: "linux", capabilities: [] }, 200, { platform: "linux", permissions: pair(UNSUP, UNSUP) }],
    ];
    for (const [next, status, data] of states) {
      desc = next;
      const res = await req();
      eq(res.status, status);
      if (data) mo(res.data, data);
    }
    eq([(await guide({ kind: S })).status, exec.mock.calls.length], [409, 0]);

    desc = base;
    const baseRes = { tool: "desktop" as const, action: P, platform: "darwin" as const };
    for (const [patch, code] of [
      [{ ok: false, error: { code: "INVALID_INPUT", message: "secret-diag" } }, `${SP}update_required`],
      [{ ok: true, data: { ...spSnap, private: "secret-diag" } }, `${SP}invalid_response`],
    ] as const) {
      exec.mockResolvedValueOnce({ ...baseRes, ...patch } as ComputerUseResult);
      mo(await req(), { status: 502, data: { code } });
    }
    exec.mockRejectedValueOnce(new Error("secret-diag"));
    const lost = await req();
    eq([lost.status, lost.text.includes("secret-diag")], [503, false]);
  });
});

describe("desktop permissions, IPC & native CLI", () => {
  it("handles mic status, coalescing, URLs & platforms", async () => {
    const d = spDeskFx("denied");
    eq([d.perms.status(), d.counts()], [mic("denied"), [1, 0, 0]]);
    const f = spDeskFx();
    eq(await f.reqMic(), mic("granted"));
    eq(f.counts().slice(1), [1, 0]);
    f.set("denied");
    mo(await f.reqMic(), mic("denied"));
    expect(f.open).toHaveBeenCalledWith(`${PREF}Microphone`);

    const dis = spDeskFx();
    dis.ask.mockImplementation(async () => ((dis.set("denied")), false));
    mo(await dis.reqMic(), mic("denied"));
    expect(dis.open).not.toHaveBeenCalled();

    for (const s of ["granted", "restricted", "unknown"] as const) {
      const m = spDeskFx(s);
      mo(await m.reqMic(), mic(s));
      eq(m.counts().slice(1), [0, 0]);
    }
    for (const p of ["linux", "win32"] as const) {
      const m = spDeskFx("granted", p);
      eq(m.perms.status(), mic(UNSUP, p));
      mo(await m.reqMic(), mic(UNSUP, p));
      await rThr(m.perms.openSettings(M), "不支持");
      eq(m.counts(), [0, 0, 0]);
    }

    const c = spDeskFx();
    const pend = createDeferred<boolean>();
    c.ask.mockImplementationOnce(() => pend.promise);
    const first = c.reqMic();
    expect(c.reqMic()).toBe(first);
    pend.reject(new Error("Native unavailable"));
    await rThr(first, "Native unavailable");
    mo(await c.reqMic(), mic("granted"));
    expect(c.ask).toHaveBeenCalledTimes(2);

    const u = spDeskFx();
    const valid = [
      [A, `${PREF}Accessibility`], [S, `${PREF}ScreenCapture`],
      ["full-disk-access", `${PREF}AllFiles`], ["automation", `${PREF}Automation`],
      ["local-network", `${PREF}LocalNetwork`],
      ["notifications", "x-apple.systempreferences:com.apple.Notifications-Settings.extension"],
    ] as const;
    for (const [k] of valid) await u.perms.openSettings(k);
    eq(u.open.mock.calls.map(([x]) => x), valid.map(([, x]) => x));
    for (const bad of ["camera", "microphone?foo", "__proto__", "https://ex.com", undefined, {}, [M]]) {
      await rThr(u.perms.openSettings(bad), "类型无效");
    }
    u.open.mockRejectedValueOnce(new Error("Settings failed"));
    await rThr(u.perms.openSettings(M), "Settings failed");
  });

  it("enforces trusted frame, owner lifecycle & IPC args", async () => {
    const f = spDeskFx();
    const origin = "http://127.0.0.1:7799";
    const mf = { origin };
    const [wcDead, winDead] = [vi.fn(() => false), vi.fn(() => false)];
    const owner = { isDestroyed: winDead, webContents: { mainFrame: mf, isDestroyed: wcDead } };
    const ev = { sender: owner.webContents, senderFrame: mf } as unknown as IpcEvt;
    const map = new Map<string, (e: IpcEvt, ...a: unknown[]) => unknown>();
    let [curOwner, curOrigin]: [typeof owner | undefined, string | undefined] = [owner, origin];
    cfgIpc({
      ipc: { handle: (ch: string, fn: (e: IpcEvt, ...a: unknown[]) => unknown) => map.set(ch, fn) } as Pick<IpcMain, "handle">,
      permissions: f.perms, owner: () => curOwner, rendererOrigin: () => curOrigin,
    });
    const inv = (ch: string, s = ev, ...a: unknown[]) => Promise.resolve().then(() => map.get(ch)!(s, ...a));
    const [stCh, reqMic, open] = [`${CH}status`, `${CH}request-microphone`, `${CH}open-settings`];

    for (const bad of [{ sender: {}, senderFrame: mf }, { sender: owner.webContents, senderFrame: { origin } }, { sender: owner.webContents, senderFrame: null }]) {
      for (const ch of [stCh, reqMic, open]) await rThr(inv(ch, bad as unknown as IpcEvt, M), "无法从此页面");
    }
    const guards: Array<[string, () => unknown, () => unknown, unknown[]]> = [
      [stCh, () => (mf.origin = "https://ex.com"), () => (mf.origin = origin), []],
      [stCh, () => wcDead.mockReturnValue(true), () => wcDead.mockReturnValue(false), []],
      [reqMic, () => winDead.mockReturnValue(true), () => winDead.mockReturnValue(false), []],
      [stCh, () => (curOrigin = undefined), () => (curOrigin = origin), []],
      [open, () => (curOwner = undefined), () => (curOwner = owner), [S]],
    ];
    for (const [ch, brk, fix, args] of guards) {
      brk();
      await rThr(inv(ch, ev, ...args), "无法从此页面");
      fix();
    }
    for (const [ch, args, err] of [
      [stCh, [{}], "参数无效"], [reqMic, ["camera"], "参数无效"], [open, [], "参数无效"],
      [open, [S, "extra"], "参数无效"], [open, ["file:///private"], "类型无效"],
    ] as Array<[string, unknown[], string]>) await rThr(inv(ch, ev, ...args), err);
    eq(f.counts(), [0, 0, 0]);
    mo(await inv(stCh), mic("not-determined"));
    expect(f.ask).not.toHaveBeenCalled();
    mo(await inv(reqMic), mic("granted"));
    for (const k of [S, "full-disk-access", "automation"]) await inv(open, ev, k);
    eq(f.open.mock.calls.map(([u]) => u), [`${PREF}ScreenCapture`, `${PREF}AllFiles`, `${PREF}Automation`]);
  });

  it("runs native agent CLI without a shell & guards errors", async () => {
    const KEY = "KULO_AGENT_BROWSER_PATH";
    const cli = (src: string) => {
      const dir = useTempDir();
      const script = path.join(dir, "tool.mjs");
      writeFile(script, src);
      return { cwd: dir, tool: "agent-browser" as const, args: [] as string[], env: { ...process.env, [KEY]: script } };
    };
    const echo = "let s=''\nfor await (const c of process.stdin) s += c\nconsole.log(JSON.stringify({success:true,args:process.argv.slice(2),input:s}))";
    const text = "$(touch /tmp/never-created); `echo secret`\n--json";
    eq(await runAgentCli({ ...cli(echo), args: ["fill", "@e1", "--", text], input: "piped" }), { success: true, args: ["fill", "@e1", "--", text], input: "piped" });
    eq(await runAgentCli(cli("console.log(JSON.stringify({success:false,error:'Refused'}))\nprocess.exitCode=1")), { success: false, error: "Refused" });
    const errs: Array<[string, Rec, Rec]> = [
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
