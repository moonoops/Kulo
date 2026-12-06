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
  enqueue(data: string, rate: number) {
    if (!Number.isSafeInteger(rate) || rate < 8000 || rate > 96000) throw new Error(t("通话音频采样率无效", "Invalid call audio sample rate"));
    const samples = decodePcm16(data);
    if (this.nextTime - this.context.currentTime > 15) throw new Error(t("语音播放积压，请重新连接", "Audio playback is backed up. Reconnect to continue"));
    const buffer = this.context.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
    const src = Object.assign(this.context.createBufferSource(), { buffer });
    src.connect(this.context.destination);
    const wasSilent = !this.sources.size;
    this.sources.add(src);
    src.onended = () => {
      src.disconnect();
      this.sources.delete(src);
      if (!this.sources.size) this.onActive(false);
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
  const last = prev.at(-1);
  const id = ev.id ?? (last?.role === ev.role && !last.final ? last.id : `${ev.role}-${prev.length}`);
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
  op: number; ctrl: AbortController; ctx: AudioContext; session?: VoiceCallSession;
  stream?: MediaStream; src?: MediaStreamAudioSourceNode; cap?: AudioWorkletNode; ws?: WebSocket;
  pb: VoicePlayback; timer?: ReturnType<typeof setTimeout>; ready: boolean; muted: boolean; playing: boolean; act: MicrophoneActivity;
}

const sendWs = (ws: WebSocket | undefined, msg: Record<string, unknown>) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); };
const setTrackMute = (stream: MediaStream | undefined, muted: boolean) => stream?.getAudioTracks().forEach((tr) => { tr.enabled = !muted; });

