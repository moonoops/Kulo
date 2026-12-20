import { randomUUID } from "node:crypto";
import type { Api, AssistantMessage, Context, ImageContent, Message, Model, Models, ModelsApiStreamOptions, ModelsSimpleStreamOptions, StreamOptions, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { sha256 } from "./capability-helpers.js";
import { asRecord, compact } from "./core/validation.js";
import { extractVideoAudioTrack, extractVideoFallbackFrames, transcodeAudioForModel } from "./media-transcode.js";
import { uploadGeminiFile, uploadOpenAIFile } from "./model-media-upload.js";
import { GOOGLE_APIS } from "./provider-connections.js";
import { MAX_AUDIO_UPLOAD_BYTES, MAX_VIDEO_UPLOAD_BYTES, type KuloUploadStore, type LoadedUpload, type StoredUploadRecord } from "./uploads.js";

export const NATIVE_INLINE_MEDIA_MAX_BYTES = 15 * 1024 * 1024;
export const NATIVE_INLINE_REQUEST_TOTAL_BYTES = 15 * 1024 * 1024;
export const NATIVE_MEDIA_MAX_FILES_PER_REQUEST = 4;

const THINKING_PREFIX = "kulo-thinking:";
const MARKER_START = "<!--kulo-attachments:";
const MARKER_END = "-->";
const CONTEXT_PREFIX = "<!--kulo-attachment-context-->";
const NEGATIVE_CACHE_TTL_MS = 10 * 60_000;
const OPENAI_RESPONSES_APIS = new Set<string>(["openai-responses", "azure-openai-responses", "openai-codex-responses"]);

const GEMINI_AUDIO_MIMES = new Set([
  "audio/wav", "audio/mpeg", "audio/mp3", "audio/aac", "audio/ogg",
  "audio/flac", "audio/aiff", "audio/mp4", "audio/m4a", "audio/webm", "audio/opus",
]);
const GEMINI_VIDEO_MIMES = new Set([
  "video/mp4", "video/webm", "video/quicktime", "video/mpeg", "video/3gpp", "video/x-flv", "video/wmv",
]);
const OPENAI_RESPONSES_AUDIO_MIMES = new Set([
  "audio/wav", "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a", "audio/webm", "audio/ogg", "audio/flac", "audio/aac",
]);
const OPENAI_RESPONSES_VIDEO_MIMES = new Set(["video/mp4", "video/quicktime", "video/webm"]);
const OPENROUTER_AUDIO_FORMATS: Readonly<Record<string, string>> = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a",
  "audio/m4a": "m4a", "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac",
  "audio/aiff": "aiff", "audio/webm": "webm",
};
const OPENAI_COMPLETIONS_DIRECT_FORMATS: Readonly<Record<string, "wav" | "mp3">> = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp3": "mp3",
};
const OPENROUTER_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime", "video/mpeg"]);

export type NativeAudioTransport =
  | { kind: "google-inline"; mimeType: string }
  | { kind: "google-files"; mimeType: string }
  | { kind: "openai-responses-inline"; mimeType: string }
  | { kind: "openai-responses-file"; mimeType: string }
  | { kind: "openai-completions-inline"; format: string }
  | { kind: "openai-completions-transcode"; targetFormat: "mp3" };

export type NativeVideoTransport =
  | { kind: "google-inline"; mimeType: string }
  | { kind: "google-files"; mimeType: string }
  | { kind: "openai-responses-video-file"; mimeType: string }
  | { kind: "openai-completions-video-url"; mimeType: string };

export interface NativeMediaModelsOptions {
  uploads: Pick<KuloUploadStore, "getUpload" | "readUploadBytes">;
  getModalities: (model: Pick<Model<Api>, "provider" | "id" | "api" | "input">) => readonly P.ModelModality[];
  authorizeAttachment?: (assetId: string, conversationId: number | undefined) => Promise<LoadedUpload | null> | LoadedUpload | null;
  resolveUploadApiKey?: (model: Model<Api>) => Promise<string | undefined> | string | undefined;
  transcribeAudioFallback?: (assetId: string, conversationId: number | undefined, signal?: AbortSignal) => Promise<string | undefined>;
  fetch?: typeof fetch;
  ffmpegPath?: string;
}

type StreamOpts = ModelsSimpleStreamOptions | ModelsApiStreamOptions<Api>;
type WirePart = Record<string, unknown>;
type UserPart = TextContent | ImageContent;

interface ExtractedMediaMessage {
  msgIndex: number;
  contextPartIndex: number;
  attachments: Array<{ id: string; kind: "audio" | "video" }>;
}

interface MaterializedAnchor {
  anchor: string;
  parts: WirePart[];
}

const userMessageConversationMap = new WeakMap<object, number>();
const rejectedCapabilityCache = new Map<string, number>();

