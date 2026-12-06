/// <reference types="vite/client" />
import { useCallback, useEffect, useRef, useState } from "react";
import { redactSecrets, type VoiceCallEvent, type VoiceCallSession, type VoiceCallState } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import { pauseOtherMedia } from "../chat/media-message";
import { isMicrophonePermissionFailure, microphonePermissionFailureMessage } from "../system-permissions/permission-recovery";
import { noteMicrophoneAccess } from "../system-permissions/system-permissions";
import { voiceApi, voiceSocketUrl } from "./voice-api";
import voiceCaptureWorkletUrl from "./voice-capture.worklet.js?url&no-inline";

export type VoiceCallTarget = { topicId: string; title: string; projectId?: string };
export type VoiceCaption = { id: string; role: "user" | "assistant"; text: string; final: boolean };
export interface ActiveVoiceCall {
  target: VoiceCallTarget; state: VoiceCallState; startedAt?: number; muted: boolean;
  captionsEnabled: boolean; captions: VoiceCaption[]; minimized: boolean; error?: string; permissionRequired?: "microphone";
}
export const VOICE_CAPTURE_WORKLET_URL = voiceCaptureWorkletUrl;

export class Pcm16Resampler {
  private pending = new Float32Array(0);
  private position = 0;
  private readonly ratio: number;
  constructor(inputRate: number, outputRate: number) {
    if (!Number.isFinite(inputRate) || !Number.isFinite(outputRate) || inputRate <= 0 || outputRate <= 0) throw new Error(t("音频采样率无效", "Invalid audio sample rate"));
    this.ratio = inputRate / outputRate;
  }
  push(input: Float32Array): Int16Array {
    const src = new Float32Array(this.pending.length + input.length);
    src.set(this.pending);
    src.set(input, this.pending.length);
    const out: number[] = [];
    while (this.position + 1 < src.length) {
      const i = Math.floor(this.position);
      const frac = this.position - i;
      const v = Math.max(-1, Math.min(1, src[i]! * (1 - frac) + src[i + 1]! * frac));
      out.push(Math.round(v * (v < 0 ? 32768 : 32767)));
      this.position += this.ratio;
    }
    const consumed = Math.min(src.length, Math.floor(this.position));
    this.pending = src.slice(consumed);
    this.position -= consumed;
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
  const binary = atob(data);
  if (!binary.length || binary.length % 2) throw new Error(t("通话音频格式无效", "Invalid call audio format"));
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  return Float32Array.from({ length: bytes.length / 2 }, (_, i) => view.getInt16(i * 2, true) / 32768);
}

export const rootMeanSquare = (samples: Float32Array) =>
  samples.length ? Math.sqrt(samples.reduce((acc, s) => acc + s * s, 0) / samples.length) : 0;

export class MicrophoneActivity {
  private speechMs = 0;
  private suppressUntil = 0;
  observe(samples: Float32Array, sampleRate: number, now: number): boolean {
    this.speechMs = rootMeanSquare(samples) > 0.035 ? this.speechMs + (samples.length / sampleRate) * 1000 : 0;
    if (this.speechMs >= 100) this.suppressUntil = now + 250;
    return now < this.suppressUntil;
  }
  isSpeaking = (now: number) => now < this.suppressUntil;
  reset() {
    this.speechMs = 0;
    this.suppressUntil = 0;
  }
}

export class VoicePlayback {
  private nextTime = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();
  constructor(readonly context: AudioContext, readonly onActive: (active: boolean) => void) {}
  enqueue(data: string, sampleRate: number) {
    if (!Number.isSafeInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) throw new Error(t("通话音频采样率无效", "Invalid call audio sample rate"));
    const samples = decodePcm16(data);
    if (this.nextTime - this.context.currentTime > 15) throw new Error(t("语音播放积压，请重新连接", "Audio playback is backed up. Reconnect to continue"));
    const buffer = this.context.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    const wasSilent = this.sources.size === 0;
    this.sources.add(source);
    source.onended = () => {
      source.disconnect();
      this.sources.delete(source);
      if (!this.sources.size) this.onActive(false);
    };
    const start = Math.max(this.context.currentTime + 0.015, this.nextTime);
    this.nextTime = start + buffer.duration;
    source.start(start);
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

export function mergeVoiceCaption(prev: VoiceCaption[], event: Extract<VoiceCallEvent, { type: "transcript" }>): VoiceCaption[] {
  const last = prev.at(-1);
  const id = event.id ?? (last?.role === event.role && !last.final ? last.id : `${event.role}-${prev.length}`);
  const idx = prev.findIndex((item) => item.id === id && item.role === event.role);
  return idx < 0
    ? [...prev.slice(-79), { id, role: event.role, text: event.text, final: event.final }]
    : prev.map((item, i) => (i === idx ? { ...item, text: event.text, final: event.final } : item));
}

export function formatVoiceCallError(error: unknown): string {
  if (isMicrophonePermissionFailure(error)) return microphonePermissionFailureMessage();
  if (error instanceof DOMException && error.name === "NotFoundError") return t("未找到麦克风", "No microphone found");
  const raw = error instanceof Error ? error.message : "";
  if (/worklet module/i.test(raw)) return t("无法初始化语音采集模块，请刷新页面后重试", "Unable to initialize voice capture. Refresh and try again");
  return redactSecrets(raw.replace(/\bdata:[a-z0-9.+/-]+(?:;[^,\s)]+)*,[^\s)]+/gi, "[data-url]")).replace(/\s+/g, " ").trim() || t("通话连接失败，请重试", "Call connection failed. Try again");
}

interface CallResources {
  operation: number; controller: AbortController; context: AudioContext; session?: VoiceCallSession;
  stream?: MediaStream; source?: MediaStreamAudioSourceNode; capture?: AudioWorkletNode; socket?: WebSocket;
  playback: VoicePlayback; timer?: ReturnType<typeof setTimeout>; ready: boolean; muted: boolean; playing: boolean; activity: MicrophoneActivity;
}

export function useVoiceCall(clientId: string, beforeStart: () => void) {
  const [call, setCall] = useState<ActiveVoiceCall | null>(null);
  const resources = useRef<CallResources | undefined>(undefined);
  const meta = useRef({ op: 0, mounted: true });
  const patchCall = (patch: Partial<ActiveVoiceCall> | ((prev: ActiveVoiceCall) => ActiveVoiceCall)) =>
    setCall((prev) => (!prev ? prev : typeof patch === "function" ? patch(prev) : { ...prev, ...patch }));

  const release = useCallback((remote = true) => {
    const cur = resources.current;
    resources.current = undefined;
    if (!cur) return;
    clearTimeout(cur.timer);
    cur.controller.abort();
    cur.ready = false;
    if (cur.capture) {
      cur.capture.port.onmessage = null;
      cur.capture.port.close();
      cur.capture.disconnect();
    }
    cur.source?.disconnect();
    cur.stream?.getTracks().forEach((tr) => tr.stop());
    cur.playback.interrupt();
    if (cur.socket) {
      cur.socket.onopen = cur.socket.onmessage = cur.socket.onerror = cur.socket.onclose = null;
      if (cur.socket.readyState === WebSocket.OPEN) cur.socket.send(JSON.stringify({ type: "close" }));
      cur.socket.close();
    }
    const reportErr = (err: unknown) => {
      if (meta.current.mounted && meta.current.op === cur.operation) patchCall({ error: formatVoiceCallError(err) });
    };
    if (cur.context.state !== "closed") void cur.context.close().catch(reportErr);
    if (remote && cur.session) void voiceApi.closeCall(cur.session.id, clientId).catch(reportErr);
  }, [clientId]);

  const hangup = useCallback(() => {
    meta.current.op++;
    release();
    setCall(null);
  }, [release]);

  const fail = useCallback((message: string, permissionRequired?: "microphone") => {
    meta.current.op++;
    release();
    if (meta.current.mounted) patchCall({ state: "ended", minimized: false, error: message, permissionRequired });
  }, [release]);

  const start = useCallback(async (target: VoiceCallTarget) => {
    if (resources.current) return patchCall({ minimized: false });
    beforeStart();
    pauseOtherMedia();
    const op = ++meta.current.op;
    setCall({ target, state: "connecting", muted: false, captionsEnabled: false, captions: [], minimized: false });
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error(t("通话需要 HTTPS 或本机地址，并允许麦克风访问", "Calls require HTTPS or localhost and microphone access"));
      if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") throw new Error(t("当前浏览器不支持实时语音", "This browser does not support real-time voice"));
      const context = new AudioContext({ latencyHint: "interactive" });
      const playback = new VoicePlayback(context, (playing) => {
        const live = resources.current;
        if (!live || live.operation !== op) return;
        live.playing = playing;
        if (meta.current.mounted) patchCall((prev) => (prev.state === "ended" ? prev : { ...prev, state: playing ? "speaking" : prev.state === "speaking" ? "listening" : prev.state }));
      });
      const cur: CallResources = { operation: op, controller: new AbortController(), context, playback, ready: false, muted: false, playing: false, activity: new MicrophoneActivity() };
      resources.current = cur;
      await context.resume();
      if (op !== meta.current.op) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      noteMicrophoneAccess(true);
      if (op !== meta.current.op) return stream.getTracks().forEach((tr) => tr.stop());
      cur.stream = stream;
      stream.getAudioTracks().forEach((tr) => { tr.enabled = !cur.muted; });
      try {
        const workletUrl = new URL(voiceCaptureWorkletUrl, window.location.href);
        if (workletUrl.origin !== window.location.origin) throw new Error("Cross-origin voice capture worklet");
        await context.audioWorklet.addModule(workletUrl.href);
      } catch (workletErr) {
        console.warn("Voice capture worklet failed to load", formatVoiceCallError(workletErr));
        throw new Error(t("无法初始化语音采集模块，请刷新页面后重试", "Unable to initialize voice capture. Refresh and try again"));
      }
      if (op !== meta.current.op) return;
      const session = await voiceApi.createCall({ topicId: target.topicId, ...(target.projectId ? { projectId: target.projectId } : {}), clientId, commandId: `voice-${crypto.randomUUID()}` }, cur.controller.signal);
      cur.session = session;
      if (op !== meta.current.op) return void voiceApi.closeCall(session.id, clientId).catch((err: unknown) => console.warn("Voice session cleanup failed", formatVoiceCallError(err)));
      const socket = new WebSocket(voiceSocketUrl(session.wsPath, clientId));
      const capture = new AudioWorkletNode(context, "kulo-voice-capture", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const source = context.createMediaStreamSource(stream);
      Object.assign(cur, { socket, capture, source });
      const resampler = new Pcm16Resampler(context.sampleRate, session.inputSampleRate);
      capture.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (resources.current !== cur || !cur.ready || cur.muted || socket.readyState !== WebSocket.OPEN || !(event.data instanceof Float32Array)) return;
        if (cur.activity.observe(event.data, context.sampleRate, performance.now()) && cur.playing) playback.interrupt();
        const pcm = resampler.push(event.data);
        if (!pcm.length) return;
        if (socket.bufferedAmount > 512 * 1024) return fail(t("通话网络拥堵，请重新连接", "The call network is congested. Reconnect to continue"));
        socket.send(JSON.stringify({ type: "audio", data: pcm16Base64(pcm) }));
      };
      source.connect(capture);
      capture.connect(context.destination);
      cur.timer = setTimeout(() => { if (!cur.ready && resources.current === cur) fail(t("通话连接超时，请重试", "The call connection timed out. Try again")); }, 30_000);
      socket.onmessage = (event) => {
        if (resources.current !== cur) return;
        try {
          const msg = JSON.parse(String(event.data)) as VoiceCallEvent;
          if (msg.type === "state") {
            if (msg.state === "ended") {
              release(false);
              return patchCall({ state: "ended" });
            }
            if (msg.state !== "connecting" && msg.state !== "reconnecting") {
              if (!cur.ready) socket.send(JSON.stringify({ type: "mute", muted: cur.muted }));
              cur.ready = true;
              clearTimeout(cur.timer);
            }
            patchCall((prev) => ({ ...prev, state: cur.playing ? "speaking" : msg.state, startedAt: prev.startedAt ?? (cur.ready ? Date.now() : undefined) }));
          } else if (msg.type === "audio") {
            if (!cur.activity.isSpeaking(performance.now())) playback.enqueue(msg.data, msg.sampleRate);
          } else if (msg.type === "interrupted") playback.interrupt();
          else if (msg.type === "transcript") patchCall((prev) => ({ ...prev, captions: mergeVoiceCaption(prev.captions, msg) }));
          else if (msg.type === "error") fail(formatVoiceCallError(new Error(msg.message)));
        } catch (err) {
          fail(formatVoiceCallError(err));
        }
      };
      socket.onerror = () => fail(t("通话连接中断，请重试", "The call connection was interrupted. Try again"));
      socket.onclose = () => { if (resources.current === cur) fail(t("通话连接已断开", "The call connection was closed")); };
    } catch (err) {
      if (op !== meta.current.op) return;
      const needsPerm = isMicrophonePermissionFailure(err);
      if (needsPerm) noteMicrophoneAccess(false);
      fail(formatVoiceCallError(err), needsPerm ? "microphone" : undefined);
    }
  }, [clientId, beforeStart, fail, release]);

  const toggleMute = useCallback(() => {
    const cur = resources.current;
    if (!cur) return;
    cur.muted = !cur.muted;
    cur.activity.reset();
    cur.stream?.getAudioTracks().forEach((tr) => { tr.enabled = !cur.muted; });
    if (cur.ready && cur.socket?.readyState === WebSocket.OPEN) cur.socket.send(JSON.stringify({ type: "mute", muted: cur.muted }));
    patchCall({ muted: cur.muted });
  }, []);

  const minimize = useCallback(() => patchCall({ minimized: true }), []);
  const expand = useCallback(() => patchCall({ minimized: false }), []);
  const toggleCaptions = useCallback(() => patchCall((p) => ({ ...p, captionsEnabled: !p.captionsEnabled })), []);

  useEffect(() => {
    meta.current.mounted = true;
    return () => {
      meta.current.mounted = false;
      meta.current.op++;
      release();
    };
  }, [release]);

  return { call, active: Boolean(call && call.state !== "ended"), start, hangup, toggleMute, toggleCaptions, minimize, expand };
}
