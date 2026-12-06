import type { ModelModality, ModelProtocolAdapter, ModelPurpose } from "@kulo/protocol";
import { isRecord } from "./core/validation.js";

export interface FishAudioDiscoveredModel {
  id: string; name: string; purpose: ModelPurpose; protocolAdapter: ModelProtocolAdapter;
  inputModalities: ModelModality[]; outputModalities: ModelModality[]; voices: string[];
}

const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/, MAX_VOICES = 32;
export const FISH_AUDIO_TTS_MODELS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "s3-pro-free", name: "Fish Audio S3 Pro (Free)" }, { id: "s3-pro", name: "Fish Audio S3 Pro" },
  { id: "s2.1-pro", name: "Fish Audio S2.1 Pro" }, { id: "s2-pro", name: "Fish Audio S2 Pro" },
];

export function isFishAudioBaseUrl(raw: string): boolean {
  try { return new URL(raw).hostname.toLowerCase() === "api.fish.audio"; } catch { return false; }
}

function addVoiceIds(out: string[], payload: unknown) {
  const items = isRecord(payload) && Array.isArray(payload.items) ? payload.items : [];
  for (const r of items) {
    if (!isRecord(r)) continue;
    const id = typeof r._id === "string" ? r._id.trim() : typeof r.id === "string" ? r.id.trim() : "";
    if (id && VALID_ID.test(id) && !out.includes(id) && out.length < MAX_VOICES) out.push(id);
  }
}

export async function fetchFishAudioModels(opts: {
  baseUrl: string; apiKey?: string;
  fetchPage: (url: URL, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>; signal: AbortSignal;
}): Promise<FishAudioDiscoveredModel[]> {
  const origin = new URL(opts.baseUrl).origin;
  const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-cache, no-store", ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}) };
  const pageUrl = (q: string) => new URL(`${origin}/model?${q}`);
  const res = await opts.fetchPage(pageUrl(opts.apiKey ? "page_size=20&self=true" : "page_size=20&sort_by=task_count"), headers, opts.signal);
  if (!res.ok) throw new Error(`${res.status === 401 || res.status === 403 ? "认证失败" : "获取模型列表失败"} (HTTP ${res.status})`);
  const voices = ["default"];
  addVoiceIds(voices, await res.json());
  if (opts.apiKey && voices.length <= 1) {
    try { const pub = await opts.fetchPage(pageUrl("page_size=12&sort_by=task_count"), headers, opts.signal); if (pub.ok) addVoiceIds(voices, await pub.json()); }
    catch { /* Best-effort public voice enrichment. */ }
  }
  return FISH_AUDIO_TTS_MODELS.map((m) => ({ ...m, purpose: "tts", protocolAdapter: "fish-tts", inputModalities: ["text"], outputModalities: ["audio"], voices: [...voices] }));
}