export function clearNativeMediaRejectionCacheForTest(): void {
  rejectedCapabilityCache.clear();
}

export function createNativeMediaScopeExtension() {
  return defineExtension({
    name: "kulo-native-media-scope",
    hooks: [
      hook(GenerationTask, {
        beforeRequest: (req, runtime) => {
          const cid = Number(runtime.conversationId);
          if (Number.isSafeInteger(cid) && cid >= 1) {
            for (const msg of req.messages) {
              if (msg && msg.role === "user") userMessageConversationMap.set(msg, cid);
            }
          }
          return undefined;
        },
      }),
    ],
  });
}

export function unwrapThinkingModelId(rawId: string): string {
  if (!rawId.startsWith(THINKING_PREFIX)) return rawId;
  try {
    const snap = JSON.parse(Buffer.from(rawId.slice(THINKING_PREFIX.length), "base64url").toString("utf8"));
    if (Array.isArray(snap) && typeof snap[0] === "string" && snap[0].trim()) return snap[0];
  } catch { /* ignore */ }
  return rawId;
}

const normMime = (raw: string) => raw.trim().toLowerCase().split(";")[0]?.trim() ?? "";
const wireAudioMime = (mime: string) => (mime === "audio/mp3" ? "audio/mpeg" : mime === "audio/m4a" ? "audio/mp4" : mime);

