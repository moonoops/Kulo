import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);

export const MAX_TRANSCODED_AUDIO_BYTES = 15 * 1024 * 1024;
export const MAX_VIDEO_FALLBACK_FRAMES = 4;
export const MAX_VIDEO_FALLBACK_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_VIDEO_AUDIO_TRACK_BYTES = 15 * 1024 * 1024;

export interface TranscodedAudioResult {
  bytes: Buffer;
  format: "mp3" | "wav";
  mimeType: "audio/mpeg" | "audio/wav";
}

export interface VideoFallbackFrame {
  timestampSec: number;
  label: string;
  mimeType: "image/jpeg";
  bytes: Buffer;
}

export interface VideoFallbackFramesResult {
  frames: VideoFallbackFrame[];
  durationSec?: number;
}

export interface MediaTranscodeOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  ffmpegPath?: string;
  cacheKey?: string;
  durationSec?: number;
  maxFrames?: number;
  maxTotalBytes?: number;
  maxBytes?: number;
}

const FFMPEG_BASE_ARGS = [
  "-nostdin", "-hide_banner", "-loglevel", "error",
  "-protocol_whitelist", "file,pipe", "-max_alloc", "67108864",
] as const;

class BoundedCache<T> {
  readonly #map = new Map<string, T>();
  constructor(readonly maxEntries: number) {}
  get(key: string): T | undefined {
    const val = this.#map.get(key);
    if (val === undefined) return undefined;
    this.#map.delete(key);
    this.#map.set(key, val);
    return val;
  }
  set(key: string, value: T): void {
    this.#map.delete(key);
    this.#map.set(key, value);
    if (this.#map.size > this.maxEntries) {
      const oldest = this.#map.keys().next().value;
      if (oldest !== undefined) this.#map.delete(oldest);
    }
  }
  clear(): void { this.#map.clear(); }
}

const audioCache = new BoundedCache<TranscodedAudioResult>(16);
const frameCache = new BoundedCache<VideoFallbackFramesResult>(16);
const videoAudioCache = new BoundedCache<TranscodedAudioResult | null>(16);

export function clearMediaTranscodeCachesForTest(): void {
  audioCache.clear();
  frameCache.clear();
  videoAudioCache.clear();
}

export function formatMediaTimestamp(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

export function resolveFfmpegBinary(override?: string): string | undefined {
  if (override?.trim()) return override.trim();
  try {
    const bin = require("ffmpeg-static") as string | undefined;
    return typeof bin === "string" && bin.trim() ? bin.trim() : undefined;
  } catch {
    return undefined;
  }
}

function ffmpegEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { LANG: "C.UTF-8" };
  for (const k of ["PATH", "HOME", "SystemRoot", "SYSTEMROOT", "USERPROFILE", "TEMP", "TMP"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return env;
}

async function runFfmpeg(
  bin: string, args: readonly string[], opts: { signal?: AbortSignal; timeoutMs: number },
): Promise<{ ok: boolean; code: number | null; stderr: string }> {
  opts.signal?.throwIfAborted();
  await fs.access(bin, fsConstants.X_OK);
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: ffmpegEnv(), stdio: ["ignore", "ignore", "pipe"], shell: false, windowsHide: true });
    let stderr = "";
    let settled = false;
    let aborted = false;
    const finish = (res?: { ok: boolean; code: number | null; stderr: string }, err?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err !== undefined) reject(err);
      else resolve(res!);
    };
    const kill = () => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    };
    const onAbort = () => {
      aborted = true;
      kill();
      finish(undefined, opts.signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      kill();
      finish({ ok: false, code: null, stderr: "ffmpeg timed out" });
    }, opts.timeoutMs);
    timer.unref?.();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8", 0, 4096 - stderr.length);
    });
    child.once("error", () => finish({ ok: false, code: null, stderr: "ffmpeg unavailable" }));
    child.once("close", (code) => {
      if (aborted) return;
      finish({ ok: code === 0, code, stderr });
    });
    if (opts.signal?.aborted) onAbort();
  });
}

async function assertRegularInputFile(filePath: string): Promise<string> {
  const abs = path.resolve(filePath);
  const st = await fs.lstat(abs);
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) {
    throw new Error("媒体文件不可读取。");
  }
  return abs;
}

export function computeSampleTimestamps(durationSec: number | undefined, maxFrames: number): number[] {
  const count = Math.max(1, Math.min(6, Math.floor(maxFrames)));
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
    return count === 1 ? [0] : [0, 2, 5, 10].slice(0, count);
  }
  if (durationSec <= 1.5 || count === 1) {
    return [Number(Math.min(0.5, durationSec * 0.2).toFixed(2))];
  }
  const usable = Math.max(0.2, durationSec - 0.2);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const frac = (i + 0.5) / count;
    out.push(Number((frac * usable).toFixed(2)));
  }
  return out;
}

