import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent as IpcEvt } from "electron";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  BROWSER_LIVE_CAPABILITY, BROWSER_V2_CAPABILITY, COMPUTER_PREVIEW_MAX_DATA, browserRequestWantsAutoSnapshot,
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
import { stepToAgentBrowserCmd } from "../packages/env/src/browser-driver.js";
import { BrowserOriginGuard } from "../packages/env/src/browser-security.js";
import { macPermissions as nativeMacPermissions } from "../packages/env/src/computer-permissions.js";
import { AgentCliError, runAgentCli, type AgentCliRunner } from "../packages/env/src/agent-cli.js";
import {
  parseMacosChromeBackgroundTasksStatus, resolveManagedBrowserExecutable,
} from "../packages/env/src/computer-browser-host.js";
import {
  ComputerUseService, computerUseConfiguration, macosDesktopPermissionSettingsUrl as permUrl,
  type ComputerUseServiceOptions,
} from "../packages/env/src/computer-use.js";
import { ComputerService } from "../packages/hub/src/computer/computer-service.js";
import { ComputerSurfaceRegistry } from "../packages/hub/src/computer/computer-surfaces.js";
import { attachComputerPreviewSocket, type ComputerPreviewSource } from "../packages/hub/src/computer-preview-socket.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createComputerUseTools } from "../packages/hub/src/tools-computer-use.js";
import { makeEnvDescriptor as mkEnv } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import {
  allToolResults, collectContextTools, createHubFixture, reportTurn, sendAndWait,
  setExecutionTrustMode, textTurn, toolResults, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import {
  connectWsClient, createEnvWsHost, listenServer, startEnvAgent, waitWsClosed, wsUpgradeStatus, type WsTestClient,
} from "./helpers/net-ws-harness.js";
import {
  TINY_PNG, TINY_PNG_B64, createDeferred, createGate, makeExecutable, readJson, registerCleanup, stubEnv, useTempDir, writeFile,
} from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type CmdCall = Parameters<AgentCliRunner>[0];
const [U, TE, RNA, SP, CH, UNSUP] = [
  "https://example.com", "TextEdit", "REF_NOT_AUTHORIZED", "system_permissions_", "kulo:system-permissions-", "unsupported",
] as const;
const [KB, KD] = ["kulo_browser", "kulo_desktop"];
const [NS, WS, SMC, MC] = [{ returnSnapshot: false }, { returnSnapshot: true }, { snapshotMode: "compact" }, { mode: "compact" }];
const OBS = { observationRequired: true };
const [P, PG, A, S, M, RM] = ["permissions", "permission-guide", "accessibility", "screen", "microphone", "remote-mac"] as const;
const PREF = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
const EXT = "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_";
const [e1, e2, e3] = ["@e1", "@e2", "@e3"];

const [js, j] = [JSON.stringify, path.join];
const [eq, is, mo, has, no] = [
  (a: unknown, b: unknown) => expect(a).toEqual(b),
  (a: unknown, b: unknown) => expect(a).toBe(b),
  (a: unknown, b: unknown) => expect(a).toMatchObject(b),
  (a: unknown, b: string) => expect(a).toContain(b),
  (a: unknown, b: string) => expect(a).not.toContain(b),
];
const thr = (fn: () => unknown, m?: string | RegExp) => expect(fn).toThrow(m);
const rThr = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const rMo = (p: Promise<unknown>, e: Rec) => expect(p).rejects.toMatchObject(e);
const called = (fn: unknown, n = 1) => expect(fn).toHaveBeenCalledTimes(n);
const cWith = (fn: unknown, ...a: unknown[]) => expect(fn).toHaveBeenCalledWith(...a);
const noProp = (o: unknown, ...ks: string[]) => ks.forEach((k) => expect(o).not.toHaveProperty(k));
const boom = (e: Error): never => {
  throw e;
};
const S_OK = (data: unknown = {}) => ({ success: true, data });
const snap = (snapshot: string, refs: Rec = { e1: { role: "textbox", name: "Name" } }, x: Rec = {}) =>
  S_OK({ snapshot, refs, ...x });
const B_SNAP = snap('- textbox "Name" [ref=e1]');
const D_SNAP = {
  ok: true,
  data: { app: TE, snapshot_id: "s123", complete: true, tree: { role: "window", children: [{ role: "textbox", ref_id: "@s123:e1" }] } },
};
const lc = (launched: boolean) => ({ launched, reused: !launched, relaunchedBrowser: false });
const br = (action: string, x: Rec = {}) => ({ tool: "browser", action, sessionId: "kulo-test", ...x });
const dr = (action: string, x: Rec = {}) => ({ tool: "desktop", action, sessionId: "kulo-test", ...x });
const st = (action: string, x: Rec = {}) => ({ action, ...x });
const [fl, tp, ck, wt, gu] = [
  (ref: string, text: string) => st("fill", { ref, text }),
  (ref: string, text: string) => st("type", { ref, text }),
  (ref: string) => st("click", { ref }),
  (x: Rec) => st("wait", x),
  st("get-url"),
];
const scD = (amount: number, x?: Rec) => ({ direction: "down", amount, ...x });
const bat = (steps: unknown[], x: Rec = {}) => br("batch", { steps, ...x });
const ok = (v: unknown, data?: unknown) => mo(v, data !== undefined ? { ok: true, data } : { ok: true });
const fail = (v: unknown, code: string, message?: string) =>
  mo(v, { ok: false, error: message ? { code, message } : { code } });
const noLeak = (v: unknown, xs: string[]) => {
  const raw = js(v);
  xs.forEach((x) => no(raw, x));
};
const runSeq = async <T>(xs: readonly T[], fn: (x: T) => Promise<unknown>) => {
  for (const x of xs) {
    await fn(x);
  }
};
const REAL_EXISTS_SYNC = fs.existsSync;
const noDotEnv = (env: Record<string, string>) => {
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : REAL_EXISTS_SYNC(f)));
  stubEnv(env);
};
const onCmd = (
  map: Record<string, (c: CmdCall) => unknown>,
  fallback: (c: CmdCall) => unknown = () => S_OK(),
): AgentCliRunner => async (c) => {
  if (c.tool === "agent-browser" && c.args.includes("batch") && c.input) {
    const cmds = JSON.parse(c.input) as string[][];
    if (cmds.length === 1) {
      const cmd = cmds[0]!;
      const key = cmd[0] === "get" && cmd[1] === "url" ? "url" : cmd[0] === "get" && cmd[1] === "text" ? "get-text" : cmd[0]!;
      if (map[key]) {
        const res = await map[key]!({ ...c, args: [...c.args, ...cmd] });
        if (Array.isArray(res)) return res;
        const r = res as Rec;
        if (r && typeof r.success === "boolean") {
          return [{ index: 0, success: r.success, ...(r.success ? { result: r.data } : { error: r.error }) }];
        }
        return [{ index: 0, success: true, result: res }];
      }
      if (map.batch) return map.batch(c);
    } else if (map.batch) {
      return map.batch(c);
    }
  }
  if (c.tool === "agent-browser" && c.args.slice(-2).join(" ") === "get url" && map.url) return map.url(c);
  const hit = Object.entries(map).find(([k]) => c.args.includes(k));
  return hit ? hit[1](c) : fallback(c);
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function svcFx(
  opts: Partial<Omit<ComputerUseServiceOptions, "rootDir">> & {
    btm?: "allowed" | "disallowed";
    prefix?: string;
    openSystemSettings?: (u: string, s?: AbortSignal) => Promise<void>;
  } = {},
) {
  const { btm = "allowed", prefix = "kcu-", ...rest } = opts;
  const rootDir = useTempDir(prefix, { realpath: false });
  const defRunner: AgentCliRunner = async (r) => {
    if (r.tool !== "agent-browser") {
      return r.args.includes("snapshot") ? structuredClone(D_SNAP) : { ok: true, data: { accessibility: { state: "granted" } } };
    }
    if (r.args.includes("doctor")) {
      return { success: true, checks: [{ id: "chrome.binary", status: "pass" }], summary: { pass: 1, warn: 0 } };
    }
    if (r.args.includes("batch") && r.input) {
      const cmds = JSON.parse(r.input) as string[][];
      return cmds.map((cmd, index) => ({
        index,
        success: true,
        result: cmd[0] === "snapshot" ? structuredClone(B_SNAP.data)
          : cmd[0] === "fill" || cmd[0] === "type" ? { value: "input should be omitted" }
          : cmd[0] === "get" && cmd[1] === "url" ? { url: U }
          : cmd[0] === "open" && cmd[1] ? { url: cmd[1] }
          : {},
      }));
    }
    if (r.args.slice(-2).join(" ") === "get url") return S_OK({ url: U });
    if (r.args.includes("open")) return S_OK({ url: r.args.at(-1) ?? U });
    return S_OK();
  };
  const runner = vi.fn<AgentCliRunner>(rest.runner ?? defRunner);
  const open = vi.fn(opts.openSystemSettings ?? (async () => {}));
  const svc = new ComputerUseService({
    rootDir, platform: "darwin", browserEnabled: true, desktopEnabled: true,
    macPermissions: { request: async () => "unknown", automationStatus: async () => ({ automation: "unknown", "automation-mail": "unknown", "automation-messages": "unknown" }) },
    resolveBrowserExecutable: () => ({}), checkMacosChromeBackgroundTasks: async () => btm,
    lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
    probeLiveBrowser: async () => ({ state: "remote_debugging_disabled", checkedAt: Date.now() }),
    ...rest, runner, openSystemSettings: open,
  });
  const unreg = registerCleanup(() => svc.close());
  const req = (tool: "browser" | "desktop", action: string, x: Rec = {}, sid = "one") =>
    svc.request({ tool, action, ...(action === "status" ? {} : { sessionId: sid }), ...x } as CuReq);
  const sub = (tool: "browser" | "desktop", sessionId = "one") => {
    const out: Up[] = [];
    const stop = svc.subscribePreview({ tool, sessionId }, (u) => out.push(u));
    registerCleanup(stop);
    return { out, stop, last: () => out.at(-1) };
  };
  return {
    svc, runner, open, rootDir, unreg, sub,
    b: (a: string, x?: Rec, s?: string) => req("browser", a, x, s),
    d: (a: string, x?: Rec, s?: string) => req("desktop", a, x, s),
    okB: async (a: string, x?: Rec, s?: string, want?: unknown) => ok(await req("browser", a, x, s), want),
    failB: async (a: string, code: string, x?: Rec, s?: string, msg?: string) => fail(await req("browser", a, x, s), code, msg),
    okD: async (a: string, x?: Rec, s?: string, want?: unknown) => ok(await req("desktop", a, x, s), want),
    failD: async (a: string, code: string, x?: Rec, s?: string, msg?: string) => fail(await req("desktop", a, x, s), code, msg),
    openUrl: (s = "one", x: Rec = {}) => req("browser", "open", { url: U, ...x }, s),
    snap: (app: string, s = "one") => req("desktop", "snapshot", { app }, s),
    last: () => runner.mock.calls.at(-1)![0],
    n: () => runner.mock.calls.length,
    closes: () => runner.mock.calls.filter(([c]) => c.args.includes("close")).length,
  };
}

function toolFx(readOnly = false) {
  const envDesc = mkEnv({ id: "win-env", name: "Win PC", platform: "win32", capabilities: ["agent-browser", "agent-browser-v2", "agent-browser-live", "agent-desktop"] });
  const assertActive = vi.fn(async () => {});
  const execute = vi.fn(async (_e: string, r: CuReq): Promise<ComputerUseResult> => ({
    tool: r.tool, action: r.action, ...("sessionId" in r ? { sessionId: r.sessionId } : {}),
    platform: "win32", ok: true, data: { snapshot: "button" },
  }));
  const registry = new ComputerSurfaceRegistry({
    getEnvDescriptor: (id) => (id === envDesc.id ? envDesc : undefined),
    closeEnvSession: async (envId, tool, sessionId) => { await execute(envId, { tool, action: "close", sessionId } as CuReq); },
  });
  registerCleanup(() => registry.closeAll(false));
  const service = new ComputerService({
    registry, isEnabled: () => true, listEnvs: () => [envDesc], getEnvDescriptor: (id) => (id === envDesc.id ? envDesc : undefined),
    localEnvId: envDesc.id, getHubTrustMode: () => "trusted", getTopicTargetDeviceId: async () => undefined,
    requestComputerUse: (e, r, sig) => execute(e, r, sig as never),
    markTicketDeviceStateTouched: async () => {}, redact: (s) => s,
  });
  const [B, D] = createComputerUseTools({
    execute: (tool, args, _api, ctx) => service.execute(tool, args, {
      scope: "worker", topicId: "root", ticketId: "ticket-a", conversationId: 8, runEpoch: 1,
      workerDefaultEnvId: "win-env", readOnly, actorId: "ticket:ticket-a", signal: ctx.abortSignal, assertActive,
    }),
  });
  return {
    registry, service, assertActive, execute, B: B!, D: D!,
    rb: (args: Rec, ctx = BG) => B!.execute(args as never, {} as never, ctx),
    rd: (args: Rec, ctx = BG) => D!.execute(args as never, {} as never, ctx),
    lastReq: (want: Rec) => expect(execute).toHaveBeenLastCalledWith("win-env", expect.objectContaining(want), undefined),
  };
}

async function openCuHub(
  respond: ScriptedFn,
  opts: { idleMs?: number; onReq?: (r: CuReq) => Promise<void>; desktopData?: Rec; computerUse?: string } = {},
) {
  noDotEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
    KULO_ENV_TOKENS: "", KULO_COMPUTER_USE: opts.computerUse ?? "browser",
  });
  const fx = await createHubFixture({
    prefix: "kch-", enableLocalEnv: true, modelId: "cu-m",
    config: { roles: {} },
    hubInit: opts.idleMs ? { orchestratorBrowserIdleMs: opts.idleMs } : undefined, respond,
  });
  const openSessions = new Set<string>();
  const native = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(async (_e, r) => {
    await opts.onReq?.(r);
    const base = { tool: r.tool, action: r.action, ...("sessionId" in r ? { sessionId: r.sessionId } : {}), platform: process.platform };
    if (r.action === "open") {
      openSessions.add(r.sessionId);
    } else if (r.action === "close" && !openSessions.delete(r.sessionId)) {
      return { ...base, ok: false, error: { code: "SESSION_NOT_FOUND", message: "closed" } } as ComputerUseResult;
    }
    return { ...base, ok: true, data: r.tool === "desktop" && opts.desktopData ? opts.desktopData : { source: "fake-env", title: "App" } } as ComputerUseResult;
  });
  return {
    hub: fx.hub, native, openSessions,
    completed: async (id: string) => {
      await vi.waitFor(async () => {
        const s = await fx.hub.harness.snapshot(KuloStateDoc, BG);
        const tk = s?.tickets[id];
        eq([tk?.status, Boolean(tk?.cleanupPending), s?.slots.holders.includes(id)], ["ready", false, false]);
      }, { timeout: 10_000, interval: 20 });
      return (await fx.hub.harness.snapshot(KuloStateDoc, BG))!.tickets[id]!;
    },
    convRes: async (cid: number, tool = KB) =>
      allToolResults(await (await fx.hub.harness.conversation(cid as ConversationId, BG))!.context(BG), tool),
    previews: (t: string) => fx.hub.listComputerPreviews(t),
    rootRes: async (tool: string) => allToolResults(await fx.hub.rootConversation.context(BG), tool),
    send: async (t: string) => (await sendAndWait(fx.hub, t)).status,
  };
}

