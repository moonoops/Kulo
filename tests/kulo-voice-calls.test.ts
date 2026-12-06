import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { EventEmitter } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { collectDeviceSystemInfo } from "@kulo/env";
import type { ChatDisplayItem, DeviceInvitation, DevicePeerConfig, LiveStreamState, VoiceCallEvent, VoiceCallSession } from "@kulo/protocol";
import { makeConnection } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import { collectContextTools, createHubFixture, isOrchestratorContext, reportTurn, sendAndWait, textTurn, toolResults, toolResultText, toolTurn, waitForTicketStatus } from "./helpers/hub-harness.js";
import { connectWsClient, listenServer } from "./helpers/net-ws-harness.js";
import { createDeferred, registerCleanup, stubEnv } from "./helpers/temp-env.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { VoiceCallSummaryEntry, buildVoiceCallSummaryData, persistVoiceCallSummary, persistVoiceTranscript, resolveBoundVoiceConversation } from "../packages/hub/src/voice-call-summary.js";
import { KuloVoiceCalls, type KuloVoiceCallsOptions, type VoiceCallScope, type VoiceCallSummaryInput } from "../packages/hub/src/voice-calls.js";
import { openVoiceLive, type VoiceLiveOpenInput } from "../packages/hub/src/voice-live-adapters.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";

class Sock extends EventEmitter {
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
}

const KEY = "syn-vk";
const GM = "gemini-3.8-live";
const OA = "gpt-live-1.1";
const IDLE: LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
const WAV16 = Buffer.concat([Buffer.from("UklGRqQMAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YYAMAAA=", "base64"), Buffer.alloc(3200)]);
const ENV_OFF = Object.fromEntries([
  "KULO_API_KEY", "OPENAI_API_KEY", "KULO_AUTH_TOKEN", "KULO_ENV_TOKENS",
  ...["HTTP", "HTTPS", "ALL", "NO"].flatMap((k) => [`${k}_PROXY`, `${k.toLowerCase()}_proxy`]),
].map((k) => [k, ""]));
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);
const wf = vi.waitFor;
const js = JSON.stringify;
const noop = () => {};
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const sc = (p: Partial<VoiceCallScope> = {}): VoiceCallScope => ({ topicId: "t1", principalId: "u1", clientId: "w1", commandId: "s1", ...p });
const msg = (id: number, text: string, extra: Partial<ChatDisplayItem> = {}): ChatDisplayItem => ({ id, role: "assistant", text, ...extra });
const txE = (role: "user" | "assistant", text: string, id: string, final = true): VoiceCallEvent => ({ type: "transcript", role, text, id, final });
const pcm = (n: number) => Buffer.alloc(n).toString("base64");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rej = (p: Promise<unknown>, patch: Record<string, unknown>) => expect(p).rejects.toMatchObject(patch);
const nC = (fn: { mock: { calls: unknown[] } }) => fn.mock.calls.length;
const rUpd = (t: string) => `当前会话的后端更新：\n${t}`;
const tUpd = (id: string, st: string, t: string) => `工单 ${id}（${st}）的更新：\n${t}`;
const lastJ = (ctx: Parameters<typeof toolResults>[0], name: string) => JSON.parse(toolResultText(toolResults(ctx, name).at(-1)));
const noLeak = (v: unknown, ...secs: string[]) => {
  const s = typeof v === "string" ? v : js(v);
  for (const sec of secs) expect(s).not.toContain(sec);
};

function mkConn(rate = 16000, auto = true) {
  const closed = createDeferred();
  const conn = {
    inputSampleRate: rate, outputSampleRate: 24000, closed: closed.promise,
    sendAudio: vi.fn(), setMuted: vi.fn(), sendTaskResult: vi.fn(), sendContext: vi.fn(), sendNotification: vi.fn(),
    close: vi.fn(() => {
      if (auto) closed.resolve();
    }),
  };
  return { conn, resolveClosed: closed.resolve };
}

