import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPUTER_PREVIEW_MAX_DATA, isComputerPreviewTarget, isComputerPreviewUpdate,
  type ComputerPreviewSessionView as SessView, type ComputerPreviewUpdate as Up, type ComputerUseResult,
} from "@kulo/protocol";
import type { AgentCliRunner } from "../packages/env/src/agent-cli.js";
import { ComputerUseService } from "../packages/env/src/computer-use.js";
import { attachComputerPreviewSocket, type ComputerPreviewSource } from "../packages/hub/src/computer-preview-socket.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import {
  connectWsClient, createEnvWsHost, listenServer, startEnvAgent,
  waitWsClosed, wsUpgradeStatus, type WsTestClient,
} from "./helpers/net-ws-harness.js";
import { TINY_PNG, TINY_PNG_B64, createDeferred, registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
const FRAME = (seq: number) => JSON.stringify({ type: "frame", seq, data: "/9j/2Q==", metadata: { timestamp: Date.now() } });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const wait = <T>(fn: () => T, timeout?: number) => vi.waitFor(fn, timeout ? { timeout } : undefined);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b);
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

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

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
  return { wss, port, push: (v: unknown) => last.send(JSON.stringify(v)) };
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
    input: (v: unknown) => sock.emit("message", Buffer.from(JSON.stringify(v)), false),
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
    const snap = await s.snap("TextEdit");
    await wEq(() => p.last()?.state, "live");
    eq(p.last()?.frame?.data, TINY_PNG_B64);
    const res = await s.d("set-value", { app: "TextEdit", ref: "@s123:e1", text: "priv" });
    await wEq(() => shots(r).length, 2);
    eq([res.ok, (res.data as Rec).actionAccepted, JSON.stringify([snap, res]).includes(TINY_PNG_B64)], [true, true, false]);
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
      [nCalls(b3.tr.dispose), b3.tr.sock.sent.filter((x) => x.type === "preview.update").length, JSON.stringify(b3.tr.sock.sent).includes("priv-src")],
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
    eq([nCalls(retrySub), JSON.stringify(b5.sock.sent).includes("priv-nat")], [2, false]);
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
