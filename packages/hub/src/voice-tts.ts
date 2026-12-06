import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ModelProtocolAdapter, VoiceSpeed, VoiceTtsProvider } from "@kulo/protocol";
import { isRecord } from "./core/validation.js";
import { serviceApiFetch } from "./web-content.js";

export const VOICE_TTS_ORIGINS: Readonly<Record<VoiceTtsProvider, string>> = {
  "minimax-cn": "https://api.minimax.cn",
  "minimax-global": "https://api.minimax.io",
  gemini: "https://generativelanguage.googleapis.com",
  openai: "https://api.openai.com",
  "fish-audio": "https://api.fish.audio",
};
export const MAX_VOICE_TTS_TEXT = 8_000;
export const MAX_VOICE_TTS_RAW_TEXT = 64_000;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_RESPONSE_BYTES = MAX_AUDIO_BYTES * 2 + 1024 * 1024;
const SPEED_RATE: Record<VoiceSpeed, number> = { slow: 0.85, normal: 1, fast: 1.2 };
const GEMINI_STYLE: Record<VoiceSpeed, string> = {
  slow: "Speak slowly and clearly.",
  normal: "Speak at a natural conversational pace.",
  fast: "Speak briskly while keeping clear pronunciation.",
};

export const cloneDoc = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function parseVoiceToken(value: unknown, onInvalid: () => never, maxLen = 300): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLen || /[\x00-\x1f\x7f]/.test(value)) onInvalid();
  return value.trim();
}

export function decodePcm16Base64(value: unknown, maxBytes?: number): Buffer | "format" | "pcm16" {
  const maxLen = maxBytes !== undefined ? Math.ceil(maxBytes / 3) * 4 : Infinity;
  if (typeof value !== "string" || !value || value.length > maxLen || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return "format";
  }
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || (maxBytes !== undefined && bytes.length > maxBytes) || bytes.length % 2 !== 0 || bytes.toString("base64") !== value) {
    return "pcm16";
  }
  return bytes;
}

