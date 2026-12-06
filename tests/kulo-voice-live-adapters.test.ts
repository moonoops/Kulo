import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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
    default: class MockWebSocket extends EE {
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
      receive(msg: unknown) {
        this.emit("message", Buffer.from(typeof msg === "string" ? msg : JSON.stringify(msg)));
      }
      send(data: string, cb?: (e?: Error) => void) {
        const msg = JSON.parse(data);
        this.sent.push(msg);
        cb?.();
        if (msg.type === "session.close" && net.finalize) queueMicrotask(() => this.receive({ type: "session.closed" }));
      }
      close(code = 1000) {
        this.readyState = 3;
        this.emit("close", code, Buffer.alloc(0));
      }
      terminate() {
        this.terminated = true;
        this.readyState = 3;
        this.emit("close", 1006, Buffer.alloc(0));
      }
    },
  };
});

vi.mock("../packages/hub/src/hindsight.js", async (load) => ({
  ...(await load<typeof import("../packages/hub/src/hindsight.js")>()),
  executeHindsightTool: memory.execute,
}));

const KEY = "fixture-private-key";
const NO_PROXY = {
  http_proxy: "", HTTP_PROXY: "", https_proxy: "", HTTPS_PROXY: "",
  all_proxy: "", ALL_PROXY: "", no_proxy: "", NO_PROXY: "",
};
const pcm = (n: number) => Buffer.alloc(n).toString("base64");
const cfg = (p: VoiceLiveConfig["provider"] = "openai", m = p === "openai" ? "gpt-live-1" : "gemini-3.8-live"): VoiceLiveConfig => ({
  provider: p, modelId: m, voice: p === "openai" ? "marin" : "Kore", apiKey: KEY,
});
const closeConn = async (c: VoiceLiveConnection) => {
  c.close();
  await c.closed;
};
const hasAll = (text: string, parts: string[]) => {
  for (const p of parts) expect(text).toContain(p);
};
const inDelta = (s: Sock, delta: string, start_ms: number, end_ms: number) =>
  s.receive({ type: "session.input_transcript.delta", delta, start_ms, end_ms });
const delEvt = (s: Sock, id: string, offset_ms: number) =>
  s.receive({ type: "session.delegation.created", offset_ms, delegation: { id, target: "client", type: "delegation" } });
const gToolCall = (id: string, request: string) => ({
  toolCall: { functionCalls: [{ id, name: "delegate_to_kulo", args: { request } }] },
});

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

