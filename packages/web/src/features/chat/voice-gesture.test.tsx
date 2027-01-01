import { act } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import { kuloRest } from "../../kulo-api";
import { setLanguage } from "../../kulo-i18n";
import { computeVoiceDragCancel, isHoldTooShort, VOICE_HOLD_THRESHOLD_MS, VOICE_MIN_HOLD_SECONDS } from "./voice-gesture";
import { uploadVoiceRecording } from "./voice-recorder";

let KuloComposer: typeof import("../../kulo-composer").KuloComposer;
const dom = createDomHarness();

let mockRecorder: {
  state: "inactive" | "recording";
  mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: (() => void) | null;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};
let stopTrack: ReturnType<typeof vi.fn>;

function installFakeAudioEnv() {
  stopTrack = vi.fn();
  const fakeStream = { getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => fakeStream) },
  });
  class FakeAudioContext {
    state = "running";
    createAnalyser() {
      return {
        fftSize: 256,
        getFloatTimeDomainData(buf: Float32Array) {
          buf.fill(0.18);
        },
      };
    }
    createMediaStreamSource() {
      return { connect: vi.fn() };
    }
    resume = vi.fn(async () => {});
    close = vi.fn(async () => { this.state = "closed"; });
  }
  class FakeMediaRecorder {
    static isTypeSupported = () => true;
    state: "inactive" | "recording" = "inactive";
    mimeType = "audio/webm";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    start = vi.fn(() => {
      this.state = "recording";
    });
    stop = vi.fn(() => {
      if (this.state === "inactive") return;
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["voice-bytes"], { type: "audio/webm" }) });
      this.onstop?.();
    });
    constructor() {
      mockRecorder = this;
    }
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
}

function pointerEvent(type: string, opts: { clientX?: number; clientY?: number; button?: number; pointerId?: number } = {}) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, {
    button: opts.button ?? 0,
    clientX: opts.clientX ?? 360,
    clientY: opts.clientY ?? 300,
    pointerId: opts.pointerId ?? 1,
  });
  return ev;
}

describe("voice-gesture pure helpers & upload", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("computes slide-left and drag-up cancel progress with hysteresis", () => {
    const start = computeVoiceDragCancel({ dx: 0, dy: 0, composerWidth: 400, overCancelTarget: false, prevArmed: false });
    expect(start).toMatchObject({ progress: 0, armed: false, showUpFloat: false });

    const armedLeft = computeVoiceDragCancel({ dx: -100, dy: 0, composerWidth: 400, overCancelTarget: false, prevArmed: false });
    expect(armedLeft.armed).toBe(true);
    expect(armedLeft.showUpFloat).toBe(false);

    // Stay armed while inside hysteresis band (between 0.62 and 0.85)
    const holdBand = computeVoiceDragCancel({ dx: -80, dy: 0, composerWidth: 400, overCancelTarget: false, prevArmed: true });
    expect(holdBand.armed).toBe(true);

    // Exit armed once dragged back below 0.62
    const disarmed = computeVoiceDragCancel({ dx: -50, dy: 0, composerWidth: 400, overCancelTarget: false, prevArmed: true });
    expect(disarmed.armed).toBe(false);

    // Upward drag shows floating cancel badge and arms past threshold
    const armedUp = computeVoiceDragCancel({ dx: 0, dy: -82, composerWidth: 400, overCancelTarget: false, prevArmed: false });
    expect(armedUp).toMatchObject({ armed: true, showUpFloat: true });
  });

  it("enforces 1s minimum hold duration", () => {
    expect(isHoldTooShort(0)).toBe(true);
    expect(isHoldTooShort(0.99)).toBe(true);
    expect(isHoldTooShort(VOICE_MIN_HOLD_SECONDS)).toBe(false);
    expect(isHoldTooShort(2.4)).toBe(false);
  });

  it("uploads voice recordings with presentation=voice and recordedDuration", async () => {
    const upload = vi.spyOn(kuloRest, "uploadFile").mockResolvedValue({
      id: "v-1", name: "语音消息.webm", kind: "audio", presentation: "voice", mimeType: "audio/webm", size: 128, url: "/api/uploads/v-1", recordedDuration: 2.3,
    });
    const rec = { id: "rec-1", duration: 2.3, file: new File(["audio"], "语音消息.webm", { type: "audio/webm" }) };
    const asset = await uploadVoiceRecording(rec, { topicId: "root" }, { signal: new AbortController().signal, onProgress: vi.fn() });
    expect(asset.id).toBe("v-1");
    expect(upload).toHaveBeenCalledWith(rec.file, rec.file.name, expect.objectContaining({
      presentation: "voice",
      recordedDuration: 2.3,
      idempotencyKey: "rec-1",
    }));
  });
});

