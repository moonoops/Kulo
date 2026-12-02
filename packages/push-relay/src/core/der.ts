// SPDX-License-Identifier: Apache-2.0

interface DerElement {
  tag: number;
  value: Uint8Array;
  encoded: Uint8Array;
}

/** A cursor is restricted to one enclosing DER value. Unread trailing fields are explicit errors. */
export class DerReader {
  #cursor = 0;
  constructor(private readonly bytes: Uint8Array) {
    if (bytes.length > 65_536) throw new RangeError("DER value exceeds limit");
  }

  get done(): boolean { return this.#cursor === this.bytes.length; }

  peek(): number | undefined { return this.bytes[this.#cursor]; }

  read(expectedTag?: number): DerElement {
    const start = this.#cursor;
    if (this.bytes.length - start < 2) throw new Error("Truncated DER header");
    const tag = this.bytes[this.#cursor++]!;
    if (tag === 0 || (tag & 31) === 31 || (expectedTag !== undefined && tag !== expectedTag)) {
      throw new Error("Invalid DER tag");
    }
    let length = this.bytes[this.#cursor++]!;
    if (length >= 128) {
      const width = length - 128;
      if (width === 0 || width > 3 || this.bytes.length - this.#cursor < width || this.bytes[this.#cursor] === 0) {
        throw new Error("Invalid DER length");
      }
      length = 0;
      for (let i = 0; i < width; i++) length = length * 256 + this.bytes[this.#cursor++]!;
      if (length < 128) throw new Error("Nonminimal DER length");
    }
    if (length > this.bytes.length - this.#cursor) throw new Error("Truncated DER value");
    const value = this.bytes.subarray(this.#cursor, this.#cursor + length);
    this.#cursor += length;
    return { tag, value, encoded: this.bytes.subarray(start, this.#cursor) };
  }

  finish(): void {
    if (!this.done) throw new Error("Unexpected trailing DER data");
  }
}

export function singleDer(bytes: Uint8Array, tag: number): Uint8Array {
  const reader = new DerReader(bytes);
  const element = reader.read(tag);
  reader.finish();
  return element.value;
}

/** Validate even the constructed fields whose original DER is retained for name and signature comparisons. */
export function validateDerStructure(bytes: Uint8Array): void {
  let elements = 0;
  function visit(contents: Uint8Array, depth: number) {
    const reader = new DerReader(contents);
    while (!reader.done) {
      if (++elements > 2048) throw new Error("Too many DER elements");
      const { tag, value } = reader.read();
      const constructed = (tag & 0x20) !== 0;
      const tagNumber = tag & 31;
      if ((tag & 0xc0) === 0 && constructed !== (tagNumber === 16 || tagNumber === 17)) {
        throw new Error("Invalid primitive or constructed DER form");
      }
      if (constructed) {
        if (depth >= 16) throw new Error("Excessive DER nesting");
        visit(value, depth + 1);
      } else if (tag === 0x01 && (value.length !== 1 || (value[0] !== 0 && value[0] !== 255))) {
        throw new Error("Invalid DER boolean");
      } else if (tag === 0x02 || tag === 0x0a) {
        const first = value[0];
        if (first === undefined || (value.length > 1 && ((first === 0 && value[1]! < 128) || (first === 255 && value[1]! >= 128)))) {
          throw new Error("Invalid signed DER integer");
        }
      } else if (tag === 0x03) {
        bitString(value, false);
      } else if (tag === 0x05 && value.length) {
        throw new Error("Invalid DER NULL");
      } else if (tag === 0x06) {
        derOid(value);
      }
    }
  }
  visit(bytes, 0);
}

export function naturalInteger(bytes: Uint8Array, maximumOctets: number): Uint8Array {
  if (!bytes.length || bytes.length > maximumOctets + 1 || bytes[0]! >= 128) throw new Error("Invalid DER integer");
  if (bytes.length > 1 && bytes[0] === 0) {
    if (bytes[1]! < 128) throw new Error("Nonminimal DER integer");
    return bytes.subarray(1);
  }
  if (bytes.length > maximumOctets) throw new Error("Oversized DER integer");
  return bytes;
}

export function derOid(bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > 64) throw new Error("Invalid OID length");
  const arcs: bigint[] = [];
  let value = 0n;
  let firstByte = true;
  for (const octet of bytes) {
    if (firstByte && octet === 128) throw new Error("Nonminimal OID arc");
    value = (value << 7n) | BigInt(octet & 127);
    firstByte = octet < 128;
    if (firstByte) {
      arcs.push(value);
      value = 0n;
    }
  }
  if (!firstByte) throw new Error("Truncated OID arc");
  const combined = arcs.shift()!;
  const first = combined < 40n ? 0n : combined < 80n ? 1n : 2n;
  return [first, combined - first * 40n, ...arcs].join(".");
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
const orders = {
  32: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  48: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
} as const;

export function validP1363(signature: Uint8Array, size: EcScalarSize): boolean {
  if (!(size === 32 || size === 48) || signature.length !== size * 2) return false;
  for (let offset = 0; offset < signature.length; offset += size) {
    let scalar = 0n;
    for (const byte of signature.subarray(offset, offset + size)) scalar = (scalar << 8n) | BigInt(byte);
    if (scalar === 0n || scalar >= orders[size]) return false;
  }
  return true;
}

/** Convert DER's signed INTEGER encodings to the two fixed-width unsigned scalars used by Web Crypto. */
export function derEcdsaToP1363(der: Uint8Array, size: EcScalarSize = 32): Uint8Array<ArrayBuffer> {
  if (!(size === 32 || size === 48) || der.length > 2 * size + 8) throw new Error("Invalid ECDSA signature length");
  const reader = new DerReader(singleDer(der, 0x30));
  const signature = new Uint8Array(2 * size);
  for (let i = 1; i <= 2; i++) {
    const integer = naturalInteger(reader.read(0x02).value, size);
    signature.set(integer, i * size - integer.length);
  }
  reader.finish();
  if (!validP1363(signature, size)) throw new Error("Invalid ECDSA scalar");
  return signature;
}
