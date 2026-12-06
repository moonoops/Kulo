import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { EnvManager } from "@kulo/env";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import type {
  BrowserRequest, BrowserResult, ComputerUseRequest, ComputerUseResult, HubToEnvControlMessage,
} from "@kulo/protocol";
import { runAgentCli, type AgentCliRunner } from "../packages/env/src/agent-cli.js";
import {
  FlowBrowserService, flowBrowserExecutable, type FlowBrowserDriver,
  type FlowJobState, type FlowSubmitInput,
} from "../packages/env/src/browser.js";
import {
  MainChromeFlowDriver, flowProjectUrl, parseFlowNativeQuote,
  type FlowMainPageState, type FlowMainSession, type FlowNativeQuote,
} from "../packages/env/src/flow-main-driver.js";
import {
  MainChromeFlowSession, downloadFlowMedia, openMainChromeAgentBrowser,
  type MainChromeAgentBrowserConnection,
} from "../packages/env/src/main-chrome.js";
import {
  BROWSER_SESSION_TRANSFERRED_ERROR, TransferredBrowserSessionTombstones,
  evaluateBrowserSessionTransferEligibility,
} from "../packages/hub/src/action-confirmations.js";
import { canSwitchEnvDuringRecovery, resolveComputerEnvBinding } from "../packages/hub/src/env-routing-policy.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  allToolResults, collectContextTools, contentText, createHubFixture, lastUserText,
  reportTurn, sendAndWait, textTurn, toolResults, toolResultText, toolTurn,
  waitForTicketStatus, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { createEnvWsHost, startEnvAgent } from "./helpers/net-ws-harness.js";
import {
  createDeferred, createGate, readJson, registerCleanup, stubEnv, useTempDir, writeFile,
} from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type BReqMsg = Extract<HubToEnvControlMessage, { type: "hub.browser_request" }>;
const PROJ = "https://flow.google.com/project/99b1008e-f835-474c-b3d6-2008cf6a5d71";
const PROJ2 = "https://flow.google.com/project/11111111-1111-1111-1111-111111111111";
const P1 = "https://flow.google.com/project/one";
const MEDIA = "https://flow-content.google/image/633fe37f-3310-4111-8888-123456789012";
const EDITOR = `${PROJ}/edit/633fe37f-3310-4111-8888-123456789013`;
const QUOTE = { credits: 10, outputs: 1, durationSeconds: 5, modelId: "Veo 3.1 Lite" };
const Q5 = "要消耗 5 个点数，开始生成这 1 个视频吗？";
const PREP_OK = { status: "ready", prepared: true, quote: QUOTE, submitted: false };
const NR = "needs_review";
const NL = "needs_login";
const NC = "needs_connection";
const OUT_S = "outside the authorized scope";
const NO_AUTH = "not authorized";
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const wantObj = (w: string | Rec): Rec => (typeof w === "string" ? { status: w } : w);
const mp4Bytes = (size = 32, fill = 0) => {
  const b = Buffer.alloc(size, fill);
  b.write("ftyp", 4);
  return b;
};
const reqOf = (action: "submit" | "prepare", jobId = "job-one", profileRef = "profile-one"): BrowserRequest =>
  ({ action, profileRef, jobId, prompt: "A small quiet forest stream" });
