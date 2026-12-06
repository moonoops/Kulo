import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ImageContent, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { DIAGRAM_LIMITS, isHtmlArtifact, VISION_IMAGE_MIMES, type ChatAttachment } from "@kulo/protocol";
import { writeFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { buildAugmentedHostPath } from "./host-path.js";

export type UploadKind = "image" | "audio" | "video" | "file";
export interface MediaMetadata {
  kind: UploadKind; mimeType: string; width?: number; height?: number; duration?: number; metadataStatus: "ready" | "unavailable";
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
export const uploadByteLimit = (kind: UploadKind): number =>
  kind === "video" ? MAX_VIDEO_UPLOAD_BYTES : kind === "audio" ? MAX_AUDIO_UPLOAD_BYTES : MAX_UPLOAD_BYTES;

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MKV_SIG = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
const VP8_SIG = Buffer.from([0x9d, 0x01, 0x2a]);
const JPEG_SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const UPLOAD_ID_RE = /^att_[a-z0-9_]{6,48}$/;
const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const PREFIX_BYTES = 64 * 1024;
const MAX_UPLOAD_CACHE_ENTRIES = 2_048;
const DAY_MS = 86_400_000;
const MARKER_START = "<!--kulo-attachments:";
const MARKER_END = "-->";
const CONTEXT_PREFIX = "<!--kulo-attachment-context-->";

const EXT_TO_MIME: Record<string, string> = {};
for (const group of (
  "image/png:.png image/jpeg:.jpg,.jpeg image/webp:.webp image/gif:.gif image/svg+xml:.svg text/plain:.txt,.log text/markdown:.md,.markdown " +
  "application/json:.json application/x-ndjson:.jsonl text/csv:.csv text/tab-separated-values:.tsv text/yaml:.yaml,.yml application/xml:.xml " +
  "text/html:.html,.htm text/css:.css text/javascript:.js,.mjs text/typescript:.ts,.tsx text/x-python:.py text/x-shellscript:.sh " +
  "application/pdf:.pdf application/zip:.zip text/vtt:.vtt " +
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document:.docx " +
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet:.xlsx " +
  "application/vnd.openxmlformats-officedocument.presentationml.presentation:.pptx " +
  "audio/mpeg:.mp3 audio/wav:.wav audio/mp4:.m4a audio/aac:.aac audio/ogg:.ogg,.opus audio/flac:.flac audio/aiff:.aiff " +
  "video/mp4:.mp4 video/webm:.webm video/quicktime:.mov video/x-matroska:.mkv"
).split(" ")) {
  const [mime, exts] = group.split(":");
  for (const ext of exts!.split(",")) EXT_TO_MIME[ext] = mime!;
}

const TEXT_SNIPPET_MIMES = new Set([
  "application/json", "application/ld+json", "application/xml", "application/javascript",
  "application/typescript", "application/x-ndjson", "application/yaml", "application/x-yaml", "application/toml", "image/svg+xml",
]);

const positiveNum = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};
const dims = (w: number, h: number): Pick<MediaMetadata, "width" | "height"> =>
  w > 0 && h > 0 && w <= 100_000 && h <= 100_000 ? { width: w, height: h } : {};

function jpegDims(b: Buffer): Pick<MediaMetadata, "width" | "height"> {
  for (let i = 2; i + 4 < b.length;) {
    if (b[i] !== 0xff) { i++; continue; }
    const m = b[i + 1]!;
    if (m === 0xff) { i++; continue; }
    if (m === 0xd9 || m === 0xda) break;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    const len = b.readUInt16BE(i + 2);
    if (len < 2 || i + len + 2 > b.length) break;
    if (JPEG_SOF.has(m) && len >= 7) return dims(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5));
    i += len + 2;
  }
  return {};
}