async function workerHub(onReq?: (r: CuReq) => Promise<void>) {
  let ops: Array<{ action: string; url?: string; ref?: string }> = [];
  const workerTools: string[][] = [];
  const toolLogsByConv = new Map<number, Array<{ isError: boolean; content: Array<{ type: string; text: string }> }>>();
  const cancelled = new Set<string>();
  let orchAction: (() => ReturnType<typeof toolTurn>) | undefined;
  const h = await openCuHub((ctx) => {
    if (orchAction && !toolResults(ctx, KB).length) {
      const tools = [...collectContextTools(ctx)];
      if (!tools.includes(KB)) return toolTurn("tool_search", { query: "browser desktop", limit: 3 });
      return orchAction();
    }
    return textTurn("ack");
  }, { onReq, computerUse: "browser,desktop" });
  const coder = await saveFixtureMember(h.hub);
  installMockExternalWorker(h.hub, {
    kind: "opencode", confirmSelectedModel: true,
    onRun: async (x) => {
      workerTools.push([...(x.req.enabledMcpTools ?? [])]);
      const cid = (await h.hub.inspectTicketDetail(x.req.taskId)).ticket.workerConversationId!;
      const logs: Array<{ isError: boolean; content: Array<{ type: string; text: string }> }> = [];
      toolLogsByConv.set(cid, logs);
      for (const op of [...ops]) {
        if (cancelled.has(x.req.taskId)) return;
        try {
          const out = await x.callHubTool(h.hub, KB, op);
          logs.push({ isError: false, content: [{ type: "text", text: typeof out === "string" ? out : js(out) }] });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logs.push({ isError: true, content: [{ type: "text", text: msg }] });
        }
      }
      if (cancelled.has(x.req.taskId)) return;
      try {
        if ((await h.hub.inspectTicketDetail(x.req.taskId)).ticket.status !== "running") return;
        await x.callHubTool(h.hub, "kulo_task_report", { state: "ready", summary: "done" });
      } catch (err) {
        if (cancelled.has(x.req.taskId) || (err instanceof Error && err.message.includes("外部任务已结束"))) return;
        throw err;
      }
      x.finish("completed");
    },
    onCancel: (r) => { cancelled.add(r.taskId); },
  });
  return {
    ...h,
    disp: (commandId: string, extra: Rec = {}) =>
      h.hub.dispatchTicket({ commandId, title: "web", goal: "use", scope: "browser", memberId: coder.id, envId: "local", ...extra }),
    workerTools,
    setOps: (next: typeof ops) => { ops = next; },
    convRes: async (cid: number) => toolLogsByConv.get(cid) ?? [],
    openMainBrowser: async (topicId = "root") => {
      orchAction = () => toolTurn(KB, { action: "open", url: U });
      try { await sendAndWait(h.hub, "open browser", { topicId }); } finally { orchAction = undefined; }
    },
  };
}

describe("computer-use protocol boundary", () => {
  it("requests, v2 modes, batches, deadlines & receipts", () => {
    [
      br("open", { url: U }), dr("click", { app: TE, ref: "@sabc:e3" }), br("scroll", scD(600)),
      br("wait", { text: "Loaded", timeoutMs: 3000 }), br("wait", { ref: e2, timeoutMs: 3000 }),
      dr("scroll", scD(4, { app: "Finder", ref: "@sabc:e1" })), dr("wait", { app: "Finder", text: "button:OK", timeoutMs: 5000 }),
      br("snapshot", { mode: "interactive" }), br("snapshot", MC), br("open", { url: U, ...NS, ...SMC }),
      br("click", { ref: e1, ...WS, snapshotMode: "interactive" }), br("scroll", scD(400, NS)),
      br("back", { ...WS, ...SMC }), br("forward", NS), br("fill", { ref: e1, text: "a", ...WS, ...SMC }),
      br("type", { ref: e1, text: "b", ...NS }),
      bat([fl(e1, "a"), tp(e2, "b"), ck(e3), wt({ text: "W", timeoutMs: 8000 }), st("snapshot", MC)], { ...WS, snapshotMode: "interactive" }),
      bat([st("scroll", scD(500)), st("back"), st("forward"), gu, st("get-text")]),
      bat([wt({ text: "A", timeoutMs: 10_000 }), wt({ text: "B", timeoutMs: 5_000 })]),
      bat(["A", "B", "C"].map((text) => wt({ text }))),
      bat([fl(e1, "a".repeat(10_000)), tp(e2, "b".repeat(10_000))]),
    ].forEach((v) => is(isComputerUseRequest(v), true));
    [
      ...["file:///etc/passwd", "javascript:alert(1)", "https://account:password@example.com"].map((url) => br("open", { url })),
      { tool: "browser", action: "snapshot", sessionId: "../other" }, br("click", { ref: "#sel" }),
      dr("click", { app: TE, ref: e3 }), dr("snapshot", { app: TE, headed: true }),
      { tool: "browser", action: "status", envId: "unapproved" }, br("scroll", { direction: "diagonal", amount: 600 }),
      br("scroll", scD(99_999)), br("wait"), br("wait", { text: "L", timeoutMs: 60_000 }),
      dr("scroll", scD(50, { app: "Finder", ref: "@sabc:e1" })), br("snapshot", { mode: "full" }),
      br("snapshot", WS), br("snapshot", SMC), dr("snapshot", { app: "Finder", ...MC }), br("open", { url: U, ...MC }),
      br("click", { ref: e1, returnSnapshot: "true" }), br("click", { ref: e1, snapshotMode: "raw" }),
      br("get-url", WS), br("get-text", SMC), br("wait", { text: "ok", ...WS }), br("close", NS), bat([]),
      bat(Array.from({ length: 6 }, () => gu)), bat([st("batch", { steps: [gu] })]),
      bat([st("open", { url: U })]), bat([st("close")]), bat([st("status")]), dr("batch", { steps: [gu] }),
      bat([st("click", { ref: e1, ...MC })]), bat([st("get-url", MC)]), bat([st("snapshot", { mode: "full" })]),
      bat([st("get-url", { extra: true })]), bat([gu], { extra: 1 }),
      bat([wt({ text: "A", timeoutMs: 10_000 }), wt({ text: "B", timeoutMs: 5_001 })]),
      bat(["A", "B", "C", "D"].map((text) => wt({ text }))),
      bat([fl(e1, "a".repeat(10_000)), tp(e2, "b".repeat(10_001))]),
      bat([fl(e1, "中".repeat(7_000))]), bat([fl(e1, "bad\0null")]),
    ].forEach((v) => is(isComputerUseRequest(v), false));
    eq(
      [BROWSER_V2_CAPABILITY, BROWSER_LIVE_CAPABILITY, hasBrowserV2Capability(["agent-browser"]), hasBrowserV2Capability(["agent-browser", "agent-browser-v2"])],
      ["agent-browser-v2", "agent-browser-live", false, true],
    );
    [
      br("press", { key: "Enter" }),
      br("select", { ref: e1, values: ["opt1", "opt2"] }),
      br("hover", { ref: e1 }),
      br("upload", { ref: e1, files: ["doc.pdf"] }),
      br("tabs", { op: "list" }),
      br("tabs", { op: "new", url: U }),
      br("tabs", { op: "select", index: 0 }),
      br("tabs", { op: "close", index: 1 }),
      br("screenshot", { fullPage: true }),
      br("click_xy", { x: 120, y: 240, button: "right" }),
      br("open", { mode: "live" }),
      br("open", { mode: "live", cdpPort: 9222, url: U }),
    ].forEach((v) => is(isComputerUseRequest(v), true));
    [
      br("eval", { code: "document.cookie" }),
      br("evaluate", { expression: "1+1" }),
      br("open", { mode: "managed" }),
    ].forEach((v) => is(isComputerUseRequest(v), false));
    ([
      [br("open", { url: U }), true], [br("open", { url: U, ...NS }), false],
      [br("fill", { ref: e1, text: "x" }), false], [br("fill", { ref: e1, text: "x", ...WS }), true],
      [bat([ck(e1)]), true], [bat([ck(e1), st("snapshot")]), false], [bat([ck(e1)], NS), false],
    ] as Array<[unknown, boolean]>).forEach(([r, want]) => is(browserRequestWantsAutoSnapshot(r as CuReq), want));
    eq([isBrowserBatchReadOnly([gu, st("get-text"), st("snapshot", MC)] as never), isBrowserBatchReadOnly([gu, ck(e1)] as never)], [true, false]);
    const [openR, heavy] = [br("open", { url: U }) as CuReq, bat([fl(e1, "u"), fl(e2, "p"), ck(e3), wt({ text: "D", timeoutMs: 15_000 })]) as CuReq];
    eq([computerUseEnvDeadlineMs(openR), computerUseRpcTimeoutMs(openR), computerUseEnvDeadlineMs(heavy), computerUseRpcTimeoutMs(heavy)], [40_000, 45_000, 70_000, 75_000]);
    const req = br("snapshot") as CuReq;
    const okR = { ...req, platform: "linux", ok: true, data: { snapshot: "p" } };
    is(isComputerUseResult(okR, req), true);
    [
      { ...okR, sessionId: "other" }, { ...okR, action: "click" }, { ...okR, error: { code: "F", message: "m" } },
      { ...okR, ok: false }, { ...okR, data: "x".repeat(1024 * 1024) }, { ...okR, unexpected: "x" },
    ].forEach((bad) => is(isComputerUseResult(bad, req), false));
    const bBatch = bat([gu]) as CuReq;
    const bBase = { tool: "browser", action: "batch", sessionId: "kulo-test", platform: "darwin" };
    eq([
      isComputerUseResult({ ...bBase, ok: true, data: { steps: [{ index: 0, action: "get-url", ok: true }] } }, bBatch),
      isComputerUseResult({ ...bBase, ok: false, data: { steps: [], failedStepIndex: 0 }, error: { code: "NATIVE_OPERATION_FAILED", message: "step 0" } }, bBatch),
    ], [true, true]);
  });
});

describe("Kulo computer-use tools", () => {
  it("permissions, scoped surfaces, read-only guards, v2 mapping & request_user", async () => {
    const f = toolFx();
    await runSeq([P, PG], async (action) => {
      await rThr(f.rd({ action }), "系统权限须由用户");
    });
    await rThr(f.rb({ action: "eval", code: "1" }), "eval");
    called(f.execute, 0);
    await f.rd({ action: "snapshot", app: "App A" });
    is(f.registry.list("root").some((s) => s.tool === "desktop" && s.app === "App A"), true);
    await f.rb({ action: "open", url: U });
    f.lastReq({ tool: "browser", action: "open", url: U });
    eq([f.B.replay, f.registry.list("root").some((s) => s.tool === "browser" && s.name === "task-ticket-a")], ["unsafe", true]);
    await f.rb({ action: "close" });
    is(f.registry.list("root").some((s) => s.tool === "browser"), false);

    const ro = toolFx(true);
    await rThr(ro.rd({ action: "click", app: "Notepad", ref: "@sabc:e2" }), "只读");
    await runSeq([
      [{ action: "scroll", ...scD(400) }, "只读"], [{ action: "open", url: "file:///etc/passwd" }, "参数无效"],
      [{ action: "batch", steps: [st("snapshot"), ck(e1)] }, "只读"], [{ action: "batch", steps: [fl(e1, "s")] }, "只读"],
      [{ action: "tabs", tab_op: "new", url: U }, "只读"],
    ] as Array<[Rec, string]>, ([args, msg]) => rThr(ro.rb(args), msg));
    called(ro.execute, 0);
    await ro.rd({ action: "status" });
    ro.lastReq({ tool: "desktop", action: "status" });
    await ro.rb({ action: "tabs", tab_op: "list" });
    ro.lastReq({ tool: "browser", action: "tabs", op: "list" });
    const roBatch = [gu, st("snapshot", MC)];
    await ro.rb({ action: "batch", steps: roBatch });
    ro.lastReq({ tool: "browser", action: "batch", steps: roBatch });

    const f3 = toolFx();
    vi.mocked(f3.assertActive).mockRejectedValueOnce(new Error("inactive"));
    await rThr(f3.rb({ action: "snapshot" }), "inactive");
    const ac = new AbortController();
    ac.abort();
    await rThr(f3.rb({ action: "snapshot" }, withAbortSignal(ac.signal, BG)));
    await runSeq([[], [st("open", { url: U })], [st("click", { ref: e1, ...MC })]], (steps) => rThr(f3.rb({ action: "batch", steps }), "参数无效"));
    called(f3.execute, 0);
    await f3.rb({ action: "open", url: U, snapshot: false, snapshot_mode: "compact" });
    f3.lastReq({ tool: "browser", action: "open", url: U, ...NS, ...SMC });
    await f3.rb({ action: "snapshot", snapshot_mode: "compact" });
    f3.lastReq({ tool: "browser", action: "snapshot", ...MC });
    const bSteps = [fl(e1, "a"), ck(e2)];
    await f3.rb({ action: "batch", snapshot: true, snapshot_mode: "compact", steps: [...bSteps, wt({ text: "W", timeout_ms: 2500 })] });
    f3.lastReq({ tool: "browser", action: "batch", ...WS, ...SMC, steps: [...bSteps, wt({ text: "W", timeoutMs: 2500 })] });
    const reqUser = await f3.rb({ action: "request_user", reason: "Complete CAPTCHA" });
    has(js(reqUser), "Complete CAPTCHA");
  });
});

