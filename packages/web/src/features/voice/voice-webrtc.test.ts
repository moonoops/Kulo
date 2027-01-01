import "react";

import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred, renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { useVoiceCall, type VoiceCallMode, type VoiceCallTarget } from "./use-voice-call";
import type { CallUiSelection } from "./live-tools";
import * as capture from "./live-frame";
import { voiceApi } from "./voice-api";
import { supportsVoiceWebRtc, VoiceWebRtc, WEBRTC_DISCONNECT_GRACE_MS } from "./voice-webrtc";

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

class Track extends EventTarget {
  enabled = true;
  readyState = "live";
  constructor(readonly kind = "video") { super(); }
  stop = vi.fn(() => { this.readyState = "ended"; });
  end() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}
class Stream {
  constructor(readonly tracks: Track[]) {}
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter((tr) => tr.kind === "video"); }
  getAudioTracks() { return this.tracks.filter((tr) => tr.kind === "audio"); }
}

const sdp = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 110\r\na=rtpmap:110 H264/90000\r\n";
const tick = () => vi.advanceTimersByTimeAsync(0);
const selected = { topicId: "test", title: "Test", groupRevision: 3, callee: { id: "neon", name: "Neon" } };
const verified = { topicId: "test", targetAgentId: "neon", targetAgentName: "Neon" };
const selectedSession = { id: "a", wsPath: "/socket", transport: "webrtc" as const, inputSampleRate: 24000, outputSampleRate: 24000,
  callGroupId: "group-a", ...verified };
function setup(guard = true, live = false) {
  vi.useFakeTimers();
  const mic = new Track("audio"), camera = new Track(), screen = new Track(), remote = new Track("audio");
  const cameraCapture = vi.fn(async () => new Stream([camera]));
  const getUserMedia = vi.fn(async (options: MediaStreamConstraints) => options.video ? cameraCapture() : new Stream([mic]));
  const getDisplayMedia = vi.fn(async () => new Stream([screen]));
  const audio = { play: vi.fn(async () => undefined), pause: vi.fn(), srcObject: null as Stream | null };
  const ws = {
    readyState: 1, send: vi.fn((item: string) => { sent.push(JSON.parse(item)); }), close: vi.fn(),
    onopen: null as (() => void) | null, onmessage: null as ((e: { data: string }) => void) | null, onclose: null as (() => void) | null,
  };
  const sent: Record<string, unknown>[] = [];
  const channel = {
    readyState: "connecting", close: vi.fn(), send: vi.fn(),
    onopen: null as (() => void) | null, onmessage: null, onclose: null as (() => void) | null,
  };
  const video = { currentDirection: "sendonly", sender: { replaceTrack: vi.fn(async (_track: Track | null) => {}) } };
  const openChannel = () => {
    channel.readyState = "open";
    channel.onopen?.();
  };
  const hub = (msg: object) => ws.onmessage?.({ data: JSON.stringify(msg) });
  const session = { id: "call", wsPath: "/socket", transport: "webrtc" as const, inputSampleRate: 24000, outputSampleRate: 24000 };
  const createCall = vi.spyOn(voiceApi, "createCall").mockResolvedValue(live ? { ...session, liveTools: true } : session);
  const closeCall = vi.spyOn(voiceApi, "closeCall").mockResolvedValue(undefined);
  class Peer {
    iceGatheringState = "gathering";
    connectionState = "new";
    onconnectionstatechange?: () => void;
    onicegatheringstatechange?: () => void;
    ontrack?: (event: { track: Track }) => void;
    localDescription = { type: "offer", sdp };
    close = vi.fn();
    addTrack = vi.fn();
    addTransceiver(_kind: string, _opts: object) { return video; }
    createDataChannel = vi.fn(() => channel);
    createOffer = vi.fn(async () => ({ type: "offer", sdp }));
    setLocalDescription = vi.fn(async () => undefined);
    setRemoteDescription = vi.fn(async () => this.ontrack?.({ track: remote }));
  }
  const peer = new Peer();
  const addTransceiver = vi.spyOn(peer, "addTransceiver");
  vi.stubGlobal("RTCPeerConnection", class extends Peer { constructor() { super(); return peer; } });
  vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }) });
  vi.stubGlobal("WebSocket", class { static OPEN = 1; constructor() { return ws; } });
  vi.stubGlobal("MediaStream", Stream);
  vi.stubGlobal("Audio", class { constructor() { return audio; } });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia, getDisplayMedia } });
  const removeListener = vi.fn();
  const onStopSharing = vi.fn((_listener: () => void) => removeListener);
  const hide = () => onStopSharing.mock.calls[0]![0]();
  const visibility = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("window", { isSecureContext: true, document: visibility, location: new URL("http://localhost/"), kuloDesktop: { onStopSharing } });
  const checkTarget = vi.fn();
  const target = { topicId: "test", title: "Test", checkTarget: guard ? checkTarget : undefined };
  const render = (ui?: CallUiSelection) => renderWithHooks(() => useVoiceCall("client", () => {}, true, ui));
  const start = async (mode?: VoiceCallMode, destination: VoiceCallTarget = target) => {
    await render().start(destination, mode);
    ws.onopen?.();
    await tick();
  };
  const negotiate = () => {
    peer.iceGatheringState = "complete";
    peer.onicegatheringstatechange?.();
    peer.onicegatheringstatechange?.();
    hub({ type: "webrtc.answer", sdp: "test answer" });
  };
  const connect = async (mode?: VoiceCallMode) => {
    await start(mode);
    negotiate();
    openChannel();
    hub({ type: "state", state: "listening" });
    await tick();
  };
  return { ws, render, peer, addTransceiver, video, start, negotiate, connect, openChannel, hub, channel, sent, checkTarget, mic, remote, screen, camera,
    getUserMedia, getDisplayMedia, cameraCapture, audio, createCall, closeCall, hide, removeListener, visibility };
}

