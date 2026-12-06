import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { collectDeviceSystemInfo } from "@kulo/env";
import type { ChatDisplayItem, DeviceInvitation, DevicePeerConfig, LiveStreamState, VoiceCallEvent, VoiceCallSession } from "@kulo/protocol";
import { makeConnection } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { collectContextTools, createHubFixture, isOrchestratorContext, reportTurn, textTurn, toolResults, toolResultText, toolTurn } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv } from "./helpers/temp-env.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { VoiceCallSummaryEntry, buildVoiceCallSummaryData, persistVoiceCallSummary, persistVoiceTranscript, resolveBoundVoiceConversation } from "../packages/hub/src/voice-call-summary.js";
import { KuloVoiceCalls, type KuloVoiceCallsOptions, type VoiceCallScope, type VoiceCallSummaryInput } from "../packages/hub/src/voice-calls.js";
import { openVoiceLive, type VoiceLiveOpenInput } from "../packages/hub/src/voice-live-adapters.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";

class SockStub extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: VoiceCallEvent[] = [];
  send(v: string) {
    this.sent.push(JSON.parse(v) as VoiceCallEvent);
  }
  close = vi.fn(() => {
    this.readyState = 3;
    this.emit("close");
  });
  input(v: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(v)), false);
  }
  ws() {
    return this as unknown as WebSocket;
  }
}

const IDLE: LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
const WAV16 = Buffer.concat([Buffer.from("UklGRqQMAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YYAMAAA=", "base64"), Buffer.alloc(3200)]);
const ENV_OFF = {
  KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "",
  http_proxy: "", HTTP_PROXY: "", https_proxy: "", HTTPS_PROXY: "", all_proxy: "", ALL_PROXY: "", no_proxy: "", NO_PROXY: "",
};
const sc = (p: Partial<VoiceCallScope> = {}): VoiceCallScope => ({ topicId: "topic-one", principalId: "owner", clientId: "web-one", commandId: "start-one", ...p });
const msg = (id: number, text: string, extra: Partial<ChatDisplayItem> = {}): ChatDisplayItem => ({ id, role: "assistant", text, ...extra });
const pcm = (n: number) => Buffer.alloc(n).toString("base64");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rej = (p: Promise<unknown>, patch: Record<string, unknown>) => expect(p).rejects.toMatchObject(patch);
const nCalls = (fn: { mock: { calls: unknown[] } }) => fn.mock.calls.length;
const rUpd = (t: string) => `当前会话的后端更新：\n${t}`;
const tUpd = (id: string, st: string, t: string) => `工单 ${id}（${st}）的更新：\n${t}`;
const lastJson = (ctx: Parameters<typeof toolResults>[0], name: string) => JSON.parse(toolResultText(toolResults(ctx, name).at(-1)));
const noLeak = (v: unknown, ...secrets: string[]) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  for (const sec of secrets) expect(s).not.toContain(sec);
};
function defer<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function mkConn(rate = 16000, autoClose = true) {
  const closed = defer();
  const conn = {
    inputSampleRate: rate, outputSampleRate: 24000, closed: closed.promise,
    sendAudio: vi.fn(), setMuted: vi.fn(), sendTaskResult: vi.fn(),
    sendContext: vi.fn(), sendNotification: vi.fn(),
    close: vi.fn(() => {
      if (autoClose) closed.resolve();
    }),
  };
  return { conn, resolveClosed: closed.resolve };
}

function callsFx(over: Partial<KuloVoiceCallsOptions> & {
  provider?: "openai" | "gemini", baseUrl?: string, cid?: number,
  ticketId?: string, closeTimeoutMs?: number, realLive?: boolean,
} = {}) {
  const { conn } = mkConn();
  let upstream!: Parameters<NonNullable<KuloVoiceCallsOptions["openLive"]>>[0];
  const defOpen = vi.fn(async (opts) => {
    upstream = opts;
    return conn;
  }) as NonNullable<KuloVoiceCallsOptions["openLive"]>;
  const openLive = over.openLive ?? (over.realLive
    ? (i, o) => openVoiceLive(i, over.closeTimeoutMs ? { ...o, closeTimeoutMs: over.closeTimeoutMs } : o)
    : defOpen);
  const prov = over.provider ?? "gemini";
  const config = {
    provider: prov, ...(over.baseUrl ? { baseUrl: over.baseUrl } : {}),
    modelId: prov === "openai" ? "gpt-live-1.1" : "gemini-3.8-live",
    voice: prov === "openai" ? "marin" : "Kore", apiKey: "synthetic-key-private",
  };
  const order: string[] = [];
  const tx: Array<{ event: Extract<VoiceCallEvent, { type: "transcript" }>, cid?: number }> = [];
  const dels: Array<{ id: string, text: string, cid?: number }> = [];
  const sums: VoiceCallSummaryInput[] = [];
  const transcript = over.transcript ?? vi.fn(async (_t, event, _c, cid) => {
    order.push(`transcript:${event.role}:${event.text}`);
    tx.push({ event, cid });
    return true;
  });
  const delegate = over.delegate ?? vi.fn(async ({ delegationId, text, conversationId }) => {
    order.push(`delegate:${delegationId}:${text}`);
    dels.push({ id: delegationId, text, cid: conversationId });
    return over.ticketId ? { ticketId: over.ticketId } : undefined;
  });
  const summary = over.summary ?? (async (input: VoiceCallSummaryInput) => {
    order.push(`summary:${input.callId}`);
    sums.push(input);
  });
  const mgr = new KuloVoiceCalls({
    voice: { liveConfig: vi.fn(async () => ({ ...config })) },
    context: vi.fn(async () => ({
      history: [{ role: "assistant" as const, text: "旧回答" }],
      instructions: "Reuse Kulo", messageIds: [1],
      ...(over.cid !== undefined ? { conversationId: over.cid } : {}),
    })),
    ...over, transcript, delegate, summary, openLive,
  });
  registerCleanup(() => mgr.close());
  const start = async (p: Partial<VoiceCallScope> = {}) => {
    const session = await mgr.create(sc(p));
    const sock = new SockStub();
    await mgr.attach(session.id, p.principalId ?? "owner", sock.ws());
    return { session, sock };
  };
  const topic = (ms: ChatDisplayItem[], live: LiveStreamState = IDLE, id = "topic-one") => mgr.topicUpdated(id, ms, live);
  const task = (tid: string, txt: string, st: string, id = "topic-one") => mgr.taskUpdated(id, tid, txt, st);
  return { mgr, conn, openLive, transcript, delegate, config, start, topic, task, order, tx, dels, sums, up: () => upstream };
}

