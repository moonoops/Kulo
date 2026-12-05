/**
 * Pure leaf structural verifier for raster image base64 payloads & data URLs (PNG/JPEG/WebP/GIF <= 20 MiB).
 * Never exempts `image/svg+xml` (readable XML text must always be redacted).
 */

export const VISION_IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
export const MAX_VERIFIED_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VERIFIED_IMAGE_BASE64_CHARS = Math.ceil(MAX_VERIFIED_IMAGE_BYTES / 3) * 4;

const SYSTEM_ONE_IMAGE_FORMATS = new Set(["png", "jpeg", "jpg", "webp", "gif"]);
const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) B64_TABLE[B64_ALPHABET.charCodeAt(i)] = i;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_IHDR_PREFIX = [0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52] as const;
const PNG_IEND_CHUNK = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82] as const;

export function isVisionImageMime(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const semi = value.indexOf(";"), base = (semi >= 0 ? value.slice(0, semi) : value).trim().toLowerCase();
  return Boolean(base) && VISION_IMAGE_MIMES.has(base);
}

function isValidB64Chars(str: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = str.charCodeAt(i);
    if (code >= 128 || B64_TABLE[code]! < 0) return false;
  }
  return true;
}

function decodeBase64Range(str: string, start: number, end: number): Uint8Array {
  const len = end - start;
  const pad = len >= 2 && str.charCodeAt(end - 1) === 61 ? (str.charCodeAt(end - 2) === 61 ? 2 : 1) : 0;
  const outLen = (len >>> 2) * 3 - pad, out = new Uint8Array(outLen);
  for (let i = start, o = 0; i < end; i += 4) {
    const cCode = str.charCodeAt(i + 2), dCode = str.charCodeAt(i + 3);
    const triple = (B64_TABLE[str.charCodeAt(i)]! << 18) | (B64_TABLE[str.charCodeAt(i + 1)]! << 12)
      | ((cCode === 61 ? 0 : B64_TABLE[cCode]!) << 6) | (dCode === 61 ? 0 : B64_TABLE[dCode]!);
    out[o++] = (triple >>> 16) & 0xff;
    if (o < outLen) out[o++] = (triple >>> 8) & 0xff;
    if (o < outLen) out[o++] = triple & 0xff;
  }
  return out;
}

const u16LE = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32BE = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u32LE = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const matchBytesAt = (bytes: Uint8Array, offset: number, expected: readonly number[]) =>
  offset >= 0 && offset + expected.length <= bytes.length && expected.every((v, i) => bytes[offset + i] === v);
const matchAsciiAt = (bytes: Uint8Array, offset: number, text: string) =>
  offset >= 0 && offset + text.length <= bytes.length && Array.from(text, (ch, i) => bytes[offset + i] === ch.charCodeAt(0)).every(Boolean);

function trimTrailingZeroBytes(bytes: Uint8Array, minRemaining: number): number {
  let end = bytes.length;
  while (end > minRemaining && bytes[end - 1] === 0) end--;
  return end;
}

function detectImageKind(head: Uint8Array, byteLen: number): "png" | "jpeg" | "gif" | "webp" | undefined {
  if (byteLen >= 45 && head.length >= 24 && matchBytesAt(head, 0, PNG_MAGIC) && matchBytesAt(head, 8, PNG_IHDR_PREFIX) && u32BE(head, 16) > 0 && u32BE(head, 20) > 0) return "png";
  if (byteLen >= 12 && head.length >= 4 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff && head[3] !== 0x00 && head[3] !== 0xff) return "jpeg";
  if (byteLen >= 14 && head.length >= 10 && (matchAsciiAt(head, 0, "GIF87a") || matchAsciiAt(head, 0, "GIF89a")) && u16LE(head, 6) > 0 && u16LE(head, 8) > 0) return "gif";
  if (byteLen >= 20 && head.length >= 20 && matchAsciiAt(head, 0, "RIFF") && matchAsciiAt(head, 8, "WEBP") && matchAsciiAt(head, 12, "VP8")) {
    const chunkSize = u32LE(head, 4), subChunkSize = u32LE(head, 16), variant = head[15]!;
    if (chunkSize >= 12 && (byteLen === chunkSize + 8 || (chunkSize % 2 === 1 && byteLen === chunkSize + 9)) && subChunkSize > 0 && 20 + subChunkSize <= byteLen) {
      if ((variant === 0x20 && byteLen >= 30 && head.length >= 30 && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a)
        || (variant === 0x4c && byteLen >= 25 && head.length >= 25 && head[20] === 0x2f)
        || (variant === 0x58 && byteLen >= 30 && subChunkSize === 10)) return "webp";
    }
  }
  return undefined;
}