export async function transcodeAudioForModel(
  filePath: string,
  target: "mp3" | "wav",
  opts: MediaTranscodeOptions = {},
): Promise<TranscodedAudioResult | undefined> {
  const maxBytes = opts.maxBytes ?? MAX_TRANSCODED_AUDIO_BYTES;
  const key = opts.cacheKey ? `${opts.cacheKey}:${target}:${maxBytes}` : undefined;
  if (key) {
    const hit = audioCache.get(key);
    if (hit) return hit;
  }
  const bin = resolveFfmpegBinary(opts.ffmpegPath);
  if (!bin) return undefined;
  let abs: string;
  try { abs = await assertRegularInputFile(filePath); } catch { return undefined; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kulo-audio-tx-"));
  try {
    const outPath = path.join(tmp, `out.${target}`);
    const codecArgs = target === "mp3"
      ? ["-c:a", "libmp3lame", "-b:a", "96k", "-ac", "1", "-ar", "24000"]
      : ["-c:a", "pcm_s16le", "-ac", "1", "-ar", "16000"];
    const res = await runFfmpeg(bin, [
      ...FFMPEG_BASE_ARGS,
      "-i", abs, "-map", "0:a:0", "-vn", "-sn", "-dn",
      ...codecArgs,
      "-fs", String(maxBytes + 4096),
      "-y", outPath,
    ], { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 30_000 });
    if (!res.ok) return undefined;
    const bytes = await fs.readFile(outPath);
    if (!bytes.length || bytes.length > maxBytes) return undefined;
    const result: TranscodedAudioResult = {
      bytes,
      format: target,
      mimeType: target === "mp3" ? "audio/mpeg" : "audio/wav",
    };
    if (key) audioCache.set(key, result);
    return result;
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return undefined;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

export async function extractVideoAudioTrack(
  filePath: string,
  opts: MediaTranscodeOptions = {},
): Promise<TranscodedAudioResult | undefined> {
  const maxBytes = opts.maxBytes ?? MAX_VIDEO_AUDIO_TRACK_BYTES;
  const key = opts.cacheKey ? `va:${opts.cacheKey}:${maxBytes}` : undefined;
  if (key) {
    const hit = videoAudioCache.get(key);
    if (hit !== undefined) return hit ?? undefined;
  }
  const bin = resolveFfmpegBinary(opts.ffmpegPath);
  if (!bin) return undefined;
  let abs: string;
  try { abs = await assertRegularInputFile(filePath); } catch { return undefined; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kulo-va-"));
  try {
    const outPath = path.join(tmp, "track.mp3");
    const res = await runFfmpeg(bin, [
      ...FFMPEG_BASE_ARGS,
      "-i", abs, "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-c:a", "libmp3lame", "-b:a", "64k", "-ac", "1", "-ar", "16000",
      "-fs", String(maxBytes + 4096),
      "-y", outPath,
    ], { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 30_000 });
    if (!res.ok) {
      if (key) videoAudioCache.set(key, null);
      return undefined;
    }
    const bytes = await fs.readFile(outPath).catch(() => Buffer.alloc(0));
    if (!bytes.length || bytes.length > maxBytes) {
      if (key) videoAudioCache.set(key, null);
      return undefined;
    }
    const result: TranscodedAudioResult = { bytes, format: "mp3", mimeType: "audio/mpeg" };
    if (key) videoAudioCache.set(key, result);
    return result;
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return undefined;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

async function probeVideoDurationSec(bin: string, abs: string, opts: { signal?: AbortSignal; timeoutMs?: number }): Promise<number | undefined> {
  const res = await runFfmpeg(bin, ["-nostdin", "-hide_banner", "-i", abs], {
    signal: opts.signal, timeoutMs: Math.min(opts.timeoutMs ?? 10_000, 10_000),
  });
  const m = /Duration:\s*(\d{2,}):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(res.stderr);
  if (!m) return undefined;
  const total = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

export async function extractVideoFallbackFrames(
  filePath: string,
  opts: MediaTranscodeOptions = {},
): Promise<VideoFallbackFramesResult | undefined> {
  const maxFrames = Math.max(1, Math.min(6, Math.floor(opts.maxFrames ?? MAX_VIDEO_FALLBACK_FRAMES)));
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_VIDEO_FALLBACK_TOTAL_BYTES;
  const key = opts.cacheKey ? `vf:${opts.cacheKey}:${maxFrames}:${maxTotalBytes}:${Math.round(opts.durationSec ?? 0)}` : undefined;
  if (key) {
    const hit = frameCache.get(key);
    if (hit) return hit;
  }
  const bin = resolveFfmpegBinary(opts.ffmpegPath);
  if (!bin) return undefined;
  let abs: string;
  try { abs = await assertRegularInputFile(filePath); } catch { return undefined; }
  const durationSec = (opts.durationSec && opts.durationSec > 0 ? opts.durationSec : undefined)
    ?? (await probeVideoDurationSec(bin, abs, { signal: opts.signal, timeoutMs: opts.timeoutMs }).catch(() => undefined));
  const timestamps = computeSampleTimestamps(durationSec, maxFrames);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kulo-vf-"));
  try {
    const frames: VideoFallbackFrame[] = [];
    let totalBytes = 0;
    for (let i = 0; i < timestamps.length; i++) {
      opts.signal?.throwIfAborted();
      const ts = timestamps[i]!;
      const outPath = path.join(tmp, `frame-${String(i + 1).padStart(2, "0")}.jpg`);
      const res = await runFfmpeg(bin, [
        ...FFMPEG_BASE_ARGS,
        "-ss", String(ts),
        "-i", abs,
        "-an", "-sn", "-dn",
        "-frames:v", "1",
        "-vf", "scale='min(1024,iw)':'min(1024,ih)':force_original_aspect_ratio=decrease",
        "-q:v", "4",
        "-y", outPath,
      ], { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 15_000 });
      if (!res.ok) continue;
      const bytes = await fs.readFile(outPath).catch(() => Buffer.alloc(0));
      if (!bytes.length) continue;
      if (totalBytes + bytes.length > maxTotalBytes) break;
      totalBytes += bytes.length;
      frames.push({ timestampSec: ts, label: formatMediaTimestamp(ts), mimeType: "image/jpeg", bytes });
    }
    if (!frames.length) return undefined;
    const result: VideoFallbackFramesResult = {
      frames,
      ...(durationSec !== undefined && durationSec > 0 ? { durationSec } : {}),
    };
    if (key) frameCache.set(key, result);
    return result;
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return undefined;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