async function startWs(mode: "openai" | "gemini", opts: {
  ignoreStart?: boolean, hangClose?: boolean, delayMs?: number,
  tail?: { delta: string, start_ms: number, end_ms: number },
} = {}) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const state = {
    received: [] as Record<string, unknown>[], ws: undefined as WebSocket | undefined,
    closeCode: undefined as number | undefined, sawClose: false,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  wss.on("connection", (sock) => {
    state.ws = sock;
    sock.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as Record<string, unknown>;
      state.received.push(m);
      if (mode === "gemini") {
        if (m.setup) sock.send(JSON.stringify({ setupComplete: {} }));
        return;
      }
      if (m.type === "session.start" && !opts.ignoreStart) {
        sock.send(JSON.stringify({ type: "session.started", session: { id: "live-oa" } }));
      } else if (m.type === "session.close") {
        state.sawClose = true;
        if (opts.hangClose) return;
        timer = setTimeout(() => {
          if (sock.readyState !== WebSocket.OPEN) return;
          if (opts.tail) sock.send(JSON.stringify({ type: "session.input_transcript.delta", ...opts.tail }));
          sock.send(JSON.stringify({ type: "session.closed" }));
        }, opts.delayMs ?? 0);
      }
    });
    sock.on("close", (code) => {
      state.closeCode = code;
      if (timer) clearTimeout(timer);
    });
  });
  await new Promise<void>((r) => wss.once("listening", r));
  const { port } = wss.address() as AddressInfo;
  registerCleanup(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  });
  return { baseUrl: `http://127.0.0.1:${port}`, state, send: (p: unknown) => state.ws!.send(JSON.stringify(p)) };
}

async function hubFx(opts: {
  localEnv?: boolean, autoClose?: boolean, http?: boolean,
  openLive?: NonNullable<Parameters<typeof createHubFixture>[0]["hubInit"]>["voiceOpenLive"],
} = {}) {
  const asr = { status: () => ({ status: "ready" as const }), prepare: vi.fn(async () => {}), transcribe: vi.fn(async () => "请搜索资料并整理报表。"), close: vi.fn() };
  const { conn, resolveClosed } = mkConn(16000, opts.autoClose ?? true);
  let up: VoiceLiveOpenInput | undefined;
  const openLive = vi.fn(async (i: VoiceLiveOpenInput) => {
    up = i;
    return conn;
  });
  const answer = vi.fn((_ctx?: unknown) => textTurn("任务已在当前会话处理。"));
  const f = await createHubFixture({
    prefix: "kulo-vh-", enableLocalEnv: opts.localEnv ?? false, http: opts.http ?? true,
    respond: (ctx) => answer(ctx),
    hubInit: { voiceAsr: asr, voiceOpenLive: opts.openLive ?? openLive },
  });
  const enableCall = async (p: "gemini" | "openai" = "gemini") => f.hub.voice.configure({
    expectedRevision: (await f.hub.voice.snapshot()).revision,
    call: p === "gemini"
      ? { enabled: true, provider: p, modelId: "gemini-3.8-live", voice: "Kore", apiKey: "synthetic-official-key" }
      : { enabled: true, provider: p, modelId: "gpt-live-1.1", voice: "marin", apiKey: "synthetic-live-key" },
  });
  const connect = async (token = ADMIN) => {
    const res = await f.api!.post<VoiceCallSession>("/api/voice/calls", { topicId: "root", clientId: "web", commandId: "create-call" }, { token });
    expect(res.status).toBe(201);
    const cli = await connectWsClient(`${f.server!.url}${res.data.wsPath}?token=${token}`, { headers: { origin: f.server!.url } });
    await vi.waitFor(() => expect(up).toBeDefined());
    return { ws: cli.ws, descriptor: res.data };
  };
  const attachLocal = async (commandId: string) => {
    const s = await f.hub.voiceCalls.create({ topicId: "root", principalId: "local", clientId: "w", commandId });
    await f.hub.voiceCalls.attach(s.id, "local", new SockStub().ws());
    return s;
  };
  const saveWav = (ownerId = "local", name = "语音.wav", presentation?: "voice") =>
    f.hub.uploads.saveUpload({ bytes: WAV16, name, mimeType: "audio/wav", ownerId, ...(presentation ? { presentation } : {}) });
  const waitTx = (callId: string) => vi.waitFor(async () => {
    const es = (await f.hub.rootConversation.context(BG)).entries;
    expect(es.some((e) => VoiceTranscriptEntry.is(e) && e.data.callId === callId)).toBe(true);
  }, { timeout: 10_000 });
  return { ...f, asr, answer, openLive, conn, resolveClosed, enableCall, connect, attachLocal, saveWav, waitTx, up: () => up! };
}

