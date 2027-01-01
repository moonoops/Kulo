/// <reference types="vite/client" />
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { redactSecrets, type VoiceCallEvent, type VoiceCallSession, type VoiceCallState } from "@kulo/protocol";
import { KuloApiError } from "../../kulo-api";
import { translate as t } from "../../kulo-i18n";
import { pauseOtherMedia } from "../chat/media-message";
import { isMicrophonePermissionFailure, microphonePermissionFailureMessage } from "../system-permissions/permission-recovery";
import { noteMicrophoneAccess } from "../system-permissions/system-permissions";
import { callTargetFields, reselectMessage, verifyCallTarget, type VoiceCallTarget } from "./voice-call-target";
import { voiceApi, voiceEdgeSocketUrl, voiceSocketUrl } from "./voice-api";
import { LiveTools, voiceUiContext, type CallUiSelection, type LiveState } from "./live-tools";
import { supportsVoiceWebRtc, videoUnavailable, VoiceWebRtc, type CallVideo, type VideoSource } from "./voice-webrtc";
import { supportsWebOpus, WebOpusSession } from "./voice-opus";
import { VoiceFrameVideo } from "./voice-video-frames";
import voiceCaptureWorkletUrl from "./voice-capture.worklet.js?url&no-inline";

export type VoiceCallMode = "audio" | "video";
export type { VoiceCallTarget } from "./voice-call-target";
const targetError = (code?: string) => !!code && ["voice_target_required", "voice_target_changed", "voice_topic_changed",
  "voice_call_command_conflict", "voice_resume_invalid", "voice_call_forbidden", "voice_call_disabled"].includes(code);
export type VoiceCaption = { id: string; role: "user" | "assistant"; text: string; final: boolean };
export interface ActiveVoiceCall {
  target: VoiceCallTarget; state: VoiceCallState; startedAt?: number; muted: boolean;
  video?: CallVideo; live?: LiveState; notice?: string; reselect?: boolean;
  captionsEnabled: boolean; captions: VoiceCaption[]; minimized: boolean; error?: string; permissionRequired?: "microphone";
}
export const VOICE_CAPTURE_WORKLET_URL = voiceCaptureWorkletUrl;

export class Pcm16Resampler {
  private pending = new Float32Array(0);
  private pos = 0;
  private readonly ratio: number;
  constructor(inRate: number, outRate: number) {
    if (!Number.isFinite(inRate) || !Number.isFinite(outRate) || inRate <= 0 || outRate <= 0) throw new Error(t("音频采样率无效", "Invalid audio sample rate"));
    this.ratio = inRate / outRate;
  }
  push(input: Float32Array): Int16Array {
    const src = new Float32Array(this.pending.length + input.length);
    src.set(this.pending);
    src.set(input, this.pending.length);
    const out: number[] = [];
    for (; this.pos + 1 < src.length; this.pos += this.ratio) {
      const i = Math.floor(this.pos);
      const v = Math.max(-1, Math.min(1, src[i]! + (src[i + 1]! - src[i]!) * (this.pos - i)));
      out.push(Math.round(v * (v < 0 ? 32768 : 32767)));
    }
    const used = Math.min(src.length, Math.floor(this.pos));
    this.pending = src.slice(used);
    this.pos -= used;
    return Int16Array.from(out);
  }
}

export function pcm16Base64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i]!, true);
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
}
export function decodePcm16(data: string): Float32Array {
  if (data.length > 2 * 1024 * 1024) throw new Error(t("通话音频片段过大", "Call audio chunk is too large"));
  const bin = atob(data);
  if (!bin.length || bin.length % 2) throw new Error(t("通话音频格式无效", "Invalid call audio format"));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  return Float32Array.from({ length: bytes.length / 2 }, (_, i) => view.getInt16(i * 2, true) / 32768);
}
export const rootMeanSquare = (s: Float32Array) => (s.length ? Math.sqrt(s.reduce((a, v) => a + v * v, 0) / s.length) : 0);
export class MicrophoneActivity {
  private ms = 0;
  private until = 0;
  observe(samples: Float32Array, rate: number, now: number): boolean {
    this.ms = rootMeanSquare(samples) > 0.035 ? this.ms + (samples.length / rate) * 1000 : 0;
    if (this.ms >= 100) this.until = now + 250;
    return now < this.until;
  }
  isSpeaking = (now: number) => now < this.until;
  reset() {
    this.ms = 0;
    this.until = 0;
  }
}

