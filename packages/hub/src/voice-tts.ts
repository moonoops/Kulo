import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ModelProtocolAdapter, VoiceSpeed, VoiceTtsProvider } from "@kulo/protocol";
import { isRecord } from "./core/validation.js";
import { serviceApiFetch } from "./web-content.js";

export const VOICE_TTS_ORIGINS: Readonly<Record<VoiceTtsProvider, string>> = {
  "minimax-cn": "https://api.minimax.cn", "minimax-global": "https://api.minimax.io",
  gemini: "https://generativelanguage.googleapis.com", openai: "https://api.openai.com", "fish-audio": "https://api.fish.audio",
};
export const MAX_VOICE_TTS_TEXT = 8_000, MAX_VOICE_TTS_RAW_TEXT = 64_000;
const MAX_AUDIO = 25 * 1024 * 1024, MAX_RES = MAX_AUDIO * 2 + 1024 * 1024;
const SPEED: Record<VoiceSpeed, number> = { slow: 0.85, normal: 1, fast: 1.2 };
const GEMINI_STYLE: Record<VoiceSpeed, string> = {
  slow: "Speak slowly and clearly.", normal: "Speak at a natural conversational pace.", fast: "Speak briskly while keeping clear pronunciation.",
};

export interface BundledOpenAIModule {
  default: new (opts: Record<string, unknown>) => {
    audio: {
      speech: { create: (body: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<Response> };
      transcriptions: { create: (body: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<{ text?: unknown }> };
    };
  };
  toFile: (value: Buffer, name: string) => Promise<unknown>;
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

export const cloneDoc = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
export function parseVoiceToken(val: unknown, onInvalid: () => never, max = 300): string {
  if (typeof val !== "string" || !val.trim() || val.length > max || /[\x00-\x1f\x7f]/.test(val)) onInvalid();
  return val.trim();
}
export function decodePcm16Base64(val: unknown, maxBytes?: number): Buffer | "format" | "pcm16" {
  const maxLen = maxBytes !== undefined ? Math.ceil(maxBytes / 3) * 4 : Infinity;
  if (typeof val !== "string" || !val || val.length > maxLen || val.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(val)) return "format";
  const b = Buffer.from(val, "base64");
  return !b.length || (maxBytes !== undefined && b.length > maxBytes) || b.length % 2 !== 0 || b.toString("base64") !== val ? "pcm16" : b;
}

let cachedOai: BundledOpenAIModule | undefined;
export function getBundledOpenAI(): BundledOpenAIModule {
  if (!cachedOai) {
    const dir = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/@earendil-works/pi-ai"));
    cachedOai = createRequire(path.join(dir, "package.json"))("openai") as BundledOpenAIModule;
  }
  return cachedOai;
}
export function parseVoiceHttpUrl(raw: string, onInvalid: () => never) {
  let u: URL; try { u = new URL(raw); } catch { onInvalid(); }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) onInvalid();
  return { origin: u.origin, baseUrl: raw.replace(/\/+$/, ""), pathname: u.pathname.replace(/\/+$/, "") };
}
export const createVoiceTransport = (fetchFn: typeof globalThis.fetch | undefined, signal: AbortSignal, maxResponseBytes: number, timeoutMs: number) =>
  (url: string | URL | Request, init?: RequestInit) => {
    const merged: RequestInit = { ...init, redirect: "error", signal };
    const target = typeof url === "string" || url instanceof URL ? url : url.url;
    return fetchFn ? fetchFn(target, merged) : serviceApiFetch(target, merged, { maxResponseBytes, timeoutMs });
  };
export function createOpenAiVoiceClient(baseUrl: string, apiKey: string, transport: ReturnType<typeof createVoiceTransport>, pathname: string) {
  const mod = getBundledOpenAI();
  return { client: new mod.default({ apiKey, baseURL: /\/v\d+(?:beta\d*)?$/.test(pathname) ? baseUrl : `${baseUrl}/v1`, maxRetries: 0, fetch: transport }), toFile: mod.toFile };
}

function fail(code: string, msg: string, status?: number): never { throw new VoiceTtsError(code, msg, status); }
const isMp3 = (b: Buffer) => b.length >= 4 && (b.toString("ascii", 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0));
const isWav = (b: Buffer) => b.length >= 44 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WAVE";
function detectAudio(b: Buffer): VoiceSynthesisOutput {
  if (isWav(b)) return { bytes: b, mimeType: "audio/wav" };
  if (isMp3(b)) return { bytes: b, mimeType: "audio/mpeg" };
  fail("voice_tts_invalid_audio", "语音服务返回的音频格式无效。");
}

function decodeEncodedAudio(val: unknown, kind: "mp3" | "wav"): Buffer {
  const hex = kind === "mp3", maxLen = hex ? MAX_AUDIO * 2 : Math.ceil(MAX_AUDIO / 3) * 4;
  if (typeof val !== "string" || !val.length || val.length > maxLen || val.length % (hex ? 2 : 4) || !(hex ? /^[0-9a-f]+$/i : /^[A-Za-z0-9+/]*={0,2}$/).test(val)) {
    fail("voice_tts_invalid_audio", "语音服务没有返回有效音频。");
  }
  const b = Buffer.from(val, hex ? "hex" : "base64");
  if (hex ? !isMp3(b) : (b.length > MAX_AUDIO || b.toString("base64") !== val || !isWav(b))) {
    fail("voice_tts_invalid_audio", `语音服务返回的 ${hex ? "MP3" : "WAV"} 无效。`);
  }
  return b;
}

async function readStream(res: Response, max: number, sig: AbortSignal): Promise<Buffer> {
  if (Number(res.headers.get("content-length")) > max) { await res.body?.cancel(); fail("voice_tts_response_too_large", "合成语音超过大小限制。"); }
  if (!res.body) fail("voice_tts_empty_response", "语音服务没有返回内容。");
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  sig.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      sig.throwIfAborted();
      const { done, value } = await reader.read();
      sig.throwIfAborted();
      if (done) break;
      if ((total += value.byteLength) > max) fail("voice_tts_response_too_large", "合成语音超过大小限制。");
      chunks.push(value);
    }
  } finally { sig.removeEventListener("abort", abort); try { await reader.cancel(); } finally { reader.releaseLock(); } }
  return Buffer.concat(chunks);
}

