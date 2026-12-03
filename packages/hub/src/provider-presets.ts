import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { CUSTOM_PROVIDER_APIS, type CustomProviderApi } from "@kulo/protocol";

export interface MainstreamProviderPreset {
  id: string;
  name: string;
  api: CustomProviderApi;
  supportedApis?: readonly CustomProviderApi[];
  baseUrl: string;
  builtinId?: string;
}

const CURATED_PRESET_DEFINITIONS: ReadonlyArray<{
  id: string;
  name: string;
  fallbackApi?: CustomProviderApi;
  fallbackBaseUrl?: string;
  standalone?: boolean;
}> = [
  { id: "openai", name: "OpenAI / Codex" },
  { id: "google", name: "Gemini · AI Studio" },
  { id: "google-vertex", name: "Google Vertex AI", fallbackBaseUrl: "https://aiplatform.googleapis.com" },
  { id: "anthropic", name: "Claude" },
  { id: "deepseek", name: "DeepSeek" },
  { id: "openrouter", name: "OpenRouter", fallbackApi: "openai-completions" },
  { id: "xai", name: "xAI Grok" },
  { id: "moonshotai-cn", name: "Kimi" },
  { id: "minimax-cn", name: "MiniMax · 国内" },
  { id: "minimax", name: "MiniMax · 国际" },
  { id: "zai-coding-cn", name: "智谱 GLM" },
  { id: "qwen-token-plan-cn", name: "通义千问" },
  { id: "groq", name: "Groq" },
  { id: "mistral", name: "Mistral" },
  {
    id: "fish-audio",
    name: "Fish Audio",
    fallbackApi: "openai-completions",
    fallbackBaseUrl: "https://api.fish.audio/v1",
    standalone: true,
  },
];

function buildMainstreamProviderPresets(): readonly MainstreamProviderPreset[] {
  const validApis = new Set<string>(CUSTOM_PROVIDER_APIS);
  const builtinsById = new Map(builtinProviders().map((p) => [p.id, p]));
  return CURATED_PRESET_DEFINITIONS.map((def) => {
    if (def.standalone) {
      return {
        id: def.id,
        name: def.name,
        api: def.fallbackApi ?? "openai-completions",
        baseUrl: def.fallbackBaseUrl ?? "",
      };
    }
    const builtin = builtinsById.get(def.id);
    if (!builtin) {
      throw new Error(`Missing @earendil-works/pi-ai builtin provider '${def.id}'`);
    }
    const modelApis = [...new Set(
      builtin.getModels()
        .map((m) => m.api)
        .filter((api): api is CustomProviderApi => validApis.has(api)),
    )];
    const api = (modelApis.length === 1 ? modelApis[0] : def.fallbackApi ?? modelApis[0]) ?? "openai-completions";
    const baseUrl = builtin.baseUrl ?? def.fallbackBaseUrl ?? "";
    return {
      id: def.id,
      name: def.name,
      api,
      ...(modelApis.length > 1 ? { supportedApis: modelApis } : {}),
      baseUrl,
      builtinId: def.id,
    };
  });
}

export const MAINSTREAM_PROVIDER_PRESETS: readonly MainstreamProviderPreset[] = buildMainstreamProviderPresets();

export const PRESET_BY_ID = new Map<string, MainstreamProviderPreset>(
  MAINSTREAM_PROVIDER_PRESETS.map((p) => [p.id, p]),
);