describe("KuloComposer dual-path voice interaction", () => {
  beforeAll(async () => {
    await dom.setup();
    ({ KuloComposer } = await import("../../kulo-composer"));
  });

  afterAll(() => {
    dom.teardown();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    setLanguage("zh-CN");
    installFakeAudioEnv();
  });

  afterEach(async () => {
    await dom.cleanup();
    vi.restoreAllMocks();
  });

  const mountComposer = async (overrides: Partial<Parameters<typeof KuloComposer>[0]> = {}) => {
    const onSendVoice = vi.fn(async () => {});
    const onTranscribeVoice = vi.fn(async () => "识别到的语音文字");
    const onDraftTextChange = vi.fn();
    await dom.mount(
      <KuloComposer
        draftText=""
        onDraftTextChange={onDraftTextChange}
        attachments={[]}
        onEnqueueFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSubmit={vi.fn()}
        connected
        onSendVoice={onSendVoice}
        onTranscribeVoice={onTranscribeVoice}
        {...overrides}
      />,
    );
    return { onSendVoice, onTranscribeVoice, onDraftTextChange };
  };

  it("Path 2: single click on inner HeroUI mic button enters locked recording with Send Voice (default) and Transcribe options", async () => {
    const { onSendVoice, onTranscribeVoice, onDraftTextChange } = await mountComposer();
    const micBtn = dom.named("语音输入");
    const micWrap = dom.q(".kulo-voice-mic-wrap");

    await act(async () => {
      // Dispatch pointerdown on the inner React Aria button (not the wrapper) to guard capture-phase handling
      micBtn.dispatchEvent(pointerEvent("pointerdown", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    // Still in pressing grace window: composer hasn't flashed into voice bar yet
    expect(dom.q(".kulo-composer").getAttribute("data-voice-active")).toBeNull();

    // Release before 260ms threshold -> enters Path 2 locked recording
    await act(async () => {
      vi.advanceTimersByTime(100);
      micWrap.dispatchEvent(pointerEvent("pointerup", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
    });

    expect(dom.q(".kulo-composer").getAttribute("data-voice-active")).toBe("true");
    expect(dom.find("发送语音", "button")).toBeTruthy();
    expect(dom.find("转文字", "button")).toBeTruthy();

    // Click primary Send Voice -> calls onSendVoice (not transcribe)
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    await dom.click("发送语音");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSendVoice).toHaveBeenCalledOnce();
    expect(onTranscribeVoice).not.toHaveBeenCalled();

    // Second click recording -> choose Transcribe -> populates draft text
    const micBtn2 = dom.named("语音输入");
    const micWrap2 = dom.q(".kulo-voice-mic-wrap");
    await act(async () => {
      micBtn2.dispatchEvent(pointerEvent("pointerdown", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(90);
      micWrap2.dispatchEvent(pointerEvent("pointerup", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1200);
    });
    await dom.click("转文字");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onTranscribeVoice).toHaveBeenCalledOnce();
    expect(onDraftTextChange).toHaveBeenCalledWith("识别到的语音文字");
  });

  it("Path 1: hold < 1s warns too short, hold >= 1s sends directly, drag left cancels", async () => {
    const { onSendVoice } = await mountComposer();
    const composer = dom.q(".kulo-composer");
    composer.getBoundingClientRect = () => ({ left: 0, top: 270, right: 420, bottom: 324, width: 420, height: 54, x: 0, y: 270, toJSON: () => ({}) });

    const micBtn = dom.named("语音输入");
    const micWrap = dom.q(".kulo-voice-mic-wrap");

    // 1. Short hold (~570ms total < 1s) -> warns "说话时间太短" and does NOT send
    await act(async () => {
      micBtn.dispatchEvent(pointerEvent("pointerdown", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(VOICE_HOLD_THRESHOLD_MS + 10);
    });
    expect(composer.getAttribute("data-voice-active")).toBe("true");
    expect(dom.q(".kulo-voice-slide-cue").textContent).toContain("左滑取消");
    expect(dom.q(".kulo-voice-beacon")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(300);
      micWrap.dispatchEvent(pointerEvent("pointerup", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
    });
    expect(onSendVoice).not.toHaveBeenCalled();
    expect(dom.q(".kulo-voice-notice").textContent).toBe("说话时间太短");

    // 2. Hold and drag left past cancel threshold -> arms cancel and discards on release
    await act(async () => {
      micBtn.dispatchEvent(pointerEvent("pointerdown", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(VOICE_HOLD_THRESHOLD_MS + 10);
    });
    await act(async () => {
      vi.advanceTimersByTime(1100);
      micWrap.dispatchEvent(pointerEvent("pointermove", { clientX: 220, clientY: 300 }));
    });
    expect(composer.getAttribute("data-voice-cancel-armed")).toBe("true");
    expect(dom.q(".kulo-voice-slide-cue").textContent).toContain("松手取消");

    await act(async () => {
      micWrap.dispatchEvent(pointerEvent("pointerup", { clientX: 220, clientY: 300 }));
      await Promise.resolve();
    });
    expect(onSendVoice).not.toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalled();

    // 3. Hold >= 1s and release in send zone -> sends voice directly
    await act(async () => {
      micBtn.dispatchEvent(pointerEvent("pointerdown", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(VOICE_HOLD_THRESHOLD_MS + 1000);
    });
    await act(async () => {
      micWrap.dispatchEvent(pointerEvent("pointerup", { clientX: 360, clientY: 300 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onSendVoice).toHaveBeenCalledOnce();
    expect(mockRecorder.stop).toHaveBeenCalled();
  });
});