describe("Live voice provider adapters", () => {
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

  it("handshakes OpenAI GPT-Live, projectless Vertex Key, and proxied Gemini", async () => {
    const oa = begin("openai", undefined, { history: [{ role: "user", text: "继续报表" }, { role: "assistant", text: "整理中" }] });
    let resolved = false;
    void oa.promise.then(() => (resolved = true));
    oa.socket.open();
    await Promise.resolve();
    expect([resolved, oa.socket.url, oa.socket.options.headers]).toEqual([
      false, "wss://api.openai.com/v1/live/sessions", { Authorization: `Bearer ${KEY}` },
    ]);
    expect(oa.socket.sent[0]).toMatchObject({
      type: "session.start",
      session: {
        model: "gpt-live-1", store: false, delegation: { type: "client" },
        audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } },
        input: [{ role: "user", content: [{ type: "input_text", text: "继续报表" }] }, { role: "assistant", content: [{ type: "output_text", text: "整理中" }] }],
      },
    });
    oa.socket.receive({ type: "session.started", session: { id: "live-1" } });
    const oaConn = await oa.promise;
    expect([oaConn.inputSampleRate, oa.events.at(-1)]).toEqual([24000, { type: "state", state: "listening" }]);
    await closeConn(oaConn);

    const vx = await ready("vertex", "gemini-live-2.5-flash-native-audio");
    expect([vx.socket.url, vx.socket.options.headers, vx.conn.inputSampleRate]).toEqual([
      "wss://aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent",
      { "x-goog-api-key": KEY }, 16000,
    ]);
    expect(vx.socket.sent[0]).toMatchObject({
      setup: {
        model: "publishers/google/models/gemini-live-2.5-flash-native-audio",
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } } },
        inputAudioTranscription: {}, outputAudioTranscription: {},
      },
    });
    expect(JSON.stringify(vx.socket.sent)).not.toMatch(/projects\/|locations\/|fixture-private-key/);
    await closeConn(vx.conn);

    stubEnv({ HTTPS_PROXY: "http://127.0.0.1:8080" });
    const gm = await ready("gemini");
    expect(gm.socket.url).toBe(`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${KEY}`);
    expect(gm.socket.options.agent).toMatchObject({ proxy: new URL("http://127.0.0.1:8080") });
    gm.conn.sendAudio(pcm(320));
    expect(gm.socket.sent.at(-1)).toEqual({ realtimeInput: { audio: { data: pcm(320), mimeType: "audio/pcm;rate=16000" } } });
    await closeConn(gm.conn);
  });

  it("validates inputs and handles OpenAI audio, transcripts, delegations, and notifications", async () => {
    await expect(openVoiceLive({ ...cfg(), apiKey: "k\r\nx", onEvent: vi.fn(), onDelegate: vi.fn() })).rejects.toMatchObject({ code: "voice_live_missing_credential" });
    await expect(openVoiceLive({ ...cfg(), modelId: "gpt-live-1?key=x", onEvent: vi.fn(), onDelegate: vi.fn() })).rejects.toMatchObject({ code: "voice_live_invalid_model" });
    expect(net.sockets).toHaveLength(0);

    const { socket, events, conn, delegated } = await ready();
    const n0 = socket.sent.length;
    expect(() => conn.sendAudio("not base64!")).toThrow("实时音频格式无效");
    expect(() => conn.sendAudio(pcm(3))).toThrow("完整的 PCM16");
    expect(socket.sent).toHaveLength(n0);

    socket.receive({ type: "session.output_audio.delta", delta: pcm(2400) });
    inDelta(socket, "请搜索", 1000, 1300);
    socket.receive({ type: "session.output_transcript.delta", delta: "好的", start_ms: 1250, end_ms: 1400 });
    inDelta(socket, "并生成报表", 1300, 1800);
    expect(events).toContainEqual({ type: "interrupted" });
    expect(events.find((e) => e.type === "audio")).toMatchObject({ sampleRate: 24000 });
    const user = events.filter((e) => e.type === "transcript" && e.role === "user");
    expect([user.length, user[1]]).toEqual([2, expect.objectContaining({ id: (user[0] as { id: string }).id, text: "请搜索并生成报表", final: false })]);

    delEvt(socket, "del_1", 1800);
    delEvt(socket, "del_1", 1800);
    await vi.advanceTimersByTimeAsync(150);
    expect(delegated).toHaveBeenCalledExactlyOnceWith({ id: "del_1", text: "请搜索并生成报表" });
    conn.sendTaskResult("del_1", "执行中", false);
    expect(socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: "del_1", content: "执行中" });
    const big = "报表已生成。".repeat(100);
    const b0 = socket.sent.length;
    conn.sendTaskResult("del_1", big);
    const chunks = socket.sent.slice(b0);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.type === "session.commentary.append" && c.delegation_id === "del_1" && Buffer.byteLength(c.content) <= 450)).toBe(true);
    expect(chunks.map((c) => c.content).join("")).toBe(big);
    expect(() => conn.sendTaskResult("unknown", "结果")).toThrow("任务标识无效");
    conn.sendNotification("工单 A 完成。", true);
    expect(socket.sent.at(-1)).toMatchObject({ type: "session.commentary.append", delegation_id: null, content: "工单 A 完成。" });
    conn.sendContext("工单 B 执行中。");
    expect(socket.sent.at(-1)).toMatchObject({ type: "session.thinking.append", delegation_id: null });
    await closeConn(conn);
    expect(events).toContainEqual(expect.objectContaining({ type: "transcript", role: "user", text: "请搜索并生成报表", final: true }));

    const t = await ready();
    inDelta(t.socket, "产品 A", 100, 900);
    delEvt(t.socket, "del_A", 1000);
    inDelta(t.socket, "报告 B", 1100, 1900);
    await vi.advanceTimersByTimeAsync(150);
    expect(t.delegated).toHaveBeenNthCalledWith(1, { id: "del_A", text: "产品 A" });
    delEvt(t.socket, "del_B", 2000);
    await vi.advanceTimersByTimeAsync(150);
    expect(t.delegated).toHaveBeenNthCalledWith(2, { id: "del_B", text: "报告 B" });
    await closeConn(t.conn);
  });

  it.each([
    ["gemini-3.8-live", "fc_1", "生成报表", false],
    ["gemini-4-live", "fc_g4", "查询日程", true],
  ] as const)("uses nonblocking Gemini responses for %s", async (model, id, text, checkAudio) => {
    const { socket, conn, delegated, events } = await ready("gemini", model);
    expect(socket.sent[0]!.setup).toMatchObject({
      model: `models/${model}`,
      tools: [{ functionDeclarations: [{ name: "delegate_to_kulo", behavior: "NON_BLOCKING" }] }],
    });
    if (checkAudio) {
      socket.receive({
        serverContent: { modelTurn: { parts: [{ thought: true, text: "reasoning" }, { inlineData: { mimeType: "audio/pcm; rate=24000", data: pcm(640) } }] } },
      });
      expect(events).toContainEqual(expect.objectContaining({ type: "audio", sampleRate: 24000 }));
    }
    const call = gToolCall(id, text);
    socket.receive(call);
    socket.receive(call);
    await Promise.resolve();
    expect(delegated).toHaveBeenCalledExactlyOnceWith({ id, text });
    conn.sendTaskResult(id, "执行中", false);
    expect(socket.sent.at(-1)).toMatchObject({
      toolResponse: { functionResponses: [{ id, name: "delegate_to_kulo", response: { output: "执行中", status: "running" }, scheduling: "SILENT", willContinue: true }] },
    });
    conn.sendTaskResult(id, "完成", true);
    expect(socket.sent.at(-1)).toMatchObject({ toolResponse: { functionResponses: [{ id, scheduling: "WHEN_IDLE", willContinue: false }] } });
    await closeConn(conn);
  });

  it("handles sync Gemini 3.1 interruption, Vertex 403 redaction, and GoAway resumption", async () => {
    const s = await ready("gemini", "gemini-3.1-flash-live-preview");
    expect(s.socket.sent[0]!.setup.tools[0].functionDeclarations[0]).not.toHaveProperty("behavior");
    s.socket.receive(gToolCall("fc_sync", "生成报表"));
    await Promise.resolve();
    s.conn.sendTaskResult("fc_sync", "已建立", false);
    expect(s.socket.sent.at(-1)).toMatchObject({ toolResponse: { functionResponses: [{ response: { status: "running" } }] } });
    expect(s.socket.sent.at(-1)!.toolResponse.functionResponses[0]).not.toHaveProperty("willContinue");
    s.socket.receive({ toolCallCancellation: { ids: ["fc_sync"] }, serverContent: { interrupted: true } });
    s.conn.sendTaskResult("fc_sync", "已完成", true);
    expect(s.socket.sent.at(-1)).toMatchObject({ clientContent: { turnComplete: true } });
    expect([s.delegated.mock.calls.length, s.events]).toEqual([1, expect.arrayContaining([{ type: "interrupted" }])]);
    await closeConn(s.conn);

    const vx = await ready("vertex");
    vx.socket.receive({ serverContent: { inputTranscription: { text: "你好" }, outputTranscription: { text: "我在" }, turnComplete: true } });
    expect(vx.events).toContainEqual(expect.objectContaining({ type: "transcript", role: "user", text: "你好", final: true }));
    vx.socket.receive({ error: { code: 403, message: `Denied ${KEY} https://aiplatform.googleapis.com?key=${KEY}` } });
    expect(vx.events).toContainEqual({ type: "error", code: "voice_live_auth_failed", message: "语音服务拒绝了 API Key 或当前模型权限。" });
    expect(JSON.stringify(vx.events)).not.toContain(KEY);
    await vx.conn.closed;

    const go = await ready("gemini");
    go.socket.receive({ sessionResumptionUpdate: { resumable: true, newHandle: "res-1" } });
    go.socket.receive({ goAway: { timeLeft: "10s" } });
    expect(go.events).toContainEqual({ type: "state", state: "reconnecting" });
    const next = net.sockets.at(-1)!;
    expect(next).not.toBe(go.socket);
    go.conn.sendNotification("报表完成。", true);
    next.open();
    expect([next.sent.length, next.sent[0]]).toEqual([1, expect.objectContaining({ setup: expect.objectContaining({ sessionResumption: { handle: "res-1" } }) })]);
    next.receive({ setupComplete: {} });
    expect(next.sent.at(-1)).toMatchObject({ clientContent: { turns: [{ parts: [{ text: "[Kulo task update]\n报表完成。" }] }], turnComplete: true } });
    expect(go.events.at(-1)).toEqual({ type: "state", state: "listening" });
    await closeConn(go.conn);
  });

  it.each([
    ["abort", { code: "voice_live_cancelled" }, async () => {
      const ctl = new AbortController();
      const s = begin("openai", undefined, { signal: ctl.signal });
      const err = expect(s.promise).rejects.toMatchObject({ code: "voice_live_cancelled" });
      ctl.abort();
      await err;
      expect(s.socket.terminated).toBe(true);
    }],
    ["invalid JSON", { code: "voice_live_invalid_response" }, async () => {
      const s = begin("gemini");
      const err = expect(s.promise).rejects.toMatchObject({ code: "voice_live_invalid_response" });
      s.socket.open();
      s.socket.receive("not JSON");
      await err;
    }],
    ["pre-start close", { code: "voice_live_startup_closed" }, async () => {
      const s = begin();
      const err = expect(s.promise).rejects.toMatchObject({ code: "voice_live_startup_closed" });
      s.socket.open();
      s.socket.receive({ type: "session.closed" });
      await err;
      expect(s.socket.terminated).toBe(true);
    }],
    ["probe timeout", { code: "voice_live_timeout" }, async () => {
      const err = expect(probeVoiceLive(cfg("vertex"), { timeoutMs: 100 })).rejects.toMatchObject({ code: "voice_live_timeout" });
      const sock = net.sockets.at(-1)!;
      sock.open();
      await vi.advanceTimersByTimeAsync(101);
      await err;
      expect(sock.terminated).toBe(true);
    }],
    ["vertex HTTP 400", { code: "voice_vertex_key_unsupported" }, async () => {
      const s = begin("vertex");
      const err = expect(s.promise).rejects.toMatchObject({ code: "voice_vertex_key_unsupported", httpStatus: 400 });
      const res = Object.assign(new EventEmitter(), { statusCode: 400, resume: vi.fn() });
      s.socket.emit("unexpected-response", {}, res);
      res.emit("data", Buffer.from(JSON.stringify({ error: { message: `API keys unsupported: ${KEY}` } })));
      res.emit("end");
      await err;
      expect(JSON.stringify(s.events)).not.toContain(KEY);
      expect([res.resume.mock.calls.length, s.socket.terminated]).toEqual([1, true]);
    }],
    ["context limit", { code: "voice_live_context_too_large" }, async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const s = begin("openai", "gpt-live-1.1");
      const err = expect(s.promise).rejects.toMatchObject({ code: "voice_live_context_too_large" });
      s.socket.open();
      s.socket.receive({ type: "error", error: { type: "invalid_request_error", code: "invalid_value", param: "session.input", message: `Exceeds 8192 tokens for ${KEY}` } });
      await err;
      expect(warn).toHaveBeenCalled();
      expect(warn.mock.calls.map((c) => c.join(" ")).join("\n")).not.toContain(KEY);
    }],
  ])("handles startup error: %s", async (_label, _expected, run) => {
    await run();
  });

  it("handles backpressure, probe success, and surrogate-safe OpenAI startup caps", async () => {
    const bp = await ready();
    bp.socket.bufferedAmount = 1024 * 1024 + 1;
    bp.conn.sendAudio(pcm(32));
    expect(bp.events).toContainEqual(expect.objectContaining({ type: "error", code: "voice_live_backpressure" }));
    await bp.conn.closed;

    const pOk = probeVoiceLive(cfg("vertex"));
    const pSock = net.sockets.at(-1)!;
    pSock.open();
    pSock.receive({ setupComplete: {} });
    await pOk;
    expect([pSock.readyState, pSock.sent.length, "setup" in pSock.sent[0]!]).toEqual([3, 1, true]);

    const hist = Array.from({ length: 24 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `turn-${i}: ${"中文会话😀".repeat(400)}`,
    }));
    const cap = begin("openai", "gpt-live-1.1", { instructions: `人设：${"规则😀".repeat(2500)}`, history: [...hist, { role: "user", text: "  " }] });
    cap.socket.open();
    const start = cap.socket.sent[0]!;
    const seeded = start.session.input as Array<{ content: Array<{ text: string }> }>;
    expect(seeded.length > 0 && seeded.length < 24).toBe(true);
    expect(seeded.at(-1)?.content[0]?.text).toMatch(/^turn-23:/);
    expect(seeded.reduce((n, x) => n + Buffer.byteLength(x.content[0]!.text), 0)).toBeLessThan(18 * 1024);
    hasAll(start.session.instructions, ["Delegation policy:", "Delegate to the backend when:"]);
    expect(start.session.instructions).not.toContain("<|SpawnThinking|>");
    expect(Buffer.byteLength(start.session.instructions)).toBeLessThan(28 * 1024);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(JSON.stringify(start))).toBe(false);
    cap.socket.receive({ type: "session.started", session: { id: "bounded" } });
    await closeConn(await cap.promise);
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
  const render = vi.fn(async () => "后端 Router 规则");
  const sections = [
    { key: "kulo_orchestrator", render },
    { key: "kulo_identity", render: vi.fn(async () => `身份：Kulo${o.oversized ? "身😀".repeat(20000) : ""}`) },
    { key: "kulo_relationship", render: vi.fn(async () => `用户小林${o.oversized ? "关😀".repeat(20000) : ""}`) },
    { key: "kulo_recent_work", render: vi.fn(async () => "项目：灯光改造") },
  ];
  const cid = o.project ? 77 : ROOT_CONVERSATION_ID;
  const conversation = {
    id: cid, agent: vi.fn(async () => ({ sections })),
    context: vi.fn(async () => cv([{ text: "普通历史" }, { kind: "kulo.voice.transcript", text: "口头偏好", speaker: "user" }])),
  } as unknown as Conversation;
  const state = {
    conversationToTicket: {}, conversationToSubagent: {}, conversationToTopic: { [cid]: "t1" },
    topics: { t1: { id: "t1", conversationId: cid, ...(o.project ? { projectId: "lighting-project" } : {}) } }, tickets: {},
  } as unknown as KuloDurableState;
  const settings = resolveHubConfig({ memory: { enabled: Boolean(o.enabled), ...(o.privateOnly ? { accessMode: "private-only" } : {}) } });
  return {
    render,
    options: { conversation, harness: {} as Harness, state, memory: settings.memory, agentName: "Kulo", redact: (t: string) => t.replaceAll("sensitive-canary", "[redacted]") },
  };
}

