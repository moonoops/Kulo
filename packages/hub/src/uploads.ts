import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImageContent, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { DIAGRAM_LIMITS, isHtmlArtifact, VISION_IMAGE_MIMES, type ChatAttachment } from "@kulo/protocol";
import { isHex64, kset, safeInt, sha256 } from "./capability-helpers.js";
import { writeFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { buildAugmentedHostPath } from "./host-path.js";

export type UploadKind = "image" | "audio" | "video" | "file";
export interface MediaMetadata {
  kind: UploadKind; mimeType: string; width?: number; height?: number;
  duration?: number; metadataStatus: "ready" | "unavailable";
}
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_VIDEO_UPLOAD_BYTES = 250 * 1024 * 1024;
export const MAX_MESSAGE_UPLOAD_BYTES = 300 * 1024 * 1024;
export const MAX_INLINE_TEXT_BYTES = 32 * 1024;
export const MAX_INLINE_TEXT_CHARS = 12_000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 16;
export { VISION_IMAGE_MIMES };
export const MEDIA_UPLOAD_LIMITS = Object.freeze({
  imageBytes: MAX_UPLOAD_BYTES, audioBytes: MAX_AUDIO_UPLOAD_BYTES, videoBytes: MAX_VIDEO_UPLOAD_BYTES,
  fileBytes: MAX_UPLOAD_BYTES, messageBytes: MAX_MESSAGE_UPLOAD_BYTES, maxAttachments: MAX_ATTACHMENTS_PER_MESSAGE,
});
export const uploadByteLimit = (k: UploadKind): number =>
  k === "video" ? MAX_VIDEO_UPLOAD_BYTES : k === "audio" ? MAX_AUDIO_UPLOAD_BYTES : MAX_UPLOAD_BYTES;

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MKV_SIG = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const VP8_SIG = Buffer.from([0x9d, 0x01, 0x2a]);
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const UPLOAD_ID_RE = /^att_[a-z0-9_]{6,48}$/;
const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const PREFIX_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
const MARKER_START = "<!--kulo-attachments:";
const MARKER_END = "-->";
const CONTEXT_PREFIX = "<!--kulo-attachment-context-->";
const FSP = fs.promises;

const EXT_TO_MIME: Record<string, string> = {};
const MIME_TO_EXT: Record<string, string> = {};
for (const g of (
  "image/png:.png image/jpeg:.jpg,.jpeg image/webp:.webp image/gif:.gif image/svg+xml:.svg text/plain:.txt,.log " +
  "text/markdown:.md,.markdown application/json:.json application/x-ndjson:.jsonl text/csv:.csv text/tab-separated-values:.tsv " +
  "text/yaml:.yaml,.yml application/xml:.xml text/html:.html,.htm text/css:.css text/javascript:.js,.mjs text/typescript:.ts,.tsx " +
  "text/x-python:.py text/x-shellscript:.sh application/pdf:.pdf application/zip:.zip text/vtt:.vtt " +
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document:.docx " +
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet:.xlsx " +
  "application/vnd.openxmlformats-officedocument.presentationml.presentation:.pptx " +
  "audio/mpeg:.mp3 audio/wav:.wav audio/mp4:.m4a audio/aac:.aac audio/ogg:.ogg,.opus audio/flac:.flac audio/aiff:.aiff " +
  "video/mp4:.mp4 video/webm:.webm video/quicktime:.mov video/x-matroska:.mkv"
).split(" ")) {
  const [m, exts] = g.split(":");
  const list = exts!.split(",");
  if (!MIME_TO_EXT[m!]) MIME_TO_EXT[m!] = list[0]!;
  for (const e of list) EXT_TO_MIME[e] = m!;
}
const TEXT_MIMES = kset(
  "application/json application/ld+json application/xml application/javascript application/typescript " +
  "application/x-ndjson application/yaml application/x-yaml application/toml image/svg+xml",
);

const posNum = (v: unknown) => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const dims = (w: number, h: number): Pick<MediaMetadata, "width" | "height"> =>
  w > 0 && h > 0 && w <= 100_000 && h <= 100_000 ? { width: w, height: h } : {};
const str240 = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 240;
const statSig = (s: fs.BigIntStats) => `${s.ino}:${s.size}:${s.mtimeNs}`;
const lstatBig = (p: string) => fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
function tryJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch { return undefined; }
}

function jpegDims(b: Buffer) {
  for (let i = 2; i + 4 < b.length;) {
    if (b[i] !== 0xff || b[i + 1] === 0xff) {
      i++;
      continue;
    }
    const m = b[i + 1]!;
    if (m === 0xd9 || m === 0xda) break;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + len + 2 > b.length) break;
    if (JPEG_SOF.has(m) && len >= 7) return dims(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
    i += len + 2;
  }
  return {};
}

