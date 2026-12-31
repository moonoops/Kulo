import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { EventEmitter } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Harness, createRegistry, type ConversationId, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { collectDeviceSystemInfo } from "@kulo/env";
import type {
  ChatAttachment, ChatDisplayItem, DeviceInvitation, DevicePeerConfig, LiveStreamState,
  MediaJobSource, VoiceCallEvent, VoiceCallSession, VoiceSettingsInput, VoiceSnapshot,
} from "@kulo/protocol";
import { makeApiKeyCred, makeConnection } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import {
  collectContextTools, createHubFixture, createScriptedModels, isOrchestratorContext, reportTurn,
  sendAndWait, textTurn, toolResults, toolResultText, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { connectWsClient, listenServer } from "./helpers/net-ws-harness.js";
import { autoCleanup, createDeferred, registerCleanup, stubEnv, useTempDir, writeFile } from "./helpers/temp-env.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createVoiceToolsExtension, KuloSpeechGenerationsDoc } from "../packages/hub/src/tools-voice.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { LocalVoiceAsr, type LocalVoiceAsrOptions, type LocalVoiceAsrStatus, type VoiceAsrProcessRunner } from "../packages/hub/src/voice-asr.js";
import { VoiceCallSummaryEntry, buildVoiceCallSummaryData, persistVoiceCallSummary, persistVoiceTranscript, resolveBoundVoiceConversation } from "../packages/hub/src/voice-call-summary.js";
import { KuloVoiceCalls, type KuloVoiceCallsOptions, type VoiceCallScope, type VoiceCallSummaryInput } from "../packages/hub/src/voice-calls.js";
import { openVoiceLive, type VoiceLiveOpenInput } from "../packages/hub/src/voice-live-adapters.js";
import { KuloVoiceDoc, KuloVoiceService, VoiceError, type KuloVoiceOptions, type VoiceAsrEngine } from "../packages/hub/src/voice-service.js";
import { VoiceTranscriptEntry } from "../packages/hub/src/voice-transcripts.js";
import { MAX_VOICE_TTS_TEXT, synthesizeVoice, type VoiceSynthesisConfig } from "../packages/hub/src/voice-tts.js";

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
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const has = (v: string | readonly unknown[], p: unknown) => expect(v).toContain(p);
const hasEq = (v: readonly unknown[], p: unknown) => expect(v).toContainEqual(p);
const arrC = (a: unknown[]) => expect.arrayContaining(a);
const strC = (s: string) => expect.stringContaining(s);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const rThr = (p: Promise<unknown>, m?: string | RegExp) => expect(p).rejects.toThrow(m);
const wfC = (fn: { mock: { calls: unknown[] } }, n = 1, timeout?: number) =>
  wf(() => is(fn.mock.calls.length, n), timeout ? { timeout } : undefined);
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
  const answer = vi.fn((_ctx?: unknown): ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>> => textTurn("已处理"));
  const f = await createHubFixture({
    prefix: "kulo-vh-", enableLocalEnv: opts.localEnv ?? false, http: opts.http ?? true,
    config: { roles: {} },
    respond: (ctx) => answer(ctx), hubInit: { voiceAsr: asr, voiceOpenLive: opts.openLive ?? openLive } });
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
  const waitTx = (callId: string) => wf(async () => is((await ctx()).entries.some((e) => VoiceTranscriptEntry.is(e) && e.data.callId === callId), true), { timeout: 10_000 });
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
    is(nC(f.openLive), 0);
    await rej(f.cr({ commandId: "c2" }), { code: "voice_call_active" });
    await rej(f.cr({ topicId: "t2" }), { code: "voice_call_command_conflict" });
    const sock = new Sock();
    await rej(f.at(a.id, "u2", sock), { status: 403 });
    is(nC(f.openLive), 0);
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
    is(nC(exp.openLive), 0);
    vi.useRealTimers();

    for (const mode of ["hangup", "mute"] as const) {
      const gate = createDeferred<Awaited<ReturnType<OpenLive>>>();
      const fx = callsFx({ openLive: vi.fn(() => gate.promise) as OpenLive });
      const s = await fx.cr();
      const sk = new Sock();
      const att = fx.at(s.id, "u1", sk);
      await wfC(fx.openLive);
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
    { type: "audio.played", playbackId: "a", text: "批准这次修改" },
  ])("rejects malformed frame %#", async (input) => {
    const f = callsFx();
    const { sock } = await f.start();
    sock.input(input);
    eq([nC(f.conn.sendAudio), nC(f.conn.close)], [0, 1]);
    hasEq(sock.sent, { type: "error", code: "invalid_voice_audio", message: "语音数据格式无效。" });
  });

  it("rate limit, slow browser stop, transcript-first delegation, write redaction", async () => {
    const r = callsFx({ now: () => 1000 });
    const { sock: rs } = await r.start();
    for (let i = 0; i < 5; i++) rs.input({ type: "audio", data: pcm(32000) });
    is(nC(r.conn.sendAudio), 4);
    hasEq(rs.sent, oc({ type: "error", code: "voice_audio_rate_exceeded" }));

    const sl = callsFx();
    const { sock: ss } = await sl.start();
    ss.bufferedAmount = 3 * 1024 * 1024;
    sl.up().onEvent({ type: "audio", data: "AAAA", sampleRate: 24000 });
    is(nC(sl.conn.close), 1);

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

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const fail = callsFx({ transcript: async () => Promise.reject(new Error(KEY)) });
      const { session: fsess, sock: fsock } = await fail.start();
      fail.emitTx("assistant", "hi", "t2");
      await wf(() => hasEq(fsock.sent, { type: "notice", message: "保存通话记录失败，当前通话可继续。" }));
      is(nC(fail.conn.close), 0);
      noLeak(fsock.sent, KEY);
      noLeak(warn.mock.calls, KEY);
      await fail.del("d-after", "继续处理");
      await wf(() => eq(fail.dels.at(-1), { id: "d-after", text: "继续处理", cid: undefined }));
      expect(fail.delegate).toHaveBeenLastCalledWith(oc({ delegationId: "d-after", text: "继续处理", callContext: "Kulo: hi" }));
      await fail.end(fsess.id);
    } finally {
      warn.mockRestore();
    }
  });

  it("relays Router/task updates, speaks once on settle, and seeds task baselines", async () => {
    const f = callsFx();
    f.topic([msg(1, "旧")]);
    const { session } = await f.start();
    f.topic([msg(1, "旧"), msg(2, "聊")]);
    is(nC(f.conn.sendTaskResult), 0);
    f.conn.sendNotification.mockClear();
    await f.del("d1", "报表");
    await wfC(f.conn.sendTaskResult);
    const ms = [msg(1, "旧"), msg(2, "聊"), msg(3, "报表"), msg(4, "报表", { meta: { voiceCallId: session.id } })];
    f.topic(ms);
    f.topic(ms);
    eq(f.notifs(), [[rUpd("报表"), true]]);
    eq(f.conn.sendTaskResult.mock.calls, [["d1", strC("请求已提交"), true]]);
    f.task("tk1", "他", "ready", "t2");
    f.task("tk1", "整理", "running");
    f.task("tk1", "整理", "running");
    eq([f.notifs().length, f.notifs().at(-1)], [2, [tUpd("tk1", "running", "整理"), false]]);
    await f.end(session.id);
    f.task("tk1", "完", "ready");
    is(f.notifs().length, 2);

    const ab = callsFx();
    await ab.start();
    for (const [id, t] of [["dA", "A"], ["dB", "B"]] as const) await ab.del(id, t);
    await wfC(ab.conn.sendTaskResult, 2);
    for (const [id, txt] of [["tkB", "B"], ["tkA", "A"], ["tkOld", "O"]] as const) ab.task(id, txt, "ready");
    ab.topic([msg(1, "旧"), msg(10, "旧果")]);
    eq(ab.conn.sendTaskResult.mock.calls.map((c) => [c[0], String(c[1]).includes("请求已提交")]), [["dA", true], ["dB", true]]);
    eq(ab.notifs(), [
      [tUpd("tkB", "ready", "B"), true], [tUpd("tkA", "ready", "A"), true],
      [tUpd("tkOld", "ready", "O"), true], [rUpd("旧果"), true] ]);

    const st = callsFx();
    await st.start();
    const ma = [msg(1, "旧"), msg(2, "A")];
    const mb = [...ma, msg(3, "B")];
    const busy = { ...IDLE, busy: true };
    for (const [m, lv] of [[ma, busy], [ma, IDLE], [ma, busy], [mb, busy], [mb, IDLE]] as const) st.topic(m, lv);
    // ACP busy -> idle transition must speak each final answer exactly once without duplicate thinking+commentary injection.
    eq(st.notifs(), [[rUpd("A"), true], [rUpd("B"), true]]);

    // Multi-step tool-call loop: intermediate preambles are sent silently during activeTools and never replayed aloud on settle.
    const tl = callsFx();
    await tl.start();
    const busyTools: LiveStreamState = { busy: true, activeTools: [{ id: "tool-1", name: "web_search", startedAt: 1 }], queuedCount: 0 };
    const step1 = [msg(1, "旧"), msg(2, "让我先查一下")];
    const step2 = [...step1, msg(3, "正在整理结果")];
    const done = [...step2, msg(4, "最终结论：明天22度。")];
    tl.topic(step1, busyTools);
    tl.topic(step2, busyTools);
    tl.topic(done, IDLE);
    eq(tl.notifs(), [[rUpd("让我先查一下"), false], [rUpd("正在整理结果"), false], [rUpd("最终结论：明天22度。"), true]]);

    // If an assistant message emitted during activeTools turns out to be the final reply on settle, speak it once.
    const lastOnly = callsFx();
    await lastOnly.start();
    lastOnly.topic([msg(1, "旧"), msg(2, "已查完并同步完成。")], busyTools);
    lastOnly.topic([msg(1, "旧"), msg(2, "已查完并同步完成。")], IDLE);
    eq(lastOnly.notifs(), [[rUpd("已查完并同步完成。"), false], [rUpd("已查完并同步完成。"), true]]);

    // Voice-friendly reply formatting strips code blocks, markdown tables, [查看原话] links, raw URLs, and keeps opening + closing conclusion.
    const fmt = callsFx();
    await fmt.start();
    const rich = [
      "## 汇总结果",
      "开篇结论：本次检查全部通过。",
      "```ts\nconst secret = 123;\nconsole.log(secret);\n```",
      "| 项目 | 状态 |\n| --- | --- |\n| API | OK |",
      "参考 [查看原话](kulo://msg/12) 和 [官方文档](https://example.com/docs) https://example.com/raw",
      "中间详细过程：".concat("测试段落😀".repeat(260)),
      "最终建议：明天上午直接上线即可。",
    ].join("\n\n");
    fmt.topic([msg(1, "旧"), msg(2, rich)], IDLE);
    const relayed = String(fmt.notifs().at(-1)?.[0] ?? "");
    has(relayed, "开篇结论：本次检查全部通过。");
    has(relayed, "[代码已发送到聊天]");
    has(relayed, "[表格已发送到聊天]");
    has(relayed, "官方文档");
    has(relayed, "最终建议：明天上午直接上线即可。");
    expect(relayed).not.toContain("console.log");
    expect(relayed).not.toContain("查看原话");
    expect(relayed).not.toContain("https://example.com");
    expect(relayed).not.toContain("| --- |");
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(relayed)).toBe(false);
    expect(relayed.length).toBeLessThanOrEqual("当前会话的后端更新：\n".length + 1400);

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
    is(seed.notifs().length, 0);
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
    await wfC(tx);
    f.topic(m0, { ...IDLE, runFailure: prior });
    is(f.notifs().length, 0);
    f.topic(m0, IDLE);
    const fresh = { ...IDLE, runFailure: { taskId: 99, reason: "model_error", detail: "New" } };
    f.topic(m0, fresh);
    f.topic(m0, fresh);
    eq(f.notifs(), [["当前会话处理遇到错误，详细信息已保留在聊天中。", true]]);
  });
});