export interface BundledOpenAIModule {
  default: new (opts: Record<string, unknown>) => {
    audio: {
      speech: { create: (body: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<Response> };
      transcriptions: { create: (body: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<{ text?: unknown }> };
    };
  };
  toFile: (value: Buffer, name: string) => Promise<unknown>;
}

let cachedOpenAI: BundledOpenAIModule | undefined;
export function getBundledOpenAI(): BundledOpenAIModule {
  if (!cachedOpenAI) {
    const piDir = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/@earendil-works/pi-ai"));
    cachedOpenAI = createRequire(path.join(piDir, "package.json"))("openai") as BundledOpenAIModule;
  }
  return cachedOpenAI;
}

export function parseVoiceHttpUrl(raw: string, onInvalid: () => never): { origin: string; baseUrl: string; pathname: string } {
  let u: URL;
  try { u = new URL(raw); } catch { onInvalid(); }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) onInvalid();
  return { origin: u.origin, baseUrl: raw.replace(/\/+$/, ""), pathname: u.pathname.replace(/\/+$/, "") };
}

export function createVoiceTransport(
  fetchFn: typeof globalThis.fetch | undefined,
  signal: AbortSignal,
  maxResponseBytes: number,
  timeoutMs: number,
) {
  return (url: string | URL | Request, init?: RequestInit) => {
    const merged: RequestInit = { ...init, redirect: "error", signal };
    const target = typeof url === "string" || url instanceof URL ? url : url.url;
    return fetchFn ? fetchFn(target, merged) : serviceApiFetch(target, merged, { maxResponseBytes, timeoutMs });
  };
}

export function createOpenAiVoiceClient(
  baseUrl: string,
  apiKey: string,
  transport: ReturnType<typeof createVoiceTransport>,
  pathname: string,
) {
  const normalizedBase = /\/v\d+(?:beta\d*)?$/.test(pathname) ? baseUrl : `${baseUrl}/v1`;
  const mod = getBundledOpenAI();
  return { client: new mod.default({ apiKey, baseURL: normalizedBase, maxRetries: 0, fetch: transport }), toFile: mod.toFile };
}

export class VoiceTtsError extends Error {
  constructor(readonly code: string, message: string, readonly status = 502) { super(message); this.name = "VoiceTtsError"; }
}
export interface VoiceSynthesisConfig {
  provider: VoiceTtsProvider;
  protocolAdapter?: Extract<ModelProtocolAdapter, "openai-speech" | "minimax-t2a" | "gemini-tts" | "fish-tts">;
  baseUrl?: string; modelId: string; voice: string; speed: VoiceSpeed;
}
export interface VoiceSynthesisOptions { fetch?: typeof globalThis.fetch; signal?: AbortSignal; timeoutMs?: number }
export interface VoiceSynthesisOutput { bytes: Buffer; mimeType: "audio/wav" | "audio/mpeg" }

function fail(code: string, message: string, status?: number): never { throw new VoiceTtsError(code, message, status); }
const token = (value: unknown, label: string): string => parseVoiceToken(value, () => fail("invalid_voice_tts", `${label}无效。`, 400));

const isValidMp3 = (b: Buffer) => b.length >= 4 && (b.toString("ascii", 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0));
const isValidWav = (b: Buffer) => b.length >= 44 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WAVE";
function detectAudioOutput(bytes: Buffer): VoiceSynthesisOutput {
  if (isValidWav(bytes)) return { bytes, mimeType: "audio/wav" };
  if (isValidMp3(bytes)) return { bytes, mimeType: "audio/mpeg" };
  fail("voice_tts_invalid_audio", "语音服务返回的音频格式无效。");
}

function decodeAudioBytes(value: unknown, kind: "mp3" | "wav"): Buffer {
  const maxLen = kind === "mp3" ? MAX_AUDIO_BYTES * 2 : Math.ceil(MAX_AUDIO_BYTES / 3) * 4;
  const mod = kind === "mp3" ? 2 : 4;
  const re = kind === "mp3" ? /^[0-9a-f]+$/i : /^[A-Za-z0-9+/]*={0,2}$/;
  if (typeof value !== "string" || !value.length || value.length > maxLen || value.length % mod || !re.test(value)) {
    fail("voice_tts_invalid_audio", "语音服务没有返回有效音频。");
  }
  const bytes = Buffer.from(value, kind === "mp3" ? "hex" : "base64");
  if (kind === "mp3") {
    if (!isValidMp3(bytes)) fail("voice_tts_invalid_audio", "语音服务返回的 MP3 无效。");
  } else if (bytes.length > MAX_AUDIO_BYTES || bytes.toString("base64") !== value || !isValidWav(bytes)) {
    fail("voice_tts_invalid_audio", "语音服务返回的 WAV 无效。");
  }
  return bytes;
}

async function readBoundedStream(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    fail("voice_tts_response_too_large", "合成语音超过大小限制。");
  }
  if (!response.body) fail("voice_tts_empty_response", "语音服务没有返回内容。");
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if ((total += value.byteLength) > maxBytes) fail("voice_tts_response_too_large", "合成语音超过大小限制。");
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
  return Buffer.concat(chunks);
}

function mapHttpError(status: number, extraFish = false): never {
  if (status === 401 || status === 403) fail("voice_tts_provider_error", "语音合成认证失败，请检查 API Key。");
  if (extraFish && status === 402) fail("voice_tts_provider_error", "语音合成额度不足，请检查账户余额或切换至免费模型。");
  if (extraFish && status === 429) fail("voice_tts_provider_error", "语音合成请求过多，请稍后重试。");
  fail("voice_tts_provider_error", `语音合成服务返回 HTTP ${status}。`);
}

