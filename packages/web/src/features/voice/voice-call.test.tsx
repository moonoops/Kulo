import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import viteConfig from "../../../vite.config";
import { KULO_ICONS } from "../../kulo-icons";
import { CallStatusIcon } from "./call-status-icon";
import { decodePcm16, formatVoiceCallError, mergeVoiceCaption, MicrophoneActivity,
  pcm16Base64, Pcm16Resampler, rootMeanSquare, VOICE_CAPTURE_WORKLET_URL, VoicePlayback, type ActiveVoiceCall,
} from "./use-voice-call";
import { VoiceCallErrorAlert, VoiceCallErrorBanner } from "./voice-call-error-banner";
import { VoiceCallPanel, voiceCallStatus } from "./voice-call-panel";
import * as voiceContext from "./voice-context";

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
    type Src = { onended: (() =>
      void) | null; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; connect: ReturnType<typeof vi.fn> };
    const sources: Src[] = [];
    const ctx = { currentTime: 2, destination: {}, createBuffer: vi.fn((_c: number, len: number, rate: number) =>
        ({ duration: len / rate, copyToChannel: vi.fn() })), createBufferSource: vi.fn(() => {
        const s: Src = { onended: null, start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), connect: vi.fn() };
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
    caps = mergeVoiceCaption(caps,
      { type: "transcript", id: "a1", role: "assistant", text: "我来查", final: false });
    caps = mergeVoiceCaption(caps, { type: "transcript", id: "u1", role: "user", text: "搜索资料", final: true });
    expect(caps).toEqual([{ id: "u1", role: "user", text: "搜索资料", final: true },
      { id: "a1", role: "assistant", text: "我来查", final: false }]);
    expect(mergeVoiceCaption([{ id: "t", role: "user", text: "你好", final: true }],
      { type: "transcript", id: "t", role: "assistant", text: "我在", final: true })).toHaveLength(2);
    expect([voiceCallStatus({ state: "listening", muted: true }),
      voiceCallStatus({ state: "ended", muted: true })]).toEqual(["麦克风已静音", "通话已结束"]);
  });
});