/** A declared MIME only describes ordinary files; inline media requires a matching signature. */
export function inspectMediaPrefix(bytes: Buffer, declaredMime = "application/octet-stream", totalBytes?: number): MediaMetadata {
  const s = (a: number, b: number) => bytes.toString("ascii", a, b);
  const media = (kind: UploadKind, mimeType: string, extra: Partial<MediaMetadata> = {}): MediaMetadata => ({ kind, mimeType, metadataStatus: "unavailable", ...extra });
  const img = (mimeType: string, size: Pick<MediaMetadata, "width" | "height">) => media("image", mimeType, { ...size, metadataStatus: size.width ? "ready" : "unavailable" });
  const file = (mimeType = declaredMime): MediaMetadata => ({ kind: "file", mimeType, metadataStatus: "ready" });

  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIG) && s(12, 16) === "IHDR") return img("image/png", dims(bytes.readUInt32BE(16), bytes.readUInt32BE(20)));
  if (bytes.length >= 10 && /^(GIF87a|GIF89a)$/.test(s(0, 6))) return img("image/gif", dims(bytes.readUInt16LE(6), bytes.readUInt16LE(8)));
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return img("image/jpeg", jpegDims(bytes));
  if (bytes.length >= 16 && s(0, 4) === "RIFF" && s(8, 12) === "WEBP") {
    const fmt = s(12, 16);
    const size = fmt === "VP8X" && bytes.length >= 30 ? dims(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1)
      : fmt === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f ? dims((bytes.readUInt32LE(21) & 0x3fff) + 1, ((bytes.readUInt32LE(21) >>> 14) & 0x3fff) + 1)
      : fmt === "VP8 " && bytes.length >= 30 && bytes.subarray(23, 26).equals(VP8_SIG) ? dims(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff)
      : {};
    return img("image/webp", size);
  }
  if (bytes.length >= 12 && s(0, 4) === "RIFF" && s(8, 12) === "WAVE") {
    let byteRate = 0;
    let duration: number | undefined;
    for (let off = 12; off + 8 <= bytes.length;) {
      const name = s(off, off + 4);
      const len = bytes.readUInt32LE(off + 4);
      if (name === "fmt " && len >= 16 && off + 24 <= bytes.length) byteRate = bytes.readUInt32LE(off + 16);
      if (name === "data" && byteRate > 0 && (totalBytes === undefined || off + 8 + len <= totalBytes)) duration = len / byteRate;
      if (len > bytes.length - off - 8) break;
      off += 8 + len + (len & 1);
    }
    return media("audio", "audio/wav", duration && duration > 0 ? { duration, metadataStatus: "ready" } : {});
  }
  if (bytes.length >= 12 && s(0, 4) === "FORM" && (s(8, 12) === "AIFF" || s(8, 12) === "AIFC")) return media("audio", "audio/aiff");
  if (bytes.length >= 4 && s(0, 4) === "fLaC") return media("audio", "audio/flac");
  if (bytes.length >= 4 && s(0, 4) === "OggS") return bytes.includes("theora") ? media("video", "video/ogg") : media("audio", "audio/ogg");
  if (bytes.length >= 3 && s(0, 3) === "ID3") return media("audio", "audio/mpeg");
  if (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0) return media("audio", "audio/aac");
  if (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 0x18) !== 0x08 && (bytes[1]! & 0x06) !== 0) return media("audio", "audio/mpeg");
  if (bytes.length >= 12 && s(4, 8) === "ftyp") {
    const brand = s(8, 12);
    const isAudio = brand === "M4A " || brand === "M4B " || brand === "M4P ";
    return media(isAudio ? "audio" : "video", brand === "qt  " ? "video/quicktime" : isAudio ? "audio/mp4" : "video/mp4");
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(MKV_SIG)) {
    const audioOnly = (bytes.includes("A_OPUS") || bytes.includes("A_VORBIS")) && !bytes.includes("V_");
    return media(audioOnly ? "audio" : "video", bytes.includes("webm") ? (audioOnly ? "audio/webm" : "video/webm") : "video/x-matroska");
  }
  const text = bytes.toString("utf8", 0, Math.min(bytes.length, 4096)).trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(text)) return file("image/svg+xml");
  if (/^(?:<!doctype\s+html|<html(?:\s|>))/i.test(text)) return file("text/html");
  return /^(?:image|audio|video)\//.test(declaredMime) ? file("application/octet-stream") : file();
}

/** ffprobe is optional. Its absence or a decode error never fabricates duration or codec support. */
export async function probeMediaFile(filePath: string, basic: MediaMetadata): Promise<MediaMetadata> {
  if (basic.kind === "file" || basic.kind === "image") return basic;
  const args = ["-v", "error", "-protocol_whitelist", "file,pipe", "-max_alloc", "16777216", "-analyzeduration", "1000000", "-probesize", "1048576", "-show_entries", "stream=codec_type,codec_name,width,height,duration:stream_disposition=attached_pic:format=duration", "-of", "json", filePath];
  const stdout = await new Promise<string | null>((resolve) =>
    execFile("ffprobe", args, { timeout: 3000, maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8", env: { ...process.env, PATH: buildAugmentedHostPath() } }, (err, out) => resolve(err ? null : out)));
  if (stdout === null) return basic;
  let parsed: { streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string; disposition?: { attached_pic?: number } }>; format?: { duration?: string } };
  try { parsed = JSON.parse(stdout); } catch { return { ...basic, metadataStatus: "unavailable" }; }
  const video = parsed.streams?.find((st) => st.codec_type === "video" && st.disposition?.attached_pic !== 1);
  const audio = parsed.streams?.find((st) => st.codec_type === "audio");
  if (!video && !audio) return { ...basic, metadataStatus: "unavailable" };
  const kind = video ? "video" : "audio";
  const mimeType = kind === "audio" && (basic.mimeType === "video/mp4" || basic.mimeType === "video/webm") ? basic.mimeType.replace("video/", "audio/") : basic.mimeType;
  const duration = positiveNum(parsed.format?.duration) ?? positiveNum(video?.duration) ?? positiveNum(audio?.duration);
  return { ...basic, kind, mimeType, ...(video ? dims(video.width ?? 0, video.height ?? 0) : {}), ...compact({ duration }), metadataStatus: "ready" };
}

interface CachedUploadEntry {
  loaded: LoadedUpload; metaIno: bigint; metaSize: bigint; metaMtimeNs: bigint; fileIno: bigint; fileSize: bigint; fileMtimeNs: bigint;
}
export interface StoredUploadRecord extends MediaMetadata {
  id: string; name: string; mimeType: string; size: number; fileName: string; createdAt: number;
  version?: 2; sha256?: string; ownerId?: string; referenceScopes?: string[];
  posterUrl?: string; transcript?: ChatAttachment["transcript"]; captions?: ChatAttachment["captions"];
  presentation?: "voice" | "diagram"; diagramMotion?: "none" | "reveal" | "step";
  recordedDuration?: number; internalOnly?: boolean; internalKind?: "tool-overflow";
}
export interface UploadPresentationInput {
  presentation?: "voice" | "diagram"; diagramMotion?: "none" | "reveal" | "step"; recordedDuration?: number; width?: number; height?: number;
}
export interface LoadedUpload { record: StoredUploadRecord; filePath: string }

export class UploadError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "UploadError";
  }
}

