// SPDX-License-Identifier: Apache-2.0
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export function base64Encode(bytes: Uint8Array): string {
  const pieces: string[] = [];
  for (let i = 0; i < bytes.length; i += 16_384) {
    pieces.push(String.fromCharCode(...bytes.subarray(i, i + 16_384)));
  }
  return btoa(pieces.join(""));
}

export function base64Decode(text: string): Uint8Array<ArrayBuffer> {
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const digits = text.slice(0, text.length - pad);
  const last = B64_ALPHABET.indexOf(digits.charAt(digits.length - 1));
  const unused = pad === 2 ? 15 : pad === 1 ? 3 : 0;
  if (text.length % 4 || /[^A-Za-z0-9+/]/.test(digits) || (last & unused)) throw new TypeError("invalid_base64");
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}

export const base64UrlEncode = (bytes: Uint8Array): string =>
  base64Encode(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 4 === 1 || /[^A-Za-z0-9_-]/.test(text)) throw new TypeError("invalid_base64url");
  return base64Decode(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - text.length % 4) % 4));
}

export const hexEncode = (bytes: Uint8Array): string =>
  Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");

export function hexDecode(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 2 || /[^a-fA-F0-9]/.test(text)) throw new TypeError("invalid_hex");
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export const utf8Encode = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text);
export const utf8Decode = (bytes: Uint8Array): string => decoder.decode(bytes);
export const toArrayBufferBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => Uint8Array.from(bytes);

export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let off = 0;
  for (const part of parts) { out.set(part, off); off += part.length; }
  return out;
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBufferBytes(bytes)));
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = Number(a.length !== b.length);
  for (let i = 0, len = Math.max(a.length, b.length); i < len; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

// --- RFC 8949 deterministic CBOR decoder ---

export type CborKey = string | number;
export type CborValue = CborKey | boolean | null | Uint8Array | CborValue[] | Map<CborKey, CborValue>;
export interface CborDecodeOptions { maxBytes?: number; maxDepth?: number; maxCollectionLength?: number }

function cborLimit(requested: number | undefined, maximum: number): number {
  if (requested === undefined) return maximum;
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > maximum) throw new RangeError("Invalid CBOR limit");
  return requested;
}

function bytesPrecede(left: Uint8Array, right: Uint8Array): boolean {
  for (let i = 0, len = Math.min(left.length, right.length); i < len; i++) {
    if (left[i] !== right[i]) return left[i]! < right[i]!;
  }
  return left.length < right.length;
}

export function decodeCborPrefix(
  bytes: Uint8Array, offset = 0, options: CborDecodeOptions = {},
): { value: CborValue; bytesRead: number } {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length) throw new RangeError("Invalid CBOR offset");
  const end = Math.min(bytes.length, offset + cborLimit(options.maxBytes, 65_536));
  const maxDepth = cborLimit(options.maxDepth, 16);
  const maxColl = cborLimit(options.maxCollectionLength, 256);
  let cursor = offset;

  const take = (len: number): Uint8Array => {
    if (len > end - cursor) throw new Error("Truncated or oversized CBOR item");
    const slice = bytes.subarray(cursor, cursor + len);
    cursor += len;
    return slice;
  };
  const readArg = (info: number): number => {
    if (info < 24) return info;
    if (info > 27) throw new Error("Unsupported CBOR length");
    const width = 2 ** (info - 24);
    let val = 0;
    for (const octet of take(width)) val = val * 256 + octet;
    if (val < (width === 1 ? 24 : 2 ** (4 * width)) || !Number.isSafeInteger(val)) {
      throw new Error("Invalid CBOR integer encoding");
    }
    return val;
  };
  const read = (depth: number): CborValue => {
    const first = take(1)[0]!;
    const major = first >>> 5;
    const info = first & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error("Unsupported CBOR simple value");
    }
    const val = readArg(info);
    if (major === 0) return val;
    if (major === 1 && val < Number.MAX_SAFE_INTEGER) return -1 - val;
    if (major === 2) return take(val);
    if (major === 3) return utf8Decode(take(val));
    if (major !== 4 && major !== 5) throw new Error("Unsupported CBOR type");
    if (depth >= maxDepth || val > maxColl) throw new Error("CBOR collection exceeds limit");
    if (major === 4) return Array.from({ length: val }, () => read(depth + 1));
    const map = new Map<CborKey, CborValue>();
    let prev: Uint8Array | undefined;
    for (let i = 0; i < val; i++) {
      const start = cursor;
      const key = read(depth + 1);
      if (typeof key !== "string" && typeof key !== "number") throw new Error("Invalid CBOR map key");
      const encoded = bytes.subarray(start, cursor);
      if (prev && !bytesPrecede(prev, encoded)) throw new Error("Duplicate or unordered CBOR map key");
      map.set(key, read(depth + 1));
      prev = encoded;
    }
    return map;
  };

  return { value: read(0), bytesRead: cursor - offset };
}

export function decodeCbor(bytes: Uint8Array, options?: CborDecodeOptions): CborValue {
  const { value, bytesRead } = decodeCborPrefix(bytes, 0, options);
  if (bytesRead !== bytes.length) throw new Error("Unexpected bytes following CBOR item");
  return value;
}

// --- Strict ASN.1 DER parser & ECDSA P1363 converter ---

