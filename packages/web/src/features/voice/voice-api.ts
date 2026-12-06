import type * as P from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import { apiRequest, ensureMediaSession, getAuthTokenFromUrl, KuloApiError } from "../../kulo-api";

export interface VoiceCallTarget { topicId: string; projectId?: string; title: string }

export function voiceSocketUrl(path: string, clientId: string): string {
  const url = new URL(path, window.location.origin);
  if (url.origin !== window.location.origin) throw new Error(t("通话连接地址无效", "Invalid call connection address"));
  url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("clientId", clientId);
  const token = getAuthTokenFromUrl();
  if (token) url.searchParams.set("token", token);
  return url.href;
}

const post = <T,>(path: string, body?: unknown, signal?: AbortSignal) => apiRequest<T>(path, { method: "POST", body, signal });

export const voiceApi = {
  get: (signal?: AbortSignal) => apiRequest<P.VoiceSnapshot>("/api/voice", { signal }),
  save: (body: P.VoiceSettingsInput) => apiRequest<P.VoiceSnapshot>("/api/voice", { method: "PUT", body }),
  prepare: () => post<P.VoiceSnapshot>("/api/voice/asr/prepare"),
  probe: () => post<P.VoiceSnapshot>("/api/voice/call/probe"),
  transcribe: (body: { assetId: string; topicId?: string; projectId?: string; clientId: string }, signal?: AbortSignal) =>
    post<{ transcript: P.MediaTranscript }>("/api/voice/transcribe", body, signal),
  createCall: (body: { topicId: string; projectId?: string; clientId: string; commandId: string }, signal?: AbortSignal) =>
    post<P.VoiceCallSession>("/api/voice/calls", body, signal),
  closeCall: (id: string, clientId: string) =>
    apiRequest<void>(`/api/voice/calls/${encodeURIComponent(id)}`, { method: "DELETE", body: { clientId } }),
  getCallTranscript: (callId: string, topicId: string, signal?: AbortSignal) =>
    apiRequest<{ callId: string; turns: P.VoiceCallTranscriptTurn[] }>(`/api/voice/calls/${encodeURIComponent(callId)}/transcript?${new URLSearchParams({ topicId })}`, { signal }),
  synthesize: async (text: string, clientId: string, signal?: AbortSignal, preview = false): Promise<Blob> => {
    await ensureMediaSession();
    const token = getAuthTokenFromUrl();
    const res = await fetch("/api/voice/synthesize", {
      method: "POST", signal,
      headers: { "Content-Type": "application/json", Accept: "audio/*", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ text, clientId, ...(preview ? { preview: true } : {}) }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { error?: string; code?: string } | null;
      throw new KuloApiError(res.status, err?.error ?? t(`语音合成失败 (HTTP ${res.status})`, `Speech synthesis failed (HTTP ${res.status})`), err?.code);
    }
    const blob = await res.blob();
    if (!blob.size || !blob.type.startsWith("audio/")) throw new Error(t("合成服务没有返回可播放的语音", "The synthesis service returned no playable audio"));
    return blob;
  },
};