const lstatBig = (p: string): fs.BigIntStats | undefined => fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
const sameStat = (s: fs.BigIntStats, ino: bigint, size: bigint, mtimeNs: bigint) => s.ino === ino && s.size === size && s.mtimeNs === mtimeNs;
function failUpload(cond: unknown, message: string, status = 400): asserts cond { if (!cond) throw new UploadError(message, status); }

function validatePresentation(input: UploadPresentationInput, resolved?: { kind: UploadKind; name: string; mimeType: string }): void {
  failUpload(input.presentation === undefined || input.presentation === "voice" || input.presentation === "diagram", "无效的附件展示类型");
  failUpload(input.recordedDuration === undefined || (input.presentation === "voice" && typeof input.recordedDuration === "number" && Number.isFinite(input.recordedDuration) && input.recordedDuration >= 0 && input.recordedDuration <= 86_400), "录音时长必须为 0 到 86400 秒，且仅用于语音消息");
  failUpload(input.diagramMotion === undefined || (input.presentation === "diagram" && ["none", "reveal", "step"].includes(input.diagramMotion)), "图示动效模式无效");
  if (input.presentation === "diagram") {
    failUpload(input.width === undefined || (Number.isInteger(input.width) && input.width >= DIAGRAM_LIMITS.minWidth && input.width <= DIAGRAM_LIMITS.maxWidth), "图示宽度超出有效范围");
    failUpload(input.height === undefined || (Number.isInteger(input.height) && input.height >= DIAGRAM_LIMITS.minHeight && input.height <= DIAGRAM_LIMITS.maxHeight), "图示高度超出有效范围");
  } else if (resolved === undefined) {
    failUpload(input.width === undefined && input.height === undefined, "仅内联图示允许显式指定尺寸");
  }
  if (resolved) {
    failUpload(input.presentation !== "voice" || resolved.kind === "audio", "语音消息必须上传音频文件");
    failUpload(input.presentation !== "diagram" || (resolved.kind === "file" && isHtmlArtifact(resolved)), "内联图示必须为受控 HTML 文档");
  }
}

export function sanitizeDisplayFilename(rawName?: string): string {
  const base = path.basename((rawName ?? "").replace(/[/\\]/g, "/")).replace(/[\x00-\x1f\x7f]/g, "").replace(/[\uD800-\uDFFF]/gu, "\uFFFD").trim();
  return base ? Array.from(base).slice(0, 180).join("") : "attachment";
}
export const sanitizeDiskFilename = (displayName: string): string =>
  displayName.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(0, 80) || "file";

export function normalizeUploadMimeType(rawMime: string | undefined, fileName: string): string {
  const base = ((rawMime ?? "").split(";")[0] ?? "").trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  failUpload(!base || MIME_RE.test(base), "无效的文件类型");
  return base && base !== "application/octet-stream" ? base : (EXT_TO_MIME[path.extname(fileName).toLowerCase()] ?? "application/octet-stream");
}

