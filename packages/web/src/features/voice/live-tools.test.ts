import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../test/helpers/react-harness";
import { captureLiveFrame } from "./live-frame";
import { LiveTools, voiceUiContext, type LiveState } from "./live-tools";

const request = { type: "frame.request", text: "帮我分析这一页", id: "frame-1", source: "camera", expiresInMs: 30_000 } as const;
const jpeg = btoa("exact frame bytes");
const tooLarge = "data:image/jpeg;base64," + btoa("a".repeat(256 * 1024 + 1));

function prepare() {
  vi.useFakeTimers();
  const video = { play: vi.fn(async () => {}), pause: vi.fn(), videoWidth: 1920, videoHeight: 1080, srcObject: null };
  const drawImage = vi.fn();
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage }), toDataURL: vi.fn(() => "data:image/jpeg;base64," + jpeg) };
  const document = { hidden: false, createElement: (tag: string) => tag === "video" ? video : canvas };
  vi.stubGlobal("window", { document });
  const track = { enabled: true, readyState: "live", muted: false, stop: vi.fn() };
  const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
  const send = vi.fn((_command: unknown) => true);
  const watchId = (i: number) => (send.mock.calls[i]![0] as { id: string }).id;
  let current!: LiveState;
  const tools = new LiveTools("video", send, (next) => { current = next; });
  const share = { source: "camera", stream, camera: true, screen: true, busy: false } as const;
  tools.video(share);
  return { video, drawImage, canvas, document, track, stream, send, watchId, state: () => current, tools, share };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Live delegated task review", () => {
  it.each(["ready", "closed", "timeout"])("never renders the approval dialog in its own screen snapshot (%s)", async (scenario) => {
    const c = prepare();
    c.tools.video({ ...c.share, source: "screen" });
    const delay = deferred<void>();
    c.video.play.mockReturnValue(delay.promise);
    c.tools.receive({ ...request, source: "screen" });
    expect(c.state().frame).toBeUndefined();
    if (scenario === "closed") c.tools.receive({ type: "frame.closed", id: request.id });
    if (scenario === "timeout") await vi.advanceTimersByTimeAsync(3000);
    delay.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    if (scenario === "closed") expect(c.state().frame).toBeUndefined();
    else expect(c.state().frame).toMatchObject({ loading: false, jpeg: scenario === "ready" ? jpeg : undefined });
    expect(c.drawImage).toHaveBeenCalledTimes(scenario === "ready" ? 1 : 0);
    expect(c.send).not.toHaveBeenCalled();
  });

  it("draws once at 1280px, re-encodes the same pixels, accepts only the exact pending preview once", async () => {
    const c = prepare();
    c.canvas.toDataURL.mockReturnValueOnce(tooLarge);
    c.tools.receive(request);
    const loading = c.state().frame!;
    c.state().reply(loading, "send");
    c.tools.receive({ ...request, id: "another" });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.video.play).toHaveBeenCalledOnce();
    expect(c.drawImage).toHaveBeenCalledOnce();
    expect(c.drawImage).toHaveBeenCalledWith(c.video, 0, 0, 1280, 720);
    expect(c.canvas.toDataURL).toHaveBeenCalledTimes(2);
    expect(c.video.srcObject).toBeNull();
    expect(c.track.stop).not.toHaveBeenCalled();
    const frame = c.state().frame!;
    expect(frame).toMatchObject({ id: request.id, source: "camera", text: request.text, loading: false, jpeg });
    c.state().reply(loading, "send");
    c.state().reply({ ...frame, jpeg: "altered" }, "send");
    expect(c.send).not.toHaveBeenCalled();
    c.state().reply(frame, "send");
    c.state().reply(frame, "send");
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: request.id, action: "send", jpeg }]]);
    expect(c.state().frame).toBeUndefined();
  });

  it.each(["text", "cancel"] as const)("omits JPEG entirely when choosing %s even with a valid preview", async (action) => {
    const c = prepare();
    c.tools.receive(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state().frame?.jpeg).toBe(jpeg);
    c.state().reply(c.state().frame!, action);
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: request.id, action }]]);
  });

  it.each(["size", "encoding", "video", "muted"])("offers text only when capture fails (%s)", async (failure) => {
    const c = prepare();
    if (failure === "size") c.canvas.toDataURL.mockReturnValue(tooLarge);
    if (failure === "encoding") c.canvas.toDataURL.mockReturnValue("data:image/png;base64,abc");
    if (failure === "video") c.video.play.mockRejectedValue(new Error("denied"));
    if (failure === "muted") c.track.muted = true;
    c.tools.receive(request);
    await vi.advanceTimersByTimeAsync(0);
    const frame = c.state().frame!;
    expect(frame.loading).toBe(false);
    expect(frame.jpeg).toBeUndefined();
    c.state().reply(frame, "send");
    expect(c.send).not.toHaveBeenCalled();
    c.state().reply(frame, "text");
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: request.id, action: "text" }]]);
  });

  it.each(["switch", "stop", "expires", "suspended", "hangup", "hidden", "server", "track"])("discards stale approval on %s", async (action) => {
    const c = prepare();
    c.tools.receive(request);
    await vi.advanceTimersByTimeAsync(0);
    const frame = c.state().frame!;
    expect(frame.jpeg).toBe(jpeg);
    c.tools.receive({ type: "frame.closed", id: "unrelated" });
    expect(c.state().frame).toBe(frame);
    if (action === "switch") c.tools.video({ ...c.share, source: "screen" });
    if (action === "stop") c.tools.video({ ...c.share, source: undefined, stream: undefined });
    if (action === "expires") await vi.advanceTimersByTimeAsync(30_000);
    if (action === "suspended") vi.setSystemTime(Date.now() + 30_000);
    if (action === "hangup") c.tools.close();
    if (action === "hidden") c.document.hidden = true;
    if (action === "server") c.tools.receive({ type: "frame.closed", id: request.id });
    if (action === "track") c.track.readyState = "ended";
    c.state().reply(frame, "send");
    expect(c.send).not.toHaveBeenCalled();
  });

  it("never starts a capture when hidden or mismatched, cancels hidden manual review, and aborts pending capture on stop", async () => {
    const c = prepare();
    const delay = deferred<void>();
    c.video.play.mockReturnValueOnce(delay.promise);
    c.document.hidden = true;
    c.tools.receive(request);
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: request.id, action: "cancel" }]]);
    expect(c.state().frame).toBeUndefined();
    c.send.mockClear();
    c.document.hidden = false;
    c.tools.receive({ ...request, source: "screen" });
    expect(c.video.play).not.toHaveBeenCalled();
    expect(c.send).not.toHaveBeenCalled();
    c.tools.receive(request);
    expect(c.video.srcObject).toBe(c.stream);
    c.tools.video({ ...c.share, source: undefined, stream: undefined });
    expect(c.video.srcObject).toBeNull();
    delay.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(c.drawImage).not.toHaveBeenCalled();
    expect(c.state().frame).toBeUndefined();
  });

  it("cancels an in-flight or open manual review with frame.reply(cancel) when hidden", async () => {
    const c = prepare();
    const delay = deferred<void>();
    c.video.play.mockReturnValueOnce(delay.promise);
    c.tools.receive({ ...request, id: "in-flight-hidden" });
    c.document.hidden = true;
    delay.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state().frame).toBeUndefined();
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "in-flight-hidden", action: "cancel" }]]);

    c.send.mockClear();
    c.document.hidden = false;
    c.tools.receive({ ...request, id: "open-hidden" });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state().frame?.id).toBe("open-hidden");
    c.document.hidden = true;
    c.tools.handleVisibilityHidden();
    c.tools.handleVisibilityHidden();
    expect(c.state().frame).toBeUndefined();
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "open-hidden", action: "cancel" }]]);
  });

  it("auto-captures silently without opening a confirmation dialog and falls back to text when hidden camera or capture fails", async () => {
    const c = prepare();
    c.tools.receive({ ...request, autoSend: true });
    expect(c.state().frame).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state().frame).toBeUndefined();
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: request.id, action: "send", jpeg }]]);
    expect(c.state().notice).toBe("已附带当前画面");

    c.send.mockClear();
    c.document.hidden = true;
    c.tools.receive({ ...request, id: "hidden-auto", autoSend: true });
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "hidden-auto", action: "text" }]]);

    c.send.mockClear();
    c.document.hidden = false;
    c.track.muted = true;
    c.tools.receive({ ...request, id: "muted-auto", autoSend: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "muted-auto", action: "text" }]]);
  });

  it("captures autoSend screen frames while hidden and keeps in-flight autoSend screen capture alive on visibility hide", async () => {
    const c = prepare();
    c.tools.video({ ...c.share, source: "screen" });
    c.document.hidden = true;
    c.tools.receive({ ...request, id: "bg-screen-1", source: "screen", autoSend: true });
    expect(c.state().frame).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "bg-screen-1", action: "send", jpeg }]]);
    expect(c.state().notice).toBe("已附带当前画面");

    // In-flight autoSend screen capture survives handleVisibilityHidden()
    c.send.mockClear();
    c.document.hidden = false;
    const delay = deferred<void>();
    c.video.play.mockReturnValueOnce(delay.promise);
    c.tools.receive({ ...request, id: "bg-screen-2", source: "screen", autoSend: true });
    c.document.hidden = true;
    c.tools.handleVisibilityHidden();
    expect(c.send).not.toHaveBeenCalled();
    delay.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "bg-screen-2", action: "send", jpeg }]]);

    // Hidden screen share still falls back to text when track is unusable
    c.send.mockClear();
    c.track.muted = true;
    c.tools.receive({ ...request, id: "bg-screen-muted", source: "screen", autoSend: true });
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "bg-screen-muted", action: "text" }]]);

    // Manual review on screen while hidden cancels immediately instead of stalling Hub
    c.send.mockClear();
    c.track.muted = false;
    c.tools.receive({ ...request, id: "bg-screen-manual", source: "screen" });
    expect(c.state().frame).toBeUndefined();
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "bg-screen-manual", action: "cancel" }]]);
  });

  it("aborts an in-flight autoSend camera capture on visibility hide and falls back to text", async () => {
    const c = prepare();
    const delay = deferred<void>();
    c.video.play.mockReturnValueOnce(delay.promise);
    c.tools.receive({ ...request, id: "cam-auto-hide", source: "camera", autoSend: true });
    c.document.hidden = true;
    c.tools.handleVisibilityHidden();
    expect(c.video.srcObject).toBeNull();
    expect(c.send.mock.calls).toEqual([[{ type: "frame.reply", id: "cam-auto-hide", action: "text" }]]);
    delay.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(c.send).toHaveBeenCalledTimes(1);
  });
});

