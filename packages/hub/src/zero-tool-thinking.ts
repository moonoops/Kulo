import { clampThinkingLevel, type Api, type Model, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { asRecord } from "./core/validation.js";

export const ZERO_TOOL_THINKING_HEADROOM_TOKENS = 2048;
const BUILTIN_PROVIDERS = ["google-vertex", "google", "anthropic", "openai", "openai-codex", "deepseek", "xai", "kimi-coding", "openrouter"] as const;
const OPENAI_APIS = new Set<Api>(["openai-responses", "openai-codex-responses", "azure-openai-responses", "openai-completions"]);
const LOW_ONLY_MAP = { off: null, minimal: null, low: "low" } as const;
const MINIMAL_MAP = { off: null, minimal: "minimal" } as const;
const GPT5_MAP = { off: null, minimal: "minimal", low: "low" } as const;

export const isGoogleThinkingApi = (api: Api): boolean => api === "google-vertex" || api === "google-generative-ai";

export function resolveZeroToolThinkingLevel(model: Model<Api>, models: Models): ModelThinkingLevel {
  if (!model.reasoning) return "off";
  let map = model.thinkingLevelMap;
  if (!map) {
    for (const provider of BUILTIN_PROVIDERS) {
      const candidate = models.getModel(provider, model.id)?.thinkingLevelMap;
      if (candidate) { map = candidate; break; }
    }
  }
  if (!map) {
    const id = model.id.toLowerCase();
    if (isGoogleThinkingApi(model.api)) {
      map = /^gemini-(?:2\.5-pro|3\.[7-9]|3\.1-pro|[4-9])/.test(id) ? LOW_ONLY_MAP
        : /^gemini-3(?:\.\d+)?-flash|^gemma-?4/.test(id) ? MINIMAL_MAP : undefined;
    } else if (OPENAI_APIS.has(model.api)) {
      map = /(?:^|\/)(?:deepseek-reasoner|deepseek-r1|o[134](?:-|$))/.test(id) ? LOW_ONLY_MAP
        : /(?:^|\/)gpt-5(?:\.\d+)?(?:-|$)/.test(id) ? GPT5_MAP : undefined;
    }
  }
  return clampThinkingLevel(map ? { ...model, thinkingLevelMap: map } : model, "off");
}

export function suppressGoogleThoughtSummaries(api: Api, payload: unknown): unknown {
  if (!isGoogleThinkingApi(api)) return payload;
  const rec = asRecord(payload), config = asRecord(rec?.config), thinking = asRecord(config?.thinkingConfig);
  return rec && config && thinking ? { ...rec, config: { ...config, thinkingConfig: { ...thinking, includeThoughts: false } } } : payload;
}
