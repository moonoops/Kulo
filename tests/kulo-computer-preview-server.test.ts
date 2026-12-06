import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPUTER_PREVIEW_MAX_DATA, isComputerPreviewTarget, isComputerPreviewUpdate, type ComputerPreviewSessionView, type ComputerPreviewUpdate, type ComputerUseResult, type HubToEnvControlMessage } from "@kulo/protocol";
import type { AgentCliRunner } from "../packages/env/src/agent-cli.js";
import { KuloEnvAgent } from "../packages/env/src/agent.js";
import { EnvManager } from "../packages/env/src/bridge.js";
import { ComputerUseService } from "../packages/env/src/computer-use.js";
import { attachComputerPreviewSocket, type ComputerPreviewSource } from "../packages/hub/src/computer-preview-socket.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHn8AAAAASUVORK5CYII=";
const PNG = Buffer.from(PNG_B64, "base64");
const FRAME = (seq: number) => JSON.stringify({ type: "frame", seq, data: "/9j/2Q==", metadata: { timestamp: Date.now() } });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const wait = <T>(fn: () => T, timeout?: number) => vi.waitFor(fn, timeout ? { timeout } : undefined);
const nCalls = (fn: unknown) => vi.mocked(fn as (...a: never[]) => unknown).mock.calls.length;
const shots = (r: ReturnType<typeof vi.fn>) => r.mock.calls.filter(([c]) => c.args.includes("screenshot"));
const sess = (id = "preview-one"): ComputerPreviewSessionView => ({ id, ticketId: "task-one", tool: "browser", envId: "device-one", deviceName: "Mac", title: "Browser" });
const live = (data = "AQID"): ComputerPreviewUpdate => ({ state: "live", frame: { mimeType: "image/jpeg", data, capturedAt: 1000 } });
const streamRunner = (port: number) => vi.fn<AgentCliRunner>(async (c) =>
  c.args.includes("stream") ? { success: true, data: { enabled: true, port, connected: true, screencasting: true } } : { success: true, data: {} },
);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mkSvc(runner: AgentCliRunner, opts: Partial<ConstructorParameters<typeof ComputerUseService>[0]> = {}) {
  const svc = new ComputerUseService({
    rootDir: useTempDir("kulo-preview-"), platform: "darwin", browserEnabled: true, desktopEnabled: true,
    resolveBrowserExecutable: () => ({}), checkMacosChromeBackgroundTasks: async () => "allowed", ...opts, runner,
  });
  registerCleanup(() => svc.close());
  const sub = (tool: "browser" | "desktop", sessionId = "one") => {
    const out: ComputerPreviewUpdate[] = [];
    const stop = svc.subscribePreview({ tool, sessionId }, (u) => out.push(u));
    registerCleanup(stop);
    return { out, stop, last: () => out.at(-1) };
  };
  const b = (action: string, x: Record<string, unknown> = {}, sessionId = "one") =>
    svc.request({ tool: "browser", action, sessionId, ...x } as never);
  const d = (action: string, x: Record<string, unknown> = {}, sessionId = "one") =>
    svc.request({ tool: "desktop", action, sessionId, ...x } as never);
  return { svc, sub, b, d, open: (s = "one") => b("open", { url: "https://example.com" }, s), snap: (app: string, s = "one") => d("snapshot", { app }, s) };
}

async function mkWsHost(mgr?: EnvManager) {
  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  if (mgr) wss.on("connection", (ws) => mgr.handleEnvWebSocket(ws));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  registerCleanup(async () => {
    for (const s of wss.clients) s.terminate();
    await new Promise<void>((r) => wss.close(() => srv.close(() => r())));
  });
  const { port } = srv.address() as { port: number };
  return { wss, port, url: `ws://127.0.0.1:${port}` };
}

async function mkMgr(envTokens: Record<string, string>) {
  const mgr = new EnvManager({ enableLocal: false, envTokens });
  await mgr.start();
  registerCleanup(() => mgr.close());
  const ws = await mkWsHost(mgr);
  const connect = async (envId: string) => {
    const cli = await connectWsClient<HubToEnvControlMessage>(ws.url);
    cli.send({ type: "env.register", envId, token: `${envId}-token`, name: envId, rootDir: "/tmp/kulo-preview-env", platform: "darwin", arch: "arm64", capabilities: ["agent-browser", "agent-desktop"] });
    await cli.waitForJson((m) => m.type === "hub.registered");
    return cli;
  };
  return { mgr, ws, connect };
}