function isOpenRouter(model: Pick<Model<Api>, "baseUrl">): boolean {
  try {
    const h = new URL(model.baseUrl).hostname.toLowerCase();
    return h === "openrouter.ai" || h.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

const rejectionKey = (model: Pick<Model<Api>, "provider" | "baseUrl" | "id" | "api">, kind: "audio" | "video") =>
  `${model.provider}\0${model.api}\0${model.baseUrl}\0${unwrapThinkingModelId(model.id)}\0${kind}`;

function isCapabilityRejected(model: Pick<Model<Api>, "provider" | "baseUrl" | "id" | "api">, kind: "audio" | "video"): boolean {
  const key = rejectionKey(model, kind);
  const exp = rejectedCapabilityCache.get(key);
  if (exp === undefined) return false;
  if (exp <= Date.now()) {
    rejectedCapabilityCache.delete(key);
    return false;
  }
  return true;
}

function markCapabilityRejected(model: Pick<Model<Api>, "provider" | "baseUrl" | "id" | "api">, kind: "audio" | "video"): void {
  rejectedCapabilityCache.set(rejectionKey(model, kind), Date.now() + NEGATIVE_CACHE_TTL_MS);
  if (rejectedCapabilityCache.size > 256) {
    const oldest = rejectedCapabilityCache.keys().next().value;
    if (oldest !== undefined) rejectedCapabilityCache.delete(oldest);
  }
}

export function resolveNativeAudioTransport(
  model: Pick<Model<Api>, "provider" | "baseUrl" | "id" | "api">,
  modalities: readonly P.ModelModality[],
  record: Pick<StoredUploadRecord, "kind" | "mimeType" | "size">,
  opts: { ignoreRejectionCache?: boolean } = {},
): NativeAudioTransport | undefined {
  if (record.kind !== "audio" || !modalities.includes("audio")) return undefined;
  if (!opts.ignoreRejectionCache && isCapabilityRejected(model, "audio")) return undefined;
  const mime = normMime(record.mimeType);
  if (model.api === "google-generative-ai") {
    if (!GEMINI_AUDIO_MIMES.has(mime)) return undefined;
    if (record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES) return { kind: "google-inline", mimeType: wireAudioMime(mime) };
    return record.size <= MAX_AUDIO_UPLOAD_BYTES ? { kind: "google-files", mimeType: wireAudioMime(mime) } : undefined;
  }
  if (model.api === "google-vertex") {
    return GEMINI_AUDIO_MIMES.has(mime) && record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES
      ? { kind: "google-inline", mimeType: wireAudioMime(mime) }
      : undefined;
  }
  if (OPENAI_RESPONSES_APIS.has(model.api)) {
    if (!OPENAI_RESPONSES_AUDIO_MIMES.has(mime)) return undefined;
    if (record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES) return { kind: "openai-responses-inline", mimeType: wireAudioMime(mime) };
    return model.api === "openai-responses" && record.size <= MAX_AUDIO_UPLOAD_BYTES
      ? { kind: "openai-responses-file", mimeType: wireAudioMime(mime) }
      : undefined;
  }
  if (model.api === "openai-completions") {
    if (isOpenRouter(model)) {
      const format = OPENROUTER_AUDIO_FORMATS[mime];
      return format && record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES ? { kind: "openai-completions-inline", format } : undefined;
    }
    const direct = OPENAI_COMPLETIONS_DIRECT_FORMATS[mime];
    if (direct && record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES) return { kind: "openai-completions-inline", format: direct };
    return mime.startsWith("audio/") && record.size <= MAX_AUDIO_UPLOAD_BYTES ? { kind: "openai-completions-transcode", targetFormat: "mp3" } : undefined;
  }
  return undefined;
}

export function resolveNativeVideoTransport(
  model: Pick<Model<Api>, "provider" | "baseUrl" | "id" | "api">,
  modalities: readonly P.ModelModality[],
  record: Pick<StoredUploadRecord, "kind" | "mimeType" | "size">,
  opts: { hasFunctionTools?: boolean; ignoreRejectionCache?: boolean } = {},
): NativeVideoTransport | undefined {
  if (record.kind !== "video" || !modalities.includes("video")) return undefined;
  if (!opts.ignoreRejectionCache && isCapabilityRejected(model, "video")) return undefined;
  const mime = normMime(record.mimeType);
  if (model.api === "google-generative-ai") {
    if (!GEMINI_VIDEO_MIMES.has(mime)) return undefined;
    if (record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES) return { kind: "google-inline", mimeType: mime };
    return record.size <= MAX_VIDEO_UPLOAD_BYTES ? { kind: "google-files", mimeType: mime } : undefined;
  }
  if (model.api === "google-vertex") {
    return GEMINI_VIDEO_MIMES.has(mime) && record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES ? { kind: "google-inline", mimeType: mime } : undefined;
  }
  if (model.api === "openai-responses") {
    // OpenAI hosted video_read(execution="server") cannot be combined with client-handoff function tools.
    if (opts.hasFunctionTools || !OPENAI_RESPONSES_VIDEO_MIMES.has(mime) || record.size > MAX_VIDEO_UPLOAD_BYTES) return undefined;
    return { kind: "openai-responses-video-file", mimeType: mime };
  }
  if (model.api === "openai-completions") {
    return OPENROUTER_VIDEO_MIMES.has(mime) && record.size <= NATIVE_INLINE_MEDIA_MAX_BYTES
      ? { kind: "openai-completions-video-url", mimeType: mime }
      : undefined;
  }
  return undefined;
}

export function isRetryableMediaRejection(errorMessage: string | undefined): boolean {
  const msg = (errorMessage ?? "").toLowerCase();
  if (!msg) return false;
  if (/\b(?:401|403|429)\b|unauthorized|forbidden|rate.?limit|quota|insufficient_quota|billing|aborted|cancel/i.test(msg)) {
    return false;
  }
  if (/\b(?:400|413|415|422)\b/.test(msg)) return true;
  return /unsupported|invalid_request|invalid argument|audio|video|media|mime|inline_data|inlinedata|file_data|filedata|input_audio|video_url|video_read|input_video|payload too large|request entity too large|content.?type|modality|cannot process/i.test(msg);
}

/** Detects active client function tools across both Context.tools and pi-durable system tool declarations. */
export function hasActiveFunctionTools(context: Context): boolean {
  const active = new Set<string>((context.tools ?? []).map((t) => t.name));
  for (const msg of context.messages) {
    if (msg.role !== "system") continue;
    for (const removed of msg.toolsRemoved ?? []) active.delete(typeof removed === "string" ? removed : removed.name);
    for (const added of msg.toolsAdded ?? []) active.add(added.name);
  }
  return active.size > 0;
}

/** Only recognizes structured user messages emitted by KuloUploadStore.buildMultimodalContent. */
function extractTrustedMediaMessages(messages: readonly Message[]): ExtractedMediaMessage[] {
  const out: ExtractedMediaMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length < 2) continue;
    const first = msg.content[0];
    if (!first || first.type !== "text" || !first.text.startsWith(MARKER_START)) continue;
    const end = first.text.indexOf(MARKER_END, MARKER_START.length);
    if (end < 0) continue;
    const ctxIdx = msg.content.findIndex((p, idx) => idx > 0 && p.type === "text" && p.text.startsWith(CONTEXT_PREFIX));
    if (ctxIdx < 0) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(first.text.slice(MARKER_START.length, end)); } catch { continue; }
    if (!Array.isArray(parsed)) continue;
    const media: Array<{ id: string; kind: "audio" | "video" }> = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const r = asRecord(item);
      if (!r || typeof r.id !== "string" || seen.has(r.id) || (r.kind !== "audio" && r.kind !== "video")) continue;
      seen.add(r.id);
      media.push({ id: r.id, kind: r.kind });
    }
    if (media.length) out.push({ msgIndex: i, contextPartIndex: ctxIdx, attachments: media });
  }
  return out;
}