function verifyTail(kind: "png" | "jpeg" | "gif", tail: Uint8Array): boolean {
  if (kind === "png") return matchBytesAt(tail, trimTrailingZeroBytes(tail, PNG_IEND_CHUNK.length) - PNG_IEND_CHUNK.length, PNG_IEND_CHUNK);
  if (kind === "jpeg") { const end = trimTrailingZeroBytes(tail, 2); return end >= 2 && tail[end - 2] === 0xff && tail[end - 1] === 0xd9; }
  const end = trimTrailingZeroBytes(tail, 1);
  return end >= 1 && tail[end - 1] === 0x3b;
}

function isVerifiedBase64Range(str: string, start: number, end: number): boolean {
  const len = end - start;
  if (len < 16 || len > MAX_VERIFIED_IMAGE_BASE64_CHARS || (len & 3) !== 0) return false;
  const last = str.charCodeAt(end - 1), secondLast = str.charCodeAt(end - 2);
  const pad = last === 61 ? (secondLast === 61 ? 2 : 1) : 0;
  if (pad === 0 && secondLast === 61) return false;
  const byteLen = (len >>> 2) * 3 - pad;
  if (byteLen < 12 || byteLen > MAX_VERIFIED_IMAGE_BYTES) return false;

  const headChars = Math.min(len, 40);
  if (!isValidB64Chars(str, start, Math.min(start + headChars, end - pad))) return false;
  const kind = detectImageKind(decodeBase64Range(str, start, start + headChars), byteLen);
  if (!kind) return false;
  if (kind !== "webp") {
    const tailStart = end - Math.min(len, 64);
    if (!isValidB64Chars(str, tailStart, end - pad) || !verifyTail(kind, decodeBase64Range(str, tailStart, end))) return false;
  }
  const scanStart = start + headChars;
  return isValidB64Chars(str, scanStart, kind === "webp" ? end - pad : Math.max(scanStart, end - Math.min(len, 64)));
}

const CACHE_MAX_ENTRIES = 16, CACHE_MAX_TOTAL_CHARS = 12 * 1024 * 1024, CACHE_MAX_ITEM_CHARS = 6 * 1024 * 1024;
class BoundedVerifiedStringCache {
  readonly #entries = new Map<string, number>();
  #totalChars = 0;
  has(value: string): boolean {
    const len = this.#entries.get(value);
    if (len === undefined) return false;
    this.#entries.delete(value); this.#entries.set(value, len);
    return true;
  }
  add(value: string): void {
    const len = value.length;
    if (len > CACHE_MAX_ITEM_CHARS) return;
    if (this.has(value)) return;
    this.#entries.set(value, len);
    this.#totalChars += len;
    while (this.#entries.size > CACHE_MAX_ENTRIES || this.#totalChars > CACHE_MAX_TOTAL_CHARS) {
      const oldest = this.#entries.entries().next().value;
      if (!oldest) break;
      this.#entries.delete(oldest[0]); this.#totalChars -= oldest[1];
    }
  }
}

const verifiedBase64Cache = new BoundedVerifiedStringCache();
const verifiedDataUrlCache = new BoundedVerifiedStringCache();

export function isVerifiedImageBinaryPayload(value: unknown, declaredMime?: unknown): value is string {
  if ((declaredMime !== undefined && !isVisionImageMime(declaredMime)) || typeof value !== "string") return false;
  if (verifiedBase64Cache.has(value)) return true;
  if (!isVerifiedBase64Range(value, 0, value.length)) return false;
  verifiedBase64Cache.add(value);
  return true;
}

export function isVerifiedImageDataUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 28 || value.length > MAX_VERIFIED_IMAGE_BASE64_CHARS + 64) return false;
  if (verifiedDataUrlCache.has(value)) return true;
  const comma = value.indexOf(",", 11);
  if (comma < 0 || comma > 64) return false;
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64$/i.exec(value.slice(0, comma));
  if (!match || !VISION_IMAGE_MIMES.has(match[1]!.toLowerCase()) || !isVerifiedBase64Range(value, comma + 1, value.length)) return false;
  verifiedDataUrlCache.add(value);
  return true;
}

export function isVerifiedImageContainerValue(parent: unknown, key: string | number | undefined, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (key === "image_url" || key === "imageUrl" || key === "url" || key === "images") return isVerifiedImageDataUrl(value);
  if (!parent || typeof parent !== "object" || Array.isArray(parent)) return false;
  const rec = parent as Record<string, unknown>;
  if (key === "data") {
    const mime = rec.mimeType ?? rec.mime_type ?? rec.media_type;
    return isVisionImageMime(mime) && isVerifiedImageBinaryPayload(value, mime);
  }
  return key === "data_base64" && rec.type === "image" && typeof rec.format === "string"
    && SYSTEM_ONE_IMAGE_FORMATS.has(rec.format.trim().toLowerCase()) && isVerifiedImageBinaryPayload(value);
}
