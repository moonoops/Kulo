// SPDX-License-Identifier: Apache-2.0

export type CborKey = string | number;
export type CborValue = CborKey | boolean | null | Uint8Array | CborValue[] | Map<CborKey, CborValue>;

export interface CborDecodeOptions {
  maxBytes?: number;
  maxDepth?: number;
  maxCollectionLength?: number;
}

const MAX_BYTES = 65_536;
const MAX_DEPTH = 16;
const MAX_COLLECTION_LENGTH = 256;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function limit(requested: number | undefined, maximum: number): number {
  if (requested === undefined) return maximum;
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > maximum) {
    throw new RangeError("Invalid CBOR limit");
  }
  return requested;
}

// RFC 8949 section 4.2.1 orders the complete encoded keys bytewise.
function precedes(left: Uint8Array, right: Uint8Array): boolean {
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i]! < right[i]!;
  }
  return left.length < right.length;
}

export function decodeCborPrefix(bytes: Uint8Array, offset = 0, options: CborDecodeOptions = {}): {
  value: CborValue;
  bytesRead: number;
} {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length) throw new RangeError("Invalid CBOR offset");
  const end = Math.min(bytes.length, offset + limit(options.maxBytes, MAX_BYTES));
  const maxDepth = limit(options.maxDepth, MAX_DEPTH);
  const maxCollection = limit(options.maxCollectionLength, MAX_COLLECTION_LENGTH);
  let cursor = offset;

  function take(length: number): Uint8Array {
    if (length > end - cursor) throw new Error("Truncated or oversized CBOR item");
    const start = cursor;
    cursor += length;
    return bytes.subarray(start, cursor);
  }

  function argument(info: number): number {
    if (info < 24) return info;
    if (info > 27) throw new Error("Unsupported CBOR length");
    const width = 2 ** (info - 24);
    let value = 0;
    for (const octet of take(width)) value = value * 256 + octet;
    const minimum = width === 1 ? 24 : 2 ** (4 * width);
    if (value < minimum || !Number.isSafeInteger(value)) throw new Error("Invalid CBOR integer encoding");
    return value;
  }

  function read(depth: number): CborValue {
    const first = take(1)[0]!;
    const type = first >>> 5;
    const info = first & 31;
    if (type === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw new Error("Unsupported CBOR simple value");
    }
    const value = argument(info);
    if (type === 0) return value;
    if (type === 1 && value < Number.MAX_SAFE_INTEGER) return -1 - value;
    if (type === 2) return take(value);
    if (type === 3) return decoder.decode(take(value));
    if (type !== 4 && type !== 5) throw new Error("Unsupported CBOR type");
    if (depth >= maxDepth || value > maxCollection) throw new Error("CBOR collection exceeds limit");
    if (type === 4) {
      const items: CborValue[] = [];
      for (let i = 0; i < value; i++) items.push(read(depth + 1));
      return items;
    }
    const map = new Map<CborKey, CborValue>();
    let previous: Uint8Array | undefined;
    for (let i = 0; i < value; i++) {
      const start = cursor;
      const key = read(depth + 1);
      if (typeof key !== "string" && typeof key !== "number") throw new Error("Invalid CBOR map key");
      const encoded = bytes.subarray(start, cursor);
      if (previous && !precedes(previous, encoded)) throw new Error("Duplicate or unordered CBOR map key");
      map.set(key, read(depth + 1));
      previous = encoded;
    }
    return map;
  }

  const value = read(0);
  return { value, bytesRead: cursor - offset };
}

export function decodeCbor(bytes: Uint8Array, options?: CborDecodeOptions): CborValue {
  const { value, bytesRead } = decodeCborPrefix(bytes, 0, options);
  if (bytesRead !== bytes.length) throw new Error("Unexpected bytes following CBOR item");
  return value;
}