/** A declared MIME only describes ordinary files; inline media requires a matching signature. */
export function inspectMediaPrefix(b: Buffer, declaredMime = "application/octet-stream", totalBytes?: number): MediaMetadata {
  const s = (a: number, e: number) => b.toString("ascii", a, e);
  const media = (kind: UploadKind, mimeType: string, extra?: Partial<MediaMetadata>): MediaMetadata =>
    ({ kind, mimeType, metadataStatus: "unavailable", ...extra });
  const img = (mime: string, sz: Pick<MediaMetadata, "width" | "height">) =>
    media("image", mime, { ...sz, metadataStatus: sz.width ? "ready" : "unavailable" });
  const file = (mimeType = declaredMime): MediaMetadata => ({ kind: "file", mimeType, metadataStatus: "ready" });

  if (b.length >= 24 && b.subarray(0, 8).equals(PNG_SIG) && s(12, 16) === "IHDR") return img("image/png", dims(b.readUInt32BE(16), b.readUInt32BE(20)));
  if (b.length >= 10 && /^(GIF87a|GIF89a)$/.test(s(0, 6))) return img("image/gif", dims(b.readUInt16LE(6), b.readUInt16LE(8)));
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return img("image/jpeg", jpegDims(b));
  if (b.length >= 16 && s(0, 4) === "RIFF" && s(8, 12) === "WEBP") {
    const f = s(12, 16);
    const sz = f === "VP8X" && b.length >= 30 ? dims(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1)
      : f === "VP8L" && b.length >= 25 && b[20] === 0x2f ? dims((b.readUInt32LE(21) & 0x3fff) + 1, ((b.readUInt32LE(21) >>> 14) & 0x3fff) + 1)
      : f === "VP8 " && b.length >= 30 && b.subarray(23, 26).equals(VP8_SIG) ? dims(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff) : {};
    return img("image/webp", sz);
  }
  if (b.length >= 12 && s(0, 4) === "RIFF" && s(8, 12) === "WAVE") {
    let rate = 0;
    let dur: number | undefined;
    for (let off = 12; off + 8 <= b.length;) {
      const name = s(off, off + 4);
      const len = b.readUInt32LE(off + 4);
      if (name === "fmt " && len >= 16 && off + 24 <= b.length) rate = b.readUInt32LE(off + 16);
      if (name === "data" && rate > 0 && (totalBytes === undefined || off + 8 + len <= totalBytes)) dur = len / rate;
      if (len > b.length - off - 8) break;
      off += 8 + len + (len & 1);
    }
    return media("audio", "audio/wav", dur && dur > 0 ? { duration: dur, metadataStatus: "ready" } : undefined);
  }
  if (b.length >= 12 && s(0, 4) === "FORM" && (s(8, 12) === "AIFF" || s(8, 12) === "AIFC")) return media("audio", "audio/aiff");
  if (s(0, 4) === "fLaC") return media("audio", "audio/flac");
  if (s(0, 4) === "OggS") return b.includes("theora") ? media("video", "video/ogg") : media("audio", "audio/ogg");
  if (s(0, 3) === "ID3") return media("audio", "audio/mpeg");
  if (b.length >= 4 && b[0] === 0xff && (b[1]! & 0xf6) === 0xf0) return media("audio", "audio/aac");
  if (b.length >= 4 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && (b[1]! & 0x18) !== 0x08 && (b[1]! & 0x06) !== 0) return media("audio", "audio/mpeg");
  if (b.length >= 12 && s(4, 8) === "ftyp") {
    const br = s(8, 12);
    const aud = br === "M4A " || br === "M4B " || br === "M4P ";
    return media(aud ? "audio" : "video", br === "qt  " ? "video/quicktime" : aud ? "audio/mp4" : "video/mp4");
  }
  if (b.length >= 4 && b.subarray(0, 4).equals(MKV_SIG)) {
    const aud = (b.includes("A_OPUS") || b.includes("A_VORBIS")) && !b.includes("V_");
    return media(aud ? "audio" : "video", b.includes("webm") ? (aud ? "audio/webm" : "video/webm") : "video/x-matroska");
  }
  const text = b.toString("utf8", 0, Math.min(b.length, 4096)).trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(text)) return file("image/svg+xml");
  if (/^(?:<!doctype\s+html|<html(?:\s|>))/i.test(text)) return file("text/html");
  return /^(?:image|audio|video)\//.test(declaredMime) ? file("application/octet-stream") : file();
}

/** ffprobe is optional. Its absence or a decode error never fabricates duration or codec support. */
export async function probeMediaFile(filePath: string, basic: MediaMetadata): Promise<MediaMetadata> {
  if (basic.kind === "file" || basic.kind === "image") return basic;
  const args = [
    "-v", "error", "-protocol_whitelist", "file,pipe", "-max_alloc", "16777216", "-analyzeduration", "1000000",
    "-probesize", "1048576", "-show_entries", "stream=codec_type,codec_name,width,height,duration:stream_disposition=attached_pic:format=duration",
    "-of", "json", filePath,
  ];
  const out = await new Promise<string | null>((res) =>
    execFile("ffprobe", args, { timeout: 3000, maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8", env: { ...process.env, PATH: buildAugmentedHostPath() } }, (e, o) => res(e ? null : o)));
  if (out === null) return basic;
  const p = tryJson(out) as { streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string; disposition?: { attached_pic?: number } }>; format?: { duration?: string } } | undefined;
  const vid = p?.streams?.find((st) => st.codec_type === "video" && st.disposition?.attached_pic !== 1);
  const aud = p?.streams?.find((st) => st.codec_type === "audio");
  if (!vid && !aud) return { ...basic, metadataStatus: "unavailable" };
  const kind = vid ? "video" : "audio";
  const mimeType = kind === "audio" && (basic.mimeType === "video/mp4" || basic.mimeType === "video/webm") ? basic.mimeType.replace("video/", "audio/") : basic.mimeType;
  const duration = posNum(p?.format?.duration) ?? posNum(vid?.duration) ?? posNum(aud?.duration);
  return { ...basic, kind, mimeType, ...(vid ? dims(vid.width ?? 0, vid.height ?? 0) : {}), ...compact({ duration }), metadataStatus: "ready" };
}

interface CachedUpload { loaded: LoadedUpload; metaSig: string; fileSig: string }
export interface StoredUploadRecord extends MediaMetadata {
  id: string; name: string; mimeType: string; size: number; fileName: string; createdAt: number;
  version?: 2; sha256?: string; ownerId?: string; referenceScopes?: string[];
  /** Restricts unsent drafts without conferring a read grant. */
  sourceProjectId?: string;
  posterUrl?: string; transcript?: ChatAttachment["transcript"]; captions?: ChatAttachment["captions"];
  presentation?: "voice" | "diagram"; diagramMotion?: "none" | "reveal" | "step";
  recordedDuration?: number; internalOnly?: boolean; internalKind?: "tool-overflow";
}
export interface UploadPresentationInput {
  presentation?: "voice" | "diagram"; diagramMotion?: "none" | "reveal" | "step";
  recordedDuration?: number; width?: number; height?: number;
}
export interface LoadedUpload { record: StoredUploadRecord; filePath: string }
export class UploadError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "UploadError";
  }
}
function failUpload(cond: unknown, msg: string, status = 400): asserts cond {
  if (!cond) throw new UploadError(msg, status);
}

