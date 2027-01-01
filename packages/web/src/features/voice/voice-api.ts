import type * as P from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import { apiRequest, ensureMediaSession, getAuthTokenFromUrl, KuloApiError } from "../../kulo-api";

export function voiceSocketUrl(path: string, clientId: string): string {
  const url = new URL(path, window.location.origin);
  if (url.origin !== window.location.origin) throw new Error(t("通话连接地址无效", "Invalid call connection address"));
  url.protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("clientId", clientId);
  const token = getAuthTokenFromUrl();
  if (token) url.searchParams.set("token", token);
  return url.href;
}

export function voiceEdgeSocketUrl(edge: P.VoiceCallEdgeTarget, clientId: string): string | null {
  try {
    const origin = new URL(edge.origin);
    if (origin.protocol !== "https:") return null;
    const url = new URL(edge.wsPath, origin);
    const token = edge.token.trim();
    if (url.origin !== origin.origin || !token) return null;
    url.protocol = "wss:";
    url.searchParams.set("clientId", clientId);
    url.searchParams.set("token", token);
    return url.href;
  } catch {
    return null;
  }
}

const post = <T,>(path: string, body?: unknown, signal?: AbortSignal) => apiRequest<T>(path, { method: "POST", body, signal });

export const voiceApi = {
  get: (signal?: AbortSignal) => apiRequest<P.VoiceSnapshot>("/api/voice", { signal }),
  save: (body: P.VoiceSettingsInput) => apiRequest<P.VoiceSnapshot>("/api/voice", { method: "PUT", body }),
  prepare: () => post<P.VoiceSnapshot>("/api/voice/asr/prepare"),
  probe: () => post<P.VoiceSnapshot>("/api/voice/call/probe"),
  transcribe: (body: { assetId: string; topicId?: string; projectId?: string; clientId: string }, signal?: AbortSignal) =>
    post<{ transcript: P.MediaTranscript }>("/api/voice/transcribe", body, signal),
  targets: (topicId: string, signal?: AbortSignal) =>
    apiRequest<P.VoiceCallTargets>(`/api/voice/targets?topicId=${encodeURIComponent(topicId)}`, { signal }),
  createCall: (body: P.VoiceCallCreateRequest, signal?: AbortSignal) =>
    post<P.VoiceCallSession>("/api/voice/calls", body, signal),
  closeCall: (id: string, clientId: string) =>
    apiRequest<void>(`/api/voice/calls/${encodeURIComponent(id)}`, { method: "DELETE", body: { clientId } }),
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
  previewCallVoice: async (
    body: { provider?: P.VoiceLiveProvider; providerId?: string; modelId: string; voice: string; lang: "zh" | "en"; staticPack?: P.LiveVoicePreviewPack },
    signal?: AbortSignal,
  ): Promise<Blob> => {
    await ensureMediaSession();
    const token = getAuthTokenFromUrl();
    const headers: Record<string, string> = { Accept: "audio/*", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const res = body.staticPack
      ? await fetch(`/api/voice/previews/${encodeURIComponent(body.staticPack)}/${encodeURIComponent(body.lang)}/${encodeURIComponent(body.voice)}`, { method: "GET", signal, headers })
      : await fetch("/api/voice/call/preview", {
          method: "POST", signal, headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(body.provider ? { provider: body.provider } : {}),
            ...(body.providerId ? { providerId: body.providerId } : {}),
            modelId: body.modelId, voice: body.voice, lang: body.lang,
          }),
        });
    if (!res.ok) {
      const err = await res.json().catch(() => null) as { error?: string; code?: string } | null;
      throw new KuloApiError(res.status, err?.error ?? t(`音色试听失败 (HTTP ${res.status})`, `Voice preview failed (HTTP ${res.status})`), err?.code);
    }
    const blob = await res.blob();
    if (!blob.size || !blob.type.startsWith("audio/")) throw new Error(t("未收到可播放的试听音频", "No playable preview audio returned"));
    return blob;
  },
};
