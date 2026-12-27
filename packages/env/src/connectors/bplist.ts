/** Zero-dependency, bounded Apple binary property list (bplist00) reader. */

const MAGIC = "bplist00";
const MAX_PLIST_BYTES = 256 * 1024;
const MAX_OBJECTS = 512;
const MAX_DEPTH = 12;
const MAX_STRING_BYTES = 64 * 1024;
const APPLE_EPOCH_OFFSET_MS = 978_307_200_000;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export type PlistValue = null | boolean | number | string | Uint8Array | PlistValue[] | Record<string, unknown>;
export interface ParsedNotificationPlist {
  title: string; subtitle: string; body: string; threadId?: string; identifier?: string; appId?: string;
}

function readUIntBE(buf: Uint8Array, offset: number, size: number): number {
  if (offset < 0 || offset + size > buf.byteLength || size < 1 || size > 8) throw new Error("bplist_out_of_bounds");
  let value = 0;
  for (let i = 0; i < size; i += 1) value = value * 256 + buf[offset + i]!;
  if (!Number.isSafeInteger(value)) throw new Error("bplist_integer_overflow");
  return value;
}

function readInt64BE(buf: Uint8Array, offset: number): number {
  if (offset < 0 || offset + 8 > buf.byteLength) throw new Error("bplist_out_of_bounds");
  const num = Number(new DataView(buf.buffer, buf.byteOffset + offset, 8).getBigInt64(0, false));
  return Number.isFinite(num) ? num : 0;
}

function readLength(buf: Uint8Array, pos: number, info: number, maxOffset: number): { length: number; nextPos: number } {
  if (info !== 0x0f) return { length: info, nextPos: pos };
  if (pos >= maxOffset) throw new Error("bplist_out_of_bounds");
  const marker = buf[pos]!, size = 1 << (marker & 0x0f);
  if ((marker & 0xf0) !== 0x10 || size > 8) throw new Error("bplist_invalid_length");
  if (pos + 1 + size > maxOffset) throw new Error("bplist_out_of_bounds");
  const length = size === 8 ? readInt64BE(buf, pos + 1) : readUIntBE(buf, pos + 1, size);
  if (length < 0 || !Number.isSafeInteger(length)) throw new Error("bplist_invalid_length");
  return { length, nextPos: pos + 1 + size };
}

function decodeUtf16BE(buf: Uint8Array, offset: number, codeUnits: number, maxOffset: number): string {
  const byteLength = codeUnits * 2;
  if (byteLength > MAX_STRING_BYTES || offset + byteLength > maxOffset) throw new Error("bplist_string_too_large");
  const swapped = Buffer.allocUnsafe(byteLength);
  for (let i = 0; i < byteLength; i += 2) { swapped[i] = buf[offset + i + 1]!; swapped[i + 1] = buf[offset + i]!; }
  return swapped.toString("utf16le");
}