class MockSock extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  send = (v: string) => this.sent.push(JSON.parse(v) as Record<string, unknown>);
  close = vi.fn((..._a: unknown[]) => {
    this.readyState = 3;
    this.emit("close");
  });
  input = (v: unknown) => this.emit("message", Buffer.from(JSON.stringify(v)), false);
}

async function mkTr(
  input: Partial<ComputerPreviewSource> = {},
  opts: Parameters<typeof attachComputerPreviewSocket>[3] & { skip?: boolean; buf?: boolean } = {},
) {
  vi.useFakeTimers();
  let emit!: (v: ComputerPreviewUpdate) => void;
  const dispose = vi.fn();
  const source: ComputerPreviewSource = {
    listComputerPreviews: vi.fn(async () => [sess()]),
    subscribeComputerPreview: vi.fn(async (_i, _t, cb) => {
      emit = cb;
      return dispose;
    }),
    ...input,
  };
  const sock = new MockSock();
  registerCleanup(attachComputerPreviewSocket(sock as unknown as WebSocket, source, "topic-one", opts));
  if (!opts.skip) await tick();
  if (opts.buf) sock.bufferedAmount = 600_000;
  const flush = async (ms = 100) => {
    sock.bufferedAmount = 0;
    await tick(ms);
  };
  return { sock, source, dispose, flush, update: (v: ComputerPreviewUpdate) => emit(v) };
}

function upgradeStatus(url: string, headers: Record<string, string> = {}) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_r, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("error", reject);
  });
}

describe("ephemeral computer preview protocol", () => {
  it("validates targets, raster frames, states, and permission recovery", () => {
    for (const v of [{ tool: "browser", sessionId: "kulo-one" }, { tool: "desktop", sessionId: "kulo-two" }]) {
      expect(isComputerPreviewTarget(v)).toBe(true);
    }
    for (const v of [
      null, [], { tool: "browser", sessionId: "../other" }, { tool: "browser", sessionId: "a".repeat(65) },
      { tool: "browser", sessionId: "one", url: "ws://other-host" }, { tool: "shell", sessionId: "one" },
    ]) expect(isComputerPreviewTarget(v)).toBe(false);
    const f = { mimeType: "image/png", data: "iVBORw==", capturedAt: 1234 };
    for (const v of [
      { state: "live", frame: f }, ...["connecting", "live", "unavailable", "closed"].map((state) => ({ state })),
      { state: "unavailable", permissionRequired: "screen" }, { state: "unavailable", permissionRequired: "accessibility" },
    ]) expect(isComputerPreviewUpdate(v)).toBe(true);
    for (const v of [
      { state: "unavailable", frame: f }, { state: "live", frame: { ...f, mimeType: "image/svg+xml" } },
      { state: "live", frame: { ...f, data: "data:image/png;base64,AAA=" } },
      { state: "live", frame: { ...f, data: "A".repeat(COMPUTER_PREVIEW_MAX_DATA + 4) } },
      { state: "live", frame: { ...f, capturedAt: Infinity } }, { state: "live", frame: { ...f, capturedAt: 1.5 } },
      { state: "connecting", message: "x".repeat(2001) }, { state: "live", input: "click" },
      { state: "live", permissionRequired: "screen" },
      { state: "unavailable", permissionRequired: "microphone" }, { state: "unavailable", permissionRequired: "arbitrary" },
    ]) expect(isComputerPreviewUpdate(v)).toBe(false);
  });
});