function makeWireAudioPart(api: string, mimeType: string, base64: string, format: string): WirePart {
  if (GOOGLE_APIS.has(api)) return { inlineData: { mimeType, data: base64 } };
  if (OPENAI_RESPONSES_APIS.has(api)) return { type: "input_audio", audio_url: `data:${mimeType};base64,${base64}` };
  return { type: "input_audio", input_audio: { data: base64, format } };
}

async function resolveTranscriptFallback(
  loaded: LoadedUpload, cid: number | undefined, config: NativeMediaModelsOptions, signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const saved = loaded.record.transcript?.status !== "failed" ? loaded.record.transcript?.text?.trim() : undefined;
  if (saved || !config.transcribeAudioFallback) return saved || undefined;
  try {
    return (await config.transcribeAudioFallback(loaded.record.id, cid, signal))?.trim() || undefined;
  } catch (err) {
    if (signal?.aborted) throw err;
    return undefined;
  }
}

async function buildAudioFallback(
  loaded: LoadedUpload, contextText: string, cid: number | undefined,
  config: NativeMediaModelsOptions, signal: AbortSignal | undefined, reason: string, allowLiveAsr: boolean,
): Promise<{ userParts: UserPart[]; note: string }> {
  const saved = loaded.record.transcript?.status !== "failed" ? loaded.record.transcript?.text?.trim() : undefined;
  const transcript = saved || (allowLiveAsr ? await resolveTranscriptFallback(loaded, cid, config, signal) : undefined);
  if (!transcript) {
    return { userParts: [], note: `- [音频回退] ${loaded.record.name}：${reason}，且当前未开启或未能完成语音转文本，请勿猜测音频内容。` };
  }
  const alreadyInContext = contextText.includes(`<audio_transcript>\n${transcript}\n</audio_transcript>`)
    || contextText.includes(`<audio_transcript id="${loaded.record.id}">`);
  const userParts: UserPart[] = alreadyInContext
    ? []
    : [{ type: "text", text: `<audio_transcript id="${loaded.record.id}">\n${transcript}\n</audio_transcript>` }];
  return { userParts, note: `- [音频回退] ${loaded.record.name}：${reason}，已回退为语音转文字稿。` };
}

async function buildVideoFallback(
  loaded: LoadedUpload, model: Model<Api>, modalities: readonly P.ModelModality[],
  cid: number | undefined, config: NativeMediaModelsOptions, signal: AbortSignal | undefined,
  reason: string, allowNativeAudioTrack: boolean,
): Promise<{ userParts: UserPart[]; wireParts: WirePart[]; note: string; usedAudioTrack: boolean }> {
  const userParts: UserPart[] = [];
  const wireParts: WirePart[] = [];
  const pieces: string[] = [];
  let usedAudioTrack = false;
  const cacheKey = loaded.record.sha256 || `${loaded.record.id}:${loaded.record.size}`;

  if (modalities.includes("image") || model.input.includes("image")) {
    const extracted = await extractVideoFallbackFrames(loaded.filePath, {
      signal, ffmpegPath: config.ffmpegPath, cacheKey, durationSec: loaded.record.duration,
    });
    if (extracted?.frames.length) {
      const tsList = extracted.frames.map((f) => f.label).join("、");
      pieces.push(`已等间隔抽取 ${extracted.frames.length} 帧关键画面（时间点：${tsList}）`);
      userParts.push({ type: "text", text: `[视频回退关键帧 · ${loaded.record.name} · 时间点：${tsList}]` });
      for (const frame of extracted.frames) {
        userParts.push({ type: "image", mimeType: frame.mimeType, data: frame.bytes.toString("base64") });
      }
    }
  }

  if (allowNativeAudioTrack && modalities.includes("audio") && !isCapabilityRejected(model, "audio")
    && (GOOGLE_APIS.has(model.api) || OPENAI_RESPONSES_APIS.has(model.api) || model.api === "openai-completions")) {
    const track = await extractVideoAudioTrack(loaded.filePath, { signal, ffmpegPath: config.ffmpegPath, cacheKey });
    if (track) {
      wireParts.push(makeWireAudioPart(model.api, track.mimeType, track.bytes.toString("base64"), track.format));
      pieces.push("并已附带视频原声音频轨");
      usedAudioTrack = true;
    }
  }

  if (!usedAudioTrack) {
    const transcript = await resolveTranscriptFallback(loaded, cid, config, signal);
    if (transcript) {
      userParts.push({ type: "text", text: `<video_transcript id="${loaded.record.id}">\n${transcript}\n</video_transcript>` });
      pieces.push("并已附带视频音轨转写文字");
    }
  }

  const note = pieces.length
    ? `- [视频回退] ${loaded.record.name}：${reason}，${pieces.join("，")}（未读取完整连续帧，请基于可见画面与音频/文字如实回答）。`
    : `- [视频回退] ${loaded.record.name}：${reason}，当前无法抽取画面或音轨，仅提供文件路径与元数据。`;
  return { userParts, wireParts, note, usedAudioTrack };
}

