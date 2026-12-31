import type { ModelProtocolAdapter } from "./domain.js";
import type { VoiceLiveProvider } from "./protocol.js";

export type LiveVoiceGender = "female" | "male";
export type LiveVoiceSelectionMode = "catalog" | "simple";
export type LiveVoicePreviewPack = "gpt-live" | "gemini-live";

export interface LiveVoiceCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly gender?: LiveVoiceGender;
  readonly language: string;
  readonly languageZh: string;
  readonly region?: string;
  readonly regionZh?: string;
  readonly previewPack?: LiveVoicePreviewPack;
  readonly minGptLiveMinor?: number;
}

export interface LiveModelAdaptation {
  readonly adapted: boolean;
  readonly provider?: VoiceLiveProvider;
  readonly voiceMode: LiveVoiceSelectionMode;
  readonly supportsCustomVoice: boolean;
  readonly previewPack?: LiveVoicePreviewPack;
}

const GPT_LIVE_MODEL_RE = /^(?:[^/]+\/)?gpt-live-(\d+)(?:\.(\d+))?(?:$|-)/i;
const GEMINI_LIVE_MODEL_RE = /^(?:[^/]+\/)?(?:gemini-live-[^/]+|gemini-[^/]+-live(?:$|-.*)|gemini-[^/]+-native-audio[^/]*)$/i;
const GEMINI_EXTENDED_LIVE_MODEL_RE = /^(?:[^/]+\/)?(?:gemini-live-(?:1(?:\.\d+)?|duplex-\d+(?:\.\d+)?|[3-9]\d*(?:\.\d+)?)|gemini-(?:3\.8|[4-9]\d*(?:\.\d+)?)-live)(?:$|-)/i;
const GEMINI_EXTENDED_TTS_MODEL_RE = /^(?:[^/]+\/)?gemini-(?:3\.8|[4-9]\d*(?:\.\d+)?)(?:-[^/]+)?-tts(?:$|-)/i;
const GEMINI_LIVE_UNSUPPORTED_RE = /(?:^|[-/])(?:translate|transcribe)(?:[-./]|$)/i;
const MINICPMO_LIVE_MODEL_RE = /(?:^|\/)minicpm-o(?:[-_.]?\d+(?:[._-]\d+)*|[^/]*-realtime)(?:$|-)/i;
const OPENAI_CUSTOM_VOICE_ID_RE = /^voice_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LIVE_VOICE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const GPT_LIVE_VOICES: readonly LiveVoiceCatalogEntry[] = [
  // Core defaults (kept first so defaultVoicesForAdapter(...)[0] stays "marin")
  { id: "marin", name: "Marin", gender: "female", language: "English", languageZh: "英语", region: "Core Default", regionZh: "默认核心", previewPack: "gpt-live" },
  { id: "cedar", name: "Cedar", gender: "male", language: "English", languageZh: "英语", region: "Core", regionZh: "核心", previewPack: "gpt-live" },

  // Mandarin Chinese (gpt-live-1.2+)
  { id: "bailin", name: "Bailin", gender: "female", language: "Mandarin Chinese", languageZh: "中文普通话", regionZh: "普通话", previewPack: "gpt-live", minGptLiveMinor: 2 },
  { id: "tanyang", name: "Tanyang", gender: "male", language: "Mandarin Chinese", languageZh: "中文普通话", regionZh: "普通话", previewPack: "gpt-live", minGptLiveMinor: 2 },

  // English Regional
  { id: "gleam", name: "Gleam", gender: "female", language: "English", languageZh: "英语", region: "North American", regionZh: "北美", previewPack: "gpt-live" },
  { id: "meridian", name: "Meridian", gender: "male", language: "English", languageZh: "英语", region: "North American", regionZh: "北美", previewPack: "gpt-live" },
  { id: "delta", name: "Delta", gender: "female", language: "English", languageZh: "英语", region: "Southern U.S.", regionZh: "美南", previewPack: "gpt-live" },
  { id: "cinder", name: "Cinder", gender: "male", language: "English", languageZh: "英语", region: "Southern U.S.", regionZh: "美南", previewPack: "gpt-live" },
  { id: "halo", name: "Halo", gender: "female", language: "English", languageZh: "英语", region: "British", regionZh: "英国", previewPack: "gpt-live" },
  { id: "vesper", name: "Vesper", gender: "male", language: "English", languageZh: "英语", region: "British", regionZh: "英国", previewPack: "gpt-live" },
  { id: "pearl", name: "Pearl", gender: "female", language: "English", languageZh: "英语", region: "Australian", regionZh: "澳洲", previewPack: "gpt-live" },
  { id: "quartz", name: "Quartz", gender: "female", language: "English", languageZh: "英语", region: "Australian", regionZh: "澳洲", previewPack: "gpt-live" },
  { id: "ripple", name: "Ripple", gender: "male", language: "English", languageZh: "英语", region: "Australian", regionZh: "澳洲", previewPack: "gpt-live" },
  { id: "willow", name: "Willow", gender: "female", language: "English", languageZh: "英语", region: "Irish", regionZh: "爱尔兰", previewPack: "gpt-live" },
  { id: "stone", name: "Stone", gender: "male", language: "English", languageZh: "英语", region: "Irish", regionZh: "爱尔兰", previewPack: "gpt-live" },
  { id: "aabha", name: "Aabha", gender: "female", language: "English", languageZh: "英语", region: "Indian", regionZh: "印度", previewPack: "gpt-live", minGptLiveMinor: 2 },
  { id: "beacon", name: "Beacon", gender: "male", language: "English", languageZh: "英语", region: "Filipino", regionZh: "菲律宾", previewPack: "gpt-live" },

  // Japanese
  { id: "harema", name: "Harema", gender: "female", language: "Japanese", languageZh: "日语", regionZh: "日本", previewPack: "gpt-live" },
  { id: "shida", name: "Shida", gender: "male", language: "Japanese", languageZh: "日语", regionZh: "日本", previewPack: "gpt-live" },

  // Korean
  { id: "noeul", name: "Noeul", gender: "female", language: "Korean", languageZh: "韩语", regionZh: "韩国", previewPack: "gpt-live" },
  { id: "sandeul", name: "Sandeul", gender: "male", language: "Korean", languageZh: "韩语", regionZh: "韩国", previewPack: "gpt-live", minGptLiveMinor: 2 },

  // French
  { id: "brise", name: "Brise", gender: "female", language: "French", languageZh: "法语", regionZh: "法国", previewPack: "gpt-live" },
  { id: "sillage", name: "Sillage", gender: "male", language: "French", languageZh: "法语", regionZh: "法国", previewPack: "gpt-live" },

  // German
  { id: "nuri", name: "Nuri", gender: "female", language: "German", languageZh: "德语", regionZh: "德国", previewPack: "gpt-live" },
  { id: "juni", name: "Juni", gender: "female", language: "German", languageZh: "德语", regionZh: "德国", previewPack: "gpt-live" },
  { id: "flitz", name: "Flitz", gender: "male", language: "German", languageZh: "德语", regionZh: "德国", previewPack: "gpt-live" },

  // Spanish
  { id: "senda", name: "Senda", gender: "female", language: "Spanish", languageZh: "西班牙语", region: "Spain", regionZh: "西班牙", previewPack: "gpt-live", minGptLiveMinor: 2 },
  { id: "lino", name: "Lino", gender: "male", language: "Spanish", languageZh: "西班牙语", region: "Spain", regionZh: "西班牙", previewPack: "gpt-live", minGptLiveMinor: 2 },
  { id: "luciernaga", name: "Luciérnaga", gender: "female", language: "Spanish", languageZh: "西班牙语", region: "Mexican", regionZh: "墨西哥", previewPack: "gpt-live" },
  { id: "destello", name: "Destello", gender: "male", language: "Spanish", languageZh: "西班牙语", region: "Mexican", regionZh: "墨西哥", previewPack: "gpt-live" },
  { id: "calandria", name: "Calandria", gender: "female", language: "Spanish", languageZh: "西班牙语", region: "Argentine", regionZh: "阿根廷", previewPack: "gpt-live" },
  { id: "compas", name: "Compás", gender: "male", language: "Spanish", languageZh: "西班牙语", region: "Argentine", regionZh: "阿根廷", previewPack: "gpt-live" },
  { id: "hornero", name: "Hornero", gender: "male", language: "Spanish", languageZh: "西班牙语", region: "Argentine", regionZh: "阿根廷", previewPack: "gpt-live" },

  // Portuguese
  { id: "bossa", name: "Bossa", gender: "female", language: "Portuguese", languageZh: "葡萄牙语", region: "Brazilian", regionZh: "巴西", previewPack: "gpt-live" },
  { id: "tempo", name: "Tempo", gender: "male", language: "Portuguese", languageZh: "葡萄牙语", region: "Brazilian", regionZh: "巴西", previewPack: "gpt-live" },

  // Arabic
  { id: "yomna", name: "Yomna", gender: "female", language: "Arabic", languageZh: "阿拉伯语", region: "Egyptian", regionZh: "埃及", previewPack: "gpt-live", minGptLiveMinor: 2 },
  { id: "nader", name: "Nader", gender: "male", language: "Arabic", languageZh: "阿拉伯语", region: "Egyptian", regionZh: "埃及", previewPack: "gpt-live", minGptLiveMinor: 2 },

  // Turkish
  { id: "yaz", name: "Yaz", gender: "female", language: "Turkish", languageZh: "土耳其语", regionZh: "土耳其", previewPack: "gpt-live", minGptLiveMinor: 2 },
  { id: "orkun", name: "Orkun", gender: "male", language: "Turkish", languageZh: "土耳其语", regionZh: "土耳其", previewPack: "gpt-live", minGptLiveMinor: 2 },

  // Hindi
  { id: "nira", name: "Nira", gender: "female", language: "Hindi", languageZh: "印地语", regionZh: "印度", previewPack: "gpt-live" },
];