function validatePresentation(i: UploadPresentationInput, res?: { kind: UploadKind; name: string; mimeType: string }) {
  failUpload(i.presentation === undefined || i.presentation === "voice" || i.presentation === "diagram", "无效的附件展示类型");
  failUpload(
    i.recordedDuration === undefined || (i.presentation === "voice" && typeof i.recordedDuration === "number" && Number.isFinite(i.recordedDuration) && i.recordedDuration >= 0 && i.recordedDuration <= 86_400),
    "录音时长必须为 0 到 86400 秒，且仅用于语音消息",
  );
  failUpload(i.diagramMotion === undefined || (i.presentation === "diagram" && ["none", "reveal", "step"].includes(i.diagramMotion)), "图示动效模式无效");
  if (i.presentation === "diagram") {
    failUpload(i.width === undefined || safeInt(i.width, DIAGRAM_LIMITS.minWidth, DIAGRAM_LIMITS.maxWidth), "图示宽度超出有效范围");
    failUpload(i.height === undefined || safeInt(i.height, DIAGRAM_LIMITS.minHeight, DIAGRAM_LIMITS.maxHeight), "图示高度超出有效范围");
  } else if (!res) failUpload(i.width === undefined && i.height === undefined, "仅内联图示允许显式指定尺寸");
  if (res) {
    failUpload(i.presentation !== "voice" || res.kind === "audio", "语音消息必须上传音频文件");
    failUpload(i.presentation !== "diagram" || (res.kind === "file" && isHtmlArtifact(res)), "内联图示必须为受控 HTML 文档");
  }
}

export function sanitizeDisplayFilename(raw?: string): string {
  const base = path.basename((raw ?? "").replace(/[/\\]/g, "/")).replace(/[\x00-\x1f\x7f]/g, "").replace(/[\uD800-\uDFFF]/gu, "\uFFFD").trim();
  return base ? Array.from(base).slice(0, 180).join("") : "attachment";
}

function appendDisplayExtension(stem: string, ext: string): string {
  const maxStem = Math.max(1, 180 - Array.from(ext).length);
  return `${Array.from(stem).slice(0, maxStem).join("").trim() || "attachment"}${ext}`;
}

export function resolvePublishedDisplayName(
  requestedName: string | undefined,
  current: { name: string; mimeType: string; presentation?: "voice" | "diagram" },
): string {
  if (!requestedName?.trim()) return current.name;
  const cleaned = sanitizeDisplayFilename(requestedName);
  if (!cleaned || cleaned === "attachment") return current.name;
  if (current.presentation === "diagram" && !/\.html?$/i.test(cleaned)) {
    return appendDisplayExtension(cleaned, ".html");
  }
  const reqExt = path.extname(cleaned);
  if (reqExt) return cleaned;
  const baseMime = (current.mimeType.split(";")[0] ?? "").trim().toLowerCase();
  const fallbackExt = path.extname(current.name) || MIME_TO_EXT[baseMime] || "";
  return fallbackExt ? appendDisplayExtension(cleaned, fallbackExt) : cleaned;
}

export function resolveGeneratedMediaName(
  outputName: string | undefined, index: number, total: number, format: string,
): string {
  const fallbackExt = format === "jpeg" ? ".jpg" : `.${format}`;
  if (!outputName?.trim()) return `generated-${index + 1}.${format}`;
  const cleaned = sanitizeDisplayFilename(outputName);
  if (!cleaned || cleaned === "attachment") return `generated-${index + 1}.${format}`;
  const ext = path.extname(cleaned) || fallbackExt;
  const stem = path.extname(cleaned) ? cleaned.slice(0, -ext.length).trim() || "image" : cleaned;
  const suffix = total > 1 ? `-${index + 1}${ext}` : ext;
  return appendDisplayExtension(stem, suffix);
}

export const sanitizeDiskFilename = (name: string): string =>
  name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(0, 80) || "file";

export const isTextMime = (m: string) =>
  m.startsWith("text/") || m === "image/svg+xml" ||
  /^application\/(?:json|[^/]+\+json|xml|[^/]+\+xml|javascript|typescript|x-ndjson|(?:x-)?yaml|toml)$/.test(m);