function rethrowTransport(err: unknown, options: VoiceSynthesisOptions, signal: AbortSignal, stream = false): never {
  if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
  if (err instanceof VoiceTtsError) throw err;
  fail(
    signal.aborted ? "voice_tts_timeout" : "voice_tts_connection_failed",
    signal.aborted ? "语音合成超时，请重试。" : stream ? "语音合成传输中断，请重试。" : "无法连接语音合成服务，请重试。",
  );
}

export async function synthesizeVoice(
  config: VoiceSynthesisConfig, apiKey: string, rawText: string, options: VoiceSynthesisOptions = {},
): Promise<VoiceSynthesisOutput> {
  if (typeof config.provider !== "string" || !Object.hasOwn(VOICE_TTS_ORIGINS, config.provider)) {
    fail("invalid_voice_tts", "请选择支持的语音合成服务。", 400);
  }
  if (typeof rawText !== "string" || !rawText.trim() || rawText.length > MAX_VOICE_TTS_TEXT || /\x00/.test(rawText)) {
    fail("invalid_voice_tts_text", `朗读内容应为 1 至 ${MAX_VOICE_TTS_TEXT} 个字符。`, 400);
  }
  const text = rawText.trim(), model = token(config.modelId, "语音模型"), voice = token(config.voice, "音色");
  if (!["slow", "normal", "fast"].includes(config.speed)) fail("invalid_voice_tts", "请选择有效语速。", 400);
  if (typeof apiKey !== "string" || !apiKey.trim() || apiKey.length > 16_384 || /[\x00-\x1f\x7f]/.test(apiKey)) {
    fail("voice_tts_missing_credential", "请先配置语音合成 API Key。", 409);
  }
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs ?? 60_000)]);
  signal.throwIfAborted();
  const badUrl = (): never => fail("invalid_voice_tts", "语音服务地址无效。", 400);
  const adapter = config.protocolAdapter ?? (
    config.provider === "openai" ? "openai-speech" : config.provider === "gemini" ? "gemini-tts"
      : config.provider === "fish-audio" ? "fish-tts" : "minimax-t2a"
  );
  const transport = createVoiceTransport(options.fetch, signal, MAX_RESPONSE_BYTES, options.timeoutMs ?? 90_000);

  if (adapter === "openai-speech") {
    const resolved = config.baseUrl
      ? parseVoiceHttpUrl(config.baseUrl, badUrl)
      : { origin: VOICE_TTS_ORIGINS.openai, baseUrl: `${VOICE_TTS_ORIGINS.openai}/v1`, pathname: "/v1" };
    const { client } = createOpenAiVoiceClient(resolved.baseUrl, apiKey, transport, resolved.pathname);
    let res: Response;
    try {
      res = await client.audio.speech.create({ model, voice, input: text, response_format: "mp3", speed: SPEED_RATE[config.speed] }, { signal });
    } catch (err) {
      if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
      const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : undefined;
      if (status !== undefined) mapHttpError(status);
      rethrowTransport(err, options, signal);
    }
    return detectAudioOutput(await readBoundedStream(res, MAX_AUDIO_BYTES, signal));
  }

  const origin = config.baseUrl ? parseVoiceHttpUrl(config.baseUrl, badUrl).origin : VOICE_TTS_ORIGINS[config.provider];
  const isFish = adapter === "fish-tts", isGemini = adapter === "gemini-tts";
  const url = `${origin}${isFish ? "/v1/tts" : isGemini ? "/v1beta/interactions" : "/v1/t2a_v2"}`;
  const headers: Record<string, string> = isFish
    ? { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", model }
    : isGemini
      ? { "Content-Type": "application/json", Accept: "application/json", "x-goog-api-key": apiKey, ...(origin !== VOICE_TTS_ORIGINS.gemini ? { Authorization: `Bearer ${apiKey}` } : {}) }
      : { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${apiKey}` };
  const body = isFish ? {
    text, format: "mp3", mp3_bitrate: 128, prosody: { speed: SPEED_RATE[config.speed], volume: 0 },
    ...(voice !== "default" ? { reference_id: voice } : {}),
  } : isGemini ? {
    model: model.replace(/^models\//, ""),
    input: [{ type: "user_input", content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style: GEMINI_STYLE[config.speed] }] }] }],
    response_format: { type: "audio", mime_type: "audio/wav", sample_rate: 24000 },
    generation_config: { speech_config: [{ voice }] }, stream: false,
  } : {
    model, text, stream: false, output_format: "hex", language_boost: "auto",
    voice_setting: { voice_id: voice, speed: config.speed === "slow" ? 0.8 : SPEED_RATE[config.speed], vol: 1, pitch: 0 },
    audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3", channel: 1 },
  };

  let res: Response;
  try { res = await transport(url, { method: "POST", headers, body: JSON.stringify(body) }); }
  catch (err) { rethrowTransport(err, options, signal); }
  if (!res.ok) { await res.body?.cancel(); mapHttpError(res.status, isFish); }

  if (isFish) {
    let bytes: Buffer;
    try { bytes = await readBoundedStream(res, MAX_AUDIO_BYTES, signal); } catch (e) { rethrowTransport(e, options, signal, true); }
    return detectAudioOutput(bytes);
  }

  let value: unknown;
  try {
    const buf = await readBoundedStream(res, MAX_RESPONSE_BYTES, signal);
    try { value = JSON.parse(buf.toString("utf8")) as unknown; } catch { fail("voice_tts_invalid_response", "语音服务返回了无效数据。"); }
  } catch (e) { rethrowTransport(e, options, signal, true); }
  if (!isRecord(value)) fail("voice_tts_invalid_response", "语音服务返回了无效数据。");
  if (!isGemini) {
    if ((isRecord(value.base_resp) ? value.base_resp.status_code : undefined) !== 0) {
      fail("voice_tts_provider_error", "语音合成失败，请检查服务额度和模型配置。");
    }
    return { bytes: decodeAudioBytes(isRecord(value.data) ? value.data.audio : undefined, "mp3"), mimeType: "audio/mpeg" };
  }
  if (value.error) fail("voice_tts_provider_error", "语音合成失败，请检查服务额度和模型配置。");
  const audio = Array.isArray(value.steps)
    ? value.steps.filter(isRecord).filter((s) => s.type === "model_output")
        .flatMap((s) => Array.isArray(s.content) ? s.content.filter(isRecord) : [])
        .filter((c) => c.type === "audio").at(-1)
    : undefined;
  return { bytes: decodeAudioBytes(audio?.data, "wav"), mimeType: "audio/wav" };
}

type SpeechRule = readonly [RegExp, string];
const applyRules = (text: string, rules: readonly SpeechRule[]): string => rules.reduce((acc, [re, rep]) => acc.replace(re, rep), text);

const LATEX_RULES: readonly SpeechRule[] = [
  [/\\text\{([^}]*)\}/g, "$1"], [/\\(?:left|right|big|Big|bigg|Bigg)\b/g, ""],
  [/\\frac\{([^}]*)\}\{([^}]*)\}/g, "$1 除以 $2"], [/\\(?:times|cdot)\b/g, " 乘 "],
  [/\\pm\b/g, " 正负 "], [/\\approx\b/g, " 约等于 "], [/\\leq?\b/g, " 小于等于 "],
  [/\\geq?\b/g, " 大于等于 "], [/\\neq\b/g, " 不等于 "], [/\\[a-zA-Z]+/g, " "], [/[{}^_]/g, " "], [/\s+/g, " "],
];
const BLOCK_RULES: readonly SpeechRule[] = [
  [/```[ \t]*kulo-card[^\n]*\n[\s\S]*?(?:```|$)/gi, "\n这里有一张交互卡片。\n"],
  [/```[ \t]*(?:kulo-diagram|mermaid)[^\n]*\n[\s\S]*?(?:```|$)/gi, "\n这里有一张图表。\n"],
  [/```[^\n]*\n[\s\S]*?(?:```|$)/g, "\n此处省略一段代码。\n"],
  [/\$\$[\s\S]*?\$\$/g, "\n此处省略一段公式。\n"], [/\\\[[\s\S]*?\\\]/g, "\n此处省略一段公式。\n"],
];
const HTML_RULES: readonly SpeechRule[] = [
  [/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " "], [/<br\s*\/?>/gi, "\n"],
  [/<\/?(?:p|div|li|tr|h[1-6]|section|article|details|summary)[^>]*>/gi, "\n"], [/<[^>]+>/g, ""],
];
const INLINE_RULES: readonly SpeechRule[] = [
  [/`([^`\n]+)`/g, "$1"], [/\*\*([^*\n]+)\*\*/g, "$1"], [/__([^_\n]+)__/g, "$1"], [/~~([^~\n]+)~~/g, "$1"],
  [/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1"], [/(?<![\w])_([^_\n]+)_(?![\w])/g, "$1"],
  [/(?<![\w:/])(?:\.\.?\/|\/(?:Users|home|var|etc|opt|tmp|Volumes|Applications|Library|System)\/|(?:packages|src|apps|tests|docs|integrations)\/)(?:[\w.@+-]+\/)*([\w.-]+)\b/g, "$1"],
  [/(?<![\w:/])(?:[\w.-]+\/){2,}([\w.-]+\.[a-zA-Z][a-zA-Z0-9]{0,7})\b/g, "$1"], [/[=*~_-]{4,}/g, " "],
];

export function prepareSpeechText(raw: string, maxChars = MAX_VOICE_TTS_TEXT): string {
  if (!raw || typeof raw !== "string") return "";
  let text = applyRules(raw.replace(/\r\n?/g, "\n"), BLOCK_RULES);
  const cleanLatex = (_m: string, inner: string) => applyRules(inner, LATEX_RULES).trim();
  text = applyRules(
    text.replace(/(?<!\\|\w)\$(?!\s|\d)([^\n$]{1,200}?)(?<!\s)\$(?!\d|\w)/g, cleanLatex)
      .replace(/\\\(([^\n]{1,200}?)\\\)/g, cleanLatex),
    HTML_RULES,
  );
  const tableLines: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (/^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed)) continue;
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.split("|").length >= 3) {
      const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim()).filter(Boolean);
      if (cells.length) tableLines.push(`${cells.join("，")}。`);
    } else tableLines.push(line);
  }
  text = tableLines.join("\n")
    .replace(/!\[([^\]]*)\]\([^)\n]*\)/g, (_m, alt: string) => alt.trim())
    .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, (_m, label: string) => label.trim())
    .replace(/<?https?:\/\/[^\s<>)\]]+>?/gi, "链接");
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    let line = rawLine.trim();
    if (!line || /^(?:[-*_]\s*){3,}$/.test(line)) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) { line = h[1]!.trim(); if (line && !/[。！？.!?：:；;]$/.test(line)) line += "。"; }
    line = line.replace(/^(?:>\s*)+/, "").replace(/^[-*+]\s+\[[ xX]\]\s+/, "").replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, "").trim();
    if (line) lines.push(line);
  }
  text = applyRules(lines.join("\n"), INLINE_RULES)
    .replace(/\n+/g, (_m, offset: number, full: string) => (!full[offset - 1] || /[。！？.!?,，；;：:\s]/.test(full[offset - 1]!)) ? " " : "。")
    .replace(/([。！？.!?])\s*[。！？.!?]+/g, "$1")
    .replace(/[ \t]{2,}/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  if (text.length <= maxChars) return text;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    let acc = "";
    for (const seg of new Intl.Segmenter("zh", { granularity: "sentence" }).segment(text)) {
      if (acc.length + seg.segment.length > maxChars) break;
      acc += seg.segment;
    }
    if (acc.trim()) return acc.trim();
  }
  return text.slice(0, maxChars).trim();
}