async function prepareMediaRequest(
  model: Model<Api>,
  context: Context,
  extracted: readonly ExtractedMediaMessage[],
  options: StreamOpts | undefined,
  config: NativeMediaModelsOptions,
  forceFallback: boolean,
) {
  const modalities = config.getModalities(model);
  const hasFunctionTools = hasActiveFunctionTools(context);
  const prefix = `kulo-native-media:${randomUUID()}:`;
  const anchors = new Map<string, MaterializedAnchor>();
  const usedNativeKinds = new Set<"audio" | "video">();
  let needsVideoReadTool = false;
  let inlineBytesUsed = 0;
  let totalFilesAttached = 0;
  let cachedApiKey: string | null | undefined;
  const getApiKey = async () => {
    if (cachedApiKey !== undefined) return cachedApiKey ?? undefined;
    cachedApiKey = (options?.apiKey || (await config.resolveUploadApiKey?.(model)))?.trim() || null;
    return cachedApiKey ?? undefined;
  };

  const perMessageParts = new Map<number, UserPart[]>();
  const perMessageNotes = new Map<number, string[]>();
  const latestMediaMsgIdx = extracted.at(-1)?.msgIndex ?? -1;
  const appendPart = (idx: number, parts: readonly UserPart[]) => {
    if (parts.length) perMessageParts.set(idx, [...(perMessageParts.get(idx) ?? []), ...parts]);
  };
  const appendNote = (idx: number, note: string) => perMessageNotes.set(idx, [...(perMessageNotes.get(idx) ?? []), note]);
  const appendWire = (idx: number, parts: WirePart[], kind?: "audio" | "video", videoReadTool = false) => {
    const anchor = `${prefix}${anchors.size}`;
    anchors.set(anchor, { anchor, parts });
    if (kind) usedNativeKinds.add(kind);
    if (videoReadTool) needsVideoReadTool = true;
    appendPart(idx, [{ type: "text", text: anchor }]);
  };

  const materializeNative = async (
    loaded: LoadedUpload,
    plan: NativeAudioTransport | NativeVideoTransport,
    msgIdx: number,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const r = loaded.record;
    const isAudio = r.kind === "audio";
    const mediaKind: "audio" | "video" = isAudio ? "audio" : "video";
    const label = isAudio ? "原生音频" : "原生视频";
    const verb = isAudio ? "直接听取解析内容" : "直接观看与听取解析内容";
    try {
      if (plan.kind === "google-inline" || plan.kind === "openai-responses-inline"
        || plan.kind === "openai-completions-inline" || plan.kind === "openai-completions-video-url") {
        if (inlineBytesUsed + r.size > NATIVE_INLINE_REQUEST_TOTAL_BYTES) return { ok: false, reason: "本轮媒体总大小超出内联上限" };
        const bytes = config.uploads.readUploadBytes(loaded);
        const b64 = bytes.toString("base64");
        inlineBytesUsed += bytes.byteLength;
        totalFilesAttached++;
        const wire: WirePart = plan.kind === "google-inline" ? { inlineData: { mimeType: plan.mimeType, data: b64 } }
          : plan.kind === "openai-responses-inline" ? { type: "input_audio", audio_url: `data:${plan.mimeType};base64,${b64}` }
          : plan.kind === "openai-completions-inline" ? { type: "input_audio", input_audio: { data: b64, format: plan.format } }
          : { type: "video_url", video_url: { url: `data:${plan.mimeType};base64,${b64}` } };
        appendWire(msgIdx, [wire], mediaKind);
        appendNote(msgIdx, `- [${label}] ${r.name}：已直接附带原${isAudio ? "音频" : "视频"}文件，请${verb}。`);
        return { ok: true };
      }
      if (plan.kind === "openai-completions-transcode") {
        const tx = await transcodeAudioForModel(loaded.filePath, plan.targetFormat, {
          signal: options?.signal, ffmpegPath: config.ffmpegPath, cacheKey: r.sha256 || `${r.id}:${r.size}`,
          maxBytes: Math.max(0, NATIVE_INLINE_REQUEST_TOTAL_BYTES - inlineBytesUsed),
        });
        if (!tx) return { ok: false, reason: "音频格式转换不可用或超出大小上限" };
        inlineBytesUsed += tx.bytes.byteLength;
        totalFilesAttached++;
        appendWire(msgIdx, [{ type: "input_audio", input_audio: { data: tx.bytes.toString("base64"), format: tx.format } }], "audio");
        appendNote(msgIdx, `- [原生音频] ${r.name}：已附带音频输入（转码为 ${tx.format}），请直接听取解析内容。`);
        return { ok: true };
      }
      const apiKey = await getApiKey();
      if (!apiKey) return { ok: false, reason: "缺少可用于 Files API 上传的凭证" };
      const bytes = config.uploads.readUploadBytes(loaded);
      const digest = r.sha256 || sha256(bytes);
      if (plan.kind === "google-files") {
        const up = await uploadGeminiFile({
          baseUrl: model.baseUrl, apiKey, bytes, mimeType: plan.mimeType, fileName: r.name, sha256: digest,
          fetch: config.fetch, signal: options?.signal,
        });
        totalFilesAttached++;
        appendWire(msgIdx, [{ fileData: { mimeType: up.mimeType, fileUri: up.fileUri } }], mediaKind);
        appendNote(msgIdx, `- [${label}] ${r.name}：已通过 Files API 直接附带原${isAudio ? "音频" : "视频"}文件，请${verb}。`);
        return { ok: true };
      }
      const up = await uploadOpenAIFile({
        baseUrl: model.baseUrl, apiKey, bytes, mimeType: plan.mimeType, fileName: r.name, sha256: digest,
        fetch: config.fetch, signal: options?.signal,
      });
      totalFilesAttached++;
      if (plan.kind === "openai-responses-file") {
        appendWire(msgIdx, [{ type: "input_audio", file_id: up.fileId }], "audio");
        appendNote(msgIdx, `- [原生音频] ${r.name}：已通过 Files API 直接附带原音频文件，请直接听取解析内容。`);
      } else {
        appendWire(msgIdx, [{ type: "input_video_reference", execution: "server", file_id: up.fileId }], "video", true);
        appendNote(msgIdx, `- [原生视频] ${r.name}：已通过 Files API 与 video_read 直接附带原视频文件，请直接解析视频内容。`);
      }
      return { ok: true };
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      return { ok: false, reason: isAudio ? "原音频上传或读取失败" : "原视频上传或读取失败" };
    }
  };

  // Prioritize newest user messages first within per-request byte and file budgets.
  for (let ei = extracted.length - 1; ei >= 0; ei--) {
    const entry = extracted[ei]!;
    const msg = context.messages[entry.msgIndex] as UserMessage;
    const cid = userMessageConversationMap.get(msg);
    const contextText = (msg.content[entry.contextPartIndex] as TextContent | undefined)?.text ?? "";
    const isLatestMediaMsg = entry.msgIndex === latestMediaMsgIdx;

    for (const att of entry.attachments) {
      options?.signal?.throwIfAborted();
      const loaded = config.authorizeAttachment
        ? await config.authorizeAttachment(att.id, cid)
        : config.uploads.getUpload(att.id);
      if (!loaded || loaded.record.internalOnly || (loaded.record.kind !== "audio" && loaded.record.kind !== "video")) continue;
      const r = loaded.record;
      const underLimit = totalFilesAttached < NATIVE_MEDIA_MAX_FILES_PER_REQUEST;
      const plan = forceFallback || !underLimit ? undefined
        : r.kind === "audio" ? resolveNativeAudioTransport(model, modalities, r)
          : resolveNativeVideoTransport(model, modalities, r, { hasFunctionTools });
      let fallbackReason: string | undefined;
      if (plan) {
        const res = await materializeNative(loaded, plan, entry.msgIndex);
        if (res.ok) continue;
        fallbackReason = res.reason;
      } else if (r.kind === "audio") {
        fallbackReason = forceFallback ? "上游接口拒绝了原音频直传" : !modalities.includes("audio") ? "当前模型不支持原生音频输入" : "当前接口或音频规格不支持原音频直传";
      } else {
        fallbackReason = forceFallback ? "上游接口拒绝了原视频直传"
          : !modalities.includes("video") ? "当前模型不支持原生视频输入"
          : model.api === "openai-responses" && hasFunctionTools ? "当前 Responses 工具会话不支持托管 video_read 直传"
          : "当前接口或视频规格不支持原视频直传";
      }

      if (!isLatestMediaMsg && !forceFallback) continue;
      if (r.kind === "audio") {
        // Only run active fallback when native audio was expected/attempted; non-audio models already
        // went through hub-chat-pipeline's pre-submission ASR (or intentionally kept audio as a reference).
        if (!forceFallback && !modalities.includes("audio")) continue;
        const fb = await buildAudioFallback(loaded, contextText, cid, config, options?.signal, fallbackReason, true);
        appendPart(entry.msgIndex, fb.userParts);
        appendNote(entry.msgIndex, fb.note);
      } else {
        const fb = await buildVideoFallback(loaded, model, modalities, cid, config, options?.signal, fallbackReason, !forceFallback);
        appendPart(entry.msgIndex, fb.userParts);
        if (fb.wireParts.length) appendWire(entry.msgIndex, fb.wireParts, fb.usedAudioTrack ? "audio" : undefined);
        appendNote(entry.msgIndex, fb.note);
      }
    }
  }

  if (!perMessageParts.size && !perMessageNotes.size) {
    return { context, anchors, usedNativeKinds, needsVideoReadTool };
  }

  const entryByMsg = new Map(extracted.map((e) => [e.msgIndex, e]));
  const messages = context.messages.map((msg, idx) => {
    const notes = perMessageNotes.get(idx);
    const extraParts = perMessageParts.get(idx);
    if (!notes?.length && !extraParts?.length) return msg;
    const userMsg = msg as UserMessage;
    const origParts = [...(userMsg.content as UserPart[])];
    const ctxIdx = entryByMsg.get(idx)?.contextPartIndex;
    if (notes?.length && ctxIdx !== undefined && origParts[ctxIdx]?.type === "text") {
      origParts[ctxIdx] = {
        type: "text",
        text: `${(origParts[ctxIdx] as TextContent).text}\n<kulo_media_delivery>\n${notes.join("\n")}\n</kulo_media_delivery>`,
      };
    }
    if (extraParts?.length) origParts.push(...extraParts);
    return { ...userMsg, content: origParts };
  });

  return { context: { ...context, messages }, anchors, usedNativeKinds, needsVideoReadTool };
}

