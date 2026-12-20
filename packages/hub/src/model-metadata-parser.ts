import * as P from "@kulo/protocol";
import { asRecord, compact, isRecord } from "./core/validation.js";
import { GOOGLE_APIS, GOOGLE_VALID_WIRE_LEVELS, sanitizeModalitiesList } from "./provider-connections.js";

export interface ModelMetadataEntry {
  name?: string; contextWindow?: number; maxTokens?: number;
  inputModalities?: P.ModelModality[]; outputModalities?: P.ModelModality[];
  reasoning?: boolean; reasoningEfforts?: string[]; reasoningToggle?: boolean; reasoningAlwaysOn?: boolean;
  webSearch?: boolean; purpose?: P.ModelPurpose; source: "models.dev" | "litellm";
}
export interface ModelMetadataCatalog {
  version: 1; generatedAt: number;
  providers: Record<string, Record<string, ModelMetadataEntry>>;
  models: Record<string, ModelMetadataEntry>;
}
type CatalogBuckets = { providers: Record<string, Record<string, ModelMetadataEntry>>; models: Record<string, ModelMetadataEntry> };

const REGISTRY_PROVIDER_KEYS = new Set<string>([
  "openai", "openai-codex", "anthropic", "google", "google-vertex", "deepseek", "openrouter", "xai",
  "moonshotai-cn", "moonshotai", "minimax-cn", "minimax", "zai-coding-plan", "zhipuai", "zai",
  "alibaba-cn", "alibaba", "groq", "mistral", "azure", "amazon-bedrock",
]);

const PRESET_TO_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
  "openai-codex": ["openai-codex", "openai"], "google-vertex": ["google-vertex", "google"],
  "moonshotai-cn": ["moonshotai-cn", "moonshotai"], moonshotai: ["moonshotai", "moonshotai-cn"],
  "minimax-cn": ["minimax-cn", "minimax"], minimax: ["minimax", "minimax-cn"],
  "zai-coding-cn": ["zai-coding-plan", "zhipuai", "zai"], zai: ["zai", "zhipuai"],
  "qwen-token-plan-cn": ["alibaba-cn", "alibaba"], "qwen-token-plan": ["alibaba", "alibaba-cn"],
  "azure-openai": ["azure", "openai"],
};

const API_TO_PROVIDERS: Readonly<Partial<Record<P.CustomProviderApi, readonly string[]>>> = {
  "google-vertex": ["google-vertex", "google"], "google-generative-ai": ["google"],
  "anthropic-messages": ["anthropic"], "openai-responses": ["openai", "xai"],
  "openai-codex-responses": ["openai-codex", "openai"], "azure-openai-responses": ["azure", "openai"],
  "mistral-conversations": ["mistral"], "bedrock-converse-stream": ["amazon-bedrock", "anthropic"],
};

const LITELLM_ALIASES: Readonly<Record<string, string>> = {
  "text-completion-openai": "openai", gemini: "google", vertex_ai: "google-vertex",
  "vertex_ai-language-models": "google-vertex", "vertex_ai-vision-models": "google-vertex",
  "vertex_ai-audio-models": "google-vertex", "vertex_ai-image-models": "google-vertex",
  "vertex_ai-anthropic_models": "anthropic", moonshot: "moonshotai", zhipu: "zhipuai",
  dashscope: "alibaba", azure_ai: "azure", bedrock: "amazon-bedrock", bedrock_converse: "amazon-bedrock",
};

const PURPOSE_MAP: Readonly<Record<string, P.ModelPurpose | "skip">> = {
  embedding: "skip", rerank: "skip", moderation: "skip", video: "skip",
  video_generation: "skip", ocr: "skip", search: "skip", completion: "skip",
  image: "image", image_generation: "image", speech: "tts", tts: "tts", audio_speech: "tts",
  transcription: "asr", asr: "asr", audio_transcription: "asr", realtime: "live", live: "live", chat: "chat", responses: "chat",
};

