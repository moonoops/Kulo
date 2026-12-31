import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";

/**
 * Pure TypeScript implementation of Meta's official `meta/muse-gadget-sdk`
 * Noise XX (`Noise_XX_25519_AESGCM_SHA256`) + protobuf transport framing & envelope.
 * Reference: https://github.com/meta/muse-gadget-sdk/tree/main/linux/src/musegadget/noise (Apache-2.0)
 */

const PROTOCOL_NAME = Buffer.from("Noise_XX_25519_AESGCM_SHA256", "ascii");
const DH_KEY_LEN = 32;
const AEAD_TAG_LEN = 16;
const MIN_MSG2_LEN = DH_KEY_LEN + (DH_KEY_LEN + AEAD_TAG_LEN) + AEAD_TAG_LEN;
const MAX_SAFE_NONCE = Number.MAX_SAFE_INTEGER;
const ALL_ZEROS_32 = Buffer.alloc(32);
const EMPTY_AD = Buffer.alloc(0);
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_DELIMITED = 2;
const WIRE_FIXED32 = 5;

export const MAX_NOISE_CHUNK_PAYLOAD = 65_489;
const MAX_TOTAL_CHUNKS = 256;
const MAX_ASSEMBLY_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_ASSEMBLIES = 16;

const X25519_LOW_ORDER_POINTS: readonly Buffer[] = [
  Buffer.alloc(32),
  Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]),
  Buffer.from("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800", "hex"),
  Buffer.from("5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157", "hex"),
  Buffer.from("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "hex"),
  Buffer.from("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "hex"),
  Buffer.from("eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "hex"),
];

export class MuseNoiseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuseNoiseError";
  }
}

export enum MuseServiceType {
  DAEMON = 0,
  SENTINEL = 1,
  VAULT = 2,
  AUTHD = 3,
  GADGET = 6,
}

export enum MuseResetCode {
  CODE_UNSPECIFIED = 0,
  CANCELLED = 1,
  TIMEOUT = 2,
  PROTOCOL_ERROR = 3,
  REFUSED_STREAM = 4,
  INTERNAL_ERROR = 5,
  SERVICE_UNAVAILABLE = 6,
}

export interface MuseHeader {
  key: string;
  value: string;
}

export interface MuseApplicationRequest {
  verb: string;
  path: string;
  headers?: readonly MuseHeader[];
  body?: Buffer;
  endBody?: boolean;
}

export interface MuseApplicationResponse {
  status: number;
  headers: MuseHeader[];
  body: Buffer;
  endBody: boolean;
}

export interface MuseBodyChunk {
  data: Buffer;
  endBody: boolean;
}

export interface MuseReset {
  code: MuseResetCode;
  reason: string;
}

export type MuseDecryptedFrame =
  | { kind: "response"; streamId: number; value: MuseApplicationResponse }
  | { kind: "body_chunk"; streamId: number; value: MuseBodyChunk }
  | { kind: "reset"; streamId: number; value: MuseReset };

// --- Crypto primitives ---

const sha256 = (data: Buffer): Buffer => createHash("sha256").update(data).digest();
const hmacSha256 = (key: Buffer, data: Buffer): Buffer => createHmac("sha256", key).update(data).digest();

function hkdf2(chainingKey: Buffer, ikm: Buffer): [Buffer, Buffer] {
  const tempKey = hmacSha256(chainingKey, ikm);
  const out1 = hmacSha256(tempKey, Buffer.from([1]));
  const out2 = hmacSha256(tempKey, Buffer.concat([out1, Buffer.from([2])]));
  return [out1, out2];
}

function buildNonceIv(nonce: number): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(BigInt(nonce), 4);
  return iv;
}

interface X25519Pair {
  privateKey: KeyObject;
  publicKeyBytes: Buffer;
}

function generateX25519Pair(): X25519Pair {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const publicKeyBytes = Buffer.from(spki.subarray(spki.length - DH_KEY_LEN));
  return { privateKey, publicKeyBytes };
}

