import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { kuloRest } from "../../kulo-api";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { isMicrophonePermissionFailure, microphonePermissionFailureMessage } from "../system-permissions/permission-recovery";
import { noteMicrophoneAccess } from "../system-permissions/system-permissions";
import { voiceApi } from "../voice/voice-api";
import { pauseOtherMedia } from "./media-message";

export const MicrophoneGlyph = () => <KuloIcon name="microphone" size={20} />;
export const RecordingStopGlyph = () => <KuloIcon name="stop" size={20} />;
export const RecordingWaveform = ({ levels }: { levels: readonly number[] }) => (
  <svg className="kulo-composer-waveform" viewBox="0 0 480 32" preserveAspectRatio="none" aria-hidden="true">
    {Array.from({ length: 80 }, (_, i) => {
      const h = 2 + (levels[i - (80 - levels.length)] ?? 0) * 26;
      return <line key={i} x1={i * 6 + 3} x2={i * 6 + 3} y1={16 - h / 2} y2={16 + h / 2} />;
    })}
  </svg>
);

export interface VoiceRecording { id: string; file: File; duration: number }
export type TranscribeVoice = (recording: VoiceRecording, options: { signal: AbortSignal; onProgress: (loaded: number, total: number) => void }) => Promise<string>;
type Phase = "idle" | "requesting" | "recording" | "transcribing" | "error";
interface RecorderState { phase: Phase; error?: string; duration: number; progress?: number; levels: number[]; canRetry: boolean; permissionRequired: boolean }

const IDLE: RecorderState = { phase: "idle", duration: 0, levels: [], canRetry: false, permissionRequired: false };
const MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"];
const stopTracks = (s?: MediaStream) => s?.getTracks().forEach((t) => t.stop());
const rerecord = (zh: string, en: string) => tr(`${zh}，请重新录制`, `${en}. Please record again.`);

export async function transcribeVoiceRecording(
  recording: VoiceRecording, target: { topicId?: string; projectId?: string; clientId: string }, options: Parameters<TranscribeVoice>[1],
  checkTarget?: () => void,
): Promise<string> {
  options.signal.throwIfAborted();
  checkTarget?.();
  const checkUpload = target.projectId ? () => {
    checkTarget?.();
    return { projectId: target.projectId!, topicId: target.topicId };
  } : checkTarget;
  const asset = await kuloRest.uploadFile(recording.file, recording.file.name, {
    ...options, idempotencyKey: recording.id, ...(checkUpload ? { checkTarget: checkUpload } : {}),
  });
  options.signal.throwIfAborted();
  checkTarget?.();
  const { transcript } = await voiceApi.transcribe({ assetId: asset.id, ...target }, options.signal);
  options.signal.throwIfAborted();
  checkTarget?.();
  if (transcript?.status === "failed") throw new Error(transcript.error || tr("语音转写失败，请重试", "Voice transcription failed. Try again"));
  const text = transcript?.text.trim();
  if (!text || transcript.status === "processing") throw new Error(tr("没有识别到文字，请重新录制", "No speech was recognized. Record again"));
  return text;
}

