import { EventEmitter } from "node:events";
import http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultVoicesForAdapter, inferModelPurpose, type VoiceCallEvent } from "@kulo/protocol";
import { KuloVoiceCalls, type VoiceCallConfiguration, type KuloVoiceCallsOptions } from "../packages/hub/src/voice-calls.js";
import { LiveMeter, voiceSpeechEagerness } from "../packages/hub/src/voice-live-session.js";
import { exchangeLiveOffer, monitorLiveSocket, supportsLiveVideo, validVideoOffer } from "../packages/hub/src/voice-webrtc.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv } from "./helpers/temp-env.js";

const offer = [
  "v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "m=video 9 UDP/TLS/RTP/SAVPF 97",
  "a=sendonly", "a=rtpmap:97 H264/90000", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "",
].join("\r\n");
const answer = offer.replace("sendonly", "recvonly");
const config = { provider: "openai", modelId: "gpt-live-1.2", apiKey: "synthetic-rtc", voice: "bailin" } as const;
const scope = { topicId: "topic", clientId: "browser", principalId: "owner", commandId: "command", webrtc: true };

class Client extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  events: VoiceCallEvent[] = [];
  send(json: string) { this.events.push(JSON.parse(json)); }
  ping() { this.emit("pong"); }
  close() { this.readyState = 3; this.emit("close"); }
  input(msg: unknown) { this.emit("message", Buffer.from(JSON.stringify(msg)), false); }
  offer() { this.input({ type: "webrtc.offer", sdp: offer }); }
}

beforeEach(() => stubEnv({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }));

async function fixture(opts: {
  request?: http.RequestListener; unavailableOnce?: boolean; denyAttach?: boolean; pendingTimeoutMs?: number;
  config?: Partial<VoiceCallConfiguration>; webrtc?: boolean;
  context?: KuloVoiceCallsOptions["context"]; acceptsImage?: KuloVoiceCallsOptions["acceptsImage"];
  finalUsage?: Record<string, number>; now?: () => number;
} = {}) {
  const posted: { url?: string; method?: string; authorized: boolean; body: Record<string, unknown> }[] = [];
  const attachments: { url?: string; authorized: boolean }[] = [];
  const commands: Record<string, unknown>[] = [];
  const authorized = (req: http.IncomingMessage) => req.headers.authorization === `Bearer ${config.apiKey}`;
  const server = http.createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    posted.push({ method: req.method, url: req.url, authorized: authorized(req), body: JSON.parse(Buffer.concat(body).toString()) });
    if (opts.request) return opts.request(req, res);
    res.writeHead(201).end(JSON.stringify({ session: { id: "live_opaque-1" }, transport: { type: "webrtc", sdp: answer } }));
  });
  const wss = new WebSocketServer({ noServer: true });
  let socket: WebSocket;
  server.on("upgrade", (req, sock, head) => {
    attachments.push({ url: req.url, authorized: authorized(req) });
    if (opts.denyAttach) return sock.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    if (opts.unavailableOnce && attachments.length === 1) return sock.end("HTTP/1.1 503 Not Ready\r\nContent-Length: 0\r\n\r\n");
    wss.handleUpgrade(req, sock, head, (ws) => {
      socket = ws;
      ws.on("message", (raw) => {
        const cmd = JSON.parse(raw.toString());
        commands.push(cmd);
        if (cmd.type === "session.close") {
          ws.send(JSON.stringify({ type: "session.output_transcript.delta", delta: "已完成" }));
          ws.send(JSON.stringify({ type: "session.closed", usage: opts.finalUsage }));
        }
      });
    });
  });
  const port = await listenServer(server);
  const cfg: VoiceCallConfiguration = { ...config, baseUrl: `http://127.0.0.1:${port}/custom/v1`, ...opts.config };
  const delegate = vi.fn(async () => ({ ticketId: "ticket" }));
  const transcript = vi.fn(async () => true);
  const summary = vi.fn(async () => undefined);
  const remember = vi.fn(async (input: { text: string }) => input.text);
  const calls = new KuloVoiceCalls({
    voice: { liveConfig: async () => ({ ...cfg }) },
    context: opts.context ?? (async () => ({ instructions: "Call instructions", history: [{ role: "user", text: "Earlier conversation" }] })),
    acceptsImage: opts.acceptsImage,
    delegate, transcript, summary, remember, pendingTimeoutMs: opts.pendingTimeoutMs, now: opts.now,
  });
  registerCleanup(() => calls.close());
  const call = await calls.create({ ...scope, webrtc: opts.webrtc ?? true });
  const client = new Client();
  const attach = (owner = "owner") => calls.attach(call.id, owner, client as unknown as WebSocket);
  const start = async (mode?: "voice" | "video", resumeCallId?: string) => {
    await attach();
    client.input({ type: "webrtc.offer", sdp: offer, mode, resumeCallId });
    await vi.waitFor(() => expect(client.events).toContainEqual({ type: "state", state: "listening" }));
  };
  return {
    start, cfg, posted, attachments, commands, client, calls, call, attach, delegate, transcript, summary, remember,
    emit: (m: object) => socket.send(JSON.stringify(m)), end: () => calls.end(call.id, "owner"),
  };
}