type OpenLive = NonNullable<KuloVoiceCallsOptions["openLive"]>;
type CallsOver = Partial<KuloVoiceCallsOptions> & {
  provider?: "openai" | "gemini", baseUrl?: string, cid?: number,
  ticketId?: string, closeTimeoutMs?: number, realLive?: boolean,
};
function callsFx(over: CallsOver = {}) {
  const { conn } = mkConn();
  let up!: Parameters<OpenLive>[0];
  const openLive = over.openLive ?? (over.realLive
    ? (i, o) => openVoiceLive(i, over.closeTimeoutMs ? { ...o, closeTimeoutMs: over.closeTimeoutMs } : o)
    : vi.fn(async (opts) => (up = opts, conn)) as OpenLive);
  const prov = over.provider ?? "gemini";
  const cfg = { provider: prov, ...(over.baseUrl ? { baseUrl: over.baseUrl } : {}), modelId: prov === "openai" ? OA : GM, voice: prov === "openai" ? "marin" : "Kore", apiKey: KEY };
  const log = { order: [] as string[], tx: [] as Array<{ event: Extract<VoiceCallEvent, { type: "transcript" }>, cid?: number }>, dels: [] as Array<{ id: string, text: string, cid?: number }>, sums: [] as VoiceCallSummaryInput[] };
  const transcript = over.transcript ?? vi.fn(async (_t, event, _c, cid) => {
    log.order.push(`tx:${event.role}:${event.text}`);
    log.tx.push({ event, cid });
    return true;
  });
  const delegate = over.delegate ?? vi.fn(async ({ delegationId: id, text, conversationId: cid }) => {
    log.order.push(`del:${id}:${text}`);
    log.dels.push({ id, text, cid });
    return over.ticketId ? { ticketId: over.ticketId } : undefined;
  });
  const summary = over.summary ?? (async (input: VoiceCallSummaryInput) => {
    log.order.push(`sum:${input.callId}`);
    log.sums.push(input);
  });
  const mgr = new KuloVoiceCalls({
    voice: { liveConfig: vi.fn(async () => ({ ...cfg })) },
    context: vi.fn(async () => ({ history: [{ role: "assistant" as const, text: "旧" }], instructions: "Reuse", messageIds: [1], ...(over.cid !== undefined ? { conversationId: over.cid } : {}) })),
    ...over, transcript, delegate, summary, openLive,
  });
  registerCleanup(() => mgr.close());
  const cr = (p?: Partial<VoiceCallScope>) => mgr.create(sc(p));
  const at = (id: string, p = "u1", sk = new Sock()) => mgr.attach(id, p, sk as unknown as WebSocket);
  const start = async (p: Partial<VoiceCallScope> = {}) => {
    const session = await cr(p);
    const sock = new Sock();
    await at(session.id, p.principalId ?? "u1", sock);
    return { session, sock };
  };
  return {
    mgr, conn, openLive, delegate, start, cr, at, ...log,
    up: () => up,
    notifs: () => conn.sendNotification.mock.calls,
    active: (t = "root") => mgr.hasActiveOrPendingCallForTopic(t),
    topic: (ms: ChatDisplayItem[], live: LiveStreamState = IDLE, id = "t1") => mgr.topicUpdated(id, ms, live),
    task: (tid: string, txt: string, st: string, id = "t1") => mgr.taskUpdated(id, tid, txt, st),
    emitTx: (role: "user" | "assistant", text: string, id: string, final = true) => up.onEvent(txE(role, text, id, final)),
    del: (id: string, text: string) => up.onDelegate({ id, text }),
    end: (id: string, p = "u1") => mgr.end(id, p),
  };
}

type WsOpts = { ignoreStart?: boolean, hangClose?: boolean, delayMs?: number, tail?: { delta: string, start_ms: number, end_ms: number } };
async function startWs(mode: "openai" | "gemini", opts: WsOpts = {}) {
  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv });
  const state = { received: [] as Record<string, unknown>[], ws: undefined as WebSocket | undefined, closeCode: undefined as number | undefined, sawClose: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  wss.on("connection", (sock) => {
    state.ws = sock;
    sock.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as Record<string, unknown>;
      state.received.push(m);
      if (mode === "gemini") return void (m.setup && sock.send(js({ setupComplete: {} })));
      if (m.type === "session.start" && !opts.ignoreStart) sock.send(js({ type: "session.started", session: { id: "live-oa" } }));
      else if (m.type === "session.close") {
        state.sawClose = true;
        if (!opts.hangClose) {
          timer = setTimeout(() => {
            if (sock.readyState !== WebSocket.OPEN) return;
            if (opts.tail) sock.send(js({ type: "session.input_transcript.delta", ...opts.tail }));
            sock.send(js({ type: "session.closed" }));
          }, opts.delayMs ?? 0);
        }
      }
    });
    sock.on("close", (code) => {
      state.closeCode = code;
      if (timer) clearTimeout(timer);
    });
  });
  const port = await listenServer(srv);
  const send = (p: unknown) => state.ws!.send(js(p));
  return {
    baseUrl: `http://127.0.0.1:${port}`, state, send,
    waitWs: () => wf(() => expect(state.ws).toBeDefined()),
    delta: (delta: string, start_ms: number, end_ms: number) => send({ type: "session.input_transcript.delta", delta, start_ms, end_ms }),
  };
}