const subReq = (id = "job-one", pf = "profile-one") => reqOf("submit", id, pf);
const prepReq = (id = "job-one", pf = "profile-one") => reqOf("prepare", id, pf);
const upReq = (extra: Rec = {}): BrowserRequest => ({
  action: "upload", profileRef: "profile-one", jobId: "job-one", assetId: "picture-one",
  name: "reference.png", mimeType: "image/png", data: b64("png-image-data"),
  offset: 0, final: true, ...extra,
}) as BrowserRequest;
const tmpShort = (p: string) => {
  const d = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", p));
  registerCleanup(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const nCalls = (fn: unknown) => vi.mocked(fn as (...a: never[]) => unknown).mock.calls.length;
const rej = (p: Promise<unknown>, msg: string | RegExp) => expect(p).rejects.toThrow(msg);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const isObj = async (p: Promise<unknown>, w: string | Rec) => {
  const r = await p;
  expect(r).toMatchObject(wantObj(w));
  return r;
};

afterEach(() => vi.restoreAllMocks());

function mockBrowser() {
  let checked: BrowserResult["status"] = "ready";
  let [completed, failAfter, clicks] = [false, false, 0];
  const driver: FlowBrowserDriver = {
    check: vi.fn(async () => ({ status: checked, profileRef: "" })),
    submit: vi.fn(async (_in, before) => {
      if (checked !== "ready") return { status: checked, profileRef: "" };
      before(P1, ["https://storage.googleapis.com/old.mp4"]);
      clicks++;
      if (failAfter) throw new Error("Lost connection after click");
      return { status: "running", profileRef: "", remoteUrl: P1 };
    }),
    poll: vi.fn(async () => completed
      ? { status: "completed", profileRef: "", mediaUrl: "https://storage.googleapis.com/new.mp4" }
      : { status: "running", profileRef: "" }),
    download: vi.fn(async (_j: FlowJobState, dest: string) => {
      const b = mp4Bytes();
      fs.writeFileSync(dest, b);
      return { name: "result.mp4", mimeType: "video/mp4", size: b.length };
    }),
    close: vi.fn(async () => {}),
  };
  return {
    driver, clicks: () => clicks,
    setChecked: (s: BrowserResult["status"]) => { checked = s; },
    setCompleted: () => { completed = true; },
    failAfterClick: () => { failAfter = true; },
  };
}

function flowFx(opts: { root?: string; now?: () => number } = {}) {
  const root = opts.root ?? useTempDir("kulo-flow-");
  const b = mockBrowser();
  const d = b.driver;
  const factory = vi.fn(async () => d);
  const mk = (o: { now?: () => number } = {}) => {
    const s = new FlowBrowserService({ rootDir: root, driverFactory: factory, ...o });
    registerCleanup(() => s.close());
    return s;
  };
  const svc = mk({ now: opts.now });
  const jobs = () => readJson<{ jobs: Record<string, FlowJobState> }>(root, "jobs.json").jobs;
  const setPrepReady = (q: Rec = QUOTE) => {
    d.prepare = vi.fn(async (_i, before) => {
      before(P1, []);
      return { status: "ready", profileRef: "", prepared: true, quote: q as never };
    });
  };
  const act = (action: BrowserRequest["action"], x: Rec = {}) =>
    ({ action, profileRef: "profile-one", ...x }) as BrowserRequest;
  const ask = async (req: BrowserRequest, w: string | Rec, auth?: () => boolean, s = svc) =>
    (await isObj(s.request(req, auth), w)) as BrowserResult;
  const bad = (req: BrowserRequest, msg: string | RegExp, s = svc) => rej(s.request(req), msg);
  const reopen = async (s = svc) => {
    await s.close();
    return mk();
  };
  const go = (a: BrowserRequest["action"], w: string | Rec, x: Rec = {}, s = svc) => ask(act(a, x), w, undefined, s);
  const pr = (w: string | Rec, id = "job-one", s = svc, auth?: () => boolean) => ask(prepReq(id), w, auth, s);
  const sb = (w: string | Rec, id = "job-one", s = svc, auth?: () => boolean) => ask(subReq(id), w, auth, s);
  return { root, b, d, factory, svc, mk, reopen, jobs, setPrepReady, act, ask, bad, go, pr, sb };
}

function driverFx() {
  const job: FlowJobState & { preparedAt?: number; quote?: FlowNativeQuote } = {
    id: "kulo-job-one", profileRef: "main-chrome", fingerprint: "fixture",
    status: "prepared", baselineUrls: [], updatedAt: 1, uploads: {},
  };
  const state: FlowMainPageState = {
    url: PROJ, promptCount: 1, promptEnabled: true, promptValue: "",
    alwaysConfirm: true, requestMarkers: [], confirmations: [], media: [],
  };
  const calls: Array<{ kind: string; code?: string; input?: unknown }> = [];
  const log = (kind: string, code?: string, input?: unknown) => calls.push({ kind, code, input });
  const n = { send: 0, app: 0, rej: 0, settings: true };
  const hooks: { fill?: () => void; app?: () => void } = {};
  const doSettings = () => {
    if (!n.settings) return false;
    log("click:设置");
    if (!state.alwaysConfirm) {
      state.alwaysConfirm = true;
      log("click:始终 智能体将在生成媒体内容之前征求确认。");
    }
    log("click:保存");
    return true;
  };
  const session = {
    open: vi.fn(async () => ({ status: "ready", tabs: [{ id: 7, url: PROJ }] })),
    check: vi.fn(async () => ({ status: "ready", tabs: [{ id: 7, url: PROJ }] })),
    evaluate: vi.fn(async (_id, code, input) => {
      log("read", code, input);
      return copy(state);
    }),
    run: vi.fn(async (_id, code: string, raw) => {
      log("run", code, raw);
      const inp = raw as Rec | undefined;
      const act = code.match(/kulo-flow:(\w+)/)?.[1];
      if (act === "settings") return doSettings();
      if (act === "wait") return true;
      if (act === "send") {
        const blk = () => state.url !== inp!.url || state.promptCount !== 1 || !state.promptEnabled
          || state.requestMarkers.includes(String(inp!.jobId)) || state.confirmations.some((c) => !c.disabled);
        if (blk() || state.promptValue.trim() || !doSettings()) return { sent: false };
        hooks.fill?.();
        log("fill", undefined, inp!.prompt);
        state.promptValue = String(inp!.prompt);
        if (blk()) return { sent: false };
        log("click:开始生成");
        n.send++;
        state.promptValue = "";
        state.requestMarkers.push(String(inp!.jobId));
        state.confirmations.push({
          ownerJobId: String(inp!.jobId), text: Q5, context: `${Q5}批准 在项目中一律批准 拒绝`,
          approveIndex: state.confirmations.length, checked: false, disabled: false,
        });
        return { sent: true };
      }
      const cards = state.confirmations.filter((c) => c.ownerJobId === inp?.jobId);
      const c = state.url === inp!.url && cards.length === 1
        && state.requestMarkers.filter((id) => id === inp!.jobId).length === 1 ? cards[0] : undefined;
      if (act === "reject") {
        if (!c) return { rejected: false };
        if ((c.checked || c.alwaysApproved) && c.disabled) return { rejected: false, accepted: true };
        if (c.rejected && c.rejectDisabled) return { rejected: true };
        if (c.disabled || c.rejectDisabled || c.checked || c.alwaysApproved || c.rejected) return { rejected: false };
        n.rej++;
        log("click:拒绝");
        Object.assign(c, { rejected: true, rejectDisabled: true, disabled: true });
        return { rejected: true };
      }
      if (act === "approve") {
        if (!c || c.text !== inp!.text || c.context !== inp!.context
          || c.approveIndex !== inp!.approveIndex || c.disabled || c.checked) return { clicked: false };
        hooks.app?.();
        n.app++;
        log("click:批准");
        Object.assign(c, { checked: true, disabled: true, rejectDisabled: true });
        return { clicked: true, confirmed: true };
      }
      throw new Error("Unknown fixed DOM action");
    }),
    navigateProject: vi.fn(async (_id, url) => ({ url })),
    runProjectNavigation: vi.fn(async (_id, _p, code, input) => {
      log("navigate", code, input);
      return { url: EDITOR, value: { opened: true } };
    }),
    download: vi.fn(async () => ({
      status: "completed" as const, file: { name: "output.mp4", mimeType: "video/mp4" as const, size: 128 },
    })),
    close: vi.fn(async () => {}),
  };
  const newDrv = () => new MainChromeFlowDriver(session as unknown as FlowMainSession);
  const driver = newDrv();
  const input: FlowSubmitInput = { job, prompt: "A green leaf in a gentle breeze", modelId: "auto", referencePaths: [] };
  const beforePrepare = vi.fn((remoteUrl: string, baseline: string[]) => {
    log("durable:prepare");
    Object.assign(job, { preparedAt: 10, remoteUrl, baselineUrls: baseline });
  });
  const beforeSubmit = vi.fn(() => {
    log("durable:submit");
    job.submittedAt = 20;
  });
  const prep = async () => {
    const r = await isObj(driver.prepare(input, beforePrepare), { status: "ready", prepared: true, quote: { credits: 5, outputs: 1 } }) as BrowserResult;
    job.quote = r.quote!;
    return r;
  };
  const throwAfterRun = (msg: string, skip = false) => {
    const orig = session.run.getMockImplementation()!;
    if (skip) session.run.mockImplementationOnce(orig);
    session.run.mockImplementationOnce(async (...a) => {
      await orig(...a);
      throw new Error(msg);
    });
  };
  const askD = (d: MainChromeFlowDriver, action: "prepare" | "submit" | "stop", w: string | Rec, cb = beforeSubmit) =>
    isObj(action === "stop" ? d.stop(job) : action === "prepare" ? d.prepare(input, beforePrepare) : d.submit(input, cb), w);
  return {
    job, state, calls, session, driver, newDrv, input, beforePrepare, beforeSubmit, n, hooks, prep, throwAfterRun, askD,
    prepIs: (w: string | Rec, d = driver) => askD(d, "prepare", w),
    subIs: (w: string | Rec, d = driver, cb = beforeSubmit) => askD(d, "submit", w, cb),
    stopIs: (w: string | Rec, d = driver) => askD(d, "stop", w),
    pollIs: (w: string | Rec) => isObj(driver.poll(job), w),
    runs: () => session.run.mock.calls.length, clr: () => session.run.mockClear(),
    nPrep: () => beforePrepare.mock.calls.length, nSub: () => beforeSubmit.mock.calls.length,
    counts: () => [session.run.mock.calls.length, n.send, n.app, n.rej],
  };
}
type DriverFx = ReturnType<typeof driverFx>;
async function preppedFx() {
  const f = driverFx();
  await f.prep();
  return f;
}

function prepStop(stopFn?: FlowBrowserDriver["stop"]) {
  const f = flowFx();
  f.setPrepReady();
  if (stopFn) f.d.stop = stopFn;
  return f.svc.request(prepReq()).then(() => f);
}
async function subStart() {
  const f = flowFx();
  await f.svc.request(subReq());
  return f;
}
function chromeFx(urls: string[] = [P1]) {
  let [disconnected, seq] = [false, 0];
  const mkPage = (init: string) => {
    let url = init;
    const loc = {
      get origin() { return new URL(url).origin; },
      get pathname() { return new URL(url).pathname; },
      get href() { return url; },
      set href(v: string) { url = v; },
    };
    const marker = vi.fn(() => "visible-flow-control");
    const fetch = vi.fn(async () => new Response("unavailable", { status: 404 }));
    const context = vm.createContext({
      location: loc, marker, URL, Blob, Uint8Array, fetch,
      btoa: (v: string) => Buffer.from(v, "binary").toString("base64"),
    });
    return { targetId: `TARGET_${++seq}`, url: () => url, setUrl: (v: string) => { url = v; }, context, fetch, marker };
  };
  let pages = urls.map(mkPage);
  let active = pages[0]!;
  const conn: MainChromeAgentBrowserConnection = {
    request: vi.fn(async (cmd) => {
      if (disconnected) throw new Error("Disconnected: secret-account@example.com");
      if (cmd.action === "tab_list") {
        return { tabs: pages.map((p) => ({ targetId: p.targetId, url: p.url(), title: "private-account@example.com" })) };
      }
      if (cmd.action === "tab_switch") {
        const t = pages.find((p) => p.targetId === cmd.tabId);
        if (!t) throw new Error("tab_gone");
        active = t;
        return { targetId: t.targetId, url: t.url() };
      }
      if (cmd.action === "evaluate") return { result: await vm.runInContext(String(cmd.script), active.context) };
      if (cmd.action === "navigate") {
        active.setUrl(String(cmd.url));
        return { url: active.url() };
      }
      if (cmd.action === "url") return { url: active.url() };
      throw new Error("Unexpected browser action");
    }),
    close: vi.fn(async () => {}),
  };
  return {
    conn, mkPage, get pages() { return pages; },
    setPages: (p: typeof pages) => {
      pages = p;
      active = p[0]!;
    },
    disconnect: () => { disconnected = true; },
  };
}

function mkChromeSession(connectionFactory: () => Promise<MainChromeAgentBrowserConnection>, rootDir = tmpShort("kulo-main-")) {
  const s = new MainChromeFlowSession({ rootDir, connectionFactory });
  registerCleanup(() => s.close());
  return s;
}

async function openChrome(arg?: string[] | ReturnType<typeof chromeFx>) {
  const fx = Array.isArray(arg) ? chromeFx(arg) : (arg ?? chromeFx());
  const factory = vi.fn(async () => fx.conn);
  const session = mkChromeSession(factory);
  await isObj(session.open(), NC);
  await vi.waitFor(async () => expect((await session.check()).status).toBe("ready"));
  const tabs = (await session.check()).tabs;
  const id = tabs[0]!.id;
  const run = (code: string, inp?: unknown) => session.run(id, code, inp);
  const dl = (code: string, out: string, inp?: unknown) => session.download(id, code, out, inp);
  const nav = (proj: string, code: string, inp?: unknown) => session.runProjectNavigation(id, proj, code, inp);
  const wrapReq = (fn: (orig: MainChromeAgentBrowserConnection["request"], cmd: Parameters<MainChromeAgentBrowserConnection["request"]>[0]) => Promise<unknown>) => {
    const r = vi.mocked(fx.conn.request);
    const orig = r.getMockImplementation()!;
    r.mockImplementation((cmd) => fn(orig, cmd));
  };
  return { fx, factory, session, tabs, id, run, dl, nav, wrapReq, badRun: (code: string, msg: string, inp?: unknown) => rej(run(code, inp), msg) };
}

const dispArgs = (id: string, extra: Rec = {}) =>
  ({ command_id: id, title: "t", goal: "g", scope: "s", role: "coder", inherit_browser_session: true, ...extra });
const needTools = (ctx: Parameters<ScriptedFn>[0], ...names: string[]) =>
  names.every((n) => collectContextTools(ctx).has(n)) ? undefined
    : toolTurn("tool_search", { query: names.join(" "), limit: names.length + 1 });
const openDispatch = (cmdId: string, url = "https://example.com"): ScriptedFn => (ctx) =>
  needTools(ctx, "kulo_browser")
  ?? (allToolResults(ctx, "kulo_browser").length === 0 ? toolTurn("kulo_browser", { action: "open", url })
    : allToolResults(ctx, "kulo_dispatch").length === 0 ? toolTurn("kulo_dispatch", dispArgs(cmdId)) : textTurn("ok"));
const workerStep = (action: string, onPrompt?: (p: string) => void): ScriptedFn => (ctx) => {
  const u = ctx.messages.find((m) => m.role === "user");
  if (u) onPrompt?.(contentText(u.content));
  return needTools(ctx, "kulo_browser")
    ?? (allToolResults(ctx, "kulo_browser").length === 0 ? toolTurn("kulo_browser", { action }) : reportTurn("done"));
};

async function handoffHub(opts: {
  root?: string; idleMs?: number; cmdId?: string; openUrl?: string;
  orchestrator?: ScriptedFn; worker?: ScriptedFn;
  profileMode?: "persistent" | "ephemeral" | "auto_connect";
  onNative?: (envId: string, req: ComputerUseRequest, sig?: AbortSignal) => Promise<void> | void;
} = {}) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) === ".env" ? false : exists(f));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
    KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "", KULO_BROWSER_AUTO_CONNECT: "", KULO_COMPUTER_USE: "browser",
  });
  const root = opts.root ?? useTempDir("kulo-bh-");
  const fx = await createHubFixture({
    prefix: "kulo-bh-", enableLocalEnv: true, modelId: "handoff-model",
    orchestrator: opts.orchestrator ?? (opts.cmdId ? openDispatch(opts.cmdId, opts.openUrl) : () => textTurn("unused")),
    worker: opts.worker ?? (() => reportTurn("done")),
    hubInit: { orchestratorBrowserIdleMs: opts.idleMs ?? 5_000 },
    config: { stateDir: path.join(root, "state"), identityDir: path.join(root, "identity"), localEnvRoot: path.join(root, "runtime") },
  });
  const openSessions = new Set<string>();
  const native = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(async (e, r, sig) => {
    await opts.onNative?.(e, r, sig);
    const base = { tool: r.tool, action: r.action, ...("sessionId" in r ? { sessionId: r.sessionId } : {}), platform: process.platform };
    if (r.action === "open") {
      openSessions.add(r.sessionId);
      return { ...base, ok: true, data: { url: r.url, title: "Admin", profileMode: opts.profileMode ?? "persistent", snapshot: '- button "Export" [ref=e1]' } } as ComputerUseResult;
    }
    if (r.action === "close") {
      openSessions.delete(r.sessionId);
      return { ...base, ok: true, data: { closed: true } } as ComputerUseResult;
    }
    const data = r.action === "get-url" ? { url: "https://admin.example.com/dashboard" } : { snapshot: '- button "Export" [ref=e1]' };
    return { ...base, ok: true, data } as ComputerUseResult;
  });
  const doc = () => fx.hub.harness.snapshot(KuloStateDoc, BG);
  const dispatches = async () =>
    allToolResults(await fx.hub.rootConversation.context(BG), "kulo_dispatch").map((m) => JSON.parse(toolResultText(m)) as Rec);
  const sidOf = (action: string, idx = 0) =>
    (native.mock.calls.filter(([, r]) => r.action === action)[idx]![1] as { sessionId: string }).sessionId;
  return {
    root, hub: fx.hub, close: fx.close, native, openSessions, doc, dispatches, sidOf,
    say: async (msg: string) => expect((await sendAndWait(fx.hub, msg)).status).toBe("done"),
    closed: (sid: string) => native.mock.calls.some(([, r]) => r.action === "close" && "sessionId" in r && r.sessionId === sid),
    setExec: async (patch: Rec) => {
      const b = fx.hub.getSettingsView().blocks.executor;
      await fx.hub.updateSettingsBlock("executor", b.revision, { ...b.value, ...patch }, BG);
    },
  };
}