describe("Live conversational context and hidden speech history", () => {
  beforeEach(() => {
    memory.execute.mockReset();
    memory.execute.mockResolvedValue({ text: JSON.stringify({ results: [{ text: "偏好暖色灯光。" }] }) });
  });

  it("reuses persona without Router tools, scopes memory recall, handles failures, and bounds redaction", async () => {
    const off = ctxFx();
    const r0 = await createVoiceContext(off.options, BACKGROUND_CONTEXT);
    hasAll(r0.instructions, ["身份：Kulo", "用户小林", "项目：灯光改造", "Long-term memory (Hindsight) is currently disabled"]);
    expect([off.render.mock.calls.length, memory.execute.mock.calls.length]).toEqual([0, 0]);
    expect(r0.instructions).not.toContain("后端 Router 规则");
    expect([r0.history.at(-1), r0.messageIds]).toEqual([{ role: "user", text: "口头偏好" }, [1, 2]]);

    const proj = await createVoiceContext(ctxFx({ enabled: true, project: true }).options, BACKGROUND_CONTEXT);
    expect(memory.execute).toHaveBeenCalledTimes(2);
    expect(memory.execute).toHaveBeenCalledWith(expect.objectContaining({
      bank: "private", toolName: "hindsight_recall",
      caller: expect.objectContaining({ role: "router", conversationId: "77", projectId: "lighting-project" }),
      args: expect.objectContaining({ scope: "global" }),
    }));
    expect(memory.execute).toHaveBeenCalledWith(expect.objectContaining({
      bank: "shared", toolName: "hindsight_recall",
      caller: expect.objectContaining({ role: "router", projectId: "lighting-project" }),
      args: expect.objectContaining({ scope: "project" }), signal: expect.any(AbortSignal),
    }));
    hasAll(proj.instructions, ["偏好暖色灯光", "Keep private Identity Agreement, Working Relationship, and personal memory out of delegated Worker tasks"]);

    memory.execute.mockClear();
    await createVoiceContext(ctxFx({ enabled: true, privateOnly: true }).options, BACKGROUND_CONTEXT);
    expect(memory.execute).toHaveBeenCalledOnce();
    expect(memory.execute.mock.calls[0]![0]).toMatchObject({ bank: "private", caller: { role: "router" } });

    memory.execute.mockResolvedValue({ isError: true, text: JSON.stringify({ code: "ISOLATION_UNVERIFIED" }) });
    const fail = await createVoiceContext(ctxFx({ enabled: true }).options, BACKGROUND_CONTEXT);
    hasAll(fail.instructions, ["用户小林", "did not complete on call startup", "delegate to the Kulo backend first"]);
    expect(fail.instructions).not.toContain("偏好暖色灯光");

    memory.execute.mockResolvedValue({ text: JSON.stringify({ results: [{ text: `sensitive-canary${"记忆😀".repeat(20000)}` }] }) });
    const big = await createVoiceContext(ctxFx({ enabled: true, oversized: true }).options, BACKGROUND_CONTEXT);
    expect(Buffer.byteLength(big.instructions)).toBeLessThan(48 * 1024);
    hasAll(big.instructions, ["[redacted]", "Content truncated"]);
    expect(big.instructions).not.toMatch(/sensitive-canary|\uFFFD/);
  });

  it("filters hidden speech history, caps size safely, honors edits, and strips internal worker metadata", () => {
    const mixed = cv([
      { kind: "pi.compaction", text: "摘要：装修。" }, { text: "普通聊天" },
      { kind: "kulo.voice.transcript", text: "喜欢自然光。", speaker: "user" },
      { kind: "kulo.voice.transcript", text: "记下了。", speaker: "assistant" },
      { kind: "kulo.voice.delegation", text: "内部派单" }, { kind: "kulo.memory-context", text: "过时记忆" },
    ]);
    expect(voiceHistory(mixed, (t) => t)).toEqual([
      { role: "user", text: "摘要：装修。" }, { role: "user", text: "普通聊天" },
      { role: "user", text: "喜欢自然光。" }, { role: "assistant", text: "记下了。" },
    ]);

    expect(voiceHistory(cv([{ text: "reset 后" }]), (t) => t)).toEqual([{ role: "user", text: "reset 后" }]);
    const cap = voiceHistory(cv(Array.from({ length: 50 }, (_, i) => ({ text: `${i}: ${"多字节😀".repeat(1500)}` }))), (t) => t);
    expect([cap.length <= 24, /^49:/.test(cap.at(-1)?.text ?? ""), cap.reduce((s, x) => s + Buffer.byteLength(x.text), 0) <= 32 * 1024]).toEqual([true, true, true]);
    expect(JSON.stringify(cap)).not.toContain("\uFFFD");

    const base = cv([
      { kind: "kulo.voice.transcript", text: "已删除", speaker: "user" },
      { kind: "kulo.voice.transcript", text: "旧文字", speaker: "assistant" },
    ]);
    const edited = { ...base, contributions: [[], [{ role: "user" as const, content: "[KULO_VOICE_CONTEXT: Kulo在通话中说]\n修订文字", timestamp: 1 }]] };
    expect(voiceHistory(edited, (t) => t)).toEqual([{ role: "assistant", text: "修订文字" }]);

    const internal = cv([
      { kind: "kulo.worker_recovery", role: "user", text: "恢复" },
      { kind: "pi.assistant", role: "assistant", text: "自检" },
      { kind: "kulo.worker_relay", role: "user", text: "Overflow Handoff Report" },
      { kind: "pi.assistant", role: "assistant", text: "后台任务已完成。" },
      { kind: "kulo.worker_watchdog", role: "user", text: "看门狗" },
      { kind: "pi.assistant", role: "assistant", text: "[WATCHDOG_OK]" },
      { kind: "kulo.user", role: "user", text: "看今天日程\n\n[KULO_MESSAGE_SOURCE]\n{\"targetDeviceId\":\"local\"}\n\n[KULO_AGENT_ASSIGNMENT]\n{\"version\":1,\"targets\":[]}\nAuthoritative Agent assignment constraint." },
      { kind: "pi.assistant", role: "assistant", text: "下午三点评审会。" },
    ]);
    expect(voiceHistory(internal, (t) => t)).toEqual([
      { role: "assistant", text: "后台任务已完成。" }, { role: "user", text: "看今天日程" }, { role: "assistant", text: "下午三点评审会。" },
    ]);
  });
});