describe("Env browser & desktop preview", () => {
  it("streams browser frames with ack pacing, reconnects, handles bad envelopes & macOS BTM", async () => {
    const ws = await mkWsHost();
    const inputs: Array<Record<string, unknown>> = [];
    let conns = 0;
    ws.wss.on("connection", (sock, req) => {
      expect(req.url).toBe("/?pacing=ack&maxFps=5");
      sock.on("message", (raw) => inputs.push(JSON.parse(raw.toString())));
      sock.send(FRAME(++conns));
    });
    const r = streamRunner(ws.port);
    const s = mkSvc(r);
    const p = s.sub("browser");
    expect(r).not.toHaveBeenCalled();
    await s.open();
    await wait(() => expect(p.last()?.frame?.mimeType).toBe("image/jpeg"));
    const st = r.mock.calls.find(([c]) => c.args.includes("stream"))![0];
    expect(st.args).toEqual(expect.arrayContaining(["--json", "--session", "one", "stream", "status"]));
    expect(st.env).toMatchObject({ AGENT_BROWSER_STREAM_QUALITY: "40", AGENT_BROWSER_STREAM_MAX_WIDTH: "960" });
    await wait(() => expect(inputs).toEqual([{ type: "ack", seq: 1 }]));
    for (const c of ws.wss.clients) c.close();
    await wait(() => expect(conns).toBe(2), 2500);
    await s.b("close");
    expect(p.last()).toEqual({ state: "closed" });
    const n = r.mock.calls.length;
    await sleep(600);
    expect([r.mock.calls.length, inputs.every((i) => i.type === "ack")]).toEqual([n, true]);
    const sBad = mkSvc(vi.fn<AgentCliRunner>(async (c) =>
      c.args.includes("stream") ? { enabled: true, port: 9223 } : { success: true, data: { refs: { e1: {} } } },
    ));
    await sBad.open();
    const pBad = sBad.sub("browser");
    await wait(() => expect(pBad.last()?.state).toBe("unavailable"));
    expect(await sBad.b("snapshot")).toMatchObject({ ok: true });
    expect(await sBad.b("click", { ref: "e1" })).toMatchObject({ ok: true });
    const ws2 = await mkWsHost();
    let peer!: WebSocket;
    ws2.wss.on("connection", (sock) => {
      peer = sock;
      sock.send(FRAME(1));
    });
    const sBtm = mkSvc(streamRunner(ws2.port), { checkMacosChromeBackgroundTasks: async () => "disallowed" });
    const pBtm = sBtm.sub("browser");
    await sBtm.open();
    await wait(() => expect(pBtm.last()?.state).toBe("live"));
    peer.send(JSON.stringify({ type: "status", connected: false, screencasting: true }));
    await wait(() => expect(pBtm.last()).toMatchObject({ state: "unavailable", message: expect.stringContaining("允许在后台") }));
    peer.send(JSON.stringify({ type: "status", connected: true, screencasting: true }));
    await wait(() => expect(pBtm.last()).toEqual({ state: "connecting" }));
  });

  it("captures exact desktop window outside tool results and handles desktop errors", async () => {
    let winId = "w-123";
    const r = vi.fn<AgentCliRunner>(async (c) => {
      if (c.args.includes("snapshot")) return { ok: true, data: { window: { id: winId }, tree: { ref_id: "@s123:e1" } } };
      if (!c.args.includes("screenshot")) return { ok: true, data: {} };
      fs.writeFileSync(c.args.at(-1)!, PNG);
      return { ok: true, data: { path: c.args.at(-1) } };
    });
    const s = mkSvc(r);
    const p = s.sub("desktop");
    expect(r).not.toHaveBeenCalled();
    const snap = await s.snap("TextEdit");
    await wait(() => expect(p.last()?.state).toBe("live"));
    expect(p.last()?.frame?.data).toBe(PNG_B64);
    const res = await s.d("set-value", { app: "TextEdit", ref: "@s123:e1", text: "priv" });
    await wait(() => expect(shots(r)).toHaveLength(2));
    expect([res.ok, (res.data as Record<string, unknown>).actionAccepted, JSON.stringify([snap, res]).includes(PNG_B64)]).toEqual([true, true, false]);
    for (const [cap] of shots(r)) {
      expect(cap.args).toEqual(expect.arrayContaining(["--app", "TextEdit", "--window-id", "w-123"]));
      expect(cap.args).not.toContain("--headed");
    }
    winId = "w-456";
    await s.snap("OtherApp");
    expect(p.last()?.state).toBe("connecting");
    await wait(() => expect(p.last()?.state).toBe("live"));
    expect(r.mock.calls.at(-1)![0].args).toEqual(expect.arrayContaining(["OtherApp", "w-456"]));
    p.stop();
    const n = r.mock.calls.length;
    await s.snap("OtherApp");
    expect(r.mock.calls.length).toBe(n + 1);
    let hasWin = false;
    const r1 = vi.fn<AgentCliRunner>(async (c) => c.args.includes("screenshot")
      ? { ok: false, error: { code: "PERM_DENIED" } }
      : { ok: true, data: { ...(hasWin ? { window: { id: "w-123" } } : {}), tree: { ref_id: "@s123:e1" } } });
    const s1 = mkSvc(r1);
    const p1 = s1.sub("desktop");
    await s1.snap("TextEdit");
    expect([p1.last(), shots(r1).length]).toEqual([expect.objectContaining({ state: "unavailable", message: "当前应用没有可预览的目标窗口" }), 0]);
    hasWin = true;
    expect(await s1.snap("TextEdit")).toMatchObject({ ok: true });
    await wait(() => expect(p1.last()?.message).toContain("录屏权限"));
    expect(await s1.d("click", { app: "TextEdit", ref: "@s123:e1" })).toMatchObject({ ok: true });
    await s1.svc.suspend();
    expect(p1.last()).toEqual({ state: "closed" });
    const r2 = vi.fn<AgentCliRunner>(async (c) => {
      if (c.args.includes("snapshot")) {
        return c.args.includes("OtherApp") ? { ok: false, error: { code: "AMBIGUOUS_TARGET" } } : { ok: true, data: { window: { id: "w-a" }, tree: { ref_id: "@s123:e1" } } };
      }
      fs.writeFileSync(c.args.at(-1)!, PNG);
      return { ok: true, data: {} };
    });
    const s2 = mkSvc(r2);
    const p2 = s2.sub("desktop");
    await s2.snap("TextEdit");
    await wait(() => expect(p2.last()?.state).toBe("live"));
    expect(await s2.snap("OtherApp")).toMatchObject({ ok: false });
    expect([p2.last(), s2.sub("desktop").out[0]?.frame, shots(r2).length]).toEqual([{ state: "unavailable", message: "无法确认当前目标窗口" }, undefined, 1]);
    const s3 = mkSvc(vi.fn(async () => ({ ok: false, error: { code: "PERM_DENIED", message: "Accessibility denied" } })));
    const p3 = s3.sub("desktop", "perm");
    expect(await s3.snap("Finder", "perm")).toMatchObject({ ok: false, error: { code: "PERM_DENIED" } });
    expect(p3.last()).toEqual({ state: "unavailable", message: "需要辅助功能权限才能读取应用窗口", permissionRequired: "accessibility" });
  });
});

