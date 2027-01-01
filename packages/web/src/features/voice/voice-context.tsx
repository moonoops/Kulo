import { callTitle } from "./voice-call-target";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { redactSecrets, supportsWebRtcLiveVideo, supportsWsLiveVideo, type VoiceSettingsInput, type VoiceSnapshot } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { useAbortableResource, usePolling } from "../../lib/async-hooks";
import { pauseOtherMedia } from "../chat/media-message";
import { useVoiceCall } from "./use-voice-call";
import { voiceApi } from "./voice-api";
import { LiveFrameDialog } from "./live-controls";
import type { CallUiSelection } from "./live-tools";

export type VoiceSpeechState = { key: string; phase: "loading" | "playing" | "error"; error?: string };
export const voiceTtsFingerprint = (s: VoiceSnapshot) => JSON.stringify([s.revision, s.tts.providerId ?? "", s.tts.provider ?? "", s.tts.modelId, s.tts.voice, s.tts.speed]);

export interface VoiceWorkspace {
  clientId: string; connected: boolean; snapshot: VoiceSnapshot | null; loading: boolean; error: string | null;
  refresh: () => Promise<void>; save: (input: VoiceSettingsInput) => Promise<VoiceSnapshot>;
  prepare: () => Promise<VoiceSnapshot>; probe: () => Promise<VoiceSnapshot>;
  call: ReturnType<typeof useVoiceCall>; recordingActive: boolean; setRecordingActive: (active: boolean) => void;
  speech: VoiceSpeechState | null; speak: (text: string, key: string) => Promise<void>; stopSpeech: () => void;
}

const VoiceContext = createContext<VoiceWorkspace | null>(null);
const errText = (err: unknown, fallback: string) => redactSecrets(err instanceof Error ? err.message : fallback);
export function useVoiceWorkspace(): VoiceWorkspace | null {
  useI18n();
  return useContext(VoiceContext);
}