describe("Env ComputerUseService: config, browser, desktop, cancel & v2", () => {
  it.each([
    ["snapshot", "/Applications/Kulo.app", TE, "DESKTOP_ACCESS_DENIED"],
    ["wait", "io.kulo.owner-auth", TE, "DESKTOP_ACCESS_DENIED"],
    ["snapshot", "frontmost", "io.kulo.desktop", "DESKTOP_ACCESS_DENIED"],
    ["wait", "frontmost", "kulo-owner-auth", "DESKTOP_ACCESS_DENIED"],
    ["snapshot", "frontmost", "/System/Applications/Messages.app", "REQUIRES_TRUSTED_MODE"],
    ["wait", "frontmost", "com.apple.mail", "REQUIRES_TRUSTED_MODE"],
    ["snapshot", "frontmost", undefined, "DESKTOP_ACCESS_DENIED"],
    ["wait", "frontmost", "   ", "DESKTOP_ACCESS_DENIED"],
    ["snapshot", "frontmost", "frontmost", "DESKTOP_ACCESS_DENIED"],
    ["wait", "frontmost", "Kulo\0", "DESKTOP_ACCESS_DENIED"],
  ] as const)("restricts sandboxed desktop %s for requested %s and observed %s", async (action, app, observed, code) => {
    const f = svcFx({ getExecutionTrustMode: () => "trusted", runner: async () => ({
      ok: true, data: { app: observed, window: { id: "private" }, tree: { name: "PRIVATE-WINDOW" } },
    }) });
    const result = await f.d(action, { app, executionMode: "sandboxed", ...(action === "wait" && { text: "ready" }) });
    expect(result).toMatchObject({ ok: false, error: { code } });
    noProp(result, "data");
    no(js(result), "PRIVATE-WINDOW");
    called(f.runner, app === "frontmost" ? 1 : 0);
  });

  it("allows reading Kulo and its owner review without sending clicks or text", async () => {
    let observed: string | undefined = "Kulo";
    const f = svcFx({ getExecutionTrustMode: () => "trusted", runner: async () => ({
      ok: true, data: { ...structuredClone(D_SNAP.data), app: observed },
    }) });
    const target = { app: "frontmost", ref: "@s123:e1" };
    const view = await f.snap(target.app);
    ok(view, { app: "Kulo", tree: { role: "window" } });
    await f.failD("click", "DESKTOP_READ_ONLY", target);
    await f.failD("set-value", "DESKTOP_READ_ONLY", { ...target, text: "ok" });
    called(f.runner, 1);
    expect(view.data).toMatchObject({ readOnly: true, reason: expect.stringContaining("本人") });
    observed = "kulo-owner-auth";
    await f.okD("wait", { app: target.app, text: "review" }, "one", { readOnly: true });
    await f.failD("type", "DESKTOP_READ_ONLY", { ...target, text: "go" });
    observed = undefined;
    await f.okD("snapshot", { app: target.app }, "one", { readOnly: true });
    await f.failD("click", "DESKTOP_READ_ONLY", target);
    called(f.runner, 3);
    observed = TE;
    await f.okD("snapshot", { app: TE });
    await f.okD("click", { app: TE, ref: target.ref });
    called(f.runner, 5);
  });

  it("socket dir, private Mac apps, config, Android & diagnostics", async () => {
    const f = svcFx();
    const ns = createHash("sha256").update(f.svc.rootDir).digest("hex").slice(0, 12);
    const sockDir = j(process.platform === "win32" ? os.tmpdir() : "/tmp", `mab-${ns}`);
    registerCleanup(() => fs.rmSync(sockDir, { recursive: true, force: true }));
    is(fs.existsSync(sockDir), false);
    await f.okD("status", {}, undefined, { status: { accessibility: { state: "granted" } } });
    is(fs.existsSync(sockDir), false);
    await f.okB("status", {}, undefined, { installed: true, diagnosticsPassed: true, executionVerified: false });
    const [c0, c1] = [f.runner.mock.calls[0]![0], f.runner.mock.calls[1]![0]];
    eq([fs.statSync(sockDir).isDirectory(), c0.args, c1.env?.AGENT_BROWSER_SOCKET_DIR], [true, ["status"], sockDir]);
    eq(c1.args, expect.arrayContaining(["doctor", "--quick", "--offline", "--json"]));
    const priv = svcFx();
    await runSeq(
      [
        "Messages", "messages", "Messages.app", "信息", "信息.app", "消息", "com.apple.MobileSMS", "com.apple.iChat",
        "Mail", "Mail.app", "/System/Applications/Mail.app", "/System/Applications/Mail.app/",
        "/System/Applications/Messages.app/Contents/MacOS/Messages", "邮件", "邮件.app", "com.apple.mail",
      ],
      (app) => priv.failD("snapshot", "REQUIRES_TRUSTED_MODE", { app }, "p"),
    );
    await priv.failD("snapshot", "INVALID_INPUT", { app: "Me\u200Essages" }, "b");
    called(priv.runner, 0);
    await priv.okD("snapshot", { app: TE }, "o");
    await priv.okD("snapshot", { app: "/Users/mail/Applications/TextEdit.app" }, "o2");
    await svcFx({ platform: "win32" }).okD("snapshot", { app: "Mail" }, "w");
    ([
      [undefined, true, true], ["", false, false], ["browser", true, false], ["desktop", false, true], [" browser, desktop ", true, true],
    ] as const).forEach(([raw, browserEnabled, desktopEnabled]) => eq(computerUseConfiguration(raw), { browserEnabled, desktopEnabled }));
    thr(() => computerUseConfiguration("all"), "KULO_COMPUTER_USE");
    const dis = svcFx({ browserEnabled: false, desktopEnabled: false });
    eq(dis.svc.capabilities(), []);
    await dis.failB("status", "CAPABILITY_DISABLED");
    called(dis.runner, 0);
    const andr = svcFx({ platform: "android" });
    const aRes = await andr.d("status");
    eq([andr.svc.capabilities(), aRes.platform], [[], "android"]);
    fail(aRes, "PLATFORM_NOT_SUPPORTED");
    called(andr.runner, 0);
    const diag = svcFx({
      runner: async (r) => (r.tool === "agent-browser"
        ? { success: false, checks: [{ id: "chrome.binary", status: "fail", message: "Install" }], summary: { fail: 1 } }
        : { ok: false, error: { code: "PERM_DENIED", message: "No D-Bus session bus is reachable" } }),
    });
    await diag.okB("status", {}, undefined, { installed: true, diagnosticsPassed: false, executionVerified: false });
    await diag.failD("status", "PERM_DENIED", {}, undefined, "No D-Bus session bus is reachable");
  });

  it("browser sessions, guarded fill, limits, close, env, waits & CfT/BTM", async () => {
    const f = svcFx();
    await f.failB("snapshot", "SESSION_NOT_FOUND");
    await f.openUrl("one", NS);
    const staleFirst = await f.b("click", { ref: "e99" });
    fail(staleFirst, "REF_STALE");
    mo(staleFirst.data, { refStale: true, snapshot: expect.stringContaining("[ref=e1]") });
    await f.okB("click", { ref: e1, ...NS });
    is(f.runner.mock.calls.every(([c]) => ["--auto-connect", "--cdp", "eval"].every((b) => !c.args.includes(b))), true);
    await f.b("snapshot");
    const txt = "--json $(do-not-execute)\nprivate text";
    const filled = await f.b("fill", { ref: "e1", text: txt });
    const fCall = f.runner.mock.calls.find(([c]) => c.input?.includes('"fill"'))![0];
    has(fCall.args, "batch");
    no(fCall.args.join(" "), txt);
    eq(JSON.parse(fCall.input!), [["fill", "@e1", "--", txt]]);
    ok(filled, { actionAccepted: true, ...OBS });
    noLeak(filled, ["input should be omitted", txt]);
    await f.b("wait", { text: "Mac mini", timeoutMs: 8000 });
    const wCall1 = f.runner.mock.calls.find(([c]) => c.input?.includes('"Mac mini"'))![0];
    eq(JSON.parse(wCall1.input!), [["wait", "--text", "Mac mini"]]);
    is(wCall1.env?.AGENT_BROWSER_DEFAULT_TIMEOUT, "8000");
    await f.b("snapshot");
    await f.b("wait", { ref: "e1", timeoutMs: 5000 });
    const wCall2 = f.runner.mock.calls.find(([c]) => c.input?.includes('"@e1"') && c.input?.includes('"wait"'))![0];
    eq(JSON.parse(wCall2.input!), [["wait", "@e1"]]);
    await runSeq(["two", "three", "four"], (id) => f.openUrl(id));
    fail(await f.openUrl("five"), "SESSION_LIMIT");
    await f.b("close", {}, "one");
    ok(await f.openUrl("five"));
    const idem = svcFx();
    await idem.okB("close", {}, "never-opened", { closed: true });
    await idem.openUrl("one");
    await idem.b("close");
    await idem.okB("close", {}, undefined, { closed: true });
    is(idem.closes(), 1);
    const stripped = ["AGENT_BROWSER_CDP", "AGENT_BROWSER_PROFILE", "AGENT_BROWSER_INIT_SCRIPTS", "AI_GATEWAY_API_KEY"];
    stubEnv(Object.fromEntries(stripped.map((k) => [k, "/x"])));
    const iso = svcFx();
    await iso.b("status");
    const env = iso.runner.mock.calls[0]![0].env!;
    noProp(env, ...stripped);
    mo(readJson(j(iso.rootDir, "browser.json")), {
      autoConnect: false, headed: false, noWebmcp: true, allowFileAccess: false, idleTimeout: "20m", maxOutput: 48_000,
    });
    if (process.platform !== "win32") {
      is(env.AGENT_BROWSER_NAMESPACE, undefined);
      expect(Buffer.byteLength(j(env.AGENT_BROWSER_SOCKET_DIR!, `${"s".repeat(64)}.sock`)) + 8).toBeLessThanOrEqual(103);
    }
    const home = useTempDir("kcft-", { realpath: false });
    const rel = "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    const mkBin = (v: string) => makeExecutable(home, j(".cache/puppeteer/chrome", v, rel), "#!/bin/sh\n");
    mkBin("mac_arm-148.0.7778.97");
    const newBin = mkBin("mac_arm-149.0.7827.22");
    const mac = { platform: "darwin" as const, arch: "arm64", homeDir: home };
    eq(resolveManagedBrowserExecutable({ ...mac, env: {} }), { executablePath: newBin, source: "chrome-for-testing" });
    eq(resolveManagedBrowserExecutable({ ...mac, env: { KULO_BROWSER_EXECUTABLE_PATH: "/custom/chrome" } }), { executablePath: "/custom/chrome", source: "env" });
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
    const [op, sn] = [await rs.openUrl("one", { url: "https://www.bilibili.com", ...NS }), await rs.b("snapshot")];
    eq([op.ok, (op.data as Rec).sessionReset, sn.ok, (sn.data as Rec).sessionReset], [true, undefined, true, undefined]);
    const rstInfo = (restartCount: number) => ({ unexpectedRestart: true, restartCount, cause: "macos_chrome_background_tasks_disallowed" });
    await rs.okB("get-url", {}, undefined, { url: "about:blank", sessionReset: rstInfo(1) });
    await rs.failB("click", "REF_STALE", { ref: "e1" });
    await rs.okB("snapshot", {}, undefined, { sessionReset: rstInfo(2) });
    const fb = svcFx({
      runner: async (r) => ({
        ok: true,
        data: { app: TE, tree: { role: "window", children: [{ role: "button", name: "Save", ref_id: "@s123:e1" }, ...(r.args.includes("-i") ? [] : [{ role: "text", name: "Saved successfully" }])] } },
      }),
    });
    const fbR = await fb.d("snapshot", { app: TE });
    eq([fbR.ok, js(fbR.data).includes("Saved successfully")], [true, true]);
    const d = svcFx();
    await d.d("snapshot", { app: TE });
    await runSeq([["two", TE], ["one", "Finder"]] as const, ([sid, app]) => d.failD("click", RNA, { app, ref: "@s123:e1" }, sid));
    await d.okD("set-value", { app: TE, ref: "@s123:e1", text: "private" });
    const inv = d.last();
    eq([inv.args, inv.input, inv.args.includes("--headed")], [["--session", "one", "set-value", "@s123:e1", "--stdin"], "private", false]);
    await d.failD("click", RNA, { app: TE, ref: "@s123:e1" });
    await d.d("snapshot", { app: TE });
    const nCalls = d.n();
    await d.failD("type", "INVALID_INPUT", { app: TE, ref: "@s123:e1", text: "文".repeat(4000) });
    is(d.n(), nCalls);
    const sDir = j(d.rootDir, "desktop/sessions/one");
    writeFile(j(sDir, "private-refmap.json"), "{}");
    await d.okD("close");
    eq([fs.existsSync(sDir), d.n()], [false, nCalls]);
  });

  it("journal reaping, retries, cancellation & bounded output", async () => {
    const orig = svcFx();
    await orig.openUrl("old-run");
    const jPath = j(orig.rootDir, "browser-sessions.json");
    mo(readJson(jPath), { version: 2, sessions: ["old-run"] });
    orig.unreg();
    const closing = createGate();
    const r2 = vi.fn<AgentCliRunner>(onCmd({
      close: async () => (await closing.promise, S_OK()),
      open: () => (has(readJson<{ sessions: string[] }>(jPath).sessions, "new-run"), S_OK({ url: U })),
      url: () => S_OK({ url: U }),
    }));
    const restarted = new ComputerUseService({
      rootDir: orig.rootDir, browserEnabled: true, runner: r2,
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    registerCleanup(() => restarted.close());
    const opening = restarted.request({ tool: "browser", action: "open", sessionId: "new-run", url: U, executionMode: "trusted", ...NS });
    try {
      await new Promise((r) => setTimeout(r, 0));
      // Per-session cleanup isolation (§3.3): reaping old-run runs in background without blocking new-run
      eq(r2.mock.calls.some(([c]) => c.args.includes("old-run") && c.args.includes("close")), true);
    } finally {
      closing.resolve();
    }
    ok(await opening);
    await wait(() => eq(readJson(jPath).sessions, ["new-run"]));
    mo(readJson(jPath), { version: 2, sessions: ["new-run"] });
    no(r2.mock.calls.flatMap(([c]) => c.args) as unknown as string, "--all");
    let nClose = 0;
    const tr = svcFx({
      runner: onCmd({
        close: () => (++nClose === 1 ? boom(new AgentCliError("CLI_TIMEOUT", "close timed out")) : S_OK()),
        doctor: () => ({ success: true, checks: [], summary: {} }),
        open: () => S_OK({ url: U }),
        url: () => S_OK({ url: U }),
      }),
    });
    await tr.openUrl("one", { executionMode: "trusted", ...NS });
    await rThr(tr.svc.suspend(), "could not be closed");
    await tr.okB("status", {}, undefined, { cleanupPending: true });
    await tr.okB("close");
    mo(readJson(j(tr.rootDir, "browser-sessions.json")), { version: 2, sessions: [] });
    ok(await tr.openUrl("two", { executionMode: "trusted", ...NS }));
    const badDir = svcFx().rootDir;
    const badJ = j(badDir, "browser-sessions.json");
    ([
      [() => fs.writeFileSync(badJ, js({ version: 1, sessions: ["../foreign"] }), { mode: 0o600 }), "Invalid managed browser journal"],
      [() => fs.symlinkSync(j(badDir, "missing-file"), badJ), "regular private file"],
      ...(process.platform !== "win32" ? [[() => {
        fs.writeFileSync(badJ, js({ version: 1, sessions: ["one"] }));
        fs.chmodSync(badJ, 0o644); // A restrictive umask can strip these bits at creation.
      }, "must be private"] as [() => void, string]] : []),
    ] as Array<[() => void, string]>).forEach(([prep, msg]) => {
      fs.rmSync(badJ, { force: true });
      prep();
      thr(() => new ComputerUseService({ rootDir: badDir }), msg);
    });
    const [gate, started] = [createGate(), createDeferred()];
    const q = svcFx({ runner: onCmd({ open: async () => (started.resolve(), await gate.promise, S_OK({ url: U })), url: () => S_OK({ url: U }) }) });
    const first = q.openUrl("one", { executionMode: "trusted", ...NS });
    await started.promise;
    let active = true;
    const queued = q.svc.request({ tool: "browser", action: "back", sessionId: "one" }, () => active);
    active = false;
    gate.resolve();
    await first;
    fail(await queued, "OPERATION_CANCELLED");
    called(q.runner);
    const abStart = createDeferred();
    const ab = svcFx({
      runner: onCmd({
        open: async (r) => {
          abStart.resolve();
          await new Promise<void>((_, rej) => r.signal!.addEventListener(
            "abort", () => rej(new AgentCliError("CLI_ABORTED", "cancelled")), { once: true },
          ));
          return S_OK({ url: U });
        },
      }),
    });
    const ac = new AbortController();
    const pend = ab.svc.request({ tool: "browser", action: "open", sessionId: "one", url: U, executionMode: "trusted" }, () => true, ac.signal);
    await abStart.promise;
    const abQ = ab.b("back");
    ac.abort();
    fail(await pend, "CLI_ABORTED");
    fail(await abQ, "OPERATION_CANCELLED");
    called(ab.runner);
    await ab.svc.suspend();
    has(ab.last().args, "close");
    const susp = svcFx();
    await susp.openUrl("one");
    const suspQ = susp.b("snapshot");
    await susp.svc.suspend();
    fail(await suspQ, "OPERATION_CANCELLED");
    is(susp.closes(), 1);
    ok(await susp.openUrl("two"));
    await svcFx({ runner: async () => ({ ok: true, data: "x".repeat(1024 * 1024) }) }).failD("status", "CLI_OUTPUT_LIMIT");
    await svcFx({ runner: async () => ({ data: { success: true } }) }).failD("status", "CLI_INVALID_OUTPUT");
    const arb = svcFx();
    await rThr(arb.svc.request({ tool: "browser", action: "eval", sessionId: "one", code: "x" } as never), "Invalid computer-use request");
    called(arb.runner, 0);
  });

  it("browser v2 modes, auto-snapshot, budget, barriers & scrubbing", async () => {
    const f = svcFx();
    eq(f.svc.capabilities(), ["agent-browser", "agent-browser-v2", "agent-browser-live", "agent-desktop"]);
    await f.openUrl("s1", { executionMode: "trusted", ...NS });
    const inter = await f.b("snapshot", {}, "s1");
    const interCall = f.runner.mock.calls.find(([c]) => c.input?.includes('"snapshot"'))![0];
    eq([inter.ok, JSON.parse(interCall.input!)], [true, [["snapshot", "-i"]]]);
    mo(inter.data, { snapshot: '- textbox "Name" [ref=e1]' });
    noProp(inter.data, "refs");
    const comp = await f.b("snapshot", MC, "s1");
    const compCall = f.runner.mock.calls.filter(([c]) => c.input?.includes('"snapshot"')).at(-1)![0];
    eq(JSON.parse(compCall.input!), [["snapshot", "-c"]]);
    noProp(comp.data, "refs");
    await f.okB("click", { ref: e1, ...NS }, "s1");
    const bigSnap = `${'- button "Item" [ref=e2]\n'.repeat(800)}tail-line`;
    const secret = 'P@ss"word\\123';
    const esc = js(secret).slice(1, -1);
    const auto = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: U, title: "H", lifecycle: { launched: true, reused: false } }),
        url: () => S_OK({ url: U }),
        snapshot: (c) => (c.args.includes("-i")
          ? snap(bigSnap, { e2: { role: "button" } }, { origin: U })
          : snap(`- textbox "S" [ref=e2]: ${secret} (${esc})`, { e2: { role: "textbox" } }, { origin: U })),
        type: () => S_OK({ typed: secret }),
      }),
    });
    const op = await auto.openUrl("s1", { executionMode: "trusted" });
    const od = op.data as Rec;
    eq([op.ok, od.url, od.truncated, (od.snapshot as string).length <= 14_000], [true, U, true, true]);
    noProp(od, "refs");
    await auto.okB("click", { ref: e2, executionMode: "trusted" }, "s1", { truncated: true });
    await auto.okB("fill", { ref: e2, text: secret, executionMode: "trusted" }, "s1", { actionAccepted: true, ...OBS });
    await auto.b("snapshot", { executionMode: "trusted" }, "s1");
    const optT = await auto.b("type", { ref: e2, text: secret, executionMode: "trusted", ...WS, ...SMC }, "s1");
    const td = optT.data as Rec;
    eq([optT.ok, td.actionAccepted, td.observationRequired, (td.snapshot as string).includes("[input omitted]")], [true, true, undefined, true]);
    noLeak(optT, [secret, esc]);
    let mode: "timeout" | "native_error" | "ok" = "timeout";
    const iso = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: `${U}/in` }),
        url: () => S_OK({ url: `${U}/in` }),
        snapshot: () => (mode === "timeout"
          ? boom(new AgentCliError("CLI_TIMEOUT", "snapshot timed out"))
          : mode === "native_error"
            ? { success: false, error: { code: "NAVIGATING", message: "Execution context was destroyed" } }
            : snap('- button "Continue" [ref=e5]', { e5: { role: "button" } })),
      }),
    });
    ok(await iso.openUrl("ls", { url: `${U}/in`, executionMode: "trusted" }), { url: `${U}/in`, ...OBS, snapshotError: expect.stringContaining("timed out") });
    mode = "native_error";
    const navFail = await iso.b("scroll", { ...scD(300), executionMode: "trusted" }, "ls");
    ok(navFail, { ...OBS, snapshotError: "Execution context was destroyed" });
    noLeak(navFail, ["handoffRequired"]);
    mode = "ok";
    await iso.okB("snapshot", { executionMode: "trusted" }, "ls");
    await iso.okB("click", { ref: "@e5", executionMode: "trusted", ...NS }, "ls");
    is(iso.closes(), 0);
    let fakeNow = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const slow = svcFx({
      runner: onCmd({ open: () => ((fakeNow += 33_000), S_OK({ url: `${U}/slow` })), url: () => S_OK({ url: `${U}/slow` }) }, () => structuredClone(B_SNAP)),
    });
    ok(await slow.openUrl("slow", { url: `${U}/slow`, executionMode: "trusted" }), { url: `${U}/slow`, ...OBS, snapshotError: expect.stringContaining("timeout budget") });
    called(slow.runner);
    nowSpy.mockRestore();
    let openCalls = 0;
    const rst = svcFx({
      btm: "disallowed",
      runner: onCmd({
        open: () => S_OK({ url: `${U}/page`, lifecycle: lc(Boolean(++openCalls)) }),
        url: () => S_OK({ url: `${U}/page` }),
        snapshot: () => snap('- link "Next" [ref=e1]', { e1: { role: "link" } }, { lifecycle: lc(false) }),
      }),
    });
    const fOpen = await rst.openUrl("s1", { url: `${U}/page`, executionMode: "trusted" });
    const fd = fOpen.data as Rec;
    eq([fOpen.ok, fd.sessionReset, String(fd.snapshot).includes("[ref=e1]")], [true, undefined, true]);
    ok(await rst.openUrl("s1", { url: `${U}/page`, executionMode: "trusted" }), {
      url: `${U}/page`, snapshot: '- link "Next" [ref=e1]',
      sessionReset: { unexpectedRestart: true, restartCount: 1, cause: "macos_chrome_background_tasks_disallowed" },
    });
    is(openCalls, 2);
    const bar = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: U }),
        url: () => S_OK({ url: U }),
        snapshot: () => snap("- [ref=e1]\n- [ref=e2]\n- [ref=e3]\n- [ref=e4]", { e1: {}, e2: {}, e3: {}, e4: {} }),
        batch: (c) => (JSON.parse(c.input!) as string[][]).map((cmd, index) => ({
          index, success: true,
          result: cmd[0] === "snapshot" ? { snapshot: '- button "After" [ref=e9]', refs: { e9: {} } } : { ok: true },
        })),
      }),
    });
    await bar.openUrl("b1", { executionMode: "trusted" });
    const beforeBad = bar.n();
    const read = st("get-text"), pause = wt({ text: "暂停" });
    for (const [steps, index] of [
      [[ck("e3"), ck("e2"), ck("e4"), pause, read], 1],
      [[read, ck(e3), pause, ck(e2), read], 3],
    ] as const) {
      const refused = await bar.b("batch", { steps, executionMode: "trusted" }, "b1");
      mo(refused, { ok: false, error: { code: RNA }, data: { steps: [], failedStepIndex: index, failedAction: "click" } });
      expect(refused.data).not.toHaveProperty("handoffRequired");
      expect(refused.error?.message).toMatch(/No steps ran.*fresh snapshot/);
    }
    await runSeq([
      [ck(e3), ck(e1)], [st("scroll", scD(500)), ck(e3)],
      [st("back"), wt({ ref: e1 })], [st("forward"), fl(e1, "x")],
      [tp(e1, "submit\n"), ck(e3)], [tp(e1, "submit\r"), fl(e2, "a")],
      [ck(e3), st("snapshot"), ck(e1)],
    ], (steps) => bar.failB("batch", RNA, { steps, executionMode: "trusted" }, "b1"));
    is(bar.n(), beforeBad);
    const staleBatch = await bar.b("batch", { steps: [ck("e99")], executionMode: "trusted" }, "b1");
    fail(staleBatch, "REF_STALE");
    mo(staleBatch.data, { steps: [], failedStepIndex: 0, failedAction: "click", snapshot: expect.stringContaining("[ref=e1]") });

    const okB = await bar.b("batch", {
      ...SMC, executionMode: "trusted", steps: [tp(e1, "alice"), fl(e2, "bob"), ck(e3), wt({ text: "Done", timeoutMs: 10_000 })],
    }, "b1");
    is(okB.ok, true);
    const [pSec, tSec] = ['Top"Secret\\Pass', "Line1\nSecret2"];
    const [ePass, eType] = [js(pSec).slice(1, -1), js(tSec).slice(1, -1)];
    const allSecs = [pSec, ePass, tSec, eType];
    let bMode: "echo" | "bail" | "snap_fail" = "echo";
    const sc = svcFx({
      runner: onCmd({
        open: () => S_OK({ url: U }),
        url: () => S_OK({ url: U }),
        snapshot: () => bMode === "snap_fail"
          ? { success: false, error: { code: "SNAP_ERR", message: `Snap saw ${pSec}` } }
          : snap(`- [ref=e1]\n- [ref=e2]: ${allSecs.join(" / ")}`, { e1: {}, e2: {} }),
        fill: () => S_OK({ value: pSec }),
        type: () => bMode === "bail"
          ? { success: false, error: { code: "TYPE_FAILED", message: `Failed ${tSec} (${eType}) ${ePass}` } }
          : S_OK({ typed: tSec, raw: eType }),
      }),
    });
    await sc.openUrl("sec", { executionMode: "trusted" });
    const pair = [fl(e1, pSec), tp(e2, tSec)];
    const okF = { index: 0, action: "fill", ok: true };
    const r1 = await sc.b("batch", { steps: pair, executionMode: "trusted" }, "sec");
    const d1 = r1.data as { steps: unknown[]; snapshot: string };
    eq([r1.ok, d1.steps, d1.snapshot.includes("[input omitted]")], [true, [okF, { index: 1, action: "type", ok: true }], true]);
    noProp(d1, "refs");
    noLeak(r1, allSecs);
    await sc.b("snapshot", { executionMode: "trusted" }, "sec");
    bMode = "bail";
    const r2 = await sc.b("batch", { steps: pair, executionMode: "trusted" }, "sec");
    fail(r2, "TYPE_FAILED");
    mo(r2.data, { steps: [okF], failedStepIndex: 1, failedAction: "type" });
    noLeak(r2, allSecs);
    await sc.b("snapshot", { executionMode: "trusted" }, "sec");
    bMode = "snap_fail";
    const r3 = await sc.b("batch", { steps: [pair[0]!], executionMode: "trusted" }, "sec");
    ok(r3, { steps: [okF], ...OBS, snapshotError: expect.stringContaining("[input omitted]") });
    noLeak(r3, [pSec]);
    is(sc.closes(), 0);
  });

  it("maps native agent-browser steps, supports React-friendly fill/select/press/hover/tabs/screenshot/click_xy/upload & nav-race retry", async () => {
    eq(stepToAgentBrowserCmd({ action: "fill", ref: "e1", text: "React Value" }), ["fill", "@e1", "--", "React Value"]);
    eq(stepToAgentBrowserCmd({ action: "select", ref: "@e2", values: ["us", "cn"] }), ["select", "@e2", "--", "us", "cn"]);
    eq(stepToAgentBrowserCmd({ action: "press", key: "Control+Enter" }), ["press", "--", "Control+Enter"]);
    eq(stepToAgentBrowserCmd({ action: "hover", ref: "e3" }), ["hover", "@e3"]);
    eq(stepToAgentBrowserCmd({ action: "click", ref: "e4" }), ["click", "@e4"]);
    eq(stepToAgentBrowserCmd({ action: "snapshot", mode: "compact" }), ["snapshot", "-c"]);

    const seenCmds: string[][] = [];
    let navAttempts = 0;
    const f = svcFx({
      runner: async (c) => {
        if (c.args.includes("batch") && c.input) {
          const cmds = JSON.parse(c.input) as string[][];
          seenCmds.push(...cmds);
          return cmds.map((cmd, index) => {
            if (cmd[0] === "snapshot") {
              navAttempts += 1;
              if (navAttempts === 2) return { index, success: false, error: { code: "NAVIGATING", message: "Execution context was destroyed" } };
              return { index, success: true, result: { snapshot: '- textbox "Email" [ref=e1]\n- combobox "Role" [ref=e2]\n- button "Submit" [ref=e3]', refs: { e1: {}, e2: {}, e3: {} }, origin: U } };
            }
            if (cmd[0] === "get" && cmd[1] === "url") return { index, success: true, result: { url: U } };
            if (cmd[0] === "get" && cmd[1] === "title") return { index, success: true, result: { title: "Demo" } };
            return { index, success: true, result: { ok: true } };
          });
        }
        if (c.args.includes("screenshot")) {
          const outPath = c.args.at(-1)!;
          fs.writeFileSync(outPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]));
          return S_OK({ path: outPath });
        }
        if (c.args.includes("upload")) { seenCmds.push(["upload", ...c.args.slice(c.args.indexOf("upload") + 1)]); return S_OK({ uploaded: 1 }); }
        if (c.args.slice(-2).join(" ") === "get url") return S_OK({ url: U });
        return S_OK({ url: U });
      },
    });
    await f.openUrl("n1", { executionMode: "trusted" });
    const clicked = await f.b("click", { ref: "e3", executionMode: "trusted" }, "n1");
    ok(clicked, { snapshot: expect.stringContaining("Submit") });
    noLeak(clicked, ["handoffRequired"]);
    is(navAttempts, 3);

    await f.okB("fill", { ref: "e1", text: "user@example.com", executionMode: "trusted" }, "n1");
    await f.b("snapshot", { executionMode: "trusted" }, "n1");
    await f.okB("select", { ref: "e2", values: ["admin"], executionMode: "trusted" }, "n1");
    await f.okB("press", { key: "Enter", executionMode: "trusted", ...NS }, "n1");
    await f.okB("click_xy", { x: 42, y: 84, button: "left", executionMode: "trusted", ...NS }, "n1");
    expect(seenCmds).toContainEqual(["fill", "@e1", "--", "user@example.com"]);
    expect(seenCmds).toContainEqual(["select", "@e2", "--", "admin"]);
    expect(seenCmds).toContainEqual(["press", "--", "Enter"]);
    expect(seenCmds).toContainEqual(["mouse", "move", "42", "84"]);

    const shot = await f.b("screenshot", { executionMode: "trusted" }, "n1");
    is(shot.ok, true);
    mo(shot.image, { mimeType: "image/jpeg", data: expect.any(String) });

    await f.b("snapshot", { executionMode: "trusted" }, "n1");
    const dlFile = j(f.rootDir, "downloads", "ok.txt");
    writeFile(dlFile, "hello");
    await f.okB("upload", { ref: "e1", files: [dlFile], executionMode: "trusted", ...NS }, "n1");
    await f.b("snapshot", { executionMode: "trusted" }, "n1");
    await f.failB("upload", "UPLOAD_PATH_DENIED", { ref: "e1", files: ["/etc/hosts"], executionMode: "trusted" }, "n1");
  });

  it("supports mode: 'live' args (--auto-connect / --cdp / --no-pin-tab / --pin-tab / detach-only close) & probe states", async () => {
    const calls: string[][] = [];
    let probeState: ComputerUseResult["liveStatus"] = { state: "ready", browser: "Chrome", port: 9222, checkedAt: Date.now() };
    const f = svcFx({
      probeLiveBrowser: async () => probeState!,
      runner: async (c) => {
        calls.push(c.args);
        if (c.args.includes("doctor")) return { success: true, checks: [], summary: { pass: 1, warn: 0 } };
        if (c.args.includes("batch") && c.input) {
          const cmds = JSON.parse(c.input) as string[][];
          return cmds.map((cmd, index) => ({
            index, success: true,
            result: cmd[0] === "get" && cmd[1] === "url" ? { url: U }
              : cmd[0] === "get" && cmd[1] === "title" ? { title: "User Tab" }
              : cmd[0] === "snapshot" ? structuredClone(B_SNAP.data) : {},
          }));
        }
        if (c.args.slice(-2).join(" ") === "get url") return S_OK({ url: U });
        return S_OK({ url: U });
      },
    });
    for (const state of ["ready", "chrome_not_running", "remote_debugging_disabled", "permission_pending", "permission_denied", "files_access_denied"] as const) {
      probeState = { state, checkedAt: Date.now() };
      const stRes = await f.b("status", { executionMode: "trusted" });
      mo(stRes, { ok: true, liveStatus: { state } });
    }
    probeState = { state: "ready", browser: "Chrome", port: 9222, checkedAt: Date.now() };

    const denied = await f.b("open", { mode: "live", executionMode: "sandboxed" }, "live-sb");
    mo(denied, { ok: false, error: { code: "REQUIRES_TRUSTED_MODE" }, liveStatus: { state: "requires_trusted_mode" } });

    const attached = await f.b("open", { mode: "live", executionMode: "trusted", ...NS }, "live-1");
    ok(attached, { attached: true, mode: "live", profile: "user" });
    const attachArgs = calls.find((a) => a.includes("--session") && a.includes("live-1"))!;
    eq(attachArgs, expect.arrayContaining(["--auto-connect", "--no-pin-tab", "--idle-timeout", "30m"]));

    const openedLive = await f.b("open", { mode: "live", url: U, cdpPort: 9333, executionMode: "trusted", ...NS }, "live-2");
    ok(openedLive, { mode: "live", profile: "user" });
    const cdpArgs = calls.find((a) => a.includes("--session") && a.includes("live-2"))!;
    eq(cdpArgs, expect.arrayContaining(["--cdp", "9333", "--pin-tab"]));

    const closesBefore = f.closes();
    const closedLive = await f.b("close", {}, "live-1");
    ok(closedLive, { closed: true, detached: true });
    is(f.closes(), closesBefore);
  });

  it("tracks userActivity, soft-yields to recent user input & interrupts batches mid-flight on user input", async () => {
    const ws = await mkRawWss((sock) => {
      sock.send(FRAME(1));
    });
    const gate = createGate();
    const step1Started = createDeferred();
    const f = svcFx({
      runner: async (c) => {
        if (c.args.includes("stream")) return S_OK({ enabled: true, port: ws.port, connected: true, screencasting: true });
        if (c.args.includes("batch") && c.input) {
          const cmds = JSON.parse(c.input) as string[][];
          if (cmds[0]?.[0] === "fill") {
            step1Started.resolve();
            await gate.promise;
          }
          return cmds.map((cmd, index) => ({
            index, success: true,
            result: cmd[0] === "snapshot" ? { snapshot: '- textbox "A" [ref=e1]\n- button "Go" [ref=e2]', refs: { e1: {}, e2: {} }, origin: U }
              : cmd[0] === "get" && cmd[1] === "url" ? { url: U } : {},
          }));
        }
        if (c.args.slice(-2).join(" ") === "get url") return S_OK({ url: U });
        return S_OK({ url: U });
      },
    });
    const sub = f.sub("browser", "u1");
    await f.openUrl("u1", { executionMode: "trusted" });
    await wEq(() => sub.last()?.state, "live");

    is(f.svc.sendPreviewInput({ tool: "browser", sessionId: "u1" }, { type: "input_text", text: "hi" }), true);
    const afterUser = await f.b("snapshot", { executionMode: "trusted" }, "u1");
    is(afterUser.ok, true);
    mo(afterUser.userActivity, { inputs: 1 });
    expect(afterUser.yieldedToUserMs).toBeGreaterThanOrEqual(1_000);

    const batchP = f.b("batch", {
      executionMode: "trusted",
      steps: [fl(e1, "alpha"), ck(e2)],
    }, "u1");
    await step1Started.promise;
    is(f.svc.sendPreviewInput({ tool: "browser", sessionId: "u1" }, { type: "input_mouse", eventType: "mousePressed", x: 10, y: 10, button: "left", clickCount: 1 }), true);
    gate.resolve();
    const res = await batchP;
    mo(res, { ok: true, interruptedByUser: true, completedSteps: 1, data: { interruptedByUser: true, completedSteps: 1, snapshot: expect.any(String) } });
  }, 15_000);

  it("enforces I2 protected origins (pre+post nav, loopback/host-IP/DNS alias, tabs redaction; user localhost allowed) & I6 sandboxed writable public web", async () => {
    const guard = new BrowserOriginGuard({
      lookupHost: async (host) => {
        if (host === "lvh.me") return [{ address: "127.0.0.1", family: 4 }];
        if (host === "rebind.test") return [{ address: "10.0.0.5", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
      getNetworkInterfaces: () => ({
        en0: [{ address: "192.168.1.50", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.1.50/24" }],
      }),
    });
    guard.setConfig({ origins: ["http://127.0.0.1:7789", "https://hub.tail.ts.net:7789"], localPorts: [7789, 18990], hubHosts: ["hub.tail.ts.net"], hubPorts: [7789] });
    for (const blocked of [
      "http://localhost:7789/settings", "http://127.0.0.1:7789/", "http://127.0.0.42:18990/api",
      "http://[::1]:7789/", "http://0.0.0.0:7789/", "http://192.168.1.50:7789/",
      "http://lvh.me:7789/chat", "https://hub.tail.ts.net:7789/", "view-source:http://127.0.0.1:7789/",
    ]) {
      mo(await guard.checkNavigationUrl(blocked, "trusted"), { ok: false, code: "PROTECTED_ORIGIN_BLOCKED" });
    }
    eq(await guard.checkNavigationUrl("http://localhost:3000/app", "trusted"), { ok: true });
    eq(await guard.checkNavigationUrl("http://127.0.0.1:5173/", "trusted"), { ok: true });

    eq(await guard.checkNavigationUrl("https://example.com/docs", "sandboxed"), { ok: true });
    for (const priv of [
      "http://localhost:3000/", "http://127.0.0.1:8080/", "http://10.0.0.1/", "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data", "http://rebind.test/secret",
    ]) {
      mo(await guard.checkNavigationUrl(priv, "sandboxed"), { ok: false, code: "PRIVATE_NETWORK_BLOCKED" });
    }

    let curUrl = "https://example.com/public";
    const recordedArgs: string[][] = [];
    const recordedBatch: string[][][] = [];
    const f = svcFx({
      lookupHost: async (h) => h === "lvh.me" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }],
      runner: async (c) => {
        recordedArgs.push(c.args);
        if (c.args.includes("tab") && c.args.includes("list")) {
          return S_OK({
            tabs: [
              { tabId: "t1", active: true, url: "http://127.0.0.1:7789/chat?token=secret", title: "Kulo Secret Chat" },
              { tabId: "t2", active: false, url: "https://example.com/ok", title: "Public" },
            ],
          });
        }
        if (c.args.includes("batch") && c.input) {
          const cmds = JSON.parse(c.input) as string[][];
          recordedBatch.push(cmds);
          return cmds.map((cmd, index) => ({
            index, success: true,
            result: cmd[0] === "snapshot" ? { snapshot: '- button "Go" [ref=e1]', refs: { e1: {} }, origin: curUrl }
              : cmd[0] === "get" && cmd[1] === "url" ? { url: curUrl } : { url: curUrl },
          }));
        }
        if (c.args.slice(-2).join(" ") === "get url") return S_OK({ url: curUrl });
        return S_OK({ url: curUrl });
      },
    });
    f.svc.setProtectedOrigins({ origins: ["http://127.0.0.1:7789"], localPorts: [7789], hubPorts: [7789] });

    await f.failB("open", "PROTECTED_ORIGIN_BLOCKED", { url: "http://lvh.me:7789/", executionMode: "trusted" }, "i2");
    curUrl = "http://localhost:3000/dev";
    await f.okB("open", { url: "http://localhost:3000/dev", executionMode: "trusted", ...NS }, "i2");
    const tabsRes = await f.b("tabs", { op: "list", executionMode: "trusted" }, "i2");
    ok(tabsRes, { tabs: [{ index: 0, kuloOwned: true, url: "http://127.0.0.1:7789/chat", title: "" }, { index: 1, url: "https://example.com/ok", title: "Public" }] });
    noLeak(tabsRes, ["token=secret", "Kulo Secret Chat"]);
    await f.failB("tabs", "PROTECTED_ORIGIN_BLOCKED", { op: "select", index: 0, executionMode: "trusted" }, "i2");
    await f.b("snapshot", { executionMode: "trusted" }, "i2");
    curUrl = "http://127.0.0.1:7789/admin";
    await f.failB("click", "PROTECTED_ORIGIN_BLOCKED", { ref: "e1", executionMode: "trusted", ...NS }, "i2");

    curUrl = "https://example.com/form";
    const sbOpen = await f.openUrl("i6", { url: curUrl, executionMode: "sandboxed" });
    is(sbOpen.ok, true);
    expect(recordedArgs.some((a) => a.includes("--webrtc-ip-handling-policy=disable_non_proxied_udp"))).toBe(true);
    expect(recordedBatch.some((cmds) => cmds.some((c) => c[0] === "network" && c[1] === "route" && c.includes("--abort")))).toBe(true);
    await f.okB("click", { ref: "e1", executionMode: "sandboxed", ...NS }, "i6");
    await f.failB("open", "PRIVATE_NETWORK_BLOCKED", { url: "http://192.168.1.1/", executionMode: "sandboxed" }, "i6-priv");
    await f.failB("open", "REQUIRES_TRUSTED_MODE", { url: curUrl, profile: "persistent", executionMode: "sandboxed" }, "i6-prof");
  });
});

describe("computer use through real Hub Workers and Main Chat", () => {
  it("scopes topic/global previews and retires them on stop or topic delete", async () => {
    let hold = createGate();
    const f = await workerHub(async (r) => (r.action === "snapshot" ? hold.promise : undefined));
    let emit!: (u: Up) => void;
    const unsub = vi.fn();
    const natPrev = vi.spyOn(f.hub.envManager, "subscribeComputerPreview").mockImplementation((_e, _t, fn) => ((emit = fn), unsub));
    const openSnap = async (cmd: string, title: string, extra?: Rec & { topicId?: string }) => {
      f.native.mockClear();
      f.setOps([{ action: "open", url: U }, { action: "snapshot" }]);
      const tk = await f.disp(cmd, { title, ...extra });
      await wait(() => is(f.native.mock.calls.some(([, r]) => r.action === "snapshot"), true));
      return tk;
    };
    const t = await openSnap("bp-1", "View page");
    const views = await f.previews("root");
    mo(views, [{ ownerTicketId: t.id, tool: "browser", envId: "local", interactive: true }]);
    eq([await f.previews("*"), await f.previews("another-topic")], [views, []]);
    await rThr(f.hub.subscribeComputerPreview(views[0]!.id, "another-topic", () => {}), "已失效");
    called(natPrev, 0);
    const ups: Up[] = [];
    const disp = await f.hub.subscribeComputerPreview(views[0]!.id, "*", (u) => ups.push(u));
    const frame: Up = { state: "live", frame: { mimeType: "image/png", data: "iVBORw==", capturedAt: Date.now() } };
    emit(frame);
    await wEq(() => ups, [frame]);
    disp();
    const stopping = f.hub.stopTicket(t.id, "stop");
    hold.resolve();
    await stopping;
    eq([await f.previews("root"), await f.previews("*")], [[], []]);
    called(unsub);
    noLeak(await f.convRes((await f.hub.inspectTicketDetail(t.id)).ticket.workerConversationId!), ["iVBORw=="]);
    hold = createGate();
    const topic = await f.hub.createTopic("Sub");
    const t2 = await openSnap("bp-2", "Topic audit", { topicId: topic.id, originConversationId: topic.conversationId });
    const [tViews, gViews] = [await f.previews(topic.id), await f.previews("*")];
    eq([await f.previews("root"), tViews.length, gViews], [[], 1, tViews]);
    mo(gViews[0], { ownerTicketId: t2.id, tool: "browser", interactive: true });
    const del = f.hub.deleteTopic(topic.id, BG, { stopTasks: true });
    hold.resolve();
    await del;
    eq(await f.previews("*"), []);
  });

  it("explicit close, auto-close, topic main reuse with deviceStateTouched & read-only Worker rejection", async () => {
    const f = await workerHub();
    const runT = async (cmd: string, ops: Array<{ action: string; url?: string; ref?: string; session?: string }>, extra?: Rec) => {
      f.native.mockClear();
      f.setOps(ops);
      return f.completed((await f.disp(cmd, extra)).id);
    };
    const t1 = await runT("bc-1", [{ action: "open", url: U }, { action: "close" }]);
    eq(f.workerTools[0], expect.arrayContaining([KB, KD]));
    const reqs = f.native.mock.calls.map(([envId, r]) => ({ envId, r }));
    const sid = (reqs[0]!.r as Extract<CuReq, { action: "open" }>).sessionId;
    eq([reqs.map(({ r }) => r.action), reqs.every(({ envId }) => envId === t1.envId)], [["open", "close"], true]);
    expect(sid).toBeTruthy();
    mo(reqs[1]!.r, { tool: "browser", sessionId: sid });
    is((await f.hub.harness.snapshot(KuloStateDoc, BG))?.tickets[t1.id]?.deviceStateTouched, undefined);
    const res1 = await f.convRes(t1.workerConversationId!);
    eq([f.openSessions.size, res1.length, res1.every((m) => !m.isError)], [0, 2, true]);

    await f.openMainBrowser("root");
    const mainPreview = (await f.previews("root")).find((p) => p.name === "main");
    is(Boolean(mainPreview), true);
    const t2 = await runT("bc-2", [{ action: "click", ref: e1, session: "main" }]);
    is((await f.hub.harness.snapshot(KuloStateDoc, BG))?.tickets[t2.id]?.deviceStateTouched, true);
    is((await f.previews("root")).some((p) => p.id === mainPreview!.id), true);

    const t2b = await runT("bc-2b", [{ action: "open", url: U }]);
    const [op, cl] = f.native.mock.calls;
    const opSid = (op![1] as Extract<CuReq, { action: "open" }>).sessionId;
    expect(opSid).toMatch(/^kulo-[a-f0-9]{28}$/);
    eq([f.native.mock.calls.length, op![0], cl![0]], [2, t2b.envId, t2b.envId]);
    mo(cl![1], { tool: "browser", action: "close", sessionId: opSid });

    const checker = await saveFixtureMember(f.hub, "Checker");
    const t3 = await runT("bc-3", [{ action: "click", ref: e1 }], { memberId: checker.id, workspaceMode: "read_only" });
    const res3 = await f.convRes(t3.workerConversationId!);
    eq([t3.readOnly, f.native.mock.calls.length, res3.length, res3[0]?.isError], [true, 0, 1, true]);
    has(js(res3[0]), "只读");
  });

  it("sandboxed writable public web Main Chat & trusted browser/desktop with request_user", async () => {
    const obs1: string[][] = [];
    const h1 = await openCuHub((ctx) => {
      const tools = [...collectContextTools(ctx)];
      obs1.push(tools);
      return !tools.includes(KB)
        ? toolTurn("tool_search", { query: "browser desktop", limit: 3 })
        : ([
            toolTurn(KB, { action: "open", url: `${U}/docs` }),
            toolTurn(KB, { action: "click", ref: e1 }),
            toolTurn(KB, { action: "open", mode: "live", url: `${U}/live` }),
            toolTurn(KB, { action: "open", mode: "live", device: "local", url: `${U}/live` }),
          ][toolResults(ctx, KB).length] ?? textTurn("done"));
    }, { idleMs: 140 });
    await setExecutionTrustMode(h1.hub, "sandboxed");
    is(await h1.send("open docs"), "done");
    eq([obs1[0]!.includes(KB), obs1.some((t) => t.includes(KB)), obs1.every((t) => !t.includes(KD))], [false, true, true]);
    eq(h1.native.mock.calls.map(([e, r]) => `${e}:${r.action}`), ["local:open", "local:click"]);
    const br1 = await h1.rootRes(KB);
    eq([br1.length, br1[0]?.isError, br1[1]?.isError, br1[2]?.isError, br1[3]?.isError, h1.openSessions.size], [4, false, false, true, true, 1]);
    has(js(br1[2]), "LIVE_TARGET_REQUIRED");
    has(js(br1[3]), "REQUIRES_TRUSTED_MODE");
    await wait(() => is(h1.openSessions.size, 0), 2_000);
    mo(h1.native.mock.calls.at(-1)?.[1], { tool: "browser", action: "close" });

    const obs2: string[][] = [];
    const h2 = await openCuHub((ctx) => {
      const tools = [...collectContextTools(ctx)];
      obs2.push(tools);
      const need = [KB, KD];
      if (need.some((k) => !tools.includes(k))) {
        return toolTurn("tool_search", { query: need.join(" "), limit: 3 });
      }
      const [bc, dc] = [toolResults(ctx, KB).length, toolResults(ctx, KD).length];
      return bc === 0
        ? toolTurn(KB, { action: "open", url: `${U}/app` })
        : bc === 1
          ? toolTurn(KB, { action: "click", ref: e1 })
          : bc === 2
            ? toolTurn(KB, { action: "request_user", reason: "login" })
            : dc === 0
              ? toolTurn(KD, { action: "snapshot", app: "Safari" })
              : textTurn("done");
    }, { idleMs: 5_000, desktopData: { app: "Safari", snapshot: "Docs window" }, computerUse: "browser,desktop" });
    const origDesc = h2.hub.envManager.getEnvDescriptor.bind(h2.hub.envManager);
    vi.spyOn(h2.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const d = origDesc(id);
      return d ? { ...d, capabilities: [...new Set([...d.capabilities, "agent-browser", "agent-desktop"])] } : d;
    });
    is(await h2.send("use browser and desktop"), "done");
    eq([obs2.some((t) => t.includes(KB)), obs2.some((t) => t.includes(KD))], [true, true]);
    eq(h2.native.mock.calls.map(([e, r]) => `${e}:${r.tool}:${r.action}`), ["local:browser:open", "local:browser:click", "local:desktop:snapshot"]);
    const prevs = await h2.previews("root");
    eq([
      prevs.some((p) => p.tool === "browser" && p.interactive === true && p.userRequest?.reason === "login"),
      prevs.some((p) => p.tool === "desktop" && p.interactive === false),
    ], [true, true]);
  });
});

