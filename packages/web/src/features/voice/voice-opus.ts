import {
  decodeVoiceBinaryFrame, encodeVoiceBinaryFrame, VoiceBinaryFrameType, voiceBinaryPlaybackId,
} from "@kulo/protocol";

const FRAME_MS = 20;
let opusSupportPromise: Promise<boolean> | undefined;

export function supportsWebOpus(): Promise<boolean> {
  if (opusSupportPromise) return opusSupportPromise;
  opusSupportPromise = (async () => {
    if (
      typeof AudioEncoder !== "function" ||
      typeof AudioDecoder !== "function" ||
      typeof AudioData !== "function" ||
      typeof EncodedAudioChunk !== "function"
    ) {
      return false;
    }
    try {
      const [enc, dec] = await Promise.all([
        AudioEncoder.isConfigSupported({
          codec: "opus",
          sampleRate: 24_000,
          numberOfChannels: 1,
          bitrate: 28_000,
          opus: { frameDuration: FRAME_MS * 1000, application: "voip" },
        } as AudioEncoderConfig),
        AudioDecoder.isConfigSupported({ codec: "opus", sampleRate: 24_000, numberOfChannels: 1 }),
      ]);
      return Boolean(enc?.supported && dec?.supported);
    } catch {
      return false;
    }
  })();
  return opusSupportPromise;
}

export function resetWebOpusSupportCacheForTesting() {
  opusSupportPromise = undefined;
}

export interface WebOpusSessionOptions {
  inputSampleRate: number;
  outputSampleRate: number;
  onEncodedFrame: (wire: Uint8Array<ArrayBuffer>) => void;
  onDecodedPcm: (samples: Float32Array, sampleRate: number, playbackId?: string) => void;
  onError: (err: Error) => void;
}

export class WebOpusSession {
  readonly #inputRate: number;
  readonly #outputRate: number;
  readonly #frameSamples: number;
  readonly #onEncoded: (wire: Uint8Array<ArrayBuffer>) => void;
  readonly #onDecoded: (samples: Float32Array, sampleRate: number, playbackId?: string) => void;
  readonly #onError: (err: Error) => void;
  readonly #pendingSeqs: number[] = [];
  #encoder: AudioEncoder | null = null;
  #decoder: AudioDecoder | null = null;
  #pendingPcm = new Int16Array(0);
  #inTimestampUs = 0;
  #outTimestampUs = 0;
  #closed = false;

  constructor(opts: WebOpusSessionOptions) {
    this.#inputRate = opts.inputSampleRate;
    this.#outputRate = opts.outputSampleRate;
    this.#frameSamples = Math.round((this.#inputRate * FRAME_MS) / 1000);
    this.#onEncoded = opts.onEncodedFrame;
    this.#onDecoded = opts.onDecodedPcm;
    this.#onError = opts.onError;
    this.#initEncoder();
    this.#initDecoder();
  }

  #initEncoder() {
    const encoder = new AudioEncoder({
      output: (chunk) => {
        if (this.#closed || chunk.byteLength <= 0) return;
        const payload = new Uint8Array(chunk.byteLength);
        chunk.copyTo(payload);
        try {
          const wire = encodeVoiceBinaryFrame({
            type: VoiceBinaryFrameType.AudioIn,
            playbackSeq: 0,
            durationMs: FRAME_MS,
            payload,
          }) as Uint8Array<ArrayBuffer>;
          this.#onEncoded(wire);
        } catch (err) {
          this.#onError(err instanceof Error ? err : new Error(String(err)));
        }
      },
      error: (err) => {
        if (!this.#closed) this.#onError(err instanceof Error ? err : new Error(String(err)));
      },
    });
    encoder.configure({
      codec: "opus",
      sampleRate: this.#inputRate,
      numberOfChannels: 1,
      bitrate: this.#inputRate >= 24_000 ? 28_000 : 24_000,
      opus: { frameDuration: FRAME_MS * 1000, application: "voip" },
    } as AudioEncoderConfig);
    this.#encoder = encoder;
  }

  #initDecoder() {
    const decoder = new AudioDecoder({
      output: (audioData) => {
        try {
          if (this.#closed || audioData.numberOfFrames <= 0) return;
          const seq = this.#pendingSeqs.shift();
          const samples = new Float32Array(audioData.numberOfFrames);
          audioData.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
          this.#onDecoded(samples, audioData.sampleRate || this.#outputRate, seq !== undefined ? voiceBinaryPlaybackId(seq) : undefined);
        } finally {
          audioData.close();
        }
      },
      error: (err) => {
        if (!this.#closed) this.#onError(err instanceof Error ? err : new Error(String(err)));
      },
    });
    decoder.configure({
      codec: "opus",
      sampleRate: this.#outputRate,
      numberOfChannels: 1,
    });
    this.#decoder = decoder;
  }

  pushPcm16(pcm: Int16Array): void {
    if (this.#closed || !this.#encoder || !pcm.length) return;
    const combined = new Int16Array(this.#pendingPcm.length + pcm.length);
    combined.set(this.#pendingPcm);
    combined.set(pcm, this.#pendingPcm.length);
    let offset = 0;
    while (offset + this.#frameSamples <= combined.length) {
      const slice = combined.slice(offset, offset + this.#frameSamples);
      const data = new AudioData({
        format: "s16",
        sampleRate: this.#inputRate,
        numberOfFrames: slice.length,
        numberOfChannels: 1,
        timestamp: this.#inTimestampUs,
        data: slice,
      });
      this.#inTimestampUs += FRAME_MS * 1000;
      try {
        this.#encoder.encode(data);
      } finally {
        data.close();
      }
      offset += this.#frameSamples;
    }
    this.#pendingPcm = offset < combined.length ? combined.slice(offset) : new Int16Array(0);
  }

  decodeBinaryFrame(raw: ArrayBuffer | Uint8Array): void {
    if (this.#closed || !this.#decoder) return;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const frame = decodeVoiceBinaryFrame(bytes);
    if (frame.type !== VoiceBinaryFrameType.AudioOut) return;
    this.#pendingSeqs.push(frame.playbackSeq);
    if (this.#pendingSeqs.length > 512) this.#pendingSeqs.shift();
    const chunk = new EncodedAudioChunk({
      type: "key",
      timestamp: this.#outTimestampUs,
      duration: frame.durationMs * 1000,
      data: frame.payload,
    });
    this.#outTimestampUs += frame.durationMs * 1000;
    this.#decoder.decode(chunk);
  }

  resetDecoder(): void {
    if (this.#closed || !this.#decoder) return;
    this.#pendingSeqs.length = 0;
    try {
      this.#decoder.reset();
      this.#decoder.configure({ codec: "opus", sampleRate: this.#outputRate, numberOfChannels: 1 });
    } catch {
      /* ignore reset on closing decoder */
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#pendingPcm = new Int16Array(0);
    this.#pendingSeqs.length = 0;
    try { this.#encoder?.close(); } catch { /* ignore */ }
    try { this.#decoder?.close(); } catch { /* ignore */ }
    this.#encoder = null;
    this.#decoder = null;
  }
}