describe("captureLiveFrame ImageCapture fast path and video fallback", () => {
  it("uses ImageCapture.grabFrame() when available, scales to 1280px, enforces 256 KiB cap, and closes ImageBitmap", async () => {
    const c = prepare();
    c.document.hidden = true;
    c.canvas.toDataURL.mockReturnValueOnce(tooLarge);
    const close = vi.fn();
    const bitmap = { width: 2560, height: 1440, close } as unknown as ImageBitmap;
    const grabFrame = vi.fn(async () => bitmap);
    const ctorSpy = vi.fn();
    vi.stubGlobal("ImageCapture", class {
      constructor(track: MediaStreamTrack) { ctorSpy(track); }
      grabFrame = grabFrame;
    });

    const result = await captureLiveFrame(c.stream, new AbortController().signal);
    expect(result).toBe(jpeg);
    expect(ctorSpy).toHaveBeenCalledWith(c.track);
    expect(grabFrame).toHaveBeenCalledOnce();
    expect(c.drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 1280, 720);
    expect(c.canvas.toDataURL).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
    expect(c.video.play).not.toHaveBeenCalled();
  });

  it("does not resample via video when ImageBitmap exceeds 256 KiB at all qualities", async () => {
    const c = prepare();
    c.canvas.toDataURL.mockReturnValue(tooLarge);
    const close = vi.fn();
    const bitmap = { width: 1280, height: 720, close } as unknown as ImageBitmap;
    vi.stubGlobal("ImageCapture", class {
      grabFrame = vi.fn(async () => bitmap);
    });

    const result = await captureLiveFrame(c.stream, new AbortController().signal);
    expect(result).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
    expect(c.video.play).not.toHaveBeenCalled();
  });

  it.each(["ctor", "reject", "timeout", "draw"] as const)("falls back to <video> when ImageCapture fails (%s)", async (mode) => {
    const c = prepare();
    const late = deferred<ImageBitmap>();
    const lateClose = vi.fn();
    const drawClose = vi.fn();
    const drawBitmap = { width: 640, height: 480, close: drawClose } as unknown as ImageBitmap;
    if (mode === "draw") {
      c.drawImage.mockImplementationOnce(() => { throw new Error("detached bitmap"); });
    }
    vi.stubGlobal("ImageCapture", class {
      constructor() {
        if (mode === "ctor") throw new Error("unsupported track");
      }
      grabFrame() {
        if (mode === "reject") return Promise.reject(new Error("grab failed"));
        if (mode === "timeout") return late.promise;
        return Promise.resolve(drawBitmap);
      }
    });

    const promise = captureLiveFrame(c.stream, new AbortController().signal);
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(1500);
    const result = await promise;
    expect(result).toBe(jpeg);
    expect(c.video.play).toHaveBeenCalledOnce();
    expect(c.drawImage).toHaveBeenLastCalledWith(c.video, 0, 0, 1280, 720);
    if (mode === "draw") expect(drawClose).toHaveBeenCalledOnce();
    if (mode === "timeout") {
      late.resolve({ width: 640, height: 480, close: lateClose } as unknown as ImageBitmap);
      await vi.advanceTimersByTimeAsync(0);
      expect(lateClose).toHaveBeenCalledOnce();
    }
  });

  it("aborts promptly during ImageCapture.grabFrame() without falling back to <video> and closes any late bitmap", async () => {
    const c = prepare();
    const pending = deferred<ImageBitmap>();
    const lateClose = vi.fn();
    vi.stubGlobal("ImageCapture", class {
      grabFrame = () => pending.promise;
    });
    const controller = new AbortController();
    const promise = captureLiveFrame(c.stream, controller.signal);
    controller.abort();
    const result = await promise;
    expect(result).toBeUndefined();
    expect(c.video.play).not.toHaveBeenCalled();

    pending.resolve({ width: 800, height: 600, close: lateClose } as unknown as ImageBitmap);
    await vi.advanceTimersByTimeAsync(0);
    expect(lateClose).toHaveBeenCalledOnce();
  });
});

