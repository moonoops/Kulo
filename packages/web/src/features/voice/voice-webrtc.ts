import { translate as t } from "../../kulo-i18n";

export type VideoSource = "camera" | "screen";
export interface CallVideo {
  camera: boolean; screen: boolean; busy: boolean;
  pending?: VideoSource; source?: VideoSource; stream?: MediaStream; error?: string;
}

export const videoUnavailable = (): CallVideo => ({
  camera: false, screen: false, busy: false, error: t("视频不可用，可继续语音通话", "Video unavailable. You can keep talking."),
});

export function supportsVoiceWebRtc(): boolean {
  return typeof RTCPeerConnection !== "undefined" && typeof RTCPeerConnection.prototype.addTransceiver === "function" &&
    typeof RTCRtpSender !== "undefined" && !!RTCRtpSender.getCapabilities?.("video")?.codecs.some((c) => c.mimeType.toLowerCase() === "video/h264");
}

interface RtcCallbacks {
  valid: () => boolean;
  opened: () => void;
  ended: () => void;
  fail: (message: string) => void;
  video: (state: CallVideo) => void;
  reconnecting?: (active: boolean) => void;
}
export type LiveOffer = { mode: "voice" | "video"; resumeCallId?: string; callGroupId?: string };
export const WEBRTC_DISCONNECT_GRACE_MS = 6_000;
export const WEBRTC_CONNECT_TIMEOUT_MS = 10_000;
const LOCAL_OFFER_TIMEOUT_MS = 8_000;
const ICE_GATHERING_BUDGET_MS = 2_000;

const stop = (stream?: MediaStream) => stream?.getTracks().forEach((track) => track.stop());
const disconnected = () => t("实时通话连接中断，请重试", "Live call disconnected. Try again.");
const negotiationError = () => t("无法建立音视频连接，请检查网络后重试", "Could not connect audio and video. Check your network and try again.");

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