export function normalizeUploadMimeType(rawMime: string | undefined, fileName: string): string {
  const base = ((rawMime ?? "").split(";")[0] ?? "").trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  failUpload(!base || MIME_RE.test(base), "无效的文件类型");
  return base && base !== "application/octet-stream" ? base : (EXT_TO_MIME[path.extname(fileName).toLowerCase()] ?? "application/octet-stream");
}

function createUploadId(idem?: string): string {
  if (idem === undefined) return `att_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
  failUpload(idem.length > 0 && idem.length <= 512, "无效的资源发布标识");
  return `att_pub_${sha256(idem).slice(0, 40)}`;
}

function isValidRecord(r: StoredUploadRecord, id: string): boolean {
  return Boolean(
    r && r.id === id && typeof r.fileName === "string" && path.basename(r.fileName) === r.fileName &&
    typeof r.name === "string" && sanitizeDisplayFilename(r.name) === r.name &&
    typeof r.mimeType === "string" && MIME_RE.test(r.mimeType) && ["image", "audio", "video", "file"].includes(r.kind) &&
    safeInt(r.size, 1) && Number.isFinite(r.createdAt) && r.createdAt >= 0 &&
    (r.sha256 === undefined || isHex64(r.sha256)) &&
    (r.width === undefined || safeInt(r.width, 1, 100_000)) && (r.height === undefined || safeInt(r.height, 1, 100_000)) &&
    (r.duration === undefined || (Number.isFinite(r.duration) && r.duration > 0)) &&
    (r.version !== 2 || r.metadataStatus === "ready" || r.metadataStatus === "unavailable") &&
    (r.ownerId === undefined || str240(r.ownerId)) && (r.internalOnly === undefined || typeof r.internalOnly === "boolean") &&
    (r.sourceProjectId === undefined || str240(r.sourceProjectId)) &&
    (r.internalKind === undefined || r.internalKind === "tool-overflow") &&
    (r.referenceScopes === undefined || (Array.isArray(r.referenceScopes) && r.referenceScopes.every(str240))),
  );
}

type CleanupOptions = { now?: number; incompleteBefore?: number; draftsBefore?: number };
type CleanupModes = { draftsBefore?: number; incompleteBefore?: number; legacyToolOutputs?: boolean };
type UploadMetaIn = {
  name?: string; mimeType?: string; ownerId?: string; idempotencyKey?: string; sourceProjectId?: string;
  internalOnly?: boolean; internalKind?: "tool-overflow"; checkReuse?: (record: StoredUploadRecord) => void;
} & UploadPresentationInput;
type StreamUploadInput = UploadMetaIn & { stream: AsyncIterable<Uint8Array>; signal?: AbortSignal };
type UploadRef = Pick<ChatAttachment, "id"> | string;

export class KuloUploadStore {
  readonly dir: string;
  readonly #active = new Set<string>();
  readonly #pending = new Map<string, { ownerId?: string; result: Promise<ChatAttachment> }>();
  readonly #cache = new Map<string, CachedUpload>();
  #scopes: Readonly<Record<string, readonly string[]>> = {};
  #legacy?: string;
  #onWrite?: () => void;
  #onScopeRevoked?: () => void;
  #revocations = 0;
  #rev = 0;

  constructor(uploadsDir: string) { this.dir = path.resolve(uploadsDir); }
  get revision(): number { return this.#rev; }
  get chatRevocations(): number { return this.#revocations; }
  setOnChatScopeRevoked(hook: () => void): void { this.#onScopeRevoked = hook; }
  setLegacyLocalPrincipal(nodeId: string | undefined): void { this.#legacy = nodeId?.trim() || undefined; }
  setOnWrite(hook: (() => void) | undefined): void { this.#onWrite = hook; }
  setCommittedChatScopes(scopes: Readonly<Record<string, readonly string[]>>): void {
    const revoked = Object.keys(this.#scopes).some(id => this.#scopes[id]!.some(scope => !scopes[id]?.includes(scope)));
    this.#scopes = scopes;
    this.#rev++;
    if (revoked) {
      this.#revocations++;
      this.#onScopeRevoked?.();
    }
  }

  #ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    failUpload(fs.lstatSync(this.dir).isDirectory(), "资源目录不可用", 500);
  }
  #writeRec(r: StoredUploadRecord) {
    writeFileAtomic(path.join(this.dir, `${r.id}.meta.json`), JSON.stringify(r), { mode: 0o600, dirMode: 0o700 });
    this.#cache.delete(r.id);
    this.#rev++;
    this.#onWrite?.();
  }
  #checkSize(size: number, kind: UploadKind) {
    const max = uploadByteLimit(kind);
    failUpload(size <= max, `文件过大（此类型最大支持 ${max / 1048576} MiB）`, 413);
  }
  #target(id: string, rawName?: string, rawMime?: string) {
    const name = sanitizeDisplayFilename(rawName);
    const mimeType = normalizeUploadMimeType(rawMime, name);
    const fileName = `${id}-${sanitizeDiskFilename(name)}`;
    return { name, mimeType, fileName, filePath: path.join(this.dir, fileName), temp: path.join(this.dir, `.${id}.partial`) };
  }
  #buildRec(i: UploadMetaIn & { id: string; name: string; fileName: string; size: number; sha256: string }, meta: MediaMetadata): StoredUploadRecord {
    failUpload(i.ownerId === undefined || str240(i.ownerId), "无效的上传归属");
    failUpload(i.sourceProjectId === undefined || str240(i.sourceProjectId), "上传文件的来源目录无效");
    validatePresentation(i, { kind: meta.kind, name: i.name, mimeType: meta.mimeType });
    const diag = i.presentation === "diagram";
    return {
      ...meta, id: i.id, name: i.name, fileName: i.fileName, size: i.size, sha256: i.sha256, version: 2, createdAt: Date.now(), referenceScopes: [],
      ...compact({
        ownerId: i.ownerId, sourceProjectId: i.sourceProjectId, presentation: i.presentation, recordedDuration: i.presentation === "voice" ? i.recordedDuration : undefined,
        diagramMotion: diag ? i.diagramMotion : undefined, width: diag ? i.width : meta.width, height: diag ? i.height : meta.height,
        internalOnly: i.internalOnly ? true : undefined, internalKind: i.internalKind,
      }),
    };
  }
  #reuse(id: string, { ownerId, checkReuse }: UploadMetaIn) {
    const prev = this.getUpload(id, checkReuse);
    if (!prev) return undefined;
    failUpload(prev.record.ownerId === ownerId, "资源发布归属不匹配", 409);
    return this.toChatAttachment(prev.record);
  }

  saveUpload(input: UploadMetaIn & { bytes: Buffer }): ChatAttachment {
    validatePresentation(input);
    const { bytes } = input;
    failUpload(Buffer.isBuffer(bytes) && bytes.byteLength > 0, "上传文件不能为空");
    this.#ensureDir();
    const id = createUploadId(input.idempotencyKey);
    const reused = input.idempotencyKey ? this.#reuse(id, input) : undefined;
    if (reused) return reused;
    const { name, mimeType, fileName, filePath } = this.#target(id, input.name, input.mimeType);
    const meta = inspectMediaPrefix(bytes.subarray(0, PREFIX_BYTES), mimeType, bytes.length);
    this.#checkSize(bytes.length, meta.kind);
    const rec = this.#buildRec({ ...input, id, name, fileName, size: bytes.length, sha256: sha256(bytes) }, meta);
    writeFileAtomic(filePath, bytes, { mode: 0o600, dirMode: 0o700, fsync: false });
    try {
      this.#writeRec(rec);
      return this.toChatAttachment(rec);
    } catch (err) {
      fs.rmSync(filePath, { force: true });
      throw err;
    }
  }

  async saveUploadStream(input: StreamUploadInput): Promise<ChatAttachment> {
    validatePresentation(input);
    this.#ensureDir();
    const id = createUploadId(input.idempotencyKey);
    const pending = this.#pending.get(id);
    if (pending) {
      failUpload(pending.ownerId === input.ownerId, "资源发布归属不匹配", 409);
      return pending.result;
    }
    const pub = this.#persistStream(input, id);
    if (!input.idempotencyKey) return pub;
    this.#pending.set(id, { ownerId: input.ownerId, result: pub });
    return pub.finally(() => this.#pending.delete(id));
  }

  async #persistStream(input: StreamUploadInput, id: string) {
    const reused = input.idempotencyKey ? this.#reuse(id, input) : undefined;
    if (reused) return reused;
    const { name, mimeType, fileName, filePath, temp } = this.#target(id, input.name, input.mimeType);
    const hash = crypto.createHash("sha256");
    let prefix = Buffer.alloc(0);
    let size = 0;
    let committed = false;
    let closed = false;
    const handle = await FSP.open(temp, "wx", 0o600);
    this.#active.add(id);
    const checkAbort = () => failUpload(!input.signal?.aborted, "上传已取消", 499);
    try {
      checkAbort();
      for await (const chunk of input.stream) {
        checkAbort();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (prefix.length < PREFIX_BYTES) prefix = Buffer.concat([prefix, buf.subarray(0, PREFIX_BYTES - prefix.length)]);
        this.#checkSize(size, inspectMediaPrefix(prefix, mimeType, size).kind);
        hash.update(buf);
        for (let off = 0; off < buf.length;) {
          const { bytesWritten } = await handle.write(buf, off, buf.length - off);
          failUpload(bytesWritten > 0, "资源写入中断", 500);
          off += bytesWritten;
        }
      }
      checkAbort();
      failUpload(size > 0, "上传文件不能为空");
      await handle.sync();
      await handle.close();
      closed = true;
      const meta = await probeMediaFile(temp, inspectMediaPrefix(prefix, mimeType, size));
      checkAbort();
      this.#checkSize(size, meta.kind);
      const rec = this.#buildRec({ ...input, id, name, fileName, size, sha256: hash.digest("hex") }, meta);
      await FSP.rename(temp, filePath);
      committed = true;
      checkAbort();
      this.#writeRec(rec);
      return this.toChatAttachment(rec);
    } catch (err) {
      if (committed) await FSP.rm(filePath, { force: true });
      throw err;
    } finally {
      this.#active.delete(id);
      if (!closed) await handle.close();
      await FSP.rm(temp, { force: true });
    }
  }

  getUpload(id: string, check?: (record: StoredUploadRecord) => void): LoadedUpload | null {
    const chat = this.#scopes[id];
    const withScopes = (record: StoredUploadRecord) => chat?.length
      ? { ...record, referenceScopes: [...new Set([...(record.referenceScopes ?? []), ...chat])] } : record;
    const stored = this.#readStored(id, check && ((r) => check(withScopes(r))));
    if (!stored) return null;
    const record = withScopes(stored.record);
    check?.(record);
    return record === stored.record ? stored : { ...stored, record };
  }

  #statReg(fp: string, msg: string, expectedSize?: number, dropId?: string) {
    const st = lstatBig(fp);
    if (!st || !st.isFile() || (expectedSize !== undefined && st.size !== BigInt(expectedSize))) {
      if (dropId && this.#cache.delete(dropId)) this.#rev++;
      if (!st) return null;
      throw new UploadError(msg, 500);
    }
    return st;
  }

  #withNoFollowFd<T>(fp: string, fn: (fd: number) => T): T {
    const fd = fs.openSync(fp, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      return fn(fd);
    } finally { fs.closeSync(fd); }
  }

  #readStored(id: string, beforeMigration?: (record: StoredUploadRecord) => void): LoadedUpload | null {
    if (!UPLOAD_ID_RE.test(id)) return null;
    const metaPath = path.join(this.dir, `${id}.meta.json`);
    const cached = this.#cache.get(id);
    let metaStat = this.#statReg(metaPath, "资源索引不可用", undefined, cached ? id : undefined);
    if (!metaStat) {
      const dirStat = lstatBig(this.dir);
      failUpload(!dirStat || dirStat.isDirectory(), "资源目录不可用", 500);
      return null;
    }
    if (cached) {
      if (statSig(metaStat) === cached.metaSig) {
        const fsStat = this.#statReg(cached.loaded.filePath, "资源文件不可用", cached.loaded.record.size, id);
        if (!fsStat) return null;
        if (statSig(fsStat) === cached.fileSig) return cached.loaded;
      }
      this.#cache.delete(id);
      this.#rev++;
    }
    const dirStat = lstatBig(this.dir);
    failUpload(!dirStat || dirStat.isDirectory(), "资源目录不可用", 500);
    let parsed = tryJson(fs.readFileSync(metaPath, "utf8")) as StoredUploadRecord | undefined;
    failUpload(parsed && isValidRecord(parsed, id), "资源索引损坏", 500);
    const resolvedFile = path.resolve(this.dir, path.basename(parsed.fileName));
    if (path.dirname(resolvedFile) !== this.dir) return null;
    const stat = this.#statReg(resolvedFile, "资源文件不可用", parsed.size);
    if (!stat) return null;
    const migrated = parsed.version !== 2;
    if (migrated) {
      // Migrating a legacy record reads the file, so authorize its original metadata first.
      beforeMigration?.(parsed);
      const prefix = Buffer.alloc(Math.min(PREFIX_BYTES, Number(stat.size)));
      this.#withNoFollowFd(resolvedFile, (fd) => fs.readSync(fd, prefix, 0, prefix.length, 0));
      parsed = { ...parsed, ...inspectMediaPrefix(prefix, parsed.mimeType, Number(stat.size)), version: 2 };
    }
    try {
      validatePresentation(parsed, { kind: parsed.kind, name: parsed.name, mimeType: parsed.mimeType });
    } catch { throw new UploadError("资源索引损坏", 500); }
    if (migrated) {
      this.#writeRec(parsed);
      metaStat = lstatBig(metaPath) ?? metaStat;
    }
    const loaded: LoadedUpload = { record: parsed, filePath: resolvedFile };
    this.#cache.delete(id);
    this.#cache.set(id, { loaded, metaSig: statSig(metaStat), fileSig: statSig(stat) });
    if (this.#cache.size > 2_048) this.#cache.delete(this.#cache.keys().next().value!);
    return loaded;
  }

  readUploadBytes(loaded: LoadedUpload): Buffer {
    return this.#withNoFollowFd(loaded.filePath, (fd) => {
      const stat = fs.fstatSync(fd);
      failUpload(stat.isFile() && stat.size === loaded.record.size, "资源文件不可用", 500);
      return fs.readFileSync(fd);
    });
  }

  toChatAttachment(r: StoredUploadRecord): ChatAttachment {
    return compact({
      id: r.id, name: r.name, mimeType: r.mimeType, size: r.size, kind: r.kind,
      url: `/api/uploads/${encodeURIComponent(r.id)}`, metadataStatus: r.metadataStatus,
      width: r.width, height: r.height, duration: r.duration, presentation: r.presentation,
      diagramMotion: r.diagramMotion, recordedDuration: r.recordedDuration,
      posterUrl: r.posterUrl, transcript: r.transcript, captions: r.captions,
    });
  }

  renameUpload(id: string, requestedName: string): ChatAttachment {
    const loaded = this.#readStored(id);
    failUpload(loaded, "附件不存在", 404);
    const nextName = resolvePublishedDisplayName(requestedName, loaded.record);
    if (nextName === loaded.record.name) return this.toChatAttachment(loaded.record);
    const rec = { ...loaded.record, name: nextName };
    validatePresentation(rec, { kind: rec.kind, name: rec.name, mimeType: rec.mimeType });
    this.#writeRec(rec);
    return this.toChatAttachment(rec);
  }

  saveTranscript(id: string, transcript: NonNullable<ChatAttachment["transcript"]>): ChatAttachment {
    const loaded = this.#readStored(id);
    failUpload(loaded && loaded.record.kind === "audio", "语音资源不存在", 404);
    failUpload(typeof transcript.text === "string" && transcript.text.trim().length > 0 && transcript.text.length <= 200_000, "语音文字无效");
    const rec = { ...loaded.record, transcript: { text: transcript.text, status: "ready" as const } };
    this.#writeRec(rec);
    return this.toChatAttachment(rec);
  }

  isUploadOwner(r: Pick<StoredUploadRecord, "ownerId">, principalId: string): boolean {
    return Boolean(principalId && (r.ownerId === undefined || r.ownerId === principalId || (r.ownerId === "local" && this.#legacy && principalId === this.#legacy)));
  }
  canReadUpload(id: string, principalId: string, canReadScope: (s: string) => boolean = () => true): boolean {
    const loaded = this.getUpload(id);
    return Boolean(loaded && principalId && (this.isUploadOwner(loaded.record, principalId) || loaded.record.referenceScopes?.some(canReadScope)));
  }
  attachmentsForBinding(refs: UploadRef[] | undefined, ownerId?: string, canReadScope: (s: string) => boolean = () => true): LoadedUpload[] {
    const loaded = this.resolveAttachments(refs);
    failUpload(!refs?.some((r) => !this.getUpload(typeof r === "string" ? r : r.id)), "附件不存在", 404);
    failUpload(!ownerId || loaded.every((e) => this.canReadUpload(e.record.id, ownerId, canReadScope)), "无权引用此附件", 403);
    return loaded;
  }
  bindAttachments(refs: UploadRef[] | undefined, scopeId: string, ownerId?: string, canReadScope: (s: string) => boolean = () => true): void {
    failUpload(str240(scopeId), "无效的会话范围");
    for (const entry of this.attachmentsForBinding(refs, ownerId, canReadScope)) {
      const stored = this.#readStored(entry.record.id);
      failUpload(stored, "附件不存在", 404);
      if (!stored.record.referenceScopes?.includes(scopeId)) {
        this.#writeRec({ ...stored.record, referenceScopes: [...(stored.record.referenceScopes ?? []), scopeId] });
      }
    }
  }

  #cleanupEntry(name: string, m: CleanupModes): { paths: string[]; id?: string } | null {
    if (name.endsWith(".meta.json")) {
      if (m.draftsBefore === undefined && !m.legacyToolOutputs) return null;
      const id = name.slice(0, -10);
      let loaded: LoadedUpload | null = null;
      try {
        loaded = this.#readStored(id);
      } catch { return null; }
      if (!loaded) return null;
      const r = loaded.record;
      const draft = m.draftsBefore !== undefined && r.ownerId !== undefined && !r.referenceScopes?.length && !this.#scopes[id]?.length && r.createdAt < m.draftsBefore;
      // Retire plaintext tool spill files at boot, even when an old transcript
      // still references them. Internal ticket reports do not carry this kind.
      const overflow = m.legacyToolOutputs && r.internalOnly && r.internalKind === "tool-overflow"
        && r.fileName.startsWith(`${id}-`);
      return draft || overflow ? { paths: [loaded.filePath, path.join(this.dir, name)], id } : null;
    }
    if (m.incompleteBefore === undefined) return null;
    const id = /^\.(att_[a-z0-9_]{6,48})\.partial$/.exec(name)?.[1] ?? /^(att_[a-z0-9_]{6,48})\.meta\.json\.(?:[a-f0-9]{12}|\d+\.[a-f0-9-]+)\.tmp$/.exec(name)?.[1];
    if (!id || this.#active.has(id)) return null;
    const fp = path.join(this.dir, name);
    const st = fs.lstatSync(fp, { throwIfNoEntry: false });
    return st?.isFile() && st.mtimeMs < m.incompleteBefore ? { paths: [fp] } : null;
  }
  #thresholds(o: CleanupOptions): CleanupModes {
    const now = o.now ?? Date.now();
    return {
      incompleteBefore: o.incompleteBefore ?? now - DAY_MS, draftsBefore: o.draftsBefore ?? now - 7 * DAY_MS,
      legacyToolOutputs: true,
    };
  }
  #scanSync(m: CleanupModes): number {
    const dirStat = lstatBig(this.dir);
    if (!dirStat) return 0;
    failUpload(dirStat.isDirectory(), "资源目录不可用", 500);
    let removed = 0;
    for (const name of fs.readdirSync(this.dir)) {
      const hit = this.#cleanupEntry(name, m);
      if (!hit) continue;
      for (const p of hit.paths) fs.rmSync(p, { force: true });
      if (hit.id) this.#cache.delete(hit.id);
      removed++;
    }
    if (removed > 0) this.#rev++;
    return removed;
  }
  cleanupDrafts(before = Date.now() - 7 * DAY_MS): number { return this.#scanSync({ draftsBefore: before }); }
  cleanupIncompleteUploads(before = Date.now() - DAY_MS): number { return this.#scanSync({ incompleteBefore: before }); }
  cleanupAll(options: CleanupOptions = {}): number { return this.#scanSync(this.#thresholds(options)); }
  async cleanupAllAsync(options: CleanupOptions = {}): Promise<number> {
    const dirStat = await FSP.lstat(this.dir).catch((e: NodeJS.ErrnoException) => (e?.code === "ENOENT" ? null : Promise.reject(e)));
    if (!dirStat) return 0;
    failUpload(dirStat.isDirectory(), "资源目录不可用", 500);
    const m = this.#thresholds(options);
    const entries = await FSP.readdir(this.dir);
    let removed = 0;
    for (let i = 0; i < entries.length; i++) {
      if (i > 0 && (i & 63) === 0) await new Promise<void>((r) => setImmediate(r));
      const hit = this.#cleanupEntry(entries[i]!, m);
      if (!hit) continue;
      await Promise.all(hit.paths.map((p) => FSP.rm(p, { force: true })));
      if (hit.id) this.#cache.delete(hit.id);
      removed++;
    }
    if (removed > 0) this.#rev++;
    return removed;
  }

  resolveAttachments(refs?: UploadRef[]): LoadedUpload[] {
    if (!Array.isArray(refs) || !refs.length) return [];
    failUpload(refs.length <= MAX_ATTACHMENTS_PER_MESSAGE, `单条消息最多支持 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);
    const seen = new Set<string>();
    const out: LoadedUpload[] = [];
    for (const ref of refs) {
      const id = typeof ref === "string" ? ref : ref?.id;
      if (typeof id !== "string" || seen.has(id)) continue;
      seen.add(id);
      const loaded = this.getUpload(id);
      if (loaded) out.push(loaded);
    }
    failUpload(out.reduce((s, e) => s + e.record.size, 0) <= MAX_MESSAGE_UPLOAD_BYTES, "单条消息的附件总量不能超过 300 MiB", 413);
    return out;
  }

  buildMultimodalContent(
    rawText: string, refs?: UploadRef[], options: { prefixText?: string; inlineOnly?: boolean } = {},
  ): { content: UserMessage["content"]; attachments: ChatAttachment[] } {
    const prefix = options.prefixText?.trimEnd() ?? "";
    const composed = prefix ? (rawText.trim() ? `${prefix}\n${rawText}` : prefix) : rawText;
    const loadedList = this.resolveAttachments(refs);
    if (!loadedList.length) return { content: composed, attachments: [] };
    const attachments = loadedList.map((e) => this.toChatAttachment(e.record));
    const marker = `${MARKER_START}${JSON.stringify(attachments).replaceAll(">", "\\u003e")}${MARKER_END}`;
    const lines = [CONTEXT_PREFIX, options.inlineOnly ? "以下是直接提供的输入材料。"
      : "以下附件已持久化保存到上传目录。图片作为视觉输入；音频如附有文字稿可据其理解内容，其余音视频仅提供资源路径，不代表模型已读取媒体内容："];
    const images: ImageContent[] = [];
    for (const loaded of loadedList) {
      const { record: r, filePath } = loaded;
      lines.push(`- [${r.kind}] ${r.name} (${r.mimeType}, ${fmtBytes(r.size)})` + (options.inlineOnly ? "" : ` -> ${filePath}`));
      let complete = false;
      if (r.kind === "audio" && r.transcript?.status !== "failed" && r.transcript?.text) {
        lines.push(`<audio_transcript>\n${r.transcript.text}\n</audio_transcript>`);
        complete = true;
      }
      if (r.kind === "image") {
        try {
          images.push({ type: "image", data: this.readUploadBytes(loaded).toString("base64"), mimeType: r.mimeType });
          complete = true;
        } catch { if (!options.inlineOnly) lines.push(`  (图片读取失败，路径: ${filePath})`); }
      } else if (r.size <= MAX_INLINE_TEXT_BYTES && (r.mimeType.startsWith("text/") || TEXT_MIMES.has(r.mimeType))) {
        try {
          const bytes = this.readUploadBytes(loaded);
          if (bytes.byteLength > 0 && !bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0)) {
            const raw = bytes.toString("utf8");
            complete = raw.length <= MAX_INLINE_TEXT_CHARS;
            const txt = raw.length > MAX_INLINE_TEXT_CHARS ? `${raw.slice(0, MAX_INLINE_TEXT_CHARS)}\n... [truncated]` : raw;
            lines.push(`<file_content name="${r.name.replaceAll('"', '\\"')}">\n${txt}\n</file_content>`);
          }
        } catch { /* ignore */ }
      }
      if (options.inlineOnly && !complete) throw new UploadError("只预览时无法完整读取这份附件，请提供可直接阅读的图片或短文本。");
    }
    const parts: Array<TextContent | ImageContent> = [
      { type: "text", text: composed ? `${marker}\n${composed}` : marker },
      { type: "text", text: lines.join("\n") }, ...images,
    ];
    return { content: parts, attachments };
  }
}

