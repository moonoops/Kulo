import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { redactSecrets, type VoiceSettingsInput, type VoiceSnapshot } from "@kulo/protocol";
import { translate as tr, useI18n } from "../../kulo-i18n";
import { pauseOtherMedia } from "../chat/media-message";
import { useVoiceCall } from "./use-voice-call";
import { voiceApi } from "./voice-api";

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

export function VoiceProvider({ children, connected, clientId, updateVersion = 0, incoming }: {
  children: ReactNode; connected: boolean; clientId: string; updateVersion?: number; incoming?: VoiceSnapshot; agentName?: string;
}) {
  useI18n();
  const [snapshot, setSnapshot] = useState<VoiceSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speech, setSpeech] = useState<VoiceSpeechState | null>(null);
  const [recordingActive, setRecordingActive] = useState(false);
  const stateRef = useRef({ gen: 0, ctrl: null as AbortController | null, mounted: true });
  const speaking = useRef<{ key: string; config: string; controller: AbortController; audio?: HTMLAudioElement } | null>(null);
  const cachedSpeech = useRef(new Map<string, { text: string; url: string }>());

  const clearAudioCache = () => {
    for (const c of cachedSpeech.current.values()) URL.revokeObjectURL(c.url);
    cachedSpeech.current.clear();
  };
  const accept = useCallback((next: VoiceSnapshot) => {
    if (stateRef.current.mounted) setSnapshot((prev) => (prev && prev.revision > next.revision ? prev : next));
    return next;
  }, []);
  const stopSpeech = useCallback(() => {
    const cur = speaking.current;
    speaking.current = null;
    cur?.controller.abort();
    if (cur?.audio) {
      cur.audio.pause();
      cur.audio.onended = cur.audio.onerror = null;
      cur.audio.removeAttribute("src");
      cur.audio.load();
    }
    if (stateRef.current.mounted) setSpeech(null);
  }, []);

  const rawCall = useVoiceCall(clientId, stopSpeech);
  const call = useMemo(() => ({ ...rawCall }), [rawCall.call, rawCall.active, rawCall.start, rawCall.hangup, rawCall.toggleMute, rawCall.toggleCaptions, rawCall.minimize, rawCall.expand]);
  const ttsFingerprint = snapshot ? voiceTtsFingerprint(snapshot) : "";

  useEffect(() => {
    stopSpeech();
    clearAudioCache();
  }, [ttsFingerprint, stopSpeech]);
  useEffect(() => { if (incoming) accept(incoming); }, [incoming, accept]);

  const refresh = useCallback(async () => {
    const id = ++stateRef.current.gen;
    stateRef.current.ctrl?.abort();
    const ctrl = new AbortController();
    stateRef.current.ctrl = ctrl;
    setLoading(true);
    try {
      const next = await voiceApi.get(ctrl.signal);
      if (id === stateRef.current.gen && !ctrl.signal.aborted) {
        accept(next);
        setError(null);
      }
    } catch (err) {
      if (id === stateRef.current.gen && !ctrl.signal.aborted && stateRef.current.mounted) setError(errText(err, tr("语音配置加载失败", "Unable to load voice settings")));
    } finally {
      if (id === stateRef.current.gen && stateRef.current.mounted) setLoading(false);
    }
  }, [accept]);

  useEffect(() => {
    if (!connected) return;
    void refresh();
    const onVis = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stateRef.current.gen++;
      stateRef.current.ctrl?.abort();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [connected, updateVersion, refresh]);

  useEffect(() => {
    if (!connected || snapshot?.asr.status !== "preparing") return;
    const timer = setTimeout(() => void refresh(), 2000);
    return () => clearTimeout(timer);
  }, [connected, snapshot, refresh]);

  useEffect(() => {
    stateRef.current.mounted = true;
    return () => {
      stateRef.current.mounted = false;
      stateRef.current.gen++;
      stateRef.current.ctrl?.abort();
      stopSpeech();
      clearAudioCache();
    };
  }, [stopSpeech]);

  const save = useCallback(async (input: VoiceSettingsInput) => {
    const next = accept(await voiceApi.save(input));
    setError(null);
    return next;
  }, [accept]);
  const prepare = useCallback(async () => accept(await voiceApi.prepare()), [accept]);
  const probe = useCallback(async () => accept(await voiceApi.probe()), [accept]);

  const speak = useCallback(async (text: string, key: string) => {
    const playElem = async (entry: NonNullable<typeof speaking.current>, audio: HTMLAudioElement, fallback: string) => {
      try {
        pauseOtherMedia(audio);
        await audio.play();
        if (speaking.current === entry) setSpeech({ key, phase: "playing" });
      } catch (err) {
        if (speaking.current !== entry || entry.controller.signal.aborted) return;
        const msg = err instanceof DOMException && err.name === "NotAllowedError" ? tr("请再点一次播放", "Click play again") : errText(err, fallback);
        setSpeech({ key, phase: "error", error: msg });
      }
    };

    const prev = speaking.current;
    if (prev?.key === key && prev.config === ttsFingerprint && prev.audio?.src) {
      return playElem(prev, prev.audio, tr("语音无法播放，请重试", "Unable to play audio. Please retry."));
    }
    stopSpeech();
    if (!snapshot?.tts.enabled || !snapshot.tts.hasCredential) throw new Error(tr("请先启用语音合成", "Enable speech synthesis first"));
    if (call.active) throw new Error(tr("请在通话结束后朗读消息", "Wait until the call ends to read messages aloud"));
    const cur = { key, config: ttsFingerprint, controller: new AbortController(), audio: undefined as HTMLAudioElement | undefined };
    speaking.current = cur;
    setSpeech({ key, phase: "loading" });
    try {
      const cacheKey = `${ttsFingerprint}:${key}`;
      let cached = cachedSpeech.current.get(cacheKey);
      if (!cached || cached.text !== text) {
        if (cached) URL.revokeObjectURL(cached.url);
        const blob = await voiceApi.synthesize(text, clientId, cur.controller.signal);
        if (speaking.current !== cur || cur.controller.signal.aborted) return;
        cached = { text, url: URL.createObjectURL(blob) };
        cachedSpeech.current.set(cacheKey, cached);
        if (cachedSpeech.current.size > 8) {
          const oldest = cachedSpeech.current.keys().next().value!;
          URL.revokeObjectURL(cachedSpeech.current.get(oldest)!.url);
          cachedSpeech.current.delete(oldest);
        }
      }
      const audio = new Audio(cached.url);
      cur.audio = audio;
      audio.onended = () => { if (speaking.current === cur) stopSpeech(); };
      audio.onerror = () => { if (speaking.current === cur) setSpeech({ key, phase: "error", error: tr("语音无法播放，请重试", "Unable to play audio. Please retry.") }); };
      await playElem(cur, audio, tr("语音合成失败，请重试", "Speech synthesis failed. Please retry."));
    } catch (err) {
      if (speaking.current === cur && !cur.controller.signal.aborted) setSpeech({ key, phase: "error", error: errText(err, tr("语音合成失败，请重试", "Speech synthesis failed. Please retry.")) });
    }
  }, [call.active, clientId, snapshot?.tts.enabled, snapshot?.tts.hasCredential, ttsFingerprint, stopSpeech]);

  const value = useMemo<VoiceWorkspace>(
    () => ({ clientId, connected, snapshot, loading, error, refresh, save, prepare, probe, call, recordingActive, setRecordingActive, speech, speak, stopSpeech }),
    [clientId, connected, snapshot, loading, error, refresh, save, prepare, probe, call, recordingActive, speech, speak, stopSpeech],
  );
  return <VoiceContext.Provider value={value}>{children}</VoiceContext.Provider>;
}