afterEach(() => {
  resetReactHarness();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("group call binding", () => {
  it("blocks unselected group calls before acquiring a microphone", async () => {
    const c = setup();
    await c.render().start({ ...selected, callee: undefined });
    expect(c.getUserMedia).not.toHaveBeenCalled();
    expect(c.createCall).not.toHaveBeenCalled();
  });

  it.each([{ targetAgentId: "another" }, { topicId: "other" }, { targetAgentId: undefined }])(
    "does not send media or retry with an unverified session (%j)", async mismatch => {
      const c = setup();
      c.createCall.mockResolvedValue({ ...selectedSession, ...mismatch });
      await c.start("video", selected);
      expect(c.createCall.mock.calls[0]?.[0]).toMatchObject({ topicId: "test", targetAgentId: "neon", expectedWorkspaceRevision: 3 });
      expect(c.closeCall).toHaveBeenCalledWith("a", "client");
      expect(c.mic.stop).toHaveBeenCalledOnce();
      expect(c.cameraCapture).not.toHaveBeenCalled();
      expect(c.peer.addTrack).not.toHaveBeenCalled();
      expect(c.sent).toEqual([]);
      expect(c.render().call).toMatchObject({ state: "ended", reselect: true });
      await c.render().retry();
      expect(c.createCall).toHaveBeenCalledOnce();
    });

  it("retains a selected member on permission recovery and reconnect, then stops when revoked", async () => {
    const c = setup();
    c.getUserMedia.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    c.createCall.mockResolvedValue(selectedSession);
    await c.start("audio", selected);
    expect(c.render().call?.permissionRequired).toBe("microphone");
    expect(c.createCall).not.toHaveBeenCalled();
    await c.render().retry();
    expect(c.createCall.mock.calls[0]?.[0]).toMatchObject({ targetAgentId: "neon", expectedWorkspaceRevision: 3 });
    c.ws.onclose?.();
    c.mic.readyState = "live";
    await c.render().retry();
    expect(c.createCall.mock.calls[1]?.[0]).toMatchObject({ targetAgentId: "neon", expectedWorkspaceRevision: 3,
      resumeCallId: "a", callGroupId: "group-a" });
    c.hub({ type: "error", code: "voice_target_changed", message: "removed" });
    expect(c.render().call).toMatchObject({ state: "ended", reselect: true });
    await c.render().retry();
    expect(c.createCall).toHaveBeenCalledTimes(2);
  });
});

describe("GPT-Live voice and video", () => {
  it.each(["createOffer", "setLocalDescription"] as const)("releases a stalled %s before the Hub deadline and ignores late completion", async step => {
    const c = setup(true, true);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const gate = deferred<void>();
    if (step === "createOffer") c.peer.createOffer.mockImplementationOnce(async () => {
      await gate.promise;
      return { type: "offer", sdp };
    });
    else c.peer.setLocalDescription.mockImplementationOnce(async () => { await gate.promise; return undefined; });
    await c.start();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(c.render().call).toMatchObject({ state: "ended", error: expect.stringContaining("准备") });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(step));
    expect(c.mic.stop).toHaveBeenCalledOnce();
    expect(c.peer.close).toHaveBeenCalledOnce();
    expect(c.closeCall).toHaveBeenCalledOnce();
    gate.resolve(undefined);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(c.sent.some(m => m.type === "webrtc.offer")).toBe(false);
    expect(log).toHaveBeenCalledOnce();
  });

  it("distinguishes a missing answer from a stalled media connection without logging SDP", async () => {
    const c = setup(true, true);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await c.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("waitingForAnswer"));
    await c.start();
    c.negotiate();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("waitingForMedia"));
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/rtpmap|test answer|m=audio/);
  });

  it.each(["audio", "video"] as const)("sends one %s offer even if ICE gathering stalls across settings navigation", async mode => {
    const c = setup(true, true);
    await c.start(mode);
    const chat = { topicId: "test" }, settings = { ...chat, settings: "appearance" };
    c.render(settings);
    c.peer.localDescription.sdp += "a=candidate:1 1 udp 123 192.0.2.1 1234 typ host\r\n";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(c.sent).toEqual([{ type: "webrtc.offer", sdp: c.peer.localDescription.sdp, mode: mode === "video" ? "video" : "voice" }]);
    expect(c.mic.enabled).toBe(false);
    expect(c.cameraCapture).not.toHaveBeenCalled();
    expect(c.render(chat).call?.state).toBe("connecting");
    c.negotiate();
    c.openChannel();
    c.hub({ type: "state", state: "listening" });
    await tick();
    const started = c.render(settings).call?.startedAt;
    expect(started).toBeDefined();
    expect(c.render(chat).call).toMatchObject({ startedAt: started, state: "listening" });
    expect(c.sent.filter(m => m.type === "webrtc.offer")).toHaveLength(1);
    expect(c.closeCall).not.toHaveBeenCalled();
    expect(c.mic.enabled).toBe(true);
  });

  it("treats an end before connection as a failed dial and retains the video retry mode", async () => {
    const c = setup(true, true);
    await c.start("video");
    c.hub({ type: "state", state: "ended" });
    expect(c.render().call).toMatchObject({ state: "ended", error: expect.stringContaining("连接") });
    expect(c.mic.stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(c.sent.some(m => m.type === "webrtc.offer")).toBe(false);
    await c.render().retry();
    c.ws.onopen?.();
    await tick();
    c.negotiate();
    expect(c.sent.find(m => m.type === "webrtc.offer")).toMatchObject({ mode: "video" });
    expect(c.cameraCapture).not.toHaveBeenCalled();
  });

  it("sends only UI changes after both ready signals, never from another topic", async () => {
    const c = setup(true, true);
    await c.start("video");
    c.negotiate();
    const selected = { topicId: "test", model: "gpt-5.5", client: "openai" };
    c.render(selected);
    c.hub({ type: "state", state: "listening" });
    expect(c.sent).toEqual([{ type: "webrtc.offer", sdp, mode: "video" }]);
    c.openChannel();
    await tick();
    c.render({ ...selected });
    c.render({ ...selected, topicId: "another", model: "other model" });
    c.render({ ...selected, settings: "apps" });
    expect(c.sent).toEqual([
      { type: "webrtc.offer", sdp, mode: "video" },
      { type: "ui", platform: "desktop", page: "chat", model: selected.model, client: selected.client },
      { type: "video", source: "camera" },
      { type: "ui", platform: "desktop", page: "other" },
      { type: "ui", platform: "desktop", page: "models" },
    ]);
  });

  it("keeps standby independent of sharing, mute, nonfatal feedback, cost and connection state", async () => {
    const c = setup(true, true);
    await c.connect();
    expect(c.sent[0]).toEqual({ type: "webrtc.offer", sdp, mode: "voice" });
    c.hub({ type: "standby", active: true });
    c.hub({ type: "usage", seconds: 48, estimatedUsd: 0.0312 });
    c.hub({ type: "notice", message: "稍后再试" });
    c.render().toggleVideo("screen");
    c.render().toggleCaptions();
    await tick();
    const call = c.render().call!;
    expect(call).toMatchObject({ state: "listening", captionsEnabled: true, muted: false,
      live: { standby: true, mode: "voice", notice: "稍后再试", usage: { seconds: 48, estimatedUsd: 0.0312 } } });
    expect(c.mic.enabled).toBe(true);
    expect(call.live!.watch(call.video!.stream!, "观察")).toBe(false);
    expect(call.live!.remember(call.video!.stream!, "  重要的事  ")).toBe(true);
    expect(c.sent.at(-1)).toEqual({ type: "remember", text: "重要的事" });
    c.hub({ type: "standby", active: false });
    await vi.advanceTimersByTimeAsync(6000);
    expect(c.render().call?.live).toMatchObject({ standby: false, notice: undefined });
  });

  it("sends a single approved JPEG over the control socket up to 256 KiB", async () => {
    const c = setup(true, true);
    const jpeg = btoa("j".repeat(256 * 1024));
    vi.spyOn(capture, "captureLiveFrame").mockResolvedValue(jpeg);
    await c.connect("video");
    c.hub({ type: "frame.request", id: "1", text: "分析", source: "camera", expiresInMs: 30_000 });
    await tick();
    const live = c.render().call!.live!;
    expect(live.frame!.jpeg).toBe(jpeg);
    expect(c.sent.some((msg) => msg.type === "frame.reply")).toBe(false);
    live.reply(live.frame!, "send");
    expect(c.sent.at(-1)).toEqual({ type: "frame.reply", id: "1", action: "send", jpeg });
  });

  it("discards the preview on tab hide and never transfers watch intent to the next source", async () => {
    const c = setup(true, true);
    await c.connect("video");
    const call = c.render().call!;
    expect(call.live!.watch(call.video!.stream!, "  提醒  ")).toBe(true);
    c.hub({ type: "watch", goal: "提醒" });
    c.hub({ type: "frame.request", id: "1", text: "确认", source: "camera", expiresInMs: 30_000 });
    expect(c.render().call!.live).toMatchObject({ frame: { id: "1" }, goal: "提醒" });
    c.visibility.hidden = true;
    c.visibility.dispatchEvent(new Event("visibilitychange"));
    c.visibility.hidden = false;
    expect(c.render().call!.live!.frame).toBeUndefined();
    c.render().toggleVideo("screen");
    await tick();
    c.hub({ type: "watch", goal: "提醒" });
    expect(c.render().call!.live!.goal).toBeUndefined();
    expect(c.sent.slice(-4)).toEqual([
      { type: "watch", id: expect.any(String), goal: "提醒" },
      { type: "frame.reply", id: "1", action: "cancel" },
      { type: "video", source: "off" },
      { type: "video", source: "screen" },
    ]);
    expect(call.live!.remember(call.video!.stream!, "旧画面")).toBe(false);
  });

  it("keeps autoSend screen capture alive on visibilitychange to hidden while cancelling manual reviews and hidden camera autoSend", async () => {
    const c = setup(true, true);
    const jpeg = btoa("screen-frame");
    const inFlight = deferred<string | undefined>();
    const captureSpy = vi.spyOn(capture, "captureLiveFrame").mockReturnValueOnce(inFlight.promise);
    await c.connect("video");
    c.render().toggleVideo("screen");
    await tick();

    // 1. In-flight autoSend screen capture continues across visibilitychange -> hidden
    c.hub({ type: "frame.request", id: "s1", text: "看屏幕", source: "screen", expiresInMs: 30_000, autoSend: true });
    c.visibility.hidden = true;
    c.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(c.sent.some((m) => m.type === "frame.reply")).toBe(false);
    expect(captureSpy.mock.calls[0]![1].aborted).toBe(false);
    inFlight.resolve(jpeg);
    await tick();
    expect(c.sent.at(-1)).toEqual({ type: "frame.reply", id: "s1", action: "send", jpeg });

    // 2. Subsequent autoSend screen capture while already hidden still captures and sends
    captureSpy.mockResolvedValueOnce(jpeg);
    c.hub({ type: "frame.request", id: "s2", text: "继续看屏幕", source: "screen", expiresInMs: 30_000, autoSend: true });
    await tick();
    expect(c.sent.at(-1)).toEqual({ type: "frame.reply", id: "s2", action: "send", jpeg });

    // 3. Manual screen review while visible cancels cleanly with frame.reply(cancel) on visibilitychange -> hidden
    c.visibility.hidden = false;
    const manualDelay = deferred<string | undefined>();
    captureSpy.mockReturnValueOnce(manualDelay.promise);
    c.hub({ type: "frame.request", id: "s3", text: "确认发图", source: "screen", expiresInMs: 30_000 });
    c.visibility.hidden = true;
    c.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(captureSpy.mock.calls[2]![1].aborted).toBe(true);
    expect(c.sent.at(-1)).toEqual({ type: "frame.reply", id: "s3", action: "cancel" });

    // 4. Camera autoSend aborts on visibilitychange -> hidden and falls back to text
    c.visibility.hidden = false;
    c.camera.readyState = "live";
    c.render().toggleVideo("camera");
    await tick();
    const camDelay = deferred<string | undefined>();
    captureSpy.mockReturnValueOnce(camDelay.promise);
    c.hub({ type: "frame.request", id: "c1", text: "看摄像头", source: "camera", expiresInMs: 30_000, autoSend: true });
    c.visibility.hidden = true;
    c.visibility.dispatchEvent(new Event("visibilitychange"));
    expect(captureSpy.mock.calls[3]![1].aborted).toBe(true);
    expect(c.sent.at(-1)).toEqual({ type: "frame.reply", id: "c1", action: "text" });
  });

  it("keeps initial standby, usage and resume notice until the media channel opens", async () => {
    const c = setup(true, true);
    await c.start();
    c.negotiate();
    c.hub({ type: "state", state: "listening" });
    c.hub({ type: "standby", active: true });
    c.hub({ type: "usage", seconds: 0, estimatedUsd: 0 });
    c.hub({ type: "notice", message: "已续接" });
    c.hub({ type: "frame.request", id: "ignore", text: "提前请求", source: "camera", expiresInMs: 30_000 });
    expect(c.render().call?.live).toBeUndefined();
    c.openChannel();
    await tick();
    const live = c.render().call!.live!;
    expect(live).toMatchObject({ standby: true, usage: { seconds: 0, estimatedUsd: 0 }, notice: "已续接" });
    expect(live.frame).toBeUndefined();
  });

  it.each(["retry", "voice_live_disconnected", "voice_upstream_closed", "new dial", "ended"])("preserves video mode and resume identity across dropped call retries (%s)", async (action) => {
    const c = setup(true, true);
    c.createCall.mockResolvedValue({ id: "call", wsPath: "/socket", transport: "webrtc", inputSampleRate: 24000, outputSampleRate: 24000, liveTools: true, callGroupId: "grp-1" });
    await c.connect("video");
    if (action === "ended") c.hub({ type: "state", state: "ended" });
    else if (action.startsWith("voice_")) c.hub({ type: "error", code: action, message: "通话中断" });
    else c.ws.onclose?.();
    expect(c.render().call).toMatchObject({ state: "ended", live: undefined, video: undefined });
    expect(c.camera.stop).toHaveBeenCalledOnce();
    expect(c.createCall).toHaveBeenCalledOnce();
    c.mic.readyState = "live";
    if (action === "new dial") await c.render().start({ topicId: "other", title: "Other" });
    else await c.render().retry();
    c.ws.onopen?.();
    await tick();
    c.negotiate();
    c.openChannel();
    c.hub({ type: "state", state: "listening" });
    await tick();
    const resumed = !["new dial", "ended"].includes(action);
    expect(c.createCall.mock.calls[1]![0]).toMatchObject(resumed
      ? { topicId: "test", webrtc: true, resumeCallId: "call", callGroupId: "grp-1" }
      : { webrtc: true });
    if (!resumed) {
      expect(c.createCall.mock.calls[1]![0]).not.toHaveProperty("resumeCallId");
      expect(c.createCall.mock.calls[1]![0]).not.toHaveProperty("callGroupId");
    }
    expect(c.sent.filter((msg) => msg.type === "webrtc.offer")).toEqual([
      { type: "webrtc.offer", sdp, mode: "video", callGroupId: "grp-1" },
      {
        type: "webrtc.offer",
        sdp,
        mode: resumed ? "video" : "voice",
        callGroupId: "grp-1",
        ...(resumed ? { resumeCallId: "call" } : {}),
      },
    ]);
    expect(c.cameraCapture).toHaveBeenCalledOnce();
    expect(c.render().call?.video?.stream).toBeUndefined();
  });

  it("preserves dropped callGroupId and video mode even when disconnected before ready, and clears on explicit hangup", async () => {
    const c = setup(true, true);
    c.createCall.mockResolvedValue({ id: "call-early", wsPath: "/socket", transport: "webrtc", inputSampleRate: 24000, outputSampleRate: 24000, liveTools: true, callGroupId: "grp-early" });
    await c.start("video");
    c.negotiate();
    c.ws.onclose?.();
    expect(c.render().call?.state).toBe("ended");
    c.mic.readyState = "live";
    await c.render().retry();
    c.ws.onopen?.();
    await tick();
    c.negotiate();
    c.openChannel();
    c.hub({ type: "state", state: "listening" });
    await tick();
    expect(c.createCall.mock.calls[1]![0]).toMatchObject({ resumeCallId: "call-early", callGroupId: "grp-early" });
    expect(c.sent.filter((m) => m.type === "webrtc.offer")[1]).toMatchObject({ mode: "video", resumeCallId: "call-early", callGroupId: "grp-early" });
    c.render().hangup();
    c.mic.readyState = "live";
    await c.render().start({ topicId: "test", title: "Test" }, "audio");
    expect(c.createCall.mock.calls[2]![0]).not.toHaveProperty("resumeCallId");
    expect(c.createCall.mock.calls[2]![0]).not.toHaveProperty("callGroupId");
  });

  it("holds active WebRTC calls through a 6s disconnected grace window and recovers on connected, or fails after timeout", async () => {
    const c = setup(true, true);
    await c.connect("video");
    c.peer.connectionState = "disconnected";
    c.peer.onconnectionstatechange?.();
    expect(c.render().call?.state).toBe("reconnecting");
    expect(c.closeCall).not.toHaveBeenCalled();
    expect(c.mic.stop).not.toHaveBeenCalled();
    expect(c.camera.stop).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(WEBRTC_DISCONNECT_GRACE_MS - 500);
    expect(c.render().call?.state).toBe("reconnecting");
    expect(c.closeCall).not.toHaveBeenCalled();

    c.peer.connectionState = "connected";
    c.peer.onconnectionstatechange?.();
    expect(c.render().call?.state).toBe("listening");
    await vi.advanceTimersByTimeAsync(WEBRTC_DISCONNECT_GRACE_MS);
    expect(c.render().call?.state).toBe("listening");
    expect(c.closeCall).not.toHaveBeenCalled();

    // Sustained disconnect past the 6s grace window terminates cleanly
    c.peer.connectionState = "disconnected";
    c.peer.onconnectionstatechange?.();
    expect(c.render().call?.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(WEBRTC_DISCONNECT_GRACE_MS);
    expect(c.render().call?.state).toBe("ended");
    expect(c.closeCall).toHaveBeenCalledOnce();
    expect(c.camera.stop).toHaveBeenCalledOnce();
  });

  it("clears the WebRTC disconnect grace timer on explicit hangup and tolerates transient Hub reconnecting state", async () => {
    const c = setup(true, true);
    await c.connect();
    c.hub({ type: "state", state: "reconnecting" });
    expect(c.render().call?.state).toBe("reconnecting");
    expect(c.closeCall).not.toHaveBeenCalled();
    c.hub({ type: "state", state: "listening" });
    expect(c.render().call?.state).toBe("listening");
    expect(c.sent.filter((m) => m.type === "ui")).toHaveLength(1);

    c.peer.connectionState = "disconnected";
    c.peer.onconnectionstatechange?.();
    expect(c.render().call?.state).toBe("reconnecting");
    c.render().hangup();
    await vi.advanceTimersByTimeAsync(WEBRTC_DISCONNECT_GRACE_MS + 1000);
    expect(c.render().call).toBeNull();
    expect(c.closeCall).toHaveBeenCalledOnce();
  });

  it.each(["failed", "closed"] as const)("does not emit reconnecting(false) before %s during disconnect grace", async (terminal) => {
    const c = setup();
    const reconnecting = vi.fn();
    const ended = vi.fn();
    const fail = vi.fn();
    const rtc = new VoiceWebRtc(c.ws as unknown as WebSocket, {
      valid: () => true, opened: vi.fn(), ended, fail, video: vi.fn(), reconnecting,
    });
    await rtc.offer(new Stream([c.mic]) as unknown as MediaStream);
    c.openChannel();
    c.peer.connectionState = "disconnected";
    c.peer.onconnectionstatechange?.();
    expect(reconnecting.mock.calls).toEqual([[true]]);
    c.peer.connectionState = terminal;
    c.peer.onconnectionstatechange?.();
    expect(reconnecting.mock.calls).toEqual([[true]]);
    if (terminal === "closed") expect(ended).toHaveBeenCalledOnce();
    else expect(fail).toHaveBeenCalledOnce();
    rtc.close();
  });

  it.each(["hub", "channel"])("dials video only once after both signals (%s first), then switches in place", async (first) => {
    const c = setup();
    expect(c.render().canStartVideo).toBe(true);
    await c.start("video");
    c.negotiate();
    const listen = () => c.hub({ type: "state", state: "listening" });
    (first === "hub" ? listen : c.openChannel)();
    expect(c.render().call?.video?.pending).toBe("camera");
    expect(c.cameraCapture).not.toHaveBeenCalled();
    (first === "hub" ? c.openChannel : listen)();
    await tick();
    const at = c.render().call?.startedAt;
    expect(at).toBeDefined();
    expect(c.render().call?.video?.source).toBe("camera");
    expect(c.getDisplayMedia).not.toHaveBeenCalled();
    c.hub({ type: "transcript", role: "user", text: "keep this", final: true });
    c.render().toggleVideo("camera");
    expect(c.camera.stop).toHaveBeenCalledOnce();
    c.hub({ type: "state", state: "speaking" });
    listen();
    await tick();
    expect(c.cameraCapture).toHaveBeenCalledOnce();
    expect(c.render().call?.video?.source).toBeUndefined();
    c.render().toggleVideo("screen");
    await tick();
    expect(c.render().call).toMatchObject({ startedAt: at, video: { source: "screen" }, captions: [{ text: "keep this" }] });
    expect(c.mic.enabled).toBe(true);
    expect(c.createCall).toHaveBeenCalledOnce();
    expect(c.peer.createOffer).toHaveBeenCalledOnce();
  });

  it.each(["cancel", "collapse", "hide", "background"])("cancels a video dial before activation on %s", async (reason) => {
    const c = setup();
    await c.start("video");
    if (reason === "cancel") c.render().toggleVideo("camera");
    if (reason === "collapse") { c.render().minimize(); c.render().expand(); }
    if (reason === "hide") c.hide();
    if (reason === "background") {
      c.visibility.hidden = true;
      c.visibility.dispatchEvent(new Event("visibilitychange"));
      c.visibility.hidden = false;
    }
    c.negotiate();
    c.openChannel();
    c.hub({ type: "state", state: "listening" });
    await tick();
    expect(c.cameraCapture).not.toHaveBeenCalled();
    expect(c.render().call).toMatchObject({ state: "listening", video: { camera: true, busy: false } });
    c.render().toggleVideo("camera");
    await tick();
    expect(c.cameraCapture).toHaveBeenCalledOnce();
  });

  it("requires a fresh listening signal after a handshake interruption and drops the camera request", async () => {
    const c = setup();
    await c.start("video");
    c.negotiate();
    c.hub({ type: "state", state: "listening" });
    c.hub({ type: "state", state: "reconnecting" });
    c.openChannel();
    c.hub({ type: "state", state: "working" });
    expect(c.mic.enabled).toBe(false);
    c.hub({ type: "state", state: "listening" });
    await tick();
    expect(c.mic.enabled).toBe(true);
    expect(c.cameraCapture).not.toHaveBeenCalled();
    expect(c.render().call?.video?.pending).toBeUndefined();
  });

  it.each(["cancel", "collapse", "hangup"])("discards late camera permission after %s during video dial", async (reason) => {
    const c = setup(), grant = deferred<Stream>();
    c.cameraCapture.mockReturnValueOnce(grant.promise);
    await c.connect("video");
    expect(c.cameraCapture).toHaveBeenCalledOnce();
    if (reason === "cancel") c.render().toggleVideo("camera");
    if (reason === "collapse") c.render().minimize();
    if (reason === "hangup") c.render().hangup();
    grant.resolve(new Stream([c.camera]));
    await tick();
    expect(c.camera.stop).toHaveBeenCalledOnce();
    expect(c.video.sender.replaceTrack).not.toHaveBeenCalledWith(c.camera);
    expect(c.render().call?.video?.source).toBeUndefined();
    if (reason !== "hangup") expect(c.mic.enabled).toBe(true);
  });

  it("prefers a rear mobile camera, keeps audio on denial and retries the topic as audio", async () => {
    const c = setup();
    vi.stubGlobal("navigator", { ...navigator, maxTouchPoints: 5 });
    c.cameraCapture.mockRejectedValueOnce(new DOMException("private", "NotAllowedError"));
    await c.connect("video");
    expect(c.getUserMedia).toHaveBeenLastCalledWith({ video: { facingMode: { ideal: "environment" } }, audio: false });
    expect(c.render().call).toMatchObject({ state: "listening", video: { busy: false, error: expect.stringContaining("可继续语音通话") } });
    expect(c.mic.enabled).toBe(true);
    c.ws.onclose?.();
    const failed = c.render().call!;
    expect(failed.state).toBe("ended");
    await c.render().start(failed.target);
    c.ws.onopen?.();
    await tick();
    c.negotiate();
    c.openChannel();
    c.hub({ type: "state", state: "listening" });
    await tick();
    expect(c.cameraCapture).toHaveBeenCalledOnce();
    expect(c.render().call?.state).toBe("listening");
    expect(c.render().call?.video?.source).toBeUndefined();
  });

  it("falls back to audio when the Hub no longer offers video", async () => {
    const c = setup();
    vi.stubGlobal("AudioContext", class {
      sampleRate = 24000;
      audioWorklet = { addModule: async () => undefined };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect: () => ({ connect: vi.fn() }), disconnect: vi.fn() }; }
    });
    vi.stubGlobal("AudioWorkletNode", class { port = { close: vi.fn() }; disconnect = vi.fn(); });
    c.createCall.mockResolvedValueOnce({ id: "audio", wsPath: "/socket", inputSampleRate: 24000, outputSampleRate: 24000 });
    await c.start("video");
    c.hub({ type: "state", state: "listening" });
    expect(c.render().call).toMatchObject({ state: "listening", video: { camera: false, error: expect.stringContaining("可继续语音通话") } });
    expect(c.mic.enabled).toBe(true);
    expect(c.cameraCapture).not.toHaveBeenCalled();
    expect(c.peer.createOffer).not.toHaveBeenCalled();
  });

  it("negotiates a single send-only video track and waits for both session signals before transmitting", async () => {
    const c = setup();
    await c.start();
    expect(c.createCall).toHaveBeenCalledWith(expect.objectContaining({ webrtc: true }), expect.any(AbortSignal));
    expect(c.addTransceiver).toHaveBeenCalledWith("video", { direction: "sendonly" });
    expect(c.peer.createDataChannel).toHaveBeenCalledWith("oai-events");
    expect(c.addTransceiver.mock.invocationCallOrder[0]).toBeLessThan(c.peer.createOffer.mock.invocationCallOrder[0]!);
    expect(c.sent).toEqual([]);
    expect(c.mic.enabled).toBe(false);
    expect(c.getUserMedia).toHaveBeenCalledTimes(1);
    expect(c.getDisplayMedia).not.toHaveBeenCalled();
    c.negotiate();
    expect(c.sent).toEqual([{ type: "webrtc.offer", sdp }]);
    expect(c.peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "test answer" });
    expect(c.audio.srcObject?.getAudioTracks()).toEqual([c.remote]);
    expect(c.audio.play).toHaveBeenCalledOnce();
    c.hub({ type: "state", state: "listening" });
    c.render().toggleVideo("camera");
    expect(c.render().call?.state).toBe("connecting");
    expect(c.cameraCapture).not.toHaveBeenCalled();
    c.openChannel();
    expect(c.render().call?.state).toBe("listening");
    expect(c.mic.enabled).toBe(true);
    c.render().toggleMute();
    expect(c.mic.enabled).toBe(false);
    c.hub({ type: "transcript", role: "user", text: "hello", final: true });
    expect(c.channel.onmessage).toBeNull();
    expect(c.channel.send).not.toHaveBeenCalled();
    expect(c.render().call?.captions).toMatchObject([{ text: "hello" }]);
    expect(c.sent.slice(1)).toEqual([{ type: "mute", muted: true }]);
    c.render().hangup();
    expect(c.audio.srcObject).toBeNull();
    expect(c.audio.pause).toHaveBeenCalledOnce();
    expect(c.mic.stop).toHaveBeenCalledOnce();
    expect(c.closeCall).toHaveBeenCalledOnce();
    expect(c.sent.at(-1)).toEqual({ type: "close" });
    expect(c.peer.close).not.toHaveBeenCalled();
    c.channel.onclose?.();
    expect(c.peer.close).toHaveBeenCalledOnce();
    expect(c.render().call).toBeNull();
  });

  it("switches between camera and screen without a second offer, honors OS stop and keeps the microphone independent", async () => {
    const c = setup();
    await c.connect();
    c.render().toggleVideo("camera");
    expect(c.render().call?.video?.busy).toBe(true);
    c.render().toggleVideo("screen");
    expect(c.getDisplayMedia).not.toHaveBeenCalled();
    await tick();
    expect(c.render().call?.video?.stream?.getVideoTracks()).toEqual([c.camera]);
    expect(c.getUserMedia).toHaveBeenLastCalledWith({ video: true, audio: false });
    c.render().toggleMute();
    expect(c.camera.stop).not.toHaveBeenCalled();
    c.render().toggleVideo("screen");
    expect(c.getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false });
    expect(c.camera.stop).toHaveBeenCalledOnce();
    await tick();
    expect(c.render().call?.video?.source).toBe("screen");
    c.screen.end();
    await tick();
    expect(c.render().call?.video?.stream).toBeUndefined();
    expect(c.video.sender.replaceTrack.mock.calls.map(([tr]) => tr)).toEqual([c.camera, null, c.screen, null]);
    expect(c.mic.enabled).toBe(false);
    expect(c.mic.stop).not.toHaveBeenCalled();
    expect(c.peer.createOffer).toHaveBeenCalledOnce();
    expect(c.sent.filter((m) => m.type === "video").map((m) => m.source)).toEqual(["camera", "off", "screen", "off"]);
  });

  it("keeps voice available after permission denial or failed replacement and can retry", async () => {
    const c = setup();
    await c.connect();
    c.getDisplayMedia.mockRejectedValueOnce(new DOMException("private", "NotAllowedError"));
    c.render().toggleVideo("screen");
    await tick();
    expect(c.render().call?.video?.error).toContain("未共享");
    expect(c.render().call?.video?.error).not.toContain("private");
    c.video.sender.replaceTrack.mockRejectedValueOnce(new Error("not supported"));
    c.render().toggleVideo("camera");
    await tick();
    expect(c.camera.stop).toHaveBeenCalledOnce();
    expect(c.render().call?.state).toBe("listening");
    expect(c.mic.enabled).toBe(true);
    c.render().toggleVideo("screen");
    await tick();
    expect(c.render().call?.video?.error).toBeUndefined();
    c.render().toggleVideo("screen");
    await tick();
    expect(c.screen.stop).toHaveBeenCalledOnce();
    expect(c.render().call?.video?.source).toBeUndefined();
    expect(c.sent.filter((m) => m.type === "video").map((m) => m.source)).toEqual(["screen", "off"]);
  });

  it("stops a late grant after hangup and closes the peer even without the provider's final event", async () => {
    const c = setup(), picker = deferred<Stream>();
    await c.connect();
    c.cameraCapture.mockReturnValueOnce(picker.promise);
    c.render().toggleVideo("camera");
    c.render().hangup();
    picker.resolve(new Stream([c.camera]));
    await vi.advanceTimersByTimeAsync(3001);
    expect(c.camera.stop).toHaveBeenCalledOnce();
    expect(c.video.sender.replaceTrack).not.toHaveBeenCalled();
    expect(c.peer.close).toHaveBeenCalledOnce();
    expect(c.render().call).toBeNull();
  });

  it("ends immediately on a closed control socket even if a replacement is still pending", async () => {
    const c = setup(), replace = deferred<void>();
    await c.connect();
    c.video.sender.replaceTrack.mockReturnValueOnce(replace.promise);
    c.render().toggleVideo("camera");
    await tick();
    c.ws.onclose?.();
    expect(c.camera.stop).toHaveBeenCalledOnce();
    expect(c.mic.stop).toHaveBeenCalledOnce();
    expect(c.peer.close).toHaveBeenCalledOnce();
    replace.resolve();
    await tick();
    expect(c.sent.some((m) => m.type === "video")).toBe(false);
    expect(c.render().call).toMatchObject({ state: "ended", video: undefined });
  });

  it("stops screen sharing when the desktop window hides but keeps the voice call open", async () => {
    const c = setup();
    await c.connect();
    c.render().toggleVideo("screen");
    await tick();
    c.hide();
    c.hide();
    expect(c.screen.stop).toHaveBeenCalledOnce();
    expect(c.video.sender.replaceTrack).toHaveBeenLastCalledWith(null);
    expect(c.sent.filter((m) => m.type === "video").map((m) => m.source)).toEqual(["screen", "off"]);
    expect(c.render().call?.video?.stream).toBeUndefined();
    expect(c.render().call?.state).toBe("listening");
    expect(c.mic.enabled).toBe(true);
    expect(c.mic.stop).not.toHaveBeenCalled();
    c.render().hangup();
    expect(c.removeListener).toHaveBeenCalledOnce();
  });

  it.each(["picker", "replaceTrack"])("invalidates pending %s on desktop hide without disrupting the next share", async (step) => {
    const c = setup(), picker = deferred<Stream>(), replace = deferred<void>();
    await c.connect();
    if (step === "picker") c.cameraCapture.mockReturnValueOnce(picker.promise);
    else c.video.sender.replaceTrack.mockReturnValueOnce(replace.promise);
    c.render().toggleVideo("camera");
    await tick();
    c.hide();
    if (step === "replaceTrack") {
      expect(c.camera.stop).toHaveBeenCalledOnce();
      expect(c.video.sender.replaceTrack).toHaveBeenLastCalledWith(null);
    }
    expect(c.render().call?.video?.busy).toBe(false);
    c.render().toggleVideo("screen");
    await tick();
    picker.resolve(new Stream([c.camera]));
    replace.resolve();
    await tick();
    expect(c.camera.stop).toHaveBeenCalledOnce();
    if (step === "picker") expect(c.video.sender.replaceTrack).not.toHaveBeenCalledWith(c.camera);
    expect(c.sent.filter((m) => m.type === "video").map((m) => m.source)).toEqual(["off", "screen"]);
    expect(c.render().call?.video?.source).toBe("screen");
    expect(c.screen.stop).not.toHaveBeenCalled();
    expect(c.mic.stop).not.toHaveBeenCalled();
  });

  it("rechecks project access during active muted screen sharing", async () => {
    const c = setup();
    await c.connect();
    c.render().toggleMute();
    c.render().toggleVideo("screen");
    await tick();
    c.checkTarget.mockImplementation(() => { throw new Error("access revoked"); });
    await vi.advanceTimersByTimeAsync(250);
    expect(c.screen.stop).toHaveBeenCalledOnce();
    expect(c.mic.stop).toHaveBeenCalledOnce();
    expect(c.peer.close).toHaveBeenCalledOnce();
    expect(c.render().call).toMatchObject({ state: "ended", error: "access revoked" });
  });

  it("releases all media on a half-open control socket, even without a project guard", async () => {
    const c = setup(false);
    await c.start();
    c.negotiate();
    c.openChannel();
    c.hub({ type: "state", state: "working" });
    await vi.advanceTimersByTimeAsync(21_000);
    expect(c.render().call?.state).toBe("connecting");
    expect(c.mic.enabled).toBe(false);
    c.hub({ type: "state", state: "listening" });
    c.render().toggleVideo("camera");
    await vi.advanceTimersByTimeAsync(19_999);
    expect(c.render().call?.video?.source).toBe("camera");
    await vi.advanceTimersByTimeAsync(1);
    expect(c.render().call).toMatchObject({ state: "ended", error: expect.stringContaining("控制连接") });
    expect(c.camera.stop).toHaveBeenCalledOnce();
    expect(c.mic.stop).toHaveBeenCalledOnce();
    expect(c.peer.close).toHaveBeenCalledOnce();
    expect(c.closeCall).toHaveBeenCalledOnce();
  });

  it("keeps an idle call alive on Hub heartbeats and resets the deadline on normal messages", async () => {
    const c = setup();
    await c.connect();
    for (let i = 0; i < 5; ++i) {
      await vi.advanceTimersByTimeAsync(5_000);
      c.hub({ type: "heartbeat" });
    }
    await vi.advanceTimersByTimeAsync(15_000);
    c.hub({ type: "transcript", role: "user", text: "hello", final: true });
    await vi.advanceTimersByTimeAsync(19_000);
    expect(c.render().call?.state).toBe("listening");
    expect(c.mic.stop).not.toHaveBeenCalled();
    expect(c.channel.send).not.toHaveBeenCalled();
    expect(c.sent).toEqual([{ type: "webrtc.offer", sdp }]);
  });

  it("keeps rejected video unavailable and permits an audio call", async () => {
    const c = setup();
    c.video.currentDirection = "inactive";
    await c.connect("video");
    c.render().toggleVideo("camera");
    expect(c.cameraCapture).not.toHaveBeenCalled();
    expect(c.render().call?.video).toMatchObject({ camera: false, screen: false, busy: false });
    expect(c.mic.enabled).toBe(true);
    c.channel.onclose?.();
    expect(c.peer.close).toHaveBeenCalledOnce();
    expect(c.render().call?.state).toBe("ended");
    expect(c.render().call?.error).toBeUndefined();
  });

  it("does not advertise WebRTC without H.264 and never sends an invalid offer", async () => {
    const c = setup();
    expect(supportsVoiceWebRtc()).toBe(true);
    c.peer.localDescription.sdp = sdp.replace("H264", "VP8");
    await c.start();
    c.negotiate();
    expect(c.sent.some((m) => m.type === "webrtc.offer")).toBe(false);
    expect(c.render().call?.state).toBe("ended");
    vi.stubGlobal("RTCRtpSender", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }] }) });
    expect(supportsVoiceWebRtc()).toBe(false);
  });

  it("passes session.iceServers to RTCPeerConnection and falls back once to WS audio on initial !opened failure", async () => {
    const c = setup(true, true);
    const rtcConfigs: Array<RTCConfiguration | undefined> = [];
    const OrigPeer = globalThis.RTCPeerConnection;
    vi.stubGlobal("RTCPeerConnection", class extends OrigPeer {
      constructor(cfg?: RTCConfiguration) {
        rtcConfigs.push(cfg);
        super();
      }
    });
    vi.stubGlobal("AudioContext", class {
      sampleRate = 24000; state = "running"; currentTime = 0; destination = {};
      audioWorklet = { addModule: async () => undefined };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect: () => ({ connect: vi.fn() }), disconnect: vi.fn() }; }
      createBuffer(_c: number, len: number, rate: number) { return { duration: len / rate, copyToChannel: vi.fn() }; }
      createBufferSource() { return { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), onended: null }; }
    });
    vi.stubGlobal("AudioWorkletNode", class { port = { onmessage: null, close: vi.fn() }; disconnect = vi.fn(); });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const iceServers = [{ urls: ["turns:turn.example.com:5349?transport=tcp"], username: "123:abc", credential: "hmac-val" }];
    c.createCall
      .mockResolvedValueOnce({
        id: "call-rtc", wsPath: "/socket-rtc", transport: "webrtc", inputSampleRate: 24000, outputSampleRate: 24000,
        liveTools: true, callGroupId: "grp-fallback", iceServers, ...verified,
      })
      .mockResolvedValueOnce({
        id: "call-ws", wsPath: "/socket-ws", inputSampleRate: 24000, outputSampleRate: 24000,
        callGroupId: "grp-fallback", audioCodec: "pcm16", ...verified,
      });

    await c.start("video", selected);
    expect(rtcConfigs).toEqual([{ iceServers }]);
    c.negotiate();

    // Simulate ICE failed while !opened -> awaits closeCall BEFORE createCall (prevents 409 voice_call_active).
    const closeGate = deferred<void>();
    c.closeCall.mockReturnValueOnce(closeGate.promise);
    c.peer.connectionState = "failed";
    c.peer.onconnectionstatechange?.();
    await tick();
    expect(c.closeCall).toHaveBeenCalledWith("call-rtc", "client");
    expect(c.createCall).toHaveBeenCalledTimes(1);

    closeGate.resolve(undefined);
    await tick();
    await tick();

    expect(c.createCall).toHaveBeenCalledTimes(2);
    expect(c.createCall.mock.calls[1]![0]).toMatchObject({ webrtc: false, callGroupId: "grp-fallback", targetAgentId: "neon", expectedWorkspaceRevision: 3 });
    expect(c.render().call?.notice).toBe("实时视频链路不可用，已切换为语音通话");
    expect(c.render().call?.video).toBeUndefined();

    // Fallback WS enters listening cleanly and mic unmutes.
    c.hub({ type: "state", state: "listening" });
    await tick();
    expect(c.render().call?.state).toBe("listening");
    expect(c.mic.enabled).toBe(true);
    expect(c.mic.stop).not.toHaveBeenCalled();

    // Notice clears automatically after 6s.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(c.render().call?.notice).toBeUndefined();
    c.render().hangup();
  });

  it("does not loop WebRTC fallback if fallback WS fails, and never falls back after call already opened", async () => {
    const c = setup(true, true);
    vi.stubGlobal("AudioContext", class {
      sampleRate = 24000; state = "running"; currentTime = 0; destination = {};
      audioWorklet = { addModule: async () => undefined };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect: () => ({ connect: vi.fn() }), disconnect: vi.fn() }; }
      createBuffer(_c: number, len: number, rate: number) { return { duration: len / rate, copyToChannel: vi.fn() }; }
      createBufferSource() { return { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), onended: null }; }
    });
    vi.stubGlobal("AudioWorkletNode", class { port = { onmessage: null, close: vi.fn() }; disconnect = vi.fn(); });
    vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Timeout (10s waitingForMedia) triggers fallback ONCE; if fallback WS closes, call ends cleanly without looping.
    c.createCall
      .mockResolvedValueOnce({
        id: "call-t1", wsPath: "/socket-t1", transport: "webrtc", inputSampleRate: 24000, outputSampleRate: 24000,
        liveTools: true, callGroupId: "grp-once",
      })
      .mockResolvedValueOnce({
        id: "call-t2", wsPath: "/socket-t2", inputSampleRate: 24000, outputSampleRate: 24000,
        callGroupId: "grp-once", audioCodec: "pcm16",
      });
    await c.start("video");
    c.negotiate();
    await vi.advanceTimersByTimeAsync(10_000);
    await tick();
    expect(c.createCall).toHaveBeenCalledTimes(2);
    c.ws.onclose?.();
    expect(c.createCall).toHaveBeenCalledTimes(2);
    expect(c.render().call?.state).toBe("ended");

    // 2. Mid-call failure after WebRTC already opened does NOT fall back to WS.
    c.createCall.mockResolvedValueOnce({
      id: "call-open", wsPath: "/socket-open", transport: "webrtc", inputSampleRate: 24000, outputSampleRate: 24000,
      liveTools: true, callGroupId: "grp-open",
    });
    c.mic.readyState = "live";
    await c.connect("video");
    c.peer.connectionState = "failed";
    c.peer.onconnectionstatechange?.();
    await tick();
    expect(c.createCall).toHaveBeenCalledTimes(3);
    expect(c.render().call?.state).toBe("ended");
  });

  it("connects to Stage 4 Voice Edge first and falls back to Hub wsPath on error or 3s timeout", async () => {
    const { voiceEdgeSocketUrl } = await import("./voice-api");
    expect(voiceEdgeSocketUrl({
      origin: "https://edge.example:7790", spkiSHA256: "a".repeat(64),
      wsPath: "/api/voice/edge/c1/socket", token: "tok123", connectTimeoutMs: 3000, nodeId: "e1", nodeName: "LAX",
    }, "c-web")).toBe("wss://edge.example:7790/api/voice/edge/c1/socket?clientId=c-web&token=tok123");
    expect(voiceEdgeSocketUrl({
      origin: "http://edge.example:7790", spkiSHA256: "a".repeat(64),
      wsPath: "/api/voice/edge/c1/socket", token: "tok123", connectTimeoutMs: 3000, nodeId: "e1", nodeName: "LAX",
    }, "c-web")).toBeNull();

    vi.useFakeTimers();
    const mic = new Track("audio");
    const sockets: Array<{
      url: string; readyState: number; binaryType?: string; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>;
      onopen: (() => void) | null; onmessage: ((e: { data: string }) => void) | null;
      onerror: (() => void) | null; onclose: (() => void) | null;
    }> = [];
    vi.stubGlobal("WebSocket", class {
      static OPEN = 1;
      constructor(url: string) {
        const s = { url, readyState: 1, send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onerror: null, onclose: null };
        sockets.push(s);
        return s as unknown as WebSocket;
      }
    });
    vi.stubGlobal("AudioContext", class {
      sampleRate = 24000; state = "running"; currentTime = 0; destination = {};
      audioWorklet = { addModule: async () => undefined };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect: () => ({ connect: vi.fn() }), disconnect: vi.fn() }; }
      createBuffer(_c: number, len: number, rate: number) { return { duration: len / rate, copyToChannel: vi.fn() }; }
      createBufferSource() { return { connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), onended: null }; }
    });
    vi.stubGlobal("AudioWorkletNode", class { port = { onmessage: null, close: vi.fn() }; disconnect = vi.fn(); });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => new Stream([mic])) } });
    vi.stubGlobal("window", { isSecureContext: true, document: new EventTarget(), location: new URL("http://localhost/") });

    const edge = {
      origin: "https://edge.example:7790", spkiSHA256: "a".repeat(64),
      wsPath: "/api/voice/edge/call-edge/socket", token: "edge-tok", connectTimeoutMs: 3000, nodeId: "lax", nodeName: "LAX",
    };
    vi.spyOn(voiceApi, "createCall").mockResolvedValue({
      id: "call-edge", wsPath: "/api/voice/calls/call-edge/socket",
      inputSampleRate: 24000, outputSampleRate: 24000, audioCodec: "pcm16", edge,
    });
    vi.spyOn(voiceApi, "closeCall").mockResolvedValue(undefined);

    const render = () => renderWithHooks(() => useVoiceCall("client", () => {}, false));
    await render().start({ topicId: "t1", title: "Edge" }, "audio");
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("wss://edge.example:7790/api/voice/edge/call-edge/socket?clientId=client&token=edge-tok");

    // 3s connect timeout triggers seamless fallback to Hub wsPath.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sockets[0]!.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toBe("ws://localhost/api/voice/calls/call-edge/socket?clientId=client");

    sockets[1]!.onmessage?.({ data: JSON.stringify({ type: "state", state: "listening" }) });
    await tick();
    expect(render().call?.state).toBe("listening");
    render().hangup();

    // Immediate TLS/socket error before open falls back immediately without waiting 3s.
    mic.readyState = "live";
    await render().start({ topicId: "t2", title: "EdgeErr" }, "audio");
    expect(sockets).toHaveLength(3);
    sockets[2]!.onerror?.();
    expect(sockets[2]!.close).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(4);
    expect(sockets[3]!.url).toBe("ws://localhost/api/voice/calls/call-edge/socket?clientId=client");
    sockets[3]!.onmessage?.({ data: JSON.stringify({ type: "state", state: "listening" }) });
    await tick();
    expect(render().call?.state).toBe("listening");
    render().hangup();
  });
});