describe("computer preview authenticated routing", () => {
  it("routes remote Env subs, flushes congested frames, rejects cross-Env & stale sockets", async () => {
    const { mgr, ws } = await mkMgr({ device: "device-token" });
    const emits: Array<(u: ComputerPreviewUpdate) => void> = [];
    const stopNative = vi.fn();
    const rootDir = useTempDir("kulo-preview-rem-");
    const native = {
      rootDir, capabilities: () => ["agent-browser", "agent-desktop"],
      request: async () => ({}) as ComputerUseResult, suspend: async () => {},
      subscribePreview: vi.fn((_t, fn) => {
        emits.push(fn);
        return stopNative;
      }),
    } as unknown as ComputerUseService;
    const agent = new KuloEnvAgent({ rootDir, envId: "device", authToken: "device-token", hubUrl: ws.url, computerUseService: native, reconnect: false });
    await agent.start();
    registerCleanup(() => agent.stop());
    const [bOut, dOut] = [[] as ComputerPreviewUpdate[], [] as ComputerPreviewUpdate[]];
    const stopB = mgr.subscribeComputerPreview("device", { tool: "browser", sessionId: "one" }, (u) => bOut.push(u));
    await wait(() => expect(emits).toHaveLength(1));
    emits[0]!(live("/9j/2Q=="));
    await wait(() => expect(bOut.at(-1)?.state).toBe("live"));
    stopB();
    await wait(() => expect(stopNative).toHaveBeenCalledOnce());
    const stopD = mgr.subscribeComputerPreview("device", { tool: "desktop", sessionId: "one" }, (u) => dOut.push(u));
    await wait(() => expect(emits).toHaveLength(2));
    let congested = true;
    const spy = vi.spyOn(WebSocket.prototype, "bufferedAmount", "get").mockImplementation(() => congested ? 8 * 1024 * 1024 : 0);
    try {
      for (const capturedAt of [1, 2]) emits[1]!({ state: "live", frame: { mimeType: "image/png", data: PNG_B64, capturedAt } });
      await sleep(150);
      expect(dOut).toHaveLength(0);
      congested = false;
      await wait(() => expect(dOut).toHaveLength(1));
      expect(dOut[0]?.frame?.capturedAt).toBe(2);
    } finally {
      spy.mockRestore();
    }
    stopD();
    await wait(() => expect(stopNative).toHaveBeenCalledTimes(2));
    mgr.subscribeComputerPreview("device", { tool: "browser", sessionId: "two" }, (u) => bOut.push(u));
    await wait(() => expect(native.subscribePreview).toHaveBeenCalledTimes(3));
    await agent.stop();
    await wait(() => expect(bOut.at(-1)?.state).toBe("closed"));
    expect(stopNative).toHaveBeenCalledTimes(3);
    const f = live("/9j/2Q==");
    const m = await mkMgr({ device: "device-token", other: "other-token" });
    type EnvCli = Awaited<ReturnType<typeof m.connect>>;
    const sendP = (c: EnvCli, subscriptionId: string) => c.send({ type: "env.computer_preview", subscriptionId, update: f });
    const subDev = async (c: EnvCli, log: ComputerPreviewUpdate[]) => {
      const after = c.mark();
      const unsub = m.mgr.subscribeComputerPreview("device", { tool: "browser", sessionId: "one" }, (u) => log.push(u));
      const { subscriptionId } = await c.waitForJson<{ subscriptionId: string }>((x) => x.type === "hub.computer_preview_subscribe", { after });
      return { unsub, id: subscriptionId };
    };
    const [oldDev, other] = [await m.connect("device"), await m.connect("other")];
    const log: ComputerPreviewUpdate[] = [];
    const oldSub = await subDev(oldDev, log);
    const dev = await m.connect("device");
    expect(log.at(-1)?.state).toBe("closed");
    const cur = await subDev(dev, log);
    oldSub.unsub();
    sendP(dev, oldSub.id);
    sendP(other, cur.id);
    sendP(dev, "0".repeat(32));
    await sleep(25);
    expect(log).toHaveLength(1);
    sendP(dev, cur.id);
    await wait(() => expect(log.at(-1)?.state).toBe("live"));
    m.mgr.setDeviceConnectionLease("device", "new-route-lease");
    expect(log.at(-1)?.state).toBe("closed");
    sendP(dev, cur.id);
    await sleep(25);
    expect(log).toHaveLength(3);
    cur.unsub();
  });
});