function replaceAnchorsInList(items: unknown[], anchors: ReadonlyMap<string, MaterializedAnchor>): { items: unknown[]; replaced: number } {
  let replaced = 0;
  const out: unknown[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    const text = rec && typeof rec.text === "string" && (rec.type === undefined || rec.type === "text" || rec.type === "input_text")
      ? rec.text : undefined;
    const hit = text !== undefined ? anchors.get(text) : undefined;
    if (hit) {
      out.push(...hit.parts);
      replaced++;
    } else {
      out.push(item);
    }
  }
  return { items: out, replaced };
}

export function injectNativeMediaIntoPayload(
  payload: unknown,
  model: Model<Api>,
  anchors: ReadonlyMap<string, MaterializedAnchor>,
  needsVideoReadTool: boolean,
): unknown {
  if (!anchors.size) return payload;
  const body = asRecord(payload);
  if (!body) throw new Error("媒体注入请求格式无效。");
  let totalReplaced = 0;
  let nextBody: Record<string, unknown> = body;

  const rewriteEntries = (list: unknown[], contentKey: "parts" | "content") =>
    list.map((entry) => {
      const rec = asRecord(entry);
      if (!rec || rec.role !== "user" || !Array.isArray(rec[contentKey])) return entry;
      const res = replaceAnchorsInList(rec[contentKey] as unknown[], anchors);
      totalReplaced += res.replaced;
      return res.replaced ? { ...rec, [contentKey]: res.items } : entry;
    });

  if (GOOGLE_APIS.has(model.api) && Array.isArray(body.contents)) {
    nextBody = { ...body, contents: rewriteEntries(body.contents, "parts") };
  } else if (OPENAI_RESPONSES_APIS.has(model.api) && Array.isArray(body.input)) {
    nextBody = { ...body, input: rewriteEntries(body.input, "content") };
    if (needsVideoReadTool) {
      const tools = Array.isArray(nextBody.tools) ? [...nextBody.tools] : [];
      if (!tools.some((t) => asRecord(t)?.type === "video_read")) tools.push({ type: "video_read", execution: "server" });
      nextBody = { ...nextBody, tools };
    }
  } else if (Array.isArray(body.messages)) {
    nextBody = { ...body, messages: rewriteEntries(body.messages, "content") };
  }

  if (totalReplaced !== anchors.size) throw new Error("媒体附件未能完整注入当前模型请求。");
  return nextBody;
}