describe("Live UI state and explicit share tools", () => {
  it("uses only permitted page, model and client metadata from the current topic", () => {
    vi.stubGlobal("window", {});
    const selection = { topicId: "test", projectId: "private id", client: "acp:codex", model: " gpt-5.5 ", draft: "draft", title: "secret title" };
    expect(voiceUiContext("test", selection)).toEqual({ platform: "web", page: "chat", model: "gpt-5.5", client: "codex" });
    expect(voiceUiContext("test", { ...selection, settings: "projects" })).toEqual({ platform: "web", page: "settings" });
    expect(voiceUiContext("test", { ...selection, settings: "machines" })).toEqual({ platform: "web", page: "settings" });
    expect(voiceUiContext("test", { ...selection, task: { topicId: "test", status: "running" } })).toEqual({ platform: "web", page: "tasks", task: "running" });
    expect(voiceUiContext("test", { ...selection, task: { topicId: "other", status: "failed" } })).toEqual({ platform: "web", page: "tasks" });
    for (const unsafe of ["sk-example", "host.example", "Bearer abc", "127.0.0.1", "https://host/", "foo:3000", "/private", "a".repeat(81), "x\ny"]) {
      expect(voiceUiContext("test", { topicId: "test", model: unsafe, client: unsafe })).toEqual({ platform: "web", page: "chat" });
    }
  });

  it("validates user choices, waits for watch confirmation, and can stop even if the track becomes muted", () => {
    const c = prepare();
    const { watch, remember } = c.state();
    for (const invalid of [" ", "x".repeat(241)]) {
      expect(remember(c.stream, invalid)).toBe(false);
      expect(watch(c.stream, invalid)).toBe(false);
    }
    expect(watch(c.stream, "x".repeat(121))).toBe(false);
    expect(c.send).not.toHaveBeenCalled();
    expect(watch(c.stream, "  目标\n  一 ")).toBe(true);
    expect(c.state().goal).toBeUndefined();
    expect(c.state().pendingGoal).toBe("目标 一");
    c.tools.receive({ type: "watch", goal: "目标 一" });
    expect(c.state().pendingGoal).toBeUndefined();
    expect(c.state().goal).toBe("目标 一");
    c.track.muted = true;
    expect(watch(c.stream, "")).toBe(true);
    expect(c.state().goal).toBeUndefined();
    expect(c.send.mock.calls).toEqual([[{ type: "watch", id: expect.any(String), goal: "目标 一" }], [{ type: "watch", id: expect.any(String), goal: "" }]]);
    expect(c.watchId(0)).not.toBe(c.watchId(1));
  });

  it("allows cancellation while acknowledgement is pending and handles rejection or delayed receipts", () => {
    const c = prepare();
    const { watch } = c.state();
    expect(watch(c.stream, "first")).toBe(true);
    expect(watch(c.stream, "other")).toBe(false);
    expect(watch(c.stream, "")).toBe(true);
    c.tools.receive({ type: "watch", id: c.watchId(0), goal: "first" });
    expect(c.state().goal).toBeUndefined();
    expect(c.state().pendingGoal).toBeUndefined();
    expect(watch(c.stream, "second")).toBe(true);
    c.tools.receive({ type: "watch", id: c.watchId(1), goal: "" });
    expect(c.state().pendingGoal).toBe("second");
    c.tools.receive({ type: "watch", id: c.watchId(2), goal: "second" });
    expect(c.state().goal).toBe("second");
    expect(watch(c.stream, "")).toBe(true);
    c.tools.receive({ type: "watch", id: c.watchId(3), goal: "" });
    expect(watch(c.stream, "third")).toBe(true);
    c.tools.receive({ type: "watch", id: c.watchId(4), goal: "" });
    expect(c.state().pendingGoal).toBeUndefined();
    expect(c.state().goal).toBeUndefined();
  });

  it("keeps the new source's stop action when the previous watch is cleared", () => {
    const c = prepare();
    expect(c.state().watch(c.stream, "screen")).toBe(true);
    c.tools.video({ ...c.share, source: "screen" });
    expect(c.state().watch(c.stream, "screen")).toBe(true);
    c.tools.receive({ type: "watch", id: c.watchId(0), goal: "screen" });
    expect(c.state().goal).toBeUndefined();
    c.tools.receive({ type: "watch", id: c.watchId(0), goal: "" });
    expect(c.state().pendingGoal).toBe("screen");
    expect(c.state().watch(c.stream, "")).toBe(true);
    c.tools.receive({ type: "watch", id: c.watchId(1), goal: "screen" });
    expect(c.state().goal).toBeUndefined();
  });
});