function stripMarker(raw: string): { text: string; attachments: ChatAttachment[] } {
  const end = raw.startsWith(MARKER_START) ? raw.indexOf(MARKER_END, MARKER_START.length) : -1;
  if (end < 0) return { text: raw, attachments: [] };
  const parsed = tryJson(raw.slice(MARKER_START.length, end));
  if (parsed === undefined) return { text: raw, attachments: [] };
  const attachments = Array.isArray(parsed)
    ? parsed.filter((i): i is ChatAttachment => Boolean(i && typeof i === "object" && typeof i.id === "string" && typeof i.name === "string" && typeof i.mimeType === "string" && typeof i.url === "string"))
    : [];
  return { text: raw.slice(end + MARKER_END.length).replace(/^\r?\n/, ""), attachments };
}

export function parseUserEntryContent(content: UserMessage["content"]): { text: string; attachments: ChatAttachment[] } {
  if (typeof content === "string") return stripMarker(content);
  const texts: string[] = [];
  const attachments: ChatAttachment[] = [];
  const seen = new Set<string>();
  for (const b of content) {
    if (b.type !== "text" || b.text.startsWith(CONTEXT_PREFIX)) continue;
    const { text, attachments: found } = stripMarker(b.text);
    for (const att of found) {
      if (seen.has(att.id)) continue;
      seen.add(att.id);
      attachments.push(att);
    }
    if (text) texts.push(text);
  }
  return { text: texts.join("\n"), attachments };
}