function createUploadId(idempotencyKey?: string): string {
  if (idempotencyKey === undefined) return `att_${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
  failUpload(idempotencyKey.length > 0 && idempotencyKey.length <= 512, "无效的资源发布标识");
  return `att_pub_${crypto.createHash("sha256").update(idempotencyKey).digest("hex").slice(0, 40)}`;
}

const formatBytes = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;

function isValidRecord(r: StoredUploadRecord, id: string): boolean {
  const str240 = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 240;
  const dim = (v: unknown) => v === undefined || (Number.isInteger(v) && (v as number) > 0 && (v as number) <= 100_000);
  return Boolean(
    r && r.id === id && typeof r.fileName === "string" && path.basename(r.fileName) === r.fileName &&
    typeof r.name === "string" && sanitizeDisplayFilename(r.name) === r.name && typeof r.mimeType === "string" && MIME_RE.test(r.mimeType) &&
    ["image", "audio", "video", "file"].includes(r.kind) && Number.isSafeInteger(r.size) && r.size > 0 && Number.isFinite(r.createdAt) && r.createdAt >= 0 &&
    (r.sha256 === undefined || (typeof r.sha256 === "string" && /^[a-f0-9]{64}$/.test(r.sha256))) && dim(r.width) && dim(r.height) &&
    (r.duration === undefined || (Number.isFinite(r.duration) && r.duration > 0)) && (r.version !== 2 || r.metadataStatus === "ready" || r.metadataStatus === "unavailable") &&
    (r.ownerId === undefined || str240(r.ownerId)) && (r.internalOnly === undefined || typeof r.internalOnly === "boolean") &&
    (r.internalKind === undefined || r.internalKind === "tool-overflow") && (r.referenceScopes === undefined || (Array.isArray(r.referenceScopes) && r.referenceScopes.every(str240))),
  );
}

type CleanupOptions = { now?: number; incompleteBefore?: number; draftsBefore?: number; overflowMaxAgeMs?: number; expiredConversationIds?: ReadonlySet<number> };
type CleanupModes = { draftsBefore?: number; incompleteBefore?: number; overflow?: { now: number; maxAgeMs: number; expiredConvs?: ReadonlySet<number> } };
type StreamUploadInput = { name?: string; mimeType?: string; stream: AsyncIterable<Uint8Array>; ownerId?: string; signal?: AbortSignal; idempotencyKey?: string } & UploadPresentationInput;

export class KuloUploadStore {
  readonly dir: string;
  private readonly activeUploads = new Set<string>();
  private readonly pendingPublications = new Map<string, { ownerId?: string; result: Promise<ChatAttachment> }>();
  private readonly uploadCache = new Map<string, CachedUploadEntry>();
  private chatScopes: Readonly<Record<string, readonly string[]>> = {};
  private legacyLocalPrincipal?: string;
  private onWriteHook?: () => void;
  private _revision = 0;

  constructor(uploadsDir: string) { this.dir = path.resolve(uploadsDir); }
  get revision(): number { return this._revision; }
  setLegacyLocalPrincipal(nodeId: string | undefined): void { this.legacyLocalPrincipal = nodeId?.trim() || undefined; }
  setOnWrite(hook: (() => void) | undefined): void { this.onWriteHook = hook; }
  setCommittedChatScopes(scopes: Readonly<Record<string, readonly string[]>>): void {
    this.chatScopes = scopes;
    this._revision++;
  }

  private cacheUpload(id: string, entry: CachedUploadEntry): void {
    this.uploadCache.delete(id);
    this.uploadCache.set(id, entry);
    if (this.uploadCache.size > MAX_UPLOAD_CACHE_ENTRIES) this.uploadCache.delete(this.uploadCache.keys().next().value!);
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    failUpload(fs.lstatSync(this.dir).isDirectory(), "资源目录不可用", 500);
  }

  private writeRecord(record: StoredUploadRecord): void {
    writeFileAtomic(path.join(this.dir, `${record.id}.meta.json`), JSON.stringify(record), { mode: 0o600, dirMode: 0o700 });
    this.uploadCache.delete(record.id);
    this._revision++;
    this.onWriteHook?.();
  }

  private checkSize(size: number, kind: UploadKind): void {
    const max = uploadByteLimit(kind);
    failUpload(size <= max, `文件过大（此类型最大支持 ${max / 1048576} MiB）`, 413);
  }

  private prepareTarget(id: string, rawName?: string, rawMime?: string) {
    const name = sanitizeDisplayFilename(rawName);
    const mimeType = normalizeUploadMimeType(rawMime, name);
    const fileName = `${id}-${sanitizeDiskFilename(name)}`;
    return { name, mimeType, fileName, filePath: path.join(this.dir, fileName), temp: path.join(this.dir, `.${id}.partial`) };
  }

  private createRecord(
    input: { id: string; name: string; fileName: string; size: number; ownerId?: string; sha256: string; internalOnly?: boolean; internalKind?: "tool-overflow" } & UploadPresentationInput,
    metadata: MediaMetadata,
  ): StoredUploadRecord {
    failUpload(input.ownerId === undefined || (input.ownerId.length > 0 && input.ownerId.length <= 240), "无效的上传归属");
    validatePresentation(input, { kind: metadata.kind, name: input.name, mimeType: metadata.mimeType });
    const isDiagram = input.presentation === "diagram";
    return {
      ...metadata, id: input.id, name: input.name, fileName: input.fileName, size: input.size, sha256: input.sha256,
      ...compact({
        ownerId: input.ownerId, presentation: input.presentation,
        recordedDuration: input.presentation === "voice" ? input.recordedDuration : undefined,
        diagramMotion: isDiagram ? input.diagramMotion : undefined,
        width: isDiagram ? input.width : metadata.width, height: isDiagram ? input.height : metadata.height,
        internalOnly: input.internalOnly ? true : undefined, internalKind: input.internalKind,
      }),
      version: 2, createdAt: Date.now(), referenceScopes: [],
    };
  }

  private reuseIdempotent(id: string, ownerId?: string): ChatAttachment | undefined {
    const prev = this.getUpload(id);
    if (!prev) return undefined;
    failUpload(prev.record.ownerId === ownerId, "资源发布归属不匹配", 409);
    return this.toChatAttachment(prev.record);
  }

  saveUpload(input: { name?: string; mimeType?: string; bytes: Buffer; ownerId?: string; idempotencyKey?: string; internalOnly?: boolean; internalKind?: "tool-overflow" } & UploadPresentationInput): ChatAttachment {
    validatePresentation(input);
    const { bytes } = input;
    failUpload(Buffer.isBuffer(bytes) && bytes.byteLength > 0, "上传文件不能为空");
    this.ensureDir();
    const id = createUploadId(input.idempotencyKey);
    const reused = input.idempotencyKey ? this.reuseIdempotent(id, input.ownerId) : undefined;
    if (reused) return reused;
    const { name, mimeType, fileName, filePath, temp } = this.prepareTarget(id, input.name, input.mimeType);
    const metadata = inspectMediaPrefix(bytes.subarray(0, PREFIX_BYTES), mimeType, bytes.length);
    this.checkSize(bytes.length, metadata.kind);
    const record = this.createRecord({ ...input, id, name, fileName, size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") }, metadata);
    let committed = false;
    try {
      fs.writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, filePath);
      committed = true;
      this.writeRecord(record);
      return this.toChatAttachment(record);
    } catch (err) {
      if (committed) fs.rmSync(filePath, { force: true });
      throw err;
    } finally { fs.rmSync(temp, { force: true }); }
  }

  async saveUploadStream(input: StreamUploadInput): Promise<ChatAttachment> {
    validatePresentation(input);
    this.ensureDir();
    const id = createUploadId(input.idempotencyKey);
    const pending = this.pendingPublications.get(id);
    if (pending) {
      failUpload(pending.ownerId === input.ownerId, "资源发布归属不匹配", 409);
      return pending.result;
    }
    const pub = this.persistStream(input, id);
    if (!input.idempotencyKey) return pub;
    this.pendingPublications.set(id, { ownerId: input.ownerId, result: pub });
    try { return await pub; } finally { this.pendingPublications.delete(id); }
  }

  private async persistStream(input: StreamUploadInput, id: string): Promise<ChatAttachment> {
    const reused = input.idempotencyKey ? this.reuseIdempotent(id, input.ownerId) : undefined;
    if (reused) return reused;
    const { name, mimeType: declaredMime, fileName, filePath, temp } = this.prepareTarget(id, input.name, input.mimeType);
    const hash = crypto.createHash("sha256");
    let prefix = Buffer.alloc(0);
    let size = 0;
    let committed = false;
    let closed = false;
    const handle = await fs.promises.open(temp, "wx", 0o600);
    this.activeUploads.add(id);
    const checkAbort = () => failUpload(!input.signal?.aborted, "上传已取消", 499);
    try {
      checkAbort();
      for await (const chunk of input.stream) {
        checkAbort();
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (prefix.length < PREFIX_BYTES) prefix = Buffer.concat([prefix, buf.subarray(0, PREFIX_BYTES - prefix.length)]);
        this.checkSize(size, inspectMediaPrefix(prefix, declaredMime, size).kind);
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
      const metadata = await probeMediaFile(temp, inspectMediaPrefix(prefix, declaredMime, size));
      checkAbort();
      this.checkSize(size, metadata.kind);
      const record = this.createRecord({ ...input, id, name, fileName, size, sha256: hash.digest("hex") }, metadata);
      await fs.promises.rename(temp, filePath);
      committed = true;
      checkAbort();
      this.writeRecord(record);
      return this.toChatAttachment(record);
    } catch (err) {
      if (committed) await fs.promises.rm(filePath, { force: true });
      throw err;
    } finally {
      this.activeUploads.delete(id);
      if (!closed) await handle.close();
      await fs.promises.rm(temp, { force: true });
    }
  }

  getUpload(id: string): LoadedUpload | null {
    const stored = this.readStoredUpload(id);
    const chat = this.chatScopes[id];
    if (!stored || !chat?.length) return stored;
    return { ...stored, record: { ...stored.record, referenceScopes: [...new Set([...(stored.record.referenceScopes ?? []), ...chat])] } };
  }

  private readStoredUpload(id: string): LoadedUpload | null {
    if (!UPLOAD_ID_RE.test(id)) return null;
    const metaPath = path.join(this.dir, `${id}.meta.json`);
    const cached = this.uploadCache.get(id);
    if (cached) {
      const drop = () => { this.uploadCache.delete(id); this._revision++; };
      const ms = lstatBig(metaPath);
      if (!ms) { drop(); return null; }
      if (!ms.isFile()) { drop(); throw new UploadError("资源索引不可用", 500); }
      if (sameStat(ms, cached.metaIno, cached.metaSize, cached.metaMtimeNs)) {
        const fsStat = lstatBig(cached.loaded.filePath);
        if (!fsStat) { drop(); return null; }
        if (!fsStat.isFile() || fsStat.size !== BigInt(cached.loaded.record.size)) { drop(); throw new UploadError("资源文件不可用", 500); }
        if (sameStat(fsStat, cached.fileIno, cached.fileSize, cached.fileMtimeNs)) return cached.loaded;
      }
      drop();
    }
    const dirStat = lstatBig(this.dir);
    failUpload(!dirStat || dirStat.isDirectory(), "资源目录不可用", 500);
    let metaStat = lstatBig(metaPath);
    if (!metaStat) return null;
    failUpload(metaStat.isFile(), "资源索引不可用", 500);
    let parsed: StoredUploadRecord;
    try { parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as StoredUploadRecord; } catch { throw new UploadError("资源索引损坏", 500); }
    failUpload(isValidRecord(parsed, id), "资源索引损坏", 500);
    const resolvedFile = path.resolve(this.dir, path.basename(parsed.fileName));
    if (path.dirname(resolvedFile) !== this.dir) return null;
    const stat = lstatBig(resolvedFile);
    if (!stat) return null;
    failUpload(stat.isFile() && stat.size === BigInt(parsed.size), "资源文件不可用", 500);
    const migrated = parsed.version !== 2;
    if (migrated) {
      const fd = fs.openSync(resolvedFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const prefix = Buffer.alloc(Math.min(PREFIX_BYTES, Number(stat.size)));
      try { fs.readSync(fd, prefix, 0, prefix.length, 0); } finally { fs.closeSync(fd); }
      parsed = { ...parsed, ...inspectMediaPrefix(prefix, parsed.mimeType, Number(stat.size)), version: 2 };
    }
    try { validatePresentation(parsed, { kind: parsed.kind, name: parsed.name, mimeType: parsed.mimeType }); }
    catch { throw new UploadError("资源索引损坏", 500); }
    if (migrated) {
      this.writeRecord(parsed);
      metaStat = lstatBig(metaPath) ?? metaStat;
    }
    const loaded: LoadedUpload = { record: parsed, filePath: resolvedFile };
    this.cacheUpload(id, { loaded, metaIno: metaStat.ino, metaSize: metaStat.size, metaMtimeNs: metaStat.mtimeNs, fileIno: stat.ino, fileSize: stat.size, fileMtimeNs: stat.mtimeNs });
    return loaded;
  }

  readUploadBytes(loaded: LoadedUpload): Buffer {
    const fd = fs.openSync(loaded.filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      failUpload(stat.isFile() && stat.size === loaded.record.size, "资源文件不可用", 500);
      return fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
  }

  toChatAttachment(r: StoredUploadRecord): ChatAttachment {
    return compact({
      id: r.id, name: r.name, mimeType: r.mimeType, size: r.size, kind: r.kind,
      url: `/api/uploads/${encodeURIComponent(r.id)}`, metadataStatus: r.metadataStatus,
      width: r.width, height: r.height, duration: r.duration, presentation: r.presentation,
      diagramMotion: r.diagramMotion, recordedDuration: r.recordedDuration, posterUrl: r.posterUrl, transcript: r.transcript, captions: r.captions,
    });
  }

  saveTranscript(id: string, transcript: NonNullable<ChatAttachment["transcript"]>): ChatAttachment {
    const loaded = this.readStoredUpload(id);
    failUpload(loaded && loaded.record.kind === "audio", "语音资源不存在", 404);
    failUpload(typeof transcript.text === "string" && transcript.text.trim().length > 0 && transcript.text.length <= 200_000, "语音文字无效");
    const record = { ...loaded.record, transcript: { text: transcript.text, status: "ready" as const } };
    this.writeRecord(record);
    return this.toChatAttachment(record);
  }

  isUploadOwner(record: Pick<StoredUploadRecord, "ownerId">, principalId: string): boolean {
    return Boolean(principalId && (record.ownerId === undefined || record.ownerId === principalId || (record.ownerId === "local" && this.legacyLocalPrincipal && principalId === this.legacyLocalPrincipal)));
  }

  canReadUpload(id: string, principalId: string, canReadScope: (scope: string) => boolean = () => true): boolean {
    const loaded = this.getUpload(id);
    return Boolean(loaded && principalId && (this.isUploadOwner(loaded.record, principalId) || loaded.record.referenceScopes?.some(canReadScope)));
  }

  attachmentsForBinding(refs: Array<Pick<ChatAttachment, "id"> | string> | undefined, ownerId?: string, canReadScope: (s: string) => boolean = () => true): LoadedUpload[] {
    const loaded = this.resolveAttachments(refs);
    failUpload(!refs?.some((r) => !this.getUpload(typeof r === "string" ? r : r.id)), "附件不存在", 404);
    failUpload(!ownerId || loaded.every((e) => this.canReadUpload(e.record.id, ownerId, canReadScope)), "无权引用此附件", 403);
    return loaded;
  }

  bindAttachments(refs: Array<Pick<ChatAttachment, "id"> | string> | undefined, scopeId: string, ownerId?: string, canReadScope: (s: string) => boolean = () => true): void {
    failUpload(scopeId.length > 0 && scopeId.length <= 240, "无效的会话范围");
    for (const entry of this.attachmentsForBinding(refs, ownerId, canReadScope)) {
      const stored = this.readStoredUpload(entry.record.id);
      failUpload(stored, "附件不存在", 404);
      if (!stored.record.referenceScopes?.includes(scopeId)) {
        this.writeRecord({ ...stored.record, referenceScopes: [...(stored.record.referenceScopes ?? []), scopeId] });
      }
    }
  }

  private classifyCleanupEntry(name: string, modes: CleanupModes): { kind: "meta"; id: string; loaded: LoadedUpload } | { kind: "temp"; fp: string } | null {
    if (name.endsWith(".meta.json")) {
      if (modes.draftsBefore === undefined && !modes.overflow) return null;
      const id = name.slice(0, -10);
      let loaded: LoadedUpload | null = null;
      try { loaded = this.readStoredUpload(id); } catch { return null; }
      if (!loaded) return null;
      const r = loaded.record;
      if (modes.draftsBefore !== undefined && r.ownerId !== undefined && !r.referenceScopes?.length && !this.chatScopes[id]?.length && r.createdAt < modes.draftsBefore) return { kind: "meta", id, loaded };
      if (modes.overflow && r.internalOnly && r.internalKind === "tool-overflow") {
        if (r.createdAt < modes.overflow.now - modes.overflow.maxAgeMs) return { kind: "meta", id, loaded };
        const expired = modes.overflow.expiredConvs;
        if (expired?.size) {
          const convs = (r.referenceScopes ?? []).map((s) => /^conversation:(\d+)$/.exec(s)?.[1]).filter((x): x is string => x !== undefined).map(Number);
          if (convs.length && convs.every((c) => expired.has(c))) return { kind: "meta", id, loaded };
        }
      }
      return null;
    }
    if (modes.incompleteBefore === undefined) return null;
    const id = /^\.(att_[a-z0-9_]{6,48})\.partial$/.exec(name)?.[1] ?? /^(att_[a-z0-9_]{6,48})\.meta\.json\.(?:[a-f0-9]{12}|\d+\.[a-f0-9-]+)\.tmp$/.exec(name)?.[1];
    return id && !this.activeUploads.has(id) ? { kind: "temp", fp: path.join(this.dir, name) } : null;
  }

  private thresholds(o: CleanupOptions): CleanupModes {
    const now = o.now ?? Date.now();
    return { incompleteBefore: o.incompleteBefore ?? now - DAY_MS, draftsBefore: o.draftsBefore ?? now - 7 * DAY_MS, overflow: { now, maxAgeMs: o.overflowMaxAgeMs ?? 14 * DAY_MS, expiredConvs: o.expiredConversationIds } };
  }

  private scanSync(modes: CleanupModes): number {
    const dirStat = lstatBig(this.dir);
    if (!dirStat) return 0;
    failUpload(dirStat.isDirectory(), "资源目录不可用", 500);
    let removed = 0;
    for (const name of fs.readdirSync(this.dir)) {
      const target = this.classifyCleanupEntry(name, modes);
      if (!target) continue;
      if (target.kind === "meta") {
        fs.rmSync(target.loaded.filePath, { force: true });
        fs.rmSync(path.join(this.dir, name), { force: true });
        this.uploadCache.delete(target.id);
        removed++;
      } else {
        const stat = fs.lstatSync(target.fp);
        if (stat.isFile() && stat.mtimeMs < modes.incompleteBefore!) {
          fs.rmSync(target.fp, { force: true });
          removed++;
        }
      }
    }
    if (removed > 0) this._revision++;
    return removed;
  }

  cleanupDrafts(before = Date.now() - 7 * DAY_MS): number { return this.scanSync({ draftsBefore: before }); }
  cleanupIncompleteUploads(before = Date.now() - DAY_MS): number { return this.scanSync({ incompleteBefore: before }); }
  cleanupToolOverflows(o: { maxAgeMs?: number; expiredConversationIds?: ReadonlySet<number>; now?: number } = {}): number {
    return this.scanSync({ overflow: { now: o.now ?? Date.now(), maxAgeMs: o.maxAgeMs ?? 14 * DAY_MS, expiredConvs: o.expiredConversationIds } });
  }
  cleanupAll(options: CleanupOptions = {}): number { return this.scanSync(this.thresholds(options)); }

  async cleanupAllAsync(options: CleanupOptions = {}): Promise<number> {
    let dirStat: fs.Stats;
    try { dirStat = await fs.promises.lstat(this.dir); } catch (err) { if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0; throw err; }
    failUpload(dirStat.isDirectory(), "资源目录不可用", 500);
    const modes = this.thresholds(options);
    const entries = await fs.promises.readdir(this.dir);
    let removed = 0;
    for (let i = 0; i < entries.length; i++) {
      if (i > 0 && (i & 63) === 0) await new Promise<void>((r) => setImmediate(r));
      const name = entries[i]!;
      const target = this.classifyCleanupEntry(name, modes);
      if (!target) continue;
      if (target.kind === "meta") {
        await Promise.all([fs.promises.rm(target.loaded.filePath, { force: true }), fs.promises.rm(path.join(this.dir, name), { force: true })]);
        this.uploadCache.delete(target.id);
        removed++;
      } else {
        const stat = await fs.promises.lstat(target.fp).catch(() => undefined);
        if (stat?.isFile() && stat.mtimeMs < modes.incompleteBefore!) {
          await fs.promises.rm(target.fp, { force: true });
          removed++;
        }
      }
    }
    if (removed > 0) this._revision++;
    return removed;
  }

  resolveAttachments(refs?: Array<Pick<ChatAttachment, "id"> | string>): LoadedUpload[] {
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

  buildMultimodalContent(rawText: string, refs?: Array<Pick<ChatAttachment, "id"> | string>, options: { prefixText?: string } = {}): { content: UserMessage["content"]; attachments: ChatAttachment[] } {
    const prefix = options.prefixText?.trimEnd() ?? "";
    const composed = prefix ? (rawText.trim() ? `${prefix}\n${rawText}` : prefix) : rawText;
    const loadedList = this.resolveAttachments(refs);
    if (!loadedList.length) return { content: composed, attachments: [] };
    const attachments = loadedList.map((e) => this.toChatAttachment(e.record));
    const marker = `${MARKER_START}${JSON.stringify(attachments).replaceAll(">", "\\u003e")}${MARKER_END}`;
    const lines = [CONTEXT_PREFIX, "以下附件已持久化保存到上传目录。图片作为视觉输入；音频如附有文字稿可据其理解内容，其余音视频仅提供资源路径，不代表模型已读取媒体内容："];
    const images: ImageContent[] = [];
    for (const loaded of loadedList) {
      const { record: r, filePath } = loaded;
      lines.push(`- [${r.kind}] ${r.name} (${r.mimeType}, ${formatBytes(r.size)}) -> ${filePath}`);
      if (r.kind === "audio" && r.transcript?.status !== "failed" && r.transcript?.text) lines.push(`<audio_transcript>\n${r.transcript.text}\n</audio_transcript>`);
      if (r.kind === "image") {
        try { images.push({ type: "image", data: this.readUploadBytes(loaded).toString("base64"), mimeType: r.mimeType }); }
        catch { lines.push(`  (图片读取失败，路径: ${filePath})`); }
      } else if (r.size <= MAX_INLINE_TEXT_BYTES && (r.mimeType.startsWith("text/") || TEXT_SNIPPET_MIMES.has(r.mimeType))) {
        try {
          const bytes = this.readUploadBytes(loaded);
          if (bytes.byteLength > 0 && !bytes.subarray(0, Math.min(bytes.length, 4096)).includes(0)) {
            let txt = bytes.toString("utf8");
            if (txt.length > MAX_INLINE_TEXT_CHARS) txt = `${txt.slice(0, MAX_INLINE_TEXT_CHARS)}\n... [truncated]`;
            lines.push(`<file_content name="${r.name.replaceAll('"', '\\"')}">\n${txt}\n</file_content>`);
          }
        } catch {}
      }
    }
    const parts: Array<TextContent | ImageContent> = [{ type: "text", text: composed ? `${marker}\n${composed}` : marker }, { type: "text", text: lines.join("\n") }, ...images];
    return { content: parts, attachments };
  }
}

function stripMarker(raw: string): { text: string; attachments: ChatAttachment[] } {
  const end = raw.startsWith(MARKER_START) ? raw.indexOf(MARKER_END, MARKER_START.length) : -1;
  if (end < 0) return { text: raw, attachments: [] };
  let attachments: ChatAttachment[] = [];
  try {
    const parsed = JSON.parse(raw.slice(MARKER_START.length, end));
    if (Array.isArray(parsed)) {
      attachments = parsed.filter((i): i is ChatAttachment => Boolean(i && typeof i === "object" && typeof i.id === "string" && typeof i.name === "string" && typeof i.mimeType === "string" && typeof i.url === "string"));
    }
  } catch { return { text: raw, attachments: [] }; }
  return { text: raw.slice(end + MARKER_END.length).replace(/^\r?\n/, ""), attachments };
}

export function parseUserEntryContent(content: UserMessage["content"]): { text: string; attachments: ChatAttachment[] } {
  if (typeof content === "string") return stripMarker(content);
  const texts: string[] = [];
  const attachments: ChatAttachment[] = [];
  const seen = new Set<string>();
  for (const block of content) {
    if (block.type !== "text" || block.text.startsWith(CONTEXT_PREFIX)) continue;
    const { text, attachments: found } = stripMarker(block.text);
    for (const att of found) {
      if (!seen.has(att.id)) {
        seen.add(att.id);
        attachments.push(att);
      }
    }
    if (text) texts.push(text);
  }
  return { text: texts.join("\n"), attachments };
}
