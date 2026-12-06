import type * as P from "@kulo/protocol";
import { isRecord } from "./core/validation.js";

const MODELS = [
  ["s3-pro-free", "Fish Audio S3 Pro (Free)"], ["s3-pro", "Fish Audio S3 Pro"],
  ["s2.1-pro", "Fish Audio S2.1 Pro"], ["s2-pro", "Fish Audio S2 Pro"],
] as const;

export function isFishAudioBaseUrl(raw: string): boolean {
  try { return new URL(raw).hostname.toLowerCase() === "api.fish.audio"; }
  catch { return false; }
}
export async function fetchFishAudioModels(opts: {
  baseUrl: string; apiKey?: string; signal: AbortSignal;
  fetchPage: (url: URL, headers: Record<string, string>, signal: AbortSignal) => Promise<Response>;
}) {
  const origin = new URL(opts.baseUrl).origin;
  const headers: Record<string, string> = { Accept: "application/json", "Cache-Control": "no-cache, no-store", ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}) };
  const pageUrl = (q: string) => new URL(`${origin}/model?${q}`);
  const voices = ["default"];
  const addIds = (payload: unknown) => {
    for (const r of (isRecord(payload) && Array.isArray(payload.items) ? payload.items : [])) {
      const id = isRecord(r) ? (typeof r._id === "string" ? r._id : typeof r.id === "string" ? r.id : "").trim() : "";
      if (id && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(id) && !voices.includes(id) && voices.length < 32) voices.push(id);
    }
  };
  const res = await opts.fetchPage(pageUrl(opts.apiKey ? "page_size=20&self=true" : "page_size=20&sort_by=task_count"), headers, opts.signal);
  if (!res.ok) throw new Error(`${res.status === 401 || res.status === 403 ? "认证失败" : "获取模型列表失败"} (HTTP ${res.status})`);
  addIds(await res.json());
  if (opts.apiKey && voices.length <= 1) {
    try {
      const pub = await opts.fetchPage(pageUrl("page_size=12&sort_by=task_count"), headers, opts.signal);
      if (pub.ok) addIds(await pub.json());
    } catch { /* Best-effort public voice enrichment. */ }
  }
  return MODELS.map(([id, name]) => ({
    id, name, purpose: "tts" as P.ModelPurpose, protocolAdapter: "fish-tts" as P.ModelProtocolAdapter,
    inputModalities: ["text"] as P.ModelModality[], outputModalities: ["audio"] as P.ModelModality[], voices: [...voices],
  }));
}