export function useVoiceCall(clientId: string, beforeStart: () => void) {
  const [call, setCall] = useState<ActiveVoiceCall | null>(null);
  const resRef = useRef<CallRes | undefined>(undefined);
  const meta = useRef({ op: 0, mounted: true });
  const patch = (p: Partial<ActiveVoiceCall> | ((prev: ActiveVoiceCall) => ActiveVoiceCall)) =>
    setCall((prev) => (!prev ? prev : typeof p === "function" ? p(prev) : { ...prev, ...p }));

  const release = useCallback((remote = true) => {
    const cur = resRef.current;
    resRef.current = undefined;
    if (!cur) return;
    clearTimeout(cur.timer);
    cur.ctrl.abort();
    cur.ready = false;
    if (cur.cap) {
      cur.cap.port.onmessage = null;
      cur.cap.port.close();
      cur.cap.disconnect();
    }
    cur.src?.disconnect();
    cur.stream?.getTracks().forEach((tr) => tr.stop());
    cur.pb.interrupt();
    if (cur.ws) {
      cur.ws.onopen = cur.ws.onmessage = cur.ws.onerror = cur.ws.onclose = null;
      sendWs(cur.ws, { type: "close" });
      cur.ws.close();
    }
    const onErr = (err: unknown) => { if (meta.current.mounted && meta.current.op === cur.op) patch({ error: formatVoiceCallError(err) }); };
    if (cur.ctx.state !== "closed") void cur.ctx.close().catch(onErr);
    if (remote && cur.session) void voiceApi.closeCall(cur.session.id, clientId).catch(onErr);
  }, [clientId]);

  const stopCall = useCallback((failed?: { error: string; permissionRequired?: "microphone" }) => {
    meta.current.op++;
    release();
    if (!failed) setCall(null);
    else if (meta.current.mounted) patch({ state: "ended", minimized: false, ...failed });
  }, [release]);
  const hangup = useCallback(() => stopCall(), [stopCall]);
  const fail = useCallback((error: string, permissionRequired?: "microphone") => stopCall({ error, permissionRequired }), [stopCall]);
  const start = useCallback(async (target: VoiceCallTarget) => {
    if (resRef.current) return patch({ minimized: false });
    beforeStart();
    pauseOtherMedia();
    const op = ++meta.current.op;
    setCall({ target, state: "connecting", muted: false, captionsEnabled: false, captions: [], minimized: false });
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error(t("通话需要 HTTPS 或本机地址，并允许麦克风访问", "Calls require HTTPS or localhost and microphone access"));
      if (typeof AudioContext === "undefined" || typeof AudioWorkletNode === "undefined") throw new Error(t("当前浏览器不支持实时语音", "This browser does not support real-time voice"));
      const ctx = new AudioContext({ latencyHint: "interactive" });
      const pb = new VoicePlayback(ctx, (playing) => {
        const live = resRef.current;
        if (!live || live.op !== op) return;
        live.playing = playing;
        if (meta.current.mounted) patch((p) => (p.state === "ended" ? p : { ...p, state: playing ? "speaking" : p.state === "speaking" ? "listening" : p.state }));
      });
      const cur: CallRes = { op, ctrl: new AbortController(), ctx, pb, ready: false, muted: false, playing: false, act: new MicrophoneActivity() };
      resRef.current = cur;
      await ctx.resume();
      if (op !== meta.current.op) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      noteMicrophoneAccess(true);
      if (op !== meta.current.op) return stream.getTracks().forEach((tr) => tr.stop());
      cur.stream = stream;
      setTrackMute(stream, cur.muted);
      try {
        const url = new URL(voiceCaptureWorkletUrl, window.location.href);
        if (url.origin !== window.location.origin) throw new Error("Cross-origin voice capture worklet");
        await ctx.audioWorklet.addModule(url.href);
      } catch (wErr) {
        console.warn("Voice capture worklet failed to load", formatVoiceCallError(wErr));
        throw new Error(t("无法初始化语音采集模块，请刷新页面后重试", "Unable to initialize voice capture. Refresh and try again"));
      }
      if (op !== meta.current.op) return;
      const session = await voiceApi.createCall({ topicId: target.topicId, ...(target.projectId ? { projectId: target.projectId } : {}), clientId, commandId: `voice-${crypto.randomUUID()}` }, cur.ctrl.signal);
      cur.session = session;
      if (op !== meta.current.op) return void voiceApi.closeCall(session.id, clientId).catch((e: unknown) => console.warn("Voice session cleanup failed", formatVoiceCallError(e)));
      const ws = new WebSocket(voiceSocketUrl(session.wsPath, clientId));
      const cap = new AudioWorkletNode(ctx, "kulo-voice-capture", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const src = ctx.createMediaStreamSource(stream);
      Object.assign(cur, { ws, cap, src });
      const resampler = new Pcm16Resampler(ctx.sampleRate, session.inputSampleRate);
      cap.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (resRef.current !== cur || !cur.ready || cur.muted || ws.readyState !== WebSocket.OPEN || !(ev.data instanceof Float32Array)) return;
        if (cur.act.observe(ev.data, ctx.sampleRate, performance.now()) && cur.playing) pb.interrupt();
        const pcm = resampler.push(ev.data);
        if (!pcm.length) return;
        if (ws.bufferedAmount > 512 * 1024) return fail(t("通话网络拥堵，请重新连接", "The call network is congested. Reconnect to continue"));
        sendWs(ws, { type: "audio", data: pcm16Base64(pcm) });
      };
      src.connect(cap).connect(ctx.destination);
      cur.timer = setTimeout(() => { if (!cur.ready && resRef.current === cur) fail(t("通话连接超时，请重试", "The call connection timed out. Try again")); }, 30_000);
      ws.onmessage = (ev) => {
        if (resRef.current !== cur) return;
        try {
          const msg = JSON.parse(String(ev.data)) as VoiceCallEvent;
          if (msg.type === "state") {
            if (msg.state === "ended") {
              release(false);
              return patch({ state: "ended" });
            }
            if (msg.state !== "connecting" && msg.state !== "reconnecting") {
              if (!cur.ready) sendWs(ws, { type: "mute", muted: cur.muted });
              cur.ready = true;
              clearTimeout(cur.timer);
            }
            patch((p) => ({ ...p, state: cur.playing ? "speaking" : msg.state, startedAt: p.startedAt ?? (cur.ready ? Date.now() : undefined) }));
          } else if (msg.type === "audio") { if (!cur.act.isSpeaking(performance.now())) pb.enqueue(msg.data, msg.sampleRate); }
          else if (msg.type === "interrupted") pb.interrupt();
          else if (msg.type === "transcript") patch((p) => ({ ...p, captions: mergeVoiceCaption(p.captions, msg) }));
          else if (msg.type === "error") fail(formatVoiceCallError(new Error(msg.message)));
        } catch (err) { fail(formatVoiceCallError(err)); }
      };
      ws.onerror = () => fail(t("通话连接中断，请重试", "The call connection was interrupted. Try again"));
      ws.onclose = () => { if (resRef.current === cur) fail(t("通话连接已断开", "The call connection was closed")); };
    } catch (err) {
      if (op !== meta.current.op) return;
      const needsPerm = isMicrophonePermissionFailure(err);
      if (needsPerm) noteMicrophoneAccess(false);
      fail(formatVoiceCallError(err), needsPerm ? "microphone" : undefined);
    }
  }, [clientId, beforeStart, fail, release]);

  const toggleMute = useCallback(() => {
    const cur = resRef.current;
    if (!cur) return;
    cur.muted = !cur.muted;
    cur.act.reset();
    setTrackMute(cur.stream, cur.muted);
    if (cur.ready) sendWs(cur.ws, { type: "mute", muted: cur.muted });
    patch({ muted: cur.muted });
  }, []);
  const minimize = useCallback(() => patch({ minimized: true }), []);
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
  return { call, active: Boolean(call && call.state !== "ended"), start, hangup, toggleMute, toggleCaptions, minimize, expand };
}