describe("Hub voice integration", () => {
  it("audio bubbles, transcript cache, ASR toggle, and ownership", async () => {
    const f = await hubFx();
    const asset = f.saveWav("local", "v.wav", "voice");
    await sendAndWait(f.hub, "", { topicId: "root", attachments: [asset], requestId: "a1", principalId: "local" });
    is(nC(f.answer) > 0, true);
    const um = (await f.root()).messages.find((m) => m.role === "user")!;
    eq([um.text, um.attachments?.[0]], ["", oc({ id: asset.id, presentation: "voice", transcript: { text: "查报表", status: "ready" } })]);
    has(js(f.answer.mock.calls), "查报表");
    eq([(await f.api!.post("/api/voice/transcribe", { assetId: asset.id, topicId: "root" })).status, nC(f.asr.transcribe)], [200, 1]);
    await rej(f.hub.transcribeVoiceAsset(asset.id, { topicId: "missing", principalId: "local" }), { status: 404 });

    const priv = f.saveWav("u2", "p.wav");
    await f.hub.transcribeVoiceAsset(priv.id, { principalId: "u2" });
    await rej(f.hub.transcribeVoiceAsset(priv.id, { principalId: "other" }), { status: 403 });
    await f.hub.voice.configure({ expectedRevision: 0, asr: { enabled: false } });
    const blk = f.saveWav("local", "v.wav", "voice");
    await rej(f.hub.sendUserMessage("", { attachments: [blk], principalId: "local" }), { code: "voice_asr_disabled" });
    is(Boolean(f.hub.uploads.getUpload(blk.id)), true);
  });

  it("stages Worker speech until main-Agent inspection and publication", async () => {
    const f = await hubFx({ localEnv: true });
    await f.hub.voice.configure({
      expectedRevision: 0,
      tts: { enabled: true, provider: "minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal", apiKey: KEY },
    });
    const synth = vi.spyOn(f.hub.voice, "synthesize").mockResolvedValue({ bytes: WAV16, mimeType: "audio/wav" });
    let rPhase = 0;
    const rcpts: Record<string, unknown> = {};
    const mainCtxs: unknown[] = [];
    const rootAudio = async () => (await f.root()).messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "audio");
    f.scripted!.setHandlers({
      respond: (ctx) => {
        mainCtxs.push(ctx);
        return textTurn("待审");
      },
    });
    const member = await saveFixtureMember(f.hub, "Developer");
    installMockExternalWorker(f.hub, {
      kind: "opencode", confirmSelectedModel: true,
      onRun: async (x) => {
        const audio = await f.hub.voice.synthesize("核对");
        const wavPath = path.join(x.req.cwd, "speech.wav");
        writeFile(wavPath, audio.bytes);
        rcpts.speech = await x.callHubTool(f.hub, "kulo_task_report", {
          state: "ready", summary: "暂存",
          files: [{ path: wavPath, name: "语音.wav", mime_type: audio.mimeType }],
        });
        x.finish("completed");
      },
    });
    const ticket = await f.hub.dispatchTicket({ commandId: "wsr", title: "语音", goal: "合成", scope: "s", memberId: member.id });
    await waitForTicketStatus(f.hub, ticket.id, "ready", { timeoutMs: 12_000 });
    const staged = (await f.state())!.workerArtifacts?.[ticket.id];
    is(staged?.length, 1);
    const asset = staged![0]!;
    match(rcpts.speech, { recorded: true, stagedAssets: [{ id: asset.id, name: "语音.wav" }] });
    match(asset, { kind: "audio", mimeType: "audio/wav" });
    const stored = f.hub.uploads.getUpload(asset.id)!;
    eq(f.hub.uploads.readUploadBytes(stored), WAV16);
    has(stored.record.referenceScopes, `ticket:${ticket.id}`);
    noLeak(stored.record.referenceScopes, `conversation:${Number(f.hub.rootConversation.id)}`);
    await wf(async () => {
      is(mainCtxs.some((c) => js(c).includes(asset.id)), true);
      is((await f.root()).live.busy, false);
    }, { timeout: 10_000 });
    is((await rootAudio()).length, 0);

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
    is(rPhase >= 3, true);
    match(rcpts.inspect, { asset: { id: asset.id, kind: "audio" }, inspection: "metadata", contentProvided: false, note: strC("未解码") });
    eq([rcpts.pre, rcpts.pub], [0, oc({ id: asset.id, status: "published" })]);
    eq([await rootAudio(), (await f.state())?.workerArtifacts?.[ticket.id]], [[oc({ assetId: asset.id })], []]);
    const dl = await fetch(new URL(asset.url, f.server!.url), { headers: { authorization: `Bearer ${ADMIN}` } });
    eq([dl.status, Buffer.from(await dl.arrayBuffer()).equals(WAV16), nC(synth)], [200, true, 1]);
  });

  it("negotiates Live video only with a capable client and a configured Live 1.2 connection", async () => {
    const f = await hubFx();
    const api = f.api!;
    const body = { topicId: "root", clientId: "web", commandId: "rtc" };
    await f.enableCall("openai");
    expect((await f.hub.voice.snapshot()).call.webrtc).toBeUndefined();
    const config = await f.hub.voice.configure({
      expectedRevision: (await f.hub.voice.snapshot()).revision,
      call: { enabled: true, provider: "openai", modelId: "gpt-live-1.2", voice: "bailin", apiKey: KEY },
    });
    expect(config.call.webrtc).toBe(true);
    expect((await api.post("/api/voice/calls", { ...body, webrtc: "true" })).status).toBe(400);
    const legacy = await api.post<VoiceCallSession>("/api/voice/calls", { ...body, commandId: "old-client" });
    expect(legacy.data.transport).toBeUndefined();
    await api.del(`/api/voice/calls/${legacy.data.id}`);
    const call = await api.post<VoiceCallSession>("/api/voice/calls", { ...body, webrtc: true });
    expect(call.status).toBe(201);
    expect(call.data.transport).toBe("webrtc");
    noLeak([config, call.data], KEY);
    const cli = await connectWsClient(`${f.server!.url}${call.data.wsPath}?token=${ADMIN}`, { headers: { origin: f.server!.url } });
    expect(f.openLive).not.toHaveBeenCalled();
    const sdp = "v=0\r\nm=audio 9 RTP/AVP 111\r\nm=video 9 RTP/AVP 102\r\na=rtpmap:102 H264/90000\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
    cli.ws.send(js({ type: "webrtc.offer", sdp }));
    await wf(() => expect(f.up()?.webrtcOffer).toBe(sdp));
    cli.ws.send(js({ type: "video", source: "camera" }));
    await wf(() => expect(f.conn.sendContext).toHaveBeenCalledWith(expect.stringContaining("camera")));
    await api.del(`/api/voice/calls/${call.data.id}`);
    expect(f.conn.close).toHaveBeenCalledTimes(1);
  });

  it("keeps spoken lookups and silent checks off chat and sends only requested text", async () => {
    const f = await hubFx({ http: false });
    await f.enableCall();
    const call = await f.attachLocal("private-voice");
    f.emitTx("user", "帮我查明天的天气", "u1");
    await f.waitTx(call.id);
    f.answer.mockImplementationOnce(() => textTurn("明天晴朗，二十度"));
    await f.up().onDelegate({ id: "lookup", text: "明天天气" });
    await wf(() => expect(f.conn.sendNotification).toHaveBeenCalledWith(strC("二十度"), true));
    expect((await f.root()).messages).toEqual([]);
    f.answer.mockImplementationOnce(() => textTurn("内部核对结果"));
    await f.up().onDelegate({ id: "check", text: "核对之前的说法", delivery: "internal" });
    await wf(() => expect(f.conn.sendNotification).toHaveBeenCalledWith(strC("内部核对结果"), false));
    f.answer.mockImplementationOnce(() => textTurn("完整路线\n1. 北门\n2. 南站"));
    await f.up().onDelegate({ id: "write", text: "把路线发到聊天", delivery: "chat" });
    await wf(() => expect(f.conn.sendNotification).toHaveBeenCalledWith(strC("完整路线"), true));
    expect((await f.root()).messages.map(m => m.text)).toEqual(["完整路线\n1. 北门\n2. 南站"]);
    f.emitTx("assistant", "路线已经发给你了", "a1");
    await f.hub.voiceCalls.end(call.id, "local");
    expect((await f.hub.getVoiceCallTranscript("root", call.id)).map(t => t.text)).toEqual(["帮我查明天的天气", "路线已经发给你了"]);
    const view = await f.root();
    expect(view.messages.map(m => m.role)).toEqual(["assistant", "system_note"]);
    noLeak(view.messages, "二十度", "内部核对结果", "路线已经发给你了", "明天的天气");
    const search = (query: string) => f.hub.searchConversations({ topicId: "root", query, view: "messages" });
    expect((await search("内部核对结果")).items).toHaveLength(0);
    expect((await search("明天的天气")).items).toHaveLength(0);
    expect((await search("完整路线")).items).toHaveLength(1);
    noLeak((await f.hub.getTopicHistory("root", view.messages.at(-1)!.id)).messages, "内部核对结果", "二十度", "明天的天气");
    noLeak((await f.hub.getTopicMessageWindow("root", view.messages[0]!.id)).messages, "内部核对结果", "二十度", "路线已经发给你了");
    await sendAndWait(f.hub, "现在聊别的");
    expect((await f.root()).messages.slice(-2).map(m => m.text)).toEqual(["现在聊别的", "已处理"]);
  });

  it("keeps a late spoken answer private across hangup while preserving queued written and typed turns", async () => {
    const f = await hubFx({ http: false });
    await f.enableCall();
    const call = await f.attachLocal("pending");
    const gate = createDeferred();
    f.answer.mockImplementationOnce(async () => { await gate.promise; return textTurn("延迟的口头回答"); });
    f.answer.mockImplementationOnce(() => textTurn("延迟的文字清单"));
    try {
      await f.up().onDelegate({ id: "first", text: "告诉我结果", delivery: "voice" });
      await wf(() => expect(f.answer).toHaveBeenCalledTimes(1));
      await f.up().onDelegate({ id: "second", text: "再发份清单", delivery: "chat" });
      await wf(() => expect(f.conn.sendTaskResult).toHaveBeenCalledTimes(2));
      await f.hub.voiceCalls.end(call.id, "local");
      await f.hub.sendUserMessage("另外一个问题", { topicId: "root", requestId: "new-topic-message" });
    } finally { gate.resolve(); }
    await wf(async () => {
      const view = await f.root();
      expect(view.live.busy).toBe(false);
      expect(view.messages.filter(m => m.role !== "system_note").map(m => m.text)).toEqual(["延迟的文字清单", "另外一个问题", "已处理"]);
    }, { timeout: 5000 });
    expect(f.conn.sendNotification).not.toHaveBeenCalled();

    // Once the voice queue has drained, ordinary follow-ups must still be
    // answered together, including messages from different devices.
    const next = createDeferred();
    f.answer.mockImplementationOnce(async () => { await next.promise; return textTurn("开始"); });
    const send = (text: string) => f.hub.sendUserMessage(text, { topicId: "root", requestId: text, whenBusy: "followUp" });
    try {
      await send("重新开始");
      await wf(() => expect(f.answer).toHaveBeenCalledTimes(4));
      await send("问题甲");
      await send("问题乙");
    } finally { next.resolve(); }
    await wf(async () => {
      expect((await f.root()).live.busy).toBe(false);
      expect(f.answer).toHaveBeenCalledTimes(5);
      const prompt = js(f.answer.mock.calls.at(-1));
      expect(prompt).toContain("问题甲");
      expect(prompt).toContain("问题乙");
    });
  });

  it("handles timestamp-only delegations in one pass without exposing control markers", async () => {
    const f = await hubFx({ http: false });
    await f.enableCall("openai");
    const call = await f.attachLocal("native-delivery");
    f.answer.mockImplementationOnce(() => textTurn("[KULO_CALL_CONTEXT]\n只作参考"));
    await f.up().onDelegate({ id: "d1", text: "核实一下" });
    await wf(() => expect(f.conn.sendNotification).toHaveBeenCalledWith(strC("只作参考"), false));
    f.answer.mockImplementationOnce(() => textTurn("[KULO_CALL_TEXT]\n详细清单\n- 水\n- 牛奶"));
    await f.up().onDelegate({ id: "d2", text: "把清单发给我" });
    await wf(() => expect(f.conn.sendNotification).toHaveBeenCalledWith(strC("详细清单"), true));
    await f.hub.voiceCalls.end(call.id, "local");
    const view = await f.root();
    expect(view.messages.filter(m => m.role === "assistant").map(m => m.text)).toEqual(["详细清单\n- 水\n- 牛奶"]);
    noLeak(view.messages, "KULO_CALL_", "只作参考");
    expect(f.conn.sendNotification).toHaveBeenCalledTimes(2);
    expect(f.answer).toHaveBeenCalledTimes(2);
  });

  it("route guards, persona/hidden speech, Router delegate, and old failures", async () => {
    const f = await hubFx();
    const api = f.api!;
    eq((await api.get("/api/voice", { token: null })).status, 401);
    eq((await api.put("/api/voice", { expectedRevision: 0, call: { enabled: true, provider: "vertex", modelId: GM, voice: "Kore", apiKey: ADMIN } })).status, 400);
    await f.hub.identityFiles.save({ file: "SOUL.md", expected: (await f.hub.personality.readSoul()).version, content: "Kulo同伴", summary: "ok", dualSignConfirmed: true });
    await f.hub.identityFiles.saveProactivePreferences({ expected: (await f.hub.identityFiles.read("proactive-preferences.md")).version, content: "用户小林", summary: "ok" });
    await f.hub.personality.proposeSoul("未确认人设", "draft");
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
    has(f.up().instructions, "Kulo同伴");
    has(f.up().instructions, "用户小林");
    noLeak(f.up().instructions, "未确认人设");
    hasEq(f.up().history, { role: "user", text: "客厅灯" });
    is((await f.root()).messages.some((m) => m.text.includes("客厅灯")), false);
    f.emitTx("user", "查报表", "u1");
    await f.waitTx(descriptor.id);
    eq([(await f.root()).messages.some((m) => m.voiceCallId === descriptor.id), nC(f.answer)], [false, 0]);
    await f.up().onDelegate({ id: "d1", text: "查报表" });
    await wf(() => match(f.conn.sendNotification.mock.calls.at(-1), [strC("已处理"), true]), { timeout: 10_000 });
    is((await f.root()).messages.filter((m) => m.role === "user").length, 0);
    is(/kulo_dispatch[\s\S]*查报表|查报表[\s\S]*kulo_dispatch/.test(js(f.answer.mock.calls)), true);
    await f.hub.voiceCalls.end(descriptor.id, "local");
    is(nC(f.conn.close), 1);

    const eh = await hubFx();
    eh.answer.mockImplementationOnce(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "unavailable" }));
    await eh.hub.sendUserMessage("v", { topicId: "root", requestId: "err-1" });
    await wf(async () => is(Boolean((await eh.root()).live.runFailure), true), { timeout: 10_000 });
    await eh.enableCall();
    const { descriptor: ed } = await eh.connect();
    eh.emitTx("user", "聊", "u2");
    await eh.waitTx(ed.id);
    is(nC(eh.conn.sendNotification), 0);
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
    await wfC(f.conn.close);
  });
});