export function VoiceProvider({ children, connected, clientId, updateVersion = 0, incoming, ui }: {
  children: ReactNode; connected: boolean; clientId: string; updateVersion?: number; incoming?: VoiceSnapshot; agentName?: string;
  ui?: CallUiSelection;
}) {
  useI18n();
  const [snapshot, setSnapshot] = useState<VoiceSnapshot | null>(null);
  const [speech, setSpeech] = useState<VoiceSpeechState | null>(null);
  const [recordingActive, setRecordingActive] = useState(false);
  const ref = useRef({
    mounted: true,
    speaking: null as { key: string; config: string; ctrl: AbortController; audio?: HTMLAudioElement } | null,
    cache: new Map<string, { text: string; url: string }>(),
  });

  const clearCache = () => {
    for (const c of ref.current.cache.values()) URL.revokeObjectURL(c.url);
    ref.current.cache.clear();
  };
  const accept = useCallback((next: VoiceSnapshot) => {
    if (ref.current.mounted) setSnapshot((prev) => (prev && prev.revision > next.revision ? prev : next));
    return next;
  }, []);
  const stopSpeech = useCallback(() => {
    const cur = ref.current.speaking;
    ref.current.speaking = null;
    cur?.ctrl.abort();
    if (cur?.audio) {
      cur.audio.pause();
      cur.audio.onended = cur.audio.onerror = null;
      cur.audio.removeAttribute("src");
      cur.audio.load();
    }
    if (ref.current.mounted) setSpeech(null);
  }, []);

  const videoTransport = snapshot?.call.webrtc === true && supportsWebRtcLiveVideo(snapshot.call)
    ? "webrtc"
    : snapshot?.call.video === true && supportsWsLiveVideo(snapshot.call)
      ? "frames"
      : undefined;
  const rawCall = useVoiceCall(clientId, stopSpeech, videoTransport, ui);
  const call = useMemo(() => ({ ...rawCall }), [rawCall.call, rawCall.active, rawCall.canStartVideo, rawCall.start, rawCall.retry, rawCall.hangup, rawCall.toggleMute, rawCall.toggleVideo, rawCall.toggleCaptions, rawCall.minimize, rawCall.expand]);
  const fp = snapshot ? voiceTtsFingerprint(snapshot) : "";
  const res = useAbortableResource(voiceApi.get, [updateVersion], {
    enabled: connected, keepPreviousOnReload: true, fallbackError: tr("语音配置加载失败", "Unable to load voice settings"), onSuccess: accept,
  });
  const refresh = useCallback(async () => { await res.reload(); }, [res.reload]);
  useEffect(() => {
    stopSpeech();
    clearCache();
  }, [fp, stopSpeech]);
  useEffect(() => { if (incoming) accept(incoming); }, [incoming, accept]);
  useEffect(() => {
    if (!connected) return;
    const onVis = () => { if (document.visibilityState === "visible") void res.reload(); };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [connected, res.reload]);
  usePolling(res.reload, 2000, { enabled: connected && snapshot?.asr.status === "preparing", pauseWhenHidden: false });
  useEffect(() => {
    ref.current.mounted = true;
    return () => {
      ref.current.mounted = false;
      stopSpeech();
      clearCache();
    };
  }, [stopSpeech]);
  const save = useCallback(async (input: VoiceSettingsInput) => {
    const next = accept(await voiceApi.save(input));
    res.setError(null);
    return next;
  }, [accept, res.setError]);
  const prepare = useCallback(async () => accept(await voiceApi.prepare()), [accept]);
  const probe = useCallback(async () => accept(await voiceApi.probe()), [accept]);

  const speak = useCallback(async (text: string, key: string) => {
    const playFail = tr("语音无法播放，请重试", "Unable to play audio. Please retry.");
    const synthFail = tr("语音合成失败，请重试", "Speech synthesis failed. Please retry.");
    const playElem = async (entry: NonNullable<typeof ref.current.speaking>, audio: HTMLAudioElement, fallback: string) => {
      try {
        pauseOtherMedia(audio);
        await audio.play();
        if (ref.current.speaking === entry) setSpeech({ key, phase: "playing" });
      } catch (err) {
        if (ref.current.speaking !== entry || entry.ctrl.signal.aborted) return;
        const msg = err instanceof DOMException && err.name === "NotAllowedError" ? tr("请再点一次播放", "Click play again") : errText(err, fallback);
        setSpeech({ key, phase: "error", error: msg });
      }
    };
    const prev = ref.current.speaking;
    if (prev?.key === key && prev.config === fp && prev.audio?.src) return playElem(prev, prev.audio, playFail);
    stopSpeech();
    if (!snapshot?.tts.enabled || !snapshot.tts.hasCredential) throw new Error(tr("请先启用语音合成", "Enable speech synthesis first"));
    if (call.active) throw new Error(tr("请在通话结束后朗读消息", "Wait until the call ends to read messages aloud"));
    const cur = { key, config: fp, ctrl: new AbortController(), audio: undefined as HTMLAudioElement | undefined };
    ref.current.speaking = cur;
    setSpeech({ key, phase: "loading" });
    try {
      const ck = `${fp}:${key}`;
      let cached = ref.current.cache.get(ck);
      if (!cached || cached.text !== text) {
        if (cached) URL.revokeObjectURL(cached.url);
        const blob = await voiceApi.synthesize(text, clientId, cur.ctrl.signal);
        if (ref.current.speaking !== cur || cur.ctrl.signal.aborted) return;
        cached = { text, url: URL.createObjectURL(blob) };
        ref.current.cache.set(ck, cached);
        if (ref.current.cache.size > 8) {
          const old = ref.current.cache.keys().next().value!;
          URL.revokeObjectURL(ref.current.cache.get(old)!.url);
          ref.current.cache.delete(old);
        }
      }
      const audio = new Audio(cached.url);
      cur.audio = audio;
      audio.onended = () => { if (ref.current.speaking === cur) stopSpeech(); };
      audio.onerror = () => { if (ref.current.speaking === cur) setSpeech({ key, phase: "error", error: playFail }); };
      await playElem(cur, audio, synthFail);
    } catch (err) {
      if (ref.current.speaking === cur && !cur.ctrl.signal.aborted) setSpeech({ key, phase: "error", error: errText(err, synthFail) });
    }
  }, [call.active, clientId, snapshot?.tts.enabled, snapshot?.tts.hasCredential, fp, stopSpeech]);

  const value = useMemo<VoiceWorkspace>(
    () => ({ clientId, connected, snapshot, loading: res.loading, error: res.error, refresh, save, prepare, probe, call, recordingActive, setRecordingActive, speech, speak, stopSpeech }),
    [clientId, connected, snapshot, res.loading, res.error, refresh, save, prepare, probe, call, recordingActive, speech, speak, stopSpeech],
  );
  const live = call.call?.live;
  return (
    <VoiceContext.Provider value={value}>
      {children}
      {call.call && live?.frame && <LiveFrameDialog key={live.frame.id} live={live} frame={live.frame} topic={callTitle(call.call.target)} />}
    </VoiceContext.Provider>
  );
}
