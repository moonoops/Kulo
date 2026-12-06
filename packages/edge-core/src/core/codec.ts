// SPDX-License-Identifier: Apache-2.0
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
export type WebCryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

export function base64Encode(bytes: Uint8Array): string {
  const out: string[] = [];
  for (let i = 0; i < bytes.length; i += 16_384) out.push(String.fromCharCode(...bytes.subarray(i, i + 16_384)));
  return btoa(out.join(""));
}
export function base64Decode(text: string): Uint8Array<ArrayBuffer> {
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const d = text.slice(0, text.length - pad);
  if (text.length % 4 || /[^A-Za-z0-9+/]/.test(d) || (B64.indexOf(d.charAt(d.length - 1)) & (pad === 2 ? 15 : pad === 1 ? 3 : 0))) {
    throw new TypeError("invalid_base64");
  }
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}
export const base64UrlEncode = (b: Uint8Array): string =>
  base64Encode(b).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 4 === 1 || /[^A-Za-z0-9_-]/.test(text)) throw new TypeError("invalid_base64url");
  return base64Decode(text.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - text.length % 4) % 4));
}
export const hexEncode = (b: Uint8Array): string => Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
export function hexDecode(text: string): Uint8Array<ArrayBuffer> {
  if (text.length % 2 || /[^a-fA-F0-9]/.test(text)) throw new TypeError("invalid_hex");
  return Uint8Array.from({ length: text.length / 2 }, (_, i) => Number.parseInt(text.slice(i * 2, i * 2 + 2), 16));
}
export const utf8Encode = (s: string): Uint8Array<ArrayBuffer> => enc.encode(s);
export const utf8Decode = (b: Uint8Array): string => dec.decode(b);
export const nullJoin = (...parts: (string | number)[]): Uint8Array<ArrayBuffer> => enc.encode(parts.join("\0"));
export const toArrayBufferBytes = (b: Uint8Array): Uint8Array<ArrayBuffer> => Uint8Array.from(b);
export function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
export const sha256 = async (b: Uint8Array): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBufferBytes(b)));
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = Number(a.length !== b.length);
  for (let i = 0, n = Math.max(a.length, b.length); i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

// --- RFC 8949 deterministic CBOR decoder ---
export type CborKey = string | number;
export type CborValue = CborKey | boolean | null | Uint8Array | CborValue[] | Map<CborKey, CborValue>;
export interface CborDecodeOptions { maxBytes?: number; maxDepth?: number; maxCollectionLength?: number }
const cborLimit = (req: number | undefined, max: number) => {
  if (req === undefined) return max;
  if (!Number.isSafeInteger(req) || req < 0 || req > max) throw new RangeError("Invalid CBOR limit");
  return req;
};
function bytesPrecede(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0, n = Math.min(a.length, b.length); i < n; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return a.length < b.length;
}
export function decodeCborPrefix(
  bytes: Uint8Array, offset = 0, opts: CborDecodeOptions = {},
): { value: CborValue; bytesRead: number } {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length) throw new RangeError("Invalid CBOR offset");
  const end = Math.min(bytes.length, offset + cborLimit(opts.maxBytes, 65_536));
  const maxDepth = cborLimit(opts.maxDepth, 16);
  const maxColl = cborLimit(opts.maxCollectionLength, 256);
  let cur = offset;
  const take = (n: number): Uint8Array => {
    if (n > end - cur) throw new Error("Truncated CBOR");
    const s = bytes.subarray(cur, cur + n);
    cur += n;
    return s;
  };
  const readArg = (info: number): number => {
    if (info < 24) return info;
    if (info > 27) throw new Error("Unsupported CBOR length");
    const w = 2 ** (info - 24);
    const val = take(w).reduce((a, o) => a * 256 + o, 0);
    if (val < (w === 1 ? 24 : 2 ** (4 * w)) || !Number.isSafeInteger(val)) throw new Error("Invalid CBOR int");
    return val;
  };
  const read = (depth: number): CborValue => {
    const b = take(1)[0]!;
    const major = b >>> 5;
    const info = b & 31;
    if (major === 7) {
      if (info >= 20 && info <= 22) return info === 22 ? null : info === 21;
      throw new Error("Unsupported CBOR simple");
    }
    const val = readArg(info);
    if (major === 0) return val;
    if (major === 1 && val < Number.MAX_SAFE_INTEGER) return -1 - val;
    if (major === 2) return take(val);
    if (major === 3) return utf8Decode(take(val));
    if (major !== 4 && major !== 5) throw new Error("Unsupported CBOR type");
    if (depth >= maxDepth || val > maxColl) throw new Error("CBOR limit exceeded");
    if (major === 4) return Array.from({ length: val }, () => read(depth + 1));
    const map = new Map<CborKey, CborValue>();
    let prev: Uint8Array | undefined;
    for (let i = 0; i < val; i++) {
      const start = cur;
      const key = read(depth + 1);
      if (typeof key !== "string" && typeof key !== "number") throw new Error("Invalid CBOR map key");
      const raw = bytes.subarray(start, cur);
      if (prev && !bytesPrecede(prev, raw)) throw new Error("Unordered CBOR map key");
      map.set(key, read(depth + 1));
      prev = raw;
    }
    return map;
  };
  return { value: read(0), bytesRead: cur - offset };
}
export function decodeCbor(bytes: Uint8Array, opts?: CborDecodeOptions): CborValue {
  const { value, bytesRead } = decodeCborPrefix(bytes, 0, opts);
  if (bytesRead !== bytes.length) throw new Error("Trailing CBOR bytes");
  return value;
}