const failureMessage = (model: Model<Api>, error: unknown, aborted = false): AssistantMessage => ({
  role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
  stopReason: aborted ? "aborted" : "error",
  errorMessage: error instanceof Error ? error.message : "多模态媒体请求失败。",
  timestamp: Date.now(),
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

function mediaStream(
  models: Models, method: "stream" | "streamSimple", model: Model<Api>, context: Context,
  extracted: readonly ExtractedMediaMessage[], options: StreamOpts | undefined, config: NativeMediaModelsOptions,
): AssistantMessageEventStream {
  const out = new AssistantMessageEventStream();
  const finish = (msg: AssistantMessage) => {
    out.push(msg.stopReason === "error" || msg.stopReason === "aborted"
      ? { type: "error", reason: msg.stopReason, error: msg }
      : { type: "done", reason: msg.stopReason as "stop" | "length" | "toolUse" | "deferred", message: msg });
    out.end(msg);
  };

  void (async () => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        options?.signal?.throwIfAborted();
        const forceFallback = attempt > 0;
        const prepared = await prepareMediaRequest(model, context, extracted, options, config, forceFallback);
        const reqOpts: StreamOptions = {
          ...options,
          ...(prepared.anchors.size ? {
            onPayload: async (value, chosen) => {
              const base = (await options?.onPayload?.(value, chosen)) ?? value;
              return injectNativeMediaIntoPayload(base, chosen, prepared.anchors, prepared.needsVideoReadTool);
            },
          } : {}),
        };
        const upstream = method === "streamSimple"
          ? models.streamSimple(model, prepared.context, reqOpts as ModelsSimpleStreamOptions)
          : models.stream(model, prepared.context, reqOpts as ModelsApiStreamOptions<Api>);

        let deferredStart: Extract<Parameters<typeof out.push>[0], { type: "start" }> | undefined;
        let emittedOutput = false;
        let retryWithFallback = false;
        let finalMsg: AssistantMessage | undefined;

        for await (const ev of upstream) {
          if (ev.type === "start") { deferredStart = ev; continue; }
          if (ev.type === "error") {
            if (!forceFallback && !emittedOutput && prepared.usedNativeKinds.size > 0
              && !options?.signal?.aborted && isRetryableMediaRejection(ev.error.errorMessage)) {
              for (const k of prepared.usedNativeKinds) markCapabilityRejected(model, k);
              retryWithFallback = true;
              break;
            }
            if (deferredStart) { out.push(deferredStart); deferredStart = undefined; }
            finalMsg = ev.error;
            break;
          }
          if (ev.type === "done") {
            if (deferredStart) { out.push(deferredStart); deferredStart = undefined; }
            finalMsg = ev.message;
            break;
          }
          if (deferredStart) { out.push(deferredStart); deferredStart = undefined; }
          emittedOutput = true;
          out.push(ev);
        }

        if (retryWithFallback) continue;
        finalMsg ??= await upstream.result();
        return finish(finalMsg);
      }
    } catch (error) {
      finish(failureMessage(model, error, Boolean(options?.signal?.aborted)));
    }
  })();

  return out;
}

