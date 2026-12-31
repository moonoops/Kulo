import { EventEmitter } from "node:events";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { KuloVoiceCalls, type VoiceCallSummaryInput } from "../packages/hub/src/voice-calls.js";
import type { VoiceLiveConnection } from "../packages/hub/src/voice-live-adapters.js";

class MockVoiceSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly textFrames: Record<string, unknown>[] = [];
  readonly binaryFrames: Buffer[] = [];
  send(data: string | Uint8Array, opts?: { binary?: boolean }) {
    if (opts?.binary || data instanceof Uint8Array) {
      this.binaryFrames.push(Buffer.from(data));
    } else {
      this.textFrames.push(JSON.parse(String(data)));
    }
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
  rxText(msg: Record<string, unknown>) {
    this.emit("message", Buffer.from(JSON.stringify(msg)), false);
  }
  rxBinary(bytes: Uint8Array) {
    this.emit("message", Buffer.from(bytes), true);
  }
}

function makeSinePcm16(sampleRate: number, durationMs: number): Buffer {
  const samples = Math.round((sampleRate * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12_000), i * 2);
  }
  return buf;
}

describe("Stage 2: WS binary Opus framing, WASM transcoder & Hub negotiation", () => {
  it("encodes and decodes kulo-voice-bin-v1 frames with strict bounds", () => {
    const payload = Uint8Array.of(0xf8, 0x01, 0x02, 0x03, 0x04);
    const wire = P.encodeVoiceBinaryFrame({
      type: P.VoiceBinaryFrameType.AudioOut,
      playbackSeq: 42,
      durationMs: 20,
      payload,
    });
    expect(wire.byteLength).toBe(P.VOICE_BINARY_HEADER_BYTES + payload.byteLength);
    const dec = P.decodeVoiceBinaryFrame(wire);
    expect(dec.type).toBe(P.VoiceBinaryFrameType.AudioOut);
    expect(dec.playbackSeq).toBe(42);
    expect(dec.durationMs).toBe(20);
    expect([...dec.payload]).toEqual([...payload]);
    expect(P.voiceBinaryPlaybackId(42)).toBe("b:42");
    expect(P.normalizeVoiceAudioCodecs(["opus", "pcm16", "opus"])).toEqual(["opus", "pcm16"]);
    expect(P.normalizeVoiceAudioCodecs(["mp3"])).toBeUndefined();

    expect(() => P.decodeVoiceBinaryFrame(new Uint8Array(7))).toThrow();
    expect(() => P.decodeVoiceBinaryFrame(Uint8Array.of(0x21, 0, 0, 0, 1, 0, 20, 1))).toThrow();
    expect(() => P.decodeVoiceBinaryFrame(Uint8Array.of(0x19, 0, 0, 0, 1, 0, 20, 1))).toThrow();
    expect(() => P.encodeVoiceBinaryFrame({
      type: P.VoiceBinaryFrameType.AudioIn,
      playbackSeq: 0,
      durationMs: 20,
      payload: new Uint8Array(P.VOICE_BINARY_MAX_PAYLOAD_BYTES + 1),
    })).toThrow();
  });

  it("transcodes 16kHz/24kHz PCM16 <-> Opus via WASM libopus with high compression", () => {
    expect(E.isVoiceOpusAvailable()).toBe(true);
    const codec = new E.VoiceOpusTranscoder({ inputSampleRate: 16_000, outputSampleRate: 24_000 });
    try {
      const pcm24 = makeSinePcm16(24_000, 60); // 3 x 20ms frames = 2880 bytes
      const frames = codec.encodePcm16Chunk(pcm24);
      expect(frames).toHaveLength(3);
      for (const f of frames) {
        expect(f.durationMs).toBe(20);
        expect(f.opus.byteLength).toBeGreaterThan(5);
        expect(f.opus.byteLength).toBeLessThan(200);
      }

      // Encode a 16kHz client frame and decode back to 16kHz PCM16
      const clientEnc = new E.VoiceOpusTranscoder({ inputSampleRate: 16_000, outputSampleRate: 16_000 });
      try {
        const clientFrames = clientEnc.encodePcm16Chunk(makeSinePcm16(16_000, 20));
        expect(clientFrames).toHaveLength(1);
        const decoded = codec.decodeToPcm16(clientFrames[0]!.opus);
        expect(decoded.byteLength).toBe(640); // 320 samples * 2 bytes
      } finally {
        clientEnc.close();
      }
      codec.resetOutput();
    } finally {
      codec.close();
    }
  });

  it("negotiates binary Opus in KuloVoiceCalls, tracks playback ledger & keeps legacy PCM16 compatible", async () => {
    const upstreamAudio: string[] = [];
    let emitUpstream!: (ev: P.VoiceCallEvent) => void;
    let closeUpstream!: () => void;
    const summaries: VoiceCallSummaryInput[] = [];

    const calls = new KuloVoiceCalls({
      voice: { liveConfig: async () => ({ provider: "gemini", modelId: "gemini-live-1", voice: "Kore", apiKey: "test-key" }) },
      context: async () => ({ history: [], instructions: "be helpful" }),
      transcript: async () => true,
      delegate: async () => undefined,
      summary: async (s) => { summaries.push(s); },
      openLive: async (input) => {
        emitUpstream = input.onEvent;
        const closed = new Promise<void>((r) => { closeUpstream = r; });
        const conn: VoiceLiveConnection = {
          inputSampleRate: 16_000,
          outputSampleRate: 24_000,
          closed,
          sendAudio: (b64) => { upstreamAudio.push(b64); },
          setMuted: () => undefined,
          sendTaskResult: () => undefined,
          sendContext: () => undefined,
          sendNotification: () => undefined,
          close: () => closeUpstream(),
        };
        queueMicrotask(() => input.onEvent({ type: "state", state: "listening" }));
        return conn;
      },
    });

    // 1. Legacy client (no audioCodecs) stays PCM16 without audioCodec noise
    const legacy = await calls.create({
      topicId: "root", clientId: "legacy-1", principalId: "dev-legacy", commandId: "cmd-legacy",
    });
    expect(legacy.audioCodec).toBeUndefined();
    await calls.end(legacy.id, "dev-legacy");

    // 2. Opus-capable client negotiates binary Opus
    const session = await calls.create({
      topicId: "root", clientId: "web-1", principalId: "dev-opus", commandId: "cmd-opus",
      audioCodecs: ["opus", "pcm16"],
    });
    expect(session.audioCodec).toBe("opus");
    const sock = new MockVoiceSocket();
    await calls.attach(session.id, "dev-opus", sock as never);

    // Client sends 20ms binary Opus frame -> Hub decodes to 16kHz PCM16 for upstream
    const clientOpus = new E.VoiceOpusTranscoder({ inputSampleRate: 16_000, outputSampleRate: 16_000 });
    const [inPkt] = clientOpus.encodePcm16Chunk(makeSinePcm16(16_000, 20));
    clientOpus.close();
    sock.rxBinary(P.encodeVoiceBinaryFrame({
      type: P.VoiceBinaryFrameType.AudioIn,
      playbackSeq: 0,
      durationMs: 20,
      payload: inPkt!.opus,
    }));
    expect(upstreamAudio).toHaveLength(1);
    expect(Buffer.from(upstreamAudio[0]!, "base64").byteLength).toBe(640);

    // Upstream sends 40ms of 24kHz PCM16 -> Hub emits 2 binary Opus frames (seq 1 & 2), no JSON audio
    const outPcm = makeSinePcm16(24_000, 40);
    emitUpstream({ type: "audio", data: outPcm.toString("base64"), sampleRate: 24_000 });
    expect(sock.textFrames.some((m) => m.type === "audio")).toBe(false);
    expect(sock.binaryFrames).toHaveLength(2);
    const f1 = P.decodeVoiceBinaryFrame(sock.binaryFrames[0]!);
    const f2 = P.decodeVoiceBinaryFrame(sock.binaryFrames[1]!);
    expect([f1.type, f1.playbackSeq, f1.durationMs]).toEqual([P.VoiceBinaryFrameType.AudioOut, 1, 20]);
    expect([f2.type, f2.playbackSeq, f2.durationMs]).toEqual([P.VoiceBinaryFrameType.AudioOut, 2, 20]);

    // Client confirms playback of both frames + saves a transcript so summary runs
    sock.rxText({ type: "audio.played", playbackId: P.voiceBinaryPlaybackId(1) });
    sock.rxText({ type: "audio.played", playbackId: P.voiceBinaryPlaybackId(2) });
    emitUpstream({ type: "transcript", role: "assistant", text: "Hello", final: true, id: "t1" });

    await calls.end(session.id, "dev-opus");
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.playback?.outputMs).toBe(40);
    expect(summaries[0]!.playback?.renderedMs).toBe(40);
    await calls.close();
  });
});