describe("Voice hangup drain, binding, redaction, summary", () => {
  it("never sends pre-move history at attach or post-move replies to an existing call", async () => {
    const f = await hubFx({ http: false });
    await f.enableCall("openai");
    const topic = await f.hub.createTopic("scoped");
    const calls = f.hub.voiceCalls;
    const rebind = (id: string | null) => f.hub.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      st.topics![topic.id]!.projectId = id;
      if (id) (await tx.doc(KuloProjectsDoc)).projects[id] = {
        id, name: "test", deviceId: "local", directoryId: "test-folder", workspaceDir: f.localEnvRoot,
        grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1, notes: "",
      };
    }, BG);
    const create = (commandId: string) => calls.create({ topicId: topic.id, principalId: "local", clientId: "web", commandId });
    const unbound = await create("before");
    await rebind("project");
    const blocked = new Sock();
    await calls.attach(unbound.id, "local", blocked as unknown as WebSocket);
    expect(blocked.sent).toContainEqual(oc({ type: "error", code: "voice_topic_changed" }));
    expect(f.openLive).not.toHaveBeenCalled();
    await calls.end(unbound.id, "local");
    await rebind(null);
    const active = await create("after"), socket = new Sock();
    await calls.attach(active.id, "local", socket as unknown as WebSocket);
    expect(f.openLive).toHaveBeenCalledTimes(1);
    await rebind("project");
    calls.topicUpdated(topic.id, [msg(999, "new project reply")], IDLE, topic.conversationId);
    await wf(() => expect(socket.sent).toContainEqual(oc({ type: "error", code: "voice_topic_changed" })));
    expect(f.conn.sendNotification).not.toHaveBeenCalled();
    expect(f.conn.close).toHaveBeenCalledTimes(1);
    await calls.end(active.id, "local");
    await rebind(null);
    f.openLive.mockResolvedValueOnce(mkConn().conn);
    const moved = await create("move"), old = new Sock();
    await calls.attach(moved.id, "local", old as unknown as WebSocket);
    await f.hub.projects.moveTopic(topic.id, "project", BG);
    expect(old.sent).toContainEqual(oc({ type: "error", code: "voice_topic_changed" }));
    await calls.end(moved.id, "local");
  });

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
      { cid: 42, now: () => clock, ticketId: "tk1" }, { topicId: "root", commandId: "c1" });
    oaSrv.delta("查", 100, 500);
    oaSrv.send({ type: "session.delegation.created", offset_ms: 1200, delegation: { id: "d1", target: "client", type: "delegation" } });
    await sleep(30);
    clock = 202_000;
    const ending = oa.end(s1.id);
    is(oa.active(), true);
    await wf(() => is(oaSrv.state.received.some((m) => m.type === "session.close"), true));
    await ending;
    is(oa.active(), false);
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
    is(hangSrv.state.sawClose, true);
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
    is(sig?.aborted, false);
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
    has(js(cv.messages), "用户在语音通话中说");
    noLeak(cv.messages, "kulo.voice.summary");

    const arc = await hubFx({ http: false, autoClose: false });
    await arc.enableCall("openai");
    const conv1Id = Number(arc.hub.rootConversation.id);
    const as = await arc.attachLocal("c7");
    arc.emitTx("user", "前", "u1");
    const ending = arc.hub.voiceCalls.end(as.id, "local");
    is(arc.hub.voiceCalls.hasActiveOrPendingCallForTopic("root"), true);
    await rej(arc.hub.archiveMainConversation({ expectedConversationId: conv1Id }), { status: 409, code: "voice_call_active" });
    arc.resolveClosed();
    await ending;
    is(arc.hub.voiceCalls.hasActiveOrPendingCallForTopic("root"), false);

    const rot = await arc.hub.archiveMainConversation({ expectedConversationId: conv1Id });
    if (!rot.archived) throw new Error("Expected archive");
    is(rot.rootConversationId !== conv1Id, true);
    const bound = await resolveBoundVoiceConversation(arc.hub.harness, conv1Id, true, BG);
    match(bound, { conversationId: conv1Id, topicId: rot.archivedTopic.id });
    await persistVoiceTranscript({
      target: bound!, callId: as.id, event: txE("assistant", "后", "late"),
      processUserText: async (t) => t, redact: (t) => t, refreshConversation: noop, recordTopicActivity: noop });
    const newRoot = await arc.root();
    const newConv = (await arc.hub.harness.conversation(rot.rootConversationId as ConversationId, BG))!;
    const newEntries = (await newConv.context(BG)).entries;
    eq([newRoot.conversationId, newRoot.messages.length, newEntries.some((e) => VoiceTranscriptEntry.is(e) || VoiceCallSummaryEntry.is(e))],
      [rot.rootConversationId, 0, false]);
    eq((await arc.hub.getVoiceCallTranscript(rot.archivedTopic.id, as.id)).map((t) => t.text), ["前", "后"]);
    const tmp = await arc.hub.createTopic("del");
    await arc.hub.deleteTopic(tmp.id);
    is(await resolveBoundVoiceConversation(arc.hub.harness, tmp.conversationId, true, BG), undefined);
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
    is(await persistVoiceCallSummary({
      harness: f.hub.harness, target: bound!, redact, refreshConversation: noop,
      input: { topicId: "root", conversationId: rootId, callId: `c-${sKey}`, startedAt: 1000, endedAt: 5000, durationMs: 4000, turnCount: 1, delegatedTicketIds: [`t-${vSec}`], hadDelegations: false },
    }), undefined);

    const cv = await f.ctx();
    const item = (await f.root()).messages.find((m) => m.voiceSummary?.callId === sess.id);
    eq([cv.entries.some((e) => VoiceCallSummaryEntry.is(e) && e.data.callId === sess.id), item?.role, item?.voiceSummary?.turnCount, item?.voiceSummary?.turns?.length],
      [true, "system_note", 1, undefined]);
    noLeak(cv.messages, "kulo.voice.summary");
    for (const blob of [cv.entries, await f.state(), item]) noLeak(blob, sKey, vSec);

    const route = `/api/voice/calls/${encodeURIComponent(sess.id)}/transcript?topicId=root`;
    eq((await f.api!.get(route, { token: null })).status, 401);
    const res = await f.api!.get<{ callId: string, turns: Array<{ role: string, text: string }> }>(route);
    eq([res.status, res.headers.get("cache-control"), res.data.callId, res.data.turns.length], [200, "no-store", sess.id, 1]);
    noLeak(res.data.turns[0]!.text, sKey, vSec);
  });
});

