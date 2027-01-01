import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import viteConfig from "../../../vite.config";
import { getLanguage, setLanguage } from "../../kulo-i18n";
import { KULO_ICONS } from "../../kulo-icons";
import { CallStatusIcon } from "./call-status-icon";
import { decodePcm16, formatVoiceCallError, mergeVoiceCaption, MicrophoneActivity,
  pcm16Base64, Pcm16Resampler, rootMeanSquare, VOICE_CAPTURE_WORKLET_URL, VoicePlayback, type ActiveVoiceCall,
} from "./use-voice-call";
import { VoiceCallErrorAlert, VoiceCallErrorBanner } from "./voice-call-error-banner";
import { VoiceCallPanel, voiceCallStatus, VoiceShareBanner } from "./voice-call-panel";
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

  it("merges interleaved anonymous captions without overwriting older turns at the rolling limit", () => {
    let caps: ActiveVoiceCall["captions"] = [];
    for (let i = 0; i < 90; i++) {
      caps = mergeVoiceCaption(caps, { type: "transcript", role: "user", text: String(i), final: true });
    }
    expect(caps).toHaveLength(80);
    expect(new Set(caps.map((c) => c.id)).size).toBe(80);
    expect(caps.at(-2)?.text).toBe("88");
    caps = mergeVoiceCaption(caps, { type: "transcript", role: "user", text: "打", final: false });
    caps = mergeVoiceCaption(caps, { type: "transcript", role: "assistant", text: "好", final: false });
    caps = mergeVoiceCaption(caps, { type: "transcript", role: "user", text: "打开", final: true });
    expect(caps.slice(-2).map((c) => c.text)).toEqual(["打开", "好"]);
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
    const played = vi.fn();
    playback.enqueue(packet, 24000, played);
    playback.enqueue(packet, 24000, played);
    const stale = sources[1]!.onended!;
    expect(sources[1]!.start.mock.calls[0]![0]).toBeGreaterThan(sources[0]!.start.mock.calls[0]![0]);
    playback.interrupt();
    stale();
    expect(played).not.toHaveBeenCalled();
    expect(sources.slice(0, 2).every((s) => s.stop.mock.calls.length === 1)).toBe(true);
    ctx.currentTime = 3;
    playback.enqueue(packet, 24000, played);
    expect(sources[2]!.start).toHaveBeenCalledWith(3.015);
    expect(active.mock.calls).toEqual([[true], [false], [true]]);
    const done = sources[2]!.onended!;
    done();
    done();
    expect(played).toHaveBeenCalledTimes(1);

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
    ({ onHangup: vi.fn(), onToggleMute: vi.fn(), onToggleVideo: vi.fn(), onRetry: vi.fn(), onOpenChat: vi.fn() });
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

  it("identifies the selected member and original group in active and failed calls", () => {
    const target = { ...baseCall.target, groupRevision: 2, callee: { id: "neon", name: "Neon" } };
    expect(renderPanel({ target, minimized: true })).toContain("Neon · 项目讨论");
    expect(renderPanel({ target, state: "connecting" })).toContain("与Neon的通话");
    const failed: ActiveVoiceCall = { ...baseCall, target, state: "ended", error: "已退出", reselect: true };
    const error = render(<VoiceCallErrorAlert call={failed} onRetry={vi.fn()} onDismiss={vi.fn()} />);
    expect(error).toContain("Neon · 项目讨论");
    expect(error).not.toContain("重新通话");
    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
      call: { call: { ...baseCall, target, minimized: true } },
    } as unknown as voiceContext.VoiceWorkspace);
    expect(render(<VoiceShareBanner />)).toContain("Neon · 项目讨论");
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
      for (const tok of ['role="alert"', "alert--danger", "无法开始通话", "scrollbar", "max-h-24",
        "overflow-y-auto",
        "重新通话", "关闭"]) expect(startup).toContain(tok);
      expect(startup).not.toContain("检查权限");

      expect(render(<VoiceCallErrorAlert call={{ ...failed, startedAt: 1_000_000,
        error: "通话连接已断开" }} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toContain("通话已中断");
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
    it("shows the most recent caption for each participant, standby and the Live estimate", () => {
      const live = { mode: "voice" as const, standby: true, usage: { seconds: 50, estimatedUsd: 0.02468 },
        notice: "已记住", watch: vi.fn(), remember: vi.fn(), reply: vi.fn() };
      const captions = [...baseCall.captions, { role: "assistant" as const, text: "明天上午", final: false, id: "1" },
        { role: "user" as const, text: "好，继续", final: true, id: "2" }];
      const html = renderPanel({ captions, captionsEnabled: true, live });
      for (const label of ["字幕", "明天上午", "好，继续", "待机中，说话即可唤醒", "Live 预估 $0.0247", "已记住"]) expect(html).toContain(label);
      expect(html).not.toContain(baseCall.captions[0]!.text);
      expect(html).not.toContain("通话工具");
      expect(renderPanel({ captions, live })).not.toContain("明天上午");
    });

    const video = { camera: true, screen: true, busy: false };
    it("lets the user cancel a pending camera without indicating an active share or losing camera icon identity", () => {
      for (const state of ["connecting", "reconnecting", "listening"] as const) {
        const html = renderPanel({ state, video: { ...video, pending: "camera", busy: true } });
        expect(html).toContain(state === "connecting" ? "正在连接视频通话" : "正在开启摄像头");
        expect(html).not.toMatch(/<video|正在共享摄像头/);
        const cancel = controlsIn(html)!.match(/<button\b[^>]*aria-label="取消开启摄像头"[^>]*>[\s\S]*?<\/button>/)?.[0];
        expect(cancel).toBeDefined();
        expect(cancel).toContain('data-requesting="true"');
        if (state === "listening") {
          expect(cancel).toContain("kulo-voice-call-pending-ring");
        } else {
          expect(html).toContain("spinner");
          expect(controlsIn(html)).not.toMatch(/spinner|kulo-voice-call-pending-ring/);
        }
        expect(cancel).toContain(KULO_ICONS.video);
        expect(cancel).not.toContain(KULO_ICONS.close);
        expect(cancel).not.toMatch(/disabled=""|data-pending="true"|aria-pressed="true"/);
      }
      expect(renderPanel({ state: "listening", video: { ...video, pending: "screen", busy: true } })).toContain("正在开启共享屏幕");
    });
    it("names the active and alternative video actions in English", () => {
      const previous = getLanguage();
      try {
        setLanguage("en");
        const html = renderPanel({ video: { ...video, source: "screen", stream: {} as MediaStream } });
        expect(html).toContain('aria-label="Turn on camera"');
        expect(html).toContain('aria-label="Stop sharing screen"');
        expect(html).toContain('aria-label="Screen share preview"');
        expect(html).toContain("Sharing screen");
      } finally { setLanguage(previous); }
    });

    it("only offers negotiated video sources, keeping voice controls live through permission prompts and denial", () => {
      const cameraOnly = renderPanel({ video: { ...video, screen: false } });
      expect(cameraOnly).toContain('aria-label="开启摄像头"');
      expect(cameraOnly).not.toMatch(/共享屏幕|<video/);
      const busy = renderPanel({ video: { ...video, busy: true } });
      expect(busy).toContain("正在准备画面");
      const controls = controlsIn(busy)!.match(/<button\b[^>]*>/g)!;
      expect(controls.map((b) => b.includes('data-pending="true"'))).toEqual([false, true, true, false]);
      expect(controls.every((b) => !b.includes(' disabled=""'))).toBe(true);
      const denied = renderPanel({ video: { ...video, error: "请允许访问摄像头" } });
      expect(denied).toContain('role="alert">请允许访问摄像头');
      expect(denied).toContain('aria-label="挂断通话"');
      expect(denied).not.toMatch(/重新通话|<video|disabled=""/);
      const unavailable = renderPanel({ video: { camera: false, screen: false, busy: false, error: "视频不可用" } });
      expect(controlsIn(unavailable)!.match(/<button\b/g)).toHaveLength(2);
      expect(unavailable).toContain("视频不可用");
    });

    it.each([
      ["camera", "正在共享摄像头", "关闭摄像头", "共享屏幕", "摄像头预览"],
      ["screen", "正在共享屏幕", "停止共享屏幕", "开启摄像头", "共享屏幕预览"],
    ] as const)("previews %s privately and keeps a stop action when the sidebar collapses", (source, sharing, stop, other, preview) => {
      const active = { ...video, source, stream: {} as MediaStream };
      const html = renderPanel({ video: active, muted: true });
      const tag = html.match(/<video\b[^>]*>/)?.[0];
      expect(html).toContain(`class="kulo-voice-call-preview-frame" data-source="${source}"`);
      expect(tag).toContain(`data-source="${source}"`);
      expect(tag).toContain(preview);
      expect(tag).toMatch(/\bmuted=/i);
      expect(tag).toMatch(/\bplaysinline=/i);
      expect(tag).not.toMatch(/\b(src|controls)=/);
      expect(html).toContain(sharing);
      expect(controlsIn(html)).toContain(`aria-label="${stop}" aria-pressed="true"`);
      expect(controlsIn(html)).toContain(`aria-label="${other}" aria-pressed="false"`);
      expect(controlsIn(html)).toContain(KULO_ICONS[source === "camera" ? "video" : "screen-share"]);
      expect(controlsIn(html)).not.toContain(KULO_ICONS.stop);
      expect(renderPanel({ state: "ended", video: active })).not.toMatch(/<video|共享|摄像头/);

      const call: ActiveVoiceCall = { ...baseCall, video: active, minimized: true };
      vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({ call: { call, toggleVideo: vi.fn() } } as unknown as voiceContext.VoiceWorkspace);
      const banner = render(<VoiceShareBanner />);
      expect(banner).toContain(sharing);
      expect(banner).toContain(`>${stop}</button>`);
      expect(banner).not.toContain("<video");
      call.state = "ended";
      expect(render(<VoiceShareBanner />)).toBe("");
      call.state = "listening";
      call.video = video;
      expect(render(<VoiceShareBanner />)).toBe("");
    });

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
      const dialing = renderPanel({ state: "connecting", startedAt: undefined });
      expect(dialing).not.toContain('role="timer"');
      expect(dialing).not.toContain(`title="${baseCall.target.title}"`);
      expect(renderPanel({ state: "listening", startedAt: 1_190_000 })).toContain(">00:00");
      expect(voiceCallStatus({ state: "reconnecting", muted: true })).toBe("正在重连");
      const reconnecting = renderPanel({ state: "reconnecting", video: { camera: true, screen: true, busy: false } });
      expect(reconnecting).toContain("正在重连");
      expect(controlsIn(reconnecting)).toContain('aria-label="挂断通话"');
      expect(controlsIn(reconnecting)).not.toContain('aria-label="重新通话"');
      expect(render(<VoiceCallPanel call={null} {...handlers()} />)).toBe("");

      const fallbackNotice = renderPanel({ notice: "实时视频链路不可用，已切换为语音通话" });
      expect(fallbackNotice).toContain('role="status"');
      expect(fallbackNotice).toContain("实时视频链路不可用，已切换为语音通话");
      expect(renderPanel({ state: "ended", notice: "实时视频链路不可用，已切换为语音通话" })).not.toContain("实时视频链路不可用，已切换为语音通话");
    });
  });
});