function x25519Dh(privateKey: KeyObject, remotePubBytes: Buffer): Buffer {
  if (remotePubBytes.length !== DH_KEY_LEN) throw new MuseNoiseError("x25519: invalid public key length");
  for (const pt of X25519_LOW_ORDER_POINTS) {
    if (timingSafeEqual(remotePubBytes, pt)) throw new MuseNoiseError("x25519: rejected low-order public key");
  }
  const pubObj = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, remotePubBytes]),
    format: "der",
    type: "spki",
  });
  const shared = diffieHellman({ privateKey, publicKey: pubObj });
  if (timingSafeEqual(shared, ALL_ZEROS_32)) throw new MuseNoiseError("x25519: all-zero DH output");
  return shared;
}

export class MuseCipherState {
  #key?: Buffer;
  #nonce = 0;
  #poisoned = false;

  initializeKey(key: Buffer): void {
    if (this.#poisoned) throw new MuseNoiseError("CipherState poisoned");
    if (key.length !== 32) throw new MuseNoiseError("AES-256-GCM key must be 32 bytes");
    this.#key = Buffer.from(key);
    this.#nonce = 0;
  }

  encryptWithAd(ad: Buffer, plaintext: Buffer): Buffer {
    if (this.#poisoned) throw new MuseNoiseError("CipherState poisoned");
    if (!this.#key) return Buffer.from(plaintext);
    if (this.#nonce >= MAX_SAFE_NONCE) {
      this.#poisoned = true;
      throw new MuseNoiseError("CipherState nonce exhausted");
    }
    const nonce = this.#nonce++;
    try {
      const cipher = createCipheriv("aes-256-gcm", this.#key, buildNonceIv(nonce));
      cipher.setAAD(ad);
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      return Buffer.concat([ct, cipher.getAuthTag()]);
    } catch (err) {
      this.#poisoned = true;
      throw err;
    }
  }

  decryptWithAd(ad: Buffer, ciphertext: Buffer): Buffer {
    if (this.#poisoned) throw new MuseNoiseError("CipherState poisoned");
    if (!this.#key) return Buffer.from(ciphertext);
    if (ciphertext.length < AEAD_TAG_LEN) {
      this.#poisoned = true;
      throw new MuseNoiseError("CipherState ciphertext shorter than GCM tag");
    }
    if (this.#nonce >= MAX_SAFE_NONCE) {
      this.#poisoned = true;
      throw new MuseNoiseError("CipherState nonce exhausted");
    }
    const nonce = this.#nonce++;
    try {
      const body = ciphertext.subarray(0, ciphertext.length - AEAD_TAG_LEN);
      const tag = ciphertext.subarray(ciphertext.length - AEAD_TAG_LEN);
      const decipher = createDecipheriv("aes-256-gcm", this.#key, buildNonceIv(nonce));
      decipher.setAAD(ad);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      this.#poisoned = true;
      throw new MuseNoiseError("CipherState decrypt failed");
    }
  }
}

class SymmetricState {
  #ck: Buffer = Buffer.alloc(32);
  #h: Buffer = Buffer.alloc(32);
  #cipher = new MuseCipherState();

  initialize(): void {
    const padded = Buffer.alloc(32);
    PROTOCOL_NAME.copy(padded);
    this.#h = padded;
    this.#ck = Buffer.from(padded);
    this.mixHash(EMPTY_AD);
  }

  mixHash(data: Buffer): void {
    this.#h = sha256(Buffer.concat([this.#h, data]));
  }

  mixKey(ikm: Buffer): void {
    const [ck, tempK] = hkdf2(this.#ck, ikm);
    this.#ck = ck;
    this.#cipher = new MuseCipherState();
    this.#cipher.initializeKey(tempK);
  }

  encryptAndHash(plaintext: Buffer): Buffer {
    const ct = this.#cipher.encryptWithAd(this.#h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext: Buffer): Buffer {
    const pt = this.#cipher.decryptWithAd(this.#h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  split(): [MuseCipherState, MuseCipherState] {
    const [k1, k2] = hkdf2(this.#ck, EMPTY_AD);
    const c1 = new MuseCipherState();
    const c2 = new MuseCipherState();
    c1.initializeKey(k1);
    c2.initializeKey(k2);
    return [c1, c2];
  }
}

export class MuseNoiseXXInitiator {
  readonly #ss = new SymmetricState();
  #e?: X25519Pair;
  #re?: Buffer;
  #phase: "created" | "init" | "msg1" | "msg2" | "msg3" | "split" | "dead" = "created";

  initialize(): void {
    if (this.#phase !== "created") throw new MuseNoiseError("NoiseXX invalid initialize phase");
    this.#ss.initialize();
    this.#phase = "init";
  }

  writeMessage1(): Buffer {
    if (this.#phase !== "init") throw new MuseNoiseError("NoiseXX invalid writeMessage1 phase");
    try {
      this.#e = generateX25519Pair();
      this.#ss.mixHash(this.#e.publicKeyBytes);
      this.#ss.encryptAndHash(EMPTY_AD);
      this.#phase = "msg1";
      return this.#e.publicKeyBytes;
    } catch (err) {
      this.#phase = "dead";
      throw err;
    }
  }

  readMessage2(msg: Buffer): Buffer {
    if (this.#phase !== "msg1") throw new MuseNoiseError("NoiseXX invalid readMessage2 phase");
    if (msg.length < MIN_MSG2_LEN || !this.#e) {
      this.#phase = "dead";
      throw new MuseNoiseError(`NoiseXX message 2 too short (${msg.length})`);
    }
    try {
      let off = 0;
      this.#re = Buffer.from(msg.subarray(off, off + DH_KEY_LEN));
      this.#ss.mixHash(this.#re);
      off += DH_KEY_LEN;

      this.#ss.mixKey(x25519Dh(this.#e.privateKey, this.#re));
      const rs = this.#ss.decryptAndHash(msg.subarray(off, off + DH_KEY_LEN + AEAD_TAG_LEN));
      off += DH_KEY_LEN + AEAD_TAG_LEN;
      this.#ss.mixKey(x25519Dh(this.#e.privateKey, rs));

      const payload = this.#ss.decryptAndHash(msg.subarray(off));
      this.#phase = "msg2";
      return payload;
    } catch (err) {
      this.#phase = "dead";
      throw err;
    }
  }

  writeMessage3(): Buffer {
    if (this.#phase !== "msg2" || !this.#re) throw new MuseNoiseError("NoiseXX invalid writeMessage3 phase");
    try {
      const s = generateX25519Pair();
      const encS = this.#ss.encryptAndHash(s.publicKeyBytes);
      this.#ss.mixKey(x25519Dh(s.privateKey, this.#re));
      const encPayload = this.#ss.encryptAndHash(EMPTY_AD);
      this.#phase = "msg3";
      return Buffer.concat([encS, encPayload]);
    } catch (err) {
      this.#phase = "dead";
      throw err;
    }
  }

  split(): [MuseCipherState, MuseCipherState] {
    if (this.#phase !== "msg3") throw new MuseNoiseError("NoiseXX invalid split phase");
    this.#phase = "split";
    this.#e = undefined;
    this.#re = undefined;
    return this.#ss.split();
  }
}

export class MuseNoiseXXResponder {
  readonly #ss = new SymmetricState();
  #e?: X25519Pair;
  #re?: Buffer;
  #phase: "created" | "init" | "msg2" | "msg3" | "split" | "dead" = "created";

  initialize(): void {
    if (this.#phase !== "created") throw new MuseNoiseError("NoiseXX responder invalid phase");
    this.#ss.initialize();
    this.#phase = "init";
  }

  readMessage1AndWriteMessage2(msg1: Buffer, payload: Buffer = EMPTY_AD): Buffer {
    if (this.#phase !== "init" || msg1.length < DH_KEY_LEN) {
      this.#phase = "dead";
      throw new MuseNoiseError("NoiseXX responder invalid msg1");
    }
    this.#re = Buffer.from(msg1.subarray(0, DH_KEY_LEN));
    this.#ss.mixHash(this.#re);
    this.#ss.decryptAndHash(msg1.subarray(DH_KEY_LEN));
    this.#e = generateX25519Pair();
    this.#ss.mixHash(this.#e.publicKeyBytes);
    this.#ss.mixKey(x25519Dh(this.#e.privateKey, this.#re));
    const s = generateX25519Pair();
    const encS = this.#ss.encryptAndHash(s.publicKeyBytes);
    this.#ss.mixKey(x25519Dh(s.privateKey, this.#re));
    const encPayload = this.#ss.encryptAndHash(payload);
    this.#phase = "msg2";
    return Buffer.concat([this.#e.publicKeyBytes, encS, encPayload]);
  }

  readMessage3(msg3: Buffer): Buffer {
    if (this.#phase !== "msg2" || !this.#e || msg3.length < DH_KEY_LEN + AEAD_TAG_LEN * 2) {
      this.#phase = "dead";
      throw new MuseNoiseError("NoiseXX responder invalid msg3");
    }
    const rs = this.#ss.decryptAndHash(msg3.subarray(0, DH_KEY_LEN + AEAD_TAG_LEN));
    this.#ss.mixKey(x25519Dh(this.#e.privateKey, rs));
    const payload = this.#ss.decryptAndHash(msg3.subarray(DH_KEY_LEN + AEAD_TAG_LEN));
    this.#phase = "msg3";
    return payload;
  }

  split(): [MuseCipherState, MuseCipherState] {
    if (this.#phase !== "msg3") throw new MuseNoiseError("NoiseXX responder invalid split");
    this.#phase = "split";
    const [initiatorSend, responderSend] = this.#ss.split();
    return [responderSend, initiatorSend];
  }
}

// --- Minimal protobuf wire helpers ---

function encodeVarintBig(value: bigint): Buffer {
  let v = value;
  const out: number[] = [];
  do {
    const byte = Number(v & 0x7fn);
    v >>= 7n;
    out.push(v > 0n ? byte | 0x80 : byte);
  } while (v > 0n);
  return Buffer.from(out);
}

const encodeKey = (field: number, wire: number): Buffer => encodeVarintBig(BigInt((field << 3) | wire));
const varintField = (field: number, v: number | bigint): Buffer => {
  const bv = typeof v === "bigint" ? v : BigInt(v);
  const unsigned = bv < 0n ? bv + (1n << 64n) : bv;
  return Buffer.concat([encodeKey(field, WIRE_VARINT), encodeVarintBig(unsigned)]);
};
const bytesField = (field: number, b: Buffer): Buffer =>
  Buffer.concat([encodeKey(field, WIRE_DELIMITED), encodeVarintBig(BigInt(b.length)), b]);
const stringField = (field: number, s: string): Buffer => bytesField(field, Buffer.from(s, "utf8"));

function readVarint(buf: Buffer, offset: number): [bigint, number] {
  let val = 0n;
  let shift = 0n;
  for (let i = 0; i < 10; i++) {
    if (offset >= buf.length) throw new MuseNoiseError("truncated varint");
    const b = buf[offset++]!;
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [val, offset];
    shift += 7n;
  }
  throw new MuseNoiseError("malformed varint");
}

function readDelimited(buf: Buffer, offset: number): [Buffer, number] {
  const [len, next] = readVarint(buf, offset);
  const end = next + Number(len);
  if (end > buf.length) throw new MuseNoiseError("truncated delimited field");
  return [buf.subarray(next, end), end];
}

function skipField(buf: Buffer, offset: number, wire: number): number {
  if (wire === WIRE_VARINT) return readVarint(buf, offset)[1];
  if (wire === WIRE_FIXED64) return offset + 8;
  if (wire === WIRE_DELIMITED) return readDelimited(buf, offset)[1];
  if (wire === WIRE_FIXED32) return offset + 4;
  throw new MuseNoiseError(`unsupported wire type ${wire}`);
}

const toSigned64 = (raw: bigint): bigint => (raw >= (1n << 63n) ? raw - (1n << 64n) : raw);
const toSigned32 = (raw: bigint): number => Number(BigInt.asIntN(32, raw));

// --- Framing & Envelope codecs ---

export function encodeNoiseFrames(payload: Buffer): Buffer[] {
  const chunkId = randomBytes(8).readBigInt64BE(0);
  const totalChunks = Math.max(1, Math.ceil(payload.length / MAX_NOISE_CHUNK_PAYLOAD));
  if (totalChunks > MAX_TOTAL_CHUNKS) throw new MuseNoiseError("payload too large for Noise framing");
  const frames: Buffer[] = [];
  for (let idx = 0; idx < totalChunks; idx++) {
    const slice = payload.subarray(idx * MAX_NOISE_CHUNK_PAYLOAD, (idx + 1) * MAX_NOISE_CHUNK_PAYLOAD);
    const parts: Buffer[] = [];
    if (chunkId !== 0n) parts.push(varintField(1, chunkId));
    if (idx !== 0) parts.push(varintField(2, idx));
    parts.push(varintField(3, totalChunks));
    if (slice.length > 0) parts.push(bytesField(4, slice));
    frames.push(Buffer.concat(parts));
  }
  return frames;
}

export class NoiseFrameDecoder {
  readonly #pending = new Map<bigint, { chunks: Map<number, Buffer>; total: number; bytes: number }>();

  decode(raw: Buffer): Buffer | null {
    let chunkId = 0n;
    let chunkIndex = 0;
    let totalChunks = 1;
    let payload: Buffer = EMPTY_AD;
    let off = 0;
    while (off < raw.length) {
      const [key, next] = readVarint(raw, off);
      const field = Number(key >> 3n);
      const wire = Number(key & 7n);
      off = next;
      if (field === 1 && wire === WIRE_VARINT) { const [v, n] = readVarint(raw, off); chunkId = toSigned64(v); off = n; }
      else if (field === 2 && wire === WIRE_VARINT) { const [v, n] = readVarint(raw, off); chunkIndex = Number(v); off = n; }
      else if (field === 3 && wire === WIRE_VARINT) { const [v, n] = readVarint(raw, off); totalChunks = Number(v); off = n; }
      else if (field === 4 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(raw, off); payload = Buffer.from(b); off = n; }
      else off = skipField(raw, off, wire);
    }
    if (totalChunks < 1 || totalChunks > MAX_TOTAL_CHUNKS || chunkIndex < 0 || chunkIndex >= totalChunks) {
      throw new MuseNoiseError("invalid NoiseTransportFrame chunk header");
    }
    if (totalChunks === 1) return payload;
    let asm = this.#pending.get(chunkId);
    if (!asm) {
      if (this.#pending.size >= MAX_PENDING_ASSEMBLIES) this.#pending.clear();
      asm = { chunks: new Map(), total: totalChunks, bytes: 0 };
      this.#pending.set(chunkId, asm);
    }
    if (asm.total !== totalChunks || asm.chunks.has(chunkIndex)) throw new MuseNoiseError("inconsistent chunk assembly");
    asm.bytes += payload.length;
    if (asm.bytes > MAX_ASSEMBLY_BYTES) throw new MuseNoiseError("assembly exceeded byte budget");
    asm.chunks.set(chunkIndex, payload);
    if (asm.chunks.size < asm.total) return null;
    this.#pending.delete(chunkId);
    return Buffer.concat(Array.from({ length: asm.total }, (_, i) => asm!.chunks.get(i)!));
  }
}

function encodeApplicationRequest(req: MuseApplicationRequest): Buffer {
  const parts: Buffer[] = [];
  if (req.verb) parts.push(stringField(1, req.verb));
  if (req.path) parts.push(stringField(2, req.path));
  for (const h of req.headers ?? []) {
    const hp: Buffer[] = [];
    if (h.key) hp.push(stringField(1, h.key));
    if (h.value) hp.push(stringField(2, h.value));
    parts.push(bytesField(3, Buffer.concat(hp)));
  }
  if (req.body?.length) parts.push(bytesField(4, req.body));
  if (req.endBody) parts.push(varintField(5, 1));
  return Buffer.concat(parts);
}

export function encodeApplicationResponse(res: MuseApplicationResponse): Buffer {
  const parts: Buffer[] = [];
  if (res.status !== 0) parts.push(varintField(1, res.status));
  for (const h of res.headers) {
    const hp: Buffer[] = [];
    if (h.key) hp.push(stringField(1, h.key));
    if (h.value) hp.push(stringField(2, h.value));
    parts.push(bytesField(2, Buffer.concat(hp)));
  }
  if (res.body.length) parts.push(bytesField(3, res.body));
  if (res.endBody) parts.push(varintField(4, 1));
  return Buffer.concat(parts);
}

function decodeHeader(buf: Buffer): MuseHeader {
  let key = "";
  let value = "";
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); key = b.toString("utf8"); off = n; }
    else if (field === 2 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); value = b.toString("utf8"); off = n; }
    else off = skipField(buf, off, wire);
  }
  return { key, value };
}

function decodeApplicationResponse(buf: Buffer): MuseApplicationResponse {
  let status = 0;
  const headers: MuseHeader[] = [];
  let body: Buffer = EMPTY_AD;
  let endBody = false;
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_VARINT) { const [v, n] = readVarint(buf, off); status = toSigned32(v); off = n; }
    else if (field === 2 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); headers.push(decodeHeader(b)); off = n; }
    else if (field === 3 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); body = Buffer.from(b); off = n; }
    else if (field === 4 && wire === WIRE_VARINT) { const [v, n] = readVarint(buf, off); endBody = v !== 0n; off = n; }
    else off = skipField(buf, off, wire);
  }
  return { status, headers, body, endBody };
}

export function decodeApplicationRequest(buf: Buffer): MuseApplicationRequest {
  let verb = "";
  let path = "";
  const headers: MuseHeader[] = [];
  let body: Buffer = EMPTY_AD;
  let endBody = false;
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); verb = b.toString("utf8"); off = n; }
    else if (field === 2 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); path = b.toString("utf8"); off = n; }
    else if (field === 3 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); headers.push(decodeHeader(b)); off = n; }
    else if (field === 4 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); body = Buffer.from(b); off = n; }
    else if (field === 5 && wire === WIRE_VARINT) { const [v, n] = readVarint(buf, off); endBody = v !== 0n; off = n; }
    else off = skipField(buf, off, wire);
  }
  return { verb, path, headers, body, endBody };
}

function decodeBodyChunk(buf: Buffer): MuseBodyChunk {
  let data: Buffer = EMPTY_AD;
  let endBody = false;
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); data = Buffer.from(b); off = n; }
    else if (field === 2 && wire === WIRE_VARINT) { const [v, n] = readVarint(buf, off); endBody = v !== 0n; off = n; }
    else off = skipField(buf, off, wire);
  }
  return { data, endBody };
}

function decodeReset(buf: Buffer): MuseReset {
  let code = MuseResetCode.CODE_UNSPECIFIED;
  let reason = "";
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_VARINT) { const [v, n] = readVarint(buf, off); code = Number(v); off = n; }
    else if (field === 2 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); reason = b.toString("utf8"); off = n; }
    else off = skipField(buf, off, wire);
  }
  return { code, reason };
}