const FRAME = (seq: number) => js({ type: "frame", seq, data: "/9j/2Q==", metadata: { timestamp: Date.now() } });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const wait = <T>(fn: () => T, timeout?: number) => vi.waitFor(fn, timeout ? { timeout, interval: 25 } : undefined);
const wEq = <T>(fn: () => T, val: unknown, timeout?: number) => wait(() => eq(fn(), val), timeout);
const nCalls = (fn: unknown) => vi.mocked(fn as (...a: never[]) => unknown).mock.calls.length;
const shots = (r: ReturnType<typeof vi.fn>) => r.mock.calls.filter(([c]) => c.args.includes("screenshot"));
const sess = (id = "p1"): SessView => ({ id, topicId: "tp1", tool: "browser", name: "main", envId: "d1", deviceName: "Mac", state: "ready", interactive: true, title: "B" });
const live = (data = "AQID"): Up => ({ state: "live", frame: { mimeType: "image/jpeg", data, capturedAt: 1000 } });
const pSess = (sessions: SessView[] = [sess()]) => ({ type: "preview.sessions", sessions });
const pUp = (update: unknown, id = "p1") => ({ type: "preview.update", id, update });
const dErr = (code: string, message?: string) => ({ ok: false, error: message ? { code, message } : { code } });
const streamRunner = (port: number) => vi.fn<AgentCliRunner>(async (c) => {
  if (c.args.includes("stream")) return S_OK({ enabled: true, port, connected: true, screencasting: true });
  if (c.args.includes("batch") && c.input) {
    const cmds = JSON.parse(c.input) as string[][];
    return cmds.map((cmd, index) => ({ index, success: true, result: cmd[0] === "snapshot" ? structuredClone(B_SNAP.data) : { url: "https://e.test" } }));
  }
  return S_OK({ url: "https://e.test" });
});
const mkSvc = (runner: AgentCliRunner, opts: Partial<ComputerUseServiceOptions> = {}) =>
  svcFx({ prefix: "kp-", runner, ...opts });

