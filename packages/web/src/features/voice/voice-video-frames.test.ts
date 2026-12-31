import "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithHooks, resetReactHarness } from "../../../test/helpers/react-harness";
import { useVoiceCall } from "./use-voice-call";
import { voiceApi } from "./voice-api";

vi.mock("react", async (orig) => {
  const { mockReactModule } = await import("../../../test/helpers/react-harness");
  return mockReactModule(await orig<typeof import("react")>());
});

const JPEG_B64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
const JPEG_DATA_URL = `data:image/jpeg;base64,${JPEG_B64}`;

class Track extends EventTarget {
  enabled = true;
  readyState = "live";
  constructor(readonly kind = "video") { super(); }
  stop = vi.fn(() => { this.readyState = "ended"; });
}
class Stream {
  constructor(readonly tracks: Track[]) {}
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter((tr) => tr.kind === "video"); }
  getAudioTracks() { return this.tracks.filter((tr) => tr.kind === "audio"); }
}

const tick = () => vi.advanceTimersByTimeAsync(0);

function setup() {
  vi.useFakeTimers();
  const mic = new Track("audio"), camera = new Track("video"), screen = new Track("video");
  const getUserMedia = vi.fn(async (options: MediaStreamConstraints) => (options.video ? new Stream([camera]) : new Stream([mic])));
  const getDisplayMedia = vi.fn(async () => new Stream([screen]));
  const sent: Record<string, unknown>[] = [];
  const ws = {
    readyState: 1, bufferedAmount: 0,
    send: vi.fn((item: string) => { sent.push(JSON.parse(item)); }),
    close: vi.fn(),
    onopen: null as (() => void) | null,
    onmessage: null as ((e: { data: string }) => void) | null,
    onerror: null as (() => void) | null,
    onclose: null as (() => void) | null,
  };
  const createElement = (tag: string) => {
    if (tag === "canvas") {
      return {
        width: 0, height: 0,
        getContext: () => ({ fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() }),
        toDataURL: () => JPEG_DATA_URL,
      };
    }
    const listeners = new Map<string, () => void>();
    return {
      muted: false, playsInline: false, disableRemotePlayback: false, disablePictureInPicture: false,
      srcObject: null, readyState: 4, videoWidth: 1280, videoHeight: 720,
      addEventListener: (ev: string, fn: () => void) => { listeners.set(ev, fn); },
      play: vi.fn(async () => { listeners.get("loadeddata")?.(); }),
      pause: vi.fn(),
    };
  };
  const doc = {
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    createElement: vi.fn(createElement),
  };
  vi.stubGlobal("window", { isSecureContext: true, location: { href: "http://127.0.0.1:4200/", origin: "http://127.0.0.1:4200", protocol: "http:", host: "127.0.0.1:4200" }, document: doc });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia, getDisplayMedia }, maxTouchPoints: 0 });
  vi.stubGlobal("WebSocket", class {
    static OPEN = 1;
    constructor() { return ws; }
  });
  vi.stubGlobal("AudioContext", class {
    sampleRate = 16000; state = "running"; currentTime = 0; destination = {};
    audioWorklet = { addModule: vi.fn(async () => undefined) };
    resume = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(() => ({ connect: vi.fn() })), disconnect: vi.fn() }));
    createBuffer = vi.fn((_c: number, len: number, rate: number) => ({ duration: len / rate, copyToChannel: vi.fn() }));
    createBufferSource = vi.fn(() => ({ connect: vi.fn(), start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), onended: null }));
  });
  vi.stubGlobal("AudioWorkletNode", class {
    port = { onmessage: null, close: vi.fn() };
    connect = vi.fn();
    disconnect = vi.fn();
  });
  const createCall = vi.spyOn(voiceApi, "createCall");
  vi.spyOn(voiceApi, "closeCall").mockResolvedValue(undefined);
  const render = () => renderWithHooks(() => useVoiceCall("web-1", () => undefined, "frames"));
  return { ws, sent, createCall, render, camera, screen };
}

afterEach(() => {
  resetReactHarness();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WebSocket video frames call (MiniCPM-o 5.5)", () => {
  it("enables video calls without WebRTC H.264 and streams 640x480 JPEG frames over WebSocket", async () => {
    const c = setup();
    c.createCall.mockResolvedValue({
      id: "call_o55", wsPath: "/api/voice/calls/call_o55/socket",
      inputSampleRate: 16000, outputSampleRate: 24000, videoTransport: "frames", liveTools: true, callGroupId: "grp_o55",
    });
    const first = c.render();
    expect(first.canStartVideo).toBe(true);

    const p = first.start({ topicId: "root", title: "Root" }, "video");
    await tick();
    await p;
    expect(c.createCall).toHaveBeenCalledWith(expect.objectContaining({ topicId: "root", video: true }), expect.any(AbortSignal));
    expect(c.createCall.mock.calls[0]![0]).not.toHaveProperty("webrtc");

    c.ws.onmessage?.({ data: JSON.stringify({ type: "state", state: "listening" }) });
    await tick();
    await tick();

    expect(c.render().call?.video?.source).toBe("camera");
    expect(c.sent).toContainEqual({ type: "video", source: "camera" });
    expect(c.sent).toContainEqual({ type: "video.frame", jpeg: JPEG_B64 });

    c.render().toggleVideo("screen");
    await tick();
    await tick();
    expect(c.render().call?.video?.source).toBe("screen");
    expect(c.sent).toContainEqual({ type: "video", source: "off" });
    expect(c.sent).toContainEqual({ type: "video", source: "screen" });

    c.render().hangup();
  });

  it("dials audio-only calls with frames provider without requesting video mode", async () => {
    const c = setup();
    c.createCall.mockResolvedValue({
      id: "call_o55_a", wsPath: "/api/voice/calls/call_o55_a/socket",
      inputSampleRate: 16000, outputSampleRate: 24000, callGroupId: "grp_o55_a",
    });
    const p = c.render().start({ topicId: "root", title: "Root" }, "audio");
    await tick();
    await p;
    expect(c.createCall.mock.calls[0]![0]).not.toHaveProperty("video");
    expect(c.createCall.mock.calls[0]![0]).not.toHaveProperty("webrtc");
    c.render().hangup();
  });
});
