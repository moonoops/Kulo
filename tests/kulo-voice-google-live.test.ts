import { EventEmitter } from "node:events";
import http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultProtocolAdapterForModel, defaultVoicesForAdapter, inferModelPurpose,
  isGoogleLiveDuplexModel, isGoogleLiveVideoModel, supportsLiveVideo, supportsWebRtcLiveVideo, supportsWsLiveVideo,
  type VoiceCallEvent,
} from "@kulo/protocol";
import { lookupModelInCatalog, type ModelMetadataCatalog } from "../packages/hub/src/model-metadata-parser.js";
import { nonChatConfigToProviderModelItem } from "../packages/hub/src/provider-connections.js";
import { KuloVoiceCalls, type VoiceCallConfiguration } from "../packages/hub/src/voice-calls.js";
import { openVoiceLive } from "../packages/hub/src/voice-live-adapters.js";
import { buildGoogleLiveInteractionsEndpoint } from "../packages/hub/src/voice-live-google-interactions.js";
import { MINICPMO_PLACEHOLDER_FRAME_JPEG } from "../packages/hub/src/voice-live-minicpmo.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv } from "./helpers/temp-env.js";

const KEY = "syn-google-live-key";
const EMPTY_CATALOG: ModelMetadataCatalog = { version: 1, generatedAt: 0, providers: {}, models: {} };

function pcm16B64(sampleCount: number, value = 512): string {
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

async function mockWsServer(onMessage: (ws: WebSocket, msg: Record<string, unknown>, received: Record<string, unknown>[]) => void) {
  const connections: Array<{ url: string; headers: http.IncomingHttpHeaders; received: Record<string, unknown>[]; ws: WebSocket }> = [];
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, sock, head) => {
    wss.handleUpgrade(req, sock, head, (ws) => {
      const received: Record<string, unknown>[] = [];
      const rec = { url: req.url ?? "", headers: req.headers, received, ws };
      connections.push(rec);
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        received.push(msg);
        onMessage(ws, msg, received);
      });
    });
  });
  const port = await listenServer(server);
  registerCleanup(() => new Promise<void>((r) => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    server.close(() => r());
  }));
  return { baseUrl: `http://127.0.0.1:${port}`, connections };
}