export function withNativeMediaModels(models: Models, config: NativeMediaModelsOptions): Models {
  return new Proxy(models, {
    get(target, property) {
      if (property === "stream" || property === "streamSimple" || property === "complete" || property === "completeSimple") {
        return (model: Model<Api>, context: Context, options?: StreamOpts) => {
          const extracted = extractTrustedMediaMessages(context.messages);
          if (!extracted.length) return (target[property] as (...a: unknown[]) => unknown).call(target, model, context, options);
          const method = property === "streamSimple" || property === "completeSimple" ? "streamSimple" : "stream";
          const res = mediaStream(target, method, model, context, extracted, options, config);
          return property === "complete" || property === "completeSimple" ? res.result() : res;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function resolveModelInputModalities(opts: {
  providerId: string;
  modelId: string;
  api?: string;
  fallbackInput?: readonly ("text" | "image")[];
  modelConfig?: Pick<P.ModelGatewayConfig, "baseUrl" | "apiMode" | "defaultProvider" | "defaultModel" | "customProviders" | "subscriptionModels" | "gatewayModels" | "gatewayDisabled">;
  lookupMetadata?: (modelId: string, hints?: { preset?: string; api?: P.CustomProviderApi }) => { inputModalities?: P.ModelModality[] } | undefined;
}): P.ModelModality[] {
  const realId = unwrapThinkingModelId(opts.modelId);
  const mc = opts.modelConfig;
  const customProvider = mc?.customProviders?.find((p) => p.id === opts.providerId);
  const configured = opts.providerId === "kulo-gateway"
    ? mc?.gatewayModels?.find((m) => m.id === realId)
    : customProvider?.models.find((m) => m.id === realId)
      ?? mc?.subscriptionModels?.[opts.providerId]?.find((m) => m.id === realId);
  if (configured?.modalities?.length) return [...configured.modalities];
  const preset = customProvider?.preset ?? (opts.providerId !== "kulo-gateway" ? opts.providerId : undefined);
  const api = (opts.api ?? customProvider?.api ?? (opts.providerId === "kulo-gateway" ? mc?.apiMode : undefined)) as P.CustomProviderApi | undefined;
  const reg = opts.lookupMetadata?.(realId, compact({ preset, api }));
  if (reg?.inputModalities?.length) return [...reg.inputModalities];
  if (configured?.vision === true) return ["text", "image"];
  if (configured?.vision === false) return ["text"];
  return opts.fallbackInput?.includes("image") ? ["text", "image"] : ["text"];
}