function mapHttpErr(st: number, fish = false): never {
  if (st === 401 || st === 403) fail("voice_tts_provider_error", "语音合成认证失败，请检查 API Key。");
  if (fish && st === 402) fail("voice_tts_provider_error", "语音合成额度不足，请检查账户余额或切换至免费模型。");
  if (fish && st === 429) fail("voice_tts_provider_error", "语音合成请求过多，请稍后重试。");
  fail("voice_tts_provider_error", `语音合成服务返回 HTTP ${st}。`);
}

function rethrowNet(e: unknown, opts: VoiceSynthesisOptions, sig: AbortSignal, stream = false): never {
  if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
  if (e instanceof VoiceTtsError) throw e;
  fail(sig.aborted ? "voice_tts_timeout" : "voice_tts_connection_failed", sig.aborted ? "语音合成超时，请重试。" : stream ? "语音合成传输中断，请重试。" : "无法连接语音合成服务，请重试。");
}

type HttpTtsCtx = { origin: string; apiKey: string; model: string; voice: string; text: string; speed: VoiceSpeed };
const HTTP_TTS: Record<"fish-tts" | "gemini-tts" | "minimax-t2a", {
  path: string; binary?: boolean;
  headers: (c: HttpTtsCtx) => Record<string, string>;
  body: (c: HttpTtsCtx) => unknown;
  parseJson?: (v: Record<string, unknown>) => VoiceSynthesisOutput;
}> = {
  "fish-tts": {
    path: "/v1/tts", binary: true,
    headers: ({ apiKey, model }) => ({ Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", model }),
    body: ({ text, voice, speed }) => ({ text, format: "mp3", mp3_bitrate: 128, prosody: { speed: SPEED[speed], volume: 0 }, ...(voice !== "default" ? { reference_id: voice } : {}) }),
  },
  "gemini-tts": {
    path: "/v1beta/interactions",
    headers: ({ origin, apiKey }) => ({ "Content-Type": "application/json", Accept: "application/json", "x-goog-api-key": apiKey, ...(origin !== VOICE_TTS_ORIGINS.gemini ? { Authorization: `Bearer ${apiKey}` } : {}) }),
    body: ({ model, text, voice, speed }) => ({
      model: model.replace(/^models\//, ""), stream: false,
      input: [{ type: "user_input", content: [{ type: "text", text, annotations: [{ type: "speech_metadata", style: GEMINI_STYLE[speed] }] }] }],
      response_format: { type: "audio", mime_type: "audio/wav", sample_rate: 24000 }, generation_config: { speech_config: [{ voice }] },
    }),
    parseJson: (v) => {
      if (v.error) fail("voice_tts_provider_error", "语音合成失败，请检查服务额度和模型配置。");
      const audio = Array.isArray(v.steps) ? v.steps.filter(isRecord).filter((s) => s.type === "model_output")
        .flatMap((s) => Array.isArray(s.content) ? s.content.filter(isRecord) : []).filter((c) => c.type === "audio").at(-1) : undefined;
      return { bytes: decodeEncodedAudio(audio?.data, "wav"), mimeType: "audio/wav" };
    },
  },
  "minimax-t2a": {
    path: "/v1/t2a_v2",
    headers: ({ apiKey }) => ({ "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${apiKey}` }),
    body: ({ model, text, voice, speed }) => ({
      model, text, stream: false, output_format: "hex", language_boost: "auto",
      voice_setting: { voice_id: voice, speed: speed === "slow" ? 0.8 : SPEED[speed], vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3", channel: 1 },
    }),
    parseJson: (v) => {
      if ((isRecord(v.base_resp) ? v.base_resp.status_code : undefined) !== 0) fail("voice_tts_provider_error", "语音合成失败，请检查服务额度和模型配置。");
      return { bytes: decodeEncodedAudio(isRecord(v.data) ? v.data.audio : undefined, "mp3"), mimeType: "audio/mpeg" };
    },
  },
};

export async function synthesizeVoice(
  cfg: VoiceSynthesisConfig, apiKey: string, rawText: string, opts: VoiceSynthesisOptions = {},
): Promise<VoiceSynthesisOutput> {
  if (typeof cfg.provider !== "string" || !Object.hasOwn(VOICE_TTS_ORIGINS, cfg.provider)) fail("invalid_voice_tts", "请选择支持的语音合成服务。", 400);
  if (typeof rawText !== "string" || !rawText.trim() || rawText.length > MAX_VOICE_TTS_TEXT || /\x00/.test(rawText)) fail("invalid_voice_tts_text", `朗读内容应为 1 至 ${MAX_VOICE_TTS_TEXT} 个字符。`, 400);
  const text = rawText.trim(), model = parseVoiceToken(cfg.modelId, () => fail("invalid_voice_tts", "语音模型无效。", 400));
  const voice = parseVoiceToken(cfg.voice, () => fail("invalid_voice_tts", "音色无效。", 400));
  if (!["slow", "normal", "fast"].includes(cfg.speed)) fail("invalid_voice_tts", "请选择有效语速。", 400);
  if (typeof apiKey !== "string" || !apiKey.trim() || apiKey.length > 16_384 || /[\x00-\x1f\x7f]/.test(apiKey)) fail("voice_tts_missing_credential", "请先配置语音合成 API Key。", 409);
  const sig = AbortSignal.any([...(opts.signal ? [opts.signal] : []), AbortSignal.timeout(opts.timeoutMs ?? 60_000)]);
  sig.throwIfAborted();
  const badUrl = (): never => fail("invalid_voice_tts", "语音服务地址无效。", 400);
  const adapter = cfg.protocolAdapter ?? (cfg.provider === "openai" ? "openai-speech" : cfg.provider === "gemini" ? "gemini-tts" : cfg.provider === "fish-audio" ? "fish-tts" : "minimax-t2a");
  const transport = createVoiceTransport(opts.fetch, sig, MAX_RES, opts.timeoutMs ?? 90_000);

  if (adapter === "openai-speech") {
    const resolved = cfg.baseUrl ? parseVoiceHttpUrl(cfg.baseUrl, badUrl) : { origin: VOICE_TTS_ORIGINS.openai, baseUrl: `${VOICE_TTS_ORIGINS.openai}/v1`, pathname: "/v1" };
    const { client } = createOpenAiVoiceClient(resolved.baseUrl, apiKey, transport, resolved.pathname);
    let res: Response;
    try { res = await client.audio.speech.create({ model, voice, input: text, response_format: "mp3", speed: SPEED[cfg.speed] }, { signal: sig }); }
    catch (e) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new DOMException("Aborted", "AbortError");
      const st = typeof (e as { status?: unknown })?.status === "number" ? (e as { status: number }).status : undefined;
      if (st !== undefined) mapHttpErr(st);
      rethrowNet(e, opts, sig);
    }
    return detectAudio(await readStream(res, MAX_AUDIO, sig));
  }

  const origin = cfg.baseUrl ? parseVoiceHttpUrl(cfg.baseUrl, badUrl).origin : VOICE_TTS_ORIGINS[cfg.provider];
  const spec = HTTP_TTS[adapter], ctx: HttpTtsCtx = { origin, apiKey, model, voice, text, speed: cfg.speed };
  let res: Response;
  try { res = await transport(`${origin}${spec.path}`, { method: "POST", headers: spec.headers(ctx), body: JSON.stringify(spec.body(ctx)) }); }
  catch (e) { rethrowNet(e, opts, sig); }
  if (!res.ok) { await res.body?.cancel(); mapHttpErr(res.status, adapter === "fish-tts"); }
  let buf: Buffer;
  try { buf = await readStream(res, spec.binary ? MAX_AUDIO : MAX_RES, sig); } catch (e) { rethrowNet(e, opts, sig, true); }
  if (spec.binary) return detectAudio(buf);
  let val: unknown;
  try { val = JSON.parse(buf.toString("utf8")) as unknown; } catch { fail("voice_tts_invalid_response", "语音服务返回了无效数据。"); }
  if (!isRecord(val)) fail("voice_tts_invalid_response", "语音服务返回了无效数据。");
  return spec.parseJson!(val);
}

type Rule = readonly [RegExp, string];
const apply = (s: string, rules: readonly Rule[]) => rules.reduce((a, [re, rep]) => a.replace(re, rep), s);
const LATEX: readonly Rule[] = [
  [/\\text\{([^}]*)\}/g, "$1"], [/\\(?:left|right|big|Big|bigg|Bigg)\b/g, ""], [/\\frac\{([^}]*)\}\{([^}]*)\}/g, "$1 除以 $2"],
  [/\\(?:times|cdot)\b/g, " 乘 "], [/\\pm\b/g, " 正负 "], [/\\approx\b/g, " 约等于 "], [/\\leq?\b/g, " 小于等于 "],
  [/\\geq?\b/g, " 大于等于 "], [/\\neq\b/g, " 不等于 "], [/\\[a-zA-Z]+/g, " "], [/[{}^_]/g, " "], [/\s+/g, " "],
];
const BLOCKS: readonly Rule[] = [
  [/```[ \t]*kulo-card[^\n]*\n[\s\S]*?(?:```|$)/gi, "\n这里有一张交互卡片。\n"],
  [/```[ \t]*(?:kulo-diagram|mermaid)[^\n]*\n[\s\S]*?(?:```|$)/gi, "\n这里有一张图表。\n"],
  [/```[^\n]*\n[\s\S]*?(?:```|$)/g, "\n此处省略一段代码。\n"],
  [/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, "\n此处省略一段公式。\n"],
];
const HTML: readonly Rule[] = [
  [/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " "], [/<br\s*\/?>/gi, "\n"],
  [/<\/?(?:p|div|li|tr|h[1-6]|section|article|details|summary)[^>]*>/gi, "\n"], [/<[^>]+>/g, ""],
];
const INLINE: readonly Rule[] = [
  [/`([^`\n]+)`/g, "$1"], [/\*\*([^*\n]+)\*\*/g, "$1"], [/__([^_\n]+)__/g, "$1"], [/~~([^~\n]+)~~/g, "$1"],
  [/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1"], [/(?<![\w])_([^_\n]+)_(?![\w])/g, "$1"],
  [/(?<![\w:/])(?:\.\.?\/|\/(?:Users|home|var|etc|opt|tmp|Volumes|Applications|Library|System)\/|(?:packages|src|apps|tests|docs|integrations)\/)(?:[\w.@+-]+\/)*([\w.-]+)\b/g, "$1"],
  [/(?<![\w:/])(?:[\w.-]+\/){2,}([\w.-]+\.[a-zA-Z][a-zA-Z0-9]{0,7})\b/g, "$1"], [/[=*~_-]{4,}/g, " "],
];

export function prepareSpeechText(raw: string, maxChars = MAX_VOICE_TTS_TEXT): string {
  if (!raw || typeof raw !== "string") return "";
  const cleanLatex = (_m: string, inner: string) => apply(inner, LATEX).trim();
  let text = apply(apply(raw.replace(/\r\n?/g, "\n"), BLOCKS)
    .replace(/(?<!\\|\w)\$(?!\s|\d)([^\n$]{1,200}?)(?<!\s)\$(?!\d|\w)/g, cleanLatex)
    .replace(/\\\(([^\n]{1,200}?)\\\)/g, cleanLatex), HTML);
  const lines: string[] = [];
  for (const row of text.split("\n")) {
    let line = row.trim();
    if (!line || /^(?:[-*_]\s*){3,}$/.test(line) || /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(line)) continue;
    if (line.startsWith("|") && line.endsWith("|") && line.split("|").length >= 3) {
      const cells = line.slice(1, -1).split("|").map((c) => c.trim()).filter(Boolean);
      line = cells.length ? `${cells.join("，")}。` : "";
    }
    line = line.replace(/!\[([^\]]*)\]\([^)\n]*\)/g, (_m, a: string) => a.trim())
      .replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, (_m, l: string) => l.trim())
      .replace(/<?https?:\/\/[^\s<>)\]]+>?/gi, "链接").trim();
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) { line = h[1]!.trim(); if (line && !/[。！？.!?：:；;]$/.test(line)) line += "。"; }
    line = line.replace(/^(?:>\s*)+/, "").replace(/^[-*+]\s+\[[ xX]\]\s+/, "").replace(/^[-*+]\s+/, "").replace(/^\d+[.)]\s+/, "").trim();
    if (line) lines.push(line);
  }
  text = apply(lines.join("\n"), INLINE)
    .replace(/\n+/g, (_m, off: number, full: string) => (!full[off - 1] || /[。！？.!?,，；;：:\s]/.test(full[off - 1]!)) ? " " : "。")
    .replace(/([。！？.!?])\s*[。！？.!?]+/g, "$1").replace(/[ \t]{2,}/g, " ").trim();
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