const OA_PID = "api-openai";
const FA = "api-fish-audio";
const BASE = "https://n.test/v1";
const FISH_URL = "https://api.fish.audio/v1/tts";
const GEM_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const ASR_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0]);
const WAV = Buffer.from("UklGRigAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQQAAAAAAAAA", "base64");
const WAV_OUT = { bytes: WAV, mimeType: "audio/wav" as const };
const MP3_OUT = { bytes: MP3, mimeType: "audio/mpeg" as const };
const EMPTY = { enabled: false, modelId: "", voice: "" };
const TTS_CFG: VoiceSynthesisConfig = { provider: "minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal" };
const TTS = { ...TTS_CFG, enabled: true, apiKey: KEY } as const;
const CALL = { enabled: true, provider: "openai", modelId: "gpt-live-1", voice: "marin", apiKey: KEY } as const;
const WORKER = { ticketId: "T-0001", runEpoch: 1 };

const jRes = (b: unknown, init?: ResponseInit) => new Response(js(b), { headers: { "content-type": "application/json" }, ...init });
const miniRes = () => jRes({ base_resp: { status_code: 0 }, data: { audio: MP3.toString("hex") } });
const mp3Res = () => new Response(MP3, { status: 200, headers: { "content-type": "audio/mpeg" } });
const mkF = (fn: typeof fetch) => vi.fn<typeof fetch>(fn);
const rejC = (p: Promise<unknown>, code: string, extra?: Record<string, unknown>) => rej(p, { code, ...extra });
const errOf = (p: Promise<unknown>) => p.catch((e: unknown) => e);
const noKey = (v: unknown, s = KEY) => expect(typeof v === "string" ? v : js(v)).not.toContain(s);
const asrEmpty = (d: string) => eq(fs.readdirSync(path.join(d, "voice", "asr")), []);
const abortable = (sig: AbortSignal, onStart: () => void) => {
  onStart();
  return new Promise<never>((_r, reject) => {
    const onAbort = () => reject(sig.reason);
    sig.addEventListener("abort", onAbort, { once: true });
    if (sig.aborted) onAbort();
  });
};
const mkRun = (text: string, onDec?: () => void): VoiceAsrProcessRunner => async (cmd, args) => {
  if (cmd !== "/test/ffmpeg") return js({ text });
  onDec?.();
  fs.writeFileSync(args.at(-1)!, Buffer.alloc(64000));
  return "";
};