export const GEMINI_LIVE_DUPLEX_DEFAULT_VOICE: LiveVoiceCatalogEntry = {
  id: "Fola", name: "Fola", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Default", regionZh: "默认", previewPack: "gemini-live",
};

export const GEMINI_EXTENDED_ZH_VOICES: readonly LiveVoiceCatalogEntry[] = [
  { id: "zh-cn-techagent-1", name: "Tech Advisor 1", gender: "female", language: "Mandarin Chinese", languageZh: "中文普通话", region: "Clear", regionZh: "清晰专业", previewPack: "gemini-live" },
  { id: "zh-cn-concierge-1", name: "Concierge 1", gender: "male", language: "Mandarin Chinese", languageZh: "中文普通话", region: "Friendly", regionZh: "沉稳友善", previewPack: "gemini-live" },
];

export const GEMINI_LIVE_VOICES: readonly LiveVoiceCatalogEntry[] = [
  { id: "Aoede", name: "Aoede", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Breezy", regionZh: "轻快", previewPack: "gemini-live" },
  { id: "Kore", name: "Kore", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Firm", regionZh: "干练", previewPack: "gemini-live" },
  { id: "Puck", name: "Puck", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Upbeat", regionZh: "活泼", previewPack: "gemini-live" },
  { id: "Charon", name: "Charon", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Informative", regionZh: "沉稳", previewPack: "gemini-live" },
  { id: "Zephyr", name: "Zephyr", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Bright", regionZh: "明亮", previewPack: "gemini-live" },
  { id: "Fenrir", name: "Fenrir", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Excitable", regionZh: "热情", previewPack: "gemini-live" },
  { id: "Leda", name: "Leda", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Youthful", regionZh: "清朗", previewPack: "gemini-live" },
  { id: "Orus", name: "Orus", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Firm", regionZh: "笃定", previewPack: "gemini-live" },
  { id: "Achernar", name: "Achernar", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Soft", regionZh: "柔和", previewPack: "gemini-live" },
  { id: "Achird", name: "Achird", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Friendly", regionZh: "友善", previewPack: "gemini-live" },
  { id: "Algenib", name: "Algenib", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Gravelly", regionZh: "低沉", previewPack: "gemini-live" },
  { id: "Algieba", name: "Algieba", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Smooth", regionZh: "流畅", previewPack: "gemini-live" },
  { id: "Alnilam", name: "Alnilam", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Firm", regionZh: "坚定", previewPack: "gemini-live" },
  { id: "Autonoe", name: "Autonoe", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Bright", regionZh: "明朗", previewPack: "gemini-live" },
  { id: "Callirrhoe", name: "Callirrhoe", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Easy-going", regionZh: "随和", previewPack: "gemini-live" },
  { id: "Despina", name: "Despina", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Smooth", regionZh: "顺滑", previewPack: "gemini-live" },
  { id: "Enceladus", name: "Enceladus", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Breathy", regionZh: "轻柔", previewPack: "gemini-live" },
  { id: "Erinome", name: "Erinome", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Clear", regionZh: "清晰", previewPack: "gemini-live" },
  { id: "Gacrux", name: "Gacrux", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Mature", regionZh: "成熟", previewPack: "gemini-live" },
  { id: "Iapetus", name: "Iapetus", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Clear", regionZh: "清亮", previewPack: "gemini-live" },
  { id: "Laomedeia", name: "Laomedeia", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Upbeat", regionZh: "欢快", previewPack: "gemini-live" },
  { id: "Pulcherrima", name: "Pulcherrima", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Forward", regionZh: "直率", previewPack: "gemini-live" },
  { id: "Rasalgethi", name: "Rasalgethi", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Informative", regionZh: "知性", previewPack: "gemini-live" },
  { id: "Sadachbia", name: "Sadachbia", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Lively", regionZh: "生动", previewPack: "gemini-live" },
  { id: "Sadaltager", name: "Sadaltager", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Knowledgeable", regionZh: "博学", previewPack: "gemini-live" },
  { id: "Schedar", name: "Schedar", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Even", regionZh: "平稳", previewPack: "gemini-live" },
  { id: "Sulafat", name: "Sulafat", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Warm", regionZh: "温暖", previewPack: "gemini-live" },
  { id: "Umbriel", name: "Umbriel", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Easy-going", regionZh: "平和", previewPack: "gemini-live" },
  { id: "Vindemiatrix", name: "Vindemiatrix", gender: "female", language: "Multilingual", languageZh: "多语言", region: "Gentle", regionZh: "温婉", previewPack: "gemini-live" },
  { id: "Zubenelgenubi", name: "Zubenelgenubi", gender: "male", language: "Multilingual", languageZh: "多语言", region: "Casual", regionZh: "自然", previewPack: "gemini-live" },
];

export const MINICPMO_LIVE_VOICES: readonly LiveVoiceCatalogEntry[] = [
  { id: "zh", name: "中文默认", language: "Chinese default", languageZh: "中文默认" },
  { id: "en", name: "英文默认", language: "English default", languageZh: "英文默认" },
];

export const STATIC_GPT_LIVE_PREVIEW_VOICES: ReadonlySet<string> = new Set(GPT_LIVE_VOICES.map((v) => v.id));
export const STATIC_GEMINI_LIVE_PREVIEW_VOICES: ReadonlySet<string> = new Set(
  [GEMINI_LIVE_DUPLEX_DEFAULT_VOICE, ...GEMINI_EXTENDED_ZH_VOICES, ...GEMINI_LIVE_VOICES].map((v) => v.id.toLowerCase()),
);

function parseGptLiveVersion(modelId: string): { major: number; minor: number } | undefined {
  const m = GPT_LIVE_MODEL_RE.exec(modelId.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2] ?? "0") };
}

export function isAdaptedOpenAiLiveModel(modelId: string): boolean {
  const ver = parseGptLiveVersion(modelId);
  return Boolean(ver && ver.major >= 1);
}

export function isAdaptedGeminiLiveModel(modelId: string): boolean {
  const clean = modelId.trim();
  return GEMINI_LIVE_MODEL_RE.test(clean) && !GEMINI_LIVE_UNSUPPORTED_RE.test(clean);
}

export function isAdaptedMiniCpmoLiveModel(modelId: string): boolean {
  return MINICPMO_LIVE_MODEL_RE.test(modelId.trim());
}

export function getLiveModelAdaptation(adapter: ModelProtocolAdapter | undefined, modelId: string): LiveModelAdaptation {
  const clean = modelId.trim();
  if (!clean) return { adapted: false, voiceMode: "catalog", supportsCustomVoice: false };
  if (adapter === "openai-realtime" && isAdaptedOpenAiLiveModel(clean)) {
    return { adapted: true, provider: "openai", voiceMode: "catalog", supportsCustomVoice: true, previewPack: "gpt-live" };
  }
  if ((adapter === "gemini-live" || adapter === "vertex-live") && isAdaptedGeminiLiveModel(clean)) {
    return {
      adapted: true, provider: adapter === "vertex-live" ? "vertex" : "gemini",
      voiceMode: "catalog", supportsCustomVoice: false, previewPack: "gemini-live",
    };
  }
  if (adapter === "minicpmo-realtime" && isAdaptedMiniCpmoLiveModel(clean)) {
    return { adapted: true, provider: "minicpmo", voiceMode: "simple", supportsCustomVoice: false };
  }
  return { adapted: false, voiceMode: "catalog", supportsCustomVoice: false };
}

export function isAdaptedLiveModel(adapter: ModelProtocolAdapter | undefined, modelId: string): boolean {
  return getLiveModelAdaptation(adapter, modelId).adapted;
}

export function adapterForLiveProvider(provider: VoiceLiveProvider | undefined): ModelProtocolAdapter | undefined {
  if (provider === "openai") return "openai-realtime";
  if (provider === "gemini") return "gemini-live";
  if (provider === "vertex") return "vertex-live";
  if (provider === "minicpmo") return "minicpmo-realtime";
  return undefined;
}

export function staticPreviewPackForVoiceAdapter(adapter: ModelProtocolAdapter | undefined, modelId?: string): LiveVoicePreviewPack | undefined {
  if (adapter === "openai-realtime") return !modelId || isAdaptedOpenAiLiveModel(modelId) ? "gpt-live" : undefined;
  if (adapter === "gemini-live" || adapter === "vertex-live") return !modelId || isAdaptedGeminiLiveModel(modelId) ? "gemini-live" : undefined;
  if (adapter === "gemini-tts") return "gemini-live";
  return undefined;
}

export function liveVoiceCatalogForModel(adapter: ModelProtocolAdapter | undefined, modelId?: string): readonly LiveVoiceCatalogEntry[] {
  const clean = modelId?.trim() ?? "";
  if (adapter === "openai-realtime") {
    const ver = clean ? parseGptLiveVersion(clean) : undefined;
    const include12 = Boolean(ver && (ver.major > 1 || (ver.major === 1 && ver.minor >= 2)));
    return include12 ? GPT_LIVE_VOICES : GPT_LIVE_VOICES.filter((v) => !v.minGptLiveMinor || v.minGptLiveMinor < 2);
  }
  if (adapter === "gemini-live") {
    if (/^(?:[^/]+\/)?gemini-live-duplex-/i.test(clean)) {
      return [GEMINI_LIVE_DUPLEX_DEFAULT_VOICE, ...GEMINI_EXTENDED_ZH_VOICES, ...GEMINI_LIVE_VOICES];
    }
    if (clean && GEMINI_EXTENDED_LIVE_MODEL_RE.test(clean)) {
      return [...GEMINI_LIVE_VOICES.slice(0, 2), ...GEMINI_EXTENDED_ZH_VOICES, GEMINI_LIVE_DUPLEX_DEFAULT_VOICE, ...GEMINI_LIVE_VOICES.slice(2)];
    }
    return GEMINI_LIVE_VOICES;
  }
  if (adapter === "vertex-live") return GEMINI_LIVE_VOICES;
  if (adapter === "gemini-tts") {
    const koreFirst = [GEMINI_LIVE_VOICES[1]!, GEMINI_LIVE_VOICES[0]!, ...GEMINI_LIVE_VOICES.slice(2)];
    if (clean && GEMINI_EXTENDED_TTS_MODEL_RE.test(clean)) {
      return [GEMINI_LIVE_VOICES[1]!, GEMINI_LIVE_VOICES[0]!, ...GEMINI_EXTENDED_ZH_VOICES, GEMINI_LIVE_DUPLEX_DEFAULT_VOICE, ...GEMINI_LIVE_VOICES.slice(2)];
    }
    return koreFirst;
  }
  if (adapter === "minicpmo-realtime") return MINICPMO_LIVE_VOICES;
  return [];
}

export function findLiveVoiceEntry(adapter: ModelProtocolAdapter | undefined, modelId: string | undefined, voiceId: string): LiveVoiceCatalogEntry | undefined {
  const clean = voiceId.trim();
  if (!clean) return undefined;
  const catalog = liveVoiceCatalogForModel(adapter, modelId);
  return catalog.find((v) => v.id === clean) ?? catalog.find((v) => v.id.toLowerCase() === clean.toLowerCase());
}

export function isOpenAiCustomVoiceId(voice: string): boolean {
  return OPENAI_CUSTOM_VOICE_ID_RE.test(voice.trim());
}

export function isValidLiveVoiceToken(voice: string): boolean {
  return LIVE_VOICE_TOKEN_RE.test(voice.trim());
}

/**
 * OpenAI GPT-Live expects built-in voice names as strings ("marin")
 * and created custom voices ("voice_...") as `{ id: "voice_..." }`.
 */
export function openAiLiveVoiceWireValue(voice: string): string | { id: string } {
  const clean = voice.trim();
  return isOpenAiCustomVoiceId(clean) ? { id: clean } : clean;
}

export function hasStaticLiveVoicePreview(adapter: ModelProtocolAdapter | undefined, modelId: string | undefined, voiceId: string): boolean {
  const clean = voiceId.trim().toLowerCase();
  if (!clean) return false;
  const pack = staticPreviewPackForVoiceAdapter(adapter, modelId);
  if (pack === "gpt-live") return STATIC_GPT_LIVE_PREVIEW_VOICES.has(clean);
  if (pack === "gemini-live") return STATIC_GEMINI_LIVE_PREVIEW_VOICES.has(clean);
  return false;
}
