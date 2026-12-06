/** Pure leaf structural verifier for raster image base64 payloads & data URLs (PNG/JPEG/WebP/GIF <= 20 MiB; excludes SVG). */

export const VISION_IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
export const MAX_VERIFIED_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_VERIFIED_IMAGE_BASE64_CHARS = Math.ceil(MAX_VERIFIED_IMAGE_BYTES / 3) * 4;

const SYSTEM_ONE_IMAGE_FORMATS = new Set(["png", "jpeg", "jpg", "webp", "gif"]);
const B64_TABLE = new Int8Array(128).fill(-1);
for (const [i, ch] of [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"].entries()) B64_TABLE[ch.charCodeAt(0)] = i;

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52] as const;
const PNG_IEND = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82] as const;

export const isVisionImageMime = (value: unknown): boolean =>
  typeof value === "string" && VISION_IMAGE_MIMES.has(value.split(";", 1)[0]!.trim().toLowerCase());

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
  const outLen = (len >>> 2) * 3 - pad;
  const out = new Uint8Array(outLen);
  const val = (idx: number) => (str.charCodeAt(idx) === 61 ? 0 : B64_TABLE[str.charCodeAt(idx)]!);
  for (let i = start, o = 0; i < end; i += 4) {
    const triple = (B64_TABLE[str.charCodeAt(i)]! << 18) | (B64_TABLE[str.charCodeAt(i + 1)]! << 12) | (val(i + 2) << 6) | val(i + 3);
    out[o++] = (triple >>> 16) & 0xff;
    if (o < outLen) out[o++] = (triple >>> 8) & 0xff;
    if (o < outLen) out[o++] = triple & 0xff;
  }
  return out;
}

const u16LE = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32BE = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u32LE = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
const matchAt = (bytes: Uint8Array, offset: number, expected: string | readonly number[]) =>
  offset >= 0 && offset + expected.length <= bytes.length
  && Array.from({ length: expected.length }, (_, i) => bytes[offset + i] === (typeof expected === "string" ? expected.charCodeAt(i) : expected[i])).every(Boolean);

function trimTrailingZeroBytes(bytes: Uint8Array, minRemaining: number): number {
  let end = bytes.length;
  while (end > minRemaining && bytes[end - 1] === 0) end--;
  return end;
}

function detectImageKind(head: Uint8Array, byteLen: number): "png" | "jpeg" | "gif" | "webp" | undefined {
  if (byteLen >= 45 && head.length >= 24 && matchAt(head, 0, PNG_HEAD) && u32BE(head, 16) > 0 && u32BE(head, 20) > 0) return "png";
  if (byteLen >= 12 && head.length >= 4 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff && head[3] !== 0x00 && head[3] !== 0xff) return "jpeg";
  if (byteLen >= 14 && head.length >= 10 && (matchAt(head, 0, "GIF87a") || matchAt(head, 0, "GIF89a")) && u16LE(head, 6) > 0 && u16LE(head, 8) > 0) return "gif";
  if (byteLen >= 20 && head.length >= 20 && matchAt(head, 0, "RIFF") && matchAt(head, 8, "WEBP") && matchAt(head, 12, "VP8")) {
    const chunkSize = u32LE(head, 4);
    const subChunkSize = u32LE(head, 16);
    const variant = head[15]!;
    if (chunkSize >= 12 && (byteLen === chunkSize + 8 || (chunkSize % 2 === 1 && byteLen === chunkSize + 9)) && subChunkSize > 0 && 20 + subChunkSize <= byteLen) {
      if ((variant === 0x20 && byteLen >= 30 && head.length >= 30 && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a)
        || (variant === 0x4c && byteLen >= 25 && head.length >= 25 && head[20] === 0x2f)
        || (variant === 0x58 && byteLen >= 30 && subChunkSize === 10)) return "webp";
    }
  }
  return undefined;
}

function verifyTail(kind: "png" | "jpeg" | "gif", tail: Uint8Array): boolean {
  if (kind === "png") return matchAt(tail, trimTrailingZeroBytes(tail, PNG_IEND.length) - PNG_IEND.length, PNG_IEND);
  const end = trimTrailingZeroBytes(tail, kind === "jpeg" ? 2 : 1);
  return kind === "jpeg" ? end >= 2 && tail[end - 2] === 0xff && tail[end - 1] === 0xd9 : end >= 1 && tail[end - 1] === 0x3b;
}

function isVerifiedBase64Range(str: string, start: number, end: number): boolean {
  const len = end - start;
  if (len < 16 || len > MAX_VERIFIED_IMAGE_BASE64_CHARS || (len & 3) !== 0) return false;
  const last = str.charCodeAt(end - 1);
  const secondLast = str.charCodeAt(end - 2);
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

function cachedVerifier(check: (value: string) => boolean): (value: string) => boolean {
  const entries = new Map<string, number>();
  let totalChars = 0;
  return (value: string) => {
    const len = entries.get(value);
    if (len !== undefined) {
      entries.delete(value);
      entries.set(value, len);
      return true;
    }
    if (!check(value)) return false;
    if (value.length <= 6 * 1024 * 1024) {
      entries.set(value, value.length);
      totalChars += value.length;
      while (entries.size > 16 || totalChars > 12 * 1024 * 1024) {
        const oldest = entries.entries().next().value;
        if (!oldest) break;
        entries.delete(oldest[0]);
        totalChars -= oldest[1];
      }
    }
    return true;
  };
}

const verifyBase64Cached = cachedVerifier((s) => isVerifiedBase64Range(s, 0, s.length));
const verifyDataUrlCached = cachedVerifier((value) => {
  const comma = value.indexOf(",", 11);
  if (comma < 0 || comma > 64) return false;
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64$/i.exec(value.slice(0, comma));
  return Boolean(match && VISION_IMAGE_MIMES.has(match[1]!.toLowerCase()) && isVerifiedBase64Range(value, comma + 1, value.length));
});

export const isVerifiedImageBinaryPayload = (value: unknown, declaredMime?: unknown): value is string =>
  (declaredMime === undefined || isVisionImageMime(declaredMime)) && typeof value === "string" && verifyBase64Cached(value);

export const isVerifiedImageDataUrl = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 28 && value.length <= MAX_VERIFIED_IMAGE_BASE64_CHARS + 64 && verifyDataUrlCached(value);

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