async function hubFx(opts: { localEnv?: boolean, autoClose?: boolean, http?: boolean, openLive?: OpenLive } = {}) {
  const asr = { status: () => ({ status: "ready" as const }), prepare: vi.fn(async () => {}), transcribe: vi.fn(async () => "查报表"), close: vi.fn() };
  const { conn, resolveClosed } = mkConn(16000, opts.autoClose ?? true);
  let up: VoiceLiveOpenInput | undefined;
  const openLive = vi.fn(async (i: VoiceLiveOpenInput) => (up = i, conn));
  const answer = vi.fn((_ctx?: unknown) => textTurn("已处理"));
  const f = await createHubFixture({
    prefix: "kulo-vh-", enableLocalEnv: opts.localEnv ?? false, http: opts.http ?? true,
    respond: (ctx) => answer(ctx), hubInit: { voiceAsr: asr, voiceOpenLive: opts.openLive ?? openLive },
  });
  const enableCall = async (p: "gemini" | "openai" = "gemini") => f.hub.voice.configure({
    expectedRevision: (await f.hub.voice.snapshot()).revision,
    call: { enabled: true, provider: p, modelId: p === "gemini" ? GM : OA, voice: p === "gemini" ? "Kore" : "marin", apiKey: KEY },
  });
  const connect = async (token = ADMIN) => {
    const res = await f.api!.post<VoiceCallSession>("/api/voice/calls", { topicId: "root", clientId: "web", commandId: "c-call" }, { token });
    eq(res.status, 201);
    const cli = await connectWsClient(`${f.server!.url}${res.data.wsPath}?token=${token}`, { headers: { origin: f.server!.url } });
    await wf(() => expect(up).toBeDefined());
    return { ws: cli.ws, descriptor: res.data };
  };
  const attachLocal = async (commandId: string) => {
    const s = await f.hub.voiceCalls.create({ topicId: "root", principalId: "local", clientId: "w", commandId });
    await f.hub.voiceCalls.attach(s.id, "local", new Sock() as unknown as WebSocket);
    return s;
  };
  const saveWav = (ownerId = "local", name = "v.wav", presentation?: "voice") =>
    f.hub.uploads.saveUpload({ bytes: WAV16, name, mimeType: "audio/wav", ownerId, ...(presentation ? { presentation } : {}) });
  const root = () => f.hub.getTopicView("root");
  const state = () => f.hub.harness.snapshot(KuloStateDoc, BG);
  const ctx = () => f.hub.rootConversation.context(BG);
  const emitTx = (role: "user" | "assistant", text: string, id: string) => up!.onEvent(txE(role, text, id));
  const waitTx = (callId: string) => wf(async () => expect((await ctx()).entries.some((e) => VoiceTranscriptEntry.is(e) && e.data.callId === callId)).toBe(true), { timeout: 10_000 });
  return { ...f, asr, answer, openLive, conn, resolveClosed, enableCall, connect, attachLocal, saveWav, root, state, ctx, emitTx, waitTx, up: () => up! };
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
  it("dedup, principal binding, timeout, late open, and mute", async () => {
    const f = callsFx();
    const [a, b] = await Promise.all([f.cr(), f.cr()]);
    eq(a, b);
    match(a, { wsPath: `/api/voice/calls/${a.id}/socket`, inputSampleRate: 16000, outputSampleRate: 24000 });
    noLeak(a, KEY);
    expect(f.openLive).not.toHaveBeenCalled();
    await rej(f.cr({ commandId: "c2" }), { code: "voice_call_active" });
    await rej(f.cr({ topicId: "t2" }), { code: "voice_call_command_conflict" });
    const sock = new Sock();
    await rej(f.at(a.id, "u2", sock), { status: 403 });
    expect(f.openLive).not.toHaveBeenCalled();
    await f.at(a.id, "u1", sock);
    await rej(f.at(a.id), { code: "voice_call_attached" });
    await rej(f.end(a.id, "u2"), { status: 403 });
    for (const [muted, sent] of [[true, 0], [false, 1]] as const) {
      sock.input({ type: "mute", muted });
      sock.input({ type: "audio", data: pcm(3200) });
      eq([nC(f.conn.sendAudio), f.conn.setMuted.mock.calls.at(-1)], [sent, [muted]]);
    }
    await f.end(a.id);
    await f.end(a.id);
    eq([nC(sock.close), nC(f.conn.close), sock.sent.at(-1)], [1, 1, { type: "state", state: "ended" }]);
    await rej(f.cr(), { status: 410 });

    vi.useFakeTimers();
    const exp = callsFx({ pendingTimeoutMs: 50 });
    const s0 = await exp.cr();
    await vi.advanceTimersByTimeAsync(51);
    await rej(exp.at(s0.id), { status: 410 });
    expect(exp.openLive).not.toHaveBeenCalled();
    vi.useRealTimers();

    for (const mode of ["hangup", "mute"] as const) {
      const gate = createDeferred<Awaited<ReturnType<OpenLive>>>();
      const fx = callsFx({ openLive: vi.fn(() => gate.promise) as OpenLive });
      const s = await fx.cr();
      const sk = new Sock();
      const att = fx.at(s.id, "u1", sk);
      await wf(() => expect(fx.openLive).toHaveBeenCalledOnce());
      if (mode === "hangup") await fx.end(s.id);
      else {
        sk.input({ type: "audio", data: pcm(3200) });
        sk.input({ type: "mute", muted: true });
      }
      gate.resolve(fx.conn);
      await att;
      eq(
        mode === "hangup" ? [nC(fx.conn.close), nC(sk.close)] : [nC(fx.conn.sendAudio), fx.conn.setMuted.mock.calls],
        mode === "hangup" ? [1, 1] : [0, [[true]]],
      );
    }
  });

  it.each([
    { type: "audio", data: "not base64" }, { type: "audio", data: Buffer.from([1]).toString("base64") },
    { type: "audio", data: "AA==", unexpected: true }, { type: "tool", data: "{}" },
    { type: "audio", data: "A".repeat(100_000) },
  ])("rejects malformed frame %#", async (input) => {
    const f = callsFx();
    const { sock } = await f.start();
    sock.input(input);
    eq([nC(f.conn.sendAudio), nC(f.conn.close)], [0, 1]);
    expect(sock.sent).toContainEqual({ type: "error", code: "invalid_voice_audio", message: "语音数据格式无效。" });
  });

  it("rate limit, slow browser stop, transcript-first delegation, write redaction", async () => {
    const r = callsFx({ now: () => 1000 });
    const { sock: rs } = await r.start();
    for (let i = 0; i < 5; i++) rs.input({ type: "audio", data: pcm(32000) });
    expect(r.conn.sendAudio).toHaveBeenCalledTimes(4);
    expect(rs.sent).toContainEqual(oc({ type: "error", code: "voice_audio_rate_exceeded" }));

    const sl = callsFx();
    const { sock: ss } = await sl.start();
    ss.bufferedAmount = 3 * 1024 * 1024;
    sl.up().onEvent({ type: "audio", data: "AAAA", sampleRate: 24000 });
    expect(sl.conn.close).toHaveBeenCalledOnce();

    const ord = callsFx();
    const { session: os } = await ord.start();
    ord.emitTx("user", "搜", "t1", false);
    eq(ord.order, []);
    ord.emitTx("user", "查报表", "t1");
    ord.emitTx("user", "查报表", "t1");
    await ord.del("d1", "查报表");
    await ord.del("d1", "查报表");
    const want = ["tx:user:查报表", "del:d1:查报表"];
    await wf(() => eq(ord.order, want));
    await ord.end(os.id);
    eq(ord.order.slice(0, 2), want);

    const fail = callsFx({ transcript: async () => Promise.reject(new Error(KEY)) });
    const { sock: fsock } = await fail.start();
    fail.emitTx("assistant", "hi", "t2");
    await wf(() => expect(fail.conn.close).toHaveBeenCalledOnce());
    expect(fsock.sent).toContainEqual({ type: "error", code: "voice_history_failed", message: "保存通话记录失败，请重试。" });
    noLeak(fsock.sent, KEY);
  });

  it("relays Router/task updates, speaks once on settle, and seeds task baselines", async () => {
    const f = callsFx();
    f.topic([msg(1, "旧")]);
    const { session } = await f.start();
    f.topic([msg(1, "旧"), msg(2, "聊")]);
    expect(f.conn.sendTaskResult).not.toHaveBeenCalled();
    f.conn.sendNotification.mockClear();
    await f.del("d1", "报表");
    await wf(() => expect(f.conn.sendTaskResult).toHaveBeenCalledOnce());
    const ms = [msg(1, "旧"), msg(2, "聊"), msg(3, "报表"), msg(4, "报表", { meta: { voiceCallId: session.id } })];
    f.topic(ms);
    f.topic(ms);
    expect(f.conn.sendNotification).toHaveBeenCalledExactlyOnceWith(rUpd("报表"), true);
    expect(f.conn.sendTaskResult).toHaveBeenCalledExactlyOnceWith("d1", expect.stringContaining("请求已提交"), true);
    f.task("tk1", "他", "ready", "t2");
    f.task("tk1", "整理", "running");
    f.task("tk1", "整理", "running");
    eq([f.notifs().length, f.notifs().at(-1)], [2, [tUpd("tk1", "running", "整理"), false]]);
    await f.end(session.id);
    f.task("tk1", "完", "ready");
    expect(f.notifs()).toHaveLength(2);

    const ab = callsFx();
    await ab.start();
    for (const [id, t] of [["dA", "A"], ["dB", "B"]] as const) await ab.del(id, t);
    await wf(() => expect(ab.conn.sendTaskResult).toHaveBeenCalledTimes(2));
    for (const [id, txt] of [["tkB", "B"], ["tkA", "A"], ["tkOld", "O"]] as const) ab.task(id, txt, "ready");
    ab.topic([msg(1, "旧"), msg(10, "旧果")]);
    eq(ab.conn.sendTaskResult.mock.calls.map((c) => [c[0], String(c[1]).includes("请求已提交")]), [["dA", true], ["dB", true]]);
    eq(ab.notifs(), [
      [tUpd("tkB", "ready", "B"), true], [tUpd("tkA", "ready", "A"), true],
      [tUpd("tkOld", "ready", "O"), true], [rUpd("旧果"), true],
    ]);

    const st = callsFx();
    await st.start();
    const ma = [msg(1, "旧"), msg(2, "A")];
    const mb = [...ma, msg(3, "B")];
    const busy = { ...IDLE, busy: true };
    for (const [m, lv] of [[ma, busy], [ma, IDLE], [ma, busy], [mb, busy], [mb, IDLE]] as const) st.topic(m, lv);
    eq(st.notifs(), [[rUpd("A"), false], [rUpd("A"), true], [rUpd("B"), false], [rUpd("B"), true]]);

    let mgr!: KuloVoiceCalls;
    const seed = callsFx({
      context: async () => {
        mgr.taskUpdated("t1", "cb", "早", "ready");
        return { history: [], instructions: "Reuse", messageIds: [] };
      },
    });
    mgr = seed.mgr;
    const initTasks = [["old-d", "前完", "ready"], ["old-r", "前搜", "running"]] as const;
    for (const [id, t, s] of initTasks) seed.task(id, t, s);
    await seed.start();
    for (const [id, t, s] of [...initTasks, ["cb", "早", "ready"] as const]) seed.task(id, t, s);
    expect(seed.conn.sendNotification).not.toHaveBeenCalled();
    for (const [id, t] of [["old-r", "整"], ["old-d", "新"], ["cb", "更"]] as const) seed.task(id, t, "ready");
    eq(seed.notifs(), [[tUpd("old-r", "ready", "整"), true], [tUpd("old-d", "ready", "新"), true], [tUpd("cb", "ready", "更"), true]]);
  });

  it.each([42, "router"] as const)("suppresses prior failure %s and announces new failure once", async (priorId) => {
    const prior: NonNullable<LiveStreamState["runFailure"]> = {
      ...(typeof priorId === "number" ? { taskId: priorId } : {}), reason: "model_error", detail: "Prior",
    };
    const m0 = [msg(1, "旧")];
    let mgr!: KuloVoiceCalls;
    const tx = vi.fn(async () => mgr.topicUpdated("t1", m0, { ...IDLE, runFailure: prior }));
    const f = callsFx({ transcript: tx, context: async () => ({ history: [], instructions: "Reuse", messageIds: [1], priorFailureTaskId: priorId }) });
    mgr = f.mgr;
    await f.start();
    f.emitTx("user", "hi", "g1");
    await wf(() => expect(tx).toHaveBeenCalledOnce());
    f.topic(m0, { ...IDLE, runFailure: prior });
    expect(f.conn.sendNotification).not.toHaveBeenCalled();
    f.topic(m0, IDLE);
    const fresh = { ...IDLE, runFailure: { taskId: 99, reason: "model_error", detail: "New" } };
    f.topic(m0, fresh);
    f.topic(m0, fresh);
    expect(f.conn.sendNotification).toHaveBeenCalledExactlyOnceWith("当前会话处理遇到错误，详细信息已保留在聊天中。", true);
  });
});