export function encodeServiceFrameRequest(streamId: number, req: MuseApplicationRequest): Buffer {
  const parts: Buffer[] = [];
  if (streamId !== 0) parts.push(varintField(1, streamId));
  parts.push(bytesField(2, encodeApplicationRequest(req)));
  return Buffer.concat(parts);
}

export function encodeServiceFrameResponse(streamId: number, res: MuseApplicationResponse): Buffer {
  const parts: Buffer[] = [];
  if (streamId !== 0) parts.push(varintField(1, streamId));
  parts.push(bytesField(3, encodeApplicationResponse(res)));
  return Buffer.concat(parts);
}

function encodeServiceFrameBodyChunk(streamId: number, data: Buffer, endBody: boolean): Buffer {
  const cp: Buffer[] = [];
  if (data.length) cp.push(bytesField(1, data));
  if (endBody) cp.push(varintField(2, 1));
  const parts: Buffer[] = [];
  if (streamId !== 0) parts.push(varintField(1, streamId));
  parts.push(bytesField(4, Buffer.concat(cp)));
  return Buffer.concat(parts);
}

function encodeServiceRequest(service: MuseServiceType, payload: Buffer): Buffer {
  const parts: Buffer[] = [];
  if (service !== MuseServiceType.DAEMON) parts.push(varintField(1, service));
  if (payload.length) parts.push(bytesField(2, payload));
  return Buffer.concat(parts);
}

