import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { EnvManager, KuloEnvAgent } from "@kulo/env";
import { KuloStateDoc } from "@kulo/hub";
import type { BrowserRequest, BrowserResult, ComputerUseRequest, ComputerUseResult, HubToEnvControlMessage } from "@kulo/protocol";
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
} from "../packages/hub/src/computer-session-transfer.js";
import { canSwitchEnvDuringRecovery, resolveComputerEnvBinding } from "../packages/hub/src/env-routing-policy.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  allToolResults, collectContextTools, contentText, createHubFixture, lastUserText,
  reportTurn, textTurn, toolResults, toolResultText, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
const PROJ = "https://flow.google.com/project/99b1008e-f835-474c-b3d6-2008cf6a5d71";
const PROJ2 = "https://flow.google.com/project/11111111-1111-1111-1111-111111111111";
const P1 = "https://flow.google.com/project/one";
const MEDIA = "https://flow-content.google/image/633fe37f-3310-4111-8888-123456789012";
const EDITOR = `${PROJ}/edit/633fe37f-3310-4111-8888-123456789013`;
const QUOTE = { credits: 10, outputs: 1, durationSeconds: 5, modelId: "Veo 3.1 Lite" };
const Q5 = "要消耗 5 个点数，开始生成这 1 个视频吗？";
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const mp4Bytes = (size = 32, fill = 0) => {
  const b = Buffer.alloc(size, fill);
  b.write("ftyp", 4);
  return b;
};
const subReq = (jobId = "job-one", profileRef = "profile-one"): BrowserRequest =>
  ({ action: "submit", profileRef, jobId, prompt: "A small quiet forest stream" });
const prepReq = (jobId = "job-one", profileRef = "profile-one"): BrowserRequest =>
  ({ action: "prepare", profileRef, jobId, prompt: "A small quiet forest stream" });