export function parseBinaryPlist(input: Uint8Array): PlistValue {
  if (!(input instanceof Uint8Array) || input.byteLength < 40 || input.byteLength > MAX_PLIST_BYTES) throw new Error("bplist_invalid_size");
  for (let i = 0; i < MAGIC.length; i += 1) if (input[i] !== MAGIC.charCodeAt(i)) throw new Error("bplist_invalid_magic");
  const trailer = input.byteLength - 32;
  const offsetIntSize = input[trailer + 6]!, refSize = input[trailer + 7]!;
  const numObjects = readUIntBE(input, trailer + 8, 8);
  const topObject = readUIntBE(input, trailer + 16, 8);
  const tableOffset = readUIntBE(input, trailer + 24, 8);
  if (
    offsetIntSize < 1 || offsetIntSize > 8 || refSize < 1 || refSize > 8 ||
    numObjects < 1 || numObjects > MAX_OBJECTS || topObject >= numObjects ||
    tableOffset < 8 || tableOffset + numObjects * offsetIntSize > trailer
  ) throw new Error("bplist_invalid_trailer");

  const offsets = Array.from({ length: numObjects }, (_, i) => {
    const off = readUIntBE(input, tableOffset + i * offsetIntSize, offsetIntSize);
    if (off < 8 || off >= tableOffset) throw new Error("bplist_invalid_offset");
    return off;
  });
  const visiting = new Set<number>();
  let visited = 0;

  const parseObject = (index: number, depth: number): PlistValue => {
    if (index < 0 || index >= numObjects) throw new Error("bplist_invalid_ref");
    if (depth > MAX_DEPTH) throw new Error("bplist_max_depth");
    if (visiting.has(index)) throw new Error("bplist_cycle");
    if (++visited > MAX_OBJECTS * 2) throw new Error("bplist_object_budget");
    visiting.add(index);
    try {
      const start = offsets[index]!, marker = input[start]!, kind = (marker & 0xf0) >> 4, info = marker & 0x0f;
      if (kind === 0x0) return info === 0x8 ? false : info === 0x9 ? true : null;
      if (kind === 0x1) {
        const size = 1 << info;
        if (size > 8) throw new Error("bplist_int_too_large");
        if (start + 1 + size > tableOffset) throw new Error("bplist_out_of_bounds");
        return size === 8 ? readInt64BE(input, start + 1) : readUIntBE(input, start + 1, size);
      }
      if (kind === 0x2) {
        const size = 1 << info;
        if ((size !== 4 && size !== 8) || start + 1 + size > tableOffset) {
          throw new Error(size !== 4 && size !== 8 ? "bplist_invalid_real" : "bplist_out_of_bounds");
        }
        const view = new DataView(input.buffer, input.byteOffset + start + 1, size);
        return size === 4 ? view.getFloat32(0, false) : view.getFloat64(0, false);
      }
      if (kind === 0x3) {
        if (info !== 0x3 || start + 9 > tableOffset) throw new Error("bplist_invalid_date");
        const sec = new DataView(input.buffer, input.byteOffset + start + 1, 8).getFloat64(0, false);
        return Number.isFinite(sec) ? Math.round(APPLE_EPOCH_OFFSET_MS + sec * 1000) : 0;
      }
      if (kind === 0x4 || kind === 0x5) {
        const { length, nextPos } = readLength(input, start + 1, info, tableOffset);
        if (length > MAX_STRING_BYTES || nextPos + length > tableOffset) {
          throw new Error(kind === 0x4 ? "bplist_data_too_large" : "bplist_string_too_large");
        }
        return kind === 0x4
          ? input.slice(nextPos, nextPos + length)
          : Buffer.from(input.buffer, input.byteOffset + nextPos, length).toString("latin1");
      }
      if (kind === 0x6) {
        const { length, nextPos } = readLength(input, start + 1, info, tableOffset);
        return decodeUtf16BE(input, nextPos, length, tableOffset);
      }
      if (kind === 0x8) {
        const size = info + 1;
        if (size > 8) throw new Error("bplist_uid_too_large");
        if (start + 1 + size > tableOffset) throw new Error("bplist_out_of_bounds");
        return readUIntBE(input, start + 1, size);
      }
      if (kind === 0xa || kind === 0xc) {
        const { length, nextPos } = readLength(input, start + 1, info, tableOffset);
        if (length > MAX_OBJECTS || nextPos + length * refSize > tableOffset) throw new Error("bplist_array_too_large");
        return Array.from({ length }, (_, i) => parseObject(readUIntBE(input, nextPos + i * refSize, refSize), depth + 1));
      }
      if (kind === 0xd) {
        const { length, nextPos } = readLength(input, start + 1, info, tableOffset);
        if (length > MAX_OBJECTS || nextPos + length * 2 * refSize > tableOffset) throw new Error("bplist_dict_too_large");
        const dict: Record<string, unknown> = Object.create(null);
        for (let i = 0; i < length; i += 1) {
          const key = parseObject(readUIntBE(input, nextPos + i * refSize, refSize), depth + 1);
          const value = parseObject(readUIntBE(input, nextPos + (length + i) * refSize, refSize), depth + 1);
          if (typeof key === "string" && !UNSAFE_KEYS.has(key)) dict[key] = value;
        }
        return dict;
      }
      return null;
    } finally { visiting.delete(index); }
  };
  return parseObject(topObject, 0);
}

const asStr = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\0/g, "").trim().slice(0, max) : "");
const asRec = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array) ? (v as Record<string, unknown>) : undefined;

export function extractNotificationPlist(blob: Uint8Array): ParsedNotificationPlist | null {
  let root: PlistValue;
  try { root = parseBinaryPlist(blob); } catch { return null; }
  const dict = asRec(root);
  if (!dict) return null;
  const req = asRec(dict.req) ?? dict;
  return {
    title: asStr(req.titl ?? req.title, 1_000), subtitle: asStr(req.subt ?? req.subtitle, 1_000), body: asStr(req.body, 4_000),
    threadId: asStr(req.thrd ?? req.thread, 256) || undefined,
    identifier: asStr(req.iden ?? req.ident ?? dict.iden, 200) || undefined,
    appId: asStr(dict.app, 255) || undefined,
  };
}