export function encodeServiceResponse(payload: Buffer): Buffer {
  return payload.length ? bytesField(1, payload) : EMPTY_AD;
}

export function decodeServiceRequest(buf: Buffer): { service: MuseServiceType; payload: Buffer } {
  let service = MuseServiceType.DAEMON;
  let payload: Buffer = EMPTY_AD;
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_VARINT) { const [v, n] = readVarint(buf, off); service = Number(v); off = n; }
    else if (field === 2 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); payload = Buffer.from(b); off = n; }
    else off = skipField(buf, off, wire);
  }
  return { service, payload };
}

function decodeServiceResponse(buf: Buffer): Buffer {
  let payload: Buffer = EMPTY_AD;
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); payload = Buffer.from(b); off = n; }
    else off = skipField(buf, off, wire);
  }
  return payload;
}

export function decodeServiceFrame(buf: Buffer):
  | MuseDecryptedFrame
  | { kind: "request"; streamId: number; value: MuseApplicationRequest }
  | null {
  let streamId = 0;
  let result: MuseDecryptedFrame | { kind: "request"; streamId: number; value: MuseApplicationRequest } | null = null;
  let off = 0;
  while (off < buf.length) {
    const [k, next] = readVarint(buf, off);
    const field = Number(k >> 3n);
    const wire = Number(k & 7n);
    off = next;
    if (field === 1 && wire === WIRE_VARINT) { const [v, n] = readVarint(buf, off); streamId = Number(toSigned64(v)); off = n; }
    else if (field === 2 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); result = { kind: "request", streamId, value: decodeApplicationRequest(b) }; off = n; }
    else if (field === 3 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); result = { kind: "response", streamId, value: decodeApplicationResponse(b) }; off = n; }
    else if (field === 4 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); result = { kind: "body_chunk", streamId, value: decodeBodyChunk(b) }; off = n; }
    else if (field === 5 && wire === WIRE_DELIMITED) { const [b, n] = readDelimited(buf, off); result = { kind: "reset", streamId, value: decodeReset(b) }; off = n; }
    else off = skipField(buf, off, wire);
  }
  if (result) result.streamId = streamId;
  return result;
}