const tmpShort = (p: string) => {
  const d = fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", p));
  registerCleanup(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const nCalls = (fn: unknown) => vi.mocked(fn as (...a: never[]) => unknown).mock.calls.length;

afterEach(() => {
  vi.restoreAllMocks();
});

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
  const browser = mockBrowser();
  const factory = vi.fn(async () => browser.driver);
  const mk = (o: { now?: () => number } = {}) => {
    const s = new FlowBrowserService({ rootDir: root, driverFactory: factory, ...o });
    registerCleanup(() => s.close());
    return s;
  };
  const svc = mk({ now: opts.now });
  const jobs = () => (JSON.parse(fs.readFileSync(path.join(root, "jobs.json"), "utf8")) as { jobs: Record<string, FlowJobState> }).jobs;
  const setPrepReady = (q: Rec = QUOTE) => {
    browser.driver.prepare = vi.fn(async (_i, before) => {
      before(P1, []);
      return { status: "ready", profileRef: "", prepared: true, quote: q as never };
    });
  };
  const ask = async (req: BrowserRequest, want: Rec, auth?: () => boolean, s = svc) => {
    const r = await s.request(req, auth);
    expect(r).toMatchObject(want);
    return r;
  };
  const act = (action: BrowserRequest["action"], x: Rec = {}) => ({ action, profileRef: "profile-one", ...x }) as BrowserRequest;
  const chk = (want: Rec, x: Rec = {}, s = svc) => ask(act("check", x), want, undefined, s);
  const op = (want: Rec, s = svc) => ask(act("open"), want, undefined, s);
  const pr = (want: Rec, id = "job-one", auth?: () => boolean, s = svc) => ask(prepReq(id), want, auth, s);
  const sb = (want: Rec, id = "job-one", auth?: () => boolean, s = svc) => ask(subReq(id), want, auth, s);
  const pl = (want: Rec, id = "job-one", s = svc) => ask(act("poll", { jobId: id }), want, undefined, s);
  const st = (want: Rec, id = "job-one", s = svc) => ask(act("stop", { jobId: id }), want, undefined, s);
  return { root, browser, factory, svc, mk, jobs, setPrepReady, ask, act, chk, op, pr, sb, pl, st };
}

async function wsEnvHost(envTokens: Record<string, string>) {
  const mgr = new EnvManager({ enableLocal: false, envTokens });
  await mgr.start();
  registerCleanup(() => mgr.close());
  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  wss.on("connection", (s) => mgr.handleEnvWebSocket(s));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  registerCleanup(async () => {
    for (const s of wss.clients) s.terminate();
    await new Promise<void>((r) => wss.close(() => srv.close(() => r())));
  });
  const url = `ws://127.0.0.1:${(srv.address() as { port: number }).port}`;
  const connect = async (envId: string, token: string) => {
    const cli = await connectWsClient<HubToEnvControlMessage>(url);
    cli.send({
      type: "env.register", envId, token, name: envId, rootDir: "/tmp/env",
      platform: "darwin", arch: "arm64", capabilities: ["flow-browser"],
    });
    await cli.waitForJson((m) => m.type === "hub.registered");
    return cli;
  };
  return { mgr, url, connect };
}

function driverFx() {
  const job: FlowJobState & { preparedAt?: number; quote?: FlowNativeQuote } = {
    id: "kulo-job-one", profileRef: "main-chrome", fingerprint: "fixture", status: "prepared", baselineUrls: [], updatedAt: 1, uploads: {},
  };
  const state: FlowMainPageState = {
    url: PROJ, promptCount: 1, promptEnabled: true, promptValue: "",
    alwaysConfirm: true, requestMarkers: [], confirmations: [], media: [],
  };
  const calls: Array<{ kind: string; code?: string; input?: unknown }> = [];
  let [sending, approvals, rejections, settingsAvail] = [0, 0, 0, true];
  let beforeSend: (() => void) | undefined;
  let beforeApprove: (() => void) | undefined;
  const doSettings = () => {
    if (!settingsAvail) return false;
    calls.push({ kind: "click:设置" });
    if (!state.alwaysConfirm) {
      state.alwaysConfirm = true;
      calls.push({ kind: "click:始终 智能体将在生成媒体内容之前征求确认。" });
    }
    calls.push({ kind: "click:保存" });
    return true;
  };
  const session = {
    open: vi.fn(async () => ({ status: "ready", tabs: [{ id: 7, url: PROJ }] })),
    check: vi.fn(async () => ({ status: "ready", tabs: [{ id: 7, url: PROJ }] })),
    evaluate: vi.fn(async (_id, code, input) => {
      calls.push({ kind: "read", code, input });
      return copy(state);
    }),
    run: vi.fn(async (_id, code: string, raw) => {
      calls.push({ kind: "run", code, input: raw });
      const inp = raw as Rec | undefined;
      const act = code.match(/kulo-flow:(\w+)/)?.[1];
      if (act === "settings") return doSettings();
      if (act === "wait") return true;
      if (act === "send") {
        const blocked = () => state.url !== inp!.url || state.promptCount !== 1 || !state.promptEnabled
          || state.requestMarkers.includes(String(inp!.jobId)) || state.confirmations.some((c) => !c.disabled);
        if (blocked() || state.promptValue.trim() || !doSettings()) return { sent: false };
        beforeSend?.();
        calls.push({ kind: "fill", input: inp!.prompt });
        state.promptValue = String(inp!.prompt);
        if (blocked()) return { sent: false };
        calls.push({ kind: "click:开始生成" });
        sending++;
        state.promptValue = "";
        state.requestMarkers.push(String(inp!.jobId));
        state.confirmations.push({
          ownerJobId: String(inp!.jobId), text: Q5, context: `${Q5}批准 在项目中一律批准 拒绝`,
          approveIndex: state.confirmations.length, checked: false, disabled: false,
        });
        return { sent: true };
      }
      const cards = state.confirmations.filter((c) => c.ownerJobId === inp?.jobId);
      const valid = state.url === inp!.url && cards.length === 1 && state.requestMarkers.filter((id) => id === inp!.jobId).length === 1;
      if (act === "reject") {
        if (!valid) return { rejected: false };
        const c = cards[0]!;
        if ((c.checked || c.alwaysApproved) && c.disabled) return { rejected: false, accepted: true };
        if (c.rejected && c.rejectDisabled) return { rejected: true };
        if (c.disabled || c.rejectDisabled || c.checked || c.alwaysApproved || c.rejected) return { rejected: false };
        rejections++;
        calls.push({ kind: "click:拒绝" });
        Object.assign(c, { rejected: true, rejectDisabled: true, disabled: true });
        return { rejected: true };
      }
      if (act === "approve") {
        if (!valid) return { clicked: false };
        const c = cards[0]!;
        if (c.text !== inp!.text || c.context !== inp!.context || c.approveIndex !== inp!.approveIndex
          || c.disabled || c.checked) return { clicked: false };
        beforeApprove?.();
        approvals++;
        calls.push({ kind: "click:批准" });
        Object.assign(c, { checked: true, disabled: true, rejectDisabled: true });
        return { clicked: true, confirmed: true };
      }
      throw new Error("Unknown fixed DOM action");
    }),
    navigateProject: vi.fn(async (_id, url) => ({ url })),
    runProjectNavigation: vi.fn(async (_id, _p, code, input) => {
      calls.push({ kind: "navigate", code, input });
      return { url: EDITOR, value: { opened: true } };
    }),
    download: vi.fn(async () => ({ status: "completed" as const, file: { name: "output.mp4", mimeType: "video/mp4" as const, size: 128 } })),
    close: vi.fn(async () => {}),
  };
  const newDrv = () => new MainChromeFlowDriver(session as unknown as FlowMainSession);
  const driver = newDrv();
  const input: FlowSubmitInput = { job, prompt: "A green leaf in a gentle breeze", modelId: "auto", referencePaths: [] };
  const beforePrepare = vi.fn((remoteUrl: string, baseline: string[]) => {
    calls.push({ kind: "durable:prepare" });
    Object.assign(job, { preparedAt: 10, remoteUrl, baselineUrls: baseline });
  });
  const beforeSubmit = vi.fn(() => {
    calls.push({ kind: "durable:submit" });
    job.submittedAt = 20;
  });
  const prep = async () => {
    const r = await driver.prepare(input, beforePrepare);
    expect(r).toMatchObject({ status: "ready", prepared: true, quote: { credits: 5, outputs: 1 } });
    job.quote = r.quote!;
    return r;
  };
  const throwAfterRun = (msg: string, skipFirst = false) => {
    const orig = session.run.getMockImplementation()!;
    if (skipFirst) session.run.mockImplementationOnce(orig);
    session.run.mockImplementationOnce(async (...a) => {
      await orig(...a);
      throw new Error(msg);
    });
  };
  const prepIs = async (want: Rec, d = driver) => expect(await d.prepare(input, beforePrepare)).toMatchObject(want);
  const subIs = async (want: Rec, d = driver, cb = beforeSubmit) => expect(await d.submit(input, cb)).toMatchObject(want);
  const stopIs = async (want: Rec, d = driver) => expect(await d.stop(job)).toMatchObject(want);
  const pollIs = async (want: Rec) => expect(await driver.poll(job)).toMatchObject(want);
  return {
    job, state, calls, session, driver, newDrv, input, beforePrepare, beforeSubmit,
    prep, prepIs, subIs, stopIs, pollIs, throwAfterRun,
    runs: () => session.run.mock.calls.length, clr: () => session.run.mockClear(),
    nPrep: () => beforePrepare.mock.calls.length, nSub: () => beforeSubmit.mock.calls.length,
    sent: () => sending, approved: () => approvals, rejected: () => rejections,
    setSettings: (v: boolean) => { settingsAvail = v; },
    onFill: (cb: () => void) => { beforeSend = cb; },
    onApprove: (cb: () => void) => { beforeApprove = cb; },
  };
}

function chromeFx() {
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
  let pages = [mkPage(P1)];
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
  const setPages = (p: typeof pages) => {
    pages = p;
    active = p[0]!;
  };
  return { conn, mkPage, get pages() { return pages; }, setPages, disconnect: () => { disconnected = true; } };
}

async function openChrome(fx = chromeFx()) {
  const factory = vi.fn(async () => fx.conn);
  const session = new MainChromeFlowSession({ rootDir: tmpShort("kulo-main-"), connectionFactory: factory });
  registerCleanup(() => session.close());
  expect(await session.open()).toMatchObject({ status: "needs_connection" });
  await vi.waitFor(async () => expect((await session.check()).status).toBe("ready"));
  const tabs = (await session.check()).tabs;
  const id = tabs[0]!.id;
  return {
    fx, factory, session, tabs, id,
    run: (code: string, inp?: unknown) => session.run(id, code, inp),
    dl: (code: string, out: string, inp?: unknown) => session.download(id, code, out, inp),
    nav: (proj: string, code: string, inp?: unknown) => session.runProjectNavigation(id, proj, code, inp),
  };
}

async function handoffHub(opts: {
  root?: string; idleMs?: number; respond: ScriptedFn;
  profileMode?: "persistent" | "ephemeral" | "auto_connect";
  onNative?: (envId: string, req: ComputerUseRequest, sig?: AbortSignal) => Promise<void> | void;
}) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) === ".env" ? false : exists(f));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "",
    KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "", KULO_BROWSER_AUTO_CONNECT: "", KULO_COMPUTER_USE: "browser",
  });
  const root = opts.root ?? useTempDir("kulo-bh-");
  const fx = await createHubFixture({
    prefix: "kulo-bh-", enableLocalEnv: true, modelId: "handoff-model", respond: opts.respond,
    hubInit: { orchestratorBrowserIdleMs: opts.idleMs ?? 5_000 },
    config: { stateDir: path.join(root, "state"), identityDir: path.join(root, "identity"), localEnvRoot: path.join(root, "runtime") },
  });
  const openSessions = new Set<string>();
  const native = vi.spyOn(fx.hub.envManager, "requestComputerUse").mockImplementation(async (e, r, sig) => {
    await opts.onNative?.(e, r, sig);
    const base = { tool: r.tool, action: r.action, ...("sessionId" in r ? { sessionId: r.sessionId } : {}), platform: process.platform };
    if (r.action === "open") {
      openSessions.add(r.sessionId);
      return {
        ...base, ok: true,
        data: { url: r.url, title: "Admin", profileMode: opts.profileMode ?? "persistent", snapshot: '- button "Export" [ref=e1]' },
      } as ComputerUseResult;
    }
    if (r.action === "close") {
      openSessions.delete(r.sessionId);
      return { ...base, ok: true, data: { closed: true } } as ComputerUseResult;
    }
    if (r.action === "get-url") return { ...base, ok: true, data: { url: "https://admin.example.com/dashboard" } } as ComputerUseResult;
    return { ...base, ok: true, data: { snapshot: '- button "Export" [ref=e1]' } } as ComputerUseResult;
  });
  const say = async (msg: string) => expect((await (await fx.hub.sendUserMessage(msg)).wait(BG)).status).toBe("done");
  const doc = () => fx.hub.harness.snapshot(KuloStateDoc, BG);
  const dispatches = async () =>
    allToolResults(await fx.hub.rootConversation.context(BG), "kulo_dispatch").map((m) => JSON.parse(toolResultText(m)) as Rec);
  const sidOf = (action: string, idx = 0) =>
    (native.mock.calls.filter(([, r]) => r.action === action)[idx]![1] as { sessionId: string }).sessionId;
  const closed = (sid: string) => native.mock.calls.some(([, r]) => r.action === "close" && "sessionId" in r && r.sessionId === sid);
  const setExec = async (patch: Rec) => {
    const b = fx.hub.getSettingsView().blocks.executor;
    await fx.hub.updateSettingsBlock("executor", b.revision, { ...b.value, ...patch }, BG);
  };
  return { root, hub: fx.hub, close: fx.close, native, openSessions, say, doc, dispatches, sidOf, closed, setExec };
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
    b1.setChecked("needs_login");
    const spy = vi.spyOn(MainChromeFlowDriver, "open").mockResolvedValue(b1.driver as MainChromeFlowDriver);
    const s1 = new FlowBrowserService({ rootDir: root, platform: "darwin", executablePath: "/mock/Chrome" });
    expect(await s1.request({ action: "open", profileRef: "connection-one" })).toMatchObject({ status: "needs_login" });
    expect(await s1.request({ action: "check", profileRef: "connection-one", takeover: true })).toMatchObject({ status: "needs_login" });
    b1.setChecked("ready");
    expect(await s1.request({ action: "check", profileRef: "connection-one" })).toMatchObject({ status: "ready" });
    expect(spy).toHaveBeenCalledExactlyOnceWith(path.join(root, "connections/connection-one"));
    expect([nCalls(b1.driver.close), nCalls(b1.driver.submit), fs.existsSync(path.join(root, "profiles"))]).toEqual([0, 0, false]);
    await s1.close();
    expect(b1.driver.close).toHaveBeenCalledTimes(1);
    const f2 = flowFx();
    const marker = path.join(f2.root, "login-profile-one.json");
    const retired = path.join(f2.root, "profiles/profile-one");
    fs.mkdirSync(retired, { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
    fs.writeFileSync(path.join(retired, "SingletonLock"), "still-occupied");
    const origMarker = fs.readFileSync(marker, "utf8");
    await f2.op({ status: "ready" });
    await f2.chk({ status: "ready" }, { takeover: true });
    expect(f2.factory).toHaveBeenCalledExactlyOnceWith(path.join(f2.root, "connections/profile-one"));
    await f2.svc.close();
    expect([fs.readFileSync(marker, "utf8"), fs.readFileSync(path.join(retired, "SingletonLock"), "utf8")]).toEqual([origMarker, "still-occupied"]);
    const f3 = flowFx();
    await f3.svc.request(subReq());
    await f3.op({ status: "ready" });
    await f3.chk({ status: "ready" }, { takeover: true });
    await f3.sb({ status: "running", submitted: true });
    for (const bad of [f3.act("check", { takeover: "true" }), { ...subReq(), takeover: true }]) {
      await expect(f3.svc.request(bad as never)).rejects.toThrow("takeover");
    }
    expect([f3.factory.mock.calls.length, nCalls(f3.browser.driver.submit), nCalls(f3.browser.driver.close)]).toEqual([1, 1, 0]);
    const f4 = flowFx();
    f4.browser.setChecked("needs_login");
    let conn = false;
    f4.browser.driver.open = vi.fn(async () => {
      if (conn) f4.browser.setChecked("ready");
      return f4.browser.driver.check();
    });
    await f4.chk({ status: "needs_login" });
    expect(f4.browser.driver.open).not.toHaveBeenCalled();
    await f4.op({ status: "needs_login" });
    await f4.svc.request(f4.act("check"));
    expect(f4.browser.driver.open).toHaveBeenCalledTimes(1);
    conn = true;
    await f4.op({ status: "ready" });
    await f4.svc.request(f4.act("check"));
    expect([nCalls(f4.browser.driver.open), nCalls(f4.browser.driver.close)]).toEqual([2, 0]);
  });

  it.each(["prepare", "submit"] as const)("persists manual approval during %s and polls without extra paid click", async (action) => {
    let now = 1000;
    const f = flowFx({ now: () => now });
    f.setPrepReady();
    await f.svc.request(prepReq());
    now = 2000;
    const obs = vi.fn(async () => ({ status: "running" as const, profileRef: "", remoteUrl: P1, submitted: true, quote: QUOTE }));
    if (action === "prepare") f.browser.driver.prepare = obs;
    else f.browser.driver.submit = obs;
    await f.ask(action === "prepare" ? prepReq() : subReq(), { status: "running", submitted: true, remoteId: "job-one" });
    expect(f.jobs()["job-one"]).toMatchObject({ status: "running", preparedAt: 1000, submittedAt: 2000, remoteMayBeRunning: true, remoteUrl: P1 });
    await f.pl({ status: "running", submitted: true });
    await f.svc.close();
    const re = f.mk();
    await f.sb({ status: "running", submitted: true }, "job-one", undefined, re);
    f.browser.setCompleted();
    await f.pl({ status: "completed", submitted: true }, "job-one", re);
    expect([obs.mock.calls.length, nCalls(f.browser.driver.poll), f.browser.clicks()]).toEqual([1, 2, 0]);
  });

  it("handles durable preparation reservations, quote validation, lost receipts & auth fences", async () => {
    const f1 = flowFx();
    let [sends, repaired, resv] = [0, false, 0];
    f1.browser.driver.prepare = vi.fn(async (i, before) => {
      if (i.job.preparedAt === undefined) {
        before(P1, []);
        resv++;
      }
      if (!repaired) return { status: "needs_review", profileRef: "", preparationSent: false };
      sends++;
      return { status: "ready", profileRef: "", preparationSent: true, prepared: true, quote: QUOTE };
    });
    await f1.pr({ status: "needs_review", preparationSent: false, prepared: false, submitted: false });
    expect([f1.jobs()["job-one"]?.preparedAt, f1.jobs()["job-one"]?.quote, sends]).toEqual([undefined, undefined, 0]);
    await f1.svc.close();
    repaired = true;
    const re1 = f1.mk();
    await f1.pr({ status: "ready", prepared: true, submitted: false, quote: QUOTE }, "job-one", undefined, re1);
    await f1.sb({ status: "running", submitted: true }, "job-one", undefined, re1);
    expect([resv, sends, f1.browser.clicks()]).toEqual([2, 1, 1]);
    const f2 = flowFx();
    let [s2, unk] = [0, true];
    f2.browser.driver.prepare = vi.fn(async (i, before) => {
      if (i.job.preparedAt === undefined) {
        before(P1, []);
        s2++;
      }
      if (unk) throw new Error("Unknown result after send");
      return { status: "needs_review", profileRef: "", preparationSent: false };
    });
    await f2.pr({ status: "needs_review", submitted: false });
    await f2.svc.close();
    unk = false;
    const re2 = f2.mk();
    await f2.pr({ status: "needs_review", submitted: false }, "job-one", undefined, re2);
    await f2.pr({ status: "needs_review", submitted: false }, "job-one", undefined, re2);
    expect([typeof f2.jobs()["job-one"]?.preparedAt, s2, f2.browser.clicks()]).toEqual(["number", 1, 0]);
    const f3 = flowFx();
    let prompts = 0;
    f3.browser.driver.prepare = vi.fn(async (i, before) => {
      if (i.job.preparedAt === undefined) {
        before(P1, ["https://storage.googleapis.com/old.mp4"]);
        expect([typeof f3.jobs()[i.job.id]?.preparedAt, f3.jobs()[i.job.id]?.submittedAt]).toEqual(["number", undefined]);
        prompts++;
      }
      return { status: "ready", profileRef: "", prepared: true, quote: QUOTE };
    });
    const prepOk = { status: "ready", prepared: true, quote: QUOTE, submitted: false };
    await f3.pr(prepOk);
    await f3.pr(prepOk);
    expect([prompts, nCalls(f3.browser.driver.submit)]).toEqual([1, 0]);
    await f3.svc.close();
    const re3 = f3.mk();
    await f3.pr(prepOk, "job-one", undefined, re3);
    await f3.sb({ status: "running", submitted: true }, "job-one", undefined, re3);
    expect(vi.mocked(f3.browser.driver.submit).mock.calls[0]![0].job.quote).toEqual(QUOTE);
    await f3.sb({ status: "running", submitted: true }, "job-one", undefined, re3);
    await f3.pr({ status: "running", submitted: true }, "job-one", undefined, re3);
    expect([prompts, f3.browser.clicks(), nCalls(f3.browser.driver.prepare)]).toEqual([1, 1, 3]);
    const f4 = flowFx();
    let [p4, lost] = [0, true];
    f4.browser.driver.prepare = vi.fn(async (i, before) => {
      if (i.job.preparedAt === undefined) {
        before(P1, []);
        p4++;
      }
      if (lost) throw new Error("Receipt lost");
      return { status: "ready", profileRef: "", prepared: true, quote: QUOTE };
    });
    await f4.pr({ status: "needs_review", submitted: false });
    await f4.svc.close();
    lost = false;
    await f4.pr(prepOk, "job-one", undefined, f4.mk());
    expect([p4, f4.browser.clicks()]).toEqual([1, 0]);
    for (const badQ of [
      { credits: -1, outputs: 1 }, { credits: NaN, outputs: 1 },
      { credits: 10, outputs: 2 }, { credits: 10, outputs: 1, durationSeconds: Infinity },
    ]) {
      const fq = flowFx();
      fq.setPrepReady(badQ);
      const r = await fq.pr({ status: "needs_review", prepared: false, submitted: false });
      expect([r.quote, fq.jobs()["job-one"]?.quote, fq.browser.clicks()]).toEqual([undefined, undefined, 0]);
    }
    const fNoCb = flowFx();
    fNoCb.browser.driver.prepare = vi.fn(async () => ({ status: "ready", profileRef: "", prepared: true, quote: QUOTE }));
    await fNoCb.pr({ status: "needs_review", prepared: false, submitted: false });
    const fAuthP = flowFx();
    let [activeP, promptsP] = [true, 0];
    fAuthP.browser.driver.prepare = vi.fn(async (_i, before) => {
      activeP = false;
      before(P1, []);
      promptsP++;
      return { status: "ready", profileRef: "", prepared: true, quote: QUOTE };
    });
    await fAuthP.pr({ status: "needs_review", submitted: false }, "job-one", () => activeP);
    expect([fAuthP.jobs()["job-one"]?.preparedAt, promptsP, fAuthP.browser.clicks()]).toEqual([undefined, 0, 0]);
    const fAuthS = flowFx();
    let authS = true;
    fAuthS.browser.driver.submit = vi.fn(async (_i, before) => {
      authS = false;
      before(P1, []);
      return { status: "running", profileRef: "" };
    });
    await fAuthS.sb({ status: "needs_review", submitted: false }, "job-one", () => authS);
    expect(fAuthS.jobs()["job-one"]?.submittedAt).toBeUndefined();
  });

  it("handles stop semantics, submit serialization, chunk replay & bounded download/read", async () => {
    const f1 = flowFx();
    f1.setPrepReady();
    await f1.svc.request(prepReq());
    await f1.st({ status: "stopped", submitted: false });
    await f1.pr({ status: "stopped", submitted: false });
    await f1.sb({ status: "stopped", submitted: false });
    expect([nCalls(f1.browser.driver.prepare), nCalls(f1.browser.driver.submit), nCalls(f1.browser.driver.close)]).toEqual([1, 0, 0]);
    const f2 = flowFx();
    let cardReady = false;
    f2.setPrepReady();
    f2.browser.driver.stop = vi.fn(async (j) => ({
      status: cardReady ? "stopped" : "needs_review", profileRef: j.profileRef, jobId: j.id, submitted: false,
    }));
    await f2.svc.request(prepReq());
    await f2.st({ status: "stopped", submitted: false, message: expect.stringContaining("仍待核对") });
    await f2.pr({ status: "needs_review", submitted: false }, "second-job");
    cardReady = true;
    await f2.chk({ status: "ready" });
    expect(f2.jobs()["job-one"]).toMatchObject({ status: "stopped", remoteMayBeRunning: false });
    expect(vi.mocked(f2.browser.driver.stop).mock.calls.every(([j]) => j.id === "job-one")).toBe(true);
    await f2.pr({ status: "ready", submitted: false }, "second-job");
    const f3 = flowFx();
    f3.setPrepReady();
    f3.browser.driver.stop = vi.fn(async (j) => {
      expect(f3.jobs()[j.id]).toMatchObject({ status: "stopped", remoteMayBeRunning: true });
      return { status: "stopped", profileRef: j.profileRef, jobId: j.id, submitted: false };
    });
    await f3.svc.request(prepReq());
    await f3.st({ status: "stopped", submitted: false });
    await f3.pr({ status: "ready", submitted: false }, "second-job");
    const f4 = flowFx();
    f4.setPrepReady();
    f4.browser.driver.stop = vi.fn(async () => ({ status: "running", profileRef: "", submitted: true, remoteUrl: P1 }));
    await f4.svc.request(prepReq());
    await f4.st({ status: "stopped", submitted: true });
    await f4.chk({ status: "needs_review" });
    f4.browser.setCompleted();
    await f4.chk({ status: "ready" });
    expect(f4.jobs()["job-one"]).toMatchObject({ status: "stopped", remoteMayBeRunning: false });
    expect([typeof f4.jobs()["job-one"]?.submittedAt, nCalls(f4.browser.driver.stop), f4.browser.clicks()]).toEqual(["number", 1, 0]);
    const f5 = flowFx();
    f5.browser.failAfterClick();
    await f5.sb({ status: "needs_review", submitted: true });
    await f5.svc.close();
    const re5 = f5.mk();
    await f5.sb({ status: "needs_review", jobId: "job-one", submitted: true }, "job-one", undefined, re5);
    expect(f5.browser.driver.submit).toHaveBeenCalledTimes(1);
    await expect(re5.request({ ...subReq(), prompt: "A different request" } as BrowserRequest)).rejects.toThrow("another request");
    const f6 = flowFx();
    await f6.sb({ status: "running" }, "first");
    await f6.sb({ status: "needs_review", submitted: false }, "second");
    await f6.ask(subReq("third", "other-profile"), { status: "running" });
    await expect(f6.svc.request({ action: "poll", profileRef: "other-profile", jobId: "first" })).rejects.toThrow("different browser");
    const f7 = flowFx();
    const up = {
      action: "upload" as const, profileRef: "profile-one", jobId: "job-one", assetId: "picture-one",
      name: "reference.png", mimeType: "image/png", data: Buffer.from("png-image-data").toString("base64"), offset: 0, final: true,
    };
    await f7.ask(up, { offset: 14 });
    await f7.ask(up, { offset: 14 });
    await f7.ask({ ...subReq(), referenceIds: ["picture-one"] } as BrowserRequest, { status: "running" });
    const refPath = vi.mocked(f7.browser.driver.submit).mock.calls[0]![0].referencePaths[0]!;
    expect([refPath, fs.readFileSync(refPath, "utf8")]).toEqual([path.join(f7.root, "jobs/profile-one/job-one/picture-one.png"), "png-image-data"]);
    await expect(f7.svc.request({ ...up, data: Buffer.alloc(1024 * 1024 + 1).toString("base64") })).rejects.toThrow("upload chunk");
    await expect(f7.svc.request({ action: "check", profileRef: "../cookies" })).rejects.toThrow("profile");
    const f8 = flowFx();
    const u1 = { ...up, data: Buffer.from("first").toString("base64"), final: false };
    await f8.svc.request(u1);
    await f8.svc.close();
    fs.appendFileSync(path.join(f8.root, "jobs/profile-one/job-one/picture-one.png"), "second");
    const re8 = f8.mk();
    await f8.ask({ ...u1, data: Buffer.from("second").toString("base64"), offset: 5, final: true }, { offset: 11 }, undefined, re8);
    await f8.ask({ ...subReq(), referenceIds: ["picture-one"] } as BrowserRequest, { status: "running" }, undefined, re8);
    const f9 = flowFx();
    f9.browser.setChecked("needs_review");
    const u9 = { ...up, assetId: "reference-one", data: Buffer.from("unchanged-reference").toString("base64") };
    const r9 = { ...subReq(), referenceIds: ["reference-one"] } as BrowserRequest;
    await f9.svc.request(u9);
    await f9.ask(r9, { status: "needs_review", submitted: false });
    await expect(f9.svc.request({ ...u9, data: Buffer.from("modified-reference!").toString("base64") })).rejects.toThrow("offset");
    await expect(f9.svc.request({ ...u9, data: Buffer.from("unchanged").toString("base64") })).rejects.toThrow("content changed");
    await expect(f9.svc.request({ ...u9, assetId: "new-reference" })).rejects.toThrow("identity changed");
    f9.browser.setChecked("ready");
    await f9.ask(u9, { status: "ready", submitted: false });
    await f9.ask(r9, { status: "running", submitted: true });
    await expect(f9.svc.request(u9)).rejects.toThrow("cannot change after submission");
    expect(f9.browser.clicks()).toBe(1);
    const f10 = flowFx();
    await f10.svc.request(subReq());
    f10.browser.setCompleted();
    await f10.pl({ status: "completed" });
    const dl = await f10.svc.request(f10.act("download", { jobId: "job-one" }));
    expect(dl.file).toMatchObject({ name: "result.mp4", mimeType: "video/mp4", size: 32 });
    expect(JSON.stringify(dl)).not.toContain(f10.root);
    const rd = await f10.svc.request(f10.act("read", { jobId: "job-one", offset: 0, length: 12 }));
    expect(Buffer.from(rd.data!, "base64").toString("ascii", 4, 8)).toBe("ftyp");
    await expect(f10.svc.request(f10.act("read", { jobId: "job-one", offset: 0, length: 1024 * 1024 + 1 }))).rejects.toThrow("range");
    const f11 = flowFx();
    f11.browser.driver.download = vi.fn(async () => null);
    await f11.svc.request(subReq());
    f11.browser.setCompleted();
    await f11.ask(f11.act("download", { jobId: "job-one" }), { status: "needs_review", submitted: true, remoteId: "job-one" });
    const f12 = flowFx();
    await f12.svc.request(subReq());
    await f12.st({ status: "stopped", message: expect.stringContaining("可能仍在继续") });
    await f12.sb({ status: "needs_review" }, "other-job");
    await f12.chk({ status: "needs_review" });
    f12.browser.setCompleted();
    await f12.chk({ status: "ready" });
    await f12.pl({ status: "stopped", submitted: true });
    expect(f12.jobs()["job-one"]).toMatchObject({ status: "stopped", remoteMayBeRunning: false });
    await f12.sb({ status: "running", submitted: true }, "new-job");
    const f13 = flowFx();
    await f13.svc.request(subReq());
    await f13.svc.request(f13.act("stop", { jobId: "job-one" }));
    f13.browser.setCompleted();
    await f13.sb({ status: "running" }, "new-job");
    expect(vi.mocked(f13.browser.driver.submit).mock.calls.map(([i]) => i.job.id)).toEqual(["job-one", "new-job"]);
  });

  it("routes Flow control over local and authenticated remote Env agents with isolation", async () => {
    const root = useTempDir("kulo-flow-env-");
    const locB = mockBrowser();
    const locSvc = new FlowBrowserService({ rootDir: path.join(root, "private-browser"), driverFactory: async () => locB.driver });
    const locMgr = new EnvManager({ localRootDir: path.join(root, "env"), browserService: locSvc });
    await locMgr.start();
    registerCleanup(() => locMgr.close());
    expect(locMgr.getEnvDescriptor("local")?.capabilities).toContain("flow-browser");
    expect(await locMgr.requestBrowser("local", { action: "check", profileRef: "profile-one" })).toMatchObject({ status: "ready" });
    await expect(locMgr.authorizeProjectDirectory("local", {
      projectId: "cookie", path: locSvc.rootDir, operationId: "cookie",
    })).rejects.toThrow("protected");
    const remB = mockBrowser();
    remB.setChecked("needs_login");
    const h1 = await wsEnvHost({ device: "dev-tok" });
    const remSvc = new FlowBrowserService({ rootDir: path.join(root, "rem-browser"), driverFactory: async () => remB.driver });
    const agent = new KuloEnvAgent({
      hubUrl: h1.url, envId: "device", authToken: "dev-tok", rootDir: path.join(root, "rem-env"), browserService: remSvc, reconnect: false,
    });
    await agent.start();
    registerCleanup(() => agent.stop());
    const rb = (r: BrowserRequest) => h1.mgr.requestBrowser("device", r);
    expect(await rb({ action: "open", profileRef: "profile-one" })).toMatchObject({ status: "needs_login", profileRef: "profile-one" });
    expect(await rb({ action: "check", profileRef: "profile-one" })).toMatchObject({ status: "needs_login" });
    await expect(rb({ action: "check", profileRef: "profile-one", takeover: "true" } as never)).rejects.toThrow("takeover");
    remB.setChecked("ready");
    expect(await rb({ action: "check", profileRef: "profile-one", takeover: true })).toMatchObject({ status: "ready" });
    expect([nCalls(remB.driver.close), nCalls(remB.driver.submit)]).toEqual([0, 0]);
    expect(await rb(subReq())).toMatchObject({ status: "running", submitted: true });
    const h2 = await wsEnvHost({ first: "first-tok", second: "second-tok", device: "real-tok" });
    await expect(h2.connect("device", "wrong-tok")).rejects.toThrow();
    await expect(h2.mgr.requestBrowser("device", { action: "check", profileRef: "one" })).rejects.toThrow("offline");
    const [c1, c2] = [await h2.connect("first", "first-tok"), await h2.connect("second", "second-tok")];
    const m1 = c1.mark();
    const resp = h2.mgr.requestBrowser("first", { action: "check", profileRef: "one" });
    type BReqMsg = Extract<HubToEnvControlMessage, { type: "hub.browser_request" }>;
    const req = await c1.waitForJson<BReqMsg>((m) => m.type === "hub.browser_request", { after: m1 });
    let settled = false;
    void resp.then(() => { settled = true; }, () => { settled = true; });
    c2.send({ type: "env.browser_result", requestId: req.requestId, result: { status: "ready", profileRef: "one" } });
    await new Promise((r) => setTimeout(r, 15));
    expect(settled).toBe(false);
    c1.send({ type: "env.browser_result", requestId: req.requestId, result: { status: "ready", profileRef: "wrong-profile" } });
    await expect(resp).rejects.toThrow("Invalid Flow browser response");
    const m2 = c1.mark();
    const inflight = h2.mgr.requestBrowser("first", subReq());
    const rej = expect(inflight).rejects.toThrow("disconnected");
    await c1.waitForJson((m) => m.type === "hub.browser_request", { after: m2 });
    await c1.close();
    await rej;
  });
});