export class VoicePlayback {
  private nextTime = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();
  constructor(readonly context: AudioContext, readonly onActive: (active: boolean) => void) {}
  enqueue(data: string, rate: number, played?: () => void) {
    if (!Number.isSafeInteger(rate) || rate < 8000 || rate > 96000) throw new Error(t("通话音频采样率无效", "Invalid call audio sample rate"));
    this.enqueuePcm(decodePcm16(data), rate, played);
  }
  enqueuePcm(samples: Float32Array, rate: number, played?: () => void) {
    if (!Number.isSafeInteger(rate) || rate < 8000 || rate > 96000) throw new Error(t("通话音频采样率无效", "Invalid call audio sample rate"));
    if (!samples.length) return;
    if (this.nextTime - this.context.currentTime > 15) throw new Error(t("语音播放积压，请重新连接", "Audio playback is backed up. Reconnect to continue"));
    const buffer = this.context.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const src = Object.assign(this.context.createBufferSource(), { buffer });
    src.connect(this.context.destination);
    const wasSilent = !this.sources.size;
    this.sources.add(src);
    src.onended = () => {
      if (!this.sources.delete(src)) return;
      src.disconnect();
      if (!this.sources.size) this.onActive(false);
      if (this.context.state !== "closed") played?.();
    };
    const start = Math.max(this.context.currentTime + 0.015, this.nextTime);
    this.nextTime = start + buffer.duration;
    src.start(start);
    if (wasSilent) this.onActive(true);
  }
  interrupt() {
    for (const s of this.sources) {
      s.onended = null;
      s.stop();
      s.disconnect();
    }
    this.sources.clear();
    this.nextTime = 0;
    this.onActive(false);
  }
}

export function mergeVoiceCaption(prev: VoiceCaption[], ev: Extract<VoiceCallEvent, { type: "transcript" }>): VoiceCaption[] {
  const last = prev.findLast((c) => c.role === ev.role);
  let id = ev.id ?? (last && !last.final ? last.id : undefined);
  if (id === undefined) {
    // At the rolling limit, length alone would repeatedly overwrite the same turn.
    const occupied = new Set(prev.map((c) => c.id));
    let n = prev.length;
    do { id = `${ev.role}-${n++}`; } while (occupied.has(id));
  }
  const idx = prev.findIndex((c) => c.id === id && c.role === ev.role);
  return idx < 0
    ? [...prev.slice(-79), { id, role: ev.role, text: ev.text, final: ev.final }]
    : prev.map((c, i) => (i === idx ? { ...c, text: ev.text, final: ev.final } : c));
}

export function formatVoiceCallError(err: unknown): string {
  if (isMicrophonePermissionFailure(err)) return microphonePermissionFailureMessage();
  if (err instanceof DOMException && err.name === "NotFoundError") return t("未找到麦克风", "No microphone found");
  const raw = err instanceof Error ? err.message : "";
  if (/worklet module/i.test(raw)) return t("无法初始化语音采集模块，请刷新页面后重试", "Unable to initialize voice capture. Refresh and try again");
  return redactSecrets(raw.replace(/\bdata:[a-z0-9.+/-]+(?:;[^,\s)]+)*,[^\s)]+/gi, "[data-url]")).replace(/\s+/g, " ").trim() || t("通话连接失败，请重试", "Call connection failed. Try again");
}

interface CallRes {
  op: number; ctrl: AbortController; ctx?: AudioContext; session?: VoiceCallSession;
  live?: LiveTools; topicId: string; mode: VoiceCallMode; rtcReconnecting: boolean;
  resumeCallId?: string; callGroupId?: string;
  rtc?: VoiceWebRtc; frameVideo?: VoiceFrameVideo; cameraOnConnect: boolean; removeSharingListener?: () => void; guard?: () => boolean; guardTimer?: ReturnType<typeof setInterval>;
  stream?: MediaStream; src?: MediaStreamAudioSourceNode; cap?: AudioWorkletNode; ws?: WebSocket;
  pb?: VoicePlayback; opus?: WebOpusSession; timer?: ReturnType<typeof setTimeout>;
  edgeTimer?: ReturnType<typeof setTimeout>; noticeTimer?: ReturnType<typeof setTimeout>;
  ready: boolean; muted: boolean; playing: boolean; act: MicrophoneActivity;
}

const sendWs = (ws: WebSocket | undefined, msg: Record<string, unknown>) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); };
const setTrackMute = (stream: MediaStream | undefined, muted: boolean) => stream?.getAudioTracks().forEach((tr) => { tr.enabled = !muted; });

async function loadCaptureWorklet(ctx: AudioContext) {
  try {
    const url = new URL(voiceCaptureWorkletUrl, window.location.href);
    if (url.origin !== window.location.origin) throw new Error("Cross-origin voice capture worklet");
    await ctx.audioWorklet.addModule(url.href);
  } catch (err) {
    console.warn("Voice capture worklet failed to load", formatVoiceCallError(err));
    throw new Error(t("无法初始化语音采集模块，请刷新页面后重试", "Unable to initialize voice capture. Refresh and try again"));
  }
}