export class MuseNoiseTransport {
  readonly #send: MuseCipherState;
  readonly #recv: MuseCipherState;
  readonly #decoder = new NoiseFrameDecoder();
  #nextStreamId = 1;

  constructor(send: MuseCipherState, recv: MuseCipherState) {
    this.#send = send;
    this.#recv = recv;
  }

  encryptHttpRequest(
    verb: string,
    path: string,
    body: Buffer = EMPTY_AD,
    headers: readonly MuseHeader[] = [],
    service: MuseServiceType = MuseServiceType.DAEMON,
  ): { streamId: number; frames: Buffer[] } {
    const streamId = this.#nextStreamId++;
    const frameBytes = encodeServiceFrameRequest(streamId, { verb, path, headers, body, endBody: true });
    return { streamId, frames: this.#encrypt(service, frameBytes) };
  }

  startStreamRequest(
    verb: string,
    path: string,
    headers: readonly MuseHeader[] = [],
    service: MuseServiceType = MuseServiceType.DAEMON,
  ): { streamId: number; frames: Buffer[] } {
    const streamId = this.#nextStreamId++;
    const frameBytes = encodeServiceFrameRequest(streamId, { verb, path, headers, body: EMPTY_AD, endBody: false });
    return { streamId, frames: this.#encrypt(service, frameBytes) };
  }

  encryptBodyChunk(
    streamId: number,
    data: Buffer,
    endBody: boolean,
    service: MuseServiceType = MuseServiceType.DAEMON,
  ): Buffer[] {
    return this.#encrypt(service, encodeServiceFrameBodyChunk(streamId, data, endBody));
  }

  decryptFrame(ciphertext: Buffer): MuseDecryptedFrame | null {
    const plain = this.#recv.decryptWithAd(EMPTY_AD, ciphertext);
    const assembled = this.#decoder.decode(plain);
    if (!assembled) return null;
    const payload = decodeServiceResponse(assembled);
    if (!payload.length) throw new MuseNoiseError("empty ServiceResponse payload");
    const frame = decodeServiceFrame(payload);
    if (!frame || frame.kind === "request") throw new MuseNoiseError("unexpected frame from Muse server");
    return frame;
  }

  #encrypt(service: MuseServiceType, frameBytes: Buffer): Buffer[] {
    const reqBytes = encodeServiceRequest(service, frameBytes);
    return encodeNoiseFrames(reqBytes).map((chunk) => this.#send.encryptWithAd(EMPTY_AD, chunk));
  }
}
