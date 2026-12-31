import { createRequire } from "node:module";

interface OpusScriptInstance {
  encode(buffer: Buffer, frameSize: number): Buffer;
  decode(buffer: Buffer): Buffer;
  setBitrate(bitrate: number): void;
  delete(): void;
}
interface OpusScriptCtor {
  new (samplingRate: number, channels?: number, application?: number, options?: { wasm?: boolean }): OpusScriptInstance;
  Application: { VOIP: number; AUDIO: number; RESTRICTED_LOWDELAY: number };
}

const VALID_OPUS_RATES = new Set([8000, 12000, 16000, 24000, 48000]);
const FRAME_DURATION_MS = 20;
const MAX_PENDING_PCM_BYTES = 256 * 1024;

let cachedCtor: OpusScriptCtor | null | undefined;

function loadOpusScript(): OpusScriptCtor | null {
  if (cachedCtor !== undefined) return cachedCtor;
  try {
    const req = createRequire(import.meta.url);
    cachedCtor = req("opusscript") as OpusScriptCtor;
  } catch {
    cachedCtor = null;
  }
  return cachedCtor;
}

export function isVoiceOpusAvailable(): boolean {
  return loadOpusScript() !== null;
}

export interface VoiceOpusTranscoderOptions {
  inputSampleRate: number;
  outputSampleRate: number;
  bitrate?: number;
}

export interface EncodedOpusFrame {
  opus: Uint8Array;
  durationMs: number;
}

/**
 * Per-call WASM libopus transcoder bridging binary Opus frames on the client
 * WebSocket to upstream provider PCM16 LE streams.
 */
export class VoiceOpusTranscoder {
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly #outFrameSamples: number;
  readonly #outFrameBytes: number;
  #decoder?: OpusScriptInstance;
  #encoder?: OpusScriptInstance;
  #outPending: Buffer = Buffer.alloc(0);
  #closed = false;

  constructor(options: VoiceOpusTranscoderOptions) {
    const Ctor = loadOpusScript();
    if (!Ctor) throw new Error("WASM Opus codec is unavailable");
    if (!VALID_OPUS_RATES.has(options.inputSampleRate) || !VALID_OPUS_RATES.has(options.outputSampleRate)) {
      throw new RangeError("Unsupported Opus sample rate");
    }
    this.inputSampleRate = options.inputSampleRate;
    this.outputSampleRate = options.outputSampleRate;
    this.#outFrameSamples = (this.outputSampleRate * FRAME_DURATION_MS) / 1000;
    this.#outFrameBytes = this.#outFrameSamples * 2;
    this.#decoder = new Ctor(this.inputSampleRate, 1, Ctor.Application.VOIP, { wasm: true });
    this.#encoder = new Ctor(this.outputSampleRate, 1, Ctor.Application.VOIP, { wasm: true });
    this.#encoder.setBitrate(options.bitrate ?? (this.outputSampleRate >= 24_000 ? 28_000 : 24_000));
  }

  decodeToPcm16(opusPacket: Uint8Array): Buffer {
    if (this.#closed || !this.#decoder) throw new Error("Opus transcoder is closed");
    if (!opusPacket.byteLength) throw new RangeError("Empty Opus packet");
    const input = Buffer.isBuffer(opusPacket)
      ? opusPacket
      : Buffer.from(opusPacket.buffer, opusPacket.byteOffset, opusPacket.byteLength);
    const decoded = this.#decoder.decode(input);
    if (!decoded.length || decoded.length % 2 !== 0) {
      throw new Error("Invalid decoded PCM16 output");
    }
    return Buffer.from(decoded);
  }

  encodePcm16Chunk(pcm16Le: Uint8Array): EncodedOpusFrame[] {
    if (this.#closed || !this.#encoder) return [];
    if (!pcm16Le.byteLength || pcm16Le.byteLength % 2 !== 0) {
      throw new RangeError("Invalid PCM16 input chunk");
    }
    const chunk = Buffer.isBuffer(pcm16Le)
      ? pcm16Le
      : Buffer.from(pcm16Le.buffer, pcm16Le.byteOffset, pcm16Le.byteLength);
    const combined = this.#outPending.length ? Buffer.concat([this.#outPending, chunk]) : chunk;
    if (combined.length > MAX_PENDING_PCM_BYTES) {
      this.#outPending = Buffer.alloc(0);
      throw new RangeError("Opus encoder buffer overflow");
    }
    const frames: EncodedOpusFrame[] = [];
    let offset = 0;
    while (offset + this.#outFrameBytes <= combined.length) {
      const slice = combined.subarray(offset, offset + this.#outFrameBytes);
      const packet = this.#encoder.encode(slice, this.#outFrameSamples);
      if (packet.length > 0) {
        frames.push({ opus: new Uint8Array(packet), durationMs: FRAME_DURATION_MS });
      }
      offset += this.#outFrameBytes;
    }
    this.#outPending = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    return frames;
  }

  resetOutput(): void {
    this.#outPending = Buffer.alloc(0);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#outPending = Buffer.alloc(0);
    try { this.#decoder?.delete(); } catch { /* ignore double free */ }
    try { this.#encoder?.delete(); } catch { /* ignore double free */ }
    this.#decoder = undefined;
    this.#encoder = undefined;
  }
}