beforeEach(() => stubEnv({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("Google Live model classification, voices, and video capabilities", () => {
  it("classifies Vertex and Gemini Live models, expands voices, and enables WS video except audio-only models", () => {
    for (const id of ["gemini-3.8-live", "gemini-live-1", "gemini-live-duplex-1", "gemini-4-live", "gemini-live-2.5-flash-native-audio"]) {
      expect(inferModelPurpose({ id }), id).toBe("live");
      expect(isGoogleLiveVideoModel(id), id).toBe(true);
      expect(supportsWsLiveVideo({ provider: "gemini", modelId: id }), id).toBe(true);
      expect(supportsWsLiveVideo({ provider: "vertex", modelId: id }), id).toBe(true);
      expect(supportsLiveVideo({ provider: "vertex", modelId: id }), id).toBe(true);
      expect(supportsWebRtcLiveVideo({ provider: "gemini", modelId: id }), id).toBe(false);
    }

    for (const id of ["gemini-4-live-translate", "gemini-3.5-live-translate", "gemini-transcribe-live-1"]) {
      expect(isGoogleLiveVideoModel(id), id).toBe(false);
      expect(supportsWsLiveVideo({ provider: "gemini", modelId: id }), id).toBe(false);
      expect(supportsLiveVideo({ provider: "vertex", modelId: id }), id).toBe(false);
    }

    expect(isGoogleLiveDuplexModel("gemini-live-duplex-1")).toBe(true);
    expect(isGoogleLiveDuplexModel("gemini-live-1")).toBe(false);
    expect(defaultProtocolAdapterForModel("live", "gemini-3.8-live", "google-vertex")).toBe("vertex-live");
    expect(defaultProtocolAdapterForModel("live", "gemini-live-1", "google-generative-ai")).toBe("gemini-live");

    const vertexItem = nonChatConfigToProviderModelItem({ id: "gemini-3.8-live", purpose: "live", protocolAdapter: "gemini-live" }, "google-vertex");
    expect(vertexItem.protocolAdapter).toBe("vertex-live");

    expect(defaultVoicesForAdapter("vertex-live", "gemini-3.8-live")).toHaveLength(30);
    expect(defaultVoicesForAdapter("gemini-live", "gemini-live-1")).toHaveLength(33);
    const duplexVoices = defaultVoicesForAdapter("gemini-live", "gemini-live-duplex-1");
    expect(duplexVoices).toHaveLength(33);
    expect(duplexVoices[0]).toBe("Fola");
    expect(duplexVoices).toContain("Kore");

    expect(lookupModelInCatalog(EMPTY_CATALOG, "gemini-3.8-live", { api: "google-vertex" })?.purpose).toBe("live");
    expect(lookupModelInCatalog(EMPTY_CATALOG, "gemini-live-1", { api: "google-generative-ai" })?.inputModalities).toContain("video");
    expect(lookupModelInCatalog(EMPTY_CATALOG, "gemini-live-duplex-1", { api: "google-generative-ai" })?.inputModalities).toContain("video");
  });

  it("builds official and custom Live Interactions WebSocket URLs", () => {
    expect(buildGoogleLiveInteractionsEndpoint({})).toBe("wss://generativelanguage.googleapis.com/v1beta/interactions/live");
    expect(buildGoogleLiveInteractionsEndpoint({ baseUrl: "https://proxy.example.com/google/v1beta" })).toBe(
      "wss://proxy.example.com/google/v1beta/interactions/live",
    );
    expect(buildGoogleLiveInteractionsEndpoint({ baseUrl: "http://127.0.0.1:9000/v1beta/interactions/live" })).toBe(
      "ws://127.0.0.1:9000/v1beta/interactions/live",
    );
  });
});

describe("BidiGenerateContent Vertex project/location routing, video frames, and gemini-live-1 async tools", () => {
  it("routes Vertex project/location model paths, accepts Bearer tokens, and streams JPEG video frames", async () => {
    const srv = await mockWsServer((ws, msg) => {
      if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
    });
    const events: VoiceCallEvent[] = [];
    const conn = await openVoiceLive({
      provider: "vertex",
      baseUrl: srv.baseUrl,
      vertexProject: "my-gcp-project",
      vertexLocation: "us-central1",
      modelId: "gemini-3.8-live",
      voice: "Kore",
      apiKey: "ya29.test-oauth-bearer",
      liveMode: "video",
      onEvent: (e) => events.push(e),
      onDelegate: vi.fn(),
    });
    expect(srv.connections).toHaveLength(1);
    expect(srv.connections[0]!.url).toBe("/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent");
    expect(srv.connections[0]!.headers.authorization).toBe("Bearer ya29.test-oauth-bearer");
    expect(srv.connections[0]!.headers["x-goog-api-key"]).toBeUndefined();
    expect(srv.connections[0]!.received[0]).toMatchObject({
      setup: { model: "projects/my-gcp-project/locations/us-central1/publishers/google/models/gemini-3.8-live" },
    });

    conn.sendVideoFrame?.(MINICPMO_PLACEHOLDER_FRAME_JPEG);
    await vi.waitFor(() => expect(srv.connections[0]!.received.some((m) => Boolean((m.realtimeInput as Record<string, unknown> | undefined)?.video))).toBe(true));
    expect(srv.connections[0]!.received.at(-1)).toEqual({
      realtimeInput: { video: { data: MINICPMO_PLACEHOLDER_FRAME_JPEG, mimeType: "image/jpeg" } },
    });

    conn.close();
    await conn.closed;
  });

  it("enables NON_BLOCKING async function calling and video frames for gemini-live-1", async () => {
    const srv = await mockWsServer((ws, msg) => {
      if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
    });
    const delegated = vi.fn();
    const conn = await openVoiceLive({
      provider: "gemini",
      baseUrl: srv.baseUrl,
      modelId: "gemini-live-1",
      voice: "Aoede",
      apiKey: KEY,
      liveMode: "video",
      onEvent: vi.fn(),
      onDelegate: delegated,
    });
    const setup = srv.connections[0]!.received[0]!.setup as Record<string, any>;
    expect(setup.model).toBe("models/gemini-live-1");
    expect(setup.tools[0].functionDeclarations[0]).toMatchObject({ name: "delegate_to_kulo", behavior: "NON_BLOCKING" });

    srv.connections[0]!.ws.send(JSON.stringify({
      toolCall: { functionCalls: [{ id: "call_live_1", name: "delegate_to_kulo", args: { request: "查一下日程", delivery: "voice" } }] },
    }));
    await vi.waitFor(() => expect(delegated).toHaveBeenCalledWith({ id: "call_live_1", text: "查一下日程", delivery: "voice" }));

    conn.sendTaskResult("call_live_1", "正在查询", false);
    conn.sendTaskResult("call_live_1", "今天下午 3 点开会", true);
    await vi.waitFor(() => expect(srv.connections[0]!.received.filter((m) => m.toolResponse)).toHaveLength(2));
    const responses = srv.connections[0]!.received.filter((m) => m.toolResponse);
    expect(responses[0]).toMatchObject({ toolResponse: { functionResponses: [{ id: "call_live_1", scheduling: "SILENT", willContinue: true }] } });
    expect(responses[1]).toMatchObject({ toolResponse: { functionResponses: [{ id: "call_live_1", scheduling: "WHEN_IDLE", willContinue: false }] } });

    conn.close();
    await conn.closed;
  });
});

describe("Gemini Live Duplex 1 (Live Interactions API) adapter & KuloVoiceCalls integration", () => {
  it("runs interaction.create, zero-PCM keepalive, video frames, transcripts, tools, reconnection, and interaction.complete", async () => {
    const srv = await mockWsServer((ws, msg) => {
      if (msg.event_type === "interaction.create") {
        ws.send(JSON.stringify({ event_type: "interaction.created", interaction_id: "int_duplex_1" }));
      } else if (msg.event_type === "interaction.connect") {
        ws.send(JSON.stringify({ event_type: "interaction.connected" }));
      } else if (msg.event_type === "interaction.complete") {
        ws.send(JSON.stringify({ event_type: "interaction.completed" }));
      }
    });

    const events: VoiceCallEvent[] = [];
    const delegated = vi.fn();
    const conn = await openVoiceLive({
      provider: "gemini",
      baseUrl: srv.baseUrl,
      modelId: "gemini-live-duplex-1",
      voice: "Fola",
      apiKey: KEY,
      liveMode: "video",
      history: [{ role: "user", text: "之前聊过项目进度" }],
      onEvent: (e) => events.push(e),
      onDelegate: delegated,
    });

    expect(srv.connections).toHaveLength(1);
    expect(srv.connections[0]!.url).toBe("/v1beta/interactions/live");
    expect(srv.connections[0]!.headers["x-goog-api-key"]).toBe(KEY);
    expect(srv.connections[0]!.received[0]).toMatchObject({
      event_type: "interaction.create",
      model: "gemini-live-duplex-1",
      store: false,
      system_instruction: expect.stringContaining("之前聊过项目进度"),
      generation_config: {
        thinking_level: "medium",
        speech_config: [{ voice: "Fola" }],
        audio_config: { input_stream: "audio/pcm;rate=16000", vad_mode: "auto" },
      },
    });

    // Audio, mute (keepalive continues without input.audio.stop), and 1 FPS video frames
    conn.sendAudio(pcm16B64(1600));
    conn.setMuted(true);
    conn.sendVideoFrame?.(MINICPMO_PLACEHOLDER_FRAME_JPEG);
    await new Promise((r) => setTimeout(r, 260));
    const sent = srv.connections[0]!.received;
    expect(sent.some((m) => m.event_type === "input.video.append" && m.mime_type === "image/jpeg")).toBe(true);
    expect(sent.some((m) => m.event_type === "input.audio.stop")).toBe(false);
    expect(sent.filter((m) => m.event_type === "input.audio.append").length).toBeGreaterThanOrEqual(2);

    // Mid-session sendContext/sendNotification must not emit unsupported discrete `input` turns on duplex-1
    conn.sendContext("camera switched");
    expect(sent.some((m) => m.event_type === "input")).toBe(false);

    // Server audio & transcripts (skip interim)
    const ws1 = srv.connections[0]!.ws;
    ws1.send(JSON.stringify({ event_type: "output.audio.append", data: pcm16B64(480) }));
    ws1.send(JSON.stringify({ event_type: "output.transcript.start", transcript_id: "t1", source: "model" }));
    ws1.send(JSON.stringify({ event_type: "output.transcript.delta", transcript_id: "t1", transcription_type: "interim", text: "ignored" }));
    ws1.send(JSON.stringify({ event_type: "output.transcript.delta", transcript_id: "t1", transcription_type: "final", text: "我看" }));
    ws1.send(JSON.stringify({ event_type: "output.transcript.delta", transcript_id: "t1", transcription_type: "final", text: "到了。" }));
    ws1.send(JSON.stringify({ event_type: "output.transcript.stop", transcript_id: "t1" }));
    await vi.waitFor(() => expect(events.some((e) => e.type === "transcript" && e.final && e.text === "我看到了。")).toBe(true));
    expect(events.some((e) => e.type === "audio" && e.sampleRate === 24000)).toBe(true);

    // Async function_call -> interim ignored, final sends function_result once
    ws1.send(JSON.stringify({
      event_type: "function_call",
      call_id: "fc_dup_1",
      name: "delegate_to_kulo",
      arguments: { request: "帮我查一下部署状态", delivery: "voice" },
    }));
    await vi.waitFor(() => expect(delegated).toHaveBeenCalledWith({ id: "fc_dup_1", text: "帮我查一下部署状态", delivery: "voice" }));
    conn.sendTaskResult("fc_dup_1", "查询中...", false);
    conn.sendTaskResult("fc_dup_1", "部署一切正常", true);
    await vi.waitFor(() => expect(srv.connections[0]!.received.filter((m) => m.event_type === "function_result")).toHaveLength(1));
    expect(srv.connections[0]!.received.find((m) => m.event_type === "function_result")).toMatchObject({
      event_type: "function_result",
      call_id: "fc_dup_1",
      name: "delegate_to_kulo",
      is_error: false,
      result: { output: "部署一切正常", status: "completed" },
    });

    // Server-initiated reconnection
    ws1.send(JSON.stringify({ event_type: "interaction.requires_reconnection" }));
    await vi.waitFor(() => expect(srv.connections).toHaveLength(2));
    await vi.waitFor(() => expect(srv.connections[1]!.received[0]).toEqual({ event_type: "interaction.connect", id: "int_duplex_1" }));
    expect(events).toContainEqual({ type: "state", state: "reconnecting" });

    // Clean shutdown sends interaction.complete
    conn.close();
    await conn.closed;
    expect(srv.connections[1]!.received.some((m) => m.event_type === "interaction.complete")).toBe(true);
  });

  it("bridges WS video frames end-to-end through KuloVoiceCalls for Vertex gemini-3.8-live", async () => {
    const srv = await mockWsServer((ws, msg) => {
      if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
    });
    const cfg: VoiceCallConfiguration = {
      provider: "vertex",
      baseUrl: srv.baseUrl,
      vertexProject: "proj-live",
      vertexLocation: "asia-south1",
      modelId: "gemini-3.8-live",
      voice: "Kore",
      apiKey: KEY,
    };
    const calls = new KuloVoiceCalls({
      voice: { liveConfig: async () => cfg },
      context: async () => ({ history: [], instructions: "Call instructions." }),
      transcript: async () => undefined,
      delegate: async () => undefined,
    });
    const session = await calls.create({ topicId: "root", clientId: "c1", principalId: "p1", commandId: "cmd1", video: true });
    expect(session.videoTransport).toBe("frames");
    expect(session.liveTools).toBe(true);

    const sock = new ClientSocket();
    await calls.attach(session.id, "p1", sock as unknown as WebSocket);
    sock.input({ type: "video", source: "camera" });
    sock.input({ type: "video.frame", jpeg: MINICPMO_PLACEHOLDER_FRAME_JPEG });
    await vi.waitFor(() => expect(srv.connections[0]!.received.some((m) => Boolean((m.realtimeInput as Record<string, unknown> | undefined)?.video))).toBe(true));

    await calls.close();
  });
});
