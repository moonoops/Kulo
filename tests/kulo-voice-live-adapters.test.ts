import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ContextView, type Conversation, type Harness } from "@earendil-works/pi-durable";
import type { VoiceCallEvent } from "@kulo/protocol";
import { stubEnv } from "./helpers/temp-env.js";
import { resolveHubConfig } from "../packages/hub/src/config.js";
import type { KuloDurableState } from "../packages/hub/src/state.js";
import { createVoiceContext, voiceHistory } from "../packages/hub/src/voice-context.js";
import { openVoiceLive, probeVoiceLive, type VoiceLiveConfig, type VoiceLiveConnection } from "../packages/hub/src/voice-live-adapters.js";

type Sock = EventEmitter & {
  url: string, options: { headers: Record<string, string>, agent?: unknown },
  readyState: number, bufferedAmount: number, sent: Record<string, any>[],
  terminated: boolean, open(): void, receive(m: unknown): void, terminate(): void,
};
const net = vi.hoisted(() => ({ sockets: [] as Sock[], finalize: true }));
const memory = vi.hoisted(() => ({ execute: vi.fn() }));

vi.mock("ws", async () => {
  const { EventEmitter: EE } = await import("node:events");
  return {
    default: class MockWS extends EE {
      static OPEN = 1;
      readyState = 0;
      bufferedAmount = 0;
      sent: Record<string, any>[] = [];
      terminated = false;
      constructor(readonly url: string, readonly options: { headers: Record<string, string>, agent?: unknown }) {
        super();
        net.sockets.push(this);
      }
      open() {
        this.readyState = 1;
        this.emit("open");
      }
      receive(m: unknown) {
        this.emit("message", Buffer.from(typeof m === "string" ? m : JSON.stringify(m)));
      }
      send(data: string, cb?: (e?: Error) => void) {
        const m = JSON.parse(data);
        this.sent.push(m);
        cb?.();
        if (m.type === "session.close" && net.finalize) queueMicrotask(() => this.receive({ type: "session.closed" }));
      }
      close(code = 1000) {
        this.readyState = 3;
        this.emit("close", code, Buffer.alloc(0));
      }
      terminate() {
        this.terminated = true;
        this.close(1006);
      }
    },
  };
});

const KEY = "syn-live-k";
const NO_PROXY = Object.fromEntries(["HTTP", "HTTPS", "ALL", "NO"].flatMap((k) => [[`${k}_PROXY`, ""], [`${k.toLowerCase()}_proxy`, ""]]));
const oc = (o: Record<string, unknown>) => expect.objectContaining(o);
const js = JSON.stringify;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const match = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Record<string, unknown>);
const pcm = (n: number) => Buffer.alloc(n).toString("base64");
const cfg = (p: VoiceLiveConfig["provider"] = "openai", m = p === "openai" ? "gpt-live-1" : "gemini-3.8-live"): VoiceLiveConfig =>
  ({ provider: p, modelId: m, voice: p === "openai" ? "marin" : "Kore", apiKey: KEY });
const closeC = async (c: VoiceLiveConnection) => {
  c.close();
  await c.closed;
};
const hasAll = (text: string, parts: string[]) => {
  for (const p of parts) expect(text).toContain(p);
};
const noKey = (v: unknown) => expect(typeof v === "string" ? v : js(v)).not.toContain(KEY);
const inDelta = (s: Sock, delta: string, start_ms: number, end_ms: number) => s.receive({ type: "session.input_transcript.delta", delta, start_ms, end_ms });
const delEvt = (s: Sock, id: string, offset_ms: number) => s.receive({ type: "session.delegation.created", offset_ms, delegation: { id, target: "client", type: "delegation" } });
const gTool = (id: string, request: string) => ({ toolCall: { functionCalls: [{ id, name: "delegate_to_kulo", args: { request } }] } });

function begin(p: VoiceLiveConfig["provider"] = "openai", m?: string, extra: Partial<Parameters<typeof openVoiceLive>[0]> = {}) {
  const events: VoiceCallEvent[] = [];
  const delegated = vi.fn();
  const promise = openVoiceLive({ ...cfg(p, m), onEvent: (e) => events.push(e), onDelegate: delegated, ...extra });
  return { promise, socket: net.sockets.at(-1)!, events, delegated };
}