describe("VoiceCall UI", () => {
  const baseCall: ActiveVoiceCall = {
    target: { topicId: "topic-one", title: "项目讨论" }, state: "listening", startedAt: 1_000_000,
    muted: false, captionsEnabled: false,
    captions: [{ id: "u1", role: "user", text: "先把今天的安排过一遍。", final: true }], minimized: false,
  };
  const handlers = () =>
    ({ onHangup: vi.fn(), onToggleMute: vi.fn(), onRetry: vi.fn(), onOpenChat: vi.fn() });
  const renderPanel = (patch: Partial<ActiveVoiceCall> = {}, retryDisabled = false) =>
    render(<VoiceCallPanel call={{ ...baseCall, ...patch }} retryDisabled={retryDisabled} {...handlers()} />);
  const controlsIn = (html: string) =>
    html.match(/<div class="kulo-voice-call-controls"[^>]*>([\s\S]*?)<\/div>/)?.[1];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_185_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("CallStatusIcon distinguishes idle, connecting, active, muted, and ended call states", () => {
    expect(render(<CallStatusIcon />)).toContain(KULO_ICONS.waveform);
    const active = render(<CallStatusIcon state="listening" />);
    expect(active).toContain(KULO_ICONS.phone);
    expect(active).toContain("badge--success");
    for (const s of ["connecting", "reconnecting"] as const) {
      const html = render(<CallStatusIcon state={s} />);
      expect(html).toContain("spinner");
      expect(html).not.toContain("kulo-call-status-dot");
    }
    expect(render(<CallStatusIcon state="speaking" muted />)).toContain("badge--warning");
    expect(render(<CallStatusIcon state="ended" muted />)).not.toContain("kulo-call-status-dot");
  });

  describe("VoiceCallErrorBanner", () => {
    const failed: ActiveVoiceCall = { ...baseCall, state: "ended", startedAt: undefined,
      error: "无法初始化语音采集模块，请刷新页面后重试" };

    it("renders startup, interrupted, and microphone permission alerts cleanly", () => {
      const startup = render(<VoiceCallErrorAlert call={failed} onRetry={vi.fn()} onDismiss={vi.fn()} />);
      for (const tok of ['role="alert"', "alert--danger", "无法开始语音通话", "scrollbar", "max-h-24",
        "overflow-y-auto",
        "重新通话", "关闭"]) expect(startup).toContain(tok);
      expect(startup).not.toContain("检查权限");

      expect(render(<VoiceCallErrorAlert call={{ ...failed, startedAt: 1_000_000,
        error: "通话连接已断开" }} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toContain("语音通话已中断");
      expect(render(<VoiceCallErrorAlert call={{ ...failed, error: "麦克风访问未获允许",
        permissionRequired: "microphone" }} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toContain("检查权限");
      expect(render(<VoiceCallErrorAlert call={null} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toBe("");
      expect(render(<VoiceCallErrorAlert call={{ ...failed,
        state: "listening" }} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toBe("");
    });

    it.each([
      { connected: false, loading: false, recordingActive: false, expected: true },
      { connected: true, loading: true, recordingActive: false, expected: true },
      { connected: true, loading: false, recordingActive: true, expected: true },
      { connected: true, loading: false, recordingActive: false, expected: false },
    ])("disables retry when connected=$connected loading=$loading recording=$recordingActive",
      ({ connected, loading, recordingActive, expected }) => {
      vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
        loading, recordingActive, call: { call: failed, start: vi.fn(), hangup: vi.fn() },
      } as unknown as voiceContext.VoiceWorkspace);
      const retry = render(<VoiceCallErrorBanner connected={connected} />).match(/<button\b[^>]*>重新通话<\/button>/)?.[0];
      expect(retry?.includes('disabled=""')).toBe(expected);
    });
  });

  describe("VoiceCallPanel", () => {
    it.each(["connecting", "listening", "speaking", "working",
      "reconnecting"] as const)("renders compact topic, timer, and controls for %s", (state) => {
      const html = renderPanel({ state, captionsEnabled: true });
      expect(html).toContain('role="region" aria-label="与Kulo的通话"');
      expect(html).toContain('aria-label="通话时长" aria-live="off">03:05');
      expect(html).not.toMatch(/role="dialog"|字幕|先把今天的安排过一遍/);
      if (state === "connecting" || state === "reconnecting") expect(html).toContain('role="status"');
      else expect(html).not.toContain('role="status"');
      expect(controlsIn(html)!.match(/<button\b/g)).toHaveLength(2);
    });

    it("handles muted, ended, permission recovery, and retryDisabled states", () => {
      const muted = renderPanel({ muted: true, captionsEnabled: true });
      expect(muted.match(/<button\b[^>]*aria-label="取消静音"[^>]*>/)?.[0]).toContain('aria-pressed="true"');

      const ended = renderPanel({ minimized: true, state: "ended", error: "连接已断开" });
      expect(ended).toContain("通话已结束");
      expect(ended).toContain('role="alert">连接已断开');
      expect(ended).toContain('aria-label="重新通话"');
      expect(ended).toContain('aria-label="关闭通话"');

      expect(renderPanel({ state: "ended", error: "麦克风",
        permissionRequired: "microphone" })).toContain('aria-label="检查麦克风权限"');
      expect(renderPanel({ state: "ended" },
        true).match(/<button\b[^>]*aria-label="重新通话"[^>]*>/)?.[0]).toContain('disabled=""');
      expect(renderPanel({ state: "connecting", startedAt: undefined })).toContain(">00:00");
      expect(voiceCallStatus({ state: "reconnecting", muted: true })).toBe("正在重连");
      expect(render(<VoiceCallPanel call={null} {...handlers()} />)).toBe("");
    });
  });
});
