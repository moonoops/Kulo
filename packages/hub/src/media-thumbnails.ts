import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { LoadedUpload, StoredUploadRecord } from "./uploads.js";

const require = createRequire(import.meta.url);
export const THUMBNAIL_VERSION = 2;
const THUMB_MAX_EDGE = 960;
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const THUMB_FILE_RE = /^(att_[a-z0-9_]{6,48})-[a-f0-9]{16}\.v(\d+)\.webp$/;
const DEMUXERS: Readonly<Record<string, string>> = { "image/png": "png_pipe", "image/jpeg": "jpeg_pipe", "image/webp": "webp_pipe" };
const CHILD_ENV_KEYS = ["LANG", "LC_ALL", "LC_CTYPE", "PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot"] as const;

export interface ThumbnailHit { filePath: string; size: number; etag: string; mimeType: "image/webp" }
export interface MediaThumbnailCacheOptions {
  dir: string; uploadsDir: string; ffmpegPath?: string; maxConcurrency?: number; maxQueued?: number;
  maxCacheBytes?: number; targetCacheBytes?: number; timeoutMs?: number; staleTmpAgeMs?: number; hotFileProtectMs?: number; now?: () => number;
}
type TranscodeOutcome = { kind: "ok"; bytes: Buffer } | { kind: "deterministic_fail" | "transient_fail" | "encoder_missing" };

export function isValidWebpHeader(head: Buffer, totalFileSize: number): boolean {
  if (head.length < 20 || !Number.isSafeInteger(totalFileSize) || totalFileSize < 20 || (totalFileSize & 1) !== 0) return false;
  if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WEBP") return false;
  const riffSize = head.readUInt32LE(4), fourcc = head.toString("ascii", 12, 16), chunkSize = head.readUInt32LE(16);
  if (riffSize < 12 || riffSize !== totalFileSize - 8) return false;
  if (fourcc === "VP8X") return chunkSize === 10 && totalFileSize >= 38;
  return (fourcc === "VP8 " || fourcc === "VP8L") && chunkSize > 0 && 20 + chunkSize + (chunkSize & 1) <= totalFileSize;
}

export function isValidWebp(bytes: Buffer): boolean {
  if (!isValidWebpHeader(bytes, bytes.length)) return false;
  let off = 12, hasBits = false;
  while (off < bytes.length) {
    if (off + 8 > bytes.length) return false;
    const id = bytes.toString("ascii", off, off + 4), len = bytes.readUInt32LE(off + 4), next = off + 8 + len + (len & 1);
    if (len <= 0 || next > bytes.length || next <= off) return false;
    if (id === "VP8 " || id === "VP8L") hasBits = true;
    off = next;
  }
  return off === bytes.length && hasBits;
}

const cacheKeyFor = (r: StoredUploadRecord) => `${r.id}-${(r.sha256 ?? crypto.createHash("sha256").update(`${r.id}:${r.size}`).digest("hex")).slice(0, 16)}`;
const etagFor = (r: StoredUploadRecord) => `"thumb-v${THUMBNAIL_VERSION}-${r.sha256 ?? `${r.id}-${r.size}`}"`;

function isStaticBypass(r: StoredUploadRecord): boolean {
  if (r.kind !== "image" || !Object.hasOwn(DEMUXERS, r.mimeType)) return true;
  if (r.width === undefined || r.height === undefined) return false;
  return (r.size <= 150 * 1024 && r.width <= THUMB_MAX_EDGE && r.height <= THUMB_MAX_EDGE) ||
    r.width > 16_384 || r.height > 16_384 || r.width * r.height > 64_000_000;
}

async function shouldSkipHeader(handle: fs.promises.FileHandle, mimeType: string, fileSize: number): Promise<boolean> {
  if (mimeType === "image/webp") {
    const h = Buffer.alloc(21);
    return (await handle.read(h, 0, 21, 0)).bytesRead >= 21 && h.toString("ascii", 0, 4) === "RIFF" &&
      h.toString("ascii", 8, 12) === "WEBP" && h.toString("ascii", 12, 16) === "VP8X" && (h[20]! & 0x0a) !== 0;
  }
  if (mimeType === "image/png") {
    const b = Buffer.alloc(8);
    if ((await handle.read(b, 0, 8, 0)).bytesRead < 8 || !b.equals(PNG_SIG)) return false;
    for (let i = 0, off = 8; i < 64 && off + 8 <= fileSize; i++) {
      if ((await handle.read(b, 0, 8, off)).bytesRead < 8) break;
      const t = b.toString("ascii", 4, 8);
      if (t === "acTL") return true;
      if (t === "IDAT" || t === "IEND") return false;
      const next = off + 12 + b.readUInt32BE(0);
      if (!Number.isSafeInteger(next) || next <= off || next > fileSize) break;
      off = next;
    }
  }
  return false;
}