describe("Live video over WebRTC", () => {
  it("checks both directions and stops monitoring on shutdown", () => {
    vi.useFakeTimers();
    try {
      const client = new Client(), lost = vi.fn(), beat = vi.fn();
      const stop = monitorLiveSocket(client as unknown as WebSocket, lost, beat);
      vi.advanceTimersByTime(25_000);
      expect(beat).toHaveBeenCalledTimes(5);
      expect(lost).not.toHaveBeenCalled();
      client.ping = () => undefined;
      vi.advanceTimersByTime(20_000);
      expect(lost).toHaveBeenCalledTimes(1);
      stop();
      vi.advanceTimersByTime(25_000);
      expect(lost).toHaveBeenCalledTimes(1);
      expect(client.listenerCount("pong")).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("recognizes the Live model and keeps its new Mandarin voices scoped to that model", () => {
    expect(inferModelPurpose({ id: config.modelId })).toBe("live");
    expect(defaultVoicesForAdapter("openai-realtime", config.modelId)).toEqual(expect.arrayContaining(["bailin", "tanyang", "marin"]));
    expect(defaultVoicesForAdapter("openai-realtime", "gpt-live-1.1")).not.toContain("bailin");
    expect(defaultVoicesForAdapter("gemini-live", config.modelId)).not.toContain("tanyang");
  });

  it("keeps old clients and other models on existing transports", async () => {
    for (const cfg of [{ ...config, provider: "gemini" }, { ...config, modelId: "gpt-live-1.1" }, { ...config, modelId: "gpt-live-1.2-quip" }]) {
      expect(supportsLiveVideo(cfg)).toBe(false);
    }
    expect((await fixture({ webrtc: false })).call.transport).toBeUndefined();
    expect((await fixture({ config: { modelId: "gpt-live-1.1" } })).call.transport).toBeUndefined();
  });

  it("exchanges one offer and keeps identity, configuration, history and commands on the Hub", async () => {
    const f = await fixture({ unavailableOnce: true });
    expect(f.call.transport).toBe("webrtc");
    await expect(f.attach("not-owner")).rejects.toMatchObject({ status: 403 });
    await f.start();
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]).toMatchObject({
      method: "POST", authorized: true, url: "/custom/v1/live/sessions",
      body: { session: {
        model: config.modelId, delegation: { type: "client" }, store: false, audio: { output: { voice: "bailin" } },
        client: { data_channel: { allowed_client_events: [], allowed_server_events: [] } },
        instructions: expect.stringContaining("Call instructions"),
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Earlier conversation" }] }],
      }, transport: { type: "webrtc", sdp: offer } },
    });
    expect(f.posted[0]?.body.session).not.toHaveProperty("audio.format");
    expect(f.attachments).toEqual(Array(2).fill({ authorized: true, url: "/custom/v1/live/sessions/live_opaque-1/attach" }));
    expect(f.client.events).toContainEqual({ type: "webrtc.answer", sdp: answer });
    expect(f.commands).toEqual([]);
    f.emit({ type: "session.started" });
    f.emit({ type: "session.output_audio.delta", delta: "AAAAAA==" });
    f.emit({ type: "session.input_audio.append", audio: "AAAAAA==" });
    f.client.input({ type: "mute", muted: true });
    for (const source of ["camera", "camera", "screen", "off"]) f.client.input({ type: "video", source });
    f.client.input({ type: "mute", muted: false });
    await vi.waitFor(() => expect(f.commands).toHaveLength(5));
    expect(f.commands.map((m) => m.type)).toEqual([
      "session.input_audio.mute", ...Array(3).fill("session.thinking.append"), "session.input_audio.unmute",
    ]);
    expect(f.commands[3]?.content).toContain("stopped");
    expect(f.client.events.some((e) => e.type === "audio")).toBe(false);
    const events = JSON.stringify(f.client.events);
    for (const privateValue of [config.apiKey, "live_opaque", "Earlier conversation", "Call instructions"]) expect(events).not.toContain(privateValue);
    await f.end();
    expect(f.commands.at(-1)?.type).toBe("session.close");
    expect(f.transcript).toHaveBeenCalledWith("topic", expect.objectContaining({ text: "已完成", final: true }), f.call.id, undefined, undefined, f.call.callGroupId, true);
    expect(f.summary).toHaveBeenCalledTimes(1);
  });

  it("deduplicates sideband replay and never turns old speech into a new task during silence", async () => {
    const f = await fixture();
    await f.start();
    const delta = { type: "session.input_transcript.delta", event_id: "evt1", start_ms: 0, end_ms: 200, delta: "请查一下" };
    const task = { type: "session.delegation.created", offset_ms: 220, delegation: { target: "client", id: "del1" } };
    for (const m of [delta, delta, task, task]) f.emit(m);
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(1));
    expect(f.delegate).toHaveBeenCalledWith(expect.objectContaining({ text: "请查一下", principalId: "owner", topicId: "topic" }));
    f.emit({ ...delta, event_id: "evt2", start_ms: 250, end_ms: 350, delta: "谢谢" });
    f.emit({ ...task, offset_ms: 5000, delegation: { ...task.delegation, id: "silent" } });
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({ type: "session.thinking.append", delegation_id: "silent" })));
    await f.end();
    expect(f.delegate).toHaveBeenCalledTimes(1);
  });

  it("signals live speech and interruptions without sending a second audio stream", async () => {
    const f = await fixture();
    await f.start();
    f.emit({ type: "session.output_transcript.delta", delta: "看到了" });
    f.emit({ type: "session.output_audio.delta", delta: "AAAAAA==" });
    f.emit({ type: "session.input_transcript.delta", delta: "等一下" });
    await vi.waitFor(() => expect(f.client.events).toContainEqual({ type: "interrupted" }));
    expect(f.client.events.filter(e => e.type === "state").slice(-2)).toEqual([
      { type: "state", state: "speaking" }, { type: "state", state: "listening" },
    ]);
    expect(f.client.events.some(e => e.type === "audio")).toBe(false);
    await f.end();
  });

  it.each([
    { type: "webrtc.offer", sdp: offer.replace("H264", "VP8") },
    { type: "webrtc.offer", sdp: offer, endpoint: "https://example.invalid" },
    { type: "audio", data: "AAAA" },
    { type: "video", source: "camera" },
  ])("fails closed on invalid or premature $type", async (input) => {
    const f = await fixture();
    await f.attach();
    f.client.input(input);
    expect(f.client.events).toContainEqual(expect.objectContaining({ type: "error", code: "invalid_voice_signal" }));
    expect(f.posted).toHaveLength(0);
  });

  it("rejects oversized offers, duplicate negotiation and a changed connection", async () => {
    expect(validVideoOffer(offer + "x".repeat(65536))).toBe(false);
    const f = await fixture();
    await f.start();
    f.client.offer();
    expect(f.calls.hasActiveCalls()).toBe(false);
    expect(f.posted).toHaveLength(1);
    const g = await fixture();
    await g.attach();
    g.cfg.baseUrl = "http://127.0.0.1:1";
    g.client.offer();
    await vi.waitFor(() => expect(g.client.events).toContainEqual(expect.objectContaining({ code: "voice_call_settings_changed" })));
    expect(g.posted).toHaveLength(0);
  });

  it("expires an attached client which never sends an offer", async () => {
    const f = await fixture({ pendingTimeoutMs: 40 });
    await f.attach();
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
    expect(f.posted).toHaveLength(0);
  });

  it("cancels a pending exchange on hangup", async () => {
    const f = await fixture({ request: () => undefined });
    await f.attach();
    f.client.offer();
    await vi.waitFor(() => expect(f.posted).toHaveLength(1));
    await f.end();
    expect(f.attachments).toHaveLength(0);
    expect(f.client.events.at(-1)).toEqual({ type: "state", state: "ended" });
  });

  it("withholds the media answer if the Hub cannot attach to the new session", async () => {
    const f = await fixture({ denyAttach: true });
    await f.attach();
    f.client.offer();
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
    expect(f.attachments).toHaveLength(1);
    expect(f.client.events).toContainEqual(expect.objectContaining({ code: "voice_live_auth_failed" }));
    expect(f.client.events.some((event) => event.type === "webrtc.answer")).toBe(false);
  });

  it.each([302, 403, 429, 500, 201])("rejects redirects, failed requests and malformed answers safely (%i)", async (status) => {
    const f = await fixture({ request: (_req, res) => res.writeHead(status, { location: "/wrong" }).end(JSON.stringify({
      session: { id: "../bad" }, transport: { type: "webrtc", sdp: answer }, detail: config.apiKey,
    })) });
    await f.attach();
    f.client.offer();
    await vi.waitFor(() => expect(f.client.readyState).toBe(3));
    expect(f.posted).toHaveLength(1);
    expect(f.attachments).toHaveLength(0);
    expect(f.client.events.at(-2)).toMatchObject({ type: "error" });
    expect(JSON.stringify(f.client.events)).not.toContain(config.apiKey);
  });

  it("parses upstream HTTP 400 error bodies, maps safeFail codes, and logs redacted diagnostics", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const f = await fixture({
        request: (_req, res) => res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            param: "session.input",
            message: `Session input exceeds maximum token length for ${config.apiKey}`,
          },
        })),
      });
      await f.attach();
      f.client.offer();
      await vi.waitFor(() => expect(f.client.readyState).toBe(3));
      expect(f.client.events).toContainEqual(expect.objectContaining({ type: "error", code: "voice_live_context_too_large" }));
      const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).toContain("[KuloVoiceLive]");
      expect(logged).toContain('"phase":"webrtc_offer_http"');
      expect(logged).toContain('"status":400');
      expect(logged).toContain('"errorCode":"context_length_exceeded"');
      expect(logged).not.toContain(config.apiKey);
      expect(logged).not.toContain("m=video");
    } finally { warn.mockRestore(); }
  });

  it("maps offer HTTP timeouts to voice_live_timeout and reports timeout diagnostics", async () => {
    const server = http.createServer(() => undefined);
    const port = await listenServer(server);
    const logs: Array<{ phase: string; details: Record<string, unknown> }> = [];
    await expect(exchangeLiveOffer({
      endpoint: `http://127.0.0.1:${port}/v1/live/sessions`,
      apiKey: config.apiKey,
      session: { model: config.modelId },
      sdp: offer,
      timeoutMs: 60,
      onLog: (phase, details) => logs.push({ phase, details }),
    })).rejects.toMatchObject({ code: "voice_live_timeout", httpStatus: 504 });
    expect(logs).toEqual([{ phase: "webrtc_offer_timeout", details: { timeoutMs: 60 } }]);
  });
});