beforeEach(() => {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : exists(p)));
  stubEnv(ENV_OFF);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Hub voice calls", () => {
  it("deduplicates pending calls, binds principal, expires timeouts, and handles late opens and mute", async () => {
    const f = callsFx();
    const [a, b] = await Promise.all([f.mgr.create(sc()), f.mgr.create(sc())]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ wsPath: `/api/voice/calls/${a.id}/socket`, inputSampleRate: 16000, outputSampleRate: 24000 });
    noLeak(a, f.config.apiKey);
    expect(f.openLive).not.toHaveBeenCalled();
    await rej(f.mgr.create(sc({ commandId: "other" })), { code: "voice_call_active" });
    await rej(f.mgr.create(sc({ topicId: "other" })), { code: "voice_call_command_conflict" });

    const sock = new SockStub();
    await rej(f.mgr.attach(a.id, "other", sock.ws()), { status: 403 });
    expect(f.openLive).not.toHaveBeenCalled();
    await f.mgr.attach(a.id, "owner", sock.ws());
    await rej(f.mgr.attach(a.id, "owner", new SockStub().ws()), { code: "voice_call_attached" });
    await rej(f.mgr.end(a.id, "other"), { status: 403 });
    sock.input({ type: "mute", muted: true });
    sock.input({ type: "audio", data: pcm(3200) });
    expect([nCalls(f.conn.sendAudio), f.conn.setMuted.mock.calls.at(-1)]).toEqual([0, [true]]);
    sock.input({ type: "mute", muted: false });
    sock.input({ type: "audio", data: pcm(3200) });
    expect([nCalls(f.conn.sendAudio), f.conn.setMuted.mock.calls.at(-1)]).toEqual([1, [false]]);
    await f.mgr.end(a.id, "owner");
    await f.mgr.end(a.id, "owner");
    expect([nCalls(sock.close), nCalls(f.conn.close), sock.sent.at(-1)]).toEqual([1, 1, { type: "state", state: "ended" }]);
    await rej(f.mgr.create(sc()), { status: 410 });

    vi.useFakeTimers();
    const exp = callsFx({ pendingTimeoutMs: 50 });
    const s0 = await exp.mgr.create(sc());
    await vi.advanceTimersByTimeAsync(51);
    await rej(exp.mgr.attach(s0.id, "owner", new SockStub().ws()), { status: 410 });
    expect(exp.openLive).not.toHaveBeenCalled();
    vi.useRealTimers();

    for (const mode of ["hangup", "mute"] as const) {
      const gate = defer<Awaited<ReturnType<NonNullable<KuloVoiceCallsOptions["openLive"]>>>>();
      const fx = callsFx({ openLive: vi.fn(() => gate.promise) as NonNullable<KuloVoiceCallsOptions["openLive"]> });
      const s = await fx.mgr.create(sc());
      const sk = new SockStub();
      const att = fx.mgr.attach(s.id, "owner", sk.ws());
      await vi.waitFor(() => expect(fx.openLive).toHaveBeenCalledOnce());
      if (mode === "hangup") {
        await fx.mgr.end(s.id, "owner");
      } else {
        sk.input({ type: "audio", data: pcm(3200) });
        sk.input({ type: "mute", muted: true });
      }
      gate.resolve(fx.conn);
      await att;
      expect(mode === "hangup" ? [nCalls(fx.conn.close), nCalls(sk.close)] : [nCalls(fx.conn.sendAudio), fx.conn.setMuted.mock.calls])
        .toEqual(mode === "hangup" ? [1, 1] : [0, [[true]]]);
    }
  });

  it.each([
    { type: "audio", data: "not base64" },
    { type: "audio", data: Buffer.from([1]).toString("base64") },
    { type: "audio", data: "AA==", unexpected: true },
    { type: "tool", data: "{}" },
    { type: "audio", data: "A".repeat(100_000) },
  ])("rejects malformed client frame %#", async (input) => {
    const f = callsFx();
    const { sock } = await f.start();
    sock.input(input);
    expect([nCalls(f.conn.sendAudio), nCalls(f.conn.close)]).toEqual([0, 1]);
    expect(sock.sent).toContainEqual({ type: "error", code: "invalid_voice_audio", message: "语音数据格式无效。" });
  });

  it("enforces rate limit, slow browser stop, transcript-first delegation, and write redaction", async () => {
    const r = callsFx({ now: () => 1000 });
    const { sock: rs } = await r.start();
    Array.from({ length: 5 }).forEach(() => rs.input({ type: "audio", data: pcm(32000) }));
    expect(r.conn.sendAudio).toHaveBeenCalledTimes(4);
    expect(rs.sent).toContainEqual(expect.objectContaining({ type: "error", code: "voice_audio_rate_exceeded" }));

    const sl = callsFx();
    const { sock: ss } = await sl.start();
    ss.bufferedAmount = 3 * 1024 * 1024;
    sl.up().onEvent({ type: "audio", data: "AAAA", sampleRate: 24000 });
    expect(sl.conn.close).toHaveBeenCalledOnce();

    const ord = callsFx();
    const { session: os } = await ord.start();
    ord.up().onEvent({ type: "transcript", role: "user", text: "搜索", final: false, id: "t1" });
    expect(ord.order).toEqual([]);
    const fin: VoiceCallEvent = { type: "transcript", role: "user", text: "搜索报表", final: true, id: "t1" };
    ord.up().onEvent(fin);
    ord.up().onEvent(fin);
    await ord.up().onDelegate({ id: "d1", text: "搜索报表" });
    await ord.up().onDelegate({ id: "d1", text: "搜索报表" });
    await vi.waitFor(() => expect(ord.order).toEqual(["transcript:user:搜索报表", "delegate:d1:搜索报表"]));
    await ord.mgr.end(os.id, "owner");
    expect(ord.order.slice(0, 2)).toEqual(["transcript:user:搜索报表", "delegate:d1:搜索报表"]);

    const fail = callsFx({ transcript: async () => Promise.reject(new Error("synthetic-key-private")) });
    const { sock: fsock } = await fail.start();
    fail.up().onEvent({ type: "transcript", role: "assistant", text: "你好", final: true, id: "t2" });
    await vi.waitFor(() => expect(fail.conn.close).toHaveBeenCalledOnce());
    expect(fsock.sent).toContainEqual({ type: "error", code: "voice_history_failed", message: "保存通话记录失败，请重试。" });
    noLeak(fsock.sent, fail.config.apiKey);
  });

  it("relays Router/task updates independently, speaks once on settle, and seeds task baselines", async () => {
    const f = callsFx();
    f.topic([msg(1, "旧回答")]);
    const { session } = await f.start();
    f.topic([msg(1, "旧回答"), msg(2, "普通聊天")]);
    expect(f.conn.sendTaskResult).not.toHaveBeenCalled();
    f.conn.sendNotification.mockClear();
    await f.up().onDelegate({ id: "d1", text: "生成报表" });
    await vi.waitFor(() => expect(f.conn.sendTaskResult).toHaveBeenCalledOnce());
    const ms = [msg(1, "旧回答"), msg(2, "普通聊天"), msg(3, "完整报表"), msg(4, "完整报表", { meta: { voiceCallId: session.id } })];
    f.topic(ms);
    f.topic(ms);
    expect(f.conn.sendNotification).toHaveBeenCalledExactlyOnceWith(rUpd("完整报表"), true);
    expect(f.conn.sendTaskResult).toHaveBeenCalledExactlyOnceWith("d1", expect.stringContaining("请求已提交"), true);
    f.task("tk1", "其他会话", "ready", "other-topic");
    f.task("tk1", "正在整理", "running");
    f.task("tk1", "正在整理", "running");
    expect([nCalls(f.conn.sendNotification), f.conn.sendNotification.mock.calls.at(-1)]).toEqual([2, [tUpd("tk1", "running", "正在整理"), false]]);
    await f.mgr.end(session.id, "owner");
    f.task("tk1", "全部完成", "ready");
    expect(f.conn.sendNotification).toHaveBeenCalledTimes(2);

    const ab = callsFx();
    await ab.start();
    await ab.up().onDelegate({ id: "dA", text: "A" });
    await ab.up().onDelegate({ id: "dB", text: "B" });
    await vi.waitFor(() => expect(ab.conn.sendTaskResult).toHaveBeenCalledTimes(2));
    ab.task("tkB", "B完", "ready");
    ab.task("tkA", "A完", "ready");
    ab.task("tkOld", "旧完", "ready");
    ab.topic([msg(1, "旧回答"), msg(10, "旧工单结果")]);
    expect(ab.conn.sendTaskResult.mock.calls.map((c) => [c[0], String(c[1]).includes("请求已提交")])).toEqual([["dA", true], ["dB", true]]);
    expect(ab.conn.sendNotification.mock.calls).toEqual([
      [tUpd("tkB", "ready", "B完"), true], [tUpd("tkA", "ready", "A完"), true],
      [tUpd("tkOld", "ready", "旧完"), true], [rUpd("旧工单结果"), true],
    ]);

    const st = callsFx();
    await st.start();
    const ma = [msg(1, "旧回答"), msg(2, "结果A")];
    st.topic(ma, { ...IDLE, busy: true });
    st.topic(ma, IDLE);
    st.topic(ma, { ...IDLE, busy: true });
    const mb = [...ma, msg(3, "结果B")];
    st.topic(mb, { ...IDLE, busy: true });
    st.topic(mb, IDLE);
    expect(st.conn.sendNotification.mock.calls).toEqual([[rUpd("结果A"), false], [rUpd("结果A"), true], [rUpd("结果B"), false], [rUpd("结果B"), true]]);

    let mgr!: KuloVoiceCalls;
    const seed = callsFx({
      context: async () => {
        mgr.taskUpdated("topic-one", "cb-task", "早已生成", "ready");
        return { history: [], instructions: "Reuse", messageIds: [] };
      },
    });
    mgr = seed.mgr;
    seed.task("old-done", "此前完成", "ready");
    seed.task("old-run", "此前搜索", "running");
    await seed.start();
    seed.task("old-done", "此前完成", "ready");
    seed.task("old-run", "此前搜索", "running");
    seed.task("cb-task", "早已生成", "ready");
    expect(seed.conn.sendNotification).not.toHaveBeenCalled();
    seed.task("old-run", "已整理", "ready");
    seed.task("old-done", "新增对比", "ready");
    seed.task("cb-task", "已更新", "ready");
    expect(seed.conn.sendNotification.mock.calls).toEqual([
      [tUpd("old-run", "ready", "已整理"), true], [tUpd("old-done", "ready", "新增对比"), true], [tUpd("cb-task", "ready", "已更新"), true],
    ]);
  });

  it.each([42, "router"] as const)("suppresses prior failure %s and announces new failure once", async (priorId) => {
    const prior: NonNullable<LiveStreamState["runFailure"]> = {
      ...(typeof priorId === "number" ? { taskId: priorId } : {}), reason: "model_error", detail: "Prior",
    };
    let mgr!: KuloVoiceCalls;
    const tx = vi.fn(async () => mgr.topicUpdated("topic-one", [msg(1, "旧回答")], { ...IDLE, runFailure: prior }));
    const f = callsFx({ transcript: tx, context: async () => ({ history: [], instructions: "Reuse", messageIds: [1], priorFailureTaskId: priorId }) });
    mgr = f.mgr;
    await f.start();
    f.up().onEvent({ type: "transcript", role: "user", text: "你好", final: true, id: "g1" });
    await vi.waitFor(() => expect(tx).toHaveBeenCalledOnce());
    f.topic([msg(1, "旧回答")], { ...IDLE, runFailure: prior });
    expect(f.conn.sendNotification).not.toHaveBeenCalled();
    f.topic([msg(1, "旧回答")], IDLE);
    const fresh = { ...IDLE, runFailure: { taskId: 99, reason: "model_error", detail: "New" } };
    f.topic([msg(1, "旧回答")], fresh);
    f.topic([msg(1, "旧回答")], fresh);
    expect(f.conn.sendNotification).toHaveBeenCalledExactlyOnceWith("当前会话处理遇到错误，详细信息已保留在聊天中。", true);
  });
});