export class DerReader {
  #cursor = 0;
  constructor(private readonly bytes: Uint8Array) {
    if (bytes.length > 65_536) throw new RangeError("DER value exceeds limit");
  }
  get done(): boolean { return this.#cursor === this.bytes.length; }
  peek(): number | undefined { return this.bytes[this.#cursor]; }
  read(expectedTag?: number) {
    const start = this.#cursor;
    if (this.bytes.length - start < 2) throw new Error("Truncated DER header");
    const tag = this.bytes[this.#cursor++]!;
    if (tag === 0 || (tag & 31) === 31 || (expectedTag !== undefined && tag !== expectedTag)) {
      throw new Error("Invalid DER tag");
    }
    let len = this.bytes[this.#cursor++]!;
    if (len >= 128) {
      const width = len - 128;
      if (width === 0 || width > 3 || this.bytes.length - this.#cursor < width || this.bytes[this.#cursor] === 0) {
        throw new Error("Invalid DER length");
      }
      len = 0;
      for (let i = 0; i < width; i++) len = len * 256 + this.bytes[this.#cursor++]!;
      if (len < 128) throw new Error("Nonminimal DER length");
    }
    if (len > this.bytes.length - this.#cursor) throw new Error("Truncated DER value");
    const value = this.bytes.subarray(this.#cursor, this.#cursor + len);
    this.#cursor += len;
    return { tag, value, encoded: this.bytes.subarray(start, this.#cursor) };
  }
  finish(): void { if (!this.done) throw new Error("Unexpected trailing DER data"); }
}

export function singleDer(bytes: Uint8Array, tag: number): Uint8Array {
  const reader = new DerReader(bytes);
  const el = reader.read(tag);
  reader.finish();
  return el.value;
}

export function validateDerStructure(bytes: Uint8Array): void {
  let count = 0;
  const visit = (contents: Uint8Array, depth: number) => {
    const reader = new DerReader(contents);
    while (!reader.done) {
      if (++count > 2048) throw new Error("Too many DER elements");
      const { tag, value } = reader.read();
      const constructed = (tag & 0x20) !== 0;
      const num = tag & 31;
      if ((tag & 0xc0) === 0 && constructed !== (num === 16 || num === 17)) {
        throw new Error("Invalid primitive or constructed DER form");
      }
      if (constructed) {
        if (depth >= 16) throw new Error("Excessive DER nesting");
        visit(value, depth + 1);
      } else if (tag === 0x01 && (value.length !== 1 || (value[0] !== 0 && value[0] !== 255))) {
        throw new Error("Invalid DER boolean");
      } else if (tag === 0x02 || tag === 0x0a) {
        const first = value[0];
        if (first === undefined
          || (value.length > 1 && ((first === 0 && value[1]! < 128) || (first === 255 && value[1]! >= 128)))) {
          throw new Error("Invalid signed DER integer");
        }
      } else if (tag === 0x03) bitString(value, false);
      else if (tag === 0x05 && value.length) throw new Error("Invalid DER NULL");
      else if (tag === 0x06) derOid(value);
    }
  };
  visit(bytes, 0);
}

export function naturalInteger(bytes: Uint8Array, maxOctets: number): Uint8Array {
  if (!bytes.length || bytes.length > maxOctets + 1 || bytes[0]! >= 128) throw new Error("Invalid DER integer");
  if (bytes.length > 1 && bytes[0] === 0) {
    if (bytes[1]! < 128) throw new Error("Nonminimal DER integer");
    return bytes.subarray(1);
  }
  if (bytes.length > maxOctets) throw new Error("Oversized DER integer");
  return bytes;
}

export function derOid(bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > 64) throw new Error("Invalid OID length");
  const arcs: bigint[] = [];
  let val = 0n;
  let fresh = true;
  for (const octet of bytes) {
    if (fresh && octet === 128) throw new Error("Nonminimal OID arc");
    val = (val << 7n) | BigInt(octet & 127);
    fresh = octet < 128;
    if (fresh) { arcs.push(val); val = 0n; }
  }
  if (!fresh) throw new Error("Truncated OID arc");
  const head = arcs.shift()!;
  const first = head < 40n ? 0n : head < 80n ? 1n : 2n;
  return [first, head - first * 40n, ...arcs].join(".");
}

export function bitString(bytes: Uint8Array, aligned: boolean): Uint8Array {
  const unused = bytes[0];
  if (unused === undefined || unused > 7 || (aligned && unused !== 0)) throw new Error("Invalid DER bit string");
  if (unused && (bytes.length === 1 || (bytes[bytes.length - 1]! & ((1 << unused) - 1)) !== 0)) {
    throw new Error("Invalid DER bit string padding");
  }
  return bytes.subarray(1);
}

export type EcScalarSize = 32 | 48;
const EC_ORDERS = {
  32: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  48: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
} as const;

export function validP1363(signature: Uint8Array, size: EcScalarSize): boolean {
  if (!(size === 32 || size === 48) || signature.length !== size * 2) return false;
  for (let off = 0; off < signature.length; off += size) {
    let scalar = 0n;
    for (const byte of signature.subarray(off, off + size)) scalar = (scalar << 8n) | BigInt(byte);
    if (scalar === 0n || scalar >= EC_ORDERS[size]) return false;
  }
  return true;
}

export function derEcdsaToP1363(der: Uint8Array, size: EcScalarSize = 32): Uint8Array<ArrayBuffer> {
  if (!(size === 32 || size === 48) || der.length > 2 * size + 8) throw new Error("Invalid ECDSA signature length");
  const reader = new DerReader(singleDer(der, 0x30));
  const out = new Uint8Array(2 * size);
  for (let i = 1; i <= 2; i++) {
    const int = naturalInteger(reader.read(0x02).value, size);
    out.set(int, i * size - int.length);
  }
  reader.finish();
  if (!validP1363(out, size)) throw new Error("Invalid ECDSA scalar");
  return out;
}