async function ready(p: VoiceLiveConfig["provider"] = "openai", m?: string, extra: Partial<Parameters<typeof openVoiceLive>[0]> = {}) {
  const s = begin(p, m, extra);
  s.socket.open();
  s.socket.receive(p === "openai" ? { type: "session.started", session: { id: "live-1" } } : { setupComplete: {} });
  return { ...s, conn: await s.promise };
}

describe("Live voice adapters", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    net.sockets.length = 0;
    net.finalize = true;
    stubEnv(NO_PROXY);
  });
  afterEach(() => {
    for (const s of net.sockets) s.terminate();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps interrupted assistant output incomplete, including a final delta in the interruption packet", async () => {
    const oa = await ready("openai");
    oa.socket.receive({ type: "session.output_audio.delta", delta: pcm(2400) });
    oa.socket.receive({ type: "session.output_transcript.delta", delta: "未播完" });
    inDelta(oa.socket, "等一下", 450, 650);
    expect.soft(oa.events).toContainEqual(oc({ type: "transcript", role: "assistant", text: "未播完", final: true, incomplete: true }));
    await closeC(oa.conn);
    const g = await ready("vertex", "gemini-live-2.5-flash-native-audio");
    g.socket.receive({ serverContent: { outputTranscription: { text: "上半句" } } });
    g.socket.receive({ serverContent: { interrupted: true, outputTranscription: { text: "未播出的尾句" },
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcm(480) } }] }, turnComplete: true } });
    g.socket.receive({ serverContent: { outputTranscription: { text: "下一轮" }, turnComplete: true } });
    const turns = g.events.filter(e => e.type === "transcript" && e.final);
    expect(turns).toMatchObject([{ text: "上半句未播出的尾句", incomplete: true }, { text: "下一轮" }]);
    expect(turns[1]).not.toHaveProperty("incomplete");
    expect(g.events.filter(e => e.type === "audio")).toEqual([]);
    await closeC(g.conn);
  });

  it("handshakes OpenAI GPT-Live, projectless Vertex Key, and proxied Gemini", async () => {
    const oa = begin("openai", undefined, { history: [{ role: "user", text: "r1" }, { role: "assistant", text: "a1" }] });
    let resolved = false;
    void oa.promise.then(() => (resolved = true));
    oa.socket.open();
    await Promise.resolve();
    eq([resolved, oa.socket.url, oa.socket.options.headers], [false, "wss://api.openai.com/v1/live/sessions", { Authorization: `Bearer ${KEY}` }]);
    match(oa.socket.sent[0], {
      type: "session.start",
      session: {
        model: "gpt-live-1", store: false, delegation: { type: "client" },
        audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } },
        input: [{ role: "user", content: [{ type: "input_text", text: "r1" }] }, { role: "assistant", content: [{ type: "output_text", text: "a1" }] }],
      },
    });
    oa.socket.receive({ type: "session.started", session: { id: "live-1" } });
    const oaConn = await oa.promise;
    eq([oaConn.inputSampleRate, oa.events.at(-1)], [24000, { type: "state", state: "listening" }]);
    await closeC(oaConn);

    const vx = await ready("vertex", "gemini-live-2.5-flash-native-audio");
    eq([vx.socket.url, vx.socket.options.headers, vx.conn.inputSampleRate], [
      "wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent",
      { "x-goog-api-key": KEY }, 16000,
    ]);
    match(vx.socket.sent[0], {
      setup: {
        model: "publishers/google/models/gemini-live-2.5-flash-native-audio",
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } },
        inputAudioTranscription: {}, outputAudioTranscription: {},
      },
    });
    expect(js(vx.socket.sent)).not.toMatch(/projects\/|locations\/|syn-live-k/);
    await closeC(vx.conn);

    stubEnv({ HTTPS_PROXY: "http://127.0.0.1:8080" });
    const gm = await ready("gemini");
    eq(gm.socket.url, `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${KEY}`);
    match(gm.socket.options.agent, { proxy: new URL("http://127.0.0.1:8080") });
    gm.conn.sendAudio(pcm(320));
    eq(gm.socket.sent.at(-1), { realtimeInput: { audio: { data: pcm(320), mimeType: "audio/pcm;rate=16000" } } });
    await closeC(gm.conn);
  });

  it("distinguishes access questions from requests for past details on every Live provider", async () => {
    const { instructions } = await ctxFx().run();
    const mixed = "你能查历史吗？我们上周定了哪天出发？";
    for (const provider of ["openai", "gemini", "vertex"] as const) {
      const s = await ready(provider, undefined, { instructions });
      const first = s.socket.sent[0]!;
      const prompt = provider === "openai" ? first.session.instructions : first.setup.systemInstruction.parts[0].text;
      hasAll(prompt, ["Never delegate just to check access", "recent chats or a specific past fact", "even in the same question"]);
      expect(prompt).not.toContain("Use delegate_to_kulo for memory, earlier conversations");
      await closeC(s.conn);
    }

    const s = await ready("gemini");
    s.socket.receive(gTool("mixed", mixed));
    expect(s.delegated).toHaveBeenCalledExactlyOnceWith({ id: "mixed", text: mixed });
    await closeC(s.conn);
  });

  it.each(["gemini", "vertex"] as const)("passes the Live delivery choice through %s and rejects unknown values", async provider => {
    const { socket, conn, delegated } = await ready(provider, "gemini-3.8-live");
    const tool = socket.sent[0]!.setup.tools[0].functionDeclarations[0];
    expect(tool.parameters.properties.delivery.enum).toEqual(["voice", "chat", "internal"]);
    for (const delivery of ["voice", "chat", "internal", "invalid"]) {
      socket.receive({ toolCall: { functionCalls: [{ name: tool.name, id: delivery, args: { request: "查询", delivery } }] } });
    }
    expect(delegated.mock.calls.map(([req]) => req.delivery)).toEqual(["voice", "chat", "internal"]);
    conn.sendTaskResult("internal", "核实中", true, { silent: true });
    match(socket.sent.at(-1), { toolResponse: { functionResponses: [{ scheduling: "SILENT" }] } });
    await closeC(conn);
  });

  it("validates inputs and handles OpenAI audio, transcripts, delegations, notifications", async () => {
    for (const [patch, code] of [[{ apiKey: "k\r\nx" }, "voice_live_missing_credential"], [{ modelId: "gpt-live-1?key=x" }, "voice_live_invalid_model"]] as const) {
      await expect(openVoiceLive({ ...cfg(), ...patch, onEvent: vi.fn(), onDelegate: vi.fn() })).rejects.toMatchObject({ code });
    }
    expect(net.sockets).toHaveLength(0);

    const { socket, events, conn, delegated } = await ready();
    const n0 = socket.sent.length;
    expect(() => conn.sendAudio("not base64!")).toThrow("实时音频格式无效");
    expect(() => conn.sendAudio(pcm(3))).toThrow("完整的 PCM16");
    expect(socket.sent).toHaveLength(n0);

    socket.receive({ type: "session.output_audio.delta", delta: pcm(2400) });
    inDelta(socket, "u1", 1000, 1300);
    socket.receive({ type: "session.output_transcript.delta", delta: "ok", start_ms: 1250, end_ms: 1400 });
    inDelta(socket, "u2", 1300, 1800);
    expect(events).toContainEqual({ type: "interrupted" });
    match(events.find((e) => e.type === "audio"), { sampleRate: 24000 });
    const user = events.filter((e) => e.type === "transcript" && e.role === "user");
    eq([user.length, user[1]], [2, oc({ id: (user[0] as { id: string }).id, text: "u1u2", final: false })]);

    delEvt(socket, "d1", 1800);
    delEvt(socket, "d1", 1800);
    await vi.advanceTimersByTimeAsync(150);
    expect(delegated).toHaveBeenCalledExactlyOnceWith({ id: "d1", text: "u1u2" });
    conn.sendTaskResult("d1", "run", false);
    match(socket.sent.at(-1), { type: "session.thinking.append", delegation_id: "d1", content: "run" });
    const big = "报表。".repeat(100);
    const b0 = socket.sent.length;
    conn.sendTaskResult("d1", big);
    const chunks = socket.sent.slice(b0);
    const allOk = chunks.every((c) => c.type === "session.commentary.append" && c.delegation_id === "d1" && Buffer.byteLength(c.content) <= 450);
    eq([chunks.length > 1, allOk, chunks.map((c) => c.content).join("")], [true, true, big]);
    expect(() => conn.sendTaskResult("unknown", "r")).toThrow("任务标识无效");
    conn.sendNotification("A", true);
    match(socket.sent.at(-1), { type: "session.commentary.append", delegation_id: null, content: "A" });
    conn.sendContext("B");
    match(socket.sent.at(-1), { type: "session.thinking.append", delegation_id: null });
    await closeC(conn);
    expect(events).toContainEqual(oc({ type: "transcript", role: "user", text: "u1u2", final: true }));

    const t = await ready();
    inDelta(t.socket, "A", 100, 900);
    delEvt(t.socket, "dA", 1000);
    inDelta(t.socket, "B", 1100, 1900);
    await vi.advanceTimersByTimeAsync(150);
    expect(t.delegated).toHaveBeenNthCalledWith(1, { id: "dA", text: "A" });
    delEvt(t.socket, "dB", 2000);
    await vi.advanceTimersByTimeAsync(150);
    expect(t.delegated).toHaveBeenNthCalledWith(2, { id: "dB", text: "B" });
    await closeC(t.conn);
  });

  it.each([["gemini-3.8-live", "fc_1", "g1", false], ["gemini-4-live", "fc_g4", "g2", true]] as const)(
    "nonblocking Gemini responses for %s",
    async (model, id, text, checkAudio) => {
      const { socket, conn, delegated, events } = await ready("gemini", model);
      match(socket.sent[0]!.setup, { model: `models/${model}`, tools: [{ functionDeclarations: [{ name: "delegate_to_kulo", behavior: "NON_BLOCKING" }] }] });
      if (checkAudio) {
        socket.receive({ serverContent: { modelTurn: { parts: [{ thought: true, text: "r" }, { inlineData: { mimeType: "audio/pcm; rate=24000", data: pcm(640) } }] } } });
        expect(events).toContainEqual(oc({ type: "audio", sampleRate: 24000 }));
      }
      const call = gTool(id, text);
      socket.receive(call);
      socket.receive(call);
      await Promise.resolve();
      expect(delegated).toHaveBeenCalledExactlyOnceWith({ id, text });
      conn.sendTaskResult(id, "run", false);
      match(socket.sent.at(-1), { toolResponse: { functionResponses: [{ id, name: "delegate_to_kulo", response: { output: "run", status: "running" }, scheduling: "SILENT", willContinue: true }] } });
      conn.sendTaskResult(id, "ok", true);
      match(socket.sent.at(-1), { toolResponse: { functionResponses: [{ id, scheduling: "WHEN_IDLE", willContinue: false }] } });
      await closeC(conn);
    },
  );

  it("sync Gemini 3.1 interruption, Vertex 403 redaction, and GoAway resumption", async () => {
    const s = await ready("gemini", "gemini-3.1-flash-live-preview");
    expect(s.socket.sent[0]!.setup.tools[0].functionDeclarations[0]).not.toHaveProperty("behavior");
    s.socket.receive(gTool("fc_s", "g1"));
    await Promise.resolve();
    s.conn.sendTaskResult("fc_s", "s1", false);
    match(s.socket.sent.at(-1), { toolResponse: { functionResponses: [{ response: { status: "running" } }] } });
    expect(s.socket.sent.at(-1)!.toolResponse.functionResponses[0]).not.toHaveProperty("willContinue");
    s.socket.receive({ toolCallCancellation: { ids: ["fc_s"] }, serverContent: { interrupted: true } });
    s.conn.sendTaskResult("fc_s", "ok", true);
    match(s.socket.sent.at(-1), { clientContent: { turnComplete: true } });
    eq([s.delegated.mock.calls.length, s.events], [1, expect.arrayContaining([{ type: "interrupted" }])]);
    await closeC(s.conn);

    const vx = await ready("vertex");
    vx.socket.receive({ serverContent: { inputTranscription: { text: "hi" }, outputTranscription: { text: "yo" }, turnComplete: true } });
    expect(vx.events).toContainEqual(oc({ type: "transcript", role: "user", text: "hi", final: true }));
    vx.socket.receive({ error: { code: 403, message: `Denied ${KEY} https://aiplatform.googleapis.com?key=${KEY}` } });
    expect(vx.events).toContainEqual({ type: "error", code: "voice_live_auth_failed", message: "语音服务拒绝了 API Key 或当前模型权限。" });
    noKey(vx.events);
    await vx.conn.closed;

    const go = await ready("gemini");
    go.socket.receive({ sessionResumptionUpdate: { resumable: true, newHandle: "res-1" } });
    go.socket.receive({ goAway: { timeLeft: "10s" } });
    expect(go.events).toContainEqual({ type: "state", state: "reconnecting" });
    const next = net.sockets.at(-1)!;
    expect(next).not.toBe(go.socket);
    go.conn.sendNotification("ok", true);
    next.open();
    eq([next.sent.length, next.sent[0]], [1, oc({ setup: oc({ sessionResumption: { handle: "res-1" } }) })]);
    next.receive({ setupComplete: {} });
    match(next.sent.at(-1), { clientContent: { turns: [{ parts: [{ text: "[Kulo task update]\nok" }] }], turnComplete: true } });
    eq(go.events.at(-1), { type: "state", state: "listening" });
    await closeC(go.conn);
  });

  type StartRes = { promise: Promise<unknown>, socket: Sock, events?: VoiceCallEvent[], ctl?: AbortController };
  type StartCase = [string, Record<string, unknown>, () => StartRes, (s: Sock, ctl?: AbortController) => unknown, { open?: boolean, term?: boolean }?];
  it.each<StartCase>([
    ["abort", { code: "voice_live_cancelled" }, () => {
      const ctl = new AbortController();
      return { ...begin("openai", undefined, { signal: ctl.signal }), ctl };
    }, (_s, ctl) => ctl!.abort(), { term: true }],
    ["invalid JSON", { code: "voice_live_invalid_response" }, () => begin("gemini"), (s) => s.receive("not JSON"), { open: true }],
    ["pre-start close", { code: "voice_live_startup_closed" }, () => begin(), (s) => s.receive({ type: "session.closed" }), { open: true, term: true }],
    ["probe timeout", { code: "voice_live_timeout" },
      () => ({ promise: probeVoiceLive(cfg("vertex"), { timeoutMs: 100 }), socket: net.sockets.at(-1)! }),
      () => vi.advanceTimersByTimeAsync(101), { open: true, term: true }],
    ["vertex HTTP 400", { code: "voice_vertex_key_unsupported", httpStatus: 400 }, () => begin("vertex"), (s) => {
      const res = Object.assign(new EventEmitter(), { statusCode: 400, resume: vi.fn() });
      s.emit("unexpected-response", {}, res);
      res.emit("data", Buffer.from(js({ error: { message: `API keys unsupported: ${KEY}` } })));
      res.emit("end");
      return () => expect(res.resume).toHaveBeenCalledOnce();
    }, { term: true }],
    ["context limit", { code: "voice_live_context_too_large" }, () => begin("openai", "gpt-live-1.1"), (s) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      s.receive({ type: "error", error: { type: "invalid_request_error", code: "invalid_value", param: "session.input", message: `Exceeds 8192 tokens for ${KEY}` } });
      return () => {
        expect(warn).toHaveBeenCalled();
        noKey(warn.mock.calls.map((c) => c.join(" ")).join("\n"));
      };
    }, { open: true }],
  ])("startup error: %s", async (_l, expected, start, trigger, opts) => {
    const s = start();
    const err = expect(s.promise).rejects.toMatchObject(expected);
    if (opts?.open) s.socket.open();
    const verify = await trigger(s.socket, s.ctl);
    await err;
    if (typeof verify === "function") verify();
    if (s.events) noKey(s.events);
    if (opts?.term) expect(s.socket.terminated).toBe(true);
  });

  it("backpressure, probe success, and surrogate-safe OpenAI startup caps", async () => {
    const bp = await ready();
    bp.socket.bufferedAmount = 1024 * 1024 + 1;
    bp.conn.sendAudio(pcm(32));
    expect(bp.events).toContainEqual(oc({ type: "error", code: "voice_live_backpressure" }));
    await bp.conn.closed;

    const pOk = probeVoiceLive(cfg("vertex"));
    const pSock = net.sockets.at(-1)!;
    pSock.open();
    pSock.receive({ setupComplete: {} });
    await pOk;
    eq([pSock.readyState, pSock.sent.length, "setup" in pSock.sent[0]!], [3, 1, true]);

    const hist = Array.from({ length: 24 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant", text: `turn-${i}: ${"中文😀".repeat(500)}`,
    }));
    const cap = begin("openai", "gpt-live-1.1", { instructions: `人设：${"规则😀".repeat(2500)}`, history: [...hist, { role: "user", text: "  " }] });
    cap.socket.open();
    const start = cap.socket.sent[0]!;
    const seeded = start.session.input as Array<{ content: Array<{ text: string }> }>;
    const seededBytes = seeded.reduce((n, x) => n + Buffer.byteLength(x.content[0]!.text), 0);
    eq([seeded.length > 0 && seeded.length < 24, /^turn-23:/.test(seeded.at(-1)?.content[0]?.text ?? ""), seededBytes < 18 * 1024], [true, true, true]);
    hasAll(start.session.instructions, ["Delegation policy:", "Delegate to the backend when:"]);
    expect(start.session.instructions).not.toContain("<|SpawnThinking|>");
    expect(Buffer.byteLength(start.session.instructions)).toBeLessThan(28 * 1024);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(js(start))).toBe(false);
    cap.socket.receive({ type: "session.started", session: { id: "bounded" } });
    await closeC(await cap.promise);
  });

  it("flushes transcripts on interruption and before delegation, retries delayed ASR, relaxes intra-turn pause, and keeps working state accurate", async () => {
    let epoch = 1;
    const s = await ready("openai", "gpt-live-1.2", {
      liveMode: "video",
      viewEpoch: () => epoch,
      instructions: "Base persona\n\n## Live Voice & Backend Delegation\nKeep it concise.",
    });
    // De-duplicated instructions should not repeat surface speech-brevity rules when already provided,
    // while keeping adapter interruption and verified-result rules intact.
    const sentInstr = String(s.socket.sent[0]!.session.instructions);
    expect(sentInstr).toContain("Stop speaking when interrupted. Interruptions and hanging up do not cancel backend tasks. Report an action as complete only after Kulo returns a verified result.");
    expect(sentInstr).not.toContain("Keep spoken replies brief.");

    // 1. Interruption immediately finalizes pending assistant visual description.
    s.socket.receive({ type: "session.output_audio.delta", delta: pcm(2400) });
    s.socket.receive({ type: "session.output_transcript.delta", delta: "画面里是部署脚本", start_ms: 100, end_ms: 400 });
    inDelta(s.socket, "等一下", 450, 650);
    expect(s.events).toContainEqual(oc({ type: "transcript", role: "assistant", text: "画面里是部署脚本", final: true }));
    expect(s.events).toContainEqual({ type: "interrupted" });

    // 2. Intra-turn pause up to 2800ms merges consecutive segments and flushes both assistant & user before delegation.
    s.socket.receive({ type: "session.output_transcript.delta", delta: "看到报错日志了", start_ms: 4200, end_ms: 4500 });
    inDelta(s.socket, "帮我查一下", 5000, 5300);
    inDelta(s.socket, "那个上周的报告", 7600, 7900); // 2300ms intra-turn pause (<= 2800ms)
    const countBefore = s.events.length;
    delEvt(s.socket, "d-pause", 8100);
    await vi.advanceTimersByTimeAsync(150);
    const flushedAfter = s.events.slice(countBefore);
    expect(flushedAfter).toContainEqual(oc({ type: "transcript", role: "assistant", text: "看到报错日志了", final: true }));
    expect(flushedAfter).toContainEqual(oc({ type: "transcript", role: "user", text: expect.stringContaining("那个上周的报告"), final: true }));
    expect(s.delegated).toHaveBeenCalledWith({ id: "d-pause", text: "帮我查一下那个上周的报告", viewEpoch: 1 });
    expect(s.events.at(-1)).toEqual({ type: "state", state: "working" });

    // 3. Interim final=false updates do NOT flip state out of "working"; only final=true does.
    s.conn.sendTaskResult("d-pause", "Capturing frame", false);
    s.conn.sendTaskResult("d-pause", "请求已提交", false);
    expect(s.events.filter((e) => e.type === "state").at(-1)).toEqual({ type: "state", state: "working" });
    s.conn.sendTaskResult("d-pause", "查到了最终结果", true);
    match(s.socket.sent.at(-1), { type: "session.commentary.append", delegation_id: "d-pause", content: "查到了最终结果" });
    expect(s.events.filter((e) => e.type === "state").at(-1)).toEqual({ type: "state", state: "listening" });

    // 4. Delayed ASR delta arriving after 150ms is captured by the +200ms retry.
    delEvt(s.socket, "d-late", 10_000);
    await vi.advanceTimersByTimeAsync(150);
    expect(s.delegated).toHaveBeenCalledTimes(1);
    inDelta(s.socket, "帮我查一下明天北京天气", 9700, 9950);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.delegated).toHaveBeenCalledTimes(2);
    expect(s.delegated).toHaveBeenLastCalledWith({ id: "d-late", text: "帮我查一下明天北京天气", viewEpoch: 1 });

    // 5. Silent final dismissal sends thinking.append AND returns state from "working" to "listening".
    s.conn.sendTaskResult("d-late", "Cancelled by caller", true, { silent: true });
    match(s.socket.sent.at(-1), { type: "session.thinking.append", delegation_id: "d-late", content: "Cancelled by caller" });
    expect(s.events.filter((e) => e.type === "state").at(-1)).toEqual({ type: "state", state: "listening" });

    // 6. Non-visual request survives a viewEpoch change, while visual request is still rejected.
    inDelta(s.socket, "帮我查一下明天上海天气", 12_000, 12_200);
    epoch = 2;
    delEvt(s.socket, "d-nonvis-epoch", 12_300);
    await vi.advanceTimersByTimeAsync(150);
    expect(s.delegated).toHaveBeenCalledTimes(3);
    expect(s.delegated).toHaveBeenLastCalledWith({ id: "d-nonvis-epoch", text: "帮我查一下明天上海天气", viewEpoch: 2 });
    s.conn.sendTaskResult("d-nonvis-epoch", "晴天", true);

    await closeC(s.conn);
  });
});

