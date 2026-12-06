import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KULO_ICONS } from "../../kulo-icons";
import { CallStatusIcon } from "./call-status-icon";
import type { ActiveVoiceCall } from "./use-voice-call";
import { VoiceCallErrorAlert, VoiceCallErrorBanner } from "./voice-call-error-banner";
import { VoiceCallPanel, voiceCallStatus } from "./voice-call-panel";
import * as voiceContext from "./voice-context";

const baseCall: ActiveVoiceCall = {
  target: { topicId: "topic-one", title: "项目讨论" }, state: "listening", startedAt: 1_000_000,
  muted: false, captionsEnabled: false,
  captions: [{ id: "u1", role: "user", text: "先把今天的安排过一遍。", final: true }], minimized: false,
};
const handlers = () => ({ onHangup: vi.fn(), onToggleMute: vi.fn(), onRetry: vi.fn(), onOpenChat: vi.fn() });
const renderPanel = (patch: Partial<ActiveVoiceCall> = {}, retryDisabled = false) =>
  renderToStaticMarkup(<VoiceCallPanel call={{ ...baseCall, ...patch }} retryDisabled={retryDisabled} {...handlers()} />);
const controlsIn = (html: string) => html.match(/<div class="kulo-voice-call-controls"[^>]*>([\s\S]*?)<\/div>/)?.[1];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_185_000);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CallStatusIcon", () => {
  it("distinguishes idle, connecting, active, muted, and ended call states", () => {
    expect(renderToStaticMarkup(<CallStatusIcon />)).toContain(KULO_ICONS.waveform);
    const active = renderToStaticMarkup(<CallStatusIcon state="listening" />);
    expect(active).toContain(KULO_ICONS.phone);
    expect(active).toContain("badge--success");
    for (const s of ["connecting", "reconnecting"] as const) {
      const html = renderToStaticMarkup(<CallStatusIcon state={s} />);
      expect(html).toContain("spinner");
      expect(html).not.toContain("kulo-call-status-dot");
    }
    expect(renderToStaticMarkup(<CallStatusIcon state="speaking" muted />)).toContain("badge--warning");
    expect(renderToStaticMarkup(<CallStatusIcon state="ended" muted />)).not.toContain("kulo-call-status-dot");
  });
});

describe("VoiceCallErrorBanner", () => {
  const failed: ActiveVoiceCall = { ...baseCall, state: "ended", startedAt: undefined, error: "无法初始化语音采集模块，请刷新页面后重试" };

  it("renders startup, interrupted, and microphone permission alerts cleanly", () => {
    const startup = renderToStaticMarkup(<VoiceCallErrorAlert call={failed} onRetry={vi.fn()} onDismiss={vi.fn()} />);
    for (const tok of ['role="alert"', "alert--danger", "无法开始语音通话", "scrollbar", "max-h-24", "overflow-y-auto", "重新通话", "关闭"]) expect(startup).toContain(tok);
    expect(startup).not.toContain("检查权限");

    expect(renderToStaticMarkup(<VoiceCallErrorAlert call={{ ...failed, startedAt: 1_000_000, error: "通话连接已断开" }} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toContain("语音通话已中断");
    expect(renderToStaticMarkup(<VoiceCallErrorAlert call={{ ...failed, error: "麦克风访问未获允许", permissionRequired: "microphone" }} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toContain("检查权限");
    expect(renderToStaticMarkup(<VoiceCallErrorAlert call={null} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toBe("");
    expect(renderToStaticMarkup(<VoiceCallErrorAlert call={{ ...failed, state: "listening" }} onRetry={vi.fn()} onDismiss={vi.fn()} />)).toBe("");
  });

  it.each([
    { connected: false, loading: false, recordingActive: false, expected: true },
    { connected: true, loading: true, recordingActive: false, expected: true },
    { connected: true, loading: false, recordingActive: true, expected: true },
    { connected: true, loading: false, recordingActive: false, expected: false },
  ])("disables retry when connected=$connected loading=$loading recording=$recordingActive", ({ connected, loading, recordingActive, expected }) => {
    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
      loading, recordingActive, call: { call: failed, start: vi.fn(), hangup: vi.fn() },
    } as unknown as voiceContext.VoiceWorkspace);
    const retry = renderToStaticMarkup(<VoiceCallErrorBanner connected={connected} />).match(/<button\b[^>]*>重新通话<\/button>/)?.[0];
    expect(retry?.includes('disabled=""')).toBe(expected);
  });
});

describe("VoiceCallPanel", () => {
  it.each(["connecting", "listening", "speaking", "working", "reconnecting"] as const)("renders compact topic, timer, and controls for %s", (state) => {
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

    expect(renderPanel({ state: "ended", error: "麦克风", permissionRequired: "microphone" })).toContain('aria-label="检查麦克风权限"');
    expect(renderPanel({ state: "ended" }, true).match(/<button\b[^>]*aria-label="重新通话"[^>]*>/)?.[0]).toContain('disabled=""');
    expect(renderPanel({ state: "connecting", startedAt: undefined })).toContain(">00:00");
    expect(voiceCallStatus({ state: "reconnecting", muted: true })).toBe("正在重连");
    expect(renderToStaticMarkup(<VoiceCallPanel call={null} {...handlers()} />)).toBe("");
  });
});