async function openH(dir: string) {
  const { models, providerId, modelId } = createScriptedModels({ provider: "voice-test", modelId: "test" });
  const h = await Harness.open(await openNodeSqliteStorage(path.join(dir, "state.sqlite")), { models, registry: createRegistry() }, BG);
  await h.root(BG, { agent: { model: { provider: providerId, modelId } } });
  return { h, close: autoCleanup(() => h.close(BG)) };
}

async function mkSvc(opts: Partial<KuloVoiceOptions> & { dir?: string, asr?: VoiceAsrEngine } = {}) {
  const dir = opts.dir ?? useTempDir("kulo-vs-");
  const { h, close } = await openH(dir);
  const creds = new FileCredentialStore(path.join(dir, "credentials.json"));
  const asr = opts.asr ?? { status: vi.fn(() => ({ status: "unprepared" as const })), prepare: vi.fn(async () => undefined), transcribe: vi.fn(async () => "ok"), close: vi.fn() };
  const probe = opts.probe ?? vi.fn(async () => undefined);
  const svc = new KuloVoiceService({ harness: h, credentials: creds, asr, onChanged: vi.fn(), probe, fetch: opts.fetch, resolveModel: opts.resolveModel, now: () => 1000 });
  await svc.initialize({ prepareAsr: false });
  const cfg = (rev: number, patch: Omit<VoiceSettingsInput, "expectedRevision">) => svc.configure({ expectedRevision: rev, ...patch });
  return { dir, h, creds, asr, svc, probe, cfg, snap: () => svc.snapshot(), doc: () => h.snapshot(KuloVoiceDoc, BG), close };
}

function mkAsr(opts: Partial<LocalVoiceAsrOptions> = {}, withAudio = false) {
  const dir = useTempDir("kulo-asr-");
  const statuses: LocalVoiceAsrStatus[] = [];
  const svc = new LocalVoiceAsr({ stateDir: dir, ffmpegPath: withAudio ? "/test/ffmpeg" : process.execPath, onStatus: (s) => statuses.push(s), ...opts });
  registerCleanup(() => svc.close());
  const audio = path.join(dir, "voice.webm");
  if (withAudio) {
    fs.mkdirSync(path.join(dir, "voice", "asr"), { recursive: true });
    writeFile(audio, "audio");
    vi.spyOn(svc, "prepare").mockResolvedValue();
  }
  return { svc, dir, statuses, audio };
}

async function mkTools() {
  const dir = useTempDir("kulo-vt-");
  const { h } = await openH(dir);
  const up = new KuloUploadStore(path.join(dir, "uploads"));
  const src: MediaJobSource = { conversationId: 1, topicId: "root" };
  const set = { tts: { enabled: true, hasCredential: true } } as VoiceSnapshot;
  const synth = vi.fn(async (_t: string, _s?: AbortSignal) => WAV_OUT);
  const service = { snapshot: vi.fn(async () => structuredClone(set)), synthesize: synth } as unknown as KuloVoiceService;
  let ok = true;
  const assertActive = vi.fn(async () => {
    if (!ok) throw new VoiceError(403, "voice_speech_scope_revoked", "工单已停止。");
  });
  const pubs = new Map<string, { asset: ChatAttachment, source: MediaJobSource, callId: string }>();
  const pub = vi.fn(async (a: ChatAttachment, s: MediaJobSource, id: string) => {
    if (!pubs.has(a.id)) pubs.set(a.id, { asset: structuredClone(a), source: structuredClone(s), callId: id });
  });
  const api = { conversationId: 1, callId: "vt-1", snapshot: h.snapshot.bind(h), commit: h.commit.bind(h) } as unknown as ToolExecutionApi;
  const ext = () => createVoiceToolsExtension({ service: () => service, uploads: () => up, scope: async () => structuredClone(src), assertActive, publish: pub });
  const init = ext();
  const run = (text = "hi", sel = init, a = api, c = BG) => sel.tools![0]!.execute({ text }, a, c);
  const onSynth = (fn: () => unknown) => synth.mockImplementationOnce(async () => (await fn(), WAV_OUT));
  const delay = (g = createDeferred()) => (onSynth(() => g.promise), g);
  return {
    h, up, src, set, synth, assertActive, pub, pubs, api, ext, init, run, onSynth, delay,
    replay: (a = api) => run(undefined, ext(), a),
    doc: () => h.snapshot(KuloSpeechGenerationsDoc, BG),
    op: async () => Object.values((await h.snapshot(KuloSpeechGenerationsDoc, BG))!.operations)[0]!,
    revoke: () => {
      ok = false;
    },
    counts: () => [nC(synth), nC(pub)],
  };
}