export function useVoiceRecorder(conversationKey: string | undefined, onTranscribe?: TranscribeVoice, onTranscript?: (text: string) => void) {
  useI18n();
  const [st, setSt] = useState(IDLE);
  const rt = useRef<{
    phase: Phase; rec?: MediaRecorder; stream?: MediaStream; meter?: { ctx: AudioContext; timer?: ReturnType<typeof setInterval> };
    pending?: VoiceRecording; ctrl?: AbortController; op: number; startedAt: number; stopAt?: number;
    onTranscribe?: TranscribeVoice; onTranscript?: (text: string) => void;
  }>({ phase: "idle", op: 0, startedAt: 0 });
  Object.assign(rt.current, { onTranscribe, onTranscript });

  const ctrl = useMemo(() => {
    const r = rt.current;
    const set = (next: Partial<RecorderState>) => {
      if (next.phase) r.phase = next.phase;
      setSt((c) => ({ ...c, ...next }));
    };
    const setErr = (error: string, extra?: Partial<RecorderState>) => set({ phase: "error", error, ...extra });
    const closeMeter = () => {
      const m = r.meter;
      r.meter = undefined;
      if (!m) return;
      clearInterval(m.timer);
      if (m.ctx.state !== "closed") void m.ctx.close().catch((c: unknown) => console.warn(tr("无法关闭录音音量检测", "Unable to close recording level meter"), c));
    };
    const release = () => {
      const { rec, stream } = r;
      r.rec = r.stream = undefined;
      if (rec) {
        rec.ondataavailable = rec.onstop = rec.onerror = null;
        if (rec.state !== "inactive") rec.stop();
      }
      stopTracks(stream);
      closeMeter();
    };
    const cleanup = () => {
      r.op++;
      release();
      r.ctrl?.abort();
      r.ctrl = r.pending = undefined;
    };
    const transcribe = async (rec: VoiceRecording, op: number, send = r.onTranscribe) => {
      if (op !== r.op) return;
      const ac = (r.ctrl = new AbortController());
      set({ phase: "transcribing", error: undefined, progress: 0, canRetry: false });
      try {
        if (!send) throw new Error(tr("语音转写尚未就绪", "Voice transcription is not ready"));
        const text = (await send(rec, {
          signal: ac.signal,
          onProgress: (loaded, total) => void (op === r.op && total > 0 && set({ progress: Math.min(100, Math.round((loaded / total) * 100)) })),
        })).trim();
        if (op !== r.op || ac.signal.aborted) return;
        if (!text) throw new Error(rerecord("没有识别到文字", "No speech recognized"));
        r.pending = r.ctrl = undefined;
        set(IDLE);
        r.onTranscript?.(text);
      } catch (e) {
        if (op !== r.op || ac.signal.aborted) return;
        r.ctrl = undefined;
        setErr(e instanceof Error ? e.message : tr("语音转写失败，请重试", "Voice transcription failed. Please retry."), { canRetry: true });
      }
    };
    const start = async () => {
      if (!r.onTranscribe || r.pending || (r.phase !== "idle" && r.phase !== "error")) return;
      const send = r.onTranscribe;
      cleanup();
      const op = r.op;
      r.stopAt = undefined;
      set({ ...IDLE, phase: "requesting" });
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined" || typeof AudioContext === "undefined") {
        return setErr(window.isSecureContext
          ? tr("当前浏览器不支持录音，请上传音频文件", "Recording is unavailable in this browser. Upload an audio file instead.")
          : tr("录音需要 HTTPS 或本机地址，也可上传音频文件", "Recording requires HTTPS or a local address. You can also upload an audio file."));
      }
      let stream: MediaStream | undefined;
      try {
        pauseOtherMedia();
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        noteMicrophoneAccess(true);
        if (op !== r.op) return stopTracks(stream);
        r.stream = stream;
        const ctx = new AudioContext();
        const an = ctx.createAnalyser();
        an.fftSize = 256;
        ctx.createMediaStreamSource(stream).connect(an);
        r.meter = { ctx };
        await ctx.resume();
        if (op !== r.op) return;
        const buf = new Float32Array(an.fftSize);
        r.meter.timer = setInterval(() => {
          an.getFloatTimeDomainData(buf);
          setSt((c) => ({ ...c, levels: [...c.levels.slice(-79), Math.min(1, Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length) * 5)] }));
        }, 70);
        const mimeType = MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
        const rec = (r.rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream));
        const chunks: Blob[] = [];
        let size = 0;
        let failed = false;
        const fail = (error: string) => {
          if (op !== r.op) return;
          failed = true;
          release();
          setErr(error);
        };
        rec.ondataavailable = (e) => {
          if (!e.data.size || failed || op !== r.op) return;
          if ((size += e.data.size) > 50 * 1024 * 1024) fail(rerecord("录音超过 50 MB", "Recording exceeds 50 MB"));
          else chunks.push(e.data);
        };
        rec.onerror = () => fail(rerecord("录音中断", "Recording interrupted"));
        rec.onstop = () => {
          stopTracks(stream);
          if (op !== r.op || failed) return;
          release();
          if (r.stopAt === undefined) return setErr(rerecord("录音已中断", "Recording interrupted"));
          if (!chunks.length) return setErr(rerecord("没有录到声音", "No audio recorded"));
          const mime = rec.mimeType || chunks[0]!.type || "audio/webm";
          const ext = mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
          const duration = Math.max(0, (r.stopAt - r.startedAt) / 1000);
          r.pending = { id: `recording-${crypto.randomUUID()}`, file: new File(chunks, tr(`语音输入.${ext}`, `Voice input.${ext}`), { type: mime }), duration };
          set({ duration });
          void transcribe(r.pending, op, send);
        };
        rec.start(1000);
        r.startedAt = performance.now();
        set({ phase: "recording" });
      } catch (e) {
        stopTracks(stream);
        if (op !== r.op) return;
        release();
        const permissionRequired = isMicrophonePermissionFailure(e);
        if (permissionRequired) noteMicrophoneAccess(false);
        setErr(permissionRequired ? microphonePermissionFailureMessage()
          : e instanceof DOMException && e.name === "NotFoundError"
            ? tr("未找到麦克风，可上传音频文件", "No microphone found. You can upload an audio file.")
            : tr("无法开始录音，请重试", "Unable to start recording. Please retry."), { permissionRequired });
      }
    };
    const api = {
      start,
      stop: () => {
        if (r.phase !== "recording" || r.rec?.state !== "recording") return;
        r.stopAt = performance.now();
        set({ phase: "transcribing" });
        closeMeter();
        r.rec.stop();
      },
      discard: () => {
        cleanup();
        set(IDLE);
      },
      retry: () => {
        if (r.pending && r.phase === "error") void transcribe(r.pending, r.op);
        else if (!r.pending) void start();
      },
    };
    return { cleanup, set, api };
  }, []);

  useLayoutEffect(() => {
    ctrl.api.discard();
    return ctrl.cleanup;
  }, [conversationKey, ctrl]);
  useEffect(() => {
    if (st.phase !== "recording") return;
    const t = setInterval(() => ctrl.set({ duration: (performance.now() - rt.current.startedAt) / 1000 }), 250);
    return () => clearInterval(t);
  }, [st.phase, ctrl]);
  return { ...st, ...ctrl.api };
}