function cv(items: Array<{ kind?: string, role?: "user" | "assistant", text: string, speaker?: "user" | "assistant" }>): ContextView {
  return {
    entries: items.map((x, i) => ({ id: i + 1, kind: x.kind ?? "pi.user", data: { callId: "prev", role: x.speaker, text: x.text, createdAt: 1 } })),
    contributions: items.map((x) => [{ role: x.role ?? "user", content: x.text, timestamp: 1 }]),
    messages: [],
  } as unknown as ContextView;
}

function ctxFx(o: { enabled?: boolean, privateOnly?: boolean, project?: boolean, oversized?: boolean } = {}) {
  const render = vi.fn(async () => "r-rule");
  const big = (s: string) => (o.oversized ? s.repeat(20000) : "");
  const sections = [
    { key: "kulo_orchestrator", render },
    ...Object.entries({ kulo_soul: `id-k${big("身😀")}`, kulo_preferences: `pref-l${big("关😀")}`, kulo_recent_work: "p-light" })
      .map(([key, text]) => ({ key, render: vi.fn(async () => text) })),
  ];
  const cid = o.project ? 77 : ROOT_CONVERSATION_ID;
  const conversation = {
    id: cid, agent: vi.fn(async () => ({ sections })),
    context: vi.fn(async () => cv([{ text: "h0" }, { kind: "kulo.voice.transcript", text: "v0", speaker: "user" }])),
  } as unknown as Conversation;
  const state = {
    conversationToTicket: {}, conversationToSubagent: {}, conversationToTopic: { [cid]: "t1" },
    topics: { t1: { id: "t1", conversationId: cid, ...(o.project ? { projectId: "p1" } : {}) } }, tickets: {},
  } as unknown as KuloDurableState;
  const builtinMemoryRecall = o.enabled
    ? (input: { conversationId: number; projectId?: string; query: string }) => memory.execute(input)
    : undefined;
  const options = { conversation, harness: {} as Harness, state, builtinMemoryRecall, agentName: "Kulo", redact: (t: string) => t.replaceAll("sec-c", "[redacted]") };
  return { render, run: () => createVoiceContext(options, BG) };
}