export function useVoiceCall(clientId: string, beforeStart: () => void, allowVideo: boolean | "webrtc" | "frames" = false, ui?: CallUiSelection) {
  const [call, setCall] = useState<ActiveVoiceCall | null>(null);
  const videoMode: "webrtc" | "frames" | undefined = allowVideo === true ? "webrtc" : allowVideo || undefined;
  const canStartVideo = useMemo(() => {
    if (!videoMode || typeof window === "undefined" || !window.isSecureContext || typeof navigator.mediaDevices?.getUserMedia !== "function") return false;
    return videoMode === "frames" || supportsVoiceWebRtc();
  }, [videoMode]);
  const resRef = useRef<CallRes | undefined>(undefined);
  const uiRef = useRef(ui);
  const dropped = useRef<{ id?: string; callGroupId?: string; topicId: string; agentId?: string; mode: VoiceCallMode } | undefined>(undefined);
  useEffect(() => {
    uiRef.current = ui;
    const cur = resRef.current;
    if (cur?.live && cur.ready) cur.live.ui(voiceUiContext(cur.topicId, ui));
  }, [ui]);
  const meta = useRef({ op: 0, mounted: true });
  const patch = (p: Partial<ActiveVoiceCall> | ((prev: ActiveVoiceCall) => ActiveVoiceCall)) =>
    setCall((prev) => (!prev ? prev : typeof p === "function" ? p(prev) : { ...prev, ...p }));

  const release = useCallback((remote = true, drain = false) => {
    const cur = resRef.current;
    resRef.current = undefined;
    if (!cur) return;
    clearTimeout(cur.timer);
    clearTimeout(cur.edgeTimer);
    clearTimeout(cur.noticeTimer);
    clearInterval(cur.guardTimer);
    cur.live?.close();
    cur.removeSharingListener?.();
    cur.ctrl.abort();
    cur.ready = false;
    if (cur.cap) {
      cur.cap.port.onmessage = null;
      cur.cap.port.close();
      cur.cap.disconnect();
    }
    cur.src?.disconnect();
    cur.stream?.getTracks().forEach((tr) => tr.stop());
    cur.pb?.interrupt();
    cur.opus?.close();
    cur.rtc?.close(drain);
    cur.frameVideo?.close();
    if (cur.ws) {
      cur.ws.onopen = cur.ws.onmessage = cur.ws.onerror = cur.ws.onclose = null;
      sendWs(cur.ws, { type: "close" });
      cur.ws.close();
    }
    const onErr = (err: unknown) => { if (meta.current.mounted && meta.current.op === cur.op) patch({ error: formatVoiceCallError(err) }); };
    if (cur.ctx && cur.ctx.state !== "closed") void cur.ctx.close().catch(onErr);
    if (remote && cur.session) void voiceApi.closeCall(cur.session.id, clientId).catch(onErr);
  }, [clientId]);

  const stopCall = useCallback((failed?: { error: string; permissionRequired?: "microphone"; reselect?: boolean }) => {
    meta.current.op++;
    release(true, !failed);
    if (!failed) setCall(null);
    else if (meta.current.mounted) patch({ state: "ended", video: undefined, live: undefined, notice: undefined, minimized: false, ...failed });
  }, [release]);
  const hangup = useCallback(() => { dropped.current = undefined; stopCall(); }, [stopCall]);
  const fail = useCallback((error: string, permissionRequired?: "microphone") => stopCall({ error, permissionRequired }), [stopCall]);
  const reselect = useCallback((error = reselectMessage()) => {
    dropped.current = undefined;
    stopCall({ error, reselect: true });
  }, [stopCall]);
  const cancelPendingCamera = useCallback(() => {
    const cur = resRef.current;
    if (cur?.cameraOnConnect) {
      cur.cameraOnConnect = false;
      patch({ video: undefined });
    } else {
      cur?.rtc?.cancelPendingCamera();
      cur?.frameVideo?.cancelPendingCamera();
    }
  }, []);

  const dial = useCallback(async (target: VoiceCallTarget, mode: VoiceCallMode, retry = false) => {
    if (resRef.current) return patch({ minimized: false });
    const agentId = target.callee?.id;
    const prior = retry && dropped.current?.topicId === target.topicId && dropped.current.agentId === agentId ? dropped.current : undefined;
    if (retry && agentId && !prior) return reselect();
    const resumeCallId = prior?.id;
    const resumeGroupId = prior?.callGroupId;
    if (!retry) dropped.current = undefined;
    beforeStart();
    pauseOtherMedia();
    const op = ++meta.current.op;
    const cameraOnConnect = mode === "video" && !retry && !window.document?.hidden;
    setCall({ target, state: "connecting", muted: false, captionsEnabled: false, captions: [], minimized: false,
      video: cameraOnConnect ? { camera: true, screen: false, busy: true, pending: "camera" } : undefined });
    try {
      const selection = callTargetFields(target);
      target.checkTarget?.(target);
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error(t("通话需要 HTTPS 或本机地址，并允许麦克风访问", "Calls require HTTPS or localhost and microphone access"));
      const webrtc = videoMode === "webrtc" && canStartVideo;
      const frameVideo = videoMode === "frames" && canStartVideo && mode === "video";
      const cur: CallRes = {
        op, topicId: target.topicId, mode, rtcReconnecting: false, resumeCallId, callGroupId: resumeGroupId,
        ctrl: new AbortController(), cameraOnConnect, ready: false, muted: false, playing: false, act: new MicrophoneActivity(),
      };
      resRef.current = cur;
      let connectedOnce = false;
      const rememberDrop = () => {
        const id = cur.session?.id ?? cur.resumeCallId;
        const callGroupId = cur.session?.callGroupId ?? cur.callGroupId;
        dropped.current = { topicId: cur.topicId, agentId, mode: cur.mode, ...(id ? { id } : {}), ...(callGroupId ? { callGroupId } : {}) };
      };
      const interrupted = (message: string) => {
        if (resRef.current !== cur) return;
        if (!connectedOnce) cur.rtc?.logSetupFailure();
        rememberDrop();
        fail(message);
      };
      if (webrtc || frameVideo) {
        const stop = window.kuloDesktop?.onStopSharing?.(() => {
          if (resRef.current !== cur) return;
          cancelPendingCamera();
          cur.rtc?.stopSharing();
          cur.frameVideo?.stopSharing();
        });
        const onVisibility = () => {
          if (window.document.hidden && resRef.current === cur) {
            cur.live?.handleVisibilityHidden();
            cancelPendingCamera();
          }
        };
        window.document?.addEventListener("visibilitychange", onVisibility);
        cur.removeSharingListener = () => {
          stop?.();
          window.document?.removeEventListener("visibilitychange", onVisibility);
        };
      }
      let lastHubMessage = 0;
      const valid = () => {
        if (resRef.current !== cur) return false;
        // WebRTC can continue capturing even after a silent loss of the Hub socket.
        if (cur.rtc && cur.ready && performance.now() - lastHubMessage >= 20_000) {
          interrupted(t("通话控制连接已中断，请重新连接", "Call control connection lost. Reconnect to continue."));
          return false;
        }
        try { target.checkTarget?.(target); return true; }
        catch (err) {
          dropped.current = undefined;
          if (agentId) reselect(formatVoiceCallError(err));
          else fail(formatVoiceCallError(err));
          return false;
        }
      };
      const preparePcm = async () => {
        if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") throw new Error(t("当前浏览器不支持实时语音", "This browser does not support real-time voice"));
        const ctx = cur.ctx = new AudioContext({ latencyHint: "interactive" });
        cur.pb = new VoicePlayback(ctx, (playing) => {
          if (resRef.current !== cur) return;
          cur.playing = playing;
          if (meta.current.mounted) patch((p) => (p.state === "ended" ? p : { ...p, state: playing ? "speaking" : p.state === "speaking" ? "listening" : p.state }));
        });
        await ctx.resume();
      };
      if (!webrtc) await preparePcm();
      if (!valid()) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      noteMicrophoneAccess(true);
      if (op !== meta.current.op) return stream.getTracks().forEach((tr) => tr.stop());
      cur.stream = stream;
      setTrackMute(stream, webrtc || cur.muted);
      if (cur.ctx) await loadCaptureWorklet(cur.ctx);
      if (!valid()) return;
      const opusSupported = !webrtc && await supportsWebOpus();
      if (!valid()) return;
      const session = await voiceApi.createCall({
        topicId: target.topicId, ...selection, ...(target.projectId ? { projectId: target.projectId } : {}), clientId,
        commandId: `voice-${crypto.randomUUID()}`, ...(webrtc ? { webrtc: true } : frameVideo ? { video: true } : {}),
        ...(opusSupported ? { audioCodecs: ["opus", "pcm16"] } : {}),
        ...(resumeCallId ? { resumeCallId } : {}),
        ...(resumeGroupId ? { callGroupId: resumeGroupId } : {}),
      }, cur.ctrl.signal);
      cur.session = session;
      if (op !== meta.current.op) return void voiceApi.closeCall(session.id, clientId).catch((e: unknown) => console.warn("Voice session cleanup failed", formatVoiceCallError(e)));
      if (!valid()) return;

      let webrtcFallbackUsed = false;
      const canWsAudio = () => typeof AudioContext !== "undefined" && typeof AudioWorkletNode !== "undefined";

      const attachSession = async (activeSession: VoiceCallSession, allowWebRtcFallback: boolean) => {
        cur.session = activeSession;
        if (!verifyCallTarget(target, activeSession, cur.callGroupId)) return reselect();
        cur.callGroupId = activeSession.callGroupId ?? cur.callGroupId;
        if (activeSession.transport !== "webrtc" && !cur.ctx) {
          await preparePcm();
          if (!valid()) return;
          setTrackMute(stream, cur.muted);
          await loadCaptureWorklet(cur.ctx!);
          if (!valid()) return;
        }
        const enhanced = activeSession.liveTools === true && (activeSession.transport === "webrtc" || activeSession.videoTransport === "frames");
        const liveMode = mode === "video" ? "video" : "voice";
        // The Hub may report initial status before the WebRTC channel opens.
        // Keep just the latest status of each kind, never a command or a frame.
        const initialStatus = new Map<string, VoiceCallEvent>();
        const ended = () => {
          if (resRef.current !== cur) return;
          if (!connectedOnce) return interrupted(t("通话连接未能建立，请重试", "Could not establish the call. Try again."));
          dropped.current = undefined;
          release(false);
          patch({ state: "ended", video: undefined, live: undefined, notice: undefined, reselect: !!agentId });
        };
        let hubState: VoiceCallState = "connecting";
        let hubListening = false;
        const updateState = () => {
          if (!valid()) return;
          const state = hubState;
          if (state === "ended") return ended();
          if (state === "connecting") {
            if (cur.rtc && cur.ready) return interrupted(t("实时通话连接中断，请重试", "Live call disconnected. Try again."));
            hubListening = false;
            cur.ready = false;
          } else if (state === "reconnecting") {
            if (!cur.ready) {
              hubListening = false;
              cancelPendingCamera();
            }
            if (!cur.rtc) cur.ready = false;
          } else if (!cur.ready) {
            if (cur.rtc && (!cur.rtc.opened || !hubListening)) return;
            lastHubMessage = performance.now();
            cur.ready = true;
            connectedOnce = true;
            clearTimeout(cur.timer);
            if (!cur.rtc || cur.muted) sendWs(cur.ws, { type: "mute", muted: cur.muted });
            setTrackMute(stream, cur.muted);
            const startCamera = cur.cameraOnConnect;
            cur.cameraOnConnect = false;
            if (enhanced) {
              cur.live = new LiveTools(liveMode, (command) => {
                if (!cur.ready || !valid() || cur.ws?.readyState !== WebSocket.OPEN) return false;
                try { sendWs(cur.ws, command); return true; }
                catch { interrupted(t("通话控制连接已中断，请重新连接", "Call control connection lost. Reconnect to continue.")); return false; }
              }, (live) => { if (resRef.current === cur) patch({ live }); });
              for (const status of initialStatus.values()) cur.live.receive(status);
              initialStatus.clear();
              cur.live.ui(voiceUiContext(cur.topicId, uiRef.current));
              if (resRef.current !== cur) return;
            }
            if (cur.rtc) cur.rtc.activate(startCamera);
            else if (cur.frameVideo) cur.frameVideo.activate(startCamera);
            else if (startCamera) patch({ video: videoUnavailable() });
          }
          const displayState: VoiceCallState = cur.rtcReconnecting || state === "reconnecting"
            ? "reconnecting"
            : cur.playing ? "speaking" : state;
          patch((p) => ({ ...p, state: displayState, startedAt: p.startedAt ?? (cur.ready ? Date.now() : undefined) }));
        };

        const handleMessage = (ev: MessageEvent) => {
          if (ev.data instanceof ArrayBuffer || ev.data instanceof Uint8Array) {
            try {
              cur.opus?.decodeBinaryFrame(ev.data);
            } catch (err) {
              rememberDrop();
              fail(formatVoiceCallError(err));
            }
            return;
          }
          try {
            const msg = JSON.parse(String(ev.data)) as VoiceCallEvent;
            if (cur.rtc) lastHubMessage = performance.now();
            if (msg.type === "state") {
              hubState = msg.state;
              if (hubState === "listening") hubListening = true;
              updateState();
            } else if (msg.type === "webrtc.answer") {
              if (!cur.rtc) return fail(t("通话连接方式无效", "Invalid call transport"));
              void cur.rtc.answer(msg.sdp);
            } else if (msg.type === "audio") {
              if (!cur.act.isSpeaking(performance.now())) cur.pb?.enqueue(msg.data, msg.sampleRate, () => {
                if (resRef.current === cur && msg.playbackId) sendWs(cur.ws, { type: "audio.played", playbackId: msg.playbackId });
              });
            } else if (msg.type === "interrupted") {
              cur.opus?.resetDecoder();
              cur.pb?.interrupt();
            } else if (msg.type === "transcript") patch((p) => ({ ...p, captions: mergeVoiceCaption(p.captions, msg) }));
            else if (msg.type === "error") {
              const error = formatVoiceCallError(new Error(msg.message));
              if (msg.code === "voice_live_disconnected" || msg.code === "voice_upstream_closed") interrupted(error);
              else if (targetError(msg.code)) {
                if (agentId) return reselect(error);
                dropped.current = undefined;
                fail(error);
              } else {
                rememberDrop();
                fail(error);
              }
            } else if (cur.ready) cur.live?.receive(msg);
            else if (enhanced && (msg.type === "notice" || msg.type === "standby" || msg.type === "usage")) initialStatus.set(msg.type, msg);
          } catch (err) {
            rememberDrop();
            fail(formatVoiceCallError(err));
          }
        };

        let edgeFellBack = false;
        const openSocket = (url: string, isEdge: boolean): WebSocket => {
          const sock = new WebSocket(url);
          cur.ws = sock;
          if (activeSession.audioCodec === "opus") sock.binaryType = "arraybuffer";
          sock.onmessage = (ev) => {
            if (resRef.current !== cur || cur.ws !== sock) return;
            handleMessage(ev);
          };
          if (isEdge) {
            const timeoutMs = Math.max(500, Math.min(10_000, activeSession.edge?.connectTimeoutMs ?? 3_000));
            cur.edgeTimer = setTimeout(() => fallbackFromEdge(sock), timeoutMs);
            sock.onopen = () => {
              if (resRef.current !== cur || cur.ws !== sock) return;
              clearTimeout(cur.edgeTimer);
              cur.edgeTimer = undefined;
            };
            sock.onerror = () => {
              if (resRef.current !== cur || cur.ws !== sock) return;
              if (!connectedOnce) fallbackFromEdge(sock);
              else interrupted(t("通话连接中断，请重试", "The call connection was interrupted. Try again"));
            };
            sock.onclose = () => {
              if (resRef.current !== cur || cur.ws !== sock) return;
              if (!connectedOnce) fallbackFromEdge(sock);
              else interrupted(t("通话连接已断开", "The call connection was closed"));
            };
          } else {
            sock.onerror = () => {
              if (resRef.current === cur && cur.ws === sock) interrupted(t("通话连接中断，请重试", "The call connection was interrupted. Try again"));
            };
            sock.onclose = () => {
              if (resRef.current === cur && cur.ws === sock) interrupted(t("通话连接已断开", "The call connection was closed"));
            };
          }
          return sock;
        };

        const fallbackFromEdge = (failedSock: WebSocket) => {
          if (edgeFellBack || resRef.current !== cur || cur.ws !== failedSock) return;
          edgeFellBack = true;
          clearTimeout(cur.edgeTimer);
          cur.edgeTimer = undefined;
          failedSock.onopen = failedSock.onmessage = failedSock.onerror = failedSock.onclose = null;
          failedSock.close();
          try {
            openSocket(voiceSocketUrl(activeSession.wsPath, clientId), false);
          } catch (err) {
            rememberDrop();
            fail(formatVoiceCallError(err));
          }
        };

        const edgeUrl = activeSession.transport !== "webrtc" && activeSession.edge
          ? voiceEdgeSocketUrl(activeSession.edge, clientId)
          : null;
        const ws = openSocket(edgeUrl ?? voiceSocketUrl(activeSession.wsPath, clientId), Boolean(edgeUrl));

        if (activeSession.transport === "webrtc") {
          if (!webrtc) throw new Error(t("通话连接方式无效", "Invalid call transport"));
          // Direct tracks bypass the PCM callback, including while the microphone is muted.
          cur.guard = valid;
          cur.guardTimer = setInterval(valid, 250);
          const onRtcFail = (message: string) => {
            if (resRef.current !== cur) return;
            if (!connectedOnce && allowWebRtcFallback && !webrtcFallbackUsed && cur.rtc && !cur.rtc.opened && canWsAudio()) {
              webrtcFallbackUsed = true;
              cur.rtc.logSetupFailure();
              void fallbackWebRtcToWsAudio(message);
              return;
            }
            interrupted(message);
          };
          const rtc = cur.rtc = new VoiceWebRtc(ws, {
            valid, opened: updateState, fail: onRtcFail,
            ended: () => enhanced ? interrupted(t("实时通话连接中断，请重试", "Live call disconnected. Try again.")) : ended(),
            reconnecting: (active) => {
              if (resRef.current !== cur) return;
              cur.rtcReconnecting = active;
              updateState();
            },
            video: (video) => {
              if (resRef.current !== cur || cur.cameraOnConnect) return;
              cur.live?.video(video);
              patch({ video });
            },
          }, enhanced ? {
            mode: liveMode,
            ...(resumeCallId ? { resumeCallId } : {}),
            ...(cur.callGroupId ? { callGroupId: cur.callGroupId } : {}),
          } : undefined, activeSession.iceServers);
          ws.onopen = () => { if (resRef.current === cur && cur.ws === ws) void rtc.offer(stream); };
        } else {
          if (activeSession.videoTransport === "frames") {
            cur.frameVideo = new VoiceFrameVideo(() => cur.ws, {
              valid,
              video: (video) => {
                if (resRef.current !== cur || cur.cameraOnConnect) return;
                cur.live?.video(video);
                patch({ video });
              },
            });
          }
          const ctx = cur.ctx!, pb = cur.pb!;
          if (activeSession.audioCodec === "opus") {
            cur.opus = new WebOpusSession({
              inputSampleRate: activeSession.inputSampleRate,
              outputSampleRate: activeSession.outputSampleRate,
              onEncodedFrame: (wire) => {
                const sock = cur.ws;
                if (!cur.ready || cur.muted || !sock || sock.readyState !== WebSocket.OPEN || !valid()) return;
                if (sock.bufferedAmount > 512 * 1024) return fail(t("通话网络拥堵，请重新连接", "The call network is congested. Reconnect to continue"));
                sock.send(wire);
              },
              onDecodedPcm: (samples, sampleRate, playbackId) => {
                if (resRef.current !== cur || cur.act.isSpeaking(performance.now())) return;
                pb.enqueuePcm(samples, sampleRate, () => {
                  if (resRef.current === cur && playbackId) sendWs(cur.ws, { type: "audio.played", playbackId });
                });
              },
              onError: (err) => {
                if (resRef.current === cur) interrupted(formatVoiceCallError(err));
              },
            });
          }
          const cap = cur.cap = new AudioWorkletNode(ctx, "kulo-voice-capture", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
          const src = cur.src = ctx.createMediaStreamSource(stream);
          const resampler = new Pcm16Resampler(ctx.sampleRate, activeSession.inputSampleRate);
          cap.port.onmessage = (ev: MessageEvent<Float32Array>) => {
            const sock = cur.ws;
            if (!cur.ready || cur.muted || !sock || sock.readyState !== WebSocket.OPEN || !(ev.data instanceof Float32Array) || !valid()) return;
            if (cur.act.observe(ev.data, ctx.sampleRate, performance.now()) && cur.playing) pb.interrupt();
            const pcm = resampler.push(ev.data);
            if (!pcm.length) return;
            if (cur.opus) {
              cur.opus.pushPcm16(pcm);
              return;
            }
            if (sock.bufferedAmount > 512 * 1024) return fail(t("通话网络拥堵，请重新连接", "The call network is congested. Reconnect to continue"));
            sendWs(sock, { type: "audio", data: pcm16Base64(pcm) });
          };
          src.connect(cap).connect(ctx.destination);
        }
        cur.timer = setTimeout(() => { if (!cur.ready && resRef.current === cur) interrupted(t("通话连接超时，请重试", "The call connection timed out. Try again")); }, 30_000);
      };

      const fallbackWebRtcToWsAudio = async (origMessage: string) => {
        const failedSession = cur.session;
        clearTimeout(cur.timer);
        cur.timer = undefined;
        clearTimeout(cur.edgeTimer);
        cur.edgeTimer = undefined;
        clearInterval(cur.guardTimer);
        cur.guardTimer = undefined;
        cur.guard = undefined;
        cur.ready = false;
        cur.cameraOnConnect = false;
        cur.rtc?.close(false);
        cur.rtc = undefined;
        if (cur.ws) {
          cur.ws.onopen = cur.ws.onmessage = cur.ws.onerror = cur.ws.onclose = null;
          sendWs(cur.ws, { type: "close" });
          cur.ws.close();
          cur.ws = undefined;
        }
        patch({ video: undefined, state: "connecting" });
        try {
          if (agentId && !cur.callGroupId) return reselect();
          if (failedSession) {
            await voiceApi.closeCall(failedSession.id, clientId).catch((e: unknown) => console.warn("Voice fallback cleanup failed", formatVoiceCallError(e)));
          }
          if (op !== meta.current.op || !valid()) return;
          const fallbackOpus = await supportsWebOpus();
          if (op !== meta.current.op || !valid()) return;
          const nextSession = await voiceApi.createCall({
            topicId: target.topicId, ...selection,
            ...(target.projectId ? { projectId: target.projectId } : {}),
            clientId,
            commandId: `voice-${crypto.randomUUID()}`,
            webrtc: false,
            ...(fallbackOpus ? { audioCodecs: ["opus", "pcm16"] } : {}),
            ...(cur.callGroupId ? { callGroupId: cur.callGroupId } : {}),
          }, cur.ctrl.signal);
          if (op !== meta.current.op) {
            return void voiceApi.closeCall(nextSession.id, clientId).catch((e: unknown) => console.warn("Voice session cleanup failed", formatVoiceCallError(e)));
          }
          cur.session = nextSession;
          if (!valid()) return;
          if (nextSession.transport === "webrtc") {
            if (!verifyCallTarget(target, nextSession, cur.callGroupId)) return reselect();
            rememberDrop();
            fail(origMessage);
            return;
          }
          const fallbackNotice = t("实时视频链路不可用，已切换为语音通话", "Video link unavailable. Switched to voice call.");
          clearTimeout(cur.noticeTimer);
          patch({ notice: fallbackNotice, video: undefined });
          cur.noticeTimer = setTimeout(() => {
            if (resRef.current === cur && meta.current.mounted) patch({ notice: undefined });
          }, 6_000);
          await attachSession(nextSession, false);
        } catch (err) {
          if (resRef.current !== cur) return;
          if (agentId && err instanceof KuloApiError && targetError(err.code)) return reselect(formatVoiceCallError(err));
          rememberDrop();
          fail(formatVoiceCallError(err));
        }
      };

      await attachSession(session, true);
    } catch (err) {
      if (op !== meta.current.op) return;
      const needsPerm = isMicrophonePermissionFailure(err);
      if (needsPerm) noteMicrophoneAccess(false);
      const id = resRef.current?.session?.id ?? resumeCallId;
      const callGroupId = resRef.current?.session?.callGroupId ?? resumeGroupId;
      if (target.groupRevision !== undefined && ((!needsPerm && !id && !callGroupId) || (err instanceof KuloApiError && targetError(err.code)))) {
        return reselect(formatVoiceCallError(err));
      }
      dropped.current = { topicId: target.topicId, agentId, mode, ...(id ? { id } : {}), ...(callGroupId ? { callGroupId } : {}) };
      fail(formatVoiceCallError(err), needsPerm ? "microphone" : undefined);
    }
  }, [clientId, beforeStart, fail, release, canStartVideo, videoMode, cancelPendingCamera, reselect]);

  const start = useCallback((target: VoiceCallTarget, mode: VoiceCallMode = "audio") => dial(target, mode), [dial]);
  const retry = useCallback(() => {
    if (call?.state !== "ended" || call.reselect) return;
    const mode = dropped.current?.topicId === call.target.topicId ? dropped.current.mode : "audio";
    return dial(call.target, mode, true);
  }, [call, dial]);
  useEffect(() => { resRef.current?.guard?.(); });
  const toggleVideo = useCallback((source: VideoSource) => {
    if (source === "camera" && resRef.current?.cameraOnConnect) return cancelPendingCamera();
    void resRef.current?.rtc?.toggleVideo(source);
    void resRef.current?.frameVideo?.toggleVideo(source);
  }, [cancelPendingCamera]);
  const toggleMute = useCallback(() => {
    const cur = resRef.current;
    if (!cur || (cur.guard && !cur.guard())) return;
    cur.muted = !cur.muted;
    cur.act.reset();
    setTrackMute(cur.stream, cur.muted || !cur.ready);
    if (cur.ready) sendWs(cur.ws, { type: "mute", muted: cur.muted });
    patch({ muted: cur.muted });
  }, []);
  const minimize = useCallback(() => {
    cancelPendingCamera();
    patch({ minimized: true });
  }, [cancelPendingCamera]);
  const expand = useCallback(() => patch({ minimized: false }), []);
  const toggleCaptions = useCallback(() => patch((p) => ({ ...p, captionsEnabled: !p.captionsEnabled })), []);
  useEffect(() => {
    meta.current.mounted = true;
    return () => {
      meta.current.mounted = false;
      meta.current.op++;
      release();
    };
  }, [release]);
  return { call, active: Boolean(call && call.state !== "ended"), canStartVideo, start, retry, hangup, toggleMute, toggleVideo, toggleCaptions, minimize, expand };
}