describe("Hub voice integration", () => {
  it("audio bubbles, transcript cache, ASR toggle, and ownership", async () => {
    const f = await hubFx();
    const asset = f.saveWav("local", "v.wav", "voice");
    await sendAndWait(f.hub, "", { topicId: "root", attachments: [asset], requestId: "a1", principalId: "local" });
    expect(f.answer).toHaveBeenCalled();
    const um = (await f.root()).messages.find((m) => m.role === "user")!;
    eq([um.text, um.attachments?.[0]], ["", oc({ id: asset.id, presentation: "voice", transcript: { text: "查报表", status: "ready" } })]);
    expect(js(f.answer.mock.calls)).toContain("查报表");
    eq([(await f.api!.post("/api/voice/transcribe", { assetId: asset.id, topicId: "root" })).status, nC(f.asr.transcribe)], [200, 1]);
    await rej(f.hub.transcribeVoiceAsset(asset.id, { topicId: "missing", principalId: "local" }), { status: 404 });

    const priv = f.saveWav("u2", "p.wav");
    await f.hub.transcribeVoiceAsset(priv.id, { principalId: "u2" });
    await rej(f.hub.transcribeVoiceAsset(priv.id, { principalId: "other" }), { status: 403 });
    await f.hub.voice.configure({ expectedRevision: 0, asr: { enabled: false } });
    const blk = f.saveWav("local", "v.wav", "voice");
    await rej(f.hub.sendUserMessage("", { attachments: [blk], principalId: "local" }), { code: "voice_asr_disabled" });
    expect(f.hub.uploads.getUpload(blk.id)).toBeTruthy();
  });

  it("stages Worker speech until main-Agent inspection and publication", async () => {
    const f = await hubFx({ localEnv: true });
    await f.hub.voice.configure({
      expectedRevision: 0,
      tts: { enabled: true, provider: "minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal", apiKey: KEY },
    });
    const synth = vi.spyOn(f.hub.voice, "synthesize").mockResolvedValue({ bytes: WAV16, mimeType: "audio/wav" });
    let wPhase = 0;
    let rPhase = 0;
    const rcpts: Record<string, unknown> = {};
    const mainCtxs: unknown[] = [];
    const rootAudio = async () => (await f.root()).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "audio");
    f.scripted!.setHandlers({
      respond: (ctx) => {
        if (isOrchestratorContext(ctx)) {
          mainCtxs.push(ctx);
          return textTurn("待审");
        }
        if (!collectContextTools(ctx).has("kulo_synthesize_speech")) return toolTurn("tool_search", { query: "kulo_synthesize_speech", limit: 3 });
        if (++wPhase === 1) return toolTurn("kulo_synthesize_speech", { text: "核对" });
        rcpts.speech = lastJ(ctx, "kulo_synthesize_speech");
        return reportTurn("暂存");
      },
    });
    const ticket = await f.hub.dispatchTicket({ commandId: "wsr", title: "语音", goal: "合成", scope: "s", role: "developer" });
    await waitForTicketStatus(f.hub, ticket.id, "ready", { timeoutMs: 12_000 });
    const staged = (await f.state())!.workerArtifacts?.[ticket.id];
    expect(staged).toHaveLength(1);
    const asset = staged![0]!;
    match(rcpts.speech, { status: "pending_review", assetId: asset.id, reused: false });
    match(asset, { kind: "audio", presentation: "voice", mimeType: "audio/wav" });
    const stored = f.hub.uploads.getUpload(asset.id)!;
    eq(f.hub.uploads.readUploadBytes(stored), WAV16);
    expect(stored.record.referenceScopes).toContain(`ticket:${ticket.id}`);
    expect(stored.record.referenceScopes).not.toContain(`conversation:${Number(f.hub.rootConversation.id)}`);
    await wf(async () => {
      expect(mainCtxs.some((c) => js(c).includes(asset.id))).toBe(true);
      expect((await f.root()).live.busy).toBe(false);
    }, { timeout: 10_000 });
    expect(await rootAudio()).toHaveLength(0);

    f.scripted!.setHandlers({
      respond: async (ctx) => {
        if (++rPhase === 1) return toolTurn("kulo_inspect_asset", { asset_id: asset.id });
        if (rPhase === 2) {
          rcpts.inspect = lastJ(ctx, "kulo_inspect_asset");
          rcpts.pre = (await rootAudio()).length;
          return toolTurn("kulo_publish_asset", { asset_id: asset.id });
        }
        rcpts.pub = lastJ(ctx, "kulo_publish_asset");
        return textTurn("已发");
      },
    });
    await sendAndWait(f.hub, "核对发送", { requestId: "rev-1" });
    expect(rPhase).toBeGreaterThanOrEqual(3);
    match(rcpts.inspect, { asset: { id: asset.id, kind: "audio" }, inspection: "metadata", contentProvided: false, note: expect.stringContaining("未解码") });
    eq([rcpts.pre, rcpts.pub], [0, oc({ id: asset.id, status: "published" })]);
    eq([await rootAudio(), (await f.state())?.workerArtifacts?.[ticket.id]], [[oc({ assetId: asset.id })], []]);
    const dl = await fetch(new URL(asset.url, f.server!.url), { headers: { authorization: `Bearer ${ADMIN}` } });
    eq([dl.status, Buffer.from(await dl.arrayBuffer()).equals(WAV16), nC(synth)], [200, true, 1]);
  });

  it("route guards, persona/hidden speech, Router delegate, and old failures", async () => {
    const f = await hubFx();
    const api = f.api!;
    eq((await api.get("/api/voice", { token: null })).status, 401);
    eq((await api.put("/api/voice", { expectedRevision: 0, call: { enabled: true, provider: "vertex", modelId: GM, voice: "Kore", apiKey: ADMIN } })).status, 400);
    await f.hub.identityFiles.save({ file: "identity-agreement.md", expected: (await f.hub.personality.readIdentity()).version, content: "Kulo同伴", summary: "ok", dualSignConfirmed: true });
    await f.hub.updateRelationship({ expected: (await f.hub.identityFiles.read("relationship.md")).version, content: "用户小林", summary: "ok" });
    await f.hub.personality.proposeIdentity("未确认人设", "draft");
    await f.hub.rootConversation.submit({
      type: "write",
      entry: {
        kind: VoiceTranscriptEntry.kind,
        data: { callId: "prev", role: "user", text: "客厅灯", createdAt: Date.now() },
        model: [{ role: "user", content: "[KULO_VOICE_CONTEXT: 用户在通话中说]\n客厅灯", timestamp: Date.now() }],
      },
    }, BG);
    await f.enableCall();
    noLeak((await api.get("/api/voice")).text, KEY);
    const pend = await api.post<VoiceCallSession>("/api/voice/calls", { topicId: "root", clientId: "b", commandId: "na" });
    eq([nC(f.openLive), (await api.del(`/api/voice/calls/${pend.data.id}`)).status], [0, 200]);

    const { descriptor } = await f.connect();
    expect(f.up().instructions).toContain("Kulo同伴");
    expect(f.up().instructions).toContain("用户小林");
    expect(f.up().instructions).not.toContain("未确认人设");
    expect(f.up().history).toContainEqual({ role: "user", text: "客厅灯" });
    expect((await f.root()).messages.some((m) => m.text.includes("客厅灯"))).toBe(false);
    f.emitTx("user", "查报表", "u1");
    await f.waitTx(descriptor.id);
    eq([(await f.root()).messages.some((m) => m.voiceCallId === descriptor.id), nC(f.answer)], [false, 0]);
    await f.up().onDelegate({ id: "d1", text: "查报表" });
    await wf(() => expect(f.conn.sendNotification).toHaveBeenCalledWith(expect.stringContaining("已处理"), true), { timeout: 10_000 });
    expect((await f.root()).messages.filter((m) => m.role === "user")).toHaveLength(0);
    expect(js(f.answer.mock.calls)).toMatch(/kulo_dispatch[\s\S]*查报表|查报表[\s\S]*kulo_dispatch/);
    await f.hub.voiceCalls.end(descriptor.id, "local");
    expect(f.conn.close).toHaveBeenCalledOnce();

    const eh = await hubFx();
    eh.answer.mockImplementationOnce(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "unavailable" }));
    await eh.hub.sendUserMessage("v", { topicId: "root", requestId: "err-1" });
    await wf(async () => expect((await eh.root()).live.runFailure).toBeDefined(), { timeout: 10_000 });
    await eh.enableCall();
    const { descriptor: ed } = await eh.connect();
    eh.emitTx("user", "聊", "u2");
    await eh.waitTx(ed.id);
    expect(eh.conn.sendNotification).not.toHaveBeenCalled();
  });

  it.each(["remove", "disable"])("closes paired device voice connection on %s", async (action) => {
    const f = await hubFx();
    const api = f.api!;
    eq((await api.patch("/api/devices", { enabled: true })).status, 200);
    const inv = await api.post<DeviceInvitation>("/api/devices/invitations", { name: "dev", hubUrl: f.server!.url.replace("127.0.0.1", "10.23.0.7") });
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(inv.data.command)?.[1];
    eq([inv.status, Boolean(inviteToken)], [201, true]);
    const paired = (await api.post<DevicePeerConfig>("/api/devices/pair", { inviteToken, info: collectDeviceSystemInfo() }, { token: null })).data;
    await f.enableCall();
    await f.connect(paired.clientToken);
    eq((action === "remove" ? await api.del(`/api/devices/${paired.deviceId}`) : await api.patch("/api/devices", { enabled: false })).status, 200);
    await wf(() => expect(f.conn.close).toHaveBeenCalledOnce());
  });
});