type SessionTest = Awaited<ReturnType<typeof fixture>>;
function spoken(f: SessionTest, id: string, offset: number) {
  f.emit({ type: "session.input_transcript.delta", delta: "帮我整理这张表", start_ms: offset - 100, end_ms: offset });
  f.emit({ type: "session.delegation.created", offset_ms: offset, delegation: { target: "client", id } });
}
async function waitReview(f: SessionTest, count = 1) {
  const requests = () => f.client.events.filter(e => e.type === "frame.request");
  await vi.waitFor(() => expect(requests()).toHaveLength(count));
  return requests().at(-1)!;
}
function acknowledge(f: SessionTest, command: Record<string, unknown>) {
  f.emit({ type: command.type + "ed", client_event_id: command.event_id });
}

describe("negotiated Live call tools", () => {
  it("coalesces background work during standby and reports the latest result once after a speech wake", async () => {
    const f = await fixture();
    await f.start("voice");
    f.calls.taskUpdated("topic", "ticket", "initial", "running");
    f.calls.taskUpdated("topic", "ticket", "finished", "completed");
    f.calls.taskUpdated("another", "other", "not for this topic", "completed");
    expect(f.commands).toHaveLength(0);
    f.emit({ type: "session.resumed" });
    f.emit({ type: "session.resumed" });
    await vi.waitFor(() => expect(f.commands).toHaveLength(1));
    expect(f.commands[0]).toMatchObject({ type: "session.commentary.append", content: expect.stringContaining("finished") });
    expect(JSON.stringify(f.commands)).not.toMatch(/initial|not for this topic/);
    await f.end();
  });

  it("persists settled turns before a connection loss and does not treat a partial utterance as complete", async () => {
    const f = await fixture();
    await f.start("voice");
    f.emit({ type: "session.input_transcript.delta", start_ms: 0, end_ms: 220, delta: "完整的一句" });
    await vi.waitFor(() => expect(f.transcript).toHaveBeenCalledTimes(1), { timeout: 4000 });
    f.emit({ type: "session.output_transcript.delta", start_ms: 2300, end_ms: 2500, delta: "还没" });
    f.emit({ type: "session.closed", reason: "connection_lost", usage: { seconds: 25, active_seconds: 25, paused_seconds: 0 } });
    await vi.waitFor(() => expect(f.summary).toHaveBeenCalledTimes(1));
    expect(f.client.events).toContainEqual(expect.objectContaining({ code: "voice_live_disconnected" }));
    expect(f.transcript).toHaveBeenLastCalledWith("topic", expect.objectContaining({ text: "还没", incomplete: true }), f.call.id, undefined, undefined, f.call.callGroupId, false);
    expect(f.summary).toHaveBeenCalledWith(expect.objectContaining({
      highlights: [{ role: "user", text: "完整的一句" }], usage: { seconds: 25, estimatedUsd: 0.020833 },
    }));
  });

  it("does not turn speech referring to a stopped screen into an unreviewed audio-only task", async () => {
    const f = await fixture();
    await f.start("video");
    f.client.input({ type: "video", source: "screen" });
    f.emit({ type: "session.input_transcript.delta", delta: "上传这个", start_ms: 100, end_ms: 250 });
    await vi.waitFor(() => expect(f.client.events.some(e => e.type === "transcript")).toBe(true));
    f.client.input({ type: "video", source: "off" });
    f.emit({ type: "session.delegation.created", offset_ms: 300, delegation: { target: "client", id: "stale" } });
    await vi.waitFor(() => expect(f.commands.some(e => e.delegation_id === "stale")).toBe(true));
    expect(f.delegate).not.toHaveBeenCalled();
    await f.end();
  });

  it("reserves speech wake for audio dialling and keeps the mic path live while asleep", async () => {
    const f = await fixture({ finalUsage: { seconds: 90, active_seconds: 60, paused_seconds: 30 } });
    expect(f.call.liveTools).toBe(true);
    await f.start("voice");
    expect(f.posted[0]!.body.session).toMatchObject({
      store: false, speech_eagerness: "medium", wake_policy: { type: "speech" }, idle_timeout_s: 45,
      delegation: { type: "client", acknowledgement_delay_ms: 800 },
    });
    expect(f.client.events.at(-1)).toEqual({ type: "standby", active: true });
    f.client.input({ type: "ui", platform: "ios", page: "chat", model: "stale model" });
    f.client.input({ type: "ui", platform: "ios", page: "chat", model: "Current", client: "Mac mini" });
    f.client.input({ type: "video", source: "camera" });
    f.client.input({ type: "watch", goal: "安装完成" });
    f.client.input({ type: "video", source: "off" });
    expect(f.commands).toHaveLength(0);
    f.emit({ type: "session.resumed" });
    await vi.waitFor(() => expect(f.commands).toHaveLength(2));
    expect(f.commands.map(e => e.type)).toEqual(["session.thinking.append", "session.thinking.append"]);
    expect(JSON.stringify(f.commands)).toContain("Current");
    expect(JSON.stringify(f.commands)).not.toMatch(/stale model|camera|安装完成/);
    f.emit({ type: "session.paused" });
    f.emit({ type: "session.paused" });
    f.emit({ type: "session.usage.updated", usage: { seconds: 60, active_seconds: 30, paused_seconds: 30 } });
    f.emit({ type: "session.usage.updated", usage: { seconds: 40 } });
    f.emit({ type: "session.resumed" });
    await vi.waitFor(() => expect(f.client.events.filter(e => e.type === "standby").map(e => e.active)).toEqual([true, false, true, false]));
    expect(f.client.events.filter(e => e.type === "usage")).toEqual([{ type: "usage", seconds: 60, estimatedUsd: 0.035 }]);
    expect(f.commands.some(c => c.type === "session.input_audio.mute")).toBe(false);
    await f.end();
    expect(f.summary).toHaveBeenCalledWith(expect.objectContaining({ usage: { seconds: 90, estimatedUsd: 0.06 } }));
  });

  it("starts silent observation only after receipt and stops on a source change, with no task triggered", async () => {
    const f = await fixture();
    await f.start("video");
    const session = f.posted[0]!.body.session;
    expect(session).toMatchObject({ store: false, speech_eagerness: "low" });
    expect(session).not.toHaveProperty("idle_timeout_s");
    expect(session).not.toHaveProperty("wake_policy");
    const goal = "等蓝色进度条走完";
    f.client.input({ type: "video", source: "screen" });
    f.client.input({ type: "watch", goal });
    await vi.waitFor(() => expect(f.commands).toHaveLength(2));
    const data = f.commands[1]!;
    expect(data).toMatchObject({ type: "session.thinking.append", content: expect.stringContaining(goal) });
    expect(f.client.events.some(e => e.type === "watch")).toBe(false);
    acknowledge(f, data);
    await vi.waitFor(() => expect(f.commands).toHaveLength(3));
    const start = f.commands[2]!;
    expect(start.type).toBe("session.instructions.append");
    expect(start.content).not.toContain(goal);
    acknowledge(f, start);
    await vi.waitFor(() => expect(f.client.events.at(-1)).toEqual({ type: "watch", goal }));
    f.emit({ type: "session.delegation.created", offset_ms: 9000, delegation: { target: "client", id: "silent" } });
    await vi.waitFor(() => expect(f.commands.some(e => e.delegation_id === "silent")).toBe(true));
    f.client.input({ type: "video", source: "camera" });
    expect(f.client.events.at(-1)).toEqual({ type: "watch", goal: "" });
    await vi.waitFor(() => expect(f.commands.some(e => String(e.content).startsWith("Stop all visual watches"))).toBe(true));
    expect(f.delegate).not.toHaveBeenCalled();
    expect(f.remember).not.toHaveBeenCalled();
    await f.end();
  });

  it("does not resurrect a watch when an acknowledgement follows stop or the service rejects a goal", async () => {
    const f = await fixture();
    await f.start("video");
    f.client.input({ type: "video", source: "screen" });
    f.client.input({ type: "watch", goal: "先看着进度" });
    await vi.waitFor(() => expect(f.commands).toHaveLength(2));
    f.client.input({ type: "watch", goal: "" });
    acknowledge(f, f.commands[1]!);
    f.client.input({ type: "watch", goal: "观测指示灯" });
    await vi.waitFor(() => expect(f.commands).toHaveLength(4));
    f.emit({ type: "error", error: { client_event_id: f.commands[3]!.event_id, message: "test rejected" } });
    await vi.waitFor(() => expect(f.client.events.some(e => e.type === "notice" && e.message.includes("未获确认"))).toBe(true));
    expect(f.commands.filter(c => c.type === "session.instructions.append").every(c => String(c.content).startsWith("Stop"))).toBe(true);
    expect(f.client.events.some(e => e.type === "error" || (e.type === "watch" && e.goal))).toBe(false);
    expect(f.calls.hasActiveCalls()).toBe(true);
    await f.end();
  });

  it("correlates delayed watch acknowledgements with their command across rapid restarts", async () => {
    const f = await fixture();
    await f.start("video");
    f.client.input({ type: "video", source: "screen" });
    f.client.input({ type: "watch", goal: "进度", id: "A" });
    await vi.waitFor(() => expect(f.commands).toHaveLength(2));
    acknowledge(f, f.commands[1]!);
    await vi.waitFor(() => expect(f.commands).toHaveLength(3));
    f.client.input({ type: "watch", goal: "", id: "stop-A" });
    f.client.input({ type: "watch", goal: "新的目标", id: "B" });
    await vi.waitFor(() => expect(f.commands).toHaveLength(5));
    acknowledge(f, f.commands[2]!);
    acknowledge(f, f.commands[4]!);
    await vi.waitFor(() => expect(f.commands).toHaveLength(6));
    acknowledge(f, f.commands[5]!);
    acknowledge(f, f.commands[3]!);
    await vi.waitFor(() => expect(f.client.events.filter(e => e.type === "watch")).toEqual([
      { type: "watch", goal: "", id: "stop-A" }, { type: "watch", goal: "新的目标", id: "B" },
    ]));
    f.client.input({ type: "video", source: "off" });
    expect(f.client.events.at(-1)).toEqual({ type: "watch", goal: "", id: "B" });
    await f.end();
  });

  it("requires one explicit choice per visual task, binds the frame to its source and snapshots safe UI data", async () => {
    const f = await fixture();
    await f.start("video");
    f.client.input({ type: "ui", platform: "desktop", page: "chat", model: "Kulo Vision", client: "http://invalid.example" });
    f.client.input({ type: "video", source: "camera" });
    spoken(f, "a", 500);
    const first = await waitReview(f);
    expect(first).toMatchObject({ source: "camera", expiresInMs: 30_000, text: "帮我整理这张表" });
    const jpeg = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYwLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAGBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAgACAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIsAUX9//9k=";
    const send = { type: "frame.reply", id: first.id, action: "send", jpeg };
    f.client.input({ ...send, id: "unrelated" });
    expect(f.delegate).not.toHaveBeenCalled();
    f.client.input({ type: "ui", platform: "ios", page: "other" });
    f.client.input(send);
    f.client.input(send);
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(1));
    expect(f.delegate).toHaveBeenCalledWith(expect.objectContaining({
      delegationId: "a", frame: { source: "camera", jpeg: Buffer.from(jpeg, "base64") },
      uiContext: JSON.stringify({ platform: "desktop", page: "chat", model: "Kulo Vision" }),
    }));
    expect(f.client.events).toContainEqual({ type: "frame.closed", id: first.id });
    spoken(f, "b", 3000);
    const second = await waitReview(f, 2);
    f.client.input({ type: "frame.reply", id: second.id, action: "text" });
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(2));
    expect(f.delegate.mock.calls.at(-1)?.[0]).not.toHaveProperty("frame");
    spoken(f, "c", 6000);
    const third = await waitReview(f, 3);
    f.client.input({ type: "frame.reply", id: third.id, action: "cancel" });
    f.client.input({ ...send, id: third.id });
    await f.end();
    expect(f.delegate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([f.summary.mock.calls, f.client.events, f.commands])).not.toContain(jpeg);
  });

  it("rejects stale, invalid and expired frames without a silent downgrade or an accidental second task", async () => {
    let now = Date.now();
    const f = await fixture({ now: () => now });
    await f.start("video");
    f.client.input({ type: "video", source: "screen" });
    const answer = (id: string) => f.client.input({ type: "frame.reply", id, action: "send", jpeg: "AAAA" });
    spoken(f, "a", 300);
    answer((await waitReview(f)).id);
    spoken(f, "b", 600);
    const change = await waitReview(f, 2);
    f.client.input({ type: "video", source: "off" });
    f.client.input({ type: "video", source: "screen" });
    f.client.input({ type: "frame.reply", id: change.id, action: "text" });
    spoken(f, "c", 900);
    const stale = await waitReview(f, 3);
    now += 30_001;
    f.client.input({ type: "frame.reply", id: stale.id, action: "text" });
    spoken(f, "d", 1200);
    await waitReview(f, 4);
    await f.end();
    expect(f.delegate).not.toHaveBeenCalled();
    expect(f.summary).toHaveBeenCalledWith(expect.objectContaining({ video: true, hadDelegations: false }));
  });

  it("only accepts a reviewed, non-secret text note while sharing and filters stale or private UI state", async () => {
    const f = await fixture();
    await f.start("video");
    f.client.input({ type: "remember", text: "未共享" });
    f.client.input({ type: "video", source: "camera" });
    f.client.input({ type: "remember", text: "sk-example-test-0000000" });
    f.client.input({ type: "remember", text: "随便", image: "untrusted" });
    f.client.input({ type: "ui", platform: "android", page: "chat", draft: "private draft" });
    f.client.input({ type: "ui", platform: "ios", page: "chat", client: "10.1.1.2", model: "sk-example-test-0000000" });
    const text = "钥匙在蓝色收纳盒里";
    f.client.input({ type: "remember", text });
    await vi.waitFor(() => expect(f.commands.some(c => String(c.content).includes("Kulo UI state"))).toBe(true));
    expect(f.remember).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ topicId: "topic", text }));
    expect(JSON.stringify(f.commands)).not.toMatch(/10\.1\.1\.2|private draft|sk-example|随便|未共享/);
    await f.end();
    expect(f.summary).toHaveBeenCalledWith(expect.objectContaining({ facts: [text] }));
  });

  it("rechecks scope before reconnecting and never requests a cloud recording or replays a prior action", async () => {
    const resume = "call_" + "a".repeat(32);
    const context: KuloVoiceCallsOptions["context"] = async (_, __, id) => ({
      instructions: "Test", conversationId: 42, history: id ? [{ role: "user", text: "上一轮" }] : [],
      ...(id === resume ? { resumed: true } : {}), speechEagerness: "high",
    });
    const f = await fixture({ context });
    await f.start("voice", resume);
    expect(f.posted[0]!.body.session).toMatchObject({ store: false, speech_eagerness: "high",
      input: [{ role: "user", content: [{ type: "input_text", text: "上一轮" }] }] });
    expect(f.client.events).toContainEqual(expect.objectContaining({ type: "notice", message: expect.stringContaining("已接续") }));
    expect(f.delegate).not.toHaveBeenCalled();
    await f.end();
    expect(f.summary).toHaveBeenCalledWith(expect.objectContaining({ resumed: true }));
    const g = await fixture({ context: async (_t, _p, id) => ({ ...await context(_t, _p, id), projectScope: id ? "changed" : null }) });
    await g.attach();
    g.client.input({ type: "webrtc.offer", sdp: offer, mode: "voice", resumeCallId: resume });
    await vi.waitFor(() => expect(g.client.events).toContainEqual(expect.objectContaining({ code: "voice_topic_changed" })));
    expect(g.posted).toHaveLength(0);
  });

  it("prices active video separately from standby, ignores invalid counters and handles explicit speech preferences", () => {
    const m = new LiveMeter();
    m.update(0, { sharing: true });
    m.update(60_000, { sharing: false });
    expect(m.sample({ seconds: 120 }, 120_000)).toEqual({ seconds: 120, estimatedUsd: 0.12 });
    m.update(120_000, { standby: true, sharing: true });
    expect(m.sample({ seconds: 150 }, 150_000)).toEqual({ seconds: 150, estimatedUsd: 0.13 });
    expect(m.sample({ seconds: 150, paused_seconds: 20 }, 150_000)).toEqual({ seconds: 150, estimatedUsd: 0.135 });
    expect(m.sample({ seconds: 150.6, paused_seconds: 20 }, 150_600)).toEqual({ seconds: 151, estimatedUsd: 0.1355 });
    expect(m.sample({ seconds: Infinity }, 150_001)).toBeUndefined();
    expect(voiceSpeechEagerness("不要抢答，等我说完再回答")).toBe("low");
    expect(voiceSpeechEagerness("快速接话")).toBe("high");
    expect(voiceSpeechEagerness("语速快一点，少废话")).toBeUndefined();
  });

  it("supports silent auto-attach frame mode and skips frame requests when the conversation model lacks image input", async () => {
    const f = await fixture({ config: { autoAttachFrame: true } });
    await f.start("video");
    const instructions = String((f.posted[0]?.body.session as Record<string, unknown>)?.instructions ?? "");
    expect(instructions).toContain("automatically attaches the current frame");
    expect(instructions).toContain("Never delegate just to check access");
    expect(instructions).toContain("recent chats or a specific past fact");
    expect(instructions).not.toContain("careful reasoning");
    f.client.input({ type: "video", source: "camera" });
    spoken(f, "auto-1", 500);
    const req = await waitReview(f);
    expect(req).toMatchObject({ source: "camera", autoSend: true, text: "帮我整理这张表" });
    f.client.input({ type: "frame.reply", id: req.id, action: "text" });
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(1));
    await f.end();

    const textOnly = await fixture({ config: { autoAttachFrame: true }, acceptsImage: async () => false });
    await textOnly.start("video");
    textOnly.client.input({ type: "video", source: "camera" });
    spoken(textOnly, "txt-1", 500);
    await vi.waitFor(() => expect(textOnly.delegate).toHaveBeenCalledTimes(1));
    expect(textOnly.client.events.some(e => e.type === "frame.request")).toBe(false);
    expect(textOnly.delegate.mock.calls[0]?.[0]).not.toHaveProperty("frame");
    await textOnly.end();
  });

  it("matches out-of-order results to the exact video request and never speaks a private check", async () => {
    const f = await fixture();
    await f.start("video");
    for (const [id, offset] of [["one", 100], ["two", 500]] as const) {
      f.emit({ type: "session.input_transcript.delta", delta: "查天气" + id, start_ms: offset - 50, end_ms: offset });
      f.emit({ type: "session.delegation.created", offset_ms: offset, delegation: { target: "client", id } });
    }
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(2));
    const live = { busy: false, queuedCount: 0, activeTools: [] };
    const update = () => f.calls.topicUpdated("topic", [], live, undefined, () => [
      { id: 10, callId: "different", delegationId: "one", delivery: "voice", text: "另一通电话" },
      { id: 11, callId: f.call.id, delegationId: "two", delivery: "internal", text: "内部核对" },
      { id: 12, callId: f.call.id, delegationId: "one", delivery: "voice", text: "天气晴好" },
    ]);
    update();
    update();
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.commentary.append", delegation_id: "one", content: expect.stringContaining("天气晴好"),
    })));
    expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "two", content: expect.stringContaining("内部核对"),
    }));
    expect(f.commands.filter(c => c.type === "session.commentary.append")).toHaveLength(1);
    expect(JSON.stringify(f.commands)).not.toContain("另一通电话");
    await f.end();
  });

  it("skips frame capture for clearly non-visual queries, queues concurrent visual reviews FIFO, and keeps OpenAI working state accurate until final reply", async () => {
    const f = await fixture({ config: { autoAttachFrame: true } });
    await f.start("video");
    f.client.input({ type: "video", source: "screen" });

    // 1. Clearly non-visual query skips frame.request, enqueues with final=false (thinking), keeps state="working",
    // and delivers the final backend answer via commentary.append bound to the active delegation_id.
    f.emit({ type: "session.output_transcript.delta", delta: "屏幕上开着终端", start_ms: 50, end_ms: 150 });
    f.emit({ type: "session.input_transcript.delta", delta: "帮我查一下明天北京天气", start_ms: 200, end_ms: 400 });
    f.emit({ type: "session.delegation.created", offset_ms: 450, delegation: { target: "client", id: "nonvis-1" } });
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(1));
    expect(f.client.events.some(e => e.type === "frame.request")).toBe(false);
    // Pending assistant visual context was flushed to transcript before delegation.
    expect(f.transcript).toHaveBeenCalledWith("topic", expect.objectContaining({ role: "assistant", text: "屏幕上开着终端", final: true }), f.call.id, undefined, undefined, f.call.callGroupId, true);
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "nonvis-1", content: expect.stringContaining("请求已提交"),
    })));
    expect(f.client.events.filter(e => e.type === "state").at(-1)).toEqual({ type: "state", state: "working" });

    // Deliver settled backend reply -> closes delegation via commentary.append and returns state to listening.
    f.calls.topicUpdated("topic", [{ id: 10, role: "assistant", text: "明天北京晴，22度。[查看原话](kulo://msg/1)" }], { busy: false, activeTools: [], queuedCount: 0 });
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.commentary.append", delegation_id: "nonvis-1", content: expect.stringContaining("明天北京晴，22度。"),
    })));
    expect(String(f.commands.at(-1)?.content)).not.toContain("查看原话");
    expect(f.client.events.filter(e => e.type === "state").at(-1)).toEqual({ type: "state", state: "listening" });

    // 2. Concurrent visual tasks use a bounded FIFO queue (up to 3 queued) and advance automatically.
    const spokenText = (id: string, offset: number, text: string) => {
      f.emit({ type: "session.input_transcript.delta", delta: text, start_ms: offset - 80, end_ms: offset });
      f.emit({ type: "session.delegation.created", offset_ms: offset, delegation: { target: "client", id } });
    };
    spokenText("vis-1", 1000, "帮我整理这张表");
    const req1 = await waitReview(f, 1);
    expect(req1).toMatchObject({ text: "帮我整理这张表", autoSend: true });

    // Enqueue 3 more visual tasks while vis-1 is active (fills queue capacity = 3), plus a 5th that overflows with autoSend wording.
    spokenText("vis-2", 1300, "分析这个图表");
    spokenText("vis-3", 1600, "总结这页文档");
    spokenText("vis-4", 1900, "翻译这段话");
    spokenText("vis-5", 2200, "看看这个报错");
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "vis-5", content: expect.stringContaining("Too many frame capture requests"),
    })));
    expect(String(f.commands.find(c => c.delegation_id === "vis-5")?.content)).not.toContain("waiting for approval");

    // A non-visual request arriving while visual tasks are queued still executes immediately without waiting!
    spokenText("nonvis-2", 2500, "把客厅灯关掉");
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(2));
    expect(f.delegate.mock.calls.at(-1)?.[0]).toMatchObject({ delegationId: "nonvis-2", text: "把客厅灯关掉" });

    // Complete vis-1 -> vis-2 automatically advances and requests a frame!
    f.client.input({ type: "frame.reply", id: req1.id, action: "text" });
    const req2 = await waitReview(f, 2);
    expect(req2).toMatchObject({ text: "分析这个图表", autoSend: true });
    // Cancel vis-2 -> vis-3 advances!
    f.client.input({ type: "frame.reply", id: req2.id, action: "cancel" });
    const req3 = await waitReview(f, 3);
    expect(req3).toMatchObject({ text: "总结这页文档", autoSend: true });

    // Switching source off dismisses active & remaining queued visual tasks cleanly without stalling.
    f.client.input({ type: "video", source: "off" });
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "vis-4", content: expect.stringContaining("Sharing changed"),
    })));
    await f.end();
  });

  it("blocks actual high-risk secrets in delegations without over-blocking benign queries", async () => {
    const f = await fixture();
    await f.start("video");
    const sendSpoken = (id: string, offset: number, text: string) => {
      f.emit({ type: "session.input_transcript.delta", delta: text, start_ms: offset - 80, end_ms: offset });
      f.emit({ type: "session.delegation.created", offset_ms: offset, delegation: { target: "client", id } });
    };

    // High-risk secret (API key & explicit password assignment) -> blocked with notice, state exits "working".
    sendSpoken("sec-1", 300, "我的密钥是 sk-proj-1234567890abcdef");
    await vi.waitFor(() => expect(f.client.events).toContainEqual(expect.objectContaining({
      type: "notice", message: expect.stringContaining("敏感信息"),
    })));
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "sec-1",
    })));
    expect(f.delegate).not.toHaveBeenCalled();
    expect(f.client.events.filter(e => e.type === "state").at(-1)).toEqual({ type: "state", state: "listening" });

    sendSpoken("sec-2", 600, "服务器密码是 P@ssw0rd123");
    await vi.waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({
      type: "session.thinking.append", delegation_id: "sec-2",
    })));
    expect(f.delegate).not.toHaveBeenCalled();

    // Benign mention of password policy / non-secret prose -> allowed!
    sendSpoken("benign-1", 900, "帮我查一下登录密码过期提醒怎么设置");
    await vi.waitFor(() => expect(f.delegate).toHaveBeenCalledTimes(1));
    expect(f.delegate).toHaveBeenLastCalledWith(expect.objectContaining({
      delegationId: "benign-1", text: "帮我查一下登录密码过期提醒怎么设置",
    }));
    await f.end();
  });
});