describe("voice integration with the existing Hub", () => {
  it("transcribes audio bubbles, caches transcripts, enforces ASR toggle and ownership", async () => {
    const f = await hubFx();
    const asset = f.saveWav("local", "语音.wav", "voice");
    await f.hub.sendUserMessage("", { topicId: "root", attachments: [asset], requestId: "a1", principalId: "local" });
    await vi.waitFor(() => expect(f.answer).toHaveBeenCalled(), { timeout: 10_000 });
    const um = (await f.hub.getTopicView("root")).messages.find((m) => m.role === "user")!;
    expect([um.text, um.attachments?.[0]]).toEqual(["", expect.objectContaining({ id: asset.id, presentation: "voice", transcript: { text: "请搜索资料并整理报表。", status: "ready" } })]);
    expect(JSON.stringify(f.answer.mock.calls)).toContain("请搜索资料并整理报表。");
    expect((await f.api!.post("/api/voice/transcribe", { assetId: asset.id, topicId: "root" })).status).toBe(200);
    expect(f.asr.transcribe).toHaveBeenCalledOnce();
    await rej(f.hub.transcribeVoiceAsset(asset.id, { topicId: "missing", principalId: "local" }), { status: 404 });

    const priv = f.saveWav("owner-one", "p.wav");
    await f.hub.transcribeVoiceAsset(priv.id, { principalId: "owner-one" });
    await rej(f.hub.transcribeVoiceAsset(priv.id, { principalId: "other" }), { status: 403 });

    await f.hub.voice.configure({ expectedRevision: 0, asr: { enabled: false } });
    const blk = f.saveWav("local", "语音.wav", "voice");
    await rej(f.hub.sendUserMessage("", { attachments: [blk], principalId: "local" }), { code: "voice_asr_disabled" });
    expect(f.hub.uploads.getUpload(blk.id)).toBeTruthy();
  });

  it("stages Worker speech until main-Agent inspection and publication", async () => {
    const f = await hubFx({ localEnv: true });
    await f.hub.voice.configure({
      expectedRevision: 0,
      tts: {
        enabled: true, provider: "minimax-cn", modelId: "speech-2.8-turbo",
        voice: "male-qn-qingse", speed: "normal", apiKey: "synthetic-worker-key",
      },
    });
    const synth = vi.spyOn(f.hub.voice, "synthesize").mockResolvedValue({ bytes: WAV16, mimeType: "audio/wav" });
    let wPhase = 0;
    let rPhase = 0;
    const rcpts: Record<string, unknown> = {};
    const mainCtxs: unknown[] = [];
    const rootAudio = async () =>
      (await f.hub.getTopicView("root")).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "audio");
    f.scripted!.setHandlers({
      respond: (ctx) => {
        if (isOrchestratorContext(ctx)) {
          mainCtxs.push(ctx);
          return textTurn("语音待审核。");
        }
        if (!collectContextTools(ctx).has("kulo_synthesize_speech")) {
          return toolTurn("tool_search", { query: "kulo_synthesize_speech", limit: 3 });
        }
        if (++wPhase === 1) return toolTurn("kulo_synthesize_speech", { text: "请核对语音。" });
        rcpts.speech = lastJson(ctx, "kulo_synthesize_speech");
        return reportTurn("语音已暂存。");
      },
    });
    const ticket = await f.hub.dispatchTicket({
      commandId: "wsr", title: "合成语音", goal: "合成语音审核", scope: "当前", role: "developer",
    });
    await vi.waitFor(async () => expect((await f.hub.inspectTicketDetail(ticket.id)).ticket.status).toBe("ready"), {
      timeout: 12_000,
    });
    const staged = (await f.hub.harness.snapshot(KuloStateDoc, BG))!.workerArtifacts?.[ticket.id];
    expect(staged).toHaveLength(1);
    const asset = staged![0]!;
    expect(rcpts.speech).toMatchObject({ status: "pending_review", assetId: asset.id, reused: false });
    expect(asset).toMatchObject({ kind: "audio", presentation: "voice", mimeType: "audio/wav" });
    const stored = f.hub.uploads.getUpload(asset.id)!;
    expect(f.hub.uploads.readUploadBytes(stored)).toEqual(WAV16);
    expect(stored.record.referenceScopes).toContain(`ticket:${ticket.id}`);
    expect(stored.record.referenceScopes).not.toContain(`conversation:${Number(f.hub.rootConversation.id)}`);
    await vi.waitFor(async () => {
      expect(mainCtxs.some((c) => JSON.stringify(c).includes(asset.id))).toBe(true);
      expect((await f.hub.getTopicView("root")).live.busy).toBe(false);
    }, { timeout: 10_000 });
    expect(await rootAudio()).toHaveLength(0);

    f.scripted!.setHandlers({
      respond: async (ctx) => {
        if (++rPhase === 1) return toolTurn("kulo_inspect_asset", { asset_id: asset.id });
        if (rPhase === 2) {
          rcpts.inspect = lastJson(ctx, "kulo_inspect_asset");
          rcpts.pre = (await rootAudio()).length;
          return toolTurn("kulo_publish_asset", { asset_id: asset.id });
        }
        rcpts.pub = lastJson(ctx, "kulo_publish_asset");
        return textTurn("已核对并发送。");
      },
    });
    await f.hub.sendUserMessage("核对待审核语音后发给我", { requestId: "rev-1" });
    await vi.waitFor(async () => {
      expect(rPhase).toBeGreaterThanOrEqual(3);
      expect((await f.hub.getTopicView("root")).live.busy).toBe(false);
    }, { timeout: 10_000 });
    expect(rcpts.inspect).toMatchObject({
      asset: { id: asset.id, kind: "audio" }, inspection: "metadata",
      contentProvided: false, note: expect.stringContaining("未解码"),
    });
    expect(rcpts.pre).toBe(0);
    expect(rcpts.pub).toMatchObject({ id: asset.id, status: "published" });
    expect(await rootAudio()).toEqual([expect.objectContaining({ assetId: asset.id })]);
    expect((await f.hub.harness.snapshot(KuloStateDoc, BG))?.workerArtifacts?.[ticket.id]).toEqual([]);
    const dl = await fetch(new URL(asset.url, f.server!.url), { headers: { authorization: `Bearer ${ADMIN}` } });
    expect([dl.status, Buffer.from(await dl.arrayBuffer()).equals(WAV16), nCalls(synth)]).toEqual([200, true, 1]);
  });

  it("guards routes, seeds approved persona/hidden speech, delegates to Router, and suppresses old failures", async () => {
    const f = await hubFx();
    expect((await f.api!.get("/api/voice", { token: null })).status).toBe(401);
    const badKeyPut = await f.api!.put("/api/voice", {
      expectedRevision: 0,
      call: { enabled: true, provider: "vertex", modelId: "gemini-3.8-live", voice: "Kore", apiKey: ADMIN },
    });
    expect(badKeyPut.status).toBe(400);
    const idDoc = await f.hub.personality.readIdentity();
    await f.hub.identityFiles.save({
      file: "identity-agreement.md", expected: idDoc.version,
      content: "你是 Kulo，用户的耐心同伴。", summary: "确认", dualSignConfirmed: true,
    });
    const rel = await f.hub.identityFiles.read("relationship.md");
    await f.hub.updateRelationship({
      expected: rel.version, content: "称呼用户小林。用户正在设计灯光项目。", summary: "背景",
    });
    await f.hub.personality.proposeIdentity("尚未确认的人设不应进入通话", "待审阅");
    await f.hub.rootConversation.submit({
      type: "write",
      entry: {
        kind: VoiceTranscriptEntry.kind,
        data: { callId: "prev-call", role: "user", text: "讨论客厅的灯光。", createdAt: Date.now() },
        model: [{ role: "user", content: "[KULO_VOICE_CONTEXT: 用户在通话中说]\n讨论客厅的灯光。", timestamp: Date.now() }],
      },
    }, BG);
    await f.enableCall();
    noLeak((await f.api!.get("/api/voice")).text, "synthetic-official-key");
    const pend = await f.api!.post<VoiceCallSession>("/api/voice/calls", { topicId: "root", clientId: "b", commandId: "not-att" });
    expect([nCalls(f.openLive), (await f.api!.del(`/api/voice/calls/${pend.data.id}`)).status]).toEqual([0, 200]);

    const { descriptor } = await f.connect();
    expect(f.up().instructions).toContain("用户的耐心同伴");
    expect(f.up().instructions).toContain("称呼用户小林");
    expect(f.up().instructions).not.toContain("尚未确认的人设");
    expect(f.up().history).toContainEqual({ role: "user", text: "讨论客厅的灯光。" });
    expect((await f.hub.getTopicView("root")).messages.some((m) => m.text.includes("客厅的灯光"))).toBe(false);
    f.up().onEvent({ type: "transcript", role: "user", id: "u1", text: "查产品资料写报表。", final: true });
    await f.waitTx(descriptor.id);
    expect([(await f.hub.getTopicView("root")).messages.some((m) => m.voiceCallId === descriptor.id), nCalls(f.answer)]).toEqual([false, 0]);
    await f.up().onDelegate({ id: "d1", text: "查产品资料写报表。" });
    await vi.waitFor(() => expect(f.conn.sendNotification).toHaveBeenCalledWith(expect.stringContaining("任务已在当前会话处理。"), true), { timeout: 10_000 });
    expect((await f.hub.getTopicView("root")).messages.filter((m) => m.role === "user")).toHaveLength(0);
    expect(JSON.stringify(f.answer.mock.calls)).toMatch(/kulo_dispatch[\s\S]*查产品资料写报表。|查产品资料写报表。[\s\S]*kulo_dispatch/);
    await f.hub.voiceCalls.end(descriptor.id, "local");
    expect(f.conn.close).toHaveBeenCalledOnce();

    const eh = await hubFx();
    eh.answer.mockImplementationOnce(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "unavailable" }));
    await eh.hub.sendUserMessage("连接验证", { topicId: "root", requestId: "err-1" });
    await vi.waitFor(async () => expect((await eh.hub.getTopicView("root")).live.runFailure).toBeDefined(), { timeout: 10_000 });
    await eh.enableCall();
    const { descriptor: ed } = await eh.connect();
    eh.up().onEvent({ type: "transcript", role: "user", id: "u2", text: "继续聊。", final: true });
    await eh.waitTx(ed.id);
    expect(eh.conn.sendNotification).not.toHaveBeenCalled();
  });

  it.each(["remove", "disable"])("closes paired device voice connection on %s", async (action) => {
    const f = await hubFx();
    expect((await f.api!.patch("/api/devices", { enabled: true })).status).toBe(200);
    const inv = await f.api!.post<DeviceInvitation>("/api/devices/invitations", { name: "语音设备", hubUrl: f.server!.url.replace("127.0.0.1", "10.23.0.7") });
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(inv.data.command)?.[1];
    expect([inv.status, Boolean(inviteToken)]).toEqual([201, true]);
    const paired = (await f.api!.post<DevicePeerConfig>("/api/devices/pair", { inviteToken, info: collectDeviceSystemInfo() }, { token: null })).data;
    await f.enableCall();
    await f.connect(paired.clientToken);
    const res = action === "remove" ? await f.api!.del(`/api/devices/${paired.deviceId}`) : await f.api!.patch("/api/devices", { enabled: false });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(f.conn.close).toHaveBeenCalledOnce());
  });
});