describe("computer preview transport & WebSocket upgrade", () => {
  it("handles discovery, visibility, disappear, reconnect, early close, backpressure & revocation", async () => {
    const f = await mkTr();
    expect(f.source.listComputerPreviews).toHaveBeenCalledWith("topic-one");
    expect(f.source.subscribeComputerPreview).toHaveBeenCalledWith("preview-one", "topic-one", expect.any(Function));
    expect(f.sock.sent[0]).toEqual({ type: "preview.sessions", sessions: [sess()] });
    f.update(live());
    expect(f.sock.sent.at(-1)).toEqual({ type: "preview.update", id: "preview-one", update: live() });
    f.sock.close();
    await tick(2000);
    expect([nCalls(f.dispose), nCalls(f.source.listComputerPreviews)]).toEqual([1, 1]);
    const pendSub = async (list?: ComputerPreviewSource["listComputerPreviews"], skip = false) => {
      const p = Promise.withResolvers<() => void>();
      let cb!: (v: ComputerPreviewUpdate) => void;
      const sub = vi.fn((_i, _t, fn: (v: ComputerPreviewUpdate) => void) => {
        cb = fn;
        return p.promise;
      });
      const tr = await mkTr({ ...(list ? { listComputerPreviews: list } : {}), subscribeComputerPreview: sub }, { skip });
      return { p, sub, tr, cb: (v: ComputerPreviewUpdate) => cb(v) };
    };
    const g = await pendSub();
    g.tr.sock.input({ type: "preview.visibility", visible: false });
    const st1 = vi.fn();
    g.p.resolve(st1);
    g.cb(live());
    await tick(500);
    expect([nCalls(st1), g.tr.sock.sent.length, nCalls(g.tr.source.listComputerPreviews)]).toEqual([1, 1, 2]);
    g.tr.sock.input({ type: "preview.visibility", visible: true });
    await tick();
    expect(g.sub).toHaveBeenCalledTimes(2);
    const h = await pendSub(vi.fn().mockResolvedValueOnce([sess()]).mockResolvedValue([]), true);
    await tick(500);
    const d2 = vi.fn();
    h.p.resolve(d2);
    await tick();
    expect([nCalls(d2), h.tr.sock.sent.at(-1)]).toEqual([1, { type: "preview.sessions", sessions: [] }]);
    const n = await pendSub();
    n.tr.sock.close();
    const dn = vi.fn();
    n.p.resolve(dn);
    await tick();
    expect(dn).toHaveBeenCalledOnce();
    const p3 = Promise.withResolvers<() => void>();
    const [staleD, freshD] = [vi.fn(), vi.fn()];
    let staleUp!: (v: ComputerPreviewUpdate) => void;
    const sub3 = vi.fn((_i, _t, cb: (v: ComputerPreviewUpdate) => void) => {
      if (nCalls(sub3) !== 1) return Promise.resolve(freshD);
      staleUp = cb;
      cb({ state: "closed" });
      return p3.promise;
    });
    const k = await mkTr({ subscribeComputerPreview: sub3 });
    expect(k.sock.sent.at(-1)).toMatchObject({ update: { state: "closed" } });
    await tick(500);
    p3.resolve(staleD);
    staleUp(live());
    await tick();
    k.sock.close();
    expect([nCalls(sub3), nCalls(staleD), nCalls(freshD), k.sock.sent.filter((m) => (m.update as ComputerPreviewUpdate)?.frame).length]).toEqual([2, 1, 1, 0]);
    const listing = Promise.withResolvers<ComputerPreviewSessionView[]>();
    const m = await mkTr({ listComputerPreviews: vi.fn(() => listing.promise) }, { skip: true });
    m.sock.close();
    listing.resolve([sess()]);
    await tick();
    expect(m.source.subscribeComputerPreview).not.toHaveBeenCalled();
    const b1 = await mkTr({}, { buf: true });
    b1.update(live());
    b1.update({ state: "closed" });
    b1.update(live("BAUG"));
    await b1.flush();
    expect([nCalls(b1.dispose), b1.sock.sent]).toEqual([1, [{ type: "preview.sessions", sessions: [sess()] }, { type: "preview.update", id: "preview-one", update: { state: "closed" } }]]);
    const b2 = await mkTr({}, { buf: true });
    b2.update(live("AQID"));
    b2.update(live("BAUG"));
    expect(b2.sock.sent).toHaveLength(1);
    await b2.flush();
    expect([b2.sock.sent.length, b2.sock.sent[1]]).toEqual([2, expect.objectContaining({ update: live("BAUG") })]);
    const b3 = await mkTr({ listComputerPreviews: vi.fn().mockResolvedValueOnce([sess()]).mockRejectedValue(new Error("private source detail")) }, { buf: true });
    b3.update(live());
    await tick(500);
    await b3.flush();
    expect([nCalls(b3.dispose), b3.sock.sent.filter((m) => m.type === "preview.update").length, JSON.stringify(b3.sock.sent).includes("private source detail")]).toEqual([1, 0, false]);
    expect(b3.sock.sent).toContainEqual({ type: "preview.error", message: "暂时无法获取操作画面。" });
    let active = true;
    const b4 = await mkTr({}, { isPrincipalActive: () => active });
    active = false;
    b4.update(live());
    expect(b4.sock.close).toHaveBeenCalledWith(4001, "Preview authorization revoked");
    expect([nCalls(b4.dispose), b4.sock.sent.length]).toEqual([1, 1]);
    const retrySub = vi.fn().mockRejectedValueOnce(new Error("private native detail")).mockResolvedValue(vi.fn());
    const b5 = await mkTr({ subscribeComputerPreview: retrySub });
    expect(b5.sock.sent.at(-1)).toMatchObject({ update: { state: "unavailable" } });
    await tick(1500);
    expect(retrySub).toHaveBeenCalledOnce();
    await tick(500);
    expect([nCalls(retrySub), JSON.stringify(b5.sock.sent).includes("private native detail")]).toEqual([2, false]);
  });

  it.each([
    { type: "input_mouse", x: 10, y: 10 }, { type: "preview.visibility", visible: true, sessionId: "unrelated" },
    { type: "ticket.stop", ticketId: "unrelated" }, { type: "preview.visibility", visible: "false" },
  ])("rejects non-visibility command %j", async (cmd) => {
    const f = await mkTr();
    f.sock.input(cmd);
    expect(f.sock.close).toHaveBeenCalledWith(1008, "Invalid preview command");
    expect(f.dispose).toHaveBeenCalledOnce();
  });

  it("resumes real WS preview on reconnect, enforces upgrade auth, and caps connections", async () => {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) === ".env" ? false : exists(f));
    stubEnv({ KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
    const fx = await createHubFixture({
      prefix: "kulo-preview-srv-", enableLocalEnv: false, http: true,
      config: { envTokens: { node: "preview-env-only-token" }, workerEnvIds: ["node"] },
    });
    const [cbs, disps] = [[] as Array<(v: ComputerPreviewUpdate) => void>, [] as Array<ReturnType<typeof vi.fn>>];
    let sessions = [sess()];
    const list = vi.fn(async () => sessions);
    const sub = vi.fn(async (_i, _t, cb: (v: ComputerPreviewUpdate) => void) => {
      cbs.push(cb);
      const d = vi.fn();
      disps.push(d);
      return d;
    });
    Object.assign(fx.hub, { listComputerPreviews: list, subscribeComputerPreview: sub });
    const url = `${fx.server!.clientWsUrl.replace(/\/ws\/client$/, "/ws/computer-preview")}?topicId=topic-one`;
    const cli = await connectWsClient(url, { token: ADMIN });
    await wait(() => expect(sub).toHaveBeenCalledOnce());
    cbs[0]!({ state: "closed" });
    cbs[0]!(live("AQID"));
    await wait(() => expect(sub).toHaveBeenCalledTimes(2), 2000);
    cbs[1]!(live("BAUG"));
    await wait(() => expect(cli.messages).toContainEqual({ type: "preview.update", id: "preview-one", update: live("BAUG") }));
    expect(cli.messages).not.toContainEqual({ type: "preview.update", id: "preview-one", update: live("AQID") });
    expect([nCalls(disps[0]), cli.messages.filter((m) => m.type === "preview.sessions").length]).toEqual([1, 1]);
    await cli.close();
    sessions = [];
    list.mockClear();
    const auth = { Authorization: `Bearer ${ADMIN}` };
    const origin = fx.server!.url;
    for (const [hdrs, status] of [
      [{}, 401], [{ Authorization: "Bearer preview-env-only-token" }, 401],
      [{ ...auth, Origin: "https://unrelated.example" }, 401],
      [{ ...auth, Origin: origin.replace(/^http:/, "https:") }, 401], [{ ...auth, Origin: origin }, 101],
    ] as Array<[Record<string, string>, number]>) expect(await upgradeStatus(url, hdrs)).toBe(status);
    await wait(() => expect(list).toHaveBeenCalledWith("topic-one"));
    const socks = await Promise.all(Array.from({ length: 4 }, () => connectWsClient(url, { token: ADMIN })));
    expect(await upgradeStatus(url, auth)).toBe(429);
    const closed = socks.map((c) => new Promise<void>((r) => c.ws.once("close", () => r())));
    await fx.close();
    await Promise.all(closed);
  });
});