describe("voice settings and isolation", () => {
  it("defaults empty models, enforces selection, migrates, and syncs bindings", async () => {
    const f = await mkSvc();
    const s0 = await f.snap();
    match(s0, { revision: 0, asr: { enabled: true, status: "unprepared" }, tts: { ...EMPTY, speed: "normal", hasCredential: false }, call: { ...EMPTY, autoAttachFrame: true, hasCredential: false, status: "unverified" } });
    eq([s0.tts.provider, s0.call.provider, nC(f.asr.prepare)], [undefined, undefined, 0]);
    await f.svc.initialize();
    await wfC(f.asr.prepare);

    for (const p of [
      f.cfg(0, { tts: { ...EMPTY, enabled: true, speed: "normal" } }), f.cfg(0, { call: { ...EMPTY, enabled: true } }),
      f.svc.synthesize("a", undefined, { preview: true }), f.svc.liveConfig({ allowDisabled: true }),
    ]) await rejC(p, "voice_model_required", { status: 409 });

    await f.h.commit(async (tx) => {
      const doc = await tx.doc(KuloVoiceDoc);
      delete doc.defaultsMigratedV2;
      doc.tts = { ...TTS_CFG, enabled: false, speed: "fast" };
      doc.call = { enabled: false, provider: "openai", modelId: "gpt-live-1", voice: "marin", status: "unverified" };
    }, BG);
    await f.svc.initialize({ prepareAsr: false });
    const mig = await f.snap();
    match(mig, { tts: { ...EMPTY, speed: "fast" }, call: EMPTY });
    eq([mig.tts.provider, mig.call.provider], [undefined, undefined]);

    is(await f.svc.syncProviderModels([
      { purpose: "tts", providerId: "api-u", modelId: "t0", protocolAdapter: "openai-speech", voices: ["echo"], authenticated: false },
      { purpose: "tts", providerId: "api-a", modelId: "t1", protocolAdapter: "openai-speech", voices: ["nova", "alloy"], authenticated: true },
      { purpose: "live", providerId: "api-a", modelId: "gpt-4o-realtime-preview", protocolAdapter: "openai-realtime", voices: ["marin"], authenticated: true },
      { purpose: "live", providerId: "api-a", modelId: "gpt-live-1.2", protocolAdapter: "openai-realtime", voices: ["marin"], authenticated: true },
    ]), true);
    match(await f.snap(), {
      tts: { enabled: false, provider: "openai", providerId: "api-a", modelId: "t1", voice: "nova" },
      call: { enabled: false, provider: "openai", providerId: "api-a", modelId: "gpt-live-1.2", voice: "marin" },
    });
    is(await f.svc.syncProviderModels([]), true);
    const cl = await f.snap();
    match(cl, { tts: EMPTY, call: EMPTY });
    eq([cl.tts.providerId, cl.call.providerId], [undefined, undefined]);
  });

  it("persists without leaks across reopen, keeps blank-edit keys, isolates origins", async () => {
    const f = await mkSvc();
    await f.creds.modify("api-google-vertex", async () => makeApiKeyCred("main-k"));
    const saved = await f.cfg(0, { tts: TTS, call: CALL });
    match(saved, { revision: 1, tts: { hasCredential: true }, call: { hasCredential: true } });
    noKey(saved);
    noKey(await f.doc());
    const live = { provider: "openai", modelId: "gpt-live-1", voice: "marin", apiKey: KEY, autoAttachFrame: true };
    eq(await f.svc.liveConfig(), live);
    await f.close();

    const r = await mkSvc({ dir: f.dir });
    eq([await r.snap(), await r.svc.liveConfig()], [saved, live]);
    match(await r.creds.read("api-google-vertex"), { type: "api_key", key: "main-k" });
    eq((await r.svc.probeCall()).call.status, "ready");
    match((await r.cfg(1, { call: { ...CALL, apiKey: "", enabled: false, autoAttachFrame: false } })).call, { enabled: false, hasCredential: true, status: "ready", autoAttachFrame: false });
    await rejC(r.cfg(1, { asr: { enabled: false } }), "voice_revision_conflict", { status: 409 });
    await rejC(r.svc.liveConfig(), "voice_call_disabled");
    match(await r.svc.liveConfig({ allowDisabled: true }), { apiKey: KEY, autoAttachFrame: false });

    const vx = { ...CALL, provider: "vertex" as const, modelId: "gemini-3.8-live", voice: "Kore", apiKey: "" };
    await rejC(r.cfg(2, { call: vx }), "voice_credential_required");
    eq((await r.snap()).call.provider, "openai");
    match(await r.cfg(2, { call: { ...vx, enabled: false } }), { call: { provider: "vertex", hasCredential: false, status: "unverified", autoAttachFrame: false }, tts: { hasCredential: true } });
    is((await r.creds.list()).length, 2);
    await rejC(r.svc.liveConfig({ allowDisabled: true }), "voice_credential_required");

    const g = await mkSvc();
    await g.cfg(0, { call: CALL, tts: TTS });
    const doc = (await g.doc())!;
    for (const ref of [doc.tts.credentialRef!, doc.call.credentialRef!]) {
      await g.creds.modify(ref, async () => makeApiKeyCred(KEY, { KULO_API_KEY_ORIGIN: "https://other.test" }));
    }
    match(await g.snap(), { tts: { hasCredential: false }, call: { hasCredential: false } });
    await rejC(g.svc.synthesize("hi"), "voice_credential_required");
    await rejC(g.svc.liveConfig(), "voice_credential_required");
    is(nC(g.probe), 0);
  });

  it("validates inputs, rolls back errors, serializes races, gates ASR/TTS/probes", async () => {
    const f = await mkSvc({ fetch: mkF(async () => miniRes()) });
    const mod = vi.spyOn(f.creds, "modify");
    const bad: Array<[Omit<VoiceSettingsInput, "expectedRevision">, string]> = [
      [{ call: { ...CALL, projectId: "bad" } as never }, "invalid_voice_settings"],
      [{ call: { ...CALL, apiKey: `${KEY}\nX: y` } }, "invalid_voice_credential"],
      [{ tts: { ...TTS, provider: "__proto__" as never } }, "invalid_voice_settings"],
      [{ call: { ...CALL, provider: ["gemini"] as never } }, "invalid_voice_settings"],
    ];
    for (const [patch, code] of bad) await rejC(f.cfg(0, patch), code);
    is(nC(mod), 0);

    mod.mockRejectedValueOnce(new Error(`write failed ${KEY}`));
    const wErr = await errOf(f.cfg(0, { asr: { enabled: false }, call: CALL }));
    match(wErr, { code: "voice_credential_write_failed" });
    noKey(String(wErr));
    match(await f.snap(), { revision: 0, asr: { enabled: true }, call: { enabled: false, hasCredential: false } });
    eq((await f.doc())?.cleanup, {});

    const race = await Promise.allSettled([f.cfg(0, { call: CALL }), f.cfg(0, { tts: TTS })]);
    eq([race[0]?.status, race[1], (await f.creds.list()).length], ["fulfilled", oc({ status: "rejected", reason: oc({ code: "voice_revision_conflict" }) }), 1]);

    eq(await f.svc.transcribe("/managed/a.webm"), "ok");
    expect(f.asr.transcribe).toHaveBeenCalledWith("/managed/a.webm", undefined);
    await f.cfg(1, { asr: { enabled: false } });
    for (const [p, c] of [
      [f.svc.transcribe("/managed/a.webm"), "voice_asr_disabled"], [f.svc.prepareAsr(), "voice_asr_disabled"],
      [f.svc.synthesize("hi"), "voice_tts_disabled"] ] as const) await rejC(p, c);
    await f.cfg(2, { tts: { ...TTS, enabled: false } });
    match(await f.svc.synthesize("a", undefined, { preview: true }), { mimeType: "audio/mpeg" });
    await rejC(f.svc.synthesize("a"), "voice_tts_disabled");
    await f.cfg(3, { tts: TTS });
    match(await f.svc.synthesize("a"), { mimeType: "audio/mpeg" });

    const fail = await mkSvc({
      asr: { status: () => ({ status: "unprepared" }), prepare: async () => Promise.reject(new Error("prep fail")), transcribe: vi.fn(), close: vi.fn() },
      probe: async () => Promise.reject(new Error(`rejected ${KEY}`)) });
    await rejC(fail.svc.prepareAsr(), "voice_asr_prepare_failed");
    match((await fail.snap()).asr, { status: "error", error: "prep fail" });
    await fail.cfg(0, { call: { ...CALL, enabled: false } });
    const pr = await fail.svc.probeCall();
    match(pr, { revision: 1, call: { status: "error", lastCheckedAt: 1000 } });
    noKey(pr.call.error);
    noKey(await fail.doc());

    const gate = createDeferred();
    const probe = vi.fn(() => gate.promise);
    const sp = await mkSvc({ probe });
    await sp.cfg(0, { call: CALL });
    const chk = sp.svc.probeCall();
    await wfC(probe);
    await sp.cfg(1, { call: { ...CALL, voice: "cedar", apiKey: "" } });
    gate.resolve();
    match((await chk).call, { voice: "cedar", status: "unverified" });
  });

  it("resolves providerId-backed OpenAI ASR/TTS/Live and Fish Audio s3-pro-free", async () => {
    const sdkFetch = mkF(async (inp, init) => {
      const url = typeof inp === "string" ? inp : inp instanceof URL ? inp.href : inp.url;
      eq(new Headers(init?.headers).get("authorization"), `Bearer ${KEY}`);
      if (url.endsWith("/audio/speech") || url === FISH_URL) return mp3Res();
      return url.endsWith("/audio/transcriptions") ? jRes({ text: "sdk" }) : new Response("404", { status: 404 });
    });
    const probe = vi.fn(async () => undefined);
    const mk = (id: string, purpose: string, adapter: string, voices: string[]) => ({
      providerId: OA_PID, modelId: id, baseUrl: BASE, api: "openai-completions",
      model: { id, purpose, protocolAdapter: adapter }, protocolAdapter: adapter, voices, apiKey: KEY,
    });
    const map = new Map<string, unknown>([
      [`${OA_PID}::gpt-4o-transcribe`, mk("gpt-4o-transcribe", "asr", "openai-asr", [])],
      [`${OA_PID}::gpt-4o-mini-tts`, mk("gpt-4o-mini-tts", "tts", "openai-speech", ["alloy", "nova"])],
      [`${OA_PID}::gpt-4o-realtime-preview`, mk("gpt-4o-realtime-preview", "live", "openai-realtime", ["marin"])],
      [`${OA_PID}::gpt-live-1.2`, mk("gpt-live-1.2", "live", "openai-realtime", ["marin"])],
      [`${FA}::s3-pro-free`, { baseUrl: "https://api.fish.audio/v1", apiKey: KEY, protocolAdapter: "fish-tts", preset: "fish-audio" }],
    ]);
    const resolveModel = async (p: string, m: string) => map.get(`${p}::${m}`) as never;
    const f = await mkSvc({ fetch: sdkFetch, probe, resolveModel });
    await rejC(f.cfg(0, {
      call: { enabled: true, provider: "openai", providerId: OA_PID, modelId: "gpt-4o-realtime-preview", voice: "marin" },
    }), "voice_live_unsupported_model");
    match(await f.cfg(0, {
      asr: { enabled: true, source: "provider", providerId: OA_PID, modelId: "gpt-4o-transcribe" },
      tts: { enabled: true, provider: "openai", providerId: OA_PID, modelId: "gpt-4o-mini-tts", voice: "nova", speed: "fast" },
      call: { enabled: true, provider: "openai", providerId: OA_PID, modelId: "gpt-live-1.2", voice: "marin" },
    }), {
      asr: { source: "provider", status: "ready", hasCredential: true },
      tts: { modelId: "gpt-4o-mini-tts", voice: "nova", hasCredential: true },
      call: { modelId: "gpt-live-1.2", hasCredential: true },
    });
    const wavFile = path.join(f.dir, "t.wav");
    writeFile(wavFile, Buffer.from("RIFF....WAVEfmt "));
    eq([await f.svc.transcribe(wavFile), await f.svc.synthesize("a"), (await f.svc.probeCall()).call.status], ["sdk", MP3_OUT, "ready"]);
    match(probe.mock.calls[0]?.[0], { provider: "openai", baseUrl: BASE, modelId: "gpt-live-1.2", voice: "marin", apiKey: KEY });

    const g = await mkSvc({ fetch: sdkFetch, resolveModel });
    const fishCfg = { provider: "fish-audio" as const, providerId: FA, modelId: "s3-pro-free", voice: "default" };
    await g.svc.syncProviderModels([{ purpose: "tts", providerId: FA, modelId: "s3-pro-free", protocolAdapter: "fish-tts", preset: "fish-audio", voices: ["default"], authenticated: true }]);
    const bound = await g.snap();
    match(bound.tts, { ...fishCfg, hasCredential: true });
    await g.cfg(bound.revision, { tts: { ...fishCfg, enabled: true, speed: "normal" } });
    eq(await g.svc.synthesize("hi"), MP3_OUT);
    const last = sdkFetch.mock.calls.at(-1)!;
    eq([last[0], (last[1] as RequestInit).headers], [FISH_URL, oc({ model: "s3-pro-free" })]);
  });
});

