import type { ModelModality, ModelProtocolAdapter, ModelPurpose } from "@kulo/protocol";
import { isRecord } from "./core/validation.js";

export interface FishAudioDiscoveredModel {
  id: string; name: string; purpose: ModelPurpose; protocolAdapter: ModelProtocolAdapter;
  inputModalities: ModelModality[]; outputModalities: ModelModality[]; voices: string[];
}

const VALID_VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const MAX_DISCOVERED_VOICES = 32;

export const FISH_AUDIO_TTS_MODELS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "s3-pro-free", name: "Fish Audio S3 Pro (Free)" },
  { id: "s3-pro", name: "Fish Audio S3 Pro" },
  { id: "s2.1-pro", name: "Fish Audio S2.1 Pro" },
  { id: "s2-pro", name: "Fish Audio S2 Pro" },
];

export function isFishAudioBaseUrl(rawBaseUrl: string): boolean {
  try { return new URL(rawBaseUrl).hostname.toLowerCase() === "api.fish.audio"; }
  catch { return false; }
}

function extractVoiceIds(payload: unknown): string[] {
  const items = isRecord(payload) && Array.isArray(payload.items) ? payload.items : [];
  const ids: string[] = [];
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const rawId = typeof raw._id === "string" ? raw._id.trim() : typeof raw.id === "string" ? raw.id.trim() : "";
    if (rawId && VALID_VOICE_ID.test(rawId) && !ids.includes(rawId)) {
      ids.push(rawId);
      if (ids.length >= MAX_DISCOVERED_VOICES - 1) break;
    }
  }
  return ids;
}

export async function fetchFishAudioModels(options: {
  baseUrl: string; apiKey?: string;
  fetchPage: (url: URL, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>;
  signal: AbortSignal;
}): Promise<FishAudioDiscoveredModel[]> {
  const origin = new URL(options.baseUrl).origin;
  const headers: Record<string, string> = {
    Accept: "application/json", "Cache-Control": "no-cache, no-store",
    ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
  };
  const pageUrl = (params: Record<string, string>) => {
    const u = new URL(`${origin}/model`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u;
  };
  const res = await options.fetchPage(pageUrl(options.apiKey ? { page_size: "20", self: "true" } : { page_size: "20", sort_by: "task_count" }), headers, options.signal);
  if (!res.ok) throw new Error(`${res.status === 401 || res.status === 403 ? "认证失败" : "获取模型列表失败"} (HTTP ${res.status})`);

  const voiceIds = ["default"];
  const addVoices = (ids: readonly string[]) => {
    for (const id of ids) if (!voiceIds.includes(id) && voiceIds.length < MAX_DISCOVERED_VOICES) voiceIds.push(id);
  };
  addVoices(extractVoiceIds(await res.json()));
  if (options.apiKey && voiceIds.length <= 1) {
    try {
      const pub = await options.fetchPage(pageUrl({ page_size: "12", sort_by: "task_count" }), headers, options.signal);
      if (pub.ok) addVoices(extractVoiceIds(await pub.json()));
    } catch { /* Best-effort public voice enrichment. */ }
  }
  return FISH_AUDIO_TTS_MODELS.map((m) => ({
    ...m, purpose: "tts", protocolAdapter: "fish-tts", inputModalities: ["text"], outputModalities: ["audio"], voices: [...voiceIds],
  }));
}
