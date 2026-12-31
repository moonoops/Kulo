import { randomUUID } from "node:crypto";
import type { VoicePlaybackReport } from "@kulo/protocol";

const PCM16_MONO_BYTES_PER_SAMPLE = 2;
const MAX_PENDING_CHUNKS = 1024;
const MAX_SAVED_RANGES = 32;

interface PlaybackRange {
  startMs: number;
  endMs: number;
}

// Tracks confirmed client playback intervals along one PCM output timeline.
export class VoicePlaybackLedger {
  private readonly pending = new Map<string, PlaybackRange>();
  private readonly ranges: PlaybackRange[] = [];
  private outputMs = 0;
  private truncated = false;

  // Register an outbound mono 16-bit PCM chunk and return a one-time ACK id.
  offer(byteLength: number, sampleRate: number): string | undefined {
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength % PCM16_MONO_BYTES_PER_SAMPLE ||
        !Number.isSafeInteger(sampleRate) || sampleRate <= 0) return undefined;
    return this.offerDuration((byteLength * 1000) / (sampleRate * PCM16_MONO_BYTES_PER_SAMPLE));
  }

  // Register an outbound audio frame by explicit duration (e.g. binary Opus 20ms frame).
  offerDuration(durationMs: number, customId?: string): string | undefined {
    if (!Number.isFinite(durationMs) || durationMs <= 0) return undefined;
    const startMs = this.outputMs;
    const endMs = startMs + durationMs;
    this.outputMs = endMs;
    const id = customId || randomUUID();
    this.pending.set(id, { startMs, endMs });
    if (this.pending.size > MAX_PENDING_CHUNKS) this.pending.delete(this.pending.keys().next().value!);
    return id;
  }

  // Consume an exact pending chunk id once on device render confirmation.
  played(id: string): void {
    const chunk = this.pending.get(id);
    if (!chunk) return;
    this.pending.delete(id);
    // Offered chunks never overlap. A late callback can join the runs on either side.
    const ix = this.ranges.findIndex(r => r.startMs > chunk.startMs);
    const at = ix < 0 ? this.ranges.length : ix;
    const prev = this.ranges[at - 1], next = this.ranges[at];
    if (next && next.startMs === chunk.endMs) {
      chunk.endMs = next.endMs;
      this.ranges.splice(at, 1);
    }
    if (prev && prev.endMs === chunk.startMs) prev.endMs = chunk.endMs;
    else this.ranges.splice(at, 0, chunk);
    if (this.ranges.length > MAX_SAVED_RANGES) {
      this.ranges.pop();
      this.truncated = true;
    }
  }

  // Return compact integer playback summary, or undefined without evidence.
  report(): VoicePlaybackReport | undefined {
    const rangesMs: Array<[number, number]> = [];
    let renderedMs = 0;

    for (const range of this.ranges) {
      const start = Math.round(range.startMs);
      const end = Math.round(range.endMs);
      if (end <= start) continue;
      rangesMs.push([start, end]);
      renderedMs += end - start;
    }

    if (renderedMs <= 0) return undefined;

    const summary: VoicePlaybackReport = {
      outputMs: Math.round(this.outputMs),
      renderedMs,
      rangesMs,
    };
    if (this.truncated) summary.truncated = true;
    return summary;
  }
}
