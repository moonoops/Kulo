import { EventEmitter } from "node:events";
import http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultProtocolAdapterForModel, defaultVoicesForAdapter, inferModelPurpose,
  supportsLiveVideo, supportsWebRtcLiveVideo, supportsWsLiveVideo, type VoiceCallEvent,
} from "@kulo/protocol";
import { validVoiceFrame } from "../packages/hub/src/voice-delegation.js";
import { KuloVoiceCalls, type VoiceCallConfiguration } from "../packages/hub/src/voice-calls.js";
import { openVoiceLive, probeVoiceLive } from "../packages/hub/src/voice-live-adapters.js";
import {
  MINICPMO_PLACEHOLDER_FRAME_JPEG, buildMiniCpmoEndpoint, float32Base64ToPcm16, pcm16ToFloat32Base64,
} from "../packages/hub/src/voice-live-minicpmo.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv } from "./helpers/temp-env.js";

const KEY = "syn-minicpmo-key";
const PLACEHOLDER_BUF = Buffer.from(MINICPMO_PLACEHOLDER_FRAME_JPEG, "base64");

function float32B64(samples: number[]): string {
  const buf = Buffer.alloc(samples.length * 4);
  samples.forEach((v, i) => buf.writeFloatLE(v, i * 4));
  return buf.toString("base64");
}

function pcm16B64(sampleCount: number, value = 1024): string {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) buf.writeInt16LE(value, i * 2);
  return buf.toString("base64");
}

class ClientSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  events: VoiceCallEvent[] = [];
  send(json: string) { this.events.push(JSON.parse(json)); }
  close() { this.readyState = 3; this.emit("close"); }
  input(msg: unknown) { this.emit("message", Buffer.from(JSON.stringify(msg)), false); }
}

async function mockMiniCpmoServer(onClient?: (ws: WebSocket, req: http.IncomingMessage, received: Record<string, unknown>[]) => void) {
  const connections: Array<{ url: string; auth?: string; received: Record<string, unknown>[]; ws: WebSocket }> = [];
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, sock, head) => {
    wss.handleUpgrade(req, sock, head, (ws) => {
      const received: Record<string, unknown>[] = [];
      const rec = { url: req.url ?? "", auth: req.headers.authorization, received, ws };
      connections.push(rec);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(msg);
        if (msg.type === "session.init") {
          ws.send(JSON.stringify({ type: "session.queue_done" }));
          ws.send(JSON.stringify({ type: "session.created", session_id: "mb_sess_1" }));
        } else if (msg.type === "session.close") {
          ws.send(JSON.stringify({ type: "session.closed", reason: "client_closed" }));
        }
      });
      onClient?.(ws, req, received);
    });
  });
  const port = await listenServer(server);
  registerCleanup(() => new Promise<void>((r) => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.close(() => r());
  }));
  return { baseUrl: `http://127.0.0.1:${port}/v1`, connections };
}