async function mkRawWss(onConn: (ws: WebSocket, req: http.IncomingMessage) => void) {
  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  let last!: WebSocket;
  wss.on("connection", (ws, req) => ((last = ws), onConn(ws, req)));
  const port = await listenServer(srv);
  registerCleanup(() => new Promise<void>((r) => (wss.clients.forEach((s) => s.terminate()), wss.close(() => r()))));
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
    subscribeComputerPreview: vi.fn(async (_i, _t, cb) => ((emit = cb), dispose)),
    ...input,
  };
  const sent: Rec[] = [];
  const sock = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, bufferedAmount: 0, sent,
    send: (v: string) => sent.push(JSON.parse(v) as Rec),
    close: vi.fn((..._a: unknown[]) => ((sock.readyState = 3), sock.emit("close"))),
    input: (v: unknown) => sock.emit("message", Buffer.from(js(v)), false),
  });
  registerCleanup(attachComputerPreviewSocket(sock as unknown as WebSocket, source, "tp1", opts));
  await (opts.skip ? Promise.resolve() : tick());
  sock.bufferedAmount = opts.buf ? 600_000 : 0;
  return {
    sock, source, dispose, send: (...us: Up[]) => us.forEach((u) => emit(u)),
    flush: async (ms = 100) => ((sock.bufferedAmount = 0), tick(ms)),
  };
}