describe("Hub local ASR", () => {
  it("deduplicates prepare, rejects incomplete model, and cancels on close", async () => {
    const fetcher = mkF(async () => new Response("down", { status: 503 }));
    const f = mkAsr({ fetch: fetcher });
    eq(f.svc.status(), { status: "unprepared" });
    const res = await Promise.allSettled([f.svc.prepare(), f.svc.prepare(), f.svc.prepare()]);
    eq([res.every((r) => r.status === "rejected"), nC(fetcher), String(fetcher.mock.calls[0]?.[0])], [true, 1, ASR_URL]);
    match(f.svc.status(), { status: "error", error: strC("下载失败") });
    await rejC(f.svc.prepare(), "asr_download_failed");
    eq([nC(fetcher), f.statuses.some((s) => s.status === "ready")], [2, false]);
    asrEmpty(f.dir);

    const mDir = useTempDir("kulo-asrm-");
    const mFile = path.join(mDir, "model.int8.onnx");
    writeFile(mFile, "incomplete");
    const noopFn = vi.fn<typeof fetch>();
    await rejC(mkAsr({ modelDirectory: mDir, fetch: noopFn }).svc.prepare(), "asr_model_invalid");
    eq([fs.readFileSync(mFile, "utf8"), nC(noopFn)], ["incomplete", 0]);

    const started = createDeferred();
    const c = mkAsr({ fetch: (_u, o) => abortable(o!.signal!, started.resolve) });
    const p = rejC(c.svc.prepare(), "asr_closed");
    await started.promise;
    c.svc.close();
    await p;
    await rejC(c.svc.prepare(), "asr_closed");
  });

  it.each([
    ["origin", () => new Response(null, { status: 302, headers: { location: "https://untrusted.test/m" } }), "asr_download_origin"],
    ["size", () => new Response("big", { headers: { "Content-Length": "999999999" } }), "asr_download_size"],
    ["checksum", () => new Response("corrupt"), "asr_model_checksum"],
  ])("rejects bad download %s", async (_l, res, code) => {
    const run = vi.fn<VoiceAsrProcessRunner>();
    const f = mkAsr({ fetch: mkF(async () => res()), run });
    await rejC(f.svc.prepare(), code);
    is(nC(run), 0);
    asrEmpty(f.dir);
  });

  it("decodes locally, recovers, rejects empty audio, and cancels queued/active runs", async () => {
    const run = vi.fn(mkRun("  ok  "));
    const f = mkAsr({ run }, true);
    is(await f.svc.transcribe(f.audio), "ok");
    eq(run.mock.calls[0]![1], arrC(["-protocol_whitelist", "file,pipe", "-ac", "1", "-ar", "16000", "-f", "f32le"]));
    eq([run.mock.calls[1]![1][1], run.mock.calls[1]![2].native], ["--transcribe", true]);
    asrEmpty(f.dir);

    let failOnce = true;
    const fl = mkAsr({
      run: vi.fn(mkRun("ok2", () => {
        if (!failOnce) return;
        failOnce = false;
        throw new Error("private");
      })),
    }, true);
    await rejC(fl.svc.transcribe(fl.audio), "asr_decode_failed", { message: "这段语音无法解码，请重新录制后重试。" });
    is(await fl.svc.transcribe(fl.audio), "ok2");

    const eRun = vi.fn(mkRun(""));
    const em = mkAsr({ run: eRun }, true);
    await rejC(em.svc.transcribe(em.audio), "asr_no_speech");
    fs.truncateSync(em.audio, 0);
    await rejC(em.svc.transcribe(em.audio), "asr_invalid_audio");
    is(nC(eRun), 2);
    asrEmpty(em.dir);

    const [st, gt] = [createDeferred(), createDeferred()];
    const qRun = vi.fn<VoiceAsrProcessRunner>(async (c, a) => {
      if (c === "/test/ffmpeg") return mkRun("")(c, a, { signal: new AbortController().signal, native: false });
      st.resolve();
      await gt.promise;
      return js({ text: "t1" });
    });
    const q = mkAsr({ run: qRun }, true);
    const first = q.svc.transcribe(q.audio);
    await st.promise;
    const qc = new AbortController();
    const qe = rej(q.svc.transcribe(q.audio, qc.signal), { name: "AbortError" });
    qc.abort();
    await qe;
    gt.resolve();
    eq([await first, nC(qRun)], ["t1", 2]);

    const ds = createDeferred();
    const aRun = vi.fn<VoiceAsrProcessRunner>((_c, _a, o) => abortable(o.signal, ds.resolve));
    const a = mkAsr({ run: aRun }, true);
    const ac = new AbortController();
    const ae = rej(a.svc.transcribe(a.audio, ac.signal), { name: "AbortError" });
    await ds.promise;
    ac.abort();
    await ae;
    await wf(() => asrEmpty(a.dir));
    is(nC(aRun), 1);
  });
});

describe("official TTS adapters", () => {
  const refId = "933563129e564b19a115bedd57b7406a";
  const auth = { Authorization: `Bearer ${KEY}` };
  const miniRow = (provider: "minimax-cn" | "minimax-global", host: string) => [
    provider, { ...TTS_CFG, provider, speed: "fast" as const }, "a", miniRes, MP3_OUT, `https://${host}/v1/t2a_v2`, auth,
    { model: TTS_CFG.modelId, text: "a", stream: false, output_format: "hex", voice_setting: { voice_id: TTS_CFG.voice, speed: 1.2 }, audio_setting: { format: "mp3", channel: 1 } },
  ] as const;
  const fishRow = (label: string, modelId: string, voice: string, speed: "fast" | "slow", text: string, ex: { baseUrl?: string, headers?: Record<string, string>, body?: Record<string, unknown> } = {}) => [
    label, { provider: "fish-audio" as const, protocolAdapter: "fish-tts" as const, modelId, voice, speed, ...(ex.baseUrl ? { baseUrl: ex.baseUrl } : {}) },
    text, mp3Res, MP3_OUT, FISH_URL, { ...auth, model: modelId, ...ex.headers },
    { text, format: "mp3", mp3_bitrate: 128, prosody: { speed: speed === "fast" ? 1.2 : 0.85, volume: 0 }, ...ex.body },
  ] as const;
  const gemRes = () => jRes({ steps: [{ type: "user_input", content: [{ type: "audio", data: "ignored" }] }, { type: "model_output", content: [{ type: "audio", data: WAV.toString("base64"), mime_type: "audio/wav" }] }] });
  const gemBody = {
    model: "gemini-3.8-flash-tts", response_format: { type: "audio", mime_type: "audio/wav" },
    generation_config: { speech_config: [{ voice: "Kore" }] },
    input: [{ type: "user_input", content: [{ type: "text", text: "c", annotations: [{ type: "speech_metadata", style: "Speak slowly and clearly." }] }] }],
  };
  it.each([
    miniRow("minimax-cn", "api.minimax.cn"),
    miniRow("minimax-global", "api.minimax.io"),
    ["gemini", { provider: "gemini" as const, modelId: "gemini-3.8-flash-tts", voice: "Kore", speed: "slow" as const }, "c", gemRes, WAV_OUT, GEM_URL, { "x-goog-api-key": KEY }, gemBody],
    fishRow("fish-free", "s3-pro-free", "default", "fast", "a", { headers: { "Content-Type": "application/json" } }),
    fishRow("fish-pro", "s3-pro", refId, "slow", "b", { baseUrl: "https://api.fish.audio/v1", body: { reference_id: refId } }),
  ])("synthesizes via %s", async (label, cfg, text, mkRes, out, url, headers, body) => {
    const f = mkF(async () => mkRes());
    eq(await synthesizeVoice(cfg, KEY, text, { fetch: f }), out);
    const [reqUrl, req] = [f.mock.calls[0]?.[0], f.mock.calls[0]?.[1] as RequestInit];
    eq([reqUrl, req.redirect], [url, "error"]);
    match(req.headers, headers);
    if (label === "gemini") is("Authorization" in (req.headers as Record<string, unknown>), false);
    const parsed = JSON.parse(String(req.body));
    match(parsed, body);
    if (label === "fish-free") eq(["reference_id" in parsed, "latency" in parsed], [false, false]);
  });

  it("validates inputs, size bounds, redaction, 402/403, timeout, and abort", async () => {
    const noopFn = vi.fn();
    await rej(synthesizeVoice({ ...TTS_CFG, provider: "https://other.test" as never }, KEY, "hi", { fetch: noopFn }), { status: 400 });
    await rejC(synthesizeVoice(TTS_CFG, `${KEY}\nX: 1`, "hi", { fetch: noopFn }), "voice_tts_missing_credential");
    await rejC(synthesizeVoice(TTS_CFG, KEY, "x".repeat(MAX_VOICE_TTS_TEXT + 1), { fetch: noopFn }), "invalid_voice_tts_text");
    is(nC(noopFn), 0);

    const run = (fn: typeof fetch, o = {}, cfg = TTS_CFG) => synthesizeVoice(cfg, KEY, "hi", { fetch: mkF(fn), ...o });
    await rejC(run(async () => new Response("x", { headers: { "content-length": String(100 * 1024 * 1024) } })), "voice_tts_response_too_large");
    noKey(String(await errOf(run(async () => Promise.reject(new Error(`failed ${KEY}`))))));
    await rejC(run(async () => new Response(KEY, { status: 403 })), "voice_tts_provider_error", { message: "语音合成认证失败，请检查 API Key。" });
    const qErr = await errOf(run(async () => new Response(KEY, { status: 402 }), {}, { provider: "fish-audio", modelId: "s3-pro", voice: "default", speed: "normal" }));
    match(qErr, { code: "voice_tts_provider_error", message: "语音合成额度不足，请检查账户余额或切换至免费模型。" });
    noKey(String(qErr));

    const stall = async () => new Response(new ReadableStream({ start() {} }));
    await rejC(run(stall, { timeoutMs: 10 }), "voice_tts_timeout");
    const ctl = new AbortController();
    const pend = run(stall, { signal: ctl.signal });
    ctl.abort(new DOMException("Stopped", "AbortError"));
    await rej(pend, { name: "AbortError" });
  });

  it.each([
    [1008, MP3.toString("hex")], [0, "00f"], [0, "00gg"], [0, "00000000"], [0, "https://untrusted.test/audio"],
  ] as const)("refuses malformed MiniMax body %#", async (code, audio) => {
    const f = mkF(async () => jRes({ base_resp: { status_code: code, status_msg: KEY }, data: { audio } }));
    const err = await errOf(synthesizeVoice(TTS_CFG, KEY, "hi", { fetch: f }));
    is(err instanceof Error, true);
    noKey(String(err));
    is(nC(f), 1);
  });
});