export class MediaThumbnailCache {
  readonly dir: string;
  readonly #uploadsDir: string;
  readonly #ffmpegPath?: string;
  readonly #maxConc: number;
  readonly #maxQueued: number;
  readonly #maxBytes: number;
  readonly #targetBytes: number;
  readonly #timeoutMs: number;
  readonly #staleTmpMs: number;
  readonly #hotMs: number;
  readonly #now: () => number;
  #closed = false;
  #encoderUnavailable = false;
  #resolvedFfmpeg: string | null | undefined;
  #dirReady = false;
  #pruning = false;
  #writesSincePrune = 0;
  #activeCount = 0;
  #waiters: Array<(ok: boolean) => void> = [];
  #inflight = new Map<string, Promise<ThumbnailHit | null>>();
  #skipped = new Set<string>();
  #lifetime = new AbortController();

  constructor(o: MediaThumbnailCacheOptions) {
    this.dir = path.resolve(o.dir);
    this.#uploadsDir = path.resolve(o.uploadsDir);
    this.#ffmpegPath = o.ffmpegPath;
    this.#maxConc = Math.max(1, o.maxConcurrency ?? 2);
    this.#maxQueued = Math.max(0, o.maxQueued ?? 16);
    this.#maxBytes = Math.max(1024, o.maxCacheBytes ?? 256 * 1024 * 1024);
    this.#targetBytes = Math.min(this.#maxBytes, Math.max(0, o.targetCacheBytes ?? 192 * 1024 * 1024));
    this.#timeoutMs = Math.max(200, o.timeoutMs ?? 10_000);
    this.#staleTmpMs = Math.max(0, o.staleTmpAgeMs ?? 300_000);
    this.#hotMs = Math.max(0, o.hotFileProtectMs ?? 60_000);
    this.#now = o.now ?? Date.now;
  }