const VALID_EFFORTS = new Set<string>(["none", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const ORDERED_EFFORTS: readonly P.BuiltinThinkingEffort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const OPEN_AI_LIKE_APIS = new Set<P.CustomProviderApi>(["openai-responses", "openai-codex-responses", "azure-openai-responses", "openai-completions", "mistral-conversations"]);
const LITELLM_PREFIX_RE = /^(?:vertex_ai|gemini|anthropic|openai|deepseek|xai|moonshot|minimax|zhipu|zai|dashscope|groq|mistral|azure_ai|azure|bedrock_converse|bedrock)\//;
const LITELLM_REGION_RE = /^(?:us|eu|ap|apac|au|ca|jp|uk|global|regional|eastus\d*|westus\d*|swedencentral|northcentralus|southcentralus|australiaeast|canadacentral|francecentral|japaneast|koreacentral|norwayeast|polandcentral|spaincentral|switzerlandnorth|uaenorth|uksouth)[./-]/i;
const VERSION_DATE_STRIPS = [/@[a-z0-9._-]+$/, /-\d{4}-\d{2}-\d{2}$/, /-\d{8}$/, /-latest$/] as const;
const CANDIDATE_STRIPS = [/@[a-z0-9._-]+$/, /-\d{4}-\d{2}-\d{2}$/, /-\d{8}$/, /-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, /-latest$/, /-\d{3}$/, /-(?:preview|exp)(?:-\d{2}-\d{4}|-\d{4})?$/] as const;

const positiveInt = (v: unknown): number | undefined => {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  const r = Math.round(v);
  return r >= 1 && r <= 10_000_000 ? r : undefined;
};
const stripResourcePrefix = (id: string) => id.trim().toLowerCase().replace(/^publishers\/[^/]+\/models\//, "").replace(/^models\//, "");
const stripVersionDate = (id: string) => VERSION_DATE_STRIPS.reduce((cur, re) => cur.replace(re, ""), stripResourcePrefix(id));

function parseReasoningOptions(raw: unknown, enabled: boolean): Pick<ModelMetadataEntry, "reasoningEfforts" | "reasoningToggle" | "reasoningAlwaysOn"> {
  if (!enabled || !Array.isArray(raw) || !raw.length) return {};
  const efforts: string[] = [];
  let hasToggle = false;
  let hasBudget = false;
  let budgetMinZero = false;
  for (const opt of raw) {
    const rec = asRecord(opt);
    if (!rec) continue;
    if (rec.type === "toggle") hasToggle = true;
    else if (rec.type === "budget_tokens") { hasBudget = true; if (rec.min === 0) budgetMinZero = true; }
    else if (rec.type === "effort" && Array.isArray(rec.values)) {
      for (const v of rec.values) {
        const lo = typeof v === "string" ? v.trim().toLowerCase() : "";
        if (VALID_EFFORTS.has(lo) && !efforts.includes(lo)) efforts.push(lo);
      }
    }
  }
  const reasoningToggle = hasToggle || efforts.includes("none") || efforts.includes("off") || budgetMinZero;
  const reasoningAlwaysOn = efforts.length > 0 && !reasoningToggle && !hasBudget;
  return compact({
    reasoningEfforts: efforts.length ? efforts : undefined,
    reasoningToggle: reasoningToggle ? true : undefined,
    reasoningAlwaysOn: reasoningAlwaysOn ? true : undefined,
  });
}

export function normalizeModelIdCandidates(rawId: string): string[] {
  const trimmed = rawId.trim().toLowerCase();
  if (!trimmed) return [];
  const seen = new Set<string>();
  const add = (v: string) => { const c = v.trim(); if (c) seen.add(c); };
  add(trimmed);
  const noRes = stripResourcePrefix(trimmed);
  add(noRes);
  const slash = noRes.indexOf("/");
  const bare = slash > 0 ? noRes.slice(slash + 1) : noRes;
  add(bare);
  for (const base of [noRes, bare]) {
    let cur = base;
    for (const re of CANDIDATE_STRIPS) { cur = cur.replace(re, ""); add(cur); }
  }
  for (const cand of [...seen]) {
    add(cand.replace(/(?<=[a-z-])(\d+)-(\d+)(?=$|-)/g, "$1.$2"));
    add(cand.replace(/(?<=[a-z-])(\d+)\.(\d+)(?=$|-)/g, "$1-$2"));
  }
  return [...seen];
}

function mergeEntry(primary: ModelMetadataEntry | undefined, secondary: ModelMetadataEntry): ModelMetadataEntry {
  if (!primary) return { ...secondary };
  const contextWindow = primary.contextWindow ?? secondary.contextWindow;
  const rawMax = primary.maxTokens ?? secondary.maxTokens;
  const maxTokens = contextWindow && rawMax ? Math.min(rawMax, contextWindow) : rawMax;
  const pickArr = <T>(a?: T[], b?: T[]) => (a?.length ? [...a] : b?.length ? [...b] : undefined);
  return compact({
    name: primary.name || secondary.name || undefined, contextWindow, maxTokens,
    inputModalities: pickArr(primary.inputModalities, secondary.inputModalities),
    outputModalities: pickArr(primary.outputModalities, secondary.outputModalities),
    reasoning: primary.reasoning ?? secondary.reasoning,
    reasoningEfforts: pickArr(primary.reasoningEfforts, secondary.reasoningEfforts),
    reasoningToggle: primary.reasoningToggle || secondary.reasoningToggle ? true : undefined,
    reasoningAlwaysOn: (primary.reasoningAlwaysOn ?? secondary.reasoningAlwaysOn) ? true : undefined,
    webSearch: primary.webSearch || secondary.webSearch ? true : undefined,
    purpose: primary.purpose ?? secondary.purpose, source: primary.source,
  });
}

function parseModelsDevCatalog(raw: unknown): CatalogBuckets {
  const providers: CatalogBuckets["providers"] = {};
  const models: CatalogBuckets["models"] = {};
  if (!isRecord(raw)) return { providers, models };
  for (const [providerId, providerValue] of Object.entries(raw)) {
    if (!REGISTRY_PROVIDER_KEYS.has(providerId)) continue;
    const rawModels = asRecord(asRecord(providerValue)?.models);
    if (!rawModels) continue;
    const bucket: Record<string, ModelMetadataEntry> = {};
    for (const [key, val] of Object.entries(rawModels)) {
      const item = asRecord(val);
      if (!item) continue;
      const id = (typeof item.id === "string" && item.id.trim() ? item.id.trim() : key).toLowerCase();
      if (!id) continue;
      const explicitPurpose = typeof item.type === "string" ? PURPOSE_MAP[item.type.trim().toLowerCase()] : undefined;
      if (explicitPurpose === "skip") continue;
      const limit = asRecord(item.limit);
      const contextWindow = positiveInt(limit?.context) ?? positiveInt(limit?.input);
      const rawOutput = positiveInt(limit?.output);
      const maxTokens = contextWindow && rawOutput ? Math.min(rawOutput, contextWindow) : rawOutput;
      const mods = asRecord(item.modalities);
      const inputModalities = sanitizeModalitiesList(mods?.input);
      const outputModalities = sanitizeModalitiesList(mods?.output);
      const inferred = P.inferModelPurpose(compact({ id, purpose: explicitPurpose, outputModalities }));
      const purpose = explicitPurpose && explicitPurpose !== "chat" ? explicitPurpose : inferred !== "chat" ? inferred : undefined;
      const capReasoning = asRecord(item.capabilities)?.reasoning;
      const capRec = asRecord(capReasoning);
      const reasoning = typeof item.reasoning === "boolean" ? item.reasoning
        : typeof capReasoning === "boolean" ? capReasoning
        : typeof capRec?.supported === "boolean" ? capRec.supported : undefined;
      const reasoningOpts = parseReasoningOptions(
        item.reasoning_options ?? (Array.isArray(capRec?.effort) ? [{ type: "effort", values: capRec.effort }] : undefined),
        reasoning === true,
      );
      const name = typeof item.name === "string" && item.name.trim() && item.name.trim() !== id ? item.name.trim().slice(0, 120) : undefined;
      const entry: ModelMetadataEntry = compact({
        name, contextWindow, maxTokens, inputModalities, outputModalities, reasoning, ...reasoningOpts, purpose, source: "models.dev" as const,
      });
      bucket[id] = entry;
      const bare = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
      if (providerId !== "openrouter" || !models[bare]) {
        models[bare] = providerId === "openrouter" ? mergeEntry(models[bare], entry) : mergeEntry(entry, models[bare] ?? entry);
      }
    }
    if (Object.keys(bucket).length) providers[providerId] = bucket;
  }
  return { providers, models };
}

function mergeLiteLLMCatalog(base: CatalogBuckets, rawLiteLLM: unknown): CatalogBuckets {
  if (!isRecord(rawLiteLLM)) return base;
  const searchByProvider = new Map<string, Set<string>>();
  const globalSearch = new Set<string>();
  const noteSearch = (pid: string, id: string) => {
    const b = stripVersionDate(id);
    if (!searchByProvider.has(pid)) searchByProvider.set(pid, new Set());
    searchByProvider.get(pid)!.add(b);
    globalSearch.add(b);
  };
  const parsed: Array<{ providerId: string; id: string; entry: ModelMetadataEntry }> = [];
  for (const [rawKey, rawVal] of Object.entries(rawLiteLLM)) {
    const item = rawKey === "sample_spec" ? undefined : asRecord(rawVal);
    if (!item || typeof item.litellm_provider !== "string") continue;
    const rawProv = item.litellm_provider.trim().toLowerCase();
    const providerId = LITELLM_ALIASES[rawProv] ?? (REGISTRY_PROVIDER_KEYS.has(rawProv) ? rawProv : undefined);
    if (!providerId) continue;
    const modePurpose = typeof item.mode === "string" ? PURPOSE_MAP[item.mode.trim().toLowerCase()] : undefined;
    if (modePurpose === "skip") continue;
    const lowerKey = rawKey.trim().toLowerCase();
    const id = providerId === "openrouter" ? lowerKey.replace(/^openrouter\//, "") : lowerKey.replace(LITELLM_PREFIX_RE, "");
    if (!id || id.includes("*") || LITELLM_REGION_RE.test(id)) continue;
    if ((providerId === "amazon-bedrock" || providerId === "azure") && /[/:.]/.test(id)) continue;
    if ((/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/.test(id) || /@\d{6,8}$/.test(id)) && !base.providers[providerId]?.[id]) {
      if (item.supports_web_search === true) noteSearch(providerId, id);
      continue;
    }
    const contextWindow = positiveInt(item.max_input_tokens) ?? positiveInt(item.max_tokens);
    const rawOut = positiveInt(item.max_output_tokens) ?? positiveInt(item.max_tokens);
    const maxTokens = rawOut && contextWindow && rawOut === contextWindow && contextWindow >= 500_000
      ? undefined : rawOut && contextWindow ? Math.min(rawOut, contextWindow) : rawOut;
    const mods: P.ModelModality[] = ["text"];
    if (item.supports_vision === true) mods.push("image");
    if (item.supports_audio_input === true) mods.push("audio");
    if (item.supports_video_input === true) mods.push("video");
    if (item.supports_pdf_input === true) mods.push("pdf");
    const webSearch = item.supports_web_search === true ? true : undefined;
    if (webSearch) noteSearch(providerId, id);
    parsed.push({
      providerId, id,
      entry: compact({
        contextWindow, maxTokens, inputModalities: mods.length > 1 ? mods : undefined,
        reasoning: typeof item.supports_reasoning === "boolean" ? item.supports_reasoning : undefined,
        webSearch, purpose: modePurpose && modePurpose !== "chat" ? modePurpose : undefined, source: "litellm" as const,
      }),
    });
  }
  for (const { providerId, id, entry } of parsed) {
    base.providers[providerId] ??= {};
    base.providers[providerId]![id] = mergeEntry(base.providers[providerId]![id], entry);
    const bare = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
    if (providerId !== "openrouter" && providerId !== "amazon-bedrock" && providerId !== "azure") {
      base.models[bare] = mergeEntry(base.models[bare], entry);
    }
  }
  for (const [pid, bucket] of Object.entries(base.providers)) {
    const sb = searchByProvider.get(pid);
    if (sb) for (const [id, e] of Object.entries(bucket)) if (!e.webSearch && sb.has(stripVersionDate(id))) e.webSearch = true;
  }
  for (const [id, e] of Object.entries(base.models)) if (!e.webSearch && globalSearch.has(stripVersionDate(id))) e.webSearch = true;
  return base;
}

export function buildNormalizedCatalog(rawModelsDev: unknown, rawLiteLLM?: unknown, now = Date.now()): ModelMetadataCatalog {
  const base = parseModelsDevCatalog(rawModelsDev);
  const merged = rawLiteLLM ? mergeLiteLLMCatalog(base, rawLiteLLM) : base;
  return { version: 1, generatedAt: now, providers: merged.providers, models: merged.models };
}

export const isValidModelMetadataCatalog = (raw: unknown): raw is ModelMetadataCatalog =>
  isRecord(raw) && raw.version === 1 && typeof raw.generatedAt === "number" && Number.isFinite(raw.generatedAt)
  && isRecord(raw.providers) && isRecord(raw.models);

const GEMINI_LIVE_FALLBACK: Readonly<Record<string, ModelMetadataEntry>> = {
  "gemini-4-live": { name: "Gemini 4 Live", contextWindow: 131_072, inputModalities: ["text", "audio", "image", "video"], outputModalities: ["audio", "text"], reasoning: false, purpose: "live", source: "models.dev" },
  "gemini-4-live-translate": { name: "Gemini 4 Live Translate", contextWindow: 131_072, inputModalities: ["audio", "text"], outputModalities: ["audio", "text"], reasoning: false, purpose: "live", source: "models.dev" },
};
const FISH_AUDIO_FALLBACK: Readonly<Record<string, ModelMetadataEntry>> = Object.fromEntries(
  [["s3-pro-free", "Fish Audio S3 Pro (Free)"], ["s3-pro", "Fish Audio S3 Pro"], ["s2.1-pro", "Fish Audio S2.1 Pro"], ["s2-pro", "Fish Audio S2 Pro"]]
    .map(([id, name]) => [id, { name, inputModalities: ["text"] as P.ModelModality[], outputModalities: ["audio"] as P.ModelModality[], reasoning: false, purpose: "tts" as const, source: "models.dev" as const }]),
);
const CURATED_PROVIDERS: Readonly<Record<string, Readonly<Record<string, ModelMetadataEntry>>>> = {
  google: GEMINI_LIVE_FALLBACK, "google-vertex": GEMINI_LIVE_FALLBACK, "fish-audio": FISH_AUDIO_FALLBACK,
};
const CURATED_GLOBAL: Readonly<Record<string, ModelMetadataEntry>> = { ...GEMINI_LIVE_FALLBACK, ...FISH_AUDIO_FALLBACK };

export function lookupModelInCatalog(
  catalog: ModelMetadataCatalog, modelId: string, options?: { preset?: string; api?: P.CustomProviderApi },
): ModelMetadataEntry | undefined {
  const candidates = normalizeModelIdCandidates(modelId);
  if (!candidates.length) return undefined;
  const hints: string[] = [];
  if (options?.preset) {
    const key = options.preset.trim().toLowerCase();
    hints.push(...(PRESET_TO_PROVIDERS[key] ?? [key]));
  }
  for (const pid of options?.api ? (API_TO_PROVIDERS[options.api] ?? []) : []) if (!hints.includes(pid)) hints.push(pid);
  const lookup = (buckets: ReadonlyArray<Readonly<Record<string, ModelMetadataEntry>> | undefined>) => {
    for (const bucket of buckets) {
      if (!bucket) continue;
      for (const c of candidates) if (Object.hasOwn(bucket, c)) return bucket[c];
    }
    return undefined;
  };
  const live = lookup([...hints.map((pid) => catalog.providers[pid]), catalog.models]);
  const curated = lookup([...hints.map((pid) => CURATED_PROVIDERS[pid]), CURATED_GLOBAL]);
  if (live && curated) return { ...curated, ...live };
  return live ?? curated;
}

export function isOfficialNativeSearchDefaultEligible(options: { api: P.CustomProviderApi; officialSource: boolean; presetId?: string }): boolean {
  if (!options.officialSource || GOOGLE_APIS.has(options.api) || options.presetId === "openrouter") return false;
  return options.api === "openai-responses" || options.api === "openai-codex-responses"
    || options.api === "azure-openai-responses" || options.api === "anthropic-messages";
}

export function resolveDefaultNativeTools(options: {
  modelId: string; api: P.CustomProviderApi; officialSource: boolean; presetId?: string;
  registryEntry?: Pick<ModelMetadataEntry, "webSearch">;
}): P.ModelNativeTools | undefined {
  if (!isOfficialNativeSearchDefaultEligible(options)) return undefined;
  const bare = stripResourcePrefix(options.modelId);
  const tail = bare.includes("/") ? bare.slice(bare.indexOf("/") + 1) : bare;
  if (/(?:^|-)(?:audio|realtime|transcribe|tts|whisper|image|imagine|embedding|moderation|sora|veo)(?:-|$)/i.test(tail)) return undefined;
  if (options.registryEntry?.webSearch === true) return { webSearch: true };
  if (options.api === "anthropic-messages") {
    return /^claude-(?:3-7|sonnet-4|opus-4|haiku-4|sonnet-5|opus-5|haiku-5|fable-|mythos-)/i.test(tail) ? { webSearch: true } : undefined;
  }
  if (/^(?:gpt-4o|gpt-4\.1(?!-nano)|gpt-5|gpt-6|gpt-daybreak|o3(?!-mini)|o4-mini|chat-latest|chatgpt-4o)/i.test(tail)) return { webSearch: true };
  if ((options.presetId === "xai" || tail.startsWith("grok-")) && /^grok-(?:3|4|5|build)/i.test(tail)) return { webSearch: true };
  return undefined;
}

export function buildThinkingConfigFromRegistry(
  api: P.CustomProviderApi,
  entry: Pick<ModelMetadataEntry, "reasoning" | "reasoningEfforts" | "reasoningToggle" | "reasoningAlwaysOn">,
): { thinkingLevelMap?: P.ThinkingLevelMapConfig; supportedThinkingLevels: P.ThinkingEffort[]; thinkingLevels?: P.ThinkingLevelOption[] } {
  if (!entry.reasoning) return { supportedThinkingLevels: ["off"] };
  const isGoogle = GOOGLE_APIS.has(api);
  const efforts = entry.reasoningEfforts ?? [];
  if (!efforts.length) {
    return { supportedThinkingLevels: isGoogle ? ["off", "low", "medium", "high"] : ["off", "low", "medium", "high", "xhigh"] };
  }
  const map: P.ThinkingLevelMapConfig = {};
  const supported: P.ThinkingEffort[] = [];
  const options: P.ThinkingLevelOption[] = [];
  const push = (l: P.BuiltinThinkingEffort) => { supported.push(l); options.push({ id: l, label: l, value: l }); };
  if (entry.reasoningAlwaysOn) map.off = null;
  else {
    if (efforts.includes("none") && OPEN_AI_LIKE_APIS.has(api)) map.off = "none";
    push("off");
  }
  for (const level of ORDERED_EFFORTS) {
    if ((!isGoogle || GOOGLE_VALID_WIRE_LEVELS.has(level)) && efforts.includes(level)) { map[level] = level; push(level); }
    else map[level] = null;
  }
  if (!options.length) { map.medium = "medium"; map.high = "high"; push("medium"); push("high"); }
  return { thinkingLevelMap: map, supportedThinkingLevels: supported, thinkingLevels: options };
}
