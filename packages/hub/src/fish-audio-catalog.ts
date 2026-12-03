import type { ModelModality, ModelProtocolAdapter, ModelPurpose } from "@kulo/protocol";

export interface FishAudioDiscoveredModel {
  id: string;
  name: string;
  purpose: ModelPurpose;
  protocolAdapter: ModelProtocolAdapter;
  inputModalities: ModelModality[];
  outputModalities: ModelModality[];
  voices: string[];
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
  try {
    const host = new URL(rawBaseUrl).hostname.toLowerCase();
    return host === "api.fish.audio";
  } catch {
    return false;
  }
}

function extractVoiceIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const ids: string[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const rawId = typeof item._id === "string" ? item._id.trim() : typeof item.id === "string" ? item.id.trim() : "";
    if (rawId && VALID_VOICE_ID.test(rawId) && !ids.includes(rawId)) {
      ids.push(rawId);
      if (ids.length >= MAX_DISCOVERED_VOICES - 1) break;
    }
  }
  return ids;
}

/**
 * Discovers Fish Audio TTS models and verifies credentials / available voice `reference_id`s
 * against `GET <origin>/model` without fabricating success on authentication errors.
 */
export async function fetchFishAudioModels(options: {
  baseUrl: string;
  apiKey?: string;
  fetchPage: (url: URL, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>;
  signal: AbortSignal;
}): Promise<FishAudioDiscoveredModel[]> {
  const origin = new URL(options.baseUrl).origin;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Cache-Control": "no-cache, no-store",
    ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
  };

  const primaryUrl = new URL(`${origin}/model`);
  primaryUrl.searchParams.set("page_size", "20");
  if (options.apiKey) {
    primaryUrl.searchParams.set("self", "true");
  } else {
    primaryUrl.searchParams.set("sort_by", "task_count");
  }

  const response = await options.fetchPage(primaryUrl, headers, options.signal);
  if (!response.ok) {
    const detail = response.status === 401 || response.status === 403 ? "认证失败" : "获取模型列表失败";
    throw new Error(`${detail} (HTTP ${response.status})`);
  }

  const voiceIds: string[] = ["default"];
  const appendVoices = (ids: readonly string[]) => {
    for (const id of ids) {
      if (!voiceIds.includes(id) && voiceIds.length < MAX_DISCOVERED_VOICES) {
        voiceIds.push(id);
      }
    }
  };
  appendVoices(extractVoiceIds(await response.json()));

  // If the authenticated user has no personal cloned voices yet, enrich with top public voices (best-effort).
  if (options.apiKey && voiceIds.length <= 1) {
    try {
      const publicUrl = new URL(`${origin}/model`);
      publicUrl.searchParams.set("page_size", "12");
      publicUrl.searchParams.set("sort_by", "task_count");
      const pubRes = await options.fetchPage(publicUrl, headers, options.signal);
      if (pubRes.ok) appendVoices(extractVoiceIds(await pubRes.json()));
    } catch {
      // Best-effort public voice lookup; `"default"` still works out of the box.
    }
  }

  return FISH_AUDIO_TTS_MODELS.map((model) => ({
    id: model.id,
    name: model.name,
    purpose: "tts",
    protocolAdapter: "fish-tts",
    inputModalities: ["text"],
    outputModalities: ["audio"],
    voices: [...voiceIds],
  }));
}