describe("main Chrome Flow native quote & fixed driver", () => {
  it("parses exact native quotes and validates Flow project URLs", () => {
    expect(parseFlowNativeQuote(Q5)).toEqual({ credits: 5, outputs: 1 });
    expect(parseFlowNativeQuote(Q5.replace("5", "0"))).toEqual({ credits: 0, outputs: 1 });
    expect(parseFlowNativeQuote("大概需要5点数，4秒视频")).toBeUndefined();
    expect(parseFlowNativeQuote(`${Q5}${Q5.replace("5", "8")}`)).toBeUndefined();
    expect(flowProjectUrl(`${PROJ}?source=fixture`)).toBe(PROJ);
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
    fs.writeFileSync(cfg, "{}");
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
      expect(await drv.check()).toMatchObject({ status: "ready" });
      expect(await drv.prepare(st.input, st.beforePrepare)).toMatchObject({ status: "ready", prepared: true });
      st.job.status = "stopped";
      expect(await drv.stop(st.job)).toMatchObject({ status: "stopped", submitted: false });
      expect(await drv.stop(st.job)).toMatchObject({ status: "stopped", submitted: false });
      expect(await ev("()=>window.rejections")).toBe(1);
      const prepped = await drv.prepare(f.input, f.beforePrepare);
      expect(prepped).toMatchObject({ status: "ready", prepared: true, quote: { credits: 5, outputs: 1 } });
      f.job.quote = prepped.quote;
      expect(await drv.submit(f.input, f.beforeSubmit)).toMatchObject({ status: "running" });
      expect(await drv.submit(f.input, f.beforeSubmit)).toMatchObject({ status: "running" });
      expect([await ev("()=>window.approvals"), f.nSub()]).toEqual([1, 1]);
      expect(await drv.poll(f.job)).toMatchObject({ status: "completed", mediaUrl: MEDIA });
      const origU = await ev('()=>{const r=document.querySelectorAll(".user-row");return r[r.length-1].innerText;}');
      await ev('()=>{const r=document.querySelectorAll(".user-row");r[r.length-1].textContent="unrelated";}');
      expect(await drv.poll(f.job)).toMatchObject({ status: "needs_review" });
      await ev('(t)=>{const r=document.querySelectorAll(".user-row");r[r.length-1].textContent=t;}', origU);
      f.job.mediaUrl = MEDIA;
      const dest = path.join(dir, "output.mp4");
      expect(await drv.download(f.job, dest)).toMatchObject({ name: `flow-${f.job.id}.mp4`, mimeType: "video/mp4", size: mp4.length });
      expect([fs.readFileSync(dest), await ev("()=>window.paidUpscales||0"), await ev("()=>window.approvals")]).toEqual([mp4, 0, 1]);
      await drv.close();
      obs = undefined;
      expect((await cli(["tab", "list"])).tabs).toEqual(expect.arrayContaining([expect.objectContaining({ url: EDITOR })]));
    } finally {
      await cli(["close"]);
    }
  }, 60_000);

  it("enforces fixed driver prepare, approve, always-confirm, recovery, stop & download safety", async () => {
    const f0 = driverFx();
    f0.session.check.mockResolvedValue({ status: "needs_connection", tabs: [] });
    expect(await f0.driver.check()).toMatchObject({ status: "needs_login" });
    expect(f0.session.open).not.toHaveBeenCalled();
    f0.session.open.mockImplementation(async () => {
      f0.session.check.mockResolvedValue({ status: "ready", tabs: [{ id: 7, url: PROJ }] });
      return { status: "ready", tabs: [{ id: 7, url: PROJ }] };
    });
    expect(await f0.driver.open()).toMatchObject({ status: "ready" });
    f0.session.check.mockResolvedValue({ status: "needs_connection", tabs: [] });
    expect(await f0.driver.check()).toMatchObject({ status: "needs_login" });
    expect(await f0.driver.open()).toMatchObject({ status: "ready" });
    expect(f0.session.open).toHaveBeenCalledTimes(2);
    const f1 = driverFx();
    f1.state.media.push({ url: MEDIA });
    f1.onFill(() => expect(f1.beforePrepare).toHaveBeenCalledTimes(1));
    await f1.prep();
    expect([f1.job.baselineUrls, f1.sent(), f1.approved(), f1.nSub()]).toEqual([[MEDIA], 1, 0, 0]);
    const filled = f1.calls.find((c) => c.kind === "fill")!.input as string;
    expect(filled).toContain(`[Kulo job:${f1.job.id}]`);
    expect(filled).toContain("仅为本任务生成 1 个视频");
    for (const op of f1.calls.filter((c) => c.code)) {
      expect(op.code).not.toContain(f1.input.prompt);
      expect(op.code).not.toContain(f1.job.id);
    }
    f1.beforePrepare.mockClear();
    await f1.prep();
    expect([f1.nPrep(), f1.sent(), f1.approved()]).toEqual([0, 1, 0]);
    f1.state.requestMarkers = [];
    f1.state.confirmations = [];
    await f1.prepIs({ status: "needs_review" });
    expect(f1.sent()).toBe(1);
    for (const cond of ["unknown-settings", "draft", "multiple-prompts", "existing-card", "references", "explicit-model", "explicit-duration"]) {
      const f = driverFx();
      if (cond === "unknown-settings") f.setSettings(false);
      if (cond === "draft") f.state.promptValue = "A user draft";
      if (cond === "multiple-prompts") f.state.promptCount = 2;
      if (cond === "existing-card") f.state.confirmations = [{ text: Q5, context: "", approveIndex: 0, checked: false, disabled: false }];
      if (cond === "references") f.input.referencePaths = ["/private/reference.png"];
      if (cond === "explicit-model") f.input.modelId = "Veo 3.1 Lite";
      if (cond === "explicit-duration") f.input.durationSeconds = 4;
      await f.prepIs({ status: "needs_review" });
      expect([f.nPrep(), f.sent(), f.approved()]).toEqual([cond === "unknown-settings" ? 1 : 0, 0, 0]);
    }
    const f2 = driverFx();
    f2.state.alwaysConfirm = false;
    await f2.prep();
    expect(f2.state.alwaysConfirm).toBe(true);
    f2.state.alwaysConfirm = false;
    f2.onApprove(() => expect(f2.beforeSubmit).toHaveBeenCalledTimes(1));
    await f2.subIs({ status: "running", submitted: true });
    expect([f2.state.alwaysConfirm, f2.sent(), f2.approved(), f2.calls.filter((c) => c.kind.startsWith("click:始终 ")).length])
      .toEqual([true, 1, 1, 2]);
    expect(f2.calls.filter((c) => ["click:开始生成", "click:批准", "click:在项目中一律批准"].includes(c.kind)))
      .toEqual([{ kind: "click:开始生成" }, { kind: "click:批准" }]);
    const afterSub = f2.calls.slice(f2.calls.findIndex((c) => c.kind === "durable:submit"));
    expect(afterSub.filter((c) => c.kind.startsWith("click:"))).toEqual([{ kind: "click:批准" }]);
    f2.beforeSubmit.mockClear();
    await f2.subIs({ status: "running" });
    expect([f2.nSub(), f2.approved()]).toEqual([0, 1]);
    for (const cond of ["owner", "outputs", "credits", "duration", "model", "multiple-cards", "duplicate-request", "no-settings"]) {
      const f = driverFx();
      await f.prep();
      const card = f.state.confirmations[0]!;
      if (cond === "owner") card.ownerJobId = "different-job";
      if (cond === "outputs") card.text = Q5.replace("1 个", "2 个");
      if (cond === "credits") card.text = Q5.replace("5 个", "10 个");
      if (cond === "duration") f.input.durationSeconds = 4;
      if (cond === "model") f.input.modelId = "veo-3.1-lite";
      if (cond === "multiple-cards") f.state.confirmations.push(copy(card));
      if (cond === "duplicate-request") f.state.requestMarkers.push(f.job.id);
      if (cond === "no-settings") f.setSettings(false);
      await f.subIs({ status: "needs_review" });
      expect([f.nSub(), f.approved()]).toEqual([0, 0]);
    }
    const fMut = driverFx();
    await fMut.prep();
    const mutCb = vi.fn(() => {
      fMut.job.submittedAt = 20;
      fMut.state.confirmations[0]!.text = Q5.replace("5 个", "20 个");
    });
    await fMut.subIs({ status: "needs_review" }, fMut.driver, mutCb);
    await fMut.subIs({ status: "needs_review" }, fMut.driver, mutCb);
    expect([mutCb.mock.calls.length, fMut.approved(), fMut.sent()]).toEqual([1, 0, 1]);
    const fRev = driverFx();
    await fRev.prep();
    await expect(fRev.driver.submit(fRev.input, () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
    expect(fRev.approved()).toBe(0);
    const fUncS = driverFx();
    fUncS.throwAfterRun("connection lost after send");
    await expect(fUncS.driver.prepare(fUncS.input, fUncS.beforePrepare)).rejects.toThrow("connection lost after send");
    await fUncS.prepIs({ status: "ready", prepared: true }, fUncS.newDrv());
    expect([Boolean(fUncS.job.preparedAt), fUncS.sent(), fUncS.approved(), fUncS.nPrep()]).toEqual([true, 1, 0, 1]);
    const fRel = driverFx();
    fRel.setSettings(false);
    await fRel.prepIs({ status: "needs_review", preparationSent: false });
    expect([fRel.sent(), Boolean(fRel.job.preparedAt)]).toEqual([0, true]);
    delete fRel.job.preparedAt;
    delete fRel.job.quote;
    fRel.setSettings(true);
    await fRel.prep();
    await fRel.subIs({ status: "running" });
    expect([fRel.sent(), fRel.approved()]).toEqual([1, 1]);
    const fRpc = driverFx();
    fRpc.session.run.mockRejectedValueOnce(new Error("unknown RPC failure"));
    await expect(fRpc.driver.prepare(fRpc.input, fRpc.beforePrepare)).rejects.toThrow("unknown RPC failure");
    const rRpc = await fRpc.newDrv().prepare(fRpc.input, fRpc.beforePrepare);
    expect([rRpc.status, rRpc.preparationSent, fRpc.sent()]).toEqual(["needs_review", undefined, 0]);
    const fObs = driverFx();
    await fObs.prep();
    Object.assign(fObs.state.confirmations[0]!, { checked: true, disabled: true });
    fObs.clr();
    fObs.beforePrepare.mockClear();
    await fObs.prepIs({ status: "running", submitted: true, quote: { credits: 5, outputs: 1 } });
    expect([fObs.runs(), fObs.nPrep(), fObs.approved(), fObs.sent()]).toEqual([0, 0, 0, 1]);
    const fUncA = driverFx();
    await fUncA.prep();
    fUncA.throwAfterRun("connection lost after approval", true);
    await expect(fUncA.driver.submit(fUncA.input, fUncA.beforeSubmit)).rejects.toThrow("connection lost after approval");
    fUncA.clr();
    await fUncA.subIs({ status: "running" }, fUncA.newDrv());
    expect([fUncA.runs(), fUncA.approved(), fUncA.nSub()]).toEqual([0, 1, 1]);
    const fStop = driverFx();
    await fStop.prep();
    fStop.job.status = "stopped";
    await fStop.prepIs({ status: "needs_review" });
    await fStop.subIs({ status: "needs_review" });
    await fStop.stopIs({ status: "stopped", submitted: false, remoteUrl: PROJ });
    fStop.clr();
    await fStop.stopIs({ status: "stopped" });
    expect([fStop.runs(), fStop.rejected(), fStop.approved(), fStop.sent()]).toEqual([0, 1, 0, 1]);
    for (const ch of ["single", "always"] as const) {
      const f = driverFx();
      await f.prep();
      if (ch === "single") await f.driver.submit(f.input, f.beforeSubmit);
      else Object.assign(f.state.confirmations[0]!, { alwaysApproved: true, disabled: true });
      f.clr();
      await f.stopIs({ status: "running", submitted: true, remoteUrl: PROJ });
      expect([f.runs(), f.rejected(), f.approved()]).toEqual([0, 0, ch === "single" ? 1 : 0]);
    }
    const fThink = driverFx();
    await fThink.prep();
    const origCard = fThink.state.confirmations.pop()!;
    fThink.job.status = "stopped";
    fThink.clr();
    await fThink.stopIs({ status: "needs_review" });
    expect([fThink.runs(), fThink.rejected()]).toEqual([0, 0]);
    fThink.state.confirmations.push(origCard);
    await fThink.stopIs({ status: "stopped" });
    expect([fThink.rejected(), fThink.sent(), fThink.approved()]).toEqual([1, 1, 0]);
    for (const c of ["foreign", "multiple", "duplicate-marker"]) {
      const f = driverFx();
      await f.prep();
      if (c === "foreign") f.state.confirmations[0]!.ownerJobId = "another-job";
      if (c === "multiple") f.state.confirmations.push(copy(f.state.confirmations[0]!));
      if (c === "duplicate-marker") f.state.requestMarkers.push(f.job.id);
      f.clr();
      await f.stopIs({ status: "needs_review" });
      expect([f.runs(), f.rejected(), f.approved()]).toEqual([0, 0, 0]);
    }
    const fRace = driverFx();
    await fRace.prep();
    const runR = fRace.session.run.getMockImplementation()!;
    fRace.session.run.mockImplementationOnce(async (...a) => {
      Object.assign(fRace.state.confirmations[0]!, { checked: true, disabled: true });
      return runR(...a);
    });
    await fRace.stopIs({ status: "running", submitted: true });
    expect([fRace.rejected(), fRace.approved()]).toEqual([0, 0]);
    const fLostR = driverFx();
    await fLostR.prep();
    fLostR.throwAfterRun("lost rejection receipt");
    await expect(fLostR.driver.stop(fLostR.job)).rejects.toThrow("lost rejection receipt");
    fLostR.clr();
    await fLostR.stopIs({ status: "stopped" });
    expect([fLostR.runs(), fLostR.rejected(), fLostR.sent()]).toEqual([0, 1, 1]);
    const fDl = driverFx();
    await fDl.prep();
    await fDl.driver.submit(fDl.input, fDl.beforeSubmit);
    fDl.clr();
    fDl.state.media.push({ url: MEDIA, ownerJobId: "another-job" });
    await fDl.pollIs({ status: "running" });
    fDl.state.media[0]!.ownerJobId = fDl.job.id;
    await fDl.pollIs({ status: "completed", mediaUrl: MEDIA });
    fDl.job.mediaUrl = MEDIA;
    expect(await fDl.driver.download(fDl.job, "/controlled/output.mp4")).toEqual({ name: `flow-${fDl.job.id}.mp4`, mimeType: "video/mp4", size: 128 });
    expect(fDl.session.runProjectNavigation).toHaveBeenCalledWith(7, PROJ, expect.any(String), { jobId: fDl.job.id, projectUrl: PROJ, mediaUrl: MEDIA });
    expect(fDl.session.download).toHaveBeenCalledWith(7, expect.any(String), "/controlled/output.mp4");
    fDl.session.download.mockResolvedValueOnce({ status: "pending", message: "not ready" } as never);
    expect(await fDl.driver.download(fDl.job, "/controlled/output.mp4")).toBeNull();
    fDl.state.media.push({ url: MEDIA.replace("123456789012", "123456789014"), ownerJobId: fDl.job.id });
    await fDl.pollIs({ status: "needs_review" });
    await fDl.driver.close();
    expect([fDl.runs(), fDl.session.close.mock.calls.length]).toEqual([0, 1]);
  });
});

describe("main Chrome boundary, pinned native daemon & media download", () => {
  it("enforces MainChromeFlowSession scoping, JSON input, nonce, nav & blob checks", async () => {
    const fx0 = chromeFx();
    const rel = Promise.withResolvers<void>();
    const fac = vi.fn(async () => {
      await rel.promise;
      return fx0.conn;
    });
    const r0 = tmpShort("kulo-main-");
    const s0 = new MainChromeFlowSession({ rootDir: r0, connectionFactory: fac });
    registerCleanup(() => s0.close());
    expect(await s0.check()).toMatchObject({ status: "needs_connection", tabs: [] });
    expect(fac).not.toHaveBeenCalled();
    await s0.open();
    await vi.waitFor(() => expect(fac).toHaveBeenCalledOnce());
    await s0.open();
    expect(fac).toHaveBeenCalledOnce();
    rel.resolve();
    await vi.waitFor(async () => expect((await s0.check()).status).toBe("ready"));
    expect(fs.statSync(r0).mode & 0o777).toBe(0o700);
    const fx1 = chromeFx();
    fx1.setPages([
      "https://mail.google.com/inbox", `${P1}?secret=hidden`, "https://labs.google/fx/tools/flow/project/two",
      "https://labs.google/fx/tools/whisk", "https://flow.google.com.evil.example/project/three",
      "http://flow.google.com/project/four", "https://flow.google.com:8443/project/five",
    ].map(fx1.mkPage));
    const c1 = await openChrome(fx1);
    expect(c1.tabs.map((t) => t.url)).toEqual([P1, "https://labs.google/fx/tools/flow/project/two"]);
    expect(JSON.stringify(await c1.session.check())).not.toMatch(/secret|mail|whisk|evil|private-account/);
    await expect(c1.session.run(999, "() => marker()")).rejects.toThrow("not authorized");
    expect(await c1.run("() => marker()")).toBe("visible-flow-control");
    expect(fx1.pages[0]!.marker).not.toHaveBeenCalled();
    const prompt = "'); throw new Error('injected'); //\n${process.env.SECRET}";
    expect(await c1.run("(input) => input.prompt", { prompt })).toBe(prompt);
    expect(await c1.session.evaluate(c1.id, "i => ({value:i.value})", { value: "visible label" })).toEqual({ value: "visible label" });
    await expect(c1.run("() => 1", "x".repeat(2 * 1024 * 1024 + 1))).rejects.toThrow("limit");
    const c2 = await openChrome();
    c2.fx.pages[0]!.setUrl("https://accounts.google.com/");
    await expect(c2.run("() => marker()")).rejects.toThrow("outside the authorized scope");
    expect(c2.fx.pages[0]!.marker).not.toHaveBeenCalled();
    c2.fx.setPages([c2.fx.mkPage(P1)]);
    expect((await c2.session.check()).status).toBe("ready");
    await expect(c2.run("() => marker()")).rejects.toThrow("not authorized");
    const c3 = await openChrome();
    await expect(c3.run("() => { location.href='https://flow.google.com/project/another'; return true; }"))
      .rejects.toThrow("outside the authorized scope");
    expect((await c3.session.check()).status).toBe("ready");
    const c4 = await openChrome();
    const orig4 = vi.mocked(c4.fx.conn.request).getMockImplementation()!;
    vi.mocked(c4.fx.conn.request).mockImplementation(async (...a) => {
      const r = await orig4(...a);
      if (a[0].action === "evaluate") throw new Error("receipt lost: secret-account@example.com");
      return r;
    });
    await expect(c4.run("() => marker()")).rejects.toThrow("not confirmed");
    expect(await c4.session.check()).toMatchObject({ status: "needs_connection", tabs: [] });
    await expect(c4.run("() => marker()")).rejects.toThrow("not authorized");
    expect([c4.factory.mock.calls.length, c4.fx.pages[0]!.marker.mock.calls.length, nCalls(c4.fx.conn.close)]).toEqual([1, 1, 1]);
    expect(JSON.stringify(await c4.session.check())).not.toContain("secret-account");
    const c5 = await openChrome();
    const orig5 = vi.mocked(c5.fx.conn.request).getMockImplementation()!;
    vi.mocked(c5.fx.conn.request).mockImplementation(async (...a) =>
      a[0].action === "evaluate" ? { result: { nonce: "forged", status: "ok", value: true } } : orig5(...a));
    await expect(c5.run("() => true")).rejects.toThrow("invalid Flow receipt");
    expect(await c5.session.check()).toMatchObject({ status: "needs_connection" });
    const fxLate = chromeFx();
    const lateR = Promise.withResolvers<void>();
    const sLate = new MainChromeFlowSession({
      rootDir: tmpShort("kulo-main-"),
      connectionFactory: async () => {
        await lateR.promise;
        return fxLate.conn;
      },
    });
    await sLate.open();
    await sLate.close();
    lateR.resolve();
    await vi.waitFor(() => expect(fxLate.conn.close).toHaveBeenCalledOnce());
    expect(fxLate.conn.request).not.toHaveBeenCalled();
    const failFac = vi.fn(async () => { throw new Error("Missing Chrome: private-account@example.com"); });
    const sFail = new MainChromeFlowSession({ rootDir: tmpShort("kulo-main-"), connectionFactory: failFac });
    registerCleanup(() => sFail.close());
    await sFail.open();
    await vi.waitFor(() => expect(failFac).toHaveBeenCalledOnce());
    await new Promise((r) => setTimeout(r, 0));
    expect(await sFail.check()).toMatchObject({ status: "needs_connection" });
    await sFail.check();
    expect([failFac.mock.calls.length, JSON.stringify(await sFail.check()).includes("private-account")]).toEqual([1, false]);
    const fxNav = chromeFx();
    fxNav.setPages([fxNav.mkPage(PROJ)]);
    const cNav = await openChrome(fxNav);
    expect(await cNav.nav(PROJ, "(i)=>{location.href=i.url;return {clicked:true};}", { url: EDITOR })).toEqual({ url: EDITOR, value: { clicked: true } });
    expect((await cNav.session.check()).tabs).toEqual([{ id: cNav.id, url: EDITOR }]);
    expect(await cNav.run("() => marker()")).toBe("visible-flow-control");
    expect(await cNav.session.navigateProject(cNav.id, PROJ)).toEqual({ url: PROJ });
    const cnt = nCalls(fxNav.conn.request);
    await expect(cNav.nav(PROJ2, "() => marker()")).rejects.toThrow("not authorized");
    expect(fxNav.conn.request).toHaveBeenCalledTimes(cnt);
    for (const target of [
      `${PROJ2}/edit/1170a548-c3b3-4f43-bdf6-7d6c55ad3002`,
      `${PROJ}/edit/not-a-scene`, `${PROJ}/settings`, "https://accounts.google.com/",
    ]) {
      const fx = chromeFx();
      fx.setPages([fx.mkPage(PROJ)]);
      const c = await openChrome(fx);
      await expect(c.nav(PROJ, "(i)=>{location.href=i.url;return true;}", { url: target })).rejects.toThrow("outside the authorized scope");
      await expect(c.run("() => marker()")).rejects.toThrow("not authorized");
    }
    const cDl = await openChrome();
    const out1 = path.join(tmpShort("kulo-dl-"), "output.mp4");
    expect(await cDl.dl("() => marker()", out1)).toMatchObject({ status: "pending", message: expect.stringContaining("未重新生成") });
    expect(await cDl.dl("() => marker()", out1)).toMatchObject({ status: "pending" });
    expect([cDl.fx.pages[0]!.marker.mock.calls.length, fs.existsSync(out1)]).toEqual([1, false]);
    const cBlob = await openChrome();
    const big = mp4Bytes(1024 * 1024 + 17, 17);
    cBlob.fx.pages[0]!.fetch.mockImplementation(async () => new Response(big, { headers: { "content-type": "video/mp4" } }));
    const out2 = path.join(tmpShort("kulo-dl-"), "output.mp4");
    const src = "blob:https://flow.google.com/1170a548-c3b3-4f43-bdf6-7d6c55ad3002";
    const dlCode = "(i) => { marker(); return {delivered:true,source:i.source}; }";
    expect(await cBlob.dl(dlCode, out2, { source: src }))
      .toMatchObject({ status: "completed", file: { size: big.length, mimeType: "video/mp4", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect([fs.readFileSync(out2), fs.statSync(out2).mode & 0o777]).toEqual([big, 0o600]);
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
      expect(await cBadSrc.dl("i => ({delivered:true,source:i.source})", o, { source: bad })).toMatchObject({ status: "pending" });
      expect([cBadSrc.fx.pages[0]!.fetch.mock.calls.length, fs.existsSync(o)]).toEqual([0, false]);
    }
    for (const fail of ["magic", "mime", "size", "offset"]) {
      const c = await openChrome();
      const b = fail === "magic" ? Buffer.alloc(32) : mp4Bytes();
      c.fx.pages[0]!.fetch.mockImplementation(async () => new Response(b, {
        headers: {
          "content-type": fail === "mime" ? "text/html" : "video/mp4",
          ...(fail === "size" ? { "content-length": String(250 * 1024 * 1024 + 1) } : {}),
        },
      }));
      if (fail === "offset") {
        const orig = vi.mocked(c.fx.conn.request).getMockImplementation()!;
        vi.mocked(c.fx.conn.request).mockImplementation(async (...a) => {
          const r = await orig(...a);
          if (String(a[0].script).includes("state.blob.slice")) (r as { result: { value: { offset: number } } }).result.value.offset++;
          return r;
        });
      }
      const d = tmpShort("kulo-dl-");
      expect(await c.dl('() => ({delivered:true,source:"blob:https://flow.google.com/safe"})', path.join(d, "o.mp4"))).toMatchObject({ status: "pending" });
      expect(fs.readdirSync(d)).toEqual([]);
    }
  });

  it.skipIf(process.platform === "win32")("pins native daemon transport, validates identity/sidecars/framing & detach", async () => {
    const mkNative = async (tabs: unknown[] = [{ targetId: "FLOW_TARGET", url: PROJ }], connect = true) => {
      const cmds: Rec[] = [];
      let inv: { dir: string; sid: string } | undefined;
      let reply: ((cmd: Rec, sock: net.Socket) => void) | undefined;
      const runner: AgentCliRunner = vi.fn(async (inp) => {
        expect(inp.tool).toBe("agent-browser");
        if (inv) {
          expect([inp.args.includes("--pin-tab"), inp.args.includes("--auto-connect")]).toEqual([true, false]);
          return { success: true, data: { targetId: "FLOW_TARGET", url: PROJ } };
        }
        expect([inp.args.includes("--auto-connect"), inp.args.includes("--pin-tab")]).toEqual([true, false]);
        const dir = inp.env!.AGENT_BROWSER_SOCKET_DIR!;
        const sid = inp.args[inp.args.indexOf("--session") + 1]!;
        inv = { dir, sid };
        fs.writeFileSync(path.join(dir, `${sid}.pid`), String(process.pid));
        fs.writeFileSync(path.join(dir, `${sid}.version`), "0.43.0");
        const srv = net.createServer((sock) => {
          let buf = "";
          sock.on("data", (ch) => {
            buf += ch.toString();
            if (!buf.includes("\n")) return;
            const cmd = JSON.parse(buf);
            cmds.push(cmd);
            if (reply) reply(cmd, sock);
            else sock.end(`${JSON.stringify({ success: true, data: cmd.action === "tab_list" ? { tabs: [] } : { closed: true } })}\n`);
          });
        });
        registerCleanup(() => new Promise<void>((r) => srv.close(() => r())));
        await new Promise<void>((r) => srv.listen(path.join(dir, `${sid}.sock`), r));
        return { success: true, data: { tabs } };
      });
      const root = tmpShort("kulo-pin-");
      const conn = connect ? await openMainChromeAgentBrowser(root, undefined, runner) : undefined;
      return { conn: conn!, cmds, runner, root, setReply: (fn: typeof reply) => { reply = fn; }, id: () => inv! };
    };
    const f1 = await mkNative();
    expect(await f1.conn.request({ action: "tab_list" })).toEqual({ tabs: [] });
    expect([f1.cmds.length, f1.runner.mock.calls.length]).toEqual([1, 2]);
    expect(f1.cmds[0]!.id).toMatch(/^[a-f0-9]{32}$/);
    await f1.conn.close();
    expect([f1.cmds.map((c) => c.action), fs.existsSync(f1.id().dir)]).toEqual([["tab_list", "close"], false]);
    for (const mode of ["missing", "ambiguous", "invalid-target"]) {
      const tabs = mode === "missing" ? []
        : mode === "invalid-target" ? [{ targetId: "../escape", url: PROJ }]
        : [{ targetId: "FLOW_ONE", url: PROJ }, { targetId: "FLOW_TWO", url: PROJ2 }];
      const f = await mkNative(tabs, false);
      await expect(openMainChromeAgentBrowser(f.root, undefined, f.runner)).rejects.toThrow("重新连接");
      expect([f.runner.mock.calls.length, f.cmds.map((c) => c.action), fs.existsSync(f.id().dir)]).toEqual([1, ["close"], false]);
    }
    for (const field of ["version", "pid"]) {
      const f = await mkNative();
      const fp = path.join(f.id().dir, `${f.id().sid}.${field}`);
      fs.writeFileSync(fp, field === "version" ? "0.0.0" : String(process.pid + 1));
      await expect(f.conn.request({ action: "tab_list" })).rejects.toThrow("connection was lost");
      await expect(f.conn.close()).rejects.toThrow("identity changed");
      expect([f.cmds.length, f.runner.mock.calls.length]).toEqual([0, 2]);
      fs.writeFileSync(fp, field === "version" ? "0.43.0" : String(process.pid));
      await f.conn.close();
    }
    const fSide = await mkNative();
    fSide.setReply((cmd, sock) => {
      expect(cmd.action).toBe("close");
      fs.rmSync(path.join(fSide.id().dir, `${fSide.id().sid}.pid`));
      fs.rmSync(path.join(fSide.id().dir, `${fSide.id().sid}.version`));
      sock.end(`${JSON.stringify({ success: true, data: { closed: true } })}\n`);
    });
    await fSide.conn.close();
    expect([fs.existsSync(fSide.id().dir), fSide.cmds.length]).toEqual([false, 1]);
    const fDet = await mkNative();
    let att = 0;
    fDet.setReply((_c, sock) => {
      if (++att === 1) sock.destroy();
      else sock.end(`${JSON.stringify({ success: true, data: { closed: true } })}\n`);
    });
    await expect(fDet.conn.close()).rejects.toThrow("could not detach");
    expect(fs.existsSync(fDet.id().dir)).toBe(true);
    await fDet.conn.close();
    expect([fs.existsSync(fDet.id().dir), fDet.cmds.map((c) => c.action)]).toEqual([false, ["close", "close"]]);
    for (const mode of ["malformed", "extra-line", "oversized"]) {
      const f = await mkNative();
      const raw = mode === "malformed" ? "not json\n"
        : mode === "extra-line" ? '{"success":true,"data":{}}\n{}\n'
        : `${JSON.stringify({ success: true, data: { text: "x".repeat(2 * 1024 * 1024) } })}\n`;
      f.setReply((_c, sock) => sock.end(raw));
      await expect(f.conn.request({ action: "evaluate", script: "1" })).rejects.toThrow(/not confirmed|limit/);
      f.setReply(undefined);
      await f.conn.close();
      expect([f.cmds.length, f.runner.mock.calls.length]).toEqual([2, 2]);
    }
  });

  it("downloads verified signed HTTPS Flow media without credentials & rejects bad responses", async () => {
    const src = "https://storage.googleapis.com/flow-media/one.mp4?signature=private";
    const opts = { expectedMediaUrl: "https://storage.googleapis.com/flow-media/one.mp4", allowedHosts: ["storage.googleapis.com"] };
    const dest = path.join(tmpShort("kulo-m-"), "output.mp4");
    const okFetch = vi.fn(async () => new Response(mp4Bytes()));
    expect(await downloadFlowMedia(src, dest, { ...opts, fetch: okFetch }))
      .toMatchObject({ status: "completed", file: { name: "output.mp4", mimeType: "video/mp4", size: 32 } });
    expect([fs.readFileSync(dest), fs.statSync(dest).mode & 0o777]).toEqual([mp4Bytes(), 0o600]);
    expect(okFetch.mock.calls[0]![1]).toMatchObject({
      method: "GET", credentials: "omit", redirect: "manual",
      referrerPolicy: "no-referrer", headers: { Accept: "video/mp4" },
    });
    expect(JSON.stringify(okFetch.mock.calls[0]![1])).not.toMatch(/cookie|authorization/i);
    for (const bad of [
      "http://storage.googleapis.com/flow-media/one.mp4", "https://storage.googleapis.com/flow-media/other.mp4",
      "https://evil.example/flow-media/one.mp4", "https://u:p@storage.googleapis.com/flow-media/one.mp4",
    ]) {
      const f = vi.fn();
      const d = tmpShort("kulo-m-");
      expect(await downloadFlowMedia(bad, path.join(d, "o.mp4"), { ...opts, fetch: f })).toMatchObject({ status: "pending" });
      expect([f.mock.calls.length, fs.readdirSync(d)]).toEqual([0, []]);
    }
    for (const status of [401, 403, 404]) {
      const d = tmpShort("kulo-m-");
      const f = vi.fn(async () => new Response("no", { status }));
      const r = await downloadFlowMedia(src, path.join(d, "o.mp4"), { ...opts, fetch: f });
      expect([r.status, JSON.stringify(r).includes("signature"), f.mock.calls.length, fs.readdirSync(d)]).toEqual(["pending", false, 1, []]);
    }
    const dRed = tmpShort("kulo-m-");
    const redF = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://evil.example/one.mp4" } }));
    expect(await downloadFlowMedia(src, path.join(dRed, "o.mp4"), { ...opts, fetch: redF })).toMatchObject({ status: "pending" });
    expect(await downloadFlowMedia(src, path.join(dRed, "o.mp4"), { ...opts, fetch: vi.fn(async () => new Response("<html>login</html>")) }))
      .toMatchObject({ status: "pending" });
    expect([redF.mock.calls.length, fs.readdirSync(dRed)]).toEqual([1, []]);
    const errF = vi.fn(async () => { throw new TypeError("CORS: private signature"); });
    expect(await downloadFlowMedia(src, path.join(dRed, "o.mp4"), { ...opts, fetch: errF })).toMatchObject({ status: "pending" });
    await expect(downloadFlowMedia(src, path.join(dRed, "missing/o.mp4"), { ...opts, fetch: errF })).rejects.toThrow("storage is unavailable");
    expect(errF).toHaveBeenCalledTimes(1);
  });
});

describe("Orchestrator -> Worker browser session ownership handoff", () => {
  const dispArgs = (id: string, extra: Rec = {}) =>
    ({ command_id: id, title: "t", goal: "g", scope: "s", role: "coder", inherit_browser_session: true, ...extra });
  const searchB = () => toolTurn("tool_search", { query: "kulo_browser", limit: 2 });

  it("transfers session atomically, bumps epoch, protects from idleTimer & binds preview", async () => {
    const gate = Promise.withResolvers<void>();
    registerCleanup(() => gate.resolve());
    let workerPrompt = "";
    const f = await handoffHub({
      idleMs: 120,
      onNative: async (_e, r) => {
        if (r.action === "get-url") await gate.promise;
      },
      respond: (ctx) => {
        const tools = collectContextTools(ctx);
        if (tools.has("kulo_report")) {
          const u = ctx.messages.find((m) => m.role === "user");
          if (u) workerPrompt = contentText(u.content);
          if (!tools.has("kulo_browser")) return searchB();
          return allToolResults(ctx, "kulo_browser").length === 0 ? toolTurn("kulo_browser", { action: "get-url" }) : reportTurn("done");
        }
        if (!tools.has("kulo_browser")) return searchB();
        if (lastUserText(ctx).includes("#new")) {
          return toolResults(ctx, "kulo_browser").length === 0
            ? toolTurn("kulo_browser", { action: "open", url: "https://docs.example.com" }) : textTurn("ok");
        }
        if (toolResults(ctx, "kulo_browser").length === 0) {
          return toolTurn("kulo_browser", { action: "open", url: "https://admin.example.com/dashboard" });
        }
        return toolResults(ctx, "kulo_dispatch").length === 0 ? toolTurn("kulo_dispatch", dispArgs("cmd-inh-ok")) : textTurn("ok");
      },
    });
    await f.say("#go");
    await vi.waitFor(() => expect(f.native.mock.calls.some(([, r]) => r.action === "get-url")).toBe(true), { timeout: 10_000, interval: 20 });
    const S1 = f.sidOf("open");
    expect(f.sidOf("get-url")).toBe(S1);
    const dRes = (await f.dispatches())[0]!;
    expect([dRes.browser_session_inherited, dRes.browser_session_inherit_reason]).toEqual([true, undefined]);
    const tid = (dRes.ticket as { id: string }).id;
    const st = await f.doc();
    const tk = st!.tickets[tid]!;
    expect([tk.inheritedBrowserSession, tk.deviceStateTouched, canSwitchEnvDuringRecovery(tk), st!.topics?.root?.browserSessionEpoch])
      .toEqual([{ envId: "local", sessionId: S1 }, true, false, 2]);
    expect(workerPrompt).toContain("<inherited_browser_session>");
    expect(workerPrompt).toContain("get-url");
    const prevs = await f.hub.listComputerPreviews("root");
    expect([
      prevs.some((p) => p.ticketId === tid && p.tool === "browser"),
      prevs.some((p) => p.ticketId.startsWith("chat:root:browser:")),
    ]).toEqual([true, false]);
    await new Promise((r) => setTimeout(r, 220));
    expect([f.openSessions.has(S1), f.closed(S1)]).toEqual([true, false]);
    await f.say("#new");
    const opens = f.native.mock.calls.filter(([, r]) => r.action === "open");
    const S2 = f.sidOf("open", 1);
    expect([opens.length, S2 !== S1]).toEqual([2, true]);
    await vi.waitFor(() => expect(f.openSessions.has(S2)).toBe(false), { timeout: 2_000, interval: 25 });
    expect(f.openSessions.has(S1)).toBe(true);
    gate.resolve();
    await vi.waitFor(async () => {
      const s = await f.doc();
      expect([s?.tickets[tid]?.status, Boolean(s?.tickets[tid]?.cleanupPending)]).toEqual(["ready", false]);
    }, { timeout: 10_000, interval: 25 });
    expect([f.openSessions.size, f.closed(S1), (await f.doc())?.tickets[tid]?.inheritedBrowserSession]).toEqual([0, true, undefined]);
  });

  it("degrades cleanly on ineligible handoff conditions & verifies routing/tombstone units", async () => {
    const simpleOpenDispatch = (cmdId: string): ScriptedFn => (ctx) => {
      const tools = collectContextTools(ctx);
      if (tools.has("kulo_report")) return reportTurn("done");
      if (!tools.has("kulo_browser")) return searchB();
      if (allToolResults(ctx, "kulo_browser").length === 0) return toolTurn("kulo_browser", { action: "open", url: "https://example.com" });
      return allToolResults(ctx, "kulo_dispatch").length === 0 ? toolTurn("kulo_dispatch", dispArgs(cmdId)) : textTurn("ok");
    };
    const fSand = await handoffHub({ respond: simpleOpenDispatch("cmd-sb") });
    await fSand.setExec({ executionTrustMode: "sandboxed" });
    await fSand.say("go");
    expect((await fSand.dispatches())[0]).toMatchObject({ browser_session_inherited: false, browser_session_inherit_reason: "not_trusted_mode" });
    const fAuto = await handoffHub({ profileMode: "auto_connect", respond: simpleOpenDispatch("cmd-ac") });
    await fAuto.say("go");
    expect((await fAuto.dispatches())[0]).toMatchObject({ browser_session_inherited: false, browser_session_inherit_reason: "auto_connect_session" });
    const blk = Promise.withResolvers<void>();
    registerCleanup(() => blk.resolve());
    const fQ = await handoffHub({
      onNative: async (_e, r) => {
        if (r.action === "status") await blk.promise;
      },
      respond: (ctx) => {
        const tools = collectContextTools(ctx);
        if (tools.has("kulo_report")) {
          if (!tools.has("kulo_browser")) return searchB();
          return allToolResults(ctx, "kulo_browser").length === 0 ? toolTurn("kulo_browser", { action: "status" }) : reportTurn("done");
        }
        return simpleOpenDispatch("cmd-q")(ctx, {} as never);
      },
    });
    await fQ.setExec({ maxConcurrentWorkers: 1 });
    const holder = await fQ.hub.dispatchTicket({ commandId: "cmd-hold", title: "h", goal: "g", scope: "s", role: "coder", envId: "local" });
    await vi.waitFor(async () => expect((await fQ.doc())?.slots.holders).toContain(holder.id), { timeout: 10_000, interval: 20 });
    await fQ.say("go");
    expect((await fQ.dispatches())[0]).toMatchObject({ browser_session_inherited: false, browser_session_inherit_reason: "worker_queued" });
    blk.resolve();
    const fMulti = await handoffHub({
      respond: (ctx) => {
        const tools = collectContextTools(ctx);
        if (tools.has("kulo_report")) return reportTurn("done");
        if (!tools.has("kulo_browser") || !tools.has("kulo_computer_handoff")) {
          return toolTurn("tool_search", { query: "kulo_browser kulo_computer_handoff", limit: 3 });
        }
        const u = lastUserText(ctx);
        const tr = toolResults(ctx);
        const hasD = tr.some((m) => m.toolName === "kulo_dispatch");
        if (u.includes("#par")) {
          if (!tr.some((m) => m.toolName === "kulo_browser")) return toolTurn("kulo_browser", { action: "open", url: "https://example.com" });
          if (!hasD) {
            return fauxAssistantMessage([
              fauxToolCall("kulo_browser", { action: "get-url" }),
              fauxToolCall("kulo_dispatch", dispArgs("c-par")),
            ], { stopReason: "toolUse" });
          }
        } else if (u.includes("#sch") && !hasD) {
          return toolTurn("kulo_dispatch", dispArgs("c-sch", { execute_at: new Date(Date.now() + 600_000).toISOString() }));
        } else if (u.includes("#ro") && !hasD) {
          return toolTurn("kulo_dispatch", dispArgs("c-ro", { role: "checker" }));
        } else if (u.includes("#man") && !tr.some((m) => m.toolName === "kulo_computer_handoff")) {
          return toolTurn("kulo_computer_handoff", { target: "browser", reason: "login" });
        } else if (u.includes("#ho") && !hasD) {
          return toolTurn("kulo_dispatch", dispArgs("c-ho"));
        }
        return textTurn("ok");
      },
    });
    for (const msg of ["#par", "#sch", "#ro", "#man", "#ho"]) await fMulti.say(msg);
    expect((await fMulti.dispatches()).map((r) => [r.browser_session_inherited, r.browser_session_inherit_reason]))
      .toEqual([[false, "concurrent_browser_call"], [false, "scheduled_ticket"], [false, "read_only_worker"], [false, "active_handoff"]]);
    expect(evaluateBrowserSessionTransferEligibility({
      requested: true, isOrchestratorCaller: true, executionDomain: "computer", isExternalAgent: false,
      isScheduled: false, workerEffectiveMode: "trusted", isReadOnly: false, targetEnvId: "edge-2",
      candidate: {
        topicId: "root", envId: "edge-1", sessionId: "kulo-1111", profileMode: "persistent",
        hasActiveHandoff: false, hasInFlightCall: false,
      },
      hasSameTurnBrowserCall: false, hasImmediateWorkerSlot: true,
    })).toEqual({ eligible: false, reason: "env_mismatch" });
    expect(resolveComputerEnvBinding({
      sourceEnvId: "edge-macbook", inheritedBrowserEnvId: "edge-macbook",
      localEnv: makeEnvDescriptor({ capabilities: ["trusted-host-v1", "agent-browser"] }),
      executionTrustMode: "trusted", pickFallbackEnvId: () => "local",
    })).toEqual({ envId: "edge-macbook", envBinding: "sender_local", waitForSource: true });
    const tomb = new TransferredBrowserSessionTombstones(1_000);
    tomb.mark("kulo-old", 100);
    expect([tomb.has("kulo-old", 500), tomb.has("kulo-old", 1_200)]).toEqual([true, false]);
    expect(BROWSER_SESSION_TRANSFERRED_ERROR).toContain("移交后台任务");
  });

  it("hydrates inheritedBrowserSession across cold restart & closes on stopTicket", async () => {
    const shared = useTempDir("kulo-bh-rst-");
    const h1 = await handoffHub({
      root: shared,
      respond: (ctx) => {
        const tools = collectContextTools(ctx);
        if (tools.has("kulo_report")) {
          if (!tools.has("kulo_browser") || !tools.has("kulo_computer_handoff")) {
            return toolTurn("tool_search", { query: "kulo_browser kulo_computer_handoff", limit: 3 });
          }
          return allToolResults(ctx, "kulo_browser").length === 0
            ? toolTurn("kulo_browser", { action: "get-url" })
            : toolTurn("kulo_computer_handoff", { target: "browser", reason: "2fa" });
        }
        if (!tools.has("kulo_browser")) return searchB();
        if (allToolResults(ctx, "kulo_browser").length === 0) return toolTurn("kulo_browser", { action: "open", url: "https://portal.example.com" });
        return allToolResults(ctx, "kulo_dispatch").length === 0 ? toolTurn("kulo_dispatch", dispArgs("cmd-rst")) : textTurn("ok");
      },
    });
    await h1.say("go");
    let tid = "";
    await vi.waitFor(async () => {
      const t = Object.values((await h1.doc())?.tickets ?? {})[0];
      expect([t?.status, t?.waiting?.reason]).toEqual(["waiting", "user"]);
      tid = t!.id;
    }, { timeout: 10_000, interval: 25 });
    const S1 = h1.sidOf("open");
    const st1 = await h1.doc();
    expect([st1!.tickets[tid]?.inheritedBrowserSession, st1!.topics?.root?.browserSessionEpoch, h1.openSessions.has(S1)])
      .toEqual([{ envId: "local", sessionId: S1 }, 2, true]);
    await h1.close();
    const g2 = Promise.withResolvers<void>();
    registerCleanup(() => g2.resolve());
    const h2 = await handoffHub({
      root: shared,
      onNative: async (_e, r) => {
        if (r.action === "snapshot") await g2.promise;
      },
      respond: (ctx) => {
        const tools = collectContextTools(ctx);
        if (tools.has("kulo_report")) {
          if (!tools.has("kulo_browser")) return searchB();
          return allToolResults(ctx, "kulo_browser").some((m) => JSON.stringify(m).includes("snapshot"))
            ? reportTurn("done") : toolTurn("kulo_browser", { action: "snapshot" });
        }
        if (!tools.has("kulo_browser")) return searchB();
        return toolResults(ctx, "kulo_browser").length === 0
          ? toolTurn("kulo_browser", { action: "open", url: "https://fresh.example.com" }) : textTurn("ok");
      },
    });
    expect((await h2.doc())!.tickets[tid]!.inheritedBrowserSession).toEqual({ envId: "local", sessionId: S1 });
    await h2.hub.steerTicket({ commandId: "steer-rst", ticketId: tid, text: "snap" });
    await vi.waitFor(() => expect(h2.native.mock.calls.some(([, r]) => r.action === "snapshot")).toBe(true), { timeout: 10_000, interval: 25 });
    expect(h2.sidOf("snapshot")).toBe(S1);
    expect((await h2.hub.listComputerPreviews("root")).some((p) => p.ticketId === tid && p.tool === "browser")).toBe(true);
    await h2.say("new");
    expect(h2.sidOf("open")).not.toBe(S1);
    const stopP = h2.hub.stopTicket(tid, "stop");
    g2.resolve();
    await stopP;
    expect([h2.closed(S1), (await h2.doc())?.tickets[tid]?.inheritedBrowserSession]).toEqual([true, undefined]);
    const dir2 = useTempDir("kulo-bh-stop-");
    const c1 = await handoffHub({ root: dir2, respond: () => textTurn("unused") });
    const fakeSid = "kulo-0123456789abcdef0123456789abcdef";
    const tk = await c1.hub.dispatchTicket({
      commandId: "cmd-cold-stop", title: "stop", goal: "g", scope: "s", role: "coder", envId: "local",
      executeAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await c1.hub.harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets[tk.id]!.inheritedBrowserSession = { envId: "local", sessionId: fakeSid };
    }, BG);
    await c1.close();
    const c2 = await handoffHub({ root: dir2, respond: () => textTurn("unused") });
    await c2.hub.stopTicket(tk.id, "cancel");
    expect([c2.closed(fakeSid), (await c2.doc())?.tickets[tk.id]?.inheritedBrowserSession]).toEqual([true, undefined]);
  });
});
