import { translate as t } from "../../kulo-i18n";
import type { CallVideo, VideoSource } from "./voice-webrtc";

const JPEG_PREFIX = "data:image/jpeg;base64,";
const FRAME_WIDTH = 640;
const FRAME_HEIGHT = 480;
const FRAME_INTERVAL_MS = 1_000;
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_WS_BUFFERED = 512 * 1024;

interface FrameVideoCallbacks {
  valid: () => boolean;
  video: (state: CallVideo) => void;
}

const stop = (stream?: MediaStream) => stream?.getTracks().forEach((track) => track.stop());

function captureError(source: VideoSource, err: unknown) {
  if (err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
    return source === "screen"
      ? t("未共享屏幕，请重新选择或检查录屏权限", "Screen not shared. Try again or check screen recording permissions.")
      : t("未获得摄像头权限，可继续语音通话", "Camera access denied. You can keep talking.");
  }
  return source === "screen"
    ? t("无法共享屏幕，可继续语音通话", "Could not share your screen. You can keep talking.")
    : t("无法开启摄像头，可继续语音通话", "Could not share the camera. You can keep talking.");
}

function encodeFixedFrame(video: HTMLVideoElement, canvas: HTMLCanvasElement): string | undefined {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return undefined;
  canvas.width = FRAME_WIDTH;
  canvas.height = FRAME_HEIGHT;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return undefined;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT);
  // Preserve full content via aspect-fit letterboxing so screen text is never cropped
  // while keeping frame dimensions constant across camera/screen switches.
  const scale = Math.min(FRAME_WIDTH / video.videoWidth, FRAME_HEIGHT / video.videoHeight);
  const drawW = Math.max(1, Math.round(video.videoWidth * scale));
  const drawH = Math.max(1, Math.round(video.videoHeight * scale));
  const dx = Math.floor((FRAME_WIDTH - drawW) / 2);
  const dy = Math.floor((FRAME_HEIGHT - drawH) / 2);
  ctx.drawImage(video, dx, dy, drawW, drawH);
  for (const quality of [0.75, 0.55, 0.38]) {
    const data = canvas.toDataURL("image/jpeg", quality);
    if (!data.startsWith(JPEG_PREFIX)) return undefined;
    const jpeg = data.slice(JPEG_PREFIX.length);
    if (jpeg.length && jpeg.length <= Math.ceil(MAX_FRAME_BYTES / 3) * 4 && atob(jpeg).length <= MAX_FRAME_BYTES) return jpeg;
  }
  return undefined;
}

/** Captures camera or screen frames at 1 fps and streams 640x480 JPEGs over the call WebSocket. */
export class VoiceFrameVideo {
  #state: CallVideo = { camera: true, screen: typeof navigator.mediaDevices?.getDisplayMedia === "function", busy: true };
  #capture?: MediaStream;
  #videoEl?: HTMLVideoElement;
  #canvas?: HTMLCanvasElement;
  #timer?: ReturnType<typeof setInterval>;
  #request?: symbol;
  #ready = false;
  #closed = false;

  constructor(private readonly ws: WebSocket | (() => WebSocket | undefined), private readonly cb: FrameVideoCallbacks) {
    this.cb.video(this.#state);
  }

  #send(message: { type: "video"; source: VideoSource | "off" } | { type: "video.frame"; jpeg: string }) {
    const sock = typeof this.ws === "function" ? this.ws() : this.ws;
    if (this.#closed || !sock || sock.readyState !== WebSocket.OPEN) return;
    if (message.type === "video.frame" && sock.bufferedAmount > MAX_WS_BUFFERED) return;
    try { sock.send(JSON.stringify(message)); } catch { /* Socket teardown handles disconnects. */ }
  }

  #update(patch: Partial<CallVideo>) {
    if (!this.#closed) this.cb.video(this.#state = { ...this.#state, ...patch });
  }

  #stopCapture() {
    clearInterval(this.#timer);
    this.#timer = undefined;
    if (this.#videoEl) {
      this.#videoEl.pause();
      this.#videoEl.srcObject = null;
      this.#videoEl = undefined;
    }
    const capture = this.#capture;
    this.#capture = undefined;
    stop(capture);
  }

  #pushCurrentFrame() {
    if (this.#closed || !this.#videoEl || !this.#capture || !this.cb.valid()) return;
    const track = this.#capture.getVideoTracks()[0];
    if (!track || track.readyState !== "live" || !track.enabled) return;
    this.#canvas ??= window.document.createElement("canvas");
    const jpeg = encodeFixedFrame(this.#videoEl, this.#canvas);
    if (jpeg) this.#send({ type: "video.frame", jpeg });
  }

  activate(startCamera = false) {
    if (this.#closed) return;
    this.#ready = true;
    this.#update({ busy: false });
    if (startCamera) void this.toggleVideo("camera");
  }

  cancelPendingCamera() {
    if (this.#state.pending === "camera") this.stopSharing();
  }

  stopSharing() {
    if (this.#closed || (!this.#capture && !this.#request)) return;
    this.#request = undefined;
    const hadCapture = Boolean(this.#capture);
    this.#stopCapture();
    this.#update({ busy: false, pending: undefined, source: undefined, stream: undefined });
    if (hadCapture) this.#send({ type: "video", source: "off" });
  }

  async toggleVideo(source: VideoSource) {
    if (this.#state.pending === source) return this.stopSharing();
    if (this.#closed || !this.#ready || this.#state.busy || !this.#state[source] || !this.cb.valid()) return;
    const previous = this.#state.source;
    if (previous) {
      this.stopSharing();
      if (this.#closed || previous === source) return;
    }
    const request = this.#request = Symbol();
    this.#update({ busy: true, pending: source, error: undefined });
    try {
      const capture = source === "screen"
        ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
        : await navigator.mediaDevices.getUserMedia({ video: navigator.maxTouchPoints > 0 ? { facingMode: { ideal: "environment" } } : true, audio: false });
      if (request !== this.#request || !this.cb.valid()) return stop(capture);
      const [track] = capture.getVideoTracks();
      if (!track || track.readyState !== "live") {
        stop(capture);
        throw new Error("Missing video track");
      }
      this.#capture = capture;
      const video = window.document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.disableRemotePlayback = true;
      video.disablePictureInPicture = true;
      video.srcObject = capture;
      this.#videoEl = video;
      track.addEventListener("ended", () => {
        if (capture === this.#capture) this.stopSharing();
      }, { once: true });
      video.addEventListener("loadeddata", () => {
        if (capture === this.#capture) this.#pushCurrentFrame();
      }, { once: true });
      void video.play().then(() => {
        if (capture === this.#capture) this.#pushCurrentFrame();
      }).catch(() => undefined);
      this.#timer = setInterval(() => this.#pushCurrentFrame(), FRAME_INTERVAL_MS);
      this.#update({ source, stream: capture });
      this.#send({ type: "video", source });
    } catch (error) {
      if (request !== this.#request) return;
      this.#stopCapture();
      this.#update({ error: captureError(source, error) });
    } finally {
      if (request === this.#request) {
        this.#request = undefined;
        this.#update({ busy: false, pending: undefined });
      }
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#request = undefined;
    this.#stopCapture();
  }
}