// Media goes directly to Live. Only the Hub handles transcripts, delegations and session commands.
export class VoiceWebRtc {
  readonly #audio = new Audio();
  readonly #peer: RTCPeerConnection;
  #events?: RTCDataChannel;
  #video?: RTCRtpTransceiver;
  #state: CallVideo = { camera: true, screen: typeof navigator.mediaDevices.getDisplayMedia === "function", busy: true };
  #capture?: MediaStream;
  #request?: symbol;
  #offered = false;
  #offerTimer?: ReturnType<typeof setTimeout>;
  #connectTimer?: ReturnType<typeof setTimeout>;
  readonly #started = performance.now();
  #stage = "waitingForSocket";
  #answered = false;
  #opened = false;
  #closed = false;
  #reconnecting = false;
  #drain?: ReturnType<typeof setTimeout>;
  #disconnectGrace?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ws: WebSocket,
    private readonly cb: RtcCallbacks,
    private readonly live?: LiveOffer,
    iceServers?: readonly RTCIceServer[],
  ) {
    this.#peer = iceServers?.length ? new RTCPeerConnection({ iceServers: [...iceServers] }) : new RTCPeerConnection();
    this.#peer.oniceconnectionstatechange = () => {
      if (this.#closed || this.#opened) return;
      if (this.#peer.iceConnectionState === "failed") this.#fail(disconnected());
    };
    this.#peer.onconnectionstatechange = () => {
      if (this.#closed) return;
      const state = this.#peer.connectionState;
      if (state === "connected") {
        this.#clearDisconnectGrace();
        return;
      }
      if (state === "disconnected") {
        if (!this.#opened) return this.#fail(disconnected());
        if (this.#disconnectGrace !== undefined) return;
        this.#reconnecting = true;
        this.cb.reconnecting?.(true);
        this.#disconnectGrace = setTimeout(() => {
          this.#disconnectGrace = undefined;
          this.#reconnecting = false;
          if (!this.#closed && this.#peer.connectionState !== "connected") this.#fail(disconnected());
        }, WEBRTC_DISCONNECT_GRACE_MS);
        return;
      }
      if (state === "closed" && this.#opened) {
        this.#clearDisconnectGrace(false);
        this.cb.ended();
      } else if (state === "failed" || state === "closed") {
        this.#clearDisconnectGrace(false);
        this.#fail(disconnected());
      }
    };
    this.#peer.ontrack = ({ track }) => {
      if (this.#closed || track.kind !== "audio") return;
      this.#audio.srcObject = new MediaStream([track]);
      void this.#audio.play().catch(() => this.#fail(t("无法播放通话声音，请允许音频播放后重试", "Allow audio playback and try the call again.")));
    };
    this.cb.video(this.#state);
  }

  get opened() { return this.#opened; }

  // Only log transport state. SDP, network addresses and call contents stay out of desktop logs.
  logSetupFailure() {
    const stage = this.#opened ? "waitingForHub" : this.#stage;
    console.error(`[KuloVoiceLive] setup failed stage=${stage} elapsedMs=${Math.round(performance.now() - this.#started)}` +
      ` gathering=${this.#peer.iceGatheringState} connection=${this.#peer.connectionState} buffered=${this.ws.bufferedAmount ?? 0}`);
  }

  #clearDisconnectGrace(notify = true) {
    if (this.#disconnectGrace !== undefined) {
      clearTimeout(this.#disconnectGrace);
      this.#disconnectGrace = undefined;
    }
    if (this.#reconnecting) {
      this.#reconnecting = false;
      if (notify && !this.#closed) this.cb.reconnecting?.(false);
    }
  }

  #fail(message: string) {
    clearTimeout(this.#connectTimer);
    this.#connectTimer = undefined;
    this.#clearDisconnectGrace(false);
    if (!this.#closed) this.cb.fail(message);
  }

  #send(message: ({ type: "webrtc.offer"; sdp: string } & Partial<LiveOffer>) | { type: "video"; source: VideoSource | "off" }) {
    if (this.#closed) return;
    if (this.ws.readyState !== WebSocket.OPEN) return this.#fail(disconnected());
    try { this.ws.send(JSON.stringify(message)); }
    catch { this.#fail(disconnected()); }
  }

  async offer(mic: MediaStream) {
    if (this.#closed || !this.cb.valid()) return;
    const pc = this.#peer;
    try {
      this.#stage = "createOffer";
      // These local promises can stall before ICE gathering even starts.
      this.#offerTimer = setTimeout(() => {
        this.#fail(t("本机音视频准备超时，请重试", "Audio and video setup timed out on this device. Try again."));
      }, LOCAL_OFFER_TIMEOUT_MS);
      for (const track of mic.getAudioTracks()) pc.addTrack(track, mic);
      this.#video = pc.addTransceiver("video", { direction: "sendonly" });
      const events = this.#events = pc.createDataChannel("oai-events");
      // Live events are restricted to the Hub sideband. This channel only
      // signals transport availability and never sends or consumes payloads.
      events.onerror = () => this.#fail(disconnected());
      events.onclose = () => this.#opened ? this.cb.ended() : this.#fail(negotiationError());
      events.onopen = () => {
        if (this.#closed || this.#opened) return;
        clearTimeout(this.#connectTimer);
        this.#connectTimer = undefined;
        this.#opened = true;
        this.cb.opened();
      };

      const offer = await pc.createOffer();
      if (this.#closed) return;
      this.#stage = "setLocalDescription";
      await pc.setLocalDescription(offer);
      if (this.#closed) return;
      clearTimeout(this.#offerTimer);
      this.#stage = "gathering";
      // A slow interface must not consume the Hub's entire pending-call window.
      // Send a single snapshot of the latest local SDP, even if gathering stalls.
      if (pc.iceGatheringState === "complete") return this.#sendOffer();
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === "complete") this.#sendOffer();
      };
      this.#offerTimer = setTimeout(() => this.#sendOffer(), ICE_GATHERING_BUDGET_MS);
    } catch { this.#fail(negotiationError()); }
  }

  #sendOffer() {
    const pc = this.#peer;
    if (this.#closed || this.#offered || !this.cb.valid()) return;
    clearTimeout(this.#offerTimer);
    pc.onicegatheringstatechange = null;
    const sdp = pc.localDescription?.sdp;
    if (!sdp || !/^m=video /m.test(sdp) || !/^a=rtpmap:\d+ H264\/90000\s*$/im.test(sdp)) return this.#fail(negotiationError());
    this.#offered = true;
    this.#stage = "sendOffer";
    this.#send({ type: "webrtc.offer", sdp, ...this.live });
    this.#stage = "waitingForAnswer";
  }

  async answer(sdp: string) {
    if (this.#closed || !this.cb.valid()) return;
    if (!this.#offered || this.#answered || typeof sdp !== "string" || !sdp) return this.#fail(negotiationError());
    this.#answered = true;
    this.#stage = "setRemoteDescription";
    try {
      await this.#peer.setRemoteDescription({ type: "answer", sdp });
      if (this.#closed || this.#opened) return;
      this.#stage = "waitingForMedia";
      clearTimeout(this.#connectTimer);
      this.#connectTimer = setTimeout(() => {
        if (!this.#closed && !this.#opened) this.#fail(negotiationError());
      }, WEBRTC_CONNECT_TIMEOUT_MS);
    }
    catch { this.#fail(negotiationError()); }
  }

  // Both the data channel and the Hub's control connection must be ready.
  activate(startCamera = false) {
    if (!this.#opened || this.#closed) return;
    if (this.#video?.currentDirection !== "sendonly") return this.#update(videoUnavailable());
    this.#update({ busy: false });
    if (startCamera) void this.toggleVideo("camera");
  }

  #update(patch: Partial<CallVideo>) {
    if (!this.#closed) this.cb.video(this.#state = { ...this.#state, ...patch });
  }

  #releaseVideo() {
    const capture = this.#capture;
    this.#capture = undefined;
    stop(capture);
  }

  cancelPendingCamera() {
    if (this.#state.pending === "camera") this.stopSharing();
  }

  stopSharing() {
    if (this.#closed || (!this.#capture && !this.#request)) return;
    // Hiding the desktop window can race the OS picker or replaceTrack.
    this.#request = undefined;
    if (this.#capture && this.#video) {
      this.#releaseVideo();
      this.#detach(this.#video.sender);
    }
    this.#update({ busy: false, pending: undefined, source: undefined, stream: undefined });
    this.#send({ type: "video", source: "off" });
  }

  async toggleVideo(source: VideoSource) {
    if (this.#state.pending === source) return this.stopSharing();
    const sender = this.#video?.sender;
    if (this.#closed || !sender || this.#state.busy || !this.#state[source] || !this.cb.valid()) return;
    const previous = this.#state.source;
    if (previous) {
      this.stopSharing();
      if (this.#closed || previous === source) return;
    }
    const request = this.#request = Symbol();
    this.#update({ busy: true, pending: source, error: undefined });
    try {
      // Screen capture requires transient activation. Do not await before this request.
      const capture = source === "screen"
        ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
        : await navigator.mediaDevices.getUserMedia({ video: navigator.maxTouchPoints > 0 ? { facingMode: { ideal: "environment" } } : true, audio: false });
      if (request !== this.#request || !this.cb.valid()) return stop(capture);
      this.#capture = capture;
      const [track] = capture.getVideoTracks();
      if (!track || track.readyState !== "live") throw new Error("Missing video track");
      await sender.replaceTrack(track);
      if (request !== this.#request || !this.cb.valid()) return;
      if (track.readyState !== "live") {
        this.#detach(sender);
        this.#releaseVideo();
        return;
      }
      track.addEventListener("ended", () => {
        if (capture === this.#capture) this.stopSharing();
      }, { once: true });
      this.#update({ source, stream: capture });
      this.#send({ type: "video", source });
    } catch (error) {
      if (request !== this.#request) return;
      this.#releaseVideo();
      this.#update({ error: captureError(source, error) });
    } finally {
      if (request === this.#request) {
        this.#request = undefined;
        this.#update({ busy: false, pending: undefined });
      }
    }
  }

  #detach(sender: RTCRtpSender) {
    void sender.replaceTrack(null).catch(() => {
      // The hardware is already stopped. Never let a failed detach abort voice.
      if (!this.#capture) this.#update({ error: t("视频轨道断开失败，采集已停止", "Could not detach video. Capture has stopped.") });
    });
  }

  close(drain = false) {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#offerTimer);
    clearTimeout(this.#connectTimer);
    this.#connectTimer = undefined;
    this.#clearDisconnectGrace(false);
    this.#request = undefined;
    this.#releaseVideo();
    this.#peer.onicegatheringstatechange = this.#peer.oniceconnectionstatechange = this.#peer.onconnectionstatechange = this.#peer.ontrack = null;
    this.#audio.pause();
    this.#audio.srcObject = null;
    // Capture has stopped. Allow the server to drain the session before disconnecting.
    if (drain && this.#events?.readyState === "open") {
      this.#events.onclose = () => this.#disconnect();
      this.#drain = setTimeout(() => this.#disconnect(), 3000);
    } else this.#disconnect();
  }

  #disconnect() {
    clearTimeout(this.#drain);
    this.#clearDisconnectGrace(false);
    if (this.#events) {
      this.#events.onclose = this.#events.onerror = this.#events.onopen = null;
      this.#events.close();
    }
    this.#peer.close();
  }
}
