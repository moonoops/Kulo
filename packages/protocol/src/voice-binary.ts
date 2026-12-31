export type VoiceAudioCodec = "opus" | "pcm16";

export const VOICE_BINARY_PROTOCOL_VERSION = 1;
export const VOICE_BINARY_HEADER_BYTES = 7;
export const VOICE_BINARY_MAX_PAYLOAD_BYTES = 4096;

export enum VoiceBinaryFrameType {
  AudioIn = 1,
  AudioOut = 2,
}

export interface VoiceBinaryFrame {
  type: VoiceBinaryFrameType;
  playbackSeq: number;
  durationMs: number;
  payload: Uint8Array;
}

export const voiceBinaryPlaybackId = (seq: number): string => `b:${seq}`;

export function normalizeVoiceAudioCodecs(raw: unknown): VoiceAudioCodec[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) return undefined;
  const out: VoiceAudioCodec[] = [];
  for (const item of raw) {
    if (item !== "opus" && item !== "pcm16") return undefined;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export function encodeVoiceBinaryFrame(frame: VoiceBinaryFrame): Uint8Array {
  const { type, playbackSeq, durationMs, payload } = frame;
  if (type !== VoiceBinaryFrameType.AudioIn && type !== VoiceBinaryFrameType.AudioOut) {
    throw new RangeError("Invalid voice binary frame type");
  }
  if (!Number.isInteger(playbackSeq) || playbackSeq < 0 || playbackSeq > 0xffff_ffff) {
    throw new RangeError("Invalid voice binary playback sequence");
  }
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 120) {
    throw new RangeError("Invalid voice binary frame duration");
  }
  if (!(payload instanceof Uint8Array) || payload.byteLength < 1 || payload.byteLength > VOICE_BINARY_MAX_PAYLOAD_BYTES) {
    throw new RangeError("Invalid voice binary payload size");
  }
  const out = new Uint8Array(VOICE_BINARY_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = ((VOICE_BINARY_PROTOCOL_VERSION & 0x0f) << 4) | (type & 0x0f);
  view.setUint32(1, playbackSeq, false);
  view.setUint16(5, durationMs, false);
  out.set(payload, VOICE_BINARY_HEADER_BYTES);
  return out;
}

export function decodeVoiceBinaryFrame(bytes: Uint8Array): VoiceBinaryFrame {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength <= VOICE_BINARY_HEADER_BYTES ||
      bytes.byteLength > VOICE_BINARY_HEADER_BYTES + VOICE_BINARY_MAX_PAYLOAD_BYTES) {
    throw new RangeError("Invalid voice binary frame length");
  }
  const first = bytes[0]!;
  const version = (first >> 4) & 0x0f;
  const type = first & 0x0f;
  if (version !== VOICE_BINARY_PROTOCOL_VERSION) {
    throw new RangeError(`Unsupported voice binary version ${version}`);
  }
  if (type !== VoiceBinaryFrameType.AudioIn && type !== VoiceBinaryFrameType.AudioOut) {
    throw new RangeError(`Unsupported voice binary frame type ${type}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const playbackSeq = view.getUint32(1, false);
  const durationMs = view.getUint16(5, false);
  if (durationMs < 1 || durationMs > 120) {
    throw new RangeError("Invalid voice binary frame duration");
  }
  const payload = bytes.subarray(VOICE_BINARY_HEADER_BYTES);
  return { type, playbackSeq, durationMs, payload };
}