function buildFlowDomHtml(mp4: Buffer) {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body>
<input aria-label="项目标题"><input aria-label="搜索"><div class="messages-list"></div>
<flow-creative-agent-prompt-box><flow-base-prompt-box><div class="base-prompt-box"><div class="prompt-top-row">
<flow-rich-text-editor class="prompt-input"><div class="ProseMirror" role="textbox" contenteditable="true" aria-label="您希望创作什么？"></div></flow-rich-text-editor>
</div></div></flow-base-prompt-box></flow-creative-agent-prompt-box>
<button id="settings" aria-label="设置">设置</button><button id="send">开始生成</button>
<section id="dialog" style="display:none"><h2>智能体设置</h2>
<div id="always" role="radio" aria-label="始终 智能体将在生成媒体内容之前征求确认。" aria-checked="false">始终</div>
<div id="never" role="radio" aria-label="永不 智能体将自动生成媒体内容并消耗点数。" aria-checked="true">永不</div>
<button id="save">保存</button></section>
<style>flow-permission-message,flow-chat-bubble,flow-rich-text-editor,.ProseMirror,[role=radio]{display:block;min-height:24px}</style><script>
const g = (id) => document.getElementById(id); window.approvals = 0;
g('settings').onclick = () => { g('dialog').style.display = 'block'; };
g('always').onclick = () => { g('always').setAttribute('aria-checked','true'); g('never').setAttribute('aria-checked','false'); };
g('save').onclick = () => { g('dialog').style.display = 'none'; };
g('send').onclick = () => {
  const u = document.createElement('div'); u.className = 'message-row user-row';
  u.textContent = document.querySelector('.ProseMirror').innerText;
  const a = document.createElement('div'); a.className = 'agent-row message-row';
  a.innerHTML = '<flow-chat-bubble><div class="agent-bubble"><div class="agent-message-content"><p>Veo 3.1 Lite 4s</p>' +
    '<flow-permission-message><p class="title">${Q5}</p><div role="radiogroup" aria-label="权限选项">' +
    '<div role="radio" aria-label="批准" aria-checked="false" aria-disabled="false">批准</div>' +
    '<div role="radio" aria-label="在项目中一律批准" aria-checked="false" aria-disabled="false">在项目中一律批准</div>' +
    '<div role="radio" aria-label="拒绝" aria-checked="false" aria-disabled="false">拒绝</div></div></flow-permission-message></div></div></flow-chat-bubble>';
  document.querySelector('.messages-list').append(u, a); document.querySelector('.ProseMirror').textContent = '';
  for (const r of a.querySelectorAll('[role=radio]')) r.onclick = () => {
    const ch = r.getAttribute('aria-label'); if (ch !== '批准' && ch !== '拒绝') throw new Error('bad');
    r.setAttribute('aria-checked', 'true');
    for (const x of a.querySelectorAll('[role=radio]')) x.setAttribute('aria-disabled', 'true');
    if (ch === '拒绝') { window.rejections = (window.rejections || 0) + 1; return; }
    window.approvals++; const l = document.createElement('flow-a2ui-multiple-choice');
    l.innerHTML = '<div role="group" aria-label="媒体选项库"><flow-a2ui-video-option>' +
      '<div class="video-container clickable" role="button" aria-label="在编辑器中打开视频">' +
      '<img class="video-thumbnail" width="64" height="64" src="${MEDIA}?fixture-signature=private">' +
      '</div></flow-a2ui-video-option></div>';
    a.querySelector('.agent-message-content').append(l);
    l.querySelector('[role=button]').onclick = () => {
      history.pushState({}, '', '${EDITOR}');
      document.body.innerHTML = '<p>总时长：00:04:00</p><canvas width="100" height="100"></canvas>' +
        '<button aria-label="下载媒体内容" aria-haspopup="menu">下载媒体内容</button><div role="menu" hidden>' +
        '<flow-menu-item><button role="menuitem"><span class="item-text">720p 原始尺寸</span></button></flow-menu-item>' +
        '<flow-menu-item><button role="menuitem"><span class="item-text">4K 已高清重塑 · 消耗50个点数</span></button></flow-menu-item></div>';
      document.querySelector('[aria-label="下载媒体内容"]').onclick = () => { document.querySelector('[role=menu]').hidden = false; };
      const it = document.querySelectorAll('[role=menuitem]');
      it[0].onclick = () => {
        const k = document.createElement('a'); k.download = 'owned-result.mp4';
        k.href = URL.createObjectURL(new Blob([new Uint8Array(${JSON.stringify([...mp4])})], { type: 'video/mp4' }));
        document.body.append(k); k.click();
      };
      it[1].onclick = () => { window.paidUpscales = (window.paidUpscales || 0) + 1; };
    };
  };
};</script></body></html>`;
}

describe("Flow browser workflow & Env control", () => {
  it("uses main Chrome as sole connector, ignores retired markers, validates takeover & passive checks", async () => {
    const root = useTempDir("kulo-flow-");
    const b1 = mockBrowser();
    b1.setChecked(NL);
    const spy = vi.spyOn(MainChromeFlowDriver, "open").mockResolvedValue(b1.driver as MainChromeFlowDriver);
    const s1 = new FlowBrowserService({ rootDir: root, platform: "darwin", executablePath: "/mock/Chrome" });
    const r1 = (action: "open" | "check", x: Rec = {}) => s1.request({ action, profileRef: "connection-one", ...x } as BrowserRequest);
    await isObj(r1("open"), NL);
    await isObj(r1("check", { takeover: true }), NL);
    b1.setChecked("ready");
    await isObj(r1("check"), "ready");
    expect(spy).toHaveBeenCalledExactlyOnceWith(path.join(root, "connections/connection-one"));
    eq([nCalls(b1.driver.close), nCalls(b1.driver.submit), fs.existsSync(path.join(root, "profiles"))], [0, 0, false]);
    await s1.close();
    expect(b1.driver.close).toHaveBeenCalledTimes(1);
    const f2 = flowFx();
    const [marker, lock, origM] = [path.join(f2.root, "login-profile-one.json"), path.join(f2.root, "profiles/profile-one/SingletonLock"), JSON.stringify({ pid: process.pid })];
    writeFile(marker, origM);
    writeFile(lock, "still-occupied");
    await f2.go("open", "ready");
    await f2.go("check", "ready", { takeover: true });
    expect(f2.factory).toHaveBeenCalledExactlyOnceWith(path.join(f2.root, "connections/profile-one"));
    await f2.svc.close();
    eq([fs.readFileSync(marker, "utf8"), fs.readFileSync(lock, "utf8")], [origM, "still-occupied"]);
    const f3 = flowFx();
    await f3.svc.request(subReq());
    await f3.go("open", "ready");
    await f3.go("check", "ready", { takeover: true });
    await f3.sb({ status: "running", submitted: true });
    for (const bad of [f3.act("check", { takeover: "true" }), { ...subReq(), takeover: true } as never]) await f3.bad(bad, "takeover");
    eq([f3.factory.mock.calls.length, nCalls(f3.d.submit), nCalls(f3.d.close)], [1, 1, 0]);
    const f4 = flowFx();
    f4.b.setChecked(NL);
    let conn = false;
    f4.d.open = vi.fn(async () => {
      if (conn) f4.b.setChecked("ready");
      return f4.d.check();
    });
    await f4.go("check", NL);
    expect(f4.d.open).not.toHaveBeenCalled();
    await f4.go("open", NL);
    await f4.go("check", NL);
    expect(f4.d.open).toHaveBeenCalledTimes(1);
    conn = true;
    await f4.go("open", "ready");
    await f4.go("check", "ready");
    eq([nCalls(f4.d.open), nCalls(f4.d.close)], [2, 0]);
  });

  it.each(["prepare", "submit"] as const)("persists manual approval during %s and polls without extra paid click", async (action) => {
    let now = 1000;
    const f = flowFx({ now: () => now });
    f.setPrepReady();
    await f.svc.request(prepReq());
    now = 2000;
    const obs = vi.fn(async () => ({ status: "running" as const, profileRef: "", remoteUrl: P1, submitted: true, quote: QUOTE }));
    f.d[action] = obs;
    await f.ask(reqOf(action), { status: "running", submitted: true, remoteId: "job-one" });
    expect(f.jobs()["job-one"]).toMatchObject({ status: "running", preparedAt: 1000, submittedAt: 2000, remoteMayBeRunning: true, remoteUrl: P1 });
    await f.go("poll", { status: "running", submitted: true }, { jobId: "job-one" });
    const re = await f.reopen();
    await f.sb({ status: "running", submitted: true }, "job-one", re);
    f.b.setCompleted();
    await f.go("poll", { status: "completed", submitted: true }, { jobId: "job-one" }, re);
    eq([obs.mock.calls.length, nCalls(f.d.poll), f.b.clicks()], [1, 2, 0]);
  });

  it("handles durable preparation reservations, quote validation, lost receipts & auth fences", async () => {
    const prepRestart = async (p1: () => BrowserResult, p2: () => BrowserResult, w1: Rec, w2: Rec) => {
      const f = flowFx();
      let [resv, first] = [0, true];
      f.d.prepare = vi.fn(async (i, before) => {
        if (i.job.preparedAt === undefined) {
          before(P1, []);
          resv++;
        }
        return first ? p1() : p2();
      });
      await f.pr(w1);
      const j1 = f.jobs()["job-one"];
      first = false;
      const re = await f.reopen();
      await f.pr(w2, "job-one", re);
      return { f, re, j1, resv: () => resv };
    };
    let sends = 0;
    const c1 = await prepRestart(
      () => ({ status: NR, profileRef: "", preparationSent: false }),
      () => ({ status: "ready", profileRef: "", preparationSent: true, prepared: true, quote: (sends++, QUOTE) }),
      { status: NR, preparationSent: false, prepared: false, submitted: false }, PREP_OK,
    );
    eq([c1.j1?.preparedAt, c1.j1?.quote], [undefined, undefined]);
    await c1.f.sb({ status: "running", submitted: true }, "job-one", c1.re);
    eq([c1.resv(), sends, c1.f.b.clicks()], [2, 1, 1]);
    const c2 = await prepRestart(
      () => { throw new Error("Unknown result after send"); },
      () => ({ status: NR, profileRef: "", preparationSent: false }),
      { status: NR, submitted: false }, { status: NR, submitted: false },
    );
    await c2.f.pr({ status: NR, submitted: false }, "job-one", c2.re);
    eq([typeof c2.f.jobs()["job-one"]?.preparedAt, c2.resv(), c2.f.b.clicks()], ["number", 1, 0]);
    const f = flowFx();
    f.d.prepare = vi.fn(async (i, before) => {
      if (i.job.preparedAt === undefined) {
        before(P1, ["https://storage.googleapis.com/old.mp4"]);
        eq([typeof f.jobs()[i.job.id]?.preparedAt, f.jobs()[i.job.id]?.submittedAt], ["number", undefined]);
      }
      return { status: "ready", profileRef: "", prepared: true, quote: QUOTE };
    });
    await f.pr(PREP_OK);
    await f.pr(PREP_OK);
    eq(nCalls(f.d.submit), 0);
    const re3 = await f.reopen();
    await f.pr(PREP_OK, "job-one", re3);
    await f.sb({ status: "running", submitted: true }, "job-one", re3);
    eq(vi.mocked(f.d.submit).mock.calls[0]![0].job.quote, QUOTE);
    await f.sb({ status: "running", submitted: true }, "job-one", re3);
    await f.pr({ status: "running", submitted: true }, "job-one", re3);
    eq([f.b.clicks(), nCalls(f.d.prepare)], [1, 3]);
    const c4 = await prepRestart(
      () => { throw new Error("Receipt lost"); },
      () => ({ status: "ready", profileRef: "", prepared: true, quote: QUOTE }),
      { status: NR, submitted: false }, PREP_OK,
    );
    eq([c4.resv(), c4.f.b.clicks()], [1, 0]);
    for (const badQ of [
      { credits: -1, outputs: 1 }, { credits: NaN, outputs: 1 },
      { credits: 10, outputs: 2 }, { credits: 10, outputs: 1, durationSeconds: Infinity },
    ]) {
      const fq = flowFx();
      fq.setPrepReady(badQ);
      const r = await fq.pr({ status: NR, prepared: false, submitted: false });
      eq([r.quote, fq.jobs()["job-one"]?.quote, fq.b.clicks()], [undefined, undefined, 0]);
    }
    const fNoCb = flowFx();
    fNoCb.d.prepare = vi.fn(async () => ({ status: "ready", profileRef: "", prepared: true, quote: QUOTE }));
    await fNoCb.pr({ status: NR, prepared: false, submitted: false });
    for (const mode of ["prepare", "submit"] as const) {
      const fa = flowFx();
      let [active, afterCb] = [true, 0];
      fa.d[mode] = vi.fn(async (_i, before) => {
        active = false;
        before(P1, []);
        afterCb++;
        return mode === "prepare" ? { status: "ready", profileRef: "", prepared: true, quote: QUOTE } : { status: "running", profileRef: "" };
      });
      await fa.ask(reqOf(mode), { status: NR, submitted: false }, () => active);
      const j = fa.jobs()["job-one"];
      eq([mode === "prepare" ? j?.preparedAt : j?.submittedAt, afterCb, fa.b.clicks()], [undefined, 0, 0]);
    }
  });

  it("handles stop semantics, submit serialization, chunk replay & bounded download/read", async () => {
    const f1 = await prepStop();
    await f1.go("stop", { status: "stopped", submitted: false }, { jobId: "job-one" });
    await f1.pr({ status: "stopped", submitted: false });
    await f1.sb({ status: "stopped", submitted: false });
    eq([nCalls(f1.d.prepare), nCalls(f1.d.submit), nCalls(f1.d.close)], [1, 0, 0]);
    let cardReady = false;
    const f2 = await prepStop(vi.fn(async (j) => ({ status: cardReady ? "stopped" : NR, profileRef: j.profileRef, jobId: j.id, submitted: false })));
    await f2.go("stop", { status: "stopped", submitted: false, message: expect.stringContaining("仍待核对") }, { jobId: "job-one" });
    await f2.pr({ status: NR, submitted: false }, "second-job");
    cardReady = true;
    await f2.go("check", "ready");
    expect(f2.jobs()["job-one"]).toMatchObject({ status: "stopped", remoteMayBeRunning: false });
    expect(vi.mocked(f2.d.stop!).mock.calls.every(([j]) => j.id === "job-one")).toBe(true);
    await f2.pr({ status: "ready", submitted: false }, "second-job");
    const f3 = await prepStop();
    f3.d.stop = vi.fn(async (j) => {
      expect(f3.jobs()[j.id]).toMatchObject({ status: "stopped", remoteMayBeRunning: true });
      return { status: "stopped", profileRef: j.profileRef, jobId: j.id, submitted: false };
    });
    await f3.go("stop", { status: "stopped", submitted: false }, { jobId: "job-one" });
    await f3.pr({ status: "ready", submitted: false }, "second-job");
    const f4 = await prepStop(vi.fn(async () => ({ status: "running", profileRef: "", submitted: true, remoteUrl: P1 })));
    await f4.go("stop", { status: "stopped", submitted: true }, { jobId: "job-one" });
    await f4.go("check", NR);
    f4.b.setCompleted();
    await f4.go("check", "ready");
    expect(f4.jobs()["job-one"]).toMatchObject({ status: "stopped", remoteMayBeRunning: false });
    eq([typeof f4.jobs()["job-one"]?.submittedAt, nCalls(f4.d.stop), f4.b.clicks()], ["number", 1, 0]);
    const f5 = flowFx();
    f5.b.failAfterClick();
    await f5.sb({ status: NR, submitted: true });
    const re5 = await f5.reopen();
    await f5.sb({ status: NR, jobId: "job-one", submitted: true }, "job-one", re5);
    expect(f5.d.submit).toHaveBeenCalledTimes(1);
    await f5.bad({ ...subReq(), prompt: "A different request" } as BrowserRequest, "another request", re5);
    const f6 = flowFx();
    await f6.sb("running", "first");
    await f6.sb({ status: NR, submitted: false }, "second");
    await f6.ask(subReq("third", "other-profile"), "running");
    await f6.bad({ action: "poll", profileRef: "other-profile", jobId: "first" }, "different browser");
    const f7 = flowFx();
    await f7.ask(upReq(), { offset: 14 });
    await f7.ask(upReq(), { offset: 14 });
    await f7.ask({ ...subReq(), referenceIds: ["picture-one"] } as BrowserRequest, "running");
    const refPath = vi.mocked(f7.d.submit).mock.calls[0]![0].referencePaths[0]!;
    eq([refPath, fs.readFileSync(refPath, "utf8")], [path.join(f7.root, "jobs/profile-one/job-one/picture-one.png"), "png-image-data"]);
    await f7.bad(upReq({ data: b64(Buffer.alloc((1 << 20) + 1)) }), "upload chunk");
    await f7.bad({ action: "check", profileRef: "../cookies" }, "profile");
    const f8 = flowFx();
    await f8.svc.request(upReq({ data: b64("first"), final: false }));
    await f8.svc.close();
    fs.appendFileSync(path.join(f8.root, "jobs/profile-one/job-one/picture-one.png"), "second");
    const re8 = f8.mk();
    await f8.ask(upReq({ data: b64("second"), offset: 5 }), { offset: 11 }, undefined, re8);
    await f8.ask({ ...subReq(), referenceIds: ["picture-one"] } as BrowserRequest, "running", undefined, re8);
    const f9 = flowFx();
    f9.b.setChecked(NR);
    const u9 = upReq({ assetId: "reference-one", data: b64("unchanged-reference") });
    const r9 = { ...subReq(), referenceIds: ["reference-one"] } as BrowserRequest;
    await f9.svc.request(u9);
    await f9.ask(r9, { status: NR, submitted: false });
    for (const [patch, msg] of [
      [{ data: b64("modified-reference!") }, "offset"],
      [{ data: b64("unchanged") }, "content changed"],
      [{ assetId: "new-reference" }, "identity changed"],
    ] as const) await f9.bad({ ...u9, ...patch } as BrowserRequest, msg);
    f9.b.setChecked("ready");
    await f9.ask(u9, { status: "ready", submitted: false });
    await f9.ask(r9, { status: "running", submitted: true });
    await f9.bad(u9, "cannot change after submission");
    expect(f9.b.clicks()).toBe(1);
    const f10 = await subStart();
    f10.b.setCompleted();
    await f10.go("poll", "completed", { jobId: "job-one" });
    const dl = await f10.svc.request(f10.act("download", { jobId: "job-one" }));
    expect(dl.file).toMatchObject({ name: "result.mp4", mimeType: "video/mp4", size: 32 });
    expect(JSON.stringify(dl)).not.toContain(f10.root);
    const rd = await f10.svc.request(f10.act("read", { jobId: "job-one", offset: 0, length: 12 }));
    expect(Buffer.from(rd.data!, "base64").toString("ascii", 4, 8)).toBe("ftyp");
    await f10.bad(f10.act("read", { jobId: "job-one", offset: 0, length: (1 << 20) + 1 }), "range");
    const f11 = await subStart();
    f11.d.download = vi.fn(async () => null);
    f11.b.setCompleted();
    await f11.go("download", { status: NR, submitted: true, remoteId: "job-one" }, { jobId: "job-one" });
    const f12 = await subStart();
    await f12.go("stop", { status: "stopped", message: expect.stringContaining("可能仍在继续") }, { jobId: "job-one" });
    await f12.sb(NR, "other-job");
    await f12.go("check", NR);
    f12.b.setCompleted();
    await f12.go("check", "ready");
    await f12.go("poll", { status: "stopped", submitted: true }, { jobId: "job-one" });
    expect(f12.jobs()["job-one"]).toMatchObject({ status: "stopped", remoteMayBeRunning: false });
    await f12.sb({ status: "running", submitted: true }, "new-job");
    const f13 = await subStart();
    await f13.svc.request(f13.act("stop", { jobId: "job-one" }));
    f13.b.setCompleted();
    await f13.sb("running", "new-job");
    eq(vi.mocked(f13.d.submit).mock.calls.map(([i]) => i.job.id), ["job-one", "new-job"]);
  });

  it("routes Flow control over local and authenticated remote Env agents with isolation", async () => {
    const root = useTempDir("kulo-flow-env-");
    const locSvc = new FlowBrowserService({ rootDir: path.join(root, "private-browser"), driverFactory: async () => mockBrowser().driver });
    const locMgr = new EnvManager({ localRootDir: path.join(root, "env"), browserService: locSvc });
    await locMgr.start();
    registerCleanup(() => locMgr.close());
    expect(locMgr.getEnvDescriptor("local")?.capabilities).toContain("flow-browser");
    await isObj(locMgr.requestBrowser("local", { action: "check", profileRef: "profile-one" }), "ready");
    await rej(locMgr.authorizeProjectDirectory("local", { projectId: "cookie", path: locSvc.rootDir, operationId: "cookie" }), "protected");
    const remB = mockBrowser();
    remB.setChecked(NL);
    const h1 = await createEnvWsHost({ device: "dev-tok" });
    await startEnvAgent({
      hubUrl: h1.url, envId: "device", authToken: "dev-tok", rootDir: path.join(root, "rem-env"), reconnect: false,
      browserService: new FlowBrowserService({ rootDir: path.join(root, "rem-browser"), driverFactory: async () => remB.driver }),
    });
    const rb = (r: BrowserRequest) => h1.manager.requestBrowser("device", r);
    await isObj(rb({ action: "open", profileRef: "profile-one" }), { status: NL, profileRef: "profile-one" });
    await isObj(rb({ action: "check", profileRef: "profile-one" }), NL);
    await rej(rb({ action: "check", profileRef: "profile-one", takeover: "true" } as never), "takeover");
    remB.setChecked("ready");
    await isObj(rb({ action: "check", profileRef: "profile-one", takeover: true }), "ready");
    eq([nCalls(remB.driver.close), nCalls(remB.driver.submit)], [0, 0]);
    await isObj(rb(subReq()), { status: "running", submitted: true });
    const h2 = await createEnvWsHost({ first: "first-tok", second: "second-tok", device: "real-tok" });
    await expect(h2.connect("device", "wrong-tok")).rejects.toThrow();
    await rej(h2.manager.requestBrowser("device", { action: "check", profileRef: "one" }), "offline");
    const [c1, c2] = [await h2.connect("first", "first-tok"), await h2.connect("second", "second-tok")];
    const m1 = c1.mark();
    const resp = h2.manager.requestBrowser("first", { action: "check", profileRef: "one" });
    const req = await c1.waitForJson<BReqMsg>((m) => m.type === "hub.browser_request", { after: m1 });
    let settled = false;
    void resp.then(() => { settled = true; }, () => { settled = true; });
    c2.send({ type: "env.browser_result", requestId: req.requestId, result: { status: "ready", profileRef: "one" } });
    await new Promise((r) => setTimeout(r, 15));
    expect(settled).toBe(false);
    c1.send({ type: "env.browser_result", requestId: req.requestId, result: { status: "ready", profileRef: "wrong-profile" } });
    await rej(resp, "Invalid Flow browser response");
    const m2 = c1.mark();
    const waitRej = rej(h2.manager.requestBrowser("first", subReq()), "disconnected");
    await c1.waitForJson((m) => m.type === "hub.browser_request", { after: m2 });
    await c1.close();
    await waitRej;
  });
});

describe("main Chrome Flow native quote & fixed driver", () => {
  it("parses exact native quotes and validates Flow project URLs", () => {
    eq([
      parseFlowNativeQuote(Q5), parseFlowNativeQuote(Q5.replace("5", "0")),
      parseFlowNativeQuote("大概需要5点数，4秒视频"), parseFlowNativeQuote(`${Q5}${Q5.replace("5", "8")}`),
      flowProjectUrl(`${PROJ}?source=fixture`),
    ], [{ credits: 5, outputs: 1 }, { credits: 0, outputs: 1 }, undefined, undefined, PROJ]);
    for (const u of [
      "https://flow.google.com/about",
      "https://flow.google.com.evil.example/project/99b1008e-f835-474c-b3d6-2008cf6a5d71",
      PROJ.replace("https:", "http:"), PROJ.replace("https://", "https://u:p@"), PROJ.replace("/project/", ":444/project/"),
    ]) expect(flowProjectUrl(u)).toBeUndefined();
  });

  it.skipIf(!flowBrowserExecutable())("runs observed native DOM through agent-browser with intercepted network", async () => {
    const dir = tmpShort("kulo-flow-dom-");
    const dl = path.join(dir, "downloads");
    fs.mkdirSync(dl, { recursive: true });
    const mp4 = mp4Bytes();
    const cfg = path.join(dir, "config.json");
    writeFile(cfg, "{}");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, TMPDIR: dir, TMP: dir, TEMP: dir,
      SystemRoot: process.env.SystemRoot, AGENT_BROWSER_SOCKET_DIR: dir, AGENT_BROWSER_DOWNLOAD_PATH: dl, AGENT_BROWSER_NO_VERSION_CHECK: "1",
    };
    const cli = async (args: string[], input?: string) => {
      const r = await runAgentCli({
        tool: "agent-browser", args: ["--json", "--session", "fixture", "--config", cfg, ...args], cwd: dir, env, input, timeoutMs: 20_000,
      }) as { success: boolean; data: Rec; error?: string };
      if (!r.success) throw new Error(`Fixture CLI failed: ${r.error}`);
      return r.data;
    };
    let obs: { session: MainChromeFlowSession; id: number } | undefined;
    const ev = async (code: string, inp?: unknown) => obs
      ? obs.session.evaluate(obs.id, code, inp)
      : (await cli(["eval", "--stdin"], `(async()=>{const input=${JSON.stringify(inp ?? null)};return await(${code})(input);})()`)).result;
    try {
      await cli(["--executable-path", flowBrowserExecutable()!, "--download-path", dl, "open"]);
      await cli(["network", "route", "*", "--body", "{}"]);
      await cli(["open", PROJ]);
      await ev("(h)=>{document.open();document.write(h);document.close();return true;}", buildFlowDomHtml(mp4));
      const cdpUrl = String((await cli(["get", "cdp-url"])).cdpUrl);
      expect(cdpUrl).toMatch(/^ws:\/\/127\.0\.0\.1:/);
      const session = new MainChromeFlowSession({
        rootDir: dir,
        runner: async (inv) => {
          const args = [...inv.args];
          const at = args.indexOf("--auto-connect");
          if (at >= 0) args.splice(at, 1, "--cdp", cdpUrl);
          return runAgentCli({ ...inv, args, env: { ...inv.env, HOME: dir, USERPROFILE: dir } });
        },
      });
      await session.open();
      await vi.waitFor(async () => expect((await session.check()).status).toBe("ready"));
      obs = { session, id: (await session.check()).tabs[0]!.id };
      expect((await cli(["tab", "list"])).tabs).toHaveLength(1);
      const [st, f] = [driverFx(), driverFx()];
      st.job.id = "kulo-stopped-job";
      const drv = new MainChromeFlowDriver(session);
      await isObj(drv.check(), "ready");
      await isObj(drv.prepare(st.input, st.beforePrepare), { status: "ready", prepared: true });
      st.job.status = "stopped";
      await isObj(drv.stop(st.job), { status: "stopped", submitted: false });
      await isObj(drv.stop(st.job), { status: "stopped", submitted: false });
      expect(await ev("()=>window.rejections")).toBe(1);
      const prepped = await isObj(drv.prepare(f.input, f.beforePrepare), { status: "ready", prepared: true, quote: { credits: 5, outputs: 1 } }) as BrowserResult;
      f.job.quote = prepped.quote;
      await isObj(drv.submit(f.input, f.beforeSubmit), "running");
      await isObj(drv.submit(f.input, f.beforeSubmit), "running");
      eq([await ev("()=>window.approvals"), f.nSub()], [1, 1]);
      await isObj(drv.poll(f.job), { status: "completed", mediaUrl: MEDIA });
      const origU = await ev('()=>{const r=document.querySelectorAll(".user-row");return r[r.length-1].innerText;}');
      await ev('()=>{const r=document.querySelectorAll(".user-row");r[r.length-1].textContent="unrelated";}');
      await isObj(drv.poll(f.job), NR);
      await ev('(t)=>{const r=document.querySelectorAll(".user-row");r[r.length-1].textContent=t;}', origU);
      f.job.mediaUrl = MEDIA;
      const dest = path.join(dir, "output.mp4");
      await isObj(drv.download(f.job, dest), { name: `flow-${f.job.id}.mp4`, mimeType: "video/mp4", size: mp4.length });
      eq([fs.readFileSync(dest), await ev("()=>window.paidUpscales||0"), await ev("()=>window.approvals")], [mp4, 0, 1]);
      await drv.close();
      obs = undefined;
      expect((await cli(["tab", "list"])).tabs).toEqual(expect.arrayContaining([expect.objectContaining({ url: EDITOR })]));
    } finally {
      await cli(["close"]);
    }
  }, 60_000);

  it("enforces fixed driver prepare, approve, always-confirm, recovery, stop & download safety", async () => {
    const f0 = driverFx();
    f0.session.check.mockResolvedValue({ status: NC, tabs: [] });
    await isObj(f0.driver.check(), NL);
    expect(f0.session.open).not.toHaveBeenCalled();
    f0.session.open.mockImplementation(async () => {
      f0.session.check.mockResolvedValue({ status: "ready", tabs: [{ id: 7, url: PROJ }] });
      return { status: "ready", tabs: [{ id: 7, url: PROJ }] };
    });
    await isObj(f0.driver.open(), "ready");
    f0.session.check.mockResolvedValue({ status: NC, tabs: [] });
    await isObj(f0.driver.check(), NL);
    await isObj(f0.driver.open(), "ready");
    expect(f0.session.open).toHaveBeenCalledTimes(2);
    const f1 = driverFx();
    f1.state.media.push({ url: MEDIA });
    f1.hooks.fill = () => expect(f1.beforePrepare).toHaveBeenCalledTimes(1);
    await f1.prep();
    eq([f1.job.baselineUrls, f1.n.send, f1.n.app, f1.nSub()], [[MEDIA], 1, 0, 0]);
    const filled = f1.calls.find((c) => c.kind === "fill")!.input as string;
    expect(filled).toContain(`[Kulo job:${f1.job.id}]`);
    expect(filled).toContain("仅为本任务生成 1 个视频");
    for (const op of f1.calls.filter((c) => c.code)) {
      expect(op.code).not.toContain(f1.input.prompt);
      expect(op.code).not.toContain(f1.job.id);
    }
    f1.beforePrepare.mockClear();
    await f1.prep();
    eq([f1.nPrep(), f1.n.send, f1.n.app], [0, 1, 0]);
    f1.state.requestMarkers = [];
    f1.state.confirmations = [];
    await f1.prepIs(NR);
    expect(f1.n.send).toBe(1);
    const checkMut = async (
      kind: "prep" | "sub" | "stop",
      muts: Array<(f: DriverFx, c: FlowMainPageState["confirmations"][number]) => unknown>,
      nPre = 0,
    ) => {
      for (const mut of muts) {
        const f = kind === "prep" ? driverFx() : await preppedFx();
        mut(f, f.state.confirmations[0]!);
        f.clr();
        const before = [f.n.send, f.n.app, f.n.rej];
        await (kind === "prep" ? f.prepIs(NR) : kind === "sub" ? f.subIs(NR) : f.stopIs(NR));
        eq([kind === "prep" ? f.nPrep() : kind === "sub" ? f.nSub() : f.runs(), f.n.send, f.n.app, f.n.rej], [kind === "prep" ? nPre : 0, ...before]);
      }
    };
    const [mutSettings]: Array<(f: DriverFx) => unknown> = [(f) => (f.n.settings = false)];
    await checkMut("prep", [mutSettings], 1);
    await checkMut("prep", [
      (f) => (f.state.promptValue = "A user draft"),
      (f) => (f.state.promptCount = 2),
      (f) => (f.state.confirmations = [{ text: Q5, context: "", approveIndex: 0, checked: false, disabled: false }]),
      (f) => (f.input.referencePaths = ["/private/reference.png"]),
      (f) => (f.input.modelId = "Veo 3.1 Lite"),
      (f) => (f.input.durationSeconds = 4),
    ]);
    const f2 = driverFx();
    f2.state.alwaysConfirm = false;
    await f2.prep();
    expect(f2.state.alwaysConfirm).toBe(true);
    f2.state.alwaysConfirm = false;
    f2.hooks.app = () => expect(f2.beforeSubmit).toHaveBeenCalledTimes(1);
    await f2.subIs({ status: "running", submitted: true });
    eq([f2.state.alwaysConfirm, f2.n.send, f2.n.app, f2.calls.filter((c) => c.kind.startsWith("click:始终 ")).length], [true, 1, 1, 2]);
    eq(f2.calls.filter((c) => ["click:开始生成", "click:批准", "click:在项目中一律批准"].includes(c.kind)).map((c) => c.kind), ["click:开始生成", "click:批准"]);
    const afterSub = f2.calls.slice(f2.calls.findIndex((c) => c.kind === "durable:submit"));
    eq(afterSub.filter((c) => c.kind.startsWith("click:")).map((c) => c.kind), ["click:批准"]);
    f2.beforeSubmit.mockClear();
    await f2.subIs("running");
    eq([f2.nSub(), f2.n.app], [0, 1]);
    await checkMut("sub", [
      (_f, c) => (c.ownerJobId = "different-job"),
      (_f, c) => (c.text = Q5.replace("1 个", "2 个")),
      (_f, c) => (c.text = Q5.replace("5 个", "10 个")),
      (f) => (f.input.durationSeconds = 4),
      (f) => (f.input.modelId = "veo-3.1-lite"),
      (f, c) => f.state.confirmations.push(copy(c)),
      (f) => f.state.requestMarkers.push(f.job.id),
      mutSettings,
    ]);
    const fMut = await preppedFx();
    const mutCb = vi.fn(() => {
      fMut.job.submittedAt = 20;
      fMut.state.confirmations[0]!.text = Q5.replace("5 个", "20 个");
    });
    await fMut.subIs(NR, fMut.driver, mutCb);
    await fMut.subIs(NR, fMut.driver, mutCb);
    eq([mutCb.mock.calls.length, fMut.n.app, fMut.n.send], [1, 0, 1]);
    const fRev = await preppedFx();
    await rej(fRev.driver.submit(fRev.input, () => { throw new Error("revoked"); }), "revoked");
    expect(fRev.n.app).toBe(0);
    const fUncS = driverFx();
    fUncS.throwAfterRun("connection lost after send");
    await rej(fUncS.driver.prepare(fUncS.input, fUncS.beforePrepare), "connection lost after send");
    await fUncS.prepIs({ status: "ready", prepared: true }, fUncS.newDrv());
    eq([Boolean(fUncS.job.preparedAt), fUncS.n.send, fUncS.n.app, fUncS.nPrep()], [true, 1, 0, 1]);
    const fRel = driverFx();
    fRel.n.settings = false;
    await fRel.prepIs({ status: NR, preparationSent: false });
    eq([fRel.n.send, Boolean(fRel.job.preparedAt)], [0, true]);
    delete fRel.job.preparedAt;
    delete fRel.job.quote;
    fRel.n.settings = true;
    await fRel.prep();
    await fRel.subIs("running");
    eq([fRel.n.send, fRel.n.app], [1, 1]);
    const fRpc = driverFx();
    fRpc.session.run.mockRejectedValueOnce(new Error("unknown RPC failure"));
    await rej(fRpc.driver.prepare(fRpc.input, fRpc.beforePrepare), "unknown RPC failure");
    const rRpc = await fRpc.newDrv().prepare(fRpc.input, fRpc.beforePrepare);
    eq([rRpc.status, rRpc.preparationSent, fRpc.n.send], [NR, undefined, 0]);
    const fObs = await preppedFx();
    Object.assign(fObs.state.confirmations[0]!, { checked: true, disabled: true });
    fObs.clr();
    fObs.beforePrepare.mockClear();
    await fObs.prepIs({ status: "running", submitted: true, quote: { credits: 5, outputs: 1 } });
    eq([fObs.runs(), fObs.nPrep(), fObs.n.app, fObs.n.send], [0, 0, 0, 1]);
    const fUncA = await preppedFx();
    fUncA.throwAfterRun("connection lost after approval", true);
    await rej(fUncA.driver.submit(fUncA.input, fUncA.beforeSubmit), "connection lost after approval");
    fUncA.clr();
    await fUncA.subIs("running", fUncA.newDrv());
    eq([fUncA.runs(), fUncA.n.app, fUncA.nSub()], [0, 1, 1]);
    const fStop = await preppedFx();
    fStop.job.status = "stopped";
    await fStop.prepIs(NR);
    await fStop.subIs(NR);
    await fStop.stopIs({ status: "stopped", submitted: false, remoteUrl: PROJ });
    fStop.clr();
    await fStop.stopIs("stopped");
    eq([fStop.runs(), fStop.n.rej, fStop.n.app, fStop.n.send], [0, 1, 0, 1]);
    for (const ch of ["single", "always"] as const) {
      const f = await preppedFx();
      if (ch === "single") await f.driver.submit(f.input, f.beforeSubmit);
      else Object.assign(f.state.confirmations[0]!, { alwaysApproved: true, disabled: true });
      f.clr();
      await f.stopIs({ status: "running", submitted: true, remoteUrl: PROJ });
      eq([f.runs(), f.n.rej, f.n.app], [0, 0, ch === "single" ? 1 : 0]);
    }
    const fThink = await preppedFx();
    const origCard = fThink.state.confirmations.pop()!;
    fThink.job.status = "stopped";
    fThink.clr();
    await fThink.stopIs(NR);
    eq([fThink.runs(), fThink.n.rej], [0, 0]);
    fThink.state.confirmations.push(origCard);
    await fThink.stopIs("stopped");
    eq([fThink.n.rej, fThink.n.send, fThink.n.app], [1, 1, 0]);
    await checkMut("stop", [
      (f, c) => (c.ownerJobId = "another-job"),
      (f, c) => f.state.confirmations.push(copy(c)),
      (f) => f.state.requestMarkers.push(f.job.id),
    ]);
    const fRace = await preppedFx();
    const runR = fRace.session.run.getMockImplementation()!;
    fRace.session.run.mockImplementationOnce(async (...a) => {
      Object.assign(fRace.state.confirmations[0]!, { checked: true, disabled: true });
      return runR(...a);
    });
    await fRace.stopIs({ status: "running", submitted: true });
    eq([fRace.n.rej, fRace.n.app], [0, 0]);
    const fLostR = await preppedFx();
    fLostR.throwAfterRun("lost rejection receipt");
    await rej(fLostR.driver.stop(fLostR.job), "lost rejection receipt");
    fLostR.clr();
    await fLostR.stopIs("stopped");
    eq([fLostR.runs(), fLostR.n.rej, fLostR.n.send], [0, 1, 1]);
    const fDl = await preppedFx();
    await fDl.driver.submit(fDl.input, fDl.beforeSubmit);
    fDl.clr();
    fDl.state.media.push({ url: MEDIA, ownerJobId: "another-job" });
    await fDl.pollIs("running");
    fDl.state.media[0]!.ownerJobId = fDl.job.id;
    await fDl.pollIs({ status: "completed", mediaUrl: MEDIA });
    fDl.job.mediaUrl = MEDIA;
    eq(await fDl.driver.download(fDl.job, "/controlled/output.mp4"), { name: `flow-${fDl.job.id}.mp4`, mimeType: "video/mp4", size: 128 });
    expect(fDl.session.runProjectNavigation).toHaveBeenCalledWith(7, PROJ, expect.any(String), { jobId: fDl.job.id, projectUrl: PROJ, mediaUrl: MEDIA });
    expect(fDl.session.download).toHaveBeenCalledWith(7, expect.any(String), "/controlled/output.mp4");
    fDl.session.download.mockResolvedValueOnce({ status: "pending", message: "not ready" } as never);
    expect(await fDl.driver.download(fDl.job, "/controlled/output.mp4")).toBeNull();
    fDl.state.media.push({ url: MEDIA.replace("123456789012", "123456789014"), ownerJobId: fDl.job.id });
    await fDl.pollIs(NR);
    await fDl.driver.close();
    eq([fDl.runs(), fDl.session.close.mock.calls.length], [0, 1]);
  });
});

describe("main Chrome boundary, pinned native daemon & media download", () => {
  it("enforces MainChromeFlowSession scoping, JSON input, nonce, nav & blob checks", async () => {
    const fx0 = chromeFx();
    const rel = createDeferred();
    const fac = vi.fn(async () => {
      await rel.promise;
      return fx0.conn;
    });
    const r0 = tmpShort("kulo-main-");
    const s0 = mkChromeSession(fac, r0);
    await isObj(s0.check(), { status: NC, tabs: [] });
    expect(fac).not.toHaveBeenCalled();
    await s0.open();
    await vi.waitFor(() => expect(fac).toHaveBeenCalledOnce());
    await s0.open();
    expect(fac).toHaveBeenCalledOnce();
    rel.resolve();
    await vi.waitFor(async () => expect((await s0.check()).status).toBe("ready"));
    expect(fs.statSync(r0).mode & 0o777).toBe(0o700);
    const c1 = await openChrome([
      "https://mail.google.com/inbox", `${P1}?secret=hidden`,
      "https://labs.google/fx/tools/flow/project/two", "https://labs.google/fx/tools/whisk",
      "https://flow.google.com.evil.example/project/three",
      "http://flow.google.com/project/four", "https://flow.google.com:8443/project/five",
    ]);
    eq(c1.tabs.map((t) => t.url), [P1, "https://labs.google/fx/tools/flow/project/two"]);
    expect(JSON.stringify(await c1.session.check())).not.toMatch(/secret|mail|whisk|evil|private-account/);
    await rej(c1.session.run(999, "() => marker()"), NO_AUTH);
    expect(await c1.run("() => marker()")).toBe("visible-flow-control");
    expect(c1.fx.pages[0]!.marker).not.toHaveBeenCalled();
    const prompt = "'); throw new Error('injected'); //\n${process.env.SECRET}";
    expect(await c1.run("(input) => input.prompt", { prompt })).toBe(prompt);
    eq(await c1.session.evaluate(c1.id, "i => ({value:i.value})", { value: "visible label" }), { value: "visible label" });
    await c1.badRun("() => 1", "limit", "x".repeat((2 << 20) + 1));
    const c2 = await openChrome();
    c2.fx.pages[0]!.setUrl("https://accounts.google.com/");
    await c2.badRun("() => marker()", OUT_S);
    expect(c2.fx.pages[0]!.marker).not.toHaveBeenCalled();
    c2.fx.setPages([c2.fx.mkPage(P1)]);
    expect((await c2.session.check()).status).toBe("ready");
    await c2.badRun("() => marker()", NO_AUTH);
    const c3 = await openChrome();
    await c3.badRun("() => { location.href='https://flow.google.com/project/another'; return true; }", OUT_S);
    expect((await c3.session.check()).status).toBe("ready");
    const c4 = await openChrome();
    c4.wrapReq(async (orig, cmd) => {
      const r = await orig(cmd);
      if (cmd.action === "evaluate") throw new Error("receipt lost: secret-account@example.com");
      return r;
    });
    await c4.badRun("() => marker()", "not confirmed");
    await isObj(c4.session.check(), { status: NC, tabs: [] });
    await c4.badRun("() => marker()", NO_AUTH);
    eq([c4.factory.mock.calls.length, c4.fx.pages[0]!.marker.mock.calls.length, nCalls(c4.fx.conn.close)], [1, 1, 1]);
    expect(JSON.stringify(await c4.session.check())).not.toContain("secret-account");
    const c5 = await openChrome();
    c5.wrapReq((orig, cmd) => cmd.action === "evaluate" ? Promise.resolve({ result: { nonce: "forged", status: "ok", value: true } }) : orig(cmd));
    await c5.badRun("() => true", "invalid Flow receipt");
    await isObj(c5.session.check(), NC);
    const fxLate = chromeFx();
    const lateR = createDeferred();
    const sLate = mkChromeSession(async () => {
      await lateR.promise;
      return fxLate.conn;
    });
    await sLate.open();
    await sLate.close();
    lateR.resolve();
    await vi.waitFor(() => expect(fxLate.conn.close).toHaveBeenCalledOnce());
    expect(fxLate.conn.request).not.toHaveBeenCalled();
    const failFac = vi.fn(async () => { throw new Error("Missing Chrome: private-account@example.com"); });
    const sFail = mkChromeSession(failFac);
    await sFail.open();
    await vi.waitFor(() => expect(failFac).toHaveBeenCalledOnce());
    await new Promise((r) => setTimeout(r, 0));
    await isObj(sFail.check(), NC);
    await sFail.check();
    eq([failFac.mock.calls.length, JSON.stringify(await sFail.check()).includes("private-account")], [1, false]);
    const cNav = await openChrome([PROJ]);
    eq(await cNav.nav(PROJ, "(i)=>{location.href=i.url;return {clicked:true};}", { url: EDITOR }), { url: EDITOR, value: { clicked: true } });
    eq((await cNav.session.check()).tabs, [{ id: cNav.id, url: EDITOR }]);
    expect(await cNav.run("() => marker()")).toBe("visible-flow-control");
    eq(await cNav.session.navigateProject(cNav.id, PROJ), { url: PROJ });
    const cnt = nCalls(cNav.fx.conn.request);
    await rej(cNav.nav(PROJ2, "() => marker()"), NO_AUTH);
    expect(cNav.fx.conn.request).toHaveBeenCalledTimes(cnt);
    for (const target of [
      `${PROJ2}/edit/1170a548-c3b3-4f43-bdf6-7d6c55ad3002`,
      `${PROJ}/edit/not-a-scene`, `${PROJ}/settings`, "https://accounts.google.com/",
    ]) {
      const c = await openChrome([PROJ]);
      await rej(c.nav(PROJ, "(i)=>{location.href=i.url;return true;}", { url: target }), OUT_S);
      await c.badRun("() => marker()", NO_AUTH);
    }
    const cDl = await openChrome();
    const out1 = path.join(tmpShort("kulo-dl-"), "output.mp4");
    await isObj(cDl.dl("() => marker()", out1), { status: "pending", message: expect.stringContaining("未重新生成") });
    await isObj(cDl.dl("() => marker()", out1), "pending");
    eq([cDl.fx.pages[0]!.marker.mock.calls.length, fs.existsSync(out1)], [1, false]);
    const cBlob = await openChrome();
    const big = mp4Bytes((1 << 20) + 17, 17);
    cBlob.fx.pages[0]!.fetch.mockImplementation(async () => new Response(big, { headers: { "content-type": "video/mp4" } }));
    const out2 = path.join(tmpShort("kulo-dl-"), "output.mp4");
    const src = "blob:https://flow.google.com/1170a548-c3b3-4f43-bdf6-7d6c55ad3002";
    const dlCode = "(i) => { marker(); return {delivered:true,source:i.source}; }";
    await isObj(cBlob.dl(dlCode, out2, { source: src }), {
      status: "completed", file: { size: big.length, mimeType: "video/mp4", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
    eq([fs.readFileSync(out2), fs.statSync(out2).mode & 0o777], [big, 0o600]);
    expect(vi.mocked(cBlob.fx.conn.request).mock.calls.filter(([c]) => String(c.script).includes("state.blob.slice"))).toHaveLength(3);
    expect(cBlob.fx.pages[0]!.fetch).toHaveBeenCalledWith(src, { credentials: "omit", redirect: "error", cache: "no-store" });
    await cBlob.dl(dlCode, out2, { source: src });
    expect(cBlob.fx.pages[0]!.marker).toHaveBeenCalledOnce();
    const cBadSrc = await openChrome();
    for (const bad of [
      "file:///private/secret.mp4", "javascript:secret()", "http://flow.google.com/file.mp4",
      "blob:https://evil.example/p", "https://evil.example/p.mp4",
    ]) {
      const o = path.join(tmpShort("kulo-dl-"), "out.mp4");
      await isObj(cBadSrc.dl("i => ({delivered:true,source:i.source})", o, { source: bad }), "pending");
      eq([cBadSrc.fx.pages[0]!.fetch.mock.calls.length, fs.existsSync(o)], [0, false]);
    }
    for (const fail of ["magic", "mime", "size", "offset"] as const) {
      const c = await openChrome();
      const b = fail === "magic" ? Buffer.alloc(32) : mp4Bytes();
      c.fx.pages[0]!.fetch.mockImplementation(async () => new Response(b, {
        headers: { "content-type": fail === "mime" ? "text/html" : "video/mp4", ...(fail === "size" ? { "content-length": String(250 * (1 << 20) + 1) } : {}) },
      }));
      if (fail === "offset") {
        c.wrapReq(async (orig, cmd) => {
          const r = await orig(cmd);
          if (String(cmd.script).includes("state.blob.slice")) (r as { result: { value: { offset: number } } }).result.value.offset++;
          return r;
        });
      }
      const d = tmpShort("kulo-dl-");
      await isObj(c.dl('() => ({delivered:true,source:"blob:https://flow.google.com/safe"})', path.join(d, "o.mp4")), "pending");
      eq(fs.readdirSync(d), []);
    }
  });

  it.skipIf(process.platform === "win32")("pins native daemon transport, validates identity/sidecars/framing & detach", async () => {
    const OK_CLOSE = '{"success":true,"data":{"closed":true}}\n';
    const mkNative = async (tabs: unknown[] = [{ targetId: "FLOW_TARGET", url: PROJ }], connect = true) => {
      const cmds: Rec[] = [];
      let inv: { dir: string; sid: string } | undefined;
      let reply: ((cmd: Rec, sock: net.Socket) => void) | undefined;
      const runner: AgentCliRunner = vi.fn(async (inp) => {
        expect(inp.tool).toBe("agent-browser");
        if (inv) {
          eq([inp.args.includes("--pin-tab"), inp.args.includes("--auto-connect")], [true, false]);
          return { success: true, data: { targetId: "FLOW_TARGET", url: PROJ } };
        }
        eq([inp.args.includes("--auto-connect"), inp.args.includes("--pin-tab")], [true, false]);
        const dir = inp.env!.AGENT_BROWSER_SOCKET_DIR!;
        const sid = inp.args[inp.args.indexOf("--session") + 1]!;
        inv = { dir, sid };
        writeFile(path.join(dir, `${sid}.pid`), String(process.pid));
        writeFile(path.join(dir, `${sid}.version`), "0.43.0");
        const srv = net.createServer((sock) => {
          let buf = "";
          sock.on("data", (ch) => {
            buf += ch.toString();
            if (!buf.includes("\n")) return;
            const cmd = JSON.parse(buf);
            cmds.push(cmd);
            if (reply) reply(cmd, sock);
            else sock.end(cmd.action === "tab_list" ? '{"success":true,"data":{"tabs":[]}}\n' : OK_CLOSE);
          });
        });
        registerCleanup(() => new Promise<void>((r) => srv.close(() => r())));
        await new Promise<void>((r) => srv.listen(path.join(dir, `${sid}.sock`), r));
        return { success: true, data: { tabs } };
      });
      const root = tmpShort("kulo-pin-");
      const conn = connect ? await openMainChromeAgentBrowser(root, undefined, runner) : undefined;
      const side = (ext: string) => path.join(inv!.dir, `${inv!.sid}.${ext}`);
      return { conn: conn!, cmds, runner, root, side, setReply: (fn: typeof reply) => { reply = fn; }, id: () => inv! };
    };
    const f1 = await mkNative();
    eq(await f1.conn.request({ action: "tab_list" }), { tabs: [] });
    eq([f1.cmds.length, f1.runner.mock.calls.length], [1, 2]);
    expect(f1.cmds[0]!.id).toMatch(/^[a-f0-9]{32}$/);
    await f1.conn.close();
    eq([f1.cmds.map((c) => c.action), fs.existsSync(f1.id().dir)], [["tab_list", "close"], false]);
    for (const tabs of [[], [{ targetId: "../escape", url: PROJ }], [{ targetId: "FLOW_ONE", url: PROJ }, { targetId: "FLOW_TWO", url: PROJ2 }]]) {
      const f = await mkNative(tabs, false);
      await rej(openMainChromeAgentBrowser(f.root, undefined, f.runner), "重新连接");
      eq([f.runner.mock.calls.length, f.cmds.map((c) => c.action), fs.existsSync(f.id().dir)], [1, ["close"], false]);
    }
    for (const [ext, badV, goodV] of [["version", "0.0.0", "0.43.0"], ["pid", String(process.pid + 1), String(process.pid)]] as const) {
      const f = await mkNative();
      fs.writeFileSync(f.side(ext), badV);
      await rej(f.conn.request({ action: "tab_list" }), "connection was lost");
      await rej(f.conn.close(), "identity changed");
      eq([f.cmds.length, f.runner.mock.calls.length], [0, 2]);
      fs.writeFileSync(f.side(ext), goodV);
      await f.conn.close();
    }
    const fSide = await mkNative();
    fSide.setReply((cmd, sock) => {
      expect(cmd.action).toBe("close");
      fs.rmSync(fSide.side("pid"));
      fs.rmSync(fSide.side("version"));
      sock.end(OK_CLOSE);
    });
    await fSide.conn.close();
    eq([fs.existsSync(fSide.id().dir), fSide.cmds.length], [false, 1]);
    const fDet = await mkNative();
    let att = 0;
    fDet.setReply((_c, sock) => (++att === 1 ? sock.destroy() : sock.end(OK_CLOSE)));
    await rej(fDet.conn.close(), "could not detach");
    expect(fs.existsSync(fDet.id().dir)).toBe(true);
    await fDet.conn.close();
    eq([fs.existsSync(fDet.id().dir), fDet.cmds.map((c) => c.action)], [false, ["close", "close"]]);
    for (const raw of ["not json\n", '{"success":true,"data":{}}\n{}\n', `${JSON.stringify({ success: true, data: { text: "x".repeat(2 << 20) } })}\n`]) {
      const f = await mkNative();
      f.setReply((_c, sock) => sock.end(raw));
      await rej(f.conn.request({ action: "evaluate", script: "1" }), /not confirmed|limit/);
      f.setReply(undefined);
      await f.conn.close();
      eq([f.cmds.length, f.runner.mock.calls.length], [2, 2]);
    }
  });

  it("downloads verified signed HTTPS Flow media without credentials & rejects bad responses", async () => {
    const base = "https://storage.googleapis.com/flow-media/one.mp4";
    const src = `${base}?signature=private`;
    const opts = { expectedMediaUrl: base, allowedHosts: ["storage.googleapis.com"] };
    const tryDl = async (url: string, fetcher: typeof fetch) => {
      const d = tmpShort("kulo-m-");
      const r = await downloadFlowMedia(url, path.join(d, "o.mp4"), { ...opts, fetch: fetcher });
      eq([r.status, fs.readdirSync(d), JSON.stringify(r).includes("signature")], ["pending", [], false]);
    };
    const dest = path.join(tmpShort("kulo-m-"), "output.mp4");
    const okFetch = vi.fn(async () => new Response(mp4Bytes()));
    await isObj(downloadFlowMedia(src, dest, { ...opts, fetch: okFetch }), { status: "completed", file: { name: "output.mp4", mimeType: "video/mp4", size: 32 } });
    eq([fs.readFileSync(dest), fs.statSync(dest).mode & 0o777], [mp4Bytes(), 0o600]);
    expect(okFetch.mock.calls[0]![1]).toMatchObject({ method: "GET", credentials: "omit", redirect: "manual", referrerPolicy: "no-referrer", headers: { Accept: "video/mp4" } });
    expect(JSON.stringify(okFetch.mock.calls[0]![1])).not.toMatch(/cookie|authorization/i);
    for (const bad of [base.replace("https:", "http:"), base.replace("one", "other"), "https://evil.example/flow-media/one.mp4", base.replace("https://", "https://u:p@")]) {
      const f = vi.fn();
      await tryDl(bad, f as unknown as typeof fetch);
      expect(f).not.toHaveBeenCalled();
    }
    for (const mkRes of [
      () => new Response("no", { status: 401 }), () => new Response("no", { status: 403 }), () => new Response("no", { status: 404 }),
      () => new Response(null, { status: 302, headers: { location: "https://evil.example/one.mp4" } }), () => new Response("<html>login</html>"),
    ]) {
      const f = vi.fn(async () => mkRes());
      await tryDl(src, f);
      expect(f).toHaveBeenCalledTimes(1);
    }
    const errF = vi.fn(async () => { throw new TypeError("CORS: private signature"); });
    await tryDl(src, errF);
    await rej(downloadFlowMedia(src, path.join(tmpShort("kulo-m-"), "missing/o.mp4"), { ...opts, fetch: errF }), "storage is unavailable");
    expect(errF).toHaveBeenCalledTimes(1);
  });
});

describe("Orchestrator -> Worker browser session ownership handoff", () => {
  it("transfers session atomically, bumps epoch, protects from idleTimer & binds preview", async () => {
    const gate = createGate();
    let workerPrompt = "";
    const f = await handoffHub({
      idleMs: 120,
      onNative: async (_e, r) => {
        if (r.action === "get-url") await gate.promise;
      },
      worker: workerStep("get-url", (p) => { workerPrompt = p; }),
      orchestrator: (ctx) => {
        const s = needTools(ctx, "kulo_browser");
        if (s) return s;
        const isNew = lastUserText(ctx).includes("#new");
        if (toolResults(ctx, "kulo_browser").length === 0) {
          return toolTurn("kulo_browser", { action: "open", url: isNew ? "https://docs.example.com" : "https://admin.example.com/dashboard" });
        }
        return !isNew && toolResults(ctx, "kulo_dispatch").length === 0 ? toolTurn("kulo_dispatch", dispArgs("cmd-inh-ok")) : textTurn("ok");
      },
    });
    await f.say("#go");
    await vi.waitFor(() => expect(f.native.mock.calls.some(([, r]) => r.action === "get-url")).toBe(true), { timeout: 10_000, interval: 20 });
    const S1 = f.sidOf("open");
    expect(f.sidOf("get-url")).toBe(S1);
    const dRes = (await f.dispatches())[0]!;
    eq([dRes.browser_session_inherited, dRes.browser_session_inherit_reason], [true, undefined]);
    const tid = (dRes.ticket as { id: string }).id;
    const st = await f.doc();
    const tk = st!.tickets[tid]!;
    eq([tk.inheritedBrowserSession, tk.deviceStateTouched, canSwitchEnvDuringRecovery(tk), st!.topics?.root?.browserSessionEpoch], [{ envId: "local", sessionId: S1 }, true, false, 2]);
    expect(workerPrompt).toContain("<inherited_browser_session>");
    expect(workerPrompt).toContain("get-url");
    const prevs = await f.hub.listComputerPreviews("root");
    eq([prevs.some((p) => p.ticketId === tid && p.tool === "browser"), prevs.some((p) => p.ticketId.startsWith("chat:root:browser:"))], [true, false]);
    await new Promise((r) => setTimeout(r, 220));
    eq([f.openSessions.has(S1), f.closed(S1)], [true, false]);
    await f.say("#new");
    const S2 = f.sidOf("open", 1);
    eq([f.native.mock.calls.filter(([, r]) => r.action === "open").length, S2 !== S1], [2, true]);
    await vi.waitFor(() => expect(f.openSessions.has(S2)).toBe(false), { timeout: 2_000, interval: 25 });
    expect(f.openSessions.has(S1)).toBe(true);
    gate.resolve();
    await waitForTicketStatus(f.hub, tid, "ready", { timeoutMs: 10_000, requireClean: true });
    eq([f.openSessions.size, f.closed(S1), (await f.doc())?.tickets[tid]?.inheritedBrowserSession], [0, true, undefined]);
  });

  it("degrades cleanly on ineligible handoff conditions & verifies routing/tombstone units", async () => {
    for (const [cmdId, opts, setup, reason] of [
      ["cmd-sb", {}, (f: Awaited<ReturnType<typeof handoffHub>>) => f.setExec({ executionTrustMode: "sandboxed" }), "not_trusted_mode"],
      ["cmd-ac", { profileMode: "auto_connect" as const }, undefined, "auto_connect_session"],
    ] as const) {
      const f = await handoffHub({ cmdId, ...opts });
      if (setup) await setup(f);
      await f.say("go");
      expect((await f.dispatches())[0]).toMatchObject({ browser_session_inherited: false, browser_session_inherit_reason: reason });
    }
    const blk = createGate();
    const fQ = await handoffHub({
      cmdId: "cmd-q",
      onNative: async (_e, r) => {
        if (r.action === "status") await blk.promise;
      },
      worker: workerStep("status"),
    });
    await fQ.setExec({ maxConcurrentWorkers: 1 });
    const holder = await fQ.hub.dispatchTicket({ commandId: "cmd-hold", title: "h", goal: "g", scope: "s", role: "coder", envId: "local" });
    await vi.waitFor(async () => expect((await fQ.doc())?.slots.holders).toContain(holder.id), { timeout: 10_000, interval: 20 });
    await fQ.say("go");
    expect((await fQ.dispatches())[0]).toMatchObject({ browser_session_inherited: false, browser_session_inherit_reason: "worker_queued" });
    blk.resolve();
    const fMulti = await handoffHub({
      orchestrator: (ctx) => {
        const s = needTools(ctx, "kulo_browser", "kulo_computer_handoff");
        if (s) return s;
        const [u, tr] = [lastUserText(ctx), toolResults(ctx)];
        const has = (name: string) => tr.some((m) => m.toolName === name);
        if (u.includes("#par")) {
          if (!has("kulo_browser")) return toolTurn("kulo_browser", { action: "open", url: "https://example.com" });
          if (!has("kulo_dispatch")) return fauxAssistantMessage([fauxToolCall("kulo_browser", { action: "get-url" }), fauxToolCall("kulo_dispatch", dispArgs("c-par"))], { stopReason: "toolUse" });
        }
        if (u.includes("#man") && !has("kulo_computer_handoff")) return toolTurn("kulo_computer_handoff", { target: "browser", reason: "login" });
        const disp = u.includes("#sch") ? dispArgs("c-sch", { execute_at: new Date(Date.now() + 600_000).toISOString() })
          : u.includes("#ro") ? dispArgs("c-ro", { role: "checker" }) : u.includes("#ho") ? dispArgs("c-ho") : undefined;
        return disp && !has("kulo_dispatch") ? toolTurn("kulo_dispatch", disp) : textTurn("ok");
      },
    });
    for (const msg of ["#par", "#sch", "#ro", "#man", "#ho"]) await fMulti.say(msg);
    eq((await fMulti.dispatches()).map((r) => [r.browser_session_inherited, r.browser_session_inherit_reason]), [
      [false, "concurrent_browser_call"], [false, "scheduled_ticket"], [false, "read_only_worker"], [false, "active_handoff"],
    ]);
    eq(evaluateBrowserSessionTransferEligibility({
      requested: true, isOrchestratorCaller: true, executionDomain: "computer", isExternalAgent: false,
      isScheduled: false, workerEffectiveMode: "trusted", isReadOnly: false, targetEnvId: "edge-2",
      candidate: { topicId: "root", envId: "edge-1", sessionId: "kulo-1111", profileMode: "persistent", hasActiveHandoff: false, hasInFlightCall: false },
      hasSameTurnBrowserCall: false, hasImmediateWorkerSlot: true,
    }), { eligible: false, reason: "env_mismatch" });
    eq(resolveComputerEnvBinding({
      sourceEnvId: "edge-macbook", inheritedBrowserEnvId: "edge-macbook",
      localEnv: makeEnvDescriptor({ capabilities: ["trusted-host-v1", "agent-browser"] }),
      executionTrustMode: "trusted", pickFallbackEnvId: () => "local",
    }), { envId: "edge-macbook", envBinding: "sender_local", waitForSource: true });
    const tomb = new TransferredBrowserSessionTombstones(1_000);
    tomb.mark("kulo-old", 100);
    eq([tomb.has("kulo-old", 500), tomb.has("kulo-old", 1_200)], [true, false]);
    expect(BROWSER_SESSION_TRANSFERRED_ERROR).toContain("移交后台任务");
  });

  it("hydrates inheritedBrowserSession across cold restart & closes on stopTicket", async () => {
    const shared = useTempDir("kulo-bh-rst-");
    const h1 = await handoffHub({
      root: shared, cmdId: "cmd-rst", openUrl: "https://portal.example.com",
      worker: (ctx) => needTools(ctx, "kulo_browser", "kulo_computer_handoff")
        ?? (allToolResults(ctx, "kulo_browser").length === 0 ? toolTurn("kulo_browser", { action: "get-url" }) : toolTurn("kulo_computer_handoff", { target: "browser", reason: "2fa" })),
    });
    await h1.say("go");
    let tid = "";
    await vi.waitFor(async () => {
      const t = Object.values((await h1.doc())?.tickets ?? {})[0];
      eq([t?.status, t?.waiting?.reason], ["waiting", "user"]);
      tid = t!.id;
    }, { timeout: 10_000, interval: 25 });
    const S1 = h1.sidOf("open");
    const st1 = await h1.doc();
    eq([st1!.tickets[tid]?.inheritedBrowserSession, st1!.topics?.root?.browserSessionEpoch, h1.openSessions.has(S1)], [{ envId: "local", sessionId: S1 }, 2, true]);
    await h1.close();
    const g2 = createGate();
    const h2 = await handoffHub({
      root: shared,
      onNative: async (_e, r) => {
        if (r.action === "snapshot") await g2.promise;
      },
      worker: (ctx) => needTools(ctx, "kulo_browser")
        ?? (allToolResults(ctx, "kulo_browser").some((m) => JSON.stringify(m).includes("snapshot")) ? reportTurn("done") : toolTurn("kulo_browser", { action: "snapshot" })),
      orchestrator: (ctx) => needTools(ctx, "kulo_browser")
        ?? (toolResults(ctx, "kulo_browser").length === 0 ? toolTurn("kulo_browser", { action: "open", url: "https://fresh.example.com" }) : textTurn("ok")),
    });
    eq((await h2.doc())!.tickets[tid]!.inheritedBrowserSession, { envId: "local", sessionId: S1 });
    await h2.hub.steerTicket({ commandId: "steer-rst", ticketId: tid, text: "snap" });
    await vi.waitFor(() => expect(h2.native.mock.calls.some(([, r]) => r.action === "snapshot")).toBe(true), { timeout: 10_000, interval: 25 });
    expect(h2.sidOf("snapshot")).toBe(S1);
    expect((await h2.hub.listComputerPreviews("root")).some((p) => p.ticketId === tid && p.tool === "browser")).toBe(true);
    await h2.say("new");
    expect(h2.sidOf("open")).not.toBe(S1);
    const stopP = h2.hub.stopTicket(tid, "stop");
    g2.resolve();
    await stopP;
    eq([h2.closed(S1), (await h2.doc())?.tickets[tid]?.inheritedBrowserSession], [true, undefined]);
    const dir2 = useTempDir("kulo-bh-stop-");
    const c1 = await handoffHub({ root: dir2 });
    const fakeSid = "kulo-0123456789abcdef0123456789abcdef";
    const tk = await c1.hub.dispatchTicket({
      commandId: "cmd-cold-stop", title: "stop", goal: "g", scope: "s", role: "coder", envId: "local",
      executeAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await c1.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets[tk.id]!.inheritedBrowserSession = { envId: "local", sessionId: fakeSid };
    }, BG);
    await c1.close();
    const c2 = await handoffHub({ root: dir2 });
    await c2.hub.stopTicket(tk.id, "cancel");
    eq([c2.closed(fakeSid), (await c2.doc())?.tickets[tk.id]?.inheritedBrowserSession], [true, undefined]);
  });
});