// --- Strict ASN.1 DER parser & ECDSA P1363 converter ---
export class DerReader {
  #cur = 0;
  constructor(private readonly b: Uint8Array) { if (b.length > 65_536) throw new RangeError("DER limit"); }
  get done() { return this.#cur === this.b.length; }
  peek() { return this.b[this.#cur]; }
  read(expectedTag?: number) {
    const start = this.#cur;
    if (this.b.length - start < 2) throw new Error("Truncated DER");
    const tag = this.b[this.#cur++]!;
    if (tag === 0 || (tag & 31) === 31 || (expectedTag !== undefined && tag !== expectedTag)) throw new Error("Invalid DER tag");
    let len = this.b[this.#cur++]!;
    if (len >= 128) {
      const w = len - 128;
      if (w === 0 || w > 3 || this.b.length - this.#cur < w || this.b[this.#cur] === 0) throw new Error("Invalid DER length");
      len = 0;
      for (let i = 0; i < w; i++) len = len * 256 + this.b[this.#cur++]!;
      if (len < 128) throw new Error("Nonminimal DER length");
    }
    if (len > this.b.length - this.#cur) throw new Error("Truncated DER value");
    const value = this.b.subarray(this.#cur, this.#cur + len);
    this.#cur += len;
    return { tag, value, encoded: this.b.subarray(start, this.#cur) };
  }
  finish() { if (!this.done) throw new Error("Trailing DER"); }
}
export function singleDer(bytes: Uint8Array, tag: number): Uint8Array {
  const r = new DerReader(bytes);
  const { value } = r.read(tag);
  r.finish();
  return value;
}
export function validateDerStructure(bytes: Uint8Array): void {
  let count = 0;
  const visit = (contents: Uint8Array, depth: number) => {
    for (const r = new DerReader(contents); !r.done;) {
      if (++count > 2048) throw new Error("Too many DER elements");
      const { tag, value } = r.read();
      const cons = (tag & 0x20) !== 0;
      if ((tag & 0xc0) === 0 && cons !== ((tag & 31) === 16 || (tag & 31) === 17)) throw new Error("Invalid DER form");
      if (cons) {
        if (depth >= 16) throw new Error("Excessive DER nesting");
        visit(value, depth + 1);
      } else if (tag === 0x01 && (value.length !== 1 || (value[0] !== 0 && value[0] !== 255))) throw new Error("Invalid DER bool");
      else if ((tag === 0x02 || tag === 0x0a)
        && (value[0] === undefined || (value.length > 1 && ((value[0] === 0 && value[1]! < 128) || (value[0] === 255 && value[1]! >= 128))))) {
        throw new Error("Invalid DER int");
      } else if (tag === 0x03) bitString(value, false);
      else if (tag === 0x05 && value.length) throw new Error("Invalid DER NULL");
      else if (tag === 0x06) derOid(value);
    }
  };
  visit(bytes, 0);
}
export function naturalInteger(b: Uint8Array, maxOctets: number): Uint8Array {
  if (!b.length || b.length > maxOctets + 1 || b[0]! >= 128) throw new Error("Invalid DER int");
  if (b.length > 1 && b[0] === 0 && b[1]! < 128) throw new Error("Nonminimal DER int");
  const out = b.length > 1 && b[0] === 0 ? b.subarray(1) : b;
  if (out.length > maxOctets) throw new Error("Oversized DER int");
  return out;
}
export function derOid(bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > 64) throw new Error("Invalid OID");
  const arcs: bigint[] = [];
  let val = 0n;
  let fresh = true;
  for (const o of bytes) {
    if (fresh && o === 128) throw new Error("Nonminimal OID arc");
    val = (val << 7n) | BigInt(o & 127);
    if ((fresh = o < 128)) {
      arcs.push(val);
      val = 0n;
    }
  }
  if (!fresh) throw new Error("Truncated OID");
  const head = arcs.shift()!;
  const first = head < 40n ? 0n : head < 80n ? 1n : 2n;
  return [first, head - first * 40n, ...arcs].join(".");
}
export function bitString(b: Uint8Array, aligned: boolean): Uint8Array {
  const u = b[0];
  if (u === undefined || u > 7 || (aligned && u !== 0)) throw new Error("Invalid bit string");
  if (u && (b.length === 1 || (b[b.length - 1]! & ((1 << u) - 1)) !== 0)) throw new Error("Invalid bit padding");
  return b.subarray(1);
}
export type EcScalarSize = 32 | 48;
const EC_ORDERS = {
  32: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  48: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
} as const;
export function validP1363(sig: Uint8Array, size: EcScalarSize): boolean {
  const order = EC_ORDERS[size];
  if (!order || sig.length !== size * 2) return false;
  for (let off = 0; off < sig.length; off += size) {
    const s = sig.subarray(off, off + size).reduce((a, byte) => (a << 8n) | BigInt(byte), 0n);
    if (s === 0n || s >= order) return false;
  }
  return true;
}
export function derEcdsaToP1363(der: Uint8Array, size: EcScalarSize = 32): Uint8Array<ArrayBuffer> {
  if (!EC_ORDERS[size] || der.length > 2 * size + 8) throw new Error("Invalid ECDSA length");
  const r = new DerReader(singleDer(der, 0x30));
  const out = new Uint8Array(2 * size);
  for (let i = 1; i <= 2; i++) {
    const int = naturalInteger(r.read(0x02).value, size);
    out.set(int, i * size - int.length);
  }
  r.finish();
  if (!validP1363(out, size)) throw new Error("Invalid ECDSA scalar");
  return out;
}
