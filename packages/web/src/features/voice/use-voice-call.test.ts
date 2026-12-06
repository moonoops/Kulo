import { describe, expect, it, vi } from "vitest";
import viteConfig from "../../../vite.config";
import {
  decodePcm16, formatVoiceCallError, mergeVoiceCaption, MicrophoneActivity,
  pcm16Base64, Pcm16Resampler, rootMeanSquare, VOICE_CAPTURE_WORKLET_URL, VoicePlayback,
} from "./use-voice-call";
import { voiceCallStatus } from "./voice-call-panel";

describe("voice capture worklet, error formatting, and PCM transport", () => {
  it("never inlines worklet modules and formats errors without leaking data URIs", () => {
    expect(VOICE_CAPTURE_WORKLET_URL.length).toBeGreaterThan(0);
    expect(VOICE_CAPTURE_WORKLET_URL).not.toMatch(/^data:/i);
    const limit = viteConfig.build?.assetsInlineLimit;
    expect(typeof limit).toBe("function");
    if (typeof limit === "function") {
      expect(limit("/repo/packages/web/src/features/voice/voice-capture.worklet.js", Buffer.from("x"))).toBe(false);
      expect(limit("/repo/packages/web/src/features/voice/audio.worklet.mjs", Buffer.from("x"))).toBe(false);
      expect(limit("/repo/packages/web/src/assets/icon.png", Buffer.from("x"))).toBeUndefined();
    }

    const workletErr = formatVoiceCallError(new Error("Failed to load worklet module script: data:text/javascript;base64,Y2xhc3M="));
    expect(workletErr).toBe("无法初始化语音采集模块，请刷新页面后重试");
    expect(formatVoiceCallError(new Error("Unexpected script data:text/javascript;base64,YWJj failed"))).toBe("Unexpected script [data-url] failed");
    expect(formatVoiceCallError(new DOMException("missing", "NotFoundError"))).toBe("未找到麦克风");
    expect(formatVoiceCallError(new Error("语音连接已断开。"))).toBe("语音连接已断开。");
    expect(formatVoiceCallError("unknown")).toBe("通话连接失败，请重试");
  });

  it("resamples fractional clocks, encodes/decodes PCM16, and guards invalid audio", () => {
    const input = Float32Array.from({ length: 4410 }, (_, i) => Math.sin(i / 13) * 0.7);
    const whole = new Pcm16Resampler(44100, 16000).push(input);
    const chunked = new Pcm16Resampler(44100, 16000);
    const parts: number[] = [];
    for (let off = 0; off < input.length; off += 128) parts.push(...chunked.push(input.slice(off, off + 128)));
    expect(parts).toEqual([...whole]);
    expect(whole.length).toBeGreaterThanOrEqual(1599);

    const samples = new Pcm16Resampler(24000, 24000).push(Float32Array.of(-2, -0.5, 0, 0.5, 2, 0));
    expect([...samples]).toEqual([-32768, -16384, 0, 16384, 32767]);
    expect([...decodePcm16(pcm16Base64(samples))]).toEqual([...samples].map((v) => v / 32768));
    expect(rootMeanSquare(Float32Array.of(-0.5, 0.5))).toBe(0.5);
    expect(() => new Pcm16Resampler(0, 16000)).toThrow("采样率");
    expect(() => decodePcm16(btoa("odd"))).toThrow("格式");
    expect(() => decodePcm16("A".repeat(2 * 1024 * 1024 + 1))).toThrow("过大");
  });

  it("schedules/interrupts playback, tracks sustained mic activity, and merges captions", () => {
    const sources: Array<{ onended: (() => void) | null; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn> }> = [];
    const ctx = {
      currentTime: 2, destination: {},
      createBuffer: vi.fn((_c: number, len: number, rate: number) => ({ duration: len / rate, copyToChannel: vi.fn() })),
      createBufferSource: vi.fn(() => {
        const s = { onended: null, start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), connect: vi.fn() };
        sources.push(s);
        return s;
      }),
    };
    const active = vi.fn();
    const playback = new VoicePlayback(ctx as unknown as AudioContext, active);
    const packet = pcm16Base64(new Int16Array(2400));
    playback.enqueue(packet, 24000);
    playback.enqueue(packet, 24000);
    expect(sources[1]!.start.mock.calls[0]![0]).toBeGreaterThan(sources[0]!.start.mock.calls[0]![0]);
    playback.interrupt();
    expect(sources.slice(0, 2).every((s) => s.stop.mock.calls.length === 1)).toBe(true);
    ctx.currentTime = 3;
    playback.enqueue(packet, 24000);
    expect(sources[2]!.start).toHaveBeenCalledWith(3.015);
    expect(active.mock.calls).toEqual([[true], [false], [true]]);

    const act = new MicrophoneActivity();
    const loud = new Float32Array(480).fill(0.2);
    for (let i = 0; i < 9; i++) expect(act.observe(loud, 48000, i * 10)).toBe(false);
    expect(act.observe(loud, 48000, 90)).toBe(true);
    expect(act.isSpeaking(250)).toBe(true);
    expect(act.isSpeaking(400)).toBe(false);
    act.reset();
    expect(act.isSpeaking(430)).toBe(false);

    let caps = mergeVoiceCaption([], { type: "transcript", id: "u1", role: "user", text: "搜索", final: false });
    caps = mergeVoiceCaption(caps, { type: "transcript", id: "a1", role: "assistant", text: "我来查", final: false });
    caps = mergeVoiceCaption(caps, { type: "transcript", id: "u1", role: "user", text: "搜索资料", final: true });
    expect(caps).toEqual([{ id: "u1", role: "user", text: "搜索资料", final: true }, { id: "a1", role: "assistant", text: "我来查", final: false }]);
    expect(mergeVoiceCaption([{ id: "t", role: "user", text: "你好", final: true }], { type: "transcript", id: "t", role: "assistant", text: "我在", final: true })).toHaveLength(2);
    expect([voiceCallStatus({ state: "listening", muted: true }), voiceCallStatus({ state: "ended", muted: true })]).toEqual(["麦克风已静音", "通话已结束"]);
  });
});