describe("Live context and hidden speech history", () => {
  beforeEach(() => {
    memory.execute.mockReset();
    memory.execute.mockResolvedValue({ privateText: "- [2025-01-01] warm", sharedText: "" });
  });

  it("reuses persona without Router tools, scopes recall, handles failures, bounds redaction", async () => {
    const off = ctxFx();
    const r0 = await off.run();
    hasAll(r0.instructions, ["id-k", "pref-l", "p-light", "Long-term memory and history search are unavailable"]);
    eq([off.render.mock.calls.length, memory.execute.mock.calls.length, r0.history.at(-1), r0.messageIds], [0, 0, { role: "user", text: "v0" }, [1, 2]]);
    expect(r0.instructions).not.toContain("r-rule");

    memory.execute.mockResolvedValue({ privateText: "- [2025-01-01] warm", sharedText: "- [2025-01-02] proj-note" });
    const proj = await ctxFx({ enabled: true, project: true }).run();
    expect(memory.execute).toHaveBeenCalledOnce();
    expect(memory.execute).toHaveBeenCalledWith(oc({ conversationId: 77, projectId: "p1" }));
    hasAll(proj.instructions, ["warm", "proj-note", "Keep private SOUL.md and personal memory out of delegated tasks"]);

    memory.execute.mockRejectedValue(new Error("store unavailable"));
    const fail = await ctxFx({ enabled: true }).run();
    hasAll(fail.instructions, ["pref-l", "Startup recall failed", "History search status is unknown"]);
    expect(fail.instructions).not.toMatch(/warm|store unavailable|No notes loaded|no matching historical notes/);

    memory.execute.mockResolvedValue({ privateText: `sec-c${"记忆😀".repeat(20000)}`, sharedText: "" });
    const big = await ctxFx({ enabled: true, oversized: true }).run();
    expect(Buffer.byteLength(big.instructions)).toBeLessThan(48 * 1024);
    hasAll(big.instructions, ["[redacted]", "Content truncated"]);
    expect(big.instructions).not.toMatch(/sec-c|\uFFFD/);
  });

  it("filters hidden speech history, caps size safely, honors edits, strips worker metadata", () => {
    const vh = (items: Parameters<typeof cv>[0]) => voiceHistory(cv(items), (t) => t);
    const tx = (text: string, speaker: "user" | "assistant") => ({ kind: "kulo.voice.transcript", text, speaker });
    const row = (kind: string, role: "user" | "assistant", text: string) => ({ kind, role, text });

    eq(vh([
      { kind: "pi.compaction", text: "sum" }, { text: "c1" }, tx("v1", "user"), tx("v2", "assistant"),
      { kind: "kulo.voice.delegation", text: "d" }, { kind: "kulo.memory-context", text: "m" },
    ]), [{ role: "user", text: "sum" }, { role: "user", text: "c1" }, { role: "user", text: "v1" }, { role: "assistant", text: "v2" }]);

    eq(vh([{ text: "r" }]), [{ role: "user", text: "r" }]);
    const cap = vh(Array.from({ length: 50 }, (_, i) => ({ text: `${i}: ${"多字节😀".repeat(1500)}` })));
    const capBytes = cap.reduce((s, x) => s + Buffer.byteLength(x.text), 0);
    eq([cap.length <= 24, /^49:/.test(cap.at(-1)?.text ?? ""), capBytes <= 32 * 1024], [true, true, true]);
    expect(js(cap)).not.toContain("\uFFFD");

    const base = cv([tx("del", "user"), tx("old", "assistant")]);
    const edited = { ...base, contributions: [[], [{ role: "user" as const, content: "[KULO_VOICE_CONTEXT: Kulo在通话中说]\nrev", timestamp: 1 }]] };
    eq(voiceHistory(edited, (t) => t), [{ role: "assistant", text: "rev" }]);

    const srcMeta = '\n\n[KULO_MESSAGE_SOURCE]\n{"targetDeviceId":"local"}\n\n[KULO_AGENT_ASSIGNMENT]\n{"version":1,"targets":[]}\nAuthoritative Agent assignment constraint.';
    eq(vh([
      row("kulo.worker_recovery", "user", "r"), row("pi.assistant", "assistant", "chk"),
      row("kulo.worker_relay", "user", "Overflow Handoff Report"), row("pi.assistant", "assistant", "done"),
      row("kulo.worker_watchdog", "user", "wd"), row("pi.assistant", "assistant", "[WATCHDOG_OK]"),
      row("kulo.user", "user", `sched${srcMeta}`), row("pi.assistant", "assistant", "3pm"),
    ]), [{ role: "assistant", text: "done" }, { role: "user", text: "sched" }, { role: "assistant", text: "3pm" }]);
  });
});