describe("Voice hangup drain, binding, redaction, summary", () => {
  async function liveCase(mode: "openai" | "gemini", wsOpts: WsOpts, fxOpts: CallsOver, scope: Partial<VoiceCallScope>) {
    const srv = await startWs(mode, wsOpts);
    const fx = callsFx({ provider: mode, baseUrl: srv.baseUrl, realLive: true, ...fxOpts });
    const { session } = await fx.start(scope);
    await srv.waitWs();
    return { srv, fx, session };
  }

  it("OpenAI 1.5s tail drain + delegation order and Gemini clean 1000 close", async () => {
    let clock = 10_000;
    const { srv: oaSrv, fx: oa, session: s1 } = await liveCase(
      "openai", { delayMs: 1500, tail: { delta: "库存", start_ms: 600, end_ms: 1200 } },
      { cid: 42, now: () => clock, ticketId: "tk1" }, { topicId: "root", commandId: "c1" },
    );
    oaSrv.delta("查", 100, 500);
    oaSrv.send({ type: "session.delegation.created", offset_ms: 1200, delegation: { id: "d1", target: "client", type: "delegation" } });
    await sleep(30);
    clock = 202_000;
    const ending = oa.end(s1.id);
    expect(oa.active()).toBe(true);
    await wf(() => expect(oaSrv.state.received.some((m) => m.type === "session.close")).toBe(true));
    await ending;
    expect(oa.active()).toBe(false);
    await wf(() => eq(oaSrv.state.closeCode, 1000));
    eq([oa.tx.length, oa.tx[0]!.cid, oa.tx[0]!.event.incomplete], [1, 42, undefined]);
    match(oa.tx[0]!.event, { type: "transcript", role: "user", text: "查库存", final: true });
    eq([oa.dels, oa.order], [[{ id: "d1", text: "查库存", cid: 42 }], ["tx:user:查库存", "del:d1:查库存", `sum:${s1.id}`]]);
    eq(oa.sums, [oc({ topicId: "root", conversationId: 42, callId: s1.id, durationMs: 192_000, turnCount: 1, delegatedTicketIds: ["tk1"] })]);

    const { srv: gmSrv, fx: gm, session: s2 } = await liveCase("gemini", {}, { cid: 77 }, { topicId: "tg", commandId: "c2" });
    for (const text of ["整", "纪要"]) gmSrv.send({ serverContent: { inputTranscription: { text } } });
    await sleep(40);
    await gm.end(s2.id);
    await wf(() => eq(gmSrv.state.closeCode, 1000));
    eq([gm.tx.length, gm.tx[0]!.event.incomplete], [1, undefined]);
    match(gm.tx[0]!.event, { role: "user", text: "整纪要", final: true });
    eq(gm.sums, [oc({ callId: s2.id, conversationId: 77, turnCount: 1 })]);
  });

  it("handshake cancel fast abort and drain timeout incomplete fallback", async () => {
    const hsSrv = await startWs("openai", { ignoreStart: true });
    const hs = callsFx({ provider: "openai", baseUrl: hsSrv.baseUrl, cid: 9, realLive: true, drainTimeoutMs: 3500 });
    const hsSess = await hs.cr({ topicId: "root", commandId: "c3" });
    const att = hs.at(hsSess.id);
    await hsSrv.waitWs();
    const t0 = Date.now();
    await hs.end(hsSess.id);
    await att;
    eq([Date.now() - t0 < 1000, hs.sums.length, hs.active()], [true, 0, false]);
    await wf(() => eq(hsSrv.state.closeCode, 1006));

    const { srv: hangSrv, fx: hg, session: s1 } = await liveCase(
      "openai", { hangClose: true }, { cid: 12, closeTimeoutMs: 5000, drainTimeoutMs: 220 }, { topicId: "root", commandId: "c4" },
    );
    hangSrv.delta("删", 100, 400);
    await sleep(30);
    await hg.end(s1.id);
    expect(hangSrv.state.sawClose).toBe(true);
    await wf(() => eq(hangSrv.state.closeCode, 1006));
    eq(hg.tx.map((t) => t.event), [oc({ role: "user", text: "删", final: true, incomplete: true })]);
    eq([Boolean(hg.tx[0]!.event.id), nC(hg.delegate)], [true, 0]);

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
    const { session: s2 } = await mf.start({ topicId: "root", commandId: "c5" });
    onEvt!(txE("user", "半句", "i99", false));
    const end2 = mf.end(s2.id);
    expect(sig?.aborted).toBe(false);
    await end2;
    eq([sig?.aborted, mf.tx.map((t) => t.event)], [true, [{ ...txE("user", "半句", "i99"), incomplete: true }]]);
    onEvt!(txE("user", "迟到", "i100"));
    eq([mf.tx.length, nC(mf.delegate)], [1, 0]);
  });

  it("SQLite shutdown drain and immutable binding across archive and delete", async () => {
    const srv = await startWs("openai", { delayMs: 300, tail: { delta: "开会", start_ms: 400, end_ms: 900 } });
    const f = await hubFx({ http: false, openLive: (i, o) => openVoiceLive({ ...i, baseUrl: srv.baseUrl }, o) });
    await f.enableCall("openai");
    const sess = await f.attachLocal("c6");
    await srv.waitWs();
    srv.delta("记", 0, 350);
    await sleep(30);
    const closing = f.hub.close();
    await rej(f.hub.sendUserMessage("x"), { status: 503 });
    await rej(f.hub.voiceCalls.create({ topicId: "root", principalId: "local", clientId: "w2", commandId: "r" }), { status: 503 });
    await closing;

    const reopened = await createHubFixture({ config: { stateDir: f.stateDir, identityDir: f.identityDir } });
    const cv = await reopened.hub.rootConversation.context(BG);
    eq(cv.entries.filter(VoiceTranscriptEntry.is).map((e) => e.data), [oc({ callId: sess.id, role: "user", text: "记开会" })]);
    eq(cv.entries.filter(VoiceCallSummaryEntry.is).map((e) => e.data), [oc({ callId: sess.id, turnCount: 1 })]);
    expect(js(cv.messages)).not.toMatch(/语音通话|kulo\.voice\.summary/);

    const arc = await hubFx({ http: false, autoClose: false });
    await arc.enableCall("openai");
    const conv1Id = Number(arc.hub.rootConversation.id);
    const as = await arc.attachLocal("c7");
    arc.emitTx("user", "前", "u1");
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
    match(bound, { conversationId: conv1Id, topicId: rot.archivedTopic.id });
    await persistVoiceTranscript({
      target: bound!, callId: as.id, event: txE("assistant", "后", "late"),
      processUserText: async (t) => t, redact: (t) => t, refreshConversation: noop, recordTopicActivity: noop,
    });
    const newRoot = await arc.root();
    const newConv = (await arc.hub.harness.conversation(rot.rootConversationId as ConversationId, BG))!;
    const newEntries = (await newConv.context(BG)).entries;
    eq([newRoot.conversationId, newRoot.messages.length], [rot.rootConversationId, 0]);
    expect(newEntries.some((e) => VoiceTranscriptEntry.is(e) || VoiceCallSummaryEntry.is(e))).toBe(false);
    eq((await arc.hub.getVoiceCallTranscript(rot.archivedTopic.id, as.id)).map((t) => t.text), ["前", "后"]);
    const tmp = await arc.hub.createTopic("del");
    await arc.hub.deleteTopic(tmp.id);
    expect(await resolveBoundVoiceConversation(arc.hub.harness, tmp.conversationId, true, BG)).toBeUndefined();
  });

  it("redacts sentinel and vault secrets across storage, summary, and HTTP", async () => {
    const sKey = "sk-test-sentinel-1234567890abcdef123456";
    const vSec = "kulo-vault-secret-9876543210zyxwvut";
    const f = await hubFx();
    await f.hub.connectionManager.save(makeConnection({ name: "Vault", url: "https://api.example.test", secrets: { apiKey: vSec } }));
    await f.enableCall("openai");
    const sess = await f.attachLocal("c8");
    f.emitTx("assistant", `${sKey} ${vSec}`, "a1");
    await f.hub.voiceCalls.end(sess.id, "local");

    const redact = (t: string) => f.hub.connectionManager.redact(t);
    const rootId = Number(f.hub.rootConversation.id);
    noLeak(buildVoiceCallSummaryData({
      callId: `call-${sKey}-${vSec}`, durationMs: 65_000, turnCount: 2,
      delegatedTicketIds: [`tk-${sKey}`, `tk-${vSec}`], startedAt: 1000, endedAt: 66_000,
    }, redact), sKey, vSec);

    const bound = await resolveBoundVoiceConversation(f.hub.harness, rootId, true, BG);
    await expect(persistVoiceCallSummary({
      harness: f.hub.harness, target: bound!, redact, refreshConversation: noop,
      input: { topicId: "root", conversationId: rootId, callId: `c-${sKey}`, startedAt: 1000, endedAt: 5000, durationMs: 4000, turnCount: 1, delegatedTicketIds: [`t-${vSec}`], hadDelegations: false },
    })).resolves.toBeUndefined();

    const cv = await f.ctx();
    const item = (await f.root()).messages.find((m) => m.voiceSummary?.callId === sess.id);
    expect(cv.entries.some((e) => VoiceCallSummaryEntry.is(e) && e.data.callId === sess.id)).toBe(true);
    eq([item?.role, item?.voiceSummary?.turnCount, item?.voiceSummary?.turns?.length], ["system_note", 1, 1]);
    expect(js(cv.messages)).not.toContain("kulo.voice.summary");
    for (const blob of [cv.entries, await f.state(), item]) noLeak(blob, sKey, vSec);

    const route = `/api/voice/calls/${encodeURIComponent(sess.id)}/transcript?topicId=root`;
    eq((await f.api!.get(route, { token: null })).status, 401);
    const res = await f.api!.get<{ callId: string, turns: Array<{ role: string, text: string }> }>(route);
    eq([res.status, res.headers.get("cache-control"), res.data.callId, res.data.turns.length], [200, "no-store", sess.id, 1]);
    noLeak(res.data.turns[0]!.text, sKey, vSec);
  });
});