beforeEach(() => stubEnv({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("MiniCPM-o 5.5 protocol, audio conversion, and endpoint helpers", () => {
  it("classifies MiniCPM-o 5.5 as live with minicpmo-realtime adapter and WS video support", () => {
    for (const id of ["MiniCPM-o-5.5", "MiniCPM-o-5_5", "openbmb/MiniCPM-o-5_5", "minicpm-o5-5-realtime", "MiniCPM-o-5.5-Realtime"]) {
      expect(inferModelPurpose({ id }), id).toBe("live");
      expect(defaultProtocolAdapterForModel("live", id, "openai-completions"), id).toBe("minicpmo-realtime");
    }
    expect(inferModelPurpose({ id: "MiniCPM-O-4.5-9B" })).toBe("chat");
    expect(inferModelPurpose({ id: "MiniCPM-V-4.7-35B-A3B" })).toBe("chat");
    expect(defaultProtocolAdapterForModel("live", "custom-model", "openai-completions", "modelbest-cn")).toBe("minicpmo-realtime");
    expect(defaultVoicesForAdapter("minicpmo-realtime", "MiniCPM-o-5.5")).toEqual(["zh", "en"]);
    expect(supportsLiveVideo({ provider: "minicpmo", modelId: "MiniCPM-o-5.5" })).toBe(true);
    expect(supportsWsLiveVideo({ provider: "minicpmo", modelId: "MiniCPM-o-5.5" })).toBe(true);
    expect(supportsWebRtcLiveVideo({ provider: "minicpmo", modelId: "MiniCPM-o-5.5" })).toBe(false);
    expect(supportsWebRtcLiveVideo({ provider: "openai", modelId: "gpt-live-1.2" })).toBe(true);
  });

  it("builds official CN, Global, and custom realtime WebSocket URLs", () => {
    expect(buildMiniCpmoEndpoint({ modelId: "MiniCPM-o-5.5", voice: "zh" })).toBe(
      "wss://api.modelbest.cn/v1/realtime?model=MiniCPM-o-5.5&mode=audio&ref_audio_lang=zh",
    );
    expect(buildMiniCpmoEndpoint({ baseUrl: "https://api.modelbest.ai/v1", modelId: "MiniCPM-o-5.5", voice: "en" }, "video")).toBe(
      "wss://api.modelbest.ai/v1/realtime?model=MiniCPM-o-5.5&mode=omni&ref_audio_lang=en",
    );
    expect(buildMiniCpmoEndpoint({ baseUrl: "http://127.0.0.1:8066/e/demo/v1/realtime", modelId: "MiniCPM-o-5.5", voice: "default" }, "video")).toBe(
      "ws://127.0.0.1:8066/e/demo/v1/realtime?model=MiniCPM-o-5.5&mode=omni",
    );
  });

  it("converts PCM16 <-> float32 LE cleanly and ships a valid 640x480 placeholder JPEG", () => {
    const pcm = Buffer.alloc(6);
    pcm.writeInt16LE(-32768, 0);
    pcm.writeInt16LE(0, 2);
    pcm.writeInt16LE(16384, 4);
    const f32b64 = pcm16ToFloat32Base64(pcm);
    const roundtrip = float32Base64ToPcm16(f32b64)!;
    expect([roundtrip.readInt16LE(0), roundtrip.readInt16LE(2), roundtrip.readInt16LE(4)]).toEqual([-32768, 0, 16384]);

    const clamped = float32Base64ToPcm16(float32B64([1.5, -1.5, Number.NaN, Number.POSITIVE_INFINITY]))!;
    expect([clamped.readInt16LE(0), clamped.readInt16LE(2), clamped.readInt16LE(4), clamped.readInt16LE(6)]).toEqual([32767, -32768, 0, 0]);
    expect(float32Base64ToPcm16("not-base64!")).toBeNull();
    expect(validVoiceFrame(PLACEHOLDER_BUF)).toBe(true);
  });
});

describe("MiniCPM-o 5.5 live adapter & WS video calls", () => {
  it("probes, initializes FC duplex, frames 1s units, handles spoken output, and deduplicates tool results", async () => {
    const srv = await mockMiniCpmoServer();
    await probeVoiceLive({ provider: "minicpmo", baseUrl: srv.baseUrl, modelId: "MiniCPM-o-5.5", voice: "zh", apiKey: KEY });
    expect(srv.connections[0]!.url).toBe("/v1/realtime?model=MiniCPM-o-5.5&mode=audio&ref_audio_lang=zh");
    expect(srv.connections[0]!.auth).toBe(`Bearer ${KEY}`);

    const events: VoiceCallEvent[] = [];
    const delegated = vi.fn();
    const conn = await openVoiceLive({
      provider: "minicpmo", baseUrl: srv.baseUrl, modelId: "MiniCPM-o-5.5", voice: "en", apiKey: KEY,
      liveMode: "video", instructions: "Test instructions", history: [{ role: "user", text: "Hi earlier" }],
      onEvent: (e) => events.push(e), onDelegate: delegated,
    });
    const upstream = srv.connections[1]!;
    expect(upstream.url).toBe("/v1/realtime?model=MiniCPM-o-5.5&mode=omni&ref_audio_lang=en");
    expect(upstream.received[0]).toMatchObject({
      type: "session.init",
      payload: {
        fc_duplex: true,
        generate_audio: true,
        max_slice_nums: 2,
        system: {
          segments: [
            { kind: "text", text: expect.stringContaining("Test instructions") },
            { kind: "text", text: expect.stringContaining("Hi earlier") },
          ],
          tools: [{ type: "function", function: { name: "delegate_to_kulo" } }],
        },
      },
    });

    // Send 0.5s + 0.5s PCM16 -> produces exactly 1 input.append unit (64,000 float32 bytes + 1 placeholder video frame, no sample_rate).
    conn.sendAudio(pcm16B64(8000, 1000));
    expect(upstream.received.filter((m) => m.type === "input.append")).toHaveLength(0);
    conn.sendVideoFrame(MINICPMO_PLACEHOLDER_FRAME_JPEG);
    conn.sendAudio(pcm16B64(8000, 1000));
    await vi.waitFor(() => expect(upstream.received.filter((m) => m.type === "input.append")).toHaveLength(1));
    const unit = upstream.received.find((m) => m.type === "input.append") as { input: Record<string, unknown> };
    expect(unit.input.input_id).toBe("unit_000001");
    expect(unit.input.sample_rate).toBeUndefined();
    expect(Buffer.from(unit.input.audio_base64 as string, "base64").length).toBe(64_000);
    expect(unit.input.video_frames).toEqual([MINICPMO_PLACEHOLDER_FRAME_JPEG]);

    // Downstream spoken text + 24kHz float32 audio -> PCM16 event + final transcript reconciled on turn_eos.
    upstream.ws.send(JSON.stringify({
      type: "response.spoken.delta",
      steps: [{ kind: "text", text: "你好" }, { kind: "pending" }],
      audio: float32B64([0.5, -0.5]),
      sample_rate: 24000,
    }));
    upstream.ws.send(JSON.stringify({ type: "response.spoken.end", reason: "turn_eos", full_text: "你好，我在看画面。" }));
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "transcript", role: "assistant", text: "你好，我在看画面。", final: true })));
    const audioEv = events.find((e): e is Extract<VoiceCallEvent, { type: "audio" }> => e.type === "audio");
    expect(audioEv?.sampleRate).toBe(24000);
    expect(Buffer.from(audioEv!.data, "base64").readInt16LE(0)).toBe(16384);

    // Errored tool call MUST NOT send input.tool_result; valid tool call sends input.tool_result at most once.
    upstream.ws.send(JSON.stringify({ type: "response.tool_call.done", tool_call_id: "tc_bad", error: { code: "parse_error" } }));
    upstream.ws.send(JSON.stringify({
      type: "response.tool_call.done", tool_call_id: "tc_1",
      call: { name: "delegate_to_kulo", arguments: JSON.stringify({ request: "查一下日程", delivery: "voice" }) },
    }));
    // Duplicate tool_call_id is ignored.
    upstream.ws.send(JSON.stringify({
      type: "response.tool_call.done", tool_call_id: "tc_1",
      call: { name: "delegate_to_kulo", arguments: { request: "重复", delivery: "voice" } },
    }));
    await vi.waitFor(() => expect(delegated).toHaveBeenCalledTimes(1));
    expect(delegated).toHaveBeenCalledWith(expect.objectContaining({ id: "tc_1", text: "查一下日程", delivery: "voice" }));

    // Intermediate progress goes via standalone_event; final result goes once via input.tool_result; further updates go via standalone_event.
    conn.sendTaskResult("tc_1", "正在抓取画面", false);
    conn.sendTaskResult("tc_1", "已提交任务", true);
    conn.sendTaskResult("tc_1", "任务完成", true);
    await vi.waitFor(() => expect(upstream.received.filter((m) => m.type === "input.tool_result")).toHaveLength(1));
    expect(upstream.received.filter((m) => m.type === "input.tool_result")).toEqual([
      { type: "input.tool_result", tool_call_id: "tc_1", content: "已提交任务" },
    ]);
    expect(upstream.received.filter((m) => m.type === "input.standalone_event").length).toBeGreaterThanOrEqual(2);

    conn.close();
    await conn.closed;
  });

  it("runs a full KuloVoiceCalls WS video call with frames transport, live tools, and TURN video guard", async () => {
    const srv = await mockMiniCpmoServer();
    const cfg: VoiceCallConfiguration = {
      provider: "minicpmo", baseUrl: srv.baseUrl, modelId: "MiniCPM-o-5.5", voice: "zh", apiKey: KEY, autoAttachFrame: true,
    };
    const calls = new KuloVoiceCalls({
      voice: { liveConfig: async () => cfg },
      context: async () => ({ instructions: "Call instructions", history: [] }),
      delegate: vi.fn(async () => ({ ticketId: "tk_1" })),
      transcript: vi.fn(async () => true),
      summary: vi.fn(async () => undefined),
    });
    registerCleanup(() => calls.close());

    // Official TURN blocks video call creation.
    await expect(calls.create({
      topicId: "root", clientId: "web", principalId: "owner", commandId: "cmd-turn", video: true, disallowVideo: true,
    })).rejects.toMatchObject({ code: "turn_media_restricted" });

    // Direct video call creates WS frames transport with liveTools.
    const session = await calls.create({ topicId: "root", clientId: "web", principalId: "owner", commandId: "cmd-video", video: true });
    expect(session).toMatchObject({ inputSampleRate: 16000, outputSampleRate: 24000, videoTransport: "frames", liveTools: true });
    expect(session.transport).toBeUndefined();

    const client = new ClientSocket();
    await calls.attach(session.id, "owner", client as unknown as WebSocket);
    await vi.waitFor(() => expect(client.events).toContainEqual({ type: "state", state: "listening" }));

    client.input({ type: "video", source: "camera" });
    client.input({ type: "video.frame", jpeg: MINICPMO_PLACEHOLDER_FRAME_JPEG });
    client.input({ type: "audio", data: pcm16B64(16000, 500) });

    const upstream = srv.connections[0]!;
    await vi.waitFor(() => expect(upstream.received.some((m) => m.type === "input.append")).toBe(true));
    const append = upstream.received.find((m) => m.type === "input.append") as { input: { video_frames: string[] } };
    expect(append.input.video_frames).toEqual([MINICPMO_PLACEHOLDER_FRAME_JPEG]);

    await calls.end(session.id, "owner");
  });

  it("keeps the 1-second silence clock running while muted, handles setWatch, and maps protocol errors cleanly", async () => {
    const srv = await mockMiniCpmoServer();
    const events: VoiceCallEvent[] = [];
    const conn = await openVoiceLive({
      provider: "minicpmo", baseUrl: srv.baseUrl, modelId: "MiniCPM-o-5.5", voice: "zh", apiKey: KEY,
      liveMode: "video", instructions: "Watch test", history: [],
      onEvent: (e) => events.push(e), onDelegate: vi.fn(),
    });
    const upstream = srv.connections[0]!;
    conn.setMuted(true);
    const watched = await conn.setWatch?.("屏幕出现报错时提醒我", () => true);
    expect(watched).toBe(true);
    await vi.waitFor(() => {
      expect(upstream.received.some((m) => m.type === "input.standalone_event" && String(m.content).includes("屏幕出现报错时提醒我"))).toBe(true);
    });

    // Wait for 1-second silence pump while muted.
    await vi.waitFor(() => {
      expect(upstream.received.filter((m) => m.type === "input.append").length).toBeGreaterThanOrEqual(1);
    }, { timeout: 3000 });
    const silentUnit = upstream.received.find((m) => m.type === "input.append") as { input: { audio_base64: string; video_frames: string[] } };
    expect(Buffer.from(silentUnit.input.audio_base64, "base64").every((b) => b === 0)).toBe(true);
    expect(silentUnit.input.video_frames).toEqual([MINICPMO_PLACEHOLDER_FRAME_JPEG]);

    // Simulate server timeout close.
    upstream.ws.send(JSON.stringify({ type: "session.closed", reason: "timeout" }));
    await conn.closed;
    expect(events).toContainEqual(expect.objectContaining({ type: "error", code: "voice_live_disconnected" }));
  });
});