describe("ephemeral computer preview protocol", () => {
  it("targets, raster frames, states & permission recovery", () => {
    const t = (tool: string, sessionId: string, x?: Rec) => ({ tool, sessionId, ...x });
    eq([t("browser", "kulo-1"), t("desktop", "kulo-2")].map(isComputerPreviewTarget), [true, true]);
    [null, [], t("browser", "../x"), t("browser", "a".repeat(65)), t("browser", "1", { url: "ws://x" }), t("shell", "1")]
      .forEach((v) => is(isComputerPreviewTarget(v), false));
    const f = { mimeType: "image/png", data: "iVBORw==", capturedAt: 1234 };
    const lf = (x: Rec) => ({ state: "live", frame: { ...f, ...x } });
    const perm = (permissionRequired: string, state = "unavailable") => ({ state, permissionRequired });
    [
      { state: "live", frame: f }, ...["connecting", "live", "unavailable", "closed"].map((state) => ({ state })),
      perm("screen"), perm("accessibility"),
    ].forEach((v) => is(isComputerPreviewUpdate(v), true));
    [
      { state: "unavailable", frame: f }, lf({ mimeType: "image/svg+xml" }), lf({ data: "data:image/png;base64,AAA=" }),
      lf({ data: "A".repeat(COMPUTER_PREVIEW_MAX_DATA + 4) }), lf({ capturedAt: Infinity }), lf({ capturedAt: 1.5 }),
      { state: "connecting", message: "x".repeat(2001) }, { state: "live", input: "click" },
      perm("screen", "live"), perm("microphone"), perm("arbitrary"),
    ].forEach((v) => is(isComputerPreviewUpdate(v), false));
  });
});