  isDeterministicBypass(r: StoredUploadRecord): boolean { return isStaticBypass(r) || this.#skipped.has(cacheKeyFor(r)); }
  fastEtag(r: StoredUploadRecord): string | undefined { return this.#closed || !r.sha256 || this.isDeterministicBypass(r) ? undefined : etagFor(r); }

  async getOrCreate(loaded: LoadedUpload): Promise<ThumbnailHit | null> {
    if (this.#closed || this.isDeterministicBypass(loaded.record)) return null;
    const key = cacheKeyFor(loaded.record);
    const active = this.#inflight.get(key);
    if (active) return active;
    const work = this.#resolveOrGenerate(loaded, key).finally(() => { if (this.#inflight.get(key) === work) this.#inflight.delete(key); });
    this.#inflight.set(key, work);
    return work;
  }

  async #resolveOrGenerate(loaded: LoadedUpload, key: string): Promise<ThumbnailHit | null> {
    if (!await this.#ensureDir()) return null;
    const thumbPath = path.join(this.dir, `${key}.v${THUMBNAIL_VERSION}.webp`);
    const etag = etagFor(loaded.record);
    const existing = await this.#statExisting(thumbPath, etag);
    return existing || this.#encoderUnavailable ? existing : this.#generate(loaded, key, thumbPath, etag);
  }

  async prune(): Promise<void> {
    if (this.#closed || this.#pruning) return;
    this.#pruning = true;
    try {
      const entries = await fs.promises.readdir(this.dir, { withFileTypes: true }).catch(() => null);
      if (!entries) return;
      const now = this.#now();
      const live: Array<{ abs: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      for (const e of entries) {
        const abs = path.join(this.dir, e.name);
        const stat = await fs.promises.lstat(abs).catch(() => null);
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
        if (e.name.startsWith(".") && e.name.endsWith(".tmp")) {
          if (stat.mtimeMs < now - this.#staleTmpMs) await fs.promises.rm(abs, { force: true }).catch(() => {});
          continue;
        }
        const m = THUMB_FILE_RE.exec(e.name);
        if (!m) continue;
        if (m[2] !== String(THUMBNAIL_VERSION) || !fs.existsSync(path.join(this.#uploadsDir, `${m[1]}.meta.json`))) {
          await fs.promises.rm(abs, { force: true }).catch(() => {});
          continue;
        }
        total += stat.size;
        live.push({ abs, size: stat.size, mtimeMs: stat.mtimeMs });
      }
      if (total > this.#maxBytes) {
        live.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const item of live) {
          if (total <= this.#targetBytes) break;
          if (item.mtimeMs < now - this.#hotMs && await fs.promises.rm(item.abs, { force: true }).then(() => true, () => false)) total -= item.size;
        }
      }
    } finally { this.#pruning = false; }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifetime.abort(new Error("Thumbnail cache closed"));
    for (const r of this.#waiters.splice(0)) r(false);
  }

  #markSkipped(key: string): void {
    this.#skipped.delete(key);
    this.#skipped.add(key);
    if (this.#skipped.size > 512) this.#skipped.delete(this.#skipped.values().next().value!);
  }

  async #ensureDir(): Promise<boolean> {
    if (this.#dirReady) return true;
    try {
      await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const [p, d] = await Promise.all([fs.promises.lstat(path.dirname(this.dir)), fs.promises.lstat(this.dir)]);
      if (!p.isDirectory() || p.isSymbolicLink() || !d.isDirectory() || d.isSymbolicLink()) return false;
      await fs.promises.chmod(this.dir, 0o700);
    } catch { return false; }
    this.#dirReady = true;
    void this.prune();
    return true;
  }

  async #statExisting(thumbPath: string, etag: string): Promise<ThumbnailHit | null> {
    let h: fs.promises.FileHandle | undefined;
    try {
      h = await fs.promises.open(thumbPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = await h.stat();
      if (!stat.isFile()) return null;
      const head = Buffer.alloc(20);
      if (stat.size < 20 || (await h.read(head, 0, 20, 0)).bytesRead < 20 || !isValidWebpHeader(head, stat.size)) {
        await h.close().catch(() => {});
        h = undefined;
        await fs.promises.rm(thumbPath, { force: true }).catch(() => {});
        return null;
      }
      return { filePath: thumbPath, size: stat.size, etag, mimeType: "image/webp" };
    } catch { return null; } finally { await h?.close().catch(() => {}); }
  }

  async #resolveEncoder(): Promise<string | null> {
    if (this.#encoderUnavailable) return null;
    if (this.#resolvedFfmpeg !== undefined) return this.#resolvedFfmpeg;
    let cand = this.#ffmpegPath ?? null;
    if (!cand) {
      try { cand = path.join(path.dirname(require.resolve("ffmpeg-static/package.json")), process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"); }
      catch { cand = null; }
    }
    if (cand && await fs.promises.access(cand, fs.constants.X_OK).then(() => true, () => false)) return (this.#resolvedFfmpeg = cand);
    this.#encoderUnavailable = true;
    return (this.#resolvedFfmpeg = null);
  }

  #acquireSlot(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    if (this.#activeCount < this.#maxConc) { this.#activeCount++; return Promise.resolve(true); }
    return this.#waiters.length >= this.#maxQueued ? Promise.resolve(false) : new Promise((r) => this.#waiters.push(r));
  }

  #releaseSlot(): void {
    this.#activeCount = Math.max(0, this.#activeCount - 1);
    if (!this.#closed && this.#waiters.length && this.#activeCount < this.#maxConc) {
      this.#activeCount++;
      this.#waiters.shift()!(true);
    }
  }

  async #generate(loaded: LoadedUpload, key: string, thumbPath: string, etag: string): Promise<ThumbnailHit | null> {
    if (!await this.#acquireSlot()) return null;
    try {
      if (this.#closed) return null;
      const existing = await this.#statExisting(thumbPath, etag);
      if (existing) return existing;
      const bin = await this.#resolveEncoder();
      const demuxer = DEMUXERS[loaded.record.mimeType];
      if (!bin || !demuxer) return null;
      const h = await fs.promises.open(loaded.filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW).catch(() => null);
      if (!h) return null;
      let outcome: TranscodeOutcome;
      try {
        const stat = await h.stat();
        if (!stat.isFile() || stat.size !== loaded.record.size) return null;
        if (await shouldSkipHeader(h, loaded.record.mimeType, stat.size)) { this.#markSkipped(key); return null; }
        outcome = await this.#transcodePipe(bin, demuxer, h, loaded.filePath);
      } finally { await h.close().catch(() => {}); }
      if (outcome.kind === "encoder_missing") { this.#encoderUnavailable = true; return null; }
      if (outcome.kind === "deterministic_fail") { this.#markSkipped(key); return null; }
      if (outcome.kind !== "ok") return null;
      if (!isValidWebp(outcome.bytes) || outcome.bytes.length >= loaded.record.size * 0.9) { this.#markSkipped(key); return null; }
      if (!await this.#writeAtomic(thumbPath, outcome.bytes)) return null;
      if (++this.#writesSincePrune >= 32) { this.#writesSincePrune = 0; void this.prune(); }
      return { filePath: thumbPath, size: outcome.bytes.length, etag, mimeType: "image/webp" };
    } finally { this.#releaseSlot(); }
  }

  #transcodePipe(bin: string, demuxer: string, handle: fs.promises.FileHandle, sourcePath: string): Promise<TranscodeOutcome> {
    if (this.#lifetime.signal.aborted) return Promise.resolve({ kind: "transient_fail" });
    const env: NodeJS.ProcessEnv = {};
    for (const k of CHILD_ENV_KEYS) if (process.env[k]) env[k] = process.env[k];
    const args = [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe",
      "-max_alloc", "268435456", "-max_pixels", "67108864", "-f", demuxer, "-i", "pipe:0",
      "-map", "0:v:0", "-an", "-sn", "-dn", "-frames:v", "1", "-threads", "1",
      "-vf", `scale=w=min(${THUMB_MAX_EDGE}\\,iw):h=min(${THUMB_MAX_EDGE}\\,ih):force_original_aspect_ratio=decrease`,
      "-c:v", "libwebp", "-quality", "80", "-compression_level", "4", "-f", "image2pipe", "pipe:1",
    ];
    return new Promise((resolve) => {
      const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true, env });
      const chunks: Buffer[] = [];
      const source = fs.createReadStream(sourcePath, { fd: handle.fd, start: 0, autoClose: false });
      let outBytes = 0, errBytes = 0, settled = false;
      let killed: "timeout" | "abort" | "oversize" | undefined;
      const finish = (o: TranscodeOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#lifetime.signal.removeEventListener("abort", onAbort);
        source.destroy();
        resolve(o);
      };
      const kill = (r: "timeout" | "abort" | "oversize") => { killed ??= r; source.destroy(); child.kill("SIGKILL"); };
      const onAbort = () => kill("abort");
      const timer = setTimeout(() => kill("timeout"), this.#timeoutMs);
      timer.unref();
      this.#lifetime.signal.addEventListener("abort", onAbort, { once: true });
      child.stdin.on("error", () => {});
      source.on("error", () => kill("abort"));
      source.pipe(child.stdin);
      child.stdout.on("data", (c: Buffer | string) => {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        if ((outBytes += b.length) > 2 * 1024 * 1024) kill("oversize");
        else chunks.push(b);
      });
      child.stderr.on("data", (c: Buffer | string) => {
        if ((errBytes += Buffer.isBuffer(c) ? c.length : Buffer.byteLength(c)) > 16_384) child.stderr.pause();
      });
      child.once("error", (e: NodeJS.ErrnoException) => finish({ kind: e.code === "ENOENT" || e.code === "EACCES" ? "encoder_missing" : "transient_fail" }));
      child.once("close", (code, sig) => finish(
        killed === "timeout" || killed === "abort" ? { kind: "transient_fail" }
          : killed === "oversize" ? { kind: "deterministic_fail" }
          : code === 0 && !sig ? { kind: "ok", bytes: Buffer.concat(chunks, outBytes) }
          : { kind: code !== null && code !== 0 ? "deterministic_fail" : "transient_fail" },
      ));
    });
  }

  async #writeAtomic(targetPath: string, bytes: Buffer): Promise<boolean> {
    const tmp = path.join(this.dir, `.${path.basename(targetPath)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
    let h: fs.promises.FileHandle | undefined;
    try {
      h = await fs.promises.open(tmp, "wx", 0o600);
      await h.writeFile(bytes);
      await h.close();
      h = undefined;
      await fs.promises.rename(tmp, targetPath);
      return true;
    } catch { return false; } finally {
      if (h) await h.close().catch(() => {});
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
    }
  }
}