describe("speech generation tool", () => {
  const idOf = (r: { details: unknown }) => (r.details as { assetId: string }).assetId;

  it("publishes managed audio, replays receipt, and deduplicates concurrent calls", async () => {
    const f = await mkTools();
    eq(f.init.tools?.map((t) => t.name), ["kulo_synthesize_speech"]);
    const api = { ...f.api, callId: "main-call" };
    const r1 = await f.run(undefined, f.init, api);
    const assetId = idOf(r1);
    match(r1.details, { status: "published", reused: false });
    eq(f.synth.mock.calls, [["hi", undefined]]);
    match(f.pubs.get(assetId), { source: { conversationId: 1, topicId: "root" }, callId: api.callId });
    const st = f.up.getUpload(assetId)!;
    eq(f.up.readUploadBytes(st), WAV);
    match(st.record, { ownerId: "agent:1", kind: "audio", mimeType: "audio/wav", presentation: "voice", referenceScopes: ["conversation:1"] });
    noLeak(r1, "apiKey", "credential", "Authorization");
    is(nC(f.assertActive) >= 4, true);
    match((await f.replay(api)).details, { status: "published", assetId, reused: true });
    eq([...f.counts(), fs.readdirSync(f.up.dir).filter((n) => n.endsWith(".meta.json")).length], [1, 1, 1]);

    const g = await mkTools();
    const gt = g.delay();
    const [a, b] = [g.run(), g.run()];
    await wfC(g.synth);
    gt.resolve();
    const [ra, rb] = await Promise.all([a, b]);
    eq([idOf(ra), rb.details, nC(g.pub)], [idOf(rb), oc({ reused: true }), 1]);
  });

  it("Worker pending_review, interrupted publish/commit retries, and unknown calls", async () => {
    const f = await mkTools();
    Object.assign(f.src, WORKER);
    const id = idOf(await f.run());
    match(f.pubs.get(id), { source: WORKER, callId: f.api.callId });
    match((await f.replay()).details, { status: "pending_review", assetId: id, reused: true });
    eq(f.counts(), [1, 1]);

    for (const worker of [false, true]) {
      const g = await mkTools();
      if (worker) Object.assign(g.src, WORKER);
      g.pub.mockRejectedValueOnce(new Error("interrupted"));
      await rejC(g.run(), "voice_speech_publication_failed");
      const before = await g.op();
      match(before, { status: "generated", asset: { kind: "audio" } });
      const want = worker ? "pending_review" : "published";
      match((await g.replay()).details, { status: want, assetId: before.asset!.id, reused: true });
      eq([(await g.op()).status, nC(g.synth), g.pubs.size], [want, 1, 1]);
      eq([g.up.readUploadBytes(g.up.getUpload(before.asset!.id)!), g.pub.mock.calls.map((c) => c[2])], [WAV, [g.api.callId, g.api.callId]]);
    }

    const c = await mkTools();
    let n = 0;
    const norm = c.api.commit.bind(c.api);
    c.api.commit = (async (...a: Parameters<ToolExecutionApi["commit"]>) => {
      if (++n === 3) throw new Error("commit fail");
      return norm(...a);
    }) as ToolExecutionApi["commit"];
    await rejC(c.run(), "voice_speech_publication_failed");
    match((await c.replay()).details, { status: "published", reused: true });
    eq([nC(c.synth), c.pubs.size, c.pub.mock.calls.map((x) => x[2])], [1, 1, [c.api.callId, c.api.callId]]);

    const u = await mkTools();
    const gt = u.delay();
    const pend = u.run();
    await wfC(u.synth);
    await rejC(u.replay(), "voice_speech_submission_unknown");
    is(nC(u.synth), 1);
    gt.resolve();
    await pend;
  });

  it.each([
    ["voice_tts_disabled", (f: Awaited<ReturnType<typeof mkTools>>) => (f.set.tts.enabled = false)],
    ["voice_credential_required", (f: Awaited<ReturnType<typeof mkTools>>) => (f.set.tts.hasCredential = false)],
    ["voice_speech_scope_denied", (f: Awaited<ReturnType<typeof mkTools>>) => (f.src.readOnly = true)],
    ["voice_speech_scope_denied", (f: Awaited<ReturnType<typeof mkTools>>) => (f.src.conversationId = 999)],
    ["voice_speech_scope_revoked", (f: Awaited<ReturnType<typeof mkTools>>) => f.revoke()],
  ])("blocks pre-flight %s without synthesizing", async (code, mutate) => {
    const f = await mkTools();
    mutate(f);
    await rejC(f.run(), code);
    eq([...f.counts(), await f.doc()], [0, 0, undefined]);
  });

  it("abort, mid-flight stop/disable, conflict, missing asset, and redaction", async () => {
    const ab = await mkTools();
    const ctl = new AbortController();
    ctl.abort();
    await rThr(ab.run(undefined, ab.init, ab.api, withAbortSignal(ctl.signal, BG)));
    eq(ab.counts(), [0, 0]);

    const st = await mkTools();
    Object.assign(st.src, WORKER);
    st.onSynth(() => st.revoke());
    await rejC(st.run(), "voice_speech_scope_revoked");
    eq([nC(st.pub), fs.existsSync(st.up.dir), (await st.op()).status], [0, false, "failed"]);

    const dis = await mkTools();
    dis.onSynth(() => (dis.set.tts.enabled = false));
    await rejC(dis.run(), "voice_tts_disabled");
    is(nC(dis.pub), 0);

    const c = await mkTools();
    const r1 = await c.run();
    await rejC(c.run("other"), "voice_speech_call_conflict");
    fs.unlinkSync(c.up.getUpload(idOf(r1))!.filePath);
    await rejC(c.run(), "voice_speech_asset_missing");
    is(nC(c.synth), 1);

    const lk = await mkTools();
    const sec = "syn-prov-k";
    lk.synth.mockRejectedValueOnce(new Error(`network ${sec}`));
    noKey(String(await errOf(lk.run())), sec);
    noKey(await lk.doc(), sec);
    await rejC(lk.run(), "voice_speech_generation_failed");
    is(nC(lk.synth), 1);
  });
});