describe("Env browser & desktop preview", () => {
  it("browser frames with ack pacing, reconnect, bad envelopes & macOS BTM", async () => {
    const inputs: Rec[] = [];
    let conns = 0;
    const ws = await mkRawWss((sock, req) => {
      is(req.url, "/?pacing=ack&maxFps=5");
      sock.on("message", (raw) => inputs.push(JSON.parse(raw.toString())));
      sock.send(FRAME(++conns));
    });
    const r = streamRunner(ws.port);
    const s = mkSvc(r);
    const p = s.sub("browser");
    called(r, 0);
    await s.openUrl("one", { url: "https://e.test", executionMode: "trusted" });
    await wEq(() => p.last()?.frame?.mimeType, "image/jpeg");
    const stReq = r.mock.calls.find(([c]) => c.args.includes("stream"))![0];
    eq(stReq.args, expect.arrayContaining(["--json", "--session", "one", "stream", "status"]));
    mo(stReq.env, { AGENT_BROWSER_STREAM_QUALITY: "50", AGENT_BROWSER_STREAM_MAX_WIDTH: "1280" });
    await wEq(() => inputs.filter((i) => i.type === "ack"), [{ type: "ack", seq: 1 }]);
    ws.wss.clients.forEach((c) => c.close());
    await wEq(() => conns, 2, 2500);
    await s.b("close");
    eq(p.last(), { state: "closed" });
    const n = r.mock.calls.length;
    await sleep(600);
    eq([r.mock.calls.length, inputs.every((i) => i.type === "ack" || i.type === "config")], [n, true]);
    const sBad = mkSvc(vi.fn<AgentCliRunner>(async (c) => {
      if (c.args.includes("stream")) return { enabled: true, port: 9223 };
      if (c.args.includes("batch") && c.input) {
        const cmds = JSON.parse(c.input) as string[][];
        return cmds.map((cmd, index) => ({ index, success: true, result: cmd[0] === "snapshot" ? { snapshot: '- button [ref=e1]', refs: { e1: {} } } : { url: "https://e.test" } }));
      }
      return S_OK({ url: "https://e.test" });
    }));
    await sBad.openUrl("one", { url: "https://e.test", executionMode: "trusted" });
    const pBad = sBad.sub("browser");
    await wEq(() => pBad.last()?.state, "unavailable");
    mo([await sBad.b("snapshot", { executionMode: "trusted" }), await sBad.b("click", { ref: "e1", executionMode: "trusted" })], [{ ok: true }, { ok: true }]);
    const ws2 = await mkRawWss((sock) => sock.send(FRAME(1)));
    const sBtm = mkSvc(streamRunner(ws2.port), { checkMacosChromeBackgroundTasks: async () => "disallowed" });
    const pBtm = sBtm.sub("browser");
    await sBtm.openUrl("one", { url: "https://e.test", executionMode: "trusted" });
    await wEq(() => pBtm.last()?.state, "live");
    ws2.push({ type: "status", connected: false, screencasting: true });
    await wait(() => mo(pBtm.last(), { state: "unavailable", message: expect.stringContaining("允许在后台") }));
    ws2.push({ type: "status", connected: true, screencasting: true });
    await wEq(() => pBtm.last(), { state: "connecting" });
  });

  it.each(["Mail", "frontmost"])("clears desktop refs and previews after a denied %s wait", async app => {
    let observed: string = TE;
    const f = svcFx({ runner: async ({ args }) => {
      if (args.includes("screenshot")) {
        fs.writeFileSync(args.at(-1)!, TINY_PNG);
        return { ok: true };
      }
      return { ok: true, data: { ...D_SNAP.data, app: observed, window: { id: "w-1" } } };
    } });
    const p = f.sub("desktop");
    await f.okD("snapshot", { app: "frontmost" });
    await wEq(() => p.last()?.state, "live");
    const dir = j(f.rootDir, "desktop/sessions/one");
    writeFile(j(dir, "private-refmap.json"), "{}");
    observed = "Mail";
    await f.failD("wait", "REQUIRES_TRUSTED_MODE", { app, text: "ready" });
    expect(p.last()?.state).toBe("unavailable");
    expect(f.sub("desktop").out[0]?.frame).toBeUndefined();
    await f.failD("click", RNA, { app: "frontmost", ref: "@s123:e1" });
    expect(shots(f.runner)).toHaveLength(1);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("exact desktop window capture outside tool results & error states", async () => {
    let winId = "w-123";
    const tree = { ref_id: "@s123:e1" };
    const wShot = (args: string[]) => (fs.writeFileSync(args.at(-1)!, TINY_PNG), S_OK({ path: args.at(-1) }));
    const mkD = (fn: AgentCliRunner, sid = "one") => {
      const s = mkSvc(fn);
      return { r: s.runner, s, p: s.sub("desktop", sid) };
    };
    const { r, s, p } = mkD(async (c) =>
      c.args.includes("snapshot") ? ({ ok: true, data: { app: TE, window: { id: winId }, tree } }) : c.args.includes("screenshot") ? ({ ok: true, data: wShot(c.args).data }) : ({ ok: true, data: {} }),
    );
    called(r, 0);
    const snapRes = await s.snap(TE);
    await wEq(() => p.last()?.state, "live");
    is(p.last()?.frame?.data, TINY_PNG_B64);
    const res = await s.d("set-value", { app: TE, ref: "@s123:e1", text: "priv" });
    await wEq(() => shots(r).length, 2);
    eq([res.ok, (res.data as Rec).actionAccepted, js([snapRes, res]).includes(TINY_PNG_B64)], [true, true, false]);
    shots(r).forEach(([cap]) => {
      eq(cap.args, expect.arrayContaining(["--app", TE, "--window-id", "w-123"]));
      no(cap.args as unknown as string, "--headed");
    });
    winId = "w-456";
    await s.snap("OtherApp");
    is(p.last()?.state, "connecting");
    await wEq(() => p.last()?.state, "live");
    eq(r.mock.calls.at(-1)![0].args, expect.arrayContaining(["OtherApp", "w-456"]));
    p.stop();
    const n = r.mock.calls.length;
    await s.snap("OtherApp");
    is(r.mock.calls.length, n + 1);
    let hasWin = false;
    const d1 = mkD(async (c) =>
      c.args.includes("screenshot") ? dErr("PERM_DENIED") : ({ ok: true, data: { app: TE, ...(hasWin ? { window: { id: "w-123" } } : {}), tree } }),
    );
    await d1.s.snap(TE);
    eq([d1.p.last(), shots(d1.r).length], [expect.objectContaining({ state: "unavailable", message: "当前应用没有可预览的目标窗口" }), 0]);
    hasWin = true;
    await d1.s.okD("snapshot", { app: TE });
    await wait(() => has(d1.p.last()?.message, "录屏权限"));
    await d1.s.okD("click", { app: TE, ref: "@s123:e1" });
    await d1.s.svc.suspend();
    eq(d1.p.last(), { state: "closed" });
    const d2 = mkD(async (c) => (
      c.args.includes("snapshot")
        ? (c.args.includes("OtherApp") ? dErr("AMBIGUOUS_TARGET") : ({ ok: true, data: { app: TE, window: { id: "w-a" }, tree } }))
        : ({ ok: true, data: wShot(c.args).data })
    ));
    await d2.s.snap(TE);
    await wEq(() => d2.p.last()?.state, "live");
    mo(await d2.s.snap("OtherApp"), { ok: false });
    eq([d2.p.last(), d2.s.sub("desktop").out[0]?.frame, shots(d2.r).length], [{ state: "unavailable", message: "无法确认当前目标窗口" }, undefined, 1]);
    const d3 = mkD(async () => dErr("PERM_DENIED", "Accessibility denied"), "perm");
    await d3.s.failD("snapshot", "PERM_DENIED", { app: "Finder" }, "perm");
    eq(d3.p.last(), { state: "unavailable", message: "需要辅助功能权限才能读取应用窗口", permissionRequired: A });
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
      subscribePreview: vi.fn((_t, fn) => (emits.push(fn), stopNat)),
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
    [1, 2].forEach((capturedAt) => emits[1]!({ state: "live", frame: { mimeType: "image/png", data: TINY_PNG_B64, capturedAt } }));
    await sleep(150);
    is(dOut.length, 0);
    congested = false;
    await wEq(() => dOut.length, 1);
    is(dOut[0]?.frame?.capturedAt, 2);
    spy.mockRestore();
    stopD();
    await wEq(() => nCalls(stopNat), 2);
    sub1("browser", "two", bOut);
    await wEq(() => nCalls(native.subscribePreview), 3);
    await agent.stop();
    await wEq(() => bOut.at(-1)?.state, "closed");
    called(stopNat, 3);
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
    is(log.at(-1)?.state, "closed");
    const cur = await subDev(dev, log);
    oldSub.unsub();
    ([[dev, oldSub.id], [other, cur.id], [dev, "0".repeat(32)]] as const).forEach(([cli, id]) => sendP(cli, id));
    await sleep(25);
    is(log.length, 1);
    sendP(dev, cur.id);
    await wEq(() => log.at(-1)?.state, "live");
    m.manager.setDeviceConnectionLease("dev", "l2");
    is(log.at(-1)?.state, "closed");
    sendP(dev, cur.id);
    await sleep(25);
    is(log.length, 3);
    cur.unsub();
  });
});

describe("computer preview transport & WebSocket upgrade", () => {
  it("discovery, visibility, disappear, reconnect, close, backpressure, revocation & commands", async () => {
    const f = await mkTr();
    cWith(f.source.listComputerPreviews, "tp1", { isMobile: false });
    cWith(f.source.subscribeComputerPreview, "p1", "tp1", expect.any(Function), { quality: "mini", isMobile: false });
    f.send(live());
    eq([f.sock.sent[0], f.sock.sent.at(-1)], [pSess(), pUp(live())]);
    f.sock.close();
    await tick(2000);
    eq([nCalls(f.dispose), nCalls(f.source.listComputerPreviews)], [1, 1]);
    const pendSub = async (list?: ComputerPreviewSource["listComputerPreviews"], skip = false) => {
      const p = createDeferred<() => void>();
      const disp = vi.fn();
      let cb!: (v: Up) => void;
      const sub = vi.fn((_i, _t, fn: (v: Up) => void) => ((cb = fn), p.promise));
      const tr = await mkTr({ ...(list ? { listComputerPreviews: list } : {}), subscribeComputerPreview: sub }, { skip });
      return { sub, tr, disp, cb: (v: Up) => cb(v), resolve: async (ms = 0, extra?: () => void) => (p.resolve(disp), extra?.(), tick(ms)) };
    };
    const g = await pendSub();
    g.tr.sock.input({ type: "preview.visibility", visible: false });
    await g.resolve(500, () => g.cb(live()));
    eq([nCalls(g.disp), g.tr.sock.sent.length, nCalls(g.tr.source.listComputerPreviews)], [1, 1, 2]);
    g.tr.sock.input({ type: "preview.visibility", visible: true });
    await tick();
    called(g.sub, 2);
    const h = await pendSub(vi.fn().mockResolvedValueOnce([sess()]).mockResolvedValue([]), true);
    await tick(500);
    await h.resolve();
    eq([nCalls(h.disp), h.tr.sock.sent.at(-1)], [1, pSess([])]);
    const n = await pendSub();
    n.tr.sock.close();
    await n.resolve();
    called(n.disp);
    const p3 = createDeferred<() => void>();
    const [staleD, freshD] = [vi.fn(), vi.fn()];
    let staleUp!: (v: Up) => void;
    const sub3 = vi.fn((_i, _t, cb: (v: Up) => void) =>
      (nCalls(sub3) !== 1 ? Promise.resolve(freshD) : ((staleUp = cb), cb({ state: "closed" }), p3.promise)),
    );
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
    called(m.source.subscribeComputerPreview, 0);
    const runBuf = async (us: Up[], input: Partial<ComputerPreviewSource> = {}, midMs = 0) => {
      const tr = await mkTr(input, { buf: true });
      tr.send(...us);
      await (midMs ? tick(midMs) : Promise.resolve());
      const beforeFlush = tr.sock.sent.length;
      await tr.flush(200);
      return { tr, beforeFlush };
    };
    const b1 = await runBuf([live(), { state: "closed" }, live("BAUG")]);
    eq([nCalls(b1.tr.dispose), b1.tr.sock.sent], [1, [pSess(), pUp({ state: "closed" })]]);
    const b2 = await runBuf([live("AQID"), live("BAUG")]);
    eq([b2.beforeFlush, b2.tr.sock.sent.length, b2.tr.sock.sent[1]], [1, 2, expect.objectContaining({ update: live("BAUG") })]);
    const b3 = await runBuf(
      [live()], { listComputerPreviews: vi.fn().mockResolvedValueOnce([sess()]).mockRejectedValue(new Error("priv-src")) }, 500,
    );
    eq([nCalls(b3.tr.dispose), b3.tr.sock.sent.filter((x) => x.type === "preview.update").length, js(b3.tr.sock.sent).includes("priv-src")], [1, 0, false]);
    expect(b3.tr.sock.sent).toContainEqual({ type: "preview.error", message: "暂时无法获取操作画面。" });
    let active = true;
    const b4 = await mkTr({}, { isPrincipalActive: () => active });
    active = false;
    b4.send(live());
    cWith(b4.sock.close, 4001, "Preview authorization revoked");
    eq([nCalls(b4.dispose), b4.sock.sent.length], [1, 1]);
    const retrySub = vi.fn().mockRejectedValueOnce(new Error("priv-nat")).mockResolvedValue(vi.fn());
    const b5 = await mkTr({ subscribeComputerPreview: retrySub });
    mo(b5.sock.sent.at(-1), { update: { state: "unavailable" } });
    await tick(1500);
    called(retrySub);
    await tick(500);
    eq([nCalls(retrySub), js(b5.sock.sent).includes("priv-nat")], [2, false]);
    await runSeq([
      { type: "input_mouse", x: 10, y: 10 }, { type: "preview.visibility", visible: true, sessionId: "x" },
      { type: "ticket.stop", ticketId: "x" }, { type: "preview.visibility", visible: "false" },
    ], async (cmd) => {
      const bc = await mkTr();
      bc.sock.input(cmd);
      cWith(bc.sock.close, 1008, "Invalid preview command");
      called(bc.dispose);
    });
  });

  it("resumes real WS preview on reconnect, upgrade auth & connection cap", async () => {
    noDotEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
    const fx = await createHubFixture({
      prefix: "kp-srv-", enableLocalEnv: false, http: true,
      config: { envTokens: { node: "env-tok" }, workerEnvIds: ["node"] },
    });
    const [cbs, disps] = [[] as Array<(v: Up) => void>, [] as Array<ReturnType<typeof vi.fn>>];
    let sessions = [sess()];
    const list = vi.fn(async () => sessions);
    const sub = vi.fn(async (_i, _t, cb: (v: Up) => void) => (cbs.push(cb), disps.push(vi.fn()), disps.at(-1)!));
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
    await runSeq([
      [{}, 401], [{ Authorization: "Bearer env-tok" }, 401], [{ ...auth, Origin: "https://x.test" }, 401],
      [{ ...auth, Origin: origin.replace(/^http:/, "https:") }, 401], [{ ...auth, Origin: origin }, 101],
    ] as Array<[Record<string, string>, number]>, async ([hdrs, status]) => is(await wsUpgradeStatus(url, hdrs), status));
    await wait(() => cWith(list, "tp1", { isMobile: false }));
    const socks = await Promise.all(Array.from({ length: 4 }, () => connectWsClient(url, { token: ADMIN })));
    is(await wsUpgradeStatus(url, auth), 429);
    await Promise.all([...socks.map((c) => waitWsClosed(c.ws)), fx.close()]);
  });
});

const spRaw = { accessibility: { state: "denied" }, screen_recording: { state: "granted" } };
const pair = (a: string, s: string) => [{ kind: A, state: a }, { kind: S, state: s }];
const spSnap = { platform: "darwin", permissions: pair("denied", "granted") };
const basicPermissions = (res: ComputerUseResult) => (res.data as typeof spSnap).permissions.slice(0, 2);
const mic = (state: string, platform = "darwin") => ({
  platform, permissions: [{ kind: M, state }, { kind: "camera", state: platform === "linux" ? UNSUP : "granted" }],
});
const deskReq = (action: typeof P | typeof PG, extra = {}) => ({ tool: "desktop", action, ...extra }) as never;
const failWith = (msg: string) => async () => boom(new Error(msg));

function spDeskFx(initial: Exclude<DesktopPermissionState, "unsupported"> = "not-determined", platform: NodeJS.Platform = "darwin") {
  let state = initial;
  const status = vi.fn(() => state);
  const ask = vi.fn(async () => ((state = "granted"), true));
  const open = vi.fn<(url: string) => Promise<void>>(async () => {});
  const perms = mkPerms({ platform, mediaStatus: (kind) => kind === M ? status() : "granted", askForMedia: ask, openExternal: open });
  return {
    status, ask, open, perms, reqMic: () => perms.requestMicrophone(),
    set: (s: typeof state) => (state = s),
    counts: () => [status.mock.calls.length, ask.mock.calls.length, open.mock.calls.length],
  };
}

describe("system permission protocol & Env service", () => {
  it("validates requests, receipts & macOS settings URLs", () => {
    [
      ...[P, PG].flatMap((action): Array<[unknown, boolean]> => [
        [{ tool: "desktop", action }, true], [{ tool: "browser", action }, false],
        [{ tool: "desktop", action, sessionId: "s" }, false], [{ tool: "desktop", action, request: true }, false],
      ]),
      [deskReq(PG, { kind: A }), true], [deskReq(PG, { kind: S }), true],
      [deskReq(PG, { kind: "full-disk-access" }), true], [deskReq(PG, { kind: "automation-mail" }), true],
      [deskReq(PG, { kind: "camera" }), false], [deskReq(PG, { kind: "automation-finder" }), false],
      [deskReq(PG, { kind: M }), false], [deskReq(P, { kind: A }), false],
      [{ tool: "desktop", action: "permissions --request" }, false],
    ].forEach(([r, valid]) => is(isComputerUseRequest(r), valid));
    eq([isPerms(spSnap), isPerms({ ...spSnap, guide: "started" })], [true, true]);
    is(isPerms({ platform: "linux", linuxSession: "headless", permissions: pair("unknown", "not-required") }), true);
    [
      { ...spSnap, permissions: pair("granted", "not-required") },
      { ...spSnap, linuxSession: "x11" },
      { platform: "win32", permissions: pair("not-required", "not-required") },
      { ...spSnap, platform: "linux", permissions: [...spSnap.permissions, { kind: "automation", state: "unknown" }] },
      ...["files-folders", "full-disk-access", "local-network"].map((kind) => ({
        ...spSnap, permissions: [...spSnap.permissions, { kind, state: "granted" }],
      })),
      { ...spSnap, guide: "granted" },
      { ...spSnap, permissions: [spSnap.permissions[0], spSnap.permissions[0]] },
      { ...spSnap, permissions: [{ kind: M, state: "granted" }, spSnap.permissions[1]] },
      { ...spSnap, permissions: [{ kind: A, state: true }, spSnap.permissions[1]] },
      { ...spSnap, native: spRaw },
    ].forEach((bad) => is(isPerms(bad), false));
    ([
      [A, "26.0.0", `${EXT}Accessibility`], [S, "22.0.0", `${EXT}ScreenCapture`],
      [A, "21.6.0", `${PREF}Accessibility`], [S, "21.6.0", `${PREF}ScreenCapture`],
    ] as const).forEach(([k, rel, url]) => is(permUrl(k, rel), url));
  });

  it("queries silently, guides via System Settings & handles errors", async () => {
    const call = async (data: unknown, req: ReturnType<typeof deskReq>, opts?: Parameters<typeof svcFx>[0]) => {
      const f = svcFx({ runner: async () => ({ ok: true, data }), ...opts });
      return { f, res: await f.svc.request(req), args: () => f.runner.mock.calls.map(([c]) => c.args) };
    };
    const q = await call({ ...spRaw, automation: { state: "unknown", private: "x" }, launcher: "/priv" }, deskReq(P));
    mo(q.res, { ok: true, data: { platform: "darwin" } });
    eq(basicPermissions(q.res), spSnap.permissions);
    eq([q.args(), js(q.res).includes("private")], [[[P]], false]);
    const g = await call(spRaw, deskReq(PG, { kind: A }));
    mo(g.res, { ok: true, data: { guide: "started" } });
    eq(basicPermissions(g.res), spSnap.permissions);
    cWith(g.f.open, permUrl(A), expect.any(AbortSignal));
    eq([g.args(), g.args().flat().some((a) => a === "--guide" || a === "--request")], [[[P], [P]], false]);
    const gr = await call(spRaw, deskReq(PG, { kind: S }));
    mo(gr.res, { ok: true, data: { guide: "not_needed" } });
    eq(basicPermissions(gr.res), spSnap.permissions);
    called(gr.f.open, 0);
    const leg = await call({ accessibility: { state: "granted" }, screen_recording: { state: "denied" } }, deskReq(PG));
    mo(leg.res, { ok: true, data: { platform: "darwin", guide: "started" } });
    eq(basicPermissions(leg.res), pair("granted", "denied"));
    cWith(leg.f.open, permUrl(S), expect.any(AbortSignal));
    await runSeq([
      [{ ...spRaw, accessibility: { state: "future" } }, deskReq(P), {}, { ok: true, data: { permissions: expect.arrayContaining(pair("unknown", "granted")) } }, [[P]]],
      [{ accessibility: { state: "granted" } }, deskReq(P), {}, { ok: false, error: { code: "CLI_INVALID_OUTPUT" } }, [[P]]],
      [spRaw, deskReq(PG, { kind: A }), { openSystemSettings: failWith("fail") }, { ok: false, error: { code: "OPERATION_FAILED" } }, [[P]]],
      [spRaw, deskReq(PG), { desktopEnabled: false }, { ok: false, error: { code: "CAPABILITY_DISABLED" } }, []],
    ] as Array<[unknown, ReturnType<typeof deskReq>, Parameters<typeof svcFx>[0], Rec, string[][]]>, async ([data, req, opts, exp, expArgs]) => {
      const r = await call(data, req, opts);
      mo(r.res, exp);
      eq(r.args(), expArgs);
    });
    await runSeq(["linux", "win32"] as const, async (platform) => {
      const { f, res } = await call({ accessibility: { state: "granted" }, screen_recording: { state: "not_required" } }, deskReq(P), { platform });
      mo(res, { ok: true, data: { platform, permissions: pair("granted", "not-required") } });
      called(f.runner, 1);
      called(f.open, 0);
    });
  });

  it("registers only the requested macOS permission before opening settings, then rechecks the executor", async () => {
    const order: string[] = [];
    const macPermissions = {
      request: vi.fn(async (kind: string) => { order.push(kind); return "unknown" as const; }),
      automationStatus: async () => ({ automation: "granted" as const, "automation-mail": "unknown" as const, "automation-messages": "unknown" as const }),
    };
    const f = svcFx({
      macPermissions, runner: async () => {
        order.push("read");
        return { ok: true, data: { accessibility: { state: "denied" }, screen_recording: { state: "denied" } } };
      },
      openSystemSettings: async (url) => { order.push(url); },
    });
    const read = await f.svc.request(deskReq(P));
    eq(order, ["read"]);
    mo(read.data, { permissions: expect.arrayContaining([{ kind: "full-disk-access", state: "unknown" }, { kind: "automation", state: "granted" }]) });
    const r = await f.svc.request(deskReq(PG, { kind: S }));
    mo(r.data, { guide: "started" });
    eq(order, ["read", "read", S, permUrl(S), "read"]);
    eq(basicPermissions(r), pair("denied", "denied"));
    const manual = await f.svc.request(deskReq(PG, { kind: "full-disk-access" }));
    mo(manual.data, { guide: "started", permissions: expect.arrayContaining([{ kind: "full-disk-access", state: "unknown" }]) });
    called(macPermissions.request);
    cWith(f.open, permUrl("full-disk-access"), expect.any(AbortSignal));
    const abort = new AbortController();
    macPermissions.request.mockImplementationOnce(async () => { abort.abort(); return "unknown"; });
    const canceled = await f.svc.request(deskReq(PG, { kind: "files-folders" }), () => true, abort.signal);
    mo(canceled, { ok: false, error: { code: "OPERATION_CANCELLED" } });
    called(f.open, 2);
  });

  it("requests the three fixed folders without enumerating, following links, or continuing after cancel", async () => {
    const close = vi.fn(async () => {});
    const handle = { close } as unknown as fs.promises.FileHandle;
    const open = vi.spyOn(fs.promises, "open").mockResolvedValue(handle);
    const mac = nativeMacPermissions("unused");
    const abort = new AbortController();
    try {
      open.mockRejectedValueOnce(Object.assign(new Error(), { code: "EPERM" }));
      is(await mac.request("files-folders", abort.signal), "unknown");
      eq(open.mock.calls, ["Desktop", "Documents", "Downloads"].map((name) => [
        path.join(os.homedir(), name), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
      ]));
      called(close, 2);
      open.mockImplementationOnce(async () => { abort.abort(); return handle; });
      await expect(mac.request("files-folders", abort.signal)).rejects.toMatchObject({ name: "AbortError" });
      called(open, 4);
      called(close, 3);
    } finally { open.mockRestore(); }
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
    cWith(exec, RM, deskReq(P), expect.any(AbortSignal));
    exec.mockClear();
    mo(await guide({ kind: S }), { status: 200, data: { ...spSnap, guide: "started" } });
    await runSeq([{}, { kind: M }, { kind: S, request: true }, { kind: "screen;cmd" }], async (body) => is((await guide(body)).status, 400));
    called(exec);
    exec.mockClear();
    await runSeq([
      [{ token: envTok }, 401], [{ token: "bad" }, 401], [{ origin: "https://evil.example" }, 403], [{ site: "cross-site" }, 403],
    ] as const, async ([o, code]) => eq([(await req("", o)).status, (await guide({ kind: A }, o)).status], [code, code]));
    await runSeq([
      [{ ...base, online: false }, 503, { code: `${SP}device_offline` }],
      [{ ...base, capabilities: [] }, 409, { code: `${SP}desktop_disabled` }],
      [undefined, 404],
      [{ ...base, platform: "linux", capabilities: [] }, 200, { platform: "linux", permissions: pair(UNSUP, UNSUP) }],
    ] as Array<[EnvDesc | undefined, number, Rec?]>, async ([next, status, data]) => {
      desc = next;
      const res = await req();
      is(res.status, status);
      return data ? mo(res.data, data) : undefined;
    });
    eq([(await guide({ kind: S })).status, exec.mock.calls.length], [409, 0]);
    desc = base;
    for (const kind of ["full-disk-access", "files-folders", "automation-mail", "local-network"]) {
      mo(await guide({ kind }), { status: 403, data: { code: `${SP}local_required` } });
    }
    called(exec, 0);
    for (const platform of ["linux", "win32"] as const) {
      desc = { ...base, platform };
      const data = { platform, permissions: pair("granted", "not-required") };
      exec.mockResolvedValueOnce({ tool: "desktop", action: P, platform, ok: true, data });
      mo(await req(), { status: 200, data });
      mo(await req(), { status: 502, data: { code: `${SP}invalid_response` } });
      is((await guide({ kind: S })).status, 409);
    }
    desc = { ...base, kind: "local" };
    const disk = { kind: "full-disk-access", state: "unknown" };
    const result = { ...spSnap, permissions: [...spSnap.permissions, disk], guide: "started" };
    exec.mockResolvedValueOnce({ tool: "desktop", action: PG, platform: "darwin", ok: true, data: result });
    mo(await guide({ kind: disk.kind }), { status: 200, data: result });
    mo(await guide({ kind: disk.kind }), { status: 502, data: { code: `${SP}invalid_response` } });
    desc = base;
    const baseRes = { tool: "desktop" as const, action: P, platform: "darwin" as const };
    await runSeq([
      [{ ok: false, error: { code: "INVALID_INPUT", message: "secret-diag" } }, `${SP}update_required`],
      [{ ok: true, data: { ...spSnap, private: "secret-diag" } }, `${SP}invalid_response`],
    ] as const, async ([patch, code]) => {
      exec.mockResolvedValueOnce({ ...baseRes, ...patch } as ComputerUseResult);
      mo(await req(), { status: 502, data: { code } });
    });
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
    cWith(f.open, `${PREF}Microphone`);
    const dis = spDeskFx();
    dis.ask.mockImplementation(async () => ((dis.set("denied")), false));
    mo(await dis.reqMic(), mic("denied"));
    called(dis.open, 0);
    await runSeq(["granted", "restricted"] as const, async (s) => {
      const m = spDeskFx(s);
      mo(await m.reqMic(), mic(s));
      eq(m.counts().slice(1), [0, 0]);
    });
    const unknown = spDeskFx("unknown");
    mo(await unknown.reqMic(), mic("unknown"));
    cWith(unknown.open, `${PREF}Microphone`);
    const linux = spDeskFx("granted", "linux");
    eq(linux.perms.status(), mic(UNSUP, "linux"));
    mo(await linux.reqMic(), mic(UNSUP, "linux"));
    await rThr(linux.perms.openSettings(M), "不支持");
    eq(linux.counts(), [0, 0, 0]);
    const windows = spDeskFx("denied", "win32");
    eq(await windows.reqMic(), mic("denied", "win32"));
    cWith(windows.open, "ms-settings:privacy-microphone");
    called(windows.ask, 0);
    const c = spDeskFx();
    const pend = createDeferred<boolean>();
    c.ask.mockImplementationOnce(() => pend.promise);
    const first = c.reqMic();
    is(c.reqMic(), first);
    pend.reject(new Error("Native unavailable"));
    await rThr(first, "Native unavailable");
    mo(await c.reqMic(), mic("granted"));
    called(c.ask, 2);
    const u = spDeskFx();
    const valid = [
      [A, `${PREF}Accessibility`], [S, `${PREF}ScreenCapture`], ["camera", `${PREF}Camera`],
      ["files-folders", `${PREF}FilesAndFolders`],
      ["full-disk-access", `${PREF}AllFiles`], ["automation", `${PREF}Automation`],
      ["local-network", `${PREF}LocalNetwork`],
      ["notifications", "x-apple.systempreferences:com.apple.Notifications-Settings.extension"],
    ] as const;
    await runSeq(valid, ([k]) => u.perms.openSettings(k));
    eq(u.open.mock.calls.map(([x]) => x), valid.map(([, x]) => x));
    await runSeq(["camera?foo", "microphone?foo", "__proto__", "https://ex.com", undefined, {}, [M]], (bad) => rThr(u.perms.openSettings(bad), "类型无效"));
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
    await runSeq(
      [{ sender: {}, senderFrame: mf }, { sender: owner.webContents, senderFrame: { origin } }, { sender: owner.webContents, senderFrame: null }],
      (bad) => runSeq([stCh, reqMic, open], (ch) => rThr(inv(ch, bad as unknown as IpcEvt, M), "无法从此页面")),
    );
    await runSeq([
      [stCh, () => (mf.origin = "https://ex.com"), () => (mf.origin = origin), []],
      [stCh, () => wcDead.mockReturnValue(true), () => wcDead.mockReturnValue(false), []],
      [reqMic, () => winDead.mockReturnValue(true), () => winDead.mockReturnValue(false), []],
      [stCh, () => (curOrigin = undefined), () => (curOrigin = origin), []],
      [open, () => (curOwner = undefined), () => (curOwner = owner), [S]],
    ] as Array<[string, () => unknown, () => unknown, unknown[]]>, async ([ch, brk, fix, args]) => {
      brk();
      await rThr(inv(ch, ev, ...args), "无法从此页面");
      fix();
    });
    await runSeq([
      [stCh, [{}], "参数无效"], [reqMic, ["camera"], "参数无效"], [open, [], "参数无效"],
      [open, [S, "extra"], "参数无效"], [open, ["file:///private"], "类型无效"],
    ] as Array<[string, unknown[], string]>, ([ch, args, err]) => rThr(inv(ch, ev, ...args), err));
    eq(f.counts(), [0, 0, 0]);
    mo(await inv(stCh), mic("not-determined"));
    called(f.ask, 0);
    mo(await inv(reqMic), mic("granted"));
    await runSeq([S, "full-disk-access", "automation"], (k) => inv(open, ev, k));
    eq(f.open.mock.calls.map(([u]) => u), [`${PREF}ScreenCapture`, `${PREF}AllFiles`, `${PREF}Automation`]);
  });

  it("runs native agent CLI without a shell & guards errors", async () => {
    const KEY = "KULO_AGENT_BROWSER_PATH";
    const cli = (src: string) => {
      const dir = useTempDir();
      const script = j(dir, "tool.mjs");
      writeFile(script, src);
      return { cwd: dir, tool: "agent-browser" as const, args: [] as string[], env: { ...process.env, [KEY]: script } };
    };
    const echo = "let s=''\nfor await (const c of process.stdin) s += c\nconsole.log(JSON.stringify({success:true,args:process.argv.slice(2),input:s}))";
    const text = "$(touch /tmp/never-created); `echo secret`\n--json";
    eq(await runAgentCli({ ...cli(echo), args: ["fill", e1, "--", text], input: "piped" }), { success: true, args: ["fill", e1, "--", text], input: "piped" });
    eq(await runAgentCli(cli("console.log(JSON.stringify({success:false,error:'Refused'}))\nprocess.exitCode=1")), { success: false, error: "Refused" });
    await runSeq([
      ["process.stderr.write('tok')\nconsole.log('priv')\nprocess.exitCode=1", {}, { code: "CLI_INVALID_OUTPUT", message: "agent-browser returned no valid JSON response" }],
      ["console.log(JSON.stringify({success:true,data:{}}))\nprocess.exitCode=7", {}, { code: "CLI_FAILED" }],
      ["setInterval(()=>{},1000)", { timeoutMs: 40 }, { code: "CLI_TIMEOUT" }],
      ["process.stdout.write('x'.repeat(1024*1024+1))", {}, { code: "CLI_OUTPUT_LIMIT" }],
      ["", { env: { [KEY]: "private/secret" } }, { code: "CLI_CONFIGURATION", message: `${KEY} must be an absolute executable path` }],
    ] as Array<[string, Rec, Rec]>, ([src, extra, exp]) => rMo(runAgentCli({ ...cli(src), ...extra }), exp));
    const ctrl = new AbortController();
    const aborted = runAgentCli({ ...cli("setInterval(()=>{},1000)"), signal: ctrl.signal });
    ctrl.abort();
    await rMo(aborted, { code: "CLI_ABORTED" });
  });
});