describe("Stage 1 P1-4A: Voice hangup drain, session binding, redaction & summary card", () => {
  it("drains OpenAI 1.5s tail delta + delegation in order and closes Gemini cleanly (1000)", async () => {
    const oaSrv = await startWs("openai", { delayMs: 1500, tail: { delta: "最新库存报告", start_ms: 600, end_ms: 1200 } });
    let clock = 10_000;
    const oa = callsFx({ provider: "openai", baseUrl: oaSrv.baseUrl, cid: 42, realLive: true, now: () => clock, ticketId: "ticket-voice-1" });
    const { session: s1 } = await oa.start({ topicId: "root", commandId: "cmd-oa" });
    await vi.waitFor(() => expect(oaSrv.state.ws).toBeDefined());
    oaSrv.send({ type: "session.input_transcript.delta", delta: "请查一下", start_ms: 100, end_ms: 500 });
    oaSrv.send({ type: "session.delegation.created", offset_ms: 1200, delegation: { id: "del-1", target: "client", type: "delegation" } });
    await sleep(30);
    clock = 10_000 + 192_000;
    const ending = oa.mgr.end(s1.id, "owner");
    expect(oa.mgr.hasActiveOrPendingCallForTopic("root")).toBe(true);
    await vi.waitFor(() => expect(oaSrv.state.received.some((m) => m.type === "session.close")).toBe(true));
    await ending;
    expect(oa.mgr.hasActiveOrPendingCallForTopic("root")).toBe(false);
    await vi.waitFor(() => expect(oaSrv.state.closeCode).toBe(1000));
    expect([oa.tx.length, oa.tx[0]!.cid, oa.tx[0]!.event.incomplete]).toEqual([1, 42, undefined]);
    expect(oa.tx[0]!.event).toMatchObject({ type: "transcript", role: "user", text: "请查一下最新库存报告", final: true });
    expect([oa.dels, oa.order]).toEqual([
      [{ id: "del-1", text: "请查一下最新库存报告", cid: 42 }],
      ["transcript:user:请查一下最新库存报告", "delegate:del-1:请查一下最新库存报告", `summary:${s1.id}`],
    ]);
    expect(oa.sums).toEqual([expect.objectContaining({ topicId: "root", conversationId: 42, callId: s1.id, durationMs: 192_000, turnCount: 1, delegatedTicketIds: ["ticket-voice-1"] })]);

    const gmSrv = await startWs("gemini");
    const gm = callsFx({ provider: "gemini", baseUrl: gmSrv.baseUrl, cid: 77, realLive: true });
    const { session: s2 } = await gm.start({ topicId: "topic-g", commandId: "cmd-gm" });
    await vi.waitFor(() => expect(gmSrv.state.ws).toBeDefined());
    gmSrv.send({ serverContent: { inputTranscription: { text: "帮我整理" } } });
    gmSrv.send({ serverContent: { inputTranscription: { text: "今天的会议纪要" } } });
    await sleep(40);
    await gm.mgr.end(s2.id, "owner");
    await vi.waitFor(() => expect(gmSrv.state.closeCode).toBe(1000));
    expect([gm.tx.length, gm.tx[0]!.event.incomplete, gm.tx[0]!.event]).toEqual([1, undefined, expect.objectContaining({ role: "user", text: "帮我整理今天的会议纪要", final: true })]);
    expect(gm.sums).toEqual([expect.objectContaining({ callId: s2.id, conversationId: 77, turnCount: 1 })]);
  });

  it("aborts handshake cancellation fast and falls back after drain timeout with incomplete: true", async () => {
    const hsSrv = await startWs("openai", { ignoreStart: true });
    const hs = callsFx({ provider: "openai", baseUrl: hsSrv.baseUrl, cid: 9, realLive: true, drainTimeoutMs: 3500 });
    const hsSess = await hs.mgr.create(sc({ topicId: "root", commandId: "cmd-hs" }));
    const att = hs.mgr.attach(hsSess.id, "owner", new SockStub().ws());
    await vi.waitFor(() => expect(hsSrv.state.ws).toBeDefined());
    const t0 = Date.now();
    await hs.mgr.end(hsSess.id, "owner");
    await att;
    expect([Date.now() - t0 < 1000, hs.sums.length, hs.mgr.hasActiveOrPendingCallForTopic("root")]).toEqual([true, 0, false]);
    await vi.waitFor(() => expect(hsSrv.state.closeCode).toBe(1006));

    const hangSrv = await startWs("openai", { hangClose: true });
    const hg = callsFx({ provider: "openai", baseUrl: hangSrv.baseUrl, cid: 12, realLive: true, closeTimeoutMs: 5000, drainTimeoutMs: 220 });
    const { session: s1 } = await hg.start({ topicId: "root", commandId: "cmd-to" });
    await vi.waitFor(() => expect(hangSrv.state.ws).toBeDefined());
    hangSrv.send({ type: "session.input_transcript.delta", delta: "帮我删除那个", start_ms: 100, end_ms: 400 });
    await sleep(30);
    await hg.mgr.end(s1.id, "owner");
    expect(hangSrv.state.sawClose).toBe(true);
    await vi.waitFor(() => expect(hangSrv.state.closeCode).toBe(1006));
    expect(hg.tx.map((t) => t.event)).toEqual([expect.objectContaining({ role: "user", text: "帮我删除那个", final: true, incomplete: true })]);
    expect([Boolean(hg.tx[0]!.event.id), nCalls(hg.delegate)]).toEqual([true, 0]);

    let sig: AbortSignal | undefined;
    let onEvt: ((e: VoiceCallEvent) => void) | undefined;
    const { conn: hung } = mkConn(24000, false);
    const mf = callsFx({
      provider: "openai", cid: 13, drainTimeoutMs: 120,
      openLive: async (i) => {
        sig = i.signal;
        onEvt = i.onEvent;
        return hung;
      },
    });
    const { session: s2 } = await mf.start({ topicId: "root", commandId: "c2" });
    onEvt!({ type: "transcript", role: "user", id: "i99", text: "半句话还没说完", final: false });
    const end2 = mf.mgr.end(s2.id, "owner");
    expect(sig?.aborted).toBe(false);
    await end2;
    expect(sig?.aborted).toBe(true);
    expect(mf.tx.map((t) => t.event)).toEqual([{ type: "transcript", role: "user", id: "i99", text: "半句话还没说完", final: true, incomplete: true }]);
    onEvt!({ type: "transcript", role: "user", id: "i100", text: "封口后迟到", final: true });
    expect([mf.tx.length, nCalls(mf.delegate)]).toEqual([1, 0]);
  });

  it("drains to SQLite on Hub shutdown and preserves immutable binding across archive and delete", async () => {
    const srv = await startWs("openai", { delayMs: 300, tail: { delta: "明天上午九点开会", start_ms: 400, end_ms: 900 } });
    const f = await hubFx({ http: false, openLive: (i, o) => openVoiceLive({ ...i, baseUrl: srv.baseUrl }, o) });
    await f.enableCall("openai");
    const sess = await f.attachLocal("cmd-sd");
    await vi.waitFor(() => expect(srv.state.ws).toBeDefined());
    srv.send({ type: "session.input_transcript.delta", delta: "请记一下", start_ms: 0, end_ms: 350 });
    await sleep(30);
    const closing = f.hub.close();
    await rej(f.hub.sendUserMessage("退出期"), { status: 503 });
    await rej(f.hub.voiceCalls.create({ topicId: "root", principalId: "local", clientId: "w2", commandId: "r" }), { status: 503 });
    await closing;

    const reopened = await createHubFixture({ config: { stateDir: f.stateDir, identityDir: f.identityDir } });
    const cv = await reopened.hub.rootConversation.context(BG);
    expect(cv.entries.filter(VoiceTranscriptEntry.is).map((e) => e.data)).toEqual([expect.objectContaining({ callId: sess.id, role: "user", text: "请记一下明天上午九点开会" })]);
    expect(cv.entries.filter(VoiceCallSummaryEntry.is).map((e) => e.data)).toEqual([expect.objectContaining({ callId: sess.id, turnCount: 1 })]);
    expect(JSON.stringify(cv.messages)).not.toMatch(/语音通话|kulo\.voice\.summary/);

    const arc = await hubFx({ http: false, autoClose: false });
    await arc.enableCall("openai");
    const conv1Id = Number(arc.hub.rootConversation.id);
    const as = await arc.attachLocal("cmd-arc");
    arc.up().onEvent({ type: "transcript", role: "user", id: "u1", text: "归档前内容", final: true });
    const ending = arc.hub.voiceCalls.end(as.id, "local");
    expect(arc.hub.voiceCalls.hasActiveOrPendingCallForTopic("root")).toBe(true);
    await rej(arc.hub.archiveMainConversation({ expectedConversationId: conv1Id }), { status: 409, code: "voice_call_active" });
    arc.resolveClosed();
    await ending;
    expect(arc.hub.voiceCalls.hasActiveOrPendingCallForTopic("root")).toBe(false);

    const rot = await arc.hub.archiveMainConversation({ expectedConversationId: conv1Id });
    if (!rot.archived) throw new Error("Expected archive");
    expect(rot.rootConversationId).not.toBe(conv1Id);
    const bound = await resolveBoundVoiceConversation(arc.hub.harness, conv1Id, true, BG);
    expect(bound).toMatchObject({ conversationId: conv1Id, topicId: rot.archivedTopic.id });
    await persistVoiceTranscript({
      target: bound!, callId: as.id,
      event: { type: "transcript", role: "assistant", id: "late", text: "归档后仍绑定原会话", final: true },
      processUserText: async (t) => t, redact: (t) => t, refreshConversation: () => {}, recordTopicActivity: () => {},
    });
    const newRoot = await arc.hub.getTopicView("root");
    expect([newRoot.conversationId, newRoot.messages.length]).toEqual([rot.rootConversationId, 0]);
    const newEntries = (await (await arc.hub.harness.conversation(rot.rootConversationId as ConversationId, BG))!.context(BG)).entries;
    expect(newEntries.some((e) => VoiceTranscriptEntry.is(e) || VoiceCallSummaryEntry.is(e))).toBe(false);
    expect((await arc.hub.getVoiceCallTranscript(rot.archivedTopic.id, as.id)).map((t) => t.text)).toEqual(["归档前内容", "归档后仍绑定原会话"]);
    const tmp = await arc.hub.createTopic("待删会话");
    await arc.hub.deleteTopic(tmp.id);
    expect(await resolveBoundVoiceConversation(arc.hub.harness, tmp.conversationId, true, BG)).toBeUndefined();
  });

  it("redacts sentinel and vault secrets across entries, summary, state, display item, and HTTP route", async () => {
    const sKey = "sk-test-sentinel-1234567890abcdef123456";
    const vSec = "kulo-vault-secret-9876543210zyxwvut";
    const f = await hubFx();
    await f.hub.connectionManager.save(makeConnection({ name: "Vault", url: "https://api.example.test", secrets: { apiKey: vSec } }));
    await f.enableCall("openai");
    const sess = await f.attachLocal("cmd-red");
    f.up().onEvent({ type: "transcript", role: "assistant", id: "a1", text: `密钥 ${sKey} 与 ${vSec} 不应落盘`, final: true });
    await f.hub.voiceCalls.end(sess.id, "local");

    const redact = (t: string) => f.hub.connectionManager.redact(t);
    const sanitized = buildVoiceCallSummaryData({
      callId: `call-${sKey}-${vSec}`, durationMs: 65_000, turnCount: 2,
      delegatedTicketIds: [`tk-${sKey}`, `tk-${vSec}`], startedAt: 1000, endedAt: 66_000,
    }, redact);
    noLeak(sanitized, sKey, vSec);

    const bound = await resolveBoundVoiceConversation(f.hub.harness, Number(f.hub.rootConversation.id), true, BG);
    await expect(persistVoiceCallSummary({
      harness: f.hub.harness, target: bound!, redact, refreshConversation: () => {},
      input: {
        topicId: "root", conversationId: Number(f.hub.rootConversation.id),
        callId: `c-${sKey}`, startedAt: 1000, endedAt: 5000, durationMs: 4000,
        turnCount: 1, delegatedTicketIds: [`t-${vSec}`], hadDelegations: false,
      },
    })).resolves.toBeUndefined();

    const cv = await f.hub.rootConversation.context(BG);
    expect(cv.entries.some((e) => VoiceCallSummaryEntry.is(e) && e.data.callId === sess.id)).toBe(true);
    expect(JSON.stringify(cv.messages)).not.toContain("kulo.voice.summary");
    const stateSnap = await f.hub.harness.snapshot(KuloStateDoc, BG);
    const item = (await f.hub.getTopicView("root")).messages.find((m) => m.voiceSummary?.callId === sess.id);
    expect([item?.role, item?.voiceSummary?.turnCount, item?.voiceSummary?.turns?.length]).toEqual(["system_note", 1, 1]);
    for (const blob of [cv.entries, stateSnap, item]) noLeak(blob, sKey, vSec);

    const route = `/api/voice/calls/${encodeURIComponent(sess.id)}/transcript?topicId=root`;
    expect((await f.api!.get(route, { token: null })).status).toBe(401);
    const res = await f.api!.get<{ callId: string, turns: Array<{ role: string, text: string }> }>(route);
    expect([res.status, res.headers.get("cache-control"), res.data.callId, res.data.turns.length]).toEqual([200, "no-store", sess.id, 1]);
    noLeak(res.data.turns[0]!.text, sKey, vSec);
  });
});
